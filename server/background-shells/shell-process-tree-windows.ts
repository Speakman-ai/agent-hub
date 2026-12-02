/**
 * Windows process-tree strategy: a named Job Object per shell.
 *
 * Windows has no `sh` and no process group that outlives the launcher. A Job
 * Object is the kernel's equivalent: every process created by a member is a
 * member too, membership survives its parent exiting, and the whole job can be
 * terminated at once. No pid is ever used to find or kill anything, so pid
 * reuse cannot hit an unrelated process.
 *
 * Node has no API for Job Objects, and the FFI routes (koffi and similar) add
 * a native dependency to the Electron build. Instead the launcher is the
 * Windows PowerShell that ships with the OS: it compiles a small P/Invoke
 * shim with Add-Type, creates the job `AgentHubBgShell-<shellId>`, assigns
 * itself to it, and only then starts `cmd.exe /d /s /c "<command>"` with its
 * inherited stdout/stderr. If the job cannot be set up it exits 125 without
 * running the command. Liveness, Stop and the boot reap open the job by name.
 *
 * One invariant makes "the job name is gone" mean "the tree is gone": the
 * supervisor holds the job's only handle, and the job is kill-on-close. A
 * job's name disappears when its last handle closes, and kill-on-close makes
 * the kernel terminate every member at that same moment. So however the
 * supervisor ends (normal exit, the Hub killing it, a crash, Task Manager),
 * no member survives an unnamed job, and probing by name is always truthful.
 * It also makes killing the supervisor a race-free way to stop the whole tree,
 * including before it has created the job.
 *
 * The supervisor runs for a moment before its job exists (PowerShell start
 * and Add-Type). A durable launch token closes that window for a supervisor
 * that outlives a Hub crash: the Hub writes `<shellId>.launch` before
 * spawning, and the supervisor creates its job first and only then checks
 * that the token still exists before starting cmd.exe. Reaping a prior
 * Hub's shell revokes the token before probing the job, so a missing job is
 * always final: a supervisor past its check already had a job, and one that
 * has not checked yet will find the token gone and exit without running
 * anything.
 *
 * Descendants may still outlive cmd.exe, as on POSIX: the supervisor stays in
 * the job until it is the last member, then exits with cmd.exe's code.
 */

import type { ChildProcess } from 'child_process';
import { execFile } from 'child_process';
import { mkdirSync, unlinkSync, writeFileSync } from 'fs';
import path from 'path';
import type {
  OrphanReapResult,
  OrphanShell,
  ShellProcessTree,
  ShellSpawnSpec,
  ShellTreeHandle,
} from './shell-process-tree.js';

/** Active process count in the named job, or null when no such job exists. Throws when unknown. */
export type ProbeJob = (jobName: string, terminate: boolean) => Promise<number | null>;

/** Durable permission for a supervisor to start its command. */
export interface LaunchTokens {
  /** Create the token and return its absolute path. Throws if it cannot be written. */
  issue(shellId: string): string;
  /** Delete the token; a missing token is fine. Throws on any other failure. */
  revoke(shellId: string): void;
}

export function fileLaunchTokens(dir: string): LaunchTokens {
  const tokenPath = (shellId: string): string =>
    path.join(dir, `${shellId.replace(/[^A-Za-z0-9_-]/g, '_')}.launch`);
  return {
    issue(shellId) {
      mkdirSync(dir, { recursive: true });
      const file = tokenPath(shellId);
      writeFileSync(file, '');
      return file;
    },
    revoke(shellId) {
      try {
        unlinkSync(tokenPath(shellId));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    },
  };
}

export interface WindowsShellProcessTreeDeps {
  probeJob: ProbeJob;
  launchTokens: LaunchTokens;
  killGraceMs: number;
  sleep: (ms: number) => Promise<void>;
  logger: { warn: (m: string) => void };
  /** Absolute path of powershell.exe. */
  powershell?: string;
  /** Delay between liveness checks once the launcher has exited. */
  pollMs?: number;
}

const DEFAULT_POLL_MS = 2_000;
export const JOB_ENV = 'AGENT_HUB_BG_JOB';
export const COMMAND_ENV = 'AGENT_HUB_BG_COMMAND';
export const TOKEN_ENV = 'AGENT_HUB_BG_TOKEN';

export function jobNameFor(shellId: string): string {
  return `AgentHubBgShell-${shellId.replace(/[^A-Za-z0-9-]/g, '_')}`;
}

const JOB_SHIM = `
using System;
using System.Runtime.InteropServices;
public static class AgentHubJob {
  [StructLayout(LayoutKind.Sequential)]
  struct BasicAccounting {
    public long TotalUserTime; public long TotalKernelTime;
    public long ThisPeriodTotalUserTime; public long ThisPeriodTotalKernelTime;
    public uint TotalPageFaultCount; public uint TotalProcesses;
    public uint ActiveProcesses; public uint TotalTerminatedProcesses;
  }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
  [StructLayout(LayoutKind.Sequential)]
  struct BasicLimit {
    public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit; public UIntPtr Affinity;
    public uint PriorityClass; public uint SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct IoCounters {
    public ulong ReadOperationCount; public ulong WriteOperationCount; public ulong OtherOperationCount;
    public ulong ReadTransferCount; public ulong WriteTransferCount; public ulong OtherTransferCount;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct ExtendedLimit {
    public BasicLimit BasicLimitInformation; public IoCounters IoInfo;
    public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed;
  }
  const int JobObjectExtendedLimitInformation = 9;
  const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimit info, int length);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateJobObject(IntPtr job, uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool QueryInformationJobObject(IntPtr job, int infoClass, out BasicAccounting info, int length, IntPtr returned);
  [DllImport("kernel32.dll")]
  static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr handle);

  static IntPtr own = IntPtr.Zero;

  // Returns null on success. The job handle stays open for this process's life.
  public static string Enter(string name) {
    IntPtr job = CreateJobObject(IntPtr.Zero, name);
    if (job == IntPtr.Zero) return "CreateJobObject failed: " + Marshal.GetLastWin32Error();
    if (Marshal.GetLastWin32Error() == 183) { CloseHandle(job); return "job already exists"; }
    ExtendedLimit limit = new ExtendedLimit();
    limit.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref limit, Marshal.SizeOf(typeof(ExtendedLimit))))
      return "SetInformationJobObject failed: " + Marshal.GetLastWin32Error();
    if (!AssignProcessToJobObject(job, GetCurrentProcess()))
      return "AssignProcessToJobObject failed: " + Marshal.GetLastWin32Error();
    own = job;
    return null;
  }

  // Active processes in this process's own job, including itself; -1 if unknown.
  public static long OwnActive() {
    BasicAccounting info;
    if (own == IntPtr.Zero) return -1;
    if (!QueryInformationJobObject(own, 1, out info, Marshal.SizeOf(typeof(BasicAccounting)), IntPtr.Zero))
      return -1;
    return info.ActiveProcesses;
  }

  // "gone", "active <n>", or "error <code>".
  public static string Probe(string name, bool terminate) {
    IntPtr job = OpenJobObject(0x000C, false, name);
    if (job == IntPtr.Zero) {
      int code = Marshal.GetLastWin32Error();
      return code == 2 ? "gone" : "error " + code;
    }
    try {
      if (terminate && !TerminateJobObject(job, 1)) return "error " + Marshal.GetLastWin32Error();
      BasicAccounting info;
      if (!QueryInformationJobObject(job, 1, out info, Marshal.SizeOf(typeof(BasicAccounting)), IntPtr.Zero))
        return "error " + Marshal.GetLastWin32Error();
      return "active " + info.ActiveProcesses;
    } finally {
      CloseHandle(job);
    }
  }
}
`;

const ADD_SHIM = `Add-Type -TypeDefinition @'\n${JOB_SHIM}\n'@`;

/**
 * Launcher. The command and job name arrive in environment variables, so the
 * script text is fixed, and both are removed before cmd.exe inherits the env.
 */
export const SUPERVISOR_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  `$job = $env:${JOB_ENV}`,
  `$command = $env:${COMMAND_ENV}`,
  `$token = $env:${TOKEN_ENV}`,
  `Remove-Item Env:${JOB_ENV}, Env:${COMMAND_ENV}, Env:${TOKEN_ENV}`,
  ADD_SHIM,
  '$problem = [AgentHubJob]::Enter($job)',
  'if ($problem) {',
  "  [Console]::Error.WriteLine('[agent-hub] cannot run the shell inside a Windows job object: ' + $problem)",
  '  exit 125',
  '}',
  '# The job exists now, so a reap that revoked the token first cannot miss us.',
  'if (-not (Test-Path -LiteralPath $token)) {',
  "  [Console]::Error.WriteLine('[agent-hub] launch was cancelled before the command started')",
  '  exit 124',
  '}',
  '$info = New-Object System.Diagnostics.ProcessStartInfo',
  "$info.FileName = if ($env:ComSpec) { $env:ComSpec } else { 'cmd.exe' }",
  `$info.Arguments = '/d /s /c "' + $command + '"'`,
  '$info.UseShellExecute = $false',
  '$shell = [System.Diagnostics.Process]::Start($info)',
  '$shell.WaitForExit()',
  '$code = $shell.ExitCode',
  '# Hold the job, and with it its name, until no other member is left.',
  '# Exiting kills any remaining member, so wait while the count is above one or unknown.',
  'while ([AgentHubJob]::OwnActive() -ne 1) { Start-Sleep -Milliseconds 500 }',
  'exit $code',
].join('\n');

export const PROBE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  ADD_SHIM,
  `[AgentHubJob]::Probe($env:${JOB_ENV}, $env:AGENT_HUB_BG_JOB_TERMINATE -eq '1')`,
].join('\n');

export function encodePowerShell(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

const POWERSHELL_FLAGS = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];

export function defaultPowerShellPath(): string {
  const root = process.env.SystemRoot || 'C:\\Windows';
  return path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

export function parseProbeOutput(stdout: string): number | null {
  const text = stdout.trim().split(/\r?\n/).at(-1)?.trim() ?? '';
  if (text === 'gone') return null;
  const active = /^active (\d+)$/.exec(text);
  if (active) return Number(active[1]);
  throw new Error(`job probe failed: ${text || 'no output'}`);
}

/** Production probe: one PowerShell run per call. */
export function probeWindowsJob(jobName: string, terminate: boolean): Promise<number | null> {
  return new Promise((resolve, reject) => {
    execFile(
      defaultPowerShellPath(),
      [...POWERSHELL_FLAGS, '-EncodedCommand', encodePowerShell(PROBE_SCRIPT)],
      {
        windowsHide: true,
        timeout: 30_000,
        env: {
          ...process.env,
          [JOB_ENV]: jobName,
          AGENT_HUB_BG_JOB_TERMINATE: terminate ? '1' : '0',
        },
      },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        try {
          resolve(parseProbeOutput(String(stdout)));
        } catch (parseErr) {
          reject(parseErr);
        }
      },
    );
  });
}

class WindowsJobHandle implements ShellTreeHandle {
  readonly startTime = null;
  private alive: boolean | null = null;

  constructor(
    private readonly owner: WindowsShellProcessTree,
    private readonly child: ChildProcess,
    private readonly jobName: string,
    private readonly shellId: string,
  ) {}

  /** The supervisor is a job member, so while it runs the job is alive. */
  private launcherRunning(): boolean {
    return this.child.exitCode === null && this.child.signalCode === null;
  }

  async isAlive(): Promise<boolean> {
    if (this.launcherRunning()) return true;
    try {
      const active = await this.owner.probe(this.jobName, false);
      this.alive = active !== null && active > 0;
    } catch (err) {
      // Unknown is not gone: keep the shell running and retry on the next poll
      // rather than finalize a row whose members may still be running.
      this.owner.warnProbeFailure(err);
      this.alive = null;
      return true;
    }
    return this.alive;
  }

  aliveHint(): boolean | null {
    return this.launcherRunning() ? true : this.alive;
  }

  async signal(): Promise<void> {
    try {
      await this.owner.probe(this.jobName, true);
    } catch (err) {
      this.owner.warnProbeFailure(err);
    }
    // Kill-on-close makes ending the supervisor end the whole tree, so this
    // also covers a failed terminate and a stop that lands before the job exists.
    if (this.launcherRunning()) {
      try {
        this.child.kill();
      } catch {
        // already exiting
      }
    }
  }

  dispose(): void {
    this.owner.releaseToken(this.shellId);
  }
}

export class WindowsShellProcessTree implements ShellProcessTree {
  readonly platform = 'win32' as const;
  readonly exitPollMs: number;
  readonly confirmsStop = true;

  constructor(private readonly deps: WindowsShellProcessTreeDeps) {
    this.exitPollMs = deps.pollMs ?? DEFAULT_POLL_MS;
  }

  spawnSpec(command: string, shellId: string): ShellSpawnSpec {
    return {
      file: this.deps.powershell ?? defaultPowerShellPath(),
      args: [...POWERSHELL_FLAGS, '-EncodedCommand', encodePowerShell(SUPERVISOR_SCRIPT)],
      options: { windowsHide: true, detached: false },
      env: {
        [JOB_ENV]: jobNameFor(shellId),
        [COMMAND_ENV]: command,
        [TOKEN_ENV]: this.deps.launchTokens.issue(shellId),
      },
    };
  }

  track(child: ChildProcess, shellId: string): ShellTreeHandle {
    return new WindowsJobHandle(this, child, jobNameFor(shellId), shellId);
  }

  /** Drop a finished shell's token; it has no further use. */
  releaseToken(shellId: string): void {
    try {
      this.deps.launchTokens.revoke(shellId);
    } catch (err) {
      this.deps.logger.warn(
        `[bg-shell ${shellId}] could not remove launch token: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  probe(jobName: string, terminate: boolean): Promise<number | null> {
    return this.deps.probeJob(jobName, terminate);
  }

  warnProbeFailure(err: unknown): void {
    this.deps.logger.warn(
      `[bg-shell] cannot query the Windows job; will retry: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  /**
   * Reap a prior Hub's shell by its job name. A missing or empty job means
   * nothing of it is left; a probe failure propagates so the row stays
   * `running` instead of being written off while members may survive.
   */
  async reapOrphan(shell: OrphanShell): Promise<OrphanReapResult> {
    const name = jobNameFor(shell.id);
    // Revoke before probing; see the launch token note at the top. A revoke
    // failure propagates, leaving the row running rather than trusting "gone".
    this.deps.launchTokens.revoke(shell.id);
    const active = await this.deps.probeJob(name, false);
    if (active === null || active === 0) return 'already-gone';
    for (let round = 0; round < 2; round++) {
      await this.deps.probeJob(name, true);
      await this.deps.sleep(this.deps.killGraceMs);
      const left = await this.deps.probeJob(name, false);
      if (left === null || left === 0) return 'reaped';
    }
    return 'unverified';
  }
}

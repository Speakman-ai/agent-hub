/**
 * Windows Job Object strategy. The kernel job is modelled by a fake probe;
 * nothing here spawns a process or runs PowerShell.
 */

import Database from 'better-sqlite3';
import { EventEmitter } from 'events';
import { existsSync, mkdtempSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import type { ChildProcess } from 'child_process';
import { describe, expect, it, vi } from 'vitest';
import { BackgroundShellRuntime, type SpawnFn } from './background-shell-runtime.js';
import type { ShellProcessTree } from './shell-process-tree.js';
import {
  COMMAND_ENV,
  JOB_ENV,
  TOKEN_ENV,
  fileLaunchTokens,
  PROBE_SCRIPT,
  SUPERVISOR_SCRIPT,
  WindowsShellProcessTree,
  jobNameFor,
  parseProbeOutput,
} from './shell-process-tree-windows.js';

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  constructor(
    readonly pid: number,
    private readonly onExit: () => void = () => {},
  ) {
    super();
  }
  kill(): boolean {
    this.exit(1);
    return true;
  }
  exit(code: number): void {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.onExit();
    this.emit('exit', code, null);
  }
}

/**
 * Kernel job model: name → active member count. The supervisor holds the only
 * handle and the job is kill-on-close, so its exit removes the name and
 * terminates every member still in the job.
 */
function makeJobs() {
  const jobs = new Map<string, number>();
  const killedOnClose = new Map<string, number>();
  const closeLastHandle = (name: string): void => {
    if (!jobs.has(name)) return;
    killedOnClose.set(name, jobs.get(name)!);
    jobs.delete(name);
  };
  const calls: Array<{ name: string; terminate: boolean }> = [];
  const state = { failing: false, terminateWorks: true };
  const probeJob = vi.fn(async (name: string, terminate: boolean) => {
    calls.push({ name, terminate });
    if (state.failing) throw new Error('powershell unavailable');
    if (!jobs.has(name)) return null;
    if (terminate && state.terminateWorks) jobs.set(name, 0);
    return jobs.get(name)!;
  });
  /** Launch tokens, keyed by path; the path doubles as the shell id. */
  const tokens = new Set<string>();
  const tokenState = { revokeFails: false };
  const launchTokens = {
    issue: (shellId: string) => {
      tokens.add(shellId);
      return shellId;
    },
    revoke: (shellId: string) => {
      if (tokenState.revokeFails) throw new Error('EACCES');
      tokens.delete(shellId);
    },
  };
  /**
   * Model of the rest of SUPERVISOR_SCRIPT once PowerShell has started:
   * create the kill-on-close job, then check the token, then launch.
   */
  const runSupervisor = (shellId: string): 'launched' | 'cancelled' => {
    const name = jobNameFor(shellId);
    jobs.set(name, 1);
    if (!tokens.has(shellId)) {
      closeLastHandle(name);
      return 'cancelled';
    }
    jobs.set(name, 2);
    return 'launched';
  };
  return {
    jobs,
    calls,
    state,
    probeJob,
    killedOnClose,
    closeLastHandle,
    tokens,
    tokenState,
    launchTokens,
    runSupervisor,
  };
}

function makeTree(fake = makeJobs()) {
  const warn = vi.fn();
  const tree = new WindowsShellProcessTree({
    probeJob: fake.probeJob,
    launchTokens: fake.launchTokens,
    killGraceMs: 0,
    sleep: async () => {},
    logger: { warn },
    powershell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    pollMs: 5,
  });
  return { tree, warn, ...fake };
}

const decode = (b64: string) => Buffer.from(b64, 'base64').toString('utf16le');

describe('WindowsShellProcessTree launch', () => {
  it('runs a hidden PowerShell supervisor with the command and job name as data', () => {
    const { tree } = makeTree();
    const spec = tree.spawnSpec('npm run dev -- --port 5173', 'shell-1');
    expect(spec.file).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(spec.args.slice(0, -1)).toEqual([
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
    ]);
    expect(decode(spec.args.at(-1)!)).toBe(SUPERVISOR_SCRIPT);
    expect(spec.options).toEqual({ windowsHide: true, detached: false });
    expect(spec.env).toEqual({
      [JOB_ENV]: 'AgentHubBgShell-shell-1',
      [COMMAND_ENV]: 'npm run dev -- --port 5173',
      [TOKEN_ENV]: 'shell-1',
    });
  });

  it('checks the launch token after creating the job and before starting cmd.exe', () => {
    const enter = SUPERVISOR_SCRIPT.indexOf('[AgentHubJob]::Enter(');
    const check = SUPERVISOR_SCRIPT.indexOf('if (-not (Test-Path -LiteralPath $token))');
    const cancelled = SUPERVISOR_SCRIPT.indexOf('exit 124');
    const start = SUPERVISOR_SCRIPT.indexOf('[System.Diagnostics.Process]::Start(');
    expect(enter).toBeGreaterThan(0);
    expect(check).toBeGreaterThan(enter);
    expect(cancelled).toBeGreaterThan(check);
    expect(start).toBeGreaterThan(cancelled);
    expect(SUPERVISOR_SCRIPT).toContain(`Env:${TOKEN_ENV}`);
  });

  it('holds the job handle after cmd.exe exits until it is the last member', () => {
    const wait = SUPERVISOR_SCRIPT.indexOf('$shell.WaitForExit()');
    const hold = SUPERVISOR_SCRIPT.indexOf(
      'while ([AgentHubJob]::OwnActive() -ne 1) { Start-Sleep -Milliseconds 500 }',
    );
    const exit = SUPERVISOR_SCRIPT.indexOf('exit $code');
    expect(wait).toBeGreaterThan(0);
    expect(hold).toBeGreaterThan(wait);
    expect(exit).toBeGreaterThan(hold);
    expect(SUPERVISOR_SCRIPT).toContain('own = job;');
    // An unknown count (-1) keeps waiting; exiting would kill the members.
    expect(SUPERVISOR_SCRIPT).toContain('OwnActive() -ne 1');
  });

  it('joins the job before starting cmd.exe and never runs the command without one', () => {
    const enter = SUPERVISOR_SCRIPT.indexOf('[AgentHubJob]::Enter(');
    const bail = SUPERVISOR_SCRIPT.indexOf('exit 125');
    const start = SUPERVISOR_SCRIPT.indexOf('[System.Diagnostics.Process]::Start(');
    expect(enter).toBeGreaterThan(0);
    expect(enter).toBeLessThan(bail);
    expect(bail).toBeLessThan(start);
    expect(SUPERVISOR_SCRIPT).toContain("'/d /s /c \"' + $command + '\"'");
    // Kill-on-close is set before the supervisor joins, so no member can
    // outlive the job's name.
    const limit = SUPERVISOR_SCRIPT.indexOf('LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE');
    expect(limit).toBeGreaterThan(0);
    expect(limit).toBeLessThan(SUPERVISOR_SCRIPT.indexOf('if (!AssignProcessToJobObject'));
    expect(SUPERVISOR_SCRIPT).toContain('JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000');
    expect(PROBE_SCRIPT).toContain(`$env:${JOB_ENV}`);
  });

  it('keeps job names to safe characters', () => {
    expect(jobNameFor('a1b2-c3')).toBe('AgentHubBgShell-a1b2-c3');
    expect(jobNameFor('x\\y:z')).toBe('AgentHubBgShell-x_y_z');
  });

  it('parses probe output and rejects anything unknown', () => {
    expect(parseProbeOutput('gone\r\n')).toBeNull();
    expect(parseProbeOutput('\r\nactive 3\r\n')).toBe(3);
    expect(() => parseProbeOutput('error 5')).toThrow(/error 5/);
    expect(() => parseProbeOutput('')).toThrow(/no output/);
  });
});

describe('WindowsShellProcessTree liveness and stop', () => {
  it('reports alive while the supervisor holds the job, and gone once it exits and the name is removed', async () => {
    const { tree, jobs, calls } = makeTree();
    const child = new FakeChild(100);
    const handle = tree.track(child as unknown as ChildProcess, 'shell-1');
    // cmd.exe started a server and exited at once; the supervisor waits on it.
    jobs.set('AgentHubBgShell-shell-1', 2);
    expect(await handle.isAlive()).toBe(true);
    expect(calls).toEqual([]);
    // The server exits, the supervisor follows and closes the last handle.
    jobs.delete('AgentHubBgShell-shell-1');
    child.exit(0);
    expect(await handle.isAlive()).toBe(false);
  });

  it('treats a failed probe as unknown, not gone, and recovers on retry', async () => {
    const { tree, jobs, state, warn } = makeTree();
    const child = new FakeChild(100);
    const handle = tree.track(child as unknown as ChildProcess, 'shell-1');
    jobs.set('AgentHubBgShell-shell-1', 2);
    child.exit(0);
    expect(await handle.isAlive()).toBe(true);
    state.failing = true;
    expect(await handle.isAlive()).toBe(true);
    expect(handle.aliveHint()).toBeNull();
    expect(warn).toHaveBeenCalled();
    state.failing = false;
    jobs.set('AgentHubBgShell-shell-1', 0);
    expect(await handle.isAlive()).toBe(false);
  });

  it('answers from the launcher while it runs, without probing', async () => {
    const { tree, calls } = makeTree();
    const handle = tree.track(new FakeChild(100) as unknown as ChildProcess, 'shell-1');
    expect(await handle.isAlive()).toBe(true);
    expect(handle.aliveHint()).toBe(true);
    expect(calls).toEqual([]);
  });

  it('stop terminates the job by name and kills a launcher that had not created it yet', async () => {
    const { tree, jobs, calls } = makeTree();
    const child = new FakeChild(100);
    const handle = tree.track(child as unknown as ChildProcess, 'shell-1');
    await handle.signal('SIGTERM');
    expect(calls).toEqual([{ name: 'AgentHubBgShell-shell-1', terminate: true }]);
    expect(child.exitCode).toBe(1);

    jobs.set('AgentHubBgShell-shell-2', 3);
    const second = new FakeChild(101);
    second.exit(0);
    const h2 = tree.track(second as unknown as ChildProcess, 'shell-2');
    await h2.signal('SIGTERM');
    expect(jobs.get('AgentHubBgShell-shell-2')).toBe(0);
    expect(await h2.isAlive()).toBe(false);
  });
});

describe('WindowsShellProcessTree launch tokens across a Hub crash', () => {
  const orphanOf = (id: string) => ({ id, pid: 4242, command: 'npm run dev', startTime: null });

  it('a supervisor paused before its job exists cannot start the command after a reap', async () => {
    const fake = makeJobs();
    // The crashed Hub issued the token and spawned the supervisor, which is
    // still starting PowerShell when the new Hub reconciles.
    makeTree(fake).tree.spawnSpec('npm run dev', 'crash-1');
    const reaper = makeTree(fake).tree;
    expect(await reaper.reapOrphan(orphanOf('crash-1'))).toBe('already-gone');
    expect(fake.tokens.has('crash-1')).toBe(false);

    // The supervisor resumes: it creates its job, finds the token revoked, exits.
    expect(fake.runSupervisor('crash-1')).toBe('cancelled');
    expect(fake.jobs.has(jobNameFor('crash-1'))).toBe(false);
    expect(fake.killedOnClose.get(jobNameFor('crash-1'))).toBe(1);
  });

  it('a supervisor that got past its check is found and terminated by the reap', async () => {
    const fake = makeJobs();
    makeTree(fake).tree.spawnSpec('npm run dev', 'crash-2');
    expect(fake.runSupervisor('crash-2')).toBe('launched');
    expect(await makeTree(fake).tree.reapOrphan(orphanOf('crash-2'))).toBe('reaped');
    expect(fake.jobs.get(jobNameFor('crash-2'))).toBe(0);
  });

  it('does not trust a missing job when the token cannot be revoked', async () => {
    const fake = makeJobs();
    makeTree(fake).tree.spawnSpec('npm run dev', 'crash-3');
    fake.tokenState.revokeFails = true;
    await expect(makeTree(fake).tree.reapOrphan(orphanOf('crash-3'))).rejects.toThrow(/EACCES/);
    expect(fake.calls).toEqual([]);
  });

  it('stores tokens as files that survive until revoked', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-launch-'));
    try {
      const tokens = fileLaunchTokens(path.join(dir, 'launch'));
      const file = tokens.issue('a/b');
      expect(existsSync(file)).toBe(true);
      expect(path.basename(file)).toBe('a_b.launch');
      tokens.revoke('a/b');
      expect(existsSync(file)).toBe(false);
      expect(() => tokens.revoke('a/b')).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('WindowsShellProcessTree orphan reap', () => {
  const orphan = { id: 'old', pid: 4242, command: 'npm run dev', startTime: null };

  it('reports a missing or empty job as already gone without terminating', async () => {
    const { tree, calls, jobs } = makeTree();
    expect(await tree.reapOrphan(orphan)).toBe('already-gone');
    jobs.set('AgentHubBgShell-old', 0);
    expect(await tree.reapOrphan(orphan)).toBe('already-gone');
    expect(calls.some((c) => c.terminate)).toBe(false);
  });

  it('terminates a live job and reports reaped', async () => {
    const { tree, jobs } = makeTree();
    jobs.set('AgentHubBgShell-old', 2);
    expect(await tree.reapOrphan(orphan)).toBe('reaped');
    expect(jobs.get('AgentHubBgShell-old')).toBe(0);
  });

  it('reports unverified when members survive both terminate rounds', async () => {
    const { tree, jobs, state, calls } = makeTree();
    jobs.set('AgentHubBgShell-old', 1);
    state.terminateWorks = false;
    expect(await tree.reapOrphan(orphan)).toBe('unverified');
    expect(calls.filter((c) => c.terminate)).toHaveLength(2);
  });

  it('propagates a probe failure so the row is not written off', async () => {
    const { tree, state } = makeTree();
    state.failing = true;
    await expect(tree.reapOrphan(orphan)).rejects.toThrow(/powershell/);
  });
});

describe('BackgroundShellRuntime on Windows', () => {
  function makeRuntime() {
    const fake = makeJobs();
    const { tree } = makeTree(fake);
    const children: FakeChild[] = [];
    const spawnCalls: Array<{ file: string; args: readonly string[]; opts: { env?: object } }> = [];
    const spawn: SpawnFn = (file, args, opts) => {
      spawnCalls.push({ file, args, opts: opts as { env?: object } });
      const jobName = (opts.env as Record<string, string>)[JOB_ENV];
      const child = new FakeChild(100 + children.length, () => fake.closeLastHandle(jobName));
      children.push(child);
      return child as unknown as ChildProcess;
    };
    const db = new Database(':memory:');
    const runtime = new BackgroundShellRuntime({
      db,
      spawn,
      buildEnv: () => ({ PATH: 'C:\\bin' }),
      logSink: { open: () => ({ path: null, append: () => {} }) },
      processTree: tree,
      config: { killGraceMs: 5 },
      schedule: () => () => {},
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    return { runtime, children, spawnCalls, db, ...fake };
  }

  const input = { sessionId: 's1', projectId: 'p1', command: 'npm run dev', cwd: 'C:\\w' };

  it('passes the job name and command to the supervisor through the environment', () => {
    const h = makeRuntime();
    const row = h.runtime.start(input);
    expect(h.spawnCalls[0].file).toMatch(/powershell\.exe$/);
    expect(h.spawnCalls[0].opts.env).toMatchObject({
      PATH: 'C:\\bin',
      [JOB_ENV]: `AgentHubBgShell-${row.id}`,
      [COMMAND_ENV]: 'npm run dev',
    });
    expect(h.runtime.getById(row.id)?.pid).toBe(100);
  });

  it('issues a launch token at start and removes it once the shell is finalized', async () => {
    const h = makeRuntime();
    const row = h.runtime.start(input);
    expect(h.tokens.has(row.id)).toBe(true);
    expect(h.spawnCalls[0].opts.env).toMatchObject({ [TOKEN_ENV]: row.id });
    await h.runtime.stop(row.id);
    expect(h.runtime.getById(row.id)?.status).toBe('stopped');
    expect(h.tokens.has(row.id)).toBe(false);
  });

  it('reconciles rows a crash left without a pid, by shell id', async () => {
    const db = new Database(':memory:');
    const quiet = { log: () => {}, warn: () => {}, error: () => {} };
    const noSpawn = (() => {
      throw new Error('unused');
    }) as SpawnFn;
    const logSink = { open: () => ({ path: null, append: () => {} }) };
    await new BackgroundShellRuntime({ db, spawn: noSpawn, logSink, processTree: makeTree().tree })
      .bootReconcile;
    const insert = db.prepare(
      `INSERT INTO background_shells (id, session_id, project_id, command, status, pid, created_at, updated_at)
       VALUES (?, 's', 'p', 'npm run dev', 'running', NULL, 'now', 'now')`,
    );
    insert.run('paused');
    insert.run('entered');

    // The crashed Hub issued both tokens. One supervisor is still starting
    // PowerShell; the other already created its job and launched.
    const fake = makeJobs();
    fake.launchTokens.issue('paused');
    fake.launchTokens.issue('entered');
    expect(fake.runSupervisor('entered')).toBe('launched');

    const runtime = new BackgroundShellRuntime({
      db,
      spawn: noSpawn,
      logSink,
      processTree: makeTree(fake).tree,
      logger: quiet,
    });
    await runtime.bootReconcile;

    expect(runtime.getById('entered')?.status).toBe('failed');
    expect(fake.jobs.get(jobNameFor('entered'))).toBe(0);
    expect(runtime.getById('paused')?.status).toBe('failed');
    expect(fake.tokens.has('paused')).toBe(false);
    // The paused supervisor resumes after the row went terminal: it never launches.
    expect(fake.runSupervisor('paused')).toBe('cancelled');
    expect(fake.jobs.has(jobNameFor('paused'))).toBe(false);
  });

  it('stop on a pid-less row with no live handle reaps its job by shell id', async () => {
    const db = new Database(':memory:');
    const fake = makeJobs();
    const noSpawn = (() => {
      throw new Error('unused');
    }) as SpawnFn;
    const runtime = new BackgroundShellRuntime({
      db,
      spawn: noSpawn,
      logSink: { open: () => ({ path: null, append: () => {} }) },
      processTree: makeTree(fake).tree,
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    await runtime.bootReconcile;
    // Inserted after boot reconcile, as a stop racing it would see.
    db.prepare(
      `INSERT INTO background_shells (id, session_id, project_id, command, status, pid, created_at, updated_at)
       VALUES ('late', 's', 'p', 'npm run dev', 'running', NULL, 'now', 'now')`,
    ).run();
    fake.launchTokens.issue('late');
    expect(fake.runSupervisor('late')).toBe('launched');

    const stopped = await runtime.stop('late');
    expect(stopped?.status).toBe('stopped');
    expect(fake.jobs.get(jobNameFor('late'))).toBe(0);
    expect(fake.tokens.has('late')).toBe(false);
  });

  it('keeps a prior row running when its launch token cannot be revoked', async () => {
    const db = new Database(':memory:');
    const fake = makeJobs();
    const quiet = { log: () => {}, warn: () => {}, error: () => {} };
    const noSpawn = (() => {
      throw new Error('unused');
    }) as SpawnFn;
    const logSink = { open: () => ({ path: null, append: () => {} }) };
    await new BackgroundShellRuntime({ db, spawn: noSpawn, logSink, processTree: makeTree().tree })
      .bootReconcile;
    db.prepare(
      `INSERT INTO background_shells (id, session_id, project_id, command, status, pid, created_at, updated_at)
       VALUES ('starting', 's', 'p', 'npm run dev', 'running', 77, 'now', 'now')`,
    ).run();
    fake.tokenState.revokeFails = true;
    const runtime = new BackgroundShellRuntime({
      db,
      spawn: noSpawn,
      logSink,
      processTree: makeTree(fake).tree,
      logger: quiet,
    });
    await runtime.bootReconcile;
    expect(runtime.getById('starting')?.status).toBe('running');
  });

  it('stays running while descendants outlive cmd.exe, and exits when the supervisor does', async () => {
    const h = makeRuntime();
    const row = h.runtime.start(input);
    const job = `AgentHubBgShell-${row.id}`;
    // cmd.exe is gone; a server and the waiting supervisor remain.
    h.jobs.set(job, 2);
    await new Promise((r) => setTimeout(r, 30));
    expect(h.runtime.getById(row.id)?.status).toBe('running');

    // The server exits; the supervisor closes the last handle and exits.
    h.jobs.delete(job);
    h.children[0].exit(0);
    await vi.waitFor(() => expect(h.runtime.getById(row.id)?.status).toBe('exited'));
  });

  it('keeps the shell running through probe failures instead of finalizing it', async () => {
    const h = makeRuntime();
    const row = h.runtime.start(input);
    const job = `AgentHubBgShell-${row.id}`;
    h.jobs.set(job, 1);
    h.state.failing = true;
    h.children[0].exit(0);
    await new Promise((r) => setTimeout(r, 30));
    expect(h.runtime.getById(row.id)?.status).toBe('running');

    // The supervisor's exit closed the job and took its member with it.
    expect(h.killedOnClose.get(job)).toBe(1);
    h.state.failing = false;
    const stopped = await h.runtime.stop(row.id);
    expect(stopped?.status).toBe('stopped');
    expect(h.jobs.has(job)).toBe(false);
  });

  it('keeps a stopped shell running while job probes keep failing, then finalizes once confirmed', async () => {
    const h = makeRuntime();
    const row = h.runtime.start(input);
    const job = `AgentHubBgShell-${row.id}`;
    h.jobs.set(job, 1);
    h.state.failing = true;
    const result = await h.runtime.stop(row.id);
    expect(result?.status).toBe('running');
    await new Promise((r) => setTimeout(r, 30));
    expect(h.runtime.getById(row.id)?.status).toBe('running');
    expect(h.runtime.hasRunningForSession('s1')).toBe(true);

    // Ending the supervisor closed the job's last handle, which killed its member.
    expect(h.killedOnClose.get(job)).toBe(1);
    h.state.failing = false;
    await vi.waitFor(() => expect(h.runtime.getById(row.id)?.status).toBe('stopped'));
  });

  it('never leaves a member running when the supervisor dies with terminate unknown', async () => {
    const h = makeRuntime();
    const row = h.runtime.start(input);
    const job = `AgentHubBgShell-${row.id}`;
    // cmd.exe and a server are running; every probe fails, so terminate never runs.
    h.jobs.set(job, 3);
    h.state.failing = true;
    await h.runtime.stop(row.id);
    expect(h.calls.every((c) => !c.terminate || h.state.failing)).toBe(true);
    // The name is gone only because the last handle closed, and the kernel took
    // every member with it; a recovered probe's "gone" is therefore true.
    expect(h.jobs.has(job)).toBe(false);
    expect(h.killedOnClose.get(job)).toBe(3);
    h.state.failing = false;
    await vi.waitFor(() => expect(h.runtime.getById(row.id)?.status).toBe('stopped'));
  });

  it('treats an outside kill of the supervisor as the end of the whole tree', async () => {
    const h = makeRuntime();
    const row = h.runtime.start(input);
    const job = `AgentHubBgShell-${row.id}`;
    h.jobs.set(job, 2);
    h.children[0].exit(1);
    expect(h.killedOnClose.get(job)).toBe(2);
    await vi.waitFor(() => expect(h.runtime.getById(row.id)?.status).toBe('failed'));
  });

  it('stop terminates the job, including members that outlived the launcher', async () => {
    const h = makeRuntime();
    const row = h.runtime.start(input);
    const job = `AgentHubBgShell-${row.id}`;
    h.jobs.set(job, 3);
    const stopped = await h.runtime.stop(row.id);
    expect(stopped?.status).toBe('stopped');
    expect(h.jobs.has(job)).toBe(false);
    expect(h.killedOnClose.get(job)).toBe(0);
    expect(h.calls).toContainEqual({ name: job, terminate: true });
  });

  it('boot reconcile reaps prior shells by job name, never by pid', async () => {
    const db = new Database(':memory:');
    const quiet = { log: () => {}, warn: () => {}, error: () => {} };
    const noSpawn = (() => {
      throw new Error('unused');
    }) as SpawnFn;
    const logSink = { open: () => ({ path: null, append: () => {} }) };
    await new BackgroundShellRuntime({ db, spawn: noSpawn, logSink, processTree: makeTree().tree })
      .bootReconcile;
    const insert = db.prepare(
      `INSERT INTO background_shells (id, session_id, project_id, command, status, pid, created_at, updated_at)
       VALUES (?, 's', 'p', 'npm run dev', 'running', ?, 'now', 'now')`,
    );
    insert.run('live', 100);
    insert.run('done', 100);
    insert.run('unknown', 200);

    const fake = makeJobs();
    fake.jobs.set('AgentHubBgShell-live', 2);
    fake.probeJob.mockImplementation(async (name, terminate) => {
      if (name === 'AgentHubBgShell-unknown') throw new Error('access denied');
      if (!fake.jobs.has(name)) return null;
      if (terminate) fake.jobs.set(name, 0);
      return fake.jobs.get(name)!;
    });
    const runtime = new BackgroundShellRuntime({
      db,
      spawn: noSpawn,
      logSink,
      processTree: makeTree(fake).tree,
      logger: quiet,
    });
    await runtime.bootReconcile;
    expect(runtime.getById('live')?.status).toBe('failed');
    expect(fake.jobs.get('AgentHubBgShell-live')).toBe(0);
    expect(runtime.getById('done')?.status).toBe('failed');
    expect(runtime.getById('unknown')?.status).toBe('running');
  });

  it('selects the Windows strategy from the platform', () => {
    const runtime = new BackgroundShellRuntime({
      db: new Database(':memory:'),
      spawn: (() => {
        throw new Error('unused');
      }) as SpawnFn,
      logSink: { open: () => ({ path: null, append: () => {} }) },
      platform: 'win32',
    });
    const tree = (runtime as unknown as { processTree: ShellProcessTree }).processTree;
    expect(tree.platform).toBe('win32');
    expect(tree.spawnSpec('echo hi', 'x').env).toMatchObject({ [COMMAND_ENV]: 'echo hi' });
  });
});

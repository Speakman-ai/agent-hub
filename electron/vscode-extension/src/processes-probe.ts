/**
 * Runs `lsof`, `ps` and `docker ps` on the user's machine for the Processes
 * view, and stops a process or container. The extension host runs on the
 * user's machine, so no bridge or Hub call is involved.
 */
import { execFile } from 'child_process';
import { accessSync, constants, realpathSync } from 'fs';
import path from 'path';
import {
  buildSnapshot,
  parseDockerPs,
  parseLsofCwd,
  parseLsofListen,
  parsePs,
  type DockerContainer,
  type ProcessesSnapshot,
} from './processes-model.js';

export interface ExecResult {
  /** Exit code; null when the program could not start or timed out. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** The program is not installed. */
  missing?: boolean;
}

export type Exec = (file: string, args: string[], timeoutMs?: number) => Promise<ExecResult>;

const PROBE_TIMEOUT_MS = 5_000;

export const execCommand: Exec = (file, args, timeoutMs = PROBE_TIMEOUT_MS) =>
  new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        const out = { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
        if (!err) return resolve({ code: 0, ...out });
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') return resolve({ code: null, missing: true, ...out });
        resolve({ code: typeof code === 'number' ? code : null, ...out });
      },
    );
  });

const DOCKER_CANDIDATES = [
  '/usr/local/bin/docker',
  '/opt/homebrew/bin/docker',
  '/Applications/Docker.app/Contents/Resources/bin/docker',
];

function executable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * docker on PATH, else the places Docker Desktop and Homebrew install it: an
 * editor started from the desktop app may not have the shell's PATH.
 */
export function findDocker(
  envPath = process.env.PATH ?? '',
  isExecutable: (file: string) => boolean = executable,
): string | null {
  const dirs = envPath.split(path.delimiter).filter(Boolean);
  for (const file of [...dirs.map((d) => path.join(d, 'docker')), ...DOCKER_CANDIDATES]) {
    if (isExecutable(file)) return file;
  }
  return null;
}

export interface ProbeOptions {
  folder: string;
  exec?: Exec;
  platform?: NodeJS.Platform;
  excludePids?: number[];
  docker?: string | null;
  realpath?: (p: string) => string;
}

async function listContainers(
  exec: Exec,
  docker: string | null,
): Promise<{ containers: DockerContainer[]; unavailable: string | null }> {
  if (!docker)
    return {
      containers: [],
      unavailable: 'Docker is not installed, so containers are not listed.',
    };
  const res = await exec(docker, ['ps', '--no-trunc', '--format', '{{json .}}']);
  if (res.code !== 0) {
    return { containers: [], unavailable: 'Docker is not running, so containers are not listed.' };
  }
  return { containers: parseDockerPs(res.stdout), unavailable: null };
}

export async function probeProcesses(options: ProbeOptions): Promise<ProcessesSnapshot> {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') {
    return { groups: [], dockerUnavailable: null, error: null, unsupported: true };
  }
  const exec = options.exec ?? execCommand;
  const docker = options.docker !== undefined ? options.docker : findDocker();
  const worktrees = [options.folder];
  try {
    const real = (options.realpath ?? realpathSync)(options.folder);
    if (real && real !== options.folder) worktrees.push(real);
  } catch {
    // A missing folder lists nothing of its own; keep the path as given.
  }

  const [listen, dockerResult] = await Promise.all([
    exec('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pcn']),
    listContainers(exec, docker),
  ]);
  const excludePids = options.excludePids ?? [process.pid, process.ppid];
  if (listen.missing) {
    // Containers come from docker alone, so still list them.
    return {
      ...buildSnapshot({
        listening: new Map(),
        cwds: new Map(),
        ps: new Map(),
        containers: dockerResult.containers,
        worktrees,
        excludePids,
        dockerUnavailable: dockerResult.unavailable,
      }),
      error: 'lsof is not installed, so ports cannot be listed.',
    };
  }
  // lsof exits 1 when nothing matches, and when it could not read some processes.
  const listening = parseLsofListen(listen.code === 0 || listen.code === 1 ? listen.stdout : '');
  const pids = [...listening.keys()];
  let cwds = new Map<number, string>();
  let ps = new Map<number, { ppid: number; commandLine: string }>();
  if (pids.length) {
    const list = pids.join(',');
    const [cwdOut, psOut] = await Promise.all([
      exec('lsof', ['-nP', '-a', '-d', 'cwd', '-p', list, '-F', 'pn']),
      exec('ps', ['-o', 'pid=,ppid=,command=', '-p', list]),
    ]);
    cwds = parseLsofCwd(cwdOut.stdout);
    ps = parsePs(psOut.stdout);
  }
  return buildSnapshot({
    listening,
    cwds,
    ps,
    containers: dockerResult.containers,
    worktrees,
    excludePids,
    dockerUnavailable: dockerResult.unavailable,
  });
}

export type StopResult = 'stopped' | 'killed' | 'gone';

export interface StopDeps {
  kill?: (pid: number, signal: NodeJS.Signals | 0) => void;
  sleep?: (ms: number) => Promise<void>;
  graceMs?: number;
}

const errno = (err: unknown) => (err as NodeJS.ErrnoException | null)?.code;

/** SIGTERM, wait up to 3 s for the process to exit, then SIGKILL. */
export async function stopProcess(pid: number, deps: StopDeps = {}): Promise<StopResult> {
  const kill = deps.kill ?? ((p, s) => void process.kill(p, s));
  const sleep = deps.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const grace = deps.graceMs ?? 3_000;
  const alive = () => {
    try {
      kill(pid, 0);
      return true;
    } catch (err) {
      // EPERM means it exists but belongs to someone else.
      return errno(err) === 'EPERM';
    }
  };
  try {
    kill(pid, 'SIGTERM');
  } catch (err) {
    if (errno(err) === 'ESRCH') return 'gone';
    throw err;
  }
  const step = 100;
  for (let waited = 0; waited < grace; waited += step) {
    await sleep(step);
    if (!alive()) return 'stopped';
  }
  try {
    kill(pid, 'SIGKILL');
  } catch (err) {
    if (errno(err) === 'ESRCH') return 'stopped';
    throw err;
  }
  return 'killed';
}

export async function stopContainer(
  id: string,
  options: { exec?: Exec; docker?: string | null } = {},
): Promise<void> {
  const docker = options.docker !== undefined ? options.docker : findDocker();
  if (!docker) throw new Error('Docker is not installed.');
  const res = await (options.exec ?? execCommand)(docker, ['stop', id], 30_000);
  if (res.code !== 0) throw new Error(res.stderr.trim() || `docker stop ${id} failed.`);
}

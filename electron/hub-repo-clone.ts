/**
 * Clone a remote Hub project's hosted repo onto this machine, for the first
 * local session of a project that has no linked folder yet.
 *
 * The user's `ahub_` key authenticates the clone, but only for the one git
 * command: it goes in through GIT_CONFIG_COUNT env vars as an
 * `http.<url>.extraHeader`, so it never lands in `.git/config`, the remote
 * URL, argv, or any error text this returns.
 */
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'fs';
import path from 'path';
import { normalizeRemoteBase } from './remote-connection-probe.js';

/** The git URL a Hub serves a project's hosted repo on (mirrors the server). */
export function hubProjectCloneUrl(hubUrl: string, projectId: string): string | null {
  const base = normalizeRemoteBase(hubUrl);
  if (!base) return null;
  return `${base}/git/${encodeURIComponent(projectId)}.git`;
}

/** Folder name for a clone: the project id, safe on every OS. */
export function cloneFolderName(projectId: string): string {
  const name = projectId.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '');
  return name || 'project';
}

/**
 * Env that hands git the key for this command only. The header is scoped to
 * the clone URL so a redirect to another host does not receive it.
 */
export function gitAuthEnv(cloneUrl: string, key: string): Record<string, string> {
  return {
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${cloneUrl}.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: Bearer ${key}`,
  };
}

/** Last non-empty line of git's progress output (it rewrites lines with \r). */
export function lastProgressLine(text: string): string | null {
  const lines = text
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines[lines.length - 1] ?? null;
}

export function redactSecret(text: string, secret: string): string {
  let out = text.replace(/Authorization:\s*\S+(\s+\S+)?/gi, 'Authorization: [redacted]');
  if (secret) out = out.split(secret).join('[redacted]');
  return out;
}

export interface GitChildLike {
  stderr: { on(event: 'data', listener: (chunk: Buffer | string) => void): unknown } | null;
  on(event: 'close', listener: (code: number | null) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): unknown;
}

export type SpawnGit = (
  args: string[],
  opts: { cwd: string; env: Record<string, string | undefined> },
) => GitChildLike;

export interface CloneRequest {
  hubUrl: string;
  projectId: string;
  /** Folder the clone goes into, as `<parent>/<project id>`. */
  parent: string;
  key: string;
  onProgress?: (line: string) => void;
}

export type CloneResult = { ok: true; path: string } | { ok: false; error: string };

export interface CloneDeps {
  spawnGit: SpawnGit;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  /** How long a stopped git gets to exit before SIGKILL, and again after it. */
  killGraceMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_KILL_GRACE_MS = 5_000;

type CloneOutcome = { ok: true } | { ok: false; detail: string; stillRunning?: boolean };

function isEmptyDir(dir: string): boolean {
  try {
    return statSync(dir).isDirectory() && readdirSync(dir).length === 0;
  } catch {
    return false;
  }
}

function clearDir(dir: string, existedBefore: boolean) {
  try {
    if (!existedBefore) {
      rmSync(dir, { recursive: true, force: true });
      return;
    }
    for (const entry of readdirSync(dir)) {
      rmSync(path.join(dir, entry), { recursive: true, force: true });
    }
  } catch {
    // Best effort: the error the user sees is the clone failure.
  }
}

export async function cloneHubRepo(deps: CloneDeps, req: CloneRequest): Promise<CloneResult> {
  const url = hubProjectCloneUrl(req.hubUrl, req.projectId);
  if (!url) return { ok: false, error: `${req.hubUrl} is not a Hub URL this app can clone from.` };
  if (!req.key) return { ok: false, error: 'No key is stored for that Hub.' };
  const parent = path.resolve(req.parent);
  if (!isDirectory(parent)) return { ok: false, error: `${parent} is not a folder.` };

  const target = path.join(parent, cloneFolderName(req.projectId));
  const existedBefore = existsSync(target);
  if (existedBefore && !isEmptyDir(target)) {
    return {
      ok: false,
      error: `${target} already exists and is not empty. Pick another folder, or use Pick existing folder if it is already a checkout.`,
    };
  }
  try {
    mkdirSync(target, { recursive: true });
  } catch (err) {
    return { ok: false, error: `Could not create ${target}: ${(err as Error)?.message || err}` };
  }

  req.onProgress?.(`Cloning into ${target}`);
  const env = { ...(deps.env ?? process.env), ...gitAuthEnv(url, req.key) };
  const result = await new Promise<CloneOutcome>((resolve) => {
    let tail = '';
    let settled = false;
    let timedOut = false;
    const timers: NodeJS.Timeout[] = [];
    const finish = (r: CloneOutcome) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      resolve(r);
    };
    let child: GitChildLike;
    try {
      child = deps.spawnGit(['clone', '--progress', '--origin', 'origin', url, target], {
        cwd: parent,
        env,
      });
    } catch (err) {
      resolve({ ok: false, detail: (err as Error)?.message || 'git could not start' });
      return;
    }
    const tooLong = 'The clone took too long and was stopped.';
    // Resolve only once git has exited ('close' waits for every process
    // holding its stderr, so transport helpers too); cleanup runs after that.
    const grace = deps.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    timers.push(
      setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        timers.push(
          setTimeout(() => {
            child.kill('SIGKILL');
            timers.push(
              setTimeout(
                () =>
                  finish({
                    ok: false,
                    stillRunning: true,
                    detail: `${tooLong} git did not exit, so ${target} was left in place; remove it before trying again.`,
                  }),
                grace,
              ),
            );
          }, grace),
        );
      }, deps.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    );
    child.stderr?.on('data', (chunk) => {
      tail = (tail + chunk.toString()).slice(-4000);
      const line = lastProgressLine(chunk.toString());
      if (line) req.onProgress?.(redactSecret(line, req.key));
    });
    child.on('error', (err) => {
      // After a kill request, wait for 'close' instead.
      if (timedOut) return;
      const code = (err as NodeJS.ErrnoException).code;
      finish({
        ok: false,
        detail: code === 'ENOENT' ? 'git is not installed or not on PATH.' : err.message,
      });
    });
    child.on('close', (code) => {
      if (timedOut) return finish({ ok: false, detail: tooLong });
      if (code === 0) return finish({ ok: true });
      const lines = tail
        .split(/[\r\n]+/)
        .map((l) => l.trim())
        .filter(Boolean);
      const fatal = lines.filter((l) => /^(fatal|error|remote):/i.test(l));
      finish({
        ok: false,
        detail: (fatal.length ? fatal : lines.slice(-1)).join(' ') || `git exited with ${code}`,
      });
    });
  });

  if (!result.ok) {
    if (!result.stillRunning) clearDir(target, existedBefore);
    return { ok: false, error: `Could not clone ${url}: ${redactSecret(result.detail, req.key)}` };
  }
  return { ok: true, path: target };
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

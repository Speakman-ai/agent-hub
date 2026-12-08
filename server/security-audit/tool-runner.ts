/**
 * Runs a security scanner binary (gitleaks, Opengrep, Trivy) against an
 * exported repo tree. The tree is untrusted input, so the process gets an argv
 * array (never a shell), a minimal environment with no Hub or cloud secrets,
 * a timeout, and an output cap. This is the raw process layer: it does not
 * isolate the network (the host may not allow network namespaces). Keeping a
 * scan offline is `scanner-exec.ts`'s job, by controlling what each engine
 * is given. Every failure comes back as a typed result: a
 * host without the binary gets `unavailable`, never a throw.
 */

import { spawn, type ChildProcess } from 'child_process';
import os from 'os';

export type ToolFailureReason =
  | 'unavailable'
  | 'timeout'
  | 'aborted'
  | 'output_too_large'
  | 'failed'
  /** The scanner call asked for something the offline sandbox does not allow. */
  | 'rejected';

export type ToolResult =
  | { ok: true; stdout: string; stderr: string; exitCode: number }
  | { ok: false; reason: ToolFailureReason; message: string };

export interface RunToolOptions {
  bin: string;
  args: string[];
  cwd?: string;
  /** Default 10 minutes. */
  timeoutMs?: number;
  /** Cap on stdout + stderr combined. Default 64 MiB. */
  maxOutputBytes?: number;
  signal?: AbortSignal;
  /** Extra variables on top of the minimal base. Secret-looking names are dropped. */
  env?: Record<string, string>;
  /**
   * Exit codes that count as success. gitleaks and Trivy exit non-zero when
   * they find issues, so their callers pass the "findings" code here.
   */
  okExitCodes?: number[];
  /** PATH for the tool instead of {@link TOOL_PATH}, e.g. an empty dir so it can exec nothing. */
  searchPath?: string;
}

export const DEFAULT_TOOL_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_TOOL_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const STDERR_TAIL_CHARS = 2000;
const KILL_GRACE_MS = 5000;

/**
 * Port 9 (discard) on loopback: nothing listens, so a proxied request fails at
 * once. Defence in depth only: clients may bypass proxies (Go does for
 * loopback hosts, ssh never uses them).
 */
const BLACKHOLE_PROXY = 'http://127.0.0.1:9';

const SECRET_ENV_RE =
  /^(AGENT_HUB_|AWS_)|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|PRIVATE/i;
const INHERITED_ENV_KEYS = ['LANG', 'LC_ALL', 'TZ'] as const;
/**
 * Fixed, not inherited: engines exec helpers by name (Trivy runs `git` for
 * git module sources), and the Hub's PATH can hold wrappers or user dirs.
 */
export const TOOL_PATH = '/usr/local/bin:/usr/bin:/bin';

/** Environment for a scanner process: an allowlist, never a copy of the Hub's. */
export function buildToolEnv(
  extra: Record<string, string> = {},
  source: NodeJS.ProcessEnv = process.env,
  searchPath: string = TOOL_PATH,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of INHERITED_ENV_KEYS) {
    const value = source[key];
    if (value) env[key] = value;
  }
  env.PATH = searchPath;
  env.LANG ??= 'C.UTF-8';
  // Tools write settings under HOME; keep that out of both the Hub's home
  // (credentials, gitconfig) and the scanned tree.
  env.HOME = os.tmpdir();
  env.TMPDIR = os.tmpdir();
  env.HTTP_PROXY = BLACKHOLE_PROXY;
  env.HTTPS_PROXY = BLACKHOLE_PROXY;
  env.ALL_PROXY = BLACKHOLE_PROXY;
  env.http_proxy = BLACKHOLE_PROXY;
  env.https_proxy = BLACKHOLE_PROXY;
  env.all_proxy = BLACKHOLE_PROXY;
  env.NO_PROXY = '';
  env.no_proxy = '';
  for (const [key, value] of Object.entries(extra)) {
    if (SECRET_ENV_RE.test(key) || key === 'PATH') continue;
    env[key] = value;
  }
  env.XDG_CONFIG_HOME ??= env.HOME;
  env.XDG_CACHE_HOME ??= env.HOME;
  return env;
}

/** Kill the tool and anything it forked (Opengrep runs a separate core process). */
function killTree(child: ChildProcess): void {
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch {
      // Not a group leader (or already gone): fall back to the direct child.
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // Already exited.
  }
}

function tail(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > STDERR_TAIL_CHARS ? `…${trimmed.slice(-STDERR_TAIL_CHARS)}` : trimmed;
}

export function runTool(opts: RunToolOptions): Promise<ToolResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
  const maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_TOOL_MAX_OUTPUT_BYTES;
  const okExitCodes = opts.okExitCodes ?? [0];
  const name = opts.bin.split('/').pop() || opts.bin;

  if (opts.signal?.aborted) {
    return Promise.resolve({
      ok: false,
      reason: 'aborted',
      message: `${name} was not started: scan aborted`,
    });
  }

  return new Promise<ToolResult>((resolve) => {
    let settled = false;
    let stopReason: { reason: ToolFailureReason; message: string } | null = null;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let timer: NodeJS.Timeout | undefined;
    let child: ChildProcess;

    const finish = (result: ToolResult): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const stop = (reason: ToolFailureReason, message: string): void => {
      if (stopReason || settled) return;
      stopReason = { reason, message };
      const stopped = stopReason;
      killTree(child);
      // A forked helper that escaped the group kill can hold the pipes open and
      // delay 'close' indefinitely; the caller gets its answer regardless.
      setTimeout(() => finish({ ok: false, ...stopped }), KILL_GRACE_MS).unref();
    };

    function onAbort(): void {
      stop('aborted', `${name} killed: scan aborted`);
    }

    try {
      child = spawn(opts.bin, opts.args, {
        cwd: opts.cwd,
        env: buildToolEnv(opts.env, process.env, opts.searchPath),
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        // Own process group so a timeout can take down forked helpers too.
        detached: true,
        windowsHide: true,
      });
    } catch (err) {
      finish(spawnErrorResult(name, err));
      return;
    }

    const onData = (bucket: Buffer[]) => (chunk: Buffer) => {
      if (stopReason) return;
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        stop('output_too_large', `${name} output exceeded ${maxOutputBytes} bytes`);
        return;
      }
      bucket.push(chunk);
    };
    child.stdout?.on('data', onData(stdout));
    child.stderr?.on('data', onData(stderr));

    child.on('error', (err) => finish(spawnErrorResult(name, err)));

    child.on('close', (code: number | null, sig: NodeJS.Signals | null) => {
      if (stopReason) {
        finish({ ok: false, ...stopReason });
        return;
      }
      const out = Buffer.concat(stdout).toString('utf8');
      const errText = Buffer.concat(stderr).toString('utf8');
      if (code !== null && okExitCodes.includes(code)) {
        finish({ ok: true, stdout: out, stderr: errText, exitCode: code });
        return;
      }
      const how = code !== null ? `exited with code ${code}` : `was killed by ${sig ?? 'a signal'}`;
      const detail = tail(errText);
      finish({
        ok: false,
        reason: 'failed',
        message: detail ? `${name} ${how}: ${detail}` : `${name} ${how}`,
      });
    });

    timer = setTimeout(() => stop('timeout', `${name} timed out after ${timeoutMs} ms`), timeoutMs);
    opts.signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function spawnErrorResult(name: string, err: unknown): ToolResult {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT' || code === 'EACCES') {
    return { ok: false, reason: 'unavailable', message: `${name} is not installed on this host` };
  }
  const msg = err instanceof Error ? err.message : String(err);
  return { ok: false, reason: 'failed', message: `${name} could not start: ${msg}` };
}

export type JsonParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: 'failed'; message: string };

/** Parse a tool's JSON report. Empty output is a failure, not an empty report. */
export function parseJsonOutput<T = unknown>(
  stdout: string,
  toolName = 'tool',
): JsonParseResult<T> {
  const text = stdout.trim();
  if (!text) return { ok: false, reason: 'failed', message: `${toolName} produced no JSON output` };
  try {
    return { ok: true, value: JSON.parse(text) as T };
  } catch (err) {
    // Only the position: some engines' messages quote the payload, and a
    // report can hold secrets.
    const msg = err instanceof Error ? err.message : '';
    const at = /position \d+/.exec(msg)?.[0];
    return {
      ok: false,
      reason: 'failed',
      message: `${toolName} output is not valid JSON${at ? ` (${at})` : ''}`,
    };
  }
}

const versionCache = new Map<string, Promise<string | null>>();

/**
 * First line of `<bin> --version`, cached per binary for the process
 * lifetime. Null when the tool is missing or the call fails; a failure is not
 * cached so a later install is picked up.
 */
export function toolVersion(bin: string, args: string[] = ['--version']): Promise<string | null> {
  const key = `${bin}\0${args.join('\0')}`;
  const cached = versionCache.get(key);
  if (cached) return cached;
  const pending = runTool({ bin, args, timeoutMs: 30_000, maxOutputBytes: 64 * 1024 }).then(
    (result) => {
      if (!result.ok) {
        versionCache.delete(key);
        return null;
      }
      const line = (result.stdout.trim() || result.stderr.trim()).split('\n')[0]?.trim();
      return line || null;
    },
  );
  versionCache.set(key, pending);
  return pending;
}

export function resetToolVersionCacheForTests(): void {
  versionCache.clear();
}

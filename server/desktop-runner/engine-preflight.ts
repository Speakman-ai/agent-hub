/**
 * Check that an engine CLI can actually start on this machine before a turn
 * or review uses it.
 *
 * A launcher file on PATH is not enough: npm launchers (Codex, for one) start
 * fine and then fail to start their native binary when the install is
 * incomplete. So the check runs the CLI's version command with a short
 * timeout, then, where the CLI documents one, its sign-in status command:
 * `claude auth status`, `codex login status` and `cursor-agent status` exit
 * non-zero when signed out. A status command this CLI version does not know
 * is not held against it; only output that says "not signed in" is.
 *
 * Results are cached per engine for a short while. A failure is not cached,
 * so a fixed install is picked up on the next try; `invalidate` drops a pass
 * when a real run then failed to start.
 */
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  classifyEngineStartFailure,
  type EngineStartFailureKind,
} from '../../shared/utils/engineStartFailure.js';

export interface EngineBins {
  claude: string;
  cursor: string;
  gemini: string;
  codex: string;
  grok: string;
}

/**
 * How a CLI that started is signed in: its status command said so, an API key
 * is in its environment, or there is no cheap way to tell (no status command,
 * or one that timed out or this version does not know).
 */
export type EngineAuthState = 'signed_in' | 'api_key' | 'unknown';

export type EnginePreflightResult =
  | { ok: true; auth?: EngineAuthState }
  | { ok: false; kind: EngineStartFailureKind; detail: string };

const BIN_KEY: Record<string, keyof EngineBins> = {
  'claude-code': 'claude',
  'cursor-agent': 'cursor',
  'gemini-cli': 'gemini',
  'codex-cli': 'codex',
  'grok-cli': 'grok',
};

/** Documented sign-in status commands; exit 0 means signed in. */
const AUTH_STATUS_ARGS: Record<string, string[]> = {
  'claude-code': ['auth', 'status'],
  'codex-cli': ['login', 'status'],
  'cursor-agent': ['status'],
};

/** An API key in the env signs the CLI in without the login the status command reads. */
const API_KEY_ENV: Record<string, string[]> = {
  'claude-code': ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'],
  'codex-cli': ['OPENAI_API_KEY', 'CODEX_API_KEY'],
  'cursor-agent': ['CURSOR_API_KEY'],
};

const SIGNED_OUT_TEXT =
  /not (logged|signed) in|not authenticated|login required|"loggedIn"\s*:\s*false|please (run )?\S*\s*login/i;

export function binForEngine(engine: string, bins: EngineBins): string | null {
  const key = BIN_KEY[engine];
  return key ? bins[key] || null : null;
}

/** A short id that ties a chat message to the full detail in the desktop log. */
export function failureRef(): string {
  return randomBytes(4).toString('hex');
}

interface RunResult {
  code: number | null;
  output: string;
  errorCode: string | null;
  errorText: string;
  timedOut: boolean;
}

function run(
  spawnFn: typeof nodeSpawn,
  bin: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<RunResult> {
  return new Promise((resolve) => {
    let output = '';
    let settled = false;
    let proc: ChildProcess;
    const finish = (r: Omit<RunResult, 'output'>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...r, output });
    };
    try {
      proc = spawnFn(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      resolve({
        code: null,
        output: '',
        errorCode: e?.code ?? null,
        errorText: String(e?.message ?? err),
        timedOut: false,
      });
      return;
    }
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      finish({ code: null, errorCode: null, errorText: '', timedOut: true });
    }, timeoutMs);
    timer.unref?.();
    const collect = (chunk: Buffer | string) => {
      if (output.length < 16_384) output += chunk.toString();
    };
    proc.stdout?.on('data', collect);
    proc.stderr?.on('data', collect);
    proc.on('error', (err: NodeJS.ErrnoException) =>
      finish({ code: null, errorCode: err.code ?? null, errorText: err.message, timedOut: false }),
    );
    proc.on('close', (code: number | null) =>
      finish({ code, errorCode: null, errorText: '', timedOut: false }),
    );
  });
}

/** Run the checks for one engine once, uncached. */
export async function probeEngine(args: {
  engine: string;
  bins: EngineBins;
  env: NodeJS.ProcessEnv;
  spawn?: typeof nodeSpawn;
  timeoutMs?: number;
}): Promise<EnginePreflightResult> {
  const spawnFn = args.spawn ?? nodeSpawn;
  const timeoutMs = args.timeoutMs ?? 8_000;
  const bin = binForEngine(args.engine, args.bins);
  if (!bin) {
    return { ok: false, kind: 'not_installed', detail: `no CLI path for ${args.engine}` };
  }
  const version = await run(spawnFn, bin, ['--version'], args.env, timeoutMs);
  const detailOf = (r: RunResult, what: string) =>
    `${what} (${bin}): ${
      r.timedOut ? `timed out after ${timeoutMs}ms` : r.errorText || `exit ${r.code}`
    }\n${r.output}`.trim();
  if (version.errorCode || version.timedOut || version.code !== 0) {
    const kind =
      classifyEngineStartFailure({
        code: version.errorCode,
        ownSpawn: !!version.errorCode,
        text: `${version.errorText}\n${version.output}`,
        timedOut: version.timedOut,
      }) ?? 'failed_to_start';
    return { ok: false, kind, detail: detailOf(version, `${bin} --version`) };
  }
  if ((API_KEY_ENV[args.engine] ?? []).some((k) => !!args.env[k])) {
    return { ok: true, auth: 'api_key' };
  }
  const authArgs = AUTH_STATUS_ARGS[args.engine];
  if (!authArgs) return { ok: true, auth: 'unknown' };
  const auth = await run(spawnFn, bin, authArgs, args.env, timeoutMs);
  if (auth.code === 0) return { ok: true, auth: 'signed_in' };
  if (auth.timedOut || auth.errorCode) return { ok: true, auth: 'unknown' };
  if (SIGNED_OUT_TEXT.test(auth.output)) {
    return { ok: false, kind: 'not_signed_in', detail: detailOf(auth, authArgs.join(' ')) };
  }
  return { ok: true, auth: 'unknown' };
}

export interface EnginePreflight {
  check(engine: string): Promise<EnginePreflightResult>;
  /** Forget a cached pass, after a real run of the engine failed to start. */
  invalidate(engine: string): void;
  /** Of `engines`, the ones that pass the check, in order. */
  usable(engines: readonly string[]): Promise<string[]>;
}

export function createEnginePreflight(deps: {
  bins(): EngineBins;
  env(engine: string): NodeJS.ProcessEnv;
  spawn?: typeof nodeSpawn;
  timeoutMs?: number;
  ttlMs?: number;
  now?: () => number;
}): EnginePreflight {
  const ttlMs = deps.ttlMs ?? 60_000;
  const now = deps.now ?? (() => Date.now());
  const passed = new Map<string, { at: number; result: EnginePreflightResult }>();
  const inflight = new Map<string, Promise<EnginePreflightResult>>();

  async function check(engine: string): Promise<EnginePreflightResult> {
    const hit = passed.get(engine);
    if (hit && now() - hit.at < ttlMs) return hit.result;
    const running = inflight.get(engine);
    if (running) return running;
    const p = (async () => {
      let env: NodeJS.ProcessEnv;
      try {
        env = deps.env(engine);
      } catch (err) {
        return {
          ok: false as const,
          kind: 'not_signed_in' as const,
          detail: `could not build the ${engine} environment: ${(err as Error)?.message ?? err}`,
        };
      }
      return probeEngine({
        engine,
        bins: deps.bins(),
        env,
        spawn: deps.spawn,
        timeoutMs: deps.timeoutMs,
      });
    })().then((result) => {
      if (result.ok) passed.set(engine, { at: now(), result });
      else passed.delete(engine);
      return result;
    });
    inflight.set(engine, p);
    try {
      return await p;
    } finally {
      inflight.delete(engine);
    }
  }

  return {
    check,
    invalidate: (engine) => passed.delete(engine),
    async usable(engines) {
      const results = await Promise.all(engines.map((e) => check(e)));
      return engines.filter((_, i) => results[i].ok);
    },
  };
}

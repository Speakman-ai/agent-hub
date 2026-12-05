/**
 * The Codex home a guarded (Landlock) Codex turn runs with.
 *
 * A guarded turn must not be able to change anything in the user's real
 * Codex home: `config.toml` there can name a `notify` command or an MCP
 * server that the user's next normal, unsandboxed turn would run. So the
 * real home gets no Landlock write grant at all. The turn instead runs with
 * `CODEX_HOME` pointing at a shadow home inside its per-turn scratch dir:
 *
 * - Configuration (`*.toml`, AGENTS files, rules, skills, prompts, plugins,
 *   hooks) is symlinked to the real entries. Landlock checks the resolved
 *   path, so writing through a link is refused; replacing a link only
 *   changes the throwaway shadow.
 * - Small runtime files the CLI opens for writing (auth, installation id,
 *   caches) are copies.
 * - Everything else (the SQLite state, logs, shell snapshots) starts empty
 *   and is discarded.
 * - On resume, the thread's rollout file is copied in so Codex finds it.
 *
 * After the turn the Hub copies back only what must persist, after checking
 * it: the resumed thread's rollout when the turn only appended to it, new
 * rollout files for thread ids the real home does not have yet, and
 * auth.json when only its tokens changed for the same account.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { isDeepStrictEqual } from 'util';

/** Configuration Codex loads from its home: linked, so it is read-only. */
const LINKED_NAMES = new Set([
  'AGENTS.md',
  'AGENTS.override.md',
  'rules',
  'skills',
  'prompts',
  'plugins',
  'hooks.json',
]);
const LINKED_RE = /\.toml$/i;

/** Small files the CLI opens for writing: copied, then discarded (auth is checked and kept). */
const COPIED_NAMES = [
  'auth.json',
  'installation_id',
  'models_cache.json',
  '.credentials.json',
  '.sandbox_migration',
  'version.json',
];
const MAX_COPIED_BYTES = 8 * 1024 * 1024;
const MAX_AUTH_BYTES = 1024 * 1024;
const MAX_ROLLOUT_BYTES = 256 * 1024 * 1024;
const MAX_NEW_ROLLOUTS = 16;
// Everything in the shadow home was written by the turn, and copy-back runs
// synchronously on the Hub: every walk and read of it is bounded, and the
// scratch dir is removed asynchronously.
const MAX_SHADOW_ENTRIES = 5000;
const MAX_COPY_BACK_BYTES = 512 * 1024 * 1024;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLLOUT_NAME_RE =
  /^rollout-[0-9T:.-]+-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const DATE_PARTS_RE = [/^\d{4}$/, /^\d{2}$/, /^\d{2}$/];

export interface GuardedCodexHomeOptions {
  /** The thread a resumed turn continues; its rollout is copied in and back. */
  resumeThreadId?: string | null;
  /** Copy rollouts back after the turn (sessions that resume). Off for one-shot turns. */
  keepRollouts?: boolean;
  log?: (msg: string) => void;
}

export interface GuardedPersistResult {
  auth: 'unchanged' | 'updated' | 'refused';
  rolloutsCopied: string[];
  rolloutsRefused: string[];
}

export interface GuardedCodexHome {
  path: string;
  /** Copy back what the turn may persist. Safe to call more than once. */
  persist: () => GuardedPersistResult;
}

interface RolloutFile {
  rel: string;
  uuid: string;
}

/**
 * Rollout files under `<home>/sessions/YYYY/MM/DD/`, without following links.
 * Reads directories incrementally and stops after visiting `maxEntries`
 * entries, so a flooded directory is never loaded whole.
 */
export function listRollouts(home: string, maxEntries = Infinity): RolloutFile[] {
  const out: RolloutFile[] = [];
  let visited = 0;
  const walk = (dir: string, relParts: string[]): void => {
    let handle: fs.Dir;
    try {
      handle = fs.opendirSync(dir, { bufferSize: 64 });
    } catch {
      return;
    }
    try {
      for (let e = handle.readSync(); e; e = handle.readSync()) {
        if (++visited > maxEntries) return;
        const depth = relParts.length;
        if (depth < 3) {
          if (e.isDirectory() && DATE_PARTS_RE[depth]!.test(e.name)) {
            walk(path.join(dir, e.name), [...relParts, e.name]);
            if (visited > maxEntries) return;
          }
          continue;
        }
        const m = ROLLOUT_NAME_RE.exec(e.name);
        if (m && e.isFile()) {
          out.push({ rel: path.join('sessions', ...relParts, e.name), uuid: m[1]!.toLowerCase() });
        }
      }
    } catch {
      /* unreadable entry: stop this dir */
    } finally {
      handle.closeSync();
    }
  };
  walk(path.join(home, 'sessions'), []);
  return out;
}

/** Read a regular file without following a final symlink; null when it is not one or too big. */
function readRegular(file: string, maxBytes: number): Buffer | null {
  return readRegularWithMode(file, maxBytes)?.data ?? null;
}

const READ_CHUNK_BYTES = 1024 * 1024;

/**
 * Read a regular file, at most `maxBytes`: null when it is not a regular
 * file (no symlink, FIFO or device) or holds more. A process the turn left
 * running can still change the file while it is read, so the bound is on
 * the bytes actually read, never on a size from stat.
 */
export function readRegularWithMode(
  file: string,
  maxBytes: number,
): { data: Buffer; mode: number } | null {
  let fd: number;
  try {
    // O_NONBLOCK: a FIFO planted by the turn would otherwise block the open
    // (and the Hub's event loop) until a writer appears, before fstat can reject it.
    fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      // One byte past the limit is enough to know the file is too big.
      const want = Math.min(READ_CHUNK_BYTES, maxBytes + 1 - total);
      if (want <= 0) return null;
      const buf = Buffer.allocUnsafe(want);
      const n = fs.readSync(fd, buf, 0, want, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return null;
      chunks.push(n === want ? buf : buf.subarray(0, n));
    }
    return { data: Buffer.concat(chunks, total), mode: st.mode & 0o777 };
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Replace `dest` with `data` through a temp file and rename, so readers never
 * see half a file. The result keeps the mode of the file it replaces, and is
 * private (0600) when there was none; directories it creates are private too.
 */
function writeAtomic(dest: string, data: Buffer, maxMode: number = 0o600): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  let mode = 0o600;
  try {
    const st = fs.lstatSync(dest);
    if (st.isFile()) mode = st.mode & 0o777;
  } catch {
    /* new file */
  }
  mode &= maxMode;
  const tmp = `${dest}.agent-hub-${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { mode, flag: 'wx' });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, dest);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Token fields a refresh rewrites; each must stay a non-empty string. */
const REFRESHED_TOKEN_KEYS = ['id_token', 'access_token', 'refresh_token'];

/**
 * Whether `next` is a token refresh of `prev`: the same keys everywhere, the
 * same auth mode, API key, account and every other field, and only the
 * refreshed token strings and `last_refresh` changed. A refresh never drops
 * or blanks a credential, so neither does an accepted file.
 */
export function isTokenRefreshOnly(prevText: string, nextText: string): boolean {
  let prev: unknown;
  let next: unknown;
  try {
    prev = JSON.parse(prevText);
    next = JSON.parse(nextText);
  } catch {
    return false;
  }
  if (!isPlainObject(prev) || !isPlainObject(next)) return false;
  if (!sameKeys(prev, next, ['last_refresh'])) return false;
  for (const key of Object.keys(next)) {
    if (key === 'tokens' || key === 'last_refresh') continue;
    if (!isDeepStrictEqual(prev[key], next[key])) return false;
  }
  if ('last_refresh' in next && typeof next.last_refresh !== 'string') return false;
  const pt = prev.tokens;
  const nt = next.tokens;
  if (!isPlainObject(pt) || !isPlainObject(nt)) return false;
  if (!sameKeys(pt, nt, [])) return false;
  if (typeof pt.account_id !== 'string' || !pt.account_id || pt.account_id !== nt.account_id) {
    return false;
  }
  for (const key of Object.keys(nt)) {
    if (REFRESHED_TOKEN_KEYS.includes(key)) {
      if (typeof nt[key] !== 'string' || !nt[key]) return false;
    } else if (!isDeepStrictEqual(pt[key], nt[key])) {
      return false;
    }
  }
  // Something a refresh writes must be there, or this is not a refresh.
  if (!REFRESHED_TOKEN_KEYS.some((k) => typeof pt[k] === 'string' && pt[k])) return false;
  for (const key of ['id_token', 'access_token']) {
    if (key in pt && !isSameAccountJwt(pt[key], nt[key], pt.account_id)) return false;
  }
  // An opaque refresh token keeps its issuer's prefix (`rt.`).
  const prefix = (t: unknown): string | null =>
    typeof t === 'string' ? (/^([a-z]+)\./i.exec(t)?.[1] ?? '') : null;
  return !('refresh_token' in pt) || prefix(pt.refresh_token) === prefix(nt.refresh_token);
}

const OPENAI_AUTH_CLAIM = 'https://api.openai.com/auth';

function jwtParts(
  token: unknown,
): { header: Record<string, unknown>; claims: Record<string, unknown> } | null {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[2]) return null;
  try {
    const header: unknown = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8'));
    const claims: unknown = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
    if (!isPlainObject(header) || !isPlainObject(claims)) return null;
    return { header, claims };
  } catch {
    return null;
  }
}

/**
 * `next` is a JWT for the same issuer, audience, user and ChatGPT account as
 * `prev`, signed with the same algorithm, and not older. The signature is
 * not verified (that needs OpenAI's keys over the network); this refuses
 * malformed tokens and tokens for anyone else.
 */
function isSameAccountJwt(prev: unknown, next: unknown, accountId: string): boolean {
  const a = jwtParts(prev);
  const b = jwtParts(next);
  if (!a || !b) return false;
  if (typeof b.header.alg !== 'string' || b.header.alg.toLowerCase() === 'none') return false;
  if (b.header.alg !== a.header.alg) return false;
  for (const claim of ['iss', 'aud', 'sub']) {
    if (!isDeepStrictEqual(a.claims[claim], b.claims[claim])) return false;
  }
  const auth = b.claims[OPENAI_AUTH_CLAIM];
  if (!isPlainObject(auth) || auth.chatgpt_account_id !== accountId) return false;
  const prevAuth = a.claims[OPENAI_AUTH_CLAIM];
  if (isPlainObject(prevAuth) && prevAuth.chatgpt_user_id !== auth.chatgpt_user_id) return false;
  for (const claim of ['iat', 'exp']) {
    const pv = a.claims[claim];
    const nv = b.claims[claim];
    if (typeof nv !== 'number' || (typeof pv === 'number' && nv < pv)) return false;
  }
  return true;
}

/** Same key set, except `mayAdd` keys may appear in `next` only. */
function sameKeys(
  prev: Record<string, unknown>,
  next: Record<string, unknown>,
  mayAdd: string[],
): boolean {
  for (const key of Object.keys(prev)) if (!(key in next)) return false;
  for (const key of Object.keys(next)) if (!(key in prev) && !mayAdd.includes(key)) return false;
  return true;
}

/**
 * Build the shadow home at `shadowHome` (an empty dir) for the real home
 * `realHome`. The shadow must not sit under the turn's TMPDIR: Codex refuses
 * to set up its helper binaries in a home under the temp dir, and then fails.
 */
export function prepareGuardedCodexHome(
  realHome: string,
  shadowHome: string,
  opts: GuardedCodexHomeOptions = {},
): GuardedCodexHome {
  const log = opts.log ?? ((m: string) => console.warn(m));
  fs.mkdirSync(shadowHome, { recursive: true, mode: 0o700 });

  let names: string[] = [];
  try {
    names = fs.readdirSync(realHome);
  } catch {
    /* no real home yet: the shadow starts empty */
  }
  for (const name of names) {
    if (LINKED_NAMES.has(name) || LINKED_RE.test(name)) {
      fs.symlinkSync(path.join(realHome, name), path.join(shadowHome, name));
    }
  }

  let authSeed: Buffer | null = null;
  for (const name of COPIED_NAMES) {
    const file = readRegularWithMode(path.join(realHome, name), MAX_COPIED_BYTES);
    if (!file) continue;
    if (name === 'auth.json') authSeed = file.data;
    // Keep the mode: Codex sets its own mode on files it opens, and the
    // guarded launcher refuses chmod, so a differing mode fails its startup.
    const dest = path.join(shadowHome, name);
    fs.writeFileSync(dest, file.data, { mode: file.mode });
    fs.chmodSync(dest, file.mode);
  }

  const resumeId =
    opts.resumeThreadId && UUID_RE.test(opts.resumeThreadId)
      ? opts.resumeThreadId.toLowerCase()
      : null;
  const seeded = new Map<string, Buffer>();
  if (resumeId) {
    for (const r of listRollouts(realHome)) {
      if (r.uuid !== resumeId) continue;
      const data = readRegular(path.join(realHome, r.rel), MAX_ROLLOUT_BYTES);
      if (!data) continue;
      const dest = path.join(shadowHome, r.rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, data, { mode: 0o600 });
      seeded.set(r.rel, data);
    }
  }

  const persistAuth = (): GuardedPersistResult['auth'] => {
    if (!authSeed) return 'unchanged';
    const next = readRegular(path.join(shadowHome, 'auth.json'), MAX_AUTH_BYTES);
    if (!next || next.equals(authSeed)) return 'unchanged';
    if (!isTokenRefreshOnly(authSeed.toString('utf8'), next.toString('utf8'))) {
      log('[guarded-codex-home] auth.json changed beyond a token refresh; not copied back');
      return 'refused';
    }
    const real = path.join(realHome, 'auth.json');
    const current = readRegular(real, MAX_AUTH_BYTES);
    if (!current || !current.equals(authSeed)) {
      // Another turn refreshed it meanwhile; its tokens are as new as ours.
      log('[guarded-codex-home] auth.json changed in the real home during the turn; kept that one');
      return 'refused';
    }
    // Never wider than 0600: it holds the user's tokens.
    writeAtomic(real, next, 0o600);
    authSeed = next;
    return 'updated';
  };

  const persistRollouts = (): Pick<GuardedPersistResult, 'rolloutsCopied' | 'rolloutsRefused'> => {
    const copied: string[] = [];
    const refused: string[] = [];
    if (!opts.keepRollouts) return { rolloutsCopied: copied, rolloutsRefused: refused };
    const realUuids = new Set(listRollouts(realHome).map((r) => r.uuid));
    let added = 0;
    let budget = MAX_COPY_BACK_BYTES;
    for (const r of listRollouts(shadowHome, MAX_SHADOW_ENTRIES)) {
      const dest = path.join(realHome, r.rel);
      const seed = seeded.get(r.rel);
      // A thread this turn started: never one the real home already has.
      // Decided before reading, so refused files cost nothing.
      if (!seed && (realUuids.has(r.uuid) || fs.existsSync(dest) || added >= MAX_NEW_ROLLOUTS)) {
        refused.push(r.rel);
        continue;
      }
      const data = readRegular(path.join(shadowHome, r.rel), Math.min(MAX_ROLLOUT_BYTES, budget));
      if (!data) {
        refused.push(r.rel);
        continue;
      }
      budget -= data.length;
      if (seed) {
        if (data.equals(seed)) continue;
        const current = readRegular(dest, MAX_ROLLOUT_BYTES);
        // Only appends to the resumed thread, onto a file nobody else changed.
        if (
          !current ||
          !current.equals(seed) ||
          data.length < seed.length ||
          !data.subarray(0, seed.length).equals(seed)
        ) {
          refused.push(r.rel);
          continue;
        }
        writeAtomic(dest, data, 0o777);
        seeded.set(r.rel, data);
        copied.push(r.rel);
        continue;
      }
      writeAtomic(dest, data, 0o777);
      realUuids.add(r.uuid);
      seeded.set(r.rel, data);
      added++;
      copied.push(r.rel);
    }
    if (refused.length) {
      const shown = refused.slice(0, 5).join(', ');
      const more = refused.length > 5 ? ` and ${refused.length - 5} more` : '';
      log(`[guarded-codex-home] rollouts not copied back: ${shown}${more}`);
    }
    return { rolloutsCopied: copied, rolloutsRefused: refused };
  };

  return {
    path: shadowHome,
    persist: () => {
      let auth: GuardedPersistResult['auth'] = 'refused';
      try {
        auth = persistAuth();
      } catch (err) {
        log(`[guarded-codex-home] auth copy-back failed: ${String(err)}`);
      }
      let rollouts: Pick<GuardedPersistResult, 'rolloutsCopied' | 'rolloutsRefused'> = {
        rolloutsCopied: [],
        rolloutsRefused: [],
      };
      try {
        rollouts = persistRollouts();
      } catch (err) {
        log(`[guarded-codex-home] rollout copy-back failed: ${String(err)}`);
      }
      return { auth, ...rollouts };
    },
  };
}

/**
 * Reads the installed version of an engine CLI (`<bin> --version`).
 *
 * Kept apart from `engine-cli-version.ts` so tests can mock this module and
 * never run a real CLI. Results are cached per binary and re-read when the
 * file behind the path changes (`claude update` swaps the symlink target) or
 * after a short TTL, so an upgrade is picked up without a Hub restart.
 */
import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';

const PROBE_TIMEOUT_MS = 5_000;
const CACHE_TTL_MS = 5 * 60_000;

interface CacheEntry {
  fingerprint: string;
  version: string | null;
  at: number;
}

const cache = new Map<string, CacheEntry>();

function fingerprintOf(bin: string): string {
  try {
    const st = statSync(bin);
    return `${st.ino}:${st.size}:${st.mtimeMs}`;
  } catch {
    return 'missing';
  }
}

/** First `x.y.z` in the CLI's version output, e.g. "2.1.281 (Claude Code)". */
export function parseCliVersionOutput(output: string): string | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(output);
  return m ? `${m[1]}.${m[2]}.${m[3]}` : null;
}

function runVersion(bin: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(bin, ['--version'], { timeout: PROBE_TIMEOUT_MS }, (err, stdout, stderr) => {
      if (err) return resolve(null);
      resolve(parseCliVersionOutput(`${stdout}\n${stderr}`));
    });
  });
}

/**
 * Installed version of the CLI at `bin`, or null when it cannot be read.
 * A null result never blocks a turn: the caller treats it as "unknown".
 */
export async function probeEngineCliVersion(bin: string): Promise<string | null> {
  const fingerprint = fingerprintOf(bin);
  const hit = cache.get(bin);
  if (hit && hit.fingerprint === fingerprint && Date.now() - hit.at < CACHE_TTL_MS) {
    return hit.version;
  }
  const version = await runVersion(bin);
  cache.set(bin, { fingerprint, version, at: Date.now() });
  return version;
}

/** Drop cached versions, e.g. after an error proved the cache wrong. */
export function forgetEngineCliVersion(bin?: string): void {
  if (bin) cache.delete(bin);
  else cache.clear();
}

/**
 * Pinned TLA+ tools (TLC model checker) used by `npm run verify:formal`.
 *
 * The jar is downloaded from the official tlaplus GitHub release, checked
 * against the sha256 recorded here, and cached under the gitignored
 * `.cache/formal/` directory at the repo root. Nothing is installed globally.
 *
 * Bumping: pick a release from https://github.com/tlaplus/tlaplus/releases,
 * download its tla2tools.jar, record the version and `sha256sum` below, then
 * rerun `npm run verify:formal`. v1.7.4 is the newest non-prerelease build;
 * the `rolling` and v1.8.0 tags are prereleases whose assets can be replaced.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const TLA2TOOLS_PIN = {
  version: '1.7.4',
  url: 'https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar',
  sha256: '936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88',
  /** Oldest Java release this TLC build runs on. */
  minJavaMajor: 11,
} as const;

export interface Tla2ToolsPin {
  version: string;
  url: string;
  sha256: string;
}

export class ChecksumMismatchError extends Error {
  constructor(
    readonly source: string,
    readonly expected: string,
    readonly actual: string,
  ) {
    super(
      `tla2tools.jar checksum mismatch for ${source}\n` +
        `  expected sha256 ${expected}\n` +
        `  actual   sha256 ${actual}\n` +
        'Refusing to use it. If the pin was bumped on purpose, update TLA2TOOLS_PIN in server/formal/tla2tools.ts.',
    );
    this.name = 'ChecksumMismatchError';
  }
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Default cache location: `<repoRoot>/.cache/formal/tla2tools-<version>.jar`.
 * Always absolute: TLC runs with each model directory as its cwd, so a
 * relative `-cp` would resolve under the model instead of the cache.
 */
export function cachedJarPath(repoRoot: string, pin: Tla2ToolsPin = TLA2TOOLS_PIN): string {
  const override = process.env.AGENT_HUB_FORMAL_CACHE_DIR;
  const dir = override ? resolve(override) : join(resolve(repoRoot), '.cache', 'formal');
  return join(dir, `tla2tools-${pin.version}.jar`);
}

export type FetchLike = (url: string) => Promise<{
  ok: boolean;
  status: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

export interface EnsureJarOptions {
  repoRoot: string;
  pin?: Tla2ToolsPin;
  fetchImpl?: FetchLike;
  log?: (line: string) => void;
}

/**
 * Return the path of a verified tla2tools.jar, downloading it on a cache miss.
 * A cached file whose hash no longer matches the pin is discarded and fetched
 * again; a downloaded file that does not match throws ChecksumMismatchError
 * and is never written to the cache.
 */
export async function ensureTla2Tools(opts: EnsureJarOptions): Promise<string> {
  const pin = opts.pin ?? TLA2TOOLS_PIN;
  const log = opts.log ?? (() => {});
  const fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  const target = cachedJarPath(opts.repoRoot, pin);

  if (existsSync(target)) {
    const actual = sha256Hex(readFileSync(target));
    if (actual === pin.sha256) return target;
    log(`Cached ${target} does not match the pinned sha256; downloading again.`);
  }

  log(`Downloading tla2tools.jar v${pin.version} from ${pin.url}`);
  const res = await fetchImpl(pin.url);
  if (!res.ok) throw new Error(`Downloading ${pin.url} failed with HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const actual = sha256Hex(bytes);
  if (actual !== pin.sha256) throw new ChecksumMismatchError(pin.url, pin.sha256, actual);

  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, bytes);
  renameSync(tmp, target);
  log(`Cached verified jar at ${target}`);
  return target;
}

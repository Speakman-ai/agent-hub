/**
 * Version comparison + DMG download URL helpers.
 *
 * Used by the "update available" flow in the Electron desktop app: when the
 * server we're connected to reports a newer version than the client bundle,
 * we prompt the user to download a fresh DMG from S3.
 *
 * We don't need strict semver precedence (prerelease tag ordering etc.) — the
 * DMG we publish is a stable release, so a simple MAJOR.MINOR.PATCH numeric
 * compare is sufficient. Prerelease / build suffixes are stripped before
 * comparison.
 */

import { importMetaEnv } from './importMetaEnv';
import { trimTrailingSlashes } from '@shared/utils/trimTrailingSlashes';

/**
 * Resolve the release/update bucket base URL from the build-time
 * `VITE_RELEASE_BUCKET_BASE` env (trailing slashes stripped). Returns '' when
 * unset — a self-hosted build points at no vendor bucket, so the desktop
 * update-download flow is simply not offered.
 */
export function resolveReleaseBucketBase(env: any = importMetaEnv()) {
  return trimTrailingSlashes(env?.VITE_RELEASE_BUCKET_BASE);
}

const S3_BUCKET_BASE = resolveReleaseBucketBase();

/**
 * Root of the published release bucket (trailing slash), or '' when no release
 * bucket is configured. Use this when we want to point the user at "all
 * releases" rather than a specific DMG — e.g. the General settings download
 * link, or the desktop update card fallback when no platform-specific DMG
 * exists. Callers must treat '' as "no releases published" and hide the link.
 */
export const RELEASE_BUCKET_ROOT = S3_BUCKET_BASE ? `${S3_BUCKET_BASE}/` : '';

/**
 * Parse a version string into a `[major, minor, patch]` tuple of numbers.
 * Returns `null` for inputs that aren't parseable — callers should treat
 * `null` as "unknown, do not compare" rather than falling through to 0.0.0.
 *
 * Tolerant of a leading `v` / `V` prefix and of prerelease / build suffixes
 * (`-beta.1`, `+sha.abc`) which are stripped.
 */
function parseVersion(input: any) {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;
  const stripped = trimmed.replace(/^[vV]/, '').split(/[-+]/)[0];
  const parts = stripped.split('.');
  if (parts.length < 3) return null;
  const nums = parts.slice(0, 3).map((p: any) => {
    const n = Number(p);
    return Number.isFinite(n) && /^\d+$/.test(p) ? n : NaN;
  });
  if (nums.some((n: any) => Number.isNaN(n))) return null;
  return nums;
}

/**
 * Compare two semver-ish version strings.
 * Returns -1 if a < b, 0 if equal, 1 if a > b.
 * Unparseable inputs yield 0 — we treat unknown versions as "equal" so the
 * caller never spuriously prompts the user based on garbage data.
 */
export function compareSemver(a: any, b: any) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] < pb[i]) return -1;
    if (pa[i] > pb[i]) return 1;
  }
  return 0;
}

/** macOS CPU architectures we publish DMGs for. */
export type MacDmgArch = 'arm64' | 'x64';

/**
 * Build the S3 download URL for a specific version + platform + arch.
 *
 *   darwin + arm64 → https://…/v1.2.3/Agent%20Hub-1.2.3-arm64.dmg
 *   darwin + x64   → https://…/v1.2.3/Agent%20Hub-1.2.3.dmg
 *   anything else  → null (we only publish macOS DMGs today)
 *
 * Unknown / undefined arch on darwin defaults to **arm64**. Every Mac sold
 * since 2020 is Apple Silicon, and the Intel DMG does run on those machines —
 * under Rosetta, where Electron, the renderer, and the embedded tsx server are
 * all translated and noticeably slow. Defaulting the other way used to steer
 * Apple Silicon users onto that build whenever the arch was unknown. Only an
 * explicit `x64` picks the Intel DMG.
 */
export function buildDmgDownloadUrl({ version, platform, arch }: any = {}) {
  if (platform !== 'darwin') return null;
  if (typeof version !== 'string' || !version.trim()) return null;
  const base = resolveReleaseBucketBase();
  if (!base) return null; // no release bucket configured → no direct download
  const v = version.trim().replace(/^[vV]/, '');
  const suffix = arch === 'x64' ? '' : '-arm64';
  const filename = `Agent%20Hub-${encodeURIComponent(v)}${suffix}.dmg`;
  return `${base}/v${encodeURIComponent(v)}/${filename}`;
}

/**
 * The installer an install that cannot update itself should download:
 *
 *   darwin       → the DMG for its arch (see buildDmgDownloadUrl)
 *   win32        → https://…/v1.2.3/Agent%20Hub-1.2.3-x64-setup.exe
 *   linux x64    → https://…/v1.2.3/Agent%20Hub-1.2.3-amd64.deb
 *   anything else → null (nothing published)
 *
 * Windows always gets the x64 installer: it is the only one published, and
 * Windows on Arm runs it under emulation. On Linux the AppImage updates
 * itself, so an install shown this link is a deb (or unpacked) one.
 */
export function buildInstallerDownloadUrl({ version, platform, arch }: any = {}) {
  if (platform === 'darwin') return buildDmgDownloadUrl({ version, platform, arch });
  if (platform !== 'win32' && platform !== 'linux') return null;
  if (platform === 'linux' && arch && arch !== 'x64') return null;
  if (typeof version !== 'string' || !version.trim()) return null;
  const base = resolveReleaseBucketBase();
  if (!base) return null;
  const v = version.trim().replace(/^[vV]/, '');
  const name = platform === 'win32' ? `Agent Hub-${v}-x64-setup.exe` : `Agent Hub-${v}-amd64.deb`;
  return `${base}/v${encodeURIComponent(v)}/${encodeURIComponent(name)}`;
}

/**
 * Build the desktop download URL for the release represented by the current
 * web bundle. Browser user agents do not expose the Mac CPU architecture, so
 * the default is Apple Silicon; pass `arch: 'x64'` for the Intel link.
 */
export function buildLatestDmgDownloadUrl({ arch }: { arch?: MacDmgArch } = {}) {
  return buildDmgDownloadUrl({
    version: importMetaEnv()?.VITE_APP_VERSION,
    platform: 'darwin',
    arch,
  });
}

/** Exposed for testing. Not part of the public API. */
export const __test = { parseVersion, S3_BUCKET_BASE, RELEASE_BUCKET_ROOT };

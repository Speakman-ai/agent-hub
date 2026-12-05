import { releaseBucketBaseUrl, UPDATE_FEED_PREFIX } from './update-feed.mjs';

/**
 * The code-server build Code mode downloads: our own build (editor-build/),
 * pinned by file name, SHA-256 and size so a first launch fetches exactly the
 * bytes published by .github/workflows/editor-build.yml.
 *
 * The bucket those files live in is not written here: its name embeds the
 * AWS account id, which stays out of the repo. A packaged app takes it from
 * the update feed the release scripts bake into app-update.yml (see
 * resolveEditorDownloadBase). Whatever serves the bytes, they must match the
 * hash below.
 *
 * To point the app at a new build, run
 * `node editor-build/scripts/editor-build.mjs release-ts manifest.json` on the
 * published manifest and paste the output over the constants below.
 */

// The upstream code-server release our build starts from, our build revision
// on top of it (`revision` in editor-build/upstream.json), and the files.
export const CODE_SERVER_UPSTREAM_VERSION = '4.146.0';
export const CODE_SERVER_REVISION = 2;

export const CODE_SERVER_ASSETS: Record<CodeServerTarget, CodeServerAsset> = {
  'darwin-arm64': {
    name: 'code-server-4.146.0-ah2-macos-arm64.tar.gz',
    sha256: '3e7aa029e9a4c3537b0575c946bd3b9d7efcf9ff015736b2bc8f99558ab4c023',
    size: 198855181,
  },
  'darwin-x64': {
    name: 'code-server-4.146.0-ah2-macos-amd64.tar.gz',
    sha256: '32de9e6b9693962320bbabaabc963501cdd1fcf3009af04248d662c44c686392',
    size: 216662547,
  },
  'linux-arm64': {
    name: 'code-server-4.146.0-ah2-linux-arm64.tar.gz',
    sha256: '53a8b4da8225e845cde82d8dc154f498daabed7335f8b2575a718691eddcbc26',
    size: 210314985,
  },
  'linux-x64': {
    name: 'code-server-4.146.0-ah2-linux-amd64.tar.gz',
    sha256: '4035380e30f027a5b8653c4094974bfa598a3f587900ad33c7c4ddd3643dc348',
    size: 209136054,
  },
  'win32-x64': {
    name: 'code-server-4.146.0-ah2-windows-amd64.tar.gz',
    sha256: '7aa3d840d63d99069e125bb53b6f5f2f818f8fc8e650fb58186f60659af796f0',
    size: 198145480,
  },
};

/** `<upstream>-ah<revision>`; also the install directory name under userData. */
export const CODE_SERVER_VERSION = `${CODE_SERVER_UPSTREAM_VERSION}-ah${CODE_SERVER_REVISION}`;

/** Key prefix of the published builds in the release bucket. */
export const CODE_SERVER_RELEASE_PREFIX = 'code-server';

/**
 * Developer override for unpackaged runs: the https root of a bucket (or any
 * server) laid out like the release bucket. Packaged builds ignore it.
 */
export const EDITOR_DOWNLOAD_BASE_ENV = 'AGENT_HUB_EDITOR_DOWNLOAD_BASE';

export type CodeServerTarget =
  | 'darwin-arm64'
  | 'darwin-x64'
  | 'linux-arm64'
  | 'linux-x64'
  | 'win32-x64';

export interface CodeServerAsset {
  /** File name under `code-server/<version>/` in the release bucket. */
  name: string;
  sha256: string;
  /** Bytes, used for progress when the response has no Content-Length. */
  size: number;
}

/** Where to fetch an asset from a release bucket root. */
export function codeServerAssetUrl(baseUrl: string, asset: CodeServerAsset): string {
  return `${baseUrl.replace(/\/+$/, '')}/${CODE_SERVER_RELEASE_PREFIX}/${CODE_SERVER_VERSION}/${asset.name}`;
}

export type EditorDownloadBase =
  | { configured: true; baseUrl: string; source: 'release-feed' | 'env' }
  | { configured: false; reason: string };

export const EDITOR_NOT_CONFIGURED_REASON =
  "Code mode's editor is not configured in this build: it was built without the release bucket (AGENT_HUB_RELEASE_BUCKET), so the app does not know where to download the editor from.";

/**
 * A bucket root URL, or null. https only, except plain http to a loopback
 * host for a developer serving the files locally. No credentials, query or
 * fragment.
 */
export function normalizeDownloadBase(raw: string | undefined | null): string | null {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  return url.href.replace(/\/+$/, '');
}

/**
 * The release bucket root a packaged app was built for, from its update feed
 * URL (`<bucket root>/desktop/stable`, written into app-update.yml by the
 * release scripts). Null for any other shape.
 */
export function downloadBaseFromFeedUrl(feedUrl: string | null): string | null {
  if (!feedUrl) return null;
  const suffix = `/${UPDATE_FEED_PREFIX}`;
  const trimmed = feedUrl.replace(/\/+$/, '');
  if (!trimmed.endsWith(suffix)) return null;
  const base = normalizeDownloadBase(trimmed.slice(0, -suffix.length));
  // `.invalid` is the placeholder feed of a build made without the release scripts.
  if (!base || !base.startsWith('https://') || new URL(base).hostname.endsWith('.invalid')) {
    return null;
  }
  return base;
}

/**
 * Where this app downloads the editor from.
 *
 * - Packaged: the bucket the release scripts baked in (the update feed's
 *   root). The launch environment is never read, as for the updater. A
 *   build made without the release scripts has no feed and reports that the
 *   editor is not configured.
 * - Unpackaged (`npm run dev:local`): `AGENT_HUB_EDITOR_DOWNLOAD_BASE`, else
 *   the bucket from `AGENT_HUB_RELEASE_BUCKET` / `AGENT_HUB_RELEASE_REGION`.
 *
 * Never a guessed default: an unconfigured build fails with a readable
 * message, and the session opens in chat.
 */
export function resolveEditorDownloadBase(input: {
  isPackaged: boolean;
  /** resolvePackagedFeedUrl(); null when the build has no feed. */
  packagedFeedUrl: string | null;
  env: NodeJS.ProcessEnv;
}): EditorDownloadBase {
  if (input.isPackaged) {
    const base = downloadBaseFromFeedUrl(input.packagedFeedUrl);
    return base
      ? { configured: true, baseUrl: base, source: 'release-feed' }
      : { configured: false, reason: EDITOR_NOT_CONFIGURED_REASON };
  }
  const override = input.env[EDITOR_DOWNLOAD_BASE_ENV];
  if (typeof override === 'string' && override.trim()) {
    const base = normalizeDownloadBase(override);
    return base
      ? { configured: true, baseUrl: base, source: 'env' }
      : {
          configured: false,
          reason: `${EDITOR_DOWNLOAD_BASE_ENV} must be an https URL (or http to localhost) with no credentials, query or fragment.`,
        };
  }
  if ((input.env.AGENT_HUB_RELEASE_BUCKET ?? '').trim()) {
    const base = normalizeDownloadBase(releaseBucketBaseUrl(input.env));
    if (base) return { configured: true, baseUrl: base, source: 'env' };
  }
  return {
    configured: false,
    reason: `${EDITOR_NOT_CONFIGURED_REASON} For a development run, set ${EDITOR_DOWNLOAD_BASE_ENV} or AGENT_HUB_RELEASE_BUCKET.`,
  };
}

/**
 * Release target for a Node platform/arch pair, or null when code-server has
 * no build for it. Pass the effective arch (see effective-arch.ts) so an Intel
 * build of the app on Apple Silicon still gets the arm64 editor.
 */
export function codeServerTarget(platform: string, arch: string): CodeServerTarget | null {
  const key = `${platform}-${arch}`;
  return Object.prototype.hasOwnProperty.call(CODE_SERVER_ASSETS, key)
    ? (key as CodeServerTarget)
    : null;
}

/**
 * Architecture of the editor to run. macOS prefers the native arm64 editor
 * when an Intel build runs under Rosetta. Windows on Arm runs the x64 app
 * under emulation, and code-server has no Windows arm64 build, so the x64
 * editor runs under the same emulation.
 */
export function codeServerArch(
  platform: string,
  processArch: string,
  runningUnderArm64Translation: boolean | undefined,
): string {
  return platform !== 'win32' && runningUnderArm64Translation ? 'arm64' : processArch;
}

export type CodeModeSupport = { supported: true } | { supported: false; reason: string };

/**
 * Whether Code mode can run here. Where it cannot, the app hides it instead
 * of failing when a session opens.
 */
export function codeModeSupport(platform: string, arch: string): CodeModeSupport {
  if (codeServerTarget(platform, arch)) return { supported: true };
  return {
    supported: false,
    reason: `Code mode is not available on ${platform} ${arch}: the code editor has no build for it.`,
  };
}

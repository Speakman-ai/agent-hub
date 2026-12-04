/**
 * The code-server release Code mode downloads. Pinned by version and SHA-256
 * so a first launch fetches exactly the bytes reviewed here.
 *
 * Coder's standalone tarballs bundle their own Node, so the user installs
 * nothing. The hashes are the per-asset digests GitHub publishes on the
 * release (`gh api repos/coder/code-server/releases/tags/v<version>`).
 * To bump: change the version, then copy each tarball's digest from that
 * response, and confirm the Windows asset still ships `lib/node.exe`.
 */

export const CODE_SERVER_VERSION = '4.146.0';

export type CodeServerTarget =
  | 'darwin-arm64'
  | 'darwin-x64'
  | 'linux-arm64'
  | 'linux-x64'
  | 'win32-x64';

export interface CodeServerAsset {
  /** Release asset file name. */
  name: string;
  url: string;
  sha256: string;
  /** Bytes, used for progress when the response has no Content-Length. */
  size: number;
}

function asset(os: string, arch: string, sha256: string, size: number): CodeServerAsset {
  const name = `code-server-${CODE_SERVER_VERSION}-${os}-${arch}.tar.gz`;
  return {
    name,
    url: `https://github.com/coder/code-server/releases/download/v${CODE_SERVER_VERSION}/${name}`,
    sha256,
    size,
  };
}

export const CODE_SERVER_ASSETS: Record<CodeServerTarget, CodeServerAsset> = {
  'darwin-arm64': asset(
    'macos',
    'arm64',
    'aaf5fc548965bf9d9142951083877ac7391e13d1b4df3d2dbcfd739231250ea3',
    247022529,
  ),
  'darwin-x64': asset(
    'macos',
    'amd64',
    '57f4df733efc49651c7174eb32cf165c355e56aa96d307bfec5b482d33bfcbb3',
    270040616,
  ),
  'linux-arm64': asset(
    'linux',
    'arm64',
    '3df88f7f1feecce3583ab0109c5f6bf14f90ae3a44939b4257ccd9850ef37a6e',
    266539939,
  ),
  'linux-x64': asset(
    'linux',
    'amd64',
    'cf7e82ca5fe1df664d43a43d900c3c9710f8f3403a5e8d0e18f6a12d10d7401b',
    266502310,
  ),
  'win32-x64': asset(
    'windows',
    'amd64',
    'd56dd8cbd4db4df00d3004fb1d37ca473f0f47dfff7b2d212993ab53a55e46bb',
    249230679,
  ),
};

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

import {
  CODE_SERVER_ASSETS,
  CODE_SERVER_VERSION,
  codeServerTarget,
} from './code-server-release.js';

// Every platform/arch Code mode promises to run on. Removing one from the
// pinned table must be a deliberate edit here too.
const REQUIRED_TARGETS = [
  ['darwin', 'arm64', 'macos-arm64'],
  ['darwin', 'x64', 'macos-amd64'],
  ['linux', 'x64', 'linux-amd64'],
  ['linux', 'arm64', 'linux-arm64'],
  ['win32', 'x64', 'windows-amd64'],
] as const;

describe('code-server release pins', () => {
  it.each(REQUIRED_TARGETS)('pins %s %s', (platform, arch, assetSuffix) => {
    const target = codeServerTarget(platform, arch);
    expect(target).toBe(`${platform}-${arch}`);
    const asset = CODE_SERVER_ASSETS[target!];
    expect(asset.name).toBe(`code-server-${CODE_SERVER_VERSION}-${assetSuffix}.tar.gz`);
    expect(asset.url).toBe(
      `https://github.com/coder/code-server/releases/download/v${CODE_SERVER_VERSION}/${asset.name}`,
    );
    expect(asset.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(asset.size).toBeGreaterThan(0);
  });

  it('pins a distinct hash per asset', () => {
    const hashes = Object.values(CODE_SERVER_ASSETS).map((a) => a.sha256);
    expect(new Set(hashes).size).toBe(hashes.length);
  });

  it('has no build for unsupported pairs', () => {
    expect(codeServerTarget('win32', 'arm64')).toBeNull();
    expect(codeServerTarget('linux', 'ia32')).toBeNull();
    expect(codeServerTarget('freebsd', 'x64')).toBeNull();
    expect(codeServerTarget('linux', 'toString')).toBeNull();
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  compareSemver,
  buildDmgDownloadUrl,
  buildInstallerDownloadUrl,
  buildLatestDmgDownloadUrl,
  RELEASE_BUCKET_ROOT,
  resolveReleaseBucketBase,
} from './version';

// Reference bucket a build opts into via VITE_RELEASE_BUCKET_BASE. The default
// (unset env) is empty so a self-hosted build points at no vendor bucket.
const BASE = 'https://releases.example.test';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('resolveReleaseBucketBase', () => {
  it('is empty (no releases) when the env var is unset', () => {
    expect(resolveReleaseBucketBase({})).toBe('');
    expect(resolveReleaseBucketBase(null)).toBe('');
  });

  it('reads VITE_RELEASE_BUCKET_BASE and strips trailing slashes', () => {
    expect(resolveReleaseBucketBase({ VITE_RELEASE_BUCKET_BASE: `${BASE}/` })).toBe(BASE);
    expect(resolveReleaseBucketBase({ VITE_RELEASE_BUCKET_BASE: `  ${BASE}  ` })).toBe(BASE);
  });
});

describe('RELEASE_BUCKET_ROOT', () => {
  it('is empty by default (no release bucket configured at build time)', () => {
    expect(RELEASE_BUCKET_ROOT!).toBe('');
  });

  it('shares the same origin as buildDmgDownloadUrl output when configured', () => {
    vi.stubEnv('VITE_RELEASE_BUCKET_BASE', BASE);
    const dmg = buildDmgDownloadUrl({ version: '1.4.2', platform: 'darwin', arch: 'arm64' });
    expect(dmg!.startsWith(`${BASE}/`)).toBe(true);
  });
});

describe('compareSemver', () => {
  const cases = [
    // equal
    ['1.2.3', '1.2.3', 0],
    ['v1.2.3', '1.2.3', 0],
    ['V1.2.3', 'v1.2.3', 0],
    ['1.2.3-beta.1', '1.2.3', 0], // prerelease stripped
    ['1.2.3+build.5', '1.2.3', 0], // build stripped
    // a < b
    ['1.2.3', '1.2.4', -1],
    ['1.2.3', '1.3.0', -1],
    ['1.2.3', '2.0.0', -1],
    ['1.2.9', '1.3.0', -1],
    ['0.9.0', '1.0.0', -1],
    // a > b
    ['1.2.4', '1.2.3', 1],
    ['1.3.0', '1.2.9', 1],
    ['2.0.0', '1.99.99', 1],
    // numeric (not lexicographic) compare
    ['1.2.10', '1.2.9', 1],
    ['1.10.0', '1.9.0', 1],
  ];

  for (const [a, b, expected] of cases) {
    it(`compareSemver(${JSON.stringify(a)}, ${JSON.stringify(b)}) === ${expected}`, () => {
      expect(compareSemver(a, b)).toBe(expected);
    });
  }

  describe('invalid inputs return 0 (treat as equal)', () => {
    const invalid = [null, undefined, '', '   ', 'not-a-version', '1', '1.2', 'a.b.c', 42, {}];
    for (const bad of invalid) {
      it(`compareSemver(${JSON.stringify(bad)}, '1.2.3') === 0`, () => {
        expect(compareSemver(bad, '1.2.3')).toBe(0);
      });
      it(`compareSemver('1.2.3', ${JSON.stringify(bad)}) === 0`, () => {
        expect(compareSemver('1.2.3', bad)).toBe(0);
      });
    }
  });
});

describe('buildInstallerDownloadUrl', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_RELEASE_BUCKET_BASE', BASE);
  });

  it('links Windows to the x64 installer, also on Windows on Arm', () => {
    for (const arch of ['x64', 'arm64', undefined]) {
      expect(buildInstallerDownloadUrl({ version: 'v1.4.2', platform: 'win32', arch })).toBe(
        `${BASE}/v1.4.2/Agent%20Hub-1.4.2-x64-setup.exe`,
      );
    }
  });

  it('links Linux x64 to the deb, the install that does not update itself', () => {
    expect(buildInstallerDownloadUrl({ version: '1.4.2', platform: 'linux', arch: 'x64' })).toBe(
      `${BASE}/v1.4.2/Agent%20Hub-1.4.2-amd64.deb`,
    );
    expect(
      buildInstallerDownloadUrl({ version: '1.4.2', platform: 'linux', arch: 'arm64' }),
    ).toBeNull();
  });

  it('keeps the DMG for macOS and nothing for other platforms', () => {
    expect(buildInstallerDownloadUrl({ version: '1.4.2', platform: 'darwin', arch: 'x64' })).toBe(
      `${BASE}/v1.4.2/Agent%20Hub-1.4.2.dmg`,
    );
    expect(buildInstallerDownloadUrl({ version: '1.4.2', platform: 'freebsd' })).toBeNull();
  });
});

describe('buildDmgDownloadUrl', () => {
  it('returns null when no release bucket is configured (self-hosted default)', () => {
    // env unstubbed → VITE_RELEASE_BUCKET_BASE unset
    expect(buildDmgDownloadUrl({ version: '1.4.2', platform: 'darwin', arch: 'arm64' })).toBeNull();
  });

  describe('with a configured release bucket', () => {
    beforeEach(() => {
      vi.stubEnv('VITE_RELEASE_BUCKET_BASE', BASE);
    });

    it('returns the arm64 URL on darwin + arm64', () => {
      expect(buildDmgDownloadUrl({ version: '1.4.2', platform: 'darwin', arch: 'arm64' })).toBe(
        `${BASE}/v1.4.2/Agent%20Hub-1.4.2-arm64.dmg`,
      );
    });

    it('returns the x64 URL on darwin + x64', () => {
      expect(buildDmgDownloadUrl({ version: '1.4.2', platform: 'darwin', arch: 'x64' })).toBe(
        `${BASE}/v1.4.2/Agent%20Hub-1.4.2.dmg`,
      );
    });

    it('defaults to the arm64 URL when arch is undefined on darwin', () => {
      // Apple Silicon is the default: the Intel DMG runs there under Rosetta
      // and is noticeably slower, so an unknown arch must not steer users to it.
      expect(buildDmgDownloadUrl({ version: '1.4.2', platform: 'darwin' })).toBe(
        `${BASE}/v1.4.2/Agent%20Hub-1.4.2-arm64.dmg`,
      );
    });

    it('defaults to the arm64 URL for an unrecognized arch on darwin', () => {
      expect(buildDmgDownloadUrl({ version: '1.4.2', platform: 'darwin', arch: 'mips' })).toBe(
        `${BASE}/v1.4.2/Agent%20Hub-1.4.2-arm64.dmg`,
      );
    });

    it('strips a leading v prefix from the version', () => {
      expect(buildDmgDownloadUrl({ version: 'v1.4.2', platform: 'darwin', arch: 'arm64' })).toBe(
        `${BASE}/v1.4.2/Agent%20Hub-1.4.2-arm64.dmg`,
      );
    });
  });

  it('returns null on non-darwin platforms (we only publish DMGs today)', () => {
    expect(buildDmgDownloadUrl({ version: '1.4.2', platform: 'win32', arch: 'x64' })).toBeNull();
    expect(buildDmgDownloadUrl({ version: '1.4.2', platform: 'linux', arch: 'x64' })).toBeNull();
    expect(
      buildDmgDownloadUrl({ version: '1.4.2', platform: undefined, arch: 'arm64' }),
    ).toBeNull();
  });

  it('returns null for missing / empty version', () => {
    expect(buildDmgDownloadUrl({ platform: 'darwin', arch: 'arm64' })).toBeNull();
    expect(buildDmgDownloadUrl({ version: '', platform: 'darwin', arch: 'arm64' })).toBeNull();
    expect(buildDmgDownloadUrl({ version: '   ', platform: 'darwin', arch: 'arm64' })).toBeNull();
  });

  it('handles a completely empty argument object without throwing', () => {
    expect(buildDmgDownloadUrl({})).toBeNull();
    expect(buildDmgDownloadUrl()).toBeNull();
  });
});

describe('buildLatestDmgDownloadUrl', () => {
  it('builds the arm64 DMG URL from the current web bundle version by default', () => {
    vi.stubEnv('VITE_RELEASE_BUCKET_BASE', BASE);
    vi.stubEnv('VITE_APP_VERSION', '2.31.41');

    expect(buildLatestDmgDownloadUrl()).toBe(`${BASE}/v2.31.41/Agent%20Hub-2.31.41-arm64.dmg`);
  });

  it('builds the Intel DMG URL when asked for x64 explicitly', () => {
    vi.stubEnv('VITE_RELEASE_BUCKET_BASE', BASE);
    vi.stubEnv('VITE_APP_VERSION', '2.31.41');

    expect(buildLatestDmgDownloadUrl({ arch: 'x64' })).toBe(
      `${BASE}/v2.31.41/Agent%20Hub-2.31.41.dmg`,
    );
  });

  it('returns null when the web bundle has no release version', () => {
    vi.stubEnv('VITE_RELEASE_BUCKET_BASE', BASE);

    expect(buildLatestDmgDownloadUrl()).toBeNull();
  });
});

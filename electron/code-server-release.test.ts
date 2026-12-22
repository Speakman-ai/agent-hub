import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import {
  CODE_SERVER_ASSETS,
  CODE_SERVER_REVISION,
  CODE_SERVER_UPSTREAM_VERSION,
  CODE_SERVER_VERSION,
  EDITOR_DOWNLOAD_BASE_ENV,
  codeServerAssetUrl,
  codeServerTarget,
  downloadBaseFromFeedUrl,
  normalizeDownloadBase,
  resolveEditorDownloadBase,
} from './code-server-release.js';
import { UNCONFIGURED_FEED_URL } from './update-feed.mjs';
import { parseManifest, renderReleaseTs } from '../editor-build/scripts/lib.mjs';
import { stripComments } from '../shared/sourceComments.js';

// Every platform/arch Code mode promises to run on. Removing one from the
// pinned table must be a deliberate edit here too.
const REQUIRED_TARGETS = [
  ['darwin', 'arm64', 'macos-arm64'],
  ['darwin', 'x64', 'macos-amd64'],
  ['linux', 'x64', 'linux-amd64'],
  ['linux', 'arm64', 'linux-arm64'],
  ['win32', 'x64', 'windows-amd64'],
] as const;

const BASE = 'https://releases-test.s3.us-east-2.amazonaws.com';

/** The manifest editor-build publishes for the pinned build, rebuilt from the pin. */
function manifestForPin() {
  const upstream = JSON.parse(
    readFileSync(fileURLToPath(new URL('../editor-build/upstream.json', import.meta.url)), 'utf8'),
  ) as { repository: string; tag: string; commit: string; revision: number };
  return {
    version: CODE_SERVER_VERSION,
    upstream: { repository: upstream.repository, tag: upstream.tag, commit: upstream.commit },
    revision: CODE_SERVER_REVISION,
    assets: Object.fromEntries(
      Object.entries(CODE_SERVER_ASSETS).map(([target, a]) => [
        target,
        { ...a, url: codeServerAssetUrl(BASE, a) },
      ]),
    ),
  };
}

describe('code-server release pins', () => {
  it('matches the published restyled build manifest for every platform', () => {
    // Published by workflow 47612720467 at 03110c7bcb102b6a234a4bfe406b29a2a2b734fd.
    // The fixture omits account-bearing URLs; hashes and sizes are verbatim.
    const published = JSON.parse(
      readFileSync(
        new URL('./test/fixtures/code-server-ah3-manifest.json', import.meta.url),
        'utf8',
      ),
    );
    expect(CODE_SERVER_VERSION).toBe(published.version);
    expect(CODE_SERVER_REVISION).toBe(published.revision);
    expect(CODE_SERVER_ASSETS).toEqual(published.assets);
    expect(manifestForPin().upstream).toEqual(published.upstream);
  });

  it('is our build: the upstream version plus our revision', () => {
    expect(CODE_SERVER_VERSION).toBe(`${CODE_SERVER_UPSTREAM_VERSION}-ah${CODE_SERVER_REVISION}`);
    expect(CODE_SERVER_VERSION).toMatch(/^\d+\.\d+\.\d+-ah\d+$/);
  });

  it.each(REQUIRED_TARGETS)('pins %s %s', (platform, arch, assetSuffix) => {
    const target = codeServerTarget(platform, arch);
    expect(target).toBe(`${platform}-${arch}`);
    const asset = CODE_SERVER_ASSETS[target!];
    expect(asset.name).toBe(`code-server-${CODE_SERVER_VERSION}-${assetSuffix}.tar.gz`);
    expect(asset.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Number.isInteger(asset.size) && asset.size > 0).toBe(true);
  });

  it('pins exactly the supported targets', () => {
    expect(Object.keys(CODE_SERVER_ASSETS).sort()).toEqual(
      REQUIRED_TARGETS.map(([p, a]) => `${p}-${a}`).sort(),
    );
  });

  it('pins a distinct hash per asset', () => {
    const hashes = Object.values(CODE_SERVER_ASSETS).map((a) => a.sha256);
    expect(new Set(hashes).size).toBe(hashes.length);
  });

  it('matches the build editor-build/upstream.json describes', () => {
    const upstream = manifestForPin().upstream;
    expect(upstream.tag).toBe(`v${CODE_SERVER_UPSTREAM_VERSION}`);
  });

  it('forms a manifest the build tooling accepts, and pastes back to this file unchanged', () => {
    const manifest = parseManifest(JSON.stringify(manifestForPin()));
    const source = readFileSync(
      fileURLToPath(new URL('./code-server-release.ts', import.meta.url)),
      'utf8',
    );
    expect(source).toContain(renderReleaseTs(manifest).trimEnd());
  });

  it('never downloads from Coder or GitHub', () => {
    const source = readFileSync(
      fileURLToPath(new URL('./code-server-release.ts', import.meta.url)),
      'utf8',
    );
    expect(stripComments('code-server-release.ts', source)).not.toMatch(
      /github\.com|githubusercontent/,
    );
    for (const asset of Object.values(CODE_SERVER_ASSETS)) {
      expect(asset).not.toHaveProperty('url');
    }
  });

  it('has no build for unsupported pairs', () => {
    expect(codeServerTarget('win32', 'arm64')).toBeNull();
    expect(codeServerTarget('linux', 'ia32')).toBeNull();
    expect(codeServerTarget('freebsd', 'x64')).toBeNull();
    expect(codeServerTarget('linux', 'toString')).toBeNull();
  });
});

describe('codeServerAssetUrl', () => {
  it('puts the asset under code-server/<version>/ of the bucket root', () => {
    const asset = CODE_SERVER_ASSETS['linux-x64'];
    expect(codeServerAssetUrl(`${BASE}/`, asset)).toBe(
      `${BASE}/code-server/${CODE_SERVER_VERSION}/${asset.name}`,
    );
  });
});

describe('editor download base', () => {
  const feed = `${BASE}/desktop/stable`;

  it('takes a packaged build’s bucket from its update feed', () => {
    expect(resolveEditorDownloadBase({ isPackaged: true, packagedFeedUrl: feed, env: {} })).toEqual(
      { configured: true, baseUrl: BASE, source: 'release-feed' },
    );
  });

  it('ignores the launch environment in a packaged build', () => {
    const r = resolveEditorDownloadBase({
      isPackaged: true,
      packagedFeedUrl: null,
      env: {
        [EDITOR_DOWNLOAD_BASE_ENV]: 'https://elsewhere.example.com',
        AGENT_HUB_RELEASE_BUCKET: 'some-bucket',
      },
    });
    expect(r.configured).toBe(false);
    expect(r.configured ? '' : r.reason).toMatch(/not configured in this build/);
  });

  it('reports a packaged build without a release feed as not configured', () => {
    for (const packagedFeedUrl of [
      null,
      'https://example.com/other/feed',
      'http://bucket.s3.us-east-2.amazonaws.com/desktop/stable',
    ]) {
      const r = resolveEditorDownloadBase({ isPackaged: true, packagedFeedUrl, env: {} });
      expect(r.configured).toBe(false);
    }
  });

  it('treats the placeholder feed of a build made without the release scripts as not configured', () => {
    // resolvePackagedFeedUrl already maps the placeholder to null; refused here too.
    expect(downloadBaseFromFeedUrl(UNCONFIGURED_FEED_URL)).toBeNull();
    expect(
      resolveEditorDownloadBase({
        isPackaged: true,
        packagedFeedUrl: UNCONFIGURED_FEED_URL,
        env: {},
      }).configured,
    ).toBe(false);
  });

  it('uses the developer override in an unpackaged run', () => {
    expect(
      resolveEditorDownloadBase({
        isPackaged: false,
        packagedFeedUrl: null,
        env: {
          [EDITOR_DOWNLOAD_BASE_ENV]: 'http://127.0.0.1:8123/',
          AGENT_HUB_RELEASE_BUCKET: 'b',
        },
      }),
    ).toEqual({ configured: true, baseUrl: 'http://127.0.0.1:8123', source: 'env' });
  });

  it('refuses a malformed override instead of falling back', () => {
    const r = resolveEditorDownloadBase({
      isPackaged: false,
      packagedFeedUrl: null,
      env: { [EDITOR_DOWNLOAD_BASE_ENV]: 'http://example.com', AGENT_HUB_RELEASE_BUCKET: 'b' },
    });
    expect(r.configured).toBe(false);
    expect(r.configured ? '' : r.reason).toMatch(EDITOR_DOWNLOAD_BASE_ENV);
  });

  it('falls back to the release bucket variables in an unpackaged run', () => {
    expect(
      resolveEditorDownloadBase({
        isPackaged: false,
        packagedFeedUrl: null,
        env: { AGENT_HUB_RELEASE_BUCKET: 'my-bucket', AGENT_HUB_RELEASE_REGION: 'eu-west-1' },
      }),
    ).toEqual({
      configured: true,
      baseUrl: 'https://my-bucket.s3.eu-west-1.amazonaws.com',
      source: 'env',
    });
  });

  it('says how to configure an unpackaged run that has nothing set', () => {
    const r = resolveEditorDownloadBase({ isPackaged: false, packagedFeedUrl: null, env: {} });
    expect(r.configured).toBe(false);
    expect(r.configured ? '' : r.reason).toMatch(/not configured.*AGENT_HUB_EDITOR_DOWNLOAD_BASE/s);
  });

  it.each([
    ['https://x.example.com/', 'https://x.example.com'],
    ['http://localhost:9000', 'http://localhost:9000'],
    ['http://[::1]:9000', 'http://[::1]:9000'],
    ['http://x.example.com', null],
    ['https://user:pw@x.example.com', null],
    ['https://x.example.com/?a=1', null],
    ['ftp://x.example.com', null],
    ['not a url', null],
    ['', null],
  ])('normalizes %s', (raw, expected) => {
    expect(normalizeDownloadBase(raw)).toBe(expected);
  });

  it('reads the bucket root only from a desktop/stable feed', () => {
    expect(downloadBaseFromFeedUrl(`${feed}/`)).toBe(BASE);
    expect(downloadBaseFromFeedUrl(`${BASE}/desktop/beta`)).toBeNull();
    expect(downloadBaseFromFeedUrl(null)).toBeNull();
  });
});

import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  EditorBuildError,
  TARGETS,
  appendSeries,
  artifactName,
  assertPrefixFree,
  assertRevisionBumped,
  buildManifest,
  buildVersion,
  noticeText,
  parseLsRemote,
  parseManifest,
  parsePin,
  parseSeries,
  publicBaseUrl,
  releasePrefix,
  renderReleaseTs,
  renderSummary,
  validatePatchDir,
  verifyTag,
} from '../../editor-build/scripts/lib.mjs';
import { main } from '../../editor-build/scripts/editor-build.mjs';

const REPO_EDITOR_BUILD = resolve(import.meta.dirname, '../../editor-build');
const COMMIT = '9cc1033c190703416bbd5ec95d8f7db9f3edb63d';
const PIN_JSON = JSON.stringify({
  repository: 'coder/code-server',
  tag: 'v4.146.0',
  commit: COMMIT,
  revision: 1,
});
const pin = parsePin(PIN_JSON);
const PATCH = [
  'Remove a thing',
  '',
  'Why it goes.',
  '',
  'To check: look for it.',
  '',
  'Index: code-server/ci/build/build-vscode.sh',
  '===================================================================',
  '--- code-server.orig/ci/build/build-vscode.sh',
  '+++ code-server/ci/build/build-vscode.sh',
  '@@ -1,1 +1,1 @@',
  '-a',
  '+b',
  '',
].join('\n');

function sha(c) {
  return c.repeat(64);
}

function records() {
  return TARGETS.map((t, i) => ({
    target: t.id,
    name: artifactName(pin, t.id),
    sha256: sha('abcde'[i]),
    size: 1000 + i,
  }));
}

function run(argv, opts = {}) {
  let stdout = '';
  let stderr = '';
  return main(argv, {
    out: (s) => (stdout += s),
    err: (s) => (stderr += s),
    env: {},
    ...opts,
  }).then((code) => ({ code, stdout, stderr }));
}

describe('parsePin', () => {
  it('reads the committed upstream.json', () => {
    const committed = parsePin(readFileSync(join(REPO_EDITOR_BUILD, 'upstream.json'), 'utf8'));
    expect(committed.repository).toBe('coder/code-server');
    expect(committed.upstreamVersion).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('derives the build version and the bucket prefix', () => {
    expect(buildVersion(pin)).toBe('4.146.0-ah1');
    expect(releasePrefix(pin)).toBe('code-server/4.146.0-ah1/');
  });

  it.each([
    ['not json', '{', /not valid JSON/],
    [
      'an unknown key',
      JSON.stringify({ ...JSON.parse(PIN_JSON), extra: 1 }),
      /unknown key 'extra'/,
    ],
    ['a short sha', JSON.stringify({ ...JSON.parse(PIN_JSON), commit: 'abc123' }), /40-character/],
    ['a tag without v', JSON.stringify({ ...JSON.parse(PIN_JSON), tag: '4.146.0' }), /'tag'/],
    ['revision 0', JSON.stringify({ ...JSON.parse(PIN_JSON), revision: 0 }), /'revision'/],
    ['a string revision', JSON.stringify({ ...JSON.parse(PIN_JSON), revision: '1' }), /'revision'/],
    [
      'a bad repository',
      JSON.stringify({ ...JSON.parse(PIN_JSON), repository: 'x' }),
      /owner\/name/,
    ],
  ])('rejects %s', (_label, text, msg) => {
    expect(() => parsePin(text)).toThrow(msg);
  });
});

describe('parseSeries / validatePatchDir', () => {
  it('skips blanks and comments', () => {
    expect(parseSeries('# ours\n\na.diff\r\nb.patch\n')).toEqual(['a.diff', 'b.patch']);
  });

  it('rejects duplicates, options and paths', () => {
    expect(() => parseSeries('a.diff\na.diff\n')).toThrow(/listed twice/);
    expect(() => parseSeries('a.diff -p0\n')).toThrow(/options are not supported/);
    expect(() => parseSeries('../a.diff\n')).toThrow(/plain file name/);
    expect(() => parseSeries('a.txt\n')).toThrow(/\.diff or \.patch/);
  });

  it('reports a listed patch whose file is missing', () => {
    const { errors } = validatePatchDir('a.diff\nmissing.diff\n', ['a.diff'], () => PATCH);
    expect(errors).toEqual([expect.stringMatching(/missing\.diff.*does not exist/)]);
  });

  it('reports a patch file the series does not list', () => {
    const { errors } = validatePatchDir('a.diff\n', ['a.diff', 'stray.diff'], () => PATCH);
    expect(errors).toEqual([expect.stringMatching(/stray\.diff is not listed/)]);
  });

  it('reports an empty series and a patch without hunks or with the wrong prefix', () => {
    expect(validatePatchDir('# none\n', [], () => '').errors).toEqual(['series lists no patches.']);
    expect(validatePatchDir('a.diff\n', ['a.diff'], () => 'text only').errors[0]).toMatch(
      /no diff hunks/,
    );
    const wrong = PATCH.replace('+++ code-server/', '+++ b/');
    expect(validatePatchDir('a.diff\n', ['a.diff'], () => wrong).errors[0]).toMatch(
      /code-server\/ paths/,
    );
  });

  it('accepts the committed series', () => {
    return run(['validate'], { dir: REPO_EDITOR_BUILD }).then((r) => {
      expect(r.stderr).toBe('');
      expect(r.code).toBe(0);
    });
  });
});

describe('appendSeries', () => {
  it('puts ours after upstream under agent-hub/', () => {
    expect(appendSeries('integration.diff\ncopilot.diff', ['product-name.diff'])).toBe(
      'integration.diff\ncopilot.diff\nagent-hub/product-name.diff\n',
    );
  });

  it('refuses a series that already has our patches', () => {
    expect(() => appendSeries('a.diff\nagent-hub/x.diff\n', ['x.diff'])).toThrow(/fresh checkout/);
  });
});

describe('artifact naming and the immutable prefix', () => {
  it('names tarballs with the upstream version and our revision', () => {
    expect(artifactName(pin, 'macos-arm64')).toBe('code-server-4.146.0-ah1-macos-arm64.tar.gz');
    expect(
      artifactName(parsePin(PIN_JSON.replace('"revision":1', '"revision":7')), 'windows-amd64'),
    ).toBe('code-server-4.146.0-ah7-windows-amd64.tar.gz');
    expect(() => artifactName(pin, 'freebsd-amd64')).toThrow(/Unknown target/);
  });

  it('refuses a prefix that already holds objects', () => {
    expect(() => assertPrefixFree(pin, 0)).not.toThrow();
    expect(() => assertPrefixFree(pin, 1)).toThrow(/never overwritten.*bump 'revision'/);
  });

  it('check-prefix exits 1 when the revision is published', async () => {
    const r = await run(['check-prefix', '3'], { dir: REPO_EDITOR_BUILD });
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/already exists in the release bucket/);
  });

  it('requires a new revision when the pin or patches change', () => {
    const bumped = parsePin(PIN_JSON.replace('"revision":1', '"revision":2'));
    expect(() => assertRevisionBumped(pin, pin, true)).toThrow(/Bump 'revision'/);
    expect(() => assertRevisionBumped(pin, bumped, true)).not.toThrow();
    expect(() => assertRevisionBumped(pin, pin, false)).not.toThrow();
    expect(() => assertRevisionBumped(null, pin, true)).not.toThrow();
  });
});

describe('verifyTag', () => {
  const peeled = `0f1a15ea5be0e3dde068c9121acd596be976abf0\trefs/tags/v4.146.0\n${COMMIT}\trefs/tags/v4.146.0^{}\n`;

  it('prefers the peeled commit of an annotated tag', () => {
    expect(parseLsRemote(peeled, 'v4.146.0')).toBe(COMMIT);
    expect(parseLsRemote(`${COMMIT}\trefs/tags/v4.146.0\n`, 'v4.146.0')).toBe(COMMIT);
    expect(parseLsRemote('', 'v4.146.0')).toBeNull();
  });

  it('passes when the tag resolves to the pin', async () => {
    const git = vi.fn().mockResolvedValue(peeled);
    await expect(verifyTag(pin, git)).resolves.toBe(COMMIT);
    expect(git).toHaveBeenCalledWith([
      'ls-remote',
      'https://github.com/coder/code-server.git',
      'refs/tags/v4.146.0',
      'refs/tags/v4.146.0^{}',
    ]);
  });

  it('fails when the tag moved', async () => {
    const moved = peeled.replace(COMMIT, 'f'.repeat(40));
    await expect(verifyTag(pin, vi.fn().mockResolvedValue(moved))).rejects.toThrow(
      /resolves to f{40}, not the pinned/,
    );
  });

  it('fails when the tag is gone', async () => {
    await expect(verifyTag(pin, vi.fn().mockResolvedValue(''))).rejects.toThrow(EditorBuildError);
  });

  it('verify-tag exits 1 with git mocked to a different commit', async () => {
    const r = await run(['verify-tag'], {
      dir: REPO_EDITOR_BUILD,
      runGit: vi.fn().mockResolvedValue(`${'e'.repeat(40)}\trefs/tags/v4.146.0\n`),
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/not the pinned/);
  });
});

describe('notice', () => {
  it('names the upstream tag, commit and our patches', () => {
    const text = noticeText(pin, ['product-name.diff']);
    expect(text).toContain('modified build of code-server');
    expect(text).toContain(`v4.146.0 (commit ${COMMIT})`);
    expect(text).toContain('  - product-name.diff');
    expect(text).not.toMatch(/Visual Studio Code|Microsoft/);
  });
});

describe('manifest', () => {
  const base = publicBaseUrl('releases-test', 'us-east-2');

  it('maps every target to its app key with a bucket URL', () => {
    const m = buildManifest(pin, records(), base);
    expect(m.version).toBe('4.146.0-ah1');
    expect(Object.keys(m.assets)).toEqual([
      'darwin-arm64',
      'darwin-x64',
      'linux-arm64',
      'linux-x64',
      'win32-x64',
    ]);
    expect(m.assets['darwin-arm64']).toEqual({
      name: 'code-server-4.146.0-ah1-macos-arm64.tar.gz',
      url: 'https://releases-test.s3.us-east-2.amazonaws.com/code-server/4.146.0-ah1/code-server-4.146.0-ah1-macos-arm64.tar.gz',
      sha256: sha('a'),
      size: 1000,
    });
    expect(parseManifest(JSON.stringify(m))).toEqual(m);
  });

  it('rejects missing, duplicate and malformed records', () => {
    expect(() => buildManifest(pin, records().slice(1), base)).toThrow(
      /Missing build records for: macos-arm64/,
    );
    expect(() => buildManifest(pin, [...records(), records()[0]], base)).toThrow(/Two records/);
    const bad = records();
    bad[0] = { ...bad[0], sha256: 'xyz' };
    expect(() => buildManifest(pin, bad, base)).toThrow(/invalid sha256/);
    const renamed = records();
    renamed[1] = { ...renamed[1], name: 'other.tar.gz' };
    expect(() => buildManifest(pin, renamed, base)).toThrow(
      /expected 'code-server-4.146.0-ah1-macos-amd64/,
    );
    expect(() => buildManifest(pin, records(), 'http://x')).toThrow(/https origin/);
  });

  it('prints TypeScript for electron/code-server-release.ts', () => {
    const ts = renderReleaseTs(buildManifest(pin, records(), base));
    expect(ts).toContain("export const CODE_SERVER_UPSTREAM_VERSION = '4.146.0';");
    expect(ts).toContain('export const CODE_SERVER_REVISION = 1;');
    // The bucket name carries the account id, so no URL is printed.
    expect(ts).not.toContain('https://');
    expect(ts).toContain(
      'export const CODE_SERVER_ASSETS: Record<CodeServerTarget, CodeServerAsset> = {',
    );
    expect(ts).toContain(
      [
        "  'win32-x64': {",
        "    name: 'code-server-4.146.0-ah1-windows-amd64.tar.gz',",
        `    sha256: '${sha('e')}',`,
        '    size: 1004,',
        '  },',
      ].join('\n'),
    );
  });

  it('refuses to print a manifest whose version disagrees with its tag and revision', () => {
    const m = buildManifest(pin, records(), base);
    expect(() => renderReleaseTs({ ...m, version: '4.146.0-ah9' })).toThrow(/does not match/);
    expect(() => renderReleaseTs({ ...m, upstream: { ...m.upstream, tag: 'main' } })).toThrow(
      /upstream\.tag/,
    );
  });

  it('prints a summary table', () => {
    const md = renderSummary(buildManifest(pin, records(), base));
    expect(md).toContain('## code-server 4.146.0-ah1');
    expect(md.split('\n').filter((l) => l.startsWith('| linux-x64 |'))).toHaveLength(1);
  });

  it('runs manifest and release-ts end to end from record files', async () => {
    const work = mkdtempSync(join(tmpdir(), 'editor-build-'));
    const recDir = join(work, 'records');
    mkdirSync(recDir);
    for (const r of records()) writeFileSync(join(recDir, `${r.target}.json`), JSON.stringify(r));
    const manifestPath = join(work, 'manifest.json');
    const env = { AGENT_HUB_RELEASE_BUCKET: 'my-bucket', AGENT_HUB_RELEASE_REGION: 'eu-west-1' };
    // The records are named for the fixture pin, not whatever revision is committed.
    const dir = join(work, 'editor-build');
    cpSync(REPO_EDITOR_BUILD, dir, { recursive: true });
    writeFileSync(join(dir, 'upstream.json'), PIN_JSON);
    expect((await run(['manifest', recDir, manifestPath], { dir, env })).code).toBe(0);
    const m = JSON.parse(readFileSync(manifestPath, 'utf8'));
    expect(m.assets['linux-arm64'].url).toMatch(
      /^https:\/\/my-bucket\.s3\.eu-west-1\.amazonaws\.com\/code-server\//,
    );
    const r = await run(['release-ts', manifestPath], { dir: REPO_EDITOR_BUILD });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("'darwin-x64': {");
  });

  it('manifest refuses to guess a bucket when AGENT_HUB_RELEASE_BUCKET is unset', async () => {
    const work = mkdtempSync(join(tmpdir(), 'editor-build-'));
    const recDir = join(work, 'records');
    mkdirSync(recDir);
    for (const r of records()) writeFileSync(join(recDir, `${r.target}.json`), JSON.stringify(r));
    const dir = join(work, 'editor-build');
    cpSync(REPO_EDITOR_BUILD, dir, { recursive: true });
    writeFileSync(join(dir, 'upstream.json'), PIN_JSON);
    const r = await run(['manifest', recDir, join(work, 'manifest.json')], { dir, env: {} });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('AGENT_HUB_RELEASE_BUCKET is not set');
  });

  it('release-ts refuses an incomplete manifest', async () => {
    const work = mkdtempSync(join(tmpdir(), 'editor-build-'));
    const m = buildManifest(pin, records(), base);
    delete m.assets['win32-x64'];
    writeFileSync(join(work, 'm.json'), JSON.stringify(m));
    const r = await run(['release-ts', join(work, 'm.json')], { dir: REPO_EDITOR_BUILD });
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/no asset for win32-x64/);
  });
});

describe('stage', () => {
  it('copies our patches and appends them to upstream series', async () => {
    const work = mkdtempSync(join(tmpdir(), 'editor-build-'));
    const dir = join(work, 'editor-build');
    cpSync(REPO_EDITOR_BUILD, dir, { recursive: true });
    const cs = join(work, 'cs');
    mkdirSync(join(cs, 'patches'), { recursive: true });
    writeFileSync(join(cs, 'patches', 'series'), 'integration.diff\n');
    const r = await run(['stage', cs], { dir });
    expect(r.code).toBe(0);
    const ours = parseSeries(readFileSync(join(dir, 'patches', 'series'), 'utf8'));
    expect(readFileSync(join(cs, 'patches', 'series'), 'utf8')).toBe(
      `integration.diff\n${ours.map((n) => `agent-hub/${n}\n`).join('')}`,
    );
    expect(readFileSync(join(cs, 'patches', 'agent-hub', 'product-name.diff'), 'utf8')).toBe(
      readFileSync(join(dir, 'patches', 'product-name.diff'), 'utf8'),
    );
    expect((await run(['stage', cs], { dir })).code).toBe(1);
  });

  it('refuses to stage a series with a missing patch', async () => {
    const work = mkdtempSync(join(tmpdir(), 'editor-build-'));
    const dir = join(work, 'editor-build');
    cpSync(REPO_EDITOR_BUILD, dir, { recursive: true });
    writeFileSync(join(dir, 'patches', 'series'), 'product-name.diff\ngone.diff\n');
    const r = await run(['validate'], { dir });
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/gone\.diff does not exist/);
  });
});

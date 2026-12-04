import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  BUMP_LABEL,
  bumpCardBody,
  bumpCardTitle,
  compareVersions,
  decideBumpCard,
  githubClient,
  hasSecurityFlag,
  nextRevision,
  parseGitApplyOutput,
  refreshHunkOffsets,
  relevantAdvisories,
  releasesBetween,
  renderReportMarkdown,
  renderReportText,
  runBump,
  runWeeklyCheck,
  securityMarkers,
  versionInRange,
} from '../../editor-build/scripts/bump.mjs';
import { parsePin } from '../../editor-build/scripts/lib.mjs';
import { main } from '../../editor-build/scripts/editor-build.mjs';

const OLD_COMMIT = 'a'.repeat(40);
const NEW_COMMIT = 'b'.repeat(40);
const PIN = { repository: 'coder/code-server', tag: 'v4.146.0', commit: OLD_COMMIT, revision: 2 };

const lines = (n, edit = {}) =>
  Array.from({ length: n }, (_, i) => edit[i + 1] ?? `line ${i + 1}`).join('\n') + '\n';

const HEADER = 'Rename a thing\n\nWhy it goes.\n\nTo check: look for it.\n\n';

/** Our fixture patch: line 10 of build-vscode.sh becomes "ten". */
const OUR_PATCH = [
  HEADER.trimEnd(),
  '',
  'Index: code-server/ci/build/build-vscode.sh',
  '===================================================================',
  '--- code-server.orig/ci/build/build-vscode.sh',
  '+++ code-server/ci/build/build-vscode.sh',
  '@@ -7,7 +7,7 @@ function',
  ' line 7',
  ' line 8',
  ' line 9',
  '-line 10',
  '+ten',
  ' line 11',
  ' line 12',
  ' line 13',
  '',
].join('\n');

/** Upstream's own fixture patch: line 2 of src/a.ts becomes "upstream". */
const UPSTREAM_PATCH = [
  'Index: code-server/src/a.ts',
  '--- code-server.orig/src/a.ts',
  '+++ code-server/src/a.ts',
  '@@ -1,3 +1,3 @@',
  ' line 1',
  '-line 2',
  '+upstream',
  ' line 3',
  '',
].join('\n');

/** Make an editor-build/ dir and an upstream tree whose build-vscode.sh is `script`. */
function fixture(script) {
  const work = mkdtempSync(join(tmpdir(), 'bump-test-'));
  const dir = join(work, 'editor-build');
  mkdirSync(join(dir, 'patches'), { recursive: true });
  writeFileSync(join(dir, 'upstream.json'), `${JSON.stringify(PIN, null, 2)}\n`);
  writeFileSync(join(dir, 'patches', 'series'), 'one.diff\n');
  writeFileSync(join(dir, 'patches', 'one.diff'), OUR_PATCH);
  const tree = join(work, 'upstream-tree');
  mkdirSync(join(tree, 'ci', 'build'), { recursive: true });
  mkdirSync(join(tree, 'src'), { recursive: true });
  mkdirSync(join(tree, 'patches'), { recursive: true });
  mkdirSync(join(tree, 'lib', 'vscode'), { recursive: true });
  writeFileSync(join(tree, 'ci', 'build', 'build-vscode.sh'), script);
  writeFileSync(join(tree, 'src', 'a.ts'), lines(3));
  writeFileSync(join(tree, 'patches', 'series'), 'up.diff\n');
  writeFileSync(join(tree, 'patches', 'up.diff'), UPSTREAM_PATCH);
  writeFileSync(join(tree, 'lib', 'vscode', 'package.json'), '{"version":"1.147.0"}');
  const scratchRoot = join(work, 'scratch');
  mkdirSync(scratchRoot);
  return { work, dir, tree, scratchRoot };
}

const RELEASES = [
  { tag_name: 'v4.147.0', body: 'Code v1.147.0\n\n### Changed\n\n- Update to Code 1.147.0' },
  {
    tag_name: 'v4.146.1',
    body: '### Security\n\n- Update Node to fix CVE-2026-12345.\n',
  },
  { tag_name: 'v4.146.0', body: 'Code v1.146.0\n' },
  { tag_name: 'v4.148.0-rc.1', prerelease: true, body: '' },
  { tag_name: 'v4.145.0', body: 'Code v1.145.0\n### Security\n' },
];

const ADVISORIES = [
  {
    ghsa_id: 'GHSA-aaaa-bbbb-cccc',
    cve_id: 'CVE-2026-12345',
    severity: 'high',
    summary: 'Cookie leak',
    state: 'published',
    vulnerabilities: [
      {
        package: { ecosystem: 'npm', name: 'code-server' },
        vulnerable_version_range: '<= 4.146.0',
        patched_versions: '4.146.1',
      },
    ],
  },
  {
    ghsa_id: 'GHSA-xxxx-xxxx-xxxx',
    severity: 'low',
    summary: 'Old one',
    state: 'published',
    vulnerabilities: [{ package: { name: 'code-server' }, vulnerable_version_range: '< 4.99.4' }],
  },
];

function fakeGithub(overrides = {}) {
  return {
    latestRelease: vi.fn(async () => ({ tag_name: 'v4.147.0' })),
    listReleases: vi.fn(async () => RELEASES),
    resolveTag: vi.fn(async (tag) => (tag === PIN.tag ? OLD_COMMIT : NEW_COMMIT)),
    advisories: vi.fn(async () => ADVISORIES),
    ...overrides,
  };
}

function io(fx, extra = {}) {
  return {
    dir: fx.dir,
    scratchRoot: fx.scratchRoot,
    github: fakeGithub(),
    fetchSource: vi.fn(async (_pin, dest) => cpSync(fx.tree, dest, { recursive: true })),
    checkRemoved: vi.fn(() => ({ problems: [], scanned: 7 })),
    ...extra,
  };
}

const snapshotDir = (dir) =>
  Object.fromEntries(
    ['upstream.json', 'patches/series', 'patches/one.diff'].map((f) => [
      f,
      readFileSync(join(dir, f), 'utf8'),
    ]),
  );

describe('runBump against fixture series', () => {
  it('clean: every patch applies, --write moves the pin and resets the revision', async () => {
    const fx = fixture(lines(20));
    const { report, written, exitCode } = await runBump(
      { target: 'v4.147.0', write: true },
      io(fx),
    );
    expect(exitCode).toBe(0);
    expect(report.upstreamSeries).toEqual({ ok: true, count: 1, error: null });
    expect(report.patches.map((p) => p.status)).toEqual(['clean']);
    expect(report.removed.status).toBe('ok');
    expect(report.target.vscode).toBe('1.147.0');
    expect(written).toBe(true);
    expect(JSON.parse(readFileSync(join(fx.dir, 'upstream.json'), 'utf8'))).toEqual({
      repository: 'coder/code-server',
      tag: 'v4.147.0',
      commit: NEW_COMMIT,
      revision: 1,
    });
    expect(readFileSync(join(fx.dir, 'patches', 'one.diff'), 'utf8')).toBe(OUR_PATCH);
    expect(readdirSync(fx.scratchRoot)).toEqual([]);
  });

  it('offset: reports how far, refreshes the patch so it applies with no offset', async () => {
    const fx = fixture(`extra 1\nextra 2\nextra 3\n${lines(20)}`);
    const { report, exitCode } = await runBump({ target: 'v4.147.0', write: true }, io(fx));
    expect(exitCode).toBe(0);
    const [p] = report.patches;
    expect(p.status).toBe('offset');
    expect(p.files).toEqual([
      { file: 'ci/build/build-vscode.sh', hunks: [{ hunk: 1, at: 10, offset: 3 }] },
    ]);
    expect(renderReportText(report)).toMatch(
      /one\.diff: applies with offset \(ci\/build\/build-vscode\.sh: hunk 1 \+3\)/,
    );
    const refreshed = readFileSync(join(fx.dir, 'patches', 'one.diff'), 'utf8');
    expect(refreshed).toContain('@@ -10,7 +10,7 @@ function');
    expect(refreshed.replace('@@ -10,7 +10,7 @@', '@@ -7,7 +7,7 @@')).toBe(OUR_PATCH);
    expect(report.written.refreshed).toEqual(['one.diff']);
    expect(readdirSync(fx.scratchRoot)).toEqual([]);

    // The refreshed series now applies exactly against the same release.
    writeFileSync(join(fx.dir, 'upstream.json'), `${JSON.stringify(PIN, null, 2)}\n`);
    const again = await runBump({ target: 'v4.147.0' }, io(fx));
    expect(again.report.patches[0].status).toBe('clean');
  });

  it('fuzz: reported as not ready, nothing written', async () => {
    const fx = fixture(lines(20, { 7: 'SEVEN' }));
    const before = snapshotDir(fx.dir);
    const { report, written, exitCode } = await runBump(
      { target: 'v4.147.0', write: true },
      io(fx),
    );
    expect(exitCode).toBe(1);
    expect(written).toBe(false);
    expect(report.patches[0]).toMatchObject({ status: 'fuzz', fuzz: 1 });
    expect(report.removed.status).toBe('skipped');
    expect(snapshotDir(fx.dir)).toEqual(before);
    expect(readdirSync(fx.scratchRoot)).toEqual([]);
  });

  it('conflict: names the rejected file, writes nothing, cleans the scratch tree', async () => {
    const fx = fixture(lines(20, { 9: 'NINE', 10: 'X', 11: 'ELEVEN' }));
    const before = snapshotDir(fx.dir);
    const { report, written, exitCode } = await runBump(
      { target: 'v4.147.0', write: true },
      io(fx),
    );
    expect(exitCode).toBe(1);
    expect(written).toBe(false);
    expect(report.patches[0]).toMatchObject({
      status: 'fail',
      failed: ['ci/build/build-vscode.sh'],
    });
    expect(renderReportText(report)).toMatch(/FAILS: rejected in ci\/build\/build-vscode\.sh/);
    expect(renderReportText(report)).toMatch(/NOT ready/);
    expect(snapshotDir(fx.dir)).toEqual(before);
    expect(readdirSync(fx.scratchRoot)).toEqual([]);
  });

  it('cleans the scratch tree when the fetch throws', async () => {
    const fx = fixture(lines(20));
    const before = snapshotDir(fx.dir);
    await expect(
      runBump(
        { target: 'v4.147.0', write: true },
        io(fx, {
          fetchSource: vi.fn(async () => {
            throw new Error('network down');
          }),
        }),
      ),
    ).rejects.toThrow(/network down/);
    expect(readdirSync(fx.scratchRoot)).toEqual([]);
    expect(snapshotDir(fx.dir)).toEqual(before);
  });

  it('a removed-UI problem blocks the write even when patches apply', async () => {
    const fx = fixture(lines(20));
    const before = snapshotDir(fx.dir);
    const { report, exitCode } = await runBump(
      { target: 'v4.147.0', write: true },
      io(fx, { checkRemoved: () => ({ problems: ['"Get Started" is back in x.ts'], scanned: 3 }) }),
    );
    expect(exitCode).toBe(1);
    expect(report.removed.status).toBe('problems');
    expect(snapshotDir(fx.dir)).toEqual(before);
  });

  it('reports an upstream patch that no longer applies', async () => {
    const fx = fixture(lines(20));
    writeFileSync(join(fx.tree, 'src', 'a.ts'), 'other\n');
    const { report, exitCode } = await runBump({ target: 'v4.147.0' }, io(fx));
    expect(exitCode).toBe(1);
    expect(report.upstreamSeries.ok).toBe(false);
    expect(report.upstreamSeries.error).toMatch(/upstream's own up\.diff does not apply/);
  });

  it('resolves latest, refuses older tags and a moved pinned tag', async () => {
    const fx = fixture(lines(20));
    const { report } = await runBump({ target: 'latest' }, io(fx));
    expect(report.target).toMatchObject({ tag: 'v4.147.0', commit: NEW_COMMIT });
    await expect(runBump({ target: 'v4.140.0' }, io(fx))).rejects.toThrow(/older than the pinned/);
    await expect(
      runBump(
        { target: 'v4.146.0' },
        io(fx, { github: fakeGithub({ resolveTag: async () => NEW_COMMIT }) }),
      ),
    ).rejects.toThrow(/tag moved upstream/);
    await expect(runBump({ target: 'main' }, io(fx))).rejects.toThrow(/not a release tag/);
  });

  it('the same tag runs the check but writes nothing', async () => {
    const fx = fixture(lines(20));
    const before = snapshotDir(fx.dir);
    const { report, written, exitCode } = await runBump(
      { target: 'v4.146.0', write: true },
      io(fx),
    );
    expect(exitCode).toBe(0);
    expect(written).toBe(false);
    expect(report.sameTag).toBe(true);
    expect(snapshotDir(fx.dir)).toEqual(before);
  });

  it('the CLI prints the report, writes JSON and exits 1 when not ready', async () => {
    const fx = fixture(lines(20, { 10: 'X' }));
    const json = join(fx.work, 'report.json');
    let stdout = '';
    const code = await main(['bump', 'v4.147.0', '--write', '--json', json], {
      ...io(fx),
      out: (s) => (stdout += s),
      err: () => {},
      env: {},
    });
    expect(code).toBe(1);
    expect(stdout).toMatch(/nothing written: the bump is not ready/);
    expect(JSON.parse(readFileSync(json, 'utf8')).patches[0].status).toBe('fail');
  });
});

describe('git apply output and refreshing', () => {
  it('parses offsets per file and failures', () => {
    const parsed = parseGitApplyOutput(
      [
        'Checking patch a/x.ts...',
        'Hunk #1 succeeded at 12 (offset 2 lines).',
        'Hunk #2 succeeded at 40 (offset -1 line).',
        'Checking patch b/y.ts...',
        'error: while searching for:',
        'foo',
        'error: patch failed: b/y.ts:7',
        'error: b/y.ts: patch does not apply',
        'error: c/z.ts: No such file or directory',
      ].join('\n'),
    );
    expect(parsed.files[0]).toEqual({
      file: 'a/x.ts',
      hunks: [
        { hunk: 1, at: 12, offset: 2 },
        { hunk: 2, at: 40, offset: -1 },
      ],
    });
    expect(parsed.failed).toEqual(['b/y.ts', 'c/z.ts']);
  });

  it('refreshes only the hunks that moved, per file', () => {
    const patch = [
      '+++ code-server/a.ts',
      '@@ -1,3 +1,4 @@ ctx',
      '@@ -20 +21 @@',
      '+++ code-server/b.ts',
      '@@ -5,2 +5,2 @@',
    ].join('\n');
    const out = refreshHunkOffsets(patch, [
      { file: 'a.ts', hunks: [{ hunk: 2, offset: 4 }] },
      { file: 'b.ts', hunks: [{ hunk: 1, offset: -2 }] },
    ]);
    expect(out.split('\n')).toEqual([
      '+++ code-server/a.ts',
      '@@ -1,3 +1,4 @@ ctx',
      '@@ -24 +25 @@',
      '+++ code-server/b.ts',
      '@@ -3,2 +3,2 @@',
    ]);
  });
});

describe('releases and security flags', () => {
  it('lists the range oldest first, skipping prereleases and the pin itself', () => {
    const range = releasesBetween(RELEASES, '4.146.0', '4.147.0');
    expect(range.map((r) => r.tag)).toEqual(['v4.146.1', 'v4.147.0']);
    expect(range[1].vscode).toBe('1.147.0');
    expect(range[0]).toMatchObject({ mentionsSecurity: true, cves: ['CVE-2026-12345'] });
    expect(range[1]).toMatchObject({ mentionsSecurity: false, cves: [] });
  });

  it('finds explicit markers only', () => {
    expect(securityMarkers('Fixes GHSA-jvcp-w94c-mvvh and CVE-2025-47269').ghsas).toEqual([
      'GHSA-jvcp-w94c-mvvh',
    ]);
    expect(securityMarkers('Update to Code 1.2.3').mentionsSecurity).toBe(false);
  });

  it('keeps advisories that affect the pin or the target, and flags them', () => {
    const adv = relevantAdvisories(ADVISORIES, '4.146.0', '4.147.0');
    expect(adv).toEqual([
      expect.objectContaining({
        ghsa: 'GHSA-aaaa-bbbb-cccc',
        affectsCurrent: true,
        affectsTarget: false,
        patched: '4.146.1',
      }),
    ]);
    expect(hasSecurityFlag([], adv)).toBe(true);
    expect(hasSecurityFlag(releasesBetween(RELEASES, '4.146.1', '4.147.0'), [])).toBe(false);
    const still = relevantAdvisories(ADVISORIES, '4.140.0', '4.146.0');
    expect(still[0]).toMatchObject({ affectsTarget: true });
  });

  it('reads advisory ranges', () => {
    expect(versionInRange('4.144.0', '<= 4.144.0')).toBe(true);
    expect(versionInRange('4.145.0', '<= 4.144.0')).toBe(false);
    expect(versionInRange('4.50.0', '>= 4.0.0, < 4.99.4')).toBe(true);
    expect(versionInRange('4.50.0', 'weird')).toBe(null);
    expect(compareVersions('v4.10.0', '4.9.9')).toBe(1);
  });

  it('says in the report that no flag is not proof of no security content', () => {
    const report = {
      repository: 'coder/code-server',
      current: { tag: 'v4.146.0', vscode: '1.146.0' },
      target: { tag: 'v4.147.0', commit: NEW_COMMIT, vscode: '1.147.0' },
      releases: [],
      advisories: [],
      upstreamSeries: { ok: true, count: 1 },
      patches: [{ name: 'one.diff', status: 'clean', files: [], failed: [] }],
      removed: { status: 'ok', scanned: 1, problems: [] },
    };
    expect(renderReportMarkdown(report)).toMatch(/not proof/);
    expect(renderReportText(report)).toMatch(/not proof/);
  });
});

describe('the GitHub client', () => {
  const ok = (body) => new Response(JSON.stringify(body), { status: 200 });

  it('peels an annotated tag to its commit', async () => {
    const fetchImpl = vi.fn(async (url) => {
      if (url.endsWith('/git/ref/tags/v4.147.0')) {
        return ok({ object: { type: 'tag', sha: 'c'.repeat(40) } });
      }
      if (url.endsWith(`/git/tags/${'c'.repeat(40)}`)) {
        return ok({ object: { type: 'commit', sha: NEW_COMMIT } });
      }
      return new Response('nope', { status: 404 });
    });
    const gh = githubClient('coder/code-server', { fetchImpl, token: 't' });
    expect(await gh.resolveTag('v4.147.0')).toBe(NEW_COMMIT);
    const [, init] = fetchImpl.mock.calls[0];
    expect(init.headers.Authorization).toBe('Bearer t');
    expect(init.headers['X-GitHub-Api-Version']).toBe('2026-03-10');
  });

  it('pages through releases and reports API errors', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ tag_name: `v4.${i}.0` }));
    const fetchImpl = vi.fn(async (url) =>
      /page=1$/.test(url) ? ok(page1) : ok([{ tag_name: 'v3.0.0' }]),
    );
    const gh = githubClient('coder/code-server', { fetchImpl });
    expect(await gh.listReleases()).toHaveLength(101);
    const failing = githubClient('coder/code-server', {
      fetchImpl: async () => new Response('rate limited', { status: 403 }),
    });
    await expect(failing.latestRelease()).rejects.toThrow(/returned 403/);
  });
});

describe('the revision rule', () => {
  it('restarts at 1 on a new upstream version and counts up on the same one', () => {
    const pin = parsePin(JSON.stringify(PIN));
    expect(nextRevision(pin, 'v4.147.0')).toBe(1);
    expect(nextRevision(pin, 'v4.146.0')).toBe(3);
  });
});

describe('decideBumpCard (one open card at a time)', () => {
  const columns = [
    { id: 'todo', name: 'To Do' },
    { id: 'doing', name: 'In Progress' },
    { id: 'done', name: 'Done' },
  ];
  const card = (over) => ({
    id: 'c1',
    title: 'Bump code-server to v4.147.0',
    description: 'old',
    labels: `code-mode,${BUMP_LABEL}`,
    column_id: 'todo',
    created_at: '2026-12-01 00:00:00',
    ...over,
  });
  const base = {
    columns,
    target: 'v4.147.0',
    title: bumpCardTitle('v4.147.0'),
    description: 'new',
  };

  it('does nothing when up to date, even with an open card', () => {
    expect(decideBumpCard({ ...base, target: null, cards: [card()] }).action).toBe('none');
  });

  it('creates when there is no bump card, ignoring unlabeled cards', () => {
    expect(decideBumpCard({ ...base, cards: [] }).action).toBe('create');
    expect(decideBumpCard({ ...base, cards: [card({ labels: 'other', title: 'x' })] }).action).toBe(
      'create',
    );
  });

  it('updates an already-open card instead of creating another', () => {
    const d = decideBumpCard({
      ...base,
      title: bumpCardTitle('v4.148.0'),
      cards: [card({ column_id: 'doing' })],
    });
    expect(d).toMatchObject({ action: 'update', cardId: 'c1' });
  });

  it('updates the oldest of several open cards', () => {
    const d = decideBumpCard({
      ...base,
      cards: [
        card({ id: 'new', created_at: '2026-12-03' }),
        card({ id: 'old', created_at: '2026-11-01' }),
      ],
    });
    expect(d).toMatchObject({ action: 'update', cardId: 'old' });
  });

  it('does nothing when the open card already holds this report', () => {
    const d = decideBumpCard({ ...base, cards: [card({ description: 'new' })] });
    expect(d).toMatchObject({ action: 'none', cardId: 'c1' });
  });

  it('creates when the only bump card is closed with another title, reopens one with the same title', () => {
    const closed = card({ column_id: 'done', title: 'Bump code-server to v4.146.0' });
    expect(decideBumpCard({ ...base, cards: [closed] }).action).toBe('create');
    const sameTitle = card({ column_id: 'done' });
    expect(decideBumpCard({ ...base, cards: [sameTitle] })).toMatchObject({
      action: 'reopen',
      cardId: 'c1',
    });
  });
});

describe('runWeeklyCheck', () => {
  function hub(cards = []) {
    return {
      board: vi.fn(async () => ({
        columns: [
          { id: 'todo', name: 'To Do' },
          { id: 'done', name: 'Done' },
        ],
        cards,
      })),
      create: vi.fn(async () => ({ id: 'new-card' })),
      update: vi.fn(async () => ({})),
      move: vi.fn(async () => ({})),
      comment: vi.fn(async () => ({})),
    };
  }

  it('files one card with the report and the security call-out, then updates it', async () => {
    const fx = fixture(lines(20));
    const h = hub();
    const summary = vi.fn();
    const first = await runWeeklyCheck({ ...io(fx), hub: h, summary });
    expect(first).toMatchObject({ action: 'create', cardId: 'new-card', exitCode: 0 });
    const body = h.create.mock.calls[0][0];
    expect(body).toMatchObject({
      title: 'Bump code-server to v4.147.0',
      priority: 'high',
      columnId: 'todo',
      sessionId: null,
      labels: `code-mode,editor-build,${BUMP_LABEL}`,
    });
    expect(body.description).toMatch(/\*\*Security:\*\*/);
    expect(body.description).toContain('npm run editor-build:bump -- v4.147.0 --write');
    expect(body.description).toMatch(/defaults table/);
    expect(body).not.toHaveProperty('epicId');
    expect(summary.mock.calls[0][0]).toMatch(/v4.147.0 is out/);

    const h2 = hub([
      { id: 'new-card', ...body, column_id: 'todo', description: 'stale', created_at: '1' },
    ]);
    const second = await runWeeklyCheck({ ...io(fx), hub: h2, summary });
    expect(second.action).toBe('update');
    expect(h2.create).not.toHaveBeenCalled();
    expect(h2.update).toHaveBeenCalledWith(
      'new-card',
      expect.objectContaining({ description: body.description }),
    );
    expect(h2.comment).toHaveBeenCalledOnce();
  });

  it('does nothing when the pin is the latest release', async () => {
    const fx = fixture(lines(20));
    const h = hub();
    const r = await runWeeklyCheck({
      ...io(fx, { github: fakeGithub({ latestRelease: async () => ({ tag_name: 'v4.146.0' }) }) }),
      hub: h,
    });
    expect(r.action).toBe('none');
    expect(h.create).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('writes the summary and fails clearly without Hub credentials', async () => {
    const fx = fixture(lines(20));
    let summary = '';
    let stderr = '';
    const code = await main(['weekly-check'], {
      ...io(fx),
      out: () => {},
      err: (s) => (stderr += s),
      env: { GITHUB_STEP_SUMMARY: join(fx.work, 'summary.md') },
    });
    summary = readFileSync(join(fx.work, 'summary.md'), 'utf8');
    expect(code).toBe(1);
    expect(summary).toMatch(/No card filed/);
    expect(summary).toMatch(/one\.diff/);
    expect(stderr).toMatch(/AGENT_HUB_BUMP_API_KEY/);
    expect(existsSync(join(fx.scratchRoot))).toBe(true);
    expect(readdirSync(fx.scratchRoot)).toEqual([]);
  });

  it('the card body carries the acceptance criteria', () => {
    const body = bumpCardBody({
      repository: 'coder/code-server',
      current: { tag: 'v4.146.0' },
      target: { tag: 'v4.147.0', commit: NEW_COMMIT },
      releases: [],
      advisories: [],
      upstreamSeries: { ok: true, count: 1 },
      patches: [],
      removed: { status: 'ok', scanned: 1, problems: [] },
    });
    expect(body).not.toMatch(/\*\*Security:\*\*/);
    expect(body).toMatch(/zero fuzz/);
    expect(body).toMatch(/code-server-release\.ts/);
  });
});

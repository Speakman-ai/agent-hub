import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  MAX_PATCH_FILES,
  STYLE_OVERRIDES,
  STYLE_PATCH,
  buildVersion,
  parsePin,
  parseSeries,
  patchFiles,
  patchHeader,
  patchProblems,
} from '../../editor-build/scripts/lib.mjs';
import {
  RELEASE_ABSENT_PATHS,
  RELEASE_PRESENT_CSS,
  REMOVED_STRINGS,
  SOURCE_RULES,
  checkRelease,
  checkRule,
  checkSource,
  findRemovedStrings,
  isScannedReleaseFile,
  isScannedSourceFile,
} from '../../editor-build/scripts/removed.mjs';
import { main } from '../../editor-build/scripts/editor-build.mjs';

const EDITOR_BUILD = resolve(import.meta.dirname, '../../editor-build');
const PATCHES = join(EDITOR_BUILD, 'patches');
const committedSeries = parseSeries(readFileSync(join(PATCHES, 'series'), 'utf8'));
const committedPin = parsePin(readFileSync(join(EDITOR_BUILD, 'upstream.json'), 'utf8'));

function hunk(file) {
  return [
    `Index: code-server/${file}`,
    '===================================================================',
    `--- code-server.orig/${file}`,
    `+++ code-server/${file}`,
    '@@ -1,1 +1,1 @@',
    '-a',
    '+b',
    '',
  ].join('\n');
}

const HEADER = 'Remove a thing\n\nWhy it goes.\n\nTo check: look for it.\n\n';

function write(root, rel, text) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}

function run(argv, dir = EDITOR_BUILD) {
  let stdout = '';
  let stderr = '';
  return main(argv, {
    out: (s) => (stdout += s),
    err: (s) => (stderr += s),
    env: {},
    dir,
  }).then((code) => ({ code, stdout, stderr }));
}

describe('patch headers and scope', () => {
  it('reads the header above the first diff and the files it touches', () => {
    const body = HEADER + hunk('lib/vscode/a.ts') + hunk('ci/b.sh') + hunk('lib/vscode/a.ts');
    expect(patchHeader(body)).toBe(HEADER.trim());
    expect(patchFiles(body)).toEqual(['lib/vscode/a.ts', 'ci/b.sh']);
    expect(patchProblems('x.diff', body)).toEqual([]);
  });

  it('requires a title, a reason and a To check paragraph', () => {
    expect(patchProblems('x.diff', hunk('ci/a.sh'))[0]).toMatch(/has no header/);
    expect(patchProblems('x.diff', `Title only\n\n${hunk('ci/a.sh')}`).join('\n')).toMatch(
      /title line, a blank line/,
    );
    expect(patchProblems('x.diff', `T\n\nWhy.\n\n${hunk('ci/a.sh')}`)).toEqual([
      expect.stringMatching(/no "To check:"/),
    ]);
    expect(
      patchProblems('x.diff', `${'t'.repeat(73)}\n\nWhy.\nTo check: x\n${hunk('ci/a.sh')}`)[0],
    ).toMatch(/longer than 72/);
  });

  it('refuses a patch that touches too many files or files outside the tree', () => {
    const many = Array.from({ length: MAX_PATCH_FILES + 1 }, (_, i) => hunk(`lib/vscode/f${i}.ts`));
    expect(patchProblems('x.diff', HEADER + many.join(''))).toEqual([
      expect.stringMatching(/touches 5 files.*single-purpose/),
    ]);
    expect(patchProblems('x.diff', HEADER + hunk('patches/series'))).toEqual([
      expect.stringMatching(/outside ci\/, src\/, lib\/vscode\//),
    ]);
  });

  it.each(committedSeries)('committed %s has a header and stays single-purpose', (name) => {
    const body = readFileSync(join(PATCHES, name), 'utf8');
    expect(patchProblems(name, body)).toEqual([]);
    expect(patchFiles(body).length).toBeGreaterThan(0);
  });

  it('lists every committed patch in the README table', () => {
    const readme = readFileSync(join(EDITOR_BUILD, 'README.md'), 'utf8');
    for (const name of committedSeries) expect(readme).toContain(`| \`${name}\``);
  });

  it('names only committed patches in the source and release rules', () => {
    const named = [
      ...REMOVED_STRINGS,
      ...SOURCE_RULES,
      ...RELEASE_ABSENT_PATHS,
      ...RELEASE_PRESENT_CSS,
    ].map((r) => r.patch);
    for (const n of named) expect(committedSeries).toContain(n);
    for (const n of committedSeries) expect(named).toContain(n);
  });
});

describe('the revision bump rule', () => {
  it('passes the committed pin against an older revision and fails against itself', async () => {
    const work = mkdtempSync(join(tmpdir(), 'editor-build-bump-'));
    const older = join(work, 'older.json');
    writeFileSync(
      older,
      JSON.stringify({
        ...JSON.parse(readFileSync(join(EDITOR_BUILD, 'upstream.json'), 'utf8')),
        revision: committedPin.revision - 1 || 1,
      }),
    );
    const same = join(work, 'same.json');
    writeFileSync(same, readFileSync(join(EDITOR_BUILD, 'upstream.json'), 'utf8'));
    expect(committedPin.revision).toBeGreaterThan(1);
    expect((await run(['check-bump', older, '1'])).code).toBe(0);
    const r = await run(['check-bump', same, '1']);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/Bump 'revision'/);
    expect((await run(['check-bump', same, '0'])).code).toBe(0);
  });
});

describe('removed-strings matcher', () => {
  it('finds each removed string in minified and NLS text', () => {
    const bundle = 'var a=localize(12,"code-server: {0}",v);';
    const nls = JSON.stringify(['Open Folder', 'Get Started with VS Code for the Web']);
    expect(findRemovedStrings(bundle).map((s) => s.patch)).toEqual(['about-dialog.diff']);
    expect(findRemovedStrings(nls).map((s) => s.patch)).toEqual(['no-web-walkthrough.diff']);
    expect(findRemovedStrings('Get Started with VS Code')).toEqual([]);
  });

  it('checks a rule for absent and present text', () => {
    const rule = {
      patch: 'p.diff',
      file: 'f.ts',
      what: 'thing',
      absent: ['old()'],
      present: [/new\(\d\)/],
    };
    expect(checkRule(rule, 'new(1)')).toEqual([]);
    expect(checkRule(rule, 'old() new(x)')).toEqual([
      'f.ts still has "old()" (p.diff: thing)',
      'f.ts lacks /new\\(\\d\\)/ (p.diff: thing)',
    ]);
    expect(checkRule(rule, null)).toEqual(['f.ts is missing (p.diff: thing)']);
  });

  it('scans bundles, NLS files and manifests but not maps, licenses or node_modules', () => {
    expect(isScannedReleaseFile('lib/vscode/out/vs/workbench/workbench.web.main.internal.js')).toBe(
      true,
    );
    expect(isScannedReleaseFile('lib/vscode/out/nls.messages.json')).toBe(true);
    expect(isScannedReleaseFile('lib/vscode/product.json')).toBe(true);
    expect(isScannedReleaseFile('lib/vscode/extensions/git/package.nls.json')).toBe(true);
    expect(isScannedReleaseFile('lib/vscode/extensions/git/dist/main.js')).toBe(true);
    expect(
      isScannedReleaseFile('lib/vscode/out/vs/workbench/workbench.web.main.internal.js.map'),
    ).toBe(false);
    expect(isScannedReleaseFile('lib/vscode/out/LICENSE.txt')).toBe(false);
    expect(isScannedReleaseFile('lib/vscode/ThirdPartyNotices.txt')).toBe(false);
    expect(isScannedReleaseFile('lib/vscode/extensions/node_modules/x/dist/a.js')).toBe(false);
    expect(isScannedReleaseFile('lib/vscode/extensions/git/README.md')).toBe(false);
    expect(isScannedSourceFile('lib/vscode/src/vs/workbench/browser/client.ts')).toBe(true);
    expect(isScannedSourceFile('lib/vscode/src/vs/workbench/test/browser/x.ts')).toBe(false);
    expect(isScannedSourceFile('lib/vscode/src/vs/workbench/a.test.ts')).toBe(false);
  });
});

function goodRelease(version) {
  const root = mkdtempSync(join(tmpdir(), 'editor-build-release-'));
  write(
    root,
    'lib/vscode/product.json',
    JSON.stringify({ nameShort: 'Agent Hub', nameLong: 'Agent Hub', agentHubBuild: version }),
  );
  write(
    root,
    'lib/vscode/out/nls.messages.json',
    JSON.stringify(['Agent Hub: {0}', 'Open Folder']),
  );
  write(root, 'lib/vscode/out/vs/workbench/workbench.web.main.internal.js', 'var x=1;');
  write(
    root,
    'lib/vscode/out/vs/workbench/workbench.web.main.internal.css',
    `html .monaco-workbench{${STYLE_PATCH.marker}:1}`,
  );
  write(root, 'lib/vscode/extensions/git/package.json', '{"name":"git"}');
  return root;
}

describe('checkRelease', () => {
  const version = buildVersion(committedPin);

  it('passes a clean release', () => {
    expect(checkRelease(goodRelease(version), version).problems).toEqual([]);
  });

  it('ignores removed strings quoted in source maps, licenses and node_modules', () => {
    const root = goodRelease(version);
    const text = 'Get Started with VS Code for the Web; code-server: {0}';
    write(root, 'lib/vscode/out/vs/workbench/workbench.web.main.internal.js.map', text);
    write(root, 'lib/vscode/ThirdPartyNotices.txt', text);
    write(root, 'lib/vscode/out/LICENSE.txt', text);
    write(root, 'lib/vscode/extensions/node_modules/dep/dist/index.js', text);
    write(root, 'lib/vscode/extensions/git/README.md', text);
    expect(checkRelease(root, version).problems).toEqual([]);
  });

  it('lists every hit with its file, plus wrong names, version and a shipped Copilot', () => {
    const root = goodRelease('4.146.0-ah1');
    write(root, 'lib/vscode/out/nls.messages.json', JSON.stringify(['code-server: {0}']));
    write(
      root,
      'lib/vscode/extensions/x/dist/web/ext.js',
      'title:"Get Started with VS Code for the Web"',
    );
    write(root, 'lib/vscode/extensions/copilot/package.json', '{}');
    write(
      root,
      'lib/vscode/product.json',
      JSON.stringify({ nameShort: 'code-server', nameLong: 'Agent Hub', agentHubBuild: '' }),
    );
    const { problems } = checkRelease(root, version);
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^product\.json nameShort is "code-server"/),
        expect.stringMatching(/agentHubBuild is "".*AGENT_HUB_BUILD/),
        'lib/vscode/extensions/copilot exists (no-copilot-extension.diff: the built-in Copilot extension)',
        'lib/vscode/out/nls.messages.json has "code-server: {0}" (about-dialog.diff: the Help > About detail line)',
        expect.stringMatching(
          /^lib\/vscode\/extensions\/x\/dist\/web\/ext\.js has "Get Started with VS Code for the Web"/,
        ),
      ]),
    );
    expect(problems).toHaveLength(5);
  });

  it('check-release exits 1 and names the file', async () => {
    const root = goodRelease(version);
    write(root, 'lib/vscode/out/nls.messages.json', '["code-server: {0}"]');
    const r = await run(['check-release', root]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('lib/vscode/out/nls.messages.json has "code-server: {0}"');
    expect((await run(['check-release', goodRelease(version)])).code).toBe(0);
  });
});

describe('checkSource', () => {
  it('reports every rule on an unpatched tree', () => {
    const root = mkdtempSync(join(tmpdir(), 'editor-build-src-'));
    write(
      root,
      'lib/vscode/src/vs/workbench/contrib/welcomeGettingStarted/common/gettingStartedContent.ts',
      "title: localize('x', \"Get Started with VS Code for the Web\"), id: 'SetupWeb'",
    );
    write(
      root,
      'lib/vscode/src/vs/workbench/contrib/welcomeGettingStarted/test/x.test.ts',
      'code-server: {0}',
    );
    const { problems } = checkSource(root);
    expect(problems).toContain(
      'lib/vscode/src/vs/workbench/contrib/welcomeGettingStarted/common/gettingStartedContent.ts still has "id: \'SetupWeb\'" (no-web-walkthrough.diff: the SetupWeb walkthrough)',
    );
    expect(problems).toContain(
      'lib/vscode/src/vs/workbench/contrib/welcomeGettingStarted/common/gettingStartedContent.ts has "Get Started with VS Code for the Web" (no-web-walkthrough.diff: the web walkthrough title)',
    );
    expect(problems.filter((p) => p.includes('/test/'))).toEqual([]);
    expect(problems.filter((p) => p.includes('is missing')).length).toBe(
      SOURCE_RULES.filter((r) => !r.file.endsWith('gettingStartedContent.ts')).length,
    );
  });

  it('passes the patched files our rules name', () => {
    // A tree holding just what each rule wants: the lines our patches write.
    const root = mkdtempSync(join(tmpdir(), 'editor-build-src-'));
    const byFile = new Map();
    for (const rule of SOURCE_RULES) {
      const parts = byFile.get(rule.file) ?? [];
      for (const p of rule.present ?? []) {
        // The style patch's override rules match upstream selectors, which the patch does not write.
        const override = STYLE_OVERRIDES.find(
          (o) => o.file === rule.file && p.test?.(`${o.selector} {`),
        );
        parts.push(
          typeof p === 'string' ? p : override ? `${override.selector} {\n}` : SAMPLES[rule.file],
        );
      }
      byFile.set(rule.file, parts);
    }
    for (const [file, parts] of byFile) write(root, file, parts.join('\n'));
    write(root, 'lib/vscode/src/vs/base/common/x.ts', 'export const a = 1;');
    expect(checkSource(root).problems).toEqual([]);
    expect(readdirSync(root)).toContain('lib');
  });
});

const SAMPLES = {
  'lib/vscode/src/vs/workbench/services/chat/common/chatEntitlementService.ts':
    '\t\tif (isWeb) {\n\t\t\t// Agent Hub: the built-in AI features are never offered in this build.\n\t\t\tChatEntitlementContextKeys.Setup.hidden.bindTo(this.contextKeyService).set(true);\n\t\t\treturn;\n\t\t}',
  'lib/vscode/src/vs/workbench/contrib/chat/browser/chat.shared.contribution.ts':
    "\t\t[ChatAIDisabledSettingId]: {\n\t\t\ttype: 'boolean',\n\t\t\tdefault: true,\n\t\t},",
  'lib/vscode/src/vs/workbench/browser/parts/editor/editorTabsControl.ts':
    '\tprivate static readonly EDITOR_TAB_HEIGHT = {\n\t\tnormal: 35 as const,\n\t\tcompact: 22 as const,',
  'lib/vscode/src/vs/workbench/browser/part.ts':
    '\tprivate static readonly HEADER_HEIGHT = 35;\n\tprivate static readonly TITLE_HEIGHT = 35;',
};

describe('the committed series against a copy', () => {
  it('validate fails when a patch loses its header', async () => {
    const work = mkdtempSync(join(tmpdir(), 'editor-build-'));
    const dir = join(work, 'editor-build');
    cpSync(EDITOR_BUILD, dir, { recursive: true });
    const name = committedSeries[0];
    const body = readFileSync(join(dir, 'patches', name), 'utf8');
    writeFileSync(join(dir, 'patches', name), body.slice(body.indexOf('Index: ')));
    const r = await run(['validate'], dir);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`${name} has no header`);
  });
});

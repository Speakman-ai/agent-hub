import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  STYLE_OVERRIDES,
  STYLE_PATCH,
  cssDeclarations,
  overrideProblems,
  overrideSelector,
  parseSeries,
  patchSections,
  styleSheetFromPatch,
  styleSheetProblems,
  stylePatchProblems,
  validatePatchDir,
} from '../../editor-build/scripts/lib.mjs';
import {
  RELEASE_PRESENT_CSS,
  SOURCE_RULES,
  checkRule,
  missingReleaseCss,
} from '../../editor-build/scripts/removed.mjs';
import { designTokenCssVariables, fontSizes, radii, spacing } from '../../shared/designTokens.ts';

const PATCHES = resolve(import.meta.dirname, '../../editor-build/patches');
const committed = readFileSync(join(PATCHES, STYLE_PATCH.name), 'utf8');
const committedCss = styleSheetFromPatch(committed);

const HEADER = 'Style a thing\n\nWhy.\n\nTo check: look.\n\n';

function newFile(file, lines) {
  return [
    `Index: code-server/${file}`,
    '===================================================================',
    '--- /dev/null',
    `+++ code-server/${file}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
    '',
  ].join('\n');
}

function change(file, removed, added) {
  return [
    `Index: code-server/${file}`,
    '===================================================================',
    `--- code-server.orig/${file}`,
    `+++ code-server/${file}`,
    `@@ -1,${removed.length + 1} +1,${added.length + 1} @@`,
    ' // context',
    ...removed.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
    '',
  ].join('\n');
}

const GOOD_CSS = [
  'html .monaco-workbench {',
  `\t${STYLE_PATCH.marker}: 1;`,
  '\t--ah-radius-md: 6px;',
  '\t--vscode-cornerRadius-medium: var(--ah-radius-md);',
  '}',
  'html .monaco-workbench .tab {',
  '\tborder-radius: var(--ah-radius-md);',
  '\tcolor: var(--vscode-tab-activeForeground);',
  '\twidth: calc(100% - 2 * var(--ah-radius-md));',
  '}',
];

function stylePatch(
  cssLines = GOOD_CSS,
  loader = change(STYLE_PATCH.loader, [], [STYLE_PATCH.loadLine]),
) {
  return HEADER + newFile(STYLE_PATCH.stylesheet, cssLines) + loader;
}

describe('style patch scope (CSS only)', () => {
  it('reads added and removed lines per file by hunk counts', () => {
    const body = change('a.ts', ['-- old', 'x'], ['y']);
    expect(patchSections(body)).toEqual([
      { file: 'a.ts', isNew: false, added: ['y'], removed: ['-- old', 'x'] },
    ]);
  });

  it('accepts a stylesheet plus the one load line', () => {
    expect(stylePatchProblems('s.diff', stylePatch(), [])).toEqual([]);
  });

  it('accepts changes to other .css files', () => {
    const body = stylePatch() + change('lib/vscode/src/vs/x/media/a.css', ['a {}'], ['b {}']);
    expect(stylePatchProblems('s.diff', body, [])).toEqual([]);
  });

  it('refuses a change to any non-CSS file', () => {
    const body = stylePatch() + change('lib/vscode/src/vs/x/a.ts', [], ['doThing();']);
    expect(stylePatchProblems('s.diff', body, [])).toEqual([
      expect.stringMatching(
        /changes lib\/vscode\/src\/vs\/x\/a\.ts; a style patch may change only \.css/,
      ),
    ]);
  });

  it('refuses a loader change beyond the load line', () => {
    const extra = change(STYLE_PATCH.loader, [], [STYLE_PATCH.loadLine, 'doThing();']);
    const removes = change(STYLE_PATCH.loader, ['import x;'], [STYLE_PATCH.loadLine]);
    expect(stylePatchProblems('s.diff', stylePatch(GOOD_CSS, extra), [])).toEqual([
      expect.stringMatching(/may only add/),
    ]);
    expect(stylePatchProblems('s.diff', stylePatch(GOOD_CSS, removes), [])).toEqual([
      expect.stringMatching(/may only add/),
    ]);
  });

  it('requires the stylesheet and its load line', () => {
    expect(stylePatchProblems('s.diff', stylePatch(GOOD_CSS, ''), []).join('\n')).toMatch(
      /does not load its stylesheet/,
    );
    const noSheet = HEADER + change(STYLE_PATCH.loader, [], [STYLE_PATCH.loadLine]);
    expect(stylePatchProblems('s.diff', noSheet, []).join('\n')).toMatch(/does not add/);
  });

  it('is applied by validate to the style patch only', () => {
    const bad = stylePatch() + change('lib/vscode/src/vs/x/a.ts', [], ['doThing();']);
    const { errors } = validatePatchDir(`${STYLE_PATCH.name}\n`, [STYLE_PATCH.name], () => bad);
    expect(errors.join('\n')).toMatch(/may change only \.css/);
  });

  it('holds for the committed patch, which is in the series', () => {
    expect(parseSeries(readFileSync(join(PATCHES, 'series'), 'utf8'))).toContain(STYLE_PATCH.name);
    expect(stylePatchProblems(STYLE_PATCH.name, committed)).toEqual([]);
    expect(
      patchSections(committed)
        .map((s) => s.file)
        .sort(),
    ).toEqual([STYLE_PATCH.loader, STYLE_PATCH.stylesheet].sort());
  });
});

describe('style patch stylesheet rules', () => {
  const css = (...lines) => `a {\n${STYLE_PATCH.marker}: 1;\n${lines.join('\n')}\n}\n`;

  it.each([
    ['color: #38bdf8;', /hex color/],
    ['color: rgb(1, 2, 3);', /may be a color/],
    ['background: red;', /"red" may be a color/],
    ['height: 36px;', /literal size/],
    ['padding: 1em;', /literal size/],
    ['color: var(--my-color);', /neither a declared/],
    ['border-radius: var(--ah-undeclared);', /neither a declared/],
    ['--ah-radius-md: red;', /one px size/],
    ['--vscode-tab-activeBorder: var(--ah-radius-md);', /only --vscode-\* sizes/],
    ['--vscode-focusBorder: #fff;', /only --vscode-\* sizes/],
    ['background: url(x.png);', /loads or runs/],
  ])('refuses %s', (decl, problem) => {
    expect(styleSheetProblems(css('--ah-radius-md: 6px;', decl)).join('\n')).toMatch(problem);
  });

  it('refuses nested blocks and a missing marker', () => {
    expect(styleSheetProblems(`@media x { a { ${STYLE_PATCH.marker}: 1; } }`).join('\n')).toMatch(
      /nested braces/,
    );
    expect(styleSheetProblems('a { color: var(--vscode-foreground); }').join('\n')).toMatch(
      /does not declare --ah-style-patch/,
    );
  });

  it('accepts theme variables, keywords and calc over --ah-* sizes', () => {
    expect(styleSheetProblems(GOOD_CSS.join('\n'))).toEqual([]);
  });
});

describe('the committed stylesheet and the design tokens', () => {
  const tokens = new Map(designTokenCssVariables());
  const sizes = cssDeclarations(committedCss).filter(
    (d) => d.prop.startsWith('--ah-') && d.prop !== STYLE_PATCH.marker,
  );

  it('declares sizes', () => {
    expect(sizes.length).toBeGreaterThan(0);
  });

  it.each(sizes.map((d) => [d.prop, d.value]))('%s matches the token value', (prop, value) => {
    expect(tokens.has(prop), `${prop} is not a design token (shared/designTokens.ts)`).toBe(true);
    expect(value).toBe(tokens.get(prop));
  });
});

describe('overrides of upstream rules', () => {
  it('repeats every upstream selector behind the prefix that outranks it', () => {
    expect(overrideProblems(committedCss)).toEqual([]);
  });

  it('fails when a rule only shares the shape of the upstream selector', () => {
    const upstream = {
      file: 'x.css',
      selector: '.monaco-workbench .tab.active.tab-border-bottom > .line',
      upstream: { height: '1px' },
    };
    const weaker = `html .monaco-workbench .tab.active > .line { height: var(--ah-space-0_5); }`;
    expect(overrideProblems(weaker, [upstream])).toEqual([
      expect.stringMatching(
        /no rule for "html \.monaco-workbench \.tab\.active\.tab-border-bottom > \.line"/,
      ),
    ]);
    const unrelated = `${overrideSelector(upstream.selector)} { color: var(--vscode-foreground); }`;
    expect(overrideProblems(unrelated, [upstream])).toEqual([
      expect.stringMatching(/sets none of height/),
    ]);
  });

  it('has a source rule per upstream selector that fails when the selector is renamed', () => {
    for (const o of STYLE_OVERRIDES) {
      const rule = SOURCE_RULES.find(
        (r) => r.file === o.file && r.present.some((n) => n.test?.(`${o.selector} {`)),
      );
      expect(rule, o.selector).toBeDefined();
      expect(checkRule(rule, `${o.selector},\n.other {\n}`)).toEqual([]);
      expect(checkRule(rule, `${o.selector}.renamed {\n}`)[0]).toMatch(/lacks/);
    }
  });
});

// The upstream rules load after the stylesheet: the bundle's order is not
// fixed, and this is the order in which a weaker selector would lose.
let chromiumPath;
try {
  const { chromium } = await import('playwright');
  chromiumPath = chromium.executablePath();
} catch {
  chromiumPath = undefined;
}

const FIXTURE = `<div class="monaco-workbench">
 <div class="part editor"><div class="content"><div class="editor-group-container active"><div class="title tabs">
  <div class="tabs-and-actions-container"><div class="tabs-container">
   <div id="tab" class="tab active selected tab-border-bottom tab-border-top" style="border-right: 1px solid">
    <div id="top" class="tab-border-top-container"></div><div id="under" class="tab-border-bottom-container"></div>
   </div>
 </div></div></div></div></div></div>
 <div class="part sidebar pane-composite-part"><div class="title"><div class="title-label"><h2 id="sidebar">Explorer</h2></div></div>
  <div class="monaco-pane-view"><div class="pane"><div class="pane-header"><h3 id="section" class="title">Outline</h3></div></div></div></div>
 <div class="part auxiliarybar pane-composite-part"><div class="title"><div class="title-label"><h2 id="aux">Chat</h2></div></div></div>
 <div class="part panel pane-composite-part"><div class="title"><div class="composite-bar-container"><div class="composite-bar"><div class="monaco-action-bar"><ul>
  <li id="panelTab" class="action-item checked"><a>Problems</a><div id="indicator" class="active-item-indicator"></div></li>
 </ul></div></div></div></div></div>
 <div id="input" class="monaco-inputbox"></div><a id="button" class="monaco-text-button">OK</a>
</div>`;

describe.skipIf(!chromiumPath || !existsSync(chromiumPath))('computed styles in Chromium', () => {
  it('wins over the upstream rules it overrides', async () => {
    const { chromium } = await import('playwright');
    const upstreamCss = STYLE_OVERRIDES.map(
      (o) =>
        `${o.selector} { ${Object.entries(o.upstream)
          .map(([k, v]) => `${k}: ${v};`)
          .join(' ')} }`,
    ).join('\n');
    const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
    try {
      const page = await browser.newPage();
      await page.setContent(
        `<!doctype html><html><head><style>${committedCss}</style><style>${upstreamCss}</style></head><body>${FIXTURE}</body></html>`,
      );
      const got = await page.evaluate(() => {
        const { document, getComputedStyle } = globalThis;
        const s = (id, pseudo) => getComputedStyle(document.getElementById(id), pseudo);
        return {
          tabBorderRight: s('tab').borderRightWidth,
          tabPaddingLeft: s('tab').paddingLeft,
          underline: s('under').height,
          topBorder: s('top').display,
          sidebar: [s('sidebar').fontSize, s('sidebar').textTransform],
          aux: [s('aux').fontSize, s('aux').textTransform],
          section: [s('section').fontSize, s('section').textTransform],
          panelTab: [
            s('panelTab').fontSize,
            s('panelTab').textTransform,
            s('panelTab').paddingLeft,
          ],
          indicator: [
            s('indicator').left,
            s('indicator', '::before').borderTopWidth,
            s('indicator', '::before').bottom,
          ],
          input: s('input').borderRadius,
          button: s('button').borderRadius,
        };
      });
      const px = (n) => `${n}px`;
      expect(got).toEqual({
        tabBorderRight: '0px',
        tabPaddingLeft: px(spacing[3]),
        underline: px(spacing[0.5]),
        topBorder: 'none',
        sidebar: [px(fontSizes.ui), 'none'],
        aux: [px(fontSizes.ui), 'none'],
        section: [px(fontSizes.small), 'none'],
        panelTab: [px(fontSizes.ui), 'none', px(spacing[3])],
        indicator: [px(spacing[3]), px(spacing[0.5]), '0px'],
        input: px(radii.md),
        button: px(radii.md),
      });
    } finally {
      await browser.close();
    }
  });
});

describe('style patch checks after apply and on the release', () => {
  it('has a source rule for the load line and the stylesheet', () => {
    const rules = SOURCE_RULES.filter(
      (r) => r.file === STYLE_PATCH.loader || r.file === STYLE_PATCH.stylesheet,
    );
    expect(rules.map((r) => r.file).sort()).toEqual(
      [STYLE_PATCH.loader, STYLE_PATCH.stylesheet].sort(),
    );
    const loader = rules.find((r) => r.file === STYLE_PATCH.loader);
    expect(checkRule(loader, `import './media/style.css';\n${STYLE_PATCH.loadLine}\n`)).toEqual([]);
    expect(checkRule(loader, "import './media/style.css';\n")[0]).toMatch(/lacks/);
    const sheet = rules.find((r) => r.file === STYLE_PATCH.stylesheet);
    expect(checkRule(sheet, committedCss)).toEqual([]);
    expect(checkRule(sheet, null)[0]).toMatch(/is missing/);
  });

  it('fails a release whose stylesheets lack the marker', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const root = mkdtempSync(join(tmpdir(), 'editor-build-style-'));
    const dir = join(root, 'lib/vscode/out/vs/workbench');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'workbench.web.main.css'), '.a{color:red}');
    expect(missingReleaseCss(root)).toEqual([
      expect.stringMatching(/no stylesheet under lib\/vscode\/out has "--ah-style-patch"/),
    ]);
    writeFileSync(
      join(dir, 'workbench.web.main.css'),
      `html .monaco-workbench{${STYLE_PATCH.marker}:1}`,
    );
    expect(missingReleaseCss(root)).toEqual([]);
    expect(RELEASE_PRESENT_CSS.map((r) => r.patch)).toEqual([STYLE_PATCH.name]);
  });
});

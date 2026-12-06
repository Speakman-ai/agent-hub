// What our patches remove from code-server, and the checks that keep it
// removed, plus the checks that the style patch's stylesheet is loaded and
// shipped. Two places run them:
//
// - checkSource: the patched source tree, right after apply.sh, so a patch that
//   applies but no longer does its job fails in the Finalize apply check, long
//   before a build.
// - checkRelease: the built release/ directory, before it is packaged, so a
//   string that came back through another file fails the workflow instead of
//   shipping.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { STYLE_OVERRIDES, STYLE_PATCH } from './lib.mjs';

export const AGENT_HUB_NAME = 'Agent Hub';

export const EDITOR_LAYOUT_FILE = 'editor-build/editor-layout.json';

/**
 * Heights VS Code fixes in TypeScript that Agent Hub's own bars match
 * (layout.tabStrip in shared/designTokens.ts), recorded for the pinned
 * upstream in editor-layout.json.
 */
export function parseEditorLayout(text) {
  const raw = JSON.parse(text);
  for (const key of ['editorTabHeight', 'partTitleHeight']) {
    if (!Number.isInteger(raw?.[key]) || raw[key] <= 0) {
      throw new Error(`${EDITOR_LAYOUT_FILE} '${key}' must be a positive integer.`);
    }
  }
  return { editorTabHeight: raw.editorTabHeight, partTitleHeight: raw.partTitleHeight };
}

export const EDITOR_LAYOUT = parseEditorLayout(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../editor-layout.json'), 'utf8'),
);

/** Source rules that fail when upstream moves a height recorded in editor-layout.json. */
export function editorLayoutRules(rec = EDITOR_LAYOUT) {
  const fix = `update ${EDITOR_LAYOUT_FILE} and layout.tabStrip in shared/designTokens.ts`;
  return [
    {
      patch: STYLE_PATCH.name,
      file: 'lib/vscode/src/vs/workbench/browser/parts/editor/editorTabsControl.ts',
      what: `EditorTabsControl.EDITOR_TAB_HEIGHT.normal is no longer ${rec.editorTabHeight}; ${fix}`,
      present: [
        new RegExp(`EDITOR_TAB_HEIGHT\\s*=\\s*\\{\\s*normal:\\s*${rec.editorTabHeight}\\b`),
      ],
    },
    {
      patch: STYLE_PATCH.name,
      file: 'lib/vscode/src/vs/workbench/browser/part.ts',
      what: `PartLayout.TITLE_HEIGHT is no longer ${rec.partTitleHeight}; ${fix}`,
      present: [new RegExp(`\\bTITLE_HEIGHT\\s*=\\s*${rec.partTitleHeight}\\s*;`)],
    },
  ];
}

/**
 * User-visible strings that must not appear anywhere in the patched VS Code
 * sources or in the built output. Each one is removed at the source by the
 * named patch, so its reappearance means the patch stopped working or upstream
 * added the same text somewhere else.
 *
 * Not listed, on purpose: "Sign out of {0}" (the message stays, only its
 * argument changes; product.json names are checked instead), the Accounts
 * label (VS Code uses it for other things) and the Copilot setup command
 * title (that action is still compiled but never registered; the gate is
 * checked in SOURCE_RULES).
 */
export const REMOVED_STRINGS = [
  {
    text: 'Get Started with VS Code for the Web',
    patch: 'no-web-walkthrough.diff',
    what: 'the web walkthrough title',
  },
  {
    text: 'code-server: {0}',
    patch: 'about-dialog.diff',
    what: 'the Help > About detail line',
  },
];

/**
 * Per-file checks on the patched sources, for removals a global string search
 * cannot see. Paths are relative to the code-server checkout. `absent` and
 * `present` hold strings or RegExps.
 */
export const SOURCE_RULES = [
  {
    patch: 'product-name.diff',
    file: 'ci/build/build-vscode.sh',
    what: 'product.json names',
    absent: ['"nameShort": "code-server"', '"nameLong": "code-server"'],
    present: [`"nameShort": "${AGENT_HUB_NAME}"`, `"nameLong": "${AGENT_HUB_NAME}"`],
  },
  {
    patch: 'product-name.diff',
    file: 'lib/vscode/src/vs/workbench/browser/client.ts',
    what: '"Sign out of code-server" in the application menu',
    absent: [/"Sign out of \{0\}",\s*'code-server'/, /insecure context[^\n]*",\s*'code-server'/],
  },
  {
    patch: 'about-dialog.diff',
    file: 'ci/build/build-vscode.sh',
    what: 'the build version for Help > About',
    present: ['"agentHubBuild": "${AGENT_HUB_BUILD:-}"'],
  },
  {
    patch: 'no-builtin-ai.diff',
    file: 'lib/vscode/src/vs/workbench/services/chat/common/chatEntitlementService.ts',
    what: 'the chat setup gate (Copilot setup commands, prompts and views)',
    absent: ['isWeb && !environmentService.remoteAuthority'],
    present: [
      /if \(isWeb\) \{\s*\/\/ Agent Hub:[^\n]*\n\s*ChatEntitlementContextKeys\.Setup\.hidden\.bindTo\(this\.contextKeyService\)\.set\(true\);\s*return;/,
      '.set(isWeb || hidden)',
    ],
  },
  {
    patch: 'no-builtin-ai.diff',
    file: 'lib/vscode/src/vs/workbench/contrib/chat/browser/chat.shared.contribution.ts',
    what: 'chat.disableAIFeatures defaulting to true',
    present: [/\[ChatAIDisabledSettingId\]: \{[^}]*default: true,/],
  },
  {
    patch: 'no-copilot-extension.diff',
    file: 'ci/build/build-vscode.sh',
    what: 'the built-in Copilot extension build step',
    absent: ['compile-copilot-extension-full-build'],
  },
  {
    patch: 'no-copilot-extension.diff',
    file: 'lib/vscode/build/gulpfile.reh.ts',
    what: 'the built-in Copilot extension in the server package',
    present: [".filter(name => name !== 'copilot')"],
  },
  {
    patch: 'no-web-walkthrough.diff',
    file: 'lib/vscode/src/vs/workbench/contrib/welcomeGettingStarted/common/gettingStartedContent.ts',
    what: 'the SetupWeb walkthrough',
    absent: ["id: 'SetupWeb'"],
  },
  {
    patch: 'no-accounts-entry.diff',
    file: 'lib/vscode/src/vs/workbench/browser/parts/globalCompositeBar.ts',
    what: 'the Accounts entry and its toggles',
    absent: [
      'ACCOUNTS_VISIBILITY_PREFERENCE_KEY, StorageScope.PROFILE, true)',
      "'toggle.hideAccounts'",
      "'toggleAccountsVisibility'",
    ],
  },
  {
    patch: STYLE_PATCH.name,
    file: STYLE_PATCH.loader,
    what: 'the line that loads the Agent Hub stylesheet',
    present: [STYLE_PATCH.loadLine],
  },
  {
    patch: STYLE_PATCH.name,
    file: STYLE_PATCH.stylesheet,
    what: 'the Agent Hub stylesheet',
    present: [STYLE_PATCH.marker],
  },
  ...STYLE_OVERRIDES.map((o) => ({
    patch: STYLE_PATCH.name,
    file: o.file,
    what: 'an upstream rule the Agent Hub stylesheet overrides (update STYLE_OVERRIDES and the stylesheet)',
    present: [new RegExp(`(^|,|\\n)${escapeRegExp(o.selector)}\\s*(,|\\{)`, 'm')],
  })),
  ...editorLayoutRules(),
];

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Paths that must not exist in the built release. */
export const RELEASE_ABSENT_PATHS = [
  {
    path: 'lib/vscode/extensions/copilot',
    patch: 'no-copilot-extension.diff',
    what: 'the built-in Copilot extension',
  },
];

/**
 * Text that must be in at least one built stylesheet under lib/vscode/out:
 * the workbench bundles its CSS imports, so a missing marker means the
 * stylesheet was dropped from the build.
 */
export const RELEASE_PRESENT_CSS = [
  { text: STYLE_PATCH.marker, patch: STYLE_PATCH.name, what: 'the Agent Hub stylesheet' },
];

function hasMatch(text, needle) {
  return typeof needle === 'string' ? text.includes(needle) : needle.test(text);
}

function show(needle) {
  return typeof needle === 'string' ? JSON.stringify(needle) : String(needle);
}

/** The REMOVED_STRINGS found in one file's text. */
export function findRemovedStrings(text, strings = REMOVED_STRINGS) {
  return strings.filter((s) => text.includes(s.text));
}

/** Problems for one SOURCE_RULES entry given its file's text (null: missing). */
export function checkRule(rule, text) {
  if (text === null) return [`${rule.file} is missing (${rule.patch}: ${rule.what})`];
  const problems = [];
  for (const n of rule.absent ?? []) {
    if (hasMatch(text, n)) {
      problems.push(`${rule.file} still has ${show(n)} (${rule.patch}: ${rule.what})`);
    }
  }
  for (const n of rule.present ?? []) {
    if (!hasMatch(text, n)) {
      problems.push(`${rule.file} lacks ${show(n)} (${rule.patch}: ${rule.what})`);
    }
  }
  return problems;
}

/**
 * Text files of the release that can carry UI strings: the workbench and
 * server bundles, the NLS message files, product.json and the built-in
 * extensions' manifests and bundles. Source maps, licenses, third-party
 * notices and node_modules are skipped: they quote upstream text that is not
 * shown in the UI.
 */
export function isScannedReleaseFile(relPath) {
  const p = relPath.split(sep).join('/');
  if (p.includes('/node_modules/')) return false;
  if (/\.map$/.test(p)) return false;
  const base = p.slice(p.lastIndexOf('/') + 1);
  if (/^(LICENSE|ThirdPartyNotices|NOTICE|cglicenses)/i.test(base)) return false;
  if (p === 'lib/vscode/product.json') return true;
  if (p.startsWith('lib/vscode/out/')) return /\.(js|json)$/.test(p);
  if (p.startsWith('lib/vscode/extensions/')) {
    return /\/(package|package\.nls)\.json$/.test(p) || /\/dist\/.+\.js$/.test(p);
  }
  return false;
}

/** VS Code sources that ship UI: lib/vscode/src/vs, minus tests. */
export function isScannedSourceFile(relPath) {
  const p = relPath.split(sep).join('/');
  if (!p.startsWith('lib/vscode/src/vs/')) return false;
  if (!/\.ts$/.test(p) || /\.test\.ts$/.test(p)) return false;
  return !/\/test\//.test(p);
}

function* walk(root, dir, keep) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const abs = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      yield* walk(root, abs, keep);
    } else if (e.isFile()) {
      const rel = relative(root, abs);
      if (keep(rel)) yield rel;
    }
  }
}

function scanStrings(root, startDirs, keep) {
  const hits = [];
  let scanned = 0;
  for (const start of startDirs) {
    const dir = join(root, start);
    if (!existsSync(dir)) continue;
    const files = statSync(dir).isFile() ? [start] : walk(root, dir, keep);
    for (const rel of files) {
      scanned++;
      for (const s of findRemovedStrings(readFileSync(join(root, rel), 'utf8'))) {
        hits.push(
          `${rel.split(sep).join('/')} has ${JSON.stringify(s.text)} (${s.patch}: ${s.what})`,
        );
      }
    }
  }
  return { hits, scanned };
}

/** Check a patched code-server checkout. Returns problems and a file count. */
export function checkSource(root) {
  const problems = [];
  for (const rule of SOURCE_RULES) {
    const abs = join(root, rule.file);
    problems.push(...checkRule(rule, existsSync(abs) ? readFileSync(abs, 'utf8') : null));
  }
  const { hits, scanned } = scanStrings(root, ['lib/vscode/src/vs'], isScannedSourceFile);
  if (scanned === 0)
    problems.push('no VS Code sources under lib/vscode/src/vs; is this a code-server checkout?');
  problems.push(...hits);
  return { problems, scanned };
}

/**
 * Check a built release directory (what package.sh tars). `buildVersion`, when
 * given, must be the agentHubBuild in product.json.
 */
export function checkRelease(root, buildVersion) {
  const problems = [];
  const productPath = join(root, 'lib/vscode/product.json');
  if (!existsSync(productPath)) {
    problems.push('lib/vscode/product.json is missing; is this a code-server release directory?');
  } else {
    let product = {};
    try {
      product = JSON.parse(readFileSync(productPath, 'utf8'));
    } catch (e) {
      problems.push(`lib/vscode/product.json is not valid JSON: ${e.message}`);
    }
    for (const key of ['nameShort', 'nameLong']) {
      if (product[key] !== AGENT_HUB_NAME) {
        problems.push(
          `product.json ${key} is ${JSON.stringify(product[key])}, expected "${AGENT_HUB_NAME}" (product-name.diff)`,
        );
      }
    }
    if (buildVersion && product.agentHubBuild !== buildVersion) {
      problems.push(
        `product.json agentHubBuild is ${JSON.stringify(product.agentHubBuild)}, expected "${buildVersion}" (about-dialog.diff; is AGENT_HUB_BUILD set?)`,
      );
    }
  }
  for (const a of RELEASE_ABSENT_PATHS) {
    if (existsSync(join(root, a.path))) problems.push(`${a.path} exists (${a.patch}: ${a.what})`);
  }
  const { hits, scanned } = scanStrings(
    root,
    ['lib/vscode/product.json', 'lib/vscode/out', 'lib/vscode/extensions'],
    isScannedReleaseFile,
  );
  problems.push(...hits);
  problems.push(...missingReleaseCss(root));
  return { problems, scanned };
}

/** RELEASE_PRESENT_CSS entries found in no stylesheet of the release. */
export function missingReleaseCss(root, wanted = RELEASE_PRESENT_CSS) {
  const left = new Set(wanted);
  const out = join(root, 'lib/vscode/out');
  if (existsSync(out)) {
    for (const rel of walk(root, out, (p) => p.endsWith('.css'))) {
      const text = readFileSync(join(root, rel), 'utf8');
      for (const w of left) if (text.includes(w.text)) left.delete(w);
      if (left.size === 0) break;
    }
  }
  return [...left].map(
    (w) =>
      `no stylesheet under lib/vscode/out has ${JSON.stringify(w.text)} (${w.patch}: ${w.what})`,
  );
}

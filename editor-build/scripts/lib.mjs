// Pure helpers for the code-server build: the upstream pin, the patch series,
// artifact naming, the release manifest and its printers. No I/O here except
// through injected callbacks, so every rule is unit-testable.

export const PATCH_SUBDIR = 'agent-hub';

/**
 * Build targets. `os`/`arch` follow upstream's tarball naming (ci/lib.sh);
 * `appTarget` is the key electron/code-server-release.ts uses.
 */
export const TARGETS = [
  { id: 'macos-arm64', os: 'macos', arch: 'arm64', appTarget: 'darwin-arm64' },
  { id: 'macos-amd64', os: 'macos', arch: 'amd64', appTarget: 'darwin-x64' },
  { id: 'linux-arm64', os: 'linux', arch: 'arm64', appTarget: 'linux-arm64' },
  { id: 'linux-amd64', os: 'linux', arch: 'amd64', appTarget: 'linux-x64' },
  { id: 'windows-amd64', os: 'windows', arch: 'amd64', appTarget: 'win32-x64' },
];

const SHA1_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const TAG_RE = /^v(\d+\.\d+\.\d+)$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PATCH_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(diff|patch)$/;

export class EditorBuildError extends Error {}

function fail(msg) {
  throw new EditorBuildError(msg);
}

/** Parse and validate editor-build/upstream.json. */
export function parsePin(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    fail(`upstream.json is not valid JSON: ${e.message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    fail('upstream.json must be an object.');
  const allowed = new Set(['repository', 'tag', 'commit', 'revision']);
  for (const k of Object.keys(raw)) {
    if (!allowed.has(k)) fail(`upstream.json has an unknown key '${k}'.`);
  }
  const { repository, tag, commit, revision } = raw;
  if (typeof repository !== 'string' || !REPO_RE.test(repository)) {
    fail(`upstream.json 'repository' must be owner/name, got ${JSON.stringify(repository)}.`);
  }
  const m = typeof tag === 'string' ? TAG_RE.exec(tag) : null;
  if (!m) fail(`upstream.json 'tag' must look like v4.146.0, got ${JSON.stringify(tag)}.`);
  if (typeof commit !== 'string' || !SHA1_RE.test(commit)) {
    fail(
      `upstream.json 'commit' must be a full 40-character lowercase SHA, got ${JSON.stringify(commit)}.`,
    );
  }
  if (!Number.isInteger(revision) || revision < 1) {
    fail(`upstream.json 'revision' must be a positive integer, got ${JSON.stringify(revision)}.`);
  }
  return { repository, tag, commit, revision, upstreamVersion: m[1] };
}

/** `4.146.0-ah1`: upstream version plus our build revision. */
export function buildVersion(pin) {
  return `${pin.upstreamVersion}-ah${pin.revision}`;
}

/** S3 key prefix for one published revision. Always ends with a slash. */
export function releasePrefix(pin) {
  return `code-server/${buildVersion(pin)}/`;
}

export function findTarget(id) {
  const t = TARGETS.find((x) => x.id === id);
  if (!t) fail(`Unknown target '${id}'. Known: ${TARGETS.map((x) => x.id).join(', ')}.`);
  return t;
}

export function artifactName(pin, targetId) {
  findTarget(targetId);
  return `code-server-${buildVersion(pin)}-${targetId}.tar.gz`;
}

/**
 * A published revision is immutable. `existingKeyCount` is how many objects
 * the bucket already holds under the revision's prefix.
 */
export function assertPrefixFree(pin, existingKeyCount) {
  if (existingKeyCount > 0) {
    fail(
      `${releasePrefix(pin)} already exists in the release bucket. A published revision is ` +
        `never overwritten: bump 'revision' in editor-build/upstream.json to publish a new build.`,
    );
  }
}

/**
 * A change to the pin or the patches publishes a new build, so it must carry a
 * new revision: the workflow refuses to overwrite the old one. `basePin` is
 * null when the base has no upstream.json yet.
 */
export function assertRevisionBumped(basePin, headPin, buildInputsChanged) {
  if (!buildInputsChanged || basePin === null) return;
  if (buildVersion(basePin) === buildVersion(headPin)) {
    fail(
      `editor-build/upstream.json or editor-build/patches changed but the build is still ` +
        `${buildVersion(headPin)}. Bump 'revision' (or the tag) so the build publishes as a new revision.`,
    );
  }
}

/**
 * Parse a quilt series file. Blank lines and `#` comments are skipped. Patch
 * options (`foo.diff -p0`) are refused: the Windows build applies the series
 * with `git apply`, which would ignore them.
 */
export function parseSeries(text) {
  const names = [];
  const seen = new Set();
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '').trim();
    if (line === '' || line.startsWith('#')) continue;
    const where = `series line ${i + 1}`;
    if (/\s/.test(line)) fail(`${where}: patch options are not supported ('${line}').`);
    if (!PATCH_NAME_RE.test(line)) {
      fail(`${where}: '${line}' must be a plain file name ending in .diff or .patch.`);
    }
    if (seen.has(line)) fail(`${where}: '${line}' is listed twice.`);
    seen.add(line);
    names.push(line);
  }
  return names;
}

/** Most files one of our patches may touch: each patch does one thing. */
export const MAX_PATCH_FILES = 4;
const PATCH_ROOTS = ['ci/', 'src/', 'lib/vscode/'];

/** The description quilt keeps above the first diff (`quilt header`). */
export function patchHeader(body) {
  const m = /^(Index: |--- )/m.exec(body);
  return (m ? body.slice(0, m.index) : body).trim();
}

/** Files a patch changes, relative to the code-server root. */
export function patchFiles(body) {
  const files = [];
  for (const m of body.matchAll(/^\+\+\+ code-server\/(\S+)/gm)) {
    if (!files.includes(m[1])) files.push(m[1]);
  }
  return files;
}

/**
 * Header and scope rules for one of our patches: a one-line title, a body
 * saying what it removes and why, a "To check:" paragraph, and at most
 * MAX_PATCH_FILES files under code-server's ci/, src/ or lib/vscode/.
 */
export function patchProblems(name, body) {
  const errors = [];
  const header = patchHeader(body);
  const lines = header.split('\n');
  if (header === '') {
    errors.push(
      `${name} has no header; add one with \`quilt header -e\` saying what it removes and why.`,
    );
  } else {
    if (lines[0].length > 72) errors.push(`${name} header title is longer than 72 characters.`);
    if (lines.length < 3 || lines[1].trim() !== '') {
      errors.push(`${name} header needs a title line, a blank line, then why the patch exists.`);
    }
    if (!/^To check:/m.test(header)) {
      errors.push(`${name} header has no "To check:" paragraph saying how to see the change.`);
    }
  }
  const files = patchFiles(body);
  if (files.length > MAX_PATCH_FILES) {
    errors.push(
      `${name} touches ${files.length} files (most is ${MAX_PATCH_FILES}); split it into single-purpose patches.`,
    );
  }
  for (const f of files) {
    if (!PATCH_ROOTS.some((r) => f.startsWith(r))) {
      errors.push(`${name} touches ${f}, outside ${PATCH_ROOTS.join(', ')}.`);
    }
  }
  return errors;
}

/**
 * The one patch that adds instead of removing: a stylesheet giving the
 * workbench Agent Hub's shapes and spacing, and the line that loads it. It may
 * add or change only .css files plus that line, so it carries no behavior.
 */
export const STYLE_PATCH = {
  name: 'agent-hub-style.diff',
  stylesheet: 'lib/vscode/src/vs/workbench/browser/media/agentHubStyle.css',
  loader: 'lib/vscode/src/vs/workbench/browser/style.ts',
  loadLine: "import './media/agentHubStyle.css';",
  /** A custom property only this stylesheet declares; minifiers keep it, so the release check finds it. */
  marker: '--ah-style-patch',
};

/**
 * The upstream rules the stylesheet overrides, copied from the pinned
 * release: each selector verbatim with the values it sets there. The
 * stylesheet repeats every selector behind "html" (or "html .monaco-workbench"
 * when the selector does not start at the workbench), so it outranks the
 * upstream rule whatever order the bundle emits them in. check-source fails
 * when a selector is no longer in its file, which is how a bump that renames
 * one shows up; editor-build-style.test.mjs loads these rules after the
 * stylesheet in Chromium and checks the computed values.
 */
export const STYLE_OVERRIDES = [
  {
    file: 'lib/vscode/src/vs/workbench/browser/parts/editor/media/multieditortabscontrol.css',
    selector:
      '.monaco-workbench .part.editor > .content .editor-group-container > .title .tabs-container > .tab',
    upstream: { 'padding-left': '10px' },
  },
  {
    file: 'lib/vscode/src/vs/workbench/browser/parts/editor/media/multieditortabscontrol.css',
    selector:
      '.monaco-workbench .part.editor > .content .editor-group-container > .title .tabs-container > .tab.active.tab-border-bottom > .tab-border-bottom-container',
    upstream: { height: '1px' },
  },
  {
    file: 'lib/vscode/src/vs/workbench/browser/parts/editor/media/multieditortabscontrol.css',
    selector:
      '.monaco-workbench .part.editor > .content .editor-group-container > .title .tabs-container > .tab.active.tab-border-top > .tab-border-top-container',
    upstream: { display: 'block' },
  },
  {
    file: 'lib/vscode/src/vs/workbench/browser/parts/editor/media/multieditortabscontrol.css',
    selector:
      '.monaco-workbench .part.editor > .content .editor-group-container > .title .tabs-container > .tab.selected.tab-border-top > .tab-border-top-container',
    upstream: { display: 'block' },
  },
  {
    file: 'lib/vscode/src/vs/workbench/browser/media/part.css',
    selector: '.monaco-workbench .part > .title > .title-label h2',
    upstream: { 'font-size': '11px' },
  },
  {
    file: 'lib/vscode/src/vs/workbench/browser/parts/sidebar/media/sidebarpart.css',
    selector: '.monaco-workbench .part.sidebar > .title > .title-label h2',
    upstream: { 'text-transform': 'uppercase' },
  },
  {
    file: 'lib/vscode/src/vs/workbench/browser/parts/auxiliarybar/media/auxiliaryBarPart.css',
    selector: '.monaco-workbench .part.auxiliarybar > .title > .title-label h2',
    upstream: { 'text-transform': 'uppercase' },
  },
  {
    file: 'lib/vscode/src/vs/workbench/browser/parts/media/paneCompositePart.css',
    selector:
      '.monaco-workbench .pane-composite-part > .title > .composite-bar-container > .composite-bar > .monaco-action-bar .action-item',
    upstream: {
      'text-transform': 'uppercase',
      'font-size': '11px',
      'padding-left': '10px',
      'padding-right': '10px',
    },
  },
  {
    file: 'lib/vscode/src/vs/workbench/browser/parts/media/paneCompositePart.css',
    selector:
      '.monaco-workbench .pane-composite-part > .title > .composite-bar-container > .composite-bar > .monaco-action-bar .action-item .active-item-indicator',
    upstream: { position: 'absolute', left: '10px', width: 'calc(100% - 20px)' },
  },
  {
    file: 'lib/vscode/src/vs/workbench/browser/parts/media/paneCompositePart.css',
    selector:
      '.monaco-workbench .pane-composite-part > .title > .composite-bar-container > .composite-bar > .monaco-action-bar .action-item.checked .active-item-indicator:before',
    upstream: {
      content: '""',
      position: 'absolute',
      bottom: '2px',
      'border-top-width': '1px',
      'border-top-style': 'solid',
    },
  },
  {
    file: 'lib/vscode/src/vs/workbench/browser/parts/media/paneCompositePart.css',
    selector:
      '.monaco-workbench .pane-composite-part > .title > .composite-bar-container > .composite-bar > .monaco-action-bar .action-item:focus .active-item-indicator:before',
    upstream: {
      content: '""',
      position: 'absolute',
      bottom: '2px',
      'border-top-width': '1px',
      'border-top-style': 'solid',
    },
  },
  {
    file: 'lib/vscode/src/vs/workbench/browser/parts/views/media/paneviewlet.css',
    selector: '.monaco-pane-view .pane > .pane-header h3.title',
    upstream: { 'font-size': '11px' },
  },
  {
    file: 'lib/vscode/src/vs/base/browser/ui/splitview/paneview.css',
    selector: '.monaco-pane-view .pane > .pane-header > .title',
    upstream: { 'text-transform': 'uppercase' },
  },
  {
    file: 'lib/vscode/src/vs/base/browser/ui/inputbox/inputBox.css',
    selector: '.monaco-inputbox',
    upstream: { 'border-radius': '4px' },
  },
  {
    file: 'lib/vscode/src/vs/base/browser/ui/button/button.css',
    selector: '.monaco-text-button',
    upstream: { 'border-radius': '4px' },
  },
];

/** The selector the stylesheet must use to outrank an upstream one. */
export function overrideSelector(upstreamSelector) {
  return upstreamSelector.startsWith('.monaco-workbench ')
    ? `html ${upstreamSelector}`
    : `html .monaco-workbench ${upstreamSelector}`;
}

/** Selectors of a stylesheet's rules, one entry per comma-separated selector, comments dropped. */
export function cssSelectors(css) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out = [];
  for (const m of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    for (const sel of m[1].split(','))
      out.push({ selector: sel.trim().replace(/\s+/g, ' '), body: m[2] });
  }
  return out;
}

/**
 * Per-file changes of a patch: `{ file, isNew, added, removed }`, with the
 * added and removed lines without their +/- prefix. Hunks are read by their
 * line counts, so a removed line starting with "--" is not taken for a header.
 */
export function patchSections(body) {
  const lines = body.split('\n');
  const sections = [];
  let current = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('--- ') && lines[i + 1]?.startsWith('+++ ')) {
      const m = /^\+\+\+ code-server\/(\S+)/.exec(lines[i + 1]);
      current = {
        file: m ? m[1] : lines[i + 1].slice(4).trim(),
        isNew: line.startsWith('--- /dev/null'),
        added: [],
        removed: [],
      };
      sections.push(current);
      i++;
      continue;
    }
    const h = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (!h || !current) continue;
    let oldLeft = h[1] === undefined ? 1 : Number(h[1]);
    let newLeft = h[2] === undefined ? 1 : Number(h[2]);
    while ((oldLeft > 0 || newLeft > 0) && i + 1 < lines.length) {
      const l = lines[++i];
      if (l.startsWith('\\')) continue;
      if (l.startsWith('+')) {
        current.added.push(l.slice(1));
        newLeft--;
      } else if (l.startsWith('-')) {
        current.removed.push(l.slice(1));
        oldLeft--;
      } else {
        oldLeft--;
        newLeft--;
      }
    }
  }
  return sections;
}

/** The text of the stylesheet the style patch adds, or null when it adds none. */
export function styleSheetFromPatch(body) {
  const s = patchSections(body).find((x) => x.file === STYLE_PATCH.stylesheet && x.isNew);
  return s ? `${s.added.join('\n')}\n` : null;
}

/** VS Code size variables (its size registry) the stylesheet may point at --ah-* sizes. Theme colors are never set. */
const STYLE_SIZE_VARIABLES = ['--vscode-cornerRadius-'];

/** Words a declaration value may use besides var(), numbers and calc(): none of them is a color. */
const STYLE_KEYWORDS = new Set([
  'transparent',
  'currentcolor',
  'inherit',
  'initial',
  'unset',
  'none',
  'normal',
  'solid',
  'border-box',
  'padding-box',
  'calc',
]);

/** Declarations of a stylesheet as `{ prop, value }`, comments dropped, `!important` kept in value. */
export function cssDeclarations(css) {
  const out = [];
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const block of text.matchAll(/\{([^{}]*)\}/g)) {
    for (const part of block[1].split(';')) {
      const i = part.indexOf(':');
      if (i < 0) continue;
      const prop = part.slice(0, i).trim();
      const value = part.slice(i + 1).trim();
      if (prop) out.push({ prop, value });
    }
  }
  return out;
}

/**
 * Rules for the style patch's stylesheet: colors only through --vscode-* theme
 * variables, lengths only in --ah-* size properties (which a test compares
 * with the design tokens), no url(), @import or script hooks.
 */
export function styleSheetProblems(css) {
  const problems = [];
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  if (/@import|url\(|expression\(|behavior\s*:|-moz-binding|javascript:/i.test(text)) {
    problems.push(
      'the stylesheet loads or runs something (@import, url(), expression, behavior or binding).',
    );
  }
  let depth = 0;
  for (const ch of text) {
    if (ch === '{' && ++depth > 1) break;
    if (ch === '}' && --depth < 0) break;
  }
  if (depth !== 0)
    problems.push('the stylesheet has unbalanced or nested braces; keep it to plain rules.');
  const decls = cssDeclarations(text);
  const declared = new Set(decls.filter((d) => d.prop.startsWith('--ah-')).map((d) => d.prop));
  if (!declared.has(STYLE_PATCH.marker))
    problems.push(`the stylesheet does not declare ${STYLE_PATCH.marker}.`);
  for (const { prop, value } of decls) {
    const where = `${prop}: ${value}`;
    if (prop.startsWith('--ah-')) {
      if (!/^(\d+px|1)$/.test(value))
        problems.push(`${where}: an --ah-* property holds one px size.`);
      continue;
    }
    if (prop.startsWith('--')) {
      const sizeVariable = STYLE_SIZE_VARIABLES.some((v) => prop.startsWith(v));
      if (!sizeVariable || !/^var\(--ah-[\w-]+\)$/.test(value)) {
        problems.push(
          `${where}: only --vscode-* sizes (${STYLE_SIZE_VARIABLES.join(', ')}) may be set, and only to an --ah-* property.`,
        );
      }
      continue;
    }
    for (const ref of value.matchAll(/var\((--[\w-]+)/g)) {
      const name = ref[1];
      if (name.startsWith('--ah-') ? !declared.has(name) : !name.startsWith('--vscode-')) {
        problems.push(
          `${where}: ${name} is neither a declared --ah-* size nor a --vscode-* theme variable.`,
        );
      }
    }
    const rest = value
      .replace(/!important$/, '')
      .replace(/var\(--[\w-]+\)/g, ' ')
      .replace(/[()*+/,]/g, ' ')
      .replace(/(^|\s)-(?=\s|$)/g, ' ');
    if (/#[0-9a-f]{3,8}\b/i.test(rest))
      problems.push(`${where}: hex color; use a --vscode-* theme variable.`);
    for (const word of rest.split(/\s+/).filter(Boolean)) {
      if (/^-?\d*\.?\d+%?$/.test(word)) continue;
      if (/^-?\d*\.?\d+[a-z]+$/i.test(word)) {
        problems.push(
          `${where}: ${word} is a literal size; use an --ah-* property from the design tokens.`,
        );
      } else if (!STYLE_KEYWORDS.has(word.toLowerCase())) {
        problems.push(
          `${where}: "${word}" may be a color; colors come from --vscode-* theme variables.`,
        );
      }
    }
  }
  return problems;
}

/**
 * Every STYLE_OVERRIDES selector must appear in the stylesheet behind the
 * prefix that outranks it, in a rule that sets one of the properties the
 * upstream rule sets.
 */
export function overrideProblems(css, overrides = STYLE_OVERRIDES) {
  const rules = cssSelectors(css);
  const problems = [];
  for (const o of overrides) {
    const want = overrideSelector(o.selector);
    const hits = rules.filter((r) => r.selector === want);
    if (hits.length === 0) {
      problems.push(
        `no rule for ${JSON.stringify(want)}; it must repeat the upstream selector to outrank it.`,
      );
      continue;
    }
    const props = Object.keys(o.upstream);
    if (!hits.some((r) => cssDeclarations(`{${r.body}}`).some((d) => props.includes(d.prop)))) {
      problems.push(`${JSON.stringify(want)} sets none of ${props.join(', ')}.`);
    }
  }
  return problems;
}

/**
 * Scope rules for the style patch: it adds the stylesheet, may change other
 * .css files, and changes no other file except the loader, which gains
 * exactly the load line and loses nothing.
 */
export function stylePatchProblems(name, body, overrides = STYLE_OVERRIDES) {
  const problems = [];
  const sections = patchSections(body);
  for (const s of sections) {
    if (s.file === STYLE_PATCH.loader) {
      if (s.removed.length > 0 || s.added.length !== 1 || s.added[0] !== STYLE_PATCH.loadLine) {
        problems.push(
          `${name} may only add ${JSON.stringify(STYLE_PATCH.loadLine)} to ${s.file}, nothing else.`,
        );
      }
    } else if (!s.file.endsWith('.css')) {
      problems.push(
        `${name} changes ${s.file}; a style patch may change only .css files and the load line.`,
      );
    }
  }
  if (!sections.some((s) => s.file === STYLE_PATCH.loader)) {
    problems.push(`${name} does not load its stylesheet from ${STYLE_PATCH.loader}.`);
  }
  const css = styleSheetFromPatch(body);
  if (css === null) problems.push(`${name} does not add ${STYLE_PATCH.stylesheet}.`);
  else {
    problems.push(...styleSheetProblems(css).map((p) => `${name}: ${p}`));
    problems.push(...overrideProblems(css, overrides).map((p) => `${name}: ${p}`));
  }
  return problems;
}

/**
 * Check the series against the patch directory. `files` is the directory
 * listing (names only); `readPatch(name)` returns a patch's text.
 */
export function validatePatchDir(seriesText, files, readPatch) {
  const names = parseSeries(seriesText);
  const errors = [];
  if (names.length === 0) errors.push('series lists no patches.');
  const present = new Set(files);
  for (const n of names) {
    if (!present.has(n)) {
      errors.push(`series lists '${n}' but editor-build/patches/${n} does not exist.`);
      continue;
    }
    const body = readPatch(n);
    if (!/^\+\+\+ /m.test(body) || !/^@@ /m.test(body)) {
      errors.push(`${n} has no diff hunks.`);
    }
    if (/^\+\+\+ (?!code-server\/|\/dev\/null)/m.test(body)) {
      errors.push(
        `${n} must use code-server/ paths (-p1 from the code-server root, as quilt writes them).`,
      );
    }
    errors.push(...patchProblems(n, body));
    if (n === STYLE_PATCH.name) errors.push(...stylePatchProblems(n, body));
  }
  const listed = new Set(names);
  for (const f of files) {
    if (/\.(diff|patch)$/.test(f) && !listed.has(f)) {
      errors.push(`editor-build/patches/${f} is not listed in the series file.`);
    }
  }
  return { names, errors };
}

/**
 * Append our patches to upstream's series under PATCH_SUBDIR, so one quilt
 * stack (or one git-apply loop on Windows) applies upstream's then ours.
 */
export function appendSeries(upstreamSeriesText, ourNames) {
  const upstream = parseUpstreamSeries(upstreamSeriesText);
  if (upstream.some((n) => n.startsWith(`${PATCH_SUBDIR}/`))) {
    fail(`upstream series already lists ${PATCH_SUBDIR}/ patches; stage into a fresh checkout.`);
  }
  const base =
    upstreamSeriesText.endsWith('\n') || upstreamSeriesText === ''
      ? upstreamSeriesText
      : `${upstreamSeriesText}\n`;
  return base + ourNames.map((n) => `${PATCH_SUBDIR}/${n}\n`).join('');
}

/** Names from upstream's series (looser than ours: subdirs and options allowed). */
export function parseUpstreamSeries(text) {
  return text
    .split('\n')
    .map((l) => l.replace(/\r$/, '').trim())
    .filter((l) => l !== '' && !l.startsWith('#'))
    .map((l) => l.split(/\s+/)[0]);
}

/**
 * Commit a tag resolves to, from `git ls-remote <repo> refs/tags/<tag>
 * refs/tags/<tag>^{}`. The peeled line wins for annotated tags.
 */
export function parseLsRemote(output, tag) {
  let direct = null;
  let peeled = null;
  for (const line of output.split('\n')) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (!sha || !ref) continue;
    if (ref === `refs/tags/${tag}^{}`) peeled = sha;
    else if (ref === `refs/tags/${tag}`) direct = sha;
  }
  return peeled ?? direct;
}

/**
 * Fail unless the pinned tag still resolves to the pinned commit.
 * `runGit(args)` resolves to stdout.
 */
export async function verifyTag(pin, runGit) {
  const url = `https://github.com/${pin.repository}.git`;
  const out = await runGit(['ls-remote', url, `refs/tags/${pin.tag}`, `refs/tags/${pin.tag}^{}`]);
  const resolved = parseLsRemote(out, pin.tag);
  if (!resolved) fail(`Tag ${pin.tag} does not exist in ${pin.repository}.`);
  if (resolved !== pin.commit) {
    fail(
      `Tag ${pin.tag} in ${pin.repository} resolves to ${resolved}, not the pinned ${pin.commit}. ` +
        'The tag moved or the pin is wrong; check upstream before changing editor-build/upstream.json.',
    );
  }
  return resolved;
}

/** NOTICE-AGENT-HUB placed at the top of every tarball. */
export function noticeText(pin, patchNames) {
  return [
    'This is a modified build of code-server, made for the Agent Hub desktop app.',
    '',
    `Upstream: https://github.com/${pin.repository}`,
    `Upstream tag: ${pin.tag} (commit ${pin.commit})`,
    `Build: ${buildVersion(pin)}`,
    '',
    'code-server is distributed under the MIT license in LICENSE. Third-party',
    'notices for the bundled VS Code sources are in ThirdPartyNotices.txt. Both',
    'files are unchanged from upstream.',
    '',
    "After upstream's own patches, these Agent Hub patches were applied, in order:",
    ...patchNames.map((n) => `  - ${n}`),
    '',
    'The patch sources live in the Agent Hub repository under editor-build/patches.',
    '',
  ].join('\n');
}

export function publicBaseUrl(bucket, region) {
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) fail(`Invalid bucket name '${bucket}'.`);
  if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(region)) fail(`Invalid region '${region}'.`);
  return `https://${bucket}.s3.${region}.amazonaws.com`;
}

/**
 * Build manifest.json from the per-target records the build jobs emit
 * (`{ target, name, sha256, size }`). Every target must be present once.
 */
export function buildManifest(pin, records, baseUrl) {
  const base = baseUrl.replace(/\/+$/, '');
  if (!/^https:\/\/[^/\s]+$/.test(base))
    fail(`Base URL must be an https origin, got '${baseUrl}'.`);
  const byTarget = new Map();
  for (const r of records) {
    const t = findTarget(r.target);
    if (byTarget.has(t.id)) fail(`Two records for target ${t.id}.`);
    const expected = artifactName(pin, t.id);
    if (r.name !== expected) fail(`Record for ${t.id} names '${r.name}', expected '${expected}'.`);
    if (typeof r.sha256 !== 'string' || !SHA256_RE.test(r.sha256)) {
      fail(`Record for ${t.id} has an invalid sha256.`);
    }
    if (!Number.isInteger(r.size) || r.size <= 0) fail(`Record for ${t.id} has an invalid size.`);
    byTarget.set(t.id, r);
  }
  const missing = TARGETS.filter((t) => !byTarget.has(t.id)).map((t) => t.id);
  if (missing.length > 0) fail(`Missing build records for: ${missing.join(', ')}.`);
  const assets = {};
  for (const t of TARGETS) {
    const r = byTarget.get(t.id);
    assets[t.appTarget] = {
      name: r.name,
      url: `${base}/${releasePrefix(pin)}${r.name}`,
      sha256: r.sha256,
      size: r.size,
    };
  }
  return {
    version: buildVersion(pin),
    upstream: { repository: pin.repository, tag: pin.tag, commit: pin.commit },
    revision: pin.revision,
    assets,
  };
}

/** Validate a manifest read back from disk. Returns it unchanged. */
export function parseManifest(text) {
  let m;
  try {
    m = JSON.parse(text);
  } catch (e) {
    fail(`manifest is not valid JSON: ${e.message}`);
  }
  if (!m || typeof m.version !== 'string' || !m.assets || typeof m.assets !== 'object') {
    fail('manifest must have version and assets.');
  }
  for (const t of TARGETS) {
    const a = m.assets[t.appTarget];
    if (!a) fail(`manifest has no asset for ${t.appTarget}.`);
    if (typeof a.name !== 'string' || typeof a.url !== 'string' || !a.url.startsWith('https://')) {
      fail(`manifest asset ${t.appTarget} needs a name and an https url.`);
    }
    if (!SHA256_RE.test(a.sha256 ?? ''))
      fail(`manifest asset ${t.appTarget} has an invalid sha256.`);
    if (!Number.isInteger(a.size) || a.size <= 0)
      fail(`manifest asset ${t.appTarget} has an invalid size.`);
  }
  return m;
}

/**
 * The values electron/code-server-release.ts needs, as TypeScript to paste
 * over CODE_SERVER_UPSTREAM_VERSION, CODE_SERVER_REVISION and
 * CODE_SERVER_ASSETS. URLs are left out on purpose: the bucket name embeds
 * the account id, and the app takes the bucket from its build configuration.
 */
export function renderReleaseTs(manifest) {
  const tag = TAG_RE.exec(manifest.upstream?.tag ?? '');
  if (!tag) fail(`manifest upstream.tag must look like v1.2.3, got '${manifest.upstream?.tag}'.`);
  const revision = manifest.revision;
  if (!Number.isInteger(revision) || revision < 1)
    fail('manifest revision must be a positive integer.');
  const version = `${tag[1]}-ah${revision}`;
  if (manifest.version !== version) {
    fail(
      `manifest version '${manifest.version}' does not match its tag and revision (${version}).`,
    );
  }
  const lines = [
    `export const CODE_SERVER_UPSTREAM_VERSION = '${tag[1]}';`,
    `export const CODE_SERVER_REVISION = ${revision};`,
    '',
    'export const CODE_SERVER_ASSETS: Record<CodeServerTarget, CodeServerAsset> = {',
  ];
  for (const t of TARGETS) {
    const a = manifest.assets[t.appTarget];
    if (!a.name.includes(`-${version}-`))
      fail(`manifest asset ${t.appTarget} is not from ${version}.`);
    lines.push(
      `  '${t.appTarget}': {`,
      `    name: '${a.name}',`,
      `    sha256: '${a.sha256}',`,
      `    size: ${a.size},`,
      '  },',
    );
  }
  lines.push('};', '');
  return lines.join('\n');
}

/** Markdown table for the workflow job summary. */
export function renderSummary(manifest) {
  const rows = TARGETS.map((t) => {
    const a = manifest.assets[t.appTarget];
    return `| ${t.appTarget} | [${a.name}](${a.url}) | \`${a.sha256}\` | ${a.size} |`;
  });
  return [
    `## code-server ${manifest.version}`,
    '',
    '| Target | Tarball | SHA-256 | Bytes |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
  ].join('\n');
}

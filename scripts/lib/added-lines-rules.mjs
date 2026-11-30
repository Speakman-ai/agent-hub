// Rules that only apply to lines a change adds. The tree already holds
// thousands of em-dashes in copy and hundreds of ticket references in
// comments; failing on those would force a bulk rewrite nobody asked for. New
// lines are where an agent copies the habit forward, so that is where the
// check bites.
//
// Pure functions only: the CLI in scripts/check-added-lines.mjs supplies the
// added lines (parsed by the deferral check's shared diff reader), and the
// fixture test feeds content directly.
import tseslint from 'typescript-eslint';

export const BREADCRUMB_MESSAGE =
  'Comment carries a ticket, PR or spec reference ({{match}}). It rots as soon as the work merges, and the next reader has to look it up to learn anything. ' +
  'Say why the code is shaped this way in plain words instead, and put the reference in the commit message or on the card.';

export const COPY_DASH_MESSAGE =
  'User-facing copy contains an em or en dash ({{match}}). Agent Hub copy does not use them. ' +
  'Rewrite the sentence with a comma, colon, period or parentheses. A hyphen in a compound word is fine; for a numeric range write "to".';

const CODE_FILE = /\.(?:[cm]?[jt]sx?)$/;
const SOURCE_ROOTS =
  /^(?:server|client\/src|mobile\/src|shared|electron|e2e|scripts|eslint-rules)\//;
const COPY_ROOTS = /^(?:client\/src|mobile\/src)\//;
const TEST_FILE = /(?:\.test\.|\.spec\.|\/test\/|\/__tests__\/|\/fixtures\/)/;
const SKIPPED = /(?:\/node_modules\/|\.generated\.|^server\/provisioning\/templates\/)/;

// Narrow on purpose: a bare `#123` is also a hex colour, a CSS id or an
// example in a doc comment about issue syntax.
const BREADCRUMB_RE = /\bPRs?\s*#\d+|\b(?:card|ticket)\s+#?(?:\d{2,}|[0-9a-f]{8})\b|\bSPEC-\d+\b/gi;
const DASH_RE = /[–—]/g;

export const RULES = {
  breadcrumb: { message: BREADCRUMB_MESSAGE },
  'copy-dash': { message: COPY_DASH_MESSAGE },
};

/** Which rules look at this path at all. */
export function rulesForPath(file) {
  if (!CODE_FILE.test(file) || SKIPPED.test(file) || !SOURCE_ROOTS.test(file)) return [];
  const rules = ['breadcrumb'];
  if (COPY_ROOTS.test(file) && !TEST_FILE.test(file)) rules.push('copy-dash');
  return rules;
}

function parse(file, content) {
  try {
    return tseslint.parser.parseForESLint(content, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      ecmaFeatures: { jsx: /x$/.test(file) },
      range: true,
      loc: true,
      comment: true,
      tokens: true,
      filePath: file,
    }).ast;
  } catch {
    return null;
  }
}

function* matchesWithLine(text, startLine, re) {
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(text))) {
    const before = text.slice(0, m.index);
    yield { match: m[0], line: startLine + (before.match(/\n/g)?.length ?? 0) };
  }
}

const COPY_TOKENS = new Set(['String', 'Template', 'JSXText']);

/**
 * A whole literal holding nothing but dashes and whitespace ('—' for an empty
 * cell, '– ' as a list glyph) is a symbol, not punctuation in a sentence. Any
 * other character next to the dash makes it copy: '1–3' is a range to write
 * with "to". A template piece next to an interpolation (`${min}–${max}`) is
 * never standalone, and neither is JSX text beside `{...}`, since the dash
 * joins the values around it.
 */
function isStandaloneDash(token, prev, next) {
  let body = token.value;
  // JSX text that touches an expression container ({n} – {m}) joins values.
  if (token.type === 'JSXText' && (prev?.value === '}' || next?.value === '{')) return false;
  if (token.type === 'String') body = body.slice(1, -1);
  else if (token.type === 'Template') {
    if (!body.startsWith('`') || !body.endsWith('`') || body.length < 2) return false;
    body = body.slice(1, -1);
  }
  return /^[\s\u2013\u2014]+$/u.test(body);
}

/**
 * Violations on the given added lines of one file.
 * @param {string} file repo-relative path with forward slashes
 * @param {string} content the file as it is after the change
 * @param {Set<number>} added 1-based line numbers the change adds
 * @returns {{file: string, line: number, rule: string, message: string}[]}
 */
export function checkAddedLines(file, content, added) {
  const rules = rulesForPath(file);
  if (rules.length === 0 || added.size === 0) return [];
  const ast = parse(file, content);
  if (!ast) return [];
  const out = [];
  const report = (rule, hit) => {
    if (!added.has(hit.line)) return;
    out.push({
      file,
      line: hit.line,
      rule,
      message: RULES[rule].message.replace('{{match}}', hit.match),
    });
  };
  if (rules.includes('breadcrumb')) {
    for (const c of ast.comments ?? []) {
      for (const hit of matchesWithLine(c.value, c.loc.start.line, BREADCRUMB_RE)) {
        report('breadcrumb', hit);
      }
    }
  }
  if (rules.includes('copy-dash')) {
    const tokens = ast.tokens ?? [];
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (!COPY_TOKENS.has(t.type)) continue;
      if (isStandaloneDash(t, tokens[i - 1], tokens[i + 1])) continue;
      for (const hit of matchesWithLine(t.value, t.loc.start.line, DASH_RE)) {
        report('copy-dash', hit);
      }
    }
  }
  return out.sort((a, b) => a.line - b.line);
}

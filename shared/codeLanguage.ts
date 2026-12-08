/**
 * Which highlight.js language colors a file, and how highlighted code becomes
 * per-line token runs that web and mobile can render. The highlighter itself
 * is passed in by each app (lowlight on web, highlight.js on mobile), so this
 * file stays plain data and string handling.
 */
import { syntax, type SyntaxRole } from './designTokens.js';
import { SYNTAX_RULES, STYLE_ONLY_RULES, type FontStyle } from './syntaxHighlight.js';

/** The language name for files no grammar covers. */
export const PLAIN_LANGUAGE = 'plaintext';

const BY_EXTENSION: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  html: 'xml',
  htm: 'xml',
  xml: 'xml',
  svg: 'xml',
  vue: 'xml',
  svelte: 'xml',
  plist: 'xml',
  css: 'css',
  scss: 'scss',
  sass: 'scss',
  less: 'less',
  md: 'markdown',
  mdx: 'markdown',
  markdown: 'markdown',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'ini',
  ini: 'ini',
  cfg: 'ini',
  conf: 'ini',
  properties: 'properties',
  env: 'bash',
  py: 'python',
  pyi: 'python',
  rb: 'ruby',
  go: 'go',
  rs: 'rust',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  swift: 'swift',
  c: 'c',
  h: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  m: 'objectivec',
  mm: 'objectivec',
  cs: 'csharp',
  fs: 'fsharp',
  php: 'php',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  fish: 'bash',
  ps1: 'powershell',
  sql: 'sql',
  graphql: 'graphql',
  gql: 'graphql',
  lua: 'lua',
  pl: 'perl',
  pm: 'perl',
  r: 'r',
  scala: 'scala',
  dart: 'dart',
  ex: 'elixir',
  exs: 'elixir',
  erl: 'erlang',
  hs: 'haskell',
  clj: 'clojure',
  ml: 'ocaml',
  proto: 'protobuf',
  diff: 'diff',
  patch: 'diff',
  dockerfile: 'dockerfile',
  mk: 'makefile',
  cmake: 'cmake',
  tex: 'latex',
  tf: 'ini',
  gradle: 'groovy',
  groovy: 'groovy',
  hbs: 'handlebars',
  nix: 'nix',
  jl: 'julia',
};

const BY_FILE_NAME: Record<string, string> = {
  dockerfile: 'dockerfile',
  containerfile: 'dockerfile',
  makefile: 'makefile',
  gnumakefile: 'makefile',
  'cmakelists.txt': 'cmake',
  gemfile: 'ruby',
  rakefile: 'ruby',
  '.bashrc': 'bash',
  '.zshrc': 'bash',
  '.profile': 'bash',
  '.env': 'bash',
  '.gitconfig': 'ini',
  '.editorconfig': 'ini',
  '.npmrc': 'ini',
  '.prettierrc': 'json',
  '.eslintrc': 'json',
  'nginx.conf': 'nginx',
};

/** Every language `languageForPath` can return besides plain text; each app must register all of them. */
export const MAPPED_LANGUAGES: readonly string[] = [
  ...new Set([...Object.values(BY_EXTENSION), ...Object.values(BY_FILE_NAME)]),
].sort();

/**
 * The highlight.js language for a file path, from its name or extension.
 * Unknown files get `plaintext`, never a guess.
 */
export function languageForPath(path: string | null | undefined): string {
  if (!path) return PLAIN_LANGUAGE;
  const name = path.split(/[\\/]/).pop()!.toLowerCase();
  if (Object.hasOwn(BY_FILE_NAME, name)) return BY_FILE_NAME[name];
  if (name.startsWith('dockerfile.') || name.endsWith('.dockerfile')) return 'dockerfile';
  if (name.startsWith('.env.')) return 'bash';
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return PLAIN_LANGUAGE;
  const ext = name.slice(dot + 1);
  return Object.hasOwn(BY_EXTENSION, ext) ? BY_EXTENSION[ext] : PLAIN_LANGUAGE;
}

/** A run of text and the highlight.js classes of every span it sits in, outermost first. */
export interface SyntaxToken {
  text: string;
  classes: string[];
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  '#x27': "'",
  '#39': "'",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, name: string) => {
    const key = name.toLowerCase();
    if (ENTITIES[key] !== undefined) return ENTITIES[key];
    if (key.startsWith('#x')) return String.fromCodePoint(parseInt(key.slice(2), 16));
    if (key.startsWith('#')) return String.fromCodePoint(parseInt(key.slice(1), 10));
    return whole;
  });
}

/** highlight.js `.value` HTML (only `<span class>` and escaped text) into token runs. */
export function tokensFromHljsHtml(html: string): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  const stack: string[][] = [];
  const re = /<span class="([^"]*)">|<\/span>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    if (m[1] !== undefined) stack.push(m[1].split(/\s+/).filter(Boolean));
    else if (m[2] !== undefined) {
      out.push({ text: decodeEntities(m[2]), classes: stack.flat() });
    } else stack.pop();
  }
  return out;
}

/** The parts of a hast tree lowlight returns that this file reads. */
export interface HastLike {
  type: string;
  value?: string;
  properties?: { className?: unknown };
  children?: HastLike[];
}

/** A lowlight tree into token runs. */
export function tokensFromHast(root: HastLike): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  const walk = (node: HastLike, classes: string[]) => {
    if (node.type === 'text') {
      if (node.value) out.push({ text: node.value, classes });
      return;
    }
    const own = node.properties?.className;
    const next = Array.isArray(own) ? [...classes, ...own.map(String)] : classes;
    for (const child of node.children ?? []) walk(child, next);
  };
  walk(root, []);
  return out;
}

/** Split token runs at newlines into one run list per line; a span crossing lines keeps its classes. */
export function tokensByLine(tokens: SyntaxToken[]): SyntaxToken[][] {
  const lines: SyntaxToken[][] = [[]];
  for (const token of tokens) {
    const parts = token.text.split('\n');
    parts.forEach((part, i) => {
      if (i > 0) lines.push([]);
      if (part) lines[lines.length - 1].push({ text: part, classes: token.classes });
    });
  }
  return lines;
}

/** Highlights a whole block of code in one language. */
export type CodeHighlighter = (code: string, language: string) => SyntaxToken[];

/**
 * Which code blocks color a unified diff, and where each block's lines go.
 * Each hunk becomes two blocks, the old side (context and removed lines) and
 * the new side (context and added lines), so a comment or string that spans
 * lines colors the same way it does in the file.
 */
export interface DiffHighlightPlan {
  /** Code to highlight, one block per hunk side, without `+`/`-`/space prefixes. */
  blocks: string[];
  /** For each block, the diff line index of each of its lines. */
  lineIndexes: number[][];
  /** Which side each block is; the new side wins for context lines. */
  sides: Array<'old' | 'new'>;
}

export function diffHighlightPlan(lines: Array<{ text: string; type: string }>): DiffHighlightPlan {
  const plan: DiffHighlightPlan = { blocks: [], lineIndexes: [], sides: [] };
  let start = 0;
  const flush = (end: number) => {
    for (const side of ['old', 'new'] as const) {
      const idx: number[] = [];
      for (let i = start; i < end; i++) {
        const t = lines[i].type;
        if (t === 'context' || (side === 'old' ? t === 'del' : t === 'add')) idx.push(i);
      }
      if (!idx.length) continue;
      plan.blocks.push(idx.map((i) => lines[i].text.slice(1)).join('\n'));
      plan.lineIndexes.push(idx);
      plan.sides.push(side);
    }
  };
  lines.forEach((line, i) => {
    if (line.type === 'hunk' || line.type === 'meta') {
      flush(i);
      start = i + 1;
    }
  });
  flush(lines.length);
  return plan;
}

/**
 * Per-line tokens for a diff's lines from each plan block's per-line tokens.
 * Header and hunk lines get `null`; code lines get tokens without their prefix.
 */
export function applyDiffHighlight(
  lineCount: number,
  plan: DiffHighlightPlan,
  blockLines: SyntaxToken[][][],
): Array<SyntaxToken[] | null> {
  const out: Array<SyntaxToken[] | null> = Array.from({ length: lineCount }, () => null);
  plan.lineIndexes.forEach((idx, b) => {
    const byLine = blockLines[b] ?? [];
    idx.forEach((lineIndex, k) => {
      if (plan.sides[b] === 'new' || out[lineIndex] === null) out[lineIndex] = byLine[k] ?? [];
    });
  });
  return out;
}

/** Per-line tokens for a unified diff's lines, highlighted in this process. */
export function highlightDiffLines(
  lines: Array<{ text: string; type: string }>,
  language: string,
  highlight: CodeHighlighter,
): Array<SyntaxToken[] | null> {
  const plan = diffHighlightPlan(lines);
  return applyDiffHighlight(
    lines.length,
    plan,
    plan.blocks.map((code) => tokensByLine(highlight(code, language))),
  );
}

export interface TokenStyle {
  color?: string;
  fontStyle?: FontStyle;
}

const CLASS_RULES: Array<{ parts: string[]; style: TokenStyle }> = [
  ...(
    Object.entries(SYNTAX_RULES) as Array<[SyntaxRole, (typeof SYNTAX_RULES)['comment']]>
  ).flatMap(([role, rule]) =>
    rule.hljs.map((selector) => ({
      parts: selector.split('.'),
      style: { color: syntax[role], ...(rule.fontStyle ? { fontStyle: rule.fontStyle } : {}) },
    })),
  ),
  ...STYLE_ONLY_RULES.flatMap((rule) =>
    rule.hljs.map((selector) => ({
      parts: selector.split('.'),
      style: { fontStyle: rule.fontStyle },
    })),
  ),
];

/**
 * The color a token gets, for renderers without a stylesheet (React Native).
 * The innermost span's rule wins, as it does in CSS, and among rules for the
 * same span the most specific one. `null` means plain text.
 */
export function tokenStyle(classes: string[]): TokenStyle | null {
  if (!classes.length) return null;
  let best: { depth: number; size: number; style: TokenStyle } | null = null;
  for (const rule of CLASS_RULES) {
    const depth = classes.lastIndexOf(rule.parts[0]);
    if (depth < 0 || !rule.parts.every((p) => classes.includes(p))) continue;
    const better =
      !best || depth > best.depth || (depth === best.depth && rule.parts.length > best.size);
    if (better) best = { depth, size: rule.parts.length, style: rule.style };
  }
  return best?.style ?? null;
}

/**
 * A highlighted line as `POST /api/highlight` sends it: `[text, className]`
 * pairs, `className` the run's highlight.js classes joined by spaces (empty
 * for plain text). Pairs keep the response small for long diffs.
 */
export type WireLine = Array<[string, string]>;

export function toWireLines(lines: SyntaxToken[][]): WireLine[] {
  return lines.map((line) => line.map((t) => [t.text, t.classes.join(' ')] as [string, string]));
}

export function fromWireLines(lines: WireLine[]): SyntaxToken[][] {
  return lines.map((line) =>
    line.map(([text, className]) => ({ text, classes: className ? className.split(' ') : [] })),
  );
}

/** Request limits for `POST /api/highlight`, shared so callers can skip what the Hub refuses. */
export const HIGHLIGHT_LIMITS = {
  maxBlocks: 64,
  maxTotalChars: 300_000,
  /** Longer lines (minified code) leave their block plain. */
  maxLineChars: 1000,
} as const;

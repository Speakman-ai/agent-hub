import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { colors, palette } from '../shared/designTokens.js';
import { GENERATED_FILES, readCurrent } from './design-tokens-generated.js';
import { SHELL_TOKENS_END, SHELL_TOKENS_START } from './design-tokens-shell.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

/** Files that must take every color the tokens cover from the tokens. */
const CONSUMERS = [
  'client/tailwind.config.js',
  'mobile/src/theme/colors.ts',
  'electron/code-mode-shell.html',
  'electron/debug-browser-overlay.ts',
  'electron/main.ts',
  'electron/code-view-workbench.ts',
  'electron/editor-import-window.ts',
  'electron/editor-theme.ts',
  'electron/vscode-extension/src/hunk-review.ts',
  'electron/vscode-extension/src/inline-edit.ts',
];

function rgbKey(hex: string): string | null {
  let h = hex.slice(1).toLowerCase();
  if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join('');
  // A fully transparent #rrggbb00 is "no color", not a token.
  if (h.length === 8 && h.endsWith('00')) return null;
  if (h.length !== 6 && h.length !== 8) return null;
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)).join(',');
}

const tokenColors = new Map<string, string>();
for (const [name, hex] of Object.entries(palette)) tokenColors.set(rgbKey(hex)!, `palette.${name}`);
for (const [name, hex] of Object.entries(colors)) tokenColors.set(rgbKey(hex)!, `colors.${name}`);

/** Colors written as literals in `source` that a token already defines. */
function coveredLiterals(source: string): string[] {
  const found: string[] = [];
  // `&#215;` is an HTML entity, not a color.
  for (const m of source.matchAll(/(?<![&\w])#[0-9a-fA-F]{3,8}\b/g)) {
    const key = rgbKey(m[0]);
    if (key && tokenColors.has(key)) found.push(`${m[0]} (${tokenColors.get(key)})`);
  }
  for (const m of source.matchAll(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/g)) {
    const key = `${+m[1]},${+m[2]},${+m[3]}`;
    if (tokenColors.has(key)) found.push(`${m[0]}...) (${tokenColors.get(key)})`);
  }
  return found;
}

function withoutGeneratedBlock(html: string): string {
  const start = html.indexOf(SHELL_TOKENS_START);
  const end = html.indexOf(SHELL_TOKENS_END);
  return html.slice(0, start) + html.slice(end + SHELL_TOKENS_END.length);
}

describe('design tokens', () => {
  it.each(GENERATED_FILES.map((f) => f.path))(
    '%s is up to date (run npm run generate:design-tokens)',
    (rel) => {
      const current = readCurrent(root, rel);
      const file = GENERATED_FILES.find((f) => f.path === rel)!;
      expect(current).toBe(file.expected(current));
    },
  );

  it.each(CONSUMERS)('%s takes token-covered colors from the tokens', (rel) => {
    let source = read(rel);
    if (rel.endsWith('.html')) source = withoutGeneratedBlock(source);
    expect(coveredLiterals(source)).toEqual([]);
  });

  it('the shell page uses the token font stack', () => {
    const html = withoutGeneratedBlock(read('electron/code-mode-shell.html'));
    expect(html).not.toMatch(/-apple-system|BlinkMacSystemFont/);
    expect(html).toContain('var(--ah-font-sans)');
  });

  it('flags a literal that duplicates a token, in any notation', () => {
    expect(coveredLiterals("bg: '#0f0f0f'")).toHaveLength(1);
    expect(coveredLiterals("bg: '#FFF'")).toHaveLength(1);
    expect(coveredLiterals('bg: rgba(15, 15, 15, 0.5)')).toHaveLength(1);
    expect(coveredLiterals('&#215; #283444 #00000000')).toEqual([]);
  });
});

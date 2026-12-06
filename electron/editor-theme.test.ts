import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { colors, syntax, type SyntaxRole } from '../shared/designTokens.js';
import { SYNTAX_RULES, highlightJsCss } from '../shared/syntaxHighlight.js';
import {
  CONTRAST_MINIMUM,
  CONTRAST_PAIRS,
  EDITOR_THEME_ID,
  EDITOR_THEME_PATH,
  EXTENSION_COLORS,
  REQUIRED_THEME_COLOR_KEYS,
  agentHubDarkTheme,
  hexAlpha,
} from './editor-theme.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const theme = agentHubDarkTheme();

type Rgba = [number, number, number, number];

function rgba(hex: string): Rgba {
  const m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(hex);
  if (!m) throw new Error(`not a theme color: ${hex}`);
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255, m[2] ? parseInt(m[2], 16) / 255 : 1];
}

/** `top` laid over the opaque `bottom`. */
function over(top: Rgba, bottom: Rgba): Rgba {
  const a = top[3];
  return [0, 1, 2].map((i) => top[i] * a + bottom[i] * (1 - a)).concat(1) as Rgba;
}

function luminance([r, g, b]: Rgba): number {
  const lin = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrast(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const editorBg = rgba(theme.colors['editor.background']);
const resolve = (key: string, base: Rgba = editorBg): Rgba => over(rgba(theme.colors[key]), base);

describe('Agent Hub editor theme', () => {
  it.each(Object.entries(REQUIRED_THEME_COLOR_KEYS))('sets every %s color', (_area, keys) => {
    for (const key of keys) {
      expect(theme.colors[key], key).toMatch(/^#[0-9a-f]{6}([0-9a-f]{2})?$/);
    }
  });

  it('sets only valid colors', () => {
    for (const [key, value] of Object.entries(theme.colors)) {
      expect(value, key).toMatch(/^#[0-9a-f]{6}([0-9a-f]{2})?$/);
    }
  });

  it('puts the editor on the app canvas with the app accent', () => {
    expect(theme.colors['editor.background']).toBe(colors.canvas);
    expect(theme.colors['sideBar.background']).toBe(colors.subtle);
    expect(theme.colors['focusBorder']).toBe(colors.accent);
    expect(theme.colors['tab.activeBorder']).toBe(colors.accent);
    expect(theme.colors['editorGroup.border']).toBe(colors.borderMuted);
  });

  it.each(CONTRAST_PAIRS.map((p) => [`${p.fg} on ${p.bg}`, p] as const))(
    '%s meets its contrast minimum',
    (_name, pair) => {
      const bg = resolve(pair.bg, pair.over ? resolve(pair.over) : editorBg);
      const fg = over(rgba(theme.colors[pair.fg]), bg);
      expect(contrast(fg, bg)).toBeGreaterThanOrEqual(CONTRAST_MINIMUM[pair.min]);
    },
  );

  // Chat code blocks sit on `subtle`; the editor on `canvas`.
  it.each(Object.keys(syntax) as SyntaxRole[])(
    'the %s syntax color is readable in the editor and in chat',
    (role) => {
      const min = role === 'comment' ? CONTRAST_MINIMUM.secondary : CONTRAST_MINIMUM.text;
      for (const bg of [colors.canvas, colors.subtle]) {
        expect(contrast(rgba(syntax[role]), rgba(bg))).toBeGreaterThanOrEqual(min);
      }
    },
  );

  it('colors code with the same syntax tokens as chat code blocks', () => {
    const css = highlightJsCss('');
    for (const [role, rule] of Object.entries(SYNTAX_RULES) as Array<
      [Exclude<SyntaxRole, 'plain'>, (typeof SYNTAX_RULES)[keyof typeof SYNTAX_RULES]]
    >) {
      const tm = theme.tokenColors.find((r) => r.name === role);
      expect(tm?.settings.foreground, role).toBe(syntax[role]);
      expect(tm?.scope.length).toBeGreaterThan(0);
      const block = `${rule.hljs.map((c) => `.${c}`).join(',\n')} {\n  color: ${syntax[role]};`;
      expect(css, role).toContain(block);
    }
    expect(theme.tokenColors[0].settings.foreground).toBe(syntax.plain);
    expect(theme.colors['editor.foreground']).toBe(syntax.plain);
  });

  it('chat code blocks use the generated colors, not a stock highlight.js theme', () => {
    const sources = ['client/src/index.css', 'client/src/components/AskUserQuestion.tsx'].map(
      (rel) => fs.readFileSync(path.join(root, rel), 'utf8'),
    );
    for (const source of sources) expect(source).not.toMatch(/highlight\.js\/styles\//);
    expect(sources[0]).toContain("@import './styles/syntax-highlight.css';");
  });

  it('gives no TextMate scope or highlight.js class two roles', () => {
    const scopes = new Map<string, string>();
    const classes = new Map<string, string>();
    for (const [role, rule] of Object.entries(SYNTAX_RULES)) {
      for (const scope of rule.scopes) {
        expect(scopes.get(scope), scope).toBeUndefined();
        scopes.set(scope, role);
      }
      for (const cls of rule.hljs) {
        expect(classes.get(cls), cls).toBeUndefined();
        classes.set(cls, role);
      }
    }
  });

  it('is contributed by the extension under the id the managed default names', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(root, 'electron/vscode-extension/package.json'), 'utf8'),
    );
    expect(pkg.contributes.themes).toEqual([
      expect.objectContaining({ id: EDITOR_THEME_ID, path: `./${EDITOR_THEME_PATH}` }),
    ]);
    const ids = pkg.contributes.colors.map((c: { id: string }) => c.id);
    expect(ids).toEqual(Object.keys(EXTENSION_COLORS));
  });

  it("colors the extension's editor additions only with theme colors it defines", () => {
    const srcDir = path.join(root, 'electron/vscode-extension/src');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) files.push(full);
      }
    };
    walk(srcDir);
    const used = new Set<string>();
    for (const file of files) {
      const source = fs.readFileSync(file, 'utf8');
      expect(source.match(/['"`]#[0-9a-fA-F]{3,8}\b/g), path.basename(file)).toBeNull();
      for (const m of source.matchAll(/(?:ThemeColor|lineBar)\(\s*'([^']+)'/g)) used.add(m[1]);
    }
    expect(used.size).toBeGreaterThan(0);
    for (const id of used) expect(theme.colors[id], id).toBeDefined();
    for (const id of Object.keys(EXTENSION_COLORS)) expect(used.has(id), id).toBe(true);
  });

  it('hexAlpha appends the alpha byte', () => {
    expect(hexAlpha('#38BDF8', 0.25)).toBe('#38bdf840');
    expect(hexAlpha('#000000', 1)).toBe('#000000ff');
    expect(() => hexAlpha('#fff', 1)).toThrow();
  });
});

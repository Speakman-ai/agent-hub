/**
 * The one source of Agent Hub's look: colors, fonts, sizes and the bar heights
 * of the Code mode layout. The web client's Tailwind config, the mobile theme,
 * the Electron shell page and Electron main read these values, so a change
 * here moves every surface together.
 *
 * Plain data only: this file is loaded by Tailwind's config loader, Metro, the
 * Electron main process and Node build scripts, so it must not touch the DOM,
 * Node APIs or anything outside this file.
 */

/**
 * Raw color scale. Step names follow Tailwind's default palette (plus
 * `gray850`, the app's one extra step), so `palette.gray900` is the web
 * client's `gray-900`. The grays are neutral (no blue tint) and run to pure
 * black; the hues are Tailwind's own. This is the dark theme; `lightGrays`
 * below is the light theme's gray scale. Prefer the semantic `colors` below;
 * reach for a palette step only when no semantic role fits.
 */
export const palette = {
  white: '#ffffff',
  black: '#000000',
  gray50: '#fafafa',
  gray100: '#f5f5f5',
  gray200: '#e5e5e5',
  gray300: '#d4d4d4',
  gray400: '#a3a3a3',
  gray500: '#737373',
  gray600: '#525252',
  gray700: '#333333',
  gray800: '#1f1f1f',
  gray850: '#171717',
  gray900: '#0f0f0f',
  gray950: '#000000',
  blue50: '#eff6ff',
  blue300: '#93c5fd',
  blue400: '#60a5fa',
  blue500: '#3b82f6',
  blue600: '#2563eb',
  blue700: '#1d4ed8',
  blue900: '#1e3a8a',
  sky300: '#7dd3fc',
  sky400: '#38bdf8',
  sky600: '#0284c7',
  indigo300: '#a5b4fc',
  indigo400: '#818cf8',
  indigo500: '#6366f1',
  indigo600: '#4f46e5',
  indigo700: '#4338ca',
  violet50: '#f5f3ff',
  violet100: '#ede9fe',
  violet300: '#c4b5fd',
  violet400: '#a78bfa',
  violet500: '#8b5cf6',
  violet600: '#7c3aed',
  violet900: '#4c1d95',
  emerald300: '#6ee7b7',
  emerald400: '#34d399',
  emerald500: '#10b981',
  emerald600: '#059669',
  emerald700: '#047857',
  emerald800: '#065f46',
  teal300: '#5eead4',
  teal500: '#14b8a6',
  red100: '#fee2e2',
  red300: '#fca5a5',
  red400: '#f87171',
  red500: '#ef4444',
  red600: '#dc2626',
  red900: '#7f1d1d',
  rose400: '#fb7185',
  amber50: '#fffbeb',
  amber300: '#fcd34d',
  amber400: '#fbbf24',
  amber500: '#f59e0b',
  amber700: '#b45309',
  amber900: '#78350f',
};

/** Steps of the gray scale, light to dark. */
export const grayScaleSteps = [50, 100, 200, 300, 400, 500, 600, 700, 800, 850, 900, 950] as const;
export type GrayStep = (typeof grayScaleSteps)[number];

/**
 * The light theme's gray scale under the dark theme's step names, so the same
 * class reads the same in both: `bg-gray-950` is the page background (black
 * or white), `text-gray-100` is body text (near white or near black).
 */
export const lightGrays: Record<GrayStep, string> = {
  50: '#0a0a0a',
  100: '#171717',
  200: '#262626',
  300: '#404040',
  400: '#525252',
  500: '#737373',
  600: '#a3a3a3',
  700: '#d4d4d4',
  800: '#e8e8e8',
  850: '#ededed',
  900: '#f5f5f5',
  950: '#ffffff',
};

/**
 * Semantic colors. The keys match the web client's `gh-*` Tailwind classes
 * (`bg-gh-canvas`, `border-gh-borderMuted`, ...).
 */
export const colors = {
  /** Window and page background. */
  canvas: palette.gray950,
  /** Raised surfaces: panels, bars, cards. */
  subtle: palette.gray900,
  /** Sunken surfaces such as inputs. */
  inset: palette.gray950,
  /** Menus, popovers and hover fills. */
  overlay: palette.gray800,
  border: palette.gray700,
  /** Hairline dividers between regions. */
  borderMuted: palette.gray800,
  fg: palette.gray100,
  muted: palette.gray400,
  accent: palette.sky400,
  success: palette.emerald400,
  successEmphasis: palette.emerald600,
  /** Merged and finished states. */
  done: palette.violet400,
  danger: palette.red400,
  attention: palette.amber400,
  /** Kept for the `gh-orange` class, which the app renders in the accent color. */
  orange: palette.sky400,
};

/** The semantic colors of the light theme (web client only). */
export const lightColors: Record<keyof typeof colors, string> = {
  canvas: lightGrays[950],
  subtle: lightGrays[900],
  inset: lightGrays[950],
  overlay: lightGrays[800],
  border: lightGrays[700],
  borderMuted: lightGrays[800],
  fg: lightGrays[100],
  muted: lightGrays[400],
  accent: palette.sky600,
  success: palette.emerald600,
  successEmphasis: palette.emerald600,
  done: palette.violet600,
  danger: palette.red600,
  attention: palette.amber700,
  orange: palette.sky600,
};

/**
 * Code colors, shared by the editor theme's syntax highlighting and chat code
 * blocks so the same code looks the same in both. Roles, not languages:
 * shared/syntaxHighlight.ts maps each role to editor scopes and
 * highlight.js classes.
 */
export const syntax = {
  /** Text no other role claims. */
  plain: colors.fg,
  comment: palette.gray500,
  keyword: palette.sky400,
  /** Operators such as `=>`, `===`, `+`. */
  operator: palette.sky300,
  string: palette.emerald400,
  regexp: palette.teal300,
  /** Escapes and interpolation markers inside strings. */
  escape: palette.amber300,
  number: palette.amber400,
  /** `true`, `null`, enum members and other named constants. */
  constant: palette.amber400,
  function: palette.violet400,
  type: palette.teal300,
  variable: colors.fg,
  /** Object properties and members. */
  property: palette.blue300,
  /** Function parameters. */
  parameter: palette.gray200,
  /** Markup tags (HTML, JSX, XML). */
  tag: palette.sky400,
  /** Markup attributes and CSS properties. */
  attribute: palette.indigo300,
  /** Decorators, annotations, preprocessor lines. */
  meta: palette.rose400,
  punctuation: palette.gray400,
  /** Markdown headings. */
  heading: palette.sky400,
  link: palette.blue400,
  /** Added and removed lines in diffs and patches. */
  inserted: palette.emerald400,
  deleted: palette.red400,
};

/** Font stacks; the same stacks Tailwind uses for `font-sans` and `font-mono`. */
export const fonts = {
  sans: 'ui-sans-serif, system-ui, sans-serif, "Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol", "Noto Color Emoji"',
  mono: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
} as const;

/** Text sizes in px. `ui` is the base size of Code mode chrome. */
export const fontSizes = {
  micro: 10,
  caption: 11,
  small: 12,
  ui: 13,
  body: 14,
  title: 15,
} as const;

/** Corner radii in px, matching Tailwind's `rounded-*` steps the app uses. */
export const radii = {
  sm: 2,
  base: 4,
  md: 6,
  lg: 8,
  xl: 12,
  full: 9999,
} as const;

/** Spacing steps in px (Tailwind's 4px scale, the steps the app uses). */
export const spacing = {
  0.5: 2,
  1: 4,
  1.5: 6,
  2: 8,
  2.5: 10,
  3: 12,
  4: 16,
  5: 20,
  6: 24,
  8: 32,
} as const;

/** Bar heights in px of the approved Code mode layout. */
export const layout = {
  titleBar: 40,
  /**
   * The editor's tab strip and part titles are 35px, fixed in VS Code's
   * TypeScript, so every tab strip in the app matches them.
   * editor-build/editor-layout.json records the upstream value.
   */
  tabStrip: 35,
  statusBar: 24,
  /** Width of the hairline dividers between regions. */
  divider: 1,
} as const;

export const designTokens = {
  palette,
  colors,
  syntax,
  fonts,
  fontSizes,
  radii,
  spacing,
  layout,
} as const;

export type PaletteName = keyof typeof palette;
export type ColorName = keyof typeof colors;
export type SyntaxRole = keyof typeof syntax;

/** `#rrggbb` plus an alpha, as an `rgba()` string. */
export function withAlpha(hex: string, alpha: number): string {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) throw new Error(`withAlpha expects #rrggbb, got ${hex}`);
  const [r, g, b] = [m[1], m[2], m[3]].map((h) => parseInt(h, 16));
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function kebab(name: string): string {
  return name
    .replace(/([a-z])([A-Z])/g, '$1-$2')
    .replace(/([a-zA-Z])(\d)/g, '$1-$2')
    .replace(/\./g, '_')
    .toLowerCase();
}

/**
 * The tokens as CSS custom properties, for pages that cannot import this
 * module (the Electron shell page is a static file). Names:
 * `--ah-color-<role>`, `--ah-palette-<step>`, `--ah-syntax-<role>`, `--ah-font-<family>`,
 * `--ah-font-size-<name>`, `--ah-radius-<name>`, `--ah-space-<step>` and
 * `--ah-<bar>-height`.
 */
export function designTokenCssVariables(): Array<[string, string]> {
  const vars: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(colors)) vars.push([`--ah-color-${kebab(k)}`, v]);
  for (const [k, v] of Object.entries(palette)) vars.push([`--ah-palette-${kebab(k)}`, v]);
  for (const [k, v] of Object.entries(syntax)) vars.push([`--ah-syntax-${kebab(k)}`, v]);
  for (const [k, v] of Object.entries(fonts)) vars.push([`--ah-font-${kebab(k)}`, v]);
  for (const [k, v] of Object.entries(fontSizes))
    vars.push([`--ah-font-size-${kebab(k)}`, `${v}px`]);
  for (const [k, v] of Object.entries(radii)) vars.push([`--ah-radius-${kebab(k)}`, `${v}px`]);
  for (const [k, v] of Object.entries(spacing)) vars.push([`--ah-space-${kebab(k)}`, `${v}px`]);
  for (const [k, v] of Object.entries(layout)) {
    vars.push([k === 'divider' ? '--ah-divider-width' : `--ah-${kebab(k)}-height`, `${v}px`]);
  }
  return vars;
}

/** A `:root { ... }` block of every token, indented for embedding in a page's `<style>`. */
export function designTokenCss(indent = ''): string {
  const lines = designTokenCssVariables().map(([name, value]) => `${indent}  ${name}: ${value};`);
  return [`${indent}:root {`, ...lines, `${indent}}`].join('\n');
}

/**
 * Light and dark themes for the web client's Tailwind colors.
 *
 * Every gray step, every hue step and every `gh-*` semantic color resolves
 * through a CSS variable holding `r g b` channels, so the same class works in
 * both themes and Tailwind's opacity modifiers (`bg-gray-900/40`) keep working.
 * The dark theme is the shared tokens as-is. The light theme flips the scales:
 * the class a dark-first component uses for a background, border or text keeps
 * its role, so `bg-gray-950` is the white page and `text-red-300` a dark red.
 *
 * Pure functions with no imports: tailwind.config.js passes the token values
 * in, and it loads this file through Tailwind's config loader.
 */

export type ThemeName = 'dark' | 'light';
export type Scale = Record<string | number, string>;

/** The hue steps that stay put in light mode: solid buttons and badges. */
const FIXED_HUE_STEPS = new Set(['500', '600', '700']);

/** The step a hue class reads in light mode: light tints become dark ones and back. */
export function lightHueStep(step: string): string {
  if (FIXED_HUE_STEPS.has(step)) return step;
  const n = Number(step);
  if (n === 400) return '600';
  return String(1000 - n);
}

/** `#rrggbb` as the `r g b` channels Tailwind's `<alpha-value>` colors expect. */
export function hexChannels(hex: string): string {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) throw new Error(`hexChannels expects #rrggbb, got ${hex}`);
  return [m[1], m[2], m[3]].map((h) => parseInt(h, 16)).join(' ');
}

export function grayVar(step: string | number): string {
  return `--ah-gray-${step}`;
}

export function hueVar(family: string, step: string | number): string {
  return `--ah-${family}-${step}`;
}

function kebab(name: string): string {
  return name.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
}

/**
 * The channels Tailwind's `white` reads. Dark-first components draw faint
 * overlays with it (`bg-white/[0.04]`, `border-white/10`); light mode turns
 * them black so they still show on a white page. Solid `white` utilities are
 * pinned back to white in `themeBaseStyles`.
 */
export const WHITE_VAR = '--ah-white';

export function semanticVar(role: string): string {
  return `--ah-gh-${kebab(role)}`;
}

/** A Tailwind color value reading channel variable `name`. */
export function varColor(name: string): string {
  return `rgb(var(${name}) / <alpha-value>)`;
}

export interface ThemeTokens {
  darkGrays: Scale;
  lightGrays: Scale;
  /** Tailwind hue families (`red`, `sky`, ...) with their `50`..`950` hex steps. */
  hues: Record<string, Scale>;
  darkSemantic: Record<string, string>;
  lightSemantic: Record<string, string>;
}

/** The custom properties one theme sets. */
export function themeVariables(tokens: ThemeTokens, theme: ThemeName): Record<string, string> {
  const vars: Record<string, string> = {};
  const grays = theme === 'dark' ? tokens.darkGrays : tokens.lightGrays;
  for (const [step, hex] of Object.entries(grays)) vars[grayVar(step)] = hexChannels(hex);
  for (const [family, scale] of Object.entries(tokens.hues)) {
    for (const step of Object.keys(scale)) {
      const source = theme === 'dark' ? step : lightHueStep(step);
      vars[hueVar(family, step)] = hexChannels(scale[source] ?? scale[step]);
    }
  }
  const semantic = theme === 'dark' ? tokens.darkSemantic : tokens.lightSemantic;
  for (const [role, hex] of Object.entries(semantic)) vars[semanticVar(role)] = hexChannels(hex);
  vars[WHITE_VAR] = theme === 'dark' ? '255 255 255' : '0 0 0';
  return vars;
}

/**
 * Backgrounds that keep white text white in light mode: solid hue fills and
 * black.
 */
export function solidFillClasses(families: string[]): string[] {
  const fills = families.flatMap((family) =>
    ['500', '600', '700'].map((step) => `bg-${family}-${step}`),
  );
  return [...fills, 'bg-black', 'bg-gh-accent', 'bg-gh-success', 'bg-gh-danger'];
}

/** Tailwind gradient directions (`bg-gradient-to-r`, ...), drawn as solid fills. */
const GRADIENT_PREFIX = 'bg-gradient-to-';

function cssEscapeClass(name: string): string {
  return name.replace(/[:/]/g, (c) => `\\${c}`);
}

/**
 * Matches an element carrying one of `classes` as a whole class token, alone
 * or with an opacity modifier (`bg-blue-600/90`), so `hover:bg-blue-600` does
 * not count as `bg-blue-600`.
 */
export function classTokenMatcher(classes: string[]): string {
  return classes
    .flatMap((c) => [`[class~="${c}"]`, `[class^="${c}/"]`, `[class*=" ${c}/"]`])
    .join(', ');
}

/**
 * CSS rules for Tailwind's `addBase`: dark variables on `:root`, light ones on
 * `:root.light`, and the light-mode fixes for `text-white`, which dark-first
 * components use for emphasis on gray and which would vanish on white. White
 * stays white on a solid fill: a fill class, a `hover:` fill while hovered, or
 * an inline background (agent and contact colors). Code mode and code blocks
 * stay dark: the editor theme and the syntax colors are dark only.
 */
export function themeBaseStyles(tokens: ThemeTokens): Record<string, Record<string, string>> {
  const dark = themeVariables(tokens, 'dark');
  const light = themeVariables(tokens, 'light');
  const emphasis = `rgb(var(${grayVar(50)}))`;
  const outsideCode = ':not(.code-view-surface *, pre *)';
  const fills = solidFillClasses(Object.keys(tokens.hues));
  const gradient = `[class^="${GRADIENT_PREFIX}"], [class*=" ${GRADIENT_PREFIX}"]`;
  // An inline background is an agent or contact color, except the theme grays
  // (a disabled button), which are pale in light mode.
  const inlineFill = '[style*="background"]:not([style*="--ah-gray"])';
  const solid = `:is(${classTokenMatcher(fills)}, ${gradient}, ${inlineFill})`;
  const hoverSolid = `:is(${classTokenMatcher(fills.map((f) => `hover:${f}`))}):hover`;
  const textWhite = '.text-white';
  const hoverWhite = `.${cssEscapeClass('hover:text-white')}`;
  const groupWhite = `.${cssEscapeClass('group-hover:text-white')}`;
  const keepWhite = [
    `:root.light ${solid}${textWhite}`,
    `:root.light ${solid} > ${textWhite}`,
    `:root.light ${hoverSolid}${textWhite}`,
    `:root.light ${solid}${hoverWhite}:hover`,
    `:root.light ${hoverSolid}${hoverWhite}`,
    `:root.light .group${solid}:hover ${groupWhite}`,
    `:root.light .group${hoverSolid} ${groupWhite}`,
  ].join(',\n');
  return {
    ':root': { colorScheme: 'dark', ...dark },
    ':root.light': { colorScheme: 'light', ...light },
    ':root.light .code-view-surface': { colorScheme: 'dark', ...dark },
    // Code blocks keep the dark syntax colors, so they render as dark panels.
    ':root.light pre:not(.code-view-surface *)': {
      colorScheme: 'dark',
      ...dark,
      color: `rgb(var(${grayVar(100)}))`,
    },
    [[
      `:root.light ${textWhite}${outsideCode}`,
      `:root.light ${hoverWhite}:hover${outsideCode}`,
      `:root.light .group:hover ${groupWhite}${outsideCode}`,
    ].join(',\n')]: { color: emphasis },
    [keepWhite]: { color: '#ffffff' },
    ':root.light .bg-white': { backgroundColor: '#ffffff' },
    [`:root.light .${cssEscapeClass('hover:bg-white')}:hover`]: { backgroundColor: '#ffffff' },
    ':root.light .border-white': { borderColor: '#ffffff' },
    ':root.light .ring-white': { '--tw-ring-color': '#ffffff' },
  };
}

/**
 * `@tailwindcss/typography` takes its colors from Tailwind's stock palette,
 * not the theme, so markdown would stay blue-gray and would not flip in light
 * mode. These point every `--tw-prose-*` color at the theme variables, with
 * the plugin's own gray steps. `white` is the theme white, which is black in
 * light mode, so `prose-invert` stays readable there.
 */
export function proseColors(): Record<string, string> {
  const gray = (step: number, alpha?: string) =>
    alpha ? `rgb(var(${grayVar(step)}) / ${alpha})` : `rgb(var(${grayVar(step)}))`;
  const white = (alpha?: string) =>
    alpha ? `rgb(var(${WHITE_VAR}) / ${alpha})` : `rgb(var(${WHITE_VAR}))`;
  return {
    '--tw-prose-body': gray(700),
    '--tw-prose-headings': gray(900),
    '--tw-prose-lead': gray(600),
    '--tw-prose-links': gray(900),
    '--tw-prose-bold': gray(900),
    '--tw-prose-counters': gray(500),
    '--tw-prose-bullets': gray(300),
    '--tw-prose-hr': gray(200),
    '--tw-prose-quotes': gray(900),
    '--tw-prose-quote-borders': gray(200),
    '--tw-prose-captions': gray(500),
    '--tw-prose-kbd': gray(900),
    '--tw-prose-kbd-shadows': gray(900, '10%'),
    '--tw-prose-code': gray(900),
    '--tw-prose-pre-code': gray(200),
    '--tw-prose-pre-bg': gray(800),
    '--tw-prose-th-borders': gray(300),
    '--tw-prose-td-borders': gray(200),
    '--tw-prose-invert-body': gray(300),
    '--tw-prose-invert-headings': white(),
    '--tw-prose-invert-lead': gray(400),
    '--tw-prose-invert-links': white(),
    '--tw-prose-invert-bold': white(),
    '--tw-prose-invert-counters': gray(400),
    '--tw-prose-invert-bullets': gray(600),
    '--tw-prose-invert-hr': gray(700),
    '--tw-prose-invert-quotes': gray(100),
    '--tw-prose-invert-quote-borders': gray(700),
    '--tw-prose-invert-captions': gray(400),
    '--tw-prose-invert-kbd': white(),
    '--tw-prose-invert-kbd-shadows': white('10%'),
    '--tw-prose-invert-code': white(),
    '--tw-prose-invert-pre-code': gray(300),
    '--tw-prose-invert-pre-bg': gray(950, '50%'),
    '--tw-prose-invert-th-borders': gray(600),
    '--tw-prose-invert-td-borders': gray(700),
  };
}

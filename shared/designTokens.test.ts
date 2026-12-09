import { describe, expect, it } from 'vitest';
import {
  colors,
  designTokenCss,
  designTokenCssVariables,
  grayScaleSteps,
  layout,
  lightColors,
  lightGrays,
  palette,
  syntax,
  withAlpha,
} from './designTokens';

describe('designTokens', () => {
  it('every color is a lowercase #rrggbb and every semantic color is a palette step', () => {
    const steps = new Set<string>(Object.values(palette));
    for (const hex of Object.values(palette)) expect(hex).toMatch(/^#[0-9a-f]{6}$/);
    for (const hex of Object.values(colors)) expect(steps.has(hex)).toBe(true);
    for (const hex of Object.values(syntax)) expect(steps.has(hex)).toBe(true);
  });

  it('grays are neutral, with no blue tint, and the canvas is black', () => {
    for (const step of grayScaleSteps) {
      for (const hex of [palette[`gray${step}` as keyof typeof palette], lightGrays[step]]) {
        const [r, g, b] = [1, 3, 5].map((i) => hex.slice(i, i + 2));
        expect(r === g && g === b).toBe(true);
      }
    }
    expect(colors.canvas).toBe('#000000');
    expect(lightColors.canvas).toBe('#ffffff');
  });

  it('the light theme names every semantic color', () => {
    expect(Object.keys(lightColors).sort()).toEqual(Object.keys(colors).sort());
  });

  it('keeps the bar heights of the approved layout', () => {
    expect(layout).toMatchObject({ titleBar: 40, tabStrip: 35, statusBar: 24 });
  });

  it('withAlpha turns #rrggbb into rgba()', () => {
    expect(withAlpha('#065f46', 0.5)).toBe('rgba(6, 95, 70, 0.5)');
    expect(() => withAlpha('#fff', 1)).toThrow();
  });

  it('names CSS variables by group in kebab case', () => {
    const vars = new Map(designTokenCssVariables());
    expect(vars.get('--ah-color-border-muted')).toBe(colors.borderMuted);
    expect(vars.get('--ah-palette-gray-950')).toBe(palette.gray950);
    expect(vars.get('--ah-syntax-keyword')).toBe(syntax.keyword);
    expect(vars.get('--ah-font-size-ui')).toBe('13px');
    expect(vars.get('--ah-space-0_5')).toBe('2px');
    expect(vars.get('--ah-title-bar-height')).toBe('40px');
    expect(vars.get('--ah-tab-strip-height')).toBe('35px');
    expect(vars.get('--ah-status-bar-height')).toBe('24px');
    expect(vars.get('--ah-divider-width')).toBe('1px');
  });

  it('designTokenCss renders an indented :root block', () => {
    const css = designTokenCss('  ');
    expect(css.startsWith('  :root {\n    --ah-color-canvas: #000000;')).toBe(true);
    expect(css.endsWith('\n  }')).toBe(true);
  });
});

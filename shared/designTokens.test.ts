import { describe, expect, it } from 'vitest';
import {
  colors,
  designTokenCss,
  designTokenCssVariables,
  layout,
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

  it('keeps the bar heights of the approved layout', () => {
    expect(layout).toMatchObject({ titleBar: 40, tabStrip: 36, statusBar: 24 });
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
    expect(vars.get('--ah-tab-strip-height')).toBe('36px');
    expect(vars.get('--ah-status-bar-height')).toBe('24px');
    expect(vars.get('--ah-divider-width')).toBe('1px');
  });

  it('designTokenCss renders an indented :root block', () => {
    const css = designTokenCss('  ');
    expect(css.startsWith('  :root {\n    --ah-color-canvas: #030712;')).toBe(true);
    expect(css.endsWith('\n  }')).toBe(true);
  });
});

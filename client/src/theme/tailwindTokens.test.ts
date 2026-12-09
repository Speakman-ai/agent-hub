import { colors, fonts, grayScaleSteps } from '@shared/designTokens';
import config from '../../tailwind.config.js';
import { proseColors } from './themeCss';

type TokenTheme = {
  extend: {
    colors: Record<string, Record<string, string>>;
    fontFamily: Record<string, string[]>;
  };
};

describe('tailwind config', () => {
  const theme = config.theme as unknown as TokenTheme;

  it('exposes the shared semantic colors as gh-* through theme variables', () => {
    expect(Object.keys(theme.extend.colors.gh)).toEqual(Object.keys(colors));
    expect(theme.extend.colors.gh.borderMuted).toBe(
      'rgb(var(--ah-gh-border-muted) / <alpha-value>)',
    );
  });

  it('routes every gray family to the neutral token grays', () => {
    for (const family of ['gray', 'slate', 'zinc', 'neutral', 'stone']) {
      expect(Object.keys(theme.extend.colors[family])).toEqual(grayScaleSteps.map(String));
      expect(theme.extend.colors[family][900]).toBe('rgb(var(--ah-gray-900) / <alpha-value>)');
    }
  });

  it('routes hues through theme variables so light mode can flip them', () => {
    expect(theme.extend.colors.red[300]).toBe('rgb(var(--ah-red-300) / <alpha-value>)');
  });

  it('feeds the theme-aware prose colors to the typography plugin', () => {
    const typography = (theme.extend as unknown as { typography: { DEFAULT: { css: unknown } } })
      .typography;
    expect(typography.DEFAULT.css).toEqual(proseColors());
  });

  it('uses the token fonts', () => {
    expect(theme.extend.fontFamily.sans.join(', ')).toBe(fonts.sans);
    expect(theme.extend.fontFamily.mono.join(', ')).toBe(fonts.mono);
  });
});

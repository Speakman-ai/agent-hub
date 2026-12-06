import { colors, fonts, palette } from '@shared/designTokens';
import config from '../../tailwind.config.js';

type TokenTheme = {
  extend: {
    colors: { gh: unknown; gray: unknown };
    fontFamily: Record<string, string[]>;
  };
};

describe('tailwind config', () => {
  it('exposes the shared semantic colors as gh-* and the token fonts', () => {
    const theme = config.theme as unknown as TokenTheme;
    expect(theme.extend.colors.gh).toEqual(colors);
    expect(theme.extend.colors.gray).toEqual({ 850: palette.gray850 });
    expect(theme.extend.fontFamily.sans.join(', ')).toBe(fonts.sans);
    expect(theme.extend.fontFamily.mono.join(', ')).toBe(fonts.mono);
  });
});

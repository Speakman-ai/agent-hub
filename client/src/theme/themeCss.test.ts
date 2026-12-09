import { afterEach, describe, expect, it } from 'vitest';
import {
  hexChannels,
  proseColors,
  lightHueStep,
  solidFillClasses,
  themeBaseStyles,
  themeVariables,
  type ThemeTokens,
} from './themeCss';

const tokens: ThemeTokens = {
  darkGrays: { 100: '#f5f5f5', 950: '#000000' },
  lightGrays: { 100: '#171717', 950: '#ffffff' },
  hues: {
    red: {
      50: '#fef2f2',
      300: '#fca5a5',
      400: '#f87171',
      600: '#dc2626',
      700: '#b91c1c',
      900: '#7f1d1d',
      950: '#450a0a',
    },
  },
  darkSemantic: { canvas: '#000000', borderMuted: '#1f1f1f' },
  lightSemantic: { canvas: '#ffffff', borderMuted: '#e8e8e8' },
};

describe('themeCss', () => {
  it('flips light tints to dark shades and keeps solid fills', () => {
    expect(lightHueStep('50')).toBe('950');
    expect(lightHueStep('300')).toBe('700');
    expect(lightHueStep('400')).toBe('600');
    expect(lightHueStep('600')).toBe('600');
    expect(lightHueStep('900')).toBe('100');
  });

  it('writes r g b channels', () => {
    expect(hexChannels('#0a0b0c')).toBe('10 11 12');
    expect(() => hexChannels('#fff')).toThrow();
  });

  it('gives each theme its own grays, hues and semantic colors', () => {
    const dark = themeVariables(tokens, 'dark');
    const light = themeVariables(tokens, 'light');
    expect(dark['--ah-gray-950']).toBe('0 0 0');
    expect(light['--ah-gray-950']).toBe('255 255 255');
    expect(dark['--ah-red-300']).toBe(hexChannels('#fca5a5'));
    expect(light['--ah-red-300']).toBe(hexChannels('#b91c1c'));
    expect(light['--ah-red-600']).toBe(hexChannels('#dc2626'));
    expect(light['--ah-gh-border-muted']).toBe(hexChannels('#e8e8e8'));
  });

  it('keeps Code mode and code blocks dark and fixes text-white in light mode', () => {
    const styles = themeBaseStyles(tokens);
    expect(styles[':root'].colorScheme).toBe('dark');
    expect(styles[':root.light']['--ah-gray-950']).toBe('255 255 255');
    expect(styles[':root.light .code-view-surface']['--ah-gray-950']).toBe('0 0 0');
    expect(styles[':root.light pre:not(.code-view-surface *)']['--ah-gray-950']).toBe('0 0 0');

    const keys = Object.keys(styles);
    const darken = keys.find((k) => k.startsWith(':root.light .text-white'));
    expect(darken && styles[darken].color).toBe('rgb(var(--ah-gray-50))');
    const keepWhite = keys.find((k) => k.includes('[class~="bg-red-600"]'));
    expect(keepWhite && styles[keepWhite].color).toBe('#ffffff');
    // The keep-white rule must come after the darkening rule at equal specificity.
    expect(keys.indexOf(keepWhite!)).toBeGreaterThan(keys.indexOf(darken!));
  });

  it('lists solid fills for every hue', () => {
    expect(solidFillClasses(['red'])).toEqual(
      expect.arrayContaining(['bg-red-500', 'bg-red-600', 'bg-red-700', 'bg-black']),
    );
  });

  describe('which white text stays white in light mode', () => {
    const styles = themeBaseStyles(tokens);
    const keys = Object.keys(styles);
    const keepWhite = keys.find((k) => styles[k].color === '#ffffff')!;
    const darken = keys.find((k) => styles[k].color === 'rgb(var(--ah-gray-50))')!;

    function mount(html: string): HTMLElement {
      document.documentElement.className = 'light';
      document.body.innerHTML = html;
      return document.getElementById('t')!;
    }
    afterEach(() => {
      document.body.innerHTML = '';
      document.documentElement.className = '';
    });

    it('keeps white on a solid fill class, with or without opacity', () => {
      expect(mount('<b id="t" class="bg-red-600 text-white"></b>').matches(keepWhite)).toBe(true);
      expect(mount('<b id="t" class="text-white bg-red-600/90"></b>').matches(keepWhite)).toBe(
        true,
      );
      expect(
        mount('<b class="bg-red-700"><i id="t" class="text-white"></i></b>').matches(keepWhite),
      ).toBe(true);
    });

    it('keeps white on an inline background such as an agent color', () => {
      const el = mount(
        '<button id="t" class="text-white" style="background-color: #4F46E5"></button>',
      );
      expect(el.matches(keepWhite)).toBe(true);
    });

    it('keeps white on a gradient fill', () => {
      const el = mount(
        '<b id="t" class="bg-gradient-to-r from-red-600 to-red-700 text-white"></b>',
      );
      expect(el.matches(keepWhite)).toBe(true);
    });

    it('darkens white text on an inline theme gray, such as a disabled send button', () => {
      const el = mount(
        '<button id="t" class="text-white" style="background-color: rgb(var(--ah-gray-600))"></button>',
      );
      expect(el.matches(keepWhite)).toBe(false);
      expect(el.matches(darken)).toBe(true);
    });

    it('darkens white text whose solid fill only applies on hover', () => {
      const el = mount('<b id="t" class="text-white hover:bg-red-600"></b>');
      expect(el.matches(darken)).toBe(true);
      expect(el.matches(keepWhite)).toBe(false);
    });

    it('covers hover fills and group-hover fills while hovered', () => {
      expect(keepWhite).toContain('[class~="hover:bg-red-600"]');
      expect(keepWhite).toMatch(
        /\.group:is\([^)]*bg-red-600[^)]*\):hover \.group-hover\\:text-white/,
      );
    });

    it('darkens white text on gray, outside Code mode', () => {
      expect(mount('<b id="t" class="bg-gray-800 text-white"></b>').matches(darken)).toBe(true);
      const inCode = mount(
        '<div class="code-view-surface"><b id="t" class="text-white"></b></div>',
      );
      expect(inCode.matches(darken)).toBe(false);
    });
  });

  it('turns faint white overlays black in light mode and pins solid white utilities', () => {
    expect(themeVariables(tokens, 'dark')['--ah-white']).toBe('255 255 255');
    expect(themeVariables(tokens, 'light')['--ah-white']).toBe('0 0 0');
    const styles = themeBaseStyles(tokens);
    expect(styles[':root.light .bg-white'].backgroundColor).toBe('#ffffff');
    expect(styles[':root.light .border-white'].borderColor).toBe('#ffffff');
    expect(styles[':root.light .code-view-surface']['--ah-white']).toBe('255 255 255');
  });

  it('points markdown colors at the theme so prose-invert flips in light mode', () => {
    const prose = proseColors();
    for (const value of Object.values(prose))
      expect(value).toMatch(/^rgb\(var\(--ah-(gray-\d+|white)\)/);
    expect(prose['--tw-prose-invert-body']).toBe('rgb(var(--ah-gray-300))');
    expect(prose['--tw-prose-invert-headings']).toBe('rgb(var(--ah-white))');
    expect(prose['--tw-prose-invert-td-borders']).toBe('rgb(var(--ah-gray-700))');
  });
});

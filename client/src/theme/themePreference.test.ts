import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  THEME_STORAGE_KEY,
  applyTheme,
  readThemePreference,
  resolveTheme,
  setThemePreference,
  watchTheme,
} from './themePreference';

type Listener = () => void;

function stubSystem(prefersLight: boolean) {
  const listeners = new Set<Listener>();
  const media = {
    matches: prefersLight,
    addEventListener: (_: string, fn: Listener) => listeners.add(fn),
    removeEventListener: (_: string, fn: Listener) => listeners.delete(fn),
  };
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => media),
  );
  window.matchMedia = globalThis.matchMedia;
  return {
    flip(light: boolean) {
      media.matches = light;
      listeners.forEach((fn) => fn());
    },
  };
}

describe('themePreference', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.className = '';
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('defaults to dark, even when the OS is light, and ignores unknown stored values', () => {
    stubSystem(true);
    expect(readThemePreference()).toBe('dark');
    watchTheme()();
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    localStorage.setItem(THEME_STORAGE_KEY, 'sepia');
    expect(readThemePreference()).toBe('dark');
  });

  it('resolves system from the OS and forced choices as-is', () => {
    expect(resolveTheme('system', true)).toBe('light');
    expect(resolveTheme('system', false)).toBe('dark');
    expect(resolveTheme('dark', true)).toBe('dark');
    expect(resolveTheme('light', false)).toBe('light');
  });

  it('applyTheme sets exactly one of light or dark on the root', () => {
    applyTheme('light');
    expect(document.documentElement.classList.contains('light')).toBe(true);
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    applyTheme('dark');
    expect(document.documentElement.classList.contains('light')).toBe(false);
    expect(document.documentElement.classList.contains('dark')).toBe(true);
  });

  it('setThemePreference stores and applies the choice', () => {
    stubSystem(false);
    setThemePreference('light');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');
    expect(document.documentElement.classList.contains('light')).toBe(true);
  });

  it('follows the OS live under system, and not under a forced choice', () => {
    const system = stubSystem(false);
    localStorage.setItem(THEME_STORAGE_KEY, 'system');
    const stop = watchTheme();
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    system.flip(true);
    expect(document.documentElement.classList.contains('light')).toBe(true);

    localStorage.setItem(THEME_STORAGE_KEY, 'dark');
    system.flip(true);
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    stop();
  });
});

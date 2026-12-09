/**
 * The user's appearance choice: follow the system, or force dark or light.
 * Stored per device in localStorage. index.html applies the stored choice
 * before first paint with the same key and class names; keep them in step.
 */
import { useEffect, useState } from 'react';

export type ThemePreference = 'system' | 'dark' | 'light';
export type ResolvedTheme = 'dark' | 'light';

export const THEME_STORAGE_KEY = 'agent-hub-theme';
/** Dark until a user picks System or Light. */
export const DEFAULT_THEME_PREFERENCE: ThemePreference = 'dark';
export const THEME_PREFERENCES: readonly ThemePreference[] = ['system', 'dark', 'light'];
const CHANGE_EVENT = 'agent-hub-theme-change';
const LIGHT_QUERY = '(prefers-color-scheme: light)';

export function readThemePreference(): ThemePreference {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === 'dark' || stored === 'light' || stored === 'system') return stored;
  } catch {
    // Storage blocked: fall through to the default.
  }
  return DEFAULT_THEME_PREFERENCE;
}

function systemPrefersLight(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia(LIGHT_QUERY).matches;
}

export function resolveTheme(
  preference: ThemePreference,
  prefersLight: boolean = systemPrefersLight(),
): ResolvedTheme {
  if (preference === 'system') return prefersLight ? 'light' : 'dark';
  return preference;
}

export function applyTheme(theme: ResolvedTheme, root: HTMLElement = document.documentElement) {
  root.classList.toggle('light', theme === 'light');
  root.classList.toggle('dark', theme === 'dark');
}

export function setThemePreference(preference: ThemePreference) {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    // Still applied for this page load.
  }
  applyTheme(resolveTheme(preference));
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

/**
 * Keeps the page in step with the stored choice: re-applies when the OS theme
 * flips under `system`, and when another tab or window changes the choice.
 * Returns a cleanup.
 */
export function watchTheme(): () => void {
  const apply = () => applyTheme(resolveTheme(readThemePreference()));
  apply();
  const media = typeof window.matchMedia === 'function' ? window.matchMedia(LIGHT_QUERY) : null;
  const onStorage = (event: StorageEvent) => {
    if (event.key === THEME_STORAGE_KEY) apply();
  };
  media?.addEventListener?.('change', apply);
  window.addEventListener('storage', onStorage);
  return () => {
    media?.removeEventListener?.('change', apply);
    window.removeEventListener('storage', onStorage);
  };
}

/** The stored choice, re-rendering when it changes. */
export function useThemePreference(): [ThemePreference, (next: ThemePreference) => void] {
  const [preference, setPreference] = useState<ThemePreference>(readThemePreference);
  useEffect(() => {
    const sync = () => setPreference(readThemePreference());
    window.addEventListener(CHANGE_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(CHANGE_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);
  return [preference, setThemePreference];
}

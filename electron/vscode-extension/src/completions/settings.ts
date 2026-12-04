/** The `agentHub.completions.*` settings, read with defaults and bounds. */
import { DEFAULT_IGNORE_GLOBS } from './skip.js';

export const COMPLETION_SETTINGS = {
  section: 'agentHub.completions',
  enabled: 'enabled',
  languages: 'languages',
  debounceMs: 'debounceMs',
  maxLines: 'maxLines',
  ignore: 'ignore',
} as const;

export interface CompletionSettings {
  enabled: boolean;
  /** Language id to on or off; a language not listed follows `enabled`. */
  languages: Record<string, boolean>;
  debounceMs: number;
  maxLines: number;
  ignore: string[];
}

export const DEFAULT_DEBOUNCE_MS = 150;
export const DEFAULT_MAX_LINES = 8;

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.round(value)))
    : fallback;
}

/** `get` reads a key under the section, as WorkspaceConfiguration.get does. */
export function readCompletionSettings(get: (key: string) => unknown): CompletionSettings {
  const languagesRaw = get(COMPLETION_SETTINGS.languages);
  const languages: Record<string, boolean> = {};
  if (languagesRaw && typeof languagesRaw === 'object' && !Array.isArray(languagesRaw)) {
    for (const [lang, on] of Object.entries(languagesRaw)) {
      if (typeof on === 'boolean') languages[lang] = on;
    }
  }
  const ignoreRaw = get(COMPLETION_SETTINGS.ignore);
  return {
    enabled: get(COMPLETION_SETTINGS.enabled) !== false,
    languages,
    debounceMs: clampInt(get(COMPLETION_SETTINGS.debounceMs), 0, 2_000, DEFAULT_DEBOUNCE_MS),
    maxLines: clampInt(get(COMPLETION_SETTINGS.maxLines), 1, 50, DEFAULT_MAX_LINES),
    ignore: Array.isArray(ignoreRaw)
      ? ignoreRaw.filter((g): g is string => typeof g === 'string')
      : [...DEFAULT_IGNORE_GLOBS],
  };
}

export function enabledFor(settings: CompletionSettings, languageId: string | undefined): boolean {
  if (!settings.enabled) return false;
  return languageId === undefined ? true : settings.languages[languageId] !== false;
}

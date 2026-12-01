/**
 * Per-session terminal pane open/closed choice, kept in localStorage so it
 * survives reloads. Only explicit user actions write it. Entries are kept in
 * write order and trimmed to the most recent {@link MAX_TERMINAL_PANE_CHOICES}
 * so the map cannot grow without bound across many sessions.
 */

export const TERMINAL_PANE_CHOICES_KEY = 'agent-hub:terminal-pane-open';
export const MAX_TERMINAL_PANE_CHOICES = 300;

type Choices = Record<string, boolean>;

function readAll(): Choices {
  try {
    const raw = window.localStorage.getItem(TERMINAL_PANE_CHOICES_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Choices = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'boolean') out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function readTerminalPaneChoice(sessionId: string | null | undefined): boolean | null {
  if (!sessionId) return null;
  const value = readAll()[sessionId];
  return typeof value === 'boolean' ? value : null;
}

export function writeTerminalPaneChoice(sessionId: string | null | undefined, open: boolean) {
  if (!sessionId) return;
  const choices = readAll();
  // Re-insert so the latest write sorts last and survives pruning.
  delete choices[sessionId];
  choices[sessionId] = open;
  const keys = Object.keys(choices);
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_TERMINAL_PANE_CHOICES))) {
    delete choices[k];
  }
  try {
    window.localStorage.setItem(TERMINAL_PANE_CHOICES_KEY, JSON.stringify(choices));
  } catch {
    /* storage unavailable */
  }
}

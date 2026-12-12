/**
 * Auto-start is off under Vitest, in browsers driven by automation
 * (Playwright and other WebDriver clients set `navigator.webdriver`), and with
 * `?tour=off` in the URL. Replay still works everywhere.
 */
export function tourAutoStartSuppressed(): boolean {
  if (import.meta.env.MODE === 'test') return true;
  if (typeof navigator !== 'undefined' && navigator.webdriver) return true;
  try {
    return new URLSearchParams(window.location.search).get('tour') === 'off';
  } catch {
    return false;
  }
}

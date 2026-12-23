/**
 * The session whose Agent browser this page shows on its own, or null for the
 * normal app. The desktop app loads `?agentBrowser=<session>` in the editor's
 * Browser tab (electron/agent-live-view.ts).
 */
export function agentBrowserViewSession(search?: string): string | null {
  const query = search ?? (typeof window === 'undefined' ? '' : (window.location?.search ?? ''));
  return new URLSearchParams(query).get('agentBrowser') || null;
}

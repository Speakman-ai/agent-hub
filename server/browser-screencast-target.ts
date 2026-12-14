/**
 * Which Chromium the Agent browser pane should mirror for a chat session.
 *
 * A session can have three live Chromiums: public-web (`<chatId>`), the
 * origin-pinned preview drive (`preview:<chatId>`), and the script browser
 * (`script:<chatId>`) that the agent's own Playwright scripts connect to. The
 * pane attaches with the chat id; this helper picks the registry id that is
 * actually being driven so humans can watch whichever one is in use.
 */

export const PREVIEW_BROWSER_SESSION_PREFIX = 'preview:';

export const SCRIPT_BROWSER_SESSION_PREFIX = 'script:';

export type BrowserScreencastSurface = 'web' | 'preview' | 'script';

export function previewBrowserRegistryId(chatSessionId: string): string {
  return `${PREVIEW_BROWSER_SESSION_PREFIX}${chatSessionId}`;
}

export function isPreviewBrowserRegistryId(id: string): boolean {
  return id.startsWith(PREVIEW_BROWSER_SESSION_PREFIX);
}

export function scriptBrowserRegistryId(chatSessionId: string): string {
  return `${SCRIPT_BROWSER_SESSION_PREFIX}${chatSessionId}`;
}

export function isScriptBrowserRegistryId(id: string): boolean {
  return id.startsWith(SCRIPT_BROWSER_SESSION_PREFIX);
}

export function browserScreencastSurfaceOf(registryId: string): BrowserScreencastSurface {
  if (isPreviewBrowserRegistryId(registryId)) return 'preview';
  if (isScriptBrowserRegistryId(registryId)) return 'script';
  return 'web';
}

/** The chat session a registry id (`<chatId>`, `preview:<chatId>`, `script:<chatId>`) belongs to. */
export function chatSessionIdOfBrowserRegistryId(registryId: string): string {
  if (isPreviewBrowserRegistryId(registryId)) {
    return registryId.slice(PREVIEW_BROWSER_SESSION_PREFIX.length);
  }
  if (isScriptBrowserRegistryId(registryId)) {
    return registryId.slice(SCRIPT_BROWSER_SESSION_PREFIX.length);
  }
  return registryId;
}

export interface ChatBrowserScreencastTarget {
  targetId: string;
  surface: BrowserScreencastSurface;
}

export interface ResolveChatBrowserScreencastTargetOpts {
  hasSession: (id: string) => boolean;
  /**
   * In-flight *agent* ops on this registry id. Callers must subtract the
   * screencast feed's own keepalive hold so watching a surface does not pin
   * the pane to it forever.
   */
  agentOpsInFlight: (id: string) => number;
  /** Last surface this pane (or the agent) actually drove. */
  lastDriven?: BrowserScreencastSurface | null;
}

/**
 * Pick the Chromium to screencast for `chatSessionId`.
 *
 * Priority: the surface with an in-flight agent op (preview, web, then
 * script), then the last-driven surface if it is still live, then whichever
 * Chromium exists. When several are idle with no last-driven hint, prefer
 * preview so session-preview verify is visible in the Agent browser pane,
 * then web.
 */
export function resolveChatBrowserScreencastTarget(
  chatSessionId: string,
  opts: ResolveChatBrowserScreencastTargetOpts,
): ChatBrowserScreencastTarget | null {
  const candidates: ChatBrowserScreencastTarget[] = [
    { targetId: previewBrowserRegistryId(chatSessionId), surface: 'preview' },
    { targetId: chatSessionId, surface: 'web' },
    { targetId: scriptBrowserRegistryId(chatSessionId), surface: 'script' },
  ];
  const live = candidates.filter((c) => opts.hasSession(c.targetId));
  if (live.length === 0) return null;
  const busy = live.find((c) => opts.agentOpsInFlight(c.targetId) > 0);
  if (busy) return busy;
  const last = opts.lastDriven ? live.find((c) => c.surface === opts.lastDriven) : undefined;
  return last ?? live[0];
}

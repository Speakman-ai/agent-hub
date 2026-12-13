import { isLoopbackHost } from './debug-browser.js';

/**
 * The page's request to open a web address in a loaded session's Browser tab
 * (the `code-view:open-url` channel), such as the session's dev preview once
 * it is ready. Only an absolute http(s) address without credentials passes;
 * the browser applies its own address policy (the app's own listeners are
 * refused) when it loads it.
 */
export interface BrowserOpenRequest {
  /** The normalized absolute address. */
  url: string;
  /** Give the Browser tab keyboard focus; an automatic open passes false. */
  focus: boolean;
  /**
   * The preview's dev server on its loopback port, when the page knows it.
   * Opened instead of `url` when `url` names this machine (see `browserOpenTarget`).
   */
  localUrl?: string;
}

function parseWebUrl(text: string): URL | string {
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return 'The address is not a valid URL.';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return 'The browser opens web addresses (http and https) only.';
  }
  if (parsed.username || parsed.password) return 'The address must not carry credentials.';
  return parsed;
}

export function parseBrowserOpenRequest(
  payload: unknown,
): { ok: true; value: BrowserOpenRequest } | { ok: false; error: string } {
  const raw = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
  const text = typeof raw?.url === 'string' ? raw.url.trim() : '';
  if (!text) return { ok: false, error: 'No address to open.' };
  const parsed = parseWebUrl(text);
  if (typeof parsed === 'string') return { ok: false, error: parsed };
  const value: BrowserOpenRequest = { url: parsed.href, focus: raw?.focus !== false };
  // Only a loopback address qualifies; anything else is dropped, not refused.
  const local = typeof raw?.localUrl === 'string' ? parseWebUrl(raw.localUrl.trim()) : null;
  if (local && typeof local !== 'string' && isLoopbackHost(local.hostname)) {
    value.localUrl = local.href;
  }
  return { ok: true, value };
}

/**
 * The address to load for an open request. A preview URL built against the
 * Hub's browsing origin (its proxy, or a direct port rewritten to the Hub's
 * host) points at this machine when the Hub is the app's own server, where
 * the browser refuses the server's port and the dev server listens on
 * loopback only. The dev server is then on this machine, so its loopback
 * address is the one that works.
 */
export function browserOpenTarget(
  request: BrowserOpenRequest,
  localAddresses: readonly string[],
): string {
  if (!request.localUrl) return request.url;
  return isLoopbackHost(new URL(request.url).hostname, localAddresses)
    ? request.localUrl
    : request.url;
}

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
}

export function parseBrowserOpenRequest(
  payload: unknown,
): { ok: true; value: BrowserOpenRequest } | { ok: false; error: string } {
  const raw = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
  const text = typeof raw?.url === 'string' ? raw.url.trim() : '';
  if (!text) return { ok: false, error: 'No address to open.' };
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return { ok: false, error: 'The address is not a valid URL.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'The browser opens web addresses (http and https) only.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'The address must not carry credentials.' };
  }
  return { ok: true, value: { url: parsed.href, focus: raw?.focus !== false } };
}

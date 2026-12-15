import { useEffect, useRef } from 'react';

type OpenUrl = (
  url: string,
  opts?: { focus?: boolean; localUrl?: string },
) => Promise<{ ok: true } | { ok: false; error: string }>;

interface LinkClick {
  target: EventTarget | null;
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  defaultPrevented: boolean;
}

/**
 * The web address a click on a link should open in the session's Browser tab,
 * or null to leave the click alone. Only a plain primary click on an http(s)
 * link off the app's own origin qualifies: in-app links keep routing, and a
 * modified click (Cmd, Ctrl, Shift, Alt) still opens the system browser.
 */
export function browserTabLinkTarget(event: LinkClick, appOrigin: string): string | null {
  if (event.defaultPrevented || event.button !== 0) return null;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  const el = event.target as Element | null;
  const anchor =
    el && typeof el.closest === 'function'
      ? (el.closest('a[href]') as HTMLAnchorElement | null)
      : null;
  if (!anchor || anchor.hasAttribute('download')) return null;
  let url: URL;
  try {
    url = new URL(anchor.href, appOrigin);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.origin === appOrigin) return null;
  return url.href;
}

/**
 * While the session's editor is up (`openUrl` set), links clicked anywhere in
 * the app open in that session's Browser tab instead of the system browser.
 * A refused open (the app's own listeners, a bad address) falls back to the
 * system browser.
 */
export function useLinksOpenInBrowserTab(openUrl: OpenUrl | null): void {
  const latest = useRef(openUrl);
  latest.current = openUrl;
  const active = !!openUrl;
  useEffect(() => {
    if (!active) return undefined;
    const onClick = (event: MouseEvent) => {
      const open = latest.current;
      if (!open) return;
      const url = browserTabLinkTarget(event, window.location.origin);
      if (!url) return;
      event.preventDefault();
      void open(url, { focus: true })
        .catch((err: unknown) => ({ ok: false as const, error: String(err) }))
        .then((result) => {
          if (!result.ok) window.open(url, '_blank', 'noopener');
        });
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [active]);
}

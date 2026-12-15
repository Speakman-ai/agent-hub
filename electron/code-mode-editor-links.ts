/**
 * Where a link the editor opens goes. The editor (code-server) turns a port
 * it forwards into `<editor origin>/proxy/<port>/` (its proxyEndpointTemplate),
 * for its "Open in Browser" button and for the auto-forward open. The Browser
 * tab reaches the dev server on loopback directly, so that address becomes
 * `http://localhost:<port>/`. Any other web address opens in the Browser tab
 * too; the editor's own pages stay in the editor.
 */
export type EditorLinkTarget =
  | { kind: 'stay' }
  | { kind: 'ignore' }
  | {
      kind: 'browser';
      url: string;
      /** The forwarded port, when the address was the editor's port proxy. */
      port: number | null;
    };

/** Matched right after the editor's base path, so an app path never supplies the port. */
const PROXY_PREFIX = /^(abs)?proxy\/(\d{1,5})(?=\/|$)/;

/**
 * The editor's base address: its origin plus the directory of the page it was
 * loaded at, ending in `/`. Its port proxy lives at `<base>proxy/<port>/`.
 */
export function editorBaseOf(editorUrl: string): string | null {
  try {
    const base = new URL('./', editorUrl);
    return base.protocol === 'http:' || base.protocol === 'https:'
      ? base.origin + base.pathname
      : null;
  } catch {
    return null;
  }
}

export function editorLinkTarget(url: string, editorBase: string | null): EditorLinkTarget {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { kind: 'ignore' };
  }
  const base = editorBase ? new URL(editorBase) : null;
  if (base && parsed.origin === base.origin) {
    if (!parsed.pathname.startsWith(base.pathname)) return { kind: 'stay' };
    const rest = parsed.pathname.slice(base.pathname.length);
    const match = PROXY_PREFIX.exec(rest);
    const port = match ? Number(match[2]) : NaN;
    if (!match || !(port > 0 && port < 65536)) return { kind: 'stay' };
    // absproxy hands the app its full path; proxy strips only its own prefix.
    const path = match[1] ? parsed.pathname : rest.slice(match[0].length) || '/';
    return {
      kind: 'browser',
      url: `http://localhost:${port}${path}${parsed.search}${parsed.hash}`,
      port,
    };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { kind: 'ignore' };
  if (parsed.username || parsed.password) return { kind: 'ignore' };
  return { kind: 'browser', url: parsed.href, port: null };
}

function originOf(url: string): string | null {
  try {
    const { protocol, origin } = new URL(url);
    return protocol === 'http:' || protocol === 'https:' ? origin : null;
  } catch {
    return null;
  }
}

function sameServer(a: string, b: string): boolean {
  const oa = originOf(a);
  const ob = originOf(b);
  if (!oa || !ob) return false;
  if (oa === ob) return true;
  // localhost and 127.0.0.1 on one port are the same dev server.
  const loop = (o: string) =>
    o.replace('://127.0.0.1:', '://localhost:').replace('://[::1]:', '://localhost:');
  return loop(oa) === loop(ob);
}

/**
 * Which Browser tab an editor link loads in: a tab already on that server
 * (a restarted dev server reopens where it was), the active tab when it is
 * empty, or a new tab so the page the person has open stays.
 */
export function browserTabForLink(
  tabs: ReadonlyArray<{ id: number; url: string }>,
  activeId: number | null,
  url: string,
): { reuse: number } | { newTab: boolean } {
  const onServer = tabs.find((t) => sameServer(t.url, url));
  if (onServer) return { reuse: onServer.id };
  const active = tabs.find((t) => t.id === activeId);
  const empty = !active || !active.url || active.url === 'about:blank';
  return { newTab: !empty };
}

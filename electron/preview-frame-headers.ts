/**
 * A desktop-run session's preview pane frames the app straight from
 * `http://localhost:<port>`, without the Hub proxy that makes cloud previews
 * embeddable. Apps that forbid framing (Django's default `X-Frame-Options:
 * DENY`, `frame-ancestors 'none'`) then render as a blank frame. This drops
 * those two headers, only for a loopback document framed inside a Hub page,
 * the same thing the Hub proxy does for its previews.
 */

export type ResponseHeaders = Record<string, string[] | string>;

export interface FrameHeadersRequest {
  url: string;
  resourceType: string;
  /** URL of the top-level page that contains the frame. */
  topUrl: string | null | undefined;
  responseHeaders?: ResponseHeaders;
}

function isLoopbackHttpUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname;
    return (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '[::1]' ||
      /^127(\.\d{1,3}){3}$/.test(host)
    );
  } catch {
    return false;
  }
}

// One header value may carry several policies separated by commas, each
// enforced on its own; keep them apart so no other directive moves or drops.
function withoutFrameAncestors(header: string): string {
  return header
    .split(',')
    .map((policy) =>
      policy
        .split(';')
        .map((d) => d.trim())
        .filter((d) => d && !/^frame-ancestors\b/i.test(d))
        .join('; '),
    )
    .filter(Boolean)
    .join(', ');
}

/**
 * The response headers to use, or null to leave the response untouched.
 * `isHubPage` says whether a top-level URL is one of the app's Hub pages.
 */
export function embeddablePreviewHeaders(
  req: FrameHeadersRequest,
  isHubPage: (url: string) => boolean,
): ResponseHeaders | null {
  if (req.resourceType !== 'subFrame' || !req.responseHeaders) return null;
  if (!isLoopbackHttpUrl(req.url)) return null;
  if (!req.topUrl || !isHubPage(req.topUrl)) return null;

  let changed = false;
  const out: ResponseHeaders = {};
  for (const [name, value] of Object.entries(req.responseHeaders)) {
    const lower = name.toLowerCase();
    if (lower === 'x-frame-options') {
      changed = true;
      continue;
    }
    if (lower === 'content-security-policy') {
      const values = (Array.isArray(value) ? value : [value])
        .map((v) => withoutFrameAncestors(String(v)))
        .filter(Boolean);
      const before = Array.isArray(value) ? value : [value];
      if (values.length !== before.length || values.some((v, i) => v !== before[i])) {
        changed = true;
      }
      if (values.length > 0) out[name] = values;
      continue;
    }
    out[name] = value;
  }
  return changed ? out : null;
}

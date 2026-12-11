/**
 * How this Hub routes proxied previews, read once from `/api/config`: the
 * subdomain base it publishes previews under, and whether it is served over
 * plain http. The preview pane reads the same fields for its iframe; the Code
 * view's Browser tab reads them here to open the same address.
 */
import { getApiBase, getAuthHeaders } from './connection';

export interface PreviewRouting {
  subdomainBase: string | null;
  insecure: boolean;
}

export const DEFAULT_PREVIEW_ROUTING: PreviewRouting = { subdomainBase: null, insecure: false };

/** The routing fields of a `/api/config` body; anything malformed reads as the default. */
export function parsePreviewRouting(cfg: unknown): PreviewRouting {
  const body = cfg && typeof cfg === 'object' ? (cfg as Record<string, unknown>) : {};
  const subdomainBase =
    typeof body.previewSubdomainBase === 'string' && body.previewSubdomainBase
      ? body.previewSubdomainBase
      : null;
  let insecure = false;
  if (typeof body.publicUrl === 'string' && body.publicUrl.trim()) {
    try {
      insecure = new URL(body.publicUrl).protocol === 'http:';
    } catch {
      insecure = false;
    }
  }
  return { subdomainBase, insecure };
}

let cached: Promise<PreviewRouting> | null = null;

/**
 * The Hub's preview routing, fetched once per page load and shared by every
 * caller. A failed fetch answers the default and is retried on the next call.
 */
export function fetchPreviewRouting(fetchFn: typeof fetch = fetch): Promise<PreviewRouting> {
  if (cached) return cached;
  const run = (async () => {
    try {
      const r = await fetchFn(`${getApiBase()}/config`, { headers: getAuthHeaders() });
      if (!r.ok) throw new Error(`config ${r.status}`);
      return parsePreviewRouting(await r.json());
    } catch {
      cached = null;
      return DEFAULT_PREVIEW_ROUTING;
    }
  })();
  cached = run;
  return run;
}

/** Forget the cached routing (tests). */
export function resetPreviewRoutingCache() {
  cached = null;
}

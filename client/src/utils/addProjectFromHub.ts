import type { RemoteHubWire } from './api';

/** Hub base URL as typed, for comparing with saved sign-ins: origin plus path, no trailing slash. */
export function normalizeHubUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

/**
 * Whether two Hub URLs name the same server. The URL parser already lowercases
 * the scheme and host; the path keeps its case, since /Team and /team can be
 * different Hubs.
 */
export function sameHubUrl(a: string, b: string): boolean {
  const na = normalizeHubUrl(a);
  return na !== null && na === normalizeHubUrl(b);
}

/** The saved sign-in for the Hub at `url`, if this app has one. */
export function findSavedSignIn(hubs: RemoteHubWire[], url: string): RemoteHubWire | null {
  const want = normalizeHubUrl(url);
  if (!want) return null;
  return hubs.find((h) => sameHubUrl(h.url, want)) ?? null;
}

/** A saved sign-in can be used as is unless the Hub rejected its key. */
export function isUsableSignIn(hub: RemoteHubWire | null): hub is RemoteHubWire {
  return !!hub && hub.status !== 'signed_out';
}

export function signedInAs(hub: RemoteHubWire): string {
  return hub.user?.email || hub.user?.username || 'your account';
}

interface LinkedProjectLike {
  id: string;
  name?: string;
  remoteLink?: { hubId?: string; hubUrl?: string; projectId?: string } | null;
}

export interface HubProjectChoice {
  id: string;
  name: string;
  /** The local project that already holds this Hub project, if it was added before. */
  localProjectId: string | null;
}

/** The Hub's projects, each marked with the local project it was already added as. */
export function markAddedProjects(
  remote: Array<{ id: string; name: string }>,
  local: LinkedProjectLike[],
  hub: Pick<RemoteHubWire, 'id' | 'url'>,
): HubProjectChoice[] {
  const onHub = local.filter((p) => {
    const link = p.remoteLink;
    if (!link?.projectId) return false;
    if (link.hubId && link.hubId === hub.id) return true;
    return !!link.hubUrl && sameHubUrl(link.hubUrl, hub.url);
  });
  return remote.map((r) => ({
    id: r.id,
    name: r.name,
    localProjectId: onHub.find((p) => p.remoteLink?.projectId === r.id)?.id ?? null,
  }));
}

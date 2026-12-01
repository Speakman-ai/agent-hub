/**
 * Wiki context for sessions of a local project linked to a remote Hub: the
 * prompt's page listing and wiki retrieval read the remote project's wiki.
 *
 * The listing is built into a synchronous prompt, so it is cached with a short
 * TTL and refreshed before each turn. When the remote cannot be reached the
 * section is replaced by a one-line note instead of failing the turn.
 */
import { formatWikiContext } from './wiki.js';
import {
  linkedRemoteFetch,
  linkedRemoteFor,
  RemoteBoardError,
  remoteHost,
} from './remote-board-link.js';
import type { SearchResultRow } from './wiki-embeddings.js';
import type { Project, ProjectRemoteLink } from './types.js';

export const REMOTE_WIKI_LISTING_TTL_MS = 60_000;
const REMOTE_WIKI_FAILURE_TTL_MS = 15_000;
const REMOTE_WIKI_LISTING_TIMEOUT_MS = 5_000;
const REMOTE_WIKI_SEARCH_TIMEOUT_MS = 10_000;

type ListingEntry = { at: number; hubUrl: string; remoteProjectId: string; text: string };

const listingCache = new Map<string, ListingEntry>();
const inflight = new Map<string, Promise<void>>();
let resolveProject: (projectId: string) => Project | null = () => null;

/** Wired by `project-model.ts` so this module does not load the project store. */
export function configureRemoteWikiProjectResolver(
  fn: (projectId: string) => Project | null,
): void {
  resolveProject = fn;
}

/** Test seam. */
export function clearRemoteWikiCache(): void {
  listingCache.clear();
  inflight.clear();
}

export function linkedRemoteForProjectId(projectId: string): ProjectRemoteLink | null {
  try {
    return linkedRemoteFor(resolveProject(projectId));
  } catch {
    return null;
  }
}

export function remoteWikiUnreachableNote(hubUrl: string): string {
  return `## Project Wiki\nThe remote Hub (${remoteHost(hubUrl)}) that holds this project's wiki could not be reached, so the page list is left out this turn.`;
}

function fresh(entry: ListingEntry | undefined, link: ProjectRemoteLink, now: number): boolean {
  if (!entry || entry.hubUrl !== link.hubUrl || entry.remoteProjectId !== link.projectId) {
    return false;
  }
  const ttl = entry.text.startsWith('## Project Wiki\nThe remote Hub')
    ? REMOTE_WIKI_FAILURE_TTL_MS
    : REMOTE_WIKI_LISTING_TTL_MS;
  return now - entry.at < ttl;
}

/** Fetch the remote page listing into the cache unless a fresh copy is there. */
export async function refreshRemoteWikiContext(
  project: Project | null | undefined,
  now: () => number = Date.now,
): Promise<void> {
  const link = linkedRemoteFor(project);
  if (!project || !link) return;
  if (fresh(listingCache.get(project.id), link, now())) return;
  const running = inflight.get(project.id);
  if (running) return running;
  const run = (async () => {
    let text: string;
    try {
      const res = await linkedRemoteFetch(
        link,
        `/api/projects/${encodeURIComponent(link.projectId)}/wiki`,
        { headers: { Accept: 'application/json' } },
        REMOTE_WIKI_LISTING_TIMEOUT_MS,
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const pages = (await res.json()) as unknown;
      text = formatWikiContext(Array.isArray(pages) ? pages : []);
    } catch {
      text = remoteWikiUnreachableNote(link.hubUrl);
    }
    listingCache.set(project.id, {
      at: now(),
      hubUrl: link.hubUrl,
      remoteProjectId: link.projectId,
      text,
    });
  })().finally(() => inflight.delete(project.id));
  inflight.set(project.id, run);
  return run;
}

/**
 * The prompt's wiki section for a linked project, or null when the project is
 * not linked (the caller then reads the local wiki). A missing or stale cache
 * starts a refresh and returns what it has; nothing yet means no section.
 */
export function remoteWikiContextFor(projectId: string): string | null {
  const project = (() => {
    try {
      return resolveProject(projectId);
    } catch {
      return null;
    }
  })();
  const link = linkedRemoteFor(project);
  if (!project || !link) return null;
  const entry = listingCache.get(projectId);
  if (!fresh(entry, link, Date.now())) void refreshRemoteWikiContext(project).catch(() => {});
  if (!entry || entry.hubUrl !== link.hubUrl || entry.remoteProjectId !== link.projectId) return '';
  return entry.text;
}

/**
 * Hybrid search on the remote project's wiki. Throws `RemoteBoardError` when
 * the remote is unreachable or the key was rejected.
 */
export async function searchRemoteWiki(
  link: Pick<ProjectRemoteLink, 'hubUrl' | 'projectId'>,
  query: string,
  limit: number,
): Promise<SearchResultRow[]> {
  const qs = new URLSearchParams({ q: query, mode: 'hybrid', limit: String(limit) });
  const res = await linkedRemoteFetch(
    link,
    `/api/projects/${encodeURIComponent(link.projectId)}/wiki/search?${qs.toString()}`,
    { headers: { Accept: 'application/json' } },
    REMOTE_WIKI_SEARCH_TIMEOUT_MS,
  );
  if (!res.ok) throw new Error(`Remote wiki search answered HTTP ${res.status}`);
  const body = (await res.json().catch(() => null)) as { results?: unknown } | null;
  return Array.isArray(body?.results) ? (body.results as SearchResultRow[]) : [];
}

export { RemoteBoardError };

/**
 * Session transcript paging shared by the web client and the mobile app: the
 * page size, whether older pages remain, and merging pages into the loaded
 * window without duplicating rows. The server side is
 * server/session-messages-pagination.ts.
 */

/** Messages fetched per page (initial load + each older page). */
export const MESSAGES_PAGE_SIZE = 40;

/**
 * A full page implies older messages still exist above the loaded window; a
 * short page means we've reached the start of the transcript.
 */
export function inferHasMore(pageLength: any, pageSize: any = MESSAGES_PAGE_SIZE) {
  return pageLength >= pageSize;
}

/**
 * Prepend an older page to the loaded messages, dropping any ids already
 * present (the keyset boundary can overlap, and live WS appends/dedup must not
 * be undone). Returns the next array plus how many genuinely-new rows were
 * added — `addedCount === 0` means there's nothing to render or anchor.
 */
export function prependOlderMessages(prev: any, older: any) {
  const have = new Set(prev.map((m: any) => m.id));
  const fresh = (Array.isArray(older) ? older : []).filter((m: any) => m && !have.has(m.id));
  if (fresh.length === 0) return { messages: prev, addedCount: 0 };
  return { messages: [...fresh, ...prev], addedCount: fresh.length };
}

/**
 * Merge a freshly-fetched newest page back into the currently loaded window.
 * Used after a WebSocket reconnect to recover persisted messages that were
 * inserted while the socket was down. The incoming page is oldest-first and
 * represents the transcript tail, so anchor on any overlap with the existing
 * window and replace that tail with the authoritative page while preserving
 * local-only rows after it (queued/interrupted affordances).
 */
export function mergeNewestMessages(prev: any, newest: any) {
  const page = (Array.isArray(newest) ? newest : []).filter((m: any) => m?.id);
  if (page.length === 0) return { messages: prev, addedCount: 0 };

  const have = new Set(prev.map((m: any) => m.id));
  const fresh = page.filter((m: any) => !have.has(m.id));
  const incomingIds = new Set(page.map((m: any) => m.id));
  if (fresh.length === 0) {
    const loaded = prev.filter((m: any) => incomingIds.has(m.id));
    // Queue promotion can change order without inserting a new message.
    if (loaded.every((m: any, index: number) => m.id === page[index]?.id)) {
      return { messages: prev, addedCount: 0 };
    }
  }
  const overlapIndex = prev.findIndex((m: any) => incomingIds.has(m.id));
  if (overlapIndex === -1) {
    return { messages: [...prev, ...page], addedCount: fresh.length };
  }

  const before = prev.slice(0, overlapIndex);
  const localAfter = prev.slice(overlapIndex).filter((m: any) => !incomingIds.has(m.id));
  return { messages: [...before, ...page, ...localAfter], addedCount: fresh.length };
}

/**
 * The page the human is looking at in a session's preview pane.
 *
 * The preview pane reports its iframe's route (`PUT
 * /api/sessions/:id/preview/viewing`) as the human browses. Two consumers:
 *
 * - each chat turn leads with a note naming the page, so "change the search
 *   bar on this page" needs no URL from the human;
 * - the `preview` tool's drive browser follows the human to that page before
 *   its next op, so the agent's screenshot shows what the human sees.
 *
 * In memory on purpose: it describes a live browser tab, and a Hub restart
 * reloads the pane, which reports again.
 */

export const PREVIEW_ROUTE_MAX_LENGTH = 2048;
export const PREVIEW_TITLE_MAX_LENGTH = 200;
/**
 * How long a pane's report stays valid without being renewed. Open panes
 * renew every {@link PREVIEW_VIEWING_RENEW_MS}, so a page left open stays
 * known however long the human sits on it, and a pane that vanished without
 * clearing (closed tab, lost network) stops counting soon after.
 */
export const PREVIEW_VIEWING_MAX_AGE_MS = 15 * 60 * 1000;
export const PREVIEW_VIEWING_RENEW_MS = 5 * 60 * 1000;
const VIEWER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** Viewer id for a client that sends no ordering (always applied in arrival order). */
const UNORDERED_VIEWER = '_unordered';

export interface PreviewViewing {
  route: string;
  title: string | null;
  /** When this page was reported (renewals do not move it). */
  at: number;
  /** Bumped each time the human's page changes, including back to an earlier one. */
  revision: number;
}

/** One pane's latest report. A cleared pane keeps its entry so a late report cannot revive it. */
interface ViewerReport {
  seq: number;
  route: string | null;
  title: string | null;
  changedAt: number;
  seenAt: number;
}

interface SessionViewing {
  viewers: Map<string, ViewerReport>;
  route: string | null;
  revision: number;
  unorderedSeq: number;
}

const sessions = new Map<string, SessionViewing>();
/** Revision of the human's page the drive browser last followed, per chat session. */
const followed = new Map<string, number>();
let nextRevision = 1;

function isControlChar(c: string): boolean {
  const code = c.charCodeAt(0);
  return code < 0x20 || code === 0x7f;
}

/**
 * A route as reported by a client: a path within the preview app. Returns
 * null for anything else (full URLs, control characters, oversize).
 */
export function normalizePreviewRoute(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const route = raw.trim();
  if (!route.startsWith('/') || route.startsWith('//')) return null;
  if (route.length > PREVIEW_ROUTE_MAX_LENGTH) return null;
  if ([...route].some(isControlChar)) return null;
  return route;
}

function normalizeTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const title = [...raw]
    .map((c) => (isControlChar(c) ? ' ' : c))
    .join('')
    .trim();
  if (!title) return null;
  return title.slice(0, PREVIEW_TITLE_MAX_LENGTH);
}

export interface PreviewViewingReport {
  /** Path within the preview app, or null when the pane closed. */
  route: string | null;
  title?: unknown;
  /** Stable per pane instance; reports from different panes never overwrite each other's order. */
  viewerId?: unknown;
  /** Increases with every report a pane sends; a lower one than already seen is stale. */
  seq?: unknown;
}

export function normalizeViewerId(raw: unknown): string | null {
  return typeof raw === 'string' && VIEWER_ID_RE.test(raw) ? raw : null;
}

function prune(state: SessionViewing, now: number): void {
  for (const [id, v] of state.viewers) {
    if (now - v.seenAt > PREVIEW_VIEWING_MAX_AGE_MS) state.viewers.delete(id);
  }
}

/** The page of the pane that changed page most recently, among live panes. */
function current(state: SessionViewing): ViewerReport | null {
  let best: ViewerReport | null = null;
  for (const v of state.viewers.values()) {
    if (v.route !== null && (!best || v.changedAt >= best.changedAt)) best = v;
  }
  return best;
}

function settle(sessionId: string, state: SessionViewing, now: number): ViewerReport | null {
  prune(state, now);
  const best = current(state);
  const route = best?.route ?? null;
  if (route !== state.route) {
    state.route = route;
    if (route !== null) state.revision = nextRevision++;
  }
  if (state.viewers.size === 0) sessions.delete(sessionId);
  return best;
}

/**
 * Apply one pane report. Reports are ordered per pane by `seq`, not by arrival:
 * a request that lands late (a route sent before the pane's clear, a retry
 * overtaken by a newer page) is ignored. Returns false for such a stale report.
 */
export function reportPreviewViewing(
  sessionId: string,
  report: PreviewViewingReport,
  now: number = Date.now(),
): boolean {
  let state = sessions.get(sessionId);
  if (!state) {
    state = { viewers: new Map(), route: null, revision: 0, unorderedSeq: 0 };
    sessions.set(sessionId, state);
  }
  const viewerId = normalizeViewerId(report.viewerId) ?? UNORDERED_VIEWER;
  const seq =
    viewerId === UNORDERED_VIEWER
      ? ++state.unorderedSeq
      : typeof report.seq === 'number' && Number.isSafeInteger(report.seq) && report.seq >= 0
        ? report.seq
        : null;
  const prev = state.viewers.get(viewerId);
  if (seq === null || (prev && seq <= prev.seq)) {
    settle(sessionId, state, now);
    return false;
  }
  const title = report.route === null ? null : normalizeTitle(report.title);
  const changed = !prev || prev.route !== report.route || prev.title !== title;
  state.viewers.set(viewerId, {
    seq,
    route: report.route,
    title,
    changedAt: changed ? now : prev.changedAt,
    seenAt: now,
  });
  settle(sessionId, state, now);
  return true;
}

/** Report from a client without ordering; for callers that hold no pane identity. */
export function recordPreviewViewing(
  sessionId: string,
  route: string,
  title?: unknown,
  now: number = Date.now(),
): void {
  reportPreviewViewing(sessionId, { route, title }, now);
}

export function clearPreviewViewing(sessionId: string): void {
  sessions.delete(sessionId);
}

export function getPreviewViewing(
  sessionId: string,
  now: number = Date.now(),
): PreviewViewing | null {
  const state = sessions.get(sessionId);
  if (!state) return null;
  const best = settle(sessionId, state, now);
  if (!best || best.route === null) return null;
  return { route: best.route, title: best.title, at: best.changedAt, revision: state.revision };
}

export interface PreviewFollow {
  route: string;
  revision: number;
}

/**
 * The page the drive browser should move to before its next op, or null
 * when it should stay put. It follows only a page the human moved to since
 * the last acknowledged follow, so the agent's own `navigate` is not undone
 * on every op while the human sits on one page. Nothing is recorded here:
 * the caller acknowledges with {@link ackPreviewFollow} once the browser is
 * on that page, so a failed navigation is retried on the next op.
 */
export function peekPreviewRouteToFollow(
  chatSessionId: string,
  ownerSessionId: string = chatSessionId,
  now: number = Date.now(),
): PreviewFollow | null {
  const v = getPreviewViewing(ownerSessionId, now);
  if (!v) return null;
  if (followed.get(chatSessionId) === v.revision) return null;
  return { route: v.route, revision: v.revision };
}

/** Mark a follow as done: the browser is on it, or the agent chose another page. */
export function ackPreviewFollow(chatSessionId: string, follow: PreviewFollow | null): void {
  if (follow) followed.set(chatSessionId, follow.revision);
}

/** One line for the start of a turn, or null when the pane reported nothing. */
export function previewViewingNotice(sessionId: string, now: number = Date.now()): string | null {
  const v = getPreviewViewing(sessionId, now);
  if (!v) return null;
  const title = v.title ? ` (page title "${v.title.replace(/"/g, "'")}")` : '';
  return (
    `[Preview] The human has this session's preview open on \`${v.route.replace(/`/g, '%60')}\`${title}. ` +
    'When they say "this page" or "here", they mean that route. The `preview` tool\'s ' +
    'browser goes to it before its next action, so a `screenshot` shows the same page.'
  );
}

export function __resetPreviewViewingForTests(): void {
  sessions.clear();
  followed.clear();
  nextRevision = 1;
}

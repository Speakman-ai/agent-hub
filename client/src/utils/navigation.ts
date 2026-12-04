import {
  DEFAULT_HUB_PANE,
  hubPaneFromLegacyView,
  isSummariesPaneAlias,
  parseHubPane,
  type HubWorkspacePane,
} from '@shared/utils/hub';
import {
  DEFAULT_PANEL_TAB,
  PANEL_TABS,
  buildPanelPath,
  parsePanelLog,
  parsePanelTab,
  type PanelLogTarget,
  type PanelTab,
} from '@shared/utils/panelRoute';

/**
 * Top-level navigation helpers for the web client.
 *
 * App still owns navigation as `currentView` state, but the active view is
 * mirrored into `location.hash` so refresh and browser back/forward keep the
 * user on the same surface without requiring server catch-all routes.
 */

export const DEFAULT_VIEW = 'hub';

const PROJECT_SCOPED_VIEWS = new Set([
  'wiki',
  'notes',
  'reviewer',
  'pulls',
  'support',
  'deployments',
  'replays',
  'security',
]);

const REMOVED_GLOBAL_VIEWS = new Set(['sheets', 'drive', 'autopilot', 'threads']);

export type NavigationState = {
  view: string;
  projectId?: string | null;
  prNumber?: number | string | null;
  designId?: string | null;
  /** Support view only: deep-link a specific ticket to focus on open. */
  ticketId?: string | null;
  /** Kanban board only: deep-link a specific card to open on load. */
  cardId?: string | null;
  /** Wiki only: a page to open (`page=` in the hash, or a trailing path segment). */
  wikiSlug?: string | null;
  /** Hub workspace pane when `view` is `hub`. */
  hubPane?: HubWorkspacePane | null;
  /**
   * Hub Chat pane only: a channel (and message) a link asked to open. Read
   * once on navigation and never written back to the hash.
   */
  chatChannelId?: string | null;
  chatMessageId?: string | null;
  /**
   * Hub Chat pane only: open the caller's Summaries channel. Set by links to
   * the removed Daily Summary pane; never written back to the hash.
   */
  openSummaries?: boolean;
  /** Organizations view only: the selected organization and the Server it belongs to. */
  organizationId?: string | null;
  serverId?: string | null;
  /**
   * Chat view only: a session to open, with its agent. Set by the desktop app
   * when it opens a local session window. Read once and never written back.
   */
  sessionId?: string | null;
  agentId?: string | null;
  /**
   * With `sessionId`: a Finalize run of that session to scroll to and
   * highlight (`run=` in the hash). Read once and never written back.
   */
  finalizeRunId?: string | null;
  /** Messaging shell. Present only when the simple chat view is the location. */
  shell?: 'simple' | null;
  /** Set when the location is the compact Hub panel route. */
  panel?: PanelRoute | null;
};

function cleanSegment(value: any) {
  const s = typeof value === 'string' ? value.trim() : '';
  return s || null;
}

function parsePositiveInt(value: any) {
  const n = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function splitHash(hash: any) {
  const raw = typeof hash === 'string' ? hash.trim() : '';
  const withoutHash = raw.startsWith('#') ? raw.slice(1) : raw;
  const withoutSlash = withoutHash.startsWith('/') ? withoutHash.slice(1) : withoutHash;
  if (!withoutSlash) return { path: '', params: new URLSearchParams() };
  const [path, query = ''] = withoutSlash.split('?');
  return { path, params: new URLSearchParams(query) };
}

export function parseNavigationHash(hash?: any): NavigationState | null {
  const { path, params } = splitHash(hash);
  if (!path) return null;

  const segments = path
    .split('/')
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return '';
      }
    })
    .filter(Boolean);
  if (segments.length === 0) return null;

  let view = segments[0];
  let projectId: string | null = null;
  let hubPane: HubWorkspacePane | null = null;
  let openSummaries = false;

  if (view === 'view' && segments[1]) {
    view = segments[1];
  } else if (view === 'hub' && isSummariesPaneAlias(segments[1])) {
    hubPane = 'chat';
    openSummaries = true;
  } else if (view === 'hub') {
    hubPane = parseHubPane(segments[1] || DEFAULT_HUB_PANE);
    view = 'hub';
  } else if (PROJECT_SCOPED_VIEWS.has(view) && segments[1]) {
    projectId = segments[1];
  }

  const legacyPane = hubPaneFromLegacyView(view);
  if (legacyPane) {
    hubPane = legacyPane;
    view = 'hub';
    projectId = null;
  }

  if (REMOVED_GLOBAL_VIEWS.has(view)) {
    view = DEFAULT_VIEW;
    projectId = null;
    hubPane = DEFAULT_HUB_PANE;
  }

  const explicitProject = cleanSegment(params.get('project'));
  if (explicitProject) projectId = explicitProject;

  const chatChannelId =
    view === 'hub' && hubPane === 'chat' ? cleanSegment(params.get('channel')) : null;
  const organizationId = view === 'organizations' ? cleanSegment(params.get('organization')) : null;
  const shell = params.get('shell') === 'simple' ? ('simple' as const) : null;
  const sessionId = view === 'chat' ? cleanSegment(params.get('session')) : null;
  const agentId = sessionId ? cleanSegment(params.get('agent')) : null;
  const finalizeRunId = sessionId && agentId ? cleanSegment(params.get('run')) : null;
  const cardId = view.startsWith('kanban:') ? cleanSegment(params.get('card')) : null;
  const wikiSlug = view === 'wiki' ? cleanSegment(params.get('page')) : null;

  return {
    view: view || DEFAULT_VIEW,
    projectId,
    prNumber: parsePositiveInt(params.get('pr')),
    designId: cleanSegment(params.get('design')),
    ticketId: cleanSegment(params.get('ticket')),
    hubPane: view === 'hub' ? hubPane || DEFAULT_HUB_PANE : null,
    ...(chatChannelId ? { chatChannelId, chatMessageId: cleanSegment(params.get('message')) } : {}),
    ...(openSummaries && !chatChannelId ? { openSummaries: true } : {}),
    ...(organizationId ? { organizationId, serverId: cleanSegment(params.get('server')) } : {}),
    ...(shell ? { shell } : {}),
    ...(sessionId && agentId ? { sessionId, agentId } : {}),
    ...(finalizeRunId ? { finalizeRunId } : {}),
    ...(cardId ? { cardId } : {}),
    ...(wikiSlug ? { wikiSlug } : {}),
  };
}

/**
 * Point the stored chat selection at a deep-linked session, so the normal
 * restore on load lands on it. Returns true when the route named one.
 */
export function seedSessionDeepLink(
  route: NavigationState | null | undefined,
  storage: Pick<Storage, 'setItem'> | null = typeof localStorage === 'undefined'
    ? null
    : localStorage,
): boolean {
  if (!route?.sessionId || !route.agentId) return false;
  try {
    storage?.setItem('activeAgentId', route.agentId);
    storage?.setItem(`activeSessionId:${route.agentId}`, route.sessionId);
  } catch {
    /* storage disabled: the route still selects the chat view */
  }
  return true;
}

/** Drops a one-shot session deep link from the address bar once applied. */
export function consumeSessionDeepLink(): void {
  if (typeof window === 'undefined' || !window.history) return;
  const route = parseNavigationHash(window.location.hash);
  if (!route?.sessionId) return;
  window.history.replaceState(
    window.history.state,
    '',
    `${window.location.pathname}${window.location.search}${buildNavigationHash(route)}`,
  );
}

/**
 * Drops the one-shot Hub Chat focus parameters from the address bar once
 * they have been applied. Replacing (not pushing) keeps Back from landing on
 * the link again, and a refresh from reopening a message the user moved on from.
 */
export function consumeChatFocusRoute(): void {
  if (typeof window === 'undefined' || !window.history) return;
  const route = parseNavigationHash(window.location.hash);
  if (!route?.chatChannelId && !route?.openSummaries) return;
  const hash = buildNavigationHash(route);
  window.history.replaceState(
    window.history.state,
    '',
    `${window.location.pathname}${window.location.search}${hash}`,
  );
}

export function buildNavigationHash(state: NavigationState) {
  const view =
    typeof state?.view === 'string' && state.view.trim() !== '' ? state.view.trim() : DEFAULT_VIEW;
  const params = new URLSearchParams();

  const projectId = cleanSegment(state?.projectId);
  let path = '';
  if (view === 'hub') {
    const pane = parseHubPane(state?.hubPane);
    path = pane === DEFAULT_HUB_PANE ? '' : `/hub/${encodeURIComponent(pane)}`;
  } else if (PROJECT_SCOPED_VIEWS.has(view) && projectId) {
    path = `/${encodeURIComponent(view)}/${encodeURIComponent(projectId)}`;
  } else if (view !== DEFAULT_VIEW) {
    path = `/${encodeURIComponent(view)}`;
  }

  const prNumber = parsePositiveInt(state?.prNumber);
  if (view === 'pulls' && prNumber) params.set('pr', String(prNumber));
  const designId = cleanSegment(state?.designId);
  if (view === 'design' && designId) params.set('design', designId);
  const ticketId = cleanSegment(state?.ticketId);
  if (view === 'support' && ticketId) params.set('ticket', ticketId);
  const wikiSlug = cleanSegment(state?.wikiSlug);
  if (view === 'wiki' && wikiSlug) params.set('page', wikiSlug);
  const organizationId = cleanSegment(state?.organizationId);
  if (view === 'organizations' && organizationId) {
    params.set('organization', organizationId);
    const serverId = cleanSegment(state?.serverId);
    if (serverId) params.set('server', serverId);
  }
  if (state?.shell === 'simple') params.set('shell', 'simple');

  const query = params.toString();
  if (!path && !query) return '';
  return `#${path || `/${encodeURIComponent(view)}`}${query ? `?${query}` : ''}`;
}

/**
 * Parse a *path*-shaped deep link: `/projects/<projectId>/<view>[/<prNumber>]`.
 *
 * The app routes on the hash, but people share and bookmark path URLs (the
 * shape GitHub uses), and the server's SPA catch-all happily serves them. So a
 * pasted `/projects/acme/pulls/306` has to resolve to the same place as
 * `#/pulls/acme?pr=306` instead of silently dumping the user on the dashboard.
 *
 * `basePath` is whatever precedes `/projects` (a deployment path prefix, if
 * any) so the caller can rewrite the URL to the canonical hash form without
 * losing the prefix.
 *
 * `search` is the URL query string (`?card=<id>`), needed because the board's
 * "Copy link" builds `/projects/<id>/board?card=<cardId>` and the card id
 * lives in the query, not the path.
 */
export function parseNavigationPath(
  pathname?: any,
  search?: any,
): { state: NavigationState; basePath: string } | null {
  const raw = typeof pathname === 'string' ? pathname.trim() : '';
  if (!raw) return null;
  const parts = raw.split('/');
  // Last occurrence: a prefix could itself be named "projects".
  const anchor = parts.lastIndexOf('projects');
  if (anchor === -1) return null;

  const segments = parts
    .slice(anchor + 1)
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return '';
      }
    })
    .filter(Boolean);
  const [projectId, view, extra] = segments;
  if (!projectId || !view) return null;

  const basePath = parts.slice(0, anchor).join('/');

  // The board deep link (`/projects/<id>/board?card=<cardId>`) maps to the
  // internal composite `kanban:<projectId>` view, with the card id pulled from
  // the query so the board opens that card on load instead of dropping the user
  // on the home view.
  if (view === 'board') {
    const params = new URLSearchParams(typeof search === 'string' ? search : '');
    return {
      state: {
        view: `kanban:${projectId}`,
        projectId,
        cardId: cleanSegment(params.get('card')),
      },
      basePath,
    };
  }

  if (!PROJECT_SCOPED_VIEWS.has(view)) return null;

  const ticketId =
    view === 'support'
      ? cleanSegment(new URLSearchParams(typeof search === 'string' ? search : '').get('ticket'))
      : null;
  const wikiSlug = view === 'wiki' ? cleanSegment(extra) : null;
  return {
    state: {
      view,
      projectId,
      prNumber: view === 'pulls' ? parsePositiveInt(extra) : null,
      ...(ticketId ? { ticketId } : {}),
      ...(wikiSlug ? { wikiSlug } : {}),
    },
    basePath,
  };
}

export function readNavigationStateFromLocation(locationLike?: any): NavigationState | null {
  const loc =
    locationLike ??
    (typeof window !== 'undefined' && window.location ? window.location : undefined);
  if (!loc) return null;
  const fromHash = parseNavigationHash(loc.hash);
  const fromPath = parseNavigationPath(loc.pathname, loc.search)?.state ?? null;
  if (!fromHash) return fromPath;
  // The hash is canonical, but a path deep-link can still supply a PR number
  // the hash lacks — that is exactly the `/projects/x/pulls/306#/pulls/x` URL
  // older builds produced when they appended a hash to a pasted path link.
  if (
    fromPath &&
    !fromHash.prNumber &&
    fromPath.prNumber &&
    fromHash.view === fromPath.view &&
    fromHash.projectId === fromPath.projectId
  ) {
    return { ...fromHash, prNumber: fromPath.prNumber };
  }
  return fromHash;
}

/**
 * Resolve the initial top-level view at mount time.
 *
 * @param {string} [requested] an explicit view to honor. Any non-empty string
 *   wins; otherwise we fall back to the URL hash, then the default home view.
 * @returns {string}
 */
export function getInitialView(requested?: any) {
  if (typeof requested === 'string' && requested.trim() !== '') {
    return requested;
  }
  const route = readNavigationStateFromLocation();
  if (route?.view) return route.view;
  return DEFAULT_VIEW;
}

export function getInitialNavigation(requested?: any): NavigationState {
  if (typeof requested === 'string' && requested.trim() !== '') {
    return { view: requested };
  }
  const panel =
    typeof window !== 'undefined' && window.location
      ? parsePanelPath(window.location.pathname, window.location.search)
      : null;
  if (panel) return panelNavigationState(panel);
  return readNavigationStateFromLocation() ?? { view: DEFAULT_VIEW, hubPane: DEFAULT_HUB_PANE };
}

/**
 * Navigation state for a panel route. The session is named so the normal
 * restore selects it; the Epic tab waits on the session's linked epic.
 */
export function panelNavigationState(panel: PanelRoute): NavigationState {
  return {
    view: panelViewForTab(panel.tab, panel.projectId, panel.epicId),
    projectId: panel.projectId,
    hubPane: null,
    sessionId: panel.sessionId,
    agentId: panel.agentId ?? null,
    ...(panel.cardId ? { cardId: panel.cardId } : {}),
    panel,
  };
}

/**
 * The compact Hub panel: one session's chat plus its project's board, epic
 * page and wiki, laid out to sit beside the desktop editor. It is a path
 * route (`/panel/<projectId>/session/<sessionId>/<tab>`) so the editor window
 * can load it directly, with an optional `?agent=` that skips the session
 * lookup.
 */
export { PANEL_TABS, DEFAULT_PANEL_TAB, parsePanelTab, buildPanelPath };
export type { PanelTab, PanelLogTarget };

export type PanelRoute = {
  projectId: string;
  sessionId: string;
  tab: PanelTab;
  agentId?: string | null;
  /** Board tab: the card the desktop editor asked the panel to open. */
  cardId?: string | null;
  /** Epic tab: the epic the desktop editor asked the panel to show. */
  epicId?: string | null;
  /** Chat tab: the Finalize step log the desktop editor asked the panel to open. */
  log?: PanelLogTarget | null;
  /** Whatever precedes `/panel` (a deployment path prefix, if any). */
  basePath: string;
};

/** The Epic tab before the session's linked epic is known, or when it has none. */
export const PANEL_NO_EPIC_VIEW = 'panel-epic';

export function parsePanelPath(pathname?: unknown, search?: unknown): PanelRoute | null {
  const raw = typeof pathname === 'string' ? pathname.trim() : '';
  if (!raw) return null;
  const parts = raw.split('/');
  const anchor = parts.lastIndexOf('panel');
  if (anchor === -1) return null;
  const segments = parts.slice(anchor + 1).map((part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return '';
    }
  });
  const [projectId, sessionKeyword, sessionId, tab] = segments;
  if (!cleanSegment(projectId) || sessionKeyword !== 'session' || !cleanSegment(sessionId)) {
    return null;
  }
  const params = new URLSearchParams(typeof search === 'string' ? search : '');
  const route: PanelRoute = {
    projectId: projectId.trim(),
    sessionId: sessionId.trim(),
    tab: parsePanelTab(tab || params.get('tab')),
    agentId: cleanSegment(params.get('agent')),
    basePath: parts.slice(0, anchor).join('/'),
  };
  const cardId = route.tab === 'board' ? cleanSegment(params.get('card')) : null;
  const epicId = route.tab === 'epic' ? cleanSegment(params.get('epic')) : null;
  if (cardId) route.cardId = cardId;
  if (epicId) route.epicId = epicId;
  const log = route.tab === 'chat' ? parsePanelLog(params) : null;
  if (log) route.log = log;
  return route;
}

/** The panel tab a top-level view belongs to, or null for a view outside the four tabs. */
export function panelTabForView(view: unknown): PanelTab | null {
  if (typeof view !== 'string') return null;
  if (view === 'chat') return 'chat';
  if (view.startsWith('kanban:')) return 'board';
  if (view.startsWith('epic:') || view.startsWith('epics:') || view === PANEL_NO_EPIC_VIEW) {
    return 'epic';
  }
  if (view === 'wiki') return 'wiki';
  return null;
}

/** The view a panel tab shows. The Epic tab needs the session's linked epic. */
export function panelViewForTab(tab: PanelTab, projectId: string, epicId?: string | null): string {
  if (tab === 'board') return `kanban:${projectId}`;
  if (tab === 'epic') return epicId ? `epic:${projectId}:${epicId}` : PANEL_NO_EPIC_VIEW;
  if (tab === 'wiki') return 'wiki';
  return 'chat';
}

export type PanelLinkTarget =
  | { tab: 'board'; projectId: string; cardId: string | null }
  | { tab: 'epic'; projectId: string; epicId: string | null }
  | { tab: 'wiki'; projectId: string; slug: string | null };

/**
 * A link clicked inside the panel that should switch a panel tab instead of
 * leaving it: a card, epic or wiki URL on this Hub. Anything else (another
 * origin, a PR, a session) returns null and keeps its normal behavior.
 */
export function resolvePanelLink(
  href: unknown,
  origin: string,
  panelProjectId: string,
): PanelLinkTarget | null {
  if (typeof href !== 'string' || !href.trim()) return null;
  let url: URL;
  try {
    url = new URL(href, origin);
  } catch {
    return null;
  }
  if (url.origin !== new URL(origin).origin) return null;

  const fromHash = parseNavigationHash(url.hash);
  const fromPath = parseNavigationPath(url.pathname, url.search);
  const state = fromHash ?? fromPath?.state ?? null;
  if (!state) return null;
  const view = state.view;

  if (view.startsWith('kanban:')) {
    return {
      tab: 'board',
      projectId: view.slice('kanban:'.length) || panelProjectId,
      cardId: cleanSegment(state.cardId ?? url.searchParams.get('card')),
    };
  }
  if (view.startsWith('epic:') || view.startsWith('epics:')) {
    const [, projectId, epicId] = view.split(':');
    return { tab: 'epic', projectId: projectId || panelProjectId, epicId: cleanSegment(epicId) };
  }
  if (view === 'wiki') {
    return {
      tab: 'wiki',
      projectId: state.projectId || panelProjectId,
      slug: cleanSegment(state.wikiSlug),
    };
  }
  return null;
}

/**
 * The compact Hub panel route, shared by the web client (which renders it)
 * and the desktop app (which loads it beside the Code mode editor):
 * `<basePath>/panel/<projectId>/session/<sessionId>/<tab>`, with the Chat tab
 * left out of the path, an optional `?agent=`, and an optional `?card=` (Board
 * tab) or `?epic=` (Epic tab) naming what the tab opens on.
 */
export const PANEL_TABS = ['chat', 'board', 'epic', 'wiki'] as const;
export type PanelTab = (typeof PANEL_TABS)[number];
export const DEFAULT_PANEL_TAB: PanelTab = 'chat';

export function parsePanelTab(value: unknown): PanelTab {
  return PANEL_TABS.includes(value as PanelTab) ? (value as PanelTab) : DEFAULT_PANEL_TAB;
}

function cleanSegment(value: unknown): string | null {
  const s = typeof value === 'string' ? value.trim() : '';
  return s || null;
}

export function buildPanelPath(route: {
  projectId: string;
  sessionId: string;
  tab: PanelTab;
  agentId?: string | null;
  /** Board tab only: the card to open. */
  cardId?: string | null;
  /** Epic tab only: the epic to show instead of the session's linked one. */
  epicId?: string | null;
  /** Whatever precedes `/panel` (a deployment path prefix, if any). */
  basePath?: string;
}): string {
  const base = (route.basePath ?? '').replace(/\/+$/, '');
  const tab = parsePanelTab(route.tab);
  const path = `${base}/panel/${encodeURIComponent(route.projectId)}/session/${encodeURIComponent(
    route.sessionId,
  )}${tab === DEFAULT_PANEL_TAB ? '' : `/${tab}`}`;
  const params = new URLSearchParams();
  const agentId = cleanSegment(route.agentId);
  if (agentId) params.set('agent', agentId);
  const cardId = tab === 'board' ? cleanSegment(route.cardId) : null;
  if (cardId) params.set('card', cardId);
  const epicId = tab === 'epic' ? cleanSegment(route.epicId) : null;
  if (epicId) params.set('epic', epicId);
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}

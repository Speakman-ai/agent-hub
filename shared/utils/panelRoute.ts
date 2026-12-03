/**
 * The compact Hub panel route, shared by the web client (which renders it)
 * and the desktop app (which loads it beside the Code mode editor):
 * `<basePath>/panel/<projectId>/session/<sessionId>/<tab>`, with the Chat tab
 * left out of the path and an optional `?agent=`.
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
  /** Whatever precedes `/panel` (a deployment path prefix, if any). */
  basePath?: string;
}): string {
  const base = (route.basePath ?? '').replace(/\/+$/, '');
  const tab = parsePanelTab(route.tab);
  const path = `${base}/panel/${encodeURIComponent(route.projectId)}/session/${encodeURIComponent(
    route.sessionId,
  )}${tab === DEFAULT_PANEL_TAB ? '' : `/${tab}`}`;
  const agentId = cleanSegment(route.agentId);
  return agentId ? `${path}?agent=${encodeURIComponent(agentId)}` : path;
}

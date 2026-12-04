/**
 * The compact Hub panel route, shared by the web client (which renders it)
 * and the desktop app (which loads it beside the Code mode editor):
 * `<basePath>/panel/<projectId>/session/<sessionId>/<tab>`, with the Chat tab
 * left out of the path, an optional `?agent=`, and an optional `?card=` (Board
 * tab) or `?epic=` (Epic tab) naming what the tab opens on. On the Chat tab,
 * `?log=<runId>:<stepIndex>` (with an optional `&logName=`) opens that
 * Finalize step's log over the chat.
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

/** A Finalize step log the Chat tab opens on. Step indexes start at 1. */
export interface PanelLogTarget {
  runId: string;
  stepIndex: number;
  /** What the log viewer is titled with (the job name); null for the step number. */
  name: string | null;
}

const LOG_RUN_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const LOG_NAME_MAX = 256;

function cleanLog(log: PanelLogTarget | null | undefined): PanelLogTarget | null {
  if (!log || !LOG_RUN_ID_RE.test(log.runId)) return null;
  if (!Number.isInteger(log.stepIndex) || log.stepIndex < 1) return null;
  const name = cleanSegment(log.name)?.slice(0, LOG_NAME_MAX) ?? null;
  return { runId: log.runId, stepIndex: log.stepIndex, name };
}

/** Reads `?log=<runId>:<stepIndex>&logName=` from a panel query string. */
export function parsePanelLog(params: URLSearchParams): PanelLogTarget | null {
  const raw = params.get('log');
  const match = raw ? /^([A-Za-z0-9_-]{1,128}):(\d{1,6})$/.exec(raw) : null;
  if (!match) return null;
  return cleanLog({ runId: match[1], stepIndex: Number(match[2]), name: params.get('logName') });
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
  /** Chat tab only: a Finalize step log to open over the chat. */
  log?: PanelLogTarget | null;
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
  const log = tab === 'chat' ? cleanLog(route.log) : null;
  if (log) {
    params.set('log', `${log.runId}:${log.stepIndex}`);
    if (log.name) params.set('logName', log.name);
  }
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}

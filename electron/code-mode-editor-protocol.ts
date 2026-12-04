/**
 * Messages between the bundled Agent Hub editor extension and Electron main.
 *
 * Main listens on 127.0.0.1 on a random port. Each Code mode window gets its
 * own random token; the port, token and session id reach the extension host
 * as settings in the window's own workspace file (code-mode-workspace.ts),
 * never through code-server's env, which every window on a folder shares.
 * Every request is a POST of one JSON message to
 * EDITOR_BRIDGE_PATH with `Authorization: Bearer <token>`.
 *
 * Main pushes to the extension over a server-sent events stream: the
 * extension GETs EDITOR_BRIDGE_EVENTS_PATH with the same token and keeps the
 * response open, reconnecting with backoff. Each `data:` line is one
 * EditorBridgeEvent as JSON.
 *
 * This file is bundled into the extension, so it imports nothing.
 */

/** Env vars the runtime passes to code-server. Only names with this prefix are accepted. */
export const EDITOR_BRIDGE_ENV_PREFIX = 'AGENT_HUB_CODE_MODE_';
/** Workspace settings that connect one window's extension host to main. */
export const EDITOR_BRIDGE_SETTINGS = {
  port: 'agentHub.bridge.port',
  token: 'agentHub.bridge.token',
  sessionId: 'agentHub.bridge.sessionId',
} as const;

export const EDITOR_BRIDGE_PATH = '/agent-hub/editor-bridge/v1';
export const EDITOR_BRIDGE_EVENTS_PATH = '/agent-hub/editor-bridge/v1/events';
export const EDITOR_BRIDGE_MAX_BODY_BYTES = 64 * 1024;
/**
 * Files above this size get a notice instead of a diff, on both sides: main
 * does not serve larger turn-start content, and the extension does not diff a
 * larger file on disk.
 */
export const MAX_DIFF_BYTES = 1024 * 1024;

/** Panel tabs the editor may focus. */
export const EDITOR_PANEL_TABS = ['chat', 'board', 'epic', 'wiki'] as const;
export type EditorPanelTab = (typeof EDITOR_PANEL_TABS)[number];

export type EditorBridgeRequest =
  /** The session's linked card and epic. */
  | { type: 'context' }
  /** Show the Hub panel on `tab` and focus it. */
  | { type: 'focusPanel'; tab: EditorPanelTab }
  /** Insert an editor selection into the panel composer and focus it. */
  | { type: 'sendSelection'; selection: EditorSelection }
  /** The extension received the pushed event with this id. */
  | { type: 'ack'; id: string }
  /** The session's recent finished turns and the files each changed, newest first. */
  | { type: 'turns' }
  /** A file's content at the start of a turn (worktree-relative path). */
  | { type: 'turnFile'; turnId: string; path: string }
  /** Put a file back the way it was at the start of a turn. */
  | { type: 'discardFile'; turnId: string; path: string }
  /** Run `git init` in the folder of a session that is not a git repository (the user confirmed). */
  | { type: 'initRepo' };

export type TurnChangeStatus = 'added' | 'modified' | 'deleted' | 'renamed';
export const TURN_CHANGE_STATUSES: readonly TurnChangeStatus[] = [
  'added',
  'modified',
  'deleted',
  'renamed',
];

/** One file a turn changed. Paths are worktree-relative with `/` separators. */
export interface TurnFileChange {
  path: string;
  /** The path at the start of the turn, for a rename. */
  oldPath?: string;
  status: TurnChangeStatus;
  /** Line counts; null for a binary file. */
  additions: number | null;
  deletions: number | null;
}

/**
 * What changed in the worktree between the start and end of one turn. Edits
 * the user made by hand during the turn are included: this is a list of
 * changes during the turn, not of the agent's authorship.
 */
export interface TurnChangesSummary {
  turnId: string;
  startedAt: string;
  finishedAt: string;
  files: TurnFileChange[];
  /** More files changed than the list carries. */
  truncated: boolean;
}

/** A file at the start of a turn. `absent`: the turn created it. */
export type TurnFileContent =
  | { kind: 'text'; text: string }
  | { kind: 'absent' }
  | { kind: 'binary' }
  | { kind: 'tooLarge'; bytes: number };

/**
 * Text selected in the editor. `path` is relative to the worktree, with `/`
 * separators: it ends up in a chat message, so absolute paths are refused.
 * Lines are 1-based and inclusive.
 */
export interface EditorSelection {
  path: string;
  startLine: number;
  endLine: number;
  languageId: string;
  text: string;
}

/** Main to extension, over the events stream. */
export type EditorBridgeEventBody =
  /** Open `path` (absolute, already checked to be inside the worktree) at a 1-based line and column. */
  | { type: 'openFile'; path: string; line: number; column: number }
  /** A turn finished; `turn` lists what changed in the worktree during it. */
  | { type: 'turnChanges'; turn: TurnChangesSummary }
  /** A turn pushed earlier is no longer kept (its snapshot was dropped); forget it. */
  | { type: 'turnRemoved'; turnId: string };

/** Each pushed event carries an id the extension acks with `{ type: 'ack', id }`. */
export type EditorBridgeEvent = EditorBridgeEventBody & { id: string };

const EVENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TURN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export const MAX_PATH_LENGTH = 4096;

export interface EditorSessionContext {
  sessionId: string;
  card: { id: string; shortId: string; title: string } | null;
  epicId: string | null;
}

export type EditorBridgeErrorCode =
  | 'unauthorized'
  | 'bad-request'
  | 'no-epic'
  | 'no-window'
  | 'no-panel'
  | 'no-turn'
  /** The session's folder is not a git repository, so turns are not tracked. */
  | 'not-git'
  | 'unavailable';

export type EditorBridgeResponse =
  | {
      ok: true;
      context?: EditorSessionContext;
      turns?: TurnChangesSummary[];
      file?: TurnFileContent;
    }
  | { ok: false; error: EditorBridgeErrorCode; message: string };

export function parseEditorBridgeRequest(
  raw: unknown,
): { ok: true; value: EditorBridgeRequest } | { ok: false; message: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, message: 'Expected a JSON object.' };
  const r = raw as Record<string, unknown>;
  switch (r.type) {
    case 'context':
      return { ok: true, value: { type: 'context' } };
    case 'focusPanel':
      if (!EDITOR_PANEL_TABS.includes(r.tab as EditorPanelTab)) {
        return { ok: false, message: `tab must be one of ${EDITOR_PANEL_TABS.join(', ')}.` };
      }
      return { ok: true, value: { type: 'focusPanel', tab: r.tab as EditorPanelTab } };
    case 'ack':
      if (typeof r.id !== 'string' || !EVENT_ID_RE.test(r.id)) {
        return { ok: false, message: 'id must be an event id.' };
      }
      return { ok: true, value: { type: 'ack', id: r.id } };
    case 'turns':
      return { ok: true, value: { type: 'turns' } };
    case 'initRepo':
      return { ok: true, value: { type: 'initRepo' } };
    case 'turnFile':
    case 'discardFile': {
      if (typeof r.turnId !== 'string' || !TURN_ID_RE.test(r.turnId)) {
        return { ok: false, message: 'turnId must be a turn id.' };
      }
      if (typeof r.path !== 'string' || !isRelativeWorktreePath(r.path)) {
        return { ok: false, message: 'path must be a path relative to the worktree.' };
      }
      return { ok: true, value: { type: r.type, turnId: r.turnId, path: r.path } };
    }
    case 'sendSelection': {
      const selection = parseEditorSelection(r.selection);
      return selection.ok
        ? { ok: true, value: { type: 'sendSelection', selection: selection.value } }
        : selection;
    }
    default:
      return { ok: false, message: 'Unknown message type.' };
  }
}

function isLine(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

/** A worktree-relative path: no drive, no leading slash, no `..` segment. */
export function isRelativeWorktreePath(value: string): boolean {
  if (!value || value.length > MAX_PATH_LENGTH || value.includes('\0')) return false;
  if (value.startsWith('/') || value.includes('\\') || /^[A-Za-z]:/.test(value)) return false;
  return value.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

export function parseEditorSelection(
  raw: unknown,
): { ok: true; value: EditorSelection } | { ok: false; message: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, message: 'selection is missing.' };
  const r = raw as Record<string, unknown>;
  if (typeof r.path !== 'string' || !isRelativeWorktreePath(r.path)) {
    return { ok: false, message: 'selection.path must be a path relative to the worktree.' };
  }
  if (!isLine(r.startLine) || !isLine(r.endLine) || r.endLine < r.startLine) {
    return { ok: false, message: 'selection lines must be 1-based, with endLine >= startLine.' };
  }
  if (typeof r.text !== 'string') return { ok: false, message: 'selection.text must be text.' };
  const languageId =
    typeof r.languageId === 'string' && /^[A-Za-z0-9_.+#-]{0,64}$/.test(r.languageId)
      ? r.languageId
      : '';
  return {
    ok: true,
    value: { path: r.path, startLine: r.startLine, endLine: r.endLine, languageId, text: r.text },
  };
}

function count(value: unknown): number | null | undefined {
  if (value === null) return null;
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function parseTurnFileChange(raw: unknown): TurnFileChange | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.path !== 'string' || !isRelativeWorktreePath(r.path)) return null;
  if (!TURN_CHANGE_STATUSES.includes(r.status as TurnChangeStatus)) return null;
  const additions = count(r.additions);
  const deletions = count(r.deletions);
  if (additions === undefined || deletions === undefined) return null;
  const change: TurnFileChange = {
    path: r.path,
    status: r.status as TurnChangeStatus,
    additions,
    deletions,
  };
  if (r.status === 'renamed') {
    if (typeof r.oldPath !== 'string' || !isRelativeWorktreePath(r.oldPath)) return null;
    change.oldPath = r.oldPath;
  }
  return change;
}

/** Validates a turn summary from main; files that do not parse are dropped. */
export function parseTurnChangesSummary(raw: unknown): TurnChangesSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.turnId !== 'string' || !TURN_ID_RE.test(r.turnId)) return null;
  if (typeof r.startedAt !== 'string' || typeof r.finishedAt !== 'string') return null;
  if (!Array.isArray(r.files)) return null;
  const files = r.files.map(parseTurnFileChange).filter((f): f is TurnFileChange => !!f);
  return {
    turnId: r.turnId,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    files,
    truncated: r.truncated === true || files.length !== r.files.length,
  };
}

export function parseEditorBridgeEvent(raw: unknown): EditorBridgeEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !EVENT_ID_RE.test(r.id)) return null;
  if (r.type === 'turnRemoved') {
    return typeof r.turnId === 'string' && TURN_ID_RE.test(r.turnId)
      ? { type: 'turnRemoved', id: r.id, turnId: r.turnId }
      : null;
  }
  if (r.type === 'turnChanges') {
    const turn = parseTurnChangesSummary(r.turn);
    return turn ? { type: 'turnChanges', id: r.id, turn } : null;
  }
  if (r.type !== 'openFile') return null;
  if (typeof r.path !== 'string' || !r.path || r.path.length > MAX_PATH_LENGTH) return null;
  if (!isLine(r.line) || !isLine(r.column)) return null;
  return { type: 'openFile', id: r.id, path: r.path, line: r.line, column: r.column };
}

/** Bytes a message takes on the wire, for the size check before sending. */
export function messageBytes(msg: unknown): number {
  return new TextEncoder().encode(JSON.stringify(msg)).length;
}

/** First eight characters, the form the Hub shows card ids in. */
export function shortCardId(id: string): string {
  return id.slice(0, 8);
}

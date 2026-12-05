/**
 * The Browser view's Problems drawer: the active tab's recent console errors
 * and warnings, uncaught exceptions and unhandled rejections, and failed or
 * blocked requests, newest first, each with the code it came from.
 *
 * A human view, so it reads the recorder's unmasked records, and only what
 * the recorder already holds. Frames go through the same mapper as the
 * agent's devtools reads (debug-browser-frames.ts), so both name the same
 * worktree file and line. A frame in the worktree opens in the editor; any
 * other keeps its URL, which can be copied.
 *
 * Electron-free: the window supplies the recorder, the mapper and the
 * actions, and draws `ProblemsView` in its own page.
 */
import type {
  CaptureFrameSource,
  CaptureRecord,
  CaptureStackFrame,
  NetworkRecord,
} from '../shared/utils/devtoolsCapture.js';
import { formatFrame, formatPosition, topUserFrame } from '../shared/utils/devtoolsFrames.js';
import type { FrameMapResult } from '../shared/utils/devtoolsFrames.js';

export type ProblemsFilter = 'all' | 'errors' | 'requests';
export type ProblemKind = 'error' | 'warning' | 'exception' | 'rejection' | 'request';

/** Where a problem points: a worktree file when it maps, the script URL otherwise. */
export interface ProblemFrame {
  /** What the row shows: `fn (src/App.tsx:42:17)` or the URL with line and column. */
  label: string;
  /** Worktree-relative; null when the frame is not in the session folder (not clickable into the editor). */
  path: string | null;
  line: number;
  column: number;
  /** The script or page URL the browser reported. */
  url: string | null;
}

export interface ProblemRow {
  /** The recorder's record id. */
  id: number;
  kind: ProblemKind;
  /** Epoch ms. */
  ts: number;
  message: string;
  /** For requests: status or failure reason, and how it was started. */
  detail: string | null;
  frame: ProblemFrame | null;
}

export interface ProblemsView {
  open: boolean;
  filter: ProblemsFilter;
  tabId: number | null;
  /** Newest first, after the filter. */
  rows: ProblemRow[];
  /** On the active tab since its last Clear, whatever the filter. */
  counts: { errors: number; warnings: number; requests: number };
  /** The toolbar count: errors, exceptions and failed requests. */
  badge: number;
  /** A result of the last action (the editor is not ready, a file is gone, a URL was copied). */
  notice: string | null;
  /** Rows offer Ask agent. */
  canAsk: boolean;
}

/** Rows shown at most. */
export const PROBLEMS_MAX_ROWS = 200;
/** How long the drawer waits for source maps before drawing; it redraws when they load. */
export const PROBLEMS_MAP_BUDGET_MS = 150;
const REFRESH_DELAY_MS = 200;
const MESSAGE_CHARS = 500;

function clip(text: string, max = MESSAGE_CHARS): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function stackFrame(f: CaptureStackFrame): ProblemFrame {
  return {
    label: formatFrame(f),
    path: f.source?.path ?? null,
    line: f.source?.line ?? f.line,
    column: f.source?.column ?? f.column,
    url: f.url || null,
  };
}

function positionFrame(p: {
  url: string | null;
  line: number | null;
  column: number | null;
  source?: CaptureFrameSource;
}): ProblemFrame | null {
  if (!p.url && !p.source) return null;
  return {
    label: formatPosition(p),
    path: p.source?.path ?? null,
    line: p.source?.line ?? p.line ?? 1,
    column: p.source?.column ?? p.column ?? 1,
    url: p.url,
  };
}

/** A failed, blocked or error-status request. */
export function isFailedRequest(r: NetworkRecord): boolean {
  return r.state === 'failed' || (r.status !== null && r.status >= 400);
}

function requestDetail(r: NetworkRecord): string {
  const status =
    r.state === 'failed'
      ? r.failure?.blockedReason
        ? `Blocked (${r.failure.blockedReason})`
        : r.failure?.corsError
          ? `CORS error (${r.failure.corsError})`
          : r.failure?.canceled
            ? 'Canceled'
            : r.failure?.errorText || 'Failed'
      : `${r.status} ${r.statusText}`.trim();
  return r.initiator ? `${status} · ${r.initiator.type}` : status;
}

/** The drawer row of one record, or null when it is not a problem. */
export function problemRowOf(rec: CaptureRecord): ProblemRow | null {
  switch (rec.kind) {
    case 'console': {
      if (rec.level !== 'error' && rec.level !== 'warning') return null;
      const top = topUserFrame(rec.stack);
      return {
        id: rec.id,
        kind: rec.level === 'error' ? 'error' : 'warning',
        ts: rec.ts,
        message: clip(rec.text || rec.args.join(' ')),
        detail: null,
        frame: top
          ? stackFrame(top)
          : rec.url
            ? { label: rec.url, path: null, line: 1, column: 1, url: rec.url }
            : null,
      };
    }
    case 'exception': {
      const top = topUserFrame(rec.stack);
      return {
        id: rec.id,
        kind: rec.type === 'unhandled-rejection' ? 'rejection' : 'exception',
        ts: rec.ts,
        message: clip(rec.message),
        detail: rec.handledLater ? 'Handled later' : null,
        frame: top ? stackFrame(top) : positionFrame(rec),
      };
    }
    case 'network': {
      if (!isFailedRequest(rec)) return null;
      const init = rec.initiator;
      const top = topUserFrame(init?.stack);
      return {
        id: rec.id,
        kind: 'request',
        ts: rec.ts,
        message: clip(`${rec.method} ${rec.url}`),
        detail: requestDetail(rec),
        frame: top ? stackFrame(top) : init ? positionFrame(init) : null,
      };
    }
    default:
      return null;
  }
}

const isError = (k: ProblemKind) => k !== 'warning' && k !== 'request';

export function matchesFilter(row: ProblemRow, filter: ProblemsFilter): boolean {
  if (filter === 'all') return true;
  return filter === 'requests' ? row.kind === 'request' : row.kind !== 'request';
}

export function countRows(rows: readonly ProblemRow[]): ProblemsView['counts'] {
  const counts = { errors: 0, warnings: 0, requests: 0 };
  for (const r of rows) {
    if (r.kind === 'request') counts.requests++;
    else if (r.kind === 'warning') counts.warnings++;
    else if (isError(r.kind)) counts.errors++;
  }
  return counts;
}

/** The prompt Ask agent puts in the panel composer (not sent). */
export function askPrompt(row: ProblemRow): string {
  const what =
    row.kind === 'request'
      ? 'This request failed in the Browser view'
      : row.kind === 'warning'
        ? 'This warning showed in the Browser view'
        : 'This error happened in the Browser view';
  const lines = [`${what}:`, row.message];
  if (row.detail) lines.push(row.detail);
  if (row.frame)
    lines.push(`at ${row.frame.path ? row.frame.label : (row.frame.url ?? row.frame.label)}`);
  lines.push('What is causing it?');
  return lines.join('\n');
}

export interface ProblemsCapture {
  query(
    tabId: number,
    buffer: 'console' | 'exceptions' | 'network',
    q: { noMarkers?: boolean },
    as: 'human',
  ): { records: CaptureRecord[] } | null;
  onChanged(listener: (event: { tabId: number }) => void): () => void;
}

export interface ProblemsDrawerDeps {
  capture: ProblemsCapture;
  frames: {
    map<T extends CaptureRecord>(
      tabId: number,
      records: readonly T[],
      opts?: { budgetMs?: number },
    ): Promise<FrameMapResult<T>>;
  };
  activeTab(): number | null;
  /** Draw the view (sent to the window's page). */
  send(view: ProblemsView): void;
  /** The drawer opened or closed: the page view gives it room. */
  onOpenChange(open: boolean): void;
  /** Open a worktree file at a 1-based line and column, and focus the editor. */
  openFile(req: {
    path: string;
    line: number;
    column: number;
  }): Promise<{ ok: true } | { ok: false; error: string }>;
  copyText(text: string): void;
  /** Put a prompt in the panel composer without sending it; absent hides Ask agent. */
  ask?(prompt: string): { ok: true } | { ok: false; message: string };
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  log?(message: string): void;
}

export function createProblemsDrawer(deps: ProblemsDrawerDeps) {
  const log = deps.log ?? (() => {});
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  let open = false;
  let filter: ProblemsFilter = 'all';
  let notice: string | null = null;
  /** Per tab: problem records cleared from the drawer (the recorder keeps them). */
  const cleared = new Map<number, Set<number>>();
  /** The rows last drawn, by record id, so actions use what main built, not what the page says. */
  let shown = new Map<number, ProblemRow>();
  let timer: unknown = null;
  let generation = 0;
  let disposed = false;

  /** Every retained problem record of the tab not cleared from the drawer, newest first. */
  function problemRecords(tabId: number): CaptureRecord[] {
    const cut = cleared.get(tabId);
    const out: CaptureRecord[] = [];
    for (const buffer of ['console', 'exceptions', 'network'] as const) {
      const q = deps.capture.query(tabId, buffer, { noMarkers: true }, 'human');
      for (const r of q?.records ?? []) {
        if (!cut?.has(r.id) && problemRowOf(r)) out.push(r);
      }
    }
    return out.sort((a, b) => b.id - a.id);
  }

  /**
   * One pass, in this order: every retained problem is counted, then the
   * filter picks rows, then the display cap cuts them, and only the rows
   * shown are mapped. Nothing earlier in the pass may drop a record a later
   * step needs, so the badge and every filter see all problems.
   */
  async function refresh(): Promise<void> {
    if (disposed) return;
    const gen = ++generation;
    const tabId = deps.activeTab();
    const all = tabId === null ? [] : problemRecords(tabId);
    const counts = countRows(all.map(problemRowOf).filter((r): r is ProblemRow => r !== null));
    let records = open
      ? all.filter((r) => matchesFilter(problemRowOf(r)!, filter)).slice(0, PROBLEMS_MAX_ROWS)
      : [];
    let settled: Promise<void> | null = null;
    // Mapping only matters for rows on screen; the badge needs none.
    if (tabId !== null && records.length) {
      try {
        const m = await deps.frames.map(tabId, records, { budgetMs: PROBLEMS_MAP_BUDGET_MS });
        records = m.records;
        // Only lookups still running can change the result; capped positions never will.
        if (m.pending) settled = m.settled;
      } catch (err) {
        log(`[problems] mapping failed: ${(err as Error)?.message ?? err}`);
      }
    }
    if (disposed || gen !== generation) return;
    const visible = records.map(problemRowOf).filter((r): r is ProblemRow => r !== null);
    shown = new Map(visible.map((r) => [r.id, r]));
    deps.send({
      open,
      filter,
      tabId,
      rows: visible,
      counts,
      badge: counts.errors + counts.requests,
      notice,
      canAsk: !!deps.ask,
    });
    // Maps still loading: draw again when they are in.
    if (settled)
      void settled.then(
        () => schedule(),
        () => {},
      );
  }

  function schedule(delay = REFRESH_DELAY_MS) {
    if (disposed || timer) return;
    timer = setTimer(() => {
      timer = null;
      void refresh();
    }, delay);
  }

  const stop = deps.capture.onChanged(({ tabId }) => {
    if (tabId === deps.activeTab()) schedule();
  });

  return {
    /** Show or hide the drawer. */
    toggle(force?: boolean): void {
      const next = force ?? !open;
      if (next === open) return;
      open = next;
      notice = null;
      deps.onOpenChange(open);
      void refresh();
    },
    isOpen: () => open,
    setFilter(next: unknown): void {
      if (next !== 'all' && next !== 'errors' && next !== 'requests') return;
      filter = next;
      void refresh();
    },
    /** Hide what the active tab has now; new problems show again. */
    clear(): void {
      const tabId = deps.activeTab();
      if (tabId === null) return;
      // The records that are problems now, by id. A request still pending is
      // not one: if it fails later the recorder updates the same record, and
      // that failure must show.
      const ids = new Set<number>();
      for (const buffer of ['console', 'exceptions', 'network'] as const) {
        for (const r of deps.capture.query(tabId, buffer, { noMarkers: true }, 'human')?.records ??
          []) {
          if (problemRowOf(r)) ids.add(r.id);
        }
      }
      // Ids no longer in the buffers are dropped with this, so the set stays bounded.
      cleared.set(tabId, ids);
      notice = null;
      void refresh();
    },
    /** Open a row's frame in the editor; a frame outside the worktree never is. */
    async openRow(id: unknown): Promise<void> {
      const row = typeof id === 'number' ? shown.get(id) : undefined;
      if (!row?.frame) return;
      if (!row.frame.path) {
        notice = 'This frame is not in the session folder, so it cannot open in the editor.';
      } else {
        const r = await deps
          .openFile({ path: row.frame.path, line: row.frame.line, column: row.frame.column })
          .catch((err: unknown) => ({
            ok: false as const,
            error: (err as Error)?.message ?? String(err),
          }));
        notice = r.ok ? null : `Could not open ${row.frame.path}: ${r.error}`;
      }
      await refresh();
    },
    /** Copy a row's script URL (or its message when it has none). */
    async copyRow(id: unknown): Promise<void> {
      const row = typeof id === 'number' ? shown.get(id) : undefined;
      if (!row) return;
      const url = row.frame?.url;
      const text = url ? `${url}:${row.frame!.line}:${row.frame!.column}` : row.message;
      deps.copyText(text);
      notice = url ? 'Copied the URL.' : 'Copied the message.';
      await refresh();
    },
    /** Put the problem and its location in the panel composer, without sending. */
    async askRow(id: unknown): Promise<void> {
      const row = typeof id === 'number' ? shown.get(id) : undefined;
      if (!row || !deps.ask) return;
      const r = deps.ask(askPrompt(row));
      notice = r.ok ? null : r.message;
      await refresh();
    },
    /** The active tab changed: show its problems. */
    refresh,
    tabClosed(tabId: number): void {
      cleared.delete(tabId);
    },
    dispose(): void {
      disposed = true;
      stop();
      if (timer) clearTimer(timer);
      timer = null;
    },
  };
}

export type ProblemsDrawer = ReturnType<typeof createProblemsDrawer>;

/** What the window's page may ask of the drawer. Rows are named by record id only. */
export type ProblemsCommand =
  | { op: 'problems' }
  | { op: 'problemsClear' }
  | { op: 'problemsFilter'; filter: ProblemsFilter }
  | { op: 'problemsOpen' | 'problemsCopy' | 'problemsAsk'; id: number };

/** Validate a drawer command from the window's page; null for anything else. */
export function parseProblemsCommand(raw: unknown): ProblemsCommand | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.op === 'problems' || r.op === 'problemsClear') return { op: r.op };
  if (
    r.op === 'problemsFilter' &&
    (r.filter === 'all' || r.filter === 'errors' || r.filter === 'requests')
  ) {
    return { op: 'problemsFilter', filter: r.filter };
  }
  if (
    (r.op === 'problemsOpen' || r.op === 'problemsCopy' || r.op === 'problemsAsk') &&
    Number.isSafeInteger(r.id) &&
    (r.id as number) > 0
  ) {
    return { op: r.op, id: r.id as number };
  }
  return null;
}

/** Run a parsed command on the drawer. */
export function runProblemsCommand(
  drawer: ProblemsDrawer,
  command: ProblemsCommand,
): Promise<void> {
  switch (command.op) {
    case 'problems':
      drawer.toggle();
      return Promise.resolve();
    case 'problemsClear':
      drawer.clear();
      return Promise.resolve();
    case 'problemsFilter':
      drawer.setFilter(command.filter);
      return Promise.resolve();
    case 'problemsOpen':
      return drawer.openRow(command.id);
    case 'problemsCopy':
      return drawer.copyRow(command.id);
    case 'problemsAsk':
      return drawer.askRow(command.id);
  }
}

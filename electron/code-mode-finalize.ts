/**
 * Finalize from the editor: Electron main starts and cancels a Code mode
 * window's Finalize run on the session's Hub (the bundled local server or a
 * remote Hub) with the credential it already holds.
 *
 * It sends what the Hub panel sends, in the same order. Picking a level in
 * the panel PATCHes the session's `finalize_automation`; pressing Finalize
 * POSTs `/api/projects/:projectId/sessions/:sessionId/finalize` with
 * `mode: 'full'` and, for a desktop-run session, this machine's id so the
 * Hub can check the request came from the machine the session runs on. Stop
 * POSTs the run's cancel route. When the Hub says no, its message goes back
 * to the editor unchanged.
 */
import type { EditorBridgeTarget } from './code-mode-editor-bridge.js';
import {
  shipRunInProgress,
  type FinalizeAccepted,
  type FinalizeLevel,
  type ShipState,
} from './code-mode-editor-protocol.js';

export type EditorFinalizeResult =
  | { ok: true; value: FinalizeAccepted }
  | {
      ok: false;
      error: 'refused' | 'no-run' | 'run-in-progress' | 'unavailable';
      message: string;
      hubError?: string;
    };

/** Review with another engine: the engine for the machine review, and whether the machine keeps it. */
export interface FinalizeReviewEngineChoice {
  engine: string;
  remember: boolean;
}

export interface EditorFinalizeDeps {
  getKey(hubUrl: string): string;
  /** This machine's desktop runner id; null for the bundled local server, which never hands off. */
  machineId(target: EditorBridgeTarget): string | null;
  /**
   * The ship state follower: poll now and return the state the Hub just
   * answered, or null when it could not be read. Start and cancel never act
   * on a state older than this.
   */
  refresh(sessionId: string): Promise<ShipState | null>;
  fetch?: typeof fetch;
  timeoutMs?: number;
  log?: (message: string) => void;
  now?: () => number;
}

/** How long an accepted start counts as in progress while its run has not shown up (a hand-off pushes first). */
export const START_HOLD_MS = 3 * 60_000;

const STATE_UNREADABLE = {
  ok: false,
  error: 'unavailable',
  message:
    "Could not read this session's Finalize state from the Hub, so nothing was changed. Try again.",
} as const;

const IN_PROGRESS = {
  ok: false,
  error: 'run-in-progress',
  message: 'A Finalize run is already in progress for this session.',
} as const;

type HubReply =
  | { ok: true; status: number; body: Record<string, unknown> }
  | Extract<EditorFinalizeResult, { ok: false }>;

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

export function createEditorFinalize(deps: EditorFinalizeDeps) {
  const fetchImpl = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 15_000;
  const log = deps.log ?? (() => {});
  const now = deps.now ?? Date.now;
  /**
   * Per session: a start being sent, or one the Hub accepted whose run is not
   * in the ship state yet (`previousRunId` is the run that was latest before it).
   */
  const starts = new Map<
    string,
    { inFlight: boolean; previousRunId: string | null; until: number }
  >();

  async function call(
    target: EditorBridgeTarget,
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    body?: unknown,
  ): Promise<HubReply> {
    const url = `${target.hubUrl.replace(/\/+$/, '')}${path}`;
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method,
        headers: {
          Accept: 'application/json',
          'X-API-Key': deps.getKey(target.hubUrl),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      return {
        ok: false,
        error: 'unavailable',
        message: `Could not reach the Hub: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    let parsed: unknown = null;
    try {
      parsed = await res.json();
    } catch {
      // An error page or empty body; the status code is all there is.
    }
    const json =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    if (res.ok) return { ok: true, status: res.status, body: json };
    const hubError = text(json.error);
    // The Hub's own words: its message, else its error, else the bare status.
    const message =
      text(json.message) ??
      hubError ??
      `The Hub answered HTTP ${res.status} from ${new URL(url).host}.`;
    return { ok: false, error: 'refused', message, ...(hubError ? { hubError } : {}) };
  }

  const sessionPath = (target: EditorBridgeTarget) =>
    `/api/sessions/${encodeURIComponent(target.sessionId)}`;

  async function refreshQuietly(sessionId: string): Promise<void> {
    try {
      await deps.refresh(sessionId);
    } catch (err) {
      log(`[finalize] ${sessionId}: ship state refresh failed (${String(err)})`);
    }
  }

  /**
   * Set the session's level when it differs, then start Finalize. Refused
   * without touching the session while a run is in progress: the level
   * change would otherwise apply to that run (a pending push or merge)
   * before the Hub refused the duplicate start. The check reads the Hub now,
   * not a state the editor saw before its level picker opened.
   *
   * Starts are serialized per session: a second start while one is being sent,
   * or before the run an accepted start created shows up, is refused the same
   * way, so it can never change the level under the first one's run.
   */
  async function start(
    target: EditorBridgeTarget,
    level: FinalizeLevel,
    engine: FinalizeReviewEngineChoice | null = null,
  ): Promise<EditorFinalizeResult> {
    const id = target.sessionId;
    const held = starts.get(id);
    // Claimed before the first await, so two overlapping starts cannot both pass.
    if (held?.inFlight) return IN_PROGRESS;
    const accepted = held && now() < held.until ? held : null;
    starts.set(id, { inFlight: true, previousRunId: null, until: 0 });
    let result: EditorFinalizeResult = IN_PROGRESS;
    let freshRunId: string | null = null;
    // An accepted start stays held until a fresh answer shows a newer run.
    let keepAccepted = !!accepted;
    try {
      const fresh = await deps.refresh(id).catch(() => null);
      // Fail closed: without a fresh answer a run may be active, and the level
      // change below would apply to it.
      if (!fresh || !fresh.hubReachable) {
        result = STATE_UNREADABLE;
        return result;
      }
      freshRunId = fresh.run?.id ?? null;
      keepAccepted = !!accepted && freshRunId === accepted.previousRunId;
      // The accepted start's run is not visible yet: it is still in progress.
      if (keepAccepted) return IN_PROGRESS;
      if (fresh.run && shipRunInProgress(fresh.run)) return IN_PROGRESS;
      result = await sendStart(target, level, engine);
      return result;
    } finally {
      if (result.ok)
        starts.set(id, {
          inFlight: false,
          previousRunId: freshRunId,
          until: now() + START_HOLD_MS,
        });
      else if (accepted && keepAccepted) starts.set(id, accepted);
      else starts.delete(id);
    }
  }

  async function sendStart(
    target: EditorBridgeTarget,
    level: FinalizeLevel,
    engine: FinalizeReviewEngineChoice | null,
  ): Promise<EditorFinalizeResult> {
    const session = await call(target, 'GET', sessionPath(target));
    if (!session.ok) return session;
    if (session.body.finalize_automation !== level) {
      const patched = await call(target, 'PATCH', sessionPath(target), {
        finalize_automation: level,
      });
      if (!patched.ok) return patched;
    }
    const machineId = deps.machineId(target);
    const started = await call(
      target,
      'POST',
      `/api/projects/${encodeURIComponent(target.projectId)}/sessions/${encodeURIComponent(
        target.sessionId,
      )}/finalize`,
      {
        mode: 'full',
        ...(machineId ? { machineId } : {}),
        ...(engine
          ? { reviewerEngine: engine.engine, rememberReviewerEngine: engine.remember }
          : {}),
      },
    );
    if (!started.ok) return started;
    void refreshQuietly(target.sessionId);
    return {
      ok: true,
      value: {
        status: text(started.body.status) ?? 'queued',
        runId: text(started.body.run_id),
        message: text(started.body.message),
      },
    };
  }

  /** Cancel the session's run in progress, as the panel's Stop does. */
  async function cancel(target: EditorBridgeTarget): Promise<EditorFinalizeResult> {
    const state = await deps.refresh(target.sessionId).catch(() => null);
    // "No run in progress" would be a guess when the Hub did not answer.
    if (!state || !state.hubReachable) return STATE_UNREADABLE;
    const run = state.run;
    if (!run || !shipRunInProgress(run)) {
      return {
        ok: false,
        error: 'no-run',
        message: 'No Finalize run is in progress for this session.',
      };
    }
    const cancelled = await call(
      target,
      'POST',
      `/api/projects/${encodeURIComponent(target.projectId)}/finalize/${encodeURIComponent(
        run.id,
      )}/cancel`,
      {},
    );
    if (!cancelled.ok) return cancelled;
    void refreshQuietly(target.sessionId);
    return {
      ok: true,
      value: {
        status: text(cancelled.body.status) ?? 'cancelled',
        runId: run.id,
        message: text(cancelled.body.message),
      },
    };
  }

  return { start, cancel };
}

export type EditorFinalize = ReturnType<typeof createEditorFinalize>;

/**
 * On-demand review from the editor: Electron main starts and cancels a review
 * of a Code mode window's session on the session's Hub (the bundled local
 * server or a remote Hub) with the credential it already holds.
 *
 * The review runs on this machine and creates no Finalize run, commit or
 * push; the Hub decides whether the session may have one and says why not.
 * Its message goes back to the editor word for word. After a start or a
 * cancel the ship state is read again, so the editor sees the change at once.
 */
import type { EditorBridgeTarget } from './code-mode-editor-bridge.js';
import {
  SHIP_ON_DEMAND_STATUSES,
  type ShipOnDemandReview,
  type ShipOnDemandStatus,
  type ShipState,
} from './code-mode-editor-protocol.js';

export type EditorReviewResult =
  | { ok: true; value: { review: ShipOnDemandReview; alreadyRunning: boolean } }
  | {
      ok: false;
      error: 'refused' | 'no-review' | 'unavailable';
      message: string;
      hubError?: string;
    };

export interface EditorReviewDeps {
  getKey(hubUrl: string): string;
  /** Read the session's ship state now, so the editor sees the new review state. */
  refresh(sessionId: string): Promise<ShipState | null>;
  fetch?: typeof fetch;
  timeoutMs?: number;
  log?: (message: string) => void;
}

function text(value: unknown, max = 4096): string | null {
  return typeof value === 'string' && value.trim() && value.length <= max ? value : null;
}

function isoOf(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** The Hub's review summary, as the editor sees an on-demand review. Null when malformed. */
export function mapReviewSummary(raw: unknown): ShipOnDemandReview | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = text(r.id, 128);
  const status = (SHIP_ON_DEMAND_STATUSES as readonly string[]).includes(r.status as string)
    ? (r.status as ShipOnDemandStatus)
    : null;
  const startedAt = isoOf(r.startedAt);
  if (!id || !status || !startedAt) return null;
  const findings = Array.isArray(r.findings) ? r.findings.length : 0;
  return {
    id,
    status,
    verdict: text(r.verdict, 64),
    startedAt,
    finishedAt: isoOf(r.endedAt),
    baseBranch: text(r.baseBranch, 256),
    message: text(r.message),
    ranOn: text(r.ranOn, 255),
    findingCount: findings,
    partial: r.partial === true,
    changesInProgress: r.changesInProgress === true,
    ...withEngineChoices(r.engineChoices),
  };
}
/** Engine ids for Review with another engine; nothing when absent or malformed. */
function withEngineChoices(raw: unknown): { engineChoices?: string[] } {
  if (!Array.isArray(raw)) return {};
  return {
    engineChoices: raw
      .filter((e): e is string => typeof e === 'string' && /^[a-z0-9-]{1,40}$/.test(e))
      .slice(0, 8),
  };
}

export function createEditorOnDemandReview(deps: EditorReviewDeps) {
  const fetchImpl = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 15_000;
  const log = deps.log ?? (() => {});

  async function post(
    target: EditorBridgeTarget,
    path: string,
    body: Record<string, unknown> = {},
  ): Promise<
    | { ok: true; body: Record<string, unknown> }
    | { ok: false; status: number | null; message: string; hubError?: string }
  > {
    const url = `${target.hubUrl.replace(/\/+$/, '')}/api/sessions/${encodeURIComponent(
      target.sessionId,
    )}/on-demand-review${path}`;
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'X-API-Key': deps.getKey(target.hubUrl),
        },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      return {
        ok: false,
        status: null,
        message: `Could not reach the Hub: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    let parsed: unknown = null;
    try {
      parsed = await res.json();
    } catch {
      // An error page or an empty body; the status code is all there is.
    }
    const json =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    if (res.ok) return { ok: true, body: json };
    const hubError = text(json.error, 128) ?? undefined;
    return {
      ok: false,
      status: res.status,
      message:
        text(json.message) ??
        hubError ??
        `The Hub answered HTTP ${res.status} from ${new URL(url).host}.`,
      ...(hubError ? { hubError } : {}),
    };
  }

  async function refreshQuietly(sessionId: string): Promise<void> {
    try {
      await deps.refresh(sessionId);
    } catch (err) {
      log(`[on-demand-review] ${sessionId}: ship state refresh failed (${String(err)})`);
    }
  }

  function done(
    body: Record<string, unknown>,
    sessionId: string,
    alreadyRunning: boolean,
  ): EditorReviewResult {
    const review = mapReviewSummary(body.review);
    void refreshQuietly(sessionId);
    if (!review) {
      return { ok: false, error: 'unavailable', message: 'The Hub sent an unreadable review.' };
    }
    return { ok: true, value: { review, alreadyRunning } };
  }

  async function start(
    target: EditorBridgeTarget,
    opts: { engine?: string; rememberEngine?: boolean } = {},
  ): Promise<EditorReviewResult> {
    const res = await post(
      target,
      '',
      opts.engine ? { engine: opts.engine, rememberEngine: !!opts.rememberEngine } : {},
    );
    if (!res.ok) {
      return {
        ok: false,
        error: res.status === null ? 'unavailable' : 'refused',
        message: res.message,
        ...(res.hubError ? { hubError: res.hubError } : {}),
      };
    }
    return done(res.body, target.sessionId, res.body.alreadyRunning === true);
  }

  async function cancel(target: EditorBridgeTarget): Promise<EditorReviewResult> {
    const res = await post(target, '/cancel');
    if (!res.ok) {
      if (res.hubError === 'not_running') {
        void refreshQuietly(target.sessionId);
        return { ok: false, error: 'no-review', message: res.message };
      }
      return {
        ok: false,
        error: res.status === null ? 'unavailable' : 'refused',
        message: res.message,
        ...(res.hubError ? { hubError: res.hubError } : {}),
      };
    }
    return done(res.body, target.sessionId, false);
  }

  return { start, cancel };
}

export type EditorOnDemandReview = ReturnType<typeof createEditorOnDemandReview>;

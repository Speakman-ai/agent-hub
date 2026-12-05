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
import { reviewBranchNameProblem } from '../shared/utils/reviewBranchName.js';
import {
  SHIP_BASE_SOURCES,
  withBaseRemote,
  withOnDemandDiffOnly,
  SHIP_ON_DEMAND_STATUSES,
  type ShipBaseSource,
  type ShipReviewBranches,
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

export type EditorBranchesResult =
  | { ok: true; value: ShipReviewBranches }
  | { ok: false; error: 'refused' | 'unavailable'; message: string; hubError?: string };

/** The Hub's branch list, as the editor shows it. Null when malformed. */
export function mapReviewBranches(raw: unknown): ShipReviewBranches | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r.branches)) return null;
  const name = (v: unknown) => (typeof v === 'string' && !reviewBranchNameProblem(v) ? v : null);
  return {
    supported: r.supported !== false,
    message: text(r.message),
    defaultBranch: name(r.defaultBranch),
    baseChoice: name(r.baseChoice),
    branches: r.branches.flatMap((b) => {
      const o = (b && typeof b === 'object' ? b : {}) as Record<string, unknown>;
      const n = name(o.name);
      return n
        ? [
            {
              name: n,
              local: o.local === true,
              remote: o.remote === true,
              remotes: Array.isArray(o.remotes)
                ? o.remotes.flatMap((r) => {
                    const w = withBaseRemote(r).baseRemote;
                    return w ? [w] : [];
                  })
                : [],
              isDefault: o.isDefault === true,
              remembered: o.remembered === true,
              recent: o.recent === true,
            },
          ]
        : [];
    }),
  };
}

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
    ...((SHIP_BASE_SOURCES as readonly unknown[]).includes(r.baseSource)
      ? { baseSource: r.baseSource as ShipBaseSource }
      : {}),
    ...withBaseRemote(r.baseRemote),
    message: text(r.message),
    ranOn: text(r.ranOn, 255),
    findingCount: findings,
    partial: r.partial === true,
    changesInProgress: r.changesInProgress === true,
    ...withEngineChoices(r.engineChoices),
    ...withOnDemandDiffOnly(r.diffOnly),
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
    body: Record<string, unknown> | null = {},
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
        // A null body reads (GET); anything else posts it.
        method: body === null ? 'GET' : 'POST',
        headers: {
          Accept: 'application/json',
          ...(body === null ? {} : { 'Content-Type': 'application/json' }),
          'X-API-Key': deps.getKey(target.hubUrl),
        },
        ...(body === null ? {} : { body: JSON.stringify(body) }),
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
    opts: { engine?: string; rememberEngine?: boolean; baseBranch?: string | null } = {},
  ): Promise<EditorReviewResult> {
    if (typeof opts.baseBranch === 'string') {
      const problem = reviewBranchNameProblem(opts.baseBranch);
      if (problem) return { ok: false, error: 'refused', message: problem };
    }
    const res = await post(target, '', {
      ...(opts.engine ? { engine: opts.engine, rememberEngine: !!opts.rememberEngine } : {}),
      ...(opts.baseBranch !== undefined ? { baseBranch: opts.baseBranch } : {}),
    });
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

  /** The branches the session's review can compare against, read on the machine with the code. */
  async function branches(
    target: EditorBridgeTarget,
    query?: string,
  ): Promise<EditorBranchesResult> {
    const q = query?.trim();
    const res = await post(target, `/branches${q ? `?q=${encodeURIComponent(q)}` : ''}`, null);
    if (!res.ok) {
      return {
        ok: false,
        error: res.status === null ? 'unavailable' : 'refused',
        message: res.message,
        ...(res.hubError ? { hubError: res.hubError } : {}),
      };
    }
    const list = mapReviewBranches(res.body);
    return list
      ? { ok: true, value: list }
      : { ok: false, error: 'unavailable', message: 'The Hub sent an unreadable branch list.' };
  }

  return { start, cancel, branches };
}

export type EditorOnDemandReview = ReturnType<typeof createEditorOnDemandReview>;

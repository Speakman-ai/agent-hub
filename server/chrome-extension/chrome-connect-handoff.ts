/**
 * The `chrome` op `connect`: park the turn on a "Connect your Chrome" card
 * until the session owner's extension dials in to this Hub, the owner
 * cancels, the wait times out, or the turn stops.
 *
 * The Hub never starts a connection or wakes the extension. It only watches
 * the registry's `connect` events, and only a browser of the session's owner
 * resolves the wait: another user's extension connecting leaves it parked.
 *
 * State is in memory, like the sign-in handoff (browser-login-handoff.ts): a
 * wait means something only while the turn awaiting it is alive.
 */
import { randomUUID } from 'node:crypto';
import {
  CHROME_CONNECT_REASON_MAX_CHARS,
  CHROME_CONNECT_REQUESTED_EVENT,
  CHROME_CONNECT_RESOLVED_EVENT,
  type ChromeConnectOutcome,
  type ChromeConnectRequestWire,
} from '../../shared/utils/chromeConnect.js';
import type { DevtoolsStepOutcome } from '../devtools/devtools-react.js';
import type { ChromeExtensionRegistry } from './registry.js';
import type { ChromeConnectFn, ChromeTransport } from './chrome-react.js';

export const CHROME_CONNECT_TIMEOUT_MS = 15 * 60 * 1000;

export interface ChromeConnectRequest extends ChromeConnectRequestWire {
  ownerUserId: string;
}

export interface ChromeConnectResolution {
  outcome: ChromeConnectOutcome;
  /** Why an `aborted` wait ended (Stop, superseded, session ended). */
  detail?: string;
}

interface Pending {
  request: ChromeConnectRequest;
  settle: (r: ChromeConnectResolution) => void;
  timer: NodeJS.Timeout;
  onResolved?: (r: ChromeConnectResolution) => void;
}

const pendingBySession = new Map<string, Pending>();

export function wireRequest(r: ChromeConnectRequest): ChromeConnectRequestWire {
  return {
    requestId: r.requestId,
    sessionId: r.sessionId,
    reason: r.reason,
    requestedAt: r.requestedAt,
    expiresAt: r.expiresAt,
  };
}

export function getPendingChromeConnect(sessionId: string): ChromeConnectRequest | null {
  return pendingBySession.get(sessionId)?.request ?? null;
}

/**
 * Settle the open wait of `sessionId`. With `requestId` it must match, so a
 * stale Cancel from a card that missed an update cannot end a newer wait.
 */
export function settleChromeConnect(
  sessionId: string,
  resolution: ChromeConnectResolution,
  requestId?: string,
): boolean {
  const p = pendingBySession.get(sessionId);
  if (!p) return false;
  if (requestId && p.request.requestId !== requestId) return false;
  pendingBySession.delete(sessionId);
  clearTimeout(p.timer);
  p.settle(resolution);
  try {
    p.onResolved?.(resolution);
  } catch (err) {
    console.warn(`[chrome-connect] onResolved failed: ${String(err)}`);
  }
  return true;
}

export function abortChromeConnect(sessionId: string, detail: string): boolean {
  return settleChromeConnect(sessionId, { outcome: 'aborted', detail });
}

/** A browser of `userId` connected: every wait of a session that user owns resumes. */
export function chromeConnectedFor(userId: string): number {
  let n = 0;
  for (const [sessionId, p] of Array.from(pendingBySession)) {
    if (p.request.ownerUserId !== userId) continue;
    if (settleChromeConnect(sessionId, { outcome: 'connected' })) n++;
  }
  return n;
}

/** Resume waits when their owner's extension registers. Returns the unsubscribe. */
export function attachChromeConnectToRegistry(
  registry: Pick<ChromeExtensionRegistry, 'on' | 'off'>,
): () => void {
  const onConnect = ({ userId }: { userId: string }) => {
    chromeConnectedFor(userId);
  };
  registry.on('connect', onConnect);
  return () => {
    registry.off('connect', onConnect);
  };
}

export interface RequestChromeConnectOptions {
  timeoutMs?: number;
  /** Checked after the wait is registered, so a connect racing the request is not missed. */
  isConnected?: () => boolean;
  onRequested?: (request: ChromeConnectRequest) => void;
  onResolved?: (request: ChromeConnectRequest, resolution: ChromeConnectResolution) => void;
}

/**
 * Register a wait for `sessionId` owned by `ownerUserId` and return when it
 * settles. A session has at most one; a new one aborts the previous wait.
 */
export function requestChromeConnect(
  sessionId: string,
  ownerUserId: string,
  input: { reason?: string },
  opts: RequestChromeConnectOptions = {},
): { request: ChromeConnectRequest; settled: Promise<ChromeConnectResolution> } {
  abortChromeConnect(sessionId, 'superseded');
  const timeoutMs = Math.max(1, opts.timeoutMs ?? CHROME_CONNECT_TIMEOUT_MS);
  const now = Date.now();
  const request: ChromeConnectRequest = {
    requestId: randomUUID(),
    sessionId,
    ownerUserId,
    reason: (input.reason ?? '').trim().slice(0, CHROME_CONNECT_REASON_MAX_CHARS),
    requestedAt: now,
    expiresAt: now + timeoutMs,
  };
  let settle!: (r: ChromeConnectResolution) => void;
  const settled = new Promise<ChromeConnectResolution>((resolve) => {
    settle = resolve;
  });
  const timer = setTimeout(() => {
    settleChromeConnect(sessionId, { outcome: 'timeout' }, request.requestId);
  }, timeoutMs);
  timer.unref?.();
  pendingBySession.set(sessionId, {
    request,
    settle,
    timer,
    ...(opts.onResolved ? { onResolved: (r) => opts.onResolved!(request, r) } : {}),
  });
  try {
    opts.onRequested?.(request);
  } catch (err) {
    console.warn(`[chrome-connect] onRequested failed: ${String(err)}`);
  }
  if (opts.isConnected?.()) {
    settleChromeConnect(sessionId, { outcome: 'connected' }, request.requestId);
  }
  return { request, settled };
}

/** Observation for a settled wait. */
export function chromeConnectMarkdown(
  outcome: ChromeConnectOutcome | 'already_connected',
  detail?: string,
): string {
  const head = '## Chrome: connect';
  switch (outcome) {
    case 'already_connected':
      return `${head}\n\nTheir Chrome is already connected. Use the chrome tool now; the first op of this session waits for their approval.`;
    case 'connected':
      return `${head}\n\nTheir Chrome is connected. Continue the task with the chrome tool (new_tab, then the read ops); the first op of this session waits for their approval.`;
    case 'cancelled':
      return `${head} refused\n\nThe human cancelled connecting their Chrome. Do not ask again in this turn. Use the Hub \`browser\` tool if the task allows, or tell them in chat what you could not do without their Chrome.`;
    case 'timeout':
      return `${head} refused\n\nTheir Chrome did not connect in time. Tell the human in chat that the task is waiting on their Chrome.`;
    default:
      return `${head} refused\n\nThe wait for their Chrome ended before it connected${detail ? ` (${detail})` : ''}. Nothing was done.`;
  }
}

export function chromeConnectStepOutcome(
  outcome: ChromeConnectOutcome | 'already_connected',
  detail?: string,
): DevtoolsStepOutcome {
  const ok = outcome === 'connected' || outcome === 'already_connected';
  return {
    markdown: chromeConnectMarkdown(outcome, detail),
    hostExit: ok ? 0 : 1,
    hostDetail: ok ? outcome : `chrome_connect_${outcome}`,
    ...(ok ? {} : { haltRemaining: `chrome connect ${outcome}` }),
  };
}

export interface ChromeConnectContext {
  sessionId: string;
  ownerUserId: string | null;
  agentId: string;
  agentName?: string | null;
  projectId: string | null;
  sessionName: string | null;
}

export interface ChromeConnectDeps {
  broadcast?: (data: Record<string, unknown>) => void;
  isConnected: () => boolean;
  isCancelled?: () => boolean;
  timeoutMs?: number;
}

/**
 * Run `connect` for a session served by this Hub: already connected answers
 * at once; otherwise the card goes up and the turn waits.
 */
export async function waitForChromeConnect(
  ctx: ChromeConnectContext,
  reason: string,
  deps: ChromeConnectDeps,
): Promise<{ outcome: ChromeConnectOutcome | 'already_connected'; detail?: string }> {
  const owner = ctx.ownerUserId;
  if (!owner) return { outcome: 'aborted', detail: 'this session has no owner' };
  if (deps.isConnected()) return { outcome: 'already_connected' };
  if (deps.isCancelled?.()) return { outcome: 'aborted', detail: 'the user stopped this turn' };
  const { settled } = requestChromeConnect(
    ctx.sessionId,
    owner,
    { reason },
    {
      timeoutMs: deps.timeoutMs,
      isConnected: deps.isConnected,
      onRequested: (request) =>
        deps.broadcast?.({
          type: CHROME_CONNECT_REQUESTED_EVENT,
          sessionId: ctx.sessionId,
          agentId: ctx.agentId,
          agentName: ctx.agentName ?? undefined,
          projectId: ctx.projectId ?? undefined,
          sessionName: ctx.sessionName ?? undefined,
          ownerUserId: owner,
          request: wireRequest(request),
        }),
      onResolved: (request, resolution) =>
        deps.broadcast?.({
          type: CHROME_CONNECT_RESOLVED_EVENT,
          sessionId: ctx.sessionId,
          ownerUserId: owner,
          requestId: request.requestId,
          outcome: resolution.outcome,
        }),
    },
  );
  const r = await settled;
  return r.detail ? { outcome: r.outcome, detail: r.detail } : { outcome: r.outcome };
}

/** `connect` for a session served by this Hub. */
export function createChromeConnect(
  ctx: ChromeConnectContext,
  deps: ChromeConnectDeps,
): ChromeConnectFn {
  return async (sessionId, reason) => {
    const r = await waitForChromeConnect({ ...ctx, sessionId }, reason, deps);
    return chromeConnectStepOutcome(r.outcome, r.detail);
  };
}

/** How often a relayed wait checks whether its turn was stopped. */
export const CHROME_CONNECT_CANCEL_POLL_MS = 500;

/**
 * `connect` for a desktop-run session: the extension connects to the
 * session's Hub, so the machine asks the Hub to put up the card and wait
 * there (`chrome_connect`). A Stop here ends the wait and tells the Hub,
 * which closes the card.
 */
export function createRelayedChromeConnect(
  transport: ChromeTransport,
  opts: { isCancelled?: () => boolean; pollMs?: number; timeoutMs?: number } = {},
): ChromeConnectFn {
  const cancelled = opts.isCancelled ?? (() => false);
  return async (sessionId, reason) => {
    if (cancelled()) return chromeConnectStepOutcome('aborted', 'the user stopped this turn');
    let timer: ReturnType<typeof setInterval> | null = null;
    const onStop = new Promise<null>((resolve) => {
      timer = setInterval(() => {
        if (cancelled()) resolve(null);
      }, opts.pollMs ?? CHROME_CONNECT_CANCEL_POLL_MS);
      (timer as { unref?: () => void }).unref?.();
    });
    const asked = transport.drive(
      sessionId,
      { op: 'chrome_connect', reason },
      { timeoutMs: (opts.timeoutMs ?? CHROME_CONNECT_TIMEOUT_MS) + 60_000 },
    );
    let r: Awaited<typeof asked> | null;
    try {
      r = await Promise.race([asked, onStop]);
    } finally {
      if (timer) clearInterval(timer);
    }
    if (r === null || cancelled()) {
      void transport.drive(sessionId, { op: 'chrome_connect_cancel' }, { timeoutMs: 10_000 });
      return chromeConnectStepOutcome('aborted', 'the user stopped this turn');
    }
    if (r.ok && r.data.op === 'chrome_connect') {
      return chromeConnectStepOutcome(r.data.outcome, r.data.detail);
    }
    return chromeConnectStepOutcome(
      'aborted',
      r.ok ? 'unexpected answer from the Hub' : `the Hub could not wait: ${r.error}`,
    );
  };
}

/** Test-only. */
export function __resetChromeConnectForTests(): void {
  for (const id of Array.from(pendingBySession.keys())) abortChromeConnect(id, 'reset');
}

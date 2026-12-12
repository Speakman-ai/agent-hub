import type { CodeEditorState } from '../shared/codeViewFiles.js';
/**
 * Electron main's end of the editor bridge (see code-mode-editor-protocol.ts).
 *
 * One HTTP server on 127.0.0.1, started on the first Code mode window. Each
 * window registers for a random token that names its session; closing the
 * window revokes it. Requests without a known token, or that come from a
 * browser page (an Origin header, or a Host other than our loopback
 * address), are refused before the body is read.
 *
 * Main pushes to the extension over a server-sent events stream on the same
 * server and token, and the extension acks each event by id. An event the
 * extension has not acked (it is reloading, say) is kept for EVENT_HOLD_MS
 * and sent again on the next stream; after that `push` resolves with an
 * error the caller can show.
 *
 * Editor AI requests (code-mode-ai-protocol.ts) use their own POST route with
 * a larger body cap; the answer streams back on that response. A dropped
 * connection, a revoked token or closing the bridge cancels the request.
 */
import { randomBytes, timingSafeEqual } from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';
import {
  EDITOR_BRIDGE_SETTINGS,
  EDITOR_BRIDGE_EVENTS_PATH,
  EDITOR_BRIDGE_MAX_BODY_BYTES,
  EDITOR_BRIDGE_PATH,
  isFinalizeLevel,
  parseEditorBridgeRequest,
  shortCardId,
  type AgentPrompt,
  type AiProvidersReady,
  type EditorBridgeEvent,
  type EditorBridgeEventBody,
  type EditorBridgeResponse,
  type EditorPanelTab,
  type EditorPanelTarget,
  type EditorSelection,
  type EpicProgress,
  type EditorSessionContext,
  type FinalizeLevel,
  type RefAnswer,
  type SessionHistory,
  type ShipFindingReply,
  type ShipFindingReplyKind,
  type ShipState,
  type TurnChangesSummary,
  type TurnFileContent,
  type TurnFileMoment,
  type UnsavedAnswer,
} from './code-mode-editor-protocol.js';
import {
  EDITOR_BRIDGE_AI_MAX_BODY_BYTES,
  EDITOR_BRIDGE_AI_PATH,
  type AiStreamEvent,
  type AiStreamResult,
} from './code-mode-ai-protocol.js';
import type { AiStreamCall } from './ai-model-gateway.js';
import type { EditorFinalizeResult } from './code-mode-finalize.js';
import type { EditorBranchesResult, EditorReviewResult } from './code-mode-on-demand-review.js';
import type { TurnRequestResult } from './code-mode-turn-changes.js';
import type { ReviewActionResult } from './code-mode-review-actions.js';
import type { SessionHistoryResult } from './code-mode-session-history.js';
import type { CommitFiles } from '../shared/utils/sessionChangesModel.js';

const LOOPBACK = '127.0.0.1';
/** How long an event waits for the extension to (re)connect. */
export const EVENT_HOLD_MS = 15_000;
/** Comment lines that keep an idle stream from looking dead. */
const KEEPALIVE_MS = 25_000;

export interface EditorBridgeTarget {
  sessionId: string;
  hubUrl: string;
  projectId: string;
}

export interface EditorBridgeDeps {
  /**
   * Focus the session's window with its panel on `tab`, opened on `target`
   * when given; false when it has no window.
   */
  focusPanelTab(sessionId: string, tab: EditorPanelTab, target?: EditorPanelTarget): boolean;
  loadContext(target: EditorBridgeTarget): Promise<EditorSessionContext>;
  /** Hand an editor selection to the session's panel composer. */
  sendSelection?(
    sessionId: string,
    selection: EditorSelection,
  ): { ok: true } | { ok: false; error: 'no-window' | 'no-panel'; message: string };
  /** Put a prompt for the session agent into the panel composer and focus it. */
  askAgent?(
    sessionId: string,
    prompt: AgentPrompt,
  ): { ok: true } | { ok: false; error: 'no-window' | 'no-panel'; message: string };
  /** Replying to and disputing reviewer findings, and reading the reviewed commit's files. */
  review?: {
    reply(
      target: EditorBridgeTarget,
      findingId: string,
      kind: ShipFindingReplyKind,
      body: string,
    ): Promise<ReviewActionResult<ShipFindingReply>>;
    reviewedFile(
      sessionId: string,
      commit: string,
      path: string,
    ): Promise<ReviewActionResult<TurnFileContent>>;
  };
  /** The Agent changes view: recent turns, turn-start content, discarding a file. */
  turns?: {
    list(sessionId: string): Promise<TurnRequestResult<TurnChangesSummary[]>>;
    file(
      sessionId: string,
      turnId: string,
      path: string,
      at?: TurnFileMoment,
    ): Promise<TurnRequestResult<TurnFileContent>>;
    discard(sessionId: string, turnId: string, path: string): Promise<TurnRequestResult<null>>;
    /** `git init` in the session's folder, for a folder that is not a repository. */
    initRepo?(sessionId: string): Promise<TurnRequestResult<null>>;
  };
  /** The Session view: commits and committed changes, read from the session's Hub. */
  sessionHistory?: {
    history(target: EditorBridgeTarget): Promise<SessionHistoryResult<SessionHistory>>;
    commitFiles(
      target: EditorBridgeTarget,
      sha: string,
    ): Promise<SessionHistoryResult<CommitFiles>>;
  };
  /** The session's Finalize state, as main follows it on the session's Hub. */
  shipState?: {
    /** Null when there is no state yet (the Hub has not answered). */
    current(sessionId: string): Promise<ShipState | null>;
    /** The extension opened its event stream (it started or reconnected). */
    replay(sessionId: string): void;
  };
  /** The session's epic progress, as main follows it on the session's Hub. */
  epicProgress?: {
    /** Null when the session is not followed. */
    current(sessionId: string): Promise<EpicProgress | null>;
    /** Read the Hub now (bursts share one read). */
    refresh(sessionId: string): Promise<void>;
    /** The extension opened its event stream (it started or reconnected). */
    replay(sessionId: string): void;
  };
  /** The automated turn running on the session here, if any. */
  automatedTurn?: {
    /** False when no automated turn runs on the session. */
    stop(sessionId: string): boolean;
    /** The extension opened its event stream (it started or reconnected). */
    replay(sessionId: string): void;
  };
  /** Start and cancel the session's Finalize run on its Hub. */
  finalize?: {
    start(
      target: EditorBridgeTarget,
      level: FinalizeLevel,
      engine?: { engine: string; remember: boolean } | null,
    ): Promise<EditorFinalizeResult>;
    cancel(target: EditorBridgeTarget): Promise<EditorFinalizeResult>;
  };
  /** On-demand reviews of the session's current changes, on its Hub. */
  onDemandReview?: {
    start(
      target: EditorBridgeTarget,
      opts?: { engine?: string; rememberEngine?: boolean; baseBranch?: string | null },
    ): Promise<EditorReviewResult>;
    cancel(target: EditorBridgeTarget): Promise<EditorReviewResult>;
    branches?(target: EditorBridgeTarget, query?: string): Promise<EditorBranchesResult>;
  };
  /** The model gateway for editor AI requests; `windowKey` is per window. */
  ai?: {
    stream(call: AiStreamCall): Promise<AiStreamResult>;
    cancelWindow(windowKey: string): void;
  };
  /** Show Settings, AI providers in the desktop app; false when it could not open. */
  openAiProviders?(): Promise<boolean>;
  /** Which editor AI purposes have a provider set up; read without a model request. */
  aiProviders?(): AiProvidersReady;
  /** The extension's answer to a `refQuery` event; false when no search waits for it. */
  editorState?(target: EditorBridgeTarget, state: CodeEditorState): void;
  refAnswer?(sessionId: string, answer: RefAnswer): boolean;
  /** The extension's answer to an `unsavedQuery` event; false when no query waits for it. */
  unsavedAnswer?(sessionId: string, answer: UnsavedAnswer): boolean;
  /** Close the session's Code mode window through its unsaved files check. */
  closeWindow?(sessionId: string): boolean;
  log?: (message: string) => void;
  newToken?: () => string;
  holdMs?: number;
}

export type EditorPushResult = { ok: true } | { ok: false; error: string };

interface PendingEvent {
  id: string;
  body: EditorBridgeEventBody;
  resolve(result: EditorPushResult): void;
  timer: ReturnType<typeof setTimeout>;
  /** The stream it was last written to; null until written, or after that stream dropped. */
  sentTo: http.ServerResponse | null;
}

export interface EditorBridgeRegistration {
  /** Workspace settings for the window's editor; resolves once the bridge is listening. */
  settings: Promise<Record<string, string>>;
  revoke(): void;
}

export interface EditorBridgeReply {
  status: number;
  body: EditorBridgeResponse;
}

function fail(
  status: number,
  error: Extract<EditorBridgeResponse, { ok: false }>['error'],
  message: string,
): EditorBridgeReply {
  return { status, body: { ok: false, error, message } };
}

function sameToken(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function bearerToken(header: string | undefined): string | null {
  const match = /^Bearer\s+(\S+)$/i.exec(header ?? '');
  return match ? match[1] : null;
}

export function createEditorBridge(deps: EditorBridgeDeps) {
  const log = deps.log ?? (() => {});
  const newToken = deps.newToken ?? (() => randomBytes(32).toString('hex'));
  const holdMs = deps.holdMs ?? EVENT_HOLD_MS;
  const registrations = new Map<string, EditorBridgeTarget>();
  // Per token: open event streams (newest last) and events not yet acked.
  const streams = new Map<string, http.ServerResponse[]>();
  const pending = new Map<string, PendingEvent[]>();
  // Per token: editor AI requests streaming right now.
  const aiRequests = new Map<string, Set<AbortController>>();
  let eventSeq = 0;
  let server: http.Server | null = null;
  let listening: Promise<number> | null = null;

  function registrationFor(
    token: string | null,
  ): { token: string; target: EditorBridgeTarget } | null {
    if (!token) return null;
    for (const [known, target] of registrations) {
      if (sameToken(known, token)) return { token: known, target };
    }
    return null;
  }

  function targetFor(token: string | null): EditorBridgeTarget | null {
    return registrationFor(token)?.target ?? null;
  }

  function live(res: http.ServerResponse): boolean {
    return !res.writableEnded && !res.destroyed;
  }

  function newestStream(token: string): http.ServerResponse | null {
    const open = (streams.get(token) ?? []).filter(live);
    streams.set(token, open);
    return open[open.length - 1] ?? null;
  }

  function writeEvent(res: http.ServerResponse, p: PendingEvent): void {
    const event: EditorBridgeEvent = { ...p.body, id: p.id };
    res.write(`data: ${JSON.stringify(event)}\n\n`);
    p.sentTo = res;
  }

  /** Resolve and drop the pending events `pick` answers for. */
  function settle(token: string, pick: (p: PendingEvent) => EditorPushResult | null): void {
    const queue = pending.get(token);
    if (!queue) return;
    const rest: PendingEvent[] = [];
    for (const p of queue) {
      const result = pick(p);
      if (result) {
        clearTimeout(p.timer);
        p.resolve(result);
      } else rest.push(p);
    }
    if (rest.length) pending.set(token, rest);
    else pending.delete(token);
  }

  /** (Re)send every pending event not out on a live stream to the newest one. */
  function flush(token: string): void {
    const res = newestStream(token);
    if (!res) return;
    for (const p of pending.get(token) ?? []) {
      if (!p.sentTo || !live(p.sentTo)) writeEvent(res, p);
    }
  }

  /**
   * Send an event to a session's extension. Resolves once the extension acks
   * it; an event written to a stream that drops before the ack is sent again
   * on the next one, so a reload in between loses nothing.
   */
  function push(sessionId: string, body: EditorBridgeEventBody): Promise<EditorPushResult> {
    const token = [...registrations].find(([, t]) => t.sessionId === sessionId)?.[0];
    if (!token) {
      return Promise.resolve({
        ok: false,
        error: 'The Code mode window for this session is closed.',
      });
    }
    return pushTo(token, body);
  }

  /** Send an event to every open window's extension, e.g. a desktop-wide settings change. */
  function broadcast(body: EditorBridgeEventBody): void {
    for (const token of registrations.keys()) void pushTo(token, body);
  }

  function pushTo(token: string, body: EditorBridgeEventBody): Promise<EditorPushResult> {
    return new Promise((resolve) => {
      const id = `e${++eventSeq}`;
      const entry: PendingEvent = {
        id,
        body,
        resolve,
        sentTo: null,
        timer: setTimeout(() => {
          settle(token, (p) =>
            p === entry
              ? {
                  ok: false,
                  error:
                    'The editor did not answer. Wait for it to finish loading, then try again.',
                }
              : null,
          );
        }, holdMs),
      };
      entry.timer.unref?.();
      pending.set(token, [...(pending.get(token) ?? []), entry]);
      flush(token);
    });
  }

  function openStream(token: string, req: http.IncomingMessage, res: http.ServerResponse): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    });
    res.write(': connected\n\n');
    streams.set(token, [...(streams.get(token) ?? []), res]);
    const keepalive = setInterval(() => {
      if (live(res)) res.write(': keepalive\n\n');
    }, KEEPALIVE_MS);
    keepalive.unref?.();
    let dropped = false;
    const drop = () => {
      if (dropped) return;
      dropped = true;
      clearInterval(keepalive);
      streams.set(
        token,
        (streams.get(token) ?? []).filter((r) => r !== res),
      );
      for (const p of pending.get(token) ?? []) if (p.sentTo === res) p.sentTo = null;
      flush(token);
    };
    req.on('close', drop);
    res.on('close', drop);
    flush(token);
    const sessionId = registrations.get(token)?.sessionId;
    if (sessionId) {
      deps.shipState?.replay(sessionId);
      deps.epicProgress?.replay(sessionId);
      deps.automatedTurn?.replay(sessionId);
    }
    if (deps.aiProviders) {
      try {
        void pushTo(token, { type: 'aiProviders', state: deps.aiProviders() });
      } catch (err) {
        log(`Could not read AI provider settings: ${errorText(err)}`);
      }
    }
  }

  /** Handle one message; exported through the bridge for tests. */
  async function handle(rawToken: string | null, raw: unknown): Promise<EditorBridgeReply> {
    const target = targetFor(rawToken);
    if (!target) return fail(401, 'unauthorized', 'Missing or unknown bridge token.');
    const parsed = parseEditorBridgeRequest(raw);
    if (!parsed.ok) return fail(400, 'bad-request', parsed.message);
    const msg = parsed.value;
    if (msg.type === 'ack') {
      const token = registrationFor(rawToken)!.token;
      settle(token, (p) => (p.id === msg.id ? { ok: true } : null));
      return { status: 200, body: { ok: true } };
    }
    if (msg.type === 'editorState') {
      deps.editorState?.(target, msg.state);
      return { status: 200, body: { ok: true } };
    }
    if (msg.type === 'refAnswer') {
      // A late or superseded answer is fine: the picker has moved on.
      deps.refAnswer?.(target.sessionId, msg.answer);
      return { status: 200, body: { ok: true } };
    }
    if (msg.type === 'unsavedAnswer') {
      deps.unsavedAnswer?.(target.sessionId, msg.answer);
      return { status: 200, body: { ok: true } };
    }
    if (msg.type === 'closeWindow') {
      if (!deps.closeWindow?.(target.sessionId)) {
        return fail(404, 'no-window', 'The Code mode window for this session is closed.');
      }
      return { status: 200, body: { ok: true } };
    }
    if (msg.type === 'context') {
      try {
        return { status: 200, body: { ok: true, context: await deps.loadContext(target) } };
      } catch (err) {
        return fail(502, 'unavailable', `Could not reach the Hub: ${errorText(err)}`);
      }
    }
    if (
      msg.type === 'turns' ||
      msg.type === 'turnFile' ||
      msg.type === 'discardFile' ||
      msg.type === 'initRepo'
    ) {
      if (!deps.turns) return fail(503, 'unavailable', 'Agent changes are not available.');
      const initRepo = deps.turns.initRepo;
      if (msg.type === 'initRepo' && !initRepo) {
        return fail(503, 'unavailable', 'Initializing a repository is not available.');
      }
      const result =
        msg.type === 'turns'
          ? await deps.turns.list(target.sessionId)
          : msg.type === 'turnFile'
            ? await deps.turns.file(target.sessionId, msg.turnId, msg.path, msg.at)
            : msg.type === 'discardFile'
              ? await deps.turns.discard(target.sessionId, msg.turnId, msg.path)
              : await initRepo!(target.sessionId);
      if (!result.ok) {
        const status = {
          'no-window': 404,
          'no-turn': 404,
          'bad-request': 400,
          'not-git': 409,
          unavailable: 502,
        }[result.error];
        return fail(status, result.error, result.message);
      }
      const body: EditorBridgeResponse =
        msg.type === 'turns'
          ? { ok: true, turns: result.value as TurnChangesSummary[] }
          : msg.type === 'turnFile'
            ? { ok: true, file: result.value as TurnFileContent }
            : { ok: true };
      return { status: 200, body };
    }
    if (msg.type === 'sessionHistory' || msg.type === 'sessionCommitFiles') {
      if (!deps.sessionHistory)
        return fail(503, 'unavailable', 'Session history is not available.');
      if (msg.type === 'sessionHistory') {
        const result = await deps.sessionHistory.history(target);
        return result.ok
          ? { status: 200, body: { ok: true, history: result.value } }
          : fail(result.status, result.error, result.message);
      }
      const result = await deps.sessionHistory.commitFiles(target, msg.sha);
      return result.ok
        ? { status: 200, body: { ok: true, commitFiles: result.value } }
        : fail(result.status, result.error, result.message);
    }
    if (msg.type === 'shipState') {
      if (!deps.shipState) return fail(503, 'unavailable', 'Ship state is not available.');
      const state = await deps.shipState.current(target.sessionId);
      if (!state) {
        return fail(503, 'unavailable', 'The Hub has not answered for this session yet.');
      }
      return { status: 200, body: { ok: true, shipState: state } };
    }
    if (msg.type === 'openAiProviders') {
      if (!(await deps.openAiProviders?.().catch(() => false))) {
        return fail(503, 'unavailable', 'Could not open Settings in the desktop app.');
      }
      return { status: 200, body: { ok: true } };
    }
    if (msg.type === 'aiProviders') {
      if (!deps.aiProviders) return fail(503, 'unavailable', 'AI providers are not available.');
      try {
        return { status: 200, body: { ok: true, aiProviders: deps.aiProviders() } };
      } catch (err) {
        return fail(503, 'unavailable', `Could not read AI provider settings: ${errorText(err)}`);
      }
    }
    if (msg.type === 'stopAutomatedTurn') {
      if (!deps.automatedTurn?.stop(target.sessionId)) {
        return fail(404, 'no-turn', 'No automated turn is running on this session.');
      }
      return { status: 200, body: { ok: true } };
    }
    if (msg.type === 'startFinalize' || msg.type === 'cancelFinalize') {
      if (!deps.finalize) return fail(503, 'unavailable', 'Finalize is not available here.');
      const result =
        msg.type === 'startFinalize'
          ? await deps.finalize.start(
              target,
              msg.level,
              msg.reviewerEngine
                ? { engine: msg.reviewerEngine, remember: msg.rememberReviewerEngine === true }
                : null,
            )
          : await deps.finalize.cancel(target);
      if (result.ok) return { status: 200, body: { ok: true, finalize: result.value } };
      const status = {
        refused: 409,
        'no-run': 409,
        'run-in-progress': 409,
        unavailable: 502,
      }[result.error];
      return {
        status,
        body: {
          ok: false,
          error: result.error,
          message: result.message,
          ...(result.hubError ? { hubError: result.hubError } : {}),
        },
      };
    }
    if (msg.type === 'reviewBranches') {
      if (!deps.onDemandReview?.branches) {
        return fail(503, 'unavailable', 'On-demand reviews are not available here.');
      }
      const listed = await deps.onDemandReview.branches(target, msg.query);
      if (listed.ok) return { status: 200, body: { ok: true, branches: listed.value } };
      return {
        status: listed.error === 'refused' ? 409 : 502,
        body: {
          ok: false,
          error: listed.error,
          message: listed.message,
          ...(listed.hubError ? { hubError: listed.hubError } : {}),
        },
      };
    }
    if (msg.type === 'startReview' || msg.type === 'cancelReview') {
      if (!deps.onDemandReview) {
        return fail(503, 'unavailable', 'On-demand reviews are not available here.');
      }
      const base = msg.type === 'startReview' && msg.baseBranch !== undefined;
      const result =
        msg.type === 'startReview'
          ? msg.engine || base
            ? await deps.onDemandReview.start(target, {
                ...(msg.engine
                  ? { engine: msg.engine, rememberEngine: msg.rememberEngine === true }
                  : {}),
                ...(base ? { baseBranch: msg.baseBranch } : {}),
              })
            : await deps.onDemandReview.start(target)
          : await deps.onDemandReview.cancel(target);
      if (result.ok) {
        return {
          status: 200,
          body: {
            ok: true,
            review: result.value.review,
            ...(result.value.alreadyRunning ? { alreadyRunning: true } : {}),
          },
        };
      }
      const status = { refused: 409, 'no-review': 409, unavailable: 502 }[result.error];
      return {
        status,
        body: {
          ok: false,
          error: result.error,
          message: result.message,
          ...(result.hubError ? { hubError: result.hubError } : {}),
        },
      };
    }
    if (msg.type === 'epicProgress') {
      if (!deps.epicProgress) return fail(503, 'unavailable', 'Epic progress is not available.');
      if (msg.refresh) await deps.epicProgress.refresh(target.sessionId);
      const state = await deps.epicProgress.current(target.sessionId);
      if (!state) return fail(503, 'unavailable', 'This session is not followed on its Hub.');
      return { status: 200, body: { ok: true, epicProgress: state } };
    }
    if (msg.type === 'sendSelection') {
      if (!deps.sendSelection) return fail(503, 'unavailable', 'The panel cannot take selections.');
      const sent = deps.sendSelection(target.sessionId, msg.selection);
      return sent.ok ? { status: 200, body: { ok: true } } : fail(409, sent.error, sent.message);
    }
    if (msg.type === 'askAgent') {
      if (!deps.askAgent) return fail(503, 'unavailable', 'The panel cannot take messages.');
      const sent = deps.askAgent(target.sessionId, {
        prompt: msg.prompt,
        ...(msg.selection ? { selection: msg.selection } : {}),
        ...(msg.send ? { send: true as const } : {}),
      });
      return sent.ok ? { status: 200, body: { ok: true } } : fail(409, sent.error, sent.message);
    }
    if (
      msg.type === 'replyFinding' ||
      msg.type === 'disputeFinding' ||
      msg.type === 'reviewedFile'
    ) {
      if (!deps.review) return fail(503, 'unavailable', 'Review actions are not available.');
      if (msg.type === 'reviewedFile') {
        const file = await deps.review.reviewedFile(target.sessionId, msg.commit, msg.path);
        return file.ok
          ? { status: 200, body: { ok: true, file: file.value } }
          : fail(reviewStatus(file.error), file.error, file.message);
      }
      const replied =
        msg.type === 'replyFinding'
          ? await deps.review.reply(target, msg.findingId, 'reply', msg.body)
          : await deps.review.reply(target, msg.findingId, 'dispute', msg.reason);
      return replied.ok
        ? { status: 200, body: { ok: true, reply: replied.value } }
        : fail(reviewStatus(replied.error), replied.error, replied.message);
    }
    // An explicit epic needs no lookup: the view already knows it exists.
    if (msg.tab === 'epic' && !msg.target) {
      // When the Hub can't be reached, open the tab anyway; the panel says if there is no epic.
      const context = await deps.loadContext(target).catch(() => null);
      if (context && !context.epicId) {
        return fail(409, 'no-epic', 'This session is not linked to an epic.');
      }
    }
    const focused = msg.target
      ? deps.focusPanelTab(target.sessionId, msg.tab, msg.target)
      : deps.focusPanelTab(target.sessionId, msg.tab);
    if (!focused) {
      return fail(404, 'no-window', 'The Code mode window for this session is closed.');
    }
    return { status: 200, body: { ok: true } };
  }

  async function onRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const send = (reply: EditorBridgeReply) => {
      res.writeHead(reply.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply.body));
    };
    const port = (server?.address() as AddressInfo | null)?.port;
    const isEvents = req.method === 'GET' && req.url === EDITOR_BRIDGE_EVENTS_PATH;
    const isMessage = req.method === 'POST' && req.url === EDITOR_BRIDGE_PATH;
    const isAi = req.method === 'POST' && req.url === EDITOR_BRIDGE_AI_PATH;
    if (
      !(isEvents || isMessage || isAi) ||
      req.headers.origin !== undefined ||
      req.headers.host !== `${LOOPBACK}:${port}`
    ) {
      send(fail(403, 'unauthorized', 'Not an editor bridge request.'));
      req.resume();
      return;
    }
    const registration = registrationFor(bearerToken(req.headers.authorization));
    if (!registration) {
      send(fail(401, 'unauthorized', 'Missing or unknown bridge token.'));
      req.resume();
      return;
    }
    const token = registration.token;
    if (isEvents) {
      openStream(token, req, res);
      return;
    }
    const maxBytes = isAi ? EDITOR_BRIDGE_AI_MAX_BODY_BYTES : EDITOR_BRIDGE_MAX_BODY_BYTES;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > maxBytes) {
        send(fail(413, 'bad-request', 'Message too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk as Buffer);
    }
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      send(fail(400, 'bad-request', 'Body is not JSON.'));
      return;
    }
    if (isAi) {
      if (!deps.ai) {
        send(fail(503, 'unavailable', 'Editor AI is not available here.'));
        return;
      }
      // Revoked while the body was being read.
      if (!registrations.has(token)) {
        send(fail(401, 'unauthorized', 'Missing or unknown bridge token.'));
        return;
      }
      await streamAi(deps.ai, token, body, res);
      return;
    }
    send(await handle(token, body));
  }

  /** Run one AI request and stream its events on the response. */
  async function streamAi(
    ai: NonNullable<EditorBridgeDeps['ai']>,
    token: string,
    body: unknown,
    res: http.ServerResponse,
  ): Promise<void> {
    res.socket?.setNoDelay(true);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
    const controller = new AbortController();
    const running = aiRequests.get(token) ?? new Set<AbortController>();
    aiRequests.set(token, running);
    running.add(controller);
    // The extension cancels by closing the connection.
    res.on('close', () => {
      if (!res.writableFinished) controller.abort();
    });
    const write = (event: AiStreamEvent) => {
      if (live(res)) res.write(`data: ${JSON.stringify(event)}\n\n`);
    };
    try {
      const result = await ai.stream({
        windowKey: token,
        request: body,
        signal: controller.signal,
        onDelta: (text) => write({ type: 'delta', text }),
      });
      write(
        result.ok
          ? {
              type: 'done',
              finishReason: result.finishReason,
              usage: result.usage,
              provider: result.provider,
              model: result.model,
            }
          : { type: 'error', error: result.error },
      );
    } finally {
      running.delete(controller);
      if (running.size === 0 && aiRequests.get(token) === running) aiRequests.delete(token);
      if (live(res)) res.end();
    }
  }

  /** Cancel a window's AI requests: its token was revoked or the bridge is closing. */
  function cancelAi(token: string): void {
    for (const c of aiRequests.get(token) ?? []) c.abort();
    aiRequests.delete(token);
    deps.ai?.cancelWindow(token);
  }

  function listen(): Promise<number> {
    listening ??= new Promise<number>((resolve, reject) => {
      const s = http.createServer((req, res) => {
        onRequest(req, res).catch((err: unknown) => {
          log(`[editor-bridge] ${errorText(err)}`);
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
      });
      s.on('error', reject);
      s.listen(0, LOOPBACK, () => {
        server = s;
        s.unref();
        resolve((s.address() as AddressInfo).port);
      });
    }).catch((err: unknown) => {
      listening = null;
      throw err;
    });
    return listening;
  }

  function register(target: EditorBridgeTarget): EditorBridgeRegistration {
    const token = newToken();
    registrations.set(token, target);
    return {
      settings: listen().then((port) => ({
        [EDITOR_BRIDGE_SETTINGS.port]: String(port),
        [EDITOR_BRIDGE_SETTINGS.token]: token,
        [EDITOR_BRIDGE_SETTINGS.sessionId]: target.sessionId,
      })),
      revoke: () => {
        registrations.delete(token);
        cancelAi(token);
        for (const res of streams.get(token) ?? []) res.end();
        streams.delete(token);
        settle(token, () => ({
          ok: false,
          error: 'The Code mode window for this session is closed.',
        }));
      },
    };
  }

  function close(): Promise<void> {
    for (const token of [...registrations.keys()]) {
      cancelAi(token);
      for (const res of streams.get(token) ?? []) res.end();
      settle(token, () => ({ ok: false, error: 'Agent Hub is shutting down.' }));
    }
    streams.clear();
    registrations.clear();
    const s = server;
    server = null;
    listening = null;
    return new Promise((resolve) => (s ? s.close(() => resolve()) : resolve()));
  }

  /** Whether the session's extension has its events stream open right now. */
  function connected(sessionId: string): boolean {
    for (const [token, t] of registrations) {
      if (t.sessionId === sessionId && newestStream(token)) return true;
    }
    return false;
  }

  return {
    register,
    handle,
    push,
    broadcast,
    connected,
    close,
    port: () => (server?.address() as AddressInfo | null)?.port,
  };
}

export type EditorBridge = ReturnType<typeof createEditorBridge>;

function reviewStatus(error: Extract<ReviewActionResult<unknown>, { ok: false }>['error']): number {
  return { refused: 409, unavailable: 502, 'no-window': 404, 'no-turn': 404 }[error];
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Reads the session's linked card and epic from its Hub with the stored key.
 * Only Hub data comes back; nothing from the laptop is sent.
 */
export function createHubSessionContextLoader(deps: {
  getKey(hubUrl: string): string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}) {
  const fetchImpl = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 10_000;

  async function getJson(url: string, key: string): Promise<Record<string, unknown>> {
    const res = await fetchImpl(url, {
      headers: { Accept: 'application/json', 'X-API-Key': key },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
    const body = (await res.json()) as unknown;
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  }

  return async function loadContext(target: EditorBridgeTarget): Promise<EditorSessionContext> {
    const key = deps.getKey(target.hubUrl);
    const base = `${target.hubUrl.replace(/\/+$/, '')}/api/sessions/${encodeURIComponent(
      target.sessionId,
    )}`;
    const [session, summary] = await Promise.all([
      getJson(base, key),
      getJson(`${base}/summary`, key),
    ]);
    const linked = summary.linkedCard as { id?: unknown; title?: unknown } | null | undefined;
    const card =
      linked && typeof linked.id === 'string' && linked.id
        ? {
            id: linked.id,
            shortId: shortCardId(linked.id),
            title: typeof linked.title === 'string' ? linked.title : '',
          }
        : null;
    const epicId =
      typeof session.linked_epic_id === 'string' && session.linked_epic_id
        ? session.linked_epic_id
        : null;
    const finalizeLevel = isFinalizeLevel(session.finalize_automation)
      ? session.finalize_automation
      : null;
    return { sessionId: target.sessionId, card, epicId, finalizeLevel };
  };
}

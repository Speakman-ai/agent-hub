import { noteBroadcastForOrchestrateAutoStart } from './orchestrate-auto-start.js';
import { getMembershipRole } from './memberships-store.js';
import { noteBroadcastForEpicManager } from './epic-manager.js';
import {
  buildNeedsInputSnapshot,
  noteBroadcastForNeedsInput,
  SESSION_NEEDS_INPUT_SNAPSHOT_EVENT,
} from './session-needs-input.js';
import { WebSocketServer, WebSocket as WsClient } from 'ws';
import { isUpgradeClaimed } from './upgrade-claim.js';
import type { Server } from 'http';
import type { IncomingMessage } from 'http';
import { stampWsPersonSender, wsFrameFromPerson } from './ws-person-sender.js';
import { authenticateWsDetailed, isLocalBundledServer } from './auth.js';
import { clientChatFrameForHandleChat } from './ws-chat-frame.js';
import {
  mayNameMachine,
  redactForeignMachines,
  sessionScope,
  type KnownMachine,
} from './desktop-runner/machine-privacy.js';
import { stmts } from './db.js';
import {
  userOwnsSession,
  getSessionOwner,
  isReviewerSession,
  setWsAuthSpawnSessionId,
  setWsAuthViaAgentKey,
  setWsAuthUserId,
  setWsClientMachineId,
  parseWsClientMachineId,
  getWsAuthUserId,
  setWsAuthVisibility,
  getWsAuthVisibility,
  type AuthStampedWs,
  type WsVisibilityStamp,
} from './session-ownership.js';
import { handleBroadcastForNotifications } from './notification-fanout.js';
import { isChatTriggerSourceType, routeBroadcastToChatTriggers } from './chat-trigger-router.js';
import { resolveProjectIdFromEvent } from './event-project-resolver.js';
import { shouldDeliverBroadcast, type BroadcastFilterDeps } from './broadcast-filter.js';
import { createSidebarBroadcastTagger } from './session-sidebar.js';
import { createHiddenSessionCheck } from './hidden-sessions.js';
import { buildBackgroundShellSnapshot } from './background-shells/background-shell-snapshot.js';
import type { WebSocketDeps, BroadcastFn, MessageQueueRow } from './types.js';
import { buildActiveTasksSnapshotLenient } from './active-tasks.js';
import { buildAwaitingInputSnapshotLenient } from './awaiting-input.js';
import { buildPreviewSnapshotEvents } from './preview/preview-snapshot.js';
import { buildFinalizeSnapshotEvents } from './finalize/finalize-snapshot.js';
import { subscribeToJob, isJobFinished } from './provisioning/orchestrator.js';
import {
  SNAPSHOTS_RESYNC_FRAME,
  type LinkedSnapshotType,
  type RelayDeliveryOptions,
} from './hub-gateway-ws.js';
import { gatewayHubOfProject } from './hub-gateway.js';
import { relayedSessionId } from './hub-gateway-ws.js';
import { ACTIVE_PROJECT_FRAME, HUB_LEVEL_EVENT_TYPES } from '../shared/utils/hubLevelSurfaces.js';

function isSharedReadableSession(sessionId: string): boolean {
  return isReviewerSession(sessionId);
}
import { parsePreviewProxySessionId } from './preview/preview-proxy.js';
import { parseTerminalWebSocketSessionId } from './terminal/terminal-websocket.js';
import { parseBrowserScreencastWebSocketSessionId } from './browser-screencast-websocket.js';
import { parseQaWatchWebSocketSessionId } from './finalize/qa-watch-websocket.js';
import { isDesktopRunnerWebSocketPath } from './desktop-runner/hub-websocket.js';
import { isChromeExtensionWebSocketPath } from './chrome-extension/websocket.js';
import { canViewProject } from './project-visibility.js';
import {
  queryLogRecordsSince,
  queryLogTailSeed,
  type LogRecordRow,
  type LogTailSeed,
} from './logs/logs-db.js';
import { MAX_QUERY_LIMIT } from './logs/logs-schema.js';
import { serializeLogRecord } from './logs/log-record-api.js';
import { subscribeLogTail } from './logs/log-tail.js';
import { incLogMetric } from './logs/log-metrics.js';

/** Per-client cap: a slow subscriber can never grow an unbounded JS queue. */
/**
 * Events about state on this machine (background shells, the dev preview),
 * which a runner session still sends to the window from its local row. The
 * terminal has its own socket and sends nothing through `broadcast`.
 */
export const MACHINE_OWNED_EVENT_TYPES: ReadonlySet<string> = new Set([
  'background_shell_update',
  'background_shell_log',
  'background-shells-snapshot',
  'agenthub_preview',
]);

export const MAX_LOG_TAIL_BUFFER_RECORDS = 1_000;
/** Stop calling ws.send when the underlying socket is already backpressured. */
export const MAX_LOG_TAIL_SOCKET_BUFFERED_BYTES = 1_000_000;
const LOG_TAIL_SEND_BATCH = 100;

interface LogTailSubscription {
  projectId: string;
  records: LogRecordRow[];
  scheduled: boolean;
  /** Live records queue here until every reconnect-backfill page is sent. */
  backfillInProgress: boolean;
  /**
   * Optional lower bound (nanoseconds) on the initial backfill window. Bounds
   * the seed to recent records so the Live view does not replay the entire
   * retained history oldest-first. Undefined = full history (client picked
   * "All time").
   */
  sinceUnixNano?: number;
}

/**
 * Match `/api/provisioning/<jobId>/events` and return the jobId. Returns
 * null if the URL is not a provisioning subscription — callers fall
 * through to the normal agent-chat connection handler.
 */
export function parseProvisioningPath(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  // Strip query string; we don't consult it here.
  const pathOnly = rawUrl.split('?')[0] ?? '';
  const m = pathOnly.match(/^\/api\/provisioning\/([^/]+)\/events\/?$/);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]!);
  } catch {
    return null;
  }
}

/**
 * Parse the `?since=<seq>` query parameter from a provisioning WS URL.
 * Returns the non-negative integer seq, or `null` if absent/invalid.
 * Callers use this to resume a dropped stream without re-processing
 * already-received events. Malformed / negative / non-integer values
 * are treated as absent rather than errors — the server just replays
 * the whole buffer, which is a safe degradation.
 */
export function parseProvisioningSince(rawUrl: string | undefined): number | null {
  if (!rawUrl) return null;
  const qIndex = rawUrl.indexOf('?');
  if (qIndex < 0) return null;
  const query = rawUrl.slice(qIndex + 1);
  let since: string | null = null;
  for (const part of query.split('&')) {
    const [k, v] = part.split('=', 2);
    if (k === 'since') {
      since = v ?? '';
      break;
    }
  }
  if (since == null || since === '') return null;
  try {
    const decoded = decodeURIComponent(since);
    if (decoded === '') return null;
    const n = Number(decoded);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) return null;
    return n;
  } catch {
    return null;
  }
}

export default function createWebSocket(
  server: Server,
  deps: WebSocketDeps,
): {
  wss: WebSocketServer;
  broadcast: BroadcastFn;
  deliverRelayed: (data: Record<string, unknown>, opts?: RelayDeliveryOptions) => void;
} {
  // Route upgrades explicitly instead of letting `ws` claim every path on the
  // HTTP server. The terminal channel and preview HMR proxy have their own
  // upgrade handlers; a `{server}` WebSocketServer would also call
  // `handleUpgrade` for those sockets, causing the classic "handleUpgrade was
  // called more than once" crash after the dedicated handler accepted them.
  const wss = new WebSocketServer({ noServer: true });
  const handleChatUpgrade = (
    request: IncomingMessage,
    socket: import('node:stream').Duplex,
    head: Buffer,
  ): void => {
    if (
      isUpgradeClaimed(request) ||
      parsePreviewProxySessionId(request.url) ||
      parseTerminalWebSocketSessionId(request.url) ||
      parseBrowserScreencastWebSocketSessionId(request.url) ||
      parseQaWatchWebSocketSessionId(request.url) ||
      isDesktopRunnerWebSocketPath(request.url) ||
      isChromeExtensionWebSocketPath(request.url)
    ) {
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  };
  server.on('upgrade', handleChatUpgrade);
  wss.on('close', () => server.off('upgrade', handleChatUpgrade));

  const {
    getProjects,
    handleChat,
    handleCancel,
    handleDequeue,
    handleEditQueueItem,
    handleDesignChat,
    handleDesignCancel,
    getPreviewSnapshotRuntime,
    getBackgroundShellSnapshotRuntime,
    subscribeLogTail: subscribeCommittedLogs = subscribeLogTail,
    hubGateway,
    isRunnerSession,
  } = deps;

  // The writer invokes this only after its SQLite transaction commits. One
  // listener fans records to the matching project subscriptions, each with an
  // independent bounded queue so one stalled browser cannot affect another.
  const tailSubscriptions = new WeakMap<WsClient, LogTailSubscription>();
  const unsubscribeLogTail = subscribeCommittedLogs((records) => {
    for (const client of wss.clients) {
      const sub = tailSubscriptions.get(client as WsClient);
      if (!sub || client.readyState !== WsClient.OPEN) continue;
      // Bound the live push by the subscription's window as well as its
      // project. A newly-committed row is NOT necessarily inside the window: a
      // source flushing a backlog commits rows whose event times are hours old,
      // and pushing those into a "Last hour" view drops ancient records at the
      // top of a bounded tail. The seed and "Load older" both honour the
      // window, so the live path has to as well or the view is only bounded
      // until the next delayed batch lands.
      const matching = records.filter(
        (record) =>
          record.project_id === sub.projectId &&
          (sub.sinceUnixNano == null || record.time_unix_nano >= sub.sinceUnixNano),
      );
      if (matching.length === 0) continue;
      sub.records.push(...matching);
      if (sub.records.length > MAX_LOG_TAIL_BUFFER_RECORDS) {
        const overflow = sub.records.length - MAX_LOG_TAIL_BUFFER_RECORDS;
        // Do not advance the cursor past rows we could not deliver. Closing
        // preserves the client's last durable cursor, so its reconnect
        // backfill can recover this whole batch without a permanent gap.
        requireLogTailRecovery(
          client as WsClient,
          sub,
          overflow,
          'Log tail queue overflow; reconnect to recover',
        );
        continue;
      }
      // A live cursor must never overtake an incomplete older backfill. Queue
      // it until `streamLogTailBackfill` reaches nextCursor=null.
      if (!sub.backfillInProgress) scheduleLogTailFlush(client as WsClient, sub);
    }
  });

  function scheduleLogTailFlush(ws: WsClient, sub: LogTailSubscription): void {
    if (sub.scheduled) return;
    sub.scheduled = true;
    queueMicrotask(() => {
      sub.scheduled = false;
      flushLogTail(ws, sub);
    });
  }

  function flushLogTail(ws: WsClient, sub: LogTailSubscription): void {
    if (tailSubscriptions.get(ws) !== sub || ws.readyState !== WsClient.OPEN) return;
    if (sub.backfillInProgress) return;
    if (sub.records.length === 0) return;
    if (ws.bufferedAmount > MAX_LOG_TAIL_SOCKET_BUFFERED_BYTES) {
      // A successful `send` is no longer possible within our memory bound.
      // Closing with 1013 tells the client to reconnect; its durable cursor
      // then replays every committed row through the backfill query. Merely
      // clearing this queue would leave a quiet, permanent gap if the burst
      // ended before a later frame could report `dropped`.
      requireLogTailRecovery(
        ws,
        sub,
        sub.records.length,
        'Log tail backpressure; reconnect to recover',
      );
      return;
    }
    const records = sub.records.splice(0, LOG_TAIL_SEND_BATCH);
    try {
      ws.send(
        JSON.stringify({
          type: 'logs_tail',
          projectId: sub.projectId,
          records: records.map(serializeLogRecord),
          cursor: records[records.length - 1]!.id,
          dropped: 0,
        }),
      );
    } catch {
      requireLogTailRecovery(
        ws,
        sub,
        records.length + sub.records.length,
        'Log tail send failed; reconnect to recover',
      );
      return;
    }
    if (sub.records.length > 0) scheduleLogTailFlush(ws, sub);
  }

  /**
   * Announce a bounded-tail loss when the transport can still accept a tiny
   * control frame, then force the standard reconnect/backfill recovery path.
   * The control frame deliberately has no replacement cursor: clients must
   * keep their last received durable cursor instead of skipping the loss.
   */
  function requireLogTailRecovery(
    ws: WsClient,
    sub: LogTailSubscription,
    dropped: number,
    reason: string,
  ): void {
    tailSubscriptions.delete(ws);
    // One forced-recovery event = one WebSocket drop for the health gauge
    // (decision LOG-SCOPE). Counted regardless of whether the closing control
    // frame reaches the peer — the subscriber is dropped either way.
    incLogMetric('wsDrops');
    if (ws.readyState !== WsClient.OPEN) return;
    try {
      ws.send(
        JSON.stringify({
          type: 'logs_tail_recovery_required',
          projectId: sub.projectId,
          dropped,
        }),
      );
    } catch {
      // Still close below: the client reconnects with its pre-loss cursor.
    }
    try {
      ws.close(1013, reason);
    } catch {
      // Peer already disconnected; no retained queue remains.
    }
  }

  /** Release the queued live records once backfill/seed has been dispatched. */
  function finishLogTailBackfill(ws: WsClient, sub: LogTailSubscription): void {
    if (tailSubscriptions.get(ws) !== sub) return;
    sub.backfillInProgress = false;
    if (sub.records.length > 0) scheduleLogTailFlush(ws, sub);
  }

  /**
   * Seed a *fresh* subscribe from the newest end of the window in a single
   * frame, instead of draining the window oldest-first.
   *
   * Draining forward from a cursor is correct for a reconnect (the client is
   * missing a contiguous range, so every committed row must arrive) but wrong
   * for a first subscribe: on a busy project it streams the entire retention
   * window into the browser oldest-first, so the Live view sits on hours-old
   * records until the whole replay finishes. The tail is what the user asked
   * for, so send the tail; `Load older` pages backwards on demand.
   *
   * This is **lossy by construction**: it drops everything older than the
   * newest `MAX_QUERY_LIMIT` in the window and reports `nextCursor: null`. It
   * therefore runs only when the subscriber explicitly asked for a seed
   * (`seed: true`), never when the server merely observes `cursor === 0`; see
   * the `logs_subscribe` handler.
   */
  function seedLogTail(ws: WsClient, sub: LogTailSubscription, cursor: number): void {
    let seed: LogTailSeed;
    try {
      seed = queryLogTailSeed(sub.projectId, MAX_QUERY_LIMIT, sub.sinceUnixNano);
    } catch {
      requireLogTailRecovery(
        ws,
        sub,
        sub.records.length,
        'Log tail seed failed; reconnect to recover',
      );
      return;
    }
    // `seed.cursor` is the project's max committed ingest id at seed time, NOT
    // the max id among the rows we are sending. The event-time cutoff excludes
    // rows that can hold much higher ids (a delayed batch ingested late with old
    // event times sits entirely above the seed page), so reporting the page's
    // max would leave the client resubscribing below them and the next
    // reconnect would drain `id > cursor` and splice those already-known,
    // old-event-time rows into the live tail as if they were new. Everything
    // already ingested has been considered; excluded rows come back through the
    // event-time "Load older" path, which is the only path that positions them
    // correctly anyway. `Math.max` keeps the advance monotonic against the
    // cursor the client sent.
    const seedCursor = Math.max(cursor, seed.cursor);
    try {
      ws.send(
        JSON.stringify({
          type: 'logs_tail_backfill',
          projectId: sub.projectId,
          records: seed.records.map(serializeLogRecord),
          cursor: seedCursor,
          nextCursor: null,
        }),
      );
    } catch {
      requireLogTailRecovery(
        ws,
        sub,
        sub.records.length,
        'Log tail seed send failed; reconnect to recover',
      );
      return;
    }
    finishLogTailBackfill(ws, sub);
  }

  /**
   * Drain every bounded `id > cursor` page before releasing queued live
   * records. Yielding between pages keeps the event loop responsive; records
   * that arrive while yielded remain bounded in `sub.records` and can never
   * advance the live cursor ahead of the undispatched middle pages.
   */
  async function streamLogTailBackfill(
    ws: WsClient,
    sub: LogTailSubscription,
    initialCursor: number,
    seedRequested: boolean,
  ): Promise<void> {
    if (tailSubscriptions.get(ws) !== sub || ws.readyState !== WsClient.OPEN) return;
    if (seedRequested) {
      seedLogTail(ws, sub, initialCursor);
      return;
    }
    let cursor = initialCursor;
    while (tailSubscriptions.get(ws) === sub && ws.readyState === WsClient.OPEN) {
      if (ws.bufferedAmount > MAX_LOG_TAIL_SOCKET_BUFFERED_BYTES) {
        requireLogTailRecovery(
          ws,
          sub,
          sub.records.length,
          'Log tail backfill backpressure; reconnect to recover',
        );
        return;
      }
      let page: ReturnType<typeof queryLogRecordsSince>;
      try {
        page = queryLogRecordsSince(sub.projectId, cursor, MAX_QUERY_LIMIT, sub.sinceUnixNano);
      } catch {
        requireLogTailRecovery(
          ws,
          sub,
          sub.records.length,
          'Log tail backfill failed; reconnect to recover',
        );
        return;
      }
      try {
        ws.send(
          JSON.stringify({
            type: 'logs_tail_backfill',
            projectId: sub.projectId,
            records: page.records.map(serializeLogRecord),
            cursor: page.records.length > 0 ? page.records[page.records.length - 1]!.id : cursor,
            nextCursor: page.nextCursor,
          }),
        );
      } catch {
        requireLogTailRecovery(
          ws,
          sub,
          sub.records.length,
          'Log tail backfill send failed; reconnect to recover',
        );
        return;
      }
      if (page.nextCursor == null) {
        finishLogTailBackfill(ws, sub);
        return;
      }
      cursor = page.nextCursor;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  // Per-broadcast: resolve the event's projectId (if any) and look it up
  // in the in-memory project list. Both lookups are cheap (resolver hits
  // a single SQLite prepared statement; findProject is an array find);
  // doing them once per broadcast and reusing across all recipients
  // amortises the cost across the fan-out.
  const findProjectLocal = (projectId: string) =>
    getProjects().find((p) => p.id === projectId) ?? null;

  // The project each desktop window shows (`active_project` frame). Hub-level
  // events follow it: a Hub's go to windows showing one of its projects, this
  // server's own to every other window.
  const activeProjectBySocket = new WeakMap<WsClient, string | null>();
  const activeHubOf = (client: WsClient): string | null =>
    gatewayHubOfProject(findProjectLocal, activeProjectBySocket.get(client));

  const broadcastFilterDeps: BroadcastFilterDeps = {
    resolveProjectId: resolveProjectIdFromEvent,
    findProject: findProjectLocal,
    getSessionOwner,
    isSharedReadableSession,
    isOrgMember: (userId, orgId) => getMembershipRole(userId, orgId) !== null,
  };

  const tagSidebarBroadcast = createSidebarBroadcastTagger((sessionId) => {
    const row = stmts?.getSession.get(sessionId) as
      | { sidebar_parent_id?: string | null }
      | undefined;
    return row?.sidebar_parent_id ?? null;
  });
  const isHiddenSessionBroadcast = createHiddenSessionCheck((sessionId) => {
    const row = stmts?.getSession.get(sessionId) as { hidden?: number | null } | undefined;
    return row?.hidden === 1;
  });

  // A Hub session run on this machine reaches the window through the Hub
  // relay (`deliverRelayed`). Its local runner row would otherwise stream the
  // same turn a second time, untagged. Only state that lives on this machine
  // stays local.
  const isRunnerSessionOnlyFromHub = (data: Record<string, unknown>): boolean => {
    if (!isRunnerSession) return false;
    if (typeof data.type === 'string' && MACHINE_OWNED_EVENT_TYPES.has(data.type)) return false;
    const sessionId = relayedSessionId(data);
    return !!sessionId && isRunnerSession(sessionId);
  };

  function broadcast(rawData: Record<string, unknown>): void {
    const data = tagSidebarBroadcast(rawData);
    const msg = JSON.stringify(data);
    if (data.suppressWebSocket !== true && !isRunnerSessionOnlyFromHub(data)) {
      const perViewer = viewerSerializer(data, msg);
      const hubLevel = typeof data.type === 'string' && HUB_LEVEL_EVENT_TYPES.has(data.type);
      wss.clients.forEach((client: WsClient) => {
        if (client.readyState !== WsClient.OPEN) return;
        if (hubLevel && activeHubOf(client)) return;
        const stamp = getWsAuthVisibility(client as AuthStampedWs);
        if (!shouldDeliverBroadcast(data, stamp, broadcastFilterDeps)) {
          return;
        }
        client.send(perViewer(stamp));
      });
    }
    // Fan out relevant broadcasts to the inbox and mobile clients. Fire-and-
    // forget: dispatch must never block the WebSocket hot path.
    //
    // Push recipients are filtered inside the fan-out:
    // private-project events go only to tokens whose user can view the
    // project (`filterTokensForBroadcastVisibility`), and session-scoped
    // events go only to the session owner's devices
    // (`filterTokensForSessionOwner`); unowned sessions keep the shared
    // fan-out.
    // Project chat triggers post into channels. Deferred so a trigger's own
    // chat broadcast never re-enters this fan-out mid-flight.
    if (isChatTriggerSourceType(data.type)) {
      queueMicrotask(() => {
        routeBroadcastToChatTriggers(data, { broadcast });
      });
    }
    // Questions, approvals, sign-ins and Finalize terminals can put a session
    // into (or take it out of) the "needs your input" state.
    noteBroadcastForNeedsInput(data, { stmts, broadcast });
    // A turn that ends with Orchestrate forward cards starts their countdown.
    noteBroadcastForOrchestrateAutoStart(data);
    // Worker outcomes and board changes reach the epic's manager thread.
    noteBroadcastForEpicManager(data);
    // A SideBar is answered in its panel; a phone push would deep-link to a
    // session no list shows.
    if (typeof data.sidebarParentId === 'string') return;
    // A digest's session is plumbing; its result is the channel post.
    if (isHiddenSessionBroadcast(data)) return;
    // Inbox rows, targeted `notification_created` events and Expo push all
    // come from this one step (notification-fanout.ts).
    void handleBroadcastForNotifications(data, { broadcast }).catch((err: unknown) => {
      console.error('[notifications] broadcast handler failed:', (err as Error).message);
    });
  }

  /**
   * Send a relayed event (a Hub-linked project's, see hub-gateway-ws.ts) to
   * the UI sockets. Unlike `broadcast` it runs none of the server-side
   * fan-out: notifications, triggers and the epic manager ran on the Hub.
   */
  function deliverRelayed(data: Record<string, unknown>, opts: RelayDeliveryOptions = {}): void {
    const msg = JSON.stringify(data);
    wss.clients.forEach((client: WsClient) => {
      if (client.readyState !== WsClient.OPEN) return;
      if (opts.activeHub !== undefined && activeHubOf(client) !== opts.activeHub) return;
      const stamp = getWsAuthVisibility(client as AuthStampedWs);
      if (!shouldDeliverBroadcast(data, stamp, broadcastFilterDeps)) return;
      client.send(msg);
    });
  }

  /**
   * A replace-the-world list snapshot of this server's own sessions for one
   * recipient. In the desktop app a Hub-linked project's are relayed
   * separately, tagged with their Hub, and the UI replaces each source's
   * sessions only with that source's snapshot (`hub-gateway-ws.ts`).
   */
  function listSnapshot(
    type: LinkedSnapshotType,
    stamp: WsVisibilityStamp | undefined,
  ): Record<string, unknown> | null {
    const visible = (sessionId: string) =>
      shouldDeliverBroadcast({ sessionId }, stamp, broadcastFilterDeps);
    // Each entry names its project, so a desktop gateway relaying this
    // snapshot knows which linked project a session is in without asking.
    const withProject = <T extends { sessionId: string }>(entries: T[]) =>
      entries.map((e) => {
        const projectId =
          (e as { projectId?: unknown }).projectId ??
          broadcastFilterDeps.resolveProjectId({ sessionId: e.sessionId });
        return projectId ? { ...e, projectId } : e;
      });
    if (type === 'active-tasks-snapshot') {
      return {
        type,
        tasks: withProject(
          buildActiveTasksSnapshotLenient(stmts!).filter((t) => visible(t.sessionId)),
        ),
      };
    }
    if (type === 'awaiting-input-snapshot') {
      return {
        type,
        items: withProject(
          buildAwaitingInputSnapshotLenient(stmts!).filter((i) => visible(i.sessionId)),
        ),
      };
    }
    if (type === SESSION_NEEDS_INPUT_SNAPSHOT_EVENT) {
      return {
        type,
        items: withProject(buildNeedsInputSnapshot(stmts!).filter((i) => visible(i.sessionId))),
      };
    }
    const shellRuntime = getBackgroundShellSnapshotRuntime?.();
    if (!shellRuntime) return null;
    const snapshot = buildBackgroundShellSnapshot(shellRuntime, stamp, broadcastFilterDeps);
    return { ...snapshot, sessions: withProject(snapshot.sessions) };
  }

  /**
   * Every event a connecting socket is sent to bring it up to date, in order.
   * Also the answer to `snapshots_resync`: a desktop gateway whose UI reloaded
   * relays it, so a Hub-linked project's running turns, questions, queue,
   * preview and Finalize state show at once instead of at their next event.
   */
  function connectReplayEvents(stamp: WsVisibilityStamp): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    const visible = (event: Record<string, unknown>) =>
      shouldDeliverBroadcast(event, stamp, broadcastFilterDeps);
    const lenient = (label: string, fn: () => void) => {
      try {
        fn();
      } catch (err) {
        // Best-effort: a DB hiccup or a misbehaving runtime never breaks the handshake.
        console.error(
          `[ws] ${label} snapshot failed (lenient skip):`,
          err instanceof Error ? err.message : err,
        );
      }
    };

    // Active tasks, sessions blocked on an `agenthub:ask` picker, and the
    // authoritative needs-input state.
    for (const type of [
      'active-tasks-snapshot',
      'awaiting-input-snapshot',
      SESSION_NEEDS_INPUT_SNAPSHOT_EVENT,
    ] as const) {
      lenient(type, () => {
        const event = listSnapshot(type, stamp);
        if (event) out.push(event);
      });
    }

    lenient('queue', () => {
      const queuedSessions = stmts!.getAllQueuedSessions.all() as Array<{ session_id: string }>;
      for (const { session_id } of queuedSessions) {
        if (!visible({ sessionId: session_id })) continue;
        out.push({
          type: 'queue_updated',
          sessionId: session_id,
          queue: stmts!.getQueuedMessages.all(session_id) as MessageQueueRow[],
        });
      }
    });

    // Preview: the current `agenthub_preview` state for every active compose
    // group. Without it a client that reconnected after a tab sleep or laptop
    // suspend sits on the last `preview_starting` it saw: the chat handler's
    // broadcast loop has long since exited.
    lenient('preview', () => {
      const runtime = getPreviewSnapshotRuntime?.();
      if (!runtime) return;
      for (const event of buildPreviewSnapshotEvents(runtime)) {
        const e = event as unknown as Record<string, unknown>;
        if (visible(e)) out.push(e);
      }
    });

    // Background shells, grouped by session, as one replace-the-world payload
    // so a client also clears sessions whose shells finished while it was
    // away. Filtering (project visibility and session ownership) lives in
    // `buildBackgroundShellSnapshot`.
    lenient('background-shell', () => {
      const snapshot = listSnapshot('background-shells-snapshot', stamp);
      if (snapshot) out.push(snapshot);
    });

    // Finalize: one `finalize_run_phase_changed` per non-terminal run.
    // `useFinalizeRun` mirrors run state purely from streamed `finalize_run_*`
    // events and turns each into a REST refetch, so without this every event
    // that fired while the socket was down is lost.
    lenient('finalize', () => {
      for (const event of buildFinalizeSnapshotEvents(stmts)) {
        const e = event as unknown as Record<string, unknown>;
        if (visible(e)) out.push(e);
      }
    });
    return out;
  }

  wss.on('connection', (ws: WsClient, request: IncomingMessage) => {
    const wsAuth = authenticateWsDetailed(request);
    if (!wsAuth.ok) {
      ws.close(4401, 'Unauthorized — invalid or missing API key');
      return;
    }
    // Stamp the resolved user id on the ws so per-session ownership
    // checks below (and createSession in chat.ts) can attribute new
    // sessions to the caller. Local-bundled mode and apiKey paths don't
    // populate `userId`; those are resolved to the org owner downstream.
    setWsAuthUserId(ws as AuthStampedWs, wsAuth.userId);
    setWsAuthSpawnSessionId(ws as AuthStampedWs, wsAuth.spawnSessionId);
    setWsAuthViaAgentKey(ws as AuthStampedWs, wsAuth.viaAgentKey);
    stampWsPersonSender(ws, wsAuth, request);
    setWsClientMachineId(ws as AuthStampedWs, parseWsClientMachineId(request.url));

    // Also stamp the visibility snapshot used by `broadcast()` to skip
    // events on private projects the caller cannot view. localBypass
    // captures every path where there's no per-user privacy boundary
    // to enforce:
    //   - apiKey / `viaApiKey`: legacy break-glass, treated as Owner.
    //   - no `userId`: bundled-local (`subject: 'local'`) and the
    //     no-auth-configured branch — both return `ok: true` with no
    //     uid; without one we can't filter, so we deliver everything
    //     (consistent with how those callers see every project in REST).
    const stamp: WsVisibilityStamp = {
      userId: wsAuth.userId ?? null,
      serverId: wsAuth.orgId,
      role: wsAuth.role,
      localBypass: Boolean(wsAuth.localBypass || wsAuth.viaApiKey) || !wsAuth.userId,
    };
    setWsAuthVisibility(ws as AuthStampedWs, stamp);

    // Provisioning subscription — a dedicated URL hands this connection
    // off to the orchestrator's event stream rather than the normal
    // agent-chat pipeline. Every buffered event replays, then live
    // events stream in; the socket is closed automatically once the
    // orchestrator emits `done`.
    const provisioningJobId = parseProvisioningPath(request.url);
    if (provisioningJobId) {
      const since = parseProvisioningSince(request.url);
      handleProvisioningSubscription(ws, provisioningJobId, since);
      return;
    }

    console.log('Client connected');

    // Replace-the-world seeds, so a reconnect reconciles anything missed while
    // the socket was down. Per-session events flow over the normal broadcast
    // path after these.
    for (const event of connectReplayEvents(stamp)) {
      try {
        ws.send(viewerSerializer(event, JSON.stringify(event))(stamp));
      } catch {
        /* send failure: client may have disconnected */
      }
    }

    // Per-session ownership gate. Returns true if the caller may act on
    // `sessionId`. Sessions that don't yet exist (orphan auto-create
    // path used by `chat`) are permitted — they get stamped with the
    // caller's user id at create time.
    // The global `x-api-key` break-glass (and local-bundled / no-auth
    // handshakes) authenticate with no per-user id — they're stamped with
    // `localBypass` instead. Forward that as `authViaApiKey` so the
    // ownership gate treats them as full-privilege Owners, matching REST.
    const ownerReq = {
      authUserId: getWsAuthUserId(ws as AuthStampedWs),
      authViaApiKey: Boolean(getWsAuthVisibility(ws as AuthStampedWs)?.localBypass),
      authOrgId: getWsAuthVisibility(ws as AuthStampedWs)?.serverId,
    };
    const mayActOnSession = (sessionId: string): boolean => {
      try {
        const row = stmts!.getSession.get(sessionId) as { id?: string } | undefined;
        if (!row) return true;
      } catch {
        return true;
      }
      return userOwnsSession(ownerReq, sessionId);
    };

    // With Hub-linked projects a frame may first be looked up on a Hub; frames
    // from one socket still run in the order they were sent.
    let frameChain: Promise<void> = Promise.resolve();
    ws.on('message', (raw: Buffer | string) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        ws.send(JSON.stringify({ type: 'error', error: 'Invalid JSON' }));
        return;
      }
      if (!hubGateway?.active()) {
        dispatchFrame(msg);
        return;
      }
      frameChain = frameChain
        .then(async () => {
          if (!(await hubGateway.forward(ws, msg))) dispatchFrame(msg);
        })
        .catch((err: unknown) => {
          console.error(`[hub-gateway] frame failed: ${(err as Error)?.message ?? err}`);
        });
    });

    function dispatchFrame(msg: Record<string, unknown>): void {
      const { type } = msg;
      if (type === 'chat' && typeof msg.agentId === 'string' && typeof msg.sessionId === 'string') {
        if (!mayActOnSession(msg.sessionId)) {
          ws.send(
            JSON.stringify({ type: 'error', sessionId: msg.sessionId, error: 'Session not found' }),
          );
          return;
        }
        const safeMsg = clientChatFrameForHandleChat(msg);
        if (wsFrameFromPerson(ws, msg)) safeMsg._sentByPerson = true;
        void handleChat(ws, safeMsg as unknown as import('./types.js').ChatMessage).catch(
          (err: unknown) => {
            const message = err instanceof Error ? err.message : String(err);
            console.error(`[chat] handleChat rejected: ${message}`);
            try {
              ws.send(
                JSON.stringify({
                  type: 'error',
                  sessionId: typeof safeMsg.sessionId === 'string' ? safeMsg.sessionId : undefined,
                  error: message,
                }),
              );
            } catch {
              /* socket already gone */
            }
          },
        );
      } else if (type === 'cancel' && typeof msg.sessionId === 'string') {
        if (!mayActOnSession(msg.sessionId)) return;
        handleCancel(msg.sessionId);
      } else if (
        type === 'design_chat' &&
        typeof msg.designId === 'string' &&
        typeof msg.content === 'string'
      ) {
        handleDesignChat(ws, msg as unknown as import('./types.js').DesignChatMessage);
      } else if (type === 'design_cancel' && typeof msg.designId === 'string') {
        handleDesignCancel(msg.designId);
      } else if (
        type === 'dequeue' &&
        typeof msg.sessionId === 'string' &&
        typeof msg.messageId === 'string'
      ) {
        if (!mayActOnSession(msg.sessionId)) return;
        handleDequeue(msg.sessionId, msg.messageId);
      } else if (
        type === 'edit_queue_item' &&
        typeof msg.sessionId === 'string' &&
        typeof msg.messageId === 'string' &&
        typeof msg.content === 'string'
      ) {
        if (!mayActOnSession(msg.sessionId)) return;
        const refused = handleEditQueueItem(
          msg.sessionId,
          msg.messageId,
          msg.content,
          wsFrameFromPerson(ws, msg),
        );
        if (refused) {
          ws.send(
            JSON.stringify({ type: 'error', sessionId: msg.sessionId, error: refused.error }),
          );
          // The sender already showed its edit; put the stored text back.
          if (refused.currentContent !== null) {
            ws.send(
              JSON.stringify({
                type: 'queue_item_edited',
                sessionId: msg.sessionId,
                messageId: msg.messageId,
                content: refused.currentContent,
              }),
            );
          }
        }
      } else if (type === 'logs_subscribe') {
        const projectId = typeof msg.projectId === 'string' ? msg.projectId : '';
        const cursor = typeof msg.cursor === 'number' ? msg.cursor : 0;
        // Optional recent-window lower bound (ns). A malformed value is ignored
        // rather than rejected — the subscription still succeeds, unbounded.
        // Nanosecond epochs (~1.76e18) exceed MAX_SAFE_INTEGER, so this is a
        // finite/positive check, not `isSafeInteger`; ~256ns double coarseness
        // is irrelevant for a window boundary and matches how the REST query
        // and ingest already treat these timestamps.
        const sinceUnixNano =
          typeof msg.sinceUnixNano === 'number' &&
          Number.isFinite(msg.sinceUnixNano) &&
          msg.sinceUnixNano > 0
            ? msg.sinceUnixNano
            : undefined;
        // Explicit fresh-subscribe signal. Whether a subscriber already holds
        // tail state is something only that subscriber knows, so it must be
        // *stated* rather than inferred from `cursor === 0`: 0 is also the
        // legitimate resume cursor for a client that has not yet durably
        // accepted a row, and seeding one of those would silently drop every
        // retained record older than the newest MAX_QUERY_LIMIT (the seed
        // reports `nextCursor: null`, so the client never pages back for them).
        // Absent, non-boolean, or false → forward drain, the lossless default,
        // which is also what every pre-`seed` client gets.
        //
        // A `seed: true` paired with a non-zero cursor is self-contradictory:
        // the caller claims to be fresh while naming rows it has already seen.
        // Resolve it toward the lossless branch rather than honouring the seed.
        const seedRequested = msg.seed === true && cursor === 0;
        if (
          projectId.length === 0 ||
          projectId.length > 200 ||
          !Number.isSafeInteger(cursor) ||
          cursor < 0
        ) {
          ws.send(JSON.stringify({ type: 'error', error: 'Invalid log subscription' }));
          return;
        }
        const project = findProjectLocal(projectId);
        const subscriptionCaller = getWsAuthVisibility(ws as AuthStampedWs);
        if (
          !project ||
          !subscriptionCaller ||
          !canViewProject(project, {
            userId: subscriptionCaller.userId,
            role: subscriptionCaller.role,
            localBypass: Boolean(subscriptionCaller.localBypass),
          })
        ) {
          // Do not disclose whether a hidden project exists.
          ws.send(JSON.stringify({ type: 'error', error: 'Project not found' }));
          return;
        }
        const sub: LogTailSubscription = {
          projectId,
          records: [],
          scheduled: false,
          backfillInProgress: true,
          sinceUnixNano,
        };
        // Install before reading the backfill: concurrent commits can produce a
        // duplicate (the client dedupes by id), but never an unrecoverable gap.
        tailSubscriptions.set(ws, sub);
        void streamLogTailBackfill(ws, sub, cursor, seedRequested);
      } else if (type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
      } else if (type === ACTIVE_PROJECT_FRAME) {
        const projectId = msg.projectId;
        activeProjectBySocket.set(
          ws,
          typeof projectId === 'string' && projectId.length > 0 && projectId.length <= 200
            ? projectId
            : null,
        );
      } else if (type === SNAPSHOTS_RESYNC_FRAME) {
        // A desktop gateway whose UI reconnected: everything a connect sends.
        for (const event of connectReplayEvents(stamp)) {
          try {
            ws.send(viewerSerializer(event, JSON.stringify(event))(stamp));
          } catch {
            /* best-effort, like the connect snapshots */
          }
        }
      }
    }

    ws.on('close', () => {
      tailSubscriptions.delete(ws);
      console.log('Client disconnected');
      hubGateway?.sync();
    });
    hubGateway?.sync();
    // The connect snapshots above are this server's; each linked Hub sends
    // its own again, relayed tagged with the Hub.
    if (hubGateway?.active()) {
      // Linked projects' current reachability: a socket that was away missed
      // the transitions, and an unchanged status sends no new event.
      for (const event of hubGateway.statusEvents()) {
        try {
          ws.send(JSON.stringify(event));
        } catch {}
      }
      hubGateway.resync();
    }
  });

  // `wss` is normally process-lifetime. Standalone test servers close it,
  // however, and must release their listener so records do not fan into dead
  // server instances.
  wss.on('close', unsubscribeLogTail);

  return { wss, broadcast, deliverRelayed };
}

/**
 * Attach a freshly-opened WebSocket to a provisioning job. Replays every
 * buffered event, then streams live events. Closes the socket on the
 * terminal `done` event (or on error if the job id is unknown).
 *
 * `since` (optional): the last seq id the client already received; only
 * events with `seq > since` are replayed. Used by the client's reconnect
 * path so a dropped stream can resume without re-processing.
 */
function handleProvisioningSubscription(
  ws: WsClient,
  jobId: string,
  since: number | null = null,
): void {
  const send = (data: Record<string, unknown>): void => {
    if (ws.readyState !== WsClient.OPEN) return;
    try {
      ws.send(JSON.stringify(data));
    } catch {
      /* caller disconnected */
    }
  };

  const unsubscribe = subscribeToJob(
    jobId,
    (ev) => {
      send(ev as unknown as Record<string, unknown>);
      if (ev.type === 'done') {
        try {
          ws.close(1000, 'Job complete');
        } catch {
          /* ignore */
        }
      }
    },
    since != null ? { since } : {},
  );

  if (!unsubscribe) {
    send({ type: 'done', error: { code: 404, message: `Unknown job ${jobId}` } });
    try {
      ws.close(4404, 'Unknown provisioning job');
    } catch {
      /* ignore */
    }
    return;
  }

  // Edge case: if the job already finished before we subscribed (tight
  // race between POST and WS open), `subscribeToJob` replays the
  // terminal done and we still need to close the socket.
  if (isJobFinished(jobId)) {
    try {
      ws.close(1000, 'Job already complete');
    } catch {
      /* ignore */
    }
    return;
  }

  ws.on('close', () => {
    unsubscribe();
  });
  ws.on('error', () => {
    unsubscribe();
  });
}

/**
 * The serialized event for one recipient: another person's desktop machine is
 * never named (`machine-privacy.ts`). Serializes again once per viewer, and
 * only when the event holds a machine field, or a row in it, at any depth,
 * is about another person's session and names one of its machines. The desktop app's own server sends
 * as-is: its machines are its user's, and Hub events it relays were already
 * rewritten by the Hub.
 */
export function viewerSerializer(
  data: Record<string, unknown>,
  msg: string,
  isLocal: () => boolean = isLocalBundledServer,
  opts: { machines?: readonly KnownMachine[]; scopeOf?: typeof sessionScope } = {},
): (stamp: WsVisibilityStamp | undefined) => string {
  if (isLocal()) return () => msg;
  const scopeOf = opts.scopeOf ?? sessionScope;
  const cache = new Map<string, string>();
  return (stamp) => {
    const viewer = stamp?.userId;
    if (!viewer || stamp?.localBypass) return msg;
    let out = cache.get(viewer);
    if (out === undefined) {
      out = mayNameMachine(msg, viewer, scopeOf)
        ? JSON.stringify(redactForeignMachines(data, viewer, { machines: opts.machines, scopeOf }))
        : msg;
      cache.set(viewer, out);
    }
    return out;
  };
}

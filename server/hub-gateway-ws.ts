/**
 * Desktop Hub gateway, WebSocket half: live events of linked projects reach
 * the desktop UI over its localhost socket, and session frames the UI sends
 * for them reach the Hub. The REST half is `hub-gateway.ts`.
 *
 * One upstream socket per Hub URL with at least one linked project, opened
 * while the UI has a socket open here. The key goes in the X-API-Key header
 * on the upgrade (never in the URL) and is held only for the connect.
 *
 * Inbound: the Hub sends its user every broadcast they may see. An event is
 * relayed when it belongs to a linked project on that Hub (its `projectId`,
 * else its session's owner as learned by the REST gateway, else the owner of
 * the session that started it, else its agent,
 * else a lookup on the Hub), with ids made local (`toLocalIds`). The Hub's
 * list snapshots (`LINKED_SNAPSHOT_LISTS`), its connect ones and its periodic
 * active-tasks broadcast alike, are relayed with only the linked entries and
 * tagged with the Hub, so the UI replaces only that Hub's sessions with them.
 * Other snapshot types are dropped. When a UI socket connects, every open Hub
 * is asked (`snapshots_resync`) for everything its own connect sends: list
 * snapshots, queues, preview and Finalize state. A Hub older than that frame
 * ignores it, and its sessions show from their next event or broadcast.
 *
 * Hub-level events (`HUB_LEVEL_EVENT_TYPES`: reminders, the inbox, Hub chat,
 * Server Agent offers, Google) belong to the person, not a project. They are
 * relayed only to UI sockets whose active project (`active_project` frame) is
 * on that Hub; the local server's own go only to the other sockets.
 *
 * Outbound: `chat`, `cancel`, `dequeue` and `edit_queue_item` frames for a
 * session of a linked project go to its Hub with ids made the Hub's, including
 * a desktop-run session whose turns this machine runs in a local copy. Other
 * frames, and frames for local sessions, stay local.
 *
 * A dropped upstream reconnects with capped backoff and the project shows
 * offline meanwhile. A rejected key marks the Hub signed out and stops
 * retrying until Electron main hands out a different key.
 */
import { createHash } from 'node:crypto';
import WebSocket from 'ws';
import { isDesktopRunnerStatusEvent } from '../shared/utils/desktopRunSession.js';
import { HUB_LEVEL_EVENT_TYPES, HUB_SCOPE_FIELD } from '../shared/utils/hubLevelSurfaces.js';
import { HUB_PROJECT_ID } from '../shared/utils/hub.js';
import {
  gatewayTargets,
  hubGatewayFetch,
  hubKey,
  hubAuth,
  HubGatewayError,
  hubOffline,
  hubScope,
  linkedTargetForHubAgent,
  lookupGatewayOwners,
  normHub,
  parseLocalAgentId,
  rememberGatewayIds,
  resolveRoute,
  hubGatewayStatus,
  hubGatewayTransportStatus,
  setHubGatewayStatus,
  setHubGatewayLinksListener,
  hubGatewayRejectedSignIns,
  setHubGatewayStatusListener,
  markRunnerSessionRows,
  toLocalIds,
  toRemoteIds,
  type GatewayTarget,
  type HubGatewayDeps,
  type HubGatewayStatus,
} from './hub-gateway.js';
import { GATEWAY_PERSON_FIELD, wsFrameFromPerson } from './ws-person-sender.js';
import { eventSessionId } from './event-project-resolver.js';
import {
  getRemoteHubCredential,
  markRemoteHubSignedOut,
  remoteHubCredentialSuperseded,
  RemoteHubBridgeError,
} from './remote-hubs.js';

/** Frames the UI sends for one session; for a linked project they go to its Hub. */
export const FORWARDED_FRAME_TYPES = new Set(['chat', 'cancel', 'dequeue', 'edit_queue_item']);
// Set only by server code; the Hub drops them too, but they never leave here.
const SERVER_ONLY_FIELDS = [
  'extraEnv',
  '_desktopTurnSource',
  '_desktopTurnPerson',
  '_desktopSentFrom',
  '_sentByPerson',
];
const SNAPSHOT_TYPE_RE = /snapshot$/i;
/** Event telling the UI a linked project's reachability changed. */
export const HUB_GATEWAY_STATUS_EVENT = 'hub_gateway_status';

/**
 * Replace-the-world list snapshots and the field holding their entries (each
 * with a `sessionId`). A Hub's is relayed with only its linked entries and
 * tagged with the Hub (`GATEWAY_SCOPE_FIELD`), and so is every live event
 * relayed from it: the UI replaces only that Hub's sessions with it, and the
 * local server's own snapshots replace only the sessions no Hub tagged. Each
 * Hub's state stays in order with its own events and nothing waits on, or is
 * merged with, another source's.
 */
export const LINKED_SNAPSHOT_LISTS = {
  'active-tasks-snapshot': 'tasks',
  'awaiting-input-snapshot': 'items',
  'session-needs-input-snapshot': 'items',
  'background-shells-snapshot': 'sessions',
} as const;
export type LinkedSnapshotType = keyof typeof LINKED_SNAPSHOT_LISTS;
const LINKED_SNAPSHOT_TYPES = Object.keys(LINKED_SNAPSHOT_LISTS) as LinkedSnapshotType[];
const isLinkedSnapshotType = (type: string): type is LinkedSnapshotType =>
  Object.prototype.hasOwnProperty.call(LINKED_SNAPSHOT_LISTS, type);
/** Field naming the Hub a relayed event or snapshot came from. */
export const GATEWAY_SCOPE_FIELD = 'gatewayHub';
/** Frame asking the Hub to send its list snapshots again (a UI socket connected). */
export const SNAPSHOTS_RESYNC_FRAME = 'snapshots_resync';

export interface RelayDeliveryOptions {
  /** Only UI sockets whose active project is on this Hub (`normHub`). */
  activeHub?: string;
}

export interface HubGatewayWsDeps extends HubGatewayDeps {
  /** Send an event to the local UI sockets, shaped like a local broadcast. */
  deliver: (event: Record<string, unknown>, opts?: RelayDeliveryOptions) => void;
  /** Whether any UI socket is open on the local server. */
  hasLocalClients: () => boolean;
  /**
   * Whether a local session row is only the runner's copy of a Hub session
   * (created when this machine first runs one of its turns).
   */
  isRunnerSession?: (sessionId: string) => boolean;
  /**
   * This desktop machine's id. Every frame relayed upstream was typed here, so
   * the Hub must record this machine as the sender rather than another device.
   */
  machineId?: () => string | null;
}

export interface HubGatewayWsOptions {
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  /** How often links and signed-out keys are re-checked. 0 turns it off. */
  syncIntervalMs?: number;
  /** Ping interval; a socket that misses a pong is dropped. 0 turns it off. */
  keepaliveMs?: number;
  /** How long a frame waits for the upstream to open. */
  queueTimeoutMs?: number;
  connectTimeoutMs?: number;
  /** Deadline for asking a Hub which project an unknown session is in. */
  probeTimeoutMs?: number;
}

/** The surface `websocket.ts` uses. */
export interface HubGatewayWs {
  /** Whether frames may need the gateway (a linked project exists). */
  active(): boolean;
  /** Forward a UI frame to its Hub. Resolves false when the local server should handle it. */
  forward(client: { send(data: string): void }, msg: Record<string, unknown>): Promise<boolean>;
  /** A UI socket connected or closed, or links changed: open and close upstreams. */
  sync(): void;
  /** Ask every open Hub to send its list snapshots again (a UI socket connected). */
  resync(): void;
  /** The current status of every linked project, for a UI socket that just connected. */
  statusEvents(): Array<Record<string, unknown>>;
  close(): void;
}

interface Upstream {
  key: string;
  /** Base URL as linked (path prefix kept). */
  baseUrl: string;
  ws: WebSocket | null;
  state: 'idle' | 'connecting' | 'open' | 'retrying' | 'signed_out' | 'closed';
  attempt: number;
  retryTimer: NodeJS.Timeout | null;
  keepalive: NodeJS.Timeout | null;
  alive: boolean;
  queue: Array<{ frame: string; sender: Sender; fail: () => void; timer: NodeJS.Timeout }>;
  /** Frames recently sent, newest last, for Hub errors that name no session. */
  sent: Sender[];
  /** Inbound events are handled one at a time, in order. */
  chain: Promise<void>;
  /** Hash of the key the Hub refused; a new key ends the signed-out state. */
  rejectedKey: string | null;
  checkingKey: boolean;
  /**
   * What this connection last saw. Kept here, not only on the projects, so a
   * project linked to this Hub later (or relinked) gets it too.
   */
  health: HubGatewayStatus;
  /** For a `signed_out` health: the saved sign-in whose key was refused, when known. */
  rejectedSignIn: string | null;
}

interface Sender {
  client: { send(data: string): void };
  sessionId: string;
  at: number;
}

/** How long a sent frame can still be the cause of a Hub error that names no session. */
const ERROR_CORRELATION_MS = 10_000;
const MAX_SENT_TRACKED = 50;

function keyHash(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

/** The Hub's chat socket URL for its base URL, tagged with this machine's id when known. */
export function upstreamWsUrl(baseUrl: string, machineId?: string | null): string {
  const url = `${baseUrl.replace(/\/+$/, '').replace(/^http/i, 'ws')}/ws`;
  return machineId ? `${url}?machineId=${encodeURIComponent(machineId)}` : url;
}

/**
 * The session a Hub event is about: its own `sessionId` / `session_id` /
 * `session.id`, or the `session_id` / `sessionId` of an object it carries
 * (a `message` row, a background `shell` row). Every route and record in the
 * relay uses this one rule.
 */
export function relayedSessionId(e: Record<string, unknown>): string | null {
  const direct = eventSessionId(e);
  if (direct) return direct;
  for (const value of Object.values(e)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const nested = value as Record<string, unknown>;
    const id = nested.session_id ?? nested.sessionId;
    if (typeof id === 'string' && id) return id;
  }
  return null;
}

const NOT_LINKED_TTL_MS = 5 * 60_000;
/** How many unknown snapshot sessions are looked up on a Hub at once. */
const SNAPSHOT_LOOKUP_CONCURRENCY = 4;
const MAX_QUEUED_FRAMES = 100;

export function createHubGatewayWs(
  deps: HubGatewayWsDeps,
  opts: HubGatewayWsOptions = {},
): HubGatewayWs {
  const baseBackoffMs = opts.baseBackoffMs ?? 1_000;
  const maxBackoffMs = opts.maxBackoffMs ?? 30_000;
  const keepaliveMs = opts.keepaliveMs ?? 25_000;
  const queueTimeoutMs = opts.queueTimeoutMs ?? 15_000;
  const connectTimeoutMs = opts.connectTimeoutMs ?? 10_000;
  const probeTimeoutMs = opts.probeTimeoutMs ?? 5_000;
  const upstreams = new Map<string, Upstream>();
  // Sessions a Hub said are not in a linked project, so their events are not
  // looked up again on every chunk.
  const notLinked = new Map<string, number>();
  let closed = false;

  setHubGatewayStatusListener((projectId, status, rejectedSignIns) => {
    deps.deliver({ type: HUB_GATEWAY_STATUS_EVENT, projectId, status, rejectedSignIns });
  });

  setHubGatewayLinksListener(() => {
    sync();
    // A project linked or unlinked changes which of a Hub's sessions the UI holds.
    resync();
  });

  function resync() {
    if (closed) return;
    for (const up of upstreams.values()) {
      if (up.state !== 'open' || up.ws?.readyState !== WebSocket.OPEN) continue;
      try {
        up.ws.send(JSON.stringify({ type: SNAPSHOTS_RESYNC_FRAME }));
      } catch {}
    }
  }

  /** Tell the UI a Hub holds none of its sessions' state any more (its link is gone). */
  function clearHubSnapshots(up: Upstream) {
    for (const type of LINKED_SNAPSHOT_TYPES) {
      deps.deliver({
        type,
        [LINKED_SNAPSHOT_LISTS[type]]: [],
        [GATEWAY_SCOPE_FIELD]: hubKey(up.baseUrl),
      });
    }
  }

  const targetsOnHub = (key: string): GatewayTarget[] =>
    gatewayTargets(deps.getProjects).filter((t) => normHub(t.link.hubUrl) === key);

  // The live connection's own status; REST calls keep theirs (`hub-gateway.ts`).
  const setStatus = (
    up: Upstream,
    status: HubGatewayStatus | null,
    rejectedSignIn: string | null = null,
  ) => {
    up.health = status ?? 'unknown';
    up.rejectedSignIn = status === 'signed_out' ? rejectedSignIn : null;
    for (const t of targetsOnHub(up.key)) {
      setHubGatewayStatus(t, status, 'live', up.rejectedSignIn);
    }
  };

  /**
   * Give every project now linked to the Hub the connection's current health
   * (a no-op, with no event, where it already has it).
   */
  const applyHealth = (up: Upstream) => {
    for (const t of targetsOnHub(up.key)) {
      setHubGatewayStatus(t, up.health, 'live', up.rejectedSignIn);
    }
  };

  const sendUpstream = (up: Upstream, ws: WebSocket, frame: string, sender: Sender) => {
    ws.send(frame);
    up.sent.push({ ...sender, at: Date.now() });
    if (up.sent.length > MAX_SENT_TRACKED) up.sent.splice(0, up.sent.length - MAX_SENT_TRACKED);
  };

  const failQueue = (up: Upstream) => {
    const queued = up.queue.splice(0);
    for (const q of queued) {
      clearTimeout(q.timer);
      q.fail();
    }
  };

  const stopTimers = (up: Upstream) => {
    if (up.retryTimer) clearTimeout(up.retryTimer);
    if (up.keepalive) clearInterval(up.keepalive);
    up.retryTimer = null;
    up.keepalive = null;
  };

  const isCurrent = (up: Upstream) => !closed && upstreams.get(up.key) === up;

  function scheduleRetry(up: Upstream) {
    if (!isCurrent(up)) return;
    up.state = 'retrying';
    const delay = Math.min(maxBackoffMs, baseBackoffMs * 2 ** up.attempt);
    up.attempt += 1;
    up.retryTimer = setTimeout(() => {
      up.retryTimer = null;
      void connect(up);
    }, delay);
    up.retryTimer.unref?.();
  }

  function signedOut(up: Upstream, rejected: string | null, hubId?: string) {
    up.state = 'signed_out';
    if (rejected) up.rejectedKey = rejected;
    failQueue(up);
    setStatus(up, 'signed_out', hubId ?? null);
    if (rejected) {
      void markRemoteHubSignedOut(
        up.baseUrl,
        'The Hub refused the saved key on its live connection.',
        hubId,
      ).catch(() => {});
    }
  }

  async function connect(up: Upstream): Promise<void> {
    if (!isCurrent(up) || up.state === 'connecting' || up.state === 'open') return;
    up.state = 'connecting';
    let key: string;
    let hubId: string | undefined;
    try {
      ({ key, hubId } = await getRemoteHubCredential(up.baseUrl));
    } catch (err) {
      if (!isCurrent(up)) return;
      if (
        err instanceof RemoteHubBridgeError &&
        (err.code === 'signed_out' || err.code === 'unknown_hub')
      ) {
        signedOut(up, null);
        return;
      }
      setStatus(up, 'offline');
      failQueue(up);
      scheduleRetry(up);
      return;
    }
    if (!isCurrent(up)) return;
    const hash = keyHash(key);
    if (up.rejectedKey === hash) {
      signedOut(up, null, hubId);
      return;
    }
    let authRejected = false;
    let opened = false;
    const ws = new WebSocket(upstreamWsUrl(up.baseUrl, deps.machineId?.() ?? null), {
      headers: { 'X-API-Key': key },
      handshakeTimeout: connectTimeoutMs,
      followRedirects: false,
      perMessageDeflate: false,
    });
    up.ws = ws;
    ws.on('unexpected-response', (_req, res) => {
      if (res.statusCode === 401 || res.statusCode === 403) authRejected = true;
      res.resume();
      ws.terminate();
    });
    ws.on('error', () => {});
    ws.on('open', () => {
      if (!isCurrent(up) || up.ws !== ws) {
        ws.close();
        return;
      }
      up.state = 'open';
      opened = true;
      up.attempt = 0;
      up.alive = true;
      setStatus(up, 'ok');
      revalidateRest(up);
      for (const q of up.queue.splice(0)) {
        clearTimeout(q.timer);
        sendUpstream(up, ws, q.frame, q.sender);
      }
      if (keepaliveMs > 0) {
        up.keepalive = setInterval(() => {
          if (!up.alive) {
            ws.terminate();
            return;
          }
          up.alive = false;
          try {
            ws.ping();
          } catch {}
        }, keepaliveMs);
        up.keepalive.unref?.();
      }
    });
    ws.on('pong', () => {
      up.alive = true;
    });
    ws.on('message', (raw) => {
      const text = raw.toString();
      up.chain = up.chain.then(() => relayInbound(up, text)).catch(() => {});
    });
    ws.on('close', (code) => {
      if (up.ws !== ws) return;
      up.ws = null;
      stopTimers(up);
      if (!isCurrent(up)) return;
      if (opened) {
        // Nothing is known about its sessions while it is away: a turn shown
        // running could have ended. The project shows offline, and the Hub's
        // connect snapshot fills them in again when the socket is back.
        // Chained after the events already received, so none lands after it.
        up.chain = up.chain.then(() => {
          if (isCurrent(up)) clearHubSnapshots(up);
        });
      }
      // The Hub accepts the upgrade and then closes 4401 for a dead key.
      if (authRejected || code === 4401) {
        // A key replaced by a new sign-in meanwhile: connect with the new one
        // instead of reporting the Hub signed out.
        up.state = 'retrying';
        void remoteHubCredentialSuperseded(up.baseUrl, hubId).then((superseded) => {
          if (!isCurrent(up) || up.state !== 'retrying') return;
          if (!superseded) {
            signedOut(up, hash, hubId);
            return;
          }
          up.state = 'idle';
          up.attempt = 0;
          void connect(up);
        });
        return;
      }
      up.state = 'retrying';
      setStatus(up, 'offline');
      failQueue(up);
      scheduleRetry(up);
    });
  }

  function ensureUpstream(target: GatewayTarget): Upstream {
    const key = normHub(target.link.hubUrl);
    let up = upstreams.get(key);
    if (!up) {
      up = {
        key,
        baseUrl: target.link.hubUrl.replace(/\/+$/, ''),
        ws: null,
        state: 'idle',
        attempt: 0,
        retryTimer: null,
        keepalive: null,
        alive: true,
        queue: [],
        sent: [],
        chain: Promise.resolve(),
        rejectedKey: null,
        checkingKey: false,
        health: 'unknown',
        rejectedSignIn: null,
      };
      upstreams.set(key, up);
      void connect(up);
    }
    return up;
  }

  /**
   * The Hub answered again: a REST failure recorded during the outage is
   * checked once more instead of keeping the project offline until the next
   * REST call the person happens to make.
   */
  function revalidateRest(up: Upstream) {
    for (const t of targetsOnHub(up.key)) {
      const rest = hubGatewayTransportStatus(t, 'rest');
      if (rest !== 'offline' && rest !== 'signed_out') continue;
      void hubGatewayFetch(t, '/api/auth/me', { headers: { Accept: 'application/json' } })
        .then(({ res, done }) => {
          done();
          void res.body?.cancel().catch(() => {});
        })
        .catch(() => {});
    }
  }

  function dropUpstream(up: Upstream) {
    // Closed on purpose: the live connection no longer says anything.
    setStatus(up, null);
    upstreams.delete(up.key);
    clearHubSnapshots(up);
    stopTimers(up);
    failQueue(up);
    up.state = 'closed';
    const ws = up.ws;
    up.ws = null;
    if (ws) ws.terminate();
  }

  /** A signed-out Hub reconnects once Electron main has a different key for it. */
  async function recheckKey(up: Upstream) {
    if (up.checkingKey) return;
    up.checkingKey = true;
    try {
      const { key } = await getRemoteHubCredential(up.baseUrl);
      if (isCurrent(up) && up.state === 'signed_out' && keyHash(key) !== up.rejectedKey) {
        up.state = 'idle';
        up.attempt = 0;
        void connect(up);
      }
    } catch {
      // Still signed out.
    } finally {
      up.checkingKey = false;
    }
  }

  function sync() {
    if (closed) return;
    const wanted = new Map<string, GatewayTarget>();
    if (deps.hasLocalClients()) {
      for (const t of gatewayTargets(deps.getProjects)) {
        const key = normHub(t.link.hubUrl);
        if (!wanted.has(key)) wanted.set(key, t);
      }
    }
    for (const up of [...upstreams.values()]) {
      if (!wanted.has(up.key)) {
        dropUpstream(up);
        continue;
      }
      applyHealth(up);
      if (up.state === 'signed_out') void recheckKey(up);
    }
    for (const t of wanted.values()) ensureUpstream(t);
  }

  async function targetForEvent(
    up: Upstream,
    event: Record<string, unknown>,
    probe = true,
  ): Promise<GatewayTarget | null> {
    const onHub = targetsOnHub(up.key);
    if (!onHub.length) return null;
    const projectId = event.projectId ?? event.project_id;
    // The Server Agent's sessions sit in the Hub's own system project, which no
    // desktop project links. Only one the REST gateway handed out (and so
    // learned, see `hubLevelRoute`) is relayed, under the project it was
    // fetched for.
    const serverAgent = projectId === HUB_PROJECT_ID;
    if (typeof projectId === 'string' && projectId && !serverAgent) {
      return onHub.find((t) => t.link.projectId === projectId) ?? null;
    }
    const learnedTarget = async (id: string): Promise<GatewayTarget | null | undefined> => {
      const owners = (await lookupGatewayOwners('session', id)).filter(
        (o) => normHub(o.hubUrl) === up.key,
      );
      if (!owners.length) return undefined;
      return onHub.find((t) => owners.some((o) => o.remoteProjectId === t.link.projectId)) ?? null;
    };
    const sessionId = relayedSessionId(event);
    if (sessionId) {
      const own = await learnedTarget(sessionId);
      if (own !== undefined) return own;
    }
    const nested =
      event.session && typeof event.session === 'object'
        ? (event.session as Record<string, unknown>)
        : null;
    // A session started from a learned one (a Server Agent channel's
    // background run, created on the Hub with no request from here) belongs
    // with its parent. The caller records it, so its later events resolve
    // by its own id.
    const parentId = nested?.spawned_from_session_id;
    if (typeof parentId === 'string' && parentId) {
      const viaParent = await learnedTarget(parentId);
      if (viaParent !== undefined) return viaParent;
    }
    if (serverAgent) return null;
    const agentId = event.agentId ?? nested?.agent_id;
    if (typeof agentId === 'string' && agentId) {
      const byAgent = linkedTargetForHubAgent(deps.getProjects, up.baseUrl, agentId);
      if (byAgent) return byAgent;
    }
    if (!sessionId || !probe) return null;
    const cacheKey = `${up.key}\0${sessionId}`;
    const until = notLinked.get(cacheKey);
    if (until !== undefined && until > Date.now()) return null;
    let found: GatewayTarget | null = null;
    try {
      const route = await resolveRoute(
        deps,
        'GET',
        `/api/sessions/${encodeURIComponent(sessionId)}`,
        new URLSearchParams(),
        null,
        Date.now() + probeTimeoutMs,
      );
      if (route && normHub(route.target.link.hubUrl) === up.key) found = route.target;
    } catch {
      return null;
    }
    if (!found) {
      if (notLinked.size > 5000) notLinked.clear();
      notLinked.set(cacheKey, Date.now() + NOT_LINKED_TTL_MS);
    }
    return found;
  }

  /**
   * The linked sessions' entries of a Hub snapshot, ids made local. Entries
   * are matched without asking the Hub (a snapshot can be long); a session not
   * yet known to be linked shows from its next event.
   */
  async function linkedEntries(up: Upstream, list: unknown): Promise<Record<string, unknown>[]> {
    if (!Array.isArray(list)) return [];
    const entries = list.filter(
      (item): item is Record<string, unknown> =>
        !!item && typeof item === 'object' && !Array.isArray(item),
    );
    // Every entry is resolved: the UI treats the snapshot as complete, so a
    // dropped linked session would lose its state until its next event, and
    // a waiting session may send none. Current Hubs name each entry's
    // project; known sessions resolve from the cache; the rest (an older
    // Hub's) are looked up on the Hub a few at a time.
    const targets: Array<GatewayTarget | null> = await Promise.all(
      entries.map((entry) => targetForEvent(up, entry, false)),
    );
    const unresolved = entries
      .map((entry, i) => ({ entry, i }))
      .filter(({ entry, i }) => !targets[i] && entry.projectId === undefined);
    let next = 0;
    const worker = async () => {
      while (next < unresolved.length) {
        const { entry, i } = unresolved[next++];
        targets[i] = await targetForEvent(up, entry, true);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(SNAPSHOT_LOOKUP_CONCURRENCY, unresolved.length) }, worker),
    );
    const out: Record<string, unknown>[] = [];
    for (const [i, entry] of entries.entries()) {
      const target = targets[i];
      if (!target) continue;
      const sessionId = relayedSessionId(entry);
      if (sessionId) {
        await rememberGatewayIds(target, [{ kind: 'session', id: sessionId }]).catch(() => {});
      }
      out.push(
        markRunnerSessionRows(
          toLocalIds(entry, hubScope(deps.getProjects, target)),
          deps.isRunnerSession,
        ) as Record<string, unknown>,
      );
    }
    return out;
  }

  async function relayInbound(up: Upstream, text: string): Promise<void> {
    let event: unknown;
    try {
      event = JSON.parse(text);
    } catch {
      return;
    }
    if (!event || typeof event !== 'object' || Array.isArray(event)) return;
    const e = event as Record<string, unknown>;
    if (typeof e.type !== 'string' || e.type === 'pong') return;
    // Runner presence belongs to the signed-in person, not one project. It
    // drives the per-project machine sections even before a session exists.
    if (isDesktopRunnerStatusEvent(e)) {
      if (isCurrent(up) && targetsOnHub(up.key).length) {
        deps.deliver({ ...e, [GATEWAY_SCOPE_FIELD]: hubKey(up.baseUrl) });
      }
      return;
    }
    if (HUB_LEVEL_EVENT_TYPES.has(e.type)) {
      const onHub = targetsOnHub(up.key);
      if (!isCurrent(up) || !onHub.length) return;
      deps.deliver(
        {
          ...(toLocalIds(e, onHub) as Record<string, unknown>),
          [GATEWAY_SCOPE_FIELD]: hubKey(up.baseUrl),
          [HUB_SCOPE_FIELD]: up.key,
        },
        { activeHub: up.key },
      );
      return;
    }
    if (isLinkedSnapshotType(e.type)) {
      const field = LINKED_SNAPSHOT_LISTS[e.type];
      if (!Array.isArray(e[field])) return;
      const entries = await linkedEntries(up, e[field]);
      if (!isCurrent(up)) return;
      deps.deliver({ type: e.type, [field]: entries, [GATEWAY_SCOPE_FIELD]: hubKey(up.baseUrl) });
      return;
    }
    // Other snapshots replace state the Hub's version would wipe out.
    if (SNAPSHOT_TYPE_RE.test(e.type)) return;
    if (e.type === 'error' && !relayedSessionId(e) && e.projectId === undefined) {
      const sessionId = unscopedErrorSession(up);
      if (!sessionId) return;
      e.sessionId = sessionId;
    }
    const target = await targetForEvent(up, e);
    if (!target || !isCurrent(up)) return;
    const sessionId = relayedSessionId(e);
    if (sessionId)
      await rememberGatewayIds(target, [{ kind: 'session', id: sessionId }]).catch(() => {});
    deps.deliver({
      ...(markRunnerSessionRows(
        toLocalIds(e, hubScope(deps.getProjects, target)),
        deps.isRunnerSession,
      ) as Record<string, unknown>),
      [GATEWAY_SCOPE_FIELD]: hubKey(up.baseUrl),
    });
  }

  /**
   * The session of a Hub error that names none. Current Hubs name the session
   * on every error a forwarded frame can cause; older ones answer the sending
   * socket without it. Such an error is attributed only when every frame sent
   * on this socket within the window was for one session; otherwise it could
   * belong to any of them and is dropped rather than shown on the wrong one.
   */
  function unscopedErrorSession(up: Upstream): string | null {
    const now = Date.now();
    up.sent = up.sent.filter((s) => now - s.at <= ERROR_CORRELATION_MS);
    const sessions = new Set(up.sent.map((s) => s.sessionId));
    return sessions.size === 1 ? [...sessions][0] : null;
  }

  function sendError(
    client: { send(data: string): void },
    sessionId: string,
    err: HubGatewayError,
  ) {
    try {
      client.send(JSON.stringify({ type: 'error', sessionId, error: err.message, code: err.code }));
    } catch {}
  }

  /**
   * A desktop-run session has a local row once this machine ran a turn, but
   * the UI still sees the Hub's session and names the Hub's agent
   * (`hub~<key>~<agent>`), which the local registry does not have. Its frames
   * belong to the Hub, which sends the turn back to this machine. A chat
   * naming a local agent stays local.
   */
  function hubSessionRunHere(sessionId: string, msg: Record<string, unknown>): boolean {
    if (!deps.isRunnerSession?.(sessionId)) return false;
    if (msg.type !== 'chat' || msg.agentId === undefined) return true;
    return typeof msg.agentId === 'string' && parseLocalAgentId(msg.agentId) !== null;
  }

  async function forward(
    client: { send(data: string): void },
    msg: Record<string, unknown>,
  ): Promise<boolean> {
    if (closed || typeof msg.type !== 'string' || !FORWARDED_FRAME_TYPES.has(msg.type)) {
      return false;
    }
    const sessionId = msg.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) return false;
    if (!gatewayTargets(deps.getProjects).length) return false;
    let routeDeps: HubGatewayDeps = deps;
    if (deps.hasLocalSession(sessionId)) {
      if (!hubSessionRunHere(sessionId, msg)) return false;
      routeDeps = {
        ...deps,
        hasLocalSession: (id) => id !== sessionId && deps.hasLocalSession(id),
      };
    }
    let target: GatewayTarget;
    try {
      const route = await resolveRoute(
        routeDeps,
        'GET',
        `/api/sessions/${encodeURIComponent(sessionId)}`,
        new URLSearchParams(),
        null,
      );
      if (!route) return false;
      target = route.target;
    } catch (err) {
      if (err instanceof HubGatewayError) {
        sendError(client, sessionId, err);
        return true;
      }
      throw err;
    }
    const clean: Record<string, unknown> = { ...msg };
    for (const f of SERVER_ONLY_FIELDS) delete clean[f];
    delete clean[GATEWAY_PERSON_FIELD];
    if (wsFrameFromPerson(client, msg)) clean[GATEWAY_PERSON_FIELD] = true;
    const frame = JSON.stringify(toRemoteIds(clean, hubScope(deps.getProjects, target)));
    const up = ensureUpstream(target);
    const sender: Sender = { client, sessionId, at: 0 };
    if (up.state === 'open' && up.ws?.readyState === WebSocket.OPEN) {
      sendUpstream(up, up.ws, frame, sender);
      return true;
    }
    if (up.state === 'signed_out') {
      sendError(client, sessionId, hubAuth(target));
      return true;
    }
    if (up.state === 'retrying') {
      // A frame sent by the person is worth an attempt now, not at the next backoff step.
      if (up.retryTimer) clearTimeout(up.retryTimer);
      up.retryTimer = null;
      up.state = 'idle';
      void connect(up);
    }
    const fail = () =>
      sendError(
        client,
        sessionId,
        up.state === 'signed_out' ? hubAuth(target) : hubOffline(target),
      );
    if (up.queue.length >= MAX_QUEUED_FRAMES) {
      fail();
      return true;
    }
    const entry = {
      frame,
      sender,
      fail,
      timer: setTimeout(() => {
        const i = up.queue.indexOf(entry);
        if (i >= 0) up.queue.splice(i, 1);
        fail();
      }, queueTimeoutMs),
    };
    entry.timer.unref?.();
    up.queue.push(entry);
    return true;
  }

  const interval =
    (opts.syncIntervalMs ?? 30_000) > 0 ? setInterval(sync, opts.syncIntervalMs ?? 30_000) : null;
  interval?.unref?.();

  return {
    active: () => !closed && gatewayTargets(deps.getProjects).length > 0,
    forward,
    sync,
    resync,
    statusEvents: () =>
      gatewayTargets(deps.getProjects).map((t) => ({
        type: HUB_GATEWAY_STATUS_EVENT,
        projectId: t.project.id,
        status: hubGatewayStatus(t),
        rejectedSignIns: hubGatewayRejectedSignIns(t),
      })),
    close() {
      closed = true;
      if (interval) clearInterval(interval);
      for (const up of [...upstreams.values()]) dropUpstream(up);
      setHubGatewayStatusListener(null);
      setHubGatewayLinksListener(null);
    },
  };
}

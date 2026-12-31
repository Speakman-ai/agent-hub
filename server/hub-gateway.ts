import {
  LOCAL_PROJECT_FIELDS,
  LOCAL_PROJECT_SUBPATHS,
  isLocalProjectPatch,
} from '../shared/utils/settingsScopes.js';
import { HUB_LEVEL_API_PATH_RE } from '../shared/utils/hubLevelSurfaces.js';
import { isHubAssistantRole } from '../shared/utils/hub.js';
/**
 * Desktop Hub gateway: the bundled local server forwards a linked project's
 * REST calls to the Hub project it is linked to, so the desktop window only
 * ever talks to localhost and never holds a Hub key.
 *
 * A project goes through the gateway when its `remoteLink.gateway` is set
 * (its data lives on the Hub). The key comes from Electron main per request,
 * one saved sign-in per Hub URL, shared by every project on that Hub.
 *
 * What is forwarded:
 * - `/api/projects/<localId>/<rest>`: everything under the project. The bare
 *   `/api/projects/<localId>` row stays local, since it holds the link itself.
 * - `/api/sessions/<id>/...`, `/api/agents/<id>/...`, `/api/messages/<id>/...`:
 *   routed by the id (see `resolveRoute`).
 * - `GET /api/agents?projectId=<localId>`: the Hub's agents of that project.
 * - `/api/me/rules[/<id>]` naming a linked project in `?projectId` (or the
 *   body's `projectId` on create): the caller's personal rules on that Hub.
 * - `POST /api/upload` and `/api/upload/file` with `?sessionId=`: to the Hub
 *   whose session the attachment is for, so its turn finds the file there. A
 *   desktop-run session's turn stages files on this machine and keeps them here.
 * - Hub-level surfaces (`HUB_LEVEL_API_PATH_RE`: reminders, todos, the Server
 *   Agent, the bell inbox, Google, Hub chat): to the Hub of the project named
 *   in `X-Agent-Hub-Project`, when that project is a gateway project. With a
 *   local project or none the local server answers. Agent callers never are.
 *
 * - `/api/pr/*` actions (merge, close, status, reads) on an Agent Hub-hosted PR
 *   (`prUrl` is `/projects/<remoteId>/pulls/<n>`): to the Hub whose linked
 *   project has that remote id, preferring the shown project
 *   (`nativePrActionRoute`). The local server has no such project, and
 *   GitHub PR URLs stay local.
 * - `finalize.sh` reads from a desktop-run session (`agentFinalizeReadRoute`):
 *   the session's own latest Finalize run and step output, from the Hub
 *   whose review loop runs it.
 *
 * Project ids are rewritten local to remote in the path, query and JSON body,
 * and remote to local in JSON responses (`projectId`, `project_id`, and URLs
 * under `/api/projects/`). Agent callers (spawn keys, the global key, the
 * session header) reach only the project's board, wiki and skills, and read
 * its notes and memory (`isAgentGatewayPath`): that is what the kanban and
 * wiki wrappers of a Local session call.
 */
import { createHash } from 'node:crypto';
import { Readable, pipeline } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import type { NextFunction, Request, Response } from 'express';
import type Database from 'better-sqlite3';
import { isLocalBundledServer } from './local-mode.js';
import { isAgentCaller } from './routes/approvals.js';
import { GATEWAY_CALLER_HEADER, GATEWAY_CALLER_SESSION_HEADER } from './epic-plan-approval.js';
import {
  RemoteHubBridgeError,
  remoteHubCredentialSuperseded,
  remoteHubFetchAs,
  remoteKeyRejected,
} from './remote-hubs.js';
import { stripPairingCredentials } from './local-network.js';
import { REMOTE_PROXY_TIMEOUT_MS, remoteHost } from './linked-remote.js';
import { isCloudRunLocalSession } from './desktop-runner/turn-context.js';
import { runnerSessionRouteOwner } from './hub-gateway-session-routes.js';
import { collapseSessionIdList, isSingleSessionId } from './session-id-list.js';
import { parseNativePrUrl } from './native-pr/url.js';
import type { AuthenticatedRequest } from './auth.js';
import type { HeldForwardStart, LocalForwardHold } from './local-forward-hold.js';
import type { Agent, Project, ProjectRemoteLink } from './types.js';

/** Request header naming the local project a session, agent or message id belongs to. */
export const GATEWAY_PROJECT_HEADER = 'x-agent-hub-project';

export type HubGatewayErrorCode =
  | 'hub_offline'
  | 'hub_slow'
  | 'hub_auth'
  | 'project_ambiguous'
  | 'session_unlinked';
export type HubGatewayStatus = 'unknown' | 'ok' | 'offline' | 'signed_out';

export interface GatewayTarget {
  project: Project;
  link: ProjectRemoteLink;
}

export interface HubGatewayDeps {
  findProject: (projectId: string) => Project | null;
  getProjects: () => Project[];
  /** Whether the id is a session in the local DB. */
  hasLocalSession: (sessionId: string) => boolean;
  /** Whether the id is a message in the local DB. */
  hasLocalMessage: (messageId: string) => boolean;
  /**
   * The local project of a local session: for a runner row, the linked
   * project it runs for. Decides the Hub of a runner row and an agent's
   * Finalize reads.
   */
  sessionProjectId?: (sessionId: string) => string | null;
  /** Whether a local session row is the desktop runner's copy of a Hub session. */
  isRunnerSession?: (sessionId: string) => boolean;
  /** The session of a local message, so a runner session's messages reach its Hub. */
  messageSessionId?: (messageId: string) => string | null;
  /**
   * Hold a Local chat's forward card while the Hub starts it (see
   * `holdLocalForward`). Without it such a card is sent unheld.
   */
  holdLocalForward?: (chatSessionId: string, dispatchKey: string) => LocalForwardHold | null;
}

// ── link lookup ────────────────────────────────────────────────────────────

/** The project's link when its REST calls go to the Hub, else null. Local mode only. */
export function gatewayLinkFor(project: Project | null | undefined): ProjectRemoteLink | null {
  if (!isLocalBundledServer()) return null;
  const link = project?.remoteLink;
  if (!link?.gateway || !link.hubUrl || !link.projectId) return null;
  return link;
}

export function gatewayTargets(getProjects: () => Project[]): GatewayTarget[] {
  const out: GatewayTarget[] = [];
  for (const project of getProjects()) {
    const link = gatewayLinkFor(project);
    if (link) out.push({ project, link });
  }
  return out;
}

export function normHub(url: string): string {
  return url.replace(/\/+$/, '').toLowerCase();
}

/**
 * The Hub (as `normHub`) serving a project's Hub-level surfaces, or null when
 * the local server does: a local project, no project, or outside the desktop.
 */
export function gatewayHubOfProject(
  findProject: (projectId: string) => Project | null,
  projectId: string | null | undefined,
): string | null {
  if (!projectId) return null;
  const link = gatewayLinkFor(findProject(projectId));
  return link ? normHub(link.hubUrl) : null;
}

/**
 * Identity of what a link points at: the Hub and the project on it. Every
 * cache below is keyed by this, never by the local project id, so relinking
 * or unlinking a project can never reuse what was learned about another Hub
 * project. The local project is found from the current links when read.
 */
export function gatewayLinkKey(link: Pick<ProjectRemoteLink, 'hubUrl' | 'projectId'>): string {
  return `${normHub(link.hubUrl)}\0${link.projectId}`;
}

/** Linked local projects that currently point at a Hub project. */
function targetsForRemote(
  getProjects: () => Project[],
  hubUrl: string,
  remoteProjectId: string,
): GatewayTarget[] {
  const key = gatewayLinkKey({ hubUrl, projectId: remoteProjectId });
  return gatewayTargets(getProjects).filter((t) => gatewayLinkKey(t.link) === key);
}

/** The linked local project for a remote project on a Hub. */
export function localTargetForRemote(
  getProjects: () => Project[],
  hubUrl: string,
  remoteProjectId: string,
): GatewayTarget | null {
  return targetsForRemote(getProjects, hubUrl, remoteProjectId)[0] ?? null;
}

// ── per-project status ─────────────────────────────────────────────────────

export type HubGatewayTransport = 'rest' | 'live';

// Keyed by local project id, but each entry remembers the link it was seen
// on; after a relink it no longer counts. REST calls and the live WebSocket
// each keep their own status, so a REST call that succeeds while the live
// connection is down does not report the project as fine.
// A `signed_out` entry also names the saved sign-in (`hubId`) whose key the
// Hub refused, when known.
const statuses = new Map<
  string,
  {
    transport: HubGatewayTransport;
    status: HubGatewayStatus;
    link: string;
    rejected: string | null;
  }
>();
type HubGatewayStatusListener = (
  projectId: string,
  status: HubGatewayStatus,
  rejectedSignIns: string[],
) => void;
let statusListener: HubGatewayStatusListener | null = null;

/**
 * Called when a linked project's reachability, or the set of sign-ins it saw
 * rejected, changes (for the WebSocket relay and UI).
 */
export function setHubGatewayStatusListener(fn: HubGatewayStatusListener | null): void {
  statusListener = fn;
}

const statusKey = (projectId: string, transport: HubGatewayTransport) =>
  `${transport}\0${projectId}`;

/** One transport's last known status for the project. */
export function hubGatewayTransportStatus(
  target: GatewayTarget,
  transport: HubGatewayTransport,
): HubGatewayStatus {
  const entry = statuses.get(statusKey(target.project.id, transport));
  return entry && entry.link === gatewayLinkKey(target.link) ? entry.status : 'unknown';
}

const SEVERITY: Record<HubGatewayStatus, number> = {
  unknown: 0,
  ok: 1,
  offline: 2,
  signed_out: 3,
};

/**
 * The status shown for a project: the worse of its REST and live statuses,
 * so the project reads ok only when nothing known is failing.
 */
export function combineHubGatewayStatus(
  rest: HubGatewayStatus,
  live: HubGatewayStatus,
): HubGatewayStatus {
  return SEVERITY[live] > SEVERITY[rest] ? live : rest;
}

export function hubGatewayStatus(target: GatewayTarget): HubGatewayStatus {
  return combineHubGatewayStatus(
    hubGatewayTransportStatus(target, 'rest'),
    hubGatewayTransportStatus(target, 'live'),
  );
}

/**
 * The saved sign-ins (Electron keystore ids) whose key the Hub refused, for a
 * signed-out project; empty otherwise or when no transport knew which key it
 * sent. A new sign-in gets a new id, so the desktop UI can tell a rejection of
 * the key in use now from one of a key it has since replaced.
 */
export function hubGatewayRejectedSignIns(target: GatewayTarget): string[] {
  if (hubGatewayStatus(target) !== 'signed_out') return [];
  const link = gatewayLinkKey(target.link);
  const ids = new Set<string>();
  for (const transport of ['rest', 'live'] as const) {
    const entry = statuses.get(statusKey(target.project.id, transport));
    if (entry?.link === link && entry.status === 'signed_out' && entry.rejected) {
      ids.add(entry.rejected);
    }
  }
  return [...ids].sort();
}

/**
 * Record what one transport saw. `null` forgets it (the live connection was
 * closed on purpose, so it no longer says anything). `rejected` is the saved
 * sign-in whose key a `signed_out` came from.
 */
export function setHubGatewayStatus(
  target: GatewayTarget,
  status: HubGatewayStatus | null,
  transport: HubGatewayTransport = 'rest',
  rejected: string | null = null,
): void {
  const projectId = target.project.id;
  const prev = hubGatewayStatus(target);
  const prevRejected = hubGatewayRejectedSignIns(target).join(',');
  const key = statusKey(projectId, transport);
  if (status === null) statuses.delete(key);
  else {
    statuses.set(key, {
      transport,
      status,
      link: gatewayLinkKey(target.link),
      rejected: status === 'signed_out' ? rejected : null,
    });
  }
  const next = hubGatewayStatus(target);
  const nextRejected = hubGatewayRejectedSignIns(target);
  // A rejection of another key changes what the UI must know while the
  // status stays signed out.
  if (prev !== next || prevRejected !== nextRejected.join(',')) {
    try {
      statusListener?.(projectId, next, nextRejected);
    } catch {}
  }
}

export function clearHubGatewayStatuses(): void {
  statuses.clear();
}

let linksListener: (() => void) | null = null;

/** Called after a project's link changed or was removed (the WebSocket relay re-syncs). */
export function setHubGatewayLinksListener(fn: (() => void) | null): void {
  linksListener = fn;
}

/** Drop what is held for a local project whose link changed or was removed. */
export function forgetHubGatewayProject(projectId: string): void {
  const held =
    statuses.has(statusKey(projectId, 'rest')) || statuses.has(statusKey(projectId, 'live'));
  statuses.delete(statusKey(projectId, 'rest'));
  statuses.delete(statusKey(projectId, 'live'));
  // The UI drops a warning it showed for the old link.
  if (held) {
    try {
      statusListener?.(projectId, 'unknown', []);
    } catch {}
  }
  if (linksListener) queueMicrotask(() => linksListener?.());
}

// ── errors ─────────────────────────────────────────────────────────────────

export class HubGatewayError extends Error {
  constructor(
    readonly code: HubGatewayErrorCode,
    readonly status: number,
    readonly projectId: string | null,
    readonly hubHost: string | null,
    message: string,
    readonly projectIds: string[] = [],
  ) {
    super(message);
  }

  toJSON() {
    return {
      error: this.message,
      code: this.code,
      projectId: this.projectId,
      hub: this.hubHost,
      ...(this.projectIds.length ? { projectIds: this.projectIds } : {}),
    };
  }
}

function ambiguous(targets: GatewayTarget[]): HubGatewayError {
  return new HubGatewayError(
    'project_ambiguous',
    409,
    null,
    null,
    `More than one linked project has this id. Send the project in the ${GATEWAY_PROJECT_HEADER} header.`,
    targets.map((t) => t.project.id),
  );
}

/** A Hub session this computer ran whose local project no longer links that Hub. */
function runnerUnlinked(projectId: string | null): HubGatewayError {
  return new HubGatewayError(
    'session_unlinked',
    409,
    projectId,
    null,
    'This session belongs to a Hub project this computer is no longer linked to. Link the project again to open it.',
  );
}

export function hubAuth(target: GatewayTarget): HubGatewayError {
  const host = remoteHost(target.link.hubUrl);
  return new HubGatewayError(
    'hub_auth',
    422,
    target.project.id,
    host,
    `Signed out of ${host}. Sign in again to use this project.`,
  );
}

export function hubOffline(target: GatewayTarget): HubGatewayError {
  const host = remoteHost(target.link.hubUrl);
  return new HubGatewayError(
    'hub_offline',
    502,
    target.project.id,
    host,
    `${host} is unreachable. This project is offline until it answers.`,
  );
}

/** The Hub is up but did not finish this request; the project stays online. */
function hubSlow(target: GatewayTarget): HubGatewayError {
  const host = remoteHost(target.link.hubUrl);
  return new HubGatewayError(
    'hub_slow',
    504,
    target.project.id,
    host,
    `${host} is taking too long to finish this request. Try again in a moment.`,
  );
}

// ── fetch ──────────────────────────────────────────────────────────────────

function replayableBody(body: RequestInit['body']): boolean {
  return (
    body === undefined ||
    body === null ||
    typeof body === 'string' ||
    body instanceof Uint8Array ||
    body instanceof ArrayBuffer ||
    body instanceof URLSearchParams
  );
}

/** The request never left this machine, so sending it again cannot repeat it. */
const NOT_SENT_CODES = new Set([
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETDOWN',
  'ENETUNREACH',
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT',
]);
/** The connection broke at an unknown point: the Hub may have acted on the request. */
const MAYBE_SENT_CODES = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET']);
const RETRY_DELAYS_MS = [250, 1_000, 2_500];
const STALL_MS = 5_000;
const HEALTH_PROBE_TIMEOUT_MS = 5_000;
/**
 * Longest wait for a Hub that is up but still working on a request. Below the
 * 300s after which fetch gives up on response headers and the load balancer
 * drops an idle connection.
 */
const SLOW_REQUEST_LIMIT_MS = 290_000;
const REPEATABLE_POST_RE = /^\/api\/sessions\/[^/]+\/(?:workspace\/ensure|forward-check)$/;

/** The system or undici code behind a failed `fetch`, which hides it in `cause`. */
function networkErrorCode(err: unknown): string | null {
  let e = err;
  for (let depth = 0; depth < 5 && e && typeof e === 'object'; depth += 1) {
    const { code, cause, errors } = e as { code?: unknown; cause?: unknown; errors?: unknown };
    if (typeof code === 'string') return code;
    e = cause ?? (Array.isArray(errors) ? errors[0] : undefined);
  }
  return null;
}

/** Sending the request twice has the same effect as sending it once. */
function isRepeatable(path: string, init: RequestInit): boolean {
  const method = (init.method ?? 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD') return true;
  return (
    method === 'POST' && REPEATABLE_POST_RE.test(path.split('?')[0]) && replayableBody(init.body)
  );
}

function canResend(code: string | null, init: RequestInit, repeatable: boolean): boolean {
  if (!code || !replayableBody(init.body)) return false;
  if (NOT_SENT_CODES.has(code)) return true;
  return MAYBE_SENT_CODES.has(code) && repeatable;
}

/** Whether the Hub itself answers; a proxy's 502 in front of a dead one does not count. */
async function hubAnswers(hubUrl: string, signal: AbortSignal, timeoutMs: number) {
  try {
    const res = await fetch(`${hubUrl.replace(/\/+$/, '')}/api/health`, {
      redirect: 'manual',
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    });
    await res.body?.cancel().catch(() => {});
    return res.ok;
  } catch {
    return false;
  }
}

type HubAnswer = { res: globalThis.Response; hubId?: string };

/**
 * Send a repeatable request, and a second copy if nothing answers within
 * `stallMs`; the first answer wins and the other copy is aborted. A connection
 * that died silently (network change, sleep) takes requests and never answers.
 * The delay outlasts the 4s fetch keeps an idle connection, so the copy does
 * not land on another dead one.
 */
async function sendWithBackup(
  send: (signal: AbortSignal) => Promise<HubAnswer>,
  signal: AbortSignal,
  stallMs: number,
): Promise<HubAnswer> {
  const copies: AbortController[] = [];
  const start = async () => {
    const copy = new AbortController();
    copies.push(copy);
    const answer = await send(AbortSignal.any([signal, copy.signal]));
    return { answer, copy };
  };
  const first = start();
  const stalled = new AbortController();
  const early = await Promise.race([
    first.finally(() => stalled.abort()),
    sleep(stallMs, null, { signal: AbortSignal.any([signal, stalled.signal]) }).catch(() => first),
  ]);
  let won = early;
  if (!won) {
    try {
      won = await Promise.any([first, start()]);
    } catch (err) {
      throw err instanceof AggregateError ? err.errors[0] : err;
    }
  }
  for (const copy of copies) if (copy !== won.copy) copy.abort();
  return won.answer;
}

/**
 * Call the target's Hub as the user. The key lookup and the response headers
 * share one deadline (`REMOTE_PROXY_TIMEOUT_MS`); the body read keeps it until
 * `done()`. A failed connection is retried briefly, so a short network drop
 * does not read as an offline Hub; a Hub already known offline fails at once.
 * A repeatable request that gets no answer is sent once more on a new connection.
 * With `slowLimitMs`, a deadline that passes while the Hub still answers its
 * health check is extended up to that limit: preparing a workspace takes minutes.
 * Throws `HubGatewayError` for a dead or missing sign-in and for network
 * failures, and records the project's status either way.
 */
export async function hubGatewayFetch(
  target: GatewayTarget,
  path: string,
  init: RequestInit = {},
  opts: {
    timeoutMs?: number;
    deadlineAt?: number;
    signal?: AbortSignal;
    /** Send no Hub credential (the request carries its own, e.g. a preview ticket). */
    anonymous?: boolean;
    /** How long a repeatable request may go unanswered before a second copy is sent. */
    stallMs?: number;
    /** Total wait for response headers while the Hub is up; without it the deadline is final. */
    slowLimitMs?: number;
  } = {},
): Promise<{ res: globalThis.Response; done: () => void }> {
  let timeoutMs = opts.timeoutMs ?? REMOTE_PROXY_TIMEOUT_MS;
  if (opts.deadlineAt !== undefined) timeoutMs = Math.min(timeoutMs, opts.deadlineAt - Date.now());
  if (timeoutMs <= 0) {
    setHubGatewayStatus(target, 'offline');
    throw hubOffline(target);
  }
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  let timer: NodeJS.Timeout | undefined;
  let answered = false;
  let finished = false;
  let extended = false;
  let checking = false;
  let slow = false;
  const slowUntil = Date.now() + (opts.slowLimitMs ?? 0);
  let expire!: () => void;
  const deadline = new Promise<never>((_, reject) => {
    expire = () => {
      ctrl.abort();
      reject(Object.assign(new Error('timeout'), { code: 'timeout' }));
    };
  });
  // An expiry while only the body is being read has no other listener.
  deadline.catch(() => {});
  const onDeadline = async () => {
    if (answered || opts.slowLimitMs === undefined) return expire();
    checking = true;
    const alive = await hubAnswers(
      target.link.hubUrl,
      ctrl.signal,
      Math.min(HEALTH_PROBE_TIMEOUT_MS, timeoutMs),
    );
    checking = false;
    if (finished || ctrl.signal.aborted) return;
    // The answer arrived during the check: its body gets a fresh deadline.
    if (answered) return arm(timeoutMs);
    const left = slowUntil - Date.now();
    if (!alive || left <= 0) {
      slow = alive;
      return expire();
    }
    extended = true;
    arm(Math.min(timeoutMs, left));
  };
  const arm = (ms: number) => {
    timer = setTimeout(() => void onDeadline(), ms);
    timer.unref?.();
  };
  arm(timeoutMs);
  const done = () => {
    finished = true;
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  };
  const wasOffline = hubGatewayTransportStatus(target, 'rest') === 'offline';
  // Preview traffic: even a GET can spend its single-use ticket, and what a GET
  // does in the previewed app is unknown.
  const repeatable = !opts.anonymous && isRepeatable(path, init);
  // Kept for the log: a deadline that ends a retry wait would hide it.
  let lastNetworkCode: string | null = null;
  let res: globalThis.Response;
  // A key replaced by a new sign-in while the request was out: its rejection
  // is not news about the Hub. A body that can be sent again is retried once
  // with the new key.
  for (let attempt = 0; ; attempt += 1) {
    let hubId: string | undefined;
    try {
      const send = (signal: AbortSignal): Promise<HubAnswer> =>
        opts.anonymous
          ? fetch(`${target.link.hubUrl.replace(/\/+$/, '')}${path}`, {
              ...init,
              redirect: 'manual',
              signal,
            }).then((r) => ({ res: r }))
          : remoteHubFetchAs(target.link.hubUrl, path, { ...init, redirect: 'manual', signal });
      const call = () =>
        repeatable
          ? sendWithBackup(send, ctrl.signal, opts.stallMs ?? STALL_MS)
          : send(ctrl.signal);
      for (let retry = 0; ; retry += 1) {
        try {
          ({ res, hubId } = await Promise.race([call(), deadline]));
          answered = true;
          if (extended && !checking) {
            clearTimeout(timer);
            arm(timeoutMs);
          }
          break;
        } catch (err) {
          const code = networkErrorCode(err);
          lastNetworkCode = code ?? lastNetworkCode;
          if (
            wasOffline ||
            ctrl.signal.aborted ||
            retry >= RETRY_DELAYS_MS.length ||
            !canResend(code, init, repeatable)
          )
            throw err;
          await Promise.race([
            sleep(RETRY_DELAYS_MS[retry], undefined, { signal: ctrl.signal }),
            deadline,
          ]);
        }
      }
    } catch (err) {
      done();
      if (
        err instanceof RemoteHubBridgeError &&
        (err.code === 'signed_out' || err.code === 'unknown_hub')
      ) {
        setHubGatewayStatus(target, 'signed_out');
        throw hubAuth(target);
      }
      // The caller cancelled: that says nothing about the Hub.
      if (opts.signal?.aborted) throw hubOffline(target);
      if (!wasOffline) {
        // Names only: an error message can quote a header value.
        const reason = lastNetworkCode ?? (err instanceof Error ? err.name : 'unknown');
        console.warn(
          `[hub-gateway] ${init.method ?? 'GET'} ${path.split('?')[0]} ${slow ? 'was not finished by' : 'did not reach'} ${remoteHost(target.link.hubUrl)}: ${reason}`,
        );
      }
      if (slow) {
        setHubGatewayStatus(target, 'ok');
        throw hubSlow(target);
      }
      setHubGatewayStatus(target, 'offline');
      throw hubOffline(target);
    }
    // Without a key there is no saved sign-in to reject; a 401 belongs to the
    // request's own credential and goes back to the caller.
    if (opts.anonymous || !(await remoteKeyRejected(res))) break;
    const superseded = await Promise.race([
      remoteHubCredentialSuperseded(target.link.hubUrl, hubId),
      deadline,
    ]).catch(() => null);
    if (superseded === null) {
      done();
      setHubGatewayStatus(target, 'offline');
      throw hubOffline(target);
    }
    if (superseded && attempt === 0 && replayableBody(init.body)) {
      await res.body?.cancel().catch(() => {});
      // The retry waits for its own answer, so it can be extended like the first.
      answered = false;
      continue;
    }
    done();
    if (!superseded) setHubGatewayStatus(target, 'signed_out', 'rest', hubId ?? null);
    throw hubAuth(target);
  }
  setHubGatewayStatus(target, 'ok');
  return { res, done };
}

// ── id rewriting ───────────────────────────────────────────────────────────

const PROJECT_ID_KEYS = new Set(['projectId', 'project_id']);
const MAX_WALK_DEPTH = 64;

const AGENT_NS_RE = /^hub~([0-9a-f]{12})~(.+)$/;
// Keys holding one agent id (`agent_id`, `to_agent_id`, `agentId`,
// `sessionAgentId`, ...) or a list of them.
const AGENT_KEY_RE = /(?:^|_)agent_id$|^agentId$|AgentId$/;
const AGENT_LIST_KEY_RE = /(?:^|_)agent_ids$|^agentIds$|AgentIds$/;
// Arrays whose items are agents (`id` is the agent id).
const AGENT_ARRAY_KEYS = new Set(['agents']);
// Keys holding one agent row (`{session, agent}` from /api/me/hub-session).
const AGENT_OBJECT_KEYS = new Set(['agent']);
// Only a navigation field holding a path into the API is a link the UI
// follows; free text (wiki pages, card descriptions, messages) that mentions
// such a path, and URLs of other sites, are user content and pass unchanged.
const NAV_KEY_RE = /(?:^|_)(?:url|href|path|link)s?$|(?:Url|Href|Path|Link)s?$/;
const PROJECT_PATH_RE = /^\/api\/projects\/([^/?#]+)(?=[/?#]|$)/;

/** Short stable key of a Hub base URL, used in local agent ids. */
export function hubKey(hubUrl: string): string {
  return createHash('sha256').update(normHub(hubUrl)).digest('hex').slice(0, 12);
}

/**
 * The id the UI sees for an agent on a linked Hub. Agent ids are chosen by
 * people: unique on one Hub, but repeated across Hubs and by local agents,
 * while the UI keys selection, caches and routes by agent id alone. Naming
 * the Hub makes the id unique on this machine and names the agent itself, so
 * it stays right for an agent of another project on that Hub (a session
 * advisor) and across relinks.
 */
export function localAgentId(hubUrl: string, remoteAgentId: string): string {
  return `hub~${hubKey(hubUrl)}~${remoteAgentId}`;
}

export function parseLocalAgentId(id: string): { hubKey: string; agentId: string } | null {
  const m = AGENT_NS_RE.exec(id);
  return m ? { hubKey: m[1], agentId: m[2] } : null;
}

/**
 * Every linked project on one Hub. Ids in a Hub's answers can name any of its
 * projects (a card's session, a session's advisor), so rewriting covers the
 * whole Hub, not just the project a request was routed through.
 */
export type HubScope = GatewayTarget[];

/** The linked projects on the target's Hub, the target first. */
export function hubScope(getProjects: () => Project[], target: GatewayTarget): HubScope {
  const hub = normHub(target.link.hubUrl);
  return [
    target,
    ...gatewayTargets(getProjects).filter(
      (t) => t.project.id !== target.project.id && normHub(t.link.hubUrl) === hub,
    ),
  ];
}

type Direction = 'local' | 'remote';

/** A path starting `/api/projects/<id>` with the id mapped; anything else unchanged. */
function navPath(v: string, projects: Map<string, string>): string {
  const m = PROJECT_PATH_RE.exec(v);
  if (!m) return v;
  let id: string;
  try {
    id = decodeURIComponent(m[1]);
  } catch {
    return v;
  }
  const to = projects.get(id);
  return to === undefined ? v : `/api/projects/${encodeURIComponent(to)}${v.slice(m[0].length)}`;
}

/** A Hub API path with its project id made local (redirect targets). */
export function localApiPath(path: string, scope: HubScope): string {
  const projects = new Map<string, string>();
  for (const t of scope)
    if (!projects.has(t.link.projectId)) projects.set(t.link.projectId, t.project.id);
  return navPath(path, projects);
}

function rewrite(
  value: unknown,
  scopeIn: GatewayTarget | HubScope,
  dir: Direction,
  root?: 'agent' | 'agents',
): unknown {
  const scope = Array.isArray(scopeIn) ? scopeIn : [scopeIn];
  const hubUrl = scope[0].link.hubUrl;
  const key = hubKey(hubUrl);
  const projects = new Map<string, string>();
  for (const t of scope) {
    const [from, to] =
      dir === 'local' ? [t.link.projectId, t.project.id] : [t.project.id, t.link.projectId];
    if (!projects.has(from)) projects.set(from, to);
  }
  const project = (v: unknown): unknown =>
    typeof v === 'string' && projects.has(v) ? projects.get(v) : v;
  const nav = (v: unknown): unknown => (typeof v === 'string' ? navPath(v, projects) : v);
  const agent = (v: unknown): unknown => {
    if (typeof v !== 'string' || !v) return v;
    if (dir === 'local') return localAgentId(hubUrl, v);
    const parsed = parseLocalAgentId(v);
    return parsed && parsed.hubKey === key ? parsed.agentId : v;
  };
  const walk = (v: unknown, depth: number, agentObject = false): unknown => {
    if (depth > MAX_WALK_DEPTH) return v;
    if (typeof v !== 'object' || v === null) return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (PROJECT_ID_KEYS.has(k)) out[k] = project(x);
        else if (AGENT_KEY_RE.test(k) || (agentObject && k === 'id')) out[k] = agent(x);
        else if (AGENT_LIST_KEY_RE.test(k) && Array.isArray(x)) out[k] = x.map(agent);
        else if (AGENT_ARRAY_KEYS.has(k) && Array.isArray(x))
          out[k] = x.map((item) => walk(item, depth + 1, true));
        else if (AGENT_OBJECT_KEYS.has(k) && x && typeof x === 'object' && !Array.isArray(x))
          out[k] = walk(x, depth + 1, true);
        else if (NAV_KEY_RE.test(k) && typeof x === 'string') out[k] = nav(x);
        else if (NAV_KEY_RE.test(k) && Array.isArray(x)) out[k] = x.map(nav);
        else out[k] = walk(x, depth + 1);
      }
      return out;
    }
    return v;
  };
  if (root === 'agent') return walk(value, 0, true);
  if (root === 'agents' && Array.isArray(value)) return value.map((x) => walk(x, 1, true));
  return walk(value, 0);
}

/** Request side: local project ids and agent ids of this Hub become the Hub's. */
export function toRemoteIds(value: unknown, scope: GatewayTarget | HubScope): unknown {
  return rewrite(value, scope, 'remote');
}

/**
 * Response side: the Hub's project ids become the local ones of the projects
 * that link them, and agent ids get the Hub namespace. `root` says the value
 * itself is an agent or a list of agents.
 */
export function toLocalIds(
  value: unknown,
  scope: GatewayTarget | HubScope,
  root?: 'agent' | 'agents',
): unknown {
  return rewrite(value, scope, 'local', root);
}

// ── id → project table ─────────────────────────────────────────────────────

export type GatewayIdKind = 'session' | 'message';

let dbOverride: Database.Database | null = null;
const prepared = new WeakSet<Database.Database>();

/** Test seam: use this database for the id table. Pass null to restore. */
export function setHubGatewayDb(db: Database.Database | null): void {
  dbOverride = db;
}

async function routesDb(): Promise<Database.Database> {
  const db = dbOverride ?? (await import('./db.js')).getDb();
  if (!prepared.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS hub_gateway_owners (
        kind TEXT NOT NULL,
        hub_url TEXT NOT NULL,
        remote_id TEXT NOT NULL,
        remote_project_id TEXT NOT NULL,
        seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now')),
        PRIMARY KEY (kind, hub_url, remote_id)
      );
      CREATE TABLE IF NOT EXISTS local_session_hub_cards (
        session_id TEXT NOT NULL,
        card_id TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now')),
        PRIMARY KEY (session_id, card_id)
      );
    `);
    prepared.add(db);
  }
  return db;
}

/**
 * Remember that these session or message ids belong to the target's Hub
 * project. Rows name the Hub and the remote project, not the local one, since
 * a local project can be relinked to another Hub project.
 */
export async function rememberGatewayIds(
  target: GatewayTarget,
  ids: Array<{ kind: GatewayIdKind; id: string }>,
): Promise<void> {
  if (!ids.length) return;
  const db = await routesDb();
  const stmt = db.prepare(
    `INSERT INTO hub_gateway_owners (kind, hub_url, remote_id, remote_project_id)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (kind, hub_url, remote_id) DO UPDATE SET
       remote_project_id = excluded.remote_project_id,
       seen_at = strftime('%Y-%m-%dT%H:%M:%f', 'now')`,
  );
  const hub = normHub(target.link.hubUrl);
  db.transaction(() => {
    for (const { kind, id } of ids) stmt.run(kind, hub, id, target.link.projectId);
  })();
}

/**
 * Remember a card a Local session's agent created on its linked Hub board.
 * The card is created without the session (the Hub has no such session), and
 * is linked to it when Finalize moves the session to the Hub.
 */
export async function recordLocalSessionHubCard(sessionId: string, cardId: string): Promise<void> {
  try {
    const db = await routesDb();
    db.prepare(
      'INSERT OR IGNORE INTO local_session_hub_cards (session_id, card_id) VALUES (?, ?)',
    ).run(sessionId, cardId);
  } catch (err) {
    // Kept in memory instead, so Finalize still links it; only a restart before
    // the move could lose it, and that is logged here.
    console.warn(
      `[hub-gateway] could not save card ${cardId} of session ${sessionId}, keeping it in memory: ${err instanceof Error ? err.message : err}`,
    );
    const held = unsavedCards.get(sessionId) ?? new Set<string>();
    held.add(cardId);
    unsavedCards.set(sessionId, held);
  }
}

// Cards whose record could not be saved, per Local session.
const unsavedCards = new Map<string, Set<string>>();

/**
 * Cards a Local session's agent created on the Hub board, oldest first. Throws
 * when the saved list cannot be read: the caller must not take that for none.
 */
export async function localSessionHubCards(sessionId: string): Promise<string[]> {
  const db = await routesDb();
  const saved = (
    db
      .prepare(
        'SELECT card_id FROM local_session_hub_cards WHERE session_id = ? ORDER BY created_at, card_id',
      )
      .all(sessionId) as Array<{ card_id: string }>
  ).map((r) => r.card_id);
  return [...new Set([...saved, ...(unsavedCards.get(sessionId) ?? [])])];
}

export async function forgetLocalSessionHubCards(sessionId: string): Promise<void> {
  unsavedCards.delete(sessionId);
  const db = await routesDb();
  db.prepare('DELETE FROM local_session_hub_cards WHERE session_id = ?').run(sessionId);
}

/** The id of a card in a card-create answer: the card itself or `{ card }`. */
export function createdCardId(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const obj = body as { id?: unknown; card?: { id?: unknown } | null };
  const id = typeof obj.id === 'string' ? obj.id : obj.card?.id;
  return typeof id === 'string' && id ? id : null;
}

/** The Hub projects an id was seen on, one per Hub. */
export async function lookupGatewayOwners(
  kind: GatewayIdKind,
  id: string,
): Promise<Array<{ hubUrl: string; remoteProjectId: string }>> {
  const db = await routesDb();
  const rows = db
    .prepare(
      `SELECT hub_url, remote_project_id FROM hub_gateway_owners WHERE kind = ? AND remote_id = ?`,
    )
    .all(kind, id) as Array<{ hub_url: string; remote_project_id: string }>;
  return rows.map((r) => ({ hubUrl: r.hub_url, remoteProjectId: r.remote_project_id }));
}

const MAX_LEARNED_IDS = 5000;

/**
 * Ids worth remembering in a Hub response: sessions (rows with `agent_id`,
 * and every `session_id` reference) and messages (rows with `session_id` and
 * `role`).
 */
export function collectGatewayIds(value: unknown): Array<{ kind: GatewayIdKind; id: string }> {
  const out = new Map<string, { kind: GatewayIdKind; id: string }>();
  const add = (kind: GatewayIdKind, id: unknown) => {
    if (typeof id !== 'string' || !id || id.length > 200 || out.size >= MAX_LEARNED_IDS) return;
    out.set(`${kind}\0${id}`, { kind, id });
  };
  const walk = (v: unknown, depth: number) => {
    if (depth > MAX_WALK_DEPTH || out.size >= MAX_LEARNED_IDS) return;
    if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1);
      return;
    }
    if (!v || typeof v !== 'object') return;
    const o = v as Record<string, unknown>;
    if ('agent_id' in o && 'id' in o) add('session', o.id);
    if ('session_id' in o && 'role' in o && 'id' in o) add('message', o.id);
    add('session', o.session_id);
    add('session', o.sessionId);
    for (const x of Object.values(o)) if (x && typeof x === 'object') walk(x, depth + 1);
  };
  walk(value, 0);
  return [...out.values()];
}

// ── routing ────────────────────────────────────────────────────────────────

const SEGMENT_OK = (seg: string): boolean => {
  let decoded: string;
  try {
    decoded = decodeURIComponent(seg);
  } catch {
    return false;
  }
  return decoded !== '.' && decoded !== '..' && !decoded.includes('/') && !decoded.includes('\\');
};

// Project skills live on the Hub project too: Skill Builder on a Local
// session saves them there.
const AGENT_READ_WRITE_ROOTS = new Set(['board', 'wiki', 'skills']);
// Project notes and memory are read from Local sessions, never written.
const AGENT_READ_ONLY_ROOTS = new Set(['notes', 'memory']);

/**
 * Whether an agent caller's `method` request to `rest` (the path after
 * `/api/projects/<id>/`) goes to the Hub: the board and its sub-resources, the
 * wiki and project skills for any method; notes and memory for reads only.
 * Everything else an agent calls stays on this server.
 */
export function isAgentGatewayPath(rest: string, method = 'GET'): boolean {
  const segments = rest.split('/');
  const root = segments[0];
  const read = method.toUpperCase() === 'GET' || method.toUpperCase() === 'HEAD';
  if (!AGENT_READ_WRITE_ROOTS.has(root) && !(read && AGENT_READ_ONLY_ROOTS.has(root))) return false;
  if (root === 'memory' && segments.length > 1) return false;
  return segments.every(SEGMENT_OK);
}

/**
 * Route for an agent's allowlisted project call. Unlike the UI's, it also
 * serves a link still waiting for its migration onto the gateway: that
 * project's board and wiki already live on the Hub.
 */
export function agentProjectRoute(
  deps: Pick<HubGatewayDeps, 'findProject'>,
  pathname: string,
  method: string,
): GatewayRoute | null {
  if (!isLocalBundledServer()) return null;
  const match = PROJECT_ROUTE_RE.exec(pathname);
  if (!match || !isAgentGatewayPath(match[2], method)) return null;
  let localId: string;
  try {
    localId = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  const project = deps.findProject(localId);
  const link = project?.remoteLink;
  if (!project || !link?.hubUrl || !link.projectId) return null;
  const target = { project, link };
  return {
    target,
    path: `/api/projects/${encodeURIComponent(link.projectId)}/${remoteSegments(match[2], target)}`,
  };
}

/** The session's own Finalize records: its latest run, and QA results with their screenshots. */
const FINALIZE_SESSION_READ_RE =
  /^\/api\/sessions\/([^/]+)\/(?:finalize-runs\/latest|finalize-qa(?:\/([^/]+)\/screenshots\/([^/]+))?)$/;
const FINALIZE_STEP_OUTPUT_RE = /^finalize\/[^/]+\/steps\/\d+\/output$/;

/**
 * Route for `finalize.sh` in a desktop-run session. Its Finalize run lives on
 * the Hub that owns the session (review runs there and only the turns run on
 * this machine), so the local server has no run to report. The session's own
 * latest run and QA results, and step output under its linked project, are read from that
 * Hub. Every other caller, and every other session, stays local.
 */
export function agentFinalizeReadRoute(
  deps: Pick<HubGatewayDeps, 'findProject' | 'sessionProjectId'>,
  method: string,
  pathname: string,
  callerSessionId: string | null,
): GatewayRoute | null {
  if (!isLocalBundledServer() || method.toUpperCase() !== 'GET') return null;
  if (!callerSessionId || !isCloudRunLocalSession(callerSessionId)) return null;
  const linkedTarget = (localId: string | null | undefined): GatewayTarget | null => {
    const project = localId ? deps.findProject(localId) : null;
    const link = project?.remoteLink;
    return project && link?.hubUrl && link.projectId ? { project, link } : null;
  };
  const own = FINALIZE_SESSION_READ_RE.exec(pathname);
  if (own) {
    if (own[1] !== encodeURIComponent(callerSessionId)) return null;
    if (![own[2], own[3]].every((s) => s === undefined || SEGMENT_OK(s))) return null;
    const target = linkedTarget(deps.sessionProjectId?.(callerSessionId));
    return target ? { target, path: pathname } : null;
  }
  const project = PROJECT_ROUTE_RE.exec(pathname);
  if (!project || !FINALIZE_STEP_OUTPUT_RE.test(project[2])) return null;
  if (!project[2].split('/').every(SEGMENT_OK)) return null;
  let localId: string;
  try {
    localId = decodeURIComponent(project[1]);
  } catch {
    return null;
  }
  const target = linkedTarget(localId);
  if (!target) return null;
  return {
    target,
    path: `/api/projects/${encodeURIComponent(target.link.projectId)}/${project[2]}`,
  };
}

const ACCEPTANCE_DECISION_RE = /\/acceptance-cases\/(?:approve|not-needed)\/?$/i;
const ESCAPED_DEFECT_LINK_RE =
  /\/escaped-defects\/[^/]+(?:\/(?:confirm|cause|proposed-case))?\/?$/i;
const CHECK_PROPOSAL_DECISION_RE = /\/check-proposals\/[^/]+\/(?:approve|dismiss)\/?$/i;
const ACCEPTANCE_CASES_RE = /\/acceptance-cases\/?$/i;
const SESSION_PATCH_RE = /^\/api\/sessions\/[^/]+\/?$/i;

const PROJECT_PATCH_RE = /^\/api\/projects\/[^/]+(?:\/settings)?\/?$/i;

const CASE_APPROVAL_IS_FOR_PEOPLE = 'Only a person can choose who approves acceptance cases.';

/** Why an agent may not send this change of a session or project, or null when it may. */
function personOnlyChange(req: Request, pathname: string): string | null {
  if (req.method !== 'PATCH') return null;
  const body = req.body as Record<string, unknown> | null | undefined;
  if (SESSION_PATCH_RE.test(pathname)) {
    return body?.acceptance_case_approval !== undefined ? CASE_APPROVAL_IS_FOR_PEOPLE : null;
  }
  if (!PROJECT_PATCH_RE.test(pathname)) return null;
  if (body?.acceptanceCases !== undefined || body?.acceptanceCasesApproval !== undefined) {
    return CASE_APPROVAL_IS_FOR_PEOPLE;
  }
  return body?.signals !== undefined
    ? 'Only a person can change what the Hub does with production signals.'
    : null;
}

/** The session the Hub records as the writer of an agent's acceptance case list, or null. */
function acceptanceCaseWriter(
  deps: HubGatewayDeps,
  req: Request,
  pathname: string,
  target: GatewayTarget,
): string | null {
  if (req.method !== 'PUT' || !ACCEPTANCE_CASES_RE.test(pathname) || !isAgentCaller(req)) {
    return null;
  }
  return agentRunnerSession(deps, req, target);
}

/**
 * The session of the target's Hub an agent's call comes from, or null. A caller
 * can name any id, so its spawn key's session wins, and only a session this
 * computer runs for that Hub is sent. The Hub then checks that the signed-in
 * user owns it.
 */
function agentRunnerSession(
  deps: HubGatewayDeps,
  req: Request,
  target: GatewayTarget,
): string | null {
  const own = (req as AuthenticatedRequest).authSpawnSessionId?.trim() || agentCallerSessionId(req);
  if (!own || !deps.isRunnerSession?.(own)) return null;
  const projectId = deps.sessionProjectId?.(own);
  const hubUrl = projectId ? deps.findProject(projectId)?.remoteLink?.hubUrl : null;
  return hubUrl && normHub(hubUrl) === normHub(target.link.hubUrl) ? own : null;
}

const CARD_CREATE_RE = /^board\/cards$/;
const EPIC_CREATE_RE = /^board\/epics$/;

/**
 * Whether the gateway routes this request as an agent's. The window also sends
 * the session header (a Session forward names its parent session), so the
 * header alone is not an agent credential: it needs a key, or a keyless call
 * on a path agents proxy to the Hub. The local bypass verifies no key, so a
 * presented `x-api-key` is the agent signal there.
 */
function gatewayAgentCaller(req: Request, pathname: string): boolean {
  if (!isAgentCaller(req)) return false;
  const r = req as AuthenticatedRequest;
  if (r.authViaApiKey || r.authViaUserApiKey || r.authViaAgentKey || r.authSpawnSessionId) {
    return true;
  }
  if (req.get('x-api-key')) return true;
  const rest = PROJECT_ROUTE_RE.exec(pathname)?.[2];
  return rest !== undefined && isAgentGatewayPath(rest, req.method);
}

/** The session an agent caller runs in, from the session header or its spawn key. */
function agentCallerSessionId(req: Request): string | null {
  const raw = req.get('x-agent-hub-session-id');
  const header = typeof raw === 'string' ? collapseSessionIdList(raw) : null;
  if (isSingleSessionId(header)) return header;
  return (req as AuthenticatedRequest).authSpawnSessionId?.trim() || null;
}

const SESSION_DISPATCH_RE = /^\/api\/projects\/[^/]+\/sessions\/dispatch$/;

/**
 * A Session forward the window sends: a dispatch with no agent key. The card
 * names the chat it was pressed in with the session header, which alone does
 * not make the request an agent's. Null for any other request; `parentId` is
 * null when the card names no chat.
 */
export function windowForwardDispatch(
  req: Request,
  pathname: string,
): { parentId: string | null } | null {
  if (req.method !== 'POST' || !SESSION_DISPATCH_RE.test(pathname)) return null;
  const r = req as AuthenticatedRequest;
  if (r.authViaApiKey || r.authSpawnSessionId?.trim() || req.get('x-api-key')) return null;
  const raw = req.get('x-agent-hub-session-id');
  const id = typeof raw === 'string' ? collapseSessionIdList(raw) : null;
  return { parentId: isSingleSessionId(id) ? id : null };
}

/**
 * Which server a window forward goes to. A Hub session's card, or a runner
 * row's, goes to the Hub, which can run it on this computer through its
 * runner. A Local session's card starts here, unless it names a Hub agent:
 * then the person picked Hub on it and it goes to the Hub, which keeps the
 * card for good: this computer holds its dispatch key (`holdLocalForward`),
 * so neither the chat's Auto start nor a This computer press starts it here. A forward naming no chat goes to the Hub,
 * like the window's other calls for the project.
 */
export function windowForwardPlace(
  parentId: string | null,
  deps: Pick<HubGatewayDeps, 'hasLocalSession' | 'isRunnerSession'>,
  body?: unknown,
): 'hub' | 'local' {
  if (!parentId || !isLocalChat(parentId, deps)) return 'hub';
  return forwardHubAgent(body) ? 'hub' : 'local';
}

/** The Hub agent a forward's body names, or null. */
function forwardHubAgent(body: unknown): { hubKey: string; agentId: string } | null {
  const agentId = (body as { agentId?: unknown } | null | undefined)?.agentId;
  return typeof agentId === 'string' ? parseLocalAgentId(agentId) : null;
}

/**
 * The session a Hub answer to a held forward started, or null. Only a session
 * in a 2xx answer is news; any other answer leaves the hold as it is, since
 * none proves the Hub started nothing (see `holdLocalForward`).
 */
export function heldForwardStarted(
  status: number,
  body: unknown,
  fallbackProjectId: string,
): HeldForwardStart | null {
  if (status < 200 || status >= 300 || !body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  if (!str(b.sessionId)) return null;
  return {
    sessionId: str(b.sessionId),
    agentId: str(b.agentId),
    projectId: str(b.projectId) || fallbackProjectId,
    name: str(b.name),
    mode: str(b.mode) || 'manual',
  };
}

/** A session that lives only on this computer: a local row that is not a runner row. */
function isLocalChat(
  sessionId: string,
  deps: Pick<HubGatewayDeps, 'hasLocalSession' | 'isRunnerSession'>,
): boolean {
  return deps.hasLocalSession(sessionId) && !deps.isRunnerSession?.(sessionId);
}

/**
 * Whether an agent's request names its own session (or a message of it) and
 * that session is a runner row. Such a request follows the runner routing
 * table like the window's, so the agent sees the Hub's session. A spawn key
 * only ever reaches its own session this way; other sessions stay local.
 */
function agentOwnRunnerSessionPath(deps: HubGatewayDeps, req: Request, pathname: string): boolean {
  const match = ID_ROUTE_RE.exec(pathname);
  if (!match || !deps.isRunnerSession) return false;
  const own = (req as AuthenticatedRequest).authSpawnSessionId?.trim() || agentCallerSessionId(req);
  if (!own) return false;
  let id: string;
  try {
    id = decodeURIComponent(match[2]);
  } catch {
    return false;
  }
  const sessionId =
    match[1] === 'sessions'
      ? id
      : deps.hasLocalMessage(id)
        ? (deps.messageSessionId?.(id) ?? null)
        : null;
  return sessionId === own && deps.hasLocalSession(own) && deps.isRunnerSession(own);
}

/**
 * The JSON body an agent's board call sends to the Hub. A Local session runs
 * under its Hub session id, so a card or epic it creates is linked to it. Any
 * other session id means nothing on the Hub and is dropped.
 */
export function agentGatewayBody(
  body: unknown,
  method: string,
  rest: string,
  callerSessionId: string | null,
): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const out = { ...(body as Record<string, unknown>) };
  const runner = !!callerSessionId && isCloudRunLocalSession(callerSessionId);
  if (!runner) {
    delete out.sessionId;
    delete out.session_id;
    return out;
  }
  if (
    method === 'POST' &&
    CARD_CREATE_RE.test(rest) &&
    !('sessionId' in out) &&
    !('session_id' in out)
  )
    out.session_id = callerSessionId;
  if (method === 'POST' && EPIC_CREATE_RE.test(rest) && !('sessionId' in out))
    out.sessionId = callerSessionId;
  return out;
}

/**
 * Put the desktop runner marker back on the Hub's copy of a session this
 * computer runs. The Hub never sets `hub_runner_session` (only the desktop app
 * knows its runner rows), and clients merge a Hub answer or event over the
 * local row, so without this the local window would take the session for an
 * ordinary Hub session it can discard. Mutates `value`; returns it.
 */
export function markRunnerSessionRows<T>(
  value: T,
  isRunnerSession: ((sessionId: string) => boolean) | undefined,
  depth = 0,
): T {
  if (!isRunnerSession || depth > 4 || !value || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    for (const item of value) markRunnerSessionRows(item, isRunnerSession, depth + 1);
    return value;
  }
  const obj = value as Record<string, unknown>;
  if (
    typeof obj.id === 'string' &&
    ('agent_id' in obj || 'hub_runner_session' in obj) &&
    isRunnerSession(obj.id)
  ) {
    obj.hub_runner_session = true;
  }
  for (const child of Object.values(obj)) {
    if (child && typeof child === 'object')
      markRunnerSessionRows(child, isRunnerSession, depth + 1);
  }
  return value;
}

const ID_ROUTE_RE = /^\/api\/(sessions|messages)\/([^/]+)(\/.*)?$/;

const HUB_SESSION_PATH_RE = /^\/api\/me\/hub-session(?:\/clear)?$/;
const UPLOAD_PATH_RE = /^\/api\/upload(?:\/file)?\/?$/;
const AGENT_ROUTE_RE = /^\/api\/agents\/([^/]+)(\/.*)?$/;
const PROJECT_ROUTE_RE = /^\/api\/projects\/([^/]+)\/(.+)$/;
const KIND_BY_ROOT: Record<string, GatewayIdKind> = {
  sessions: 'session',
  messages: 'message',
};

/** Path segments naming one of the target's namespaced agents carry the Hub's id. */
function remoteSegments(path: string, target: GatewayTarget): string {
  return path
    .split('/')
    .map((seg) => {
      let decoded: string;
      try {
        decoded = decodeURIComponent(seg);
      } catch {
        return seg;
      }
      const parsed = parseLocalAgentId(decoded);
      return parsed?.hubKey === hubKey(target.link.hubUrl)
        ? encodeURIComponent(parsed.agentId)
        : seg;
    })
    .join('/');
}

export interface GatewayRoute {
  target: GatewayTarget;
  /** Hub path (no query) with project ids already rewritten. */
  path: string;
  /** Filter a `GET /api/agents` answer down to the remote project. */
  filterAgents?: boolean;
  projectSettings?: boolean;
  /** The response is one agent (`/api/agents/:id`) or a list of agents. */
  agentRoot?: 'agent' | 'agents';
  /** The session's dev preview: a plain proxy to the previewed app. */
  preview?: boolean;
  /** A Hub-level surface, routed by the project the UI shows. */
  hubLevel?: boolean;
}

// Ids a linked project's Hub said it does not have, so a request hinted at
// that project does not ask its Hub again on every call.
const NOT_OWNER_TTL_MS = 60_000;
const notOwners = new Map<string, number>();

function notOwnerKey(kind: GatewayIdKind, target: GatewayTarget, id: string): string {
  return `${kind}\0${gatewayLinkKey(target.link)}\0${id}`;
}

function rememberNotOwner(kind: GatewayIdKind, target: GatewayTarget, id: string): void {
  if (notOwners.size > 5000) notOwners.clear();
  notOwners.set(notOwnerKey(kind, target, id), Date.now() + NOT_OWNER_TTL_MS);
}

function knownNotOwner(kind: GatewayIdKind, target: GatewayTarget, id: string): boolean {
  const key = notOwnerKey(kind, target, id);
  const until = notOwners.get(key);
  if (until === undefined) return false;
  if (until > Date.now()) return true;
  notOwners.delete(key);
  return false;
}

export function clearHubGatewayNotOwners(): void {
  notOwners.clear();
}

const HINT_PROBE_BUDGET_MS = 3_000;

interface ProbeResult {
  owners: string[];
  /** Hubs that could not answer, so an owner may be missing from `owners`. */
  failures: HubGatewayError[];
}

/**
 * Find which linked projects a session id belongs to by asking each
 * linked Hub, used for an id the table has not seen (a cold start, or a
 * session created from the web app). Hubs are asked at once. Everything
 * learned on the way is remembered, and Hubs that failed are reported so the
 * caller can return their error instead of a local "not found".
 */
async function probeOwners(
  deps: HubGatewayDeps,
  kind: GatewayIdKind,
  id: string,
  deadlineAt: number,
  only?: GatewayTarget[],
): Promise<ProbeResult> {
  if (kind === 'message') return { owners: [], failures: [] };
  const byHub = new Map<string, GatewayTarget[]>();
  for (const t of only ?? gatewayTargets(deps.getProjects)) {
    const hub = normHub(t.link.hubUrl);
    byHub.set(hub, [...(byHub.get(hub) ?? []), t]);
  }
  const readJson = async (target: GatewayTarget, path: string): Promise<unknown> => {
    const { res, done } = await hubGatewayFetch(
      target,
      path,
      { headers: { Accept: 'application/json' } },
      { deadlineAt },
    );
    try {
      if (res.status === 404) return null;
      if (!res.ok) throw hubOffline(target);
      return await res.json();
    } catch (err) {
      if (err instanceof HubGatewayError) throw err;
      throw hubOffline(target);
    } finally {
      done();
    }
  };
  const answers = await Promise.allSettled(
    [...byHub.values()].map(async (targets): Promise<string[]> => {
      const first = targets[0];
      const session = (await readJson(first, `/api/sessions/${encodeURIComponent(id)}`)) as {
        agent_id?: unknown;
      } | null;
      if (typeof session?.agent_id !== 'string') return [];
      const agentId = session.agent_id;
      const body = await readJson(first, '/api/agents');
      const agents = (Array.isArray(body) ? body : []) as Array<{
        id?: unknown;
        projectId?: unknown;
      }>;
      const owners: string[] = [];
      for (const t of targets) {
        const owns = agents.some((a) => a.projectId === t.link.projectId && a.id === agentId);
        if (owns) {
          owners.push(t.project.id);
          await rememberGatewayIds(t, [{ kind, id }]);
        }
      }
      for (const t of targets) {
        if (!owners.includes(t.project.id)) rememberNotOwner(kind, t, id);
      }
      return owners;
    }),
  );
  const result: ProbeResult = { owners: [], failures: [] };
  for (const a of answers) {
    if (a.status === 'fulfilled') result.owners.push(...a.value);
    else if (a.reason instanceof HubGatewayError) result.failures.push(a.reason);
  }
  return result;
}

/**
 * The linked project an id belongs to, or null for the local server. Throws
 * `HubGatewayError` when the id is on several linked projects and the request
 * does not say which (`project_ambiguous`), or when it was not found and a
 * linked Hub could not be asked (`hub_offline` / `hub_auth`).
 *
 * The `X-Agent-Hub-Project` hint is the project the UI is showing. It picks
 * among the known owners, or names the owner of an id seen nowhere yet; an id
 * known only on another project goes there, since views can show other
 * projects' sessions.
 */
async function ownerOfId(
  deps: HubGatewayDeps,
  kind: GatewayIdKind,
  id: string,
  hint: string | null,
  deadlineAt: number,
): Promise<GatewayTarget | null> {
  const asTarget = (projectId: string | null): GatewayTarget | null => {
    if (!projectId) return null;
    const project = deps.findProject(projectId);
    const link = gatewayLinkFor(project);
    return project && link ? { project, link } : null;
  };
  const dedupe = (targets: GatewayTarget[]): GatewayTarget[] => {
    const seen = new Set<string>();
    return targets.filter((t) => !seen.has(t.project.id) && !!seen.add(t.project.id));
  };
  const toTargets = (ids: string[]): GatewayTarget[] =>
    dedupe(ids.map(asTarget).filter((t): t is GatewayTarget => !!t));

  // Session and message ids are UUIDs: a local row means it is local.
  if (kind === 'session' && deps.hasLocalSession(id)) return null;
  if (kind === 'message' && deps.hasLocalMessage(id)) return null;

  const hintProject = hint ? deps.findProject(hint) : null;
  const hintTarget = hintProject ? asTarget(hintProject.id) : null;
  // Owners are Hub projects; they map to whichever local projects link them now.
  const known = dedupe(
    (await lookupGatewayOwners(kind, id)).flatMap((o) =>
      targetsForRemote(deps.getProjects, o.hubUrl, o.remoteProjectId),
    ),
  );

  let hintFailure: HubGatewayError | null = null;
  // The project the UI shows owns the id when its own Hub has it.
  if (hintTarget) {
    const hinted = hintTarget.project.id;
    if (known.some((o) => o.project.id === hinted)) return hintTarget;
    // Messages cannot be looked up; they are read from the hinted session.
    if (kind === 'message' && !known.length) return hintTarget;
    if (kind !== 'message' && !knownNotOwner(kind, hintTarget, id)) {
      // With an owner already known elsewhere, a slow hinted Hub gets a short
      // budget so the known owner still answers within the request deadline.
      const probeDeadline = known.length
        ? Math.min(
            deadlineAt,
            Date.now() + Math.min(HINT_PROBE_BUDGET_MS, (deadlineAt - Date.now()) / 4),
          )
        : deadlineAt;
      const probe = await probeOwners(deps, kind, id, probeDeadline, [hintTarget]);
      if (probe.owners.includes(hinted)) return hintTarget;
      // The hinted Hub could not say; an owner already known elsewhere still
      // answers, and the failure only matters if nothing else does.
      hintFailure = probe.failures[0] ?? null;
    }
  }
  // A hint naming an unlinked project keeps an id no Hub is known to have local.
  if (hintProject && !hintTarget && !known.length) return null;
  if (known.length === 1) return known[0];
  if (known.length > 1) throw ambiguous(known);

  const probe = await probeOwners(deps, kind, id, deadlineAt);
  const owners = toTargets(probe.owners);
  if (owners.length === 1) return owners[0];
  if (owners.length > 1) throw ambiguous(owners);
  if (probe.failures.length) throw probe.failures[0];
  if (hintFailure) throw hintFailure;
  return null;
}

const USER_RULES_RE = /^\/api\/me\/rules(?:\/([^/]+))?$/;

/**
 * Personal rules of a linked project live on its Hub, which owns that
 * project's sessions. The project is named by `?projectId` (list, update,
 * delete) or the body's `projectId` (create, falling back to `?projectId` for
 * an all-project rule created from that project's settings, so it lands on
 * the Hub whose list shows it). The `X-Agent-Hub-Project` hint is not used:
 * an all-project rule edited with no project named stays local. Undefined
 * when the path is not a personal rules path.
 */
function userRulesRoute(
  deps: HubGatewayDeps,
  method: string,
  pathname: string,
  query: URLSearchParams,
  body: unknown,
): GatewayRoute | null | undefined {
  const match = USER_RULES_RE.exec(pathname);
  if (!match) return undefined;
  const rawId = match[1];
  if (rawId !== undefined && !SEGMENT_OK(rawId)) return null;
  let projectId: unknown;
  if (method === 'POST') {
    projectId =
      body && typeof body === 'object' ? (body as { projectId?: unknown }).projectId : null;
    if (projectId === null || projectId === undefined) projectId = query.get('projectId');
  } else {
    projectId = query.get('projectId');
  }
  if (typeof projectId !== 'string' || !projectId) return null;
  const project = deps.findProject(projectId);
  const link = gatewayLinkFor(project);
  if (!project || !link) return null;
  return { target: { project, link }, path: pathname };
}

/**
 * A Hub-level surface follows the project the UI shows: its Hub when that is a
 * gateway project, else this server. The path is the same on the Hub.
 */
export function hubLevelRoute(
  deps: Pick<HubGatewayDeps, 'findProject'>,
  pathname: string,
  hint: string | null,
): GatewayRoute | null {
  if (!hint || !HUB_LEVEL_API_PATH_RE.test(pathname)) return null;
  const project = deps.findProject(hint);
  const link = gatewayLinkFor(project);
  if (!project || !link) return null;
  if (!pathname.split('/').slice(1).every(SEGMENT_OK)) return null;
  return { target: { project, link }, path: pathname, hubLevel: true };
}

/**
 * A chat attachment goes where its session's turn reads it: the Hub that owns
 * the session. Local sessions, and desktop-run sessions (their turn stages the
 * file on this machine), keep it here, as does an upload naming no session.
 */
async function uploadRoute(
  deps: HubGatewayDeps,
  pathname: string,
  sessionId: string | null,
  hint: string | null,
  deadlineAt: number,
): Promise<GatewayRoute | null> {
  if (!sessionId || !SEGMENT_OK(sessionId)) return null;
  if (deps.hasLocalSession(sessionId) || isCloudRunLocalSession(sessionId)) return null;
  const target = await ownerOfId(deps, 'session', sessionId, hint, deadlineAt);
  return target ? { target, path: pathname } : null;
}

const PR_ACTION_PATH_RE = /^\/api\/pr\/(?:merge|close|auto-merge|status|data|diff|files)$/;

/**
 * An `/api/pr/*` call on a native PR of a linked project. The URL carries the
 * Hub's project id, which the local server does not know, so the Hub that
 * owns it answers. The shown project (`hint`) wins when it links that id; else
 * the one linked project with that remote id. A local project of that id that
 * is not linked keeps the call here.
 */
export function nativePrActionRoute(
  deps: Pick<HubGatewayDeps, 'findProject' | 'getProjects'>,
  method: string,
  pathname: string,
  query: URLSearchParams,
  hint: string | null,
  body: unknown,
): GatewayRoute | null {
  if (!PR_ACTION_PATH_RE.test(pathname)) return null;
  const raw =
    method === 'POST'
      ? body && typeof body === 'object'
        ? (body as { prUrl?: unknown }).prUrl
        : null
      : (query.get('prUrl') ?? query.get('url'));
  const parsed = typeof raw === 'string' ? parseNativePrUrl(raw) : null;
  if (!parsed) return null;
  const hinted = hint ? deps.findProject(hint) : null;
  const hintedLink = gatewayLinkFor(hinted);
  if (hinted && hintedLink?.projectId === parsed.projectId) {
    return { target: { project: hinted, link: hintedLink }, path: pathname };
  }
  const local = deps.findProject(parsed.projectId);
  if (local && !gatewayLinkFor(local)) return null;
  const matches = gatewayTargets(deps.getProjects).filter(
    (t) => t.link.projectId === parsed.projectId,
  );
  if (matches.length > 1) throw ambiguous(matches);
  return matches[0] ? { target: matches[0], path: pathname } : null;
}

/** Where a request goes, or null when the local server handles it. */
export async function resolveRoute(
  deps: HubGatewayDeps,
  method: string,
  pathname: string,
  query: URLSearchParams,
  hint: string | null,
  deadlineAt: number = Date.now() + REMOTE_PROXY_TIMEOUT_MS,
  body?: unknown,
): Promise<GatewayRoute | null> {
  if (HUB_LEVEL_API_PATH_RE.test(pathname)) return hubLevelRoute(deps, pathname, hint);
  if (method === 'POST' && UPLOAD_PATH_RE.test(pathname)) {
    return uploadRoute(deps, pathname, query.get('sessionId'), hint, deadlineAt);
  }
  const projectMatch = PROJECT_ROUTE_RE.exec(pathname);
  if (projectMatch) {
    let localId: string;
    try {
      localId = decodeURIComponent(projectMatch[1]);
    } catch {
      return null;
    }
    const project = deps.findProject(localId);
    const link = gatewayLinkFor(project);
    if (!project || !link) return null;
    const rest = projectMatch[2];
    if (LOCAL_PROJECT_SUBPATHS.has(rest)) return null;
    if (rest === 'settings' && method !== 'GET' && method !== 'PATCH') return null;
    if (!rest.split('/').every(SEGMENT_OK)) return null;
    const target = { project, link };
    return {
      target,
      path: `/api/projects/${encodeURIComponent(link.projectId)}${rest === 'settings' ? '' : `/${remoteSegments(rest, target)}`}`,
      projectSettings: rest === 'settings',
    };
  }

  const prAction = nativePrActionRoute(deps, method, pathname, query, hint, body);
  if (prAction) return prAction;

  const userRules = userRulesRoute(deps, method, pathname, query, body);
  if (userRules !== undefined) return userRules;

  if (pathname === '/api/agents' && method === 'GET') {
    const projectId = query.get('projectId');
    if (!projectId) return null;
    const project = deps.findProject(projectId);
    const link = gatewayLinkFor(project);
    if (!project || !link) return null;
    return {
      target: { project, link },
      path: '/api/agents',
      filterAgents: true,
      agentRoot: 'agents',
    };
  }

  // Creating an agent names its project in the body.
  if (pathname === '/api/agents' && method === 'POST') {
    const projectId =
      body && typeof body === 'object' ? (body as { projectId?: unknown }).projectId : undefined;
    if (typeof projectId !== 'string') return null;
    const project = deps.findProject(projectId);
    const link = gatewayLinkFor(project);
    if (!project || !link) return null;
    return { target: { project, link }, path: '/api/agents', agentRoot: 'agent' };
  }

  // Agents on a linked Hub carry its namespace (`localAgentId`); every other
  // agent id is local.
  const agentMatch = AGENT_ROUTE_RE.exec(pathname);
  if (agentMatch) {
    const [, rawId, tail = ''] = agentMatch;
    if (!SEGMENT_OK(rawId) || !tail.split('/').slice(1).every(SEGMENT_OK)) return null;
    let parsed: { hubKey: string; agentId: string } | null;
    try {
      parsed = parseLocalAgentId(decodeURIComponent(rawId));
    } catch {
      return null;
    }
    if (!parsed) return null;
    const { agentId } = parsed;
    const onHub = gatewayTargets(deps.getProjects).filter(
      (t) => hubKey(t.link.hubUrl) === parsed.hubKey,
    );
    if (!onHub.length) return null;
    // Any linked project on that Hub reaches the agent with the same sign-in;
    // prefer the one whose Hub project lists it, for status and errors.
    const target =
      onHub.find((t) =>
        (hubAgents.get(gatewayLinkKey(t.link))?.agents ?? []).some((a) => a.id === agentId),
      ) ?? onHub[0];
    return {
      target,
      path: `/api/agents/${encodeURIComponent(agentId)}${remoteSegments(tail, target)}`,
      ...(tail ? {} : { agentRoot: 'agent' as const }),
    };
  }

  const idMatch = ID_ROUTE_RE.exec(pathname);
  if (!idMatch) return null;
  const [, root, rawId, tail = ''] = idMatch;
  if (!SEGMENT_OK(rawId) || !tail.split('/').slice(1).every(SEGMENT_OK)) return null;
  let id: string;
  try {
    id = decodeURIComponent(rawId);
  } catch {
    return null;
  }
  // A runner row is this computer's copy of a Hub session: the Hub answers
  // for it, and for its messages, except on the machine-owned routes.
  const runnerSessionId =
    root === 'sessions'
      ? deps.hasLocalSession(id)
        ? id
        : null
      : deps.hasLocalMessage(id)
        ? (deps.messageSessionId?.(id) ?? null)
        : null;
  const runnerOnHub =
    runnerSessionId !== null &&
    deps.isRunnerSession?.(runnerSessionId) === true &&
    runnerSessionRouteOwner(method, pathname) === 'hub';
  // The runner row names its project, and that project's Hub owns the
  // session: no owner lookup, so a Hub that no longer has it answers 404
  // instead of the request falling through to the local copy.
  let target: GatewayTarget | null;
  if (runnerOnHub) {
    const projectId = deps.sessionProjectId?.(runnerSessionId!) ?? null;
    const project = projectId ? deps.findProject(projectId) : null;
    const link = gatewayLinkFor(project);
    if (!project || !link) throw runnerUnlinked(projectId);
    target = { project, link };
  } else {
    target = await ownerOfId(deps, KIND_BY_ROOT[root], id, hint, deadlineAt);
  }
  if (!target) return null;
  const base = `/api/${root}/${encodeURIComponent(id)}`;
  // The previewed app's paths are its own: nothing in them is a Hub id.
  if (root === 'sessions' && PREVIEW_PROXY_RE.test(`${base}${tail}`)) {
    return { target, path: `${base}${tail}`, preview: true };
  }
  return { target, path: `${base}${remoteSegments(tail, target)}` };
}

// ── agents of linked projects in local collections ─────────────────────────

const HUB_AGENTS_TTL_MS = 30_000;
const HUB_AGENTS_TIMEOUT_MS = 5_000;
// Raw agents of each Hub project, keyed by link; rewritten for the local
// project that links it when read.
const hubAgents = new Map<
  string,
  { agents: Record<string, unknown>[]; project?: Record<string, unknown>; at: number }
>();

export function clearHubGatewayAgents(): void {
  hubAgents.clear();
}

/** The linked project on this Hub whose cached agent list holds the Hub agent. */
export function linkedTargetForHubAgent(
  getProjects: () => Project[],
  hubUrl: string,
  remoteAgentId: string,
): GatewayTarget | null {
  const hub = normHub(hubUrl);
  return (
    gatewayTargets(getProjects).find(
      (t) =>
        normHub(t.link.hubUrl) === hub &&
        (hubAgents.get(gatewayLinkKey(t.link))?.agents ?? []).some((a) => a.id === remoteAgentId),
    ) ?? null
  );
}

/**
 * Called with each linked project's Hub agents as they load, before the list
 * that asked for them is answered (the desktop app mirrors them into the
 * project's local roster). Not called when the Hub no longer lists the project.
 */
export type HubAgentsListener = (
  target: GatewayTarget,
  agents: Record<string, unknown>[],
  /** When the request for this list went out: what it can reflect. */
  fetchedAt: number,
) => void | Promise<void>;

let hubAgentsListener: HubAgentsListener | null = null;

export function setHubGatewayAgentsListener(fn: HubAgentsListener | null): void {
  hubAgentsListener = fn;
}

/** Test seam: set the cached agents of a linked Hub project. */
export function setHubGatewayAgentsForTest(
  link: Pick<ProjectRemoteLink, 'hubUrl' | 'projectId'>,
  agents: Record<string, unknown>[],
): void {
  hubAgents.set(gatewayLinkKey(link), { agents, at: Date.now() });
}

/**
 * Load the agents of these linked projects from their Hubs
 * (`GET /api/projects`, once per Hub) into the cache. Returns the Hubs that
 * failed; a failed Hub keeps its last answer.
 */
async function loadHubAgents(
  targets: GatewayTarget[],
  deadlineAt: number,
): Promise<HubGatewayError[]> {
  const byHub = new Map<string, GatewayTarget[]>();
  for (const t of targets) {
    const hub = normHub(t.link.hubUrl);
    byHub.set(hub, [...(byHub.get(hub) ?? []), t]);
  }
  const results = await Promise.allSettled(
    [...byHub.values()].map(async (group) => {
      const fetchedAt = Date.now();
      const { res, done } = await hubGatewayFetch(
        group[0],
        '/api/projects',
        { headers: { Accept: 'application/json' } },
        { deadlineAt },
      );
      let projects: unknown;
      try {
        if (!res.ok) throw hubOffline(group[0]);
        projects = await res.json();
      } catch (err) {
        throw err instanceof HubGatewayError ? err : hubOffline(group[0]);
      } finally {
        done();
      }
      if (!Array.isArray(projects)) throw hubOffline(group[0]);
      for (const t of group) {
        const remote = projects.find((p) => (p as { id?: unknown })?.id === t.link.projectId) as
          | (Record<string, unknown> & { agents?: unknown })
          | undefined;
        const agents = (Array.isArray(remote?.agents) ? remote.agents : []).filter(
          (a): a is Record<string, unknown> => !!a && typeof a === 'object',
        );
        hubAgents.set(gatewayLinkKey(t.link), { agents, project: remote, at: Date.now() });
        if (remote && hubAgentsListener) {
          try {
            await hubAgentsListener(t, agents, fetchedAt);
          } catch (err) {
            console.warn(
              `[hub-gateway] agents listener failed for ${t.project.id}: ${String(err)}`,
            );
          }
        }
      }
    }),
  );
  return results.flatMap((r) =>
    r.status === 'rejected' && r.reason instanceof HubGatewayError ? [r.reason] : [],
  );
}

/** Refresh stale entries for the project and agent lists; failures keep the last answer. */
export async function refreshHubAgents(deps: Pick<HubGatewayDeps, 'getProjects'>): Promise<void> {
  const now = Date.now();
  const stale = gatewayTargets(deps.getProjects).filter(
    (t) => (hubAgents.get(gatewayLinkKey(t.link))?.at ?? 0) + HUB_AGENTS_TTL_MS <= now,
  );
  if (stale.length) await loadHubAgents(stale, now + HUB_AGENTS_TIMEOUT_MS);
}

/**
 * A linked project's agents as its Hub last listed them, with the Hub's own
 * ids and every field it sent (`localAgentId` gives this computer's id). Null when the project is not linked, or its Hub has
 * not answered yet.
 */
export function knownHubAgents(project: Project): Agent[] | null {
  const link = gatewayLinkFor(project);
  const known = link && hubAgents.get(gatewayLinkKey(link));
  return known ? (known.agents as unknown as Agent[]) : null;
}

/** The Hub project's agents, under ids unique on this machine and the local project. */
function hubAgentsFor(t: GatewayTarget, scope: HubScope): Record<string, unknown>[] {
  return (hubAgents.get(gatewayLinkKey(t.link))?.agents ?? []).map((a) => ({
    ...(toLocalIds(a, scope, 'agent') as Record<string, unknown>),
    projectId: t.project.id,
    projectName: t.project.name,
    cwd: t.project.cwd,
    ahw: t.project.ahw,
  }));
}

/** Hub settings with the desktop row's identity, link and checkout preserved. */
function mergeHubProject(
  local: Record<string, unknown>,
  remote: unknown,
  scope: HubScope,
): Record<string, unknown> {
  if (!remote || typeof remote !== 'object' || Array.isArray(remote)) return local;
  const merged = toLocalIds(remote, scope) as Record<string, unknown>;
  for (const key of LOCAL_PROJECT_FIELDS) {
    if (Object.hasOwn(local, key)) merged[key] = local[key];
    else delete merged[key];
  }
  return merged;
}

/**
 * The linked project's own agents (projects.json), listed after the Hub's.
 * Sessions on them are Local sessions: they live on this computer, and their
 * agent's board, wiki and skill calls reach the Hub through the gateway.
 */
function ownAgents(projectId: string, agents: unknown): Record<string, unknown>[] {
  return (Array.isArray(agents) ? agents : [])
    .filter((a): a is Record<string, unknown> => !!a && typeof a === 'object')
    .map((a) => ({ ...a, projectId, local: true }));
}

/** A project row's own agents as the local agent list shows them. */
function projectOwnAgents(project: Project): Record<string, unknown>[] {
  return ownAgents(
    project.id,
    (project.agents ?? [])
      .filter((a) => !isHubAssistantRole(a.role))
      .map((a) => ({ ...a, projectName: project.name, cwd: project.cwd, ahw: project.ahw })),
  );
}

/**
 * A linked project's settings and its Hub's agents come from the Hub in
 * project lists; the project's own agents follow the Hub's.
 */
function withHubAgents(pathname: string, body: unknown, targets: GatewayTarget[]): unknown {
  if (!Array.isArray(body)) return body;
  const byId = new Map(targets.map((t) => [t.project.id, t]));
  const scopeOf = (t: GatewayTarget): HubScope => [
    t,
    ...targets.filter((o) => o !== t && normHub(o.link.hubUrl) === normHub(t.link.hubUrl)),
  ];
  if (pathname === '/api/projects') {
    return body.map((p) => {
      const t = byId.get((p as { id?: unknown })?.id as string);
      return t
        ? {
            ...mergeHubProject(p, hubAgents.get(gatewayLinkKey(t.link))?.project, scopeOf(t)),
            agents: [
              ...hubAgentsFor(t, scopeOf(t)),
              ...ownAgents(t.project.id, (p as { agents?: unknown })?.agents),
            ],
          }
        : p;
    });
  }
  const linkedOf = (a: unknown) => (a as { projectId?: unknown })?.projectId as string;
  const kept = body.filter((a) => !byId.has(linkedOf(a)));
  return [
    ...kept,
    ...targets.flatMap((t) => [
      ...hubAgentsFor(t, scopeOf(t)),
      ...ownAgents(
        t.project.id,
        body.filter((a) => linkedOf(a) === t.project.id),
      ),
    ]),
  ];
}

/** A linked project's agent list from its Hub, with the project's own agents after them. */
function withOwnAgents(route: GatewayRoute, ok: boolean, body: unknown): unknown {
  if (!route.filterAgents || !ok || !Array.isArray(body)) return body;
  return [...body, ...projectOwnAgents(route.target.project)];
}

// ── middleware ─────────────────────────────────────────────────────────────

// Request headers the Hub may see: content negotiation, conditional and range
// reads, and the non-credential metadata Hub routes read (artifact and upload
// names and presentation, idempotency, transcription language). Cookies, auth
// and the session header are local credentials and never leave this machine,
// except a window forward's header, which names a Hub session, and that of a
// runner session's agent writing acceptance cases (`acceptanceCaseWriter`).
const FORWARD_REQUEST_HEADERS = [
  'accept',
  'accept-language',
  'content-type',
  'if-none-match',
  'if-modified-since',
  'range',
  'idempotency-key',
  'x-filename',
  'x-artifact-presentation',
  'x-agent-id',
  'x-session-id',
  'x-language',
];
// Response headers the UI may see. Never `set-cookie` or anything auth-shaped.
const PASSTHROUGH_RESPONSE_HEADERS = [
  'content-type',
  'content-disposition',
  'cache-control',
  'etag',
  'last-modified',
  'content-range',
  'accept-ranges',
  'x-agent-hub-card-deduplicated',
  'x-pr-source',
  'retry-after',
  // Served files (artifacts, uploads) keep the sandboxing the Hub set on them.
  'content-security-policy',
  'x-content-type-options',
];

/**
 * Where a Hub redirect sends the UI. A redirect within the Hub becomes the
 * same path on this server (so it comes back through the gateway, with project
 * ids made local); one to another origin (a signed storage URL) is passed on
 * as is, and the browser follows it without any Hub credential.
 */
export function localRedirectLocation(
  location: string,
  scope: HubScope,
  requestPath = '/',
): string | null {
  const base = scope[0].link.hubUrl.replace(/\/+$/, '');
  let hub: URL;
  let to: URL;
  try {
    hub = new URL(`${base}/`);
    // A relative or query-only Location is relative to the URL it answers.
    to = new URL(location, new URL(`${base}${requestPath}`));
  } catch {
    return null;
  }
  if (to.origin !== hub.origin) return to.toString();
  const prefix = hub.pathname.replace(/\/+$/, '');
  if (prefix && to.pathname !== prefix && !to.pathname.startsWith(`${prefix}/`)) return null;
  const local = `${to.pathname.slice(prefix.length) || '/'}${to.search}${to.hash}`;
  return localApiPath(local, scope);
}

// Routes whose bodies are file bytes, not API data: uploads and downloads of
// artifacts, wiki files, ticket attachments, chat uploads, Google Chat
// attachments and the email logo, and project export/import bundles. A JSON
// file is still a file: ids in it are content. Every `express.raw` route the
// gateway forwards must be listed (hub-gateway.test.ts scans for them).
const FILE_ROUTES: Array<[method: string, re: RegExp]> = [
  ['POST', /^\/api\/sessions\/[^/]+\/artifacts\/?$/],
  ['GET', /^\/api\/sessions\/[^/]+\/artifacts\/[^/]+\/content\/?$/],
  ['GET', /^\/api\/projects\/[^/]+\/qa\/runs\/[^/]+\/video\/parts\/[^/]+\/?$/],
  ['POST', /^\/api\/projects\/[^/]+\/wiki-files\/?$/],
  ['GET', /^\/api\/projects\/[^/]+\/wiki-files\/[^/]+\/download\/?$/],
  ['POST', /^\/api\/projects\/[^/]+\/support-tickets\/[^/]+\/attachments\/?$/],
  ['*', /^\/api\/projects\/[^/]+\/email-logo(?:\/raw)?\/?$/],
  ['*', /^\/api\/projects\/[^/]+\/(?:transfer\/)?(?:export|import)\/?$/],
  ['POST', UPLOAD_PATH_RE],
  ['POST', /^\/api\/transcribe\/?$/],
  ['POST', /^\/api\/google\/chat\/spaces\/[^/]+\/attachments\/?$/],
  ['GET', /^\/api\/google\/chat\/spaces\/[^/]+\/messages\/[^/]+\/attachments\/[^/]+\/content\/?$/],
];

// The session's dev preview: requests and answers belong to the previewed
// app, not to the Hub API, so ids in them are the app's own.
const PREVIEW_PROXY_RE = /^\/api\/sessions\/[^/]+\/preview\/proxy(?:\/|$)/;

/** Whether a request to this Hub path carries file bytes in either direction. */
export function isFileRoute(method: string, hubPath: string): boolean {
  const m = method.toUpperCase();
  return FILE_ROUTES.some(([fm, re]) => (fm === '*' || fm === m) && re.test(hubPath));
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);
// Set by this hop: the body is re-sent decoded, at its own length.
const PREVIEW_DROP_RESPONSE_HEADERS = new Set([
  ...HOP_BY_HOP,
  'content-length',
  'content-encoding',
]);

/** The browser's headers for a preview request, minus hop-by-hop and this server's own. */
function previewRequestHeaders(req: Request): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    const lower = key.toLowerCase();
    if (value === undefined || HOP_BY_HOP.has(lower)) continue;
    if (lower === 'host' || lower === 'content-length' || lower === 'accept-encoding') continue;
    if (lower === GATEWAY_PROJECT_HEADER) continue;
    out[lower] = value;
  }
  return out;
}

/** A preview cookie from the Hub, made to stick to this server (no Hub domain). */
function localCookie(cookie: string): string {
  return cookie
    .split(';')
    .filter((part) => part.trim().split('=')[0].trim().toLowerCase() !== 'domain')
    .join(';');
}

function isJsonType(contentType: string | null): boolean {
  return !!contentType && /\bjson\b/i.test(contentType);
}

function sendGatewayError(res: Response, err: HubGatewayError): void {
  res.status(err.status).json(err.toJSON());
}

/**
 * The request body for the Hub. API data (`scope` given) is parsed and has
 * its ids made the Hub's; anything else goes as the exact bytes received.
 */
function setRequestBody(
  req: Request,
  init: RequestInit & { duplex?: 'half' },
  scope: HubScope | null,
  patchJson: (body: unknown) => unknown = (body) => body,
): void {
  const method = (init.method ?? 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD') return;
  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
  if (scope && isJsonType(req.get('content-type') ?? null) && (rawBody || req.body !== undefined)) {
    let parsed: unknown = req.body;
    if (rawBody && rawBody.length) {
      try {
        parsed = JSON.parse(rawBody.toString('utf8'));
      } catch {
        parsed = req.body;
      }
    }
    init.body = JSON.stringify(toRemoteIds(patchJson(parsed ?? {}), scope));
  } else if (rawBody) {
    init.body = new Uint8Array(rawBody);
  } else if (req.readableEnded && Buffer.isBuffer(req.body)) {
    init.body = new Uint8Array(req.body);
  } else if (!req.readableEnded && (req.get('content-length') || req.get('transfer-encoding'))) {
    init.body = Readable.toWeb(req) as unknown as ReadableStream;
    init.duplex = 'half';
  }
}

/** Aborted when the client goes away before the response is finished. */
function watchClient(res: Response): AbortController {
  const clientGone = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) clientGone.abort();
  });
  return clientGone;
}

/** Apply the redirect policy (`localRedirectLocation`) to a Hub 3xx. */
function setRedirectLocation(
  res: Response,
  upstream: globalThis.Response,
  scope: HubScope,
  requestPath: string,
): void {
  if (upstream.status < 300 || upstream.status >= 400) return;
  const location = upstream.headers.get('location');
  const local = location ? localRedirectLocation(location, scope, requestPath) : null;
  if (local) res.setHeader('location', local);
}

/**
 * Stream a Hub answer to the client as is. pipeline tears both ends down
 * together: a client that goes away cancels the Hub stream, and a Hub stream
 * that fails ends the response and marks the project offline.
 */
function streamToClient(
  upstream: globalThis.Response,
  res: Response,
  target: GatewayTarget,
  clientGone: AbortController,
  method: string,
  idleMs: number,
): void {
  if (!upstream.body || method === 'HEAD') {
    res.end();
    return;
  }
  const source = Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream);
  let hubFailed = false;
  source.once('error', () => {
    if (!clientGone.signal.aborted) hubFailed = true;
  });
  // A finite answer that sends nothing for the remote timeout is a stalled
  // Hub: give up and say so. The limit restarts with every chunk, so a large
  // download still completes. Event streams are long-lived by design and end
  // only on a disconnect or an upstream error.
  const eventStream = /^text\/event-stream\b/i.test(upstream.headers.get('content-type') ?? '');
  let idle: NodeJS.Timeout | undefined;
  const arm = () => {
    if (eventStream) return;
    clearTimeout(idle);
    idle = setTimeout(() => source.destroy(new Error('Hub stopped sending')), idleMs);
    idle.unref?.();
  };
  source.on('data', arm);
  arm();
  pipeline(source, res, (err) => {
    clearTimeout(idle);
    if (!err || !hubFailed) return;
    setHubGatewayStatus(target, 'offline');
    if (!res.headersSent) sendGatewayError(res, hubOffline(target));
    else res.destroy();
  });
}

/**
 * Forward a request to the session's dev preview. It is a plain proxy to the
 * previewed app, so the path, query and body are the app's and pass
 * unchanged, the browser's own headers go along (its preview ticket or
 * cookie, the app's tokens and cookies) minus the local pairing credential,
 * and the Hub key never does: the Hub hands request headers on to the app.
 * The answer comes back as is, except hop-by-hop headers and the redirect
 * policy for Location.
 */
async function forwardPreview(
  req: Request,
  res: Response,
  next: NextFunction,
  route: GatewayRoute,
  url: string,
  deadlineAt: number,
  idleMs: number,
): Promise<void> {
  const { target } = route;
  const q = url.indexOf('?');
  const search = q >= 0 ? url.slice(q) : '';
  const headers = new Headers();
  for (const [name, value] of Object.entries(stripPairingCredentials(previewRequestHeaders(req)))) {
    for (const v of Array.isArray(value) ? value : [value]) headers.append(name, v);
  }
  const method = req.method.toUpperCase();
  const init: RequestInit & { duplex?: 'half' } = { method, headers };
  setRequestBody(req, init, null);

  const clientGone = watchClient(res);
  let upstream: globalThis.Response;
  let done: () => void;
  try {
    ({ res: upstream, done } = await hubGatewayFetch(target, `${route.path}${search}`, init, {
      signal: clientGone.signal,
      deadlineAt,
      slowLimitMs: SLOW_REQUEST_LIMIT_MS,
      anonymous: true,
    }));
  } catch (err) {
    if (err instanceof HubGatewayError) return sendGatewayError(res, err);
    return next(err);
  }
  res.status(upstream.status);
  for (const [name, value] of upstream.headers) {
    if (PREVIEW_DROP_RESPONSE_HEADERS.has(name)) continue;
    if (name === 'set-cookie' || name === 'location') continue;
    res.setHeader(name, value);
  }
  const cookies = upstream.headers.getSetCookie();
  if (cookies.length) res.setHeader('set-cookie', cookies.map(localCookie));
  setRedirectLocation(res, upstream, [target], route.path);
  done();
  streamToClient(upstream, res, target, clientGone, method, idleMs);
}

export function createHubGatewayMiddleware(
  deps: HubGatewayDeps,
  opts: { timeoutMs?: number; slowLimitMs?: number } = {},
) {
  const timeoutMs = opts.timeoutMs ?? REMOTE_PROXY_TIMEOUT_MS;
  const slowLimitMs = opts.slowLimitMs ?? SLOW_REQUEST_LIMIT_MS;
  return async function hubGateway(req: Request, res: Response, next: NextFunction) {
    if (!isLocalBundledServer()) return next();
    const url = req.originalUrl || req.url;
    if (!url.startsWith('/api/')) return next();
    const q = url.indexOf('?');
    const pathname = q >= 0 ? url.slice(0, q) : url;
    const query = new URLSearchParams(q >= 0 ? url.slice(q + 1) : '');
    const windowForward = windowForwardDispatch(req, pathname);
    if (windowForward && windowForwardPlace(windowForward.parentId, deps, req.body) === 'local')
      return next();
    // The Hub links a forward to the chat it was pressed in only when that
    // chat is a Hub session; a Local session's id means nothing there.
    const forwardParent =
      windowForward?.parentId && !isLocalChat(windowForward.parentId, deps)
        ? windowForward.parentId
        : null;
    // The Hub sees this window's sign-in, not that an agent asked, and would
    // record the decision as the person's.
    if (ACCEPTANCE_DECISION_RE.test(pathname) && isAgentCaller(req)) {
      return res.status(403).json({
        error: 'Only a person can approve acceptance cases or decide that none are needed.',
        code: 'person_only',
      });
    }
    if (req.method !== 'GET' && ESCAPED_DEFECT_LINK_RE.test(pathname) && isAgentCaller(req)) {
      return res.status(403).json({
        error: 'Only a person can decide what caused a defect.',
        code: 'person_only',
      });
    }
    if (CHECK_PROPOSAL_DECISION_RE.test(pathname) && isAgentCaller(req)) {
      return res.status(403).json({
        error: 'Only a person can approve or dismiss a proposed check.',
        code: 'person_only',
      });
    }
    const personOnly = personOnlyChange(req, pathname);
    if (personOnly && isAgentCaller(req)) {
      return res.status(403).json({ error: personOnly, code: 'person_only' });
    }
    const agentCaller = !windowForward && gatewayAgentCaller(req, pathname);
    const agentFinalize = agentCaller
      ? agentFinalizeReadRoute(deps, req.method, pathname, agentCallerSessionId(req))
      : null;
    // Agents reach a linked project's board and wiki here; every other path
    // they call stays local.
    const agentOnRunner =
      agentCaller && !agentFinalize && agentOwnRunnerSessionPath(deps, req, pathname);
    const agentRest =
      agentCaller && !agentFinalize && !agentOnRunner
        ? (PROJECT_ROUTE_RE.exec(pathname)?.[2] ?? '')
        : null;
    // That includes Hub-level surfaces: an agent's are the machine's it runs on.
    if (agentRest !== null && !isAgentGatewayPath(agentRest, req.method)) return next();
    if (
      req.method === 'GET' &&
      (pathname === '/api/projects' || (pathname === '/api/agents' && !query.get('projectId')))
    ) {
      const linked = gatewayTargets(deps.getProjects);
      if (!linked.length) return next();
      await refreshHubAgents(deps).catch(() => {});
      const json = res.json.bind(res);
      res.json = (body: unknown) => json(withHubAgents(pathname, body, linked));
      return next();
    }
    const hintHeader = req.get(GATEWAY_PROJECT_HEADER);
    // One deadline for the whole request: finding the owner and forwarding.
    const deadlineAt = Date.now() + timeoutMs;
    let route: GatewayRoute | null;
    try {
      route = agentFinalize
        ? agentFinalize
        : agentRest !== null
          ? agentProjectRoute(deps, pathname, req.method)
          : await resolveRoute(
              deps,
              req.method,
              pathname,
              query,
              hintHeader?.trim() || null,
              deadlineAt,
              req.body,
            );
    } catch (err) {
      if (err instanceof HubGatewayError) return sendGatewayError(res, err);
      return next(err);
    }
    if (!route) return next();
    if (route.projectSettings && req.method !== 'GET' && isLocalProjectPatch(req.body ?? {})) {
      return res.status(400).json({
        error: 'Local folder and connection fields must be saved on the local project row.',
      });
    }
    if (route.preview) return forwardPreview(req, res, next, route, url, deadlineAt, timeoutMs);
    const { target } = route;
    const scope = hubScope(deps.getProjects, target);
    // A Local chat's card picked for the Hub: the agent must be this Hub's,
    // and this computer holds the card's key until the Hub answers.
    let hold: Extract<LocalForwardHold, { kind: 'held' }> | null = null;
    if (windowForward?.parentId && !forwardParent) {
      const hubAgent = forwardHubAgent(req.body);
      if (hubAgent && hubAgent.hubKey !== hubKey(target.link.hubUrl)) {
        return res.status(400).json({
          error: "The card's agent is on another Hub than this project's.",
          code: 'invalid_request',
        });
      }
      const key = (req.body as { idempotencyKey?: unknown } | null)?.idempotencyKey;
      const held =
        typeof key === 'string' && key.trim()
          ? (deps.holdLocalForward?.(windowForward.parentId, key.trim()) ?? null)
          : null;
      if (held?.kind === 'busy') {
        return res.status(409).json({
          error: 'A session for this request is already starting',
          code: 'dispatch_in_progress',
        });
      }
      if (held?.kind === 'started') {
        return res.status(200).json({ ...held.started, skippedSkills: [] });
      }
      hold = held;
    }
    if (route.filterAgents) query.delete('projectId');
    for (const [key, value] of [...query.entries()]) {
      const linkedHere = scope.find((t) => t.project.id === value);
      if ((key === 'projectId' || key === 'project_id') && linkedHere) {
        query.set(key, linkedHere.link.projectId);
      } else if (AGENT_KEY_RE.test(key)) {
        const parsed = parseLocalAgentId(value);
        if (parsed?.hubKey === hubKey(target.link.hubUrl)) query.set(key, parsed.agentId);
      }
    }
    const search = query.toString();

    const headers = new Headers();
    for (const name of FORWARD_REQUEST_HEADERS) {
      const v = req.get(name);
      if (v) headers.set(name, v);
    }
    // The Hub session the forward was pressed in: the Hub's dispatch reads it
    // for the Orchestrate parent and an epic manager's card.
    const namedSession = forwardParent ?? acceptanceCaseWriter(deps, req, pathname, target);
    if (namedSession) headers.set('x-agent-hub-session-id', namedSession);
    // The key sent along is the person's either way, so say who asks.
    headers.set(GATEWAY_CALLER_HEADER, agentCaller ? 'agent' : 'person');
    const agentSession = agentCaller ? agentRunnerSession(deps, req, target) : null;
    if (agentSession) headers.set(GATEWAY_CALLER_SESSION_HEADER, agentSession);
    const method = req.method.toUpperCase();
    const opaque = isFileRoute(method, route.path);
    const init: RequestInit & { duplex?: 'half' } = { method, headers };
    const callerSessionId = agentRest !== null ? agentCallerSessionId(req) : null;
    setRequestBody(
      req,
      init,
      opaque ? null : scope,
      agentRest !== null
        ? (body) => agentGatewayBody(body, method, agentRest, callerSessionId)
        : undefined,
    );

    const clientGone = watchClient(res);
    const hubPath = `${route.path}${search ? `?${search}` : ''}`;
    let upstream: globalThis.Response;
    let done: () => void;
    // The whole answer when it is API data, null when it is streamed as is.
    let buf: Buffer | null = null;
    for (let attempt = 0; ; attempt += 1) {
      try {
        ({ res: upstream, done } = await hubGatewayFetch(target, hubPath, init, {
          // A held forward reads the Hub's answer even after the window goes:
          // only that answer can record the session it started.
          signal: hold ? undefined : clientGone.signal,
          deadlineAt,
          slowLimitMs,
        }));
      } catch (err) {
        if (err instanceof HubGatewayError) return sendGatewayError(res, err);
        return next(err);
      }
      // Only Hub API data is parsed, rewritten and read for ids. Files,
      // attachments, event streams and non-JSON answers are streamed as is.
      const apiData =
        !opaque &&
        !upstream.headers.get('content-disposition') &&
        isJsonType(upstream.headers.get('content-type'));
      if (!apiData) break;
      try {
        buf = Buffer.from(await upstream.arrayBuffer());
        done();
        break;
      } catch (err) {
        done();
        // The window dropped the request: that says nothing about the Hub.
        if (!hold && clientGone.signal.aborted) return;
        const timedOut = Date.now() >= deadlineAt;
        const reason = timedOut
          ? 'timeout'
          : (networkErrorCode(err) ?? (err instanceof Error ? err.name : 'unknown'));
        console.warn(
          `[hub-gateway] ${method} ${route.path} answer from ${remoteHost(target.link.hubUrl)} broke off: ${reason}`,
        );
        if (attempt === 0 && !timedOut && isRepeatable(hubPath, init)) continue;
        setHubGatewayStatus(target, 'offline');
        return sendGatewayError(res, hubOffline(target));
      }
    }

    res.status(upstream.status);
    setRedirectLocation(res, upstream, scope, route.path);
    // An agent was created, changed or removed: the next project or agent
    // list asks the Hub again instead of serving the cached one.
    if (upstream.ok && method !== 'GET' && route.path.startsWith('/api/agents')) {
      for (const t of scope) hubAgents.delete(gatewayLinkKey(t.link));
    }
    for (const name of PASSTHROUGH_RESPONSE_HEADERS) {
      const v = upstream.headers.get(name);
      if (v) res.setHeader(name, v);
    }
    if (!buf) {
      done();
      streamToClient(upstream, res, target, clientGone, method, timeoutMs);
      return;
    }
    try {
      if (!buf.length) {
        res.end();
        return;
      }
      let body: unknown;
      try {
        body = JSON.parse(buf.toString('utf8'));
      } catch {
        res.send(buf);
        return;
      }
      if (route.filterAgents && Array.isArray(body)) {
        body = body.filter(
          (a) => (a as { projectId?: unknown })?.projectId === target.link.projectId,
        );
      }
      // Hub-level answers name sessions of any project on the Hub (an inbox
      // row, a reminder); only the Server Agent session handed out here
      // belongs with the project the request was made for.
      if (upstream.ok && (!route.hubLevel || HUB_SESSION_PATH_RE.test(route.path))) {
        await rememberGatewayIds(target, collectGatewayIds(body)).catch(() => {});
      }
      // A Local session's agent made a card on the Hub board: remember it so
      // Finalize can link it to the session once the session moves there.
      if (
        upstream.ok &&
        agentRest !== null &&
        method === 'POST' &&
        CARD_CREATE_RE.test(agentRest) &&
        callerSessionId &&
        deps.hasLocalSession(callerSessionId) &&
        !isCloudRunLocalSession(callerSessionId) &&
        !deps.isRunnerSession?.(callerSessionId)
      ) {
        const cardId = createdCardId(body);
        if (cardId) await recordLocalSessionHubCard(callerSessionId, cardId);
      }
      if (upstream.ok && route.projectSettings) {
        if (method !== 'GET') hubAgents.delete(gatewayLinkKey(target.link));
        body = mergeHubProject(target.project as unknown as Record<string, unknown>, body, scope);
      }
      // The only thing a held forward learns from the Hub: the session it
      // started. Nothing here retries it or releases its key; a lost answer
      // leaves the card held until the person presses Hub on it again.
      const heldStart = hold
        ? heldForwardStarted(
            upstream.status,
            toLocalIds(body, scope, route.agentRoot),
            target.project.id,
          )
        : null;
      if (hold && heldStart) hold.record(heldStart);
      res.send(
        Buffer.from(
          JSON.stringify(
            route.projectSettings && upstream.ok
              ? body
              : markRunnerSessionRows(
                  withOwnAgents(route, upstream.ok, toLocalIds(body, scope, route.agentRoot)),
                  deps.isRunnerSession,
                ),
          ),
        ),
      );
    } catch (err) {
      // The Hub answered in full, so a failure here is this server's own.
      next(err);
    }
  };
}

/** Linked projects and their gateway status, for the switcher and settings. */
export function listGatewayProjects(getProjects: () => Project[]) {
  return gatewayTargets(getProjects).map(({ project, link }) => ({
    projectId: project.id,
    hub: remoteHost(link.hubUrl),
    hubUrl: link.hubUrl.replace(/\/+$/, ''),
    remoteProjectId: link.projectId,
    status: hubGatewayStatus({ project, link }),
    rejectedSignIns: hubGatewayRejectedSignIns({ project, link }),
  }));
}

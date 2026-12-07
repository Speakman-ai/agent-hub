/**
 * Board and wiki calls from sessions of a local project linked to a remote Hub.
 *
 * The agent's kanban and wiki wrappers do not get the user's remote key.
 * Their spawn env points them at a local proxy
 * (`/api/local/remote-proxy/api/projects/<localId>/...`), which forwards an
 * allowlisted request to the linked remote project with the key from the
 * desktop app, holding it only for that request.
 *
 * A local session id means nothing on the remote Hub, so it is not
 * forwarded. Cards the session creates or links are recorded locally instead,
 * and `relinkRemoteCardsToSession` points them at the cloud session once the
 * local session is handed off. Sessions the cloud Hub runs on this machine
 * are the exception: their id is the cloud id, so it is forwarded as is.
 */
import os from 'node:os';
import type Database from 'better-sqlite3';
import { isLocalBundledServer } from './local-mode.js';
import { isCloudRunLocalSession } from './desktop-runner/turn-context.js';
import { projectWorksInPlace } from './project-mode.js';
import { RemoteHubBridgeError, remoteHubFetch, remoteKeyRejected } from './remote-hubs.js';
import { formatEpicSpecDecisionsForContext } from './epic-spec.js';
import { formatEpicSpecForWorker, joinEpicWorkerContext } from './epic-spec-coverage.js';
import type {
  KanbanCardRow,
  KanbanEpicRow,
  KanbanEpicSpecItemRow,
  Project,
  ProjectRemoteLink,
} from './types.js';

export const REMOTE_PROXY_PREFIX = '/api/local/remote-proxy';
export const BOARD_URL_ENV = 'AGENT_HUB_BOARD_URL';
export const BOARD_PROJECT_ENV = 'AGENT_HUB_BOARD_PROJECT_ID';
export const REMOTE_PROXY_TIMEOUT_MS = 30_000;

type RemoteTarget = Pick<ProjectRemoteLink, 'hubUrl' | 'projectId'>;

/** The project's remote link when its sessions should use the remote board and wiki. */
export function linkedRemoteFor(project: Project | null | undefined): ProjectRemoteLink | null {
  if (!isLocalBundledServer() || !project?.remoteLink) return null;
  if (!projectWorksInPlace(project)) return null;
  const link = project.remoteLink;
  return link.hubUrl && link.projectId ? link : null;
}

/**
 * Point the board and wiki wrappers of a linked project's session at the local
 * proxy. `apiBase` is the local API base the spawn already uses. Unlinked
 * projects get nothing.
 */
export function applyRemoteBoardSpawnEnv(
  env: Record<string, string | undefined>,
  project: Project | null | undefined,
  apiBase: string,
): void {
  if (!project || !linkedRemoteFor(project)) return;
  env[BOARD_URL_ENV] = `${apiBase.replace(/\/+$/, '')}${REMOTE_PROXY_PREFIX}`;
  env[BOARD_PROJECT_ENV] = project.id;
}

/**
 * Prompt section for a session of a linked local project. Without it the agent
 * cannot tell it is running on the user's machine and goes looking for the
 * project's board, wiki, notes or memory in the desktop app's data dir, which
 * only holds the local copy.
 */
export function formatLinkedRemotePromptSection(link: ProjectRemoteLink): string {
  const host = remoteHost(link.hubUrl);
  return `## This Session Runs Locally
You are running on the user's own machine through the Agent Hub desktop app. This project is linked to the project \`${link.projectId}\` on the remote Hub **${host}**, and that is where the shared project data lives: the kanban board, the wiki, project notes, and project memory (MEMORY.md and the daily notes). The desktop app's data directory and its local database do not hold them.
Reach them only through the wrappers, which go through the local proxy with the user's saved key: \`board.sh\` / \`kanban-*.sh\` / \`epics.sh\` for the board, \`wiki-search.sh\` / \`wiki.sh read\` for the wiki, and \`notes.sh list [query]\` / \`notes.sh read <id>\` / \`notes.sh memory\` for notes and memory (read-only). Do not open \`remote-hubs.json\` or \`remote-hub-keys.json\`, and do not call ${host} yourself. If a wrapper says the remote Hub is unreachable or signed out, tell the user to sign in again under Settings > Remote Hubs.`;
}

export function remoteHost(hubUrl: string): string {
  try {
    return new URL(hubUrl).host;
  } catch {
    return hubUrl;
  }
}

export class RemoteBoardError extends Error {
  constructor(
    readonly code: 'remote_unreachable' | 'signed_out' | 'unavailable' | 'not_linked',
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function signedOut(hubUrl: string): RemoteBoardError {
  return new RemoteBoardError(
    'signed_out',
    422,
    `Signed out of the remote Hub ${remoteHost(hubUrl)}. Sign in again in Settings > Remote Hubs.`,
  );
}

function unreachable(hubUrl: string): RemoteBoardError {
  return new RemoteBoardError(
    'remote_unreachable',
    502,
    `remote Hub unreachable: ${remoteHost(hubUrl)}`,
  );
}

/**
 * `remoteHubFetch` with the failures callers care about turned into
 * `RemoteBoardError`: no key or a rejected key is `signed_out`, a network
 * error or timeout is `remote_unreachable`. Other HTTP errors come back as is.
 */
export async function linkedRemoteFetch(
  target: RemoteTarget,
  path: string,
  init: RequestInit = {},
  timeoutMs = REMOTE_PROXY_TIMEOUT_MS,
): Promise<Response> {
  let res: Response;
  try {
    res = await remoteHubFetch(target.hubUrl, path, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err instanceof RemoteHubBridgeError) {
      if (err.code === 'signed_out' || err.code === 'unknown_hub') throw signedOut(target.hubUrl);
      throw new RemoteBoardError('unavailable', 503, err.message);
    }
    throw unreachable(target.hubUrl);
  }
  if (await remoteKeyRejected(res)) throw signedOut(target.hubUrl);
  return res;
}

function remoteProjectPath(target: RemoteTarget, rest: string): string {
  return `/api/projects/${encodeURIComponent(target.projectId)}/${rest}`;
}

// ── allowlist ──────────────────────────────────────────────────────────────

const SEGMENT_RE = /^[A-Za-z0-9._~:@!$&'()*+,;=%-]+$/;

// Project skills live on the remote project too: Skill Builder on a session
// the cloud Hub runs on this machine saves them there.
const READ_WRITE_ROOTS = new Set(['board', 'wiki', 'skills']);
// Project notes and memory are read from local sessions, never written.
const READ_ONLY_ROOTS = new Set(['notes', 'memory']);

/**
 * Whether a `method` request to `rest` (the path after `/api/projects/<id>/`)
 * may be forwarded: the board and its sub-resources (cards, comments, epics,
 * phases, blockers, card templates), the wiki and project skills for any
 * method; project notes
 * and memory for reads only. Dot segments are refused so the remote URL
 * cannot climb out of the project.
 */
export function isProxiedRemotePath(rest: string, method = 'GET'): boolean {
  const segments = rest.split('/');
  const root = segments[0];
  const read = method.toUpperCase() === 'GET' || method.toUpperCase() === 'HEAD';
  if (!READ_WRITE_ROOTS.has(root) && !(read && READ_ONLY_ROOTS.has(root))) return false;
  if (root === 'memory' && segments.length > 1) return false;
  return segments.every((seg, i) => {
    if (i > 0 && !SEGMENT_RE.test(seg)) return false;
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return false;
    }
    return decoded !== '.' && decoded !== '..' && !decoded.includes('/');
  });
}

// ── local session → remote cards ───────────────────────────────────────────

// A remote card has one `session_id`, so it has at most one local owner:
// the table is keyed by card, and linking a card to a session moves it there.
//
// Local owners all look the same on the remote (no session), so the remote
// cannot order two local sessions racing for one card. This process can:
// every local change of a card's owner (link, unlink, delete, assign through
// the proxy, and the handoff relink) runs under that card's lock, which spans
// the remote write and the local update. Every write to a card's row (claim,
// drop, handoff mark) stamps a new `claim_seq` and only applies if the row's
// number is not newer than what the caller saw; rows are never deleted, so a
// card's number survives a drop. Remote state read before a write cannot undo it.

const cardLocks = new Map<string, Promise<unknown>>();

/** Run `fn` while holding the card's lock. Calls for one card run one at a time. */
export function withCardLock<T>(hubUrl: string, cardId: string, fn: () => Promise<T>): Promise<T> {
  const key = `${hubUrl}\0${cardId}`;
  const prev = cardLocks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  cardLocks.set(key, tail);
  void tail.then(() => {
    if (cardLocks.get(key) === tail) cardLocks.delete(key);
  });
  return run;
}

let claimSeq = 0;

/** The latest claim number. Read it before reading remote state. */
export async function currentClaimSeq(): Promise<number> {
  await cardLinkDb();
  return claimSeq;
}

let dbOverride: Database.Database | null = null;
const prepared = new WeakSet<Database.Database>();

/** Test seam: use this database for the card map. Pass null to restore. */
export function setRemoteCardLinkDb(db: Database.Database | null): void {
  dbOverride = db;
}

async function cardLinkDb(): Promise<Database.Database> {
  const db = dbOverride ?? (await import('./db.js')).getDb();
  if (!prepared.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS remote_card_claims (
        hub_url TEXT NOT NULL,
        card_id TEXT NOT NULL,
        remote_project_id TEXT NOT NULL,
        local_session_id TEXT,
        relinked_session_id TEXT,
        claimed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now')),
        claim_seq INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (hub_url, card_id)
      );
      CREATE INDEX IF NOT EXISTS idx_remote_card_claims_session
        ON remote_card_claims (local_session_id);
    `);
    const max = db.prepare(`SELECT MAX(claim_seq) AS m FROM remote_card_claims`).get() as {
      m: number | null;
    };
    claimSeq = Math.max(claimSeq, max.m ?? 0);
    prepared.add(db);
  }
  return db;
}

export interface RemoteCardLink {
  localSessionId: string;
  hubUrl: string;
  remoteProjectId: string;
  cardId: string;
  relinkedSessionId: string | null;
}

/**
 * The one write to a card's claim row: set its owner (`null` drops it) as a
 * new version. It is an upsert, so a card without a row yet gets one, and a
 * drop leaves a versioned row with no owner instead of nothing. It applies
 * only when the row's version is not newer than `seenBefore`, the claim number
 * the caller read (`currentClaimSeq`) before the remote request that justifies
 * it. Returns whether it applied.
 */
async function writeClaim(
  target: RemoteTarget,
  cardId: string,
  owner: string | null,
  seenBefore: number,
): Promise<boolean> {
  const db = await cardLinkDb();
  const seq = ++claimSeq;
  const info = db
    .prepare(
      `INSERT INTO remote_card_claims (hub_url, card_id, remote_project_id, local_session_id, claim_seq)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (hub_url, card_id) DO UPDATE SET
       remote_project_id = excluded.remote_project_id,
       local_session_id = excluded.local_session_id,
       relinked_session_id = NULL,
       claim_seq = excluded.claim_seq,
       claimed_at = CASE
         WHEN remote_card_claims.local_session_id IS excluded.local_session_id
           AND remote_card_claims.relinked_session_id IS NULL
         THEN remote_card_claims.claimed_at
         ELSE excluded.claimed_at
       END
     WHERE remote_card_claims.claim_seq <= ?`,
    )
    .run(target.hubUrl, cardId, target.projectId, owner, seq, seenBefore);
  return info.changes > 0;
}

/**
 * Make `localSessionId` the card's only local owner. A card another session
 * owned moves to this one, and a card already handed off is claimed again.
 * A claim or drop made after `seenBefore` is kept. Returns whether it applied.
 */
export function recordRemoteCard(
  localSessionId: string,
  target: RemoteTarget,
  cardId: string,
  seenBefore: number,
): Promise<boolean> {
  return writeClaim(target, cardId, localSessionId, seenBefore);
}

/**
 * Drop the card's local owner (unlink, delete, assign, or remote state that
 * shows another owner), unless a newer claim or drop was made after
 * `seenBefore`. Leaves a versioned row with no owner, also for a card no local
 * session has recorded yet, so an older write cannot claim it afterwards.
 */
export async function forgetRemoteCard(
  target: RemoteTarget,
  cardId: string,
  seenBefore: number,
): Promise<void> {
  await writeClaim(target, cardId, null, seenBefore);
}

export async function listRemoteCardsForSession(localSessionId: string): Promise<RemoteCardLink[]> {
  const db = await cardLinkDb();
  const rows = db
    .prepare(
      `SELECT local_session_id, hub_url, remote_project_id, card_id, relinked_session_id
       FROM remote_card_claims WHERE local_session_id = ? ORDER BY claimed_at, card_id`,
    )
    .all(localSessionId) as Array<{
    local_session_id: string;
    hub_url: string;
    remote_project_id: string;
    card_id: string;
    relinked_session_id: string | null;
  }>;
  return rows.map((r) => ({
    localSessionId: r.local_session_id,
    hubUrl: r.hub_url,
    remoteProjectId: r.remote_project_id,
    cardId: r.card_id,
    relinkedSessionId: r.relinked_session_id,
  }));
}

function ownedBy(db: Database.Database, localSessionId: string, card: RemoteCardLink): boolean {
  const row = db
    .prepare(`SELECT local_session_id FROM remote_card_claims WHERE hub_url = ? AND card_id = ?`)
    .get(card.hubUrl, card.cardId) as { local_session_id: string } | undefined;
  return row?.local_session_id === localSessionId;
}

/**
 * Bring the local owner in line with the remote card. Local owners never show
 * on the remote (their session ids are stripped), so a remote `session_id`
 * other than the one the handoff set means a remote session took the card.
 * Returns whether `localSessionId` (or, when omitted, any local session) still
 * owns it.
 */
export async function reconcileRemoteCardOwner(
  target: RemoteTarget,
  card: { id?: unknown; session_id?: unknown },
  seenBefore: number,
  localSessionId?: string,
): Promise<boolean> {
  if (typeof card.id !== 'string' || !card.id) return false;
  const db = await cardLinkDb();
  const row = db
    .prepare(
      `SELECT local_session_id, relinked_session_id, claim_seq FROM remote_card_claims
       WHERE hub_url = ? AND card_id = ?`,
    )
    .get(target.hubUrl, card.id) as
    | { local_session_id: string | null; relinked_session_id: string | null; claim_seq: number }
    | undefined;
  if (!row?.local_session_id) return false;
  const remoteSession = typeof card.session_id === 'string' ? card.session_id : null;
  // A claim newer than the remote state was made after it was read; the remote
  // state says nothing about it.
  if (row.claim_seq <= seenBefore && remoteSession && remoteSession !== row.relinked_session_id) {
    await forgetRemoteCard(target, card.id, seenBefore);
    return false;
  }
  return localSessionId === undefined || row.local_session_id === localSessionId;
}

export interface RelinkResult {
  relinked: string[];
  /** Cards left alone because the remote no longer has them or a remote session owns them. */
  skipped: Array<{ cardId: string; reason: 'deleted' | 'claimed' }>;
  failed: Array<{ cardId: string; error: string }>;
}

/**
 * Set `session_id` on every remote card the local session still owns, so the
 * cloud session that takes over owns them and a merge closes them.
 *
 * Ownership is decided by the remote, not the local map: the remote card list
 * is read first, and a card a remote session has claimed since (or that was
 * deleted) is dropped from the map and left alone. Each update carries
 * `expectedSessionId`, the owner just read, so a claim that lands between the
 * read and the write is refused by the remote (409 `session_changed`) instead
 * of overwritten. Safe to call again: cards already relinked to this cloud
 * session are skipped.
 */
export async function relinkRemoteCardsToSession(
  localSessionId: string,
  cloudSessionId: string,
): Promise<RelinkResult> {
  const result: RelinkResult = { relinked: [], skipped: [], failed: [] };
  const db = await cardLinkDb();
  const markRelinked = (card: RemoteCardLink, seenBefore: number) => {
    const info = db
      .prepare(
        `UPDATE remote_card_claims SET relinked_session_id = ?, claim_seq = ?
         WHERE hub_url = ? AND card_id = ? AND local_session_id = ? AND claim_seq <= ?`,
      )
      .run(cloudSessionId, ++claimSeq, card.hubUrl, card.cardId, localSessionId, seenBefore);
    if (info.changes > 0) result.relinked.push(card.cardId);
  };

  const pending = (await listRemoteCardsForSession(localSessionId)).filter(
    (c) => c.relinkedSessionId !== cloudSessionId,
  );
  for (const card of pending) {
    // The whole handoff of one card runs under its lock: read the claim
    // number, read the remote card, write it, mark it. No local claim can land
    // in between, so the remote write and the local mark agree.
    await withCardLock(card.hubUrl, card.cardId, () => relinkOne(card));
  }
  return result;

  async function relinkOne(card: RemoteCardLink): Promise<void> {
    const target = { hubUrl: card.hubUrl, projectId: card.remoteProjectId };
    const seenBefore = await currentClaimSeq();
    if (!ownedBy(db, localSessionId, card)) return;
    let remote: KanbanCardRow | undefined;
    try {
      const list = await remoteJson(target, 'board/cards');
      remote = (Array.isArray(list) ? (list as KanbanCardRow[]) : []).find(
        (c) => c?.id === card.cardId,
      );
    } catch (err) {
      result.failed.push({ cardId: card.cardId, error: (err as Error)?.message || String(err) });
      return;
    }
    if (!remote) {
      await forgetRemoteCard(target, card.cardId, seenBefore);
      if (!ownedBy(db, localSessionId, card)) {
        result.skipped.push({ cardId: card.cardId, reason: 'deleted' });
      }
      return;
    }
    const remoteOwner = typeof remote.session_id === 'string' ? remote.session_id : null;
    if (remoteOwner === cloudSessionId) {
      markRelinked(card, seenBefore);
      return;
    }
    if (!(await reconcileRemoteCardOwner(target, remote, seenBefore, localSessionId))) {
      result.skipped.push({ cardId: card.cardId, reason: 'claimed' });
      return;
    }
    try {
      const res = await linkedRemoteFetch(
        target,
        remoteProjectPath(target, `board/cards/${encodeURIComponent(card.cardId)}`),
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ sessionId: cloudSessionId, expectedSessionId: remoteOwner }),
        },
      );
      if (res.status === 409) {
        const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
        if (body?.code === 'session_changed') {
          await forgetRemoteCard(target, card.cardId, seenBefore);
          result.skipped.push({ cardId: card.cardId, reason: 'claimed' });
          return;
        }
      }
      if (!res.ok) {
        result.failed.push({ cardId: card.cardId, error: `HTTP ${res.status}` });
        return;
      }
      markRelinked(card, seenBefore);
    } catch (err) {
      result.failed.push({ cardId: card.cardId, error: (err as Error)?.message || String(err) });
    }
  }
}

// ── proxy ──────────────────────────────────────────────────────────────────

export interface RemoteProxyRequest {
  project: Project | null;
  method: string;
  /** Path after `/api/projects/<localId>/`, e.g. `board/cards`. */
  rest: string;
  /** Query string including the leading `?`, or ''. */
  search: string;
  /** Parsed JSON body, if any. */
  body: unknown;
  /** The calling local session, from its session header or spawn key. */
  localSessionId: string | null;
  /** Host name for the provenance comment. Defaults to `os.hostname()`. */
  hostname?: string;
}

export interface RemoteProxyResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

const PASSTHROUGH_RESPONSE_HEADERS = ['content-type', 'x-agent-hub-card-deduplicated'];
const CARD_CREATE_RE = /^board\/cards$/;
const EPIC_CREATE_RE = /^board\/epics$/;
const CARD_UPDATE_RE = /^board\/cards\/([^/]+)$/;
const CARD_ASSIGN_RE = /^board\/cards\/([^/]+)\/assign$/;
const CARD_SCOPE_RE = /^board\/cards\/([^/]+)(?:\/|$)/;

function jsonError(status: number, code: string, message: string): RemoteProxyResponse {
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: Buffer.from(JSON.stringify({ error: message, code })),
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Removes `sessionId` / `session_id` and returns what the caller had put there. */
function takeSessionId(body: Record<string, unknown>): { present: boolean; value: unknown } {
  const present = 'sessionId' in body || 'session_id' in body;
  const value = 'sessionId' in body ? body.sessionId : body.session_id;
  delete body.sessionId;
  delete body.session_id;
  return { present, value };
}

async function addProvenanceComment(
  target: RemoteTarget,
  cardId: string,
  hostname: string,
): Promise<void> {
  try {
    await linkedRemoteFetch(
      target,
      remoteProjectPath(target, `board/cards/${encodeURIComponent(cardId)}/comments`),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          author: 'Agent Hub desktop',
          content: `Created from a local session on ${hostname}.`,
        }),
      },
    );
  } catch {
    // The card exists either way; a missing note is not worth failing the create.
  }
}

/** Forward one allowlisted board or wiki request to the linked remote project. */
export async function proxyRemoteBoardRequest(
  req: RemoteProxyRequest,
): Promise<RemoteProxyResponse> {
  if (!isLocalBundledServer()) {
    return jsonError(404, 'not_found', 'Not found');
  }
  const link = linkedRemoteFor(req.project);
  if (!req.project || !link) {
    return jsonError(404, 'not_linked', 'This project is not linked to a remote Hub project.');
  }
  if (!isProxiedRemotePath(req.rest, req.method)) {
    return jsonError(
      404,
      'not_proxied',
      'Only board, wiki and skill requests, and reads of notes and memory, go to the remote Hub.',
    );
  }

  const method = req.method.toUpperCase();
  const hasBody = method !== 'GET' && method !== 'HEAD' && req.body !== undefined;
  const body = hasBody && isPlainObject(req.body) ? { ...req.body } : req.body;

  // A session the cloud Hub runs on this machine already has the cloud id,
  // so cards link to it directly and there is nothing to relink later.
  if (req.localSessionId && isCloudRunLocalSession(req.localSessionId)) {
    if (
      isPlainObject(body) &&
      method === 'POST' &&
      CARD_CREATE_RE.test(req.rest) &&
      !('sessionId' in body) &&
      !('session_id' in body)
    ) {
      body.session_id = req.localSessionId;
    }
    // The session header is not forwarded, so the remote links a new epic to
    // the Epic mode session that planned it only when the body names it.
    if (
      isPlainObject(body) &&
      method === 'POST' &&
      EPIC_CREATE_RE.test(req.rest) &&
      !('sessionId' in body)
    ) {
      body.sessionId = req.localSessionId;
    }
    const scope = method !== 'GET' && method !== 'HEAD' ? CARD_SCOPE_RE.exec(req.rest) : null;
    const scopedCardId = scope ? decodeURIComponent(scope[1]) : null;
    const forwardDirect = () =>
      forwardAndRecord(req, link, method, hasBody, body, null, scopedCardId);
    return scopedCardId ? withCardLock(link.hubUrl, scopedCardId, forwardDirect) : forwardDirect();
  }

  // Session ids are local; strip them and remember what the agent meant.
  let linkIntent: LinkIntent = null;
  if (isPlainObject(body)) {
    const isCreate = method === 'POST' && CARD_CREATE_RE.test(req.rest);
    const updateMatch = (method === 'PUT' || method === 'PATCH') && CARD_UPDATE_RE.exec(req.rest);
    if (isCreate || updateMatch) {
      const { present, value } = takeSessionId(body);
      const wantsThisSession = present
        ? !!req.localSessionId && value === req.localSessionId
        : isCreate && !!req.localSessionId;
      const cardId = updateMatch ? decodeURIComponent(updateMatch[1]) : '';
      if (wantsThisSession) {
        linkIntent = isCreate ? { kind: 'create' } : { kind: 'update', cardId };
        // Linking an existing card takes it from any remote session, so the
        // remote shows no owner while this local session holds it.
        if (!isCreate) body.sessionId = null;
      } else if (updateMatch && present) {
        // `null` or another session: the card no longer belongs to a local
        // session, so the handoff must not claim it.
        linkIntent = { kind: 'unlink', cardId };
      }
    }
  }

  // A write on one card changes who owns it, so it runs under the card's lock.
  const cardScope = method !== 'GET' && method !== 'HEAD' ? CARD_SCOPE_RE.exec(req.rest) : null;
  const lockedCardId = cardScope ? decodeURIComponent(cardScope[1]) : null;
  const forward = () =>
    forwardAndRecord(req, link, method, hasBody, body, linkIntent, lockedCardId);
  return lockedCardId ? withCardLock(link.hubUrl, lockedCardId, forward) : forward();
}

type LinkIntent =
  | { kind: 'create' }
  | { kind: 'update'; cardId: string }
  | { kind: 'unlink'; cardId: string }
  | null;

async function forwardAndRecord(
  req: RemoteProxyRequest,
  link: ProjectRemoteLink,
  method: string,
  hasBody: boolean,
  body: unknown,
  linkIntent: LinkIntent,
  /** The card whose lock this request holds, if any. */
  lockedCardId: string | null,
): Promise<RemoteProxyResponse> {
  const seenBefore = await currentClaimSeq();
  let res: Response;
  try {
    res = await linkedRemoteFetch(link, `${remoteProjectPath(link, req.rest)}${req.search}`, {
      method,
      headers: {
        Accept: 'application/json',
        ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(hasBody ? { body: JSON.stringify(body) } : {}),
    });
  } catch (err) {
    if (err instanceof RemoteBoardError) return jsonError(err.status, err.code, err.message);
    return jsonError(
      502,
      'remote_unreachable',
      `remote Hub unreachable: ${remoteHost(link.hubUrl)}`,
    );
  }

  let buf: Buffer;
  try {
    buf = Buffer.from(await res.arrayBuffer());
  } catch {
    return jsonError(
      502,
      'remote_unreachable',
      `remote Hub unreachable: ${remoteHost(link.hubUrl)}`,
    );
  }
  const headers: Record<string, string> = {};
  for (const name of PASSTHROUGH_RESPONSE_HEADERS) {
    const v = res.headers.get(name);
    if (v) headers[name] = v;
  }

  if (res.ok && linkIntent?.kind === 'unlink') {
    await forgetRemoteCard(link, linkIntent.cardId, seenBefore).catch(() => {});
  } else if (res.ok && linkIntent && req.localSessionId) {
    if (linkIntent.kind === 'update') {
      await recordRemoteCard(req.localSessionId, link, linkIntent.cardId, seenBefore).catch(
        () => false,
      );
    } else if (!res.headers.get('x-agent-hub-card-deduplicated')) {
      // A deduplicated create returned someone else's card; leave it alone.
      let cardId: unknown;
      try {
        cardId = (JSON.parse(buf.toString('utf8')) as { id?: unknown })?.id;
      } catch {
        cardId = undefined;
      }
      if (typeof cardId === 'string' && cardId) {
        // The card exists remotely from here on, so another session may have
        // linked it before this response arrived; that later claim stands.
        const sessionId = req.localSessionId;
        await withCardLock(link.hubUrl, cardId, () =>
          recordRemoteCard(sessionId, link, cardId, seenBefore),
        ).catch(() => false);
        await addProvenanceComment(link, cardId, req.hostname ?? os.hostname());
      }
    }
  }
  if (res.ok && method !== 'GET') {
    await reconcileAfterWrite(link, method, req.rest, buf, seenBefore, lockedCardId);
  }

  return { status: res.status, headers, body: buf };
}

/**
 * After a successful write, drop local ownership the remote no longer agrees
 * with: a deleted card, a card assigned to a new remote session, or any card
 * in the response that now carries a remote session id.
 */
async function reconcileAfterWrite(
  target: RemoteTarget,
  method: string,
  rest: string,
  buf: Buffer,
  seenBefore: number,
  /** The card whose lock the caller holds, if any. */
  lockedCardId: string | null,
): Promise<void> {
  try {
    const deleted = method === 'DELETE' && CARD_UPDATE_RE.exec(rest);
    const assigned = method === 'POST' && CARD_ASSIGN_RE.exec(rest);
    const gone = deleted || assigned;
    if (gone) {
      await forgetRemoteCard(target, decodeURIComponent(gone[1]), seenBefore);
      return;
    }
    if (!rest.startsWith('board/cards')) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(buf.toString('utf8'));
    } catch {
      return;
    }
    const card = isPlainObject(parsed) && isPlainObject(parsed.card) ? parsed.card : parsed;
    if (isPlainObject(card) && 'session_id' in card && typeof card.id === 'string') {
      const run = () => reconcileRemoteCardOwner(target, card, seenBefore);
      // A create is not under any card lock; every owner change must be.
      await (lockedCardId === card.id ? run() : withCardLock(target.hubUrl, card.id, run));
    }
  } catch {
    // The mapping is advisory; a failed reconcile must not fail the request.
  }
}

// ── prompt board context ───────────────────────────────────────────────────

export const REMOTE_BOARD_CONTEXT_TTL_MS = 30_000;
const REMOTE_BOARD_CONTEXT_TIMEOUT_MS = 5_000;

export interface RemoteBoardContext {
  /** The remote card this local session works on, if the remote returned it. */
  card: KanbanCardRow | null;
  /**
   * The session has a remote card on record, even when the remote could not be
   * read this turn.
   */
  hasRecordedCard: boolean;
  /** Epic spec decisions for that card's epic, or a one-line note when unreachable. */
  epicSpecContext: string | null;
}

interface BoardContextEntry {
  at: number;
  /** The session's claim rows the read was based on; see `sessionClaimSnapshot`. */
  claims: string;
  value: RemoteBoardContext;
}

const boardContextCache = new Map<string, BoardContextEntry>();

export function clearRemoteBoardContextCache(): void {
  boardContextCache.clear();
}

async function remoteJson(target: RemoteTarget, rest: string): Promise<unknown> {
  const res = await linkedRemoteFetch(
    target,
    remoteProjectPath(target, rest),
    { headers: { Accept: 'application/json' } },
    REMOTE_BOARD_CONTEXT_TIMEOUT_MS,
  );
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

interface ClaimSnapshot {
  /** The session's cards on this link, oldest claim first. */
  recorded: Array<{ cardId: string; claimedAt: string }>;
  /** Every claim row of the session, serialized; equal strings mean no claim changed. */
  claims: string;
  /** The claim number as of the snapshot. */
  seq: number;
}

/**
 * The session's claim rows and the claim number, read together with no await
 * in between, so no claim can land between the two.
 */
async function sessionClaimSnapshot(
  localSessionId: string,
  link: ProjectRemoteLink,
): Promise<ClaimSnapshot> {
  const db = await cardLinkDb();
  const rows = db
    .prepare(
      `SELECT hub_url, remote_project_id, card_id, relinked_session_id, claimed_at, claim_seq
       FROM remote_card_claims WHERE local_session_id = ? ORDER BY claimed_at, card_id`,
    )
    .all(localSessionId) as Array<{
    hub_url: string;
    remote_project_id: string;
    card_id: string;
    relinked_session_id: string | null;
    claimed_at: string;
    claim_seq: number;
  }>;
  return {
    recorded: rows
      .filter((r) => r.hub_url === link.hubUrl && r.remote_project_id === link.projectId)
      .map((r) => ({ cardId: r.card_id, claimedAt: r.claimed_at })),
    claims: JSON.stringify(rows),
    seq: claimSeq,
  };
}

function boardContextNote(link: ProjectRemoteLink, err: unknown): string {
  const host = remoteHost(link.hubUrl);
  const why =
    err instanceof RemoteBoardError && err.code === 'signed_out'
      ? `This app is signed out of the remote Hub (${host})`
      : `The remote Hub (${host}) could not be reached`;
  return `## Epic spec decisions\n${why}, so this session's card and its epic decisions are left out this turn.`;
}

/**
 * Board context for a session of a linked project, read from the remote
 * project: the session's card and its epic's spec decisions. With several
 * recorded cards the session's card is the one it linked most recently, then
 * the newest by creation. Null when the project is not linked, so the caller
 * reads the local board. A session with no recorded card makes no request.
 */
export async function loadRemoteBoardContext(
  project: Project | null | undefined,
  localSessionId: string,
  now: () => number = Date.now,
): Promise<RemoteBoardContext | null> {
  const link = linkedRemoteFor(project);
  if (!project || !link) return null;
  const snapshot = await sessionClaimSnapshot(localSessionId, link);
  const { recorded } = snapshot;
  if (recorded.length === 0) return { card: null, hasRecordedCard: false, epicSpecContext: null };

  // An entry holds only while the session's claim rows are exactly the ones
  // its read started from. The check runs on every lookup against the rows as
  // they are now, so a claim made during or after that read always misses.
  // Identity is every input of the read: the session, and the remote target it
  // reads (a relinked project must not see the old target's card).
  const key = JSON.stringify([project.id, localSessionId, link.hubUrl, link.projectId]);
  const cached = boardContextCache.get(key);
  if (
    cached &&
    cached.claims === snapshot.claims &&
    now() - cached.at < REMOTE_BOARD_CONTEXT_TTL_MS
  ) {
    return cached.value;
  }

  let value: RemoteBoardContext;
  try {
    const seenBefore = snapshot.seq;
    const list = await remoteJson(link, 'board/cards');
    const remoteCards = new Map(
      (Array.isArray(list) ? (list as KanbanCardRow[]) : [])
        .filter((c) => typeof c?.id === 'string')
        .map((c) => [c.id, c]),
    );
    const owned: KanbanCardRow[] = [];
    for (const r of recorded) {
      const remote = remoteCards.get(r.cardId);
      if (!remote) {
        // Deleted on the remote board (unless claimed again since the read).
        await withCardLock(link.hubUrl, r.cardId, () =>
          forgetRemoteCard(link, r.cardId, seenBefore),
        );
        continue;
      }
      // Reconcile every recorded card, not just the chosen one, so stale ones go.
      const mine = await withCardLock(link.hubUrl, r.cardId, () =>
        reconcileRemoteCardOwner(link, remote, seenBefore, localSessionId),
      );
      if (mine) owned.push(remote);
    }
    const claimed = new Map(recorded.map((r) => [r.cardId, r.claimedAt]));
    const claimedAt = (c: KanbanCardRow) => claimed.get(c.id) ?? '';
    owned.sort(
      (a, b) =>
        claimedAt(b).localeCompare(claimedAt(a)) ||
        String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')) ||
        b.id.localeCompare(a.id),
    );
    const card = owned[0] ?? null;
    let epicSpecContext: string | null = null;
    if (card?.epic_id) {
      const board = (await remoteJson(link, 'board?limit=1')) as {
        specItems?: KanbanEpicSpecItemRow[];
        epics?: Array<Pick<KanbanEpicRow, 'id' | 'name' | 'description'>>;
      } | null;
      const items = Array.isArray(board?.specItems) ? board.specItems : [];
      const epic = Array.isArray(board?.epics)
        ? board.epics.find((e) => e?.id === card.epic_id)
        : undefined;
      epicSpecContext = joinEpicWorkerContext(
        formatEpicSpecForWorker(epic),
        formatEpicSpecDecisionsForContext(items.filter((i) => i?.epic_id === card.epic_id)),
      );
    }
    value = { card, hasRecordedCard: card !== null, epicSpecContext };
  } catch (err) {
    value = { card: null, hasRecordedCard: true, epicSpecContext: boardContextNote(link, err) };
  }
  const at = now();
  for (const [k, v] of boardContextCache) {
    if (at - v.at >= REMOTE_BOARD_CONTEXT_TTL_MS) boardContextCache.delete(k);
  }
  boardContextCache.set(key, { at, claims: snapshot.claims, value });
  return value;
}

/**
 * The prompt's linked-card inputs: the local board's for an unlinked project
 * (`remote` null), the remote project's otherwise.
 */
export function mergeRemoteBoardContext(
  local: { card: KanbanCardRow | null; epicSpecContext: string | null },
  remote: RemoteBoardContext | null,
): { card: KanbanCardRow | null; epicSpecContext: string | null; hasLinkedCard: boolean } {
  if (!remote) return { ...local, hasLinkedCard: !!local.card };
  return {
    card: remote.card,
    epicSpecContext: remote.epicSpecContext,
    hasLinkedCard: remote.hasRecordedCard,
  };
}

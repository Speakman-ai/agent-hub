/**
 * Hub relay: the hub assistant passes work to project agents and brings the
 * answers back into the channel the request came from.
 *
 * - The assistant may start a consult (read-only) session on a project agent
 *   and send follow-ups to sessions it relayed, without a tap, as the hub
 *   session's owner (`startHubRelayConsult`, `sendHubRelayMessage`). Build
 *   sessions still start from a forward card the person taps; in a channel
 *   that card carries a compact inline Start action (`decorateHubForwardEvent`),
 *   and the dispatch records it here too (`recordHubRelayFromCallingSession`).
 * - Each relayed session remembers its origin channel by channel id, so a
 *   cleared channel still gets its reports.
 * - When a relayed session settles after a turn, its final reply (or the fact
 *   that it needs the person, or failed) is queued in `hub_relay_reports`.
 *   Reports for one channel are batched: they wait `batchMs` after the first
 *   one, and never interrupt the channel's own running turn. One wake turn
 *   then goes to the channel's current hub session through `handleChat`.
 *   Rows are deleted only once that turn is accepted (stored or queued);
 *   a refusal keeps them and retries.
 *
 * `handleChat` lives in chat.ts, so deps are late-bound from index.ts like
 * `hub-chat-agent-channels.ts`. The broadcast tap is
 * `observeBroadcastForHubRelay`.
 */
import type {
  ActiveTaskRow,
  ChatMessage,
  MessageRow,
  Project,
  SessionRow,
  Stmts,
} from './types.js';
import { getDb } from './db.js';
import {
  getHubRelaySession,
  hubRelaySessionEvent,
  HUB_RELAY_BACKGROUND_MODE,
  recordHubRelaySession,
  relayChannelOfSession,
  type HubRelaySessionRow,
} from './hub-relay-store.js';
import type { DesktopTurnSource } from './desktop-runner/turn-policy.js';
import { getLiveHubChannel, getMainHubChannel } from './hub-channels-store.js';
import { isSessionChatBusy } from './session-chat-busy.js';
import { isTurnTailPending } from './session-turn-tail.js';
import { agentActivity } from './devtools/agent-activity.js';
import { computeSessionNeedsInput, SESSION_NEEDS_INPUT_EVENT } from './session-needs-input.js';
import { findAgent } from './project-model.js';
import type { dispatchProjectSession } from './routes/session-dispatch.js';
import { canViewProject } from './project-visibility.js';
import { serverAgentCaller } from './server-agent-skills.js';
import {
  HUB_ASSISTANT_AGENT_ID,
  HUB_SESSION_MODE,
  isInternalSystemProject,
} from '../shared/utils/hub.js';
import { formatHubChatRefToken } from '../shared/utils/hubChatRefTokens.js';
import {
  HUB_RELAY_AUTO_BUILD_MODES,
  HUB_RELAY_BUILD_MODES,
  HUB_RELAY_WAKE_HEADING,
  truncateRelayReply,
} from '../shared/utils/hubRelay.js';
import type { NeedsInputKind } from '../shared/utils/sessionState.js';

const DEFAULT_SETTLE_MS = 1_500;
const RESTORE_GRACE_MS = 60_000;
/** Reports collected this long after the first before one wake goes out. */
export const HUB_RELAY_BATCH_MS = 5_000;
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;
const MAX_RETRIES = 6;
/** Re-check a busy channel this often even if its turn-end broadcast is missed. */
const BUSY_RECHECK_MS = 60_000;

export interface HubRelayDeps {
  stmts: Pick<Stmts, 'getSession' | 'getActiveTask' | 'countQueuedMessages'> & Partial<Stmts>;
  handleChat: (ws: unknown, msg: ChatMessage) => Promise<void>;
  activeProcesses: ReadonlyMap<string, unknown>;
  /** Needed by consult starts. */
  dispatchStmts?: Stmts;
  /**
   * `dispatchProjectSession`, injected so this module does not import the
   * dispatch route (which imports this module's records back).
   */
  dispatchProject?: typeof dispatchProjectSession;
  broadcast?: (data: Record<string, unknown>) => void;
  /**
   * Releases what a closing background run still holds (browser, shells,
   * session environment, SideBar), as archiving a session does.
   */
  releaseSessionResources?: (sessionId: string) => Promise<void> | void;
  /** Overridable for tests. */
  settleMs?: number;
  batchMs?: number;
  retryBaseMs?: number;
  /** The project hosting an agent. Defaults to the project model. */
  projectOfAgent?: (agentId: string) => Project | null;
  /** Current project access of a relay owner. Defaults to canViewProject. */
  canOwnerUseProject?: (ownerUserId: string, project: Project) => boolean;
  /** Byte budget of one wake (tests). */
  wakeBudgetBytes?: number;
  /** Slow retry once the fast retries are used up. */
  exhaustedRetryMs?: number;
  /** Delay before settling relayed sessions found at startup. */
  restoreGraceMs?: number;
  needsInput?: (sessionId: string) => NeedsInputKind | null;
  /** The interaction tracker's view (CLI, exit handler, continuation). Defaults to `agentActivity`. */
  interactionActive?: (sessionId: string) => boolean;
  /** The previous turn's tail still runs. Defaults to `isTurnTailPending`. */
  turnTailPending?: (sessionId: string) => boolean;
}

let deps: HubRelayDeps | null = null;
const settleTimers = new Map<string, ReturnType<typeof setTimeout>>();

interface ChannelWake {
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: boolean;
  /** The hub session was busy; flush again when its turn ends. */
  waitingOn: string | null;
  failures: number;
}
const wakes = new Map<string, ChannelWake>();

export type HubRelayReportKind = 'reply' | 'needs_input' | 'error';

export interface ReportRow {
  id: number;
  channel_id: string;
  session_id: string;
  kind: HubRelayReportKind;
  detail: string | null;
}

export function initHubRelay(d: HubRelayDeps): void {
  deps = d;
  try {
    const channels = getDb()
      .prepare('SELECT DISTINCT channel_id FROM hub_relay_reports')
      .all() as Array<{ channel_id: string }>;
    for (const { channel_id } of channels) scheduleFlush(channel_id, 0);
    // A turn that ended just before a restart lost its in-memory settle; its
    // reply is saved, so settle every relayed session once. Already reported
    // replies are skipped by last_reported_message_id. The grace lets the boot
    // crash-resume restart interrupted turns first (the settle waits on those).
    const relayed = getDb()
      .prepare(
        `SELECT r.session_id FROM hub_relay_sessions r
           JOIN sessions s ON s.id = r.session_id AND s.deleted_at IS NULL`,
      )
      .all() as Array<{ session_id: string }>;
    const grace = d.restoreGraceMs ?? RESTORE_GRACE_MS;
    for (const { session_id } of relayed) scheduleSettle(session_id, grace);
  } catch (err) {
    console.error('[hub-relay] resume failed:', (err as Error).message);
  }
}

export function resetHubRelay(): void {
  deps = null;
  for (const t of settleTimers.values()) clearTimeout(t);
  settleTimers.clear();
  for (const w of wakes.values()) if (w.timer) clearTimeout(w.timer);
  wakes.clear();
}

function projectOfAgent(agentId: string): Project | null {
  if (deps?.projectOfAgent) return deps.projectOfAgent(agentId);
  try {
    return findAgent(agentId)?.project ?? null;
  } catch {
    return null;
  }
}

/**
 * Whether the relay's owner may read what this session produced right now.
 * Access is judged when a report is queued and again when it is delivered,
 * so a user removed from the project mid-turn, or while a report waits
 * (restart included), never gets that project's answers in their channel.
 */
function ownerMayReadRelayed(sessionId: string): boolean {
  if (!deps) return false;
  const relay = getHubRelaySession(sessionId);
  const session = deps.stmts.getSession.get(sessionId) as SessionRow | undefined;
  if (!relay || !session) return false;
  if (session.owner_user_id !== relay.owner_user_id) return false;
  // The owner's own Server Agent working in the background for the channel.
  // A background run closes itself before its result is delivered.
  if (session.agent_id === HUB_ASSISTANT_AGENT_ID && session.session_mode === HUB_SESSION_MODE) {
    return !session.deleted_at || relay.mode === HUB_RELAY_BACKGROUND_MODE;
  }
  if (session.deleted_at) return false;
  const project = projectOfAgent(session.agent_id);
  if (!project || isInternalSystemProject(project)) return false;
  try {
    return deps.canOwnerUseProject
      ? deps.canOwnerUseProject(relay.owner_user_id, project)
      : canViewProject(project, serverAgentCaller(relay.owner_user_id));
  } catch {
    return false;
  }
}

function enqueueReport(
  channelId: string,
  sessionId: string,
  kind: HubRelayReportKind,
  detail: string | null,
): void {
  if (!ownerMayReadRelayed(sessionId)) return;
  getDb()
    .prepare(
      'INSERT INTO hub_relay_reports (channel_id, session_id, kind, detail) VALUES (?, ?, ?, ?)',
    )
    .run(channelId, sessionId, kind, detail);
}

export function listHubRelayReports(channelId: string): ReportRow[] {
  return getDb()
    .prepare('SELECT * FROM hub_relay_reports WHERE channel_id = ? ORDER BY id')
    .all(channelId) as ReportRow[];
}

export {
  decorateHubForwardEvent,
  getHubRelaySession,
  recordHubRelayFromCallingSession,
  recordHubRelaySession,
  type HubRelaySessionRow,
} from './hub-relay-store.js';

// Relay actions (called by the routes)

export interface HubRelayOutcome {
  status: number;
  body: Record<string, unknown>;
}

const fail = (status: number, code: string, error: string): HubRelayOutcome => ({
  status,
  body: { error, code },
});

/** The calling session must be a live hub channel session the caller owns. */
function callingChannel(callingSessionId: string | null | undefined, ownerUserId: string) {
  if (!callingSessionId) {
    return {
      error: fail(
        400,
        'calling_session_required',
        "Send the hub channel's session id in X-Agent-Hub-Session-Id.",
      ),
    };
  }
  const session = deps?.stmts.getSession.get(callingSessionId) as SessionRow | undefined;
  if (!session || session.deleted_at || session.session_mode !== HUB_SESSION_MODE) {
    return {
      error: fail(403, 'not_hub_channel', 'Only a hub channel session can relay work.'),
    };
  }
  if (session.owner_user_id !== ownerUserId) {
    return { error: fail(403, 'not_session_owner', 'You do not own the calling session.') };
  }
  const channel = relayChannelOfSession(callingSessionId, ownerUserId);
  if (!channel) {
    return {
      error: fail(403, 'not_hub_channel', 'Only a hub channel session can relay work.'),
    };
  }
  return { channel };
}

export function startHubRelayConsult(args: {
  project: Project;
  ownerUserId: string;
  callingSessionId: string | null | undefined;
  prompt: string;
  agentId?: string;
  name?: string;
  mode?: string;
}): HubRelayOutcome {
  if (!deps?.dispatchStmts || !deps.dispatchProject)
    return fail(503, 'relay_not_ready', 'Hub relay is not ready.');
  const asked = args.mode || 'consult';
  const mode =
    asked === 'consult'
      ? 'consult'
      : (HUB_RELAY_AUTO_BUILD_MODES.find((level) => level === asked) ?? null);
  if (!mode) {
    const build = (HUB_RELAY_BUILD_MODES as readonly string[]).includes(asked);
    return fail(
      409,
      'confirm_required',
      build
        ? 'Push and Auto Merge sessions need the person to tap Start. Emit an agenthub:forward card instead.'
        : 'The relay starts consult, manual and review sessions. Emit an agenthub:forward card for anything else.',
    );
  }
  const resolved = callingChannel(args.callingSessionId, args.ownerUserId);
  if ('error' in resolved) return resolved.error!;
  const outcome = deps.dispatchProject(
    { stmts: deps.dispatchStmts, ...(deps.broadcast ? { broadcast: deps.broadcast } : {}) },
    {
      project: args.project,
      body: {
        prompt: args.prompt,
        mode,
        ...(args.agentId ? { agentId: args.agentId } : {}),
        ...(args.name ? { name: args.name } : {}),
      },
      ownerUserId: args.ownerUserId,
      // Not the hub session: it must not become an Orchestrate parent.
      callingSession: undefined,
    },
  );
  const sessionId = outcome.body.sessionId;
  if (outcome.status === 201 && typeof sessionId === 'string') {
    recordHubRelaySession({
      sessionId,
      channelId: resolved.channel.id,
      ownerUserId: args.ownerUserId,
      mode,
    });
    const row = deps.stmts.getSession.get(sessionId) as SessionRow | undefined;
    if (row) deps.broadcast?.(hubRelaySessionEvent({ ...row }, resolved.channel.session_id));
    return { status: 201, body: { ...outcome.body, channelId: resolved.channel.id } };
  }
  return outcome;
}

/** The desktop turn source of a relay follow-up, acting for the relay owner. */
export function hubRelayTurnSource(ownerUserId: string, channelId: string): DesktopTurnSource {
  return { kind: 'hub-relay', actingForUserId: ownerUserId, ref: channelId };
}

export async function sendHubRelayMessage(args: {
  ownerUserId: string;
  /** The project hosting `agentId`, or null when it is gone. */
  projectOfAgent: (agentId: string) => Project | null;
  /** Whether the caller can still see the project right now. */
  canUseProject: (project: Project) => boolean;
  callingSessionId: string | null | undefined;
  targetSessionId: string;
  content: string;
}): Promise<HubRelayOutcome> {
  if (!deps) return fail(503, 'relay_not_ready', 'Hub relay is not ready.');
  const content = args.content.trim();
  if (!content) return fail(400, 'empty_message', 'The message is empty.');
  const target = deps.stmts.getSession.get(args.targetSessionId) as SessionRow | undefined;
  if (!target || target.deleted_at) return fail(404, 'not_found', 'Session not found.');
  if (target.owner_user_id !== args.ownerUserId) {
    return fail(403, 'not_session_owner', 'That session belongs to another user.');
  }
  // Access is checked again on every follow-up: a user removed from the
  // project must not keep directing a session they relayed earlier.
  const project = args.projectOfAgent(target.agent_id);
  if (!project) return fail(404, 'not_found', 'Session not found.');
  if (!args.canUseProject(project)) {
    return fail(403, 'project_forbidden', 'You no longer have access to that project.');
  }
  const relay = getHubRelaySession(target.id);
  if (!relay || relay.owner_user_id !== args.ownerUserId) {
    return fail(
      403,
      'not_relayed',
      'You can only message sessions started from one of your hub channels.',
    );
  }
  const resolved = callingChannel(args.callingSessionId, args.ownerUserId);
  if ('error' in resolved) return resolved.error!;
  // Answers go to the channel the session was started from, so only that
  // channel may send it more work: a follow-up from another channel would get
  // its answer delivered somewhere else.
  if (relay.channel_id !== resolved.channel.id) {
    return fail(
      403,
      'other_channel',
      'This session reports to another of your channels. Follow up from that channel, or start a new consult here.',
    );
  }
  const handleChat = deps.handleChat;
  const accepted = await new Promise<{ ok: true } | { ok: false; error: unknown }>((resolve) => {
    let settled = false;
    const settle = (r: { ok: true } | { ok: false; error: unknown }) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    try {
      // The chat promise lasts the whole turn; answer once the message is
      // stored or queued, or once handleChat drops it.
      void Promise.resolve(
        handleChat(null, {
          type: 'chat',
          agentId: target.agent_id,
          sessionId: target.id,
          content,
          // Owner-attributed automation: a desktop-run session admits it like
          // other automation acting for its owner, under the machine's switch.
          _desktopTurnSource: hubRelayTurnSource(args.ownerUserId, resolved.channel.id),
          _onUserMessagePersisted: (ok: boolean) =>
            settle(ok ? { ok: true } : { ok: false, error: null }),
        } as unknown as ChatMessage),
      ).then(
        () => settle({ ok: false, error: null }),
        (err: unknown) => settle({ ok: false, error: err }),
      );
    } catch (err) {
      settle({ ok: false, error: err });
    }
  });
  if (!accepted.ok) {
    if (accepted.error) {
      const why = accepted.error instanceof Error ? accepted.error.message : String(accepted.error);
      return fail(500, 'dispatch_failed', `The message could not be sent: ${why}`);
    }
    return fail(
      409,
      'not_accepted',
      'The session did not accept the message (queue full, machine offline, or the project refused the turn).',
    );
  }
  return {
    status: 200,
    body: { ok: true, sessionId: target.id, channelId: resolved.channel.id },
  };
}

// Turn ends of relayed sessions

/**
 * Whether the session's interaction is still going. A turn's `done` is not
 * the end: after the CLI exits, its exit handler runs the ReAct actions and
 * the turn tail (auto-commit, rebase) and may spawn the next CLI of the same
 * interaction, with no process registered in between. This is the same test
 * the desktop runner uses (`isLocalSessionBusy`): a process or active task, a
 * queued message, the turn tail, or the interaction tracker
 * (`agentActivity`: CLI, exit handler, scheduled continuation, then a grace).
 * Settling a relayed session and waking a hub channel both wait on it.
 */
function sessionBusy(sessionId: string): boolean {
  if (!deps) return false;
  const task = deps.stmts.getActiveTask.get(sessionId) as ActiveTaskRow | undefined;
  if (isSessionChatBusy(sessionId, deps.activeProcesses, task)) return true;
  const queued = deps.stmts.countQueuedMessages.get(sessionId) as { n?: number } | undefined;
  if ((queued?.n ?? 0) > 0) return true;
  if ((deps.turnTailPending ?? isTurnTailPending)(sessionId)) return true;
  return (deps.interactionActive ?? ((id: string) => agentActivity.isActive(id)))(sessionId);
}

/**
 * Every message of the session after the reported cursor, in rowid order,
 * with content reduced to a has-text marker (full text is loaded only for the
 * replies picked). No window: however much a queued follow-up wrote before the
 * session went idle, every turn since the cursor is read. Null when the cursor
 * names a message that no longer exists.
 */
function messagesSinceCursor(sessionId: string, cursorId: string | null): MessageRow[] | null {
  const db = getDb();
  let afterRowid = 0;
  if (cursorId) {
    const row = db
      .prepare('SELECT rowid AS r FROM messages WHERE id = ? AND session_id = ?')
      .get(cursorId, sessionId) as { r: number } | undefined;
    if (!row) return null;
    afterRowid = row.r;
  }
  return db
    .prepare(
      `SELECT id, role, CASE WHEN length(trim(content)) > 0 THEN 'x' ELSE '' END AS content
         FROM messages WHERE session_id = ? AND rowid > ? ORDER BY rowid`,
    )
    .all(sessionId, afterRowid) as MessageRow[];
}

/** Turn-final replies since the cursor, with their full text, oldest first. */
function repliesSinceCursor(sessionId: string, cursorId: string | null): MessageRow[] {
  const since = messagesSinceCursor(sessionId, cursorId);
  let picked: MessageRow[];
  if (since) {
    picked = unreportedTurnReplies(since, null);
  } else {
    // The reported message was deleted, so there is no safe place to resume:
    // report only the newest turn instead of replaying the whole session.
    const all = messagesSinceCursor(sessionId, null) ?? [];
    picked = unreportedTurnReplies(all, null).slice(-1);
  }
  const full = getDb().prepare('SELECT * FROM messages WHERE id = ?');
  return picked
    .map((m) => full.get(m.id) as MessageRow | undefined)
    .filter((m): m is MessageRow => !!m && !!m.content?.trim());
}

/**
 * The final reply of each turn after `lastReportedId`, oldest first.
 * `messages` is in rowid order with the session idle, so every queued
 * follow-up has been promoted to its place after the turn before it. A turn's
 * final reply is its last assistant message: the one followed by a user
 * message, or the newest. ReAct continuations add assistant messages with no
 * user row between them, so only the last of those counts.
 */
export function unreportedTurnReplies(
  messages: readonly MessageRow[],
  lastReportedId: string | null,
): MessageRow[] {
  let start = 0;
  if (lastReportedId) {
    const at = messages.findIndex((m) => m.id === lastReportedId);
    if (at >= 0) start = at + 1;
  }
  const out: MessageRow[] = [];
  let pending: MessageRow | null = null;
  for (const m of messages.slice(start)) {
    if (m.role === 'assistant') {
      pending = m.content?.trim() ? m : pending;
    } else if (m.role === 'user') {
      if (pending) out.push(pending);
      pending = null;
    }
  }
  if (pending) out.push(pending);
  return out;
}

function needsInputOf(sessionId: string): NeedsInputKind | null {
  if (deps?.needsInput) return deps.needsInput(sessionId);
  try {
    return computeSessionNeedsInput(deps!.stmts as Stmts, sessionId);
  } catch {
    return null;
  }
}

function scheduleSettle(sessionId: string, delayMs?: number): void {
  const existing = settleTimers.get(sessionId);
  if (existing) clearTimeout(existing);
  const t = setTimeout(
    () => settleRelayedSession(sessionId),
    delayMs ?? deps?.settleMs ?? DEFAULT_SETTLE_MS,
  );
  t.unref?.();
  settleTimers.set(sessionId, t);
}

/** Queue what a relayed session's finished turn left for its channel. */
export function settleRelayedSession(sessionId: string): void {
  settleTimers.delete(sessionId);
  if (!deps) return;
  const relay = getHubRelaySession(sessionId);
  if (!relay) return;
  // Still working (ReAct step, queued follow-up): a later turn end decides.
  if (sessionBusy(sessionId)) {
    scheduleSettle(sessionId);
    return;
  }
  let queued = false;
  // Every turn that ended since the last report, oldest first. A follow-up
  // queued while turn A ran keeps the session busy, so the settle that finally
  // runs also sees A's answer, not just the newest one.
  const replies = repliesSinceCursor(sessionId, relay.last_reported_message_id);
  // The error seen on the broadcast, kept on the row so a restart keeps it.
  // Failing that, the session's own record of a failed last turn, read only
  // with a new reply so an old failure is not reported again.
  const session = deps.stmts.getSession.get(sessionId) as
    | (SessionRow & { last_turn_error?: string | null })
    | undefined;
  const error =
    relay.pending_error ?? (replies.length > 0 ? (session?.last_turn_error ?? null) : null);
  if (relay.pending_error) {
    getDb()
      .prepare('UPDATE hub_relay_sessions SET pending_error = NULL WHERE session_id = ?')
      .run(sessionId);
  }
  for (const reply of replies) {
    enqueueReport(relay.channel_id, sessionId, 'reply', truncateRelayReply(reply.content));
    queued = true;
  }
  if (replies.length > 0) {
    getDb()
      .prepare('UPDATE hub_relay_sessions SET last_reported_message_id = ? WHERE session_id = ?')
      .run(replies[replies.length - 1].id, sessionId);
  }
  if (error) {
    enqueueReport(relay.channel_id, sessionId, 'error', error.slice(0, 500));
    queued = true;
  }
  const needsInput = needsInputOf(sessionId);
  if (noteNeedsInput(relay, needsInput)) queued = true;
  if (queued) scheduleFlush(relay.channel_id, deps.batchMs ?? HUB_RELAY_BATCH_MS);
  // A background run is done once its turn settles with nothing asked of the
  // person. One waiting on them stays open until the turn they unblock ends.
  if (relay.mode === HUB_RELAY_BACKGROUND_MODE && !needsInput) closeBackgroundRun(sessionId);
}

/**
 * A background run whose turn was rejected (it never started, or broke
 * outside the stream):
 * close it, and with `report` tell its channel why. One that already closed
 * (its turn settled and was reported) is left alone.
 */
export function failBackgroundRun(
  sessionId: string,
  message: string,
  opts: { report: boolean },
): void {
  const relay = getHubRelaySession(sessionId);
  if (!relay || relay.mode !== HUB_RELAY_BACKGROUND_MODE) return;
  const session = getDb().prepare('SELECT deleted_at FROM sessions WHERE id = ?').get(sessionId) as
    | { deleted_at: string | null }
    | undefined;
  if (!session || session.deleted_at) return;
  const pending = settleTimers.get(sessionId);
  if (pending) clearTimeout(pending);
  settleTimers.delete(sessionId);
  if (opts.report) {
    enqueueReport(
      relay.channel_id,
      sessionId,
      'error',
      `the background run failed: ${message}`.slice(0, 500),
    );
    scheduleFlush(relay.channel_id, deps?.batchMs ?? HUB_RELAY_BATCH_MS);
  }
  closeBackgroundRun(sessionId);
}

function closeBackgroundRun(sessionId: string): void {
  // The run takes no further turn. A cleanup that fails is logged and the run
  // still closes: nobody is there to retry it, and a chip left behind for good
  // would be worse than a browser the idle eviction reclaims.
  const release = deps?.releaseSessionResources;
  if (release) {
    void Promise.resolve()
      .then(() => release(sessionId))
      .catch((err: unknown) => {
        console.error(
          `[hub-relay] could not release resources of background run ${sessionId}:`,
          err instanceof Error ? err.message : String(err),
        );
      });
  }
  try {
    const closed = getDb()
      .prepare(
        "UPDATE sessions SET deleted_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND deleted_at IS NULL",
      )
      .run(sessionId);
    if (closed.changes > 0) deps?.broadcast?.({ type: 'session_deleted', sessionId });
  } catch (err) {
    console.error(
      `[hub-relay] could not close background run ${sessionId}:`,
      (err as Error).message,
    );
  }
}

/** Queue a needs-input report when the kind changed. True when one was queued. */
function noteNeedsInput(relay: HubRelaySessionRow, kind: NeedsInputKind | null): boolean {
  const current = getHubRelaySession(relay.session_id);
  const last = current?.last_needs_input ?? null;
  if (kind === last) return false;
  getDb()
    .prepare('UPDATE hub_relay_sessions SET last_needs_input = ? WHERE session_id = ?')
    .run(kind, relay.session_id);
  // A notice still waiting for its wake describes a request that is gone now.
  getDb()
    .prepare("DELETE FROM hub_relay_reports WHERE session_id = ? AND kind = 'needs_input'")
    .run(relay.session_id);
  if (!kind) return false;
  enqueueReport(relay.channel_id, relay.session_id, 'needs_input', kind);
  return true;
}

// Channel wakes

function wakeFor(channelId: string): ChannelWake {
  let wake = wakes.get(channelId);
  if (!wake) {
    wake = { timer: null, inFlight: false, waitingOn: null, failures: 0 };
    wakes.set(channelId, wake);
  }
  return wake;
}

/** Arm the flush, keeping an earlier deadline when one is already set. */
function scheduleFlush(channelId: string, delayMs: number): void {
  const wake = wakeFor(channelId);
  if (wake.timer !== null) {
    if (delayMs > 0) return;
    clearTimeout(wake.timer);
  }
  wake.timer = setTimeout(() => {
    wake.timer = null;
    flushHubRelayChannel(channelId);
  }, delayMs);
  wake.timer.unref?.();
}

const NEEDS_INPUT_TEXT: Record<NeedsInputKind, string> = {
  question: 'is waiting on an answer from the user (a question or a card to start)',
  credential: 'is waiting for the user to enter credentials',
  approval: 'is waiting for the user to approve an action',
  sign_in: 'is waiting for the user to sign in',
  review_disputed: 'needs the user to rule on a disputed review or QA result',
  review_not_converging:
    'needs the user to choose between shipping with follow-up cards and fixing further, because review kept failing on the same file',
  acceptance_cases: 'is waiting for the user to approve its acceptance cases before it builds',
};

export interface RelayWakeItem {
  sessionId: string;
  sessionName: string;
  agentLabel: string;
  replies: string[];
  needsInput: NeedsInputKind | null;
  error: string | null;
  /** A background run of the channel's own assistant, closed when it finished. */
  background?: boolean;
}

/** The wake turn the channel's assistant reads. */
export function composeHubRelayWake(items: RelayWakeItem[]): string {
  const lines = [
    HUB_RELAY_WAKE_HEADING,
    '',
    items.length === 1
      ? 'A session you started from this channel has news.'
      : `${items.length} sessions you started from this channel have news.`,
    'Tell the user in your own voice: a short answer for each, with its session link when one is given. Do not paste the whole reply, and do not tell them to open the session to get the answer. If a session needs them, say what it needs and give the link.',
    '',
  ];
  for (const item of items) {
    const link =
      formatHubChatRefToken(item.sessionName, 'session', item.sessionId) ?? item.sessionId;
    if (item.background && !item.needsInput) {
      // Closed already: there is nothing to open, so no link is offered.
      lines.push(
        `### ${item.sessionName} (your background run)`,
        '',
        'This ran in the background for you and has closed. Report its result as your own work, with no session link.',
      );
    } else {
      lines.push(`### ${item.sessionName} (${item.agentLabel})`, '', `Link: ${link}`);
      lines.push(`Session id: ${item.sessionId}`);
    }
    if (item.error) lines.push(`Status: the turn failed: ${item.error}`);
    if (item.needsInput) lines.push(`Status: ${NEEDS_INPUT_TEXT[item.needsInput]}.`);
    for (const reply of item.replies) {
      lines.push('', 'Final reply:', '', ...reply.split('\n').map((l) => `> ${l}`));
    }
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}

function agentLabel(session: SessionRow | undefined): string {
  if (!session) return 'project agent';
  try {
    const project = projectOfAgent(session.agent_id);
    const agent = project?.agents.find((a) => a.id === session.agent_id);
    if (project && agent) return `${agent.name}, ${project.name}`;
  } catch {
    /* fall through */
  }
  return session.agent_id;
}

function itemsFrom(rows: ReportRow[]): RelayWakeItem[] {
  const bySession = new Map<string, RelayWakeItem>();
  const allowed = new Map<string, boolean>();
  for (const row of rows) {
    if (!allowed.has(row.session_id))
      allowed.set(row.session_id, ownerMayReadRelayed(row.session_id));
    // Dropped, not delivered: the flush deletes these rows with the rest.
    if (!allowed.get(row.session_id)) continue;
    let item = bySession.get(row.session_id);
    if (!item) {
      const session = deps?.stmts.getSession.get(row.session_id) as SessionRow | undefined;
      item = {
        sessionId: row.session_id,
        sessionName: session?.name || 'Session',
        agentLabel: agentLabel(session),
        replies: [],
        needsInput: null,
        error: null,
        background: getHubRelaySession(row.session_id)?.mode === HUB_RELAY_BACKGROUND_MODE,
      };
      bySession.set(row.session_id, item);
    }
    if (row.kind === 'reply' && row.detail) item.replies.push(row.detail);
    // Only a request that is still open: one answered since it was queued is not news.
    if (row.kind === 'needs_input' && needsInputOf(row.session_id) === row.detail) {
      item.needsInput = row.detail as NeedsInputKind;
    }
    if (row.kind === 'error') item.error = row.detail;
  }
  return [...bySession.values()].filter(
    (item) => item.replies.length > 0 || item.needsInput !== null || item.error !== null,
  );
}

/**
 * Bytes one wake's reports may take. Some engines pass the turn on argv and
 * trim anything past `SAFE_ARG_STRLEN_BYTES` (100 KB) from the front, and the
 * turn also carries per-turn context, so a wake stays well under it.
 */
export const HUB_RELAY_WAKE_BUDGET_BYTES = 40_000;
/** Generous per-session overhead in a wake: heading, link, id, status lines. */
const WAKE_ITEM_OVERHEAD_BYTES = 600;
/** The fixed lead of every wake. */
const WAKE_LEAD_BYTES = 600;

function deleteReports(rows: readonly ReportRow[]): void {
  const del = getDb().prepare('DELETE FROM hub_relay_reports WHERE id = ?');
  getDb().transaction(() => {
    for (const row of rows) del.run(row.id);
  })();
}

/**
 * The oldest reports that fit one wake, at least one. The estimate counts
 * each report's text, the quote marker on each of its lines, and a fixed
 * overhead per session, so the composed wake stays under `budget`.
 */
export function takeWakeBatch(rows: readonly ReportRow[], budget: number): ReportRow[] {
  const out: ReportRow[] = [];
  const sessions = new Set<string>();
  let bytes = WAKE_LEAD_BYTES;
  for (const row of rows) {
    const detail = row.detail ?? '';
    let cost = Buffer.byteLength(detail, 'utf8') + 2 * (detail.split('\n').length + 4);
    if (!sessions.has(row.session_id)) cost += WAKE_ITEM_OVERHEAD_BYTES;
    if (out.length > 0 && bytes + cost > budget) break;
    out.push(row);
    sessions.add(row.session_id);
    bytes += cost;
  }
  return out;
}

/**
 * Send the channel's queued reports as one wake turn, or hold them until the
 * channel's own turn ends. Rows are deleted only after the turn is accepted.
 */
export function flushHubRelayChannel(channelId: string): void {
  if (!deps) return;
  const wake = wakeFor(channelId);
  if (wake.inFlight) return;
  const rows = listHubRelayReports(channelId);
  if (rows.length === 0) {
    wakes.delete(channelId);
    return;
  }
  const owner = getDb()
    .prepare('SELECT owner_user_id FROM hub_channels WHERE id = ?')
    .get(channelId) as { owner_user_id: string } | undefined;
  // An archived or removed channel hands its reports to Everything.
  const channel =
    getLiveHubChannel(channelId) ?? (owner ? getMainHubChannel(owner.owner_user_id) : null);
  const hubSession = channel
    ? (deps.stmts.getSession.get(channel.session_id) as SessionRow | undefined)
    : undefined;
  if (!channel || !hubSession || hubSession.deleted_at) {
    // No channel left to tell, Everything included: these can never be delivered.
    deleteReports(rows);
    wakes.delete(channelId);
    return;
  }
  if (sessionBusy(hubSession.id)) {
    wake.waitingOn = hubSession.id;
    scheduleFlush(channelId, BUSY_RECHECK_MS);
    return;
  }
  wake.waitingOn = null;
  // One wake carries only what fits its byte budget; the rest stays queued
  // for the next wake. Exactly the rows in this batch are acknowledged.
  const batch = takeWakeBatch(rows, deps.wakeBudgetBytes ?? HUB_RELAY_WAKE_BUDGET_BYTES);
  const items = itemsFrom(batch);
  if (items.length === 0) {
    // Only reports dropped as stale or no longer visible: nothing to send.
    deleteReports(batch);
    if (batch.length < rows.length) scheduleFlush(channelId, 0);
    else if (wake.timer === null) wakes.delete(channelId);
    return;
  }
  const content = composeHubRelayWake(items);
  wake.inFlight = true;
  const delivered = () => {
    wake.inFlight = false;
    wake.failures = 0;
    deleteReports(batch);
    // Reports left out of this batch, or queued while it was out, go next.
    // The flush waits for the wake turn this one started to end.
    if (listHubRelayReports(channelId).length > 0) {
      scheduleFlush(channelId, deps?.batchMs ?? HUB_RELAY_BATCH_MS);
    } else if (wake.timer === null) {
      wakes.delete(channelId);
    }
  };
  const refused = (err: unknown) => {
    wake.inFlight = false;
    wake.failures += 1;
    console.error(
      `[hub-relay] wake for channel ${channelId} not accepted (attempt ${wake.failures}):`,
      err instanceof Error ? err.message : (err ?? 'refused'),
    );
    if (wake.failures > MAX_RETRIES) {
      // Stay queued. The channel's next turn end tries again at once, and a
      // slow retry covers a channel that stays quiet.
      wake.failures = 0;
      wake.waitingOn = hubSession.id;
      scheduleFlush(channelId, deps?.exhaustedRetryMs ?? RETRY_MAX_MS);
      return;
    }
    const base = deps?.retryBaseMs ?? RETRY_BASE_MS;
    scheduleFlush(channelId, Math.min(base * 2 ** (wake.failures - 1), RETRY_MAX_MS));
  };
  let settled = false;
  const settle = (ok: boolean, err?: unknown) => {
    if (settled) return;
    settled = true;
    if (ok) delivered();
    else refused(err);
  };
  try {
    void Promise.resolve(
      deps.handleChat(null, {
        type: 'chat',
        agentId: hubSession.agent_id,
        sessionId: hubSession.id,
        content,
        _hubRelayWake: true,
        _onUserMessagePersisted: (ok: boolean) => settle(ok),
      } as unknown as ChatMessage),
    ).then(
      () => settle(false),
      (err: unknown) => settle(false, err),
    );
  } catch (err) {
    settle(false, err);
  }
}

/**
 * Broadcast tap. A relayed session's turn end arms its settle; a needs-input
 * change on it queues a notice; a hub session's turn end releases a wake
 * that was waiting for it.
 */
export function observeBroadcastForHubRelay(data: Record<string, unknown>): void {
  if (!deps) return;
  const type = data.type;
  const sessionId = typeof data.sessionId === 'string' ? data.sessionId : null;
  if (!sessionId) return;
  if (type === SESSION_NEEDS_INPUT_EVENT) {
    const relay = getHubRelaySession(sessionId);
    if (!relay) return;
    const kind = (data.needsInput ?? null) as NeedsInputKind | null;
    // Needs-input is session state and can change with no turn ending (a
    // live approval, a disputed review when Finalize finishes later), so every
    // change is reported. last_needs_input keeps the settle from repeating it,
    // and a notice that clears before delivery is dropped.
    if (noteNeedsInput(relay, kind)) {
      scheduleFlush(relay.channel_id, deps.batchMs ?? HUB_RELAY_BATCH_MS);
    }
    return;
  }
  if (type !== 'done' && type !== 'error' && type !== 'interrupted') return;
  for (const [channelId, wake] of wakes) {
    if (wake.waitingOn === sessionId) scheduleFlush(channelId, 0);
  }
  if (!getHubRelaySession(sessionId)) return;
  if (type === 'error' && typeof data.error === 'string') {
    getDb()
      .prepare('UPDATE hub_relay_sessions SET pending_error = ? WHERE session_id = ?')
      .run(data.error.slice(0, 2000), sessionId);
  }
  scheduleSettle(sessionId);
}

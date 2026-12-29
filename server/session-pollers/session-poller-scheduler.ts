/**
 * Drives session pollers: on each tick, wake sessions whose poller is due and
 * close pollers whose window has ended.
 *
 * Runs dispatch through the same `handleChat(null, …)` seam as background
 * shell wakes and queue drains. A due run waits while the session is mid-turn,
 * finalizing, or waiting on the user, then fires on the first tick after; the
 * store schedules the following run on the original cadence so a long defer
 * does not cause back-to-back catch-up runs.
 *
 * On a desktop-run session the turn policy is asked before dispatch. A run
 * the machine cannot take (offline, automated turns switched off, or not the
 * owner's poller) is skipped and recorded, never held for later: a check-in
 * delivered hours late reports on a moment that has passed.
 */
import type { DesktopTurnDecision, DesktopTurnSource } from '../desktop-runner/turn-policy.js';
import {
  expectedPollerRuns,
  formatPollerMinutes,
  isPollerReminderRun,
  POLLER_BLOCKED_RUNS_BEFORE_PAUSE,
  POLLER_BLOCKED_TAG,
  type SessionPoller,
} from '../../shared/utils/sessionPoller.js';
import {
  isAwaitingUserReply,
  type MessageWithMetadataLike,
  type UserInputKind,
} from '../../shared/utils/userInputRequest.js';
import { hubJobInterval } from '../hub-jobs.js';
import type { SessionPollerStore } from './session-poller-store.js';

export const SESSION_POLLER_TICK_MS = 30_000;
export const SESSION_POLLER_UPDATED_EVENT = 'session_poller_updated';
export const SESSION_POLLER_NOTIFY_EVENT = 'session_poller_notify';
/**
 * How long a run's outcome is waited for after dispatch. A turn chain still
 * going after this is left unread: the run counts as neither blocked nor
 * successful, and the poller may run again.
 */
export const POLLER_OUTCOME_WAIT_MAX_MS = 60 * 60_000;

const PREVIEW_MAX = 200;

/**
 * Pending user-input kinds that do not defer a poller run. A run that posts a
 * forward card (a common poller task: "file a card and give me a forward")
 * would otherwise stop every later run until the user typed something.
 */
export const POLLER_NON_BLOCKING_INPUT_KINDS: readonly UserInputKind[] = ['forward'];

/**
 * Whether a session's pending user-input request should defer a poller run.
 *
 * A reply that reported the poller blocked never defers: any card it showed
 * asks about that blocker, which the blocked count, the pause and Resume
 * already handle. Deferring on it would leave a resumed poller waiting for an
 * answer nobody owes, so its checks would never restart.
 */
export function isPollerBlockedByUserInput(
  messages: ReadonlyArray<MessageWithMetadataLike> | null | undefined,
): boolean {
  if (Array.isArray(messages) && latestReplyReportedBlocked(messages)) return false;
  return isAwaitingUserReply(messages, { ignoreKinds: POLLER_NON_BLOCKING_INPUT_KINDS });
}

/** Whether the newest assistant reply since the last user message carries `pollerBlocked`. */
function latestReplyReportedBlocked(messages: ReadonlyArray<MessageWithMetadataLike>): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === 'user') return false;
    if (m?.role !== 'assistant') continue;
    if (!m.metadata) return false;
    try {
      const meta = JSON.parse(m.metadata) as { pollerBlocked?: unknown };
      return Boolean(meta?.pollerBlocked);
    } catch {
      return false;
    }
  }
  return false;
}

export interface PollerSessionLike {
  id: string;
  agent_id: string;
  name?: string | null;
  owner_user_id?: string | null;
  deleted_at?: string | null;
}

export interface PollerChatMessage {
  type: 'chat';
  agentId: string;
  sessionId: string;
  content: string;
  _sessionPollerRun: true;
  /** The poller and who started it, so a desktop-run session can check it is its owner. */
  _desktopTurnSource: DesktopTurnSource;
  /**
   * Called by chat when the session's machine dropped after the policy check,
   * so the turn was not sent. The run is then recorded as skipped.
   */
  _onDesktopSkip?: (skip: PollerSkip) => void;
}

/** Why a poller run did not go to the session's machine. */
export interface PollerSkip {
  code: string;
  reason: string;
  machine: string;
}

/**
 * The skip a policy decision means for a poller run, or null when it may run.
 * Used by the scheduler before dispatch and by chat when the policy answers
 * differently by the time the turn arrives, so both record the same reason.
 */
export function pollerSkipFromDecision(
  decision: DesktopTurnDecision,
  machine: string,
): PollerSkip | null {
  if (decision.action === 'allow') return null;
  // Only typed messages are queued; a poller turn never gets that answer.
  if (decision.action === 'hold' || decision.action === 'queue') {
    return { code: 'offline', reason: `${machine} is offline.`, machine };
  }
  if (decision.code === 'automation_off') {
    return {
      code: decision.code,
      reason: `automated turns are turned off in the desktop app on ${machine}.`,
      machine,
    };
  }
  if (decision.code === 'local_sessions_off') {
    return {
      code: decision.code,
      reason: `local sessions for this Hub are turned off in the desktop app on ${machine}.`,
      machine,
    };
  }
  return { code: decision.code, reason: decision.message, machine };
}

/** The policy's answer for a poller turn on a desktop-run session. */
export interface PollerDesktopCheck {
  decision: DesktopTurnDecision;
  /** The machine's display name, for skip reasons. */
  machine: string;
}

export interface SessionPollerSchedulerDeps {
  store: SessionPollerStore;
  getSession: (sessionId: string) => PollerSessionLike | undefined;
  resolveProjectId?: (session: PollerSessionLike) => string | null;
  isSessionBusy: (sessionId: string) => boolean;
  isSessionFinalizing?: (sessionId: string) => boolean;
  isSessionAwaitingUserInput?: (sessionId: string) => boolean;
  /**
   * Whether the session's interaction is still going: a CLI running, its exit
   * handler, or a ReAct continuation or retry not yet spawned. `dispatchChat`
   * resolves once the turn is under way, so a run's reply is read only after
   * this and `isSessionBusy` are both false.
   */
  isTurnChainActive?: (sessionId: string) => boolean;
  dispatchChat: (msg: PollerChatMessage) => Promise<unknown> | unknown;
  /**
   * Ask the desktop turn policy whether this run may go to the session's
   * machine. Null for sessions the Hub runs.
   */
  desktopTurnCheck?: (
    session: PollerSessionLike,
    source: DesktopTurnSource,
  ) => PollerDesktopCheck | null;
  /**
   * Text of the run's reply (see {@link pollerRunReply}), for the per-run
   * notification. `afterMessageId` is the newest message before dispatch.
   */
  getLatestAssistantText?: (sessionId: string, afterMessageId: string | null) => string | null;
  /**
   * Why the run that just finished could not do its task, read from the
   * `agenthub:poller-blocked` block its reply carried (recorded on the
   * message metadata), or null for a normal run.
   */
  getRunBlockedReason?: (sessionId: string, afterMessageId: string | null) => string | null;
  /**
   * Id of the session's newest message, read just before a run is
   * dispatched. The run's own prompt is the first user message after it, so
   * its outcome is read from that turn even if the conversation moved on.
   */
  getLatestMessageId?: (sessionId: string) => string | null;
  broadcast: (data: Record<string, unknown>) => void;
  persistSystemMessage?: (
    sessionId: string,
    content: string,
    meta: Record<string, unknown>,
  ) => void;
  now?: () => Date;
  logger?: { log: (m: string) => void; warn: (m: string) => void };
}

export function buildPollerRunPrompt(poller: SessionPoller, now: Date): string {
  const run = poller.runCount + 1;
  const every = formatPollerMinutes(poller.intervalMinutes);
  const total = expectedPollerRuns(poller.intervalMinutes, poller.durationMinutes);
  let header: string;
  if (total === null || !poller.endsAt) {
    header = `Scheduled poller check-in (run ${run}, every ${every}, runs until the user stops it).`;
  } else {
    const leftMin = Math.max(0, Math.round((Date.parse(poller.endsAt) - now.getTime()) / 60_000));
    header = `Scheduled poller check-in (run ${run} of about ${total}, every ${every}, ${
      leftMin > 0 ? `${formatPollerMinutes(leftMin)} left` : 'final window'
    }).`;
  }
  return [
    header,
    '',
    `Task: ${poller.task}`,
    '',
    'Do the check now and reply with a short report: what you found, and what changed since the previous run. This repeats automatically, so do not start another poller or set up your own schedule.',
    '',
    `If the check cannot be done until the user fixes something (a revoked connection, missing access, a resource that is gone), say why in one line and end your reply with <${POLLER_BLOCKED_TAG}>{"reason":"<that line>"}</${POLLER_BLOCKED_TAG}> as a naked tag, not in a code fence. After ${POLLER_BLOCKED_RUNS_BEFORE_PAUSE} such runs in a row the poller pauses and asks the user to resume it. Do not emit it for a check that ran and found nothing.`,
  ].join('\n');
}

/** Plain one-line preview of an assistant reply for a notification body. */
export function pollerReplyPreview(text: string | null | undefined): string | null {
  if (!text) return null;
  const plain = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/<agenthub:[a-z-]+>[\s\S]*?<\/agenthub:[a-z-]+>/g, ' ')
    .replace(/[#*_`>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!plain) return null;
  return plain.length > PREVIEW_MAX ? `${plain.slice(0, PREVIEW_MAX - 3)}...` : plain;
}

/** Message fields {@link pollerBlockedReasonFromMessages} reads. */
export interface PollerRunMessageLike {
  id?: string;
  role: string;
  content?: string | null;
  metadata?: string | null;
}

/**
 * A poller run's reply, or null when it has none.
 *
 * The run's prompt is the first user message after `afterMessageId` (the
 * newest message when the run was dispatched; null means from the start).
 * Its reply is the last assistant message before the next user message, so
 * a hop that said blocked and a later hop that got the check done reads as
 * the later hop, a run with no reply is never read through an older one, and
 * a turn the user started afterwards is not taken for the run's reply.
 */
export function pollerRunReply<T extends PollerRunMessageLike>(
  messages: ReadonlyArray<T>,
  afterMessageId: string | null = null,
): T | null {
  let i = 0;
  if (afterMessageId !== null) {
    const at = messages.findIndex((m) => m.id === afterMessageId);
    if (at === -1) return null;
    i = at + 1;
  }
  while (i < messages.length && messages[i].role !== 'user') i++;
  if (i >= messages.length) return null;
  let reply: T | null = null;
  for (i += 1; i < messages.length && messages[i].role !== 'user'; i++) {
    if (messages[i].role === 'assistant') reply = messages[i];
  }
  return reply;
}

/** The blocked reason chat recorded on a poller run's reply, or null. */
export function pollerBlockedReasonFromMessages(
  messages: ReadonlyArray<PollerRunMessageLike>,
  afterMessageId: string | null = null,
): string | null {
  const reply = pollerRunReply(messages, afterMessageId);
  if (!reply?.metadata) return null;
  try {
    const meta = JSON.parse(reply.metadata) as { pollerBlocked?: { reason?: unknown } };
    const reason = meta?.pollerBlocked?.reason;
    return typeof reason === 'string' && reason.trim() ? reason.trim() : null;
  } catch {
    return null;
  }
}

export class SessionPollerScheduler {
  private readonly deps: SessionPollerSchedulerDeps;
  private readonly now: () => Date;
  private readonly logger: NonNullable<SessionPollerSchedulerDeps['logger']>;
  private readonly inFlight = new Set<string>();
  /** Dispatched runs whose reply has not been read yet, by poller id. */
  private readonly awaitingOutcome = new Map<
    string,
    {
      poller: SessionPoller;
      session: PollerSessionLike;
      since: number;
      afterMessageId: string | null;
    }
  >();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: SessionPollerSchedulerDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date());
    this.logger = deps.logger ?? {
      log: (m) => console.log(m),
      warn: (m) => console.warn(m),
    };
  }

  start(intervalMs: number = SESSION_POLLER_TICK_MS): void {
    if (this.timer) return;
    this.timer = hubJobInterval('session-pollers', () => this.tick(), intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Test seam and route hook: whether a run for this poller is mid-turn. */
  isRunning(pollerId: string): boolean {
    return this.inFlight.has(pollerId);
  }

  tick(): void {
    this.settleOutcomes();
    let pollers: SessionPoller[];
    try {
      pollers = this.deps.store.listActive();
    } catch (err) {
      this.logger.warn(`[pollers] list failed: ${errMessage(err)}`);
      return;
    }
    // One run per session per tick: two pollers due together would otherwise
    // both see the session idle and start overlapping turns. Pollers sharing
    // a session take turns (see byFairness) so none of them starves.
    const claimedSessions = new Set<string>();
    for (const poller of byFairness(pollers)) {
      try {
        this.tickOne(poller, claimedSessions);
      } catch (err) {
        this.logger.warn(`[pollers] tick failed poller=${poller.id}: ${errMessage(err)}`);
      }
    }
  }

  private tickOne(poller: SessionPoller, claimedSessions: Set<string>): void {
    const now = this.now();
    const session = this.deps.getSession(poller.sessionId);
    if (!session || session.deleted_at) {
      const cancelled = this.deps.store.finish(poller.id, 'cancelled', now);
      if (cancelled) this.emitUpdate(cancelled);
      return;
    }
    if (this.inFlight.has(poller.id)) return;

    const endsAtMs = poller.endsAt ? Date.parse(poller.endsAt) : Number.POSITIVE_INFINITY;
    const nextRunMs = poller.nextRunAt ? Date.parse(poller.nextRunAt) : Number.NaN;
    // A run deferred (or missed while the Hub was down) past the end of the
    // window is dropped, not replayed.
    if (now.getTime() >= endsAtMs) {
      this.complete(poller, session, now);
      return;
    }
    const runDue = Number.isFinite(nextRunMs) && nextRunMs <= now.getTime();
    if (!runDue || claimedSessions.has(session.id)) return;
    if (
      this.deps.isSessionBusy(session.id) ||
      this.probe(this.deps.isSessionFinalizing, session.id, true) ||
      this.probe(this.deps.isSessionAwaitingUserInput, session.id, false)
    ) {
      return;
    }
    claimedSessions.add(session.id);
    const source = this.sourceOf(poller);
    const skip = this.desktopSkip(session, source);
    if (skip) {
      this.skip(poller, session, now, skip);
      return;
    }
    this.run(poller, session, now, source);
  }

  private sourceOf(poller: SessionPoller): DesktopTurnSource {
    return {
      kind: 'poller',
      actingForUserId: this.deps.store.createdBy(poller.id),
      ref: poller.id,
    };
  }

  /** Why the session's machine cannot take this run now, or null when it can (or there is none). */
  private desktopSkip(session: PollerSessionLike, source: DesktopTurnSource): PollerSkip | null {
    if (!this.deps.desktopTurnCheck) return null;
    let check: PollerDesktopCheck | null;
    try {
      check = this.deps.desktopTurnCheck(session, source);
    } catch (err) {
      this.logger.warn(`[pollers] desktop check failed session=${session.id}: ${errMessage(err)}`);
      return null;
    }
    if (!check) return null;
    return pollerSkipFromDecision(check.decision, check.machine);
  }

  private skip(
    poller: SessionPoller,
    session: PollerSessionLike,
    now: Date,
    skip: PollerSkip,
  ): void {
    const recorded = this.deps.store.recordSkip(poller.id, skip.reason, skip.code, now);
    if (recorded) this.announceSkip(recorded.poller, recorded.newReason, session, skip);
  }

  private announceSkip(
    updated: SessionPoller,
    newReason: boolean,
    session: PollerSessionLike,
    skip: PollerSkip,
  ): void {
    this.emitUpdate(updated);
    this.logger.log(
      `[pollers] skipped session=${session.id} poller=${updated.id} run=${updated.runCount} code=${skip.code}`,
    );
    const task = truncate(updated.task, 80);
    // One session note per streak of the same reason, not one per interval.
    if (newReason) {
      const resume =
        skip.code === 'offline'
          ? ' Runs that fall due while it is offline are skipped; the next run after it reconnects goes ahead.'
          : '';
      try {
        this.deps.persistSystemMessage?.(
          session.id,
          `Poller run ${updated.runCount} skipped: ${skip.reason}${resume}`,
          { kind: 'session_poller_skipped', pollerId: updated.id, code: skip.code },
        );
      } catch (err) {
        this.logger.warn(`[pollers] system message failed: ${errMessage(err)}`);
      }
    }
    if (skip.code === 'automation_off') {
      // The switch stays off until the owner flips it: say so once.
      if (newReason) {
        this.notify(
          updated,
          session,
          'skipped',
          `Poller paused: ${task}`,
          `Automated turns are off in the desktop app on ${skip.machine}. Turn them back on there to resume this poller.`,
        );
      }
    } else if (updated.notifyEachRun) {
      this.notify(
        updated,
        session,
        'skipped',
        `Poller run ${updated.runCount} skipped: ${task}`,
        `Skipped: ${skip.reason}`,
      );
    }
    if (isPollerReminderRun(updated)) this.notifyReminder(updated, session);
  }

  private run(
    poller: SessionPoller,
    session: PollerSessionLike,
    now: Date,
    source: DesktopTurnSource,
  ): void {
    const content = buildPollerRunPrompt(poller, now);
    const updated = this.deps.store.recordRun(poller.id, now);
    if (!updated) return;
    let afterMessageId: string | null = null;
    try {
      afterMessageId = this.deps.getLatestMessageId?.(session.id) ?? null;
    } catch {
      afterMessageId = null;
    }
    this.inFlight.add(poller.id);
    this.emitUpdate(updated);
    this.logger.log(
      `[pollers] run session=${session.id} poller=${poller.id} run=${updated.runCount}`,
    );
    // An unbounded poller never finishes on its own, so nudge the owner now
    // and then that it is still spending turns. Independent of notifyEachRun.
    if (isPollerReminderRun(updated)) this.notifyReminder(updated, session);
    let skipped: PollerSkip | null = null;
    const settle = (ok: boolean): void => {
      if (skipped || !ok) this.inFlight.delete(poller.id);
      if (skipped) {
        const marked = this.deps.store.markRunSkipped(
          poller.id,
          skipped.reason,
          skipped.code,
          this.now(),
        );
        if (marked) this.announceSkip(marked.poller, marked.newReason, session, skipped);
      } else if (ok) {
        this.deps.store.clearSkipNotice(poller.id);
        // The poller stays in flight until its reply is read, so it can't
        // start another run over a chain that is still going.
        this.awaitingOutcome.set(poller.id, {
          poller: updated,
          session,
          since: this.now().getTime(),
          afterMessageId,
        });
        this.settleOutcomes();
      }
      // A run whose reply is still pending completes once it is read, so a
      // last blocked run can still pause the poller.
      if (!this.awaitingOutcome.has(poller.id)) this.completeIfEnded(poller.id, session);
    };
    try {
      Promise.resolve(
        this.deps.dispatchChat({
          type: 'chat',
          agentId: session.agent_id,
          sessionId: session.id,
          content,
          _sessionPollerRun: true,
          _desktopTurnSource: source,
          _onDesktopSkip: (skip) => {
            skipped = skip;
          },
        }),
      ).then(
        () => settle(true),
        (err: unknown) => {
          this.logger.warn(`[pollers] run failed poller=${poller.id}: ${errMessage(err)}`);
          settle(false);
        },
      );
    } catch (err) {
      this.logger.warn(`[pollers] run threw poller=${poller.id}: ${errMessage(err)}`);
      settle(false);
    }
  }

  /**
   * Read the reply of each dispatched run whose turn chain has ended, then
   * send its per-run notification and count it as blocked or not.
   */
  private settleOutcomes(): void {
    for (const [pollerId, entry] of [...this.awaitingOutcome]) {
      const { poller, session } = entry;
      const waited = this.now().getTime() - entry.since;
      const going =
        this.probe(this.deps.isSessionBusy, session.id, true) ||
        this.probe(this.deps.isTurnChainActive, session.id, true);
      if (going && waited < POLLER_OUTCOME_WAIT_MAX_MS) continue;
      this.awaitingOutcome.delete(pollerId);
      this.inFlight.delete(pollerId);
      if (going) {
        this.logger.warn(
          `[pollers] outcome not read poller=${pollerId} session=${session.id}: turn still running after ${Math.round(waited / 60_000)} min`,
        );
      } else {
        try {
          if (poller.notifyEachRun) this.notifyRun(poller, session, entry.afterMessageId);
          this.recordOutcome(poller, session, entry.afterMessageId);
        } catch (err) {
          this.logger.warn(`[pollers] outcome failed poller=${pollerId}: ${errMessage(err)}`);
        }
      }
      this.completeIfEnded(pollerId, session);
    }
  }

  /** Close an active poller whose window has ended, instead of waiting a tick. */
  private completeIfEnded(pollerId: string, session: PollerSessionLike): void {
    const current = this.deps.store.get(pollerId);
    if (
      current?.status === 'active' &&
      current.endsAt &&
      this.now().getTime() >= Date.parse(current.endsAt)
    ) {
      this.complete(current, session, this.now());
    }
  }

  /**
   * Count a blocked run, or end a blocked streak on a normal one. Enough
   * blocked runs in a row pause the poller: each further run would spend a
   * turn on a check that can't succeed until the user acts.
   */
  private recordOutcome(
    poller: SessionPoller,
    session: PollerSessionLike,
    afterMessageId: string | null,
  ): void {
    let reason: string | null = null;
    try {
      reason = this.deps.getRunBlockedReason?.(session.id, afterMessageId) ?? null;
    } catch (err) {
      this.logger.warn(`[pollers] outcome read failed poller=${poller.id}: ${errMessage(err)}`);
      return;
    }
    if (!reason) {
      this.deps.store.clearBlocked(poller.id);
      return;
    }
    const blocked = this.deps.store.recordBlocked(poller.id, reason);
    if (!blocked) return;
    const streak = blocked.blockedRuns ?? 0;
    this.logger.log(
      `[pollers] blocked session=${session.id} poller=${poller.id} run=${blocked.runCount} streak=${streak}`,
    );
    if (streak < POLLER_BLOCKED_RUNS_BEFORE_PAUSE) {
      this.emitUpdate(blocked);
      return;
    }
    const paused = this.deps.store.pause(poller.id, reason, this.now());
    if (!paused) return;
    this.emitUpdate(paused);
    const runs = `${streak} run${streak === 1 ? '' : 's'} in a row`;
    try {
      this.deps.persistSystemMessage?.(
        session.id,
        `Poller paused after ${runs} could not do the check: ${reason} Fix that, then press Resume on the poller banner.`,
        { kind: 'session_poller_paused', pollerId: paused.id, reason },
      );
    } catch (err) {
      this.logger.warn(`[pollers] system message failed: ${errMessage(err)}`);
    }
    this.notify(
      paused,
      session,
      'paused',
      `Poller paused: ${truncate(paused.task, 80)}`,
      `${reason} Paused after ${runs} could not run. Fix that, then press Resume on the poller banner.`,
    );
  }

  private complete(poller: SessionPoller, session: PollerSessionLike, now: Date): void {
    const done = this.deps.store.finish(poller.id, 'completed', now);
    if (!done) return;
    this.emitUpdate(done);
    const runs = `${done.runCount} run${done.runCount === 1 ? '' : 's'}`;
    try {
      this.deps.persistSystemMessage?.(session.id, `Poller finished after ${runs}: ${done.task}`, {
        kind: 'session_poller_completed',
        pollerId: done.id,
      });
    } catch (err) {
      this.logger.warn(`[pollers] system message failed: ${errMessage(err)}`);
    }
    if (done.notifyOnComplete) {
      this.notify(done, session, 'complete', `Poller finished: ${truncate(done.task, 80)}`, runs);
    }
  }

  private notifyRun(
    poller: SessionPoller,
    session: PollerSessionLike,
    afterMessageId: string | null,
  ): void {
    let preview: string | null = null;
    try {
      preview = pollerReplyPreview(this.deps.getLatestAssistantText?.(session.id, afterMessageId));
    } catch {
      preview = null;
    }
    this.notify(
      poller,
      session,
      'run',
      `Poller run ${poller.runCount}: ${truncate(poller.task, 80)}`,
      preview ?? 'Check finished',
    );
  }

  private notifyReminder(poller: SessionPoller, session: PollerSessionLike): void {
    this.notify(
      poller,
      session,
      'reminder',
      `Poller still running: ${truncate(poller.task, 80)}`,
      `${poller.runCount} runs so far, every ${formatPollerMinutes(
        poller.intervalMinutes,
      )}, with no end time. Open the session and press Cancel on the poller banner to stop it.`,
    );
  }

  private notify(
    poller: SessionPoller,
    session: PollerSessionLike,
    kind: 'run' | 'skipped' | 'complete' | 'reminder' | 'paused',
    title: string,
    body: string,
  ): void {
    let projectId: string | null = null;
    try {
      projectId = this.deps.resolveProjectId?.(session) ?? null;
    } catch {
      projectId = null;
    }
    this.safeBroadcast({
      type: SESSION_POLLER_NOTIFY_EVENT,
      kind,
      sessionId: session.id,
      agentId: session.agent_id,
      projectId,
      ownerUserId: session.owner_user_id ?? null,
      pollerId: poller.id,
      runCount: poller.runCount,
      title,
      body,
    });
  }

  private emitUpdate(poller: SessionPoller): void {
    this.safeBroadcast({ type: SESSION_POLLER_UPDATED_EVENT, sessionId: poller.sessionId, poller });
  }

  private safeBroadcast(data: Record<string, unknown>): void {
    try {
      this.deps.broadcast(data);
    } catch (err) {
      this.logger.warn(`[pollers] broadcast failed: ${errMessage(err)}`);
    }
  }

  private probe(
    fn: ((sessionId: string) => boolean) | undefined,
    sessionId: string,
    onError: boolean,
  ): boolean {
    if (!fn) return false;
    try {
      return fn(sessionId);
    } catch {
      return onError;
    }
  }
}

/**
 * Order for claiming a session's single run slot: the poller that has gone
 * longest without running first (never-run pollers before all others), then
 * the earliest due. Ordering by due time alone is not enough: a punctual
 * poller keeps the earliest slot on its cadence, while late ones skip ahead
 * past missed slots, so it would keep winning.
 */
export function byFairness(pollers: SessionPoller[]): SessionPoller[] {
  const ms = (iso: string | null, missing: number) => {
    const n = iso ? Date.parse(iso) : Number.NaN;
    return Number.isFinite(n) ? n : missing;
  };
  return [...pollers].sort(
    (a, b) =>
      ms(a.lastRunAt, Number.NEGATIVE_INFINITY) - ms(b.lastRunAt, Number.NEGATIVE_INFINITY) ||
      ms(a.nextRunAt, Number.POSITIVE_INFINITY) - ms(b.nextRunAt, Number.POSITIVE_INFINITY) ||
      a.startedAt.localeCompare(b.startedAt),
  );
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

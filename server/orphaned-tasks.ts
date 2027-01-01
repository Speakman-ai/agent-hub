import { existsSync } from 'fs';
import { desktopRunnerTarget, machineLabel } from './desktop-runner/session-runner.js';
import { v4 as uuidv4 } from 'uuid';
import { MAX_RESUME_ATTEMPTS, shouldGiveUpAutoResume } from './resume-attempts.js';
import {
  buildRestartResumeNotice,
  buildRestartResumePrompt,
  buildResumeFailedNotice,
  finalizeNextStep,
  type KilledBackgroundShell,
} from './restart-resume-notice.js';
import { clearBootResumePending, markBootResumePending } from './boot-resume-pending.js';
import {
  resolveSessionFinalizeAutomation,
  shouldAutoStartFinalize,
} from './finalize/automation.js';
import { listInterruptedFinalizeRuns } from './finalize/boot-recovery.js';
import type { InterruptedFinalizeRun } from './finalize/boot-retrigger.js';
import type { TurnEndDetail } from './finalize/fix-dispatch.js';
import { subscribeAllTurnEnds } from './finalize/turn-end.js';
import { terminationReasonLabel, type ProcessTerminationReason } from './process-termination.js';
import {
  RESUME_START_LIMIT_MS,
  deleteRestartResume,
  getRestartResume,
  heldRunOf,
  interruptedWork,
  listRestartResumes,
  resumeObsoleteReason,
  saveRestartResume,
  setRestartResumeState,
} from './restart-resumes.js';
import { findUnansweredAskIds } from '../shared/utils/awaitingInput.js';
import type {
  ActiveTaskRow,
  BroadcastFn,
  ChatMessage,
  MessageRow,
  RestartResumeRow,
  SessionRow,
  Stmts,
} from './types.js';

/**
 * A graceful shutdown saves the turn's partial output as an assistant message
 * under the turn's own message id, so the user already saw it.
 */
function partialAlreadyInTranscript(stmts: Stmts, messageId: string): boolean {
  try {
    return Boolean(stmts.getMessageById.get(messageId));
  } catch {
    return false;
  }
}

export interface ResumeEntry {
  sessionId: string;
  agentId: string;
  content: string;
}

export interface OrphanedTaskDeps {
  stmts: Stmts;
  saveErrorMessage: (
    sessionId: string,
    messageId: string,
    engine: string,
    model: string,
    errorText: string,
  ) => string;
  listKilledShells: (sessionId: string) => KilledBackgroundShell[];
  /** Recover only these sessions; the others are working. Default: every session. */
  onlySessions?: ReadonlySet<string>;
}

function levelStartsFinalize(stmts: Stmts, sessionId: string): boolean {
  const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
  return shouldAutoStartFinalize(resolveSessionFinalizeAutomation(session));
}

function recordAttempt(stmts: Stmts, sessionId: string): void {
  try {
    stmts.incrementSessionResumeAttempts.run(sessionId);
  } catch (err) {
    console.error(
      `[Resume] Failed to increment resume_attempts for session ${sessionId}:`,
      (err as Error).message,
    );
  }
}

/** The runs in flight when the Hub stopped, newest per session. */
function interruptedRunsBySession(stmts: Stmts): Map<string, InterruptedFinalizeRun> {
  const bySession = new Map<string, InterruptedFinalizeRun>();
  try {
    for (const run of listInterruptedFinalizeRuns(stmts)) {
      if (!bySession.has(run.sessionId)) bySession.set(run.sessionId, run);
    }
  } catch (err) {
    console.error('[Resume] Failed to list interrupted Finalize runs:', (err as Error).message);
  }
  return bySession;
}

/**
 * Resumes an earlier boot had prepared and could not start before the Hub went
 * down again. Their notice is in the transcript already.
 */
function recoverWaitingResumes(
  deps: OrphanedTaskDeps,
  taskSessions: ReadonlySet<string>,
): ResumeEntry[] {
  const { stmts } = deps;
  const resumes: ResumeEntry[] = [];
  for (const row of listRestartResumes(stmts)) {
    if (row.state !== 'waiting' || taskSessions.has(row.session_id)) continue;
    if (deps.onlySessions && !deps.onlySessions.has(row.session_id)) continue;
    const obsolete = resumeObsoleteReason(stmts, row);
    if (obsolete) {
      console.log(`[Resume] Dropped the resume of session ${row.session_id}: ${obsolete}`);
      // A later turn has run, so Finalize is next (`startHeldFinalizeRuns`).
      if (heldRunOf(stmts, row)) setRestartResumeState(stmts, row.session_id, 'started');
      else deleteRestartResume(stmts, row.session_id);
      continue;
    }
    const session = stmts.getSession.get(row.session_id) as SessionRow;
    if (shouldGiveUpAutoResume(session.resume_attempts)) {
      giveUpAfterTooManyAttempts(deps, {
        session,
        messageId: uuidv4(),
        engine: session.engine ?? '',
        model: session.model ?? '',
        partial: '',
        row,
      });
      continue;
    }
    recordAttempt(stmts, row.session_id);
    markBootResumePending(row.session_id);
    resumes.push({ sessionId: row.session_id, agentId: row.agent_id, content: row.content });
  }
  return resumes;
}

/** Keeps the row when a Finalize run hangs on it, so the run still goes on. */
function giveUpAfterTooManyAttempts(
  deps: OrphanedTaskDeps,
  turn: {
    session: SessionRow;
    messageId: string;
    engine: string;
    model: string;
    partial: string;
    row: RestartResumeRow | null;
  },
): void {
  const { stmts } = deps;
  const { session, row } = turn;
  const attempts = session.resume_attempts ?? 0;
  const held = heldRunOf(stmts, row);
  const next = !held
    ? null
    : levelStartsFinalize(stmts, session.id)
      ? 'finalize_starts'
      : 'finalize_by_hand';
  const suffix = turn.partial ? `\n\nPartial output before interruption:\n${turn.partial}` : '';
  deps.saveErrorMessage(
    session.id,
    turn.messageId,
    turn.engine,
    turn.model,
    `${held ? 'The interrupted turn could not be resumed: the session was' : 'Session'} repeatedly interrupted by server restarts (${attempts}/${MAX_RESUME_ATTEMPTS} auto-resume attempts) and was not resumed again to avoid a crash loop. ${finalizeNextStep(next)}${suffix}`,
  );
  console.warn(
    `[Resume] Session ${session.id} hit MAX_RESUME_ATTEMPTS (${attempts}/${MAX_RESUME_ATTEMPTS}); not auto-resuming`,
  );
  if (next) setRestartResumeState(stmts, session.id, 'gave_up');
  else deleteRestartResume(stmts, session.id);
}

export function reconcileOrphanedTasks(deps: OrphanedTaskDeps): ResumeEntry[] {
  const { stmts, saveErrorMessage, listKilledShells } = deps;
  let orphans: ActiveTaskRow[] = [];
  try {
    orphans = stmts.getAllActiveTasks.all() as ActiveTaskRow[];
  } catch {
    return [];
  }
  const { onlySessions } = deps;
  if (onlySessions) orphans = orphans.filter((t) => onlySessions.has(t.session_id));
  const interruptedRuns = interruptedRunsBySession(stmts);
  const toResume = recoverWaitingResumes(deps, new Set(orphans.map((t) => t.session_id)));
  if (orphans.length === 0) return toResume;
  console.log(`Reconciling ${orphans.length} orphaned task(s) from prior run`);

  for (const t of orphans) {
    const partialShown = partialAlreadyInTranscript(stmts, t.message_id);
    const partial = partialShown ? '' : (t.streamed_output || '').trim();

    // Epic/card membership is not a reason to create a replacement session.
    // Keep the card assigned and in its current lane so autonomous dispatch
    // cannot pick it up while this same session resumes below.
    const session = stmts.getSession.get(t.session_id) as SessionRow | undefined;
    if (!session) {
      console.log(`[Resume] Session ${t.session_id} no longer exists, skipping`);
      continue;
    }

    // A desktop-run turn ran on the owner's machine. Its relay ended with the
    // restart, and only the owner may start a new turn there.
    const desktopTarget = desktopRunnerTarget(session);
    if (desktopTarget) {
      saveErrorMessage(
        t.session_id,
        t.message_id,
        t.engine,
        t.model ?? '',
        `The Hub restarted while ${machineLabel(desktopTarget)} was running this turn, so its output stopped here. Send a message to continue.`,
      );
      continue;
    }

    const earlier = getRestartResume(stmts, t.session_id);
    const liveRun = interruptedRuns.get(t.session_id) ?? null;
    const run = liveRun ?? heldRunOf(stmts, earlier);
    // A turn that was itself a resume, or a later hop of one, still has the work
    // it was started for; its own prompt only says to go on.
    const resumedBefore = earlier?.state === 'started';
    const work = resumedBefore ? earlier.work : interruptedWork(stmts, t, liveRun);
    const interrupted = {
      session_id: t.session_id,
      agent_id: t.agent_id,
      work,
      interrupted_at: Date.now(),
      run,
    };

    // Crash-loop guard: if this session has already been auto-resumed
    // MAX_RESUME_ATTEMPTS times without any turn completing cleanly, stop
    // re-spawning it and surface an error so a human can pick it up.
    //
    // We deliberately do NOT reset resume_attempts here — the cap must stay
    // durable. Giving up permanently stops the loop: this orphan's
    // active_tasks row is cleared by deleteAllActiveTasks below and we don't
    // re-spawn, so nothing re-creates a task for this session next boot.
    // Leaving the counter at the cap means that even if a later spawn is
    // itself interrupted before completing, we keep failing closed instead of
    // silently re-entering the loop with a fresh budget. The counter is reset
    // when a fresh externally initiated turn is committed to spawning in
    // handleChat. Automatic resumes and their continuations retain the cap.
    if (shouldGiveUpAutoResume(session.resume_attempts)) {
      saveRestartResume(stmts, {
        ...interrupted,
        content: '',
        notice_message_id: t.message_id,
        state: 'gave_up',
      });
      giveUpAfterTooManyAttempts(deps, {
        session,
        messageId: partialShown ? uuidv4() : t.message_id,
        engine: t.engine,
        model: t.model ?? '',
        partial,
        row: getRestartResume(stmts, t.session_id),
      });
      continue;
    }

    // The restart drained this session's CLI child by process *group*, so every
    // background job, dev server, test run and build it had started died too.
    // Both the transcript line and the resume prompt say so explicitly —
    // otherwise the resumed agent keeps polling work the Hub already killed.
    let killedShells: KilledBackgroundShell[] = [];
    try {
      killedShells = listKilledShells(t.session_id).map((row) => ({
        id: row.id,
        command: row.command,
        label: row.label,
      }));
    } catch (err) {
      console.warn(
        `[Resume] Failed to list killed background shells for ${t.session_id}:`,
        (err as Error).message,
      );
    }

    const infoMsgId: string = uuidv4();
    const infoText: string = buildRestartResumeNotice({ partial, killedShells });
    try {
      stmts.addMessage.run(
        infoMsgId,
        t.session_id,
        'assistant',
        infoText,
        t.engine,
        t.model,
        null,
        null,
        null,
        null,
        null,
      );
      stmts.touchSession.run(t.session_id);
    } catch (err) {
      console.error(
        `[Resume] Failed to save info message for session ${t.session_id}:`,
        (err as Error).message,
      );
    }

    const resumeContent: string = buildRestartResumePrompt({
      hasEngineSession: Boolean(session.engine_session_id),
      taskPrompt: work,
      forFinalize: liveRun !== null || (resumedBefore && run !== null),
      killedShells,
      partialAlreadyShown: partialShown,
    });

    // Before the active_tasks rows are deleted below, so that a restart in
    // between finds the turn in one place or the other.
    saveRestartResume(stmts, {
      ...interrupted,
      content: resumeContent,
      notice_message_id: infoMsgId,
      state: 'waiting',
    });
    recordAttempt(stmts, t.session_id);

    // Marked before the active_tasks rows are deleted below, so the session
    // never looks idle to autonomous dispatch between now and the resume.
    markBootResumePending(t.session_id);
    toResume.push({
      sessionId: t.session_id,
      agentId: t.agent_id,
      content: resumeContent,
    });

    const worktreeGone: boolean = !!session.worktree_path && !existsSync(session.worktree_path);
    console.log(
      `[Resume] Will resume session ${t.session_id} (agent: ${t.agent_id}, hasEngineSession: ${!!session.engine_session_id}${worktreeGone ? ', worktree missing — cross-worktree resume' : ''})`,
    );
  }

  try {
    if (onlySessions) for (const t of orphans) stmts.deleteActiveTask.run(t.session_id);
    else stmts.deleteAllActiveTasks.run();
  } catch {}

  return toResume;
}

export const ORPHAN_RESUME_DELAY_MS = 5000;
/** How often a resume asks again while something holds the session. */
const RESUME_RETRY_MS = 5000;

export interface OrphanResumeDeps {
  stmts: Stmts;
  handleChat: (ws: unknown, msg: ChatMessage) => Promise<void>;
  broadcast: BroadcastFn;
  /** A turn of the session is in flight. */
  isTurnRunning: (sessionId: string) => boolean;
  /** Messages held back while the resume was pending may go now. */
  drainQueue: (sessionId: string) => void;
  /** The auto-start every clean turn end goes through, with all its checks. */
  autoStartFinalize: (sessionId: string) => Promise<void>;
  /** Starts an interrupted run again the way boot does when no turn was interrupted. */
  restartFinalizeRun: (run: InterruptedFinalizeRun) => Promise<void>;
  /** The run stays ended; say so on its card. */
  noteFinalizeNotRestarted: (run: InterruptedFinalizeRun) => void;
  /** See {@link OrphanedTaskDeps.onlySessions}. */
  onlySessions?: ReadonlySet<string>;
  delayMs?: number;
  retryMs?: number;
  startLimitMs?: number;
}

function say(deps: OrphanResumeDeps, sessionId: string, text: string): void {
  const id = uuidv4();
  const metadata = JSON.stringify({ kind: 'restart_resume_failed' });
  const none = [null, null, null];
  deps.stmts.addMessage.run(id, sessionId, 'system', text, ...none, metadata, ...none);
  deps.stmts.touchSession.run(sessionId);
  const message = deps.stmts.getMessageById.get(id) as MessageRow | undefined;
  if (message) deps.broadcast({ type: 'message', sessionId, message });
}

/**
 * The turn will not come back. Without a Finalize run to go on with, `sayAlways`
 * decides whether the session hears about it (a failed CLI has said so itself).
 */
function giveUpResume(
  deps: OrphanResumeDeps,
  sessionId: string,
  why: string,
  sayAlways: boolean,
): void {
  const { stmts } = deps;
  const row = getRestartResume(stmts, sessionId);
  if (!row) return;
  const run = heldRunOf(stmts, row);
  if (!run) {
    deleteRestartResume(stmts, sessionId);
    if (sayAlways && !row.run_id) say(deps, sessionId, buildResumeFailedNotice(why, null));
    return;
  }
  if (!levelStartsFinalize(stmts, sessionId)) {
    deleteRestartResume(stmts, sessionId);
    say(deps, sessionId, buildResumeFailedNotice(why, 'finalize_by_hand'));
    deps.noteFinalizeNotRestarted(run);
    return;
  }
  const { n } = stmts.countQueuedMessages.get(sessionId) as { n: number };
  if (n > 0 || deps.isTurnRunning(sessionId)) {
    setRestartResumeState(stmts, sessionId, 'owed');
    say(deps, sessionId, buildResumeFailedNotice(why, 'finalize_after_chat'));
    return;
  }
  say(deps, sessionId, buildResumeFailedNotice(why, 'finalize_starts'));
  void restartRunOf(deps, sessionId, run);
}

/** The row goes last, so a restart before the new run exists finds it again. */
async function restartRunOf(
  deps: OrphanResumeDeps,
  sessionId: string,
  run: InterruptedFinalizeRun,
): Promise<void> {
  setRestartResumeState(deps.stmts, sessionId, 'gave_up');
  try {
    await deps.restartFinalizeRun(run);
  } catch (err) {
    console.error(
      `[Resume] Failed to start Finalize of session ${sessionId}:`,
      (err as Error).message,
    );
  }
  deleteRestartResume(deps.stmts, sessionId);
}

/** A person ended the turn, so nothing follows it until the next one. */
const ENDED_BY_A_PERSON: ReadonlySet<ProcessTerminationReason> = new Set([
  'user_cancel',
  'mode_change',
  'chat_interrupt',
  'chat_interrupt_queued',
  'session_deleted',
  'task_stopped',
] as const);

/** Sessions whose resumed turn reached an end, for a `handleChat` that settles after it. */
const endedResumes = new Set<string>();

function onResumedTurnEnd(
  deps: OrphanResumeDeps,
  sessionId: string,
  outcome: 'turn_ended' | 'spawn_failed',
  detail?: TurnEndDetail,
): void {
  const { stmts } = deps;
  const row = getRestartResume(stmts, sessionId);
  const reason = detail?.terminationReason;
  if (row?.state === 'owed' && reason && ENDED_BY_A_PERSON.has(reason)) {
    setRestartResumeState(stmts, sessionId, 'stopped');
    return;
  }
  if (row?.state !== 'started') return;
  endedResumes.add(sessionId);
  if (!heldRunOf(stmts, row)) {
    deleteRestartResume(stmts, sessionId);
    return;
  }
  // The turn's tail starts Finalize, or the turn goes on first.
  if (outcome === 'turn_ended') return;
  if (reason && ENDED_BY_A_PERSON.has(reason)) setRestartResumeState(stmts, sessionId, 'stopped');
  else {
    const why = reason ? terminationReasonLabel(reason) : 'the turn ended with an error';
    giveUpResume(deps, sessionId, why, false);
  }
}

/** Another turn ran in place of the interrupted one. Finalize is next, unless it asked something. */
async function startFinalizeAfterTurn(deps: OrphanResumeDeps, sessionId: string): Promise<void> {
  const messages = deps.stmts.getMessages.all(sessionId) as MessageRow[];
  if (findUnansweredAskIds(messages).length > 0) return;
  await deps.autoStartFinalize(sessionId);
}

/**
 * Runs whose turn needs no resume any more: it, or the turn that took its place,
 * ended before its tail started Finalize, or it was given up.
 */
async function startHeldFinalizeRuns(
  deps: OrphanResumeDeps,
  rows: RestartResumeRow[],
): Promise<void> {
  for (const row of rows) {
    const sessionId = row.session_id;
    try {
      const run = heldRunOf(deps.stmts, row);
      if (!run) deleteRestartResume(deps.stmts, sessionId);
      else if (row.state !== 'gave_up') await startFinalizeAfterTurn(deps, sessionId);
      else {
        // The session was told at boot.
        if (levelStartsFinalize(deps.stmts, sessionId)) await restartRunOf(deps, sessionId, run);
        else {
          deleteRestartResume(deps.stmts, sessionId);
          deps.noteFinalizeNotRestarted(run);
        }
      }
    } catch (err) {
      console.error(
        `[Resume] Failed to start Finalize of session ${sessionId}:`,
        (err as Error).message,
      );
    }
  }
}

/** Returns false while something else holds the session; the caller asks again. */
async function tryResume(
  entry: ResumeEntry,
  deps: OrphanResumeDeps,
  deadline: number,
): Promise<boolean> {
  const { stmts } = deps;
  const { sessionId, agentId, content } = entry;
  let verdict: 'accepted' | 'busy' | 'obsolete' | null = null;
  let another = false;
  endedResumes.delete(sessionId);

  const stillTrue = (): boolean => {
    const row = getRestartResume(stmts, sessionId);
    if (row?.state !== 'waiting') return false;
    const reason = resumeObsoleteReason(stmts, row);
    if (!reason) return true;
    console.log(`[Resume] Dropped the resume of session ${sessionId}: ${reason}`);
    another = reason === 'later_turn';
    return false;
  };

  let error: string | null = null;
  if (!stillTrue()) verdict = 'obsolete';
  else {
    console.log(`[Resume] Resuming session ${sessionId}`);
    try {
      // `_autoResume` keeps handleChat from clearing the resume_attempts cap at
      // turn start. A person's turn leaves it unset and resets the cap.
      await deps.handleChat(null, {
        type: 'chat',
        agentId,
        sessionId,
        content,
        _autoResume: true,
        // Asked right before the message is stored, so nothing can get in between.
        _acceptTurn: ({ busy }) => {
          if (!stillTrue()) verdict = 'obsolete';
          else if (busy) {
            another = deps.isTurnRunning(sessionId);
            verdict = another ? 'obsolete' : 'busy';
          } else {
            // chat.ts marks the row `started` once the turn has its task row.
            verdict = 'accepted';
          }
          return verdict === 'accepted';
        },
      });
    } catch (err) {
      error = (err as Error).message;
      console.error(`[Resume] Failed to resume session ${sessionId}:`, error);
    }
  }

  // Assigned in the callback above, which the compiler does not follow.
  const outcome = verdict as 'accepted' | 'busy' | 'obsolete' | null;
  if (outcome === 'obsolete') {
    const row = getRestartResume(stmts, sessionId);
    const held = heldRunOf(stmts, row);
    // A turn that started since has taken the row over. Its end, or the person
    // who stopped it, decides about Finalize.
    if (held && (row?.state === 'owed' || row?.state === 'stopped')) return true;
    if (another && held) {
      const running = deps.isTurnRunning(sessionId);
      setRestartResumeState(stmts, sessionId, 'owed');
      // A turn still running starts Finalize when it ends.
      if (!running) await startFinalizeAfterTurn(deps, sessionId);
    } else deleteRestartResume(stmts, sessionId);
    return true;
  }
  if (!error && outcome === 'busy') {
    const limited = heldRunOf(stmts, getRestartResume(stmts, sessionId)) !== null;
    if (!limited || Date.now() < deadline) return false;
    giveUpResume(deps, sessionId, 'the session stayed busy', true);
    return true;
  }
  const row = getRestartResume(stmts, sessionId);
  if (error) giveUpResume(deps, sessionId, error, true);
  // Nothing to settle while the turn runs, or when its end has settled the row.
  else if (row && !deps.isTurnRunning(sessionId) && !endedResumes.has(sessionId)) {
    // Rounds with several agents answer without the gate above.
    if (resumeObsoleteReason(stmts, row)) deleteRestartResume(stmts, sessionId);
    else giveUpResume(deps, sessionId, 'the agent could not be started', true);
  }
  return true;
}

let stopListening: (() => void) | null = null;

/**
 * Re-run each interrupted turn after a short delay. A session stays marked as
 * pending resume until its `handleChat` call settles: by then it either has a
 * turn in flight (busy through `activeProcesses`) or never got one, and its
 * card is free for dispatch again.
 */
export function scheduleOrphanResumes(toResume: ResumeEntry[], deps: OrphanResumeDeps): void {
  const waiting = new Set(toResume.map((r) => r.sessionId));
  const held = listRestartResumes(deps.stmts).filter(
    (row) =>
      !waiting.has(row.session_id) &&
      (!deps.onlySessions || deps.onlySessions.has(row.session_id)) &&
      (row.state === 'started' || row.state === 'owed' || row.state === 'gave_up'),
  );
  stopListening?.();
  stopListening = subscribeAllTurnEnds((sessionId, outcome, detail) => {
    try {
      onResumedTurnEnd(deps, sessionId, outcome, detail);
    } catch (err) {
      console.error(`[Resume] Turn end of session ${sessionId}:`, (err as Error).message);
    }
  });
  if (toResume.length === 0 && held.length === 0) return;
  const delayMs = deps.delayMs ?? ORPHAN_RESUME_DELAY_MS;
  const retryMs = deps.retryMs ?? RESUME_RETRY_MS;
  console.log(`[Resume] Will resume ${toResume.length} session(s) in ${delayMs / 1000}s`);

  const resume = async (entry: ResumeEntry, deadline: number): Promise<void> => {
    let done = true;
    try {
      done = await tryResume(entry, deps, deadline);
    } catch (err) {
      console.error(`[Resume] Session ${entry.sessionId}:`, (err as Error).message);
    }
    if (!done) {
      setTimeout(() => void resume(entry, deadline), retryMs);
      return;
    }
    clearBootResumePending(entry.sessionId);
    deps.drainQueue(entry.sessionId);
  };

  setTimeout(async () => {
    void startHeldFinalizeRuns(deps, held);
    if (toResume.length === 0) return;
    deps.broadcast({
      type: 'sessions_resuming',
      count: toResume.length,
      sessionIds: toResume.map((r) => r.sessionId),
    });
    const deadline = Date.now() + (deps.startLimitMs ?? RESUME_START_LIMIT_MS);
    for (const entry of toResume) await resume(entry, deadline);
  }, delayMs);
}

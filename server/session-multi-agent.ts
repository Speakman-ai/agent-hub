/**
 * Multi-agent session orchestration — advisor ping-pong with primary executor.
 */
import { spawn, type ChildProcess } from 'child_process';
import { trackChild, killProcessGroup } from './process-groups.js';
import { endChildStdin } from './child-stdin.js';
import { v4 as uuidv4 } from 'uuid';
import { EngineAuthRequiredError, resolveSessionCliSpawnEnv } from './per-user-cli-spawn.js';
import { mergeSkillCredentialSpawnEnv } from './skill-credentials-spawn.js';
import { mergeProjectSecretsSpawnEnv } from './project-secrets-spawn.js';
import { mergeProjectAwsSpawnEnv, withholdProjectAws } from './project-aws-spawn.js';
import { getSessionOwner, getWsAuthUserId, type AuthStampedWs } from './session-ownership.js';
import { stripStderrNoise } from './process-error-message.js';
import { createStreamParser } from './stream-parser.js';
import { createSpendRecorder } from './spend-ledger.js';
import { getDb } from './db.js';
import { coerceAskModeSandboxMode, resolveCodexAskModeAccess } from './codex-ask-mode-access.js';
import { landlockLaunch } from './finalize/reviewer-read-access.js';
import {
  buildSessionMultiSpawnArgs,
  resolveAdvisorEngineAndModel,
} from './session-multi-engine.js';
import { sessionUsesWorktree } from './project-mode.js';
import {
  getSessionWorktreeLockOwner,
  releaseSessionWorktreeLock,
  tryAcquireSessionWorktreeLock,
  waitForSessionWorktreeLockRelease,
} from './session-worktree-lock.js';
import type {
  Stmts,
  EnrichedAgent,
  SessionRow,
  SessionAgentRow,
  MessageRow,
  MessageQueueRow,
  AppConfig,
  BroadcastFn,
  StreamEvent,
  ChatMessage,
} from './types.js';
import { findAgent } from './project-model.js';
import {
  buildSessionModeTurnNotice,
  buildSessionModeTurnTag,
  turnModeSettings,
} from './session-mode.js';
import { createCursorChatBounded } from './cursor-create-chat.js';
import { warmCursorAuthForSpawn } from './cursor-auth-warm.js';
import {
  createMultiAgentTurnSnapshot,
  type LocalTurnSnapshot,
  type MultiAgentTurnSnapshot,
} from './desktop-runner/turn-snapshot.js';
import { isolateCheckoutHome } from './child-env.js';

interface MultiAgentDeps {
  stmts: Stmts;
  broadcast: BroadcastFn;
  getEnrichedAgent: (agentId: string) => EnrichedAgent | null;
  buildEnrichedPrompt: (agent: EnrichedAgent) => string | Promise<string>;
  getClaudeBin: () => string;
  getCursorBin: () => string;
  getGeminiBin: () => string;
  getCodexBin: () => string;
  getGrokBin: () => string;
  getConfig: () => AppConfig;
  getMaxQueueSize: () => number;
  runExecutorTurn: (ws: WebSocketLike | null, msg: InternalMultiAgentMsg) => Promise<void>;
  /**
   * Desktop app's bundled server only: snapshot the multi-agent turn's folder for
   * Code mode's Agent changes view. Absent or null everywhere else.
   */
  beginLocalTurnSnapshot?: (
    sessionId: string,
    turnId: string,
    folder: string,
  ) => Promise<LocalTurnSnapshot> | null;
}

interface RoundState {
  proc: ChildProcess | null;
  cancelled: boolean;
  /** Set when the cancel came from a session mode switch, not a plain Stop. */
  cancelReason?: 'mode_change';
}

/** What a stopped advisor's message says, naming a mode switch when that was the cause. */
function cancelledAdvisorText(roundState: RoundState): string {
  return roundState.cancelReason === 'mode_change'
    ? '(stopped: the session mode changed)'
    : '(cancelled)';
}

interface WebSocketLike {
  send: (data: string) => void;
}

export interface InternalMultiAgentMsg extends ChatMessage {
  _fromQueue?: boolean;
  _multiAgentInternal?: boolean;
  _skipUserMessagePersist?: boolean;
  _advisorFeedback?: { name: string; content: string };
}

let deps: MultiAgentDeps | null = null;

export function initSessionMultiAgent(d: MultiAgentDeps): void {
  deps = d;
}

function getDeps(): MultiAgentDeps {
  if (!deps) throw new Error('session-multi-agent: initSessionMultiAgent() must be called first');
  return deps;
}

export const activeMultiAgentRounds = new Map<string, RoundState>();
const drainingLock = new Set<string>();

export function parseMentions(text: string, agentList: EnrichedAgent[]): Set<string> {
  const mentioned = new Set<string>();
  const sorted = [...agentList].sort((a, b) => b.name.length - a.name.length);
  for (const agent of sorted) {
    const pattern = new RegExp(`@${agent.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    if (pattern.test(text)) {
      mentioned.add(agent.id);
    }
  }
  return mentioned;
}

export function sessionHasAdvisors(stmts: Stmts, sessionId: string): boolean {
  const rows = stmts.getSessionAgents.all(sessionId) as SessionAgentRow[];
  return rows.length > 0;
}

type TurnKind = 'executor_initial' | 'advisor' | 'executor_followup';

type PlannedAgent = EnrichedAgent & {
  sessionParticipantId?: string;
  sessionModel?: string | null;
  /** Per-participant engine override (null → inherit the agent's engine). */
  sessionEngine?: string | null;
};

interface PlannedTurn {
  kind: TurnKind;
  agent: PlannedAgent;
  advisorFeedback?: { name: string; content: string };
}

export function buildMultiAgentTurnPlan(
  primary: EnrichedAgent,
  advisors: PlannedAgent[],
  userContent: string,
  maxAdvisorTurns: number,
): PlannedTurn[] {
  const userMentions = parseMentions(userContent, advisors);
  const advisorQueue =
    userMentions.size > 0 ? advisors.filter((a) => userMentions.has(a.id)) : [...advisors];

  const capped = maxAdvisorTurns === 0 ? advisorQueue : advisorQueue.slice(0, maxAdvisorTurns);

  const plan: PlannedTurn[] = [{ kind: 'executor_initial', agent: primary }];
  for (const advisor of capped) {
    plan.push({ kind: 'advisor', agent: advisor });
    plan.push({ kind: 'executor_followup', agent: primary, advisorFeedback: undefined });
  }
  return plan;
}

/** Preserve duplicate advisor rows and attach each row's model override. */
export function materializeSessionAdvisors(
  rows: SessionAgentRow[],
  getEnrichedAgent: (agentId: string) => EnrichedAgent | null,
): PlannedAgent[] {
  const advisors: PlannedAgent[] = [];
  for (const row of rows) {
    const agent = getEnrichedAgent(row.agent_id);
    if (!agent) continue;
    advisors.push({
      ...agent,
      sessionParticipantId: row.id,
      sessionModel: row.model,
      sessionEngine: row.engine?.trim() || null,
    });
  }
  return advisors;
}

function createAdvisorCursorChat(
  cursorBin: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  // Bounded: an unbounded exec strands the whole multi-agent round when the
  // Cursor CLI wedges (an expired login reproduces it). The awaiting promise
  // here gates every remaining planned turn, so a hang costs more than one
  // advisor. See `cursor-create-chat.ts`.
  return createCursorChatBounded(cursorBin, { cwd, env });
}

export function handleMultiAgentCancel(sessionId: string, reason?: 'mode_change'): void {
  const state = activeMultiAgentRounds.get(sessionId);
  if (state) {
    state.cancelled = true;
    if (reason) state.cancelReason = reason;
    if (state.proc) killProcessGroup(state.proc, 'SIGTERM');
  }
}

function drainQueue(sessionId: string, agentId: string): void {
  const d = getDeps();
  if (drainingLock.has(sessionId)) return;
  drainingLock.add(sessionId);
  try {
    const next = d.stmts.getNextQueuedMessage.get(sessionId) as MessageQueueRow | undefined;
    if (!next) return;
    d.stmts.dequeueMessage.run(next.id);
    d.broadcast({
      type: 'queue_updated',
      sessionId,
      queue: d.stmts.getQueuedMessages.all(sessionId),
    });
    void handleMultiAgentChat(null, {
      type: 'chat',
      agentId,
      sessionId,
      content: next.content,
      _fromQueue: true,
      _existingMsgId: next.id,
    }).catch((err: unknown) => {
      console.error('[multi-agent-drain]', err instanceof Error ? err.message : err);
    });
  } finally {
    drainingLock.delete(sessionId);
  }
}

export async function handleMultiAgentChat(
  ws: WebSocketLike | null,
  msg: InternalMultiAgentMsg,
): Promise<void> {
  const { sessionId, agentId, content } = msg;
  const d = getDeps();
  const S = d.stmts;
  const MAX_QUEUE_SIZE = d.getMaxQueueSize();

  let session = S.getSession.get(sessionId) as SessionRow | undefined;
  if (!session) {
    if (ws) ws.send(JSON.stringify({ type: 'error', error: `Unknown session: ${sessionId}` }));
    return;
  }

  const primary = d.getEnrichedAgent(session.agent_id);
  if (!primary) {
    if (ws) ws.send(JSON.stringify({ type: 'error', error: 'Primary agent not found' }));
    return;
  }

  const advisorRows = S.getSessionAgents.all(sessionId) as SessionAgentRow[];
  const advisors = materializeSessionAdvisors(advisorRows, d.getEnrichedAgent);

  let worktreeRoundLockHeld = false;
  const finalizeLockOwned =
    msg._finalizeInternal === true && getSessionWorktreeLockOwner(sessionId) === 'finalize';
  if (sessionUsesWorktree(session) && !finalizeLockOwned) {
    while (!worktreeRoundLockHeld) {
      const lockOwner = getSessionWorktreeLockOwner(sessionId);
      if (!lockOwner) {
        worktreeRoundLockHeld = tryAcquireSessionWorktreeLock(sessionId, 'multi-agent-round');
        continue;
      }
      // A different multi-agent round also owns the session until its
      // executor and advisor work finish. Waiting keeps this turn from
      // entering the round while the other owner is still active.
      await waitForSessionWorktreeLockRelease(sessionId);
    }

    session = S.getSession.get(sessionId) as SessionRow | undefined;
    if (!session) {
      releaseSessionWorktreeLock(sessionId, 'multi-agent-round');
      if (ws) ws.send(JSON.stringify({ type: 'error', sessionId, error: 'Session not found' }));
      return;
    }
  } else if (finalizeLockOwned) {
    session = S.getSession.get(sessionId) as SessionRow | undefined;
    if (!session) {
      if (ws) ws.send(JSON.stringify({ type: 'error', sessionId, error: 'Session not found' }));
      return;
    }
  }

  if (advisors.length === 0) {
    try {
      return await d.runExecutorTurn(ws, {
        ...msg,
        ...(worktreeRoundLockHeld || finalizeLockOwned ? { _multiAgentInternal: true } : {}),
      });
    } finally {
      if (worktreeRoundLockHeld) {
        releaseSessionWorktreeLock(sessionId, 'multi-agent-round');
      }
    }
  }

  if (activeMultiAgentRounds.has(sessionId) && !msg._fromQueue) {
    if (worktreeRoundLockHeld) {
      releaseSessionWorktreeLock(sessionId, 'multi-agent-round');
    }
    const currentQueue = S.getQueuedMessages.all(sessionId) as MessageQueueRow[];
    if (currentQueue.length >= MAX_QUEUE_SIZE) {
      if (ws) {
        ws.send(
          JSON.stringify({
            type: 'error',
            sessionId,
            error: `Queue is full (max ${MAX_QUEUE_SIZE} messages). Wait for current round to complete.`,
          }),
        );
      }
      return;
    }
    const queueMsgId = uuidv4();
    const maxPos = S.getMaxQueuePosition.get(sessionId) as { max_pos: number | null } | undefined;
    const position = (maxPos?.max_pos ?? -1) + 1;
    S.addMessage.run(
      queueMsgId,
      sessionId,
      'user',
      content,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    );
    S.touchSession.run(sessionId);
    S.enqueueMessage.run(queueMsgId, sessionId, agentId, content, null, position, 0);
    d.broadcast({
      type: 'message',
      message: {
        id: queueMsgId,
        session_id: sessionId,
        role: 'user',
        content,
        queued: true,
        created_at: new Date().toISOString(),
      },
    });
    d.broadcast({
      type: 'queue_updated',
      sessionId,
      queue: S.getQueuedMessages.all(sessionId),
    });
    return;
  }

  const roundState: RoundState = { proc: null, cancelled: false };
  activeMultiAgentRounds.set(sessionId, roundState);

  if (!msg._fromQueue && !msg._skipUserMessagePersist) {
    const userMsgId = uuidv4();
    S.addMessage.run(
      userMsgId,
      sessionId,
      'user',
      content,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    );
    S.touchSession.run(sessionId);
    d.broadcast({
      type: 'message',
      message: {
        id: userMsgId,
        session_id: sessionId,
        role: 'user',
        content,
        created_at: new Date().toISOString(),
      },
    });
  }

  const maxAdvisorTurns = session.max_turns ?? 10;
  let plan = buildMultiAgentTurnPlan(primary, advisors, content, maxAdvisorTurns);

  d.broadcast({ type: 'session_round_start', sessionId, agentCount: plan.length });

  const roundTurnId = uuidv4();
  const multiAgentSnapshot = createMultiAgentTurnSnapshot(
    (folder) => d.beginLocalTurnSnapshot?.(sessionId, roundTurnId, folder) ?? null,
  );

  try {
    let prevAdvisorFailed = false;
    for (let i = 0; i < plan.length; i++) {
      if (roundState.cancelled) break;
      let turn = plan[i]!;

      if (turn.kind === 'executor_followup' && !turn.advisorFeedback) {
        const prevAdvisor = plan[i - 1];
        if (prevAdvisor?.kind === 'advisor' && prevAdvisorFailed) {
          // The advisor produced an error row, not feedback. Handing that to
          // the executor spawns a turn whose whole input is "Error: ...".
          console.warn(
            `[multi-agent] skipping executor follow-up session=${sessionId}: advisor ${prevAdvisor.agent.id} failed`,
          );
          continue;
        }
        if (prevAdvisor?.kind === 'advisor') {
          const lastAssistant = (S.getMessages.all(sessionId) as MessageRow[])
            .filter((m) => m.role === 'assistant' && m.agent_id === prevAdvisor.agent.id)
            .pop();
          turn = {
            ...turn,
            advisorFeedback: {
              name: prevAdvisor.agent.name,
              content: lastAssistant?.content ?? '',
            },
          };
          plan[i] = turn;
        }
      }

      if (turn.kind === 'executor_initial' || turn.kind === 'executor_followup') {
        const followUpContent = turn.advisorFeedback
          ? `The advisor ${turn.advisorFeedback.name} said:\n\n${turn.advisorFeedback.content}\n\nImplement or address their feedback in the codebase.`
          : content;
        await d.runExecutorTurn(ws, {
          type: 'chat',
          agentId: primary.id,
          sessionId,
          content: followUpContent,
          _multiAgentInternal: true,
          _skipUserMessagePersist: true,
          _advisorFeedback: turn.advisorFeedback,
          _multiAgentTurnSnapshot: multiAgentSnapshot,
        });
        continue;
      }

      // Advisor turn (read-only)
      prevAdvisorFailed = !(await runAdvisorTurn(
        ws,
        session,
        primary,
        turn.agent,
        roundState,
        multiAgentSnapshot,
      ));
    }
  } catch (err: unknown) {
    // Advisor spawn used to throw EngineAuthRequiredError out of this round
    // and crash the Hub process (unhandledRejection). Keep cleanup in
    // `finally` and surface the failure on the session instead.
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error(`[multi-agent] round failed session=${sessionId}: ${errMsg}`);
    d.broadcast({ type: 'error', sessionId, error: errMsg });
  } finally {
    // Ends now if every participant's CLI has stopped, else when the last one does.
    await multiAgentSnapshot.close();
    if (worktreeRoundLockHeld) {
      releaseSessionWorktreeLock(sessionId, 'multi-agent-round');
    }
    const wasCancelled = roundState.cancelled;
    activeMultiAgentRounds.delete(sessionId);
    d.broadcast({ type: 'session_round_done', sessionId });
    if (!wasCancelled) {
      drainQueue(sessionId, agentId);
    }
  }
}

function persistAdvisorResult(
  d: MultiAgentDeps,
  S: Stmts,
  opts: {
    sessionId: string;
    advisor: PlannedAgent;
    assistantMsgId: string;
    engine: string;
    model: string;
    result: string;
  },
): void {
  const { sessionId, advisor, assistantMsgId, engine, model, result } = opts;
  S.addMessage.run(
    assistantMsgId,
    sessionId,
    'assistant',
    result,
    engine,
    model,
    null,
    null,
    advisor.id,
    advisor.name,
    advisor.color ?? null,
  );
  S.touchSession.run(sessionId);
  d.broadcast({
    type: 'message',
    message: {
      id: assistantMsgId,
      session_id: sessionId,
      role: 'assistant',
      agent_id: advisor.id,
      agent_name: advisor.name,
      agent_color: advisor.color,
      content: result,
      engine,
      model,
      created_at: new Date().toISOString(),
    },
  });
  d.broadcast({ type: 'done', sessionId, agentId: advisor.id, agentName: advisor.name });
}

function persistAdvisorFailure(
  d: MultiAgentDeps,
  S: Stmts,
  opts: {
    sessionId: string;
    advisor: PlannedAgent;
    assistantMsgId: string;
    engine: string;
    model: string;
    errMsg: string;
    cancelled: boolean;
    cancelledText?: string;
  },
): void {
  const result = opts.cancelled ? (opts.cancelledText ?? '(cancelled)') : `Error: ${opts.errMsg}`;
  if (!opts.cancelled) {
    d.broadcast({
      type: 'error',
      sessionId: opts.sessionId,
      agentId: opts.advisor.id,
      agentName: opts.advisor.name,
      messageId: opts.assistantMsgId,
      error: opts.errMsg,
    });
  }
  persistAdvisorResult(d, S, { ...opts, result });
}

async function runAdvisorTurn(
  ws: WebSocketLike | null,
  session: SessionRow,
  primary: EnrichedAgent,
  advisor: PlannedAgent,
  roundState: RoundState,
  multiAgentSnapshot: MultiAgentTurnSnapshot | null = null,
): Promise<boolean> {
  const d = getDeps();
  const S = d.stmts;
  const config = d.getConfig();
  const sessionId = session.id;
  const assistantMsgId = uuidv4();
  // Now, while the project below is of the active organization.
  const spendDb = getDb();

  const primaryFound = findAgent(primary.id);
  const sessionProject = primaryFound?.project;

  const enrichedPrompt = await d.buildEnrichedPrompt(advisor);
  // The mode as it stands now; the round may have started before a switch.
  const modeRow = (S.getSession.get(sessionId) as SessionRow | undefined) ?? session;
  const crossProjectNote =
    advisor.projectId && primary.projectId && advisor.projectId !== primary.projectId
      ? `\nYou are attached from project **${advisor.projectName || advisor.projectId}** but this session's workspace belongs to **${primary.projectName || primary.projectId}**. Review the code at the session cwd, not your home project.\n`
      : '';
  const advisorSystemPrompt = `${enrichedPrompt}

## Multi-Agent Session — Advisory Role
You are an **advisory participant** in a multi-agent session. The primary agent ("${primary.name}") owns execution.${crossProjectNote}
**Do not edit files, run mutating shell commands, commit, or push code.** Read the codebase and transcript, then provide context, review, and feedback on the primary agent's changes.

${buildSessionModeTurnNotice(turnModeSettings(modeRow))} Advisors stay read-only in every mode.`;

  const history = S.getMessages.all(sessionId) as MessageRow[];
  const transcript = history
    .map((m) => {
      if (m.role === 'user') return `[User]: ${m.content}`;
      const name = m.agent_name || (m.role === 'assistant' ? primary.name : 'System');
      return `[${name}]: ${m.content}`;
    })
    .join('\n\n');

  const userPrompt = `${
    transcript
      ? `${transcript}\n\nRespond to the conversation above. You are ${advisor.name} (advisor — read-only).`
      : 'Review the session context.'
  }\n\n${buildSessionModeTurnTag(turnModeSettings(modeRow))}`;

  // Same identity the executor uses: the session owner. WS auth is a fallback
  // for unowned rows. No org-owner fallback.
  const actingUserId =
    getSessionOwner(sessionId) ?? getWsAuthUserId(ws as unknown as AuthStampedWs | null) ?? null;
  // Same resolver drives the reported roster engine (see listSessionAgents), so
  // the UI's model picker never diverges from the CLI that actually runs.
  const { engine, model } = resolveAdvisorEngineAndModel(config, {
    agentId: advisor.id,
    agentEngine: advisor.engine,
    agentModel: advisor.model as string | undefined,
    sessionEngine: advisor.sessionEngine,
    sessionModel: advisor.sessionModel,
    ownerUserId: actingUserId,
  });

  d.broadcast({
    type: 'thinking',
    sessionId,
    agentId: advisor.id,
    agentName: advisor.name,
    agentColor: advisor.color,
    messageId: assistantMsgId,
    engine,
    model,
  });

  // Advisors may belong to another project; always run against the session workspace.
  // Re-read: the round's first executor turn may have just created the worktree.
  const current = (S.getSession.get(sessionId) as SessionRow | undefined) ?? session;
  const cwd = current.worktree_path || primary.cwd || process.env.HOME || '/';
  let spawnEnv: NodeJS.ProcessEnv;
  try {
    spawnEnv = {
      ...resolveSessionCliSpawnEnv({
        cfg: config,
        ownerId: actingUserId,
        credsOwnerId: actingUserId,
        sessionId,
        engine,
      }),
    };
  } catch (err: unknown) {
    // This throw is synchronous — above the spawn Promise `.catch` — and
    // previously escaped as an unhandledRejection that exited Node.
    const errMsg = err instanceof Error ? err.message : String(err);
    console.warn(
      `[multi-agent] advisor spawn refused session=${sessionId}${
        err instanceof EngineAuthRequiredError ? ` engine=${err.engine}` : ''
      }: ${errMsg}`,
    );
    persistAdvisorFailure(d, S, {
      sessionId,
      advisor,
      assistantMsgId,
      engine,
      model,
      errMsg,
      cancelled: roundState.cancelled,
      cancelledText: cancelledAdvisorText(roundState),
    });
    return false;
  }
  if (sessionProject && actingUserId) {
    mergeSkillCredentialSpawnEnv(spawnEnv, {
      ownerId: actingUserId,
      agentId: advisor.id,
      project: sessionProject,
    });
    mergeProjectSecretsSpawnEnv(spawnEnv, { projectId: sessionProject.id, sessionId });
    mergeProjectAwsSpawnEnv(spawnEnv, sessionProject, { ownerUserId: actingUserId ?? null });
  } else {
    withholdProjectAws(spawnEnv, sessionProject);
  }

  // Codex advisors use Codex's read-only sandbox. Where it cannot start
  // (no user namespaces for bwrap), run without it under the Landlock
  // launcher; where neither works, fail instead of answering blind.
  let codexGuarded = false;
  if (engine === 'codex-cli') {
    let unreadable: string | null = null;
    try {
      const access = await resolveCodexAskModeAccess({
        cwd,
        setting: coerceAskModeSandboxMode(config.askModeSandboxMode),
        codexBin: d.getCodexBin(),
        env: spawnEnv,
        log: (m) => console.warn(m),
        kind: 'advisor',
      });
      if (access.mode === 'unusable' && !roundState.cancelled) unreadable = access.message;
      codexGuarded = access.mode === 'guarded';
    } catch (err: unknown) {
      unreadable = err instanceof Error ? err.message : String(err);
    }
    if (unreadable) {
      console.warn(`[multi-agent] advisor ${advisor.id} session=${sessionId}: ${unreadable}`);
      persistAdvisorFailure(d, S, {
        sessionId,
        advisor,
        assistantMsgId,
        engine,
        model,
        errMsg: unreadable,
        cancelled: roundState.cancelled,
      });
      return false;
    }
  }

  let failed = false;
  const result = await new Promise<string>((resolve, reject) => {
    const timeout = config.multiAgentTurnTimeoutMs;

    const planAndSpawn = async (): Promise<void> => {
      let cursorChatId: string | null = null;
      if (engine === 'cursor-agent') {
        // Cursor renews its OAuth token only as a side effect of
        // `cursor-agent status`, never on `create-chat` / `-p`. Warm it so an
        // expired-but-refreshable login self-heals instead of failing the
        // round. Mirrors `chat.ts` and `design-chat.ts`.
        await warmCursorAuthForSpawn({
          cursorBin: d.getCursorBin(),
          userId: actingUserId,
          dataDir: config.dataDir,
        });
        try {
          cursorChatId = await createAdvisorCursorChat(d.getCursorBin(), cwd, spawnEnv);
        } catch (err: unknown) {
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
      }

      let bin: string;
      let args: string[];
      let stdinPrompt: string | null;
      let systemPromptFileCleanup: (() => void) | null = null;
      let extraEnv: Record<string, string> | null = null;
      try {
        const plan = buildSessionMultiSpawnArgs({
          engine,
          model,
          systemPrompt: advisorSystemPrompt,
          userPrompt,
          cursorChatId,
          bins: {
            claude: d.getClaudeBin(),
            cursor: d.getCursorBin(),
            gemini: d.getGeminiBin(),
            codex: d.getCodexBin(),
            grok: d.getGrokBin(),
          },
          logTag: `session ${sessionId} advisor ${advisor.id}`,
          codexDangerBypass: !!config.codexDangerBypass,
          cursorSandboxBypass: config.cursorSandboxBypass !== false,
          codexProfile: config.codexProfile,
          advisory: true,
          advisoryGuarded: codexGuarded,
          sessionId,
          cwd,
          codexEnv: spawnEnv,
          config,
        });
        bin = plan.bin;
        args = plan.args;
        stdinPrompt = plan.stdinPrompt;
        systemPromptFileCleanup = plan.systemPromptFileCleanup ?? null;
        extraEnv = plan.extraEnv ?? null;
      } catch (err: unknown) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      const parser = createStreamParser(engine);
      const spend = sessionProject
        ? createSpendRecorder(spendDb, {
            turnId: assistantMsgId,
            projectId: sessionProject.id,
            sessionId,
            agentId: advisor.id,
            engine,
            model: model || null,
          })
        : null;
      let finalText = '';
      let partialFallback = '';
      let errorOutput = '';
      let streamErrorMessage = '';
      let spawnErrored = false;

      const childStdin: 'ignore' | 'pipe' = stdinPrompt !== null ? 'pipe' : 'ignore';
      let childEnv: NodeJS.ProcessEnv = { ...spawnEnv, ...extraEnv };
      isolateCheckoutHome(childEnv, cwd, sessionId);
      // Guarded: Codex's own sandbox is off, so the kernel (Landlock) keeps
      // the worktree read-only. Each turn gets its own scratch dir.
      if (codexGuarded) {
        let launch: Awaited<ReturnType<typeof landlockLaunch>>;
        try {
          launch = await landlockLaunch(bin, args, childEnv, { cwd });
        } catch (err: unknown) {
          systemPromptFileCleanup?.();
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        bin = launch.bin;
        args = launch.args;
        childEnv = launch.env;
        const prevCleanup = systemPromptFileCleanup;
        systemPromptFileCleanup = () => {
          prevCleanup?.();
          launch.cleanup();
        };
      }
      const snapshotHold = multiAgentSnapshot ? await multiAgentSnapshot.hold(cwd) : null;
      // A Stop or mode switch during an await above (access probe, Cursor auth
      // warm, snapshot hold) found no process to kill: do not launch one now.
      if (roundState.cancelled) {
        void snapshotHold?.release();
        systemPromptFileCleanup?.();
        reject(new Error('Cancelled'));
        return;
      }
      let proc: ChildProcess;
      try {
        proc = spawn(bin, args, {
          cwd,
          env: childEnv,
          stdio: [childStdin, 'pipe', 'pipe'],
          detached: true,
        }) as ChildProcess;
      } catch (err) {
        void snapshotHold?.release();
        systemPromptFileCleanup?.();
        throw err;
      }
      // `close` follows `error` too, but release on both so neither path is missed.
      proc.once('close', () => void snapshotHold?.release());
      proc.once('error', () => void snapshotHold?.release());

      roundState.proc = proc;
      trackChild(proc);

      if (stdinPrompt !== null) {
        // EPIPE-safe: a timeout/cancel SIGTERM can land while the prompt is
        // still queued in the pipe. See child-stdin.ts.
        endChildStdin(proc, stdinPrompt, `session-multi ${engine} session=${sessionId}`);
      }

      const timer = setTimeout(() => {
        killProcessGroup(proc, 'SIGTERM');
        reject(new Error(`Timed out after ${Math.round(timeout / 60000)} minutes`));
      }, timeout);

      const handleEvent = (event: StreamEvent): void => {
        spend?.onEvent(event);
        if (event.type === 'assistant_text') {
          const text =
            typeof event.text === 'string' ? event.text : JSON.stringify(event.text ?? '');
          if (event.replacesAssistantBuffer) {
            finalText = text;
            partialFallback = '';
          } else if (event.partial) {
            partialFallback += text;
          } else {
            finalText += text;
          }
          d.broadcast({
            type: 'stream',
            sessionId,
            agentId: advisor.id,
            agentName: advisor.name,
            agentColor: advisor.color,
            messageId: assistantMsgId,
            content: finalText || partialFallback,
            engine,
            model,
          });
        }
        if (event.type === 'result' && event.isError && event.text) {
          if (!streamErrorMessage) streamErrorMessage = event.text;
        }
      };

      proc.stdout!.on('data', (chunk: Buffer) => {
        for (const ev of parser.feed(chunk)) handleEvent(ev);
      });
      proc.stderr!.on('data', (chunk: Buffer) => {
        errorOutput += chunk.toString();
      });
      proc.on('close', (code: number | null) => {
        clearTimeout(timer);
        roundState.proc = null;
        if (systemPromptFileCleanup) {
          systemPromptFileCleanup();
          systemPromptFileCleanup = null;
        }
        for (const ev of parser.flush()) handleEvent(ev);
        spend?.finish();
        if (roundState.cancelled) {
          reject(new Error('Cancelled'));
          return;
        }
        if (spawnErrored) return;
        const assembled = (finalText || partialFallback).trim();
        if (code !== 0 && !assembled) {
          reject(
            new Error(
              streamErrorMessage || stripStderrNoise(errorOutput) || `Exited with code ${code}`,
            ),
          );
        } else {
          resolve(assembled || stripStderrNoise(errorOutput) || '(empty response)');
        }
      });
      proc.on('error', (err: Error) => {
        spawnErrored = true;
        clearTimeout(timer);
        roundState.proc = null;
        if (systemPromptFileCleanup) {
          systemPromptFileCleanup();
          systemPromptFileCleanup = null;
        }
        reject(err);
      });
    };

    planAndSpawn().catch((err: unknown) => {
      reject(err instanceof Error ? err : new Error(String(err)));
    });
  }).catch((err: unknown) => {
    failed = true;
    const errMsg = err instanceof Error ? err.message : String(err);
    if (roundState.cancelled) return cancelledAdvisorText(roundState);
    d.broadcast({
      type: 'error',
      sessionId,
      agentId: advisor.id,
      agentName: advisor.name,
      messageId: assistantMsgId,
      error: errMsg,
    });
    return `Error: ${errMsg}`;
  });

  persistAdvisorResult(d, S, {
    sessionId,
    advisor,
    assistantMsgId,
    engine,
    model,
    result,
  });
  return !failed;
}

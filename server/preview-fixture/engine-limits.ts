/**
 * Project Engine Limits: what a session, a Finalize run, a review and an epic's
 * manager do when Claude Code reaches its API spend limit. Nothing here is written
 * as it should look: every sample is a real chat turn, Finalize run, review or
 * wake-up with the stand-in CLIs, and only time and the scripted checks are made up.
 *
 * "No other engine" in a sample of the Owner means that the session has seen the
 * other engines give out too. Phrases to try by hand are in `fake-agent-cli.sh` and
 * `fake-codex-cli.sh`; the plain member has no login but Claude Code's.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import config from '../config.js';
import { getDb, getStmts } from '../db.js';
import { failoverChainFor } from '../engine-failover.js';
import { EPIC_MANAGER_IDLE_MS, EpicManager } from '../epic-manager.js';
import { createInSessionReviewer } from '../finalize/in-session-reviewer.js';
import { runJobPhase } from '../finalize/job-runner.js';
import {
  buildInSessionReviewerDeps,
  buildOrchestratorDeps,
} from '../finalize/orchestrator-deps.js';
import { runFinalize } from '../finalize/orchestrator.js';
import type { SpawnedStep, SpawnStepFn } from '../finalize/step-runner.js';
import { addProjectMember } from '../project-members-store.js';
import { linkCardToEpic } from '../routes/board.js';
import { sessionEngineOutForOwner } from '../session-engine-out.js';
import {
  parseExhaustedEngines,
  recordExhaustedEngine,
  serializeExhaustedEngines,
  type ExhaustedEngineMap,
} from '../session-failover-memory.js';
import type {
  ChatMessage,
  KanbanCardRow,
  KanbanColumnRow,
  KanbanEpicRow,
  MessageRow,
  Project,
  RouteDeps,
  SessionRow,
} from '../types.js';
import { createCheckout } from './bulk/create-hub.js';
import { BULK_USERS } from './bulk/projects.js';
import { commit, git } from './collisions.js';
import { hostFixtureCheckout } from './repository.js';
import type { HubRequest } from './seed.js';

export const ENGINE_LIMITS_PROJECT = {
  id: 'engine-limits',
  name: 'Engine Limits',
  color: '#F97316',
  icon: '🪫',
};

export const ENGINE_LIMITS_SESSIONS = {
  switched: 'Name the harbor on the map',
  fixStopped: 'Alert before high water',
  fixSwitched: 'Alert before low water',
  reviewSwitched: 'Explain the alert colors',
  manager: 'Epic: Tide alerts',
} as const;

const FILE = 'docs/high-water.md';
/** Goes into the failed check's output, and so into the fix turn. */
const FIX_TURN_PHRASE = 'Sample: the fix turn will reach the usage limit.';
/** Goes into the change, and so into the review. */
const REVIEW_PHRASE = 'Sample: the reviewer will reach the usage limit.';
const HOUR = 60 * 60_000;

interface SeedOptions {
  request: HubRequest;
  routeDeps: RouteDeps;
  projectId?: string;
  /** The member without any engine but Claude Code; null where there is none. */
  memberId?: string | null;
}

/** Does nothing when the project is there already. */
export async function seedFixtureEngineLimits(opts: SeedOptions): Promise<void> {
  const { request, routeDeps } = opts;
  const projectId = opts.projectId ?? ENGINE_LIMITS_PROJECT.id;
  const memberId = opts.memberId === undefined ? BULK_USERS.user.id : opts.memberId;
  const db = getDb();
  const stmts = getStmts();
  const call = async <T>(method: 'GET' | 'POST' | 'PUT', url: string, json?: unknown) => {
    const res = await request(method, url, json === undefined ? undefined : { json });
    if (res.status >= 300) {
      throw new Error(
        `Preview fixture: ${method} ${url}: ${res.status} ${JSON.stringify(res.body)}`,
      );
    }
    return res.body as T;
  };

  const projects = await call<Array<{ id: string }>>('GET', '/api/projects');
  if (projects.some((p) => p.id === projectId)) return;

  // Signs the Owner in to the stand-ins.
  await call('PUT', '/api/auth/me/codex-auth', { apiKey: 'preview-stand-in' });
  await call('PUT', '/api/auth/me/grok-auth', { apiKey: 'preview-stand-in' });

  const cwd = path.join(config.dataDir, 'fixture-checkouts', projectId);
  if (!existsSync(path.join(cwd, '.git'))) createCheckout(cwd, ENGINE_LIMITS_PROJECT.name);
  await commit(cwd, 'refs/heads/main', 'refs/heads/main^0', 'Add CI', {
    '.agent-hub/ci.yaml':
      'version: 2\non: [finalize]\njobs:\n  docs:\n    runs-on: host\n    retries: 0\n    steps:\n      - name: Check the docs\n        run: docs\n',
  });
  await git(cwd, ['reset', '--hard', '--quiet']);
  await call('POST', '/api/projects', {
    ...{ ...ENGINE_LIMITS_PROJECT, id: projectId, cwd },
    commands: { install: 'true' },
  });
  for (const role of ['dev', 'reviewer']) {
    await call('POST', '/api/agents', {
      ...{ id: `${projectId}-${role}`, projectId, role, engine: 'claude-code' },
      name: `${ENGINE_LIMITS_PROJECT.name} ${role === 'dev' ? 'Dev' : 'Reviewer'}`,
    });
  }
  await hostFixtureCheckout({ request, projectId });
  const agentId = `${projectId}-dev`;

  const sessionRow = (id: string) => stmts.getSession.get(id) as SessionRow;
  const messages = (id: string) => stmts.getMessages.all(id) as MessageRow[];
  const noticeKinds = (id: string) =>
    messages(id).flatMap((m) => {
      const kind = m.role === 'system' && m.metadata ? JSON.parse(m.metadata).kind : null;
      return typeof kind === 'string' ? [kind] : [];
    });
  const newSession = async (name: string): Promise<string> => {
    const { id } = await call<{ id: string }>('POST', `/api/agents/${agentId}/sessions`, { name });
    // Nothing starts Finalize or pushes here by itself.
    stmts.updateSessionFinalizeAutomation.run('manual', id);
    return id;
  };
  /** The session has seen every engine but its own give out. */
  const noOtherEngine = (id: string): void => {
    const resetAt = Date.now() + 365 * 24 * HOUR;
    const others = failoverChainFor('claude-code').filter((e) => e !== 'claude-code');
    const marks = others.reduce<ExhaustedEngineMap>(
      (map, engine) => recordExhaustedEngine(map, engine, Date.now(), resetAt),
      {},
    );
    stmts.updateSessionFailoverExhausted.run(serializeExhaustedEngines(marks), id);
  };

  const switched = async (): Promise<void> => {
    const id = await newSession(ENGINE_LIMITS_SESSIONS.switched);
    await routeDeps.handleChat(null, {
      ...{ type: 'chat', agentId, sessionId: id },
      content: 'Name the harbor on the map, and reach the usage limit on the way.',
    } as ChatMessage);
    await until('the switch to Codex', () =>
      messages(id).some((m) => m.role === 'assistant' && m.engine === 'codex-cli'),
    );
    await until('the end of the Codex turn', () => !routeDeps.activeProcesses.has(id));
    // It happened seven hours ago, which is longer than a mark without a date lasts.
    const marks = parseExhaustedEngines(sessionRow(id).failover_exhausted_engines);
    for (const mark of Object.values(marks)) mark.at -= 7 * HOUR;
    stmts.updateSessionFailoverExhausted.run(serializeExhaustedEngines(marks), id);
    db.prepare(
      "UPDATE messages SET created_at = datetime(created_at, '-7 hours') WHERE session_id = ?",
    ).run(id);
  };

  const finalize = async (
    name: string,
    sample: { text: string; failsUntilFixed: boolean; realReview: boolean; alone?: boolean },
  ): Promise<void> => {
    const id = await newSession(name);
    if (sample.alone) noOtherEngine(id);
    const board = await call<{ columns: KanbanColumnRow[] }>(
      ...(['GET', `/api/projects/${projectId}/board`] as const),
    );
    const { id: cardId } = await call<{ id: string }>(
      ...(['POST', `/api/projects/${projectId}/board/cards`] as const),
      {
        ...{ title: name, description: sample.text, session_id: id },
        column_id: board.columns.find((c) => c.name === 'In Progress')!.id,
      },
    );
    await call('POST', `/api/sessions/${id}/workspace/ensure`);
    const { worktree_path: worktree, worktree_branch: branch, owner_user_id } = sessionRow(id);
    if (!worktree || !branch) throw new Error(`Preview fixture: "${name}" has no worktree`);
    await mkdir(path.join(worktree, 'docs'), { recursive: true });
    await writeFile(path.join(worktree, FILE), `# ${name}\n\n${sample.text}\n`);
    await git(worktree, ['add', '--', FILE]);
    await git(worktree, [
      ...['-c', 'user.name=Engine Limits Dev', '-c', 'user.email=dev@agent-hub.invalid'],
      ...['commit', '--quiet', '-m', name],
    ]);

    const spawnStep = (() => {
      const fails =
        sample.failsUntilFixed &&
        !readFileSync(path.join(worktree, FILE), 'utf8').includes('names the harbor');
      const line = fails
        ? `FAIL ${FILE}: the alert does not name the harbor. ${FIX_TURN_PHRASE}`
        : 'The docs are complete.';
      const child: SpawnedStep = {
        stdout: Readable.from([`${line}\n`]),
        stderr: null,
        on(event: string, listener: (arg: never) => void) {
          if (event === 'close')
            setTimeout(() => (listener as (c: number) => void)(fails ? 1 : 0), 20);
          return child;
        },
        kill: () => true,
      };
      return child;
    }) as SpawnStepFn;

    const card = stmts.getKanbanCard.get(cardId) as KanbanCardRow;
    const review = createInSessionReviewer(buildInSessionReviewerDeps(routeDeps));
    const outcome = await runFinalize(
      {
        ...buildOrchestratorDeps(routeDeps, card, projectId),
        // Nothing is pushed: the run stays where it is ready to push.
        pushAndCreatePr: () => new Promise(() => {}),
        runRebasePhase: async () => ({
          ...{ kind: 'success', rebaseKind: 'noop', requiredFix: false },
          ...{ conflictsDispatchedCount: 0, activeSecondsBilled: 0 },
        }),
        runReviewer: sample.realReview
          ? review
          : async () => ({ verdict: 'approved', threads: [] }),
        runJobPhase: (deps, args) => runJobPhase({ ...deps, spawnStep }, args),
        emitRunSummary: async () => null,
      },
      {
        card,
        project: routeDeps.findProject(projectId) as Project,
        ...{ branch, headSha: await git(worktree, ['rev-parse', 'HEAD']), baseBranch: 'main' },
        ...{ worktreePath: worktree, sessionId: id, triggerSource: 'agent_block' },
        triggeredByUserId: owner_user_id ?? 'preview-fixture',
        ...{ authorName: 'Engine Limits Dev', authorEmail: 'dev@agent-hub.invalid' },
      },
    );
    const expected = sample.alone ? 'fix_engine_error' : 'ready_to_push';
    const ended = outcome.kind === 'failed' ? outcome.failureReason : outcome.kind;
    if (ended !== expected) {
      throw new Error(`Preview fixture: "${name}" ended as ${JSON.stringify(outcome)}`);
    }
  };

  const manager = async (): Promise<void> => {
    const id = await newSession(ENGINE_LIMITS_SESSIONS.manager);
    noOtherEngine(id);
    const board = await call<{ id?: string; board?: { id: string }; columns: KanbanColumnRow[] }>(
      ...(['GET', `/api/projects/${projectId}/board`] as const),
    );
    const boardId = board.board?.id ?? board.columns[0]!.board_id;
    const epicId = randomUUID();
    stmts.createKanbanEpic.run(
      ...[epicId, boardId, 'Tide alerts', 'Warn people before the water comes.', '#F97316', 0],
      null,
    );
    const columns = new Map(board.columns.map((c) => [c.id, c.name]));
    for (const [title, column] of [
      ['Send the alert by email', 'In Progress'],
      ['Choose the harbor', 'To Do'],
    ]) {
      const { id: cardId } = await call<{ id: string }>(
        ...(['POST', `/api/projects/${projectId}/board/cards`] as const),
        { title, column_id: board.columns.find((c) => c.name === column)!.id },
      );
      linkCardToEpic(stmts, { cardId, boardId, epicId });
    }
    stmts.updateSessionMode.run('orchestrate', id);
    stmts.updateSessionLinkedEpic.run(epicId, id);
    stmts.setEpicManagerSession.run(id, epicId);
    db.prepare('UPDATE kanban_epics SET autonomous = 1 WHERE id = ?').run(epicId);

    // The Hub's own manager code on a clock that can be turned.
    let clock = Date.now();
    let wakes = 0;
    let timers: Array<{ fn: () => void }> = [];
    const epicManager = new EpicManager({
      ...{ stmts, db, broadcast: () => {}, persistSystemMessage: () => {} },
      ...{ cancelAutoStarts: () => {}, setSessionOwner: () => {} },
      dispatchChat: (msg) => {
        wakes += 1;
        return routeDeps.handleChat(null, {
          ...msg,
          content: `${String(msg.content)}\n\nSample: you will reach the usage limit.`,
        } as unknown as ChatMessage);
      },
      isSessionBusy: (sessionId) => routeDeps.activeProcesses.has(sessionId),
      managerEngineOut: (session) => sessionEngineOutForOwner(config, session, clock),
      now: () => clock,
      setTimer: (fn) => {
        const timer = { fn };
        timers.push(timer);
        return timer;
      },
      clearTimer: (timer) => (timers = timers.filter((t) => t !== timer)),
    });
    const tick = (): void => {
      const epic = stmts.getKanbanEpic.get(epicId) as KanbanEpicRow;
      const cards = stmts.getKanbanCardsByEpic.all(epicId) as KanbanCardRow[];
      epicManager.observeCards(epic, cards, Object.fromEntries(columns));
      for (const { fn } of timers.splice(0)) fn();
    };
    epicManager.kickoff(
      projectId,
      stmts.getKanbanEpic.get(epicId) as KanbanEpicRow,
      sessionRow(id).owner_user_id ?? '',
    );
    tick();
    await until('the stop of the epic manager', () =>
      noticeKinds(id).includes('engine_failover_unavailable'),
    );
    await until('the end of the manager turn', () => !routeDeps.activeProcesses.has(id));
    for (let i = 0; i < 3; i++) {
      clock += EPIC_MANAGER_IDLE_MS + 60_000;
      tick();
    }
    if (wakes !== 1) throw new Error(`Preview fixture: the epic manager was woken ${wakes} times`);
  };

  const fix = { failsUntilFixed: true, realReview: false };
  await Promise.all([
    switched(),
    finalize(ENGINE_LIMITS_SESSIONS.fixStopped, {
      ...{ text: 'The app alerts people an hour before high water.', alone: true },
      ...fix,
    }),
    finalize(ENGINE_LIMITS_SESSIONS.fixSwitched, {
      text: 'The app alerts people an hour before low water.',
      ...fix,
    }),
    finalize(ENGINE_LIMITS_SESSIONS.reviewSwitched, {
      text: `Red means now, yellow means within the hour.\n\n${REVIEW_PHRASE}`,
      ...{ failsUntilFixed: false, realReview: true },
    }),
    manager(),
  ]);
  if (memberId) addProjectMember(projectId, memberId, null);
}

async function until(what: string, done: () => boolean): Promise<void> {
  const giveUpAt = Date.now() + 90_000;
  while (!done()) {
    if (Date.now() > giveUpAt) throw new Error(`Preview fixture: waited too long for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

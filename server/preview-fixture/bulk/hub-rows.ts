/**
 * The rows of a Hub that has been in use for a year: written straight to the
 * tables, because thousands of requests would take minutes.
 *
 * Everything is over. No run, environment, turn or epic is going on, so the
 * Hub's own jobs find nothing to resume, stop or push.
 */
import { deriveCardPrefix } from '../../kanban-short-id.js';
import type { FinalizeQaCaseOutcome, FinalizeQaOutcome } from '../../../shared/utils/finalizeQa.js';
import type { FinalizeQaProgress } from '../../../shared/utils/finalizeQaProgress.js';
import {
  BULK_COLLEAGUES,
  BULK_LANDMARKS,
  BULK_PROJECTS,
  BULK_USERS,
  LONG_SESSIONS,
  bulkAgentId,
  type BulkProject,
} from './projects.js';
import {
  writeFinalizeChecksRoundTimeline,
  writeFinalizeQaRoundTimeline,
  writeFinalizeReadyToPushTimeline,
  writeFinalizeRebaseResultTimeline,
  writeFinalizeReviewRoundTimeline,
  writeFinalizeRunStartedTimeline,
  writeFinalizeRunTerminalTimeline,
  type ChecksRoundStepSnapshot,
  type TimelineMessageDeps,
} from '../../finalize/timeline-message.js';
import { random, type Random } from './random.js';
import type { Row } from './row-writer.js';
import {
  capitalized,
  changeTitle,
  createTextPool,
  mixedContent,
  RTL_TITLE,
  sentences,
  topic,
  type TextPool,
} from './text.js';

/**
 * Every table that is written, and what its rows are useless without. Anything
 * else a row sets is left out when the schema does not have it.
 */
export const BULK_TABLES = {
  kanban_boards: ['id', 'project_id', 'name'],
  kanban_columns: ['id', 'board_id', 'name', 'position'],
  kanban_epics: ['id', 'board_id', 'name'],
  kanban_cards: ['id', 'column_id', 'board_id', 'title', 'position', 'created_at'],
  kanban_card_comments: ['id', 'card_id', 'author', 'content'],
  kanban_card_blockers: ['id', 'card_id', 'blocked_by_card_id'],
  wiki_pages: ['id', 'project_id', 'title', 'slug', 'content', 'category'],
  sessions: ['id', 'agent_id', 'name', 'owner_user_id', 'created_at', 'updated_at'],
  messages: ['id', 'session_id', 'role', 'content', 'created_at'],
  session_events: ['parent_kind', 'parent_id', 'seq', 'event_type', 'payload'],
  finalize_runs: ['id', 'session_id', 'project_id', 'status', 'started_at', 'ended_at'],
  finalize_review_rounds: ['id', 'run_id', 'project_id', 'round', 'verdict', 'created_at'],
  finalize_review_findings: ['id', 'round_id', 'run_id', 'project_id', 'file_path', 'body'],
  finalize_run_job_attempts: ['run_id', 'job_id', 'round', 'state'],
  finalize_run_steps: ['run_id', 'step_index', 'name', 'state'],
  finalize_metrics: ['project_id', 'metric_name', 'value', 'run_id', 'observed_at'],
  finalize_qa_environments: ['id', 'run_id', 'project_id', 'head_sha', 'status', 'cleanup'],
  finalize_qa_plans: ['family_run_id', 'project_id', 'status', 'plan_id'],
  finalize_qa_rounds: ['run_id', 'recorded_at', 'project_id', 'progress'],
  qa_plans: ['id', 'project_id', 'title', 'kind', 'status'],
  qa_cases: ['id', 'plan_id', 'title'],
  qa_runs: ['id', 'plan_id', 'iteration', 'status', 'finalize_environment_id'],
  qa_results: ['id', 'run_id', 'case_id', 'verdict'],
} as const;

export type BulkTable = keyof typeof BULK_TABLES;
type Write = (table: BulkTable, row: Row) => void;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/**
 * Nothing is newer than this. What the Hub does with work of the last hours
 * (reminders, retries, "just finished" notices) is left to the small sample.
 */
const NEWEST = DAY;
/** Between the ends of two runs of a session, longer than any run takes. */
const RUN_SLOT = 75 * MINUTE;

interface Session {
  id: string;
  name: string;
  owner: string;
  agentKey: string;
  createdAt: number;
  /** The last turn. Its Finalize runs follow, one after the other. */
  talkedUntil: number;
  updatedAt: number;
  runs: number;
}

interface Card {
  id: string;
  title: string;
  sessionId: string | null;
}

interface Context {
  seed: number;
  now: number;
  write: Write;
  text: TextPool;
}

const sqlTime = (at: number) => new Date(at).toISOString().replace('T', ' ').slice(0, 19);

/** Most are recent, and the oldest is a year old. */
const someTimeAgo = (r: Random, now: number) =>
  now - NEWEST - Math.floor(r.next() ** 2 * 365 * DAY);

/** Most are short, a few are very long. */
const textLength = (r: Random, usual: number, longest: number) =>
  r.chance(0.02) ? r.int(usual * 4, longest) : Math.floor(usual * (0.2 + 1.6 * r.next()));

function ownerOf(r: Random, project: BulkProject): string {
  const who = r.weighted({ owner: 50, admin: 22, user: 18, colleague: 10 });
  if (project.members) return who === 'owner' ? BULK_USERS.owner.id : BULK_USERS.admin.id;
  return who === 'colleague' ? r.pick(BULK_COLLEAGUES).id : BULK_USERS[who].id;
}

function writeSessions(ctx: Context, project: BulkProject): Session[] {
  const { now, write } = ctx;
  const r = random(ctx.seed, `${project.id}:sessions`);
  const has = (key: string) => project.agents.some((a) => a.key === key);
  const special = project.id === BULK_PROJECTS[0]!.id;
  const names = special
    ? [
        ...LONG_SESSIONS.map((s) => s.name),
        BULK_LANDMARKS.longestMessage,
        BULK_LANDMARKS.mixedSession,
        RTL_TITLE,
      ]
    : [];
  // The named sessions have none, so that they end with what they are named after.
  const runs = Array.from({ length: project.sessions }, () => 0);
  for (let i = 0; i < project.finalizeRuns; i++) runs[r.int(names.length, runs.length - 1)]! += 1;
  return Array.from({ length: project.sessions }, (_, i): Session => {
    const id = r.uuid();
    const agentKey = !names[i] && has('docs') && r.chance(0.08) ? 'docs' : 'dev';
    let createdAt = names[i] ? now - (12 + i) * DAY : someTimeAgo(r, now);
    let talkedUntil = names[i]
      ? now - NEWEST - i * 60 * MINUTE
      : createdAt + r.int(20, 800) * MINUTE;
    const late = talkedUntil + runs[i]! * RUN_SLOT - (now - NEWEST);
    if (late > 0) {
      const earlier = late + r.int(0, 36_000) * 1000;
      createdAt -= earlier;
      talkedUntil -= earlier;
    }
    const session: Session = {
      id,
      name: names[i] ?? changeTitle(r),
      // Owned by the Owner, so that the extremes are in the list they start with.
      owner: names[i] ? BULK_USERS.owner.id : ownerOf(r, project),
      agentKey,
      createdAt,
      talkedUntil,
      updatedAt: talkedUntil + runs[i]! * RUN_SLOT,
      runs: runs[i]!,
    };
    write('sessions', {
      id,
      agent_id: bulkAgentId(project.id, agentKey),
      name: session.name,
      owner_user_id: session.owner,
      created_at: sqlTime(session.createdAt),
      updated_at: sqlTime(session.updatedAt),
      // Archived today: the Hub deletes a session a day after it was archived.
      deleted_at: !names[i] && r.chance(0.02) ? sqlTime(now - r.int(10, 600) * MINUTE) : null,
    });
    return session;
  });
}

/** What a reply is drawn from: the calls, then its text, which the chat takes from here too. */
function writeReplyEvents(
  ctx: Context,
  r: Random,
  message: { id: string; content: string; at: number },
  calls: number,
): void {
  const { id: messageId, at } = message;
  let seq = 0;
  const add = (event: { type: string; [key: string]: unknown }) =>
    ctx.write('session_events', {
      parent_kind: 'message',
      parent_id: messageId,
      seq: ++seq,
      event_type: event.type,
      payload: JSON.stringify(event),
      timestamp: sqlTime(at),
    });
  for (let i = 0; i < calls; i++) {
    const toolUseId = `bulk-${messageId}-${i}`;
    const tool = r.weighted({ Bash: 40, Read: 30, Grep: 15, Edit: 15 });
    const file = `src/${r.hex(4)}/${r.hex(6)}.ts`;
    const input = {
      Bash: { command: `npm test -- ${file}`, description: 'Run the tests of one file' },
      Read: { file_path: file },
      Grep: { pattern: r.hex(5), path: 'src' },
      Edit: { file_path: file, old_string: sentences(r, 1), new_string: sentences(r, 1) },
    }[tool];
    const output = tool === 'Edit' ? 'Updated.' : ctx.text.output(r, textLength(r, 300, 20_000));
    add({ type: 'tool_use', id: toolUseId, tool, input });
    add({ type: 'tool_result', toolUseId, output, isError: r.chance(0.04) });
  }
  add({ type: 'assistant_text', text: message.content, partial: false });
  add(resultEvent(ctx, messageId));
}

/** Most runs report a cost; some, as Cursor's, report neither cost nor tokens. */
function resultEvent(ctx: Context, messageId: string) {
  const r = random(ctx.seed, `${messageId}:result`);
  const priced = r.chance(0.9);
  return {
    type: 'result',
    text: '',
    durationMs: r.int(5_000, 900_000),
    costUsd: priced ? r.int(20_000, 6_000_000) / 1_000_000 : null,
    numTurns: priced ? r.int(1, 60) : null,
    isError: false,
    stopReason: null,
    inputTokens: priced ? r.int(200, 40_000) : null,
    outputTokens: priced ? r.int(100, 30_000) : null,
  };
}

function writeMessages(ctx: Context, project: BulkProject, sessions: readonly Session[]): void {
  const r = random(ctx.seed, `${project.id}:messages`);
  const lengths = new Map<string, number>(LONG_SESSIONS.map((s) => [s.name, s.messages]));
  for (const session of sessions) {
    const long = lengths.get(session.name);
    const count = long ?? 2 * (r.chance(0.02) ? r.int(20, 110) : r.int(1, 3));
    const step = (session.talkedUntil - session.createdAt) / count;
    for (let i = 0; i < count; i++) {
      const asked = i % 2 === 0;
      const at = Math.floor(session.createdAt + step * (i + 1));
      const id = r.uuid();
      let content = ctx.text.markdown(
        r,
        asked ? textLength(r, 160, 4000) : textLength(r, 420, 12_000),
      );
      if (asked && i === 0) content = `${session.name}.\n\n${content}`;
      if (i === 1 && session.name === BULK_LANDMARKS.longestMessage) {
        content = ctx.text.output(r, 400_000);
      }
      if (session.name === BULK_LANDMARKS.mixedSession) content = mixedContent(r);
      ctx.write('messages', {
        id,
        session_id: session.id,
        role: asked ? 'user' : 'assistant',
        content,
        created_at: sqlTime(at),
      });
      if (!asked && r.chance(0.66)) {
        writeReplyEvents(ctx, r, { id, content, at }, r.chance(0.02) ? r.int(20, 90) : r.int(1, 7));
      }
    }
  }
}

const LABELS = [
  'bug',
  'ui',
  'api',
  'reports',
  'import',
  'performance',
  'docs',
  'phone',
  'security',
];
const PRIORITIES = { low: 15, medium: 55, high: 25, urgent: 5 } as const;

function writeBoard(ctx: Context, project: BulkProject, sessions: readonly Session[]): Card[] {
  const { now, write, text } = ctx;
  const r = random(ctx.seed, `${project.id}:board`);
  const boardId = r.uuid();
  write('kanban_boards', {
    id: boardId,
    project_id: project.id,
    name: 'Board',
    card_prefix: deriveCardPrefix(project.id),
  });
  const columns = (
    [
      ['todo', 'To Do'],
      ['progress', 'In Progress'],
      ['done', 'Done'],
      ['canceled', 'Canceled'],
    ] as const
  ).map(([key, name], position) => {
    const id = r.uuid();
    write('kanban_columns', { id, board_id: boardId, name, position });
    return { id, key };
  });

  const epics = Array.from({ length: project.epics }, (_, position) => {
    const id = r.uuid();
    write('kanban_epics', {
      id,
      board_id: boardId,
      name: topic(r),
      description: text.markdown(r, textLength(r, 600, 6000)),
      color: r.pick(['#6366F1', '#22C55E', '#F59E0B', '#EF4444', '#0EA5E9']),
      position,
      created_at: sqlTime(someTimeAgo(r, now)),
    });
    return id;
  });

  const special = project.id === BULK_PROJECTS[0]!.id;
  const cards: Card[] = [];
  let nextSession = 0;
  for (const column of columns) {
    const waiting: string[] = [];
    for (let position = 0; position < project.cards[column.key]; position++) {
      const id = r.uuid();
      const busiest = special && column.key === 'todo' && position === 3;
      const longTitle = special && column.key === 'todo' && position === 4;
      // A card in progress without a session would be put back in To Do.
      const session =
        column.key === 'progress' || (column.key === 'done' && r.chance(0.6))
          ? (sessions[nextSession++] ?? null)
          : null;
      const createdAt = someTimeAgo(r, now);
      const updatedAt = Math.min(createdAt + r.int(1, 20_000) * MINUTE, now - NEWEST);
      let title = session?.name ?? changeTitle(r);
      if (busiest) title = BULK_LANDMARKS.busiestCard;
      if (longTitle) title = `${BULK_LANDMARKS.longTitleStart}: ${sentences(r, 12)}`.slice(0, 700);
      write('kanban_cards', {
        id,
        column_id: column.id,
        board_id: boardId,
        title,
        description: text
          .markdown(r, busiest ? 29_000 : textLength(r, 1100, 14_000))
          .slice(0, 30_000),
        priority: r.weighted(PRIORITIES),
        assignee: column.key === 'todo' ? null : project.agents[0]!.name,
        labels: r.chance(0.6) ? [...new Set([r.pick(LABELS), r.pick(LABELS)])].join(',') : null,
        session_id: session?.id ?? null,
        epic_id: epics.length > 0 && r.chance(0.55) ? r.pick(epics) : null,
        position,
        documented: 1,
        completed_at: column.key === 'done' ? sqlTime(updatedAt) : null,
        created_at: sqlTime(createdAt),
        updated_at: sqlTime(updatedAt),
      });
      cards.push({ id, title, sessionId: session?.id ?? null });
      for (let i = busiest ? 600 : r.chance(0.5) ? r.int(1, 5) : 0; i > 0; i--) {
        write('kanban_card_comments', {
          id: r.uuid(),
          card_id: id,
          author: r.pick(project.agents).name,
          content: text.markdown(r, textLength(r, 160, 5000)),
          created_at: sqlTime(updatedAt - i * MINUTE),
        });
      }
      if (column.key === 'todo') {
        // Only on earlier cards, so there is no circle.
        if (waiting.length > 0 && r.chance(0.2)) {
          write('kanban_card_blockers', {
            id: r.uuid(),
            card_id: id,
            blocked_by_card_id: r.pick(waiting),
          });
        }
        waiting.push(id);
      }
    }
  }
  return cards;
}

const CATEGORIES = {
  architecture: 60,
  conventions: 12,
  troubleshooting: 12,
  'api-docs': 8,
  'test-patterns': 4,
  onboarding: 3,
  general: 1,
} as const;

function writeWiki(ctx: Context, project: BulkProject): void {
  const r = random(ctx.seed, `${project.id}:wiki`);
  const special = project.id === BULK_PROJECTS[0]!.id;
  const named = special ? [BULK_LANDMARKS.longestPage, BULK_LANDMARKS.mixedPage] : [];
  for (let i = 0; i < project.wiki; i++) {
    const title =
      named[i] ?? `${topic(r)} ${r.chance(0.3) ? changeTitle(r).toLowerCase() : `(${i})`}`;
    const body =
      title === BULK_LANDMARKS.mixedPage
        ? mixedContent(r)
        : ctx.text.markdown(
            r,
            title === BULK_LANDMARKS.longestPage ? 450_000 : textLength(r, 4500, 60_000),
          );
    const at = sqlTime(someTimeAgo(r, ctx.now));
    ctx.write('wiki_pages', {
      id: r.uuid(),
      project_id: project.id,
      title,
      slug: `${title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')}-${i}`,
      content: `# ${title}\n\n${body}`,
      category: named[i] ? 'general' : r.weighted(CATEGORIES),
      updated_by: r.pick(['agent', 'user']),
      created_at: at,
      updated_at: at,
    });
  }
}

/** Status and phase of a finished run, about as often as on a Hub in use. */
const ENDINGS = {
  'pushed:push': 62,
  'infra_error:tasks': 10,
  'cancelled:tasks': 9,
  'failed:review': 6,
  'failed:tasks': 6,
  'failed:rebase': 4,
  'disputed:review': 2,
  'timed_out:tasks': 1,
} as const;
/** Why a run ended, by status and phase. */
const FAILURES: Record<Exclude<keyof typeof ENDINGS, 'pushed:push'>, string> = {
  'infra_error:tasks': 'The runner was lost while the tests ran.',
  'cancelled:tasks': 'Stopped by a person.',
  'failed:review': 'The reviewer asked for changes and no fix round was left.',
  'failed:tasks': 'server-tests failed with exit code 1.',
  'failed:rebase': 'The branch conflicts with main in src/invoices/list.ts.',
  'disputed:review': 'The agent and the reviewer disagree about a finding.',
  'timed_out:tasks': 'The checks did not finish within 60 minutes.',
};
const JOBS = ['lint', 'typecheck', 'server-tests', 'client-tests', 'e2e', 'build'];

function writeFinalize(
  ctx: Context,
  project: BulkProject,
  sessions: readonly Session[],
  cards: readonly Card[],
): void {
  const { write } = ctx;
  const r = random(ctx.seed, `${project.id}:finalize`);
  const cardOf = new Map(cards.flatMap((c) => (c.sessionId ? [[c.sessionId, c.id] as const] : [])));
  const runs = sessions
    .flatMap((session) =>
      Array.from({ length: session.runs }, (_, k) => ({
        session,
        end: session.talkedUntil + (k + 1) * RUN_SLOT,
      })),
    )
    .sort((a, b) => b.end - a.end);
  for (const [i, { session, end }] of runs.entries()) {
    const id = r.uuid();
    const headSha = r.hex(40);
    const withQa = i < project.qaRounds;
    // QA only gets to a change whose checks passed.
    const ending = withQa ? 'pushed:push' : r.weighted(ENDINGS);
    const [status, phase] = ending.split(':') as [string, string];
    const failure = ending === 'pushed:push' ? null : FAILURES[ending];
    const seconds = r.int(900, 4200);
    const startedAt = end - seconds * 1000;
    const branch = `agent-hub/${bulkAgentId(project.id, 'dev')}/session-${session.id.slice(0, 8)}`;
    const round = r.chance(0.4) ? 2 : 1;
    const trigger = r.pick(['ui_button', 'agent_block']);
    const run = { project, session, runId: id, headSha, round };
    const qa = withQa
      ? qaRound(ctx, r, { ...run, endedAt: end })
      : i < project.qaRounds * 5 && phase === 'push'
        ? { outcome: skippedQa(headSha, end), progress: null, write: () => {} }
        : null;
    write('finalize_runs', {
      id,
      card_id: cardOf.get(session.id) ?? '',
      session_id: session.id,
      project_id: project.id,
      branch,
      head_sha: headSha,
      idempotency_key: id,
      status,
      phase,
      trigger_source: trigger,
      triggered_by_user_id: session.owner,
      author_name: 'Agent Hub Preview',
      author_email: 'preview@example.com',
      reviewer_verdict:
        phase === 'rebase' ? null : phase === 'review' ? 'changes_requested' : 'approved',
      failure_reason: failure,
      active_seconds_consumed: seconds,
      started_at: startedAt,
      ended_at: end,
      mode: 'full',
      loop_round: round,
      qa_outcome: qa ? JSON.stringify(qa.outcome) : null,
    });
    qa?.write();

    const say = timelineWriter(ctx, r, session.id);
    const about = { sessionId: session.id, runId: id };
    say(startedAt, (to) =>
      writeFinalizeRunStartedTimeline(to, { ...about, triggerSource: trigger, headSha }),
    );
    // Older runs only have their start and end in the chat, and count in the totals.
    if (i < 400) {
      say(startedAt + MINUTE, (to) =>
        writeFinalizeRebaseResultTimeline(to, {
          ...{ ...about, round: 1, headSha },
          ...{ ok: phase !== 'rebase', conflict: phase === 'rebase' },
          detail: phase === 'rebase' ? failure : null,
        }),
      );
      if (phase !== 'rebase') writeReview(ctx, r, say, { ...run, startedAt, phase });
      if (phase === 'tasks' || phase === 'push') {
        // The QA agent waits for the checks.
        const checked = withQa ? end - r.int(3, 7) * MINUTE : end - MINUTE;
        const failed = status === 'failed' ? 'failed' : status === 'pushed' ? 'passed' : 'skipped';
        const steps: ChecksRoundStepSnapshot[] = [];
        for (const [j, job] of JOBS.entries()) {
          const state = j === 2 ? failed : 'passed';
          const exitCode = state === 'failed' ? 1 : state === 'passed' ? 0 : null;
          write('finalize_run_job_attempts', {
            run_id: id,
            job_id: job,
            round,
            state,
            exit_code: exitCode,
            head_sha: headSha,
            recorded_at: checked,
          });
          for (const name of ['Install', 'Run']) {
            const step = {
              ...{ index: steps.length, name: `${job}: ${name}`, state, exitCode },
              ...{ startedAt: startedAt + 7 * MINUTE + j * 1000, endedAt: checked },
            };
            steps.push(step);
            write('finalize_run_steps', {
              ...{ run_id: id, step_index: step.index, name, state, exit_code: exitCode },
              ...{ started_at: step.startedAt, ended_at: checked, job_id: job },
            });
          }
        }
        say(checked, (to) => writeFinalizeChecksRoundTimeline(to, { ...about, round, steps }));
      }
      if (qa?.progress) {
        const { progress } = qa;
        say(end - 2000, (to) =>
          writeFinalizeQaRoundTimeline(to, { sessionId: session.id, progress }),
        );
      }
      if (status === 'pushed') {
        say(end - 1000, (to) =>
          writeFinalizeReadyToPushTimeline(to, {
            ...{ ...about, round, validatedHeadSha: headSha, host: 'github' },
          }),
        );
      }
    }
    say(end, (to) =>
      writeFinalizeRunTerminalTimeline(to, { ...about, status, round, failureReason: failure }),
    );
    for (const [metric, value] of [
      ['finalize_run_completed', 1],
      ['finalize_run_wall_seconds', seconds],
      ['finalize_run_active_seconds', seconds],
    ] as const) {
      const outcome = metric === 'finalize_run_completed';
      write('finalize_metrics', {
        project_id: project.id,
        metric_name: metric,
        labels: outcome ? JSON.stringify({ status, trigger_source: 'ui_button' }) : '{}',
        value,
        run_id: id,
        observed_at: end,
        session_id: session.id,
        agent_id: bulkAgentId(project.id, session.agentKey),
        engine: 'claude-code',
        final_status: outcome ? status : null,
        fix_round_count: outcome ? round - 1 : null,
      });
    }
  }
}

type Say = (at: number, message: (to: TimelineMessageDeps) => unknown) => void;

/**
 * Puts what a run reports in the chat, in the words and shape of the code that a
 * real run uses. That code swallows a failed insert, so it is only asked what it
 * would insert.
 */
function timelineWriter({ write }: Context, r: Random, sessionId: string): Say {
  return (at, message) => {
    let row: Row | undefined;
    message({
      broadcast: () => {},
      newId: () => r.uuid(),
      stmts: {
        addMessage: {
          run: (...values: Array<string | null>) => {
            const [id, , role, content, , , , metadata] = values as [string, ...string[]];
            row = { id, session_id: sessionId, role, content, metadata, created_at: sqlTime(at) };
          },
        },
        touchSession: { run: () => {} },
        getMessageById: { get: () => undefined },
      } as unknown as TimelineMessageDeps['stmts'],
    });
    if (!row) throw new Error('A Finalize timeline message was not written');
    write('messages', row);
  };
}

/** The review rounds of a run; every one before the last asked for changes. */
function writeReview(
  { write }: Context,
  r: Random,
  say: Say,
  run: Omit<QaInput, 'endedAt'> & { startedAt: number; phase: string },
): void {
  for (let round = 1; round <= run.round; round++) {
    const approved = round === run.round && run.phase !== 'review';
    const verdict = approved ? 'approved' : 'changes_requested';
    const roundId = r.uuid();
    const at = run.startedAt + round * 3 * MINUTE;
    const findings = Array.from({ length: approved ? 0 : r.int(1, 4) }, () => {
      const line = r.int(1, 900);
      return {
        id: r.uuid(),
        file_path: `src/${r.hex(4)}/${r.hex(6)}.ts`,
        line_start: line,
        line_end: line + 3,
        body: sentences(r, 3),
      };
    });
    write('finalize_review_rounds', {
      ...{ id: roundId, run_id: run.runId, project_id: run.project.id, session_id: run.session.id },
      ...{ round, verdict, finding_count: findings.length, created_at: at, head_sha: run.headSha },
    });
    for (const finding of findings) {
      write('finalize_review_findings', {
        ...finding,
        ...{ round_id: roundId, run_id: run.runId, project_id: run.project.id, round },
        category: r.pick(['correctness', 'tests', 'security', 'performance']),
        ...{ severity: r.int(1, 3), fingerprint: r.hex(40), created_at: at },
      });
    }
    say(at, (to) =>
      writeFinalizeReviewRoundTimeline(to, {
        ...{ sessionId: run.session.id, runId: run.runId, round, verdict, threads: findings },
      }),
    );
  }
}

function skippedQa(headSha: string, at: number): FinalizeQaOutcome {
  return {
    ...{ status: 'skipped', mode: 'advisory', headSha, testedHeadSha: headSha },
    ...{ testedBaseSha: null, planId: null, qaRunId: null, environmentId: null },
    ...{ reasonCode: 'no_environment', reason: 'The project had no app to start.' },
    ...{ round: 1, recordedAt: at },
  };
}

interface QaInput {
  project: BulkProject;
  session: Session;
  runId: string;
  headSha: string;
  /** The loop round the run ended in. */
  round: number;
  endedAt: number;
}

/** One finished QA round. Its rows refer to the run, so they are written after it. */
function qaRound(
  { write }: Context,
  r: Random,
  { project, session, runId, headSha, round, endedAt }: QaInput,
): { outcome: FinalizeQaOutcome; progress: FinalizeQaProgress; write: () => void } {
  const [planId, qaRunId, environmentId] = [r.uuid(), r.uuid(), r.uuid()];
  const status = r.weighted({ passed: 60, failed: 20, not_verified: 20 });
  // A failure counts once a second run saw it too.
  const recheckQaRunId = status === 'failed' ? r.uuid() : null;
  const attemptsOf = (verdict: 'pass' | 'fail' | 'blocked') => [
    { qaRunId, verdict },
    ...(verdict === 'fail' && recheckQaRunId ? [{ qaRunId: recheckQaRunId, verdict }] : []),
  ];
  const bootedAt = endedAt - 8 * MINUTE;
  const drafts = Array.from({ length: r.int(1, 8) }, (_, i) => ({
    caseId: r.uuid(),
    number: i + 1,
    title: changeTitle(r),
    steps: `1. ${sentences(r, 1)}\n2. ${sentences(r, 1)}`,
    expected: sentences(r, 1),
  }));
  const cases = drafts.map((c, i) => {
    // The last case is the one that decided the round.
    const last = i === drafts.length - 1;
    const verdict: 'pass' | 'fail' | 'blocked' =
      !last || status === 'passed' ? 'pass' : status === 'failed' ? 'fail' : 'blocked';
    return { ...c, verdict, actual: verdict === 'pass' ? 'As expected.' : sentences(r, 2) };
  });
  const outcome: FinalizeQaOutcome = {
    ...{ status, mode: 'advisory', headSha, testedHeadSha: headSha, testedBaseSha: null },
    reasonCode: status === 'passed' ? null : status === 'failed' ? 'cases_failed' : 'blocked',
    reason: status === 'passed' ? null : cases.at(-1)!.actual,
    ...{ planId, qaRunId, recheckQaRunId, environmentId },
    ...{ round, fixRounds: 0, recordedAt: endedAt },
    cases: cases.map(
      ({ caseId, number, title, verdict }): FinalizeQaCaseOutcome => ({
        ...{ caseId, number, title, dispute: null },
        result: verdict === 'pass' ? 'passed' : verdict === 'fail' ? 'failed' : 'not_verified',
        reasonCode: verdict === 'blocked' ? 'blocked' : null,
        attempts: attemptsOf(verdict),
      }),
    ),
  };
  const progress: FinalizeQaProgress = {
    ...{ runId, round, headSha, mode: 'advisory', active: false, waitingForChecks: false },
    environment: {
      ...{ id: environmentId, status: 'stopped', waitingReason: null, detail: null, number: 1 },
      ...{ startedAt: bootedAt, readyAt: bootedAt + 2 * MINUTE },
    },
    plan: { state: 'ready', source: 'agent', reason: null, omittedCases: 0 },
    ...{ qaRunId, recheckQaRunId, watchable: false, outcome, withheld: false },
    followUp: { kind: status === 'failed' ? 'exhausted' : 'none' },
    cases: cases.map(({ caseId, number, title, steps, expected, verdict }) => ({
      ...{ caseId, number, title, steps, expected },
      attempts: attemptsOf(verdict),
    })),
  };
  return {
    outcome,
    progress,
    write: () => {
      const at = sqlTime(endedAt);
      write('finalize_qa_environments', {
        id: environmentId,
        run_id: runId,
        session_id: session.id,
        project_id: project.id,
        org_id: 'default',
        head_sha: headSha,
        attempt: 1,
        source: 'preview',
        runner_kind: 'local',
        runner_ref: `bulk-${environmentId}`,
        status: 'stopped',
        stop_reason: 'qa_finished',
        log: 'Built in 41s\nListening on 3051\n',
        deadline_at: endedAt,
        cleanup: 'done',
        created_at: bootedAt,
        launched_at: bootedAt,
        ready_at: bootedAt + 2 * MINUTE,
        settled_at: endedAt,
        cleaned_up_at: endedAt,
      });
      write('qa_plans', {
        id: planId,
        project_id: project.id,
        title: `Finalize QA: ${session.name}`,
        goal: sentences(r, 1),
        target_url: '',
        status: 'done',
        kind: 'finalize',
        approved_at: at,
        approved_by_server: 1,
        approval_seq: 1,
        created_by: session.owner,
        created_at: at,
        updated_at: at,
      });
      write('finalize_qa_plans', {
        family_run_id: runId,
        project_id: project.id,
        session_id: session.id,
        status: 'plan',
        source: 'agent',
        plan_id: planId,
        head_sha: headSha,
        created_at: at,
        updated_at: at,
      });
      for (const [iteration, runOfQa] of [qaRunId, recheckQaRunId].entries()) {
        if (!runOfQa) continue;
        const startedAt = sqlTime(bootedAt + (iteration ? 5 : 2) * MINUTE);
        write('qa_runs', {
          id: runOfQa,
          plan_id: planId,
          iteration: iteration + 1,
          scope: iteration ? 'failed_only' : 'full',
          case_ids: JSON.stringify(
            cases.filter((c) => !iteration || c.verdict === 'fail').map((c) => c.caseId),
          ),
          status: status === 'passed' ? 'passed' : 'failed',
          approval_seq: 1,
          finalize_environment_id: environmentId,
          head_sha: headSha,
          // There is no video, as for runs from before they were recorded.
          predates_video: 1,
          started_by: session.owner,
          started_at: startedAt,
          finished_at: at,
          created_at: startedAt,
        });
      }
      for (const [position, c] of cases.entries()) {
        write('qa_cases', {
          ...{ id: c.caseId, plan_id: planId, position, title: capitalized(c.title) },
          ...{ steps: c.steps, expected: c.expected, created_at: at, updated_at: at },
        });
        for (const attempt of attemptsOf(c.verdict)) {
          write('qa_results', {
            ...{ id: r.uuid(), run_id: attempt.qaRunId, case_id: c.caseId, case_version: 1 },
            ...{ verdict: c.verdict, actual: c.actual, created_at: at, updated_at: at },
          });
        }
      }
      write('finalize_qa_rounds', {
        run_id: runId,
        recorded_at: endedAt,
        project_id: project.id,
        change_name: session.name,
        progress: JSON.stringify(progress),
      });
    },
  };
}

/** Everything, in an order in which each row finds what it refers to. */
export function writeBulkRows(opts: { seed: number; now: Date; write: Write }): void {
  const ctx: Context = {
    seed: opts.seed,
    // Whole seconds, so that only the start time moves the rows.
    now: Math.floor(opts.now.getTime() / 1000) * 1000,
    write: opts.write,
    text: createTextPool(opts.seed),
  };
  for (const project of BULK_PROJECTS) {
    const sessions = writeSessions(ctx, project);
    writeMessages(ctx, project, sessions);
    const cards = writeBoard(ctx, project, sessions);
    writeWiki(ctx, project);
    if (project.finalizeRuns > 0) writeFinalize(ctx, project, sessions, cards);
  }
}

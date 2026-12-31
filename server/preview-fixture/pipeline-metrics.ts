/**
 * Two projects for the pipeline metrics (`server/pipeline-metrics.ts`):
 *
 *   - "Lantern Books": 24 merged cards of two agents over the last ten weeks, enough
 *     for rates. Some were rejected, failed a check or a QA case, or needed a person;
 *     one was reverted, and three Finalize runs never merged;
 *   - "Quiet Corner": two merged cards, too few for any rate.
 *
 * Rows are written directly: no run, review or model is started.
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { existsSync } from 'node:fs';
import type Database from 'better-sqlite3';
import { getDb } from '../db.js';
import { insertLink } from '../signals/escaped-defect-store.js';
import type { RouteDeps } from '../types.js';
import type { FinalizeQaOutcome } from '../../shared/utils/finalizeQa.js';
import { createCheckout } from './bulk/create-hub.js';
import type { HubRequest } from './seed.js';

export const PIPELINE_PROJECT_ID = 'lantern-books';
export const QUIET_PROJECT_ID = 'quiet-corner';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const sqlTime = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

type Row = Record<string, string | number | null>;

function insert(db: Database.Database, table: string, row: Row): void {
  const columns = Object.keys(row);
  db.prepare(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map((c) => `@${c}`).join(', ')})`,
  ).run(row);
}

type QaRound = Pick<FinalizeQaOutcome, 'status'> &
  Partial<Pick<FinalizeQaOutcome, 'reasonCode' | 'fixRounds'>>;

export interface PipelineRun {
  status?: string;
  phase?: string;
  failure?: string;
  /** Finalize started this run by itself after the one before. */
  retry?: boolean;
  trigger?: string;
  /** The verdict of each review round. */
  review?: string[];
  /** The state of each check job, per round. */
  checks?: Array<Record<string, 'passed' | 'failed'>>;
  /** The commit of each round, when some rounds check the same one. */
  commits?: number[];
  /** The state of steps, for a run without a history per round. */
  steps?: Array<'passed' | 'failed'>;
  qa?: QaRound[];
  /** The newest QA result is only on the run, not kept as a round. */
  newestQaUnsaved?: boolean;
  /** Jobs that passed later without a fix. */
  flakes?: string[];
  /** Jobs that failed on the default branch already. */
  inherited?: string[];
}

export interface PipelineChange {
  projectId: string;
  agentId: string;
  /** The number of the pull request. */
  number: number;
  title: string;
  /** Null: the change never merged. */
  mergedAt: number | null;
  /** When the runs ended, for a change that never merged. */
  endedAt?: number;
  /** Merge an earlier card again. */
  cardId?: string;
  /** Work in an earlier session. */
  sessionId?: string;
  runs: PipelineRun[];
  /** The user messages of the session, the request first. */
  messages?: Array<string | { content: string; metadata: string }>;
  /** What each model run cost. Null: not known. */
  usd?: Array<number | null>;
}

/** A card in Done with its session, pull request and Finalize runs. */
export function addPipelineChange(change: PipelineChange) {
  const db = getDb();
  const { projectId, agentId, number, title, mergedAt } = change;
  const end = mergedAt ?? change.endedAt!;
  const start = end - 12 * HOUR;
  const sessionId = change.sessionId ?? randomUUID();
  const cardId = change.cardId ?? randomUUID();
  const branch = `agent-hub/${agentId}/session-${sessionId.slice(0, 8)}-${number}`;
  const prUrl = `/projects/${projectId}/pulls/${number}`;
  const runIds = change.runs.map(() => randomUUID());

  db.transaction(() => {
    if (!change.sessionId) {
      insert(db, 'sessions', {
        ...{ id: sessionId, agent_id: agentId, name: title, engine: 'claude-code' },
        ...{ worktree_branch: branch, created_at: sqlTime(start), updated_at: sqlTime(end) },
      });
    }
    if (!change.cardId) {
      const board = db
        .prepare(
          `SELECT b.id AS board_id, c.id AS column_id FROM kanban_boards b
             JOIN kanban_columns c ON c.board_id = b.id
            WHERE b.project_id = ? AND c.name = ?`,
        )
        .get(projectId, mergedAt === null ? 'In Progress' : 'Done') as Row;
      insert(db, 'kanban_cards', {
        ...{ id: cardId, ...board, title, session_id: sessionId },
        ...{ created_at: sqlTime(start), pr_url: mergedAt === null ? null : prUrl },
      });
    }
    if (mergedAt !== null) {
      insert(db, 'pull_requests', {
        ...{ id: randomUUID(), project_id: projectId, number, title, status: 'merged' },
        ...{
          head_branch: branch,
          base_branch: 'main',
          head_sha: `${runIds.at(-1)}`,
          author: 'preview',
        },
        ...{ created_at: end - MINUTE, updated_at: end, merged_at: end },
      });
    }
    change.messages?.forEach((message, i) => {
      const { content, metadata } =
        typeof message === 'string' ? { content: message, metadata: null } : message;
      insert(db, 'messages', {
        ...{ id: randomUUID(), session_id: sessionId, role: 'user', content, metadata },
        created_at: sqlTime(start + i * MINUTE),
      });
    });
    change.runs.forEach((run, i) => {
      const id = runIds[i]!;
      const startedAt = start + (i + 1) * HOUR;
      const head = (round: number) => `${id}-${run.commits?.[round - 1] ?? round}`;
      const status = run.status ?? 'pushed';
      const jobs = (names: string[] = []) =>
        names.map((jobId) => ({
          ...{ jobId, matrixKey: '', classification: 'flake_recovered' },
          failedRounds: (run.checks ?? []).flatMap((round, k) =>
            round[jobId] === 'failed' ? [k + 1] : [],
          ),
        }));
      const qa = (run.qa ?? []).map((round, k) => ({
        ...{ reasonCode: null, fixRounds: 0, ...round, mode: 'advisory' },
        ...{ headSha: head(k + 1), recordedAt: startedAt + 30 * MINUTE + k },
      }));
      insert(db, 'finalize_runs', {
        ...{ id, idempotency_key: id, card_id: cardId, session_id: sessionId },
        ...{ project_id: projectId, branch, head_sha: head(1), status, phase: run.phase ?? 'push' },
        ...{ trigger_source: run.trigger ?? 'ui_button', triggered_by_user_id: 'preview' },
        ...{ author_name: 'Agent Hub Preview', author_email: 'preview@example.com' },
        ...{
          failure_reason: run.failure ?? null,
          retry_of_run_id: run.retry ? runIds[i - 1]! : null,
        },
        ...{ started_at: startedAt, ended_at: startedAt + 50 * MINUTE },
        pr_url: status === 'pushed' && mergedAt !== null ? prUrl : null,
        qa_outcome: qa.length > 0 ? JSON.stringify(qa.at(-1)) : null,
        flake_recovered_jobs: run.flakes
          ? JSON.stringify({ status: 'flake_recovered', jobs: jobs(run.flakes) })
          : null,
        inherited_failures: run.inherited
          ? JSON.stringify({ count: run.inherited.length, instances: jobs(run.inherited) })
          : null,
      });
      run.review?.forEach((verdict, k) => {
        insert(db, 'finalize_review_rounds', {
          ...{ id: randomUUID(), run_id: id, project_id: projectId, card_id: cardId },
          ...{ session_id: sessionId, round: k + 1, verdict, created_at: startedAt + k + 1 },
        });
      });
      // What a link to the run scrolls to.
      insert(db, 'messages', {
        ...{ id: randomUUID(), session_id: sessionId, role: 'system' },
        content: '## Finalize summary',
        metadata: JSON.stringify({
          ...{ kind: 'finalize_run_summary', runId: id, round: run.review?.length ?? 1 },
          ...{ headSha: head(1), finalVerdict: run.review?.at(-1) ?? null },
          reviewRounds: (run.review ?? []).map((verdict, k) => ({ round: k + 1, verdict })),
        }),
        created_at: sqlTime(startedAt + 50 * MINUTE),
      });
      const last = run.checks?.at(-1);
      const steps = run.steps ?? (last ? Object.values(last) : []);
      steps.forEach((state, k) => {
        const job = last ? Object.keys(last)[k]! : 'checks';
        insert(db, 'finalize_run_steps', {
          ...{ run_id: id, step_index: k, name: `${job}: Run`, job_id: job, state },
          exit_code: state === 'passed' ? 0 : 1,
        });
      });
      run.checks?.forEach((round, k) => {
        for (const [job, state] of Object.entries(round)) {
          insert(db, 'finalize_run_job_attempts', {
            ...{ run_id: id, job_id: job, round: k + 1, state, head_sha: head(k + 1) },
            recorded_at: startedAt + 20 * MINUTE + k,
          });
        }
      });
      for (const outcome of run.newestQaUnsaved ? qa.slice(0, -1) : qa) {
        insert(db, 'finalize_qa_rounds', {
          ...{ run_id: id, recorded_at: outcome.recordedAt, project_id: projectId },
          progress: JSON.stringify({ runId: id, outcome }),
        });
      }
    });
    for (const usd of change.usd ?? []) {
      insert(db, 'model_spend_turns', {
        ...{ turn_id: randomUUID(), project_id: projectId, session_id: sessionId },
        ...{ agent_id: agentId, engine: 'claude-code', cost_usd: usd, recorded_at: sqlTime(end) },
      });
    }
  })();
  return { cardId, sessionId, runIds, prUrl };
}

/** A link as `escaped-defects.ts` stores one. */
export function addPipelineDefect(link: {
  projectId: string;
  agentId: string;
  cause: { cardId: string; sessionId: string };
  mergedAt: number | null;
  seenAt: number;
  defectId?: string;
  title?: string;
  confidence?: 'certain' | 'high' | 'medium' | 'low';
  state?: 'unconfirmed' | 'confirmed' | 'removed';
}): string {
  const defectId = link.defectId ?? randomUUID();
  insertLink(getDb(), {
    ...{ id: randomUUID(), project_id: link.projectId, defect_kind: 'revert', defect_id: defectId },
    ...{ defect_card_id: null, defect_title: link.title ?? 'A revert', evidence: '{}' },
    ...{ defect_seen_at: link.seenAt, cause_card_id: link.cause.cardId, cause_pr_url: null },
    ...{ cause_run_id: null, cause_session_id: link.cause.sessionId, cause_agent_id: link.agentId },
    ...{ cause_merged_at: link.mergedAt, cause_files: null, cause_features: '[]' },
    ...{ matched_by: 'revert', confidence: link.confidence ?? 'certain' },
    ...{ state: link.state ?? 'unconfirmed', decided_by_user_id: null, decided_at: null },
    ...{ proposed_case: null, proposed_as: null, created_at: link.seenAt },
  });
  return defectId;
}

const TITLES = [
  ...['Show the opening hours', 'Search books by author', 'Add a wish list', 'Sort by price'],
  ...['Send a receipt by mail', 'Remember the basket', 'Show books in stock', 'Add gift cards'],
  ...['Translate the start page', 'Filter by language', 'Reserve a book', 'Show new arrivals'],
  ...['Add a reading list', 'Let people rate a book', 'Print a pick list', 'Show the shelf'],
  ...['Export the orders', 'Warn before stock runs out', 'Add a second address', 'Show the VAT'],
  ...['Undo an order', 'Suggest similar books', 'Speed up the search', 'Add a help page'],
];
const GREEN = { lint: 'passed', tests: 'passed' } as const;
const RED = { lint: 'passed', tests: 'failed' } as const;

/** Returns false when an earlier boot added the projects. */
export async function seedFixturePipelineMetrics(opts: {
  request: HubRequest;
  dataDir: string;
  deps: Pick<RouteDeps, 'findProject'>;
  projectId?: string;
  quietProjectId?: string;
  now?: number;
}): Promise<boolean> {
  const { request, deps, projectId = PIPELINE_PROJECT_ID } = opts;
  const { quietProjectId = QUIET_PROJECT_ID, now = Date.now() } = opts;
  if (deps.findProject(projectId)) return false;
  const call = async (method: 'GET' | 'POST', url: string, json?: unknown): Promise<void> => {
    const res = await request(method, url, json === undefined ? undefined : { json });
    if (res.status >= 300) {
      throw new Error(`Preview fixture: ${method} ${url} answered ${res.status}`);
    }
  };
  const create = async (id: string, name: string, agents: readonly string[]) => {
    const cwd = path.join(opts.dataDir, 'fixture-checkouts', id);
    if (!existsSync(path.join(cwd, '.git'))) createCheckout(cwd, name);
    await call('POST', '/api/projects', { id, name, cwd, color: '#14b8a6' });
    for (const agent of agents) {
      await call('POST', '/api/agents', {
        ...{ id: `${id}-${agent}`, projectId: id, role: 'dev', engine: 'claude-code' },
        name: agent === 'dev' ? `${name} Dev` : `${name} Web Dev`,
      });
    }
    // The first read makes the board.
    await call('GET', `/api/projects/${id}/board`);
  };

  await create(projectId, 'Lantern Books', ['dev', 'web']);
  TITLES.forEach((title, i) => {
    const mergedAt = now - (2 + i * 3) * DAY;
    const agentId = `${projectId}-${i % 3 === 2 ? 'web' : 'dev'}`;
    const rejected = i % 4 === 1;
    const red = i % 6 === 2;
    const bug = i % 8 === 3;
    const change = addPipelineChange({
      ...{ projectId, agentId, number: i + 1, title, mergedAt },
      runs: [
        {
          review: rejected ? ['changes_requested', 'approved'] : ['approved'],
          checks: red ? [{ ...RED }, { ...GREEN }] : [{ ...GREEN }],
          qa:
            i % 5 === 4
              ? [{ status: 'nothing_to_test' }]
              : bug
                ? [{ status: 'failed' }, { status: 'passed', fixRounds: 1 }]
                : [{ status: 'passed' }],
        },
      ],
      messages: [
        `Please build this: ${title}.`,
        ...(i % 3 === 0 ? ['Use the colors of the start page.'] : []),
        ...(i % 12 === 0 ? ['The button is still too small.'] : []),
      ],
      usd: [2 + (i % 5) * 0.75, 0.5],
    });
    if (i === 6) {
      addPipelineDefect({
        ...{ projectId, agentId, cause: change, mergedAt, seenAt: mergedAt + 2 * DAY },
        title: `Revert of ${title}`,
      });
    }
  });
  for (const [i, title] of ['Try a new layout', 'Rename the shelves', 'Add a chat'].entries()) {
    addPipelineChange({
      ...{ projectId, agentId: `${projectId}-dev`, number: 100 + i, title },
      ...{ mergedAt: null, endedAt: now - (5 + i * 9) * DAY },
      runs: [{ status: 'failed', phase: 'review', review: ['changes_requested'] }],
      messages: [`Please build this: ${title}.`],
    });
  }

  await create(quietProjectId, 'Quiet Corner', ['dev']);
  for (const [i, title] of ['Add a contact page', 'Show the map'].entries()) {
    addPipelineChange({
      ...{ projectId: quietProjectId, agentId: `${quietProjectId}-dev`, number: i + 1, title },
      mergedAt: now - (3 + i * 4) * DAY,
      runs: [{ review: ['approved'], checks: [{ ...GREEN }] }],
      messages: [`Please build this: ${title}.`],
    });
  }
  return true;
}

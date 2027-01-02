/**
 * Projects whose product owner planned the next epic, or is about to. Each has goals and
 * is hosted here. Only the past is written; the plans come from the Hub's own product
 * owner with the stand-in agent (`fake-product-owner.mjs`), a minute or two after boot:
 *
 *   - `next`: self-running, with an epic an agent started that has one open ticket. Once
 *     that is done the next epic is planned and started;
 *   - `waits`: supervised, with an epic that is complete, so a request to start the next
 *     one waits for the Owner;
 *   - `signals`: like `waits`, with two cards from production and a feature request;
 *   - `unmoved`: like `waits`, with an earlier epic of the product owner that shipped
 *     and whose measure stayed the same;
 *   - `unmeasured`: like `unmoved`, with an epic that was measured by sign-ups. The week of
 *     its baseline has visits whose sign-ups nobody measured (`visitor-sources.ts`);
 *   - `switched`, `rekeyed`: like `unmoved`, with an epic that was measured by revenue and
 *     a Stripe account that was changed meanwhile (`revenue-history.ts`);
 *   - `unrecorded`: the same without a change, and nothing says which account the values
 *     are from;
 *   - `security`: like `waits`, with two open high security findings;
 *   - `backlog`: like `waits`, with tickets in the backlog and nothing from production;
 *   - `busy`: self-running, with the epic the product owner started still running beside
 *     the first one, which has a single open ticket.
 */
import { randomUUID } from 'node:crypto';
import { getDb, getStmts } from '../db.js';
import { recordEpicStart } from '../epic-plan-approval.js';
import { ensureProductAgent } from '../product-owner-agent.js';
import { describeWithCase } from '../product-owner-plan.js';
import {
  claimCompletedEpics,
  insertProductRun,
  listProductRuns,
  noteCompletedEpic,
} from '../product-owner-store.js';
import { latestGoalReading, recordGoalValue } from '../project-goals-store.js';
import { serializeSourceMeta } from '../source-provenance.js';
import { createSupportTicket } from '../support-tickets-store.js';
import { getProjectDataDir, saveProjects } from '../project-model.js';
import type { KanbanEpicRow, Project } from '../types.js';
import type { ProductCase } from '../../shared/utils/productOwner.js';
import { PATH_FINDING, REDIRECT_FINDING, seedScans } from './security.js';
import { EPIC_STARTED_AGO } from './revenue-history.js';
import { AGENT_HUB_SESSION_ID_HEADER } from '../kanban-caller-session.js';

export type SeedProductOwner =
  | 'next'
  | 'waits'
  | 'signals'
  | 'unmoved'
  | 'unmeasured'
  | 'switched'
  | 'rekeyed'
  | 'unrecorded'
  | 'backlog'
  | 'busy'
  | 'security';

/** In the goals of every one of these projects (`project-goals.ts`). */
const MEASURE = {
  ...{ id: 'traders', name: 'Traders on the waiting list' },
  ...{ source: 'entered_number', unit: 'traders' },
};
/** Of `unmeasured`, whose goals are measured by visits and sign-ups. */
const SIGN_UPS = { id: 'sign_ups', name: 'Sign-ups', source: 'sign_ups', unit: null };
const REVENUE = { id: 'revenue', name: 'Revenue', source: 'revenue', unit: null };
export const PRICING_EPIC = 'Show the price on the first page';
export const INVITE_EPIC = 'Invite another trader';
export const SHIPPED_EPIC = 'Remind traders in the evening';
export const RUNNING_EPIC = 'Print the list of stops';
export const FIRST_EPIC = 'First version';
export const SEEDED_SIGNALS = [
  'Log issue: Orders page answers 500',
  'Log issue: Slow list of stops',
];
const DAY = 86_400_000;
const MINUTE = 60_000;

const CASE: ProductCase = {
  goal: 'More traders keep using it after the first market day.',
  ...{ measureId: MEASURE.id, measureName: MEASURE.name, direction: 'up' },
  why: 'Traders forget to open it the evening before.',
  alternatives: 'A weekly summary. It comes too late for the next day.',
  notDoing: 'No reminders by text message.',
  boundary: 'It reminds and takes no money, so it is still no till.',
  ...{ leftOut: [], reviews: [] },
};

type Send = <T>(
  method: 'GET' | 'POST' | 'PUT',
  url: string,
  json?: unknown,
  headers?: Record<string, string>,
) => Promise<T>;

export async function seedProductOwner(args: {
  send: Send;
  project: Project;
  kind: SeedProductOwner;
  agentId: string;
  now?: number;
}): Promise<void> {
  const { send, project, kind, agentId, now = Date.now() } = args;
  const { id } = project;
  const base = `/api/projects/${id}/board`;
  const { columns } = await send<{ columns: Array<{ id: string; name: string }> }>('GET', base);
  const known = await send<unknown[]>('GET', `${base}/epics`);
  if (known.length > 0) return;
  const columnOf = (name: string) => columns.find((c) => c.name === name)!.id;

  const epic = async (name: string, ticket: string, column: string, description = '') => {
    const { id: epicId } = await send<{ id: string }>('POST', `${base}/epics`, {
      name,
      description,
    });
    const { id: phaseId } = await send<{ id: string }>('POST', `${base}/phases`, {
      epicId,
      name: 'Build',
    });
    await send('POST', `${base}/cards`, {
      ...{ title: ticket, columnId: columnOf(column), epicId, phaseId, priority: 'medium' },
      description: 'A small change, only here to be finished.',
    });
    return { epicId, phaseId };
  };
  const startAsAgent = async (epicId: string) => {
    const { sessionId } = await send<{ sessionId: string }>(
      'POST',
      `${base}/epics/${epicId}/scope`,
      {},
    );
    await send('POST', `/api/sessions/${sessionId}/start-epic`, undefined, {
      [AGENT_HUB_SESSION_ID_HEADER]: sessionId,
    });
  };
  const loose = (title: string) =>
    send<{ id: string }>('POST', `${base}/cards`, {
      ...{ title, columnId: columnOf('To Do'), priority: 'medium' },
      description: 'Wished for by a trader.',
    });
  const value = (traders: number, at: number) =>
    recordGoalValue(getDb(), id, `${MEASURE.source}:${MEASURE.id}`, traders, new Date(at));

  const agent = ensureProductAgent(project, { saveProjects, getProjectDataDir })!;
  /** An epic the product owner planned and started earlier. */
  const ownRun = (
    epicId: string,
    startedAt: number,
    shippedAt: number | null,
    measure: { id: string; name: string } = MEASURE,
    before = 14,
    basis: string | null = null,
  ) => {
    const planned = { ...CASE, measureId: measure.id, measureName: measure.name };
    const row = getStmts().getKanbanEpic.get(epicId) as KanbanEpicRow;
    getDb()
      .prepare('UPDATE kanban_epics SET description = ? WHERE id = ?')
      .run(describeWithCase(row.description, planned), epicId);
    recordEpicStart(project, epicId, { agent: { agentId: agent.id, sessionId: null } });
    return insertProductRun({
      ...{ id: randomUUID(), project_id: id, trigger: 'epic_completed', state: 'started' },
      ...{ epic_id: epicId, case_json: JSON.stringify(planned) },
      ...{ measure_json: JSON.stringify(measure), measure_before: before },
      ...{ measure_before_at: startedAt - MINUTE, measure_before_basis: basis },
      ...{ epic_started_at: startedAt, epic_shipped_at: shippedAt },
      ...{ created_at: startedAt - MINUTE, ended_at: startedAt },
    });
  };
  const complete = async (name = FIRST_EPIC, at = now - 30 * MINUTE) => {
    const made = await epic(name, 'Show the list of stops', 'Done', 'The first version.');
    recordEpicStart(project, made.epicId, { agent: { agentId, sessionId: null } });
    noteCompletedEpic(id, made.epicId, at);
    return made.epicId;
  };

  if (kind === 'unmeasured') {
    await complete(FIRST_EPIC, now - 16 * DAY);
    const shipped = await epic(
      INVITE_EPIC,
      'Add a link to invite a trader',
      'Done',
      'Traders send the link to others at the market.',
    );
    const startedAt = now - 15 * DAY;
    const signUps = (count: number, at: number) =>
      recordGoalValue(getDb(), id, SIGN_UPS.source, count, new Date(at));
    signUps(0, startedAt - MINUTE);
    const run = ownRun(shipped.epicId, startedAt, now - 12 * DAY, SIGN_UPS, 0);
    claimCompletedEpics(id, run.id);
    signUps(2, now - 6 * DAY);
    return noteCompletedEpic(id, shipped.epicId, now - 12 * DAY);
  }
  if (kind === 'switched' || kind === 'rekeyed' || kind === 'unrecorded') {
    await complete(FIRST_EPIC, now - 16 * DAY);
    const shipped = await epic(
      PRICING_EPIC,
      'Put the price on the first page',
      'Done',
      'Traders see what it costs before they sign up.',
    );
    const startedAt = now - EPIC_STARTED_AGO;
    const before = latestGoalReading(
      getDb(),
      id,
      REVENUE.source,
      new Date(startedAt).toISOString(),
    )!;
    const run = ownRun(
      ...([shipped.epicId, startedAt, now - 12 * DAY, REVENUE] as const),
      ...([before.value!, before.basis] as const),
    );
    claimCompletedEpics(id, run.id);
    return noteCompletedEpic(id, shipped.epicId, now - 12 * DAY);
  }
  value(14, now - 20 * DAY);
  if (kind === 'next') {
    const { epicId } = await epic(FIRST_EPIC, 'Show the list of stops', 'In Progress');
    return startAsAgent(epicId);
  }
  if (kind === 'busy') {
    const own = await epic(
      RUNNING_EPIC,
      'Add a print button',
      'In Progress',
      'A list for the van.',
    );
    await send('PUT', `${base}/phases/${own.phaseId}`, { autonomous: 1 });
    await send('POST', `${base}/phases/${own.phaseId}/run`);
    ownRun(own.epicId, now - 60 * MINUTE, null);
    const first = await epic(FIRST_EPIC, 'Show the list of stops', 'In Progress');
    await send('PUT', `${base}/phases/${first.phaseId}`, { autonomous: 1 });
    await send('POST', `${base}/phases/${first.phaseId}/run`);
    return recordEpicStart(project, first.epicId, { agent: { agentId, sessionId: null } });
  }
  if (kind === 'unmoved') {
    const first = await complete(FIRST_EPIC, now - 16 * DAY);
    const shipped = await epic(
      SHIPPED_EPIC,
      'Send a reminder at six',
      'Done',
      'A reminder the evening before the market.',
    );
    const run = ownRun(shipped.epicId, now - 15 * DAY, now - 12 * DAY);
    claimCompletedEpics(id, run.id);
    value(14, now - 6 * DAY);
    // Complete since, which is what the next plan follows.
    noteCompletedEpic(id, shipped.epicId, now - 12 * DAY);
    return void first;
  }
  if (kind === 'signals') {
    for (const title of SEEDED_SIGNALS) {
      const { id: cardId } = await loose(title);
      getStmts().setKanbanCardProvenance.run(
        'signal',
        `fixture-${cardId}`,
        serializeSourceMeta({ source: 'log_issue', previousCardId: null }),
        cardId,
      );
    }
    createSupportTicket({
      ...{ projectId: id, type: 'feature_request', subject: 'Search for an order by number' },
      body: 'I know the number and scroll for ages.',
    });
  }
  if (kind === 'security') {
    seedScans(project, [
      {
        ...{ at: now - DAY, trigger: 'schedule', category: 'code' },
        findings: [REDIRECT_FINDING, PATH_FINDING],
      },
    ]);
  }
  if (kind === 'signals' || kind === 'backlog') {
    await loose('Show a map of the stops');
    await loose('Sort the stops by street');
  }
  await complete();
}

/** A product owner that looked at the project already, so that nothing follows its epics. */
export function seedNothingToDo(projectId: string, now = Date.now()): void {
  if (listProductRuns(projectId).length > 0) return;
  const run = insertProductRun({
    ...{ project_id: projectId, trigger: 'epic_completed', state: 'nothing_to_do' },
    nothing_reason: 'The first version went live today. Nobody has used it yet.',
    ...{ created_at: now - 50 * MINUTE, ended_at: now - 48 * MINUTE },
  });
  claimCompletedEpics(projectId, run.id);
}

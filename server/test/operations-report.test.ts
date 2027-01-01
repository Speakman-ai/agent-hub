/**
 * The operations report of a self-running project, made by the real reporter and read
 * through the real routes: that its figures are those of the board, the deployments and
 * the costs, when it goes out, and that it goes out once. Mail and model are stand-ins.
 */
import { randomUUID } from 'crypto';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import type supertest from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiKey } from '../api-keys-store.js';
import {
  insertApprovalRequest,
  markWaitingUndelivered,
  markWaitingTold,
  settleApprovalRequest,
} from '../approvals-store.js';
import config from '../config.js';
import { currentDbHandle, getDb, openDbHandle, withDbHandle } from '../db.js';
import { createLaunchRun, patchLaunchRun, patchLaunchStep } from '../launch-run-store.js';
import { saveMessage, saveSender, saveSenderReport } from '../preview/production-email-store.js';
import { patchHealthCheck, startHealthCheck } from '../deploy/deploy-health-store.js';
import { createDeployment, updateDeploymentStatus } from '../deploy/deployment-store.js';
import type { EmailMessage, EmailSendResult } from '../email-sender.js';
import { recordEpicStart } from '../epic-plan-approval.js';
import { createMembership, deleteMembership } from '../memberships-store.js';
import { handleBroadcastForNotifications } from '../notification-fanout.js';
import { listNotifications } from '../notifications-store.js';
import { registerReportSection } from '../operations-report-registry.js';
import { createOperationsReports, type OperationsReportDeps } from '../operations-report.js';
import {
  deleteProjectReports,
  listReports,
  readReportSettings,
  saveReportSettings,
} from '../operations-report-store.js';
import { getActiveOrgId } from '../orgs.js';
import {
  finishDrill,
  insertDatabase,
  insertDrill,
  saveDrillResult,
} from '../preview/production-database-store.js';
import { newDatabaseName, newPassword } from '../preview/production-database-sql.js';
import { pauseAutomaticWork, storeAutonomy } from '../project-autonomy-pause.js';
import { pausedAutonomy, resumedAutonomy } from '../project-autonomy.js';
import { findProject } from '../project-model.js';
import { projectSpend } from '../project-spend.js';
import { listAutomaticWorkStops, noteAutomaticWorkStops } from '../project-stop-history.js';
import { insertProductRun, patchProductRun } from '../product-owner-store.js';
import type { EpicReview, ProductCase } from '../../shared/utils/productOwner.js';
import type { Project } from '../types.js';
import { createUser } from '../users-store.js';
import {
  DEFAULT_REPORT_SCHEDULE,
  reportRoute,
  type OperationsReportWire,
  type OperationsReportsWire,
  type ReportSchedule,
} from '../../shared/utils/operationsReport.js';
import type { ProjectCostsWire } from '../../shared/utils/projectCosts.js';
import { DEPLOY_UNHEALTHY } from '../../shared/utils/projectAutonomy.js';
import { autonomy } from './autonomy.js';
import { createProject, getRequest } from './helpers.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Monday 15 June 2026, when the report of the week before goes out. */
const MONDAY = Date.UTC(2026, 5, 15);
const WEEK_START = MONDAY - 7 * DAY;
const SENT_AT = MONDAY + 8 * HOUR;
const sql = (at: number) => new Date(at).toISOString().slice(0, 19).replace('T', ' ');

let request: supertest.Agent;
let ownerId: string;
let project: Project;
let now: number;
const sendEmail = vi.fn<(m: EmailMessage) => Promise<EmailSendResult>>();
const runModel = vi.fn<NonNullable<OperationsReportDeps['runModel']>>();

function person(role: 'User' | 'Admin' = 'User'): string {
  const username = `report-${randomUUID().slice(0, 8)}@example.com`;
  const { id } = createUser({ username, passwordHash: 'h' });
  createMembership(id, getActiveOrgId(), role);
  return id;
}

beforeAll(async () => {
  request = await getRequest();
}, 60_000);

beforeEach(async () => {
  ownerId = person();
  const { id } = await createProject({ name: 'Shop' });
  project = findProject(id as string)!;
  project.autonomy = autonomy({ ownerUserId: ownerId });
  now = SENT_AT;
  covered(WEEK_START);
  sendEmail.mockReset().mockResolvedValue({ sent: true });
  runModel.mockReset().mockRejectedValue(new Error('no model here'));
});
afterEach(() => {
  delete project.autonomy;
  config.apiKey = null;
});

function covered(coveredTo: number, schedule: ReportSchedule = DEFAULT_REPORT_SCHEDULE): void {
  saveReportSettings(project.id, { schedule, coveredTo, changedAt: coveredTo });
}

const reporter = (over: Partial<OperationsReportDeps> = {}) =>
  createOperationsReports({
    cfg: config,
    orgs: () => [{ orgId: getActiveOrgId(), handle: currentDbHandle(), error: null }],
    // Copies, as for an organization that is not active: a change shows only when read again.
    projectsIn: () => [structuredClone(project)],
    notify: (event) => handleBroadcastForNotifications(event, {}),
    projectViewers: () => [],
    sendEmail,
    publicUrl: () => 'https://hub.example.com/',
    runModel,
    now: () => now,
    ...over,
  });
const tick = (at = now, over: Partial<OperationsReportDeps> = {}) => {
  now = at;
  return reporter(over).tick();
};

const url = (rest = '') => `/api/projects/${project.id}/operations-reports${rest}`;
const list = async (): Promise<OperationsReportsWire> =>
  (await request.get(url()).expect(200)).body;
async function newest(): Promise<OperationsReportWire> {
  const { reports } = await list();
  return (await request.get(url(`/${reports[0]!.id}`)).expect(200)).body;
}
const section = (report: OperationsReportWire, key: string) =>
  report.content.sections.find((s) => s.key === key);
const figure = (report: OperationsReportWire, key: string, name: string) =>
  section(report, key)?.figures.find((f) => f.key === name)?.value;
const titles = (report: OperationsReportWire, key: string, title: string) =>
  section(report, key)
    ?.lists.find((l) => l.title === title)
    ?.items.map((i) => i.title) ?? [];
const inbox = (userId = ownerId) =>
  listNotifications(userId, {}).items.filter((n) => n.category === 'operations_report');

function spend(usd: number | null, at: number): void {
  getDb()
    .prepare(
      `INSERT INTO model_spend_turns (turn_id, project_id, session_id, agent_id, engine, cost_usd, recorded_at)
       VALUES (?, ?, 's', 'a', 'claude-code', ?, ?)`,
    )
    .run(randomUUID(), project.id, usd, sql(at));
}

async function board() {
  const base = `/api/projects/${project.id}/board`;
  const { columns } = (await request.get(base).expect(200)).body as {
    columns: Array<{ id: string; name: string }>;
  };
  const column = (name: string) => columns.find((c) => c.name === name)!.id;
  return {
    async epic(name: string, description = '') {
      const { body } = await request.post(`${base}/epics`).send({ name, description });
      return body.id as string;
    },
    async card(
      title: string,
      at: { done?: number; created?: number; epicId?: string; source?: string },
    ) {
      const { body } = await request.post(`${base}/cards`).send({
        title,
        columnId: column(at.done === undefined ? 'To Do' : 'Done'),
        epicId: at.epicId,
      });
      getDb()
        .prepare(
          `UPDATE kanban_cards SET completed_at = ?, created_at = ?, source_type = ? WHERE id = ?`,
        )
        .run(
          at.done === undefined ? null : sql(at.done),
          sql(at.created ?? WEEK_START - DAY),
          at.source ?? null,
          body.id,
        );
    },
  };
}

function deploy(at: number, status: 'success' | 'error', trigger = 'push'): string {
  const { id } = createDeployment({
    ...{ projectId: project.id, environment: 'production', ref: 'main', trigger },
  });
  updateDeploymentStatus(id, status, {});
  getDb()
    .prepare('UPDATE deployments SET created_at = @at, completed_at = @at WHERE id = @id')
    .run({ id, at: sql(at) });
  return id;
}

describe('the figures', () => {
  it('match the board, the deployments and the costs, and count each boundary once', async () => {
    const b = await board();
    const epicId = await b.epic('Reservations');
    await b.card('First second', { done: WEEK_START, epicId });
    await b.card('Last second', { done: MONDAY - 1000 });
    await b.card('The week before', { done: WEEK_START - 1000 });
    await b.card('This week', { done: MONDAY });
    getDb()
      .prepare('UPDATE kanban_epics SET completed_at = ? WHERE id = ?')
      .run(sql(WEEK_START + DAY), epicId);

    deploy(WEEK_START, 'success');
    deploy(WEEK_START + DAY, 'error');
    deploy(MONDAY, 'success');
    const failed = deploy(WEEK_START + 2 * DAY, 'success');
    const back = deploy(WEEK_START + 2 * DAY + HOUR, 'success', 'auto_rollback');
    startHealthCheck({
      deployment: {
        id: failed,
        project_id: project.id,
        environment: 'production',
        trigger: 'push',
      },
      health: { url: 'https://x.example', status: 200, startTimeoutSeconds: 1, windowSeconds: 1 },
      ...{ from: null, rangeLinks: null, deployLog: '', now: WEEK_START },
    });
    patchHealthCheck(failed, {
      ...{ state: 'unhealthy', rollback_deployment_id: back, rollback_result: 'verified' },
    });

    project.autonomy!.modelSpend = { dailyUsd: 10, monthlyUsd: 60 };
    project.autonomy!.totalSpend = { monthlyUsd: 80 };
    spend(3.25, WEEK_START);
    spend(1.5, MONDAY - 1000);
    spend(null, WEEK_START + DAY);
    spend(20, WEEK_START - 1000);
    spend(40, MONDAY);

    await tick();
    const report = await newest();
    expect(report).toMatchObject({
      periodStart: new Date(WEEK_START).toISOString(),
      periodEnd: new Date(MONDAY).toISOString(),
    });

    expect(titles(report, 'shipped', 'Cards')).toEqual(['First second', 'Last second']);
    expect(titles(report, 'shipped', 'Epics')).toEqual(['Reservations']);
    const { cards } = (await request.get(`/api/projects/${project.id}/board`).expect(200)).body;
    const inWeek = (at: string | null) => !!at && at >= sql(WEEK_START) && at < sql(MONDAY);
    expect(figure(report, 'shipped', 'cards')).toBe(
      cards.filter((c: { completed_at: string | null }) => inWeek(c.completed_at)).length,
    );

    const { deployments } = (
      await request.get(`/api/projects/${project.id}/deployments`).expect(200)
    ).body as { deployments: Array<{ trigger: string; completed_at: string }> };
    const ended = deployments.filter((d) => inWeek(d.completed_at));
    expect(figure(report, 'deploys', 'deploys')).toBe(
      ended.filter((d) => d.trigger === 'push').length,
    );
    expect(figure(report, 'deploys', 'deploys')).toBe(3);
    expect(figure(report, 'deploys', 'rollbacks')).toBe(1);
    expect(figure(report, 'deploys', 'failed')).toBe(1);
    expect(figure(report, 'deploys', 'unhealthy')).toBe(1);

    const spent = projectSpend(getDb(), project.id, { from: sql(WEEK_START), to: sql(MONDAY) });
    // The run that reported nothing counts at the estimate the caps use.
    expect(figure(report, 'costs', 'model')).toBeCloseTo(spent.totals.total_usd + 2);
    vi.useFakeTimers({ now: SENT_AT, toFake: ['Date'] });
    const costs = (await request.get(`/api/projects/${project.id}/costs`).expect(200))
      .body as ProjectCostsWire;
    vi.useRealTimers();
    const days = costs.days.filter((d) => inWeek(`${d.day} 00:00:00`));
    expect(days).toHaveLength(7);
    for (const [key, of] of [
      ['model', 'modelUsd'],
      ['hosting', 'hostingUsd'],
      ['database', 'databaseUsd'],
      ['total', 'totalUsd'],
    ] as const) {
      expect(figure(report, 'costs', key)).toBeCloseTo(days.reduce((sum, d) => sum + d[of], 0));
    }
    const cap = section(report, 'costs')!.figures.find((f) => f.key === 'cap_total_monthly')!;
    expect(cap).toMatchObject({
      value: 80,
      note: '$26.75 used in June 2026 by the end of this period',
    });
    expect(figure(report, 'costs', 'cap_model_daily')).toBe(10);
  });

  it('say that nothing was shipped, and the report is still sent', async () => {
    await tick();
    const report = await newest();
    expect(section(report, 'shipped')!.notes[0]).toContain('Nothing was shipped');
    expect(section(report, 'deploys')!.notes).toEqual(['Nothing was deployed in this period.']);
    expect(report.content.waiting).toEqual([]);
    expect(inbox()).toHaveLength(1);
    expect(sendEmail.mock.calls[0]![0].text).toContain('Nothing is waiting for you.');
  });

  it('list a failed restore drill with the app, the time and the reason', async () => {
    const [id, drillId] = [randomUUID(), randomUUID()];
    insertDatabase({
      ...{ id, orgId: getActiveOrgId(), projectId: project.id, name: newDatabaseName() },
      ...{ password: newPassword(), limitBytes: 1e9, now: WEEK_START },
    });
    const at = WEEK_START + DAY;
    insertDrill({ id: drillId, temporaryId: drillId, startedAt: at, restoreTime: at });
    finishDrill(drillId, false, at);
    saveDrillResult({
      ...{ drillId, databaseId: id, ok: false, checkedAt: at },
      detail: 'The restored database is empty.',
    });
    await tick();
    const { figures, lists } = section(await newest(), 'restore_drills')!;
    expect(figures.map((f) => f.value)).toEqual([1, 1]);
    expect(lists[0]!.items).toEqual([
      { title: 'Shop', detail: 'The restored database is empty.', at: new Date(at).toISOString() },
    ]);
    // The next report has none since this one.
    await tick(SENT_AT + 7 * DAY);
    expect(section(await newest(), 'restore_drills')).toBeUndefined();
  });

  it('name signals, the epic and who started it, approvals and pauses', async () => {
    const b = await board();
    const epicId = await b.epic('Gift cards', 'Guests buy a gift card.');
    await b.card('Sell one', { epicId });
    recordEpicStart(project, epicId, { approvedBy: ownerId });
    await b.card('Errors at checkout', {
      source: 'signal',
      created: WEEK_START,
      done: MONDAY - DAY,
    });
    await b.card('Unhealthy release', { source: 'deploy_health', created: WEEK_START + DAY });

    const ask = (requestedAt: number, target: string, waiting = true) =>
      insertApprovalRequest({
        ...{ sessionId: '', userId: ownerId, agentId: '', projectId: project.id, profileId: null },
        ...{ action: 'send', target, domain: null, details: '', askKind: 'outside_message' },
        ...{ requestedAt, expiresAt: requestedAt + DAY, orgId: getActiveOrgId() },
        ...(waiting && { waiting: { type: 't', ref: randomUUID() } }),
      });
    ask(SENT_AT - 5 * HOUR, 'mail to ana@customer.example');
    const old = ask(WEEK_START, 'x');
    settleApprovalRequest(old.id, { status: 'denied', resolution: 'timeout' }, WEEK_START + DAY);
    markWaitingTold(old.id, WEEK_START + DAY);
    const lost = ask(WEEK_START, 'y');
    settleApprovalRequest(lost.id, { status: 'allowed', resolution: 'allow_once' }, WEEK_START + 1);
    markWaitingUndelivered(lost.id, 'It was not sent.');
    markWaitingTold(lost.id, WEEK_START + 2 * DAY);

    vi.useFakeTimers({ now: WEEK_START + 3 * DAY, toFake: ['Date'] });
    const deps = { saveProjects: () => {}, broadcast: () => {} };
    pauseAutomaticWork(project, DEPLOY_UNHEALTHY, deps);
    vi.setSystemTime(WEEK_START + 3 * DAY + 2 * HOUR);
    storeAutonomy(project, resumedAutonomy(project, project.autonomy!), deps.saveProjects);
    vi.useRealTimers();

    await tick();
    const report = await newest();
    expect([figure(report, 'signals', 'opened'), figure(report, 'signals', 'closed')]).toEqual([
      2, 1,
    ]);
    const [epic] = section(report, 'epics')!.lists[0]!.items;
    expect(epic!.title).toBe('Gift cards');
    expect(epic!.detail).toContain('Guests buy a gift card.');
    expect(epic!.detail).toMatch(/Started by report-/);
    expect(section(report, 'approvals')!.figures.map((f) => f.value)).toEqual([1, 1, 1]);
    expect(report.content.waiting).toEqual([
      expect.objectContaining({
        title: 'Message to someone outside the Hub',
        detail: expect.stringContaining('Waiting for 5 hours.'),
      }),
    ]);
    expect(section(report, 'pauses')!.lists[0]!.items).toEqual([
      expect.objectContaining({
        title: 'Paused after an unhealthy deploy that could not be undone',
        detail: 'For 2 hours.',
      }),
    ]);
    expect(JSON.stringify(report.content)).not.toContain('customer');
  });
});

describe('the current epic', () => {
  it('is one that runs, also with every ticket done, and one still without tickets', async () => {
    const b = await board();
    const finishing = await b.epic('Finishing');
    await b.card('The last ticket', { epicId: finishing, done: MONDAY - DAY });
    getDb().prepare('UPDATE kanban_epics SET autonomous = 1 WHERE id = ?').run(finishing);
    await b.epic('Still being planned');
    const over = await b.epic('Over');
    await b.card('Its ticket', { epicId: over, done: MONDAY - DAY });
    runModel.mockResolvedValue('["epics_1"]');

    await tick();
    const report = await newest();
    expect(titles(report, 'epics', 'Running')).toEqual(['Finishing']);
    expect(titles(report, 'epics', 'Waiting to start or go on')).toEqual(['Still being planned']);
    expect(report.summary).toContain('The epic "Finishing" is running. 1 of 1 ticket done.');
  });
});

describe('the product owner', () => {
  it('has the case of its last plan and whether the measure of an earlier epic moved', async () => {
    await tick();
    expect(section(await newest(), 'product_owner')).toBeUndefined();

    const epicId = await (await board()).epic('Evening reminder');
    const run = { project_id: project.id, trigger: 'epic_completed' } as const;
    const result: EpicReview = {
      ...{ epicId: 'e0', epicName: 'First version', measureName: 'Visits', unit: 'visits' },
      ...{ direction: 'up', before: 12, after: 30, result: 'moved', reason: null },
      ...{
        shippedAt: new Date(MONDAY).toISOString(),
        judgedAt: new Date(MONDAY + DAY).toISOString(),
      },
    };
    insertProductRun({
      ...{ ...run, state: 'started', created_at: WEEK_START, result_json: JSON.stringify(result) },
    });
    const plan: ProductCase = {
      ...{ goal: 'More visits.', measureId: 'v', measureName: 'Visits', direction: 'up' },
      ...{ why: 'ana@customer.example forgets.', alternatives: 'None.', notDoing: 'No texts.' },
      ...{ boundary: 'No till.', leftOut: [], reviews: [] },
    };
    const waiting = insertProductRun({
      ...{ ...run, state: 'waiting', created_at: MONDAY + DAY, epic_id: epicId },
      case_json: JSON.stringify(plan),
    });
    runModel.mockResolvedValue('["product_owner_1","product_owner_2"]');
    await tick(SENT_AT + 7 * DAY);
    const report = await newest();
    const [planned, earlier] = section(report, 'product_owner')!.lists;
    const status = 'Planned, waits for your approval: "Evening reminder".';
    const moved =
      '"First version": its measure Visits moved the way it was meant to (12 visits before, 30 visits after).';
    expect(planned!.items[0]!.title).toBe(status);
    expect(planned!.items).toContainEqual({ title: 'Why this', detail: '[address] forgets.' });
    expect(earlier!.items.map((i) => i.title)).toEqual([moved]);
    expect(report.summary).toContain(`Product owner: ${status} ${moved}`);

    // What it hands in while it plans again is not accepted yet.
    patchProductRun(waiting.id, { state: 'started' });
    insertProductRun({
      ...{ ...run, state: 'planning', created_at: MONDAY + 8 * DAY },
      case_json: JSON.stringify({ ...plan, goal: 'Not accepted.' }),
    });
    await tick(SENT_AT + 14 * DAY);
    const later = await newest();
    expect(section(later, 'product_owner')!.notes).toEqual([
      'Its latest run: Planning the next epic.',
    ]);
    expect(JSON.stringify(later.content)).not.toContain('Not accepted.');
  });
});

describe('what else waits for the person', () => {
  it('is a launch that failed, a setup that stopped and announcements that are stopped', async () => {
    createLaunchRun(project, { description: 'A shop', createdBy: null, now: WEEK_START });
    patchLaunchRun(project.id, { state: 'failed', step: 'deploy' });
    patchLaunchStep(project.id, 'deploy', {
      ...{ state: 'failed', reason: 'deploy_failed', detail: 'raw output of a command' },
    });
    getDb()
      .prepare(
        `INSERT INTO setup_records (project_id, kind, session_id, agent_id, status, reason, started_at)
         VALUES (?, 'finalize', ?, 'a', 'stopped', 'no_test_command', 1)`,
      )
      .run(project.id, randomUUID());
    const mail = { orgId: getActiveOrgId(), projectId: project.id };
    saveSender(mail, 'Shop', 'token', WEEK_START);
    saveSenderReport(mail, {
      ...{ subscribers: 0, today: { day: '2026-06-14', transactional: 0, announcement: 0 } },
      stop: { reason: 'bounces', at: WEEK_START },
    } as never);
    for (const [i, state] of ['sent', 'sent', 'sent', 'bounced'].entries()) {
      saveMessage(mail, {
        ...{ id: randomUUID(), kind: 'transactional', recipient: 'ana@customer.example', state },
        ...{ detail: null, createdAt: WEEK_START + i, updatedAt: WEEK_START + i },
      } as never);
    }

    await tick();
    const report = await newest();
    expect(report.content.waiting.map((item) => item.title)).toEqual([
      'The launch stopped at "Deploy to production for the first time"',
      'The setup of "Finalize checks" stopped',
      'Allow announcements of the app again',
    ]);
    expect(report.content.waiting[1]!.detail).toContain('No command that tests the project');
    expect(figure(report, 'app_email', 'bounce_rate')).toBe(25);
    expect(JSON.stringify(report.content)).not.toMatch(/raw output|customer/);
  });
});

describe('a section that throws', () => {
  it('is shown as unavailable, and nothing claims that nothing waits', async () => {
    const remove = registerReportSection({
      ...{ key: 'broken', title: 'Broken part', order: 1 },
      read: () => {
        throw new Error('secret detail');
      },
    });
    const removeEmpty = registerReportSection({
      ...{ key: 'absent', title: 'Not for this project', order: 2, read: () => null },
    });
    vi.spyOn(console, 'error').mockImplementationOnce(() => {});
    await tick();
    remove();
    removeEmpty();
    const report = await newest();
    expect(report.content.sections[0]).toMatchObject({ key: 'broken', figures: [] });
    expect(report.content.sections[0]!.unavailable).toBeTruthy();
    expect(report.content.waitingUnknown).toEqual(['Broken part']);
    expect(section(report, 'absent')).toBeUndefined();
    expect(section(report, 'shipped')).toBeDefined();
    const { text } = sendEmail.mock.calls[0]![0];
    expect(text).not.toContain('Nothing is waiting');
    expect(text).not.toContain('secret detail');
  });
});

describe('sending', () => {
  it('links the email and the inbox item to the same page', async () => {
    await tick();
    const { id } = listReports(project.id, 1)[0]!;
    const { to, text, html } = sendEmail.mock.calls[0]![0];
    expect(to).toMatch(/^report-.*@example\.com$/);
    const page = `https://hub.example.com/${reportRoute(project.id, id)}`;
    expect(text).toContain(page);
    expect(html).toContain(`href="${page}"`);
    expect(inbox()[0]!.data).toMatchObject({ projectId: project.id, reportId: id });
  });

  it('happens once per period, with overlapping ticks and after a restart', async () => {
    let finish!: () => void;
    runModel.mockImplementationOnce(
      () => new Promise((_, reject) => (finish = () => reject(new Error('slow')))),
    );
    const one = reporter();
    const first = one.tick();
    const second = one.tick();
    await vi.waitFor(() => expect(runModel).toHaveBeenCalled());
    finish();
    await Promise.all([first, second]);
    await tick(SENT_AT + 60_000);
    await tick(MONDAY + 7 * DAY + 8 * HOUR - 1);
    expect(listReports(project.id, 9)).toHaveLength(1);
    expect(runModel).toHaveBeenCalledTimes(1);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(inbox()).toHaveLength(1);
    await tick(MONDAY + 7 * DAY + 8 * HOUR);
    expect(listReports(project.id, 9)).toHaveLength(2);
    expect(sendEmail).toHaveBeenCalledTimes(2);
  });

  it('repeats neither the model call nor the email when the Hub stopped during them', async () => {
    await tick();
    const { id } = listReports(project.id, 1)[0]!;
    getDb()
      .prepare(
        `UPDATE operations_reports SET summary_state = 'writing', email_state = 'sending' WHERE id = ?`,
      )
      .run(id);
    await tick(SENT_AT + 60_000);
    expect(runModel).toHaveBeenCalledTimes(1);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect((await newest()).emailNote).toContain('may not have arrived');
  });

  it('sends one report for the time the Hub was down', async () => {
    await tick(MONDAY + 21 * DAY + 3 * DAY);
    const reports = listReports(project.id, 9);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ period_start: WEEK_START, period_end: MONDAY + 21 * DAY });
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it('is not before its hour, and begins with the day a project is first seen', async () => {
    await tick(SENT_AT - 1);
    expect(listReports(project.id, 1)).toEqual([]);
    deleteProjectReports(project.id);
    await tick(SENT_AT);
    expect(listReports(project.id, 1)).toEqual([]);
    expect(readReportSettings(project.id)).toMatchObject({ coveredTo: MONDAY });
  });

  it('goes on while the project is paused, without a model call', async () => {
    project.autonomy = pausedAutonomy(project.autonomy!, 'Holiday', new Date(SENT_AT - 3 * DAY));
    await tick();
    const report = await newest();
    expect(runModel).not.toHaveBeenCalled();
    expect(report.summary).toBeNull();
    expect(report.summaryNote).toContain('on hold');
    expect(report.content.waiting[0]).toMatchObject({
      title: 'Resume the project, or keep it paused',
      detail: 'Automatic work has been paused for 3 days. Holiday.',
    });
    expect(inbox()).toHaveLength(1);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it('goes on at the model cap, without a model call', async () => {
    project.autonomy!.modelSpend = { dailyUsd: null, monthlyUsd: 5 };
    spend(5, Date.now());
    await tick();
    expect(runModel).not.toHaveBeenCalled();
    expect((await newest()).content.waiting[0]!.title).toBe('Stopped at the model spend cap');
    expect(inbox()).toHaveLength(1);
  });

  it('sends the figures when the summary fails or the answer is not a choice', async () => {
    await tick();
    expect((await newest()).summaryNote).toContain('no written summary');
    expect(sendEmail).toHaveBeenCalledTimes(1);

    runModel.mockResolvedValue('You shipped 412 cards.');
    await tick(SENT_AT + 7 * DAY);
    expect((await newest()).summary).toBeNull();
    expect(sendEmail.mock.calls[1]![0].text).not.toContain('412');

    runModel.mockResolvedValue('["deploys_1"]');
    await tick(SENT_AT + 14 * DAY);
    const summary = 'Nothing is waiting for you. Nothing was deployed in this period.';
    expect((await newest()).summary).toBe(summary);
    expect(sendEmail.mock.calls[2]![0].text).toContain(summary);
  });

  it('opens the summary with what waits, whatever the model chose', async () => {
    createDeployment({
      ...{ projectId: project.id, environment: 'production', ref: 'main' },
      status: 'awaiting_approval',
    });
    runModel.mockResolvedValue('["shipped_1"]');
    await tick();
    expect((await newest()).summary).toMatch(
      /^Waiting for you: Approve the deploy to production\. /,
    );
  });

  it('says once that the Hub has no outgoing mail, and still fills the inbox', async () => {
    sendEmail.mockResolvedValue({ sent: false, reason: 'smtp_not_configured' });
    await tick();
    await tick(SENT_AT + HOUR);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(inbox()).toHaveLength(1);
    const report = await newest();
    expect(report.emailNote).toContain('no outgoing email');
    expect(JSON.stringify(report).match(/outgoing email/g)).toHaveLength(1);
  });

  it('says that the summary and the email are still to come until they are not', async () => {
    const settling = async () => (await newest()).settling;
    const during: boolean[] = [];
    runModel.mockImplementationOnce(async () => {
      during.push(await settling());
      return '["deploys_1"]';
    });
    sendEmail.mockImplementationOnce(async () => {
      during.push(await settling());
      return { sent: false, reason: 'send_failed' };
    });
    await tick();
    // The email is tried again later.
    expect([...during, await settling()]).toEqual([true, true, true]);
    await tick(SENT_AT + HOUR);
    expect(await settling()).toBe(false);
  });

  it('tries a failed email three times', async () => {
    sendEmail.mockResolvedValue({ sent: false, reason: 'send_failed' });
    for (let i = 0; i < 8; i++) await tick(SENT_AT + i * HOUR);
    expect(sendEmail).toHaveBeenCalledTimes(3);
    expect((await newest()).emailNote).toContain('could not be sent');
  });

  it('waits for a new owner, who gets only the newest report', async () => {
    deleteMembership(ownerId, getActiveOrgId());
    await tick();
    await tick(SENT_AT + 7 * DAY);
    expect(sendEmail).not.toHaveBeenCalled();
    const next = person();
    project.autonomy!.ownerUserId = next;
    await tick(SENT_AT + 7 * DAY + HOUR);
    expect(inbox()).toEqual([]);
    expect(inbox(next)).toHaveLength(1);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(inbox(next)[0]!.data).toMatchObject({ reportId: listReports(project.id, 1)[0]!.id });
  });

  it('stays in the organization of the project, also when another one is active', async () => {
    const other = openDbHandle(mkdtempSync(path.join(tmpdir(), 'report-org-')));
    withDbHandle(other, () => covered(WEEK_START));
    project.autonomy!.ownerUserId = null;
    await tick(SENT_AT, {
      orgs: () => [
        { orgId: 'broken', handle: null, error: 'gone' },
        { orgId: 'other', handle: other, error: null },
      ],
    });
    expect(listReports(project.id, 1)).toEqual([]);
    const [row] = withDbHandle(other, () => listReports(project.id, 2));
    // Written after the model call was awaited.
    expect(row).toMatchObject({ summary_state: 'failed', email_state: 'no_address' });
  });
});

describe('a project without the option, or with it off', () => {
  it('sends nothing and answers 404', async () => {
    const plain = findProject((await createProject({ name: 'Plain' })).id as string)!;
    project.autonomy!.enabled = false;
    await tick(SENT_AT, { projectsIn: () => structuredClone([plain, project]) });
    for (const p of [plain, project]) {
      expect(listReports(p.id, 1)).toEqual([]);
      const base = `/api/projects/${p.id}/operations-reports`;
      await request.get(base).expect(404);
      await request.get(`${base}/x`).expect(404);
      await request.put(`${base}/schedule`).send(DEFAULT_REPORT_SCHEDULE).expect(404);
    }
    expect(readReportSettings(plain.id)).toBeNull();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(inbox()).toEqual([]);

    // Turned on again, the period that ended meanwhile is not made up for.
    project.autonomy!.enabled = true;
    await tick(SENT_AT + HOUR);
    expect(listReports(project.id, 1)).toEqual([]);
    await tick(SENT_AT + 7 * DAY);
    expect(listReports(project.id, 1)[0]).toMatchObject({ period_start: MONDAY });
  });
});

describe('the schedule', () => {
  it('is weekly until it is changed, and a change sends nothing at once', async () => {
    deleteProjectReports(project.id);
    expect(await list()).toMatchObject({ schedule: DEFAULT_REPORT_SCHEDULE, reports: [] });
    const daily = { every: 'day', weekday: 1, hour: 6 };
    const { body } = await request.put(url('/schedule')).send(daily).expect(200);
    expect(body.schedule).toEqual(daily);
    expect((await list()).schedule).toEqual(daily);
    await request
      .put(url('/schedule'))
      .send({ ...daily, hour: 24 })
      .expect(400);

    saveReportSettings(project.id, {
      ...{ schedule: daily as ReportSchedule, coveredTo: WEEK_START, changedAt: SENT_AT - HOUR },
    });
    await tick();
    expect(listReports(project.id, 1)).toEqual([]);
    await tick(MONDAY + DAY + 6 * HOUR);
    expect(listReports(project.id, 1)[0]).toMatchObject({
      ...{ period_start: WEEK_START, period_end: MONDAY + DAY },
    });
  });

  it.each([
    [
      'the schedule is changed',
      () => request.put(url('/schedule')).send({ every: 'week', weekday: 3, hour: 20 }).expect(200),
    ],
    ['the option is turned off', () => void (project.autonomy!.enabled = false)],
  ])('sends nothing when %s while a section is read', async (_, change) => {
    let reading!: () => void;
    let goOn!: () => void;
    const started = new Promise<void>((resolve) => (reading = resolve));
    const held = new Promise<void>((resolve) => (goOn = resolve));
    const remove = registerReportSection({
      ...{ key: 'slow', title: 'Slow', order: 1 },
      read: async () => {
        reading();
        await held;
        return null;
      },
    });
    const ticking = tick();
    await started;
    await change();
    goOn();
    await ticking;
    remove();
    expect(listReports(project.id, 1)).toEqual([]);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(readReportSettings(project.id)!.coveredTo).toBe(WEEK_START);
  });

  it('can be changed by an Admin and the person it goes to, never by an agent', async () => {
    config.apiKey = 'report-secret';
    const put = (key: string, headers: Record<string, string> = {}) =>
      request
        .put(url('/schedule'))
        .set({ 'x-api-key': key, ...headers })
        .send(DEFAULT_REPORT_SCHEDULE);
    const key = (id: string) => createApiKey(id, randomUUID()).token;
    await put(key(person())).expect(403);
    await put(key(person('Admin'))).expect(200);
    await put(key(ownerId)).expect(200);
    await put(key(ownerId), { 'x-agent-hub-session-id': 's' }).expect(403);
    await put('report-secret').expect(403);
  });
});

describe('turning the option off while the report is being sent', () => {
  const off = async () => {
    project.autonomy!.enabled = false;
    // Another look, which closes what is still to be sent.
    await reporter().tick();
  };

  it('stays in force when the inbox write then fails', async () => {
    await tick(SENT_AT, {
      notify: async () => {
        await off();
        return { settled: [] };
      },
    });
    project.autonomy!.enabled = true;
    await tick(SENT_AT + HOUR);
    expect(inbox()).toEqual([]);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('stays in force when the email then fails', async () => {
    sendEmail.mockImplementationOnce(async () => {
      await off();
      return { sent: false, reason: 'send_failed' };
    });
    await tick();
    project.autonomy!.enabled = true;
    await tick(SENT_AT + HOUR);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect((await newest()).emailNote).toContain('could not be sent');
  });

  it('sends nothing when it happens during the model call', async () => {
    runModel.mockImplementationOnce(async () => {
      await off();
      return '["deploys_1"]';
    });
    await tick();
    project.autonomy!.enabled = true;
    await tick(SENT_AT + HOUR);
    expect(inbox()).toEqual([]);
    expect(sendEmail).not.toHaveBeenCalled();
  });
});

describe('the history of stops', () => {
  it('keeps each cap and pause with its length, and no pause a person made', () => {
    project.autonomy!.modelSpend = { dailyUsd: null, monthlyUsd: 5 };
    noteAutomaticWorkStops(project, 1000);
    spend(5, Date.now());
    noteAutomaticWorkStops(project, 2000);
    noteAutomaticWorkStops(project, 3000);
    project.autonomy = pausedAutonomy(project.autonomy!, 'Holiday');
    noteAutomaticWorkStops(project, 4000);
    project.autonomy.modelSpend = { dailyUsd: null, monthlyUsd: 50 };
    noteAutomaticWorkStops(project, 5000);
    expect(listAutomaticWorkStops(project.id, 0, 9000)).toEqual([
      expect.objectContaining({ reason: 'model_spend_cap', startedAt: 2000, endedAt: 5000 }),
    ]);
  });
});

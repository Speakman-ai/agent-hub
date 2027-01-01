/**
 * Goals to look at and change:
 *
 *   self-running-goals            a goals file with four measures the Hub reads, each with
 *                                 records behind it and two weeks of earlier values, and
 *                                 one a person enters
 *   self-running-goals-malformed  a goals file whose frontmatter is not YAML
 *   allotment-swap                made the way New Project makes one, so its goals file is
 *                                 the one the Hub wrote from the description
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { getDb } from '../db.js';
import { patchHealthCheck, startHealthCheck } from '../deploy/deploy-health-store.js';
import {
  createDeployment,
  ensureDeploymentEnvironment,
  updateDeploymentStatus,
} from '../deploy/deployment-store.js';
import { createLogSource } from '../logs/log-sources-store.js';
import { insertLogRecords } from '../logs/logs-db.js';
import { SEVERITY_NUMBER } from '../logs/logs-schema.js';
import { goalsFileContent } from '../project-goals-file.js';
import { recordGoalValue } from '../project-goals-store.js';
import { findProject } from '../project-model.js';
import { getRumEventsDb } from '../replays/rum-events-db.js';
import { createSupportTicket } from '../support-tickets-store.js';
import { BULK_USERS } from './bulk/projects.js';
import { PROJECT_GOALS_FILE } from '../../shared/utils/projectGoals.js';

/**
 * `plain`: one measure, whose number a person enters. `visitors`: visits and sign-ups, as
 * the edge counts them. `revenue`: what the Stripe account of the project has.
 */
export type SeedGoals = 'readable' | 'malformed' | 'plain' | 'visitors' | 'revenue';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const READABLE = goalsFileContent({
  audience: 'Market traders who sell from a van and take orders the day before.',
  must: 'Show tomorrow’s orders in the order the van stops.\nTake an order in under a minute.',
  mustNot: 'A till or an accounting program. Traders have those already.',
  measures: [
    { id: 'visits', name: 'Visits', source: 'replay_sessions', unit: null },
    { id: 'errors', name: 'Errors', source: 'log_error_rate', unit: null },
    { id: 'support', name: 'Requests for help', source: 'support_tickets', unit: null },
    { id: 'deploys', name: 'Deploys that went well', source: 'deploy_health', unit: null },
    {
      id: 'traders',
      name: 'Traders on the waiting list',
      source: 'entered_number',
      unit: 'traders',
    },
  ],
  notes: 'Ask Priya at the Saturday market when something is unclear.',
});

const PLAIN = goalsFileContent({
  audience: 'Market traders who sell from a van and take orders the day before.',
  must: 'Show tomorrow’s orders in the order the van stops.',
  mustNot: 'A till or an accounting program. Traders have those already.',
  measures: [
    {
      ...{ id: 'traders', name: 'Traders on the waiting list' },
      ...{ source: 'entered_number', unit: 'traders' },
    },
  ],
  notes: '',
});

const VISITORS = goalsFileContent({
  audience: 'Market traders who sell from a van and take orders the day before.',
  must: 'Show tomorrow’s orders in the order the van stops.',
  mustNot: 'A till or an accounting program. Traders have those already.',
  measures: [
    { id: 'visits', name: 'Visits', source: 'visits', unit: null },
    { id: 'sign_ups', name: 'Sign-ups', source: 'sign_ups', unit: null },
  ],
  notes: '',
});

const REVENUE = goalsFileContent({
  audience: 'Market traders who sell from a van and take orders the day before.',
  must: 'Show tomorrow’s orders in the order the van stops.',
  mustNot: 'A till or an accounting program. Traders have those already.',
  measures: [
    { id: 'mrr', name: 'Income per month', source: 'monthly_recurring_revenue', unit: null },
    { id: 'revenue', name: 'Revenue', source: 'revenue', unit: null },
    { id: 'customers', name: 'Paying traders', source: 'paying_customers', unit: null },
  ],
  notes: '',
});

const MALFORMED = `---
audience: Bakers who open before dawn
must: [Print the baking list
measures:
  - name: Uptime
    source: uptime
---

The list above was never closed.
`;

/** What the four measures of `self-running-goals` read, by their ids. */
export const SEEDED_MEASURES = { visits: 3, errors: 7.5, support: 2, deploys: 75 };

/** On the default branch, before the repository is hosted. */
export function commitGoals(cwd: string, kind: SeedGoals): void {
  const file = path.join(cwd, PROJECT_GOALS_FILE);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    {
      ...{ readable: READABLE, malformed: MALFORMED, plain: PLAIN },
      ...{ visitors: VISITORS, revenue: REVENUE },
    }[kind],
  );
  const who = ['-c', 'user.name=Agent Hub Preview', '-c', 'user.email=preview@example.com'];
  for (const args of [
    ['add', '-A'],
    ['commit', '-q', '-m', 'Write down the goals'],
  ]) {
    execFileSync('git', [...who, ...args], { cwd, stdio: 'pipe' });
  }
}

const sqlTime = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

/** The records behind the measures, once. Each kind also has one that is too old to count. */
export function seedGoalMeasures(projectId: string, now = Date.now()): void {
  const db = getDb();
  if (db.prepare('SELECT 1 FROM goal_measure_values WHERE project_id = ?').get(projectId)) return;

  const visit = getRumEventsDb().prepare(
    `INSERT OR IGNORE INTO rum_sessions
       (session_id, project_id, started_at, ended_at, time_spent, view_count)
     VALUES (?, ?, ?, ?, 60000, 2)`,
  );
  for (const [i, ago] of [2 * HOUR, 30 * HOUR, 3 * DAY, 12 * DAY].entries()) {
    visit.run(`${projectId}-visit-${i}`, projectId, now - ago, now - ago + 60_000);
  }

  const source = createLogSource({ projectId, name: 'web' }, now);
  insertLogRecords(
    Array.from({ length: 41 }, (_, i) => ({
      ...{ projectId, sourceId: source.id },
      timeUnixNano: (i === 40 ? now - 2 * DAY : now - (i + 1) * 60_000) * 1e6,
      ...(i < 3 || i === 40
        ? { severityNumber: SEVERITY_NUMBER.ERROR, body: 'ERROR could not save the order' }
        : { severityNumber: SEVERITY_NUMBER.INFO, body: 'GET /orders 200' }),
    })),
    now,
  );

  for (const [subject, ago] of [
    ['The van stops are in the wrong order', DAY],
    ['How do I print the list?', 4 * DAY],
    ['Can I add a second van?', 20 * DAY],
  ] as const) {
    const { id } = createSupportTicket({ projectId, type: 'question', subject, body: subject });
    db.prepare('UPDATE support_tickets SET created_at = ? WHERE id = ?').run(
      sqlTime(now - ago),
      id,
    );
  }

  ensureDeploymentEnvironment(projectId, 'production');
  for (const [i, state] of ['verified', 'unhealthy', 'verified', 'verified'].entries()) {
    const at = now - (8 - 2 * i) * DAY;
    const { id } = createDeployment({
      ...{ projectId, environment: 'production', trigger: 'push' },
      ref: `${i + 1}`.repeat(40),
      triggeredBy: null,
    });
    const deployment = updateDeploymentStatus(id, 'success')!;
    db.prepare(
      `UPDATE deployments SET created_at = @at, started_at = @at, completed_at = @at,
              updated_at = @at WHERE id = @id`,
    ).run({ id, at: sqlTime(at) });
    startHealthCheck({
      deployment,
      health: {
        ...{ url: 'https://van.example.invalid/healthz', status: 200 },
        ...{ startTimeoutSeconds: 30, windowSeconds: 300 },
      },
      ...{ from: null, rangeLinks: null, deployLog: '', now: at },
    });
    patchHealthCheck(id, {
      ...{ state: state as 'verified' | 'unhealthy', finished: 1 },
      settled_at: new Date(at + 300_000).toISOString(),
    });
  }

  for (let ago = 14; ago > 0; ago--) {
    const at = new Date(now - ago * DAY);
    recordGoalValue(db, projectId, 'replay_sessions', ago > 7 ? 1 : 2, at);
    recordGoalValue(db, projectId, 'log_error_rate', ago > 7 ? 12 : 9, at);
  }
}

/** Quoted by the feature map entry. */
const DESCRIPTION =
  'Allotment Swap is for neighbours who rent an allotment garden and grow more than they can eat. ' +
  'They offer spare vegetables with a photo, and someone close by picks a time to collect them. ' +
  'It must not become a shop: no prices and no payments.';

export async function seedDescribedProject(
  send: <T>(method: 'GET' | 'POST', url: string, json?: unknown) => Promise<T>,
): Promise<void> {
  const id = 'allotment-swap';
  if (findProject(id)) return;
  await send('POST', '/api/projects/provision', {
    ...{ version: 2, description: DESCRIPTION, name: 'Allotment Swap', icon: '🥕' },
    ...{ appType: 'web-app', stack: 'idk', integrations: ['auth', 'db'], authDetail: 'magic-link' },
    ...{ visibility: 'private', hostOnAgentHub: true },
    autonomy: { level: 'supervised', modelSpend: { dailyUsd: 100 } },
  });
  for (const user of [BULK_USERS.admin, BULK_USERS.user]) {
    await send('POST', `/api/projects/${id}/members`, { userId: user.id });
  }
}

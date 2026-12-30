/** Cards from infra alerts: the real sweep and routes, through the real signal cards core. */
import '../test/setup.js';
import type supertest from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../per-user-cli-spawn.js', async (original) => ({
  ...(await original<typeof import('../per-user-cli-spawn.js')>()),
  assertEngineCredsOrThrow: vi.fn(),
}));

import { getDb, getStmts } from '../db.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import { findProject } from '../project-model.js';
import { createAgent, createProject, getRequest } from '../test/helpers.js';
import type { KanbanCardRow, SessionRow } from '../types.js';
import { createUser } from '../users-store.js';
import { signalSettings, type SignalSettings } from '../../shared/utils/signals.js';
import { getSignalCard, type SignalCardDeps } from '../signals/signal-cards.js';
import { runInfraAlertEvaluation } from './alert-runner.js';
import {
  createInfraAlertRule,
  getInfraAlertForResource,
  setInfraAlertStatus,
  type InfraAlertRuleInput,
} from './alert-store.js';
import { reportInfraAlertChange } from './infra-alert-signal.js';
import { getInfraDb, infraResourceKey } from './infra-db.js';
import { insertInfraMetricPoints } from './infra-metric-store.js';

const MINUTE = 60_000;
const START = Date.UTC(2099, 5, 1, 12);
const ACCOUNT = '123456789012';

let request: supertest.Agent;
let deps: SignalCardDeps;
let ownerId: string;
let now = START;
const chat = vi.fn();
const broadcast = vi.fn();

beforeAll(async () => {
  request = await getRequest();
  const { routeDeps } = await import('../index.js');
  deps = { ...routeDeps, handleChat: chat, broadcast, now: () => now };
  ownerId = createUser({
    username: `infra-signals-${Date.now()}@example.com`,
    passwordHash: 'h',
    createdAt: '2026-01-01T00:00:00Z',
  }).id;
  createMembership(ownerId, getActiveOrgId(), 'User');
}, 60_000);

beforeEach(() => {
  now = START;
  chat.mockReset().mockResolvedValue(undefined);
  broadcast.mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const CARDS_ONLY = { fileCards: true, autoCreateSessions: false, buildLevel: 'manual' as const };

async function setup(
  ruleOver: Partial<InfraAlertRuleInput> = {},
  source: SignalSettings['sources']['infraAlerts'] = CARDS_ONLY,
) {
  const projectId = (await createProject()).id as string;
  await createAgent({ projectId, role: 'dev', name: 'Dev' });
  const settings = signalSettings(null);
  findProject(projectId)!.signals = {
    ...settings,
    sources: { ...settings.sources, infraAlerts: source },
    sessionOwnerUserId: ownerId,
  };
  const rule = createInfraAlertRule(
    projectId,
    {
      name: 'CPU high',
      service: 'ec2',
      namespace: 'AWS/EC2',
      metricName: 'CPUUtilization',
      stat: 'Average',
      periodS: 60,
      threshold: 90,
      comparisonOperator: 'GreaterThanThreshold',
      evaluationPeriods: 1,
      severity: 'critical',
      fileCard: true,
      ...ruleOver,
    },
    START,
  );
  const resourceKey = infraResourceKey({
    projectId,
    accountId: ACCOUNT,
    region: 'us-east-2',
    service: 'ec2',
    resourceId: 'i-0abc',
  });
  getInfraDb()
    .prepare(
      `INSERT INTO infra_resources
         (resource_key, project_id, account_id, region, service, resource_id, name,
          environment, state, first_seen, last_seen)
       VALUES (?, ?, ?, 'us-east-2', 'ec2', 'i-0abc', 'web-1', 'prod', 'running', ?, ?)`,
    )
    .run(resourceKey, projectId, ACCOUNT, START, START);

  const reports: Promise<void>[] = [];
  /** The next tick, `minutes` later; null collects nothing. */
  const tick = async (value: number | null, minutes = 10) => {
    now += minutes * MINUTE;
    if (value !== null) {
      insertInfraMetricPoints([
        {
          projectId,
          resourceKey,
          namespace: 'AWS/EC2',
          metricName: 'CPUUtilization',
          dimensions: { InstanceId: 'i-0abc' },
          stat: 'Average',
          periodSeconds: 60,
          tsMs: now - MINUTE,
          value,
        },
      ]);
    }
    const result = runInfraAlertEvaluation({
      nowMs: now,
      projectId,
      broadcast,
      onAlertChange: (change) => reports.push(reportInfraAlertChange(deps, change)),
    });
    await Promise.all(reports.splice(0));
    return result;
  };
  const alert = () => getInfraAlertForResource(rule.id, resourceKey)!;
  const signal = () => getSignalCard({ projectId, source: 'infra_alert', sourceId: alert().id });
  const cards = () =>
    getDb()
      .prepare(
        `SELECT c.* FROM kanban_cards c JOIN kanban_boards b ON b.id = c.board_id
          WHERE b.project_id = ? ORDER BY c.position`,
      )
      .all(projectId) as KanbanCardRow[];
  const comments = (cardId = cards()[0]!.id) =>
    (getStmts().getKanbanCardComments.all(cardId) as Array<{ content: string }>).map(
      (c) => c.content,
    );
  const move = async (cardId: string, name: string) => {
    const board = (await request.get(`/api/projects/${projectId}/board`).expect(200)).body as {
      columns: Array<{ id: string; name: string }>;
    };
    getStmts().moveKanbanCard.run(board.columns.find((c) => c.name === name)!.id, 0, cardId);
  };
  return { projectId, rule, tick, alert, signal, cards, comments, move };
}

describe('an alert that starts firing', () => {
  it('files one card with the rule, the resource, the values and the transitions', async () => {
    const { tick, cards, signal } = await setup();
    await tick(50);
    expect(cards()).toHaveLength(0);
    await tick(95.5);
    await tick(96);
    expect(cards()).toHaveLength(1);
    const card = cards()[0]!;
    expect(card.title).toBe('Infra alert: CPU high on i-0abc');
    for (const text of [
      'Rule: CPU high',
      'Severity: critical',
      'Resource: ec2 i-0abc (web-1)',
      'Condition: CPUUtilization Average > 90 for 1 × 60s',
      'Value: 95.5 (threshold 90)',
      'Firing since: 2099-06-01 12:20 UTC',
      'Environment: `prod, us-east-2`',
      'no data, no data, 95.5',
      '2099-06-01 12:20 UTC  OK -> ALARM (datapoints_breached)',
    ]) {
      expect(card.description).toContain(text);
    }
    expect(card.description).not.toContain(ACCOUNT);
    expect(signal()).toMatchObject({ count: 1, cardId: card.id, sessionId: null });
    expect(chat).not.toHaveBeenCalled();
  });

  it('files nothing when the rule or the project does not', async () => {
    const quiet = [
      await setup({ fileCard: undefined }),
      await setup({ severity: 'warning', cardSeverity: 'critical' }),
      await setup({}, { ...CARDS_ONLY, fileCards: false }),
    ];
    for (const { tick, cards, alert } of quiet) {
      await tick(99);
      expect(alert().state).toBe('ALARM');
      expect(cards()).toHaveLength(0);
    }
    const reached = await setup({ severity: 'warning', cardSeverity: 'warning' });
    await reached.tick(99);
    expect(reached.cards()).toHaveLength(1);
  });

  it('files nothing in a second Hub', async () => {
    const { tick, cards, alert } = await setup();
    vi.stubEnv('AGENT_HUB_PREVIEW', '1');
    await tick(99);
    expect(alert().state).toBe('ALARM');
    expect(cards()).toHaveLength(0);
  });

  it('starts a session at the build level of the source', async () => {
    const { tick, signal } = await setup(
      {},
      { fileCards: true, autoCreateSessions: true, buildLevel: 'push' },
    );
    await tick(99);
    const { sessionId } = signal()!;
    expect(getStmts().getSession.get(sessionId) as SessionRow).toMatchObject({
      finalize_automation: 'push',
    });
    expect(chat).toHaveBeenCalledTimes(1);
  });
});

describe('an alert that has a card', () => {
  it('comments when it resolves and when it fires again, and files no second card', async () => {
    const { tick, cards, comments, signal } = await setup();
    await tick(99);
    await tick(null, 5);
    await tick(12, 85);
    expect(comments()).toHaveLength(1);
    expect(comments()[0]).toContain('Infra alert resolved at');
    expect(comments()[0]).toContain('It fired for 1 h 30 min, since 2099-06-01 12:10 UTC.');
    expect(comments()[0]).toContain('Value at recovery: 12');
    expect(signal()).toMatchObject({ cardState: 'open', cardColumn: 'To Do' });

    for (let i = 0; i < 5; i++) {
      await tick(97);
      await tick(12);
    }
    expect(cards()).toHaveLength(1);
    expect(comments()[1]).toMatch(/^Seen again: 2 times in total/);
    expect(comments()[1]).toContain('INSUFFICIENT_DATA -> OK');
    expect(signal()).toMatchObject({ count: 6, cardState: 'open' });
  });

  it('files a new card that names the earlier one once that is done', async () => {
    const { tick, cards, signal, move } = await setup();
    await tick(99);
    const first = cards()[0]!.id;
    await tick(12);
    await move(first, 'Done');
    await tick(98);
    expect(cards()).toHaveLength(2);
    expect(signal()).toMatchObject({ previousCardId: first, cardState: 'open' });
  });

  it('comments when a person resolves it, and again when it opens because it still fires', async () => {
    const { projectId, tick, alert, comments, cards } = await setup();
    await tick(99);
    // The route takes the Hub's own clock, which is far behind the ticks here.
    getDb().prepare('UPDATE signal_cards SET last_comment_at = NULL').run();
    await request
      .put(`/api/projects/${projectId}/infra/alerts/${alert().id}/status`)
      .send({ status: 'resolved' })
      .expect(200);
    expect(comments()).toHaveLength(1);
    expect(comments()[0]).toContain('A person marked the alert as resolved.');
    expect(comments()[0]).toContain('still in alarm');
    await tick(99);
    expect(alert().status).toBe('open');
    expect(comments()).toHaveLength(2);
    expect(cards()).toHaveLength(1);
  });

  it('says nothing while the alert is muted or its series has no data', async () => {
    const { projectId, tick, alert, comments, cards } = await setup();
    await tick(99);
    await tick(null);
    expect(alert()).toMatchObject({ state: 'INSUFFICIENT_DATA', status: 'open' });
    expect(comments()).toHaveLength(0);
    setInfraAlertStatus(projectId, alert().id, 'ignored', null, now);
    await tick(12);
    await tick(99);
    expect(alert()).toMatchObject({ state: 'ALARM', status: 'ignored' });
    expect(comments()).toHaveLength(0);
    expect(cards()).toHaveLength(1);
  });
});

it('a rule without data files nothing', async () => {
  const { tick, cards } = await setup();
  await tick(null);
  expect(cards()).toHaveLength(0);
});

it('an error of the core costs the card and not the evaluation', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { projectId, tick, alert, cards } = await setup();
  const findProjectInCore = vi.spyOn(deps, 'findProject').mockImplementation(() => {
    throw new Error('the core broke');
  });
  expect(await tick(99)).toMatchObject({ transitions: 1, resourceErrors: 0, broadcastErrors: 0 });
  expect(alert().state).toBe('ALARM');
  expect(broadcast).toHaveBeenCalledWith(
    expect.objectContaining({ type: 'infra_alert_transition', projectId }),
  );
  expect(warn).toHaveBeenCalledWith(expect.any(String), 'the core broke');
  expect(cards()).toHaveLength(0);
  findProjectInCore.mockRestore();
  await tick(12);
  await tick(99);
  expect(cards()).toHaveLength(1);
});

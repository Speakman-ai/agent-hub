/** The model spend cap through the real app: epics, background agents, the notices. */
import type supertest from 'supertest';
import { randomUUID } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgent, createCard, createProject, getRequest } from './helpers.js';
import { agentEpicDecision } from '../agent-epic-start.js';
import { runAutonomousLoop } from '../autonomous.js';
import { getDb, getStmts, openDbHandle, withDbHandle } from '../db.js';
import { getEpicManager } from '../epic-manager.js';
import { dispatchBackgroundCustomAgent } from '../heartbeat.js';
import { createMembership } from '../memberships-store.js';
import { handleBroadcastForNotifications } from '../notification-fanout.js';
import { listNotifications } from '../notifications-store.js';
import { buildEpicManagerPreamble } from '../orchestrate-mode-prompt.js';
import { getActiveOrgId } from '../orgs.js';
import { __resetAutomaticWorkLog, automaticWorkRefusal } from '../project-autonomy.js';
import { findProject, getProjects } from '../project-model.js';
import { UNREPORTED_RUN_USD, countedModelSpend, modelSpendLimits } from '../project-spend-limit.js';
import { createSpendRecorder } from '../spend-ledger.js';
import { createSpendLimitNotices, deleteProjectSpendLimitNotices } from '../spend-limit-notices.js';
import { createUser } from '../users-store.js';
import type { Project } from '../types.js';

const session = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock('../background-agent-session.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../background-agent-session.js')>()),
  dispatchBackgroundAgentSession: session.dispatch,
}));

const caller = vi.hoisted(() => ({ userId: '' }));
vi.mock('../session-ownership.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../session-ownership.js')>()),
  resolveOwnerUserId: () => caller.userId,
  userOwnsSession: () => true,
}));

const NOON = new Date('2026-05-20T12:00:00Z');
const NEXT_DAY = new Date('2026-05-21T00:00:10Z');

let request: supertest.Agent;
beforeAll(async () => {
  request = await getRequest();
  caller.userId = member();
}, 60_000);

beforeEach(() => {
  __resetAutomaticWorkLog();
  vi.useFakeTimers({ toFake: ['Date'], now: NOON });
  vi.spyOn(getEpicManager()!, 'kickoff').mockReturnValue(null);
  session.dispatch.mockReset().mockReturnValue({ sessionId: 's', agentId: 'a', skippedSkills: [] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function member(): string {
  const { id } = createUser({
    username: `cap-owner-${randomUUID()}@example.com`,
    passwordHash: 'h',
    createdAt: '2026-01-01T00:00:00Z',
  });
  createMembership(id, getActiveOrgId(), 'Admin');
  return id;
}

interface Run {
  cost?: number;
  tokens?: [input: number, cached: number | null, write: number | null, output: number];
  model?: string;
  at?: string;
}

function spend(projectId: string, { cost, tokens, model, at }: Run): void {
  getDb()
    .prepare(
      `INSERT INTO model_spend_turns
         (turn_id, project_id, session_id, agent_id, engine, model, cost_usd, input_tokens,
          cached_input_tokens, cache_write_tokens, output_tokens, recorded_at)
       VALUES (?, ?, 's', 'dev', 'any', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      randomUUID(),
      projectId,
      model ?? null,
      cost ?? null,
      ...(tokens ?? [null, null, null, null]),
      at ?? '2026-05-20 09:00:00',
    );
}

const capped = async (modelSpend: object = { dailyUsd: 5 }): Promise<Project> =>
  findProject(
    (await createProject({ autonomy: { level: 'self_running', modelSpend } })).id as string,
  )!;

async function runningEpic(projectId: string) {
  await createAgent({ projectId, role: 'dev' });
  const board = `/api/projects/${projectId}/board`;
  const post = async (path: string, body: object) =>
    (await request.post(`${board}${path}`).send(body).expect(200)).body as Record<string, string>;
  const epicId = (await post('/epics', { name: 'Checkout', description: '', color: '#6366F1' })).id;
  const { sessionId } = await post(`/epics/${epicId}/scope`, {});
  const phaseId = (await post('/phases', { epicId, name: 'Phase 1', description: '' })).id;
  const card = await createCard(projectId, { title: 'Cart', epicId, phaseId } as never);
  await post(`/epics/${epicId}/session-planning`, { sessionId, planning: false });
  getEpicManager()!.withdrawOffer(card.id as string);
  return async () => {
    await runAutonomousLoop(projectId);
    return getEpicManager()!.isOffered(card.id as string);
  };
}

function scheduledAgent(project: Project): () => ReturnType<typeof dispatchBackgroundCustomAgent> {
  project.backgroundAgents = {
    custom: [{ id: 'bg', name: 'Nightly', enabled: true, prompt: 'Do it', runAsSession: true }],
  } as Project['backgroundAgents'];
  return () => dispatchBackgroundCustomAgent(project.id, 'bg');
}

describe('a $5 daily cap with $5 spent', () => {
  it('holds epics and scheduled agents until the next day, and then lets both go by itself', async () => {
    const project = await capped();
    const offered = await runningEpic(project.id);
    const scheduled = scheduledAgent(project);
    for (let i = 0; i < 50; i++) spend(project.id, { cost: 0.1 });

    expect(await offered()).toBe(false);
    expect(await scheduled()).toEqual({
      status: 'skipped',
      reason: 'model_spend_cap',
      automaticWorkRefused: true,
    });

    vi.setSystemTime(new Date('2026-05-20T23:59:59Z'));
    expect(await offered()).toBe(false);
    vi.setSystemTime(NEXT_DAY);
    expect(await offered()).toBe(true);
    expect(await scheduled()).toMatchObject({ status: 'session' });
  });

  it('lets go on the next tick once a person raises the cap', async () => {
    const project = await capped();
    const offered = await runningEpic(project.id);
    spend(project.id, { cost: 5 });
    expect(await offered()).toBe(false);
    await request
      .patch(`/api/projects/${project.id}`)
      .send({ autonomy: { modelSpend: { dailyUsd: 6 } } })
      .expect(200);
    expect(await offered()).toBe(true);
  });

  it('refuses an epic an agent starts, and says why', async () => {
    const project = await capped();
    spend(project.id, { cost: 5 });
    const res = agentEpicDecision(getStmts(), project, { action: 'create', sessionId: null });
    expect(res).toMatchObject({ refusal: { status: 409, code: 'model_spend_cap' } });
    expect(JSON.stringify(res)).toContain('$5.00 of $5.00 is used');
  });

  it('still runs what a person starts', async () => {
    const project = await capped();
    const agent = await createAgent({ projectId: project.id, role: 'dev' });
    scheduledAgent(project);
    spend(project.id, { cost: 50 });
    await request.post(`/api/agents/${agent.id}/sessions`).send({ name: 'By hand' }).expect(200);
    expect(
      await dispatchBackgroundCustomAgent(project.id, 'bg', { force: true, trigger: 'manual' }),
    ).toMatchObject({ status: 'session' });
  });

  it('holds nothing at $4.99, or without the option, or with it turned off', async () => {
    const project = await capped();
    spend(project.id, { cost: 4.99 });
    expect(automaticWorkRefusal(project, 'epic')).toBeNull();
    spend(project.id, { cost: 1 });
    expect(automaticWorkRefusal(project, 'epic')).toBe('model_spend_cap');
    project.autonomy!.enabled = false;
    expect(automaticWorkRefusal(project, 'epic')).toBeNull();

    const plain = findProject((await createProject()).id as string)!;
    const offered = await runningEpic(plain.id);
    const scheduled = scheduledAgent(plain);
    spend(plain.id, { cost: 5000 });
    expect(await offered()).toBe(true);
    expect(await scheduled()).toMatchObject({ status: 'session' });
  });
});

describe('what the epic manager reads', () => {
  const prompt = (project: Project) =>
    buildEpicManagerPreamble({
      project,
      epic: { id: 'e1', name: 'Checkout' },
      maxWorkerAttempts: 3,
      holdLabel: 'hold',
    });

  it('is why nothing is offered, while the cap holds it and only then', async () => {
    const project = await capped();
    expect(prompt(project)).not.toContain('No cards are being offered now');
    spend(project.id, { cost: 5 });
    expect(prompt(project)).toContain('$5.00 of $5.00 is used');
    vi.setSystemTime(NEXT_DAY);
    expect(prompt(project)).not.toContain('No cards are being offered now');
  });
});

describe('the monthly cap', () => {
  it('counts the calendar month, and holds across days until the next one', async () => {
    const project = await capped({ dailyUsd: 100, monthlyUsd: 20 });
    spend(project.id, { cost: 500, at: '2026-04-30 23:59:59' });
    expect(automaticWorkRefusal(project, 'epic')).toBeNull();
    spend(project.id, { cost: 20, at: '2026-05-02 09:00:00' });
    expect(automaticWorkRefusal(project, 'epic')).toBe('model_spend_cap');
    expect(modelSpendLimits(project)).toMatchObject([
      { window: 'day', spentUsd: 0, reached: false, resetsAt: '2026-05-21T00:00:00.000Z' },
      { window: 'month', spentUsd: 20, reached: true, resetsAt: '2026-06-01T00:00:00.000Z' },
    ]);
    vi.setSystemTime(new Date('2026-06-01T00:00:00Z'));
    expect(automaticWorkRefusal(project, 'epic')).toBeNull();
  });
});

describe('runs without a reported cost', () => {
  const counted = (run: Run) => {
    const id = randomUUID();
    spend(id, run);
    return countedModelSpend(getDb(), id, '2026-05-20 00:00:00');
  };

  it('count the fixed figure when they report no tokens, or none at all', () => {
    const expected = {
      usd: UNREPORTED_RUN_USD,
      estimatedUsd: UNREPORTED_RUN_USD,
      estimatedRuns: 1,
    };
    expect(counted({})).toEqual(expected);
    expect(counted({ tokens: [0, 0, 0, 0] })).toEqual(expected);
  });

  it('count the fixed figure when the ledger valued zero tokens of a known model at $0', () => {
    const projectId = randomUUID();
    const record = (costUsd: number | null) =>
      createSpendRecorder(getDb(), {
        turnId: randomUUID(),
        projectId,
        sessionId: randomUUID(),
        agentId: 'dev',
        engine: 'grok-cli',
        model: 'grok-4.7',
      }).onEvent({
        type: 'result',
        text: '',
        durationMs: null,
        costUsd,
        numTurns: null,
        isError: false,
        inputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
      });
    record(null);
    expect(
      getDb()
        .prepare('SELECT cost_usd, estimated_usd FROM model_spend_turns WHERE project_id = ?')
        .get(projectId),
    ).toEqual({ cost_usd: null, estimated_usd: 0 });
    // A cost of $0 the engine did report stays $0.
    record(0);
    expect(countedModelSpend(getDb(), projectId, '2020-01-01 00:00:00')).toEqual({
      usd: UNREPORTED_RUN_USD,
      estimatedUsd: UNREPORTED_RUN_USD,
      estimatedRuns: 1,
    });
  });

  it("count unsplit input at the model's dearest input rate, and an unknown model at the highest rates", () => {
    const known = counted({ model: 'gpt-6-sol', tokens: [1e6, null, null, 1e6] });
    expect(known.usd).toBeCloseTo(2.5 + 10);
    const unknown = counted({ model: 'made-up', tokens: [1e6, 1e6, 1e6, 1e6] });
    expect(unknown.usd).toBeCloseTo(10 + 1 + 12.5 + 50);
    expect(unknown).toMatchObject({ estimatedRuns: 1, estimatedUsd: unknown.usd });
  });

  it('stop an engine that never reports a cost, and the log says the figure is an estimate', async () => {
    const project = await capped();
    const log = vi.spyOn(console, 'log');
    for (let i = 0; i < 3; i++) spend(project.id, {});
    expect(automaticWorkRefusal(project, 'epic')).toBe('model_spend_cap');
    expect(String(log.mock.calls.at(-1)![0])).toContain(
      '$6.00 of $5.00 is used, of which $6.00 is an estimate for 3 runs that reported no cost.',
    );
  });
});

describe('the notices', () => {
  const only = (project: Project) =>
    createSpendLimitNotices({
      projects: () => getProjects().filter((p) => p.id === project.id),
      notify: (event) => handleBroadcastForNotifications(event, {}),
      projectViewers: () => [],
    });
  const titles = (userId: string) => listNotifications(userId).items.map((n) => n.title);

  it('come once each at 80% and at the cap, to the owner only, and again in the next window', async () => {
    const project = await capped();
    const [me, other] = [member(), member()];
    project.autonomy!.ownerUserId = me;
    const check = () => only(project).check();

    spend(project.id, { cost: 3.99 });
    await check();
    expect(titles(me)).toEqual([]);

    spend(project.id, { cost: 0.01 });
    await check();
    // A new instance each time: a restart remembers nothing but the database.
    await check();
    expect(titles(me)).toEqual([`${project.name} has used 80% of its daily model spend cap`]);

    spend(project.id, {});
    await check();
    await check();
    expect(titles(me)).toHaveLength(2);
    const reached = listNotifications(me).items.find((n) => n.title.includes('reached'))!;
    expect(reached.title).toBe(`${project.name} reached its daily model spend cap`);
    expect(reached.body).toContain('$2.00 is an estimate for 1 run that reported no cost');
    expect(reached.body).toContain('before 2026-05-21 00:00 UTC');

    // Raising the cap and reaching it again is the same window.
    project.autonomy!.modelSpend!.dailyUsd = 6;
    await check();
    expect(titles(me)).toHaveLength(2);

    vi.setSystemTime(NEXT_DAY);
    spend(project.id, { cost: 9, at: '2026-05-21 00:00:05' });
    await check();
    expect(titles(me)).toHaveLength(4);
    expect(titles(other)).toEqual([]);
  });

  it('try again when the inbox could not be written, without sending twice after that', async () => {
    const project = await capped();
    project.autonomy!.ownerUserId = 'me';
    spend(project.id, { cost: 5 });
    const notify = vi
      .fn()
      .mockResolvedValueOnce({ settled: [] })
      .mockResolvedValue({ settled: ['me'] });
    const notices = createSpendLimitNotices({
      projects: () => [project],
      notify,
      projectViewers: () => [],
    });
    for (let i = 0; i < 4; i++) await notices.check();
    // The warning twice, the cap notice once.
    expect(notify).toHaveBeenCalledTimes(3);
  });

  it('are both sent when one run takes the spend past both', async () => {
    const project = await capped();
    const me = member();
    project.autonomy!.ownerUserId = me;
    spend(project.id, { cost: 9 });
    for (let i = 0; i < 2; i++) await only(project).check();
    expect(titles(me).sort()).toEqual([
      `${project.name} has used 80% of its daily model spend cap`,
      `${project.name} reached its daily model spend cap`,
    ]);
  });

  it.each([
    ['was not delivered', () => Promise.resolve({ settled: [] })],
    ['threw', () => Promise.reject(new Error('down'))],
  ])('still send a warning that %s once the cap is reached', async (_name, fail) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const project = await capped();
    project.autonomy!.ownerUserId = 'me';
    const sent: string[] = [];
    let failing = true;
    const notify = (event: Record<string, unknown>) => {
      if (failing) return fail();
      sent.push(String(event.title));
      return Promise.resolve({ settled: ['me'] });
    };
    const notices = createSpendLimitNotices({
      projects: () => [project],
      notify,
      projectViewers: () => [],
    });
    spend(project.id, { cost: 4 });
    await notices.check();
    failing = false;
    spend(project.id, { cost: 1 });
    for (let i = 0; i < 2; i++) await notices.check();
    expect(sent).toEqual([
      `${project.name} has used 80% of its daily model spend cap`,
      `${project.name} reached its daily model spend cap`,
    ]);
  });

  it.each([
    ['two owners', false],
    ['the same owner', true],
  ])('go out for both organizations with the same project id and %s', async (_name, same) => {
    const project = await capped();
    const here = member();
    const there = same ? here : member();
    const check = async (ownerUserId: string) => {
      project.autonomy!.ownerUserId = ownerUserId;
      spend(project.id, { cost: 4 });
      await only(project).check();
    };
    await check(here);
    const dir = mkdtempSync(path.join(tmpdir(), 'ah-other-org-'));
    const other = openDbHandle(dir);
    try {
      await withDbHandle(other, () => check(there));
      expect(titles(here)).toHaveLength(same ? 2 : 1);
      expect(titles(there)).toHaveLength(same ? 2 : 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('come again for a new project that takes the id of a deleted one', async () => {
    const project = await capped();
    const me = member();
    project.autonomy!.ownerUserId = me;
    spend(project.id, { cost: 5 });
    await only(project).check();
    deleteProjectSpendLimitNotices(project.id);
    await only(project).check();
    expect(titles(me)).toHaveLength(4);
  });

  it('without a stored owner go to every viewer, again only to those still missing', async () => {
    const project = await capped({ dailyUsd: 5 });
    project.autonomy!.ownerUserId = null;
    spend(project.id, { cost: 4 });
    const asked: unknown[] = [];
    const notices = createSpendLimitNotices({
      projects: () => [project],
      projectViewers: () => ['a', 'b'],
      notify: (event) => {
        asked.push(event.notifyUserIds);
        return Promise.resolve({ settled: asked.length === 1 ? ['a'] : ['b'] });
      },
    });
    for (let i = 0; i < 3; i++) await notices.check();
    expect(asked).toEqual([['a', 'b'], ['b']]);
  });

  it.each([
    ['the day ended', () => vi.setSystemTime(NEXT_DAY)],
    ['the cap was raised', (p: Project) => (p.autonomy!.modelSpend!.dailyUsd = 10)],
  ])('still arrive, as first written, when sending failed and then %s', async (_name, change) => {
    const project = await capped();
    project.autonomy!.ownerUserId = 'me';
    spend(project.id, { cost: 4 });
    const notify = vi
      .fn()
      .mockResolvedValueOnce({ settled: [] })
      .mockResolvedValue({ settled: ['me'] });
    const check = () =>
      createSpendLimitNotices({
        projects: () => [project],
        notify,
        projectViewers: () => [],
      }).check();
    await check();
    change(project);
    for (let i = 0; i < 2; i++) await check();
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[1]).toEqual(notify.mock.calls[0]);
    expect(notify.mock.calls[1]![0].message).toContain('$4.00 of $5.00 is used');
  });

  describe('for spend after the last check of a window', () => {
    const setup = async (modelSpend: object) => {
      const project = await capped(modelSpend);
      const me = member();
      project.autonomy!.ownerUserId = me;
      return { project, me, check: () => only(project).check() };
    };
    const LAST_CHECK = new Date('2026-05-31T23:59:00Z');
    const LATE = '2026-05-31 23:59:30';

    it.each([
      ['daily', { dailyUsd: 5 }, 'on 2026-05-31', 'day'],
      ['monthly', { monthlyUsd: 5 }, 'in 2026-05', 'month'],
    ])(
      'come once each after the %s window ended, and say that it did',
      async (name, caps, when, window) => {
        const { project, me, check } = await setup(caps);
        vi.setSystemTime(LAST_CHECK);
        spend(project.id, { cost: 3, at: '2026-05-31 09:00:00' });
        await check();
        expect(titles(me)).toEqual([]);

        spend(project.id, { cost: 2, at: LATE });
        vi.setSystemTime(new Date('2026-06-01T00:00:00Z'));
        // Not part of the window that ended.
        spend(project.id, { cost: 1, at: '2026-06-01 00:00:00' });
        // A new instance each time, as after a restart.
        for (let i = 0; i < 3; i++) await check();
        expect(titles(me).sort()).toEqual([
          `${project.name} reached its ${name} model spend cap ${when}`,
          `${project.name} used 80% of its ${name} model spend cap ${when}`,
        ]);
        const reached = listNotifications(me).items.find((n) => n.title.includes('reached'))!;
        expect(reached.body).toBe(
          `$5.00 of $5.00 was used. That stopped automatic work until the ${window} ended at 2026-06-01 00:00 UTC. The stop is over: the new ${window} counts from zero.`,
        );

        // The new window still has its own.
        spend(project.id, { cost: 4, at: '2026-06-01 00:00:20' });
        for (let i = 0; i < 2; i++) await check();
        expect(titles(me)).toHaveLength(4);
      },
    );

    it('come when the Hub was down over the rollover, without the one already sent', async () => {
      const { project, me, check } = await setup({ dailyUsd: 5 });
      vi.setSystemTime(LAST_CHECK);
      spend(project.id, { cost: 4, at: '2026-05-31 09:00:00' });
      await check();
      spend(project.id, { cost: 1, at: LATE });
      vi.setSystemTime(new Date('2026-06-01T15:00:00Z'));
      for (let i = 0; i < 2; i++) await check();
      expect(titles(me).sort()).toEqual([
        `${project.name} has used 80% of its daily model spend cap`,
        `${project.name} reached its daily model spend cap on 2026-05-31`,
      ]);
    });

    it('do not come for a day before the last one', async () => {
      const { project, me, check } = await setup({ dailyUsd: 5 });
      vi.setSystemTime(LAST_CHECK);
      await check();
      spend(project.id, { cost: 5, at: LATE });
      vi.setSystemTime(new Date('2026-06-02T00:00:10Z'));
      await check();
      expect(titles(me)).toEqual([]);
    });

    it.each([
      ['lowered', { dailyUsd: 10 }, 10],
      ['set', { monthlyUsd: 100 }, null],
    ])('go by the cap of that day, not one %s since', async (_name, caps, capThen) => {
      const { project, me, check } = await setup(caps);
      vi.setSystemTime(LAST_CHECK);
      await check();
      spend(project.id, { cost: 6, at: LATE });
      vi.setSystemTime(new Date('2026-06-01T00:00:10Z'));
      project.autonomy!.modelSpend!.dailyUsd = 5;
      // What the check after the rollover goes by.
      expect(
        getDb()
          .prepare(
            `SELECT window_start, cap_usd FROM spend_limit_checks
              WHERE project_id = ? AND window = 'day'`,
          )
          .get(project.id),
      ).toEqual({ window_start: '2026-05-31T00:00:00.000Z', cap_usd: capThen });
      for (let i = 0; i < 2; i++) await check();
      expect(titles(me)).toEqual([]);
    });

    it('do not come once the option was off in between', async () => {
      const { project, me, check } = await setup({ dailyUsd: 5 });
      vi.setSystemTime(LAST_CHECK);
      await check();
      project.autonomy!.enabled = false;
      await check();
      spend(project.id, { cost: 5, at: LATE });
      vi.setSystemTime(new Date('2026-06-01T00:00:10Z'));
      project.autonomy!.enabled = true;
      await check();
      expect(titles(me)).toEqual([]);
    });
  });

  it('never look at a project without the option, or with it turned off', async () => {
    const plain = findProject((await createProject()).id as string)!;
    const off = await capped();
    off.autonomy!.enabled = false;
    for (const p of [plain, off]) spend(p.id, { cost: 500 });
    const notify = vi.fn();
    await createSpendLimitNotices({
      projects: () => [plain, off],
      notify,
      projectViewers: () => [],
    }).check();
    expect(notify).not.toHaveBeenCalled();
    expect(
      getDb()
        .prepare('SELECT 1 FROM spend_limit_checks WHERE project_id IN (?, ?)')
        .all(plain.id, off.id),
    ).toEqual([]);
  });
});

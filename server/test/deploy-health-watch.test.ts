/**
 * The health check of a deploy and its automatic rollback, through the real
 * orchestrator, board and pause, with a fake runner, a fake app and a fake clock.
 */
import './setup.js';
import { mkdtemp } from 'fs/promises';
import os from 'os';
import path from 'path';
import { EventEmitter } from 'events';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { findPendingWaiting } from '../approvals-store.js';
import { getDb, getStmts } from '../db.js';
import { parseDeployConfig, type DeployConfig } from '../deploy/deploy-config.js';
import {
  deploymentHealth,
  getHealthCheck,
  patchHealthCheck,
} from '../deploy/deploy-health-store.js';
import { createDeployHealthWatch } from '../deploy/deploy-health-watch.js';
import {
  DEPLOYMENT_WAITING_TYPE,
  triggerDeployment,
  type DeployOrchestratorDeps,
} from '../deploy/deploy-orchestrator.js';
import {
  getDeployment,
  getDeploymentEnvironment,
  listDeployments,
} from '../deploy/deployment-store.js';
import type { SpawnedStep } from '../finalize/step-runner.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import { pauseAutomaticWork } from '../project-autonomy-pause.js';
import '../project-autonomy-owner.js';
import { getOrCreateBoard } from '../routes/board.js';
import type { DeploymentRow, KanbanCardRow, Project } from '../types.js';
import { createUser } from '../users-store.js';
import { autonomy } from './autonomy.js';
import { getRequest } from './helpers.js';

const GOOD = 'a'.repeat(40);
const BAD = 'b'.repeat(40);
const NEXT = 'c'.repeat(40);

const config = (health = true, approval = false): DeployConfig =>
  parseDeployConfig(`
version: 1
environments:
  production:
    approval: ${approval}
    runs-on: host
    origin: https://shop.example.com
${health ? '    health: { url: /healthz, start_timeout_seconds: 60, window_seconds: 60 }' : ''}
    steps:
      - name: ship
        run: ./ship.sh
`);

let owner: string;
let seq = 0;
let project: Project;
let clock: number;
/** What the app answers, by the release that is live. */
let answers: Record<string, number>;
let failingSteps: Set<string>;
let shipped: string[];
let events: Array<Record<string, unknown>>;
let notices: Array<Record<string, unknown>>;
let checkoutFails: boolean;
/** What happens while the release to go back to is checked out, and while its config is read. */
let duringCheckout: () => void;
let duringConfig: () => void;
const saveProjects = vi.fn();
const poll = vi.fn(async () => ({
  status: answers[getDeploymentEnvironment(project.id, 'production')!.current_ref!] ?? 200,
  error: null,
}));

beforeAll(async () => {
  await getRequest();
  owner = createUser({
    username: `health-owner-${Date.now()}@example.com`,
    passwordHash: 'h',
    createdAt: '2026-01-01T00:00:00Z',
  }).id;
  createMembership(owner, getActiveOrgId(), 'Admin');
}, 60_000);

beforeEach(() => {
  project = {
    id: `health-${++seq}`,
    name: 'Shop',
    agents: [],
    autonomy: autonomy({ ownerUserId: owner }),
  } as unknown as Project;
  clock = Date.parse('2026-12-30T00:00:00Z');
  answers = { [BAD]: 500 };
  failingSteps = new Set();
  shipped = [];
  events = [];
  notices = [];
  checkoutFails = false;
  duringCheckout = () => {};
  duringConfig = () => {};
  poll.mockClear();
  saveProjects.mockClear();
});
afterEach(() => {
  getDb().prepare('UPDATE deployment_health_checks SET finished = 1').run();
  boardAccepts();
});

/** The board refuses the card of a failed deploy, until `boardAccepts`. */
const boardRefuses = () =>
  getDb().exec(`CREATE TEMP TRIGGER IF NOT EXISTS refuse_card BEFORE INSERT ON kanban_cards
    WHEN NEW.labels = 'deploy-health' BEGIN SELECT RAISE(ABORT, 'the board is broken'); END`);
const boardAccepts = () => getDb().exec('DROP TRIGGER IF EXISTS refuse_card');

const worktree = () => mkdtemp(path.join(os.tmpdir(), 'health-test-'));

function orchestrator(): DeployOrchestratorDeps {
  return {
    broadcast: (event) => void events.push(event as Record<string, unknown>),
    findProject: () => project,
    now: () => clock,
    collectReleaseRangeLinks: async ({ currentRef }) => ({ refs: [currentRef], prUrls: ['/pr/7'] }),
    hostSpawnStep: () => {
      const child = new EventEmitter() as unknown as SpawnedStep & EventEmitter;
      child.kill = () => true;
      const running = getDb()
        .prepare("SELECT ref FROM deployments WHERE project_id = ? AND status = 'running'")
        .get(project.id) as { ref: string };
      shipped.push(running.ref);
      setImmediate(() => child.emit('close', failingSteps.has(running.ref) ? 1 : 0));
      return child;
    },
  };
}

let rollbackConfig: DeployConfig;

/** A new one stands for a Hub that was restarted. */
const newWatch = () =>
  createDeployHealthWatch({
    broadcast: (event) => void events.push(event as Record<string, unknown>),
    findProject: () => project,
    orchestrator: orchestrator(),
    prepareCheckout: async ({ ref }) => {
      duringCheckout();
      if (checkoutFails) throw new Error('ref is gone');
      return { worktreePath: await worktree(), resolvedRef: ref };
    },
    loadConfig: async () => {
      duringConfig();
      return rollbackConfig;
    },
    pause: (_id, reason) =>
      pauseAutomaticWork(project, reason, { saveProjects, broadcast: () => {} }),
    notify: async (event) => {
      notices.push(event);
      return { settled: event.notifyUserIds as string[] };
    },
    projectViewers: () => [],
    poll,
    now: () => clock,
  });

async function deploy(ref: string, over: Partial<Parameters<typeof triggerDeployment>[0]> = {}) {
  return triggerDeployment(
    {
      projectId: project.id,
      environment: 'production',
      ref,
      worktreePath: await worktree(),
      config: config(),
      startedByPerson: true,
      ...over,
    },
    orchestrator(),
  );
}

async function run(watch: ReturnType<typeof newWatch>, seconds: number): Promise<void> {
  for (let s = 0; s < seconds; s += 10) {
    clock += 10_000;
    await watch.tick();
    // A rollback runs in the background.
    await vi.waitFor(() =>
      expect(
        listDeployments(project.id).some((d) => ['pending', 'running'].includes(d.status)),
      ).toBe(false),
    );
  }
}

async function verified(ref: string): Promise<DeploymentRow> {
  const deployment = await deploy(ref);
  await run(newWatch(), 80);
  expect(getHealthCheck(deployment.id)?.state).toBe('verified');
  return deployment;
}

const rollbacks = () => listDeployments(project.id).filter((d) => d.trigger === 'auto_rollback');
const cards = () =>
  (
    getStmts().getKanbanCards.all(
      getOrCreateBoard(getStmts(), project.id).board.id,
    ) as KanbanCardRow[]
  ).filter((c) => c.source_type === 'deploy_health');
const comments = (cardId: string) =>
  (
    getDb()
      .prepare('SELECT content FROM kanban_card_comments WHERE card_id = ? ORDER BY rowid')
      .all(cardId) as Array<{ content: string }>
  ).map((c) => c.content);
const live = () => getDeploymentEnvironment(project.id, 'production')!;

beforeEach(() => {
  rollbackConfig = config();
});

describe('a project without the self-running option', () => {
  beforeEach(() => {
    delete project.autonomy;
  });

  it('deploys as before when there is no health block, and is never asked about', async () => {
    const deployment = await deploy(BAD, { config: config(false) });
    expect(deployment.status).toBe('success');
    await run(newWatch(), 200);
    expect(getHealthCheck(deployment.id)).toBeNull();
    expect(poll).not.toHaveBeenCalled();
    expect(live().current_deployment_id).toBe(deployment.id);
    expect(listDeployments(project.id)).toHaveLength(1);
    expect(events.every((e) => !('health' in (e.deployment as object)))).toBe(true);
  });

  it('is refused a health block before anything is stored', async () => {
    await expect(deploy(GOOD)).rejects.toThrow('only available in projects created with');
    expect(listDeployments(project.id)).toEqual([]);
  });
});

describe('a self-running project', () => {
  it('does nothing for an environment without a health block', async () => {
    const deployment = await deploy(BAD, { config: config(false) });
    await run(newWatch(), 200);
    expect(getHealthCheck(deployment.id)).toBeNull();
    expect(poll).not.toHaveBeenCalled();
  });

  it('checks nothing while the option is turned off', async () => {
    project.autonomy!.enabled = false;
    const deployment = await deploy(BAD);
    expect(deployment.status).toBe('success');
    expect(getHealthCheck(deployment.id)).toBeNull();
  });

  it('marks a deploy verified after the whole window', async () => {
    const { id } = await deploy(GOOD);
    const watch = newWatch();
    await run(watch, 60);
    expect(deploymentHealth(id)?.state).toBe('checking');
    await run(watch, 10);
    expect(deploymentHealth(id)).toMatchObject({ state: 'verified', lastStatus: 200 });
    const asked = poll.mock.calls.length;
    await run(watch, 60);
    expect(poll).toHaveBeenCalledTimes(asked);
    expect(notices).toEqual([]);
    expect(cards()).toEqual([]);
  });

  it('rolls back a deploy that answers 500 for the timeout, without asking anyone', async () => {
    const good = await verified(GOOD);
    // Both gates would hold any other deploy to production.
    rollbackConfig = config(true, true);
    const bad = await deploy(BAD);
    expect(live().current_ref).toBe(BAD);
    const watch = newWatch();
    await run(watch, 50);
    expect(rollbacks()).toEqual([]);
    await run(watch, 10);

    const [rollback] = rollbacks();
    expect(rollback).toMatchObject({
      status: 'success',
      ref: GOOD,
      source_deployment_id: good.id,
      triggered_by: owner,
    });
    expect(shipped).toEqual([GOOD, BAD, GOOD]);
    expect(live()).toMatchObject({ current_ref: GOOD, current_deployment_id: rollback!.id });
    expect(deploymentHealth(bad.id)).toMatchObject({
      state: 'rolled_back',
      rollbackDeploymentId: rollback!.id,
      rollbackRef: GOOD,
    });
    expect(deploymentHealth(rollback!.id)).toMatchObject({
      state: 'checking',
      rollsBack: { deploymentId: bad.id, ref: BAD },
    });

    await run(watch, 80);
    expect(deploymentHealth(rollback!.id)?.state).toBe('verified');
    expect(getHealthCheck(bad.id)).toMatchObject({ finished: 1, rollback_result: 'verified' });
    expect(project.autonomy!.paused).toBe(false);
    expect(notices).toEqual([
      expect.objectContaining({
        notifyUserIds: [owner],
        title: expect.stringContaining('unhealthy'),
      }),
    ]);
    // Open pages hear of it without a second "deploy succeeded".
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'deployment_health_update',
        deploymentId: bad.id,
        health: expect.objectContaining({ state: 'rolled_back' }),
      }),
    );
  });

  it('files one card per release range, with the checks and the shipped cards', async () => {
    const stmts = getStmts();
    const { board, columns } = getOrCreateBoard(stmts, project.id);
    const done = columns.find((c) => c.name === 'Done')!;
    stmts.createKanbanCard.run(
      ...[`${project.id}-shipped`, done.id, board.id, 'Faster search', '', 'medium'],
      ...[null, null, null, null, null, null, 0],
    );
    stmts.setCardPrUrl.run('/pr/7', `${project.id}-shipped`);

    await verified(GOOD);
    await deploy(BAD);
    await run(newWatch(), 160);
    const [card, ...more] = cards();
    expect(more).toEqual([]);
    expect(card!.source_id).toBe(`production:${GOOD}..${BAD}`);
    expect(card!.description).toContain(`\`${GOOD.slice(0, 12)}..${BAD.slice(0, 12)}\``);
    expect(card!.description).toContain('Faster search');
    expect(card!.description).toMatch(/2026-12-30T\S+ {2}500/);
    expect(card!.description).toContain('# ship');
    expect(comments(card!.id).at(-1)).toContain(
      `The app is back on the previous release: the rollback to ${GOOD.slice(0, 12)} is live`,
    );
    expect(comments(`${project.id}-shipped`)[0]).toContain(card!.title);

    // Someone closed it, and the same release goes out again.
    stmts.moveKanbanCard.run(done.id, 0, card!.id);
    await deploy(BAD);
    await run(newWatch(), 160);
    expect(rollbacks()).toHaveLength(2);
    expect(cards().map((c) => c.id)).toEqual([card!.id]);
    expect(cards()[0]!.column_id).not.toBe(done.id);
    const again = comments(card!.id).find((c) => c.includes('failed again'));
    expect(again).toMatch(/2026-12-30T\S+ {2}500/);
    // Comments are shown as they are, without Markdown.
    for (const c of [...comments(card!.id), ...comments(`${project.id}-shipped`)]) {
      expect(c).not.toMatch(/`|\]\(/);
    }
  });

  it('goes on after a restart: the rest of the window, not a new one and not none', async () => {
    const { id } = await deploy(GOOD);
    await run(newWatch(), 40);
    clock += 3_600_000;
    const restarted = newWatch();
    await run(restarted, 20);
    expect(deploymentHealth(id)?.state).toBe('checking');
    await run(restarted, 10);
    expect(deploymentHealth(id)?.state).toBe('verified');
  });

  it('finishes a rollback that a restart interrupted, and starts no second one', async () => {
    await verified(GOOD);
    const bad = await deploy(BAD);
    checkoutFails = true;
    await run(newWatch(), 60);
    expect(getHealthCheck(bad.id)).toMatchObject({ state: 'unhealthy', rollback_attempts: 1 });
    checkoutFails = false;
    await run(newWatch(), 10);
    await run(newWatch(), 100);
    expect(rollbacks()).toHaveLength(1);
    expect(getHealthCheck(bad.id)?.rollback_result).toBe('verified');
    expect(cards()).toHaveLength(1);
    expect(notices).toHaveLength(1);
  });

  it('does not roll back the first deploy: there is nothing to go back to', async () => {
    const bad = await deploy(BAD);
    await run(newWatch(), 100);
    expect(rollbacks()).toEqual([]);
    expect(deploymentHealth(bad.id)?.state).toBe('unhealthy');
    expect(project.autonomy).toMatchObject({ paused: true, pausedReason: 'deploy_unhealthy' });
    expect(saveProjects).toHaveBeenCalledTimes(1);
    expect(cards()[0]!.description).toContain('nothing to go back to');
    expect(notices).toHaveLength(1);
  });

  it.each([
    ['its steps fail', () => failingSteps.add(GOOD), 'The app is not back on'],
    ['it is unhealthy too', () => (answers[GOOD] = 500), 'The app was put back on'],
    ['it cannot be started', () => (checkoutFails = true), 'The app is not back on'],
  ])(
    'pauses when the rollback fails because %s, and never rolls that back',
    async (_n, breakIt, outcome) => {
      await verified(GOOD);
      const bad = await deploy(BAD);
      breakIt();
      await run(newWatch(), 300);
      expect(rollbacks().length).toBeLessThanOrEqual(1);
      expect(getHealthCheck(bad.id)).toMatchObject({ rollback_result: 'failed', finished: 1 });
      expect(deploymentHealth(bad.id)).toMatchObject({
        state: 'rollback_failed',
        rollbackRef: GOOD,
      });
      expect(comments(cards()[0]!.id)).toEqual([expect.stringContaining(outcome)]);
      expect(project.autonomy).toMatchObject({ paused: true, pausedReason: 'deploy_unhealthy' });
      expect(saveProjects).toHaveBeenCalledTimes(1);
      expect(cards()).toHaveLength(1);
      expect(notices.map((n) => n.title)).toEqual([
        expect.stringContaining('unhealthy'),
        expect.stringContaining('the rollback in production failed'),
      ]);
    },
  );

  it('tells open pages that a rollback which cannot be started has failed', async () => {
    await verified(GOOD);
    const bad = await deploy(BAD);
    checkoutFails = true;
    await run(newWatch(), 100);
    const sent = events.filter((e) => e.type === 'deployment_health_update');
    expect(sent.at(-1)).toMatchObject({
      deploymentId: bad.id,
      health: { state: 'rollback_failed', rollbackDeploymentId: null },
    });
  });

  describe('when the project changes while a rollback is prepared', () => {
    /** Projects are read from disk each time, so an object from before knows nothing. */
    const replaceProject = (over: Parameters<typeof autonomy>[0]) => {
      project = { ...project, autonomy: autonomy({ ownerUserId: owner, ...over }) };
    };
    const newOwner = () => {
      const { id } = createUser({
        username: `health-new-owner-${project.id}@example.com`,
        passwordHash: 'h',
        createdAt: '2026-01-01T00:00:00Z',
      });
      createMembership(id, getActiveOrgId(), 'Admin');
      return id;
    };

    it.each(['checkout', 'config'])('runs as who took over during the %s', async (step) => {
      await verified(GOOD);
      await deploy(BAD);
      const next = newOwner();
      const takeOver = () => replaceProject({ ownerUserId: next });
      if (step === 'checkout') duringCheckout = takeOver;
      else duringConfig = takeOver;
      await run(newWatch(), 60);
      expect(rollbacks()).toEqual([
        expect.objectContaining({ ref: GOOD, status: 'success', triggered_by: next }),
      ]);
      expect(notices.map((n) => n.notifyUserIds)).toEqual([[next]]);
    });

    it('waits when the new owner cannot open the project', async () => {
      await verified(GOOD);
      const bad = await deploy(BAD);
      duringCheckout = () => replaceProject({ ownerUserId: 'removed-user' });
      await run(newWatch(), 60);
      expect(rollbacks()).toEqual([]);
      expect(getHealthCheck(bad.id)).toMatchObject({ rollback_attempts: 0, rollback_result: null });
    });

    it('starts and pauses nothing once self-running is turned off', async () => {
      await verified(GOOD);
      const bad = await deploy(BAD);
      patchHealthCheck(bad.id, { rollback_attempts: 2 });
      checkoutFails = true;
      duringCheckout = () => replaceProject({ enabled: false });
      await run(newWatch(), 100);
      expect(rollbacks()).toEqual([]);
      expect(saveProjects).not.toHaveBeenCalled();
      expect(notices).toEqual([]);
      expect(getHealthCheck(bad.id)).toMatchObject({ finished: 1, rollback_result: null });
    });
  });

  describe('when the card cannot be filed', () => {
    it('reports the rollback once on a card that comes after it ended', async () => {
      await verified(GOOD);
      const bad = await deploy(BAD);
      boardRefuses();
      await run(newWatch(), 160);
      expect(getHealthCheck(bad.id)).toMatchObject({
        ...{ rollback_result: 'verified', card_id: null, told_rollback: 0, finished: 0 },
      });
      expect(cards()).toEqual([]);

      boardAccepts();
      // A restarted Hub, whose tick overlaps the one of the Hub before.
      const [before, restarted] = [newWatch(), newWatch()];
      await Promise.all([before.tick(), restarted.tick()]);
      await run(restarted, 60);
      const [card, ...more] = cards();
      expect(more).toEqual([]);
      expect(comments(card!.id)).toEqual([
        expect.stringContaining('The app is back on the previous release'),
      ]);
      expect(getHealthCheck(bad.id)).toMatchObject({ told_rollback: 1, finished: 1 });
      expect(notices).toHaveLength(1);

      // The same release again: one card, and an outcome for each rollback.
      await deploy(BAD);
      await run(newWatch(), 160);
      expect(cards().map((c) => c.id)).toEqual([card!.id]);
      expect(comments(card!.id).filter((c) => c.includes('back on the previous'))).toHaveLength(2);
    });

    it.each([
      ['worked', () => {}, 'The app is back on the previous release'],
      ['failed', () => (checkoutFails = true), 'failed too'],
    ])('tells the owner once how a rollback that %s ended, then stops', async (_n, set, text) => {
      await verified(GOOD);
      const bad = await deploy(BAD);
      set();
      boardRefuses();
      await run(newWatch(), 250);
      expect(getHealthCheck(bad.id)!.finished).toBe(0);
      await run(newWatch(), 250);
      expect(getHealthCheck(bad.id)).toMatchObject({
        ...{ card_id: null, card_attempts: 30, told_rollback: 1, finished: 1 },
      });
      const about = notices.filter((n) => String(n.sourceKey).endsWith(':rollback'));
      expect(new Set(about.map((n) => n.sourceKey)).size).toBe(1);
      expect(about[0]).toMatchObject({
        notifyUserIds: [owner],
        message: expect.stringContaining(text),
      });
      boardAccepts();
      const sent = notices.length;
      await run(newWatch(), 60);
      expect(cards()).toEqual([]);
      expect(notices).toHaveLength(sent);
    });
  });

  it("does not roll back a person's rollback", async () => {
    const good = await verified(GOOD);
    await verified(NEXT);
    answers[GOOD] = 500;
    const rollback = await deploy(GOOD, { trigger: 'rollback', sourceDeploymentId: good.id });
    await run(newWatch(), 200);
    expect(rollbacks()).toEqual([]);
    expect(deploymentHealth(rollback.id)?.state).toBe('unhealthy');
    expect(project.autonomy!.paused).toBe(true);
  });

  it('checks and rolls back while the project is paused', async () => {
    await verified(GOOD);
    await deploy(BAD);
    project.autonomy!.paused = true;
    await run(newWatch(), 60);
    expect(rollbacks()).toHaveLength(1);
  });

  it('waits for a takeover when the owner is gone', async () => {
    await verified(GOOD);
    await deploy(BAD);
    project.autonomy!.ownerUserId = 'removed-user';
    const watch = newWatch();
    await run(watch, 100);
    expect(rollbacks()).toEqual([]);
    expect(cards()).toHaveLength(1);
    project.autonomy!.ownerUserId = owner;
    await run(watch, 10);
    expect(rollbacks()).toHaveLength(1);
  });

  it('ends the check of a deployment that a newer one replaced', async () => {
    const first = await deploy(BAD);
    const watch = newWatch();
    await run(watch, 30);
    await deploy(GOOD);
    await run(watch, 100);
    expect(deploymentHealth(first.id)?.state).toBe('stopped');
    expect(rollbacks()).toEqual([]);
    expect(cards()).toEqual([]);
  });

  it('cancels a deploy that waits for approval, which would hold the environment all night', async () => {
    await verified(GOOD);
    await deploy(BAD);
    const waiting = await deploy(NEXT, { startedByPerson: false });
    expect(waiting.status).toBe('awaiting_approval');
    await run(newWatch(), 60);
    expect(rollbacks()[0]?.status).toBe('success');
    expect(getDeployment(waiting.id)).toMatchObject({ status: 'cancelled' });
    expect(
      findPendingWaiting({ waiting: { type: DEPLOYMENT_WAITING_TYPE, ref: waiting.id } }),
    ).toBeNull();
  });
});

describe('the exemption from approval', () => {
  it('cannot be reached by asking for it', async () => {
    const good = await verified(GOOD);
    const bad = await deploy(BAD);
    const asAgent = { startedByPerson: false, sourceDeploymentId: good.id };
    // The check has not failed.
    await expect(deploy(GOOD, { ...asAgent, autoRollbackOf: bad.id })).rejects.toThrow(
      'cannot be rolled back automatically',
    );
    await expect(deploy(GOOD, { ...asAgent, trigger: 'auto_rollback' })).rejects.toThrow(
      'only a failed health check',
    );
    // An agent's own rollback waits for a person.
    const asked = await deploy(GOOD, { ...asAgent, trigger: 'rollback' });
    expect(asked.status).toBe('awaiting_approval');
  });

  it('is only for the last verified release, once', async () => {
    const good = await verified(GOOD);
    const bad = await deploy(BAD);
    patchHealthCheck(bad.id, { state: 'unhealthy' });
    const input = { startedByPerson: false, autoRollbackOf: bad.id, sourceDeploymentId: good.id };
    await expect(deploy(NEXT, input)).rejects.toThrow('cannot be rolled back automatically');
    await expect(deploy(BAD, { ...input, sourceDeploymentId: bad.id })).rejects.toThrow(
      'cannot be',
    );
    expect((await deploy(GOOD, input)).trigger).toBe('auto_rollback');
    await expect(deploy(GOOD, input)).rejects.toThrow('cannot be rolled back automatically');
    const [rollback] = rollbacks();
    expect(() => patchHealthCheck(bad.id, { rollback_deployment_id: 'another' })).toThrow(
      'one automatic rollback',
    );
    expect(() =>
      patchHealthCheck(rollback!.id, { state: 'unhealthy', rollback_deployment_id: 'x' }),
    ).toThrow(/CHECK/);
  });
});

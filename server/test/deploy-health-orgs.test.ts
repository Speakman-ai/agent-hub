/** Health checks and rollbacks of an organization while another one is active. */
import './setup.js';
import { EventEmitter } from 'events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';

const dirs = vi.hoisted(() => ({ root: '' }));
vi.mock('../orgs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../orgs.js')>()),
  orgDataDir: (id: string) => `${dirs.root}/${id}`,
}));

import { getDb, getStmts, initDb, openDbHandle, withDbHandle } from '../db.js';
import { parseDeployConfig } from '../deploy/deploy-config.js';
import { createHubDeployHealthWatch } from '../deploy/deploy-health-setup.js';
import { deploymentHealth, getHealthCheck } from '../deploy/deploy-health-store.js';
import { triggerDeployment } from '../deploy/deploy-orchestrator.js';
import {
  ensureDeploymentReleaseItem,
  getDeploymentEnvironment,
  listDeployments,
  updateDeploymentStatus,
} from '../deploy/deployment-store.js';
import type { SpawnedStep } from '../finalize/step-runner.js';
import {
  getActiveOrgId,
  getOrgsDb,
  initOrgsDb,
  setActiveOrgId,
  setOrgsDbPathForTests,
} from '../orgs.js';
import { recordGithubPrMerge } from '../github-pr-merges.js';
import { findProject, getProjects, reloadProjects } from '../project-model.js';
import { getOrCreateBoard } from '../routes/board.js';
import { listEscapedDefects, startEscapedDefectLinks } from '../signals/escaped-defects.js';
import type { AppConfig, KanbanCardRow, Project } from '../types.js';
import { autonomy } from './autonomy.js';

const GOOD = 'a'.repeat(40);
const BAD = 'b'.repeat(40);
const CONFIG = parseDeployConfig(`
version: 1
environments:
  production:
    runs-on: host
    health: { url: 'https://shop.example.com/', start_timeout_seconds: 30, window_seconds: 30 }
    steps:
      - run: ./ship.sh
`);

let clock: number;
let answer: number;
let sent: Array<Record<string, unknown>>;
let duringPoll: () => void;

const orgDir = (org: string) => path.join(dirs.root, org);
const folders: string[] = [];
const newDir = (prefix: string) => {
  const folder = mkdtempSync(path.join(tmpdir(), prefix));
  folders.push(folder);
  return folder;
};
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

/** What the switch route does. */
function switchTo(org: string): void {
  initDb(orgDir(org));
  setActiveOrgId(org);
  reloadProjects(orgDir(org));
}
const inA = <T>(fn: () => T): T => withDbHandle(openDbHandle(orgDir('default')), fn);

function hostSpawnStep(): SpawnedStep {
  const child = new EventEmitter() as unknown as SpawnedStep & EventEmitter;
  child.kill = () => true;
  setImmediate(() => child.emit('close', 0));
  return child;
}

/** A new one stands for a Hub that was restarted. */
const newWatch = () =>
  createHubDeployHealthWatch({
    broadcast: (event) => void sent.push(event as Record<string, unknown>),
    config: {} as AppConfig,
    overrides: {
      now: () => clock,
      loadConfig: async () => CONFIG,
      prepareCheckout: async ({ ref }) => ({
        worktreePath: newDir('health-org-'),
        resolvedRef: ref,
      }),
      poll: async () => {
        duringPoll();
        return { status: answer, error: null };
      },
      orchestrator: {
        now: () => clock,
        hostSpawnStep,
        collectReleaseRangeLinks: async () => ({ refs: [], prUrls: [] }),
      },
    },
  });

async function run(watch: ReturnType<typeof newWatch>, seconds: number): Promise<void> {
  for (let s = 0; s < seconds; s += 10) {
    clock += 10_000;
    await watch.tick();
    await vi.waitFor(() =>
      expect(
        inA(() => listDeployments('shop')).filter((d) => ['pending', 'running'].includes(d.status)),
      ).toEqual([]),
    );
  }
}

async function deploy(ref: string): Promise<string> {
  const { id } = await triggerDeployment(
    {
      projectId: 'shop',
      environment: 'production',
      ref,
      worktreePath: newDir('health-org-'),
      config: CONFIG,
      startedByPerson: true,
    },
    {
      broadcast: () => {},
      findProject,
      now: () => clock,
      hostSpawnStep,
      collectReleaseRangeLinks: async () => ({ refs: [], prUrls: [] }),
    },
  );
  return id;
}

const stored = (org: string) =>
  (JSON.parse(readFileSync(path.join(orgDir(org), 'projects.json'), 'utf-8')) as Project[])[0]!;

beforeEach(() => {
  dirs.root = newDir('health-orgs-');
  setOrgsDbPathForTests(path.join(dirs.root, 'orgs.db'));
  initOrgsDb();
  getOrgsDb()
    .prepare("INSERT INTO orgs (id, name, mode, position) VALUES ('b', 'B', 'local', 1)")
    .run();
  // The same project id in both, as it can happen.
  for (const org of ['default', 'b']) {
    mkdirSync(orgDir(org), { recursive: true });
    const project = {
      ...{ id: 'shop', name: `Shop ${org}`, cwd: dirs.root, agents: [] },
      autonomy: autonomy({ ownerUserId: null }),
    };
    writeFileSync(path.join(orgDir(org), 'projects.json'), JSON.stringify([project]));
    initDb(orgDir(org));
  }
  switchTo('default');
  clock = Date.parse('2026-12-30T00:00:00Z');
  answer = 200;
  sent = [];
  duringPoll = () => {};
});

it('rolls back in its own organization while another is active, also after a restart', async () => {
  await deploy(GOOD);
  await run(newWatch(), 50);
  const bad = await deploy(BAD);
  answer = 500;
  await run(newWatch(), 10);
  switchTo('b');
  sent = [];

  const restarted = newWatch();
  await run(restarted, 20);
  answer = 200;
  await run(restarted, 60);

  inA(() => {
    const [rollback] = listDeployments('shop');
    expect(rollback).toMatchObject({ trigger: 'auto_rollback', ref: GOOD, status: 'success' });
    expect(deploymentHealth(rollback!.id)?.state).toBe('verified');
    expect(getHealthCheck(bad)).toMatchObject({ rollback_result: 'verified', finished: 1 });
    expect(getDeploymentEnvironment('shop', 'production')?.current_ref).toBe(GOOD);
    const cards = getDb().prepare('SELECT * FROM kanban_cards').all() as KanbanCardRow[];
    expect(cards.map((c) => c.source_type)).toEqual(['deploy_health']);
    expect(cards[0]!.description).toContain('Shop default');
  });
  // Nothing of it reached the organization people were looking at.
  expect(getActiveOrgId()).toBe('b');
  expect(listDeployments('shop')).toEqual([]);
  expect(getDb().prepare('SELECT COUNT(*) AS n FROM kanban_cards').get()).toEqual({ n: 0 });
  expect(sent).toEqual([]);
});

it('links the rollback to its cause in its own organization while another is active', async () => {
  const links = startEscapedDefectLinks({ broadcast: () => {}, findProject, getProjects });
  try {
    await deploy(GOOD);
    await run(newWatch(), 50);
    const { board, columns } = getOrCreateBoard(getStmts(), 'shop');
    getStmts().createKanbanCard.run(
      ...['cause', columns[0]!.id, board.id, 'Cause', '', 'medium'],
      ...[null, null, null, null, null, null, 0],
    );
    getStmts().setCardPrUrl.run('https://github.com/a/b/pull/7', 'cause');
    recordGithubPrMerge({ projectId: 'shop', prUrl: 'https://github.com/a/b/pull/7' });
    ensureDeploymentReleaseItem({ deploymentId: await deploy(BAD), cardId: 'cause' });
    answer = 500;
    switchTo('b');
    // The project of the other organization is not the one that rolled back.
    writeFileSync(path.join(orgDir('b'), 'projects.json'), '[]');
    reloadProjects(orgDir('b'));
    await run(newWatch(), 40);
    await links.settled();
    expect(inA(() => listEscapedDefects({ projectId: 'shop' }))).toMatchObject([
      { cause: { cardId: 'cause' }, defect: { kind: 'rollback' }, matchedBy: 'rollback' },
    ]);
    expect(listEscapedDefects({ projectId: 'shop' })).toEqual([]);
  } finally {
    links.stop();
  }
});

it('stays in its organization when the switch comes in the middle of a step', async () => {
  await deploy(GOOD);
  await run(newWatch(), 50);
  await deploy(BAD);
  answer = 500;
  const watch = newWatch();
  await run(watch, 20);
  duringPoll = () => switchTo('b');
  await run(watch, 10);
  expect(getActiveOrgId()).toBe('b');
  expect(inA(() => listDeployments('shop'))[0]).toMatchObject({
    trigger: 'auto_rollback',
    ref: GOOD,
    status: 'success',
  });
  expect(listDeployments('shop')).toEqual([]);
});

it('pauses the project of its own organization, and it is still paused after switching back', async () => {
  await deploy(BAD);
  answer = 500;
  switchTo('b');
  await run(newWatch(), 40);
  expect(stored('default').autonomy).toMatchObject({
    paused: true,
    pausedReason: 'deploy_unhealthy',
  });
  expect(stored('b').autonomy!.paused).toBe(false);
  expect(findProject('shop')!.autonomy!.paused).toBe(false);
  switchTo('default');
  expect(findProject('shop')!.autonomy!.paused).toBe(true);
});

it('carries on a rollback that a restart interrupted while another organization is active', async () => {
  await deploy(GOOD);
  await run(newWatch(), 50);
  await deploy(BAD);
  answer = 500;
  await run(newWatch(), 30);
  answer = 200;
  // As if the process had ended while the rollback ran.
  const rollback = listDeployments('shop')[0]!;
  expect(rollback.trigger).toBe('auto_rollback');
  getDb().prepare('DELETE FROM deployment_health_checks WHERE deployment_id = ?').run(rollback.id);
  updateDeploymentStatus(rollback.id, 'running');
  getDb()
    .prepare("UPDATE deployment_steps SET status = 'running' WHERE deployment_id = ?")
    .run(rollback.id);
  getDb().prepare('UPDATE deployment_environments SET active_deployment_id = ?').run(rollback.id);
  switchTo('b');

  await run(newWatch(), 60);
  inA(() => {
    expect(deploymentHealth(rollback.id)?.state).toBe('verified');
    expect(listDeployments('shop').filter((d) => d.trigger === 'auto_rollback')).toHaveLength(1);
  });
});

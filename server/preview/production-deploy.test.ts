/**
 * Deploys of a production app through the real orchestrator, pool, edge configuration,
 * health watch and board. Hosts, the edge machine and the clock are simulated.
 */
import '../test/setup.js';
import http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findPendingWaiting } from '../approvals-store.js';
import { getDb, getStmts } from '../db.js';
import { parseDeployConfig, type DeployConfig } from '../deploy/deploy-config.js';
import { deploymentHealth, getHealthCheck } from '../deploy/deploy-health-store.js';
import {
  DEPLOYMENT_WAITING_TYPE,
  EnvironmentBusyError,
  approveDeployment,
  cancelDeployment,
  recoverInFlightDeployments,
  triggerDeployment,
} from '../deploy/deploy-orchestrator.js';
import { maybeRunDeployTriggers } from '../deploy/deploy-trigger-hook.js';
import { getDeployment, getDeploymentEnvironment } from '../deploy/deployment-store.js';
import { ensureMergeTriggerFor } from '../deploy/production-merge-trigger.js';
import { mapBroadcastToNotification } from '../notification-fanout.js';
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import { deleteProjectScopedRows } from '../project-owner-cascade.js';
import { getOrCreateBoard } from '../routes/board.js';
import {
  PROJECT,
  commit,
  hostedConfig,
  setUpDeployHub,
  simulatedEdge,
} from '../test/production-deploys.js';
import { onDefectReport, type DefectReport } from '../signals/escaped-defect-events.js';
import type { KanbanCardRow, Project } from '../types.js';
import {
  MIGRATION_RULE,
  productionDeployNotes,
  productionDeployRange,
} from '../../shared/utils/productionDeploy.js';
import { withDeploymentHealth } from '../deploy/deploy-health-store.js';
import { addressLabels, getAddressLabel } from './production-domains-store.js';
import { endMigration, reserveMigration } from './production-database-store.js';
import {
  DEPLOY_LIMIT_MS,
  SWITCH_BACK_LIMIT_MS,
  DRAIN_MS,
  SWITCH_BACK_SETTLE_MS,
  SWITCH_BACK_WITHIN_MS,
  stopProductionApp,
} from './production-deploy.js';
import {
  getCurrentInstanceId,
  getInstance,
  patchInstance,
  setCurrentInstanceId,
} from './production-environment-store.js';
import { RELEASE_STEPS, hostedEnvironment, requestProductionDeploy } from './production-release.js';
import { getQueuedDeploy, getRelease, patchRelease } from './production-release-store.js';

const A = commit('a');
const B = commit('b');
const C = commit('c');
const D = commit('d');
const E = commit('e');

let hub: ReturnType<typeof setUpDeployHub>;
let edge: ReturnType<typeof simulatedEdge>;

beforeEach(() => {
  hub = setUpDeployHub();
  edge = simulatedEdge();
});
afterEach(async () => {
  await edge.stop();
  hub.tearDown();
});

/** A verified app at commit A. */
async function verifiedA() {
  expect(hub.request(A)).toEqual({ ok: true });
  await hub.run(330);
  expect(getHealthCheck(hub.last().id)?.state).toBe('verified');
  expect(hub.live()).toBe(A);
}
const DOWN = {
  state: 'unhealthy',
  reason: 'not_answering',
  detail: 'web:80/up does not answer.',
} as const;
const cards = () =>
  (
    getStmts().getKanbanCards.all(getOrCreateBoard(getStmts(), PROJECT).board.id) as KanbanCardRow[]
  ).filter((c) => c.source_type === 'deploy_health');
/** What the owner is told of a deployment. */
const told = (status: string) =>
  new Map(
    hub.events
      .map((e) => mapBroadcastToNotification(e))
      .filter((n) => n?.data.status === status)
      .map((n) => [n!.sourceKey, n!]),
  );
const trigger = (ref: string, over: Partial<Parameters<typeof triggerDeployment>[0]> = {}) =>
  triggerDeployment(
    {
      projectId: PROJECT,
      environment: 'production',
      ref,
      worktreePath: '',
      config: hub.config,
      startedByPerson: true,
      ...over,
    },
    hub.orchestrator(),
  );

describe('a client that asks every 200 ms', () => {
  /** A version of the app. `end` is what its host does: every connection is cut. */
  async function version(name: string) {
    const server = http.createServer((req, res) => {
      setTimeout(() => res.end(name), req.url === '/slow' ? 1200 : 5);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    return {
      port: (server.address() as AddressInfo).port,
      end: () => {
        server.closeAllConnections();
        server.close();
      },
    };
  }

  it('sees no failed request during a deploy, and what was open on the old version ends there', async () => {
    const versions: Record<string, Awaited<ReturnType<typeof version>>> = {
      [A]: await version('A'),
      [B]: await version('B'),
    };
    const ended = new Set<string>();
    /** The hosts of the other tests, with a server behind each version. */
    const realHosts = () => {
      hub.hosts();
      for (const sha of [A, B]) {
        for (const d of hub.deployments()) {
          const id = getRelease(d.id)?.instanceId;
          const i = id ? getInstance(id) : null;
          if (i?.commitSha !== sha) continue;
          if (i.endedAt === null) {
            patchInstance(i.id, { edgeHost: '127.0.0.1', edgePort: versions[sha]!.port });
          } else if (!ended.has(sha)) {
            ended.add(sha);
            versions[sha]!.end();
          }
        }
      }
    };
    const run = async (seconds: number) => {
      for (let s = 0; s < seconds; s += 5) {
        hub.advance(5000);
        realHosts();
        await hub.deploys.tick();
        if ((hub.clock / 1000) % 10 === 0) await hub.watch.tick();
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    const proxy = http.createServer((req, res) => {
      if (!edge.upstream) return void res.writeHead(503).end('down');
      http
        .get(`http://${edge.upstream}${req.url}`, (answer) => {
          res.writeHead(answer.statusCode!);
          answer.pipe(res);
        })
        .on('error', () => res.writeHead(502).end('gone'));
    });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', () => r()));
    const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;

    hub.request(A);
    await run(340);
    expect(hub.live()).toBe(A);

    const answers: Array<Promise<string>> = [];
    const ask = (path = '/') =>
      fetch(`${url}${path}`)
        .then(async (r) => `${r.status} ${await r.text()}`)
        .catch((err: Error) => `failed: ${err.message}`);
    const client = setInterval(() => answers.push(ask()), 200);
    hub.fate[B] = { state: 'building' };
    hub.request(B);
    await run(100);
    expect(hub.running()).toEqual([A, B]);
    const slow = ask('/slow');
    await new Promise((r) => setTimeout(r, 50));
    delete hub.fate[B];
    await run(400);
    clearInterval(client);
    const seen = await Promise.all(answers);

    expect(hub.live()).toBe(B);
    expect(ended).toEqual(new Set([A]));
    expect(await slow).toBe('200 A');
    expect(new Set(seen)).toEqual(new Set(['200 A', '200 B']));
    expect(seen.lastIndexOf('200 A')).toBeLessThan(seen.indexOf('200 B'));
    expect(seen.length).toBeGreaterThan(15);
    versions[B]!.end();
    await new Promise((r) => proxy.close(r));
  }, 30_000);
});

describe('a deploy', () => {
  it('starts the version beside the running one, switches once it is healthy, and stops the old one after the window', async () => {
    await verifiedA();
    hub.fate[B] = { state: 'building', edgeHost: null };
    hub.request(B);
    await hub.run(10);
    const b = hub.last();
    expect(b).toMatchObject({
      ref: B,
      status: 'running',
      trigger: 'push',
      triggered_by: hub.owner,
    });
    expect(hub.steps(b.id)).toEqual({
      [RELEASE_STEPS.build]: 'running',
      [RELEASE_STEPS.health]: 'pending',
      [RELEASE_STEPS.traffic]: 'pending',
    });
    expect(hub.running()).toEqual([A, B]);
    expect(hub.live()).toBe(A);

    hub.fate[B] = { state: 'starting', liveSince: null };
    await hub.run(10);
    expect(hub.live()).toBe(A);
    expect(hub.steps(b.id)[RELEASE_STEPS.health]).toBe('running');

    delete hub.fate[B];
    await hub.run(5);
    expect(hub.live()).toBe(B);
    expect(getDeployment(b.id)!.status).toBe('success');
    expect(Object.values(hub.steps(b.id))).toEqual(['success', 'success', 'success']);
    expect(deploymentHealth(b.id)).toMatchObject({ state: 'checking', windowSeconds: 300 });
    await hub.run(280);
    expect(hub.running()).toEqual([A, B]);

    await hub.run(40);
    expect(deploymentHealth(b.id)?.state).toBe('verified');
    expect(hub.running()).toEqual([B]);
    expect(hub.places()).toBe(1);
    expect(edge.history).toHaveLength(2 + 1);
    expect(getRelease(b.id)).toMatchObject({ finished: true, fromRef: A, commits: 3 });
    expect(productionDeployRange(withDeploymentHealth(getDeployment(b.id)!))).toBe(
      'aaaaaaa to bbbbbbb, 3 commits',
    );
  });

  it('never gives visitors a version that fails its health check, and gives its place back', async () => {
    await verifiedA();
    const before = edge.history.length;
    hub.fate[B] = { ...DOWN, logs: 'Error: no such table' };
    hub.request(B);
    await hub.run(20);
    const b = hub.last();
    expect(b).toMatchObject({ status: 'error', ref: B });
    expect(b.error).toBe('web:80/up does not answer. Visitors stay on the version they had.');
    expect(hub.steps(b.id)[RELEASE_STEPS.traffic]).toBe('skipped');
    expect(hub.live()).toBe(A);
    expect(edge.history).toHaveLength(before);
    expect(hub.running()).toEqual([A]);
    expect(hub.places()).toBe(1);
    expect(getDeploymentEnvironment(PROJECT, 'production')).toMatchObject({
      current_ref: A,
      active_deployment_id: null,
    });
    expect([...told('error').values()]).toEqual([
      expect.objectContaining({ recipients: { kind: 'users', userIds: [hub.owner] } }),
    ]);
    // The next commit is not held up by it.
    hub.request(C);
    await hub.run(20);
    expect(hub.live()).toBe(C);
  });

  it('gives a first version no visitors either before it is healthy', async () => {
    hub.fate[A] = { state: 'starting' };
    hub.request(A);
    await hub.run(30);
    expect(edge.upstream).toBeNull();
    hub.fate[A] = DOWN;
    await hub.run(10);
    expect(edge.history).toEqual([null]);
    expect(hub.last().error).toContain('No earlier version is running.');
    expect(hub.places()).toBe(0);
  });

  it('fails when the pool has no room for a second copy, and leaves the app alone', async () => {
    await verifiedA();
    vi.stubEnv('AGENT_HUB_PRODUCTION_POOL_HOST_CPUS', '0.5');
    getOrgsDb().prepare('UPDATE production_pool_hosts SET cpus = 0.5').run();
    hub.request(B);
    await hub.run(60);
    expect(hub.last()).toMatchObject({ status: 'error', ref: B });
    expect(hub.last().error).toMatch(
      /^production_pool_full: .* The app was not stopped to make room\.$/,
    );
    expect(hub.live()).toBe(A);
    expect(hub.running()).toEqual([A]);
    expect(told('error').size).toBe(1);
    expect(hub.deployments()).toHaveLength(2);
  });

  it('is given up when it takes too long', async () => {
    await verifiedA();
    hub.fate[B] = { state: 'starting', detail: 'Waiting for a production host to start.' };
    hub.request(B);
    await hub.run(10);
    hub.advance(DEPLOY_LIMIT_MS);
    await hub.run(10);
    expect(hub.last().error).toContain('It was not live after 3 hours.');
    expect(hub.running()).toEqual([A]);
  });

  it('can go back to an app a person had started, which gets a row of its own', async () => {
    hub.startByHand(A);
    await hub.run(100);
    hub.request(B);
    await hub.run(10);
    const [first, second] = hub.deployments();
    expect(first).toMatchObject({ ref: A, status: 'success', triggered_by: 'admin' });
    expect(getRelease(first!.id)).toMatchObject({ kind: 'started', finished: true });
    expect(getHealthCheck(first!.id)).toMatchObject({
      ...{ state: 'verified', observed_seconds: 105, window_seconds: 300 },
    });
    expect(getHealthCheck(second!.id)).toMatchObject({ from_ref: A });
    hub.fate[B] = DOWN;
    await hub.run(20);
    expect(hub.live()).toBe(A);
  });

  it('keeps the size of the app', async () => {
    for (const [name, value] of [
      ['CPUS', '4'],
      ['MEMORY_MIB', '8192'],
      ['DISK_GIB', '200'],
    ]) {
      vi.stubEnv(`AGENT_HUB_PRODUCTION_POOL_HOST_${name}`, value!);
    }
    hub.startByHand(A, 'medium');
    hub.request(B);
    await hub.run(10);
    expect(hub.instanceOf(hub.last().id)).toMatchObject({ commitSha: B, size: 'medium' });
    await hub.run(340);
    hub.request(C);
    await hub.run(10);
    expect(hub.live()).toBe(C);
    expect(hub.instanceOf(hub.last().id).size).toBe('medium');
  });

  it('gets no visitors while the configured health check fails, asked of the version itself', async () => {
    await verifiedA();
    hub.config = hostedConfig(
      '    health: { url: "https://shop.example.com/ready", start_timeout_seconds: 60 }\n',
    );
    const before = edge.history.length;
    // Its preview health path answers, so its host calls it live.
    hub.direct = { status: 500, error: null };
    hub.request(B);
    await hub.run(40);
    const b = hub.last();
    expect(hub.instanceOf(b.id)).toMatchObject({
      ...{ state: 'live', checkUrl: 'https://shop.example.com/ready' },
    });
    expect(hub.steps(b.id)).toMatchObject({
      [RELEASE_STEPS.health]: 'running',
      [RELEASE_STEPS.traffic]: 'pending',
    });
    await hub.run(40);
    expect(hub.last().error).toBe(
      'Asked directly for https://shop.example.com/ready, it answered 500 instead of 200 for 1 minute. Visitors stay on the version they had.',
    );
    expect(hub.live()).toBe(A);
    expect(edge.history).toHaveLength(before);
    expect(hub.running()).toEqual([A]);

    // One that is only slow to get ready goes live.
    hub.request(C);
    await hub.run(30);
    expect(hub.live()).toBe(A);
    hub.direct = { status: 200, error: null };
    await hub.run(10);
    expect(hub.live()).toBe(C);
  });

  it('works on a Hub without an edge, where apps have no public address', async () => {
    vi.stubEnv('AGENT_HUB_PRODUCTION_EDGE_APPS_BASE', '');
    vi.stubEnv('AGENT_HUB_PRODUCTION_EDGE_TOKEN', '');
    await verifiedA();
    hub.request(B);
    await hub.run(10);
    expect(hub.live()).toBe(B);
  });
});

describe('switching back', () => {
  it('happens within the stated time after the app stops answering, files a card and stops the new version', async () => {
    await verifiedA();
    hub.request(B);
    await hub.run(100);
    expect(hub.live()).toBe(B);
    const b = hub.last();

    // Its host still calls it live for a minute.
    const failedAt = hub.clock;
    hub.fate[B] = { silent: 1 };
    while (hub.live() !== A && hub.clock - failedAt < 10 * SWITCH_BACK_WITHIN_MS) await hub.run(5);
    expect(hub.clock - failedAt).toBeLessThanOrEqual(SWITCH_BACK_WITHIN_MS);
    expect(edge.upstream).toBe('10.0.153.7:20001');

    const back = hub.last();
    expect(back).toMatchObject({ trigger: 'auto_rollback', ref: A, status: 'success' });
    expect(hub.steps(back.id)).toEqual({ [RELEASE_STEPS.back]: 'success' });
    expect(deploymentHealth(b.id)).toMatchObject({ state: 'rolled_back', rollbackRef: A });
    // Requests on it may still be open.
    expect(hub.running()).toEqual([A, B]);
    await hub.run(DRAIN_MS / 1000 + 10);
    expect(hub.running()).toEqual([A]);

    const [card, ...more] = cards();
    expect(more).toEqual([]);
    expect(card!.source_id).toBe(`production:${A}..${B}`);
    expect(card!.description).toContain('the health path does not answer its production host');
    await hub.run(320);
    expect(deploymentHealth(back.id)?.state).toBe('verified');
    expect(hub.project.autonomy!.paused).toBe(false);
    expect(getRelease(b.id)!.finished && getRelease(back.id)!.finished).toBe(true);

    // The next one starts from the version that is live.
    hub.request(C);
    await hub.run(10);
    expect(getRelease(hub.last().id)).toMatchObject({ fromRef: A });
    expect(hub.live()).toBe(C);
  });

  it('is reported as a defect once, and so is one a person asks for once it may run', async () => {
    const reports: DefectReport[] = [];
    const stop = onDefectReport((report) => void reports.push(report));
    try {
      await verifiedA();
      const good = hub.last();
      hub.request(B);
      await hub.run(20);
      expect(reports).toEqual([]);
      hub.fate[B] = DOWN;
      await hub.run(20);
      hub.restart();
      recoverInFlightDeployments(hub.orchestrator());
      await hub.run(340);
      const back = hub.last();
      expect(back).toMatchObject({ trigger: 'auto_rollback', status: 'success' });
      const report = { kind: 'rollback', projectId: PROJECT };
      expect(reports).toEqual([{ ...report, deploymentId: back.id }]);

      hub.request(C);
      await hub.run(340);
      reports.length = 0;
      hub.project.autonomy = hub.option({ alwaysAskRemoved: [] });
      const manual = { trigger: 'rollback', sourceDeploymentId: good.id };
      const asked = await trigger(A, { ...manual, startedByPerson: false });
      expect(asked.status).toBe('awaiting_approval');
      cancelDeployment({ deploymentId: asked.id }, hub.orchestrator());
      await hub.run(10);
      expect(reports).toEqual([]);
      const { id } = await trigger(A, manual);
      expect(reports).toEqual([{ ...report, deploymentId: id }]);
    } finally {
      stop();
    }
  });

  it('still happens when the app stops answering at the end of the window', async () => {
    await verifiedA();
    hub.request(B);
    await hub.run(10);
    const b = hub.last().id;
    while (hub.clock - getRelease(b)!.switchedAt! < 270_000) await hub.run(5);
    hub.fate[B] = { silent: 1 };
    await hub.run(60);
    expect(deploymentHealth(b)?.state).toBe('rolled_back');
    expect(hub.live()).toBe(A);
    expect(cards()).toHaveLength(1);
  });

  it('does not count a health path that missed one answer as healthy', async () => {
    await verifiedA();
    hub.request(B);
    await hub.run(280);
    const b = hub.last().id;
    hub.fate[B] = { silent: 1 };
    await hub.run(10);
    delete hub.fate[B];
    await hub.run(60);
    expect(deploymentHealth(b)?.state).toBe('checking');
    expect(hub.running()).toEqual([A, B]);
    await hub.run(260);
    expect(deploymentHealth(b)?.state).toBe('verified');
  });

  it('to an app that had run for a week holds up the next deploy for one window only', async () => {
    hub.startByHand(A);
    hub.advance(7 * 24 * 60 * 60_000);
    await hub.run(5);
    hub.request(B);
    await hub.run(20);
    hub.fate[B] = DOWN;
    await hub.run(20);
    const back = hub.last();
    expect(back).toMatchObject({ trigger: 'auto_rollback', ref: A });
    expect(getHealthCheck(back.id)!.window_seconds).toBe(300);
    const started = hub.deployments()[0]!;
    expect(deploymentHealth(started.id)).toMatchObject({
      windowSeconds: 300,
      observedSeconds: 7 * 24 * 60 * 60 + 10,
    });
    hub.request(C);
    await expect(trigger(C)).rejects.toBeInstanceOf(EnvironmentBusyError);
    await hub.run(340);
    expect(deploymentHealth(back.id)?.state).toBe('verified');
    expect(hub.live()).toBe(C);
  });

  describe('while the version that is back is out of contact', () => {
    beforeEach(async () => {
      await verifiedA();
      hub.request(B);
      await hub.run(20);
      hub.fate[B] = DOWN;
      await hub.run(20);
      expect(hub.live()).toBe(A);
      hub.request(C);
      await hub.run(DRAIN_MS / 1000 + 10);
      hub.hostsReport = false;
    });
    const back = () => hub.deployments()[2]!;
    const heldMs = () => hub.clock - getRelease(back().id)!.switchedAt!;

    it('holds the queue for the window and a minute, and no longer', async () => {
      while (heldMs() < 300_000 + SWITCH_BACK_SETTLE_MS - 10_000) await hub.run(5);
      expect(deploymentHealth(back().id)?.state).toBe('checking');
      expect(hub.deployments()).toHaveLength(3);
      await hub.run(20);
      expect(hub.last()).toMatchObject({ ref: C, status: 'running' });
      hub.hostsReport = true;
      await hub.run(30);
      expect(hub.live()).toBe(C);
      expect(hub.project.autonomy!.paused).toBe(false);
      await hub.run(330);
      expect(deploymentHealth(hub.last().id)?.state).toBe('verified');
      expect(deploymentHealth(back().id)?.state).toBe('stopped');
    });

    it('is still watched after that, and pauses the project when it fails', async () => {
      hub.fate[C] = { state: 'unhealthy', reason: 'not_answering', detail: 'broken' };
      while (heldMs() < 300_000 + SWITCH_BACK_SETTLE_MS + 10_000) await hub.run(5);
      hub.hostsReport = true;
      await hub.run(20);
      expect(hub.last()).toMatchObject({ ref: C, status: 'error' });
      expect(deploymentHealth(back().id)?.state).toBe('checking');
      hub.fate[A] = DOWN;
      await hub.run(30);
      expect(hub.project.autonomy).toMatchObject({
        ...{ paused: true, pausedReason: 'deploy_unhealthy' },
      });
      expect(hub.deployments()).toHaveLength(4);
    });
  });

  it.each([
    ['its host', false],
    ['its address', true],
  ])('pauses the project when %s finds it failing while the next deploy runs', async (_by, url) => {
    if (url) {
      hub.config = hostedConfig('    health: { url: "https://shop.example.com/healthz" }\n');
    }
    await verifiedA();
    hub.request(B);
    await hub.run(20);
    hub.fate[B] = DOWN;
    await hub.run(20);
    const back = hub.last();
    expect(back).toMatchObject({ trigger: 'auto_rollback', ref: A, status: 'success' });
    hub.fate[C] = { state: 'building', edgeHost: null };
    hub.request(C);
    // Its answers come and go, so the window ends without a verdict.
    while (hub.last().ref !== C) {
      const flaps = hub.clock - getRelease(back.id)!.switchedAt! > 200_000;
      if (flaps) hub.fate[A] = { silent: 1 };
      await hub.run(10);
      delete hub.fate[A];
      await hub.run(10);
    }
    expect(deploymentHealth(back.id)?.state).toBe('checking');

    if (url) hub.answer = { status: 500, error: null };
    else hub.fate[A] = DOWN;
    await hub.run(60);
    expect(hub.last()).toMatchObject({ ref: C, status: 'running' });
    expect(deploymentHealth(back.id)?.state).toBe('unhealthy');
    expect(hub.project.autonomy).toMatchObject({
      ...{ paused: true, pausedReason: 'deploy_unhealthy' },
    });
    expect(hub.notices.at(-1)!.title).toContain('the rollback in production failed');

    // The deploy that had begun is finished, and nothing else is started.
    hub.answer = { status: 200, error: null };
    delete hub.fate[C];
    await hub.run(30);
    expect(hub.live()).toBe(C);
    expect(hub.deployments().map((d) => d.ref)).toEqual([A, B, A, C]);
  });

  it('that began with the uptime of the version before as its window uses the default', async () => {
    await verifiedA();
    const a = hub.last();
    hub.request(B);
    await hub.run(20);
    const week = 7 * 24 * 60 * 60;
    getDb()
      .prepare('UPDATE deployment_health_checks SET window_seconds = ? WHERE deployment_id = ?')
      .run(week, a.id);
    hub.fate[B] = DOWN;
    while (hub.last().trigger !== 'auto_rollback') await hub.run(5);
    await hub.run(20);
    expect(getHealthCheck(hub.last().id)!.window_seconds).toBe(300);
  });

  it('follows the health block of the environment, asked at its address', async () => {
    hub.config = hostedConfig(
      '    health: { url: "https://shop.example.com/healthz", window_seconds: 60, start_timeout_seconds: 600 }\n',
    );
    hub.request(A);
    await hub.run(90);
    expect(getHealthCheck(hub.last().id)).toMatchObject({ state: 'verified', window_seconds: 60 });
    hub.request(B);
    await hub.run(20);
    expect(hub.live()).toBe(B);
    hub.answer = { status: 500, error: null };
    // Its host sees nothing wrong.
    await hub.run(50);
    expect(hub.live()).toBe(A);
  });

  it.each([
    ['a host-watched version from one with an address', true],
    ['a version with an address from a host-watched one', false],
  ])('checks %s as it was checked before', async (_what, addressIsNew) => {
    const withUrl = hostedConfig('    health: { url: "https://shop.example.com/healthz" }\n');
    const [first, second] = addressIsNew ? [hostedConfig(), withUrl] : [withUrl, hostedConfig()];
    hub.config = first!;
    await verifiedA();
    hub.config = second!;
    hub.request(B);
    await hub.run(20);
    expect(hub.live()).toBe(B);
    hub.fate[B] = DOWN;
    // The address answers only where it is configured to be asked.
    hub.answer = addressIsNew ? { status: null, error: 'not an address' } : hub.answer;
    await hub.run(360);
    const back = hub.last();
    expect(back).toMatchObject({ trigger: 'auto_rollback', ref: A });
    expect(getRelease(back.id)!.watchedBy).toBe(addressIsNew ? 'host' : 'url');
    expect(deploymentHealth(back.id)?.state).toBe('verified');
    expect(hub.project.autonomy!.paused).toBe(false);
  });

  it('still asks the address of a version whose host is silent', async () => {
    hub.config = hostedConfig('    health: { url: "https://shop.example.com/healthz" }\n');
    await verifiedA();
    hub.request(B);
    await hub.run(20);
    hub.hostsReport = false;
    hub.answer = { status: 500, error: null };
    await hub.run(50);
    expect(hub.live()).toBe(A);
  });

  it('does not take a silent host, or a Hub that was down, for a failure or a success', async () => {
    await verifiedA();
    hub.request(B);
    await hub.run(20);
    const b = hub.last().id;
    hub.hostsReport = false;
    hub.advance(20 * 60_000);
    hub.restart();
    // What the supervisor makes of it before the first report.
    patchInstance(hub.instanceOf(b).id, {
      state: 'unhealthy',
      reason: 'production_host_unreachable',
      detail: 'silent',
    });
    // Far longer than a failing app is given.
    await hub.run(900);
    expect(hub.live()).toBe(B);
    expect(deploymentHealth(b)?.state).toBe('checking');
    expect(cards()).toEqual([]);
    hub.hostsReport = true;
    await hub.run(30);
    expect(deploymentHealth(b)?.state).toBe('checking');
    await hub.run(330);
    expect(deploymentHealth(b)?.state).toBe('verified');
  });

  it('goes on while the project is paused in the middle of a deploy', async () => {
    await verifiedA();
    hub.fate[B] = { state: 'building', edgeHost: null };
    hub.request(B);
    await hub.run(10);
    hub.project.autonomy = hub.option({ paused: true });
    delete hub.fate[B];
    await hub.run(20);
    expect(hub.live()).toBe(B);
    hub.fate[B] = DOWN;
    await hub.run(20);
    expect(hub.live()).toBe(A);
    await hub.run(400);
    expect(hub.running()).toEqual([A]);
  });

  it('needs no owner: it uses the sign-ins of nobody', async () => {
    await verifiedA();
    hub.request(B);
    await hub.run(20);
    hub.project.autonomy = hub.option({ ownerUserId: 'left-the-company' });
    hub.fate[B] = DOWN;
    await hub.run(20);
    expect(hub.live()).toBe(A);
  });

  it('pauses the project when the version before is not there any more either', async () => {
    await verifiedA();
    hub.request(B);
    await hub.run(20);
    const b = hub.last().id;
    hub.fate[A] = DOWN;
    hub.fate[B] = DOWN;
    await hub.run(340);
    expect(hub.last()).toMatchObject({ trigger: 'auto_rollback', status: 'error' });
    expect(deploymentHealth(b)?.state).toBe('rollback_failed');
    expect(hub.project.autonomy).toMatchObject({ paused: true, pausedReason: 'deploy_unhealthy' });
    // Neither is taken away: one of them may recover, and a person decides.
    expect(hub.running()).toEqual([A, B]);
    expect(hub.live()).toBe(B);

    // A fix finds a place all the same.
    hub.project.autonomy = hub.option();
    hub.request(C);
    await hub.run(30);
    expect(hub.live()).toBe(C);
  });

  it('that cannot be started is shown as a failed rollback', async () => {
    await verifiedA();
    const a = hub.last().id;
    hub.request(B);
    await hub.run(20);
    const b = hub.last().id;
    hub.fate[B] = DOWN;
    getDb().prepare('DELETE FROM deployments WHERE id = ?').run(a);
    await hub.run(60);
    expect(hub.last().id).toBe(b);
    expect(deploymentHealth(b)).toMatchObject({
      ...{ state: 'rollback_failed', rollbackDeploymentId: null, rollbackRef: A },
    });
    expect(hub.project.autonomy).toMatchObject({ paused: true, pausedReason: 'deploy_unhealthy' });
  });

  it('is reported once on a card that could only be filed after it ended', async () => {
    await verifiedA();
    hub.request(B);
    await hub.run(20);
    const b = hub.last().id;
    hub.fate[B] = DOWN;
    getDb().exec(`CREATE TEMP TRIGGER refuse_card BEFORE INSERT ON kanban_cards
      WHEN NEW.labels = 'deploy-health' BEGIN SELECT RAISE(ABORT, 'the board is broken'); END`);
    await hub.run(360);
    expect(getHealthCheck(b)).toMatchObject({ rollback_result: 'verified', told_rollback: 0 });
    getDb().exec('DROP TRIGGER refuse_card');
    await hub.run(30);
    const [card] = cards();
    const comments = getDb()
      .prepare('SELECT content FROM kanban_card_comments WHERE card_id = ?')
      .all(card!.id) as Array<{ content: string }>;
    expect(comments).toEqual([
      { content: expect.stringContaining('The app is back on the previous release') },
    ]);
    expect(getHealthCheck(b)!.finished).toBe(1);
  });

  it('is not for whoever asks: only a failed health check gets past the always-ask list', async () => {
    await verifiedA();
    const a = hub.last().id;
    hub.request(B);
    await hub.run(330);
    hub.project.autonomy = hub.option({ alwaysAskRemoved: [] });
    const b = hub.last().id;
    await expect(trigger(A, { trigger: 'auto_rollback', startedByPerson: false })).rejects.toThrow(
      'only a failed health check',
    );
    await expect(
      trigger(A, { autoRollbackOf: b, sourceDeploymentId: a, startedByPerson: false }),
    ).rejects.toThrow('cannot be rolled back automatically');
    const asked = await trigger(A, {
      trigger: 'rollback',
      sourceDeploymentId: a,
      startedByPerson: false,
      startedByAgent: 'Dev',
    });
    expect(asked.status).toBe('awaiting_approval');
    await hub.run(60);
    expect(hub.live()).toBe(B);
    expect(hub.running()).toEqual([B]);
  });
});

describe('a migration', () => {
  /** What the host reports of the migration of a version before it starts. */
  function migrated(sha: string, ok: boolean, detail: string | null = null) {
    const id = hub.instanceOf(hub.last().id).id;
    const about = { instanceId: id, name: 'db', commitSha: sha, startedAt: hub.clock };
    expect(reserveMigration({ ...about, hostInstanceId: 'i-1' })).toBe(true);
    endMigration(id, ok, detail, hub.clock);
  }
  beforeEach(async () => {
    hub.config = hostedConfig('    migrate: { run: npm run migrate }\n');
    await verifiedA();
    hub.fate[B] = { state: 'starting', edgeHost: null };
    hub.request(B);
    await hub.run(10);
    expect(hub.steps(hub.last().id)).toMatchObject({
      [RELEASE_STEPS.build]: 'success',
      [RELEASE_STEPS.migrate]: 'running',
      [RELEASE_STEPS.health]: 'pending',
    });
  });

  it('that fails stops the deploy, with its output and without a claim that it was undone', async () => {
    const before = edge.history.length;
    migrated(B, false, 'The migration ended with exit code 1.');
    hub.fate[B] = {
      state: 'unhealthy',
      reason: 'migration_failed',
      detail: 'The migration ended with exit code 1.',
      logs: 'ALTER TABLE orders ...\nERROR: column "total" already exists',
      edgeHost: null,
    };
    await hub.run(20);
    const b = hub.last();
    expect(b.status).toBe('error');
    expect(b.error).toBe(
      'The migration failed: The migration ended with exit code 1. The new version was not started. Visitors stay on the version they had. Agent Hub does not undo what a migration changed before it stopped.',
    );
    const step = getDb()
      .prepare(
        "SELECT name, error FROM deployment_steps WHERE deployment_id = ? AND status = 'error'",
      )
      .get(b.id) as { name: string; error: string };
    expect(step.name).toBe(RELEASE_STEPS.migrate);
    expect(step.error).toContain('column "total" already exists');
    expect(getRelease(b.id)).toMatchObject({ migration: 'failed', switchStartedAt: null });
    expect(hub.live()).toBe(A);
    expect(hub.running()).toEqual([A]);
    expect(edge.history).toHaveLength(before);
  });

  it('that went through is named in the result, and again when visitors are switched back', async () => {
    migrated(B, true);
    delete hub.fate[B];
    await hub.run(20);
    const b = hub.last();
    expect(productionDeployNotes(withDeploymentHealth(b))[0]).toContain(MIGRATION_RULE);
    hub.fate[B] = DOWN;
    await hub.run(20);
    const back = withDeploymentHealth(hub.last());
    expect(back).toMatchObject({ trigger: 'auto_rollback', release: { migration: 'done' } });
    const note = 'the old version now runs on the new database schema';
    expect(productionDeployNotes(back)[0]).toContain(note);
    expect(cards()[0]!.description).toContain(note);
    expect(hub.notices[0]!.message).toContain(note);
  });

  it('that ran before the version failed to start is not passed over', async () => {
    migrated(B, true);
    hub.fate[B] = DOWN;
    await hub.run(10);
    expect(hub.last().error).toContain('that version is now on the new database schema');
  });
});

describe('what happens while a step waits', () => {
  /** Watched time since the answers last changed. The next look adds ten seconds. */
  const streak = (id: string): number =>
    (JSON.parse(getHealthCheck(id)!.progress) as { streakMs: number }).streakMs;

  it.each([
    ['its configured check fails', { checkStatus: 500 }],
    ['its health path stops answering', { silent: 1 as const }],
    ['its host gives it up', DOWN],
  ])('a version gets no visitors when %s during the look at git', async (_what, change) => {
    await verifiedA();
    hub.config = hostedConfig('    health: { url: "https://shop.example.com/ready" }\n');
    const before = edge.history.length;
    hub.whileReadingGit = async () => {
      hub.fate[B] = change;
      patchInstance(hub.instanceOf(hub.last().id).id, change);
    };
    hub.request(B);
    await hub.run(30);
    expect(hub.last().ref).toBe(B);
    expect(getRelease(hub.last().id)!.switchStartedAt).toBeNull();
    expect(edge.history).toHaveLength(before);
    expect(hub.live()).toBe(A);
  });

  it('a cancelled deploy moves nobody', async () => {
    await verifiedA();
    const before = edge.history.length;
    hub.whileReadingGit = async () => {
      if (hub.last().status === 'running') {
        cancelDeployment({ deploymentId: hub.last().id }, hub.orchestrator());
      }
    };
    hub.request(B);
    await hub.run(20);
    expect(hub.last().status).toBe('cancelled');
    expect(edge.history).toHaveLength(before);
    expect(hub.running()).toEqual([A]);
  });

  it('a pause that comes while the config is read holds the queued commit', async () => {
    await verifiedA();
    // The project is read from disk each time, so an object from before knows nothing.
    const paused = { ...hub.project, autonomy: hub.option({ paused: true }) };
    hub.restart({
      configAt: async () => {
        hub.project = paused;
        return hub.config;
      },
    });
    hub.request(B);
    await hub.run(20);
    expect(hub.deployments()).toHaveLength(1);
    expect(getQueuedDeploy(PROJECT)?.commitSha).toBe(B);
  });

  it('a commit that was replaced leaves no failed deploy behind', async () => {
    await verifiedA();
    hub.restart({
      configAt: async (_project, sha) => {
        if (sha !== B) return hub.config;
        hub.request(C);
        return parseDeployConfig('nonsense');
      },
    });
    hub.request(B);
    await hub.run(20);
    expect(hub.deployments().map((d) => d.ref)).toEqual([A, C]);
  });

  it.each([
    ['gives it up', DOWN],
    ['gets no answer from it', { silent: 1 as const }],
    ['restarts a container', { state: 'starting' as const, detail: 'Restart 1 of 5.' }],
  ])('a version is not verified when its host %s during the last look', async (_what, change) => {
    hub.config = hostedConfig('    health: { url: "https://shop.example.com/healthz" }\n');
    await verifiedA();
    hub.request(B);
    await hub.run(20);
    const b = hub.last().id;
    let changed = '';
    // The address answers as it should each time, the last one included.
    hub.whileAsking = async () => {
      if (streak(b) < 290_000) return;
      changed ||= getHealthCheck(b)!.state;
      hub.fate[B] = change;
      patchInstance(hub.instanceOf(b).id, change);
    };
    await hub.run(360);
    expect(changed).toBe('checking');
    expect(getHealthCheck(b)!.state).toBe('unhealthy');
    expect(hub.last()).toMatchObject({ trigger: 'auto_rollback', ref: A, status: 'success' });
    expect(hub.live()).toBe(A);
    expect(cards()).toHaveLength(1);
  });

  it('a check ends without a verdict when self-running is turned off during a look', async () => {
    hub.config = hostedConfig('    health: { url: "https://shop.example.com/healthz" }\n');
    await verifiedA();
    hub.request(B);
    await hub.run(20);
    const b = hub.last().id;
    hub.answer = { status: 500, error: null };
    await hub.run(20);
    hub.whileAsking = async () => {
      if (streak(b) >= 20_000) hub.project.autonomy!.enabled = false;
    };
    await hub.run(60);
    expect(getHealthCheck(b)!.state).toBe('stopped');
    expect(hub.live()).toBe(B);
    expect(cards()).toEqual([]);
  });

  it('an app a person stops while its address is asked is not brought back', async () => {
    hub.config = hostedConfig('    health: { url: "https://shop.example.com/healthz" }\n');
    await verifiedA();
    hub.request(B);
    await hub.run(20);
    hub.answer = { status: 500, error: null };
    await hub.run(30);
    hub.whileAsking = async () => void stopProductionApp(PROJECT, () => {});
    await hub.run(100);
    expect(hub.running()).toEqual([]);
    expect(hub.last().ref).toBe(B);
    expect(cards()).toEqual([]);
    expect(hub.project.autonomy!.paused).toBe(false);
  });
});

describe('commits that arrive during a deploy', () => {
  it('become one further deploy, of the last one, also over a restart', async () => {
    await verifiedA();
    hub.request(B);
    await hub.run(10);
    for (const sha of [C, D, E]) {
      expect(hub.request(sha)).toEqual({ ok: true });
      await hub.run(5);
    }
    hub.restart();
    // Not before the window of B is over: its way back needs the second place.
    await hub.run(200);
    expect(hub.deployments().map((d) => d.ref)).toEqual([A, B]);
    await hub.run(150);
    expect(hub.deployments().map((d) => d.ref)).toEqual([A, B, E]);
    await hub.run(700);
    expect(hub.deployments().map((d) => [d.ref, d.status])).toEqual([
      [A, 'success'],
      [B, 'success'],
      [E, 'success'],
    ]);
    expect(hub.live()).toBe(E);
    expect(getQueuedDeploy(PROJECT)).toBeNull();
  });

  it('are deployed once when a restart came between the start and the note of it', async () => {
    await verifiedA();
    hub.request(A);
    await hub.run(20);
    expect(hub.deployments()).toHaveLength(1);
    expect(getQueuedDeploy(PROJECT)).toBeNull();
  });

  it('wait while the project is paused, and a new one is refused', async () => {
    await verifiedA();
    hub.request(B);
    await hub.run(10);
    hub.request(C);
    hub.project.autonomy = hub.option({ paused: true });
    expect(hub.request(D)).toMatchObject({ ok: false, reason: 'project_paused' });
    await hub.run(600);
    expect(hub.live()).toBe(B);
    hub.project.autonomy = hub.option();
    await hub.run(20);
    expect(hub.live()).toBe(C);
  });

  it('finish when the pause comes after they began and before their version is placed', async () => {
    await verifiedA();
    await trigger(B, { startedByPerson: false });
    hub.project.autonomy = hub.option({ paused: true });
    await expect(trigger(C, { startedByPerson: false })).rejects.toThrow('busy');
    await hub.run(10);
    expect(hub.last()).toMatchObject({ ref: B, status: 'success' });
    expect(hub.live()).toBe(B);
    await hub.run(330);

    // A new one is not begun without a person.
    await expect(trigger(C, { startedByPerson: false })).rejects.toThrow('project_paused');
    expect(hub.deployments()).toHaveLength(2);
    await trigger(C);
    await hub.run(10);
    expect(hub.live()).toBe(C);
  });

  it('are not mixed with a deploy a person asks for meanwhile', async () => {
    await verifiedA();
    await trigger(B);
    await hub.run(20);
    // B is live, and its window is not over.
    await expect(trigger(C)).rejects.toBeInstanceOf(EnvironmentBusyError);
  });

  it('get a row that says why when their config cannot be used', async () => {
    hub.config = parseDeployConfig(
      'version: 1\nenvironments:\n  production:\n    steps:\n      - run: ./ship.sh\n',
    );
    hub.request(A);
    await hub.run(5);
    expect(hub.last()).toMatchObject({ ref: A, status: 'error', triggered_by: hub.owner });
    expect(hub.last().error).toContain('Agent Hub does not host it');
    expect(getQueuedDeploy(PROJECT)).toBeNull();
  });

  it('get that row in the name of who took over while the config was read', async () => {
    const takenOver = { ...hub.project, autonomy: hub.option({ ownerUserId: null }) };
    hub.restart({
      configAt: async () => {
        hub.project = takenOver;
        return parseDeployConfig(
          'version: 1\nenvironments:\n  production:\n    steps:\n      - run: ./ship.sh\n',
        );
      },
    });
    hub.request(A);
    await hub.run(5);
    expect(hub.last()).toMatchObject({ ref: A, status: 'error', triggered_by: null });
  });
});

describe('a restart of the Hub', () => {
  it('starts the version it had named and not begun', async () => {
    await verifiedA();
    const { id } = await trigger(B);
    patchRelease(id, { instanceId: 'named-before-the-crash' });
    hub.restart();
    await hub.run(10);
    expect(hub.instanceOf(id).id).toBe('named-before-the-crash');
    expect(hub.live()).toBe(B);
    expect(hub.running()).toEqual([A, B]);
  });

  it('does not count the time it was down against a deploy', async () => {
    await verifiedA();
    hub.fate[B] = { state: 'building', edgeHost: null };
    hub.request(B);
    await hub.run(10);
    const { id } = hub.last();
    hub.advance(DEPLOY_LIMIT_MS);
    hub.restart();
    await hub.run(10);
    expect(getDeployment(id)!.status).toBe('running');
    delete hub.fate[B];
    await hub.run(10);
    expect(getDeployment(id)!.status).toBe('success');
  });

  it('during the build goes on with the same version', async () => {
    await verifiedA();
    hub.fate[B] = { state: 'building', edgeHost: null };
    hub.request(B);
    await hub.run(10);
    const { id } = hub.last();
    const instance = hub.instanceOf(id).id;
    hub.restart();
    // Boot recovery of the runner-based deploys leaves it alone.
    expect(recoverInFlightDeployments(hub.orchestrator())).toEqual([]);
    delete hub.fate[B];
    await hub.run(10);
    expect(getDeployment(id)!.status).toBe('success');
    expect(hub.instanceOf(id).id).toBe(instance);
    expect(hub.live()).toBe(B);
  });

  it('between the switch and its record finishes the deploy, and knows the version before', async () => {
    await verifiedA();
    const crash = async (): Promise<never> => {
      throw new Error('the Hub went down');
    };
    const { moveProductionTraffic } = await import('./production-edge.js');
    hub.restart({ moveTraffic: async (id) => (await moveProductionTraffic(id), crash()) });
    hub.request(B);
    await hub.run(10);
    const { id } = hub.last();
    expect(hub.live()).toBe(B);
    expect(getDeployment(id)!.status).toBe('running');
    hub.restart();
    await hub.run(5);
    expect(getDeployment(id)!.status).toBe('success');
    hub.fate[B] = DOWN;
    await hub.run(20);
    expect(hub.live()).toBe(A);
  });

  describe('in the middle of the switch, when the version has begun to fail', () => {
    const start = async (moveTraffic: (id: string) => Promise<never>) => {
      await verifiedA();
      hub.config = hostedConfig(
        '    health: { url: "https://shop.example.com/ready", start_timeout_seconds: 60 }\n',
      );
      hub.restart({ moveTraffic });
      hub.request(B);
      await hub.run(10);
      expect(getRelease(hub.last().id)!.switchStartedAt).not.toBeNull();
      hub.direct = { status: 500, error: null };
      hub.restart();
    };
    const crash = async (): Promise<never> => {
      throw new Error('the Hub went down');
    };
    /** The edge reports in real time, and only then is the new version taken down. */
    const onlyA = () =>
      vi.waitFor(async () => {
        await hub.run(5);
        expect(hub.running()).toEqual([A]);
      });

    it('and nothing was moved yet, sends no visitors to it', async () => {
      await start(crash);
      expect(hub.live()).toBe(A);
      const before = edge.history.length;
      await hub.run(30);
      expect(hub.last()).toMatchObject({ ref: B, status: 'running' });
      expect(edge.history).toHaveLength(before);
      await hub.run(100);
      expect(hub.last()).toMatchObject({ ref: B, status: 'error' });
      expect(edge.history).toHaveLength(before);
      expect(hub.live()).toBe(A);
      await onlyA();
    });

    it('and the edge may have moved them, sends them back at once', async () => {
      const { moveProductionTraffic } = await import('./production-edge.js');
      await start(async (id) => (await moveProductionTraffic(id), crash()));
      expect(hub.live()).toBe(B);
      await hub.run(5);
      expect(hub.last()).toMatchObject({ ref: B, status: 'error' });
      expect(hub.last().error).toContain('answered 500 instead of 200 during the switch');
      expect(hub.live()).toBe(A);
      await onlyA();
    });
  });

  it('during the window watches the rest of it', async () => {
    await verifiedA();
    hub.request(B);
    await hub.run(200);
    hub.restart();
    await hub.run(120);
    expect(deploymentHealth(hub.last().id)?.state).toBe('verified');
    await hub.run(10);
    expect(hub.running()).toEqual([B]);
  });
});

describe('an edge that does not confirm the switch', () => {
  const unconfirmed = async () =>
    ({ ok: false, reason: 'edge_not_confirmed', message: 'The edge has not confirmed.' }) as const;

  it('is sent back, and the new version stays until it says that nobody goes there', async () => {
    await verifiedA();
    const old = hub.instanceOf(hub.last().id).id;
    let confirms = false;
    const { moveProductionTraffic } = await import('./production-edge.js');
    hub.restart({
      moveTraffic: async (id) => {
        const moved = await moveProductionTraffic(id);
        return confirms && id === old ? moved : unconfirmed();
      },
    });
    hub.request(B);
    await hub.run(10);
    expect(hub.last()).toMatchObject({ ref: B, status: 'error' });
    expect(hub.last().error).toContain('The traffic could not be switched');
    // It may have made the switch without saying so.
    await hub.run(600);
    expect(hub.live()).toBe(A);
    expect(hub.running()).toEqual([A, B]);
    confirms = true;
    await hub.run(10);
    expect(hub.running()).toEqual([A, B]);
    await hub.run(DRAIN_MS / 1000 + 5);
    expect(hub.running()).toEqual([A]);
  });

  it('may have switched and lost contact: the new version stays until it is back', async () => {
    await verifiedA();
    const { moveProductionTraffic } = await import('./production-edge.js');
    hub.restart({ moveTraffic: (id) => moveProductionTraffic(id, { timeoutMs: 60 }) });
    edge.dropsAfterLoad = true;
    hub.request(B);
    await hub.run(10);
    expect(hub.last()).toMatchObject({ ref: B, status: 'error' });
    const bPort = hub.instanceOf(hub.last().id).edgePort;
    expect(edge.upstream).toBe(`10.0.153.7:${bPort}`);
    await hub.run(300);
    expect(hub.running()).toEqual([A, B]);

    edge.dropsAfterLoad = false;
    edge.connected = true;
    await vi.waitFor(() => expect(edge.upstream).not.toBe(`10.0.153.7:${bPort}`));
    await hub.run(DRAIN_MS / 1000 + 15);
    expect(hub.running()).toEqual([A]);
  });

  it('that does not know what it runs: nothing is stopped or done until it does', async () => {
    await verifiedA();
    const { moveProductionTraffic } = await import('./production-edge.js');
    hub.restart({ moveTraffic: (id) => moveProductionTraffic(id, { timeoutMs: 60 }) });
    edge.unsure = true;
    hub.request(B);
    await hub.run(10);
    expect(hub.last()).toMatchObject({ ref: B, status: 'error' });
    expect(hub.last().error).toContain('The traffic could not be switched');
    // It goes on being in contact, which is no word about where visitors go.
    await hub.run(300);
    expect(hub.live()).toBe(A);
    expect(hub.running()).toEqual([A, B]);

    edge.unsure = false;
    await vi.waitFor(async () => {
      await hub.run(10);
      expect(hub.running()).toEqual([A]);
    });
    expect(edge.upstream).toBe('10.0.153.7:20001');
  });

  it('that does not know what it runs: a switch back goes on, and is never called done', async () => {
    await verifiedA();
    hub.request(B);
    await hub.run(20);
    expect(hub.live()).toBe(B);
    const { moveProductionTraffic } = await import('./production-edge.js');
    hub.restart({ moveTraffic: (id) => moveProductionTraffic(id, { timeoutMs: 20 }) });
    edge.unsure = true;
    hub.fate[B] = DOWN;
    await hub.run(100);
    const back = hub.last();
    expect(back).toMatchObject({ ref: A, status: 'running' });
    expect(hub.running()).toEqual([A, B]);

    // The deployment gives up and says so. The edge still gets the old version when it can.
    await hub.run(SWITCH_BACK_LIMIT_MS / 1000);
    expect(hub.last()).toMatchObject({ id: back.id, status: 'error' });
    expect(hub.last().error).toContain('The edge did not confirm it');
    expect(hub.live()).toBe(A);
    expect(hub.running()).toEqual([A, B]);
    edge.unsure = false;
    await vi.waitFor(() => expect(edge.upstream).toBe('10.0.153.7:20001'));
  });

  it('is asked again when there is no version to go back to', async () => {
    hub.restart({ moveTraffic: unconfirmed });
    hub.request(A);
    await hub.run(60);
    expect(hub.last().status).toBe('running');
    hub.restart();
    await hub.run(5);
    expect(hub.last().status).toBe('success');
  });
});

describe('a switch that another one took the place of', () => {
  const superseded = async () =>
    ({ ok: false, reason: 'superseded', message: 'Another switch took its place.' }) as const;
  const orgId = () => getActiveOrgId();

  it('ends the deploy without moving the visitors or stopping what they are on', async () => {
    await verifiedA();
    const a = hub.instanceOf(hub.last().id).id;
    const asked: string[] = [];
    const { moveProductionTraffic } = await import('./production-edge.js');
    hub.restart({
      moveTraffic: async (id) => {
        asked.push(id);
        if (id === a) return moveProductionTraffic(id);
        // Somebody sends them back to A while this one waits.
        const mine = moveProductionTraffic(id);
        await moveProductionTraffic(a);
        return mine;
      },
    });
    hub.request(B);
    await hub.run(10);
    const b = hub.last();
    expect(b).toMatchObject({ ref: B, status: 'error' });
    expect(b.error).toContain('Another switch of the app came in between');
    expect(hub.live()).toBe(A);
    expect(edge.upstream).toBe('10.0.153.7:20001');
    await vi.waitFor(async () => {
      await hub.run(10);
      expect(hub.running()).toEqual([A]);
    });
    expect(asked.filter((id) => id !== a)).toHaveLength(1);
  });

  it('deploys the version that runs again only when asked for the same commit', async () => {
    await verifiedA();
    const first = getCurrentInstanceId(orgId(), PROJECT);
    const count = hub.deployments().length;
    hub.request(A);
    await hub.run(20);
    expect(hub.deployments()).toHaveLength(count);
    requestProductionDeploy({
      ...{ project: hub.project, environment: hostedEnvironment(), commit: A },
      meta: { triggeredByEvent: 'plans', sameCommit: true },
    });
    await hub.run(100);
    expect(hub.deployments()).toHaveLength(count + 1);
    expect(hub.last()).toMatchObject({ ref: A, status: 'success' });
    expect(getCurrentInstanceId(orgId(), PROJECT)).not.toBe(first);
  });

  it('leaves a third version alone, and its own until the edge sends nobody there', async () => {
    await verifiedA();
    const a = hub.instanceOf(hub.last().id).id;
    const moves: string[] = [];
    hub.restart({
      moveTraffic: async (id) => {
        moves.push(id);
        // The edge has loaded B, and the Hub was told to send visitors elsewhere.
        const { moveProductionTraffic } = await import('./production-edge.js');
        await moveProductionTraffic(id);
        edge.connected = false;
        setCurrentInstanceId(orgId(), PROJECT, 'third');
        return superseded();
      },
    });
    hub.request(B);
    await hub.run(100);
    expect(hub.last()).toMatchObject({ ref: B, status: 'error' });
    expect(moves).toHaveLength(1);
    expect(getCurrentInstanceId(orgId(), PROJECT)).toBe('third');
    expect(hub.running()).toEqual([A, B]);
    expect(getInstance(a)!.stopRequestedAt).toBeNull();
    edge.connected = true;
    await vi.waitFor(async () => {
      await hub.run(10);
      expect(hub.running()).toEqual([A]);
    });
  });

  it('is asked again by the switch back while visitors are meant for the failed version', async () => {
    await verifiedA();
    hub.request(B);
    await hub.run(20);
    const { moveProductionTraffic } = await import('./production-edge.js');
    let left = 2;
    hub.restart({ moveTraffic: (id) => (left-- > 0 ? superseded() : moveProductionTraffic(id)) });
    hub.fate[B] = DOWN;
    await hub.run(40);
    expect(left).toBeLessThan(0);
    expect(hub.live()).toBe(A);
    expect(edge.upstream).toBe('10.0.153.7:20001');
  });
});

it('keeps the old version while the edge still sends visitors there, whatever a switch said', async () => {
  await verifiedA();
  edge.connected = false;
  // As a wrong success would be.
  hub.restart({
    moveTraffic: async (id) => {
      setCurrentInstanceId(getActiveOrgId(), PROJECT, id);
      return { ok: true };
    },
  });
  hub.request(B);
  await hub.run(400);
  expect(deploymentHealth(hub.last().id)?.state).toBe('verified');
  expect(edge.upstream).toBe('10.0.153.7:20001');
  expect(hub.running()).toEqual([A, B]);
  edge.connected = true;
  await vi.waitFor(async () => {
    await hub.run(5);
    expect(hub.running()).toEqual([B]);
  });
});

it('starts an app also while every address it could have is taken', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const key = { orgId: getActiveOrgId(), projectId: PROJECT };
  getOrgsDb().prepare('DELETE FROM production_addresses').run();
  const take = getOrgsDb().prepare("INSERT INTO production_addresses VALUES ('other', ?, ?, 1)");
  for (const label of addressLabels(key)) take.run(label, label);
  hub.startByHand(A);
  expect(hub.live()).toBe(A);
  expect(getAddressLabel(key)).toBeNull();
});

describe('who has to allow it', () => {
  beforeEach(async () => {
    await verifiedA();
    hub.project.autonomy = hub.option({ alwaysAskRemoved: [] });
  });

  it('a person, when the project always asks: nothing is built until then', async () => {
    hub.request(B);
    await hub.run(60);
    const b = hub.last();
    expect(b).toMatchObject({ ref: B, status: 'awaiting_approval' });
    expect(hub.running()).toEqual([A]);
    const asked = findPendingWaiting({ waiting: { type: DEPLOYMENT_WAITING_TYPE, ref: b.id } });
    expect(asked?.details).toContain(RELEASE_STEPS.traffic);
    expect(asked?.details).toContain('a merge to main');
    const approve = { deploymentId: b.id, approverUserId: hub.owner, approverRole: 'Admin' };
    await expect(approveDeployment(approve, hub.orchestrator())).rejects.toThrow(
      'an agent cannot approve it',
    );
    // A person allowed it, so a pause that came later does not hold it.
    hub.project.autonomy = { ...hub.project.autonomy!, paused: true };
    await approveDeployment({ ...approve, approvedBy: 'person' }, hub.orchestrator());
    await hub.run(10);
    expect(hub.live()).toBe(B);
  });

  it('nobody, for the switch back', async () => {
    await trigger(B);
    await hub.run(20);
    hub.fate[B] = DOWN;
    await hub.run(20);
    expect(hub.live()).toBe(A);
  });
});

describe('ending it by hand', () => {
  it('a cancelled deploy takes its version down and leaves the old one', async () => {
    await verifiedA();
    hub.fate[B] = { state: 'building', edgeHost: null };
    hub.request(B);
    await hub.run(10);
    cancelDeployment({ deploymentId: hub.last().id }, hub.orchestrator());
    await hub.run(10);
    expect(hub.last().status).toBe('cancelled');
    expect(hub.running()).toEqual([A]);
    expect(hub.live()).toBe(A);
  });

  it('stopping the app stops both versions, and nothing brings it back', async () => {
    await verifiedA();
    hub.request(B);
    await hub.run(20);
    hub.request(C);
    expect(stopProductionApp(PROJECT, () => {})).toBe(true);
    await hub.run(400);
    expect(hub.running()).toEqual([]);
    expect(hub.deployments().map((d) => d.ref)).toEqual([A, B]);
    expect(hub.project.autonomy!.paused).toBe(false);
    expect(getRelease(hub.last().id)!.finished).toBe(true);
    expect(stopProductionApp(PROJECT, () => {})).toBe(false);
  });

  it('a deleted project leaves no deploy behind for one with the same id', async () => {
    await verifiedA();
    hub.request(B);
    await hub.run(10);
    deleteProjectScopedRows(getStmts(), hub.project);
    hub.request(C);
    await hub.run(30);
    expect(hub.live()).toBe(C);
    expect(getRelease(hub.last().id)).toMatchObject({ fromRef: null });
  });
});

describe('a project created without the self-running option', () => {
  const ordinary = { id: PROJECT, name: 'Shop', agents: [] } as unknown as Project;
  beforeEach(() => {
    hub.project = ordinary;
  });

  it('cannot be deployed to the production hosts, and leaves no trace', async () => {
    expect(
      requestProductionDeploy({ project: ordinary, environment: hostedEnvironment(), commit: A }),
    ).toMatchObject({
      ok: false,
      reason: 'project_not_self_running',
    });
    await expect(trigger(A)).rejects.toThrow('only available in projects created with');
    await hub.run(30);
    expect(hub.deployments()).toEqual([]);
    expect(hub.running()).toEqual([]);
  });

  it('deploys its own steps as before, with no release and no health check', async () => {
    const spawned: string[] = [];
    const deployment = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'production',
        ref: A,
        worktreePath: '/nowhere',
        config: parseDeployConfig(
          'version: 1\nenvironments:\n  production:\n    runs-on: host\n    steps:\n      - name: ship\n        run: ./ship.sh\n',
        ),
      },
      {
        ...hub.orchestrator(),
        hostSpawnStep: (() => {
          spawned.push('ship');
          const listeners: Record<string, (code: number) => void> = {};
          setImmediate(() => listeners.close?.(0));
          return { on: (e: string, fn: never) => void (listeners[e] = fn), kill: () => true };
        }) as never,
      },
    );
    expect(deployment.status).toBe('success');
    expect(spawned).toEqual(['ship']);
    expect(getRelease(deployment.id)).toBeNull();
    expect(getHealthCheck(deployment.id)).toBeNull();
    expect(withDeploymentHealth(deployment)).toEqual(deployment);
    await expect(
      triggerDeployment(
        {
          projectId: PROJECT,
          environment: 'production',
          ref: A,
          worktreePath: '',
          config: { version: 1, environments: new Map(), preview: hub.config.preview },
        },
        hub.orchestrator(),
      ),
    ).rejects.toThrow('no environment "production"');
  });
});

it('a merge that a deploy trigger maps to it is queued instead of skipped', async () => {
  await verifiedA();
  const merged = (sha: string) =>
    maybeRunDeployTriggers(hub.project, 'merge', ['refs/heads/main'], {
      broadcast: () => {},
      config: {} as never,
      findProject: () => hub.project,
      findMatchingTriggers: () => [{ environment_name: 'production' }] as never,
      isEnvironmentDeployable: () => true,
      prepareCheckout: async () => ({ worktreePath: '/nonexistent/checkout', resolvedRef: sha }),
      loadConfig: async () => hub.config,
      log: () => {},
    });
  await merged(B);
  await hub.run(10);
  await merged(C);
  await merged(D);
  await hub.run(400);
  expect(hub.deployments().map((d) => d.ref)).toEqual([A, B, D]);
});

describe('a deploy trigger that names an environment Agent Hub hosts', () => {
  const both = parseDeployConfig(
    'version: 1\nenvironments:\n  production:\n    hosting: hub\n  staging:\n    hosting: hub\npreview: { compose: compose.yml, service: web, port: 80, health: /up }\n',
  );
  const inferred = parseDeployConfig(
    'version: 1\nenvironments:\n  staging:\n    hosting: hub\npreview: { compose: compose.yml, service: web, port: 80, health: /up }\n',
  );
  const merged = async (config: DeployConfig, ...environments: string[]) => {
    const logged: string[] = [];
    await maybeRunDeployTriggers(hub.project, 'merge', ['refs/heads/main'], {
      ...{ broadcast: () => {}, config: {} as never, findProject: () => hub.project },
      findMatchingTriggers: () => environments.map((e) => ({ environment_name: e })) as never,
      ensureMergeTrigger: async () => {},
      prepareCheckout: async () => ({ worktreePath: '/nonexistent/checkout', resolvedRef: B }),
      loadConfig: async () => config,
      log: (line) => logged.push(line),
    });
    return logged.join('\n');
  };

  it.each([
    ['production is hosted too', both],
    ['production is only inferred from the preview block', inferred],
  ])('is refused for staging while %s, and production stays as it is', async (_what, config) => {
    await verifiedA();
    const log = await merged(config, 'staging');
    expect(log).toContain('env "staging"');
    expect(log).toContain('not deployed');
    expect(log).toContain('Agent Hub hosts one environment per project');
    expect(getQueuedDeploy(PROJECT)).toBeNull();
    await hub.run(30);
    expect(hub.deployments().map((d) => d.ref)).toEqual([A]);
  });

  it('does not take the place of a commit that waits for production', async () => {
    hub.request(C);
    await merged(both, 'staging');
    expect(getQueuedDeploy(PROJECT)).toMatchObject({ commitSha: C });
  });

  it('is queued for production when both are named', async () => {
    await merged(both, 'staging', 'production');
    expect(getQueuedDeploy(PROJECT)).toMatchObject({ commitSha: B });
  });

  it('is not asked for an undeclared staging because there is a preview block', async () => {
    await merged(hostedConfig(), 'staging');
    expect(getQueuedDeploy(PROJECT)).toBeNull();
  });

  it('queues nothing while automatic work is paused, also when the pause comes last', async () => {
    hub.project.autonomy = hub.option({ paused: true });
    await merged(both, 'production');
    expect(getQueuedDeploy(PROJECT)).toBeNull();
    expect(
      requestProductionDeploy({
        ...{ project: hub.project, environment: hostedEnvironment(), commit: B },
      }),
    ).toMatchObject({ ok: false, reason: 'project_paused' });
  });

  it.each(['manual', 'schedule', 'release_gate'] as const)(
    'is refused for staging on the %s path too',
    async (how) => {
      await expect(
        trigger(B, { environment: 'staging', config: both, trigger: how, startedByPerson: false }),
      ).rejects.toThrow('Agent Hub hosts one environment per project');
      expect(hub.deployments()).toEqual([]);
      expect(getQueuedDeploy(PROJECT)).toBeNull();
    },
  );

  it.each(['schedule', 'release_gate'] as const)(
    'waits for a person on the %s path while the project asks, and is refused while paused',
    async (how) => {
      hub.project.autonomy = hub.option({ paused: true });
      const start = () => trigger(B, { trigger: how, startedByPerson: false });
      await expect(start()).rejects.toThrow('project_paused');
      hub.project.autonomy = hub.option({ alwaysAskRemoved: [] });
      expect(await start()).toMatchObject({ status: 'awaiting_approval' });
    },
  );
});

describe('a merge to the default branch, with nothing configured', () => {
  const merged = (sha: string, branch = 'main') =>
    maybeRunDeployTriggers(hub.project, 'merge', [`refs/heads/${branch}`], {
      ...{ broadcast: () => {}, config: {} as never, findProject: () => hub.project },
      // Its repository is not a real one here; `production-merge-trigger.test.ts` has that.
      ensureMergeTrigger: async (project) => ensureMergeTriggerFor(project, 'main'),
      prepareCheckout: async () => ({ worktreePath: '/nonexistent/checkout', resolvedRef: sha }),
      loadConfig: async () => hub.config,
      log: () => {},
    });

  it.each([
    ['declares the environment', hostedConfig()],
    [
      'names no environment at all',
      parseDeployConfig(
        'version: 1\npreview: { compose: compose.yml, service: web, port: 80, health: /up }\n',
      ),
    ],
  ])('deploys and goes live when deploy.yaml %s', async (_name, config) => {
    hub.config = config;
    await merged(A);
    await hub.run(10);
    expect(hub.last()).toMatchObject({ ref: A, trigger: 'push', triggered_by: hub.owner });
    expect(hub.live()).toBe(A);
    await merged(B, 'feature');
    await hub.run(10);
    expect(hub.deployments()).toHaveLength(1);
  });

  it('starts a deploy that waits for a person while the project asks for production deploys', async () => {
    hub.project.autonomy = hub.option({ alwaysAskRemoved: [] });
    await merged(A);
    await hub.run(60);
    expect(hub.last()).toMatchObject({ ref: A, status: 'awaiting_approval' });
    expect(hub.running()).toEqual([]);
    expect(
      findPendingWaiting({ waiting: { type: DEPLOYMENT_WAITING_TYPE, ref: hub.last().id } }),
    ).toBeTruthy();
  });
});

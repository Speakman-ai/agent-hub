/** Placement, limits and machines of the production pool. AWS is a fake group. */
import '../test/setup.js';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import config from '../config.js';
import { closeInfraDb, initInfraDb } from '../infra/infra-db.js';
import { replaceProductionCosts } from '../infra/production-cost-store.js';
import { currentProductionCost, productionCostDays } from '../production-costs.js';
import { listProductionPlacements } from './production-placements.js';
import { createMembership } from '../memberships-store.js';
import { handleBroadcastForNotifications } from '../notification-fanout.js';
import { listNotifications } from '../notifications-store.js';
import { getActiveOrgId, getOrgsDb, initOrgsDb, setOrgsDbPathForTests } from '../orgs.js';
import type { Role } from '../roles.js';
import { autonomy } from '../test/autonomy.js';
import type { Project } from '../types.js';
import {
  getProductionSlot,
  listProductionHosts,
  listProductionReservations,
  onProductionPoolChange,
  releaseProductionSlot,
  reserveProductionSlot,
} from './production-host-pool.js';
import {
  AGENT_SILENCE_LIMIT_MS,
  EMPTY_HOST_KEEP_MS,
  HOST_START_LIMIT_MS,
  awsProductionPoolCloud,
  createProductionHostScaler,
  type ProductionPoolCloud,
} from './production-host-scaler.js';

const HOUR = 3_600_000;
let dir: string;
let clock: number;

/** Room for two small apps or one medium. */
const HOST = { CPUS: '1', MEMORY_MIB: '2048', DISK_GIB: '20' };

/** An Auto Scaling group that starts and replaces machines on `settle`. */
class FakeGroup implements ProductionPoolCloud {
  desired = 0;
  most = 0;
  ids: string[] = [];
  calls: string[] = [];
  private next = 1;
  async describe() {
    this.calls.push('describe');
    return { desired: this.desired, instanceIds: [...this.ids] };
  }
  async setDesired(count: number) {
    this.calls.push(`desired ${count}`);
    this.desired = count;
    this.most = Math.max(this.most, count);
  }
  async terminate(id: string) {
    this.calls.push(`terminate ${id}`);
    this.ids = this.ids.filter((i) => i !== id);
    this.desired--;
  }
  settle() {
    while (this.ids.length < this.desired) {
      this.ids.push(`i-${String(this.next++).padStart(17, '0')}`);
    }
  }
}
let group: FakeGroup;
let scaler: ReturnType<typeof createProductionHostScaler>;

const project = (id: string, over: Partial<Project> = {}) =>
  ({ id, name: id, autonomy: autonomy(), ...over }) as Project;

const reserve = (id: string, size: 'small' | 'medium' | 'large' = 'small', slot?: string) =>
  reserveProductionSlot({ project: project(id), size, now: clock, ...(slot ? { slot } : {}) });

const SMALL_HOST = { cpus: 0.5, memoryMib: 1024, diskGib: 10 };

function agentRegisters(instanceId: string, capacity = { cpus: 1, memoryMib: 2048, diskGib: 20 }) {
  getOrgsDb()
    .prepare(
      `INSERT INTO runner_agents (id, org_scope, state, runner_class, host_capacity, registered_at, last_seen_at)
       VALUES (?, 'shared', 'idle', ?, ?, ?, ?)`,
    )
    .run(`agent-${instanceId}`, `production-${instanceId}`, JSON.stringify(capacity), clock, clock);
}

/** The agents of all machines are heard from now. */
const agentsPoll = () =>
  getOrgsDb().prepare('UPDATE runner_agents SET last_seen_at = ?').run(clock);

/** Let the group start its machines, their agents register, and the Hub notice. */
async function up(capacity?: typeof SMALL_HOST) {
  await scaler.sync();
  const before = new Set(group.ids);
  group.settle();
  for (const id of group.ids) if (!before.has(id)) agentRegisters(id, capacity);
  await scaler.sync();
}

function user(id: string, role: Role) {
  getOrgsDb()
    .prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)')
    .run(id, id, 'x');
  createMembership(id, getActiveOrgId(), role);
}
const inbox = (id: string) => listNotifications(id).items.map((n) => n.title);

const setting = (
  key: 'productionPoolEnabled' | 'productionPoolMaxHosts' | 'productionCostProjectId',
  value: unknown,
) => Object.defineProperty(config, key, { value, writable: true, configurable: true });

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'pool-'));
  setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
  initOrgsDb();
  clock = Date.UTC(2026, 11, 1);
  vi.stubEnv('AGENT_HUB_PRODUCTION_POOL_ASG', 'hub-production-pool');
  vi.stubEnv('AGENT_HUB_PRODUCTION_POOL_REGION', 'us-east-2');
  vi.stubEnv('AGENT_HUB_PRODUCTION_POOL_MAX_HOSTS', '2');
  for (const [k, v] of Object.entries(HOST)) vi.stubEnv(`AGENT_HUB_PRODUCTION_POOL_HOST_${k}`, v);
  setting('productionPoolEnabled', true);
  setting('productionPoolMaxHosts', null);
  group = new FakeGroup();
  restartHub();
});

function restartHub() {
  scaler = createProductionHostScaler({
    notify: (event) => handleBroadcastForNotifications(event),
    cloud: () => group,
    now: () => clock,
    log: () => {},
  });
}

afterEach(() => {
  onProductionPoolChange(() => {});
  setting('productionPoolEnabled', false);
  setting('productionPoolMaxHosts', null);
  vi.unstubAllEnvs();
  setOrgsDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

describe('who gets a place', () => {
  it('is off by default, and then reserves nothing and calls nobody', async () => {
    vi.resetModules();
    const { default: fresh } = await import('../config.js');
    expect(fresh.productionPoolEnabled).toBe(false);

    setting('productionPoolEnabled', false);
    expect(reserve('a')).toMatchObject({ ok: false, reason: 'production_pool_off' });
    await scaler.sync();
    expect(group.calls).toEqual([]);
    expect(listProductionHosts()).toEqual([]);
  });

  it('refuses a project created without the option, and serves one with it turned off', () => {
    const plain = project('plain');
    delete plain.autonomy;
    expect(reserveProductionSlot({ project: plain })).toMatchObject({
      reason: 'project_not_self_running',
    });
    const off = project('off', { autonomy: autonomy({ enabled: false }) });
    expect(reserveProductionSlot({ project: off }).ok).toBe(true);
  });

  it('says so when Terraform has not created the pool', async () => {
    vi.stubEnv('AGENT_HUB_PRODUCTION_POOL_ASG', '');
    expect(reserve('a')).toMatchObject({ reason: 'production_pool_not_set_up' });
    await scaler.sync();
    expect(group.calls).toEqual([]);
  });

  it('a second Hub neither places apps nor touches the machines', async () => {
    reserve('a');
    vi.stubEnv('AGENT_HUB_PREVIEW', '1');
    expect(reserve('b')).toMatchObject({ reason: 'production_pool_not_on_this_hub' });
    await scaler.sync();
    expect(group.calls).toEqual([]);
    expect(() => awsProductionPoolCloud('asg', 'us-east-2')).toThrow(/live Hub/);
  });
});

describe('placement and the host limit', () => {
  it('fills a host before starting another, and returns the same place when asked again', async () => {
    const a = reserve('a');
    const b = reserve('b');
    const c = reserve('c');
    if (!a.ok || !b.ok || !c.ok) throw new Error('refused');
    expect(b.host.id).toBe(a.host.id);
    expect(c.host.id).not.toBe(a.host.id);
    const again = reserve('a');
    expect(again.ok && again.reservation.id).toBe(a.reservation.id);
    await up();
    expect(group.ids).toHaveLength(2);
    expect(getProductionSlot({ projectId: 'a' })?.host).toMatchObject({
      state: 'ready',
      runnerClass: `production-${group.ids[0]}`,
      used: { cpus: 1, memoryMib: 2048, diskGib: 20 },
    });
  });

  it('refuses at the limit and never asks for a host beyond it, however often it is asked', async () => {
    onProductionPoolChange(() => void scaler.sync());
    const results = await Promise.all(
      Array.from({ length: 9 }, async (_, i) => {
        await Promise.resolve();
        return reserve(`p${i}`, 'medium');
      }),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(2);
    expect(new Set(results.flatMap((r) => (r.ok ? [] : [r.reason])))).toEqual(
      new Set(['production_pool_full']),
    );
    await up();
    await up();
    expect(listProductionHosts()).toHaveLength(2);
    expect(group.most).toBe(2);
    expect(group.ids).toHaveLength(2);
  });

  it("goes by the owner's lower number, and not by a higher one", () => {
    setting('productionPoolMaxHosts', 1);
    expect(reserve('a', 'medium').ok).toBe(true);
    expect(reserve('b', 'medium').ok).toBe(false);
    setting('productionPoolMaxHosts', 40);
    expect(reserve('b', 'medium').ok).toBe(true);
    expect(reserve('c', 'medium').ok).toBe(false);
  });

  it('starts no host for an app that fits on none', () => {
    expect(reserve('a', 'large')).toMatchObject({ reason: 'production_size_does_not_fit_a_host' });
    expect(listProductionHosts()).toEqual([]);
  });

  it('keeps the size of a place, and lets a copy run beside it', () => {
    reserve('a');
    expect(reserve('a', 'medium')).toMatchObject({ reason: 'production_slot_has_another_size' });
    expect(reserve('a', 'medium', 'next').ok).toBe(true);
    expect(releaseProductionSlot({ projectId: 'a' })).toBe(true);
    expect(getProductionSlot({ projectId: 'a' })).toBeNull();
    expect(getProductionSlot({ projectId: 'a', slot: 'next' })).not.toBeNull();
  });

  it('keeps the same project id of two organizations apart', () => {
    reserveProductionSlot({ project: project('a'), orgId: 'one' });
    expect(getProductionSlot({ projectId: 'a', orgId: 'two' })).toBeNull();
    expect(releaseProductionSlot({ projectId: 'a', orgId: 'two' })).toBe(false);
  });
});

describe('machines', () => {
  it('ends a host only once it has been empty for a while', async () => {
    reserve('a');
    reserve('b');
    reserve('c');
    await up();
    const [first, second] = group.ids;
    releaseProductionSlot({ projectId: 'c' }, clock);
    clock += EMPTY_HOST_KEEP_MS - 1;
    await scaler.sync();
    expect(group.ids).toEqual([first, second]);
    clock += 1;
    await scaler.sync();
    expect(group.ids).toEqual([first]);
    expect(group.desired).toBe(1);
    expect(getProductionSlot({ projectId: 'a' })?.host?.instanceId).toBe(first);
    clock += 100 * HOUR;
    await scaler.sync();
    expect(group.ids).toEqual([first]);
  });

  it('turned off, still ends empty hosts, keeps the others and starts none', async () => {
    reserve('a', 'medium');
    reserve('b', 'medium');
    await up();
    setting('productionPoolEnabled', false);
    releaseProductionSlot({ projectId: 'b' }, clock);
    clock += EMPTY_HOST_KEEP_MS;
    agentsPoll();
    group.calls = [];
    await scaler.sync();
    expect(group.calls).toEqual(['describe', expect.stringMatching(/^terminate/)]);
    expect(getProductionSlot({ projectId: 'a' })?.host?.state).toBe('ready');
  });

  it('moves the apps of a lost host to one with room; the rest wait for its replacement', async () => {
    reserve('a');
    reserve('b');
    reserve('c');
    await up();
    const [lost, other] = group.ids;
    group.ids = [other];
    await scaler.sync();
    expect(getProductionSlot({ projectId: 'a' })?.host).toMatchObject({
      instanceId: other,
      state: 'ready',
    });
    expect(getProductionSlot({ projectId: 'b' })?.host).toMatchObject({
      instanceId: null,
      runnerClass: null,
      state: 'starting',
    });
    await up();
    const back = getProductionSlot({ projectId: 'b' })!.host!;
    expect(back.state).toBe('ready');
    expect([lost, other, null]).not.toContain(back.instanceId);
    expect(group.most).toBe(2);
  });

  it('leaves the machine hours and the rate of earlier days as they were when apps move together', async () => {
    reserve('a');
    reserve('b');
    reserve('c');
    releaseProductionSlot({ projectId: 'b' }, clock);
    await up();
    const start = clock;
    const day = (n: number) => new Date(start + n * 24 * HOUR).toISOString().slice(0, 10);
    initInfraDb(dir);
    setting('productionCostProjectId', 'aws');
    try {
      clock += 7 * 24 * HOUR;
      agentsPoll();
      // Two machines at $0.50 an hour.
      replaceProductionCosts(
        'aws',
        { startDay: day(0), endDay: day(4) },
        [0, 1, 2, 3].map((n) => ({
          ...{ day: day(n), part: 'hosting' as const, amountUsd: 24 },
          awsStatus: 'final' as const,
        })),
        clock,
      );
      const owner = (projectId: string) => ({ orgId: getActiveOrgId(), projectId, since: 0 });
      const read = () => ({
        rate: currentProductionCost(owner('a'), clock).hosting,
        past: productionCostDays(owner('a'), start, start + 7 * 24 * HOUR, clock),
      });
      const before = read();
      expect(before.rate).toMatchObject({ usdPerHour: 0.5, rateBasis: 'recent_aws_rate' });
      expect(before.rate.usdPerDay).toBeCloseTo(12, 6);

      group.ids = [group.ids[1]!];
      await scaler.sync();
      const hosts = ['a', 'c'].map((id) => getProductionSlot({ projectId: id })!.host!.id);
      expect(new Set(hosts).size).toBe(1);
      clock += HOUR;
      const after = read();
      expect(after.past).toEqual(before.past);
      expect(after.rate.usdPerHour).toBe(0.5);
      // Both on one machine now, so each pays half of one.
      expect(after.rate.usdPerDay).toBeCloseTo(6, 6);

      releaseProductionSlot({ projectId: 'a' }, clock);
      const machineHours = listProductionPlacements(start, clock, clock)
        .map((p) => (p.to - p.from) / HOUR)
        .sort((x, y) => x - y);
      expect(machineHours).toEqual([1, 168, 169]);
      // A restart fills in only what was never recorded.
      setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
      initOrgsDb();
      expect(listProductionPlacements(start, clock, clock)).toHaveLength(3);
    } finally {
      setting('productionCostProjectId', null);
      closeInfraDb();
    }
  });

  it('is not ready until the agent on it has registered', async () => {
    reserve('a');
    await scaler.sync();
    group.settle();
    await scaler.sync();
    expect(getProductionSlot({ projectId: 'a' })?.host).toMatchObject({
      instanceId: group.ids[0],
      state: 'starting',
    });
  });

  it('takes a host whose agent went silent out of placement while its machine runs', async () => {
    user('owner', 'Owner');
    reserve('a');
    await up();
    const [machine] = group.ids;
    clock += AGENT_SILENCE_LIMIT_MS;
    await scaler.sync();
    expect(group.ids).toEqual([machine]);
    expect(getProductionSlot({ projectId: 'a' })?.host).toMatchObject({
      instanceId: machine,
      state: 'unreachable',
    });
    const b = reserve('b');
    expect(b.ok && b.host.instanceId).toBeNull();
    await scaler.sync();
    expect(inbox('owner')).toEqual(['A production host stopped answering']);

    agentsPoll();
    await scaler.sync();
    expect(getProductionSlot({ projectId: 'a' })?.host?.state).toBe('ready');
  });

  it('does not move apps to a host whose agent went silent at the same time', async () => {
    vi.stubEnv('AGENT_HUB_PRODUCTION_POOL_MAX_HOSTS', '3');
    reserve('a');
    reserve('a2');
    reserve('b');
    reserve('c', 'medium');
    await up();
    const [, silent, healthy] = group.ids;
    releaseProductionSlot({ projectId: 'c' }, clock);
    clock += AGENT_SILENCE_LIMIT_MS;
    getOrgsDb()
      .prepare('UPDATE runner_agents SET last_seen_at = ? WHERE runner_class = ?')
      .run(clock, `production-${healthy}`);
    group.ids = [silent, healthy];
    await scaler.sync();
    expect(getProductionSlot({ projectId: 'a' })?.host?.instanceId).toBe(healthy);
    expect(getProductionSlot({ projectId: 'b' })?.host?.state).toBe('unreachable');
  });

  describe('replaced by a smaller one', () => {
    const smaller = () => {
      for (const [k, v] of Object.entries({ CPUS: '0.5', MEMORY_MIB: '1024', DISK_GIB: '10' })) {
        vi.stubEnv(`AGENT_HUB_PRODUCTION_POOL_HOST_${k}`, v);
      }
    };
    const overbooked = () =>
      listProductionHosts().filter(
        (h) => h.used.cpus > h.capacity.cpus || h.used.memoryMib > h.capacity.memoryMib,
      );

    it('keeps the apps that fit and gives the rest another host', async () => {
      reserve('a');
      reserve('b');
      await up();
      smaller();
      group.ids = [];
      await up(SMALL_HOST);
      await up(SMALL_HOST);
      const a = getProductionSlot({ projectId: 'a' })!.host!;
      const b = getProductionSlot({ projectId: 'b' })!.host!;
      expect([a.state, b.state]).toEqual(['ready', 'ready']);
      expect(a.id).not.toBe(b.id);
      expect(a.capacity).toEqual(SMALL_HOST);
      expect(overbooked()).toEqual([]);
    });

    it('goes by what the machine says when the Hub has not got the new settings yet', async () => {
      setting('productionPoolMaxHosts', 1);
      user('owner', 'Owner');
      reserve('a');
      reserve('b');
      await up();
      group.ids = [];
      await up(SMALL_HOST);
      expect(overbooked()).toEqual([]);
      expect(getProductionSlot({ projectId: 'a' })?.host?.state).toBe('ready');
      expect(getProductionSlot({ projectId: 'b' })).toMatchObject({ host: null });
      expect(reserve('b')).toMatchObject({ reason: 'production_pool_full' });
      await scaler.sync();
      expect(inbox('owner')).toContain('Apps have no production host');

      releaseProductionSlot({ projectId: 'a' }, clock);
      await scaler.sync();
      expect(getProductionSlot({ projectId: 'b' })?.host?.state).toBe('ready');
    });
  });

  it('does not take the silence of its own downtime for theirs', async () => {
    reserve('a');
    await up();
    clock += 10 * HOUR;
    restartHub();
    await scaler.sync();
    expect(getProductionSlot({ projectId: 'a' })?.host?.state).toBe('ready');
    clock += AGENT_SILENCE_LIMIT_MS;
    await scaler.sync();
    expect(getProductionSlot({ projectId: 'a' })?.host?.state).toBe('unreachable');
  });

  it('gives no more apps to a machine that never passed its check', async () => {
    reserve('a');
    await scaler.sync();
    group.settle();
    await scaler.sync();
    clock += HOST_START_LIMIT_MS;
    await scaler.sync();
    const b = reserve('b');
    expect(b.ok && b.host.id).not.toBe(getProductionSlot({ projectId: 'a' })?.host?.id);
  });

  it('ends a machine that comes after its app left and the pool was turned off', async () => {
    reserve('a');
    await scaler.sync();
    expect(group.desired).toBe(1);
    releaseProductionSlot({ projectId: 'a' }, clock);
    setting('productionPoolEnabled', false);
    clock += HOUR;
    await scaler.sync();
    await scaler.sync();

    group.settle();
    expect(group.ids).toHaveLength(1);
    await scaler.sync();
    expect(group.ids).toEqual([]);
    expect(group.desired).toBe(0);
    group.calls = [];
    await scaler.sync();
    await scaler.sync();
    expect(group.calls.filter((c) => c !== 'describe')).toEqual([]);
    expect(listProductionHosts()).toEqual([]);
  });

  it('also ends the replacement of an empty host that died while the pool is off', async () => {
    reserve('a');
    await up();
    releaseProductionSlot({ projectId: 'a' }, clock);
    setting('productionPoolEnabled', false);
    group.ids = [];
    clock += EMPTY_HOST_KEEP_MS;
    await scaler.sync();
    group.settle();
    await scaler.sync();
    expect(group.ids).toEqual([]);
    expect(group.desired).toBe(0);
  });

  it('forgets a host that was never asked of AWS once its app has left', async () => {
    reserve('a');
    releaseProductionSlot({ projectId: 'a' }, clock);
    await scaler.sync();
    expect(group.calls).toEqual(['describe']);
    expect(listProductionHosts()).toEqual([]);
  });

  it('changes nothing when AWS cannot be asked', async () => {
    reserve('a');
    await up();
    group.describe = () => Promise.reject(new Error('throttled'));
    await scaler.sync();
    expect(getProductionSlot({ projectId: 'a' })?.host?.state).toBe('ready');
  });
});

describe('what the owner is told', () => {
  beforeEach(() => {
    user('owner', 'Owner');
    user('admin', 'Admin');
  });

  it('once that the pool is full, and again only after there was room', async () => {
    reserve('a', 'medium');
    reserve('b', 'medium');
    for (let i = 0; i < 3; i++) {
      reserve('c', 'medium');
      clock += 60_000;
      await scaler.sync();
    }
    expect(inbox('owner')).toEqual(['Production hosts are full']);
    expect(inbox('admin')).toEqual([]);

    releaseProductionSlot({ projectId: 'a' }, clock);
    reserve('c', 'medium');
    reserve('a', 'medium');
    await scaler.sync();
    expect(inbox('owner')).toHaveLength(2);
  });

  it('once that a host did not start, also when AWS refuses to start it', async () => {
    reserve('a');
    group.setDesired = () => Promise.reject(new Error('VcpuLimitExceeded'));
    await scaler.sync();
    clock += HOST_START_LIMIT_MS;
    for (let i = 0; i < 3; i++) await scaler.sync();
    expect(inbox('owner')).toEqual(['A production host did not start']);
    expect(listNotifications('owner').items[0].body).toContain('VcpuLimitExceeded');
  });
});

describe('listProductionReservations', () => {
  it('gives the reserved size and the hours inside the period', () => {
    const start = clock;
    reserve('a');
    clock += 10 * HOUR;
    releaseProductionSlot({ projectId: 'a' }, clock);
    reserve('b', 'medium');
    const hours = (from: number, to: number, now: number) =>
      listProductionReservations(from, to, now).map((r) => [r.projectId, r.cpus, r.hours]);
    expect(hours(start, start + 24 * HOUR, start + 100 * HOUR)).toEqual([
      ['a', 0.5, 10],
      ['b', 1, 14],
    ]);
    expect(hours(start + 8 * HOUR, start + 24 * HOUR, start + 12 * HOUR)).toEqual([
      ['a', 0.5, 2],
      ['b', 1, 2],
    ]);
    expect(hours(start + 50 * HOUR, start + 60 * HOUR, start + 12 * HOUR)).toEqual([]);
  });
});

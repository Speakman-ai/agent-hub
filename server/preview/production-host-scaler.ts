/**
 * Makes the machines of the production pool match its host rows, once a minute and
 * when a reservation needs a new one.
 *
 * One pass at a time. Asking AWS for a host means setting the Auto Scaling group's
 * desired count to the number of rows, so asking twice starts nothing twice, and
 * rows are only added under the maximum (`reserveProductionSlot`). The group's own
 * maximum, set by Terraform, is a second stop.
 *
 * A machine that disappears is replaced by the group. Its apps move to other hosts
 * with room, or wait for the replacement.
 *
 * A machine that runs while its agent is silent gets no new apps. Its apps keep their
 * place: they may well be running, and only the agent gone.
 *
 * With the pool turned off this only ends hosts that hold no app, and with no host
 * on record it makes no call at all. A host AWS still owes stays on record.
 */
import {
  AutoScalingClient,
  DescribeAutoScalingGroupsCommand,
  SetDesiredCapacityCommand,
  TerminateInstanceInAutoScalingGroupCommand,
} from '@aws-sdk/client-auto-scaling';
import { listMembersForOrg } from '../memberships-store.js';
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import { assertLiveHub, secondaryHubReason } from '../second-hub.js';
import { productionHostRunnerClass } from '../finalize/runner-images.js';
import { PRODUCTION_POOL_EVENT } from './production-pool-event.js';
import {
  POOL_FULL_NOTICE,
  clearPoolNotice,
  hostNotReadyNotice,
  insertProductionHost,
  listProductionHosts,
  markEmptyHosts,
  moveReservations,
  placeWaitingApps,
  raisePoolNotice,
  setHostCapacity,
  type ProductionHost,
} from './production-host-pool.js';
import { parseProductionResources } from './production-app-size.js';
import { productionPoolSettings } from './production-pool-settings.js';

export const PRODUCTION_POOL_CRON = '* * * * *';
/** A host stays this long after its last app, so a redeploy finds it. */
export const EMPTY_HOST_KEEP_MS = 15 * 60_000;
/** Booting, formatting, pulling the image and the host check take a few minutes. */
export const HOST_START_LIMIT_MS = 20 * 60_000;

/** An idle agent is heard from every 25 seconds. Long enough for it to restart. */
export const AGENT_SILENCE_LIMIT_MS = 5 * 60_000;

export interface ProductionPoolCloud {
  /** Machines that exist and are not being ended. Throws when that is not known. */
  describe(): Promise<{ desired: number; instanceIds: string[] }>;
  setDesired(count: number): Promise<void>;
  /** End one machine and lower the desired count with it. */
  terminate(instanceId: string): Promise<void>;
}

export function awsProductionPoolCloud(asg: string, region: string): ProductionPoolCloud {
  assertLiveHub('The production host pool');
  const client = new AutoScalingClient({ region });
  return {
    async describe() {
      const res = await client.send(
        new DescribeAutoScalingGroupsCommand({ AutoScalingGroupNames: [asg] }),
      );
      const group = res.AutoScalingGroups?.[0];
      if (!group) throw new Error(`Auto Scaling group ${asg} does not exist`);
      return {
        desired: group.DesiredCapacity ?? 0,
        instanceIds: (group.Instances ?? [])
          .filter((i) => !/^(Terminat|Detach)/.test(i.LifecycleState ?? ''))
          .flatMap((i) => (i.InstanceId ? [i.InstanceId] : [])),
      };
    },
    async setDesired(count) {
      await client.send(
        new SetDesiredCapacityCommand({ AutoScalingGroupName: asg, DesiredCapacity: count }),
      );
    },
    async terminate(instanceId) {
      await client.send(
        new TerminateInstanceInAutoScalingGroupCommand({
          InstanceId: instanceId,
          ShouldDecrementDesiredCapacity: true,
        }),
      );
    },
  };
}

export interface ProductionHostScalerDeps {
  /** The notification fan-out. Resolves to the users who need no other try. */
  notify: (event: Record<string, unknown>) => Promise<{ settled: string[] }>;
  cloud?: (asg: string, region: string) => ProductionPoolCloud;
  now?: () => number;
  log?: (msg: string) => void;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function createProductionHostScaler(deps: ProductionHostScalerDeps): {
  sync: () => Promise<void>;
} {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.log(`[production-pool] ${m}`));
  const startedAt = now();
  const makeCloud = deps.cloud ?? awsProductionPoolCloud;
  let cloud: { key: string; api: ProductionPoolCloud } | null = null;
  let lastError: string | null = null;

  /** Match host rows with the machines there are, and with those AWS still owes. */
  function reconcile(
    desired: number,
    instanceIds: string[],
    capacity: ProductionHost['capacity'],
  ): void {
    const db = getOrgsDb();
    const at = now();
    db.transaction(() => {
      const alive = new Set(instanceIds);
      const lost: string[] = [];
      for (const host of listProductionHosts()) {
        if (!host.instanceId || alive.has(host.instanceId)) continue;
        log(`host ${host.instanceId} is gone`);
        db.prepare(
          `UPDATE production_pool_hosts
              SET instance_id = NULL, state = 'starting', starting_since = ?,
                  cpus = ?, memory_mib = ?, disk_gib = ? WHERE id = ?`,
          // What a new machine should offer. Its agent says what it really does.
        ).run(at, capacity.cpus, capacity.memoryMib, capacity.diskGib, host.id);
        clearPoolNotice(hostNotReadyNotice(host.id));
        lost.push(host.id);
      }
      for (const id of lost) moveReservations(id, at);
      markEmptyHosts(at);

      const known = new Set(listProductionHosts().map((h) => h.instanceId));
      for (const instanceId of instanceIds) {
        if (known.has(instanceId)) continue;
        const waiting = listProductionHosts().filter((h) => !h.instanceId);
        // Hosts with apps on them first.
        const row = waiting.find((h) => h.emptySince === null) ?? waiting[0];
        if (row) {
          db.prepare(
            'UPDATE production_pool_hosts SET instance_id = ?, starting_since = ? WHERE id = ?',
          ).run(instanceId, at, row.id);
        } else {
          insertProductionHost(capacity, instanceId, at);
        }
      }

      // A host whose app left before its machine came. While the group still counts
      // the machine it can appear at any time, so the row stays to receive and end it.
      const unbound = listProductionHosts().filter((h) => !h.instanceId);
      const empty = unbound.filter((h) => h.emptySince !== null);
      const owed = desired - instanceIds.length - (unbound.length - empty.length);
      for (const host of empty.slice(Math.max(0, owed))) {
        db.prepare('DELETE FROM production_pool_hosts WHERE id = ?').run(host.id);
        clearPoolNotice(hostNotReadyNotice(host.id));
      }
    }).immediate();
  }

  /**
   * A host is ready while its agent polls the Hub. The agent starts only after the
   * host's own check at each boot, so one that fails it goes silent.
   */
  function checkAgents(): void {
    const db = getOrgsDb();
    const at = now();
    const setState = (host: ProductionHost, state: ProductionHost['state']) =>
      db.prepare('UPDATE production_pool_hosts SET state = ? WHERE id = ?').run(state, host.id);
    for (const host of listProductionHosts()) {
      if (host.state === 'removing') continue;
      const agent = host.instanceId
        ? (db
            .prepare(
              `SELECT last_seen_at AS lastSeen, host_capacity AS capacity FROM runner_agents
                WHERE runner_class = ? ORDER BY last_seen_at DESC, registered_at DESC LIMIT 1`,
            )
            .get(productionHostRunnerClass(host.instanceId)) as
            | { lastSeen: number; capacity: string | null }
            | undefined)
        : undefined;
      const lastSeen = agent?.lastSeen ?? null;
      const capacity = parseProductionResources(agent?.capacity);
      if (capacity && lastSeen !== null && at - lastSeen < AGENT_SILENCE_LIMIT_MS) {
        setHostCapacity(host, capacity, at);
        if (host.state !== 'ready') {
          setState(host, 'ready');
          log(`host ${host.instanceId} is ready`);
        }
        clearPoolNotice(hostNotReadyNotice(host.id));
        continue;
      }
      const title =
        host.state === 'ready'
          ? // Nobody could reach a Hub that was down, so silence counts from its start.
            at - Math.max(lastSeen ?? 0, startedAt) >= AGENT_SILENCE_LIMIT_MS &&
            'A production host stopped answering'
          : host.state === 'starting' &&
            at - host.startingSince >= HOST_START_LIMIT_MS &&
            'A production host did not start';
      if (!title) continue;
      // Without a machine it stays `starting`: AWS may still deliver one.
      if (host.instanceId) setState(host, 'unreachable');
      log(`${title}: ${host.instanceId ?? 'no machine yet'}`);
      if (host.emptySince !== null) continue;
      raisePoolNotice(
        hostNotReadyNotice(host.id),
        title,
        `${host.instanceId ? `Machine ${host.instanceId} is running but its agent is not in contact with the Hub, or did not pass its checks. It gets no new apps.` : `AWS has not started the machine after ${HOST_START_LIMIT_MS / 60_000} minutes. Apps placed on it are waiting.`}${lastError ? ` Last error: ${lastError.slice(0, 300)}` : ''}`,
        at,
      );
    }
  }

  async function endEmptyHosts(api: ProductionPoolCloud): Promise<void> {
    const db = getOrgsDb();
    // One statement, so a reservation made meanwhile keeps its host.
    db.prepare(
      `UPDATE production_pool_hosts SET state = 'removing'
        WHERE instance_id IS NOT NULL AND state != 'removing' AND empty_since <= ?
          AND NOT EXISTS (SELECT 1 FROM production_pool_reservations r
                           WHERE r.host_id = production_pool_hosts.id AND r.released_at IS NULL)`,
    ).run(now() - EMPTY_HOST_KEEP_MS);
    for (const host of listProductionHosts()) {
      if (host.state !== 'removing' || !host.instanceId) continue;
      await api.terminate(host.instanceId);
      db.prepare('DELETE FROM production_pool_hosts WHERE id = ?').run(host.id);
      clearPoolNotice(hostNotReadyNotice(host.id));
      clearPoolNotice(POOL_FULL_NOTICE);
      log(`ended empty host ${host.instanceId}`);
    }
  }

  async function syncMachines(): Promise<void> {
    const settings = productionPoolSettings();
    if (!settings.cloud) return;
    if (!settings.enabled && listProductionHosts().length === 0) return;
    const { asg, region, host } = settings.cloud;
    const key = `${region}/${asg}`;
    if (cloud?.key !== key) cloud = { key, api: makeCloud(asg, region) };
    const { api } = cloud;

    const { desired, instanceIds } = await api.describe();
    // First, so the apps of a lost host do not move to one that has gone silent.
    checkAgents();
    reconcile(desired, instanceIds, host);
    checkAgents();
    placeWaitingApps(settings.enabled ? { host, maxHosts: settings.maxHosts } : null, now());
    const hosts = listProductionHosts().length;
    if (hosts < settings.maxHosts) clearPoolNotice(POOL_FULL_NOTICE);
    const wanted = Math.min(hosts, settings.maxHosts);
    if (settings.enabled && wanted > desired) {
      await api.setDesired(wanted);
      log(`asked for ${wanted} hosts instead of ${desired}`);
    }
    await endEmptyHosts(api);
    lastError = null;
  }

  async function sendNotices(): Promise<void> {
    const db = getOrgsDb();
    const due = db
      .prepare(
        'SELECT key, source_key, title, body FROM production_pool_notices WHERE notified_at IS NULL',
      )
      .all() as Array<{ key: string; source_key: string; title: string; body: string }>;
    if (!due.length) return;
    const orgId = getActiveOrgId();
    const owners = listMembersForOrg(orgId)
      .filter((m) => m.role === 'Owner')
      .map((m) => m.userId);
    if (!owners.length) return;
    for (const notice of due) {
      const { settled } = await deps.notify({
        type: PRODUCTION_POOL_EVENT,
        orgId,
        sourceKey: notice.source_key,
        title: notice.title,
        body: notice.body,
        adminUserIds: owners,
      });
      if (!owners.every((id) => settled.includes(id))) continue;
      db.prepare(
        'UPDATE production_pool_notices SET notified_at = ? WHERE key = ? AND source_key = ?',
      ).run(now(), notice.key, notice.source_key);
    }
  }

  async function pass(): Promise<void> {
    if (secondaryHubReason()) return;
    // Before the machines, which can clear a notice raised a moment ago.
    await sendNotices().catch((err: unknown) => log(`could not notify: ${message(err)}`));
    try {
      await syncMachines();
    } catch (err) {
      lastError = message(err);
      log(`sync failed: ${lastError}`);
      // A host AWS never starts is still reported.
      checkAgents();
    }
  }

  let running: Promise<void> | null = null;
  let again = false;
  return {
    /** Never throws. A call during a pass runs one more after it. */
    sync() {
      if (running) {
        again = true;
        return running;
      }
      running = (async () => {
        do {
          again = false;
          await pass();
        } while (again);
      })().finally(() => {
        running = null;
      });
      return running;
    },
  };
}

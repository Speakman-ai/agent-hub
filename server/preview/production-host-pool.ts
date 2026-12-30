/**
 * Room for public apps on hosts that run nothing else.
 *
 * What other modules use:
 *   - {@link reserveProductionSlot} and {@link releaseProductionSlot}
 *   - {@link getProductionSlot}: which host an app is on, and whether it is up
 *   - {@link listProductionReservations}: reserved size and hours, for costs
 *   - `listProductionAppSizes` in `production-app-size.ts`
 *
 * Work reaches a host through the runner queue: enqueue a `production_app` job with
 * the host's `runnerClass`. The queue gives that class nothing else, and gives
 * `production_app` jobs to no other runner, so an app cannot land on the Hub or a
 * CI runner.
 *
 * Everything here is accounting in one database transaction. The machines
 * themselves are started and ended by `production-host-scaler.ts`.
 */
import { randomUUID } from 'crypto';
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import { secondaryHubReason } from '../second-hub.js';
import { productionHostRunnerClass } from '../finalize/runner-images.js';
import type { Project } from '../types.js';
import {
  DEFAULT_PRODUCTION_APP_SIZE,
  PRODUCTION_APP_SIZES,
  fitsIn,
  type ProductionAppSize,
  type ProductionResources,
} from './production-app-size.js';
import { recordPlacements } from './production-placements.js';
import { productionPoolSettings } from './production-pool-settings.js';

export type ProductionHostState = 'starting' | 'ready' | 'unreachable' | 'removing';

export interface ProductionHost {
  id: string;
  /** Null while the machine is being started or replaced. */
  instanceId: string | null;
  /** Queue class that reaches exactly this machine. Null without one. */
  runnerClass: string | null;
  state: ProductionHostState;
  capacity: ProductionResources;
  used: ProductionResources;
  startingSince: number;
  emptySince: number | null;
}

export interface ProductionReservation extends ProductionResources {
  id: string;
  orgId: string;
  projectId: string;
  slot: string;
  size: ProductionAppSize;
  /** Null while no host has room, after its host was replaced by a smaller one. */
  hostId: string | null;
  reservedAt: number;
  releasedAt: number | null;
}

export type ProductionPoolRefusal =
  | 'project_not_self_running'
  | 'production_pool_not_on_this_hub'
  | 'production_pool_off'
  | 'production_pool_not_set_up'
  | 'production_size_does_not_fit_a_host'
  | 'production_slot_has_another_size'
  | 'production_pool_full';

export type ReserveResult =
  | { ok: true; reservation: ProductionReservation; host: ProductionHost }
  | { ok: false; reason: ProductionPoolRefusal; message: string };

export interface ProductionSlotKey {
  projectId: string;
  /** The active organization when left out. */
  orgId?: string;
  /** `live` when left out. A copy that has to run beside it takes another name. */
  slot?: string;
}

const LIVE_SLOT = 'live';

export const POOL_FULL_NOTICE = 'full';
export const APPS_WAITING_NOTICE = 'apps_waiting';
export const hostNotReadyNotice = (hostId: string): string => `host_not_ready:${hostId}`;

interface HostRow {
  id: string;
  instance_id: string | null;
  state: ProductionHostState;
  cpus: number;
  memory_mib: number;
  disk_gib: number;
  starting_since: number;
  empty_since: number | null;
  used_cpus: number;
  used_memory_mib: number;
  used_disk_gib: number;
}

interface ReservationRow {
  id: string;
  org_id: string;
  project_id: string;
  slot: string;
  size: ProductionAppSize;
  cpus: number;
  memory_mib: number;
  disk_gib: number;
  host_id: string | null;
  reserved_at: number;
  released_at: number | null;
}

const toHost = (r: HostRow): ProductionHost => ({
  id: r.id,
  instanceId: r.instance_id,
  runnerClass: r.instance_id ? productionHostRunnerClass(r.instance_id) : null,
  state: r.state,
  capacity: { cpus: r.cpus, memoryMib: r.memory_mib, diskGib: r.disk_gib },
  used: { cpus: r.used_cpus, memoryMib: r.used_memory_mib, diskGib: r.used_disk_gib },
  startingSince: r.starting_since,
  emptySince: r.empty_since,
});

const toReservation = (r: ReservationRow): ProductionReservation => ({
  id: r.id,
  orgId: r.org_id,
  projectId: r.project_id,
  slot: r.slot,
  size: r.size,
  cpus: r.cpus,
  memoryMib: r.memory_mib,
  diskGib: r.disk_gib,
  hostId: r.host_id,
  reservedAt: r.reserved_at,
  releasedAt: r.released_at,
});

/** Every host of the pool, oldest first, with what is reserved on it. */
export function listProductionHosts(): ProductionHost[] {
  const rows = getOrgsDb()
    .prepare(
      `SELECT h.*, COALESCE(SUM(r.cpus), 0) AS used_cpus,
              COALESCE(SUM(r.memory_mib), 0) AS used_memory_mib,
              COALESCE(SUM(r.disk_gib), 0) AS used_disk_gib
         FROM production_pool_hosts h
         LEFT JOIN production_pool_reservations r
           ON r.host_id = h.id AND r.released_at IS NULL
        GROUP BY h.id ORDER BY h.created_at, h.rowid`,
    )
    .all() as HostRow[];
  return rows.map(toHost);
}

const roomOn = (h: ProductionHost): ProductionResources => ({
  cpus: h.capacity.cpus - h.used.cpus,
  memoryMib: h.capacity.memoryMib - h.used.memoryMib,
  diskGib: h.capacity.diskGib - h.used.diskGib,
});

/**
 * The host for an app of this size, or null when none has room. A host that is up
 * comes before one still starting, and the fullest first, so that others empty out
 * and can be ended.
 */
export function pickProductionHost(
  hosts: readonly ProductionHost[],
  need: ProductionResources,
): ProductionHost | null {
  const [best] = hosts
    .filter((h) => (h.state === 'ready' || h.state === 'starting') && fitsIn(need, roomOn(h)))
    .sort(
      (a, b) =>
        Number(b.state === 'ready') - Number(a.state === 'ready') ||
        roomOn(a).cpus - roomOn(b).cpus ||
        roomOn(a).memoryMib - roomOn(b).memoryMib,
    );
  return best ?? null;
}

let wake: () => void = () => {};

/** Called after a change the scaler should act on now rather than at its next tick. */
export function onProductionPoolChange(fn: () => void): void {
  wake = fn;
}

/** Add a host row. The caller has checked the maximum in the same transaction. */
export function insertProductionHost(
  capacity: ProductionResources,
  instanceId: string | null,
  now: number,
): string {
  const id = randomUUID();
  getOrgsDb()
    .prepare(
      `INSERT INTO production_pool_hosts
         (id, instance_id, state, cpus, memory_mib, disk_gib, starting_since, empty_since, created_at)
       VALUES (?, ?, 'starting', ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, instanceId, capacity.cpus, capacity.memoryMib, capacity.diskGib, now, now, now);
  return id;
}

/**
 * A host for `need`, adding one when none has room and the pool may grow. The caller
 * holds the write transaction, so two callers cannot both take the last place.
 */
function takeHost(
  need: ProductionResources,
  grow: { host: ProductionResources; maxHosts: number } | null,
  now: number,
): string | null {
  const hosts = listProductionHosts();
  const found = pickProductionHost(hosts, need);
  if (found) return found.id;
  // The count includes hosts not started yet and those being ended.
  if (!grow || !fitsIn(need, grow.host) || hosts.length >= grow.maxHosts) return null;
  return insertProductionHost(grow.host, null, now);
}

function putOnHost(reservationId: string, hostId: string, now: number): void {
  const db = getOrgsDb();
  db.prepare('UPDATE production_pool_reservations SET host_id = ? WHERE id = ?').run(
    hostId,
    reservationId,
  );
  db.prepare('UPDATE production_pool_hosts SET empty_since = NULL WHERE id = ?').run(hostId);
  recordPlacements(now);
}

/** Open reservations of one host, or with null those that wait for one, oldest first. */
function reservationsOn(hostId: string | null): ProductionReservation[] {
  const rows = getOrgsDb()
    .prepare(
      `SELECT * FROM production_pool_reservations
        WHERE host_id IS ? AND released_at IS NULL ORDER BY reserved_at, rowid`,
    )
    .all(hostId) as ReservationRow[];
  return rows.map(toReservation);
}

/** Move a lost host's apps to hosts that are up and have room. The rest wait for its replacement. */
export function moveReservations(fromHostId: string, now: number): void {
  for (const app of reservationsOn(fromHostId)) {
    const ready = listProductionHosts().filter((h) => h.state === 'ready');
    const target = pickProductionHost(ready, app);
    if (target) putOnHost(app.id, target.id, now);
  }
}

/**
 * Record what a machine really offers. Apps that no longer fit, latest first, lose
 * the host and wait for another ({@link placeWaitingApps}).
 */
export function setHostCapacity(
  host: ProductionHost,
  capacity: ProductionResources,
  now: number,
): void {
  const { cpus, memoryMib, diskGib } = capacity;
  const old = host.capacity;
  const same = old.cpus === cpus && old.memoryMib === memoryMib && old.diskGib === diskGib;
  // A lost host's row already has the size its replacement should have, below what
  // is reserved on it.
  if (same && fitsIn(host.used, capacity)) return;
  const db = getOrgsDb();
  db.transaction(() => {
    db.prepare(
      'UPDATE production_pool_hosts SET cpus = ?, memory_mib = ?, disk_gib = ? WHERE id = ?',
    ).run(cpus, memoryMib, diskGib, host.id);
    const room = { ...capacity };
    for (const app of reservationsOn(host.id)) {
      if (fitsIn(app, room)) {
        room.cpus -= app.cpus;
        room.memoryMib -= app.memoryMib;
        room.diskGib -= app.diskGib;
      } else {
        db.prepare('UPDATE production_pool_reservations SET host_id = NULL WHERE id = ?').run(
          app.id,
        );
      }
    }
    recordPlacements(now);
    markEmptyHosts(now);
  }).immediate();
}

/** Find hosts for apps that lost theirs. Tells the owners once when there is no room. */
export function placeWaitingApps(
  grow: { host: ProductionResources; maxHosts: number } | null,
  now: number,
): void {
  getOrgsDb()
    .transaction(() => {
      for (const app of reservationsOn(null)) {
        const hostId = takeHost(app, grow, now);
        if (hostId) putOnHost(app.id, hostId, now);
      }
      const left = reservationsOn(null).length;
      if (!left) return clearPoolNotice(APPS_WAITING_NOTICE);
      raisePoolNotice(
        APPS_WAITING_NOTICE,
        'Apps have no production host',
        `${left} ${left === 1 ? 'app does' : 'apps do'} not fit since a host was replaced by a smaller one, and ${left === 1 ? 'is' : 'are'} not running. Raise the host limit, use larger machines or stop another app.`,
        now,
      );
    })
    .immediate();
}

/** Remember to tell the Hub's owners something once, until {@link clearPoolNotice}. */
export function raisePoolNotice(key: string, title: string, body: string, now: number): void {
  getOrgsDb()
    .prepare(
      `INSERT OR IGNORE INTO production_pool_notices (key, source_key, title, body)
       VALUES (?, ?, ?, ?)`,
    )
    .run(key, `production_pool:${key}:${now}`, title, body);
}

export function clearPoolNotice(key: string): void {
  getOrgsDb().prepare('DELETE FROM production_pool_notices WHERE key = ?').run(key);
}

const refuse = (reason: ProductionPoolRefusal, message: string): ReserveResult => ({
  ok: false,
  reason,
  message,
});

/**
 * Reserve room for a project's app. Asking again for what it already has returns
 * the same reservation. The host may still be starting: run the app once
 * {@link getProductionSlot} says it is ready.
 */
export function reserveProductionSlot(args: {
  project: Project;
  orgId?: string;
  slot?: string;
  size?: ProductionAppSize;
  now?: number;
}): ReserveResult {
  const { project, slot = LIVE_SLOT, size = DEFAULT_PRODUCTION_APP_SIZE, now = Date.now() } = args;
  const orgId = args.orgId ?? getActiveOrgId();
  // Present only on a project created with the option, on or off right now.
  if (!project.autonomy) {
    return refuse(
      'project_not_self_running',
      'Only a project created with the self-running option can run on the production hosts.',
    );
  }
  const second = secondaryHubReason();
  if (second) {
    return refuse(
      'production_pool_not_on_this_hub',
      `The production hosts belong to the live Hub, and ${second}.`,
    );
  }
  const settings = productionPoolSettings();
  if (!settings.enabled) {
    return refuse('production_pool_off', 'Production hosting is turned off on this Hub.');
  }
  const { cloud, maxHosts } = settings;
  if (!cloud) {
    return refuse(
      'production_pool_not_set_up',
      'Production hosting is turned on, but its hosts have not been set up with Terraform.',
    );
  }
  const need = PRODUCTION_APP_SIZES[size];

  const db = getOrgsDb();
  const result = db
    .transaction((): ReserveResult => {
      const existing = openReservation(orgId, project.id, slot);
      if (existing && existing.size !== size) {
        return refuse(
          'production_slot_has_another_size',
          `This app already has a ${existing.size} place. Reserve the new size under another slot name, move the app, then release the old one.`,
        );
      }
      const current = existing && hostOf(existing);
      if (existing && current) return { ok: true, reservation: existing, host: current };

      if (!fitsIn(need, cloud.host) && !pickProductionHost(listProductionHosts(), need)) {
        return refuse(
          'production_size_does_not_fit_a_host',
          `A ${size} app is larger than one production host.`,
        );
      }
      const hostId = takeHost(need, { host: cloud.host, maxHosts }, now);
      if (!hostId) {
        raisePoolNotice(
          POOL_FULL_NOTICE,
          'Production hosts are full',
          `There was no room for a ${size} app. The pool is at its limit of ${maxHosts} ${maxHosts === 1 ? 'host' : 'hosts'}. Raise the limit or stop an app.`,
          now,
        );
        return refuse(
          'production_pool_full',
          'The production hosts are full and the pool is at its host limit.',
        );
      }
      if (existing) {
        putOnHost(existing.id, hostId, now);
        return reserved(orgId, project.id, slot);
      }
      const id = randomUUID();
      db.prepare(
        `INSERT INTO production_pool_reservations
           (id, org_id, project_id, slot, size, cpus, memory_mib, disk_gib, host_id, reserved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        orgId,
        project.id,
        slot,
        size,
        need.cpus,
        need.memoryMib,
        need.diskGib,
        hostId,
        now,
      );
      putOnHost(id, hostId, now);
      return reserved(orgId, project.id, slot);
    })
    .immediate();
  if (!result.ok ? result.reason === 'production_pool_full' : !result.host.instanceId) wake();
  return result;
}

const hostOf = (r: ProductionReservation): ProductionHost | null =>
  listProductionHosts().find((h) => h.id === r.hostId) ?? null;

function reserved(orgId: string, projectId: string, slot: string): ReserveResult {
  const reservation = openReservation(orgId, projectId, slot)!;
  return { ok: true, reservation, host: hostOf(reservation)! };
}

function openReservation(
  orgId: string,
  projectId: string,
  slot: string,
): ProductionReservation | null {
  const row = getOrgsDb()
    .prepare(
      `SELECT * FROM production_pool_reservations
        WHERE org_id = ? AND project_id = ? AND slot = ? AND released_at IS NULL`,
    )
    .get(orgId, projectId, slot) as ReservationRow | undefined;
  return row ? toReservation(row) : null;
}

/**
 * Give an app's room back. Call it once its containers are gone: the room can go to
 * another app at once, and the host can be ended. False when there was none. Works
 * with the pool turned off too.
 */
export function releaseProductionSlot(key: ProductionSlotKey, now = Date.now()): boolean {
  const orgId = key.orgId ?? getActiveOrgId();
  const db = getOrgsDb();
  return db
    .transaction(() => {
      const open = openReservation(orgId, key.projectId, key.slot ?? LIVE_SLOT);
      if (!open) return false;
      db.prepare('UPDATE production_pool_reservations SET released_at = ? WHERE id = ?').run(
        now,
        open.id,
      );
      recordPlacements(now);
      markEmptyHosts(now);
      // There is room again, so the next time it runs out is news.
      clearPoolNotice(POOL_FULL_NOTICE);
      return true;
    })
    .immediate();
}

/** Start the idle clock of hosts whose last app is gone. */
export function markEmptyHosts(now: number): void {
  getOrgsDb()
    .prepare(
      `UPDATE production_pool_hosts SET empty_since = ?
        WHERE empty_since IS NULL AND NOT EXISTS (
          SELECT 1 FROM production_pool_reservations r
           WHERE r.host_id = production_pool_hosts.id AND r.released_at IS NULL)`,
    )
    .run(now);
}

/**
 * An app's place and the host it is on, or null when it has none. `host` is null when
 * its host was replaced by a smaller one and no other has room. The host or its
 * `instanceId` changes when a machine is lost; the app then has to be started again
 * there.
 */
export function getProductionSlot(
  key: ProductionSlotKey,
): { reservation: ProductionReservation; host: ProductionHost | null } | null {
  const reservation = openReservation(
    key.orgId ?? getActiveOrgId(),
    key.projectId,
    key.slot ?? LIVE_SLOT,
  );
  return reservation && { reservation, host: hostOf(reservation) };
}

export interface ReservedHours extends ProductionReservation {
  /** Hours of the asked period the room was reserved. */
  hours: number;
}

/** Reservations of every organization that overlap [from, to), with their hours in it. */
export function listProductionReservations(
  from: number,
  to: number,
  now = Date.now(),
): ReservedHours[] {
  const end = Math.min(to, now);
  if (end <= from) return [];
  const rows = getOrgsDb()
    .prepare(
      `SELECT * FROM production_pool_reservations
        WHERE reserved_at < ? AND (released_at IS NULL OR released_at > ?)
        ORDER BY reserved_at, rowid`,
    )
    .all(end, from) as ReservationRow[];
  return rows.map((row) => ({
    ...toReservation(row),
    hours: (Math.min(row.released_at ?? end, end) - Math.max(row.reserved_at, from)) / 3_600_000,
  }));
}

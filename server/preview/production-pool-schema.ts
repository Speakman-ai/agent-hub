/**
 * The production host pool, in orgs.db because one pool serves every organization.
 * Leaf module so `orgs.ts` can apply it.
 *
 * A host row is a place in the pool, counted against the maximum from the moment it
 * is wanted. `instance_id` is null until its machine exists, and again when that
 * machine is lost, until Auto Scaling has replaced it.
 *
 * `unreachable` is a machine that runs while its agent is silent.
 *
 * `host_id` of a reservation is null while no host has room for it, after its host was
 * replaced by a smaller one.
 *
 * A reservation row stays after its release: costs are split by reserved hours.
 *
 * `production_pool_placements` is where each reservation was and when
 * (`production-placements.ts`). `left_at` is null while it is there.
 */
export const PRODUCTION_POOL_SCHEMA = `
  CREATE TABLE IF NOT EXISTS production_pool_hosts (
    id          TEXT PRIMARY KEY,
    instance_id TEXT UNIQUE,
    state       TEXT NOT NULL CHECK(state IN ('starting','ready','unreachable','removing')),
    cpus        REAL NOT NULL,
    memory_mib  INTEGER NOT NULL,
    disk_gib    INTEGER NOT NULL,
    starting_since INTEGER NOT NULL,
    empty_since INTEGER,
    created_at  INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS production_pool_reservations (
    id          TEXT PRIMARY KEY,
    org_id      TEXT NOT NULL,
    project_id  TEXT NOT NULL,
    slot        TEXT NOT NULL,
    size        TEXT NOT NULL,
    cpus        REAL NOT NULL,
    memory_mib  INTEGER NOT NULL,
    disk_gib    INTEGER NOT NULL,
    host_id     TEXT,
    reserved_at INTEGER NOT NULL,
    released_at INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_production_pool_reservations_open
    ON production_pool_reservations(org_id, project_id, slot) WHERE released_at IS NULL;
  CREATE INDEX IF NOT EXISTS idx_production_pool_reservations_host
    ON production_pool_reservations(host_id) WHERE released_at IS NULL;
  CREATE TABLE IF NOT EXISTS production_pool_placements (
    reservation_id TEXT NOT NULL,
    host_id        TEXT NOT NULL,
    placed_at      INTEGER NOT NULL,
    left_at        INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_production_pool_placements
    ON production_pool_placements(reservation_id);
  -- Reservations made before placements were recorded: their last machine is all
  -- that is known of them.
  INSERT INTO production_pool_placements (reservation_id, host_id, placed_at, left_at)
    SELECT r.id, r.host_id, r.reserved_at, r.released_at
      FROM production_pool_reservations r
     WHERE r.host_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM production_pool_placements p WHERE p.reservation_id = r.id);
  CREATE TABLE IF NOT EXISTS production_pool_notices (
    key         TEXT PRIMARY KEY,
    source_key  TEXT NOT NULL,
    title       TEXT NOT NULL,
    body        TEXT NOT NULL,
    notified_at INTEGER
  );
`;

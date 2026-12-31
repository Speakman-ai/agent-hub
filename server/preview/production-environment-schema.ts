/**
 * The live apps of self-running projects, in orgs.db beside the pool their hosts
 * come from: production hosts report without belonging to an organization.
 * Leaf module so `orgs.ts` can apply it.
 *
 * `production_instances` has a row for every time a version of an app was put on a
 * host. An app normally has one that is open (`ended_at` null). It has two while
 * one version takes over from another. `production_environments` says which one
 * visitors are meant to get.
 *
 * `image_id` is the instance whose build made the images; one that was started
 * again without a build has an earlier one's. `plan_ciphertext` holds what the
 * containers are started with, the app's variables included. `redaction_ciphertext` is the
 * list of secrets this instance was given, to mask in what it prints. It outlives a change
 * of them in the settings, and is never returned (`production-redaction.ts`).
 *
 * `check_url` is the address of the environment's `health` block, which the host asks of
 * this instance directly, before any visitor. `check_status` or `check_error` is the answer.
 * `silent` is 1 when the health path did not answer the host's last request, which a live
 * instance may miss for a while before its host gives it up.
 */
export const PRODUCTION_ENVIRONMENT_SCHEMA = `
  CREATE TABLE IF NOT EXISTS production_environments (
    org_id              TEXT NOT NULL,
    project_id          TEXT NOT NULL,
    current_instance_id TEXT,
    created_at          INTEGER NOT NULL,
    PRIMARY KEY (org_id, project_id)
  );
  CREATE TABLE IF NOT EXISTS production_instances (
    id                TEXT PRIMARY KEY,
    org_id            TEXT NOT NULL,
    project_id        TEXT NOT NULL,
    slot              TEXT NOT NULL,
    size              TEXT NOT NULL,
    commit_sha        TEXT,
    image_id          TEXT NOT NULL,
    state             TEXT NOT NULL CHECK(state IN ('building','starting','live','unhealthy','stopped')),
    reason            TEXT,
    detail            TEXT,
    plan_ciphertext   TEXT,
    redaction_ciphertext TEXT,
    ephemeral         TEXT NOT NULL DEFAULT '[]',
    skipped_steps     TEXT NOT NULL DEFAULT '[]',
    archive           TEXT NOT NULL DEFAULT 'none' CHECK(archive IN ('none','stored','removed')),
    build_job_id      TEXT,
    build_attempts    INTEGER NOT NULL DEFAULT 0,
    start_job_id      TEXT,
    start_attempts    INTEGER NOT NULL DEFAULT 0,
    host_instance_id  TEXT,
    address           TEXT,
    port              INTEGER,
    edge_host         TEXT,
    edge_port         INTEGER,
    check_url         TEXT,
    check_status      INTEGER,
    check_error       TEXT,
    silent            INTEGER NOT NULL DEFAULT 0,
    reported_status   TEXT,
    reported_detail   TEXT,
    reported_at       INTEGER,
    restarts          INTEGER NOT NULL DEFAULT 0,
    restarted_since   INTEGER,
    restarted_total   INTEGER NOT NULL DEFAULT 0,
    logs              TEXT,
    notice_key        TEXT,
    notice_sent_at    INTEGER,
    started_by        TEXT,
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL,
    live_since        INTEGER,
    stop_requested_at INTEGER,
    ended_at          INTEGER,
    purge             INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_production_instances_project
    ON production_instances(org_id, project_id, created_at);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_production_instances_open_slot
    ON production_instances(org_id, project_id, slot) WHERE ended_at IS NULL;
`;

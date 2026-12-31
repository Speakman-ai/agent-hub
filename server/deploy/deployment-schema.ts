/**
 * SQLite DDL for the Deployment Module (Phase 2).
 *
 * Five tables model "what is live where", "how a deploy run went", and what
 * customer-facing work it included:
 *
 *   - `deployments`            — one row per deploy run (a pipeline execution of
 *                                an environment's `.agent-hub/deploy.yaml` steps
 *                                against a single git ref). The unit of history.
 *   - `deployment_release_items`
 *                              — auditable card / support-ticket inclusion map
 *                                for production deployments.
 *   - `release_notification_outbox`
 *                              — idempotent, retryable notification rows created
 *                                from successful production deployment releases.
 *   - `deployment_steps`       — per-step state for a run (name, order, status,
 *                                exit code, timing). Mirrors the deploy.yaml step
 *                                list so the UI can render a live progress list.
 *   - `deployment_environments`— the durable per-environment record: which ref is
 *                                currently LIVE (`current_ref` / the deployment
 *                                that put it there) AND the concurrency lock
 *                                (`active_deployment_id`, NULL when idle). One row
 *                                per (project, environment).
 *   - `deployment_approvals`   — approver audit trail for gated environments
 *                                (deploy.yaml `approval: true`): who approved,
 *                                with what org role, and when.
 *   - `deployment_release_items` — auditable inclusion map from a deployment to
 *                                kanban cards and their optional support ticket.
 *
 * Locked epic decisions this schema encodes (see system prompt + epic 6313c155):
 *   - Concurrency: serialize per (project, environment). The active deploy id
 *     lives in `deployment_environments.active_deployment_id`; a trigger to an env
 *     whose lock is set is rejected 409 (enforced by the orchestrator in Phase 3).
 *   - Rollback: a re-run of the same pipeline against a previously-recorded good
 *     ref. Recorded as a normal `deployments` row with `trigger = 'rollback'` and
 *     `source_deployment_id` pointing at the historical deployment it re-runs.
 *   - Approvals: gated environments require Admin/Owner; the triggering user MAY
 *     self-approve in v1. `deployment_approvals` records user id + role + time.
 *
 *   - Health checks: `deployment_health_checks` has one row per deployment whose
 *     environment has a `health` block, in a project created with the
 *     self-running option. It is the whole state of the check, so a restart goes
 *     on where it stopped. `rollback_deployment_id` holds the one rollback a
 *     failed deployment may get: it is written once, and never on a rollback.
 *
 *   - Production apps on the Hub's own hosts: `production_releases` says which
 *     instance (`production_instances` in orgs.db) a deployment put up, and how far
 *     the traffic got. `production_deploy_queue` keeps, per project, the newest commit
 *     that has to wait for the deploy before it (`preview/production-deploy.ts`).
 *
 * `status` carries a CHECK (well-defined state machine — same convention as
 * `workflow_runs` / `delegations`). `trigger` deliberately has NO CHECK so new
 * trigger sources can be added without a CHECK-rewrite migration (same reasoning
 * as `workflows.trigger_type`). `meta` is a nullable JSON stash for forward-compat.
 *
 * Imported by `db.ts` at boot and by `deployment-schema.test.ts` for hermetic
 * shape/migration checks against an in-memory DB.
 */

import type Database from 'better-sqlite3';

export const DEPLOYMENT_SCHEMA = `
  CREATE TABLE IF NOT EXISTS deployments (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    -- Environment name (e.g. 'dev', 'staging', 'production'). Matches a key in
    -- the project's deploy.yaml environments map and a deployment_environments row.
    environment TEXT NOT NULL,
    -- Git ref/sha being deployed.
    ref TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK(status IN ('pending', 'awaiting_approval', 'running', 'success', 'error', 'cancelled')),
    -- How the deploy was triggered. No CHECK: new sources (schedule, webhook, …)
    -- can be added without a migration. Known v1 values: manual, push, rollback,
    -- schedule, release_gate, auto_rollback (deploy-health-watch.ts).
    trigger TEXT NOT NULL DEFAULT 'manual',
    -- User id that triggered the deploy (NULL for system/push-driven runs).
    triggered_by TEXT,
    -- For trigger='rollback': the historical deployment whose ref this run re-runs.
    source_deployment_id TEXT,
    -- RunnerBackend job id once the orchestrator (Phase 3) acquires a lease.
    runner_job_id TEXT,
    -- Terminal failure message when status='error'.
    error TEXT,
    -- Free-form JSON stash for forward-compat (commit metadata, etc.).
    meta TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    started_at TEXT,
    completed_at TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_deployments_project_created
    ON deployments(project_id, created_at DESC);
  -- Per-environment history (the deployment list / rollback ref picker).
  CREATE INDEX IF NOT EXISTS idx_deployments_env_created
    ON deployments(project_id, environment, created_at DESC);

  CREATE TABLE IF NOT EXISTS deployment_steps (
    id TEXT PRIMARY KEY,
    deployment_id TEXT NOT NULL,
    name TEXT NOT NULL,
    step_order INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK(status IN ('pending', 'running', 'success', 'error', 'skipped', 'cancelled')),
    exit_code INTEGER,
    error TEXT,
    -- For a 'github_workflow' step: the dispatched GitHub Actions run this step
    -- polled to completion. Populated by the orchestrator from the step's output
    -- marker so the Deployments page can link the run and show its conclusion.
    github_run_id TEXT,
    github_run_url TEXT,
    github_conclusion TEXT,
    started_at TEXT,
    completed_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (deployment_id) REFERENCES deployments(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_deployment_steps_deployment
    ON deployment_steps(deployment_id, step_order ASC);

  CREATE TABLE IF NOT EXISTS deployment_environments (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    name TEXT NOT NULL,
    -- The ref currently live in this environment; NULL until the first success.
    current_ref TEXT,
    -- The deployment that put current_ref live (last successful deploy).
    current_deployment_id TEXT,
    -- Concurrency lock: the in-flight deployment id, or NULL when idle. The
    -- orchestrator sets this on acquire and clears it on terminal state; a
    -- trigger while it is non-NULL is rejected 409 (one deploy per env).
    active_deployment_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (project_id, name)
  );
  CREATE INDEX IF NOT EXISTS idx_deployment_environments_project
    ON deployment_environments(project_id);

  CREATE TABLE IF NOT EXISTS deployment_approvals (
    id TEXT PRIMARY KEY,
    deployment_id TEXT NOT NULL,
    approver_user_id TEXT NOT NULL,
    -- The org role held at approval time (Owner / Admin). Recorded for audit so
    -- a later role change doesn't rewrite history.
    approver_role TEXT NOT NULL,
    decision TEXT NOT NULL DEFAULT 'approved'
      CHECK(decision IN ('approved', 'rejected')),
    note TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (deployment_id) REFERENCES deployments(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_deployment_approvals_deployment
    ON deployment_approvals(deployment_id, created_at ASC);

  CREATE TABLE IF NOT EXISTS deployment_release_items (
    id TEXT PRIMARY KEY,
    deployment_id TEXT NOT NULL,
    card_id TEXT NOT NULL,
    support_ticket_id TEXT,
    -- How this item entered the release set. Known v1 values: derived, operator.
    source TEXT NOT NULL DEFAULT 'derived'
      CHECK(source IN ('derived', 'operator')),
    inclusion_status TEXT NOT NULL DEFAULT 'included'
      CHECK(inclusion_status IN ('included', 'excluded')),
    operator_adjusted_by TEXT,
    operator_adjustment_note TEXT,
    operator_adjustment_meta TEXT,
    operator_adjusted_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (deployment_id, card_id),
    FOREIGN KEY (deployment_id) REFERENCES deployments(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_deployment_release_items_deployment
    ON deployment_release_items(deployment_id, created_at ASC);
  CREATE INDEX IF NOT EXISTS idx_deployment_release_items_card
    ON deployment_release_items(card_id);
  CREATE INDEX IF NOT EXISTS idx_deployment_release_items_ticket
    ON deployment_release_items(support_ticket_id);

  CREATE TABLE IF NOT EXISTS deployment_health_checks (
    deployment_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    environment TEXT NOT NULL,
    url TEXT NOT NULL,
    expected_status INTEGER NOT NULL,
    start_timeout_seconds INTEGER NOT NULL,
    -- The setting it is watched with. How long an app a person started had been up by
    -- then is observed_seconds, which is history and never a window.
    window_seconds INTEGER NOT NULL,
    observed_seconds INTEGER,
    state TEXT NOT NULL DEFAULT 'checking'
      CHECK(state IN ('checking', 'verified', 'unhealthy', 'stopped')),
    -- JSON HealthProgress (deploy-health.ts), and JSON list of the latest polls.
    progress TEXT NOT NULL,
    polls TEXT NOT NULL DEFAULT '[]',
    -- The deployment is itself a rollback, started by a person or the Hub.
    is_rollback INTEGER NOT NULL CHECK(is_rollback IN (0, 1)),
    -- The last verified deployment when this one went live: where to go back to.
    from_deployment_id TEXT,
    from_ref TEXT,
    -- JSON ReleaseRangeLinks (release-range.ts) of the commits since from_ref.
    range_links TEXT,
    -- Tail of the output of the deploy steps.
    deploy_log TEXT,
    rollback_deployment_id TEXT UNIQUE,
    rollback_attempts INTEGER NOT NULL DEFAULT 0,
    rollback_error TEXT,
    -- none: there was nothing to go back to. stopped: no longer needed.
    rollback_result TEXT
      CHECK(rollback_result IS NULL OR rollback_result IN ('none', 'verified', 'failed', 'stopped')),
    card_id TEXT,
    -- Failed tries to file the card since the rollback ended.
    card_attempts INTEGER NOT NULL DEFAULT 0,
    told_unhealthy INTEGER NOT NULL DEFAULT 0 CHECK(told_unhealthy IN (0, 1)),
    -- The card has the outcome, or the owner was told it because there is no card.
    told_rollback INTEGER NOT NULL DEFAULT 0 CHECK(told_rollback IN (0, 1)),
    -- Nothing is left to do about this check.
    finished INTEGER NOT NULL DEFAULT 0 CHECK(finished IN (0, 1)),
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    settled_at TEXT,
    CHECK(rollback_deployment_id IS NULL OR (is_rollback = 0 AND state = 'unhealthy')),
    FOREIGN KEY (deployment_id) REFERENCES deployments(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_deployment_health_checks_open
    ON deployment_health_checks(started_at) WHERE finished = 0;
  CREATE INDEX IF NOT EXISTS idx_deployment_health_checks_env
    ON deployment_health_checks(project_id, environment, state);
  CREATE TRIGGER IF NOT EXISTS deployment_health_checks_one_rollback
    BEFORE UPDATE OF rollback_deployment_id ON deployment_health_checks
    WHEN OLD.rollback_deployment_id IS NOT NULL
      AND NEW.rollback_deployment_id IS NOT OLD.rollback_deployment_id
    BEGIN
      SELECT RAISE(ABORT, 'a failed deployment gets one automatic rollback');
    END;

  CREATE TABLE IF NOT EXISTS production_releases (
    deployment_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('deploy', 'switch_back', 'started')),
    -- The version visitors get. Written before it is started, so a restart in
    -- between starts no second one.
    instance_id TEXT,
    -- What they had until then. Written before the traffic is moved.
    previous_instance_id TEXT,
    from_ref TEXT,
    commits INTEGER,
    migration TEXT NOT NULL DEFAULT 'none'
      CHECK(migration IN ('none', 'done', 'failed', 'unknown')),
    -- host: the production host asks the app. url: the environment's health block.
    watched_by TEXT NOT NULL CHECK(watched_by IN ('host', 'url')),
    -- Epoch ms. began_at: it may start. switch_started_at: the edge was asked to move
    -- the traffic. switched_at: it did. undo_started_at, undone_at: the same for moving
    -- it back when the deploy was given up in between.
    began_at INTEGER,
    switch_started_at INTEGER,
    switched_at INTEGER,
    undo_started_at INTEGER,
    undone_at INTEGER,
    -- Neither version has to be kept or taken down for it any more.
    finished INTEGER NOT NULL DEFAULT 0 CHECK(finished IN (0, 1)),
    FOREIGN KEY (deployment_id) REFERENCES deployments(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_production_releases_open
    ON production_releases(project_id) WHERE finished = 0;
  CREATE INDEX IF NOT EXISTS idx_production_releases_instance
    ON production_releases(instance_id);

  CREATE TABLE IF NOT EXISTS production_deploy_queue (
    project_id TEXT PRIMARY KEY,
    commit_sha TEXT NOT NULL,
    meta TEXT,
    failures INTEGER NOT NULL DEFAULT 0,
    requested_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS release_notification_outbox (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    deployment_id TEXT NOT NULL,
    release_item_id TEXT,
    support_ticket_id TEXT,
    notification_type TEXT NOT NULL
      CHECK(notification_type IN ('ticket_release', 'release_digest')),
    idempotency_key TEXT NOT NULL,
    recipient_email TEXT NOT NULL,
    subject TEXT NOT NULL,
    body_text TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK(status IN ('pending', 'sending', 'sent', 'error')),
    attempts INTEGER NOT NULL DEFAULT 0,
    sent_at TEXT,
    next_attempt_at TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (idempotency_key),
    FOREIGN KEY (deployment_id) REFERENCES deployments(id) ON DELETE CASCADE,
    FOREIGN KEY (release_item_id) REFERENCES deployment_release_items(id) ON DELETE SET NULL
  );
  CREATE INDEX IF NOT EXISTS idx_release_notification_outbox_project_status
    ON release_notification_outbox(project_id, status, created_at ASC);
  CREATE INDEX IF NOT EXISTS idx_release_notification_outbox_deployment
    ON release_notification_outbox(deployment_id);
  CREATE INDEX IF NOT EXISTS idx_release_notification_outbox_ticket
    ON release_notification_outbox(support_ticket_id);
`;

/** Columns added to tables a database already had. */
export function migrateDeploymentColumns(db: Database.Database): void {
  const columns = db.pragma('table_info(deployment_health_checks)') as Array<{ name: string }>;
  const has = (name: string) => columns.some((c) => c.name === name);
  db.transaction(() => {
    if (!has('card_attempts')) {
      db.exec(`
      ALTER TABLE deployment_health_checks ADD COLUMN card_attempts INTEGER NOT NULL DEFAULT 0;
      -- Marked as reported although there was no card to report on.
      UPDATE deployment_health_checks SET told_rollback = 0 WHERE finished = 0 AND card_id IS NULL;
    `);
    }
    if (!has('observed_seconds')) {
      // The uptime of an app a person started was stored as its window, and a switch back
      // to it could take that over. Only checks of production apps ever had that.
      db.exec(`
      ALTER TABLE deployment_health_checks ADD COLUMN observed_seconds INTEGER;
      UPDATE deployment_health_checks
         SET observed_seconds = window_seconds, window_seconds = 300
       WHERE deployment_id IN (SELECT deployment_id FROM production_releases WHERE kind = 'started');
      UPDATE deployment_health_checks SET window_seconds = 300
       WHERE deployment_id IN (
         SELECT r.deployment_id FROM production_releases r
           JOIN deployments d ON d.id = r.deployment_id
           LEFT JOIN production_releases source ON source.deployment_id = d.source_deployment_id
          WHERE r.kind = 'switch_back'
            AND (source.kind = 'started' OR window_seconds NOT BETWEEN 30 AND 3600));
    `);
    }
  })();
}

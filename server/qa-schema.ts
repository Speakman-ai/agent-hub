/**
 * QA DDL (primary DB).
 *
 * qa_plans: what is tested for one unmerged change (`finalize`, see
 * finalize/qa-plan-source.ts) or one readiness check (`readiness`). The server
 * makes and approves them. `status` is `new` until the first run and then
 * `in_progress`; it is written only through `qa-status.ts`. Rows of kind
 * `manual` and `release_sweep` are only stored: they come from QA against
 * deployed servers, and the status `done` is theirs.
 *
 * qa_cases: the ordered case list, fixed once the plan is approved. `covers` names
 * the acceptance criterion or changed behavior a drafted case proves, and
 * `feature_id` the feature-map entry it is about. `screen_size` is the screen the
 * host gives the browser for the case, one of QA_SCREEN_SIZES; read it with
 * `qaScreenSizeOf`.
 *
 * qa_runs: one row per execution. `iteration` is 1-based and unique per plan.
 * `case_ids` is the JSON array of case ids in scope, in the order they are
 * tested, fixed when the run is queued; NULL on rows from before scope was
 * recorded. `finalize_environment_id` and `head_sha` name the environment the run
 * drives (`finalize_qa_environments`, not `qa_environments`) and the commit it was
 * booted at; NULL only on stored runs of plans people wrote. One round of Finalize
 * QA is a `full` run and, when cases failed, a `failed_only` run in the same
 * environment: the second attempt at them.
 *
 * qa_results: one verdict per (run, case). `screenshot_artifact_ids` is a JSON
 * array of artifact ids.
 * `missing_data` is set when a case is `blocked` only because records it needs do
 * not exist, and says which. NULL for every other result.
 * `login_block` is set when it is `blocked` because no test account could sign in:
 * JSON {reason, accountId, account, detail}. Read it with `qaLoginBlock`.
 * `evidence` is what the browser recorded while the case ran, captured by the
 * server (qa-case-evidence.ts); NULL when nothing was recorded.
 *
 * qa_environments: with purpose `finalize`, the test accounts for the disposable
 * environments, at most one row per project. `accounts` is a JSON array of
 * { id, label, username, password_enc, notes, main }; passwords are AES-GCM blobs
 * from secret-crypto.ts and never leave the server except through the
 * `{{qa-password:<accountId>}}` substitution in QA runs. Rows with purpose
 * `deployed` are only stored.
 *
 * finalize_qa_plans: what Finalize QA tests for one run family (a run and its
 * infra retries, keyed by the first run's id), so every fix round and retry
 * gets the same cases. `drafting` has a hidden QA session writing them;
 * `plan` has `plan_id`; `nothing_to_test` and `failed` hold `reason`.
 * `diff_fingerprint` identifies the branch's own diff: a "nothing to test"
 * answer only holds for the diff it was given for. `drafting_session_id` has no
 * foreign key, because the purge deletes that session and the record stays.
 *
 * Nothing uses these any more (`insertQaPlan` still fills some with constants);
 * they hold what QA against deployed servers stored:
 *   - qa_project_settings, qa_session_requests, qa_release_sweep_settings,
 *     qa_release_sweep_targets, qa_release_sweeps
 *   - qa_plans: target_url, epic_id, deploy_environment, approved_by,
 *     signed_off_at, signed_off_by, auto_rerun, auto_fix, max_iterations,
 *     auto_rerun_trigger, auto_rerun_branch, auto_rerun_delay_minutes,
 *     authoring_session_id
 *   - qa_runs: preview_session_id, auto_rerun_state
 *   - qa_results: finding_card_id, original_verdict, overridden_by, overridden_at
 *   - qa_environments: base_url, is_default
 *   - finalize_qa_plans: copied_from_plan_id
 *
 * Kanban / session links are ON DELETE SET NULL: deleting a card or session
 * must not erase QA history. Timestamps use `datetime('now')` like the kanban
 * tables.
 */

export const QA_PLAN_KINDS = ['manual', 'release_sweep', 'finalize', 'readiness'] as const;
export type QaPlanKind = (typeof QA_PLAN_KINDS)[number];
const QA_PLAN_STATUSES = ['new', 'in_progress', 'done'] as const;
export const QA_ENVIRONMENT_PURPOSES = ['deployed', 'finalize'] as const;
const QA_RELEASE_SWEEP_STATUSES = ['running', 'finished', 'cancelled', 'failed'] as const;
export const QA_RUN_SCOPES = ['full', 'failed_only'] as const;
export const QA_RUN_STATUSES = ['queued', 'running', 'passed', 'failed', 'cancelled'] as const;
export const QA_VERDICTS = ['pass', 'fail', 'needs_change', 'blocked'] as const;
/** Why a case is `blocked`, when it is something Finalize can act on. */
export const QA_BLOCKED_REASONS = ['missing_test_data', 'login_refused', 'login_broken'] as const;
export type QaBlockedReason = (typeof QA_BLOCKED_REASONS)[number];
/** The reasons that name a test account. */
export type QaLoginBlockReason = Exclude<QaBlockedReason, 'missing_test_data'>;
/** What the QA agent reports about signing in with one account (qa-logins.ts). */
export const QA_SIGN_IN_RESULTS = ['signed_in', 'refused', 'broken'] as const;
export type QaSignInResult = (typeof QA_SIGN_IN_RESULTS)[number];
/** Limit of the description of what is missing. */
export const QA_MISSING_DATA_MAX = 2000;
export const QA_AUTO_RERUN_TRIGGERS = ['deployment', 'merge', 'fixes_merged'] as const;
const QA_SESSION_DELAY_MAX = 240;
const QA_SESSION_REQUEST_STATUSES = [
  'armed',
  'authoring',
  'waiting',
  'launching',
  'started',
  'failed',
] as const;
export const FINALIZE_QA_PLAN_STATUSES = ['drafting', 'plan', 'nothing_to_test', 'failed'] as const;
export type FinalizeQaPlanStatus = (typeof FINALIZE_QA_PLAN_STATUSES)[number];
/** Who decided: the drafting agent, the docs-and-tests rule, or (only stored) a copied card plan. */
const FINALIZE_QA_PLAN_SOURCES = ['card_plan', 'agent', 'rule'] as const;
export type FinalizeQaPlanSource = (typeof FINALIZE_QA_PLAN_SOURCES)[number];

const QA_RELEASE_SWEEP_DEFAULT_FEATURE_CAP = 20;
const QA_RELEASE_SWEEP_MAX_FEATURE_CAP = 200;
const QA_RELEASE_SWEEP_DEFAULT_TOKEN_BUDGET = 3_000_000;
const QA_RELEASE_SWEEP_MIN_TOKEN_BUDGET = 50_000;
const QA_RELEASE_SWEEP_MAX_TOKEN_BUDGET = 100_000_000;

/** Columns added to qa_results after it first shipped, for the db.ts migration. */
export const QA_RESULT_ADDED_COLUMNS = [
  `original_verdict TEXT CHECK (original_verdict IS NULL OR original_verdict IN (${QA_VERDICTS.map((v) => `'${v}'`).join(', ')}))`,
  'overridden_by TEXT',
  'overridden_at TEXT',
  'evidence TEXT CHECK (evidence IS NULL OR json_valid(evidence))',
  'missing_data TEXT',
  'login_block TEXT CHECK (login_block IS NULL OR json_valid(login_block))',
];

const inList = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');

export const QA_SCHEMA = `
  CREATE TABLE IF NOT EXISTS qa_plans (
    id                 TEXT PRIMARY KEY,
    project_id         TEXT NOT NULL,
    title              TEXT NOT NULL,
    goal               TEXT NOT NULL DEFAULT '',
    target_url         TEXT NOT NULL,
    epic_id            TEXT REFERENCES kanban_epics(id) ON DELETE SET NULL,
    card_id            TEXT REFERENCES kanban_cards(id) ON DELETE SET NULL,
    deploy_environment TEXT,
    status             TEXT NOT NULL DEFAULT 'new'
                       CHECK (status IN (${inList(QA_PLAN_STATUSES)})),
    approved_at        TEXT,
    approved_by        TEXT,
    approval_seq       INTEGER NOT NULL DEFAULT 0,
    approved_by_server INTEGER NOT NULL DEFAULT 0 CHECK (approved_by_server IN (0, 1)),
    signed_off_at      TEXT,
    signed_off_by      TEXT,
    auto_rerun         INTEGER NOT NULL DEFAULT 1 CHECK (auto_rerun IN (0, 1)),
    auto_fix           INTEGER NOT NULL DEFAULT 0 CHECK (auto_fix IN (0, 1)),
    max_iterations     INTEGER NOT NULL DEFAULT 5 CHECK (max_iterations >= 1),
    auto_rerun_trigger TEXT NOT NULL DEFAULT 'deployment'
                       CHECK (auto_rerun_trigger IN (${inList(QA_AUTO_RERUN_TRIGGERS)})),
    auto_rerun_branch  TEXT,
    auto_rerun_delay_minutes INTEGER NOT NULL DEFAULT 0
                       CHECK (auto_rerun_delay_minutes BETWEEN 0 AND 60),
    created_by         TEXT,
    authoring_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    kind               TEXT NOT NULL DEFAULT 'manual'
                       CHECK (kind IN (${inList(QA_PLAN_KINDS)})),
    created_at         TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at         TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_qa_plans_project_status ON qa_plans(project_id, status);
  CREATE INDEX IF NOT EXISTS idx_qa_plans_epic ON qa_plans(epic_id) WHERE epic_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_qa_plans_card ON qa_plans(card_id) WHERE card_id IS NOT NULL;

  CREATE TABLE IF NOT EXISTS qa_cases (
    id         TEXT PRIMARY KEY,
    plan_id    TEXT NOT NULL REFERENCES qa_plans(id) ON DELETE CASCADE,
    position   INTEGER NOT NULL DEFAULT 0,
    title      TEXT NOT NULL,
    steps      TEXT NOT NULL DEFAULT '',
    expected   TEXT NOT NULL DEFAULT '',
    version    INTEGER NOT NULL DEFAULT 1,
    feature_id TEXT,
    covers     TEXT,
    screen_size TEXT NOT NULL DEFAULT 'desktop',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_qa_cases_plan_position ON qa_cases(plan_id, position, id);

  CREATE TABLE IF NOT EXISTS qa_runs (
    id          TEXT PRIMARY KEY,
    plan_id     TEXT NOT NULL REFERENCES qa_plans(id) ON DELETE CASCADE,
    iteration   INTEGER NOT NULL CHECK (iteration >= 1),
    scope       TEXT NOT NULL DEFAULT 'full' CHECK (scope IN (${inList(QA_RUN_SCOPES)})),
    status      TEXT NOT NULL DEFAULT 'queued' CHECK (status IN (${inList(QA_RUN_STATUSES)})),
    session_id  TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    approval_seq INTEGER NOT NULL,
    case_ids    TEXT CHECK (case_ids IS NULL OR json_valid(case_ids)),
    preview_session_id TEXT,
    finalize_environment_id TEXT,
    head_sha    TEXT,
    auto_rerun_state TEXT,
    predates_video INTEGER NOT NULL DEFAULT 0 CHECK (predates_video IN (0, 1)),
    started_by  TEXT,
    started_at  TEXT,
    finished_at TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (plan_id, iteration)
  );
  CREATE INDEX IF NOT EXISTS idx_qa_runs_session ON qa_runs(session_id) WHERE session_id IS NOT NULL;

  CREATE TABLE IF NOT EXISTS qa_results (
    id                      TEXT PRIMARY KEY,
    run_id                  TEXT NOT NULL REFERENCES qa_runs(id) ON DELETE CASCADE,
    case_id                 TEXT NOT NULL REFERENCES qa_cases(id) ON DELETE CASCADE,
    case_version            INTEGER NOT NULL,
    verdict                 TEXT NOT NULL CHECK (verdict IN (${inList(QA_VERDICTS)})),
    actual                  TEXT NOT NULL DEFAULT '',
    notes                   TEXT NOT NULL DEFAULT '',
    screenshot_artifact_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(screenshot_artifact_ids)),
    finding_card_id         TEXT REFERENCES kanban_cards(id) ON DELETE SET NULL,
    original_verdict        TEXT CHECK (original_verdict IS NULL OR original_verdict IN (${inList(QA_VERDICTS)})),
    overridden_by           TEXT,
    overridden_at           TEXT,
    evidence                TEXT CHECK (evidence IS NULL OR json_valid(evidence)),
    missing_data            TEXT,
    login_block             TEXT CHECK (login_block IS NULL OR json_valid(login_block)),
    created_at              TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at              TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (run_id, case_id)
  );
  CREATE INDEX IF NOT EXISTS idx_qa_results_case ON qa_results(case_id);
  CREATE INDEX IF NOT EXISTS idx_qa_results_finding_card
    ON qa_results(finding_card_id) WHERE finding_card_id IS NOT NULL;

  CREATE TABLE IF NOT EXISTS qa_environments (
    id         TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    name       TEXT NOT NULL,
    base_url   TEXT NOT NULL DEFAULT '',
    notes      TEXT NOT NULL DEFAULT '',
    accounts   TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(accounts)),
    is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
    purpose    TEXT NOT NULL DEFAULT 'deployed'
               CHECK (purpose IN (${inList(QA_ENVIRONMENT_PURPOSES)})),
    position   INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_qa_environments_project
    ON qa_environments(project_id, position, id);

  CREATE TABLE IF NOT EXISTS qa_project_settings (
    project_id            TEXT PRIMARY KEY,
    auto_qa_delay_minutes INTEGER NOT NULL DEFAULT 0
                          CHECK (auto_qa_delay_minutes BETWEEN 0 AND ${QA_SESSION_DELAY_MAX}),
    updated_at            TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS qa_session_requests (
    session_id           TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    project_id           TEXT NOT NULL,
    status               TEXT NOT NULL
                         CHECK (status IN (${inList(QA_SESSION_REQUEST_STATUSES)})),
    requested_by         TEXT,
    plan_id              TEXT REFERENCES qa_plans(id) ON DELETE SET NULL,
    authoring_session_id TEXT,
    run_id               TEXT,
    due_at               INTEGER,
    error                TEXT,
    created_at           TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at           TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_qa_session_requests_project
    ON qa_session_requests(project_id, status);

  CREATE TABLE IF NOT EXISTS finalize_qa_plans (
    family_run_id       TEXT PRIMARY KEY,
    project_id          TEXT NOT NULL,
    session_id          TEXT,
    status              TEXT NOT NULL
                        CHECK (status IN (${inList(FINALIZE_QA_PLAN_STATUSES)})),
    source              TEXT CHECK (source IS NULL OR source IN (${inList(FINALIZE_QA_PLAN_SOURCES)})),
    plan_id             TEXT REFERENCES qa_plans(id) ON DELETE SET NULL,
    copied_from_plan_id TEXT,
    omitted_cases       INTEGER NOT NULL DEFAULT 0,
    reason              TEXT,
    head_sha            TEXT NOT NULL,
    diff_fingerprint    TEXT,
    drafting_session_id TEXT,
    created_at          TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_finalize_qa_plans_drafting
    ON finalize_qa_plans(created_at) WHERE status = 'drafting';

  CREATE TABLE IF NOT EXISTS qa_release_sweep_settings (
    project_id   TEXT PRIMARY KEY,
    auto_fix     INTEGER NOT NULL DEFAULT 0 CHECK (auto_fix IN (0, 1)),
    feature_cap  INTEGER NOT NULL DEFAULT ${QA_RELEASE_SWEEP_DEFAULT_FEATURE_CAP}
                 CHECK (feature_cap BETWEEN 1 AND ${QA_RELEASE_SWEEP_MAX_FEATURE_CAP}),
    token_budget INTEGER NOT NULL DEFAULT ${QA_RELEASE_SWEEP_DEFAULT_TOKEN_BUDGET}
                 CHECK (token_budget BETWEEN ${QA_RELEASE_SWEEP_MIN_TOKEN_BUDGET} AND ${QA_RELEASE_SWEEP_MAX_TOKEN_BUDGET}),
    updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS qa_release_sweep_targets (
    project_id  TEXT NOT NULL,
    environment TEXT NOT NULL,
    enabled     INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
    target_url  TEXT NOT NULL DEFAULT '',
    updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (project_id, environment)
  );

  CREATE TABLE IF NOT EXISTS qa_release_sweeps (
    id               TEXT PRIMARY KEY,
    project_id       TEXT NOT NULL,
    environment      TEXT NOT NULL,
    deployment_id    TEXT NOT NULL UNIQUE,
    deployment_ref   TEXT,
    target_url       TEXT NOT NULL,
    status           TEXT NOT NULL DEFAULT 'running'
                     CHECK (status IN (${inList(QA_RELEASE_SWEEP_STATUSES)})),
    plan_id          TEXT REFERENCES qa_plans(id) ON DELETE SET NULL,
    run_id           TEXT REFERENCES qa_runs(id) ON DELETE SET NULL,
    feature_total    INTEGER NOT NULL DEFAULT 0,
    feature_cap      INTEGER NOT NULL,
    token_budget     INTEGER NOT NULL,
    tokens_used      INTEGER NOT NULL DEFAULT 0,
    budget_exhausted INTEGER NOT NULL DEFAULT 0 CHECK (budget_exhausted IN (0, 1)),
    skipped          TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(skipped)),
    error            TEXT,
    created_at       TEXT NOT NULL DEFAULT (datetime('now')),
    finished_at      TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_qa_release_sweeps_project
    ON qa_release_sweeps(project_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_qa_release_sweeps_run
    ON qa_release_sweeps(run_id) WHERE run_id IS NOT NULL;
`;

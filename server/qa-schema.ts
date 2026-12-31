/**
 * QA DDL (primary DB).
 *
 * qa_plans: what is tested for one unmerged change (`finalize`, see
 * finalize/qa-plan-source.ts) or one readiness check (`readiness`). The server
 * makes and approves them. A `card` plan is the list of acceptance cases of a
 * card, or of a session without one, agreed before the change is built; see
 * card-acceptance-cases.ts, which owns the columns from `session_id` to
 * `draft_error`. They are empty for other kinds, except that the `decided_*`
 * columns of a `finalize` plan say who approved the cases copied into it. A `card` plan without a `case_state`
 * is no list yet: it only keeps the `draft_error` of a drafting that failed.
 * `drafting_session_id` is the hidden session of the latest drafting, without a
 * foreign key because it is claimed before that session exists. `status` is `new` until the first run and then
 * `in_progress`; it is written only through `qa-status.ts`. The kinds `manual` and
 * `release_sweep` and the status `done` belong to the plans of QA against deployed
 * servers, which `qa-old-data-removal.ts` deletes when the database is opened.
 *
 * qa_cases: the ordered case list, fixed once the plan is approved (editing a
 * `card` plan clears its approval). `covers` names
 * the acceptance criterion or changed behavior a drafted case proves, and
 * `feature_id` the feature-map entry it is about. `screen_size` is the screen the
 * host gives the browser for the case, one of QA_SCREEN_SIZES; read it with
 * `qaScreenSizeOf`. `origin` says where a case of a `finalize` plan comes from:
 * `approved`, copied from the acceptance cases agreed before the build, or `diff`,
 * written for the finished change; NULL on older rows and other kinds.
 *
 * qa_runs: one row per execution. `iteration` is 1-based and unique per plan.
 * `case_ids` is the JSON array of case ids in scope, in the order they are
 * tested, fixed when the run is queued; NULL on rows from before scope was
 * recorded. `finalize_environment_id` and `head_sha` name the environment the run
 * drives (`finalize_qa_environments`, not `qa_environments`) and the commit it was
 * booted at; NULL until the run is launched. One round of Finalize
 * QA is a `full` run and, when cases failed, a `failed_only` run in the same
 * environment: the second attempt at them. `agent_error` says why QA itself failed,
 * when the engine of its agent did, also in the sessions that replaced the first;
 * the cases it did not get to are then `blocked`.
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
 * `deployed` are deleted together with the old plans.
 *
 * finalize_qa_plans: what Finalize QA tests for one run family (a run and its
 * infra retries, keyed by the first run's id), so every fix round and retry
 * gets the same cases. `drafting` has a hidden QA session writing them;
 * `plan` has `plan_id`; `nothing_to_test` and `failed` hold `reason`.
 * `source` is `card_plan` when the plan starts with approved acceptance cases; its
 * `reason` then says why none were added for the rest of the change. Such a row
 * keeps `plan_id` while it is `drafting`, so the approved cases are never lost.
 * `diff_fingerprint` identifies the branch's own diff: a "nothing to test"
 * answer, and what was added to approved cases, only hold for the diff they were
 * given for. `drafting_session_id` has no
 * foreign key, because the purge deletes that session and the record stays.
 *
 * Nothing uses `qa_plans.target_url` (always empty), `qa_plans.epic_id` and
 * `qa_results.finding_card_id`. They stay because the previous release needs them
 * to open the database (see `qa-old-data-removal.ts`).
 *
 * Kanban / session links are ON DELETE SET NULL: deleting a card or session
 * must not erase QA history. Timestamps use `datetime('now')` like the kanban
 * tables.
 */
import { FINALIZE_QA_CASE_ORIGINS } from '../shared/utils/finalizeQa.js';
import {
  ACCEPTANCE_CASE_DECIDERS,
  ACCEPTANCE_CASE_STATES,
} from '../shared/utils/acceptanceCases.js';

export const QA_PLAN_KINDS = ['manual', 'release_sweep', 'finalize', 'readiness', 'card'] as const;
export type QaPlanKind = (typeof QA_PLAN_KINDS)[number];
const QA_PLAN_STATUSES = ['new', 'in_progress', 'done'] as const;
export const QA_ENVIRONMENT_PURPOSES = ['deployed', 'finalize'] as const;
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
export const FINALIZE_QA_PLAN_STATUSES = ['drafting', 'plan', 'nothing_to_test', 'failed'] as const;
export type FinalizeQaPlanStatus = (typeof FINALIZE_QA_PLAN_STATUSES)[number];
/** Who decided: the drafting agent, the docs-and-tests rule, or the approved acceptance cases. */
const FINALIZE_QA_PLAN_SOURCES = ['card_plan', 'agent', 'rule'] as const;
export type FinalizeQaPlanSource = (typeof FINALIZE_QA_PLAN_SOURCES)[number];

/** Columns added to qa_results after it first shipped, for the db.ts migration. */
export const QA_RESULT_ADDED_COLUMNS = [
  'evidence TEXT CHECK (evidence IS NULL OR json_valid(evidence))',
  'missing_data TEXT',
  'login_block TEXT CHECK (login_block IS NULL OR json_valid(login_block))',
];

const inList = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');

/** Columns added to qa_cases after it first shipped, for the db.ts migration. */
export const QA_CASE_ADDED_COLUMNS = [
  `origin TEXT CHECK (origin IS NULL OR origin IN (${inList(FINALIZE_QA_CASE_ORIGINS)}))`,
  // The `escaped_defects` link the Hub proposed the case for.
  'escaped_defect_id TEXT',
  // Records the drafting agent found the seed to lack, asked for before QA runs.
  'missing_data TEXT',
];

/**
 * The columns of `card` plans, also for the db.ts migration. None may be named
 * like a column `qa-old-data-removal.ts` drops. All are nullable or have a
 * default, so the previous release can still write plans.
 */
export const QA_PLAN_ADDED_COLUMNS = [
  'session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL',
  `case_state TEXT CHECK (case_state IS NULL OR case_state IN (${inList(ACCEPTANCE_CASE_STATES.filter((s) => s !== 'none'))}))`,
  'case_revision INTEGER NOT NULL DEFAULT 0',
  `decided_by TEXT CHECK (decided_by IS NULL OR decided_by IN (${inList(ACCEPTANCE_CASE_DECIDERS)}))`,
  'decided_by_user_id TEXT',
  'decided_at TEXT',
  'stale_at TEXT',
  'stale_reason TEXT',
  'no_cases_reason TEXT',
  'drafting_session_id TEXT',
  'draft_error TEXT',
  // The request the cases were made for; null when a described card says it.
  'request_key TEXT',
];

/**
 * Run after the columns exist. Triggers, so that no code path that writes a card
 * can skip them:
 *   - a changed description makes an approved or not-needed list stale. While a
 *     new draft of it is written only the decision goes, so the draft still lands;
 *   - a session's own list moves to the card the session is linked to, unless
 *     that card has a list, which then wins, or the session has another card.
 *     What a failed drafting left on the card is no list and makes way.
 * Dropped first, so that an existing database gets the current ones.
 */
export const QA_CARD_PLAN_SCHEMA = `
  CREATE UNIQUE INDEX IF NOT EXISTS idx_qa_plans_card_cases
    ON qa_plans(card_id) WHERE kind = 'card' AND card_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_qa_plans_session
    ON qa_plans(session_id) WHERE session_id IS NOT NULL;

  DROP TRIGGER IF EXISTS kanban_cards_stale_acceptance_cases;
  CREATE TRIGGER kanban_cards_stale_acceptance_cases
  AFTER UPDATE OF description ON kanban_cards
  FOR EACH ROW WHEN COALESCE(NEW.description, '') <> COALESCE(OLD.description, '')
  BEGIN
    UPDATE qa_plans
       SET case_state = CASE case_state WHEN 'drafting' THEN 'drafting' ELSE 'stale' END,
           stale_reason = 'description_changed',
           stale_at = datetime('now'), approved_at = NULL,
           decided_by = NULL, decided_by_user_id = NULL, decided_at = NULL,
           case_revision = case_revision + (case_state <> 'drafting'),
           updated_at = datetime('now')
     WHERE kind = 'card' AND card_id = NEW.id
       AND (case_state IN ('approved', 'not_needed')
            OR (case_state = 'drafting' AND decided_by IS NOT NULL));
  END;
${(
  [
    ['insert', 'INSERT'],
    ['link', 'UPDATE OF session_id'],
  ] as const
)
  .map(
    ([name, event]) => `
  DROP TRIGGER IF EXISTS kanban_cards_take_acceptance_cases_on_${name};
  CREATE TRIGGER kanban_cards_take_acceptance_cases_on_${name}
  AFTER ${event} ON kanban_cards
  FOR EACH ROW WHEN NEW.session_id IS NOT NULL
  BEGIN
    DELETE FROM qa_plans
     WHERE kind = 'card' AND card_id = NEW.id AND case_state IS NULL
       AND EXISTS (SELECT 1 FROM qa_plans
                    WHERE kind = 'card' AND card_id IS NULL AND session_id = NEW.session_id
                      AND case_state IS NOT NULL);
    UPDATE qa_plans
       SET card_id = NEW.id
     WHERE id = (SELECT id FROM qa_plans
                  WHERE kind = 'card' AND card_id IS NULL AND session_id = NEW.session_id
                    AND project_id = (SELECT project_id FROM kanban_boards WHERE id = NEW.board_id)
                  ORDER BY updated_at DESC, rowid DESC LIMIT 1)
       AND NOT EXISTS (SELECT 1 FROM qa_plans WHERE kind = 'card' AND card_id = NEW.id)
       AND NOT EXISTS (SELECT 1 FROM kanban_cards
                        WHERE session_id = NEW.session_id AND id <> NEW.id);
  END;`,
  )
  .join('\n')}
`;

/** Whether a session's first build turn went ahead or is held for its cases (`session-case-holds.ts`). */
export const SESSION_CASE_GATES_SCHEMA = `
  CREATE TABLE IF NOT EXISTS session_case_gates (
    session_id TEXT PRIMARY KEY,
    status TEXT NOT NULL CHECK (status IN ('holding', 'released', 'dropped', 'passed')),
    held_message_id TEXT,
    held_flags TEXT,
    failures INTEGER NOT NULL DEFAULT 0,
    asked TEXT,
    waived_key TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
  );
`;

/** Sessions from before the table that already had a turn never get held. */
export const SESSION_CASE_GATES_BACKFILL = `
  INSERT OR IGNORE INTO session_case_gates (session_id, status)
  SELECT id, 'passed' FROM sessions
   WHERE id IN (SELECT session_id FROM messages WHERE role = 'assistant')
      OR id IN (SELECT session_id FROM active_tasks)
`;

export const QA_SCHEMA = `
  CREATE TABLE IF NOT EXISTS qa_plans (
    id                 TEXT PRIMARY KEY,
    project_id         TEXT NOT NULL,
    title              TEXT NOT NULL,
    goal               TEXT NOT NULL DEFAULT '',
    target_url         TEXT NOT NULL,
    epic_id            TEXT REFERENCES kanban_epics(id) ON DELETE SET NULL,
    card_id            TEXT REFERENCES kanban_cards(id) ON DELETE SET NULL,
    status             TEXT NOT NULL DEFAULT 'new'
                       CHECK (status IN (${inList(QA_PLAN_STATUSES)})),
    approved_at        TEXT,
    approval_seq       INTEGER NOT NULL DEFAULT 0,
    created_by         TEXT,
    kind               TEXT NOT NULL DEFAULT 'manual'
                       CHECK (kind IN (${inList(QA_PLAN_KINDS)})),
    created_at         TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at         TEXT NOT NULL DEFAULT (datetime('now')),
    ${QA_PLAN_ADDED_COLUMNS.join(',\n    ')}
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
    ${QA_CASE_ADDED_COLUMNS.join(',\n    ')},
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
    finalize_environment_id TEXT,
    head_sha    TEXT,
    agent_error TEXT,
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
    notes      TEXT NOT NULL DEFAULT '',
    accounts   TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(accounts)),
    purpose    TEXT NOT NULL DEFAULT 'deployed'
               CHECK (purpose IN (${inList(QA_ENVIRONMENT_PURPOSES)})),
    position   INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_qa_environments_project
    ON qa_environments(project_id, position, id);

  CREATE TABLE IF NOT EXISTS finalize_qa_plans (
    family_run_id       TEXT PRIMARY KEY,
    project_id          TEXT NOT NULL,
    session_id          TEXT,
    status              TEXT NOT NULL
                        CHECK (status IN (${inList(FINALIZE_QA_PLAN_STATUSES)})),
    source              TEXT CHECK (source IS NULL OR source IN (${inList(FINALIZE_QA_PLAN_SOURCES)})),
    plan_id             TEXT REFERENCES qa_plans(id) ON DELETE SET NULL,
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
`;

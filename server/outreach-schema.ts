/**
 * What the outreach agent of each self-running project wrote and what became of it
 * (`outreach.ts`, `outreach-send.ts`):
 *
 *   outreach_runs       one row per time it ran
 *   outreach_epics      epics that were seen complete, and the run that followed
 *   outreach_projects   since when the schedule counts
 *   outreach_drafts     the drafts
 *   outreach_contacts   everybody the project wrote to or must not write to, for good
 *   outreach_refusals   what the Hub refused the agent, for the report
 *   outreach_pages      the cards it filed about pages for the app's site
 *
 * Leaf module (shared constants only) so `db.ts` can apply it. Times are epoch ms.
 */
import {
  OUTREACH_STATES,
  type OutreachKind,
  type OutreachRunState,
  type OutreachState,
} from '../shared/utils/outreach.js';

export interface OutreachRunRow {
  id: string;
  project_id: string;
  trigger: 'epic_completed' | 'schedule';
  state: OutreachRunState;
  session_id: string | null;
  nothing_reason: string | null;
  problem: string | null;
  attempts: number;
  retry_at: number;
  /** Time of this attempt in which the Hub was up and automatic work not held. */
  active_ms: number;
  /** JSON (`PlanningEnd`). */
  ended_json: string | null;
  /** JSON: told to the owner until it is in their inbox. */
  notice: string | null;
  created_at: number;
  ended_at: number | null;
}

export interface OutreachDraftRow {
  id: string;
  project_id: string;
  run_id: string | null;
  kind: OutreachKind;
  state: OutreachState;
  revision: number;
  /** JSON (`OutreachTarget`). */
  target_json: string;
  reason: string;
  subject: string;
  body: string;
  /** JSON (`OutreachRules`). */
  rules_json: string | null;
  /** JSON (`OutreachForm`). */
  form_json: string | null;
  campaign: string;
  detail: string | null;
  /** The Hub will not try (again): only a person can send it now. */
  person_only: number;
  /** User id, or `setting` when the owner lets this kind go out without asking. */
  approved_by: string | null;
  /** Whom automatic work ran as then. Their mailbox is the only one it may leave from. */
  approved_for: string | null;
  /** The Google account it was approved to go out from, and its address. Null: an announcement. */
  approved_account: string | null;
  approved_from: string | null;
  /** JSON (`OutreachLapse`): an approval that does not count any more. Only a person releases it. */
  lapse_json: string | null;
  approval_id: string | null;
  asked_for: string | null;
  /** The Google account the request names. */
  asked_account: string | null;
  /** Set before anything can leave, and cleared only when it surely did not. */
  sending_at: number | null;
  /** When it last left or may have left, for the daily limit. */
  tried_at: number | null;
  attempts: number;
  retry_at: number;
  sent_at: number | null;
  sent_from: string | null;
  /** Where a person says it can be seen. */
  sent_url: string | null;
  message_id: string | null;
  thread_id: string | null;
  announcement_id: string | null;
  result: string | null;
  replied_at: number | null;
  replies_read_at: number | null;
  created_at: number;
  decided_at: number | null;
}

export interface OutreachContactRow {
  project_id: string;
  /** The address without what can vary for one mailbox. */
  address_key: string;
  name_key: string;
  draft_id: string | null;
  messaged_at: number | null;
  /** They answered, or asked not to be contacted. */
  opted_out_at: number | null;
}

export const OUTREACH_SCHEMA = `
  CREATE TABLE IF NOT EXISTS outreach_runs (
    id             TEXT PRIMARY KEY,
    project_id     TEXT NOT NULL,
    trigger        TEXT NOT NULL CHECK (trigger IN ('epic_completed','schedule')),
    state          TEXT NOT NULL CHECK (state IN ('drafting','done','nothing','failed')),
    session_id     TEXT,
    nothing_reason TEXT,
    problem        TEXT,
    attempts       INTEGER NOT NULL DEFAULT 0,
    retry_at       INTEGER NOT NULL DEFAULT 0,
    active_ms      INTEGER NOT NULL DEFAULT 0,
    ended_json     TEXT,
    notice         TEXT,
    created_at     INTEGER NOT NULL,
    ended_at       INTEGER
  );
  CREATE INDEX IF NOT EXISTS outreach_runs_project ON outreach_runs(project_id, created_at);
  CREATE UNIQUE INDEX IF NOT EXISTS outreach_runs_open
    ON outreach_runs(project_id) WHERE state = 'drafting';
  CREATE INDEX IF NOT EXISTS outreach_runs_session ON outreach_runs(session_id);
  CREATE TABLE IF NOT EXISTS outreach_epics (
    epic_id      TEXT PRIMARY KEY,
    project_id   TEXT NOT NULL,
    completed_at INTEGER NOT NULL,
    run_id       TEXT
  );
  CREATE TABLE IF NOT EXISTS outreach_projects (
    project_id TEXT PRIMARY KEY,
    since      INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS outreach_drafts (
    id              TEXT PRIMARY KEY,
    project_id      TEXT NOT NULL,
    run_id          TEXT,
    kind            TEXT NOT NULL CHECK (kind IN
                    ('community_post','message','directory','announcement')),
    state           TEXT NOT NULL CHECK (state IN (${OUTREACH_STATES.map((s) => `'${s}'`).join(',')})),
    revision        INTEGER NOT NULL DEFAULT 1,
    target_json     TEXT NOT NULL,
    reason          TEXT NOT NULL,
    subject         TEXT NOT NULL DEFAULT '',
    body            TEXT NOT NULL,
    rules_json      TEXT,
    form_json       TEXT,
    campaign        TEXT NOT NULL,
    detail          TEXT,
    person_only     INTEGER NOT NULL DEFAULT 0,
    approved_by     TEXT,
    approved_for    TEXT,
    approved_account TEXT,
    approved_from   TEXT,
    lapse_json      TEXT,
    approval_id     TEXT,
    asked_for       TEXT,
    asked_account   TEXT,
    sending_at      INTEGER,
    tried_at        INTEGER,
    attempts        INTEGER NOT NULL DEFAULT 0,
    retry_at        INTEGER NOT NULL DEFAULT 0,
    sent_at         INTEGER,
    sent_from       TEXT,
    sent_url        TEXT,
    message_id      TEXT,
    thread_id       TEXT,
    announcement_id TEXT,
    result          TEXT,
    replied_at      INTEGER,
    replies_read_at INTEGER,
    created_at      INTEGER NOT NULL,
    decided_at      INTEGER
  );
  CREATE INDEX IF NOT EXISTS outreach_drafts_project ON outreach_drafts(project_id, created_at);
  CREATE TABLE IF NOT EXISTS outreach_contacts (
    project_id   TEXT NOT NULL,
    address_key  TEXT NOT NULL,
    name_key     TEXT NOT NULL,
    draft_id     TEXT,
    messaged_at  INTEGER,
    opted_out_at INTEGER,
    PRIMARY KEY (project_id, address_key)
  );
  CREATE TABLE IF NOT EXISTS outreach_refusals (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    run_id     TEXT,
    what       TEXT NOT NULL,
    reason     TEXT NOT NULL,
    at         INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS outreach_refusals_project ON outreach_refusals(project_id, at);
  CREATE TABLE IF NOT EXISTS outreach_pages (
    card_id    TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    run_id     TEXT,
    created_at INTEGER NOT NULL
  );
`;

/** Columns an older `outreach_drafts` lacks. */
export const OUTREACH_DRAFT_COLUMNS = [
  'approved_account',
  'approved_from',
  'lapse_json',
  'asked_account',
  'sent_url',
] as const;

/**
 * What the product owner of each self-running project did (`product-owner.ts`):
 *
 *   product_owner_runs       one row per time it planned, with the written case of its
 *                            epic and what became of the epic's measure
 *   product_owner_epics      the agent-started epics that were seen complete, and the run
 *                            that followed. A completion the Hub was down for is found too
 *   product_owner_projects   since when the schedule counts, for a project without a run
 *
 * Leaf module (no runtime imports) so `db.ts` can apply it.
 */
import type { ProductRunState } from '../shared/utils/productOwner.js';

export interface ProductRunRow {
  id: string;
  project_id: string;
  trigger: 'epic_completed' | 'schedule';
  state: ProductRunState;
  /** The planning session, which later manages the epic. */
  session_id: string | null;
  epic_id: string | null;
  approval_id: string | null;
  /** JSON (`ProductCase`). Handed in while planning, judged when the turn ends. */
  case_json: string | null;
  /** JSON (`GoalMeasure`): the measure as the goals had it. */
  measure_json: string | null;
  /** Why there is nothing to build, handed in instead of a case. */
  nothing_reason: string | null;
  /** JSON (`LeftOutItem[]`): what is broken and may stay so, handed in with that reason. */
  left_out_json: string;
  /** JSON (`RequiredItems`): what the plan has to contain or give a reason for. */
  required_json: string;
  /** JSON (`EpicReview[]`): results that became known with this run. */
  reviews_json: string;
  /** JSON (`PlanningEnd`). */
  ended_json: string | null;
  /** What was wrong with the last attempt. */
  problem: string | null;
  attempts: number;
  /** Epoch ms, as all times here. */
  retry_at: number;
  /** Time of this attempt in which the Hub was up and automatic work not held. */
  active_ms: number;
  /** The measure when the epic started. */
  measure_before: number | null;
  /** When that was read, which can be the day before. Null in rows from before it was kept. */
  measure_before_at: number | null;
  /** What it is of (`GoalMeasureResult.basis`). */
  measure_before_basis: string | null;
  epic_started_at: number | null;
  epic_shipped_at: number | null;
  /** JSON (`EpicReview`) of this run's own epic. */
  result_json: string | null;
  /** JSON: told to the owner until it is in their inbox. */
  notice: string | null;
  created_at: number;
  ended_at: number | null;
}

export const PRODUCT_OWNER_SCHEMA = `
  CREATE TABLE IF NOT EXISTS product_owner_runs (
    id              TEXT PRIMARY KEY,
    project_id      TEXT NOT NULL,
    trigger         TEXT NOT NULL CHECK (trigger IN ('epic_completed','schedule')),
    state           TEXT NOT NULL CHECK (state IN
                    ('planning','starting','waiting','started','nothing_to_do','denied','failed')),
    session_id      TEXT,
    epic_id         TEXT,
    approval_id     TEXT,
    case_json       TEXT,
    measure_json    TEXT,
    nothing_reason  TEXT,
    left_out_json   TEXT NOT NULL DEFAULT '[]',
    required_json   TEXT NOT NULL DEFAULT '{}',
    reviews_json    TEXT NOT NULL DEFAULT '[]',
    ended_json      TEXT,
    problem         TEXT,
    attempts        INTEGER NOT NULL DEFAULT 0,
    retry_at        INTEGER NOT NULL DEFAULT 0,
    active_ms       INTEGER NOT NULL DEFAULT 0,
    measure_before  REAL,
    measure_before_at INTEGER,
    measure_before_basis TEXT,
    epic_started_at INTEGER,
    epic_shipped_at INTEGER,
    result_json     TEXT,
    notice          TEXT,
    created_at      INTEGER NOT NULL,
    ended_at        INTEGER
  );
  CREATE INDEX IF NOT EXISTS product_owner_runs_project
    ON product_owner_runs(project_id, created_at);
  CREATE UNIQUE INDEX IF NOT EXISTS product_owner_runs_open
    ON product_owner_runs(project_id) WHERE state IN ('planning','starting','waiting');
  CREATE INDEX IF NOT EXISTS product_owner_runs_session ON product_owner_runs(session_id);
  CREATE TABLE IF NOT EXISTS product_owner_epics (
    epic_id      TEXT PRIMARY KEY,
    project_id   TEXT NOT NULL,
    completed_at INTEGER NOT NULL,
    run_id       TEXT
  );
  CREATE TABLE IF NOT EXISTS product_owner_projects (
    project_id TEXT PRIMARY KEY,
    since      INTEGER NOT NULL
  );
`;

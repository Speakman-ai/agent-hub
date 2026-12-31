/**
 * signal_cards: which card stands for which production signal.
 *
 * A signal is (project_id, source, source_id). Each card filed for it is a row,
 * and so is a signal whose first card was held back. The row with `is_current`
 * is the one a new occurrence goes to; there is at most one, which is what keeps
 * two occurrences at the same moment from filing two cards. `filed_at` counts
 * toward the daily limit and stays when the card is deleted.
 *
 * `session_pending` is set while the card waits for the Hub to start its
 * session, and `session_id` names the session the Hub started, also after the
 * card went to another one (`kanban_cards.session_id`). `held_reason` is
 * a SIGNAL_HELD_REASONS value. Times are epoch milliseconds.
 *
 * `card_moved_at` is when the card last changed column or was deleted, kept by
 * triggers because any code path may do that. A move also ends a hold on filing
 * another card, which was about the column the card was in.
 */
import { SIGNAL_SOURCES } from '../../shared/utils/signals.js';
import {
  ESCAPED_DEFECT_CONFIDENCES,
  ESCAPED_DEFECT_KINDS,
  ESCAPED_DEFECT_MATCHES,
  ESCAPED_DEFECT_STATES,
} from '../../shared/utils/escapedDefects.js';

const NOW_MS = "CAST(strftime('%s', 'now') AS INTEGER) * 1000";

export const SIGNAL_CARDS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS signal_cards (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN (${SIGNAL_SOURCES.map((s) => `'${s}'`).join(', ')})),
    source_id TEXT NOT NULL,
    title TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 1,
    first_seen_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    is_current INTEGER NOT NULL DEFAULT 1,
    card_id TEXT REFERENCES kanban_cards(id) ON DELETE SET NULL,
    previous_card_id TEXT REFERENCES kanban_cards(id) ON DELETE SET NULL,
    filed_at INTEGER,
    card_moved_at INTEGER,
    session_pending INTEGER NOT NULL DEFAULT 0,
    session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    held_reason TEXT,
    held_detail TEXT,
    last_comment_at INTEGER,
    resolved_at INTEGER,
    resolve_comment_at INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_signal_cards_current
    ON signal_cards(project_id, source, source_id) WHERE is_current = 1;
  CREATE INDEX IF NOT EXISTS idx_signal_cards_list
    ON signal_cards(project_id, last_seen_at, id) WHERE is_current = 1;
  CREATE INDEX IF NOT EXISTS idx_signal_cards_filed ON signal_cards(project_id, filed_at);
  CREATE INDEX IF NOT EXISTS idx_signal_cards_card ON signal_cards(card_id);
  CREATE INDEX IF NOT EXISTS idx_signal_cards_previous ON signal_cards(previous_card_id);
  CREATE INDEX IF NOT EXISTS idx_signal_cards_session ON signal_cards(session_id);
  CREATE INDEX IF NOT EXISTS idx_signal_cards_pending
    ON signal_cards(project_id, filed_at) WHERE session_pending = 1;

  CREATE TRIGGER IF NOT EXISTS trg_signal_cards_card_moved
  AFTER UPDATE OF column_id ON kanban_cards
  FOR EACH ROW WHEN NEW.column_id <> OLD.column_id
  BEGIN
    UPDATE signal_cards SET card_moved_at = ${NOW_MS} WHERE card_id = NEW.id;
    UPDATE signal_cards SET held_reason = NULL, held_detail = NULL
     WHERE card_id = NEW.id AND held_reason IN ('card_cancelled', 'daily_limit');
  END;
  CREATE TRIGGER IF NOT EXISTS trg_signal_cards_card_deleted
  BEFORE DELETE ON kanban_cards
  FOR EACH ROW
  BEGIN
    UPDATE signal_cards SET card_moved_at = ${NOW_MS} WHERE card_id = OLD.id;
  END;
`;

const inList = (values: readonly string[]): string => values.map((v) => `'${v}'`).join(', ');

/**
 * escaped_defects: which merged card probably caused a production defect.
 *
 * The defect is (project_id, defect_kind, defect_id): a `signal_cards` row, a
 * rollback deployment, or a revert commit. It is matched once; a defect with any
 * row is never matched again, so a link a person removed or replaced stays that
 * way. `evidence` is a `DefectEvidence` (escaped-defects.ts), cleaned.
 *
 * `cause_*` is copied when the link is made, and the card ids have no foreign key:
 * the record counts in the stats after the card or its session is deleted.
 * `cause_files` and `cause_features` are what the merged change touched; the files
 * are null when git could not say. `proposed_case` is the acceptance case proposed for
 * the defect, on the link it was made for, and `proposed_as` where it is: in the list
 * of the defect's card (`case`), waiting there for a person to add it because the list
 * was decided (`pending`), turned down by one (`dismissed`), or, without such a card,
 * only in a comment on the cause (`comment`).
 * Times are epoch milliseconds.
 */
export const ESCAPED_DEFECTS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS escaped_defects (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    defect_kind TEXT NOT NULL CHECK (defect_kind IN (${inList(ESCAPED_DEFECT_KINDS)})),
    defect_id TEXT NOT NULL,
    defect_card_id TEXT,
    defect_title TEXT NOT NULL,
    defect_seen_at INTEGER NOT NULL,
    evidence TEXT NOT NULL CHECK (json_valid(evidence)),
    cause_card_id TEXT NOT NULL,
    cause_pr_url TEXT,
    cause_run_id TEXT,
    cause_session_id TEXT,
    cause_agent_id TEXT,
    cause_merged_at INTEGER,
    cause_files TEXT CHECK (cause_files IS NULL OR json_valid(cause_files)),
    cause_features TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(cause_features)),
    matched_by TEXT NOT NULL CHECK (matched_by IN (${inList(ESCAPED_DEFECT_MATCHES)})),
    confidence TEXT NOT NULL CHECK (confidence IN (${inList(ESCAPED_DEFECT_CONFIDENCES)})),
    state TEXT NOT NULL DEFAULT 'unconfirmed' CHECK (state IN (${inList(ESCAPED_DEFECT_STATES)})),
    decided_by_user_id TEXT,
    decided_at INTEGER,
    proposed_case TEXT CHECK (proposed_case IS NULL OR json_valid(proposed_case)),
    proposed_as TEXT CHECK (proposed_as IS NULL
      OR proposed_as IN ('case', 'pending', 'dismissed', 'comment')),
    created_at INTEGER NOT NULL,
    UNIQUE (project_id, defect_kind, defect_id, cause_card_id)
  );
  CREATE INDEX IF NOT EXISTS idx_escaped_defects_seen
    ON escaped_defects(project_id, defect_seen_at, id);
  CREATE INDEX IF NOT EXISTS idx_escaped_defects_cause ON escaped_defects(cause_card_id);
  CREATE INDEX IF NOT EXISTS idx_escaped_defects_card
    ON escaped_defects(defect_card_id) WHERE defect_card_id IS NOT NULL;
`;

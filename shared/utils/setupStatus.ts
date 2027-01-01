/**
 * `GET /api/projects/:projectId/setup-status`: what a self-running project has
 * set up and what is missing. The wire format, and the words web, mobile and the
 * server use for it.
 */
import {
  SETUP_AGENT_STOP_REASONS,
  SETUP_HUB_STOP_REASONS,
  type SetupStatus,
  type SetupStopReason,
} from './setupRecord.js';

/**
 * `ready`: it exists, and no check the Hub has on record says it is broken.
 * `missing`: it does not exist, or exists only in part.
 * `failing`: it exists and its last real check failed, or it could not be read.
 * `unknown`: the Hub looked and could not tell whether it is there and works.
 * `not_needed`: somebody recorded that it does not apply to this project.
 */
export const SETUP_ITEM_STATES = ['ready', 'missing', 'failing', 'unknown', 'not_needed'] as const;
export type SetupItemState = (typeof SETUP_ITEM_STATES)[number];

export const SETUP_ITEM_STATE_LABELS: Record<SetupItemState, string> = {
  ready: 'Ready',
  missing: 'Missing',
  failing: 'Failing',
  unknown: 'Unknown',
  not_needed: 'Not needed',
};

/** The latest unattended setup run of an item. */
export interface SetupItemRun {
  status: SetupStatus;
  /** Null unless stopped. */
  reason: SetupStopReason | null;
  /** The reason in full, such as the question that was asked. */
  detail: string | null;
  sessionId: string;
  agentId: string;
  startedAt: string;
  endedAt: string | null;
  /** When its change reached the default branch, or null. */
  mergedAt: string | null;
}

export interface SetupStatusItem {
  /** Such as `finalize_checks`. */
  id: string;
  label: string;
  state: SetupItemState;
  /** One line, for people. */
  reason: string;
  /** ISO time the Hub last worked this row out. */
  checkedAt: string;
  /**
   * How to start its setup session: a POST to `/api/projects/:projectId/<path>`.
   * Null when there is none, none would help, or one is at work.
   */
  start: {
    path: string;
    /** `{"unattended": true}` works too: the session then asks nothing. */
    unattended: boolean;
  } | null;
  /** Null when no unattended run was made, or the item has none. */
  lastRun: SetupItemRun | null;
}

export interface SetupStatusWire {
  projectId: string;
  /** Whether this caller may start setup sessions. */
  canStart: boolean;
  items: SetupStatusItem[];
}

export const SETUP_STATUS_COPY = {
  title: 'Setup',
  hint: 'What this project has set up and what is missing.',
  start: 'Set up',
  startUnattended: 'Set up without questions',
  startUnattendedHint:
    'Set up without questions: the agent decides from the repository, and stops when it cannot.',
  readOnly: 'Only an Admin or Owner can start a setup.',
  loadFailed: 'The setup status could not be loaded.',
} as const;

const STOP_REASONS: Record<SetupStopReason, string> = {
  ...SETUP_AGENT_STOP_REASONS,
  ...SETUP_HUB_STOP_REASONS,
};

/** What the last run adds to a row in this state, or null when it adds nothing. */
export function setupRunNote(state: SetupItemState, run: SetupItemRun | null): string | null {
  if (!run) return null;
  switch (run.status) {
    case 'running':
      return 'A setup session is working on it.';
    case 'finalizing':
      return 'A setup change is going through Finalize.';
    case 'stopped':
      if (state !== 'missing' && state !== 'failing') return null;
      return `The last setup run stopped: ${
        run.reason ? STOP_REASONS[run.reason] : 'no reason was given.'
      }`;
    case 'complete':
      return state === 'missing' ? 'A setup run finished earlier.' : null;
  }
}

/** The stopped run's own words, shown under the reason of a row that is not set up. */
export function setupRunDetail(item: SetupStatusItem): string | null {
  const open = item.state === 'missing' || item.state === 'failing';
  return open && item.lastRun?.status === 'stopped' ? item.lastRun.detail : null;
}

export const setupCheckedText = (item: SetupStatusItem): string =>
  `Checked ${item.checkedAt.slice(0, 10)} ${item.checkedAt.slice(11, 16)} UTC`;

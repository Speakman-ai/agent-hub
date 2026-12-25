/**
 * The guided "Set up QA" session: the wire format of
 * `/api/projects/:projectId/qa-setup` and the words web and mobile use.
 */

/**
 * `waiting_for_merge`: a person agreed to turn QA on, and the setup work has not
 * reached the default branch. `checking`: it has, and the default branch is being
 * checked because the session's own result does not count there. `failed`: QA was
 * not turned on, and `message` says why.
 */
export type QaTurnOnStatus = 'waiting_for_merge' | 'checking' | 'failed';

export interface QaTurnOn {
  status: QaTurnOnStatus;
  /** The setup session whose work has to be merged. */
  sessionId: string;
  /** Both null once the session is gone. */
  sessionName: string | null;
  agentId: string | null;
  /** Set for `failed`. */
  message: string | null;
  updatedAt: number;
}

export interface QaSetupState {
  /** Recorded when QA does not apply, such as a library without a web interface. */
  notApplicable: { reason: string; at: number } | null;
  /** A turn-on that is still to come, or that did not work out. Null once QA is on. */
  turnOn: QaTurnOn | null;
}

/** `GET` and `PUT /api/projects/:projectId/qa-setup/link`, for the person who asks. */
export interface QaSetupLink {
  /** They may start guided setup. */
  mayStart: boolean;
  /** Hidden from session timelines for everyone in the project. */
  hidden: boolean;
  /**
   * Show "Set up QA" where a Finalize run skipped QA: they may start it, it is
   * not hidden, QA is on and applies, and its setup still misses something.
   */
  offered: boolean;
}

export const QA_SETUP_LINK_TEXT = {
  start: 'Set up QA',
  hide: 'Hide this link for the project',
  hidden: 'The "Set up QA" link is hidden in session timelines.',
  show: 'Show it again',
} as const;

/** `qa_update` broadcast action sent when the state above changes. */
export const QA_SETUP_EVENT_ACTION = 'setup_updated';

/**
 * Whether a newly added project is offered setup now. `after_merge`: its app was
 * seen running in a session, and setup can start once that is merged.
 */
export type QaSetupOffer = 'ready' | 'after_merge' | null;

/** What the offer says: what setup does, and that it can wait. */
export const QA_SETUP_OFFER_TEXT: Record<NonNullable<QaSetupOffer>, string> = {
  ready:
    'An agent can prepare this project so that every change is tested in the running app before it is pushed, now or later under Finalize CI.',
  after_merge:
    "Once this app's first changes are merged, an agent can prepare it so that every later change is tested in the running app before it is pushed.",
};

/** Error code when setup is started for a project QA does not apply to. */
export const QA_NOT_APPLICABLE_CODE = 'qa_not_applicable';

export const QA_SETUP_INTRO =
  'An agent gets the project ready: starting the app, test data, test logins, and a check that it all works. You answer a few questions and review one change.';

/** One line on a turn-on, or null when there is none. */
export function qaTurnOnLine(turnOn: QaTurnOn | null): string | null {
  switch (turnOn?.status) {
    case 'waiting_for_merge':
      return `QA turns on in advisory mode when the changes of "${turnOn.sessionName ?? 'the setup session'}" are merged.`;
    case 'checking':
      return 'The setup is merged. QA turns on once the default branch passes the readiness check.';
    case 'failed':
      return `QA was not turned on. ${turnOn.message ?? ''}`.trim();
    default:
      return null;
  }
}

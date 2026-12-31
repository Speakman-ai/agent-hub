/**
 * What an unattended setup session (`server/unattended-setup.ts`) leaves on a
 * self-running project: one record per kind of setup, the latest one only.
 *
 * Callers branch on `status` and `reason`. Every other text is for people.
 */

export const SETUP_KINDS = ['finalize', 'dev_server', 'qa', 'replay'] as const;
export type SetupKind = (typeof SETUP_KINDS)[number];

/**
 * `running`: the agent is at work. `finalizing`: it is done, the Hub checked the
 * result, and its commit goes through Finalize. `complete`: Finalize passed, or
 * there was nothing to commit. `stopped`: not set up, `reason` says why, and the
 * project's settings are as they were before the run.
 */
export const SETUP_STATUSES = ['running', 'finalizing', 'complete', 'stopped'] as const;
export type SetupStatus = (typeof SETUP_STATUSES)[number];

/** Reasons the agent gives when an input is missing. */
export const SETUP_AGENT_STOP_REASONS = {
  no_code: 'The repository has no app yet.',
  no_test_command: 'No command that tests the project could be found.',
  no_start_command: 'No command that starts the app could be found.',
  build_failed: 'The project does not install or build.',
  checks_failed: "The project's own tests or checks fail.",
  app_does_not_boot: 'The app does not start, or does not render.',
  missing_secret: 'A secret the setup needs is not stored for the project.',
  not_applicable: 'This setup does not apply to the project.',
  missing_input: 'Something else the setup needs is missing.',
} as const;
export type SetupAgentStopReason = keyof typeof SETUP_AGENT_STOP_REASONS;

/** Reasons the Hub gives. */
export const SETUP_HUB_STOP_REASONS = {
  asked_a_question: 'The agent asked a person something, and nobody was there to answer.',
  no_record: 'The agent ended its turn without a setup record.',
  malformed_record: 'The setup record could not be read.',
  not_verified: 'The agent reported success, but the Hub could not confirm it.',
  session_failed: 'The agent run failed.',
  session_ended: 'The session was stopped, closed or lost.',
  timed_out: 'The setup took too long.',
  finalize_not_started: 'Finalize did not start for the setup change.',
  finalize_failed: 'The setup change did not pass Finalize.',
  finalize_needs_person: 'Finalize stopped at a decision only a person can make.',
} as const;
export type SetupHubStopReason = keyof typeof SETUP_HUB_STOP_REASONS;

export type SetupStopReason = SetupAgentStopReason | SetupHubStopReason;

export const SETUP_STOP_REASONS = Object.keys({
  ...SETUP_AGENT_STOP_REASONS,
  ...SETUP_HUB_STOP_REASONS,
}) as [SetupStopReason, ...SetupStopReason[]];

/**
 * Why a run was not started. No session was made and the stored record did not
 * change. A limit on automatic work gives its own reason instead, such as
 * `project_paused` or `model_spend_cap`.
 */
export const SETUP_START_REFUSALS = {
  setup_in_progress: 'Another unattended setup of this project has not ended yet.',
  no_repository: 'The project has no repository that Finalize can ship to.',
  no_agent: 'The project has no agent that can change its code.',
  autonomy_owner_not_admin:
    'The person automatic work runs as must be an Admin or Owner to change the setup.',
  finalize_not_set_up: 'The project has no CI config yet, so the change could not pass Finalize.',
  dev_server_not_set_up: 'The project has no dev server or preview stack for QA to test.',
  browser_tools_off: 'Browser tools are turned off for the QA agent.',
  qa_not_applicable: 'QA is recorded as not applying to this project.',
  replay_address_not_public:
    'Agent Hub has no public HTTPS address that the browsers of visitors could send recordings to.',
} as const;
export type SetupStartRefusal = keyof typeof SETUP_START_REFUSALS;

export interface SetupDecision {
  question: string;
  decision: string;
  why: string;
  /** What in the repository it rests on: a file, a script, the output of a command. */
  evidence: string[];
  /** The other plausible choice, or null when there was none. */
  alternative: string | null;
}

export interface SetupVerification {
  /** What was shown to work. */
  what: string;
  /** The command or check that showed it. */
  how: string;
  result: string;
}

export interface SetupUndecided {
  question: string;
  /** What was missing to decide it. */
  missing: string;
}

/**
 * `not_started`: the run has not reached Finalize, or stopped before it.
 * `not_needed`: complete without a commit.
 */
export const SETUP_FINALIZE_STATUSES = [
  'not_started',
  'running',
  'passed',
  'failed',
  'not_needed',
] as const;
export type SetupFinalizeStatus = (typeof SETUP_FINALIZE_STATUSES)[number];

export interface SetupRecord {
  kind: SetupKind;
  status: SetupStatus;
  /** Null unless stopped. */
  reason: SetupStopReason | null;
  /** The reason in full: the missing input, the question that was asked, the error. */
  detail: string | null;
  decisions: SetupDecision[];
  undecided: SetupUndecided[];
  verified: SetupVerification[];
  /** The commit the setup was verified at. Null until the agent is done. */
  commit: string | null;
  branch: string | null;
  finalize: {
    status: SetupFinalizeStatus;
    runId: string | null;
    /** Finalize's own code for a failure. */
    failureReason: string | null;
    prUrl: string | null;
    /** ISO time the change reached the default branch, or null. */
    mergedAt: string | null;
  };
  sessionId: string;
  agentId: string;
  startedAt: string;
  /** Null while running or finalizing. */
  endedAt: string | null;
}

export type SetupRecords = Record<SetupKind, SetupRecord | null>;

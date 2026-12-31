/**
 * The launch of a project created with the self-running option: from its description
 * to a live app. `GET /api/projects/:projectId/launch-run` returns {@link LaunchRunWire},
 * worked out by `server/launch-run.ts`. Step ids and codes are stable; all texts are
 * for people and are kept here for web, mobile and the server.
 */

/** WebSocket event with `projectId`: a launch changed. */
export const LAUNCH_RUN_EVENT = 'launch_run_updated';

/** In the order they are done. */
export const LAUNCH_STEPS = [
  'plan',
  'approve_plan',
  'start_epic',
  'first_phase',
  'setup_checks',
  'setup_dev_server',
  'setup_qa',
  'build',
  'production',
  'deploy',
  'verify',
] as const;
export type LaunchStepId = (typeof LAUNCH_STEPS)[number];

export const LAUNCH_STEP_LABELS: Record<LaunchStepId, string> = {
  plan: 'Plan the first epic',
  approve_plan: 'Approve the plan',
  start_epic: 'Start the epic',
  first_phase: 'Build a first version that runs',
  setup_checks: 'Set up Finalize checks',
  setup_dev_server: 'Set up the dev server',
  setup_qa: 'Set up QA',
  build: 'Build the rest of the epic',
  production: 'Create the production environment and its database',
  deploy: 'Deploy to production for the first time',
  verify: 'Check that the live app stays healthy',
};

/**
 * `pending`: not begun. `running`: Agent Hub or an agent is at work. `waiting`: nothing
 * happens until something else does, usually a person. `skipped`: not needed here.
 */
export const LAUNCH_STEP_STATES = [
  'pending',
  'running',
  'waiting',
  'done',
  'skipped',
  'failed',
] as const;
export type LaunchStepState = (typeof LAUNCH_STEP_STATES)[number];

/** `failed`: stopped at a step, which an Admin or Owner can retry. `done`: the app is live. */
export const LAUNCH_RUN_STATES = ['running', 'waiting', 'failed', 'done'] as const;
export type LaunchRunState = (typeof LAUNCH_RUN_STATES)[number];

/** Who has to act. `hub_operator`: whoever runs this Hub. */
export const LAUNCH_ACTORS = ['agent_hub', 'agent', 'project_owner', 'hub_operator'] as const;
export type LaunchActor = (typeof LAUNCH_ACTORS)[number];

interface LaunchWaitText {
  from: LaunchActor;
  text: string;
  /** Nobody else tells the owner of it, so the launch does, once. */
  tell?: true;
}

/** What a step can be busy with or waiting for. */
export const LAUNCH_WAITS = {
  creating_repository: { from: 'agent_hub', text: 'The repository is being created.' },
  planning: { from: 'agent', text: 'An agent is planning the epic.' },
  plan_approval: { from: 'project_owner', text: 'The plan waits for approval.' },
  other_epic_running: {
    from: 'agent',
    text: 'Another epic that an agent started has to finish first.',
  },
  epic_building: { from: 'agent', text: 'Agents are building the tickets of the epic.' },
  epic_finishing: { from: 'agent_hub', text: 'All tickets are done. The epic is being closed.' },
  epic_stopped: {
    from: 'project_owner',
    text: 'The epic is stopped and has open tickets. Start it again to go on.',
    tell: true,
  },
  session_needs_person: {
    from: 'project_owner',
    text: 'A session of the epic waits for a person.',
    tell: true,
  },
  ticket_on_hold: {
    from: 'project_owner',
    text: 'A ticket of the epic is on hold.',
    tell: true,
  },
  setup_running: { from: 'agent', text: 'An agent is working on this setup.' },
  setup_merging: { from: 'agent_hub', text: 'The setup change has passed and is being merged.' },
  setup_needs_more: {
    from: 'agent',
    text: 'The app does not have what this setup needs yet. It is tried again after the next phase.',
  },
  hosting_off: {
    from: 'hub_operator',
    text: 'This Hub cannot host the app yet.',
    tell: true,
  },
  creating_database: { from: 'agent_hub', text: 'The database is being created.' },
  deploy_queued: { from: 'agent_hub', text: 'The deploy is about to start.' },
  deploy_approval: { from: 'project_owner', text: 'The production deploy waits for approval.' },
  deploying: { from: 'agent_hub', text: 'The app is being deployed.' },
  verifying: { from: 'agent_hub', text: 'The live app is being watched.' },
  retry: { from: 'agent_hub', text: 'The last attempt failed. It is tried again shortly.' },
  held: { from: 'project_owner', text: 'Automatic work on this project is on hold.' },
  autonomy_off: {
    from: 'project_owner',
    text: 'Self-running is turned off for this project. The launch goes on once it is on again.',
  },
} as const satisfies Record<string, LaunchWaitText>;
export type LaunchWaitCode = keyof typeof LAUNCH_WAITS;

export const launchWait = (code: LaunchWaitCode): LaunchWaitText => LAUNCH_WAITS[code];

/** Why an attempt at a step failed. */
export const LAUNCH_FAILURES = {
  no_repository: 'The project has no repository that Agent Hub can ship to.',
  plan_asked: 'The planning agent asked a person something, and nobody was there to answer.',
  plan_incomplete: 'The planning agent ended without a plan that can be built.',
  plan_session_failed: 'The planning session failed or was lost.',
  plan_denied: 'The plan was denied.',
  epic_not_started: 'The epic could not be started.',
  epic_gone: 'The epic of this launch was deleted.',
  epic_cancelled: 'Every ticket of the epic was cancelled, so there is nothing to deploy.',
  setup_not_started: 'The setup could not be started.',
  setup_stopped: 'The setup stopped.',
  setup_not_effective: 'The setup finished, but what it should have set up is still missing.',
  database_failed: 'The database could not be created.',
  deploy_refused: 'The deploy could not be requested.',
  deploy_failed: 'The deploy failed.',
  deploy_denied: 'The production deploy was denied.',
  deploy_cancelled: 'The production deploy was cancelled.',
  app_unhealthy: 'The live app did not stay healthy.',
  not_verified: 'The live app could not be checked.',
  internal_error: 'Agent Hub ran into an error.',
} as const;
export type LaunchFailureCode = keyof typeof LAUNCH_FAILURES;

/** A step is given up after this many failed attempts. Waiting never counts. */
export const LAUNCH_MAX_ATTEMPTS = 3;

export interface LaunchReason {
  code: LaunchWaitCode | LaunchFailureCode;
  text: string;
  /** What exactly, such as the question that was asked or the output of a command. */
  detail: string | null;
}

export interface LaunchLinks {
  sessionId: string | null;
  epicId: string | null;
  deploymentId: string | null;
}

export interface LaunchStepWire {
  id: LaunchStepId;
  label: string;
  state: LaunchStepState;
  /** Attempts that failed since the step began or was last retried. */
  failedAttempts: number;
  /** Why it waits or failed, or what it is busy with. Null once it is over. */
  reason: LaunchReason | null;
  links: LaunchLinks;
  /** ISO times. */
  startedAt: string | null;
  endedAt: string | null;
}

/** What the launch is waiting for or busy with now. */
export interface LaunchWaitingOn extends LaunchReason {
  step: LaunchStepId;
  from: LaunchActor;
  /** ISO time. */
  since: string;
  links: LaunchLinks;
  /** The approval request that is open for it. The person it was sent to can answer it. */
  approvalId: string | null;
}

export interface LaunchRunWire {
  projectId: string;
  state: LaunchRunState;
  steps: LaunchStepWire[];
  /** Null once the launch is over or failed. */
  waitingOn: LaunchWaitingOn | null;
  epicId: string | null;
  /** Where the app answers. Null until it is live. */
  liveUrl: string | null;
  /** Whether this caller may retry the failed step now. */
  canRetry: boolean;
  startedAt: string;
  endedAt: string | null;
}

/** Error codes of the launch routes, besides `AUTONOMY_ERROR`. */
export const LAUNCH_ERROR = {
  noRun: 'no_launch_run',
  notFailed: 'launch_not_failed',
} as const;

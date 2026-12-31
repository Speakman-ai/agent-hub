/**
 * How the progress of a launch reads on web and mobile. What happens and why comes from
 * the server (`launchRun.ts`); nothing is worked out here.
 */
import type {
  LaunchActor,
  LaunchRunState,
  LaunchRunWire,
  LaunchStepId,
  LaunchStepState,
  LaunchStepWire,
  LaunchWaitingOn,
} from './launchRun.js';
import { LAUNCH_MAX_ATTEMPTS } from './launchRun.js';
import type { AutonomyLimitWire, AutonomyStateWire } from './projectAutonomySettings.js';

export const LAUNCH_VIEW_COPY = {
  title: 'Launch',
  steps: 'Steps',
  spend: 'Spend so far',
  costs: 'Open costs',
  live: 'The app is live at',
  retry: 'Retry',
  retryAsk: 'An Admin or Owner of this Hub can retry it.',
  approve: 'Your approval is needed',
  failed: 'The launch could not be loaded.',
  sessionGone: 'This session no longer exists.',
} as const;

export const LAUNCH_STATE_LABELS: Record<LaunchRunState, string> = {
  running: 'In progress',
  waiting: 'Waiting',
  failed: 'Stopped',
  done: 'Live',
};

export const LAUNCH_STEP_STATE_LABELS: Record<LaunchStepState, string> = {
  pending: 'Not started',
  running: 'In progress',
  waiting: 'Waiting',
  done: 'Done',
  skipped: 'Not needed',
  failed: 'Failed',
};

const ACTOR_TEXT: Record<Exclude<LaunchActor, 'project_owner'>, string> = {
  agent_hub: 'Agent Hub is working on it. Nobody has to do anything.',
  agent: 'An agent is working on it. Nobody has to do anything.',
  hub_operator: 'Whoever runs this Hub has to act.',
};

/** Who has to act on what the launch waits for. */
export function launchActorText(
  waiting: Pick<LaunchWaitingOn, 'from' | 'code'>,
  state: Pick<AutonomyStateWire, 'ownerName'> | null,
): string {
  if (waiting.from !== 'project_owner') return ACTOR_TEXT[waiting.from];
  // A pause or a cap is lifted by anyone who may change the project, not only by its owner.
  if (waiting.code === 'held' || waiting.code === 'autonomy_off') {
    return 'An Admin or Owner of this Hub can change that.';
  }
  return state?.ownerName
    ? `${state.ownerName} has to act.`
    : 'The owner of the project has to act.';
}

/** Under a request that was just answered, until the launch has gone on. */
export const launchAnsweredText = (answer: string): string =>
  `${answer}. The launch goes on shortly.`;

export interface LaunchStepLink {
  kind: 'session' | 'epic' | 'deployment';
  id: string;
  label: string;
}

/** The steps whose row links to the epic. On every one it would only repeat itself. */
const EPIC_LINK_STEPS: readonly LaunchStepId[] = [
  ...(['approve_plan', 'start_epic', 'first_phase', 'build'] as const),
];

export function launchStepLinks(step: LaunchStepWire): LaunchStepLink[] {
  const { sessionId, epicId, deploymentId } = step.links;
  const links: LaunchStepLink[] = [];
  if (epicId && EPIC_LINK_STEPS.includes(step.id)) {
    links.push({ kind: 'epic', id: epicId, label: 'Open epic' });
  }
  if (sessionId) links.push({ kind: 'session', id: sessionId, label: 'Open session' });
  if (deploymentId) links.push({ kind: 'deployment', id: deploymentId, label: 'Open deployment' });
  return links;
}

/** "1 of 3 attempts failed", or null. */
export const launchAttemptsText = (step: LaunchStepWire): string | null =>
  step.failedAttempts > 0 && step.state !== 'done'
    ? `${Math.min(step.failedAttempts, LAUNCH_MAX_ATTEMPTS)} of ${LAUNCH_MAX_ATTEMPTS} attempts failed.`
    : null;

/** "4 of 11 steps done". */
export function launchProgressText(run: LaunchRunWire): string {
  const over = run.steps.filter((s) => s.state === 'done' || s.state === 'skipped').length;
  return `${over} of ${run.steps.length} steps done`;
}

/** The windows to show spend for: those with a cap, or all of them when no cap is left. */
export function launchLimits(state: AutonomyStateWire | null): AutonomyLimitWire[] {
  const limits = state?.limits ?? [];
  const capped = limits.filter((l) => l.capUsd !== null);
  return capped.length > 0 ? capped : limits;
}

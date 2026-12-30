/**
 * The "Running environments" admin view: the wire format of
 * `/api/running-environments` and the words web and mobile show for it.
 *
 * These are the short-lived copies of an app that Finalize QA and pull requests
 * start, and the live apps of self-running projects. Not the deployment environments.
 */
import {
  PRODUCTION_STATE_VIEW,
  STOP_PRODUCTION_CONFIRM,
  type ProductionState,
} from './productionEnvironment.js';

export const RUNNING_ENVIRONMENTS_TITLE = 'Running environments';
/** The Settings tab, on web and mobile. */
export const RUNNING_ENVIRONMENTS_TAB = 'running-environments';
export const RUNNING_ENVIRONMENTS_POLL_MS = 10_000;
export const RUNNING_ENVIRONMENTS_INTRO =
  'Copies of your apps that Finalize QA, QA readiness checks and pull requests started. Each one is removed when it is no longer needed, or when its time limit runs out. The production apps of self-running projects are listed too, and have no time limit.';
export const RUNNING_ENVIRONMENTS_EMPTY = 'Nothing is running.';
export const ENVIRONMENT_SWEEP_TITLE = 'Recent cleanups';
export const ENVIRONMENT_SWEEP_INTRO =
  'Leftovers a check every 5 minutes found. The normal cleanup missed these, so a growing number means something is wrong.';
export const ENVIRONMENT_SWEEP_EMPTY = 'The normal cleanup has missed nothing recently.';

export type RunningEnvironmentKind = 'qa' | 'pr' | 'production';
/** `gone`: the project was removed. `hidden`: the viewer has no access, or nobody can tell any more. */
export type EnvironmentProjectRef =
  | { state: 'known'; id: string; name: string }
  | { state: 'gone'; id: string }
  | { state: 'hidden' };

export interface RunningEnvironmentWire {
  kind: RunningEnvironmentKind;
  id: string;
  project: EnvironmentProjectRef;
  /** What a QA environment tests: a Finalize run, or whether the project is ready for QA. */
  purpose: 'finalize' | 'readiness' | null;
  /** QA: the Finalize run, and the session it belongs to when that can be opened. */
  runId: string | null;
  session: { id: string; agentId: string } | null;
  prNumber: number | null;
  /** Short commit SHA. */
  commit: string | null;
  runsOn: 'hub' | 'fleet' | 'production_host';
  /** The fleet machine, once one took it. */
  runner: string | null;
  status: string;
  /** Production: what is wrong with it. */
  waitingReason: string | null;
  createdAt: number;
  /** When it ends by itself; for one that waits, when it gives up. Null: no limit. */
  deadlineAt: number | null;
  /** Set once a teardown is wanted and not confirmed. */
  cleanup: {
    attempts: number;
    since: number;
    nextAt: number | null;
    error: string | null;
    /** Admins were warned, or are about to be. */
    stuck: boolean;
  } | null;
  canStop: boolean;
}

export interface EnvironmentSweepWire {
  outcome: 'removed' | 'failed' | 'kept';
  /** `local`: on the Hub's own host. `runner_job`: a job on the runner fleet. */
  kind: 'local' | 'runner_job';
  /** Null when it is not known which organization it belonged to. */
  owner: {
    kind: RunningEnvironmentKind | null;
    project: EnvironmentProjectRef | null;
    prNumber: number | null;
    commit: string | null;
    ref: string | null;
  } | null;
  reason: string;
  error: string | null;
  attempts: number;
  at: number;
}

export interface RunningEnvironmentsWire {
  organization: string;
  /** Server clock, so ages do not depend on the device's. */
  now: number;
  environments: RunningEnvironmentWire[];
  qaSlots: { used: number; perHub: number; perProject: number };
  sweep: { removed24h: number; removed7d: number; entries: EnvironmentSweepWire[] };
}

export type EnvironmentTone = 'ok' | 'busy' | 'error' | 'idle';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;

/** "less than a minute", "10 minutes", "5 hours", "3 days". */
export function durationWords(ms: number): string {
  if (!Number.isFinite(ms) || ms < MINUTE) return 'less than a minute';
  if (ms < 2 * HOUR) return count(Math.floor(ms / MINUTE), 'minute');
  if (ms < 2 * DAY) return count(Math.floor(ms / HOUR), 'hour');
  return count(Math.floor(ms / DAY), 'day');
}

function projectName(project: EnvironmentProjectRef): string {
  if (project.state === 'known') return project.name;
  return project.state === 'gone'
    ? `${project.id} (project removed)`
    : 'Private or removed project';
}

export interface RunningEnvironmentView {
  key: string;
  kindLabel: string;
  project: string;
  /** The Finalize run, readiness check or pull request it was started for. Null when withheld. */
  source: string | null;
  state: string;
  tone: EnvironmentTone;
  /** Why it waits, or why its cleanup failed. */
  note: string | null;
  where: string;
  age: string;
  limit: string;
  stopLabel: string;
}

function stateOf(
  env: RunningEnvironmentWire,
  now: number,
): Pick<RunningEnvironmentView, 'state' | 'tone' | 'note'> {
  const { cleanup } = env;
  if (cleanup) {
    if (cleanup.attempts === 0) return { state: 'Cleaning up', tone: 'busy', note: null };
    const next =
      cleanup.nextAt === null || cleanup.nextAt <= now
        ? 'retrying'
        : `retrying in ${durationWords(cleanup.nextAt - now)}`;
    return {
      state: `Cleanup failed ${count(cleanup.attempts, 'time')}, ${next}`,
      tone: cleanup.stuck ? 'error' : 'busy',
      note: cleanup.error,
    };
  }
  if (env.kind === 'production') {
    const view = PRODUCTION_STATE_VIEW[env.status as ProductionState];
    return { state: view.label, tone: view.tone, note: env.waitingReason };
  }
  if (env.waitingReason) return { state: 'Waiting', tone: 'idle', note: env.waitingReason };
  switch (env.status) {
    case 'pending':
    case 'queued':
      return { state: 'Waiting for a machine', tone: 'idle', note: null };
    case 'starting':
    case 'building':
      return { state: 'Starting', tone: 'busy', note: null };
    case 'ready':
      return { state: env.kind === 'qa' ? 'In use' : 'Running', tone: 'ok', note: null };
    default:
      return { state: env.status, tone: 'idle', note: null };
  }
}

function limitOf(env: RunningEnvironmentWire, now: number): string {
  if (env.deadlineAt === null) return 'No time limit';
  const left = env.deadlineAt - now;
  if (left <= 0) return 'Past its time limit';
  return env.waitingReason && !env.cleanup
    ? `Gives up in ${durationWords(left)}`
    : `Time limit in ${durationWords(left)}`;
}

const WHERE: Record<RunningEnvironmentWire['runsOn'], string> = {
  fleet: 'Runner fleet',
  hub: 'This Hub’s own machine',
  production_host: 'Production host',
};

const KIND_LABEL: Record<RunningEnvironmentKind, string> = {
  qa: 'QA',
  pr: 'PR',
  production: 'Production',
};

export function runningEnvironmentView(
  env: RunningEnvironmentWire,
  now: number,
): RunningEnvironmentView {
  const where = WHERE[env.runsOn];
  return {
    key: `${env.kind}:${env.id}`,
    kindLabel: KIND_LABEL[env.kind],
    project: projectName(env.project),
    source:
      env.prNumber !== null
        ? `PR #${env.prNumber}`
        : env.runId !== null
          ? `Finalize run ${env.runId.slice(0, 8)}`
          : env.purpose === 'readiness'
            ? 'QA readiness check'
            : null,
    ...stateOf(env, now),
    where: env.runner ? `${where} (${env.runner})` : where,
    age: `Created ${durationWords(now - env.createdAt)} ago`,
    limit: limitOf(env, now),
    stopLabel: env.cleanup ? 'Retry cleanup' : 'Stop',
  };
}

export interface EnvironmentSweepView {
  outcome: string;
  tone: EnvironmentTone;
  what: string;
  reason: string;
  error: string | null;
  when: string;
}

export function environmentSweepView(
  entry: EnvironmentSweepWire,
  now: number,
): EnvironmentSweepView {
  const { owner } = entry;
  const parts = owner
    ? [
        owner.kind === 'qa'
          ? 'QA environment'
          : owner.kind === 'pr'
            ? 'PR environment'
            : 'Environment',
        owner.project ? projectName(owner.project) : null,
        owner.prNumber !== null ? `PR #${owner.prNumber}` : null,
        owner.commit,
        owner.kind === null ? owner.ref : null,
      ]
    : ['Environment of an unknown organization'];
  const outcome =
    entry.outcome === 'removed'
      ? 'Removed'
      : entry.outcome === 'failed'
        ? `Could not be removed, tried ${count(entry.attempts, 'time')}`
        : 'Left alone';
  return {
    outcome,
    tone: entry.outcome === 'removed' ? 'idle' : entry.outcome === 'failed' ? 'error' : 'busy',
    what: parts.filter(Boolean).join(' · '),
    reason: `Because ${entry.reason}`,
    error: entry.error,
    when: `${durationWords(now - entry.at)} ago`,
  };
}

export function sweepCountLabel(sweep: { removed24h: number; removed7d: number }): string {
  return `${sweep.removed24h} removed in the last 24 hours, ${sweep.removed7d} in the last 7 days`;
}

export function qaSlotsLabel(slots: { used: number; perHub: number; perProject: number }): string {
  return `${slots.used} of ${slots.perHub} QA slots in use on this Hub, at most ${slots.perProject} per project`;
}

/** QA environments "Stop all" would stop. */
export function stoppableQaCount(envs: readonly RunningEnvironmentWire[]): number {
  return envs.filter((e) => e.kind === 'qa' && !e.cleanup).length;
}

const QA_CONSEQUENCE =
  'is recorded as not verified, not as a fault in the change, and no replacement starts. If the project requires QA, a person has to push.';

/** What to ask before stopping one. */
export function stopEnvironmentConfirm(env: RunningEnvironmentWire): {
  title: string;
  message: string;
  action: string;
} {
  if (env.cleanup) {
    return {
      title: 'Retry the cleanup now?',
      message: 'It has already ended. This tries again to remove what is left of it.',
      action: 'Retry cleanup',
    };
  }
  if (env.purpose === 'readiness') {
    return {
      title: 'Stop this QA environment?',
      message:
        'The readiness check using it ends without a result. The last result stays, and the check can be started again.',
      action: 'Stop',
    };
  }
  if (env.kind === 'production') return STOP_PRODUCTION_CONFIRM;
  if (env.kind === 'qa') {
    return {
      title: 'Stop this QA environment?',
      message: `Finalize cannot finish QA for this commit. It ${QA_CONSEQUENCE}`,
      action: 'Stop',
    };
  }
  return {
    title: 'Stop this PR environment?',
    message:
      'Its preview link stops working and its data is deleted. New commits do not bring it back; someone has to start it again on the pull request.',
    action: 'Stop',
  };
}

export function stopAllQaConfirm(n: number): { title: string; message: string; action: string } {
  return {
    title: n === 1 ? 'Stop the QA environment?' : `Stop all ${n} QA environments?`,
    message: `Finalize cannot finish QA for the commits they test. Each ${QA_CONSEQUENCE} PR environments keep running.`,
    action: n === 1 ? 'Stop it' : 'Stop all',
  };
}

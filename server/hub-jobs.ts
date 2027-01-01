/**
 * Everything the Hub does on its own (timers, sweeps, boot recovery) goes through
 * here, and says what it may do in a second Hub (`second-hub.ts`).
 *
 * The name has to be in `HUB_JOBS`, so a new job does not compile without that
 * statement, and `hub-jobs.test.ts` fails when `index.ts` or any module starts one
 * without going through here.
 *
 * The live Hub runs every job. Nothing here ever holds one back there.
 */
import cron, { type ScheduledTask } from 'node-cron';
import { secondaryHubReason } from './second-hub.js';
import { isCopiedDatabase } from './hub-data-owner.js';
import { openOrgDatabases } from './org-databases.js';

/**
 * What a job may do in a second Hub:
 *
 *   - `safe`: runs. It touches this Hub's data folder, and outside it only what
 *     this Hub made.
 *   - `own-records`: runs on data this Hub made itself. On a copied database it
 *     would act on the other Hub's sessions, runs and environments, so it does not.
 *   - `live-only`: never. It reaches people, AWS, git hosts or shared folders.
 */
export type SecondHubPolicy = 'safe' | 'own-records' | 'live-only';

export interface HubJob {
  secondHub: SecondHubPolicy;
  /** What it reaches, which is the reason for the policy. */
  reaches: string;
}

const job = (secondHub: SecondHubPolicy, reaches: string): HubJob => ({ secondHub, reaches });

export const HUB_JOBS = {
  // Boot
  'wrong-copied-mark-undo': job('live-only', "corrects the live Hub's own database"),
  'claude-skill-sync': job('live-only', 'writes to ~/.claude in the shared home folder'),
  'cursor-rule-sweep': job('own-records', 'deletes rule files listed in the data folder'),
  'deployment-recovery': job('live-only', 'continues real deployments'),
  'legacy-link-migration': job('live-only', 'uploads projects to a remote Hub'),
  'hub-project-sync': job('own-records', 'reads the linked remote Hubs'),
  'git-host-notify-refresh': job('safe', 'hosted repositories in the data folder'),
  'orphaned-task-recovery': job('own-records', 'resumes sessions a restart interrupted'),
  'queue-drain': job('own-records', 'starts queued agent turns'),
  'epic-manager-resume': job('own-records', 'starts agent turns'),
  'orchestrate-auto-start': job('own-records', 'starts agent turns'),
  'finalize-run-recovery': job('safe', 'database only'),
  'spend-ledger-backfill': job('safe', 'database only'),
  'stored-secret-cleanup': job('own-records', 'masks stored output, also in the log bucket'),
  'finalize-retrigger': job('own-records', 'starts Finalize runs, which can push and merge'),
  'push-ci-rerun': job('own-records', 'starts check runs'),
  'merge-recovery': job('own-records', 'finishes merges in hosted repositories'),
  'qa-draft-recovery': job('safe', 'database only'),
  'qa-recovery': job('own-records', 'starts readiness checks, turns Finalize QA on'),
  // Timers
  'pr-environment-runtime': job('own-records', 'containers of PR environments'),
  'pr-environment-catch-up': job('own-records', 'reads GitHub, starts and stops environments'),
  'fleet-scaler': job('safe', 'expires leases in the database; the AWS part refuses separately'),
  'production-host-pool': job('live-only', 'starts and ends the machines public apps run on'),
  'production-environments': job('live-only', 'keeps public apps running on the production hosts'),
  'production-deploys': job('live-only', 'moves visitors of public apps to new versions'),
  'production-edge': job('live-only', 'looks up customer DNS, and says when the edge is silent'),
  'preview-reaper': job('safe', 'dev servers this process or a previous one of this Hub started'),
  'finalize-reaper': job('live-only', 'removes runner containers from the Docker host'),
  'docker-leftover-sweep': job('live-only', 'removes containers and volumes from the Docker host'),
  'finalize-source-reaper': job('safe', 'deletes only checkouts this Hub made'),
  'finalize-qa-environments': job('own-records', 'stops QA environments listed in the database'),
  'finalize-parked-run-sweep': job('own-records', 'pushes and merges validated runs'),
  'finalize-stuck-reaper': job('own-records', 'restarts Finalize runs'),
  'main-loop-health': job('safe', 'measures this process'),
  'runner-job-log-reaper': job('safe', 'database only'),
  'log-retention-reaper': job('safe', 'database only'),
  'notifications-prune': job('safe', 'database only'),
  'reminders-tick': job('safe', 'in-app inbox; phone notifications refuse separately'),
  'reminder-calendar-sync': job('live-only', "writes to people's Google calendars"),
  'infra-inventory-sync': job('live-only', "reads projects' AWS accounts"),
  'infra-metric-collector': job(
    'live-only',
    "billed AWS calls in projects' accounts, files cards from alerts",
  ),
  'infra-cost-explorer': job('live-only', "billed AWS calls in projects' accounts"),
  'infra-retention-reaper': job('safe', 'database only'),
  'release-notification-outbox-worker': job('live-only', 'sends email and Slack messages'),
  'infra-alert-outbox-worker': job('live-only', 'sends email and Slack messages'),
  'infra-health-notification-recovery': job('own-records', 'queues alerts to people'),
  'environment-reaper': job('own-records', 'removes environments from the Docker host and fleet'),
  'environment-cleanup-alerts': job('safe', 'in-app inbox'),
  'disk-space': job('live-only', 'watches the disks and folders of the whole machine'),
  'qa-health-alerts': job('safe', 'in-app inbox'),
  'spend-limit-notices': job('safe', 'in-app inbox'),
  'goal-measures': job('live-only', 'keeps the daily values of what the live Hub measures'),
  'qa-environment-run-recovery': job('own-records', 'ends QA runs, wakes sessions'),
  'qa-video-sweep': job('safe', 'videos in the data folder'),
  'stored-desktop-cleanup': job('own-records', 'deletes stored desktops listed in the database'),
  'embedding-maintenance': job('safe', 'database, plus the embedding provider'),
  'background-shell-watch': job('own-records', 'wakes sessions'),
  'always-ask-approvals': job(
    'own-records',
    'wakes sessions, starts or cancels waiting deployments',
  ),
  'unattended-setups': job('own-records', 'ends setup runs, starts Finalize, wakes sessions'),
  'launch-runs': job(
    'own-records',
    'starts agents, epics, setups and the first production deploy of new projects',
  ),
  outreach: job('own-records', 'starts agents that write drafts; sending refuses separately'),
  'product-owner': job('own-records', 'starts agents that plan and start epics of projects'),
  'deploy-health-checks': job(
    'own-records',
    'asks deployed apps whether they are up, rolls back failed deployments',
  ),
  'session-pollers': job('own-records', 'wakes sessions'),
  'scheduled-checks': job('live-only', 'runs checks on the fleet and files cards'),
  'default-branch-watch': job('live-only', 'polls git hosts and starts check runs'),
  'default-branch-sync': job('live-only', 'moves branches in project folders'),
  'git-mirror-reconcile': job('live-only', 'pushes to and pulls from GitHub'),
  'scheduled-job-queue': job('own-records', 'runs queued work'),
  'workspace-purge': job('safe', 'deletes only folders this Hub made'),
  'wiki-memory-sync': job('own-records', "writes projects' memory files, runs a model"),
  'background-agents': job('own-records', 'starts agents'),
  'signal-cards': job('live-only', 'files cards from production signals and starts agents on them'),
  'escaped-defects': job('live-only', 'links production defects to cards and comments on them'),
  'chat-rule-retention': job('safe', 'database only'),
  'learning-triggers': job('live-only', 'runs a model on repeated failures and files cards'),
  'autonomous-epics': job('own-records', 'starts agents on cards'),
  'deploy-schedules': job('live-only', 'starts real deployments'),
  'release-gates': job('live-only', 'starts real deployments'),
  'chat-digests-and-check-ins': job('own-records', 'posts chat messages, runs a model'),
  'gmail-importance-auto-scan': job('live-only', "reads people's mail"),
  slack: job('live-only', "answers in the live Hub's Slack workspaces"),
  'stale-pr-check': job('safe', 'in-app notice'),
  'scheduled-auto-merge': job('own-records', 'merges pull requests'),
  'scheduled-security-scan': job('live-only', "scans project folders and projects' AWS accounts"),
  'security-checks': job('live-only', "asks public apps for pages, reads projects' AWS accounts"),
  'security-fixes': job('own-records', 'files cards for findings and starts agents on them'),
  'replay-retention': job('own-records', 'deletes stored session recordings'),
  'replay-bucket-lifecycle': job('live-only', 'rewrites the expiry rules of the production bucket'),
  'mail-retention': job('safe', 'database only'),
  'production-email': job('live-only', 'tells owners about the mail their public apps send'),
  'stripe-connections': job('live-only', 'asks Stripe about the keys of projects, tells owners'),
  'billing-plans': job('live-only', 'writes plans to Stripe, asks for deploys of public apps'),
  'revenue-sync': job('live-only', 'reads the Stripe accounts of projects, tells owners'),
  'production-databases': job('live-only', 'makes, restores and deletes databases of public apps'),
  'operations-reports': job('live-only', 'sends project owners reports by email, runs a model'),
  'visitor-sources': job('live-only', 'keeps what the live edge counts and how it counts'),
  'billing-site-checks': job('live-only', 'asks public and test apps, files cards about them'),
  'outreach-site-checks': job('live-only', 'asks public apps for pages and files cards about them'),
} as const satisfies Record<string, HubJob>;

export type HubJobName = keyof typeof HUB_JOBS;

export interface HubRole {
  /** Why this is a second Hub, or null for the live one. */
  secondary: string | null;
  /** A database of any organization came from another Hub. Only asked in a second Hub. */
  copiedData: () => boolean;
}

const currentRole = (): HubRole => ({
  secondary: secondaryHubReason(),
  // Every organization, not just the active one: some jobs go through all of them,
  // and a switch can make any of them active while a job's timer is running.
  copiedData: () => {
    try {
      return openOrgDatabases().some(
        (org) => org.error !== null || (org.handle !== null && isCopiedDatabase(org.handle.db)),
      );
    } catch {
      return true;
    }
  },
});

/** Why a job does not run in this Hub, or null when it does. */
export function hubJobRefusal(name: HubJobName, role: HubRole = currentRole()): string | null {
  if (!role.secondary) return null;
  const { secondHub, reaches }: HubJob = HUB_JOBS[name];
  if (secondHub === 'safe') return null;
  if (secondHub === 'live-only') return `${reaches}, and ${role.secondary}`;
  return role.copiedData()
    ? `${reaches}, and one of its databases is a copy of another Hub's`
    : null;
}

const reported = new Set<HubJobName>();

function allowed(name: HubJobName, role?: HubRole): boolean {
  const refusal = hubJobRefusal(name, role);
  if (refusal && !reported.has(name)) {
    reported.add(name);
    console.warn(`[hub] not running ${name}: ${refusal}`);
  }
  return !refusal;
}

/** Whether a job may work now. Ask again each time: the organizations can change. */
export const hubJobMayRun = (name: HubJobName): boolean => allowed(name);

/**
 * Run a boot step, or start a module that keeps its own timer. The timer has to
 * come from `hubJobInterval`, because this asks only once.
 */
export function runHubJob<T>(name: HubJobName, start: () => T, role?: HubRole): T | undefined {
  return allowed(name, role) ? start() : undefined;
}

/** `setInterval` for a Hub job. Whether the data is a copy is asked at every tick. */
export function hubJobInterval(name: HubJobName, tick: () => void, ms: number): NodeJS.Timeout {
  return setInterval(() => {
    if (hubJobMayRun(name)) tick();
  }, ms);
}

type ScheduleArgs = Parameters<typeof cron.schedule>;

/** What a caller gets for a job that does not run: something it can stop. */
const idleTask = {
  stop: () => {},
  start: () => {},
  destroy: () => {},
  getNextRun: () => null,
} as unknown as ScheduledTask;

/**
 * `cron.schedule` for a Hub job. Whether the data is a copy is asked at every tick:
 * the organizations can change after the job was scheduled.
 */
export function scheduleHubJob(
  name: HubJobName,
  expression: ScheduleArgs[0],
  tick: ScheduleArgs[1],
  options?: ScheduleArgs[2],
): ScheduledTask {
  if (!secondaryHubReason()) return cron.schedule(expression, tick, options);
  if (HUB_JOBS[name].secondHub === 'live-only') {
    allowed(name);
    return idleTask;
  }
  const guarded: ScheduleArgs[1] =
    typeof tick === 'function' ? (ctx) => (allowed(name) ? tick(ctx) : undefined) : tick;
  return cron.schedule(expression, guarded, options);
}

/** One line at startup, so that nobody has to guess which kind of Hub this is. */
export function describeHubRole(role: HubRole = currentRole()): string {
  if (!role.secondary) return '[hub] This is the live Hub: all background jobs run.';
  const skipped = (Object.keys(HUB_JOBS) as HubJobName[]).filter((n) => hubJobRefusal(n, role));
  return (
    `[hub] This is a second Hub: ${role.secondary}. ` +
    `${role.copiedData() ? "It has a copy of another Hub's database. " : ''}` +
    `It leaves the live Hub's fleet, buckets and folders alone and does not run: ${skipped.join(', ')}.`
  );
}

/** One launch per situation, shared by the web and mobile tests of the launch view. */
import type { ApprovalWire } from '../utils/approvals.js';
import type { LaunchChoice, LaunchOffer, LaunchOptionsWire } from '../utils/launchChoice.js';
import {
  LAUNCH_FAILURES,
  LAUNCH_STEPS,
  LAUNCH_STEP_LABELS,
  launchWait,
  type LaunchFailureCode,
  type LaunchRunWire,
  type LaunchStepId,
  type LaunchStepWire,
  type LaunchWaitCode,
} from '../utils/launchRun.js';
import type { AutonomyStateWire } from '../utils/projectAutonomySettings.js';

const AT = '2026-12-31T10:00:00.000Z';
const NO_LINKS = { sessionId: null, epicId: null, deploymentId: null };

/** A launch that is at `at`: waiting or busy with `wait`, or failed with `fail`. */
export function launchAt(
  at: LaunchStepId,
  now:
    | { wait: LaunchWaitCode; approvalId?: string; detail?: string }
    | { fail: LaunchFailureCode; detail?: string },
  over: Partial<LaunchRunWire> = {},
): LaunchRunWire {
  const failed = 'fail' in now;
  const text = failed ? LAUNCH_FAILURES[now.fail] : launchWait(now.wait).text;
  const from = failed ? null : launchWait(now.wait).from;
  const waits = from === 'project_owner' || from === 'hub_operator';
  const reason = { code: failed ? now.fail : now.wait, text, detail: now.detail ?? null };
  const steps = LAUNCH_STEPS.map((id, i): LaunchStepWire => {
    const over = i < LAUNCH_STEPS.indexOf(at);
    const current = id === at;
    return {
      ...{ id, label: LAUNCH_STEP_LABELS[id] },
      state: over
        ? 'done'
        : !current
          ? 'pending'
          : failed
            ? 'failed'
            : waits
              ? 'waiting'
              : 'running',
      failedAttempts: current && failed ? 3 : 0,
      reason: current ? reason : null,
      links: {
        sessionId: id === 'plan' ? 'plan-session' : null,
        epicId: over || current ? 'epic-1' : null,
        deploymentId: id === 'deploy' && (over || current) ? 'deploy-1' : null,
      },
      ...{ startedAt: over || current ? AT : null, endedAt: over ? AT : null },
    };
  });
  return {
    ...{ projectId: 'p1', state: failed ? 'failed' : waits ? 'waiting' : 'running', steps },
    waitingOn: from && {
      ...{ ...reason, step: at, from, since: AT, links: NO_LINKS },
      approvalId: ('approvalId' in now && now.approvalId) || null,
    },
    ...{ epicId: 'epic-1', liveUrl: null, canRetry: failed, startedAt: AT, endedAt: null },
    ...over,
  };
}

export const LAUNCH_LIVE: LaunchRunWire = {
  ...launchAt('verify', { wait: 'verifying' }),
  ...{ state: 'done', waitingOn: null, liveUrl: 'https://shop.example-apps.com', endedAt: AT },
};
LAUNCH_LIVE.steps = LAUNCH_LIVE.steps.map((step) => ({
  ...step,
  state: step.id === 'approve_plan' ? 'skipped' : 'done',
  reason: null,
}));

export const PLAN_APPROVAL: ApprovalWire = {
  ...{ id: 'approval-1', sessionId: 'plan-session', agentId: 'p1-dev', projectId: 'p1' },
  ...{ action: 'start epic', target: 'First version', domain: null, details: '3 tickets.' },
  ...{ status: 'pending', resolution: null, ruleId: null, canRemember: false },
  ...{ requestedAt: 0, expiresAt: Number.MAX_SAFE_INTEGER, resolvedAt: null },
};

export const AUTONOMY_STATE: AutonomyStateWire = {
  projectId: 'p1',
  autonomy: {
    ...{ enabled: true, level: 'supervised', ownerUserId: 'u1' },
    ...{ paused: false, pausedReason: null, pausedAt: null },
  },
  ...{ ownerName: 'Ada', canChange: true, stop: null },
  limits: [
    {
      ...{ limit: 'model_spend', window: 'day', capUsd: 20, spentUsd: 3, reached: false },
      ...{ estimatedUsd: 0, estimatedRuns: 0, windowStart: AT, resetsAt: AT },
    },
    {
      ...{ limit: 'model_spend', window: 'month', capUsd: null, spentUsd: 9, reached: false },
      ...{ estimatedUsd: 0, estimatedRuns: 0, windowStart: AT, resetsAt: AT },
    },
    {
      ...{ limit: 'total_spend', window: 'month', capUsd: 90, spentUsd: 12, reached: false },
      ...{ estimatedUsd: 3, estimatedRuns: 0, windowStart: AT, resetsAt: AT },
    },
  ],
};
/** What both clients show of the limits above. */
export const AUTONOMY_SPEND = [
  'Today: $3.00 of $20.00 used',
  'This month, model, hosting and database: $12.00 of $90.00 used, including an estimated $3.00 for hosting and the database',
];

export const PAUSED_STATE: AutonomyStateWire = {
  ...AUTONOMY_STATE,
  autonomy: { ...AUTONOMY_STATE.autonomy, paused: true, pausedAt: AT },
  stop: { reason: 'project_paused', detail: null },
};

export const LAUNCH_OPTIONS: LaunchOptionsWire = {
  ...{ available: true, reason: null, defaultSize: 'small' },
  sizes: [
    { name: 'small', cpus: 0.5, memoryMib: 1024, diskGib: 10 },
    { name: 'large', cpus: 2, memoryMib: 4096, diskGib: 40 },
  ],
  alwaysAsk: [{ kind: 'production_deploy', label: 'Production deploy', description: 'Deploys.' }],
};
export const LAUNCH_OFFER: LaunchOffer = { state: 'available', options: LAUNCH_OPTIONS };

/** What a person who chose "Launch it for me" left in the wizard. */
export const LAUNCH_DRAFT_CHOICE: LaunchChoice = {
  ...{ mode: 'launch', level: 'self_running', size: 'large' },
  ...{ daily: '7', monthly: '', total: '' },
};

/** A lookup that answers when the test says so, one answer per call. */
export function deferredLaunchOptions() {
  const calls: Array<{ resolve: (o: LaunchOptionsWire) => void; reject: (e: Error) => void }> = [];
  return {
    calls,
    load: () =>
      new Promise<LaunchOptionsWire>((resolve, reject) => calls.push({ resolve, reject })),
  };
}

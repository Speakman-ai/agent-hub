/**
 * What web and mobile show of a self-running project: its Autonomy settings and
 * the pause state in the top bar. The figures and the reason work is stopped
 * come from the server; this only words them.
 */
import { formatUsd } from './infraSpend.js';
import type { ProductOwnerSettings } from './productOwner.js';
import {
  AUTONOMY_LEVELS,
  AUTONOMY_OWNER_MISSING,
  AUTONOMY_OWNER_NO_ACCESS,
  MODEL_SPEND_CAP,
  TOTAL_SPEND_CAP,
  estimateSubject,
  reachedEarlierText,
  DEPLOY_UNHEALTHY,
  PROJECT_PAUSED,
  type AutonomyLevel,
  type AutonomyOwnerProblem,
  type ModelSpendCaps,
  type ProjectAutonomy,
  type TotalSpendCap,
} from './projectAutonomy.js';

export interface AutonomyLimitWire {
  /** `model_spend`, or `total_spend` for model, hosting and database together. */
  limit: string;
  window: 'day' | 'month';
  capUsd: number | null;
  spentUsd: number;
  /** The part of `spentUsd` no engine reported, and for `total_spend` hosting and database too. */
  estimatedUsd: number;
  estimatedRuns: number;
  reached: boolean;
  windowStart: string;
  resetsAt: string;
}

/** `GET /api/projects/:projectId/autonomy`. */
export interface AutonomyStateWire {
  projectId: string;
  autonomy: ProjectAutonomy;
  ownerName: string | null;
  canChange: boolean;
  /** Why automatic work cannot run as its owner, whatever else stops it. */
  ownerProblem?: AutonomyOwnerProblem | null;
  /** This caller may become the owner, and is not. */
  canTakeOver?: boolean;
  /** What keeps all automatic work from starting now. */
  stop: { reason: string; detail: string | null } | null;
  limits: AutonomyLimitWire[];
}

/** One kind of `GET /api/projects/:projectId/autonomy/always-ask`. */
export interface AlwaysAskKindWire {
  kind: string;
  label: string;
  description: string;
  asks: boolean;
}

/** The `autonomy` part of the project PATCH. */
export interface AutonomyPatch {
  enabled?: boolean;
  level?: AutonomyLevel;
  modelSpend?: ModelSpendCaps;
  totalSpend?: TotalSpendCap;
  alwaysAsk?: string[];
  productOwner?: Partial<ProductOwnerSettings>;
}

const LEVEL_TEXT: Record<AutonomyLevel, { label: string; description: string }> = {
  supervised: {
    label: 'Supervised',
    description: 'Agents plan. A person approves each plan before its work starts.',
  },
  self_running: {
    label: 'Self-running',
    description: 'Agents plan and start work themselves, inside the limits below.',
  },
};

export const AUTONOMY_LEVEL_OPTIONS = AUTONOMY_LEVELS.map((level) => ({
  level,
  ...LEVEL_TEXT[level],
}));

export const AUTONOMY_COPY = {
  enabled: 'Self-running',
  enabledHint:
    'Off, the project works like any other and nothing is limited. The caps and the list below are kept.',
  runsAs: 'Runs as',
  runsAsHint: 'Automatic work uses this person’s sign-ins and reports to them.',
  takeOver: 'Take over',
  takeOverHint:
    'If you take over, automatic work runs with your sign-ins, and approvals and reports go to you.',
  takeOverAsk: 'An Admin or Owner of this Hub can take over.',
  capsTitle: 'Model spend caps',
  capsHint:
    'Automatic work stops when a cap is reached. Running turns finish. Days and months are UTC. Leave a field empty for no cap.',
  totalCapTitle: 'Monthly total cap',
  totalCapHint:
    'Model, hosting and database cost together. Automatic work stops when it is reached, and the live app keeps running. Hosting and database are estimates. Optional.',
  capNeeded: 'Set a daily or monthly model spend cap first.',
  askTitle: 'Always ask a person first',
  askHint: 'Agents wait for an answer before any action that is on.',
  readOnly: 'Only an Admin or Owner can change these settings.',
  pauseReason: 'Reason (optional)',
  pauseHint: 'Pausing lets running turns finish. No new automatic work starts until you resume.',
  offHint: 'The option is off, so nothing is paused now. The pause applies again once it is on.',
} as const;

/** What agents may start alone at the `self_running` level. */
export const SELF_RUNNING_ALLOWS = [
  'Plan an epic and start it without your approval, one at a time.',
  'Decide what comes next when an epic is complete, and start that.',
  'Work through its tickets, fix failures and update the docs.',
  'Deploy, except where the list of actions says to ask first.',
] as const;

const WINDOW_NAME = { day: 'daily', month: 'monthly' } as const;
export const LIMIT_WINDOW_LABEL = { day: 'Today', month: 'This month' } as const;

export function autonomyOwnerLabel(state: AutonomyStateWire): string {
  if (state.ownerName) return state.ownerName;
  return state.autonomy.ownerUserId
    ? 'An account that no longer exists'
    : 'No account (no sign-in)';
}

/** Why the owner holds automatic work, in words for anyone who can open the project. */
export function ownerProblemText(state: AutonomyStateWire): string | null {
  const next = state.canTakeOver ? AUTONOMY_COPY.takeOverHint : AUTONOMY_COPY.takeOverAsk;
  switch (state.ownerProblem) {
    case AUTONOMY_OWNER_MISSING:
      return state.autonomy.ownerUserId
        ? `Automatic work is held: the account it ran as was removed. ${next}`
        : `Automatic work is held: it has no account to run as. ${next}`;
    case AUTONOMY_OWNER_NO_ACCESS:
      return `Automatic work is held: it runs as ${state.ownerName ?? 'someone'}, who can no longer open this project. ${next}`;
    default:
      return null;
  }
}

/** "$3.00 of $5.00 used", and how much of it is an estimate when the server says so. */
export function limitUseText(limit: AutonomyLimitWire): string {
  const spent = formatUsd(limit.spentUsd);
  const used =
    limit.capUsd === null ? `${spent} used, no cap` : `${spent} of ${formatUsd(limit.capUsd)} used`;
  const estimatedFor = estimateSubject(limit, 'with no reported cost');
  return estimatedFor
    ? `${used}, including an estimated ${formatUsd(limit.estimatedUsd)} for ${estimatedFor}`
    : used;
}

const utcTime = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

/** Which limit a stop is about. */
const LIMIT_OF_STOP: Record<string, string> = {
  [MODEL_SPEND_CAP]: 'model_spend',
  [TOTAL_SPEND_CAP]: 'total_spend',
};

/** One limit in the settings, with what was spent of it. */
export const limitLabel = (limit: AutonomyLimitWire): string =>
  limit.limit === 'total_spend'
    ? 'This month, model, hosting and database'
    : LIMIT_WINDOW_LABEL[limit.window];

/** The reached cap that holds the project longest, of one kind when `kind` is given. */
function reachedLimit(
  limits: readonly AutonomyLimitWire[],
  kind?: string,
): AutonomyLimitWire | null {
  const reached = limits.filter((l) => l.reached && (!kind || l.limit === kind));
  return reached.find((l) => l.window === 'month') ?? reached[0] ?? null;
}

const capName = (limit: AutonomyLimitWire) =>
  `${WINDOW_NAME[limit.window]} ${limit.limit.replace(/_/g, ' ')} cap`;

const capReachedToo = (limit: AutonomyLimitWire) => `The ${capName(limit)} is reached too.`;

export type AutonomyStatus =
  | { kind: 'running' }
  /** A person paused it: only this one can be resumed. */
  | { kind: 'paused'; text: string }
  /** A limit stopped it. `atCap`: raising a cap in the settings lifts it. */
  | { kind: 'stopped'; text: string; atCap: boolean }
  /** The person it runs as is gone. Someone else can take over. */
  | { kind: 'owner'; text: string };

/** Null while the option is off: the project then works like any other. */
export function autonomyStatus(state: AutonomyStateWire | null | undefined): AutonomyStatus | null {
  if (!state?.autonomy.enabled) return null;
  const { stop, autonomy, limits } = state;
  if (!stop) return { kind: 'running' };
  const cap = reachedLimit(limits);
  const owner = ownerProblemText(state);
  if (stop.reason === PROJECT_PAUSED) {
    const paused =
      autonomy.pausedReason === DEPLOY_UNHEALTHY
        ? 'Paused by Agent Hub: a deploy failed its health check and could not be undone. Fix it, then resume.'
        : autonomy.pausedReason
          ? `Paused by a person: ${autonomy.pausedReason}`
          : 'Paused by a person.';
    const also = [cap && capReachedToo(cap), owner].filter(Boolean);
    return {
      kind: 'paused',
      text: also.length ? [paused.replace(/[.\s]*$/, '.'), ...also].join(' ') : paused,
    };
  }
  // Before the cap: this one does not end by itself.
  if (owner) {
    return { kind: 'owner', text: cap ? `${owner} ${capReachedToo(cap)}` : owner };
  }
  const kind = LIMIT_OF_STOP[stop.reason];
  const stoppedBy = kind ? reachedLimit(limits, kind) : null;
  if (stoppedBy) {
    const live = kind === 'total_spend' ? ' The live app keeps running.' : '';
    return {
      kind: 'stopped',
      text: `Stopped at the ${capName(stoppedBy)}: ${limitUseText(stoppedBy)}.${reachedEarlierText(stoppedBy)} Work starts again at ${utcTime(stoppedBy.resetsAt)}.${live}`,
      atCap: true,
    };
  }
  return {
    kind: 'stopped',
    text: `Automatic work is stopped: ${stop.detail ?? stop.reason.replace(/_/g, ' ')}`,
    atCap: false,
  };
}

/** What a cap field holds: an amount above zero, or nothing for no cap. */
export function parseCap(text: string): { value: number | null } | { error: string } {
  const trimmed = text.trim().replace(/^\$\s*/, '');
  if (!trimmed) return { value: null };
  const value = /^(\d+\.?\d*|\.\d+)$/.test(trimmed) ? Number(trimmed) : NaN;
  return Number.isFinite(value) && value > 0
    ? { value }
    : { error: 'Enter an amount above 0, such as 25 or 7.50.' };
}

export const capText = (value: number | null | undefined) => (value == null ? '' : String(value));

/** The caps two fields hold, or why they cannot be saved at this level. */
export function parseCaps(
  daily: string,
  monthly: string,
  level: AutonomyLevel,
): { caps: ModelSpendCaps } | { error: string } {
  const [day, month] = [parseCap(daily), parseCap(monthly)];
  if ('error' in day) return day;
  if ('error' in month) return month;
  if (level === 'self_running' && day.value === null && month.value === null) {
    return { error: 'The Self-running level needs at least one cap.' };
  }
  return { caps: { dailyUsd: day.value, monthlyUsd: month.value } };
}

/** The whole list after one kind is switched, since a save replaces it. */
export function alwaysAskAfter(
  kinds: readonly AlwaysAskKindWire[],
  kind: string,
  asks: boolean,
): string[] {
  return kinds.filter((k) => (k.kind === kind ? asks : k.asks)).map((k) => k.kind);
}

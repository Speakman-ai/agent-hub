/**
 * The step of New Project that asks whether a person builds the app in a session or has
 * it launched. It is the only place the self-running option can be chosen. Both clients
 * show this text and check the form with {@link launchChoiceProblem}, as the server does.
 */
import { formatUsd } from './infraSpend.js';
import { DEFAULT_AUTONOMY_LEVEL, type AutonomyLevel } from './projectAutonomy.js';
import { AUTONOMY_LEVEL_OPTIONS, parseCap, parseCaps } from './projectAutonomySettings.js';

export interface LaunchAppSize {
  name: string;
  cpus: number;
  memoryMib: number;
  diskGib: number;
}

/** `GET /api/launch-options`. */
export interface LaunchOptionsWire {
  /** False: this Hub cannot host apps, and New Project does not offer a launch. */
  available: boolean;
  /** Why not, for an Admin or Owner. */
  reason: string | null;
  sizes: LaunchAppSize[];
  defaultSize: string;
  alwaysAsk: Array<{ kind: string; label: string; description: string }>;
}

/** What the step holds. Caps are what was typed. */
export interface LaunchChoice {
  mode: 'build' | 'launch' | null;
  level: AutonomyLevel;
  /** Null until the person or the Hub's default sets it. */
  size: string | null;
  daily: string;
  monthly: string;
  total: string;
}

export const initialLaunchChoice = (): LaunchChoice => ({
  ...{ mode: null, level: DEFAULT_AUTONOMY_LEVEL, size: null },
  ...{ daily: '', monthly: '', total: '' },
});

export const LAUNCH_CHOICE_COPY = {
  title: 'How should it be built?',
  onlyNow:
    'A project can be made self-running only now, while it is created. This choice cannot be made later.',
  levelTitle: 'How much may agents do alone?',
  sizeTitle: 'App size',
  sizeHint: 'What the live app may use, shared by all its services.',
  capsTitle: 'Model spend caps',
  capsHint:
    'In USD. At least one is required. Agents stop starting work when a cap is reached. Days and months are UTC.',
  dailyLabel: 'Per day',
  monthlyLabel: 'Per month',
  totalLabel: 'Everything per month (optional)',
  totalHint:
    'Model, hosting and database cost together. Hosting and database are estimates. The live app keeps running when it is reached.',
  hostingCost: 'The live app runs in this Hub’s cloud account and adds to its operator’s bill.',
  asksTitle: 'Agents still ask you first about:',
  ownerNote: 'Agents work with your sign-ins, and approvals and reports go to you.',
} as const;

export const LAUNCH_MODES = [
  {
    mode: 'build',
    label: 'Build it with me',
    description:
      'A session builds the first version and you follow it in the chat. You decide what is merged and what comes next.',
  },
  {
    mode: 'launch',
    label: 'Launch it for me',
    description:
      'Agents plan the first version, build it and put it live. You set the limits and are asked only where it matters.',
  },
] as const;

/** The two levels, as they read for a project that does not exist yet. */
export const LAUNCH_LEVELS = AUTONOMY_LEVEL_OPTIONS.map(({ level, label }) => ({
  ...{ level, label },
  description:
    level === 'supervised'
      ? 'Agents plan, and you approve each plan before it runs.'
      : 'Agents start work themselves, inside your limits.',
}));

export const launchSizeLabel = ({ name }: Pick<LaunchAppSize, 'name'>): string =>
  name.charAt(0).toUpperCase() + name.slice(1);

export const launchSizeText = ({ cpus, memoryMib, diskGib }: LaunchAppSize): string =>
  `${cpus} CPU, ${memoryMib / 1024} GB memory, ${diskGib} GB disk`;

/** Why the caps cannot be used, or null. */
export function launchCapsProblem(choice: LaunchChoice): string | null {
  const model = parseCaps(choice.daily, choice.monthly, choice.level);
  if (!choice.daily.trim() && !choice.monthly.trim()) {
    return 'Enter a daily or monthly model spend cap to go on.';
  }
  if ('error' in model) return model.error;
  const total = parseCap(choice.total);
  return 'error' in total ? total.error : null;
}

/** Why the step cannot be left, or null. */
export function launchChoiceProblem(choice: LaunchChoice | null | undefined): string | null {
  if (!choice?.mode) return 'Choose one of the two.';
  if (choice.mode === 'build') return null;
  return choice.size ? launchCapsProblem(choice) : 'Choose an app size.';
}

/** What the choice adds to the request that creates the project. Nothing without a launch. */
export function launchPayload(choice: LaunchChoice | null | undefined) {
  if (choice?.mode !== 'launch') return {};
  const model = parseCaps(choice.daily, choice.monthly, choice.level);
  const total = parseCap(choice.total);
  return {
    autonomy: {
      level: choice.level,
      ...('caps' in model && { modelSpend: model.caps }),
      ...('value' in total && total.value !== null && { totalSpend: { monthlyUsd: total.value } }),
    },
    appSize: choice.size,
  };
}

/** Lines of the review step. None without a launch. */
export function launchReviewRows(choice: LaunchChoice | null | undefined): Array<[string, string]> {
  if (choice?.mode !== 'launch') return [];
  const { autonomy } = launchPayload(choice);
  const caps = autonomy?.modelSpend;
  const shown = [
    caps?.dailyUsd != null && `${formatUsd(caps.dailyUsd)} of model spend per day`,
    caps?.monthlyUsd != null && `${formatUsd(caps.monthlyUsd)} of model spend per month`,
    autonomy?.totalSpend && `${formatUsd(autonomy.totalSpend.monthlyUsd)} in total per month`,
  ].filter(Boolean);
  return [
    ['Built by', `Agents, ${LAUNCH_LEVELS.find((l) => l.level === choice.level)!.label}`],
    ['App size', choice.size ? launchSizeLabel({ name: choice.size }) : ''],
    ['Caps', shown.join(', ')],
  ];
}

export const LAUNCH_REVIEW_SUBTITLE =
  'Agents plan the first version from the description, build it and put it live.';

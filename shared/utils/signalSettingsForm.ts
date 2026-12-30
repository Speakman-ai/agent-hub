/** Rules and text of the Production signals settings, the same on web and mobile. */
import { errorDetail, type SignalErrorLike } from './signalErrors.js';
import {
  SIGNAL_BUILD_LEVEL_LABELS,
  SIGNAL_LIMITS,
  type SignalOwnerList,
  type SignalSettingKey,
  type SignalSettings,
  type SignalSource,
  type SignalSourceSettings,
} from './signals.js';
import type { FinalizeAutomationLevel } from './sessionLabels.js';

/** What `PATCH /api/projects/:projectId` takes as `signals`. Fields left out stay as they are. */
export type SignalSettingsPatch = Partial<Omit<SignalSettings, 'sources'>> & {
  sources?: Partial<Record<SignalSettingKey, Partial<SignalSourceSettings>>>;
};

export type SignalLimitKey = keyof typeof SIGNAL_LIMITS;

/** The control a message belongs to. */
export type SignalSettingField =
  | 'owner'
  | 'epicId'
  | SignalLimitKey
  | `${SignalSettingKey}.${keyof SignalSourceSettings}`;

export const SIGNAL_SETTINGS_COPY = {
  title: 'Production signals',
  hint: 'Turn production problems into cards, and cards into sessions. Off by default.',
  openList: 'Open the Signals list',
  owner: {
    label: 'Session owner',
    help: 'Sessions the Hub starts from signals run with the access of this person. Questions, case approvals and notifications go to them.',
    none: 'No owner',
    readOnly: 'Only an Admin or Owner can change this.',
  },
  fileCards: 'File cards',
  autoCreateSessions: 'Auto create sessions',
  buildLevel: 'Build level',
  buildLevelOff: 'Used only while Auto create sessions is on.',
  cardsPerDay: {
    label: 'Cards per day',
    help: 'All sources together. Past it, signals are listed and not filed.',
  },
  maxSessions: {
    label: 'Sessions at once',
    help: 'All sources together. Past it, cards are filed and wait for a free place.',
  },
  epic: {
    label: 'Epic',
    none: 'No epic',
    help: 'Groups the cards. While that epic is running, cards are filed outside it, so its own workers do not pick them up.',
  },
} as const;

export interface SignalSourceCopy {
  title: string;
  help: string;
  /** Text of the link to where the source itself is set up. */
  configure: string;
}

export const SIGNAL_SOURCE_COPY: Record<SignalSource, SignalSourceCopy> = {
  log_issue: {
    title: 'Log issues',
    help: 'A new error, one that returns after it was resolved, or a spike.',
    configure: 'Set the spike threshold in Logs, Sources',
  },
  bug_report: {
    title: 'Bug reports',
    help: 'A report whose investigation found a defect that can be reproduced.',
    configure: 'Open Customer Issues',
  },
  infra_alert: {
    title: 'Infra alerts',
    help: 'An alert that starts firing. Each alert rule must also have its own switch on.',
    configure: 'Choose the alert rules',
  },
};

/** Why sessions cannot be turned on for a source, or null when they can. */
export function sessionsBlockedReason(
  source: SignalSourceSettings,
  owner: SignalOwnerList['current'],
): string | null {
  if (!source.fileCards) return 'Turn on File cards first.';
  if (!owner) return 'Choose a session owner first.';
  if (!owner.available) return 'The session owner left this project. Choose another one first.';
  return null;
}

/** Said while the stored owner can no longer open the project. */
export function ownerGoneWarning({ current, canChange }: SignalOwnerList): string | null {
  if (!current || current.available) return null;
  const next = canChange ? 'Choose another owner.' : 'An Admin or Owner can choose another one.';
  return `${current.name ?? 'The session owner'} left this project or can no longer open it. Cards are still filed, but no sessions start. ${next}`;
}

/** Whether work at this level leaves the session without a person. */
export const shipsByItself = (level: FinalizeAutomationLevel): boolean =>
  level === 'push' || level === 'merge';

export function shipConfirmation(
  source: SignalSource,
  level: FinalizeAutomationLevel,
): { title: string; text: string; confirm: string } {
  const label = SIGNAL_BUILD_LEVEL_LABELS[level];
  const { title } = SIGNAL_SOURCE_COPY[source];
  const steps =
    level === 'merge'
      ? 'The Hub starts the session, pushes its work and merges it.'
      : 'The Hub starts the session, pushes its work and opens a pull request.';
  const intake =
    source === 'bug_report' ? ' Reports can come from the public intake form, from anyone.' : '';
  return {
    title: `Use ${label} for ${title}?`,
    text: `Work from ${title} will ship without a person starting it. ${steps}${intake}`,
    confirm: `Use ${label}`,
  };
}

/** The typed limit, or null when it is not a whole number in range. */
export function parseSignalLimit(key: SignalLimitKey, text: string): number | null {
  const { min, max } = SIGNAL_LIMITS[key];
  const value = /^\d+$/.test(text.trim()) ? Number(text.trim()) : NaN;
  return value >= min && value <= max ? value : null;
}

export const signalLimitRange = (key: SignalLimitKey): string =>
  `Enter a whole number from ${SIGNAL_LIMITS[key].min} to ${SIGNAL_LIMITS[key].max}.`;

/** What to say beside `field` when the Hub refused a change to it. */
export function signalRefusalMessage(field: SignalSettingField, err: unknown): string {
  const onOwner = field === 'owner';
  switch ((err as SignalErrorLike | null)?.code) {
    case 'signals_owner_requires_admin':
      return 'Only an Admin or Owner can choose the session owner.';
    case 'signals_sessions_need_cards':
      return 'Sessions need File cards on for this source. Turn it on first.';
    case 'signals_owner_required':
      return onOwner
        ? 'Sessions are on for a source, so they need an owner. Turn off Auto create sessions everywhere to remove the owner.'
        : 'Choose a session owner first.';
    case 'signals_owner_not_member':
      return onOwner
        ? 'This person can no longer open the project. Choose someone else.'
        : 'The session owner can no longer open this project. Choose another one first.';
    case 'signals_epic_unknown':
      return 'This epic is no longer on the board of the project. Choose another one.';
    case 'signals_invalid':
      return 'The Hub does not accept this value. Nothing was saved.';
    default:
      return errorDetail(err, 'The change could not be saved. Try again.');
  }
}

export interface SignalEpicOption {
  id: string;
  name: string;
}

/** The epics to offer: those that are not done, and the stored one whatever its state. */
export function signalEpicOptions(answer: unknown, stored: string | null): SignalEpicOption[] {
  const rows = Array.isArray(answer)
    ? answer
    : ((answer as { epics?: unknown } | null)?.epics ?? []);
  const options = (rows as Array<SignalEpicOption & { state?: string | null }>)
    .filter((epic) => epic.state !== 'done' || epic.id === stored)
    .map(({ id, name }) => ({ id, name }));
  if (stored && !options.some((epic) => epic.id === stored)) {
    options.unshift({ id: stored, name: 'An epic that no longer exists' });
  }
  return options;
}

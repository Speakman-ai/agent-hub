/** Text of the Signals list, the same on web and mobile. */
import {
  SIGNAL_SETTING_KEYS,
  SIGNAL_SOURCE_LABELS,
  signalSettings,
  type SignalListItem,
  type SignalSettings,
} from './signals.js';

type ProjectWithSignals = { signals?: SignalSettings | null } | null | undefined;

export const SIGNAL_LIST_COPY = {
  title: 'Signals',
  intro: 'Production problems the Hub noticed, with the card and session of each.',
  openSettings: 'Production signals settings',
  turnOn: 'Turn them on in the Production signals settings',
  sourceFilter: 'Source',
  allSources: 'All sources',
  heldFilter: 'Held back',
  heldAny: 'Held back or not',
  heldOnly: 'Held back',
  notHeld: 'Not held back',
  more: 'Load more',
  noCard: 'No card',
  noSession: 'No session',
  openSession: 'Open session',
  sessionUnavailable:
    'This session cannot be opened. It was deleted, or it belongs to someone else.',
  resolved: 'Resolved at its source',
  count: (n: number): string => (n === 1 ? 'Seen once' : `Seen ${n} times`),
  lastSeen: (ago: string): string => `Last ${ago}`,
  shown: (loaded: number, total: number): string =>
    loaded < total ? `${loaded} of ${total}` : `${total} ${total === 1 ? 'signal' : 'signals'}`,
} as const;

export function signalsAreOff(project: ProjectWithSignals): boolean {
  const { sources } = signalSettings(project);
  return Object.values(SIGNAL_SETTING_KEYS).every((key) => !sources[key].fileCards);
}

export function signalListEmptyText(project: ProjectWithSignals, filtered: boolean): string {
  if (filtered) return 'No signal matches these filters.';
  return signalsAreOff(project)
    ? 'Production signals are off, so the Hub files no cards.'
    : 'No signals yet. A new problem in production shows up here.';
}

/** The title without the source in front, which the list shows as a badge. */
export function signalRowTitle({
  title,
  source,
}: Pick<SignalListItem, 'title' | 'source'>): string {
  const prefix = `${SIGNAL_SOURCE_LABELS[source]}: `;
  return title.startsWith(prefix) ? title.slice(prefix.length) : title;
}

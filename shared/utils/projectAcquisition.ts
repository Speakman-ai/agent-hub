/**
 * Where the visitors of a self-running project's app come from, as `GET
 * /api/projects/:projectId/acquisition` gives it and as the Sources page words it on web
 * and mobile. Days are UTC. The server owns the numbers.
 */
import { formatPercent } from './projectCosts.js';

/** As the edge counts them (`server/visit-counter/visit-wire.ts`). */
export type SourceKind = 'referrer' | 'campaign' | 'direct' | 'other';

export interface SourceFigures {
  /** Stable, such as `campaign:spring-launch` or `direct`. */
  key: string;
  kind: SourceKind;
  /** The host or the campaign. Empty for the other two kinds. */
  name: string;
  visits: number;
  /** Null when unknown: some of the visits came while no sign-up page could be counted. */
  signUps: number | null;
}

export interface SourceTotals {
  visits: number;
  /** Null when it is for any of the sources. 0 without visits, if there is a sign-up page. */
  signUps: number | null;
}

export interface SourceDay extends SourceTotals {
  /** `YYYY-MM-DD`. */
  day: string;
  sources: SourceFigures[];
}

export interface ProjectAcquisitionWire {
  projectId: string;
  /** The first and the last day, both included. */
  from: string;
  to: string;
  signUpPage: {
    path: string | null;
    /** Why sign-ups are not counted, in a sentence. */
    problem: string | null;
  };
  /** ISO time the edge last reported, or null before it did. */
  countedUntil: string | null;
  totals: SourceTotals;
  /** Of the whole period, most visits first. */
  sources: SourceFigures[];
  /** Days with visits, newest first. */
  days: SourceDay[];
  /** Where visits began, most first. An empty page stands for those whose name is not shown. */
  landingPages: Array<{ page: string; visits: number }>;
}

export const SOURCE_PERIODS = [7, 30, 90] as const;
export type SourcePeriod = (typeof SOURCE_PERIODS)[number];
export const DEFAULT_SOURCE_PERIOD: SourcePeriod = 30;

const DAY_MS = 86_400_000;
const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** The last `days` days, today included. */
export const sourcePeriod = (days: number, now = Date.now()): { from: string; to: string } => ({
  from: utcDay(now - (days - 1) * DAY_MS),
  to: utcDay(now),
});

export const SOURCES_COPY = {
  title: 'Sources',
  period: 'Whole period',
  perDay: 'Per day',
  daysHint: 'Newest first. Days are UTC. A day without visits is not listed.',
  landingPages: 'Where visits began',
  landingHint: 'The first part of the address only. /* stands for everything below it.',
  source: 'Source',
  visits: 'Visits',
  signUps: 'Sign-ups',
  conversion: 'Conversion',
  total: 'Total',
  failed: 'The sources could not be loaded.',
  none: 'No visits were counted in this period.',
  aboutTitle: 'What these numbers are',
  about: [
    'Visits, not people. Somebody who comes back on another day, or after half an hour without a request, is a new visit.',
    'A sign-up is a visit that reached the sign-up page. It says that somebody wanted to sign up, not that an account was made. It counts for the source the visit began with.',
    'The figures are approximate. People behind one address with the same browser can count as one visit, and programs that pose as a browser count as people. Known crawlers and the checks of Agent Hub are left out.',
    'Agent Hub sets no cookie and stores no address of a visitor, only these counts. A site that brought a single visit on a day, and a page on which a single visit began, is not named.',
  ],
} as const;

const OTHER_NAME = 'Other sources';

export function sourceName({ kind, name }: Pick<SourceFigures, 'kind' | 'name'>): string {
  if (kind === 'direct') return 'Direct';
  return kind === 'other' ? OTHER_NAME : name;
}

/** What kind of source it is, for the line under its name. */
export const sourceHint = ({ kind }: Pick<SourceFigures, 'kind'>): string =>
  ({
    referrer: 'Site with a link',
    campaign: 'Campaign tag',
    direct: 'No site and no campaign tag',
    other: 'Names that are not shown',
  })[kind];

export const landingPageName = (page: string): string => page || 'Other pages';

export const signUpsText = (signUps: number | null): string =>
  signUps === null ? 'Unknown' : String(signUps);

/** Sign-ups per visit in percent, or null when there is nothing to say. */
export const conversionOf = ({ visits, signUps }: SourceTotals): number | null =>
  signUps === null || visits === 0 ? null : (signUps / visits) * 100;

export const conversionText = (figures: SourceTotals): string => {
  const percent = conversionOf(figures);
  return percent === null ? 'Unknown' : formatPercent(percent);
};

/** "Reported until 2027-01-01 10:05 UTC." */
export const countedUntilText = ({ countedUntil }: ProjectAcquisitionWire): string =>
  countedUntil
    ? `Counted until ${countedUntil.slice(0, 10)} ${countedUntil.slice(11, 16)} UTC.`
    : 'Nothing was counted yet. Counting begins when the app is open to the public.';

/** The newest day with visits whose sign-ups were not measured, or null without one. */
export const lastUnmeasuredDay = ({ days }: Pick<ProjectAcquisitionWire, 'days'>): string | null =>
  days.find((d) => d.signUps === null)?.day ?? null;

/** Why the sign-ups of a period are unknown although there is a sign-up page now. */
export function unmeasuredText(read: ProjectAcquisitionWire): string | null {
  const day = read.signUpPage.path && lastUnmeasuredDay(read);
  return day ? `Some visits, the last on ${day}, were counted while sign-ups were not.` : null;
}

export function signUpPageText(read: ProjectAcquisitionWire): string {
  const { path, problem } = read.signUpPage;
  if (!path) return `Sign-ups are unknown. ${problem ?? ''}`.trim();
  const unmeasured = unmeasuredText(read);
  return `Sign-up page: ${path}${unmeasured ? `. ${unmeasured}` : ''}`;
}

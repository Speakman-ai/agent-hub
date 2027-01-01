/**
 * The product owner of a self-running project: the agent that decides what is built next.
 * The shapes of `/api/projects/:projectId/product-owner`, its settings
 * (`autonomy.productOwner`), and the words the server, web and mobile use. The server
 * decides everything (`server/product-owner.ts`).
 */
import { formatMeasureValue } from './projectGoals.js';

export const PRODUCT_AGENT_ROLE = 'product';

/** To the notification fan-out, when the owner has to know that no plan came out. */
export const PRODUCT_OWNER_EVENT = 'product_owner_updated';

export interface ProductOwnerSettings {
  /** Most tickets one epic may have. */
  maxTickets: number;
  /** Hours from the start of one of its epics to the start of the next. */
  minHoursBetweenEpics: number;
  /** Most of its epics that may start in any seven days. */
  maxEpicsPerWeek: number;
  /** Days without a run after which it looks again. 0: only when an epic completes. */
  planEveryDays: number;
  /** Days an epic's measure gets to move before it is judged. */
  measureDays: number;
}
export type ProductOwnerSettingKey = keyof ProductOwnerSettings;

/** The settings, in the order both clients show them. */
export const PRODUCT_OWNER_LIMITS = {
  maxTickets: {
    ...{ min: 1, max: 30, default: 10 },
    label: 'Tickets per epic',
    hint: 'The most one epic may have.',
  },
  minHoursBetweenEpics: {
    ...{ min: 1, max: 720, default: 24 },
    label: 'Hours between epics',
    hint: 'From the start of one of its epics to the next.',
  },
  maxEpicsPerWeek: {
    ...{ min: 1, max: 20, default: 3 },
    label: 'Epics per week',
    hint: 'The most it may start in any seven days.',
  },
  planEveryDays: {
    ...{ min: 0, max: 90, default: 7 },
    label: 'Look again after days',
    hint: 'When no epic completed meanwhile. 0 for never.',
  },
  measureDays: {
    ...{ min: 1, max: 90, default: 7 },
    label: 'Days for a measure to move',
    hint: 'After an epic shipped, before its result is judged.',
  },
} as const satisfies Record<
  ProductOwnerSettingKey,
  { min: number; max: number; default: number; label: string; hint: string }
>;

export const PRODUCT_OWNER_SETTING_KEYS = Object.keys(
  PRODUCT_OWNER_LIMITS,
) as ProductOwnerSettingKey[];

/** The stored settings with defaults. Anything out of range reads as the default. */
export function productOwnerSettings(
  stored: Partial<ProductOwnerSettings> | null | undefined,
): ProductOwnerSettings {
  const entries = PRODUCT_OWNER_SETTING_KEYS.map((key) => {
    const { min, max, default: fallback } = PRODUCT_OWNER_LIMITS[key];
    const value = stored?.[key];
    const ok = Number.isInteger(value) && value! >= min && value! <= max;
    return [key, ok ? value! : fallback];
  });
  return Object.fromEntries(entries) as ProductOwnerSettings;
}

/** A whole number a person typed for a setting, or why it is none. */
export function parseProductOwnerSetting(
  key: ProductOwnerSettingKey,
  text: string,
): { value: number } | { error: string } {
  const { min, max, label } = PRODUCT_OWNER_LIMITS[key];
  const value = /^\d{1,4}$/.test(text.trim()) ? Number(text.trim()) : NaN;
  return value >= min && value <= max
    ? { value }
    : { error: `${label}: enter a whole number from ${min} to ${max}.` };
}

/** Something urgent the plan leaves out: a signal card's id or a setup row's id. */
export interface LeftOutItem {
  id: string;
  reason: string;
}

/** What the planning agent writes about its epic. */
export interface ProductCaseInput {
  /** The goal it serves, in words. */
  goal: string;
  /** Id of the measure in the goals file. Null only when the goals have none. */
  measureId: string | null;
  /** Where the measure should go. Null without a measure. */
  direction: 'up' | 'down' | null;
  why: string;
  /** What else was considered, and why not that. */
  alternatives: string;
  /** What it chose not to do. */
  notDoing: string;
  /** How the plan keeps to what the product must not become. */
  boundary: string;
  leftOut: LeftOutItem[];
}

/** What became of an earlier epic, worked out by the server from the values of its measure. */
export interface EpicReview {
  epicId: string;
  epicName: string;
  measureName: string | null;
  unit: string;
  direction: 'up' | 'down' | null;
  before: number | null;
  after: number | null;
  /** `unknown`: there is nothing to compare, `reason` says why. */
  result: 'moved' | 'not_moved' | 'unknown';
  reason: string | null;
  /** ISO times. */
  shippedAt: string;
  judgedAt: string;
}

/** The written case of an epic, as it was accepted. */
export interface ProductCase extends ProductCaseInput {
  measureName: string | null;
  /** The earlier epics whose result became known since the last case. */
  reviews: EpicReview[];
}

export const PRODUCT_RUN_STATES = [
  'planning',
  'starting',
  'waiting',
  'started',
  'nothing_to_do',
  'denied',
  'failed',
] as const;
export type ProductRunState = (typeof PRODUCT_RUN_STATES)[number];

export const PRODUCT_RUN_LABELS: Record<ProductRunState, string> = {
  planning: 'Planning the next epic',
  starting: 'Planned, about to start',
  waiting: 'Planned, waits for your approval',
  started: 'Started',
  nothing_to_do: 'Nothing worth building',
  denied: 'The start was denied',
  failed: 'No usable plan',
};

/** Why no planning starts now. The project's own stops are in the autonomy state. */
export const PRODUCT_HOLDS = {
  launch: 'The first version is still being launched.',
  epic_running: 'It waits until the epic that is running is complete.',
  epic_unfinished:
    'The last epic it planned was stopped with open tickets. It waits until they are done or cancelled, or the epic is deleted.',
  no_repository: 'The repository of the project could not be read.',
  min_interval: 'It waits until its last epic is old enough.',
  week_limit: 'It has started as many epics this week as it may.',
  not_due: 'It looks again when an epic an agent started completes, or when the time is up.',
  project_held: 'Automatic work on the project is stopped.',
} as const;
export type ProductHold = keyof typeof PRODUCT_HOLDS;

export interface ProductRunWire {
  id: string;
  /** What started it. */
  trigger: 'epic_completed' | 'schedule';
  state: ProductRunState;
  sessionId: string | null;
  epicId: string | null;
  epicName: string | null;
  /** Null until a plan was accepted, and when there was nothing to do. */
  case: ProductCase | null;
  /** Why nothing is worth building, or what was wrong with the plan. */
  reason: string | null;
  /** With `nothing_to_do`: what is broken and was left so, with the reasons. */
  leftOut: LeftOutItem[];
  /** The approval request a supervised project's epic waits for. */
  approvalId: string | null;
  /** What became of this run's own epic, once it was judged. */
  result: EpicReview | null;
  createdAt: string;
  epicStartedAt: string | null;
  epicShippedAt: string | null;
  endedAt: string | null;
}

export interface ProductOwnerWire {
  projectId: string;
  settings: ProductOwnerSettings;
  /** Whether this caller may change the settings. */
  canChange: boolean;
  /** Why nothing is planned or started now. Null while a session plans or a person is asked. */
  hold: { code: ProductHold; text: string } | null;
  /** When it looks again by itself, ISO. Null when it does not. */
  nextLookAt: string | null;
  /** Newest first. */
  runs: ProductRunWire[];
}

export const PRODUCT_OWNER_ERROR = {
  /** Only the session that plans now may hand in a plan. */
  notPlanning: 'not_planning',
  planRefused: 'plan_refused',
} as const;

export const PRODUCT_OWNER_COPY = {
  title: 'Product owner',
  hint: 'Decides what is built next when an epic is complete, and writes down why.',
  save: 'Save',
  none: 'It has not planned anything yet.',
  measure: 'Measure',
  why: 'Why this',
  alternatives: 'What else was considered',
  notDoing: 'Not doing',
  boundary: 'What it must not become',
  leftOut: 'Left out for now',
  reviews: 'Earlier epics',
} as const;

const amount = (value: number | null, unit: string): string =>
  value === null ? 'unknown' : formatMeasureValue(value, unit);

/** "Faster search": its measure Recorded visits did not move (12 visits before, 12 visits after). */
export function epicReviewText(review: EpicReview): string {
  const { epicName, measureName, unit, before, after, result, reason } = review;
  if (result === 'unknown') {
    return `"${epicName}": whether its measure moved is not known. ${reason ?? ''}`.trim();
  }
  const change = `${amount(before, unit)} before, ${amount(after, unit)} after`;
  return `"${epicName}": its measure ${measureName} ${result === 'moved' ? 'moved' : 'did not move'} the way it was meant to (${change}).`;
}

/** One line for each thing that was left out. Empty when nothing was. */
export const leftOutText = (items: readonly LeftOutItem[]): string =>
  items.map((item) => `${item.id}: ${item.reason}`).join('\n');

/** The parts of a case as headed text, for a page or a description. */
export function productCaseParts(value: ProductCase): Array<{ label: string; text: string }> {
  const copy = PRODUCT_OWNER_COPY;
  const measure = value.measureName
    ? `${value.measureName}, which should go ${value.direction}`
    : 'None: the goals have no measure.';
  return [
    { label: 'Goal', text: value.goal },
    { label: copy.measure, text: measure },
    { label: copy.why, text: value.why },
    { label: copy.alternatives, text: value.alternatives },
    { label: copy.notDoing, text: value.notDoing },
    { label: copy.boundary, text: value.boundary },
    {
      label: copy.leftOut,
      text: leftOutText(value.leftOut),
    },
    { label: copy.reviews, text: value.reviews.map(epicReviewText).join('\n') },
  ].filter((part) => part.text.trim() !== '');
}

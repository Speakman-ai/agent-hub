/**
 * How well Finalize QA works in a project: `GET /api/projects/:projectId/qa/report`,
 * computed by `server/finalize/qa-report.ts` from the same entries as the QA
 * history. What each number means, the rules behind the advice and every text
 * web and mobile show for them are here.
 *
 * A "change" is one entry of the QA history: a Finalize run with its automatic
 * retries and fix rounds.
 */
import { finalizeQaMode, type FinalizeQaMode } from './finalizeQa.js';

export const QA_REPORT_PERIODS = [7, 30, 90] as const;
export const QA_REPORT_DEFAULT_DAYS = 30;

/** Why QA could not test a change, as groups of outcome codes (`qaReportReason`). */
export const QA_REPORT_REASONS = [
  'qa_fault',
  'login',
  'missing_data',
  'machine_lost',
  'timeout',
  'blocked',
  'unconfirmed',
  'other',
] as const;
export type QaReportReason = (typeof QA_REPORT_REASONS)[number];

export const QA_REPORT_REASON_LABELS: Record<QaReportReason, string> = {
  qa_fault: 'QA itself broke',
  login: 'QA could not sign in',
  missing_data: 'Test data was missing',
  machine_lost: 'The machine was lost',
  timeout: 'Time ran out',
  blocked: 'A case could not be carried out',
  unconfirmed: 'A failure was not confirmed',
  other: 'Another reason',
};

/** The changes behind a number, for the list below the report. */
export const QA_REPORT_GROUPS = [
  'tested',
  'caught',
  'wrong',
  'flaky',
  'test_data',
  'unsettled',
  'could_not_test',
  ...QA_REPORT_REASONS.map((r) => `could_not_test.${r}` as const),
  'timed',
  'fixed',
  'missed',
  'nothing_to_test',
] as const;
export type QaReportGroup = (typeof QA_REPORT_GROUPS)[number];

export interface QaReportSpread {
  /** Null when nothing was measured. */
  medianMs: number | null;
  /** The slowest tenth took at least this long. Null below `QA_REPORT_MIN_FOR_TENTH`. */
  slowestTenthMs: number | null;
  longestMs: number | null;
  /** How many were measured. */
  count: number;
}

/** A case that found a bug, and the change it was in. */
export interface QaReportCatch {
  entryId: string;
  change: string;
  /** Null when the app itself did not start. */
  caseId: string | null;
  title: string;
  /** What QA saw. Empty when it is no longer stored. */
  saw: string;
  /** When the case passed. Epoch ms. */
  at: number;
  /** The QA run whose video shows the failure, when there is one to watch. */
  videoRunId: string | null;
}

/** A stretch in which one QA round after the other ended over a fault in Agent Hub. */
export interface QaReportOutage {
  from: number;
  /** The last fault. */
  to: number;
  changes: number;
  /** No round got through since. */
  ongoing: boolean;
}

export interface QaReport {
  days: number;
  from: number;
  to: number;
  /** The project's mode now. */
  mode: FinalizeQaMode;
  /** The reader does not see every change of the project, so the numbers are not the project's. */
  partial: boolean;
  /** Changes QA set out to test: `passed` + `failed` + `couldNotTest`. */
  tested: number;
  passed: number;
  failed: number;
  couldNotTest: number;
  reasons: Array<{ reason: QaReportReason; changes: number }>;
  outages: QaReportOutage[];
  /** Left out of every rate. */
  nothingToTest: number;
  /** Findings. */
  caught: number;
  /** Of `caught`: nothing was recorded about which files the fix changed. */
  caughtUnchecked: number;
  wrong: number;
  /** Of `passed` and `failed`: changes with a wrong finding. */
  wrongChanges: number;
  unsettled: number;
  flaky: number;
  testData: number;
  /** Every change marked as missed, also one QA found nothing to test in. */
  missed: number;
  /** Of `passed` and `failed`: changes marked as missed. */
  missedJudged: number;
  waited: QaReportSpread;
  fixing: QaReportSpread;
  /** Per environment. */
  startUp: QaReportSpread;
  /** Per round. */
  testing: QaReportSpread;
  /** Newest first, at most `QA_REPORT_MAX_CATCHES`. */
  catches: QaReportCatch[];
}

/** Nothing in the period that any number could speak of. */
export const isEmptyQaReport = (r: QaReport): boolean =>
  r.tested + r.nothingToTest + r.missed + r.caught + r.wrong + r.unsettled === 0;

export const QA_REPORT_MAX_CATCHES = 20;
/** Below this many, a share is only given as a count. */
export const QA_REPORT_MIN_FOR_PERCENT = 20;
/** Below this many, the longest is given instead of the slowest tenth. */
export const QA_REPORT_MIN_FOR_TENTH = 10;

const pad = (n: number) => String(n).padStart(2, '0');
export function qaReportDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${pad(m % 60)}m`;
}

/** "3 of 12", and "5 of 40 (13%)" once there are enough to speak of a share. */
export function qaReportShare(n: number, of: number, unit = ''): string {
  const count = `${n} of ${of}${unit}`;
  return of >= QA_REPORT_MIN_FOR_PERCENT ? `${count} (${Math.round((n / of) * 100)}%)` : count;
}

/** "14m, slowest tenth 36m or more". Null when nothing was measured. */
export function qaReportSpreadText(s: QaReportSpread): string | null {
  if (s.medianMs === null || s.longestMs === null) return null;
  const middle = qaReportDuration(s.medianMs);
  if (s.count === 1) return middle;
  return s.slowestTenthMs !== null
    ? `${middle}, slowest tenth ${qaReportDuration(s.slowestTenthMs)} or more`
    : `${middle}, longest ${qaReportDuration(s.longestMs)}`;
}

export interface QaReportNumber {
  group: QaReportGroup;
  label: string;
  value: string;
  /** Nothing is behind it, so there is nothing to open. */
  empty: boolean;
}

/** The numbers on top, in the order of what matters for trusting QA. */
export function qaReportNumbers(r: QaReport): QaReportNumber[] {
  const number = (group: QaReportGroup, label: string, value: string, count: number) => ({
    ...{ group, label, value },
    empty: count === 0,
  });
  return [
    number('caught', 'Bugs caught', String(r.caught), r.caught),
    number(
      'wrong',
      'Wrong findings',
      r.wrong + r.caught > 0 ? qaReportShare(r.wrong, r.wrong + r.caught) : '0',
      r.wrong,
    ),
    number(
      'could_not_test',
      'Could not test',
      qaReportShare(r.couldNotTest, r.tested),
      r.couldNotTest,
    ),
    number(
      'timed',
      'Added time (median)',
      qaReportSpreadText(r.waited) ?? 'Not measured',
      r.waited.count,
    ),
    number('missed', 'Missed', String(r.missed), r.missed),
  ];
}

/** The smaller numbers. Those without anything behind them are left out. */
export function qaReportDetails(r: QaReport): QaReportNumber[] {
  const line = (group: QaReportGroup, label: string, value: string | null, count: number) =>
    value !== null && count > 0 ? [{ group, label, value, empty: false }] : [];
  return [
    ...line('tested', 'Changes tested', String(r.tested), r.tested),
    ...line('unsettled', 'Findings not settled', String(r.unsettled), r.unsettled),
    ...line('flaky', 'Passed on the second try', String(r.flaky), r.flaky),
    ...line('test_data', 'Cases that got test data', String(r.testData), r.testData),
    ...line('nothing_to_test', 'Nothing to test', String(r.nothingToTest), r.nothingToTest),
    ...line('fixed', 'Time in QA fix rounds', qaReportSpreadText(r.fixing), r.fixing.count),
    ...line('tested', 'App start-up', qaReportSpreadText(r.startUp), r.startUp.count),
    ...line('tested', 'Testing', qaReportSpreadText(r.testing), r.testing.count),
  ];
}

/** What each number means. Shown with the report. */
export const QA_REPORT_DEFINITIONS: ReadonlyArray<{ term: string; meaning: string }> = [
  {
    term: 'Bug caught',
    meaning:
      'A case failed twice, and passed after the agent changed product code. An app that did not start, and did after such a change, counts too.',
  },
  {
    term: 'Product code',
    meaning:
      'Decided by file name: everything except tests, documentation, .agent-hub settings, and files or folders with "seed", "fixture", "factories", or "test", "sample" or "demo data" in their name. Changes tested before this was recorded count as product code, and the report says how many there are.',
  },
  {
    term: 'Wrong finding',
    meaning:
      'The agent disputed a failure, and QA no longer saw it when it tested again. The share is of all settled findings: caught and wrong.',
  },
  {
    term: 'Passed on the second try',
    meaning:
      'A case failed once and passed when it was tried again, or passed later although nothing in the change was different. Not counted as wrong or as caught.',
  },
  {
    term: 'Findings not settled',
    meaning: 'A case failed twice, and QA did not see it pass before the run ended.',
  },
  {
    term: 'Cases that got test data',
    meaning:
      'A case lacked test data and could be tested on a later commit, or it failed and passed after only test data, tests or documentation changed. Not a caught bug.',
  },
  {
    term: 'Could not test',
    meaning:
      'QA set out to test the change and ended without a result, by the newest round. The share is of all tested changes; those with nothing to test, without QA or cancelled are left out.',
  },
  {
    term: 'Added time',
    meaning:
      'From the end of the CI checks to the end of QA, over all rounds of a change. Starting the app beside the checks adds nothing. Only changes in which QA got to test count. The first number is the median.',
  },
  {
    term: 'Time in QA fix rounds',
    meaning:
      'From a QA result the agent was asked to act on, until review and checks were done again. Comes on top of the added time.',
  },
  {
    term: 'Missed',
    meaning: 'Changes a person marked with "QA missed this". Nothing is guessed.',
  },
];

/** The rules of `qaReportAdvice`. */
export const QA_ADVICE_RULES = {
  /** Fewer tested changes say too little. */
  minTested: 20,
  /** In Required, each change QA cannot test waits for a person. */
  maxCouldNotTest: 0.1,
  /** Of the changes that got a result; each would have been held back for nothing. */
  maxWrongChanges: 0.05,
  /** Of the changes that got a result. */
  maxMissed: 0.1,
} as const;

export interface QaReportAdvice {
  required: boolean;
  text: string;
}

const changes = (n: number) => `${n} change${n === 1 ? '' : 's'}`;

/**
 * Whether Required looks reasonable. The first rule that speaks against it
 * decides. Null when the numbers are not the project's, or QA is off. It only
 * advises: nothing reads it to change the setting.
 */
export function qaReportAdvice(r: QaReport): QaReportAdvice | null {
  const mode = finalizeQaMode(r);
  if (mode === 'off' || r.partial) return null;
  const { minTested, maxCouldNotTest, maxWrongChanges, maxMissed } = QA_ADVICE_RULES;
  const stay = (why: string): QaReportAdvice => ({
    required: false,
    text: `${mode === 'required' ? 'Advisory fits better for now' : 'Stay on Advisory'}: ${why}`,
  });
  if (r.tested < minTested) {
    return stay(
      `QA set out to test only ${changes(r.tested)} in this period, and it takes at least ${minTested} to judge.`,
    );
  }
  if (r.couldNotTest / r.tested > maxCouldNotTest) {
    const main = r.reasons[0];
    const why = main
      ? ` The most common reason: ${lower(QA_REPORT_REASON_LABELS[main.reason])}.`
      : '';
    return stay(
      `QA could not test ${qaReportShare(r.couldNotTest, r.tested, ' changes')}, and with Required each of them would wait for a person.${why}`,
    );
  }
  const judged = r.passed + r.failed;
  if (r.wrongChanges / judged > maxWrongChanges) {
    return stay(
      `QA reported a problem that was not there in ${qaReportShare(r.wrongChanges, judged, ' changes')}.`,
    );
  }
  if (r.missedJudged / judged > maxMissed) {
    return stay(
      `people marked ${qaReportShare(r.missedJudged, judged, ' changes')} with a result as missed by QA.`,
    );
  }
  return {
    required: true,
    text: `${mode === 'required' ? 'Required still looks reasonable' : 'Required looks reasonable'}: QA gave a result for ${qaReportShare(judged, r.tested, ' changes')}, with ${r.wrong} wrong finding${r.wrong === 1 ? '' : 's'} and ${r.missedJudged} missed.`,
  };
}

/** For use inside a sentence. "QA" keeps its capitals. */
const lower = (label: string) =>
  /^[A-Z][a-z ]/.test(label) ? label[0]!.toLowerCase() + label.slice(1) : label;

export function qaReportOutageText(o: QaReportOutage, formatTime: (at: number) => string): string {
  const when = o.ongoing
    ? `QA itself has been broken since ${formatTime(o.from)}`
    : `QA itself was broken from ${formatTime(o.from)} to ${formatTime(o.to)}`;
  return `${when}. That hit ${changes(o.changes)}, through no fault of ${o.changes === 1 ? 'its' : 'their'} own.`;
}

const GROUP_LABELS: Partial<Record<QaReportGroup, string>> = {
  tested: 'Changes tested',
  caught: 'Bugs caught',
  wrong: 'Wrong findings',
  flaky: 'Passed on the second try',
  test_data: 'Cases that got test data',
  unsettled: 'Findings not settled',
  could_not_test: 'Could not test',
  timed: 'Added time',
  fixed: 'QA fix rounds',
  missed: 'Missed',
  nothing_to_test: 'Nothing to test',
};

/** What the list shows after a number was pressed. */
export function qaReportGroupLabel(group: QaReportGroup, days: number): string {
  const reason = group.startsWith('could_not_test.')
    ? QA_REPORT_REASON_LABELS[group.slice('could_not_test.'.length) as QaReportReason]
    : GROUP_LABELS[group];
  return `${reason}, last ${days} days`;
}

export const QA_REPORT_TEXT = {
  title: 'How well QA works',
  period: 'Period',
  days: (days: number) => `Last ${days} days`,
  loading: 'Loading the report',
  loadFailed: 'The report could not be loaded.',
  retry: 'Try again',
  empty: 'QA did not test anything in this period.',
  partial: 'These numbers cover only the changes you can see, not the whole project.',
  reasons: 'Why it could not test:',
  caught: 'Bugs caught before merge',
  moreCaught: (n: number) => `${n} more`,
  unchecked: (n: number) =>
    `For ${n} of these it was not recorded which files the fix changed, so a fix of only test data cannot be ruled out.`,
  watch: 'Watch video',
  details: 'More numbers and what they mean',
  clear: 'Show all changes',
  mark: 'QA missed this',
  markHelp:
    'Mark this when a problem in this change got past QA. It counts as a miss in the report.',
  note: 'What did it miss? (optional)',
  save: 'Mark as missed',
  cancel: 'Cancel',
  undo: 'Undo',
  marked: 'QA missed this',
  markFailed: 'That could not be saved. Try again.',
  by: (name: string | null, when: string) => `Marked by ${name ?? 'someone'}, ${when}`,
} as const;

export const QA_MISS_NOTE_MAX = 1000;
export const QA_MISS_EVENT_ACTION = 'miss_updated';

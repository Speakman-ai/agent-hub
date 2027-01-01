/**
 * The operations report of a self-running project: what `GET
 * /api/projects/:projectId/operations-reports` sends, when a report is due, and how
 * its figures read on web, on mobile and in the email.
 *
 * A report covers whole UTC days, `periodStart` included and `periodEnd` excluded, so
 * its figures count the same days as the spend caps and the Costs page.
 */
import { formatUsd } from './infraSpend.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export const REPORT_FREQUENCIES = ['day', 'week', 'month'] as const;
export type ReportFrequency = (typeof REPORT_FREQUENCIES)[number];

export interface ReportSchedule {
  /** `month`: on the first day of each month. */
  every: ReportFrequency;
  /** 0 is Sunday. Only used by `week`. */
  weekday: number;
  /** Hour of the day in UTC. */
  hour: number;
}

export const DEFAULT_REPORT_SCHEDULE: ReportSchedule = { every: 'week', weekday: 1, hour: 8 };

export interface ReportFigure {
  /** snake_case and stable within its section. */
  key: string;
  label: string;
  value: number;
  unit: 'count' | 'usd' | 'percent';
  /** What to know about the figure, such as that it is an estimate. */
  note?: string;
}

export interface ReportItem {
  title: string;
  detail?: string;
  /** ISO time. */
  at?: string;
  /** Hash path of the page it is on, such as `#/deployments/shop`. */
  route?: string;
}

export interface ReportList {
  title: string;
  items: ReportItem[];
  /** How many more there are than `items` holds. */
  more: number;
}

export interface ReportSection {
  key: string;
  title: string;
  figures: ReportFigure[];
  lists: ReportList[];
  /** Full sentences. */
  notes: string[];
  /** Why there are no figures, when the section could not be read. */
  unavailable: string | null;
}

/** What a report holds, as it was when it was made. It never changes after that. */
export interface ReportContent {
  /** What only a person can do, first in every report. */
  waiting: ReportItem[];
  /** The titles of the sections that could not say whether something waits. */
  waitingUnknown: string[];
  sections: ReportSection[];
}

export interface OperationsReportListItem {
  id: string;
  /** ISO times at midnight UTC. */
  periodStart: string;
  periodEnd: string;
  createdAt: string;
  /** The main figures in one line. */
  headline: string;
  /** How many things waited for a person. */
  waiting: number;
}

export interface OperationsReportWire extends Omit<OperationsReportListItem, 'waiting'> {
  projectId: string;
  /** Sentences made from the figures below. A model chose which ones. */
  summary: string | null;
  /** Why there is no summary. Null while there is one, or it is still to come. */
  summaryNote: string | null;
  /** What went wrong with the email. Null when it was sent or is still to be. */
  emailNote: string | null;
  /** The summary or the email is still to come, so the fields above can change. */
  settling: boolean;
  content: ReportContent;
}

export interface OperationsReportsWire {
  projectId: string;
  schedule: ReportSchedule;
  /** ISO time. */
  nextAt: string;
  /** Whether this caller may change the schedule. */
  canChange: boolean;
  /** Newest first. */
  reports: OperationsReportListItem[];
}

// When a report is due

const isBoundary = (schedule: ReportSchedule, day: number): boolean => {
  const at = new Date(day);
  if (schedule.every === 'week') return at.getUTCDay() === schedule.weekday;
  return schedule.every === 'day' || at.getUTCDate() === 1;
};

const midnight = (at: number): number => Math.floor(at / DAY_MS) * DAY_MS;

/** When the report of a period that ended at `boundary` goes out. */
export const reportSendTime = (schedule: ReportSchedule, boundary: number): number =>
  boundary + schedule.hour * HOUR_MS;

/** The end of the latest period whose report should have gone out by `now`. */
export function lastReportBoundary(schedule: ReportSchedule, now: number): number {
  let day = midnight(now);
  while (!isBoundary(schedule, day) || reportSendTime(schedule, day) > now) day -= DAY_MS;
  return day;
}

/** When the next report after `now` goes out. */
export function nextReportTime(schedule: ReportSchedule, now: number): number {
  let day = midnight(now);
  while (!isBoundary(schedule, day) || reportSendTime(schedule, day) <= now) day += DAY_MS;
  return reportSendTime(schedule, day);
}

// Words

export const REPORTS_COPY = {
  title: 'Reports',
  hint: 'What happened in this project, sent to the person automatic work reports to.',
  schedule: 'Schedule',
  every: 'Send a report',
  weekday: 'On',
  hour: 'At',
  save: 'Save schedule',
  scheduleAsk: 'An Admin, or the person automatic work reports to, can change the schedule.',
  none: 'No report yet.',
  back: 'All reports',
  summary: 'Summary',
  waiting: 'What is waiting for you',
  nothingWaiting: 'Nothing is waiting for you.',
  asSent: 'These are the figures as they were when the report was made.',
  failed: 'The reports could not be loaded.',
  reportFailed: 'This report could not be loaded.',
  unavailable: 'Agent Hub could not read this when it made the report.',
} as const;

export const REPORT_FREQUENCY_LABELS: Record<ReportFrequency, string> = {
  day: 'Every day',
  week: 'Every week',
  month: 'Every month',
};

export const WEEKDAYS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const;

export const reportHourLabel = (hour: number): string => `${String(hour).padStart(2, '0')}:00 UTC`;

export function reportScheduleText(schedule: ReportSchedule): string {
  const when = {
    day: 'Every day',
    week: `Every ${WEEKDAYS[schedule.weekday]}`,
    month: 'On the first day of every month',
  }[schedule.every];
  return `${when} at ${reportHourLabel(schedule.hour)}`;
}

const utc = (iso: string, options: Intl.DateTimeFormatOptions): string =>
  new Date(iso).toLocaleString('en-US', { timeZone: 'UTC', ...options });

/** "Dec 24, 2026, 10:03 UTC". */
export const reportTime = (iso: string): string =>
  `${utc(iso, {
    ...{ month: 'short', day: 'numeric', year: 'numeric' },
    ...{ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' },
  })} UTC`;

/** "Dec 21, 2026 to Dec 27, 2026": both days are in the report. */
export function reportPeriod(report: { periodStart: string; periodEnd: string }): string {
  const day = (iso: string) => utc(iso, { month: 'short', day: 'numeric', year: 'numeric' });
  const last = new Date(Date.parse(report.periodEnd) - DAY_MS).toISOString();
  return Date.parse(last) <= Date.parse(report.periodStart)
    ? day(report.periodStart)
    : `${day(report.periodStart)} to ${day(last)}`;
}

/** "5 minutes", "3 hours", "2 days". Rounded down, so a wait is never overstated. */
export function durationText(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  const [n, unit] =
    minutes < 60
      ? [minutes, 'minute']
      : minutes < 48 * 60
        ? [Math.floor(minutes / 60), 'hour']
        : [Math.floor(minutes / (24 * 60)), 'day'];
  return minutes === 0 ? 'less than a minute' : `${n} ${unit}${n === 1 ? '' : 's'}`;
}

/** "1 card", "2 cards". */
export const countText = (n: number, one: string, many = `${one}s`): string =>
  `${n} ${n === 1 ? one : many}`;

export function reportFigureText(figure: Pick<ReportFigure, 'value' | 'unit'>): string {
  if (figure.unit === 'usd') return formatUsd(figure.value);
  return figure.unit === 'percent' ? `${Number(figure.value.toFixed(2))}%` : String(figure.value);
}

/** Under an empty or partly read "What is waiting for you". Null when the list says it all. */
export function reportWaitingNote(
  content: Pick<ReportContent, 'waiting' | 'waitingUnknown'>,
): string | null {
  const { waiting, waitingUnknown } = content;
  if (waitingUnknown.length > 0) {
    return `Agent Hub could not read everything when it made this report. Something may also be waiting under: ${waitingUnknown.join(', ')}.`;
  }
  return waiting.length === 0 ? REPORTS_COPY.nothingWaiting : null;
}

export const reportMoreText = (more: number): string => `and ${more} more`;

const itemLines = (item: ReportItem): string[] => [
  `- ${item.title}${item.at ? ` (${reportTime(item.at)})` : ''}`,
  ...(item.detail ? [`  ${item.detail}`] : []),
];

/** The report in plain text, for the email. The pages show the same fields in the same order. */
export function reportText(report: Pick<OperationsReportWire, 'summary' | 'content'>): string {
  const { summary, content } = report;
  const note = reportWaitingNote(content);
  const blocks = [
    ...(summary ? [summary] : []),
    [
      REPORTS_COPY.waiting.toUpperCase(),
      ...content.waiting.flatMap(itemLines),
      ...(note ? [note] : []),
    ].join('\n'),
    ...content.sections.map((section) =>
      [
        section.title.toUpperCase(),
        ...(section.unavailable ? [section.unavailable] : []),
        ...section.figures.map(
          (f) => `${f.label}: ${reportFigureText(f)}${f.note ? ` (${f.note})` : ''}`,
        ),
        ...section.lists.flatMap((list) => [
          `${list.title}:`,
          ...list.items.flatMap(itemLines),
          ...(list.more > 0 ? [reportMoreText(list.more)] : []),
        ]),
        ...section.notes,
      ].join('\n'),
    ),
  ];
  return blocks.join('\n\n');
}

// Addresses

/** The Reports page of a project, or one report on it, as a view of the web app. */
export const reportsView = (projectId: string, reportId?: string | null): string =>
  `reports:${projectId}${reportId ? `:${reportId}` : ''}`;

/** The project and report a `reports:` view names, or null for any other view. */
export function parseReportsView(
  view: string,
): { projectId: string; reportId: string | null } | null {
  const [head, projectId, reportId] = view.split(':');
  return head === 'reports' && projectId ? { projectId, reportId: reportId || null } : null;
}

/** Hash path of a page that carries its project in the view, such as `costs:shop`. */
export const viewRoute = (view: string): string => `#/${encodeURIComponent(view)}`;

/** The one address of a report: the email, the inbox and the page itself use it. */
export const reportRoute = (projectId: string, reportId: string): string =>
  viewRoute(reportsView(projectId, reportId));

/** Whether the project has reports at all: created with the option, and it is on. */
export const hasReports = (project: { autonomy?: unknown } | null | undefined): boolean =>
  (project?.autonomy as { enabled?: boolean } | null | undefined)?.enabled === true;

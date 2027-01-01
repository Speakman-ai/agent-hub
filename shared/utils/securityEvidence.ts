/**
 * The evidence log of a project created with the self-running option: what `GET
 * /api/projects/:projectId/evidence-log` sends, its two export formats and the words the
 * web and mobile pages share.
 *
 * A period is whole UTC days, its start included and its end excluded, as in the
 * operations report.
 */
import { reportTime } from './operationsReport.js';
import { controlChips } from './securityScanner.js';

const DAY_MS = 86_400_000;

export const EVIDENCE_KINDS = [
  'scan',
  'finding',
  'change',
  'deploy',
  'approval',
  'price',
  'autonomy',
] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export const EVIDENCE_KIND_LABELS: Record<EvidenceKind, string> = {
  scan: 'Security scan',
  finding: 'Finding',
  change: 'Change',
  deploy: 'Deploy',
  approval: 'Approval',
  price: 'Plan or price',
  autonomy: 'Self-running settings',
};

/** How a change ended that was merged while no check of the merged commit is recorded. */
export const UNCHECKED_CHANGE_RESULT = 'Merged, no checks recorded';

/** Somebody with an account on this Hub, or the Hub itself. */
export interface EvidencePerson {
  /** What they did, such as "Merged by". */
  role: string;
  /** Null for Agent Hub itself. */
  userId: string | null;
  name: string;
}

export interface EvidenceEntry {
  id: string;
  /** ISO time. */
  at: string;
  kind: EvidenceKind;
  title: string;
  /** How it ended, in a few words. */
  result: string;
  people: EvidencePerson[];
  /** Short sentences. */
  details: string[];
  /** Control ids of the scanner, such as `SOC2-CC6.1`. Only where a rule names some. */
  controls: string[];
  /** A commit, deployment or approval id, to find it again. */
  reference: string | null;
  /** Hash path of the page it is on. */
  route: string | null;
}

export interface EvidenceLogWire {
  projectId: string;
  projectName: string;
  /** ISO times at midnight UTC, the end excluded. */
  periodStart: string;
  periodEnd: string;
  retentionDays: number;
  /** Oldest first. */
  entries: EvidenceEntry[];
}

/** How long entries can be kept, in days. */
export const EVIDENCE_RETENTION_DAYS = [365, 730, 1095, 2555] as const;
export const DEFAULT_EVIDENCE_RETENTION_DAYS = 365;
export const EVIDENCE_MAX_DAYS = 366;

export const retentionText = (days: number): string => {
  const years = Math.round(days / 365);
  return years === 1 ? '1 year' : `${years} years`;
};

export const EVIDENCE_COPY = {
  title: 'Evidence log',
  hint: 'What was scanned, changed, deployed, priced and approved in this project, and by whom.',
  from: 'First day',
  to: 'Last day',
  previous: 'Week before',
  next: 'Week after',
  utc: 'Days are in UTC.',
  none: 'Nothing was recorded in this period.',
  failed: 'The evidence log could not be loaded.',
  adminOnly: 'Only an Admin or Owner can open the evidence log.',
  keep: 'Keep entries for',
  exportCsv: 'Export as CSV',
  exportJson: 'Export as JSON',
  exportFailed: 'The export did not work.',
  keepFailed: 'The time could not be saved.',
  notDays: 'Choose a first and a last day, at most a year apart.',
  openFromSecurity: 'Evidence log',
  shorten: (days: number): string =>
    `Entries older than ${retentionText(days)} are removed for good. Keep them for ${retentionText(days)} only?`,
} as const;

/** What the page says about how long entries stay. */
export const retentionNote = (days: number): string =>
  `Entries are kept for ${retentionText(days)}. Nobody can change or delete one before that. Deleting the project deletes its log, so export it first.`;

/** Whether the project has an evidence log: created with the option, also while it is off. */
export const hasEvidenceLog = (project: { autonomy?: unknown } | null | undefined): boolean =>
  !!project?.autonomy;

/** The page as a view of the web app. */
export const evidenceView = (projectId: string): string => `evidence:${projectId}`;

// Periods

/** `YYYY-MM-DD` of a moment, in UTC. */
export const utcDay = (at: number): string => new Date(at).toISOString().slice(0, 10);

/** Midnight UTC of a `YYYY-MM-DD` day, or null for anything else. */
export function dayStart(day: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const at = Date.parse(`${day}T00:00:00Z`);
  return Number.isNaN(at) || utcDay(at) !== day ? null : at;
}

/** Both days are in it. */
export interface EvidenceDays {
  first: string;
  last: string;
}

/** The week, Monday to Sunday, `now` is in. */
export function evidenceWeek(now: number): EvidenceDays {
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  const monday = today - ((new Date(today).getUTCDay() + 6) % 7) * DAY_MS;
  return { first: utcDay(monday), last: utcDay(monday + 6 * DAY_MS) };
}

export const shiftDays = (days: EvidenceDays, by: number): EvidenceDays => ({
  first: utcDay(dayStart(days.first)! + by * DAY_MS),
  last: utcDay(dayStart(days.last)! + by * DAY_MS),
});

/** The query of the API for these days: its `to` is excluded. Null when they are no period. */
export function evidenceQuery(days: EvidenceDays): { from: string; to: string } | null {
  const from = dayStart(days.first);
  const last = dayStart(days.last);
  if (from === null || last === null || last < from) return null;
  if (last - from >= EVIDENCE_MAX_DAYS * DAY_MS) return null;
  return { from: days.first, to: utcDay(last + DAY_MS) };
}

// Words

export const evidenceTime = (entry: Pick<EvidenceEntry, 'at'>): string => reportTime(entry.at);

export const personText = (person: EvidencePerson): string => `${person.role} ${person.name}`;

export const evidenceControls = (entry: Pick<EvidenceEntry, 'controls'>): string[] =>
  controlChips(entry.controls).map((chip) => chip.label);

// Export

export type EvidenceFormat = 'csv' | 'json';

export const evidenceFileName = (
  log: Pick<EvidenceLogWire, 'projectId' | 'periodStart' | 'periodEnd'>,
  format: EvidenceFormat,
): string =>
  `evidence-${log.projectId}-${log.periodStart.slice(0, 10)}-to-${utcDay(Date.parse(log.periodEnd) - DAY_MS)}.${format}`;

export const EVIDENCE_CSV_COLUMNS = [
  'id',
  'at',
  'kind',
  'title',
  'result',
  'people',
  'details',
  'controls',
  'reference',
] as const;

/** A value a spreadsheet neither splits nor runs as a formula. */
function cell(value: string): string {
  const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** One line per entry of the page, in the same order. Lists are joined with "; ". */
export function evidenceCsv(log: Pick<EvidenceLogWire, 'entries'>): string {
  const lines = log.entries.map((e) =>
    [
      ...[e.id, e.at, e.kind, e.title, e.result],
      e.people.map(personText).join('; '),
      e.details.join('; '),
      e.controls.join('; '),
      e.reference ?? '',
    ]
      .map(cell)
      .join(','),
  );
  return [EVIDENCE_CSV_COLUMNS.join(','), ...lines].join('\r\n') + '\r\n';
}

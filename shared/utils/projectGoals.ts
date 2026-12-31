/**
 * The goals of a self-running project (`.agent-hub/goals.md`): what the server
 * sends, and the words and number formats web and mobile show for it. The server
 * parses and writes the file (`server/project-goals-file.ts`).
 */

export const PROJECT_GOALS_FILE = '.agent-hub/goals.md';
export const MAX_GOAL_MEASURES = 5;
/** Longest text of one part of the goals, in characters. */
export const GOAL_TEXT_MAX = 20_000;
export const GOAL_MEASURE_NAME_MAX = 80;
export const GOAL_MEASURE_UNIT_MAX = 30;
/** The source of a measure whose number a person enters. */
export const ENTERED_NUMBER_SOURCE = 'entered_number';

export interface GoalMeasure {
  /** Stable while the name changes: entered numbers and their history belong to it. */
  id: string;
  name: string;
  /** Key of a registered source, such as `uptime`. */
  source: string;
  /** What an entered number counts, such as "customers". Null for every other source. */
  unit: string | null;
}

export interface ProjectGoals {
  /** Who the product is for. */
  audience: string;
  must: string;
  /** What it must not become. Empty when nothing was ruled out. */
  mustNot: string;
  measures: GoalMeasure[];
  /** The text under the frontmatter. */
  notes: string;
}

/** The file as it is somewhere: on the default branch, or in the session of an edit. */
export interface GoalsDocument {
  /** Changes whenever the file does. Null while there is no file. */
  version: string | null;
  /** Null when there is no file or it could not be parsed. */
  goals: ProjectGoals | null;
  parseError: string | null;
  /** The text of a file that could not be parsed, to repair it. */
  raw: string | null;
}

export interface GoalMeasureReading extends GoalMeasure {
  /** Null when no such source is registered. */
  sourceLabel: string | null;
  sourceDescription: string | null;
  /** `percent`, `usd`, or the word after the number. */
  valueUnit: string;
  /** Null when it cannot be read now; `reason` then says why. */
  value: number | null;
  /** ISO time the value was read, or entered. */
  readAt: string | null;
  reason: string | null;
  /** Whether a person enters it. */
  entered: boolean;
  enteredBy: string | null;
}

export interface GoalSourceInfo {
  key: string;
  label: string;
  description: string;
}

export interface ProjectGoalsWire {
  projectId: string;
  /** Whether this caller may edit the goals and enter numbers: an Admin or Owner, as a person. */
  canEdit: boolean;
  /** Null when the project has no readable repository. */
  document: GoalsDocument | null;
  measures: GoalMeasureReading[];
  /** What a measure can be read from. */
  sources: GoalSourceInfo[];
  /** This caller's last edit, while it is not merged. */
  pending: {
    sessionId: string;
    agentId: string;
    /** Another edit goes into the same session. False once it is on its way through Finalize. */
    open: boolean;
    document: GoalsDocument;
  } | null;
}

/** Body of `PUT /api/projects/:projectId/goals`: the goals, or the whole file to repair one. */
export interface GoalsEdit {
  version: string | null;
  goals?: ProjectGoals;
  content?: string;
}

/** The document an edit starts from. */
export function editedDocument(wire: ProjectGoalsWire): GoalsDocument | null {
  return wire.pending?.document ?? wire.document;
}

type GoalTextKey = 'audience' | 'must' | 'mustNot' | 'notes';

/** The text parts, in the order both clients show them. */
export const GOAL_TEXT_FIELDS: ReadonlyArray<{
  key: GoalTextKey;
  label: string;
  hint: string;
  required: boolean;
}> = [
  { key: 'audience', label: 'Who it is for', hint: 'The people who use it.', required: true },
  { key: 'must', label: 'What it must do', hint: 'What it has to do for them.', required: true },
  {
    key: 'mustNot',
    label: 'What it must not become',
    hint: 'A boundary the agents keep to, also when a measure would improve.',
    required: false,
  },
  { key: 'notes', label: 'Notes', hint: 'Anything else worth knowing.', required: false },
];

export const GOALS_COPY = {
  title: 'Goals',
  hint: 'What the product is for, and the numbers that show whether a change helped. The agents plan from it.',
  fileHint: `Kept in the repository as ${PROJECT_GOALS_FILE}, which may be public. Write what the product is meant to do, never a password or key. Values of the measures are not in the file.`,
  measures: 'Measures',
  noMeasures: 'No measures yet.',
  empty: 'Nothing written.',
  missing: 'This project has no goals file yet.',
  noRepository: 'The repository of this project could not be read, so there are no goals to show.',
  loadFailed: 'The goals could not be loaded.',
  parseFailed: 'The goals file could not be parsed:',
  readOnly: 'Only an Admin or Owner can edit the goals.',
  edit: 'Edit goals',
  write: 'Write goals',
  repair: 'Repair the file',
  save: 'Save in a session',
  saveHint:
    'Saving commits the change in a session. Press Finalize there; the goals here change once it is merged.',
  cancel: 'Cancel',
  addMeasure: 'Add a measure',
  removeMeasure: 'Remove',
  measureName: 'Name',
  measureSource: 'Read from',
  measureUnit: 'What the number counts',
  enter: 'Save number',
  enterLabel: 'New number',
  notANumber: 'Enter a number, such as 37 or 4.5.',
  pendingOpen: 'Your last edit is in a session and not merged yet. Editing again continues it.',
  pendingShipping:
    'Your last edit is on its way through Finalize. It shows here once it is merged.',
  openPending: 'Open the session',
} as const;

const grouped = (value: number, digits: number): string => {
  const [whole, part] = Math.abs(value).toFixed(digits).split('.') as [string, string?];
  return `${value < 0 ? '-' : ''}${whole.replace(/\B(?=(\d{3})+$)/g, ',')}${part ? `.${part}` : ''}`;
};

/** "99.93%", "$1,204.50", "1,204 visits". */
export function formatMeasureValue(value: number, unit: string): string {
  if (unit === 'usd') return grouped(value, 2).replace(/^(-?)/, '$1$$');
  const digits = Math.min(2, (String(value).split('.')[1] ?? '').length);
  const number = grouped(value, digits);
  if (unit === 'percent') return `${number}%`;
  return unit ? `${number} ${unit}` : number;
}

export function measureValueText(measure: GoalMeasureReading): string {
  if (measure.value === null) return measure.entered ? 'No number yet' : 'Not readable';
  return formatMeasureValue(measure.value, measure.valueUnit);
}

/** When the value was read or entered, or why there is none. */
export function measureReadText(measure: GoalMeasureReading): string {
  if (measure.value === null) return measure.reason ?? 'It could not be read.';
  const at = measure.readAt
    ? ` ${measure.readAt.slice(0, 10)} ${measure.readAt.slice(11, 16)} UTC`
    : '';
  if (!measure.entered) return `Read${at}`;
  return `Entered${at}${measure.enteredBy ? ` by ${measure.enteredBy}` : ''}`;
}

export function measureSourceText(measure: GoalMeasureReading): string {
  if (!measure.sourceLabel) return `Unknown source "${measure.source}"`;
  return `${measure.sourceLabel}. ${measure.sourceDescription ?? ''}`.trim();
}

export const emptyGoals = (): ProjectGoals => ({
  ...{ audience: '', must: '', mustNot: '', notes: '' },
  measures: [],
});

/** Starts with a letter, so it is a valid id whatever the name is. */
export function measureIdFor(name: string, taken: readonly string[]): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40)
    .replace(/_+$/, '');
  const base = /^[a-z]/.test(slug) ? slug : slug ? `measure_${slug}` : 'measure';
  if (!taken.includes(base)) return base;
  for (let n = 2; ; n++) if (!taken.includes(`${base}_${n}`)) return `${base}_${n}`;
}

/** A number a person typed, or null. A comma groups thousands only where it can. */
export function parseMeasureNumber(text: string): number | null {
  const trimmed = text.trim();
  if (!/^-?(\d+|\d{1,3}(,\d{3})+)(\.\d+)?$/.test(trimmed)) return null;
  const value = Number(trimmed.replace(/,/g, ''));
  return Number.isFinite(value) && Math.abs(value) <= 1e15 ? value : null;
}

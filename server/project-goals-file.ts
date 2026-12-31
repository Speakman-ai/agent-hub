/**
 * The goals file of a self-running project: parsing, writing, and the first one,
 * made of what the person typed in New Project. Frontmatter holds who the product
 * is for (`audience`), what it must do (`must`), what it must not become
 * (`must_not`) and up to five `measures`; the text under it is free notes.
 *
 * A file that does not fit is reported as a whole and never half read: an agent
 * that plans from it must not miss a boundary because of a typo.
 */
import { createHash } from 'crypto';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { splitFrontmatter } from './project-rules.js';
import type { ProvisioningPayload } from './provisioning/orchestrator.js';
import { subscribeToJob } from './provisioning/orchestrator.js';
import type { Project } from './types.js';
import {
  APP_TYPE_OPTIONS,
  AUTH_PROVIDER_OPTIONS,
  IDK,
  INTEGRATION_OPTIONS,
} from '../shared/utils/adaptiveQuestionnaire.js';
import {
  ENTERED_NUMBER_SOURCE,
  GOAL_MEASURE_NAME_MAX,
  GOAL_MEASURE_UNIT_MAX,
  GOAL_TEXT_FIELDS,
  GOAL_TEXT_MAX,
  MAX_GOAL_MEASURES,
  PROJECT_GOALS_FILE,
  measureIdFor,
  type GoalMeasure,
  type GoalsDocument,
  type ProjectGoals,
} from '../shared/utils/projectGoals.js';

export const GOALS_FILE_MAX_BYTES = 512 * 1024;

const FILE_KEYS = { audience: 'audience', must: 'must', mustNot: 'must_not' } as const;
const KNOWN_KEYS: readonly string[] = [...Object.values(FILE_KEYS), 'measures'];
const MEASURE_KEYS: readonly string[] = ['id', 'name', 'source', 'unit'];

const clean = (text: string): string => text.replace(/\r\n?/g, '\n').trim();

function textOf(value: unknown, key: string): string {
  if (value === undefined || value === null) return '';
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    return clean(value.map((item) => `- ${clean(item as string)}`).join('\n'));
  }
  if (typeof value !== 'string') throw new Error(`${key} must be text or a list of texts`);
  return clean(value);
}

/** The first thing wrong with the goals, or null. */
export function goalsProblem(goals: ProjectGoals): string | null {
  for (const { key, required } of GOAL_TEXT_FIELDS) {
    const name = key === 'notes' ? 'the text under the frontmatter' : FILE_KEYS[key];
    if (required && !goals[key].trim()) return `${name} is missing`;
    if (goals[key].length > GOAL_TEXT_MAX) {
      return `${name} is longer than ${GOAL_TEXT_MAX} characters`;
    }
  }
  if (goals.measures.length > MAX_GOAL_MEASURES) {
    return `measures has ${goals.measures.length} entries, and at most ${MAX_GOAL_MEASURES} are allowed`;
  }
  const ids = new Set<string>();
  for (const [i, m] of goals.measures.entries()) {
    const at = `measure ${i + 1}`;
    if (!m.name.trim()) return `${at} has no name`;
    if (m.name.length > GOAL_MEASURE_NAME_MAX) {
      return `the name of ${at} is longer than ${GOAL_MEASURE_NAME_MAX} characters`;
    }
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(m.source)) {
      return `the source of ${at} must be a name such as uptime`;
    }
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(m.id)) {
      return `the id of ${at} must be lower case letters, digits and underscores`;
    }
    if (ids.has(m.id)) return `two measures have the id ${m.id}`;
    ids.add(m.id);
    if ((m.unit?.length ?? 0) > GOAL_MEASURE_UNIT_MAX) {
      return `the unit of ${at} is longer than ${GOAL_MEASURE_UNIT_MAX} characters`;
    }
  }
  return null;
}

function unknownKey(value: object, known: readonly string[]): string | undefined {
  return Object.keys(value).find((key) => !known.includes(key));
}

function measuresOf(value: unknown): GoalMeasure[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error('measures must be a list');
  const entries = value.map((entry: unknown, i) => {
    const at = `measure ${i + 1}`;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error(`${at} must have a name and a source`);
    }
    const odd = unknownKey(entry, MEASURE_KEYS);
    if (odd) throw new Error(`${at} has an unknown key "${odd}"`);
    const m = entry as Record<string, unknown>;
    for (const key of MEASURE_KEYS) {
      if (m[key] !== undefined && m[key] !== null && typeof m[key] !== 'string') {
        throw new Error(`${key} of ${at} must be text`);
      }
    }
    const text = (key: string) => clean((m[key] as string | null | undefined) ?? '');
    return { id: text('id'), name: text('name'), source: text('source'), unit: text('unit') };
  });
  const ids = entries.map((m) => m.id).filter(Boolean);
  return entries.map((m) => {
    const id = m.id || measureIdFor(m.name, ids);
    if (!m.id) ids.push(id);
    return { ...m, id, unit: (m.source === ENTERED_NUMBER_SOURCE && m.unit) || null };
  });
}

export type ParsedGoals = { goals: ProjectGoals; error: null } | { goals: null; error: string };

/** Never throws. */
export function parseGoalsFile(text: string): ParsedGoals {
  if (Buffer.byteLength(text) > GOALS_FILE_MAX_BYTES) {
    return { goals: null, error: `The file is larger than ${GOALS_FILE_MAX_BYTES} bytes` };
  }
  const { yamlText, body, error } = splitFrontmatter(text);
  if (yamlText === null) {
    return { goals: null, error: error ?? 'The file does not start with frontmatter (---)' };
  }
  try {
    const data: unknown = parseYaml(yamlText);
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      throw new Error('Frontmatter must be a YAML mapping');
    }
    const odd = unknownKey(data, KNOWN_KEYS);
    if (odd) throw new Error(`Unknown key "${odd}"`);
    const fm = data as Record<string, unknown>;
    const goals: ProjectGoals = {
      audience: textOf(fm[FILE_KEYS.audience], FILE_KEYS.audience),
      must: textOf(fm[FILE_KEYS.must], FILE_KEYS.must),
      mustNot: textOf(fm[FILE_KEYS.mustNot], FILE_KEYS.mustNot),
      measures: measuresOf(fm.measures),
      notes: body,
    };
    const problem = goalsProblem(goals);
    if (problem) throw new Error(problem);
    return { goals, error: null };
  } catch (err) {
    const message = err instanceof Error ? err.message.split('\n')[0]! : String(err);
    return { goals: null, error: message.replace(/:$/, '') };
  }
}

/** The file for these goals. Throws when they do not fit. */
export function goalsFileContent(input: ProjectGoals): string {
  const goals: ProjectGoals = {
    audience: clean(input.audience),
    must: clean(input.must),
    mustNot: clean(input.mustNot),
    notes: clean(input.notes),
    measures: input.measures.map((m) => ({
      id: m.id,
      name: clean(m.name),
      source: m.source,
      unit: (m.source === ENTERED_NUMBER_SOURCE && clean(m.unit ?? '')) || null,
    })),
  };
  const problem = goalsProblem(goals);
  if (problem) throw new Error(problem);
  const yaml = stringifyYaml(
    {
      [FILE_KEYS.audience]: goals.audience,
      [FILE_KEYS.must]: goals.must,
      [FILE_KEYS.mustNot]: goals.mustNot,
      measures: goals.measures.map(({ unit, ...m }) => (unit ? { ...m, unit } : m)),
    },
    { lineWidth: 0 },
  );
  return `---\n${yaml}---\n${goals.notes ? `\n${goals.notes}\n` : ''}`;
}

/** The id git gives a file with this text. */
export function gitBlobId(text: string): string {
  const bytes = Buffer.from(text, 'utf8');
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

export function goalsDocument(text: string | null): GoalsDocument {
  if (text === null) return { version: null, goals: null, parseError: null, raw: null };
  const { goals, error } = parseGoalsFile(text);
  return { version: gitBlobId(text), goals, parseError: error, raw: goals ? null : text };
}

// The first file

const AUDIENCE = /\b(?:for|helps?|lets?|allows?|enables?)\b/i;
const BOUNDARY =
  /\b(?:must|should|shall|may) (?:not|never)\b|\b(?:mustn|shouldn)['’]t\b|^(?:no|not|never|avoid|don['’]t|do not)\b/i;

const sentencesOf = (text: string): string[] =>
  text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

/** The labels of picked questionnaire options. An open answer ("idk") names none. */
function labelsOf(
  options: ReadonlyArray<{ value: string; label: string }>,
  answer: unknown,
): string[] {
  const picked = Array.isArray(answer) ? answer : [answer];
  return options.filter((o) => o.value !== IDK && picked.includes(o.value)).map((o) => o.label);
}

const DEFAULT_MEASURES: GoalMeasure[] = [
  { id: 'visits', name: 'Visits', source: 'replay_sessions', unit: null },
  { id: 'errors', name: 'Errors', source: 'log_error_rate', unit: null },
  { id: 'support', name: 'Requests for help', source: 'support_tickets', unit: null },
  { id: 'uptime', name: 'Uptime', source: 'uptime', unit: null },
];

/**
 * Goals in the person's own words. The whole description is what the product must
 * do; its sentences that name people or a limit are repeated in those parts.
 */
export function goalsFromDescription(
  project: Pick<Project, 'name'>,
  payload: ProvisioningPayload,
): ProjectGoals {
  const description = clean(String(payload.description ?? payload.prompt ?? ''));
  const sentences = sentencesOf(description);
  const people = sentences.filter((s) => AUDIENCE.test(s) && !BOUNDARY.test(s));
  const limits = sentences.filter((s) => BOUNDARY.test(s));
  const answers = [
    ['Kind of product', labelsOf(APP_TYPE_OPTIONS, payload.appType)],
    ['Needs', labelsOf(INTEGRATION_OPTIONS, payload.integrations)],
    ['Sign-in', labelsOf(AUTH_PROVIDER_OPTIONS, payload.authDetail)],
  ] as const;
  const lines = answers.flatMap(([name, labels]) =>
    labels.length ? [`${name}: ${labels.join(', ')}.`] : [],
  );
  const extra = lines.length ? `\n\n${lines.join('\n')}` : '';
  const fit = (text: string, room = GOAL_TEXT_MAX) => text.slice(0, room).trim();
  return {
    audience: fit((people.length ? people : sentences.slice(0, 1)).join(' ')),
    must: `${fit(description, GOAL_TEXT_MAX - extra.length)}${extra}`,
    mustNot: fit(limits.join(' ')) || `Nothing was ruled out when ${project.name} was created.`,
    measures: DEFAULT_MEASURES,
    notes: `The goals of ${project.name}, from the description it was created with.`,
  };
}

/** Write the first goals file into a new checkout that has none. Never throws. */
export function writeFirstGoals(
  project: Project,
  workspaceDir: string,
  payload: ProvisioningPayload,
): void {
  if (!project.autonomy) return;
  const file = path.join(workspaceDir, PROJECT_GOALS_FILE);
  try {
    if (!existsSync(workspaceDir) || existsSync(file)) return;
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, goalsFileContent(goalsFromDescription(project, payload)));
  } catch (err) {
    console.error(`[goals] the first goals of ${project.id} were not written:`, err);
  }
}

/** Part of creating a repository: the file is there before anything is committed. */
export function seedGoalsOnScaffold(
  jobId: string,
  project: Project,
  workspaceDir: string,
  payload: ProvisioningPayload,
): void {
  if (!project.autonomy) return;
  subscribeToJob(jobId, (ev) => {
    if (ev.type === 'phase' && ev.phase === 'copy-template' && ev.status === 'ok') {
      writeFirstGoals(project, workspaceDir, payload);
    }
  });
}

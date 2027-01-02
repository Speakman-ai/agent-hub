/**
 * The goals of a self-running project: the committed file as it is on the default
 * branch, with the current value of each measure and its history. For other modules:
 *   - {@link readProjectGoals}: the parsed goals and each measure's value now
 *   - {@link goalMeasureHistory}: a measure's readings by day
 *   - {@link goalMeasureAt}: its last reading at a moment, to compare around a change
 * A reading without a value is a day on which the source could not be read.
 *
 * All of them give null or nothing for a project created without the option, also
 * when its repository has such a file.
 */
import { currentDbHandle } from './db.js';
import { worktreeGitRunner } from './finalize/base-drift.js';
import { defaultBranchCommit, type QaSetupCommit } from './finalize/qa-setup.js';
import { goalMeasureSource, type GoalMeasureResult } from './goal-measure-registry.js';
import './goal-measures/replay-sessions.js';
import './goal-measures/log-error-rate.js';
import './goal-measures/support-tickets.js';
import './goal-measures/deploys.js';
import './goal-measures/production-app.js';
import './goal-measures/visitor-sources.js';
import './goal-measures/revenue.js';
import './goal-measures/entered-number.js';
import { correctSignUpHistory } from './goal-measures/sign-up-history.js';
import { outsideOrg } from './org-context.js';
import { orgIdOfHandle } from './org-databases.js';
import { GOALS_FILE_MAX_BYTES, goalsDocument } from './project-goals-file.js';
import {
  goalReadingsBetween,
  latestGoalReading,
  measureKey,
  recordGoalGap,
  recordGoalValue,
  type GoalReading,
} from './project-goals-store.js';
import type { Project } from './types.js';
import {
  PROJECT_GOALS_FILE,
  type GoalMeasure,
  type GoalMeasureReading,
  type GoalsDocument,
} from '../shared/utils/projectGoals.js';

/** Long enough for clients that ask together, short enough to notice a merge. */
export const GOALS_CACHE_MS = 15_000;
/** The last run of a UTC day decides that day's value. */
export const GOAL_MEASURES_CRON = '53 * * * *';

export interface ProjectGoalsReading {
  /** Null when the project has no readable repository. */
  document: GoalsDocument | null;
  /** One per measure of the goals. `enteredBy` is a user id. */
  measures: GoalMeasureReading[];
}

const cache = new Map<string, { at: number; reading: Promise<ProjectGoalsReading> }>();

/** The goals file at a commit. */
export async function goalsAtCommit(commit: QaSetupCommit): Promise<GoalsDocument> {
  const git = worktreeGitRunner(commit.repoPath);
  const listed = await git(['ls-tree', '-l', commit.headSha, '--', PROJECT_GOALS_FILE]);
  const found = /^(\d+) \w+ ([0-9a-f]+) +(\d+|-)\t/.exec(listed);
  if (!found) return goalsDocument(null);
  const [, mode, version, size] = found as unknown as [string, string, string, string];
  const broken = (parseError: string) => ({ version, goals: null, parseError, raw: '' });
  if (!mode.startsWith('100')) return broken('It is a link or a folder, not a file');
  if (Number(size) > GOALS_FILE_MAX_BYTES) {
    return broken(`The file is larger than ${GOALS_FILE_MAX_BYTES} bytes`);
  }
  return { ...goalsDocument(await git(['cat-file', 'blob', version])), version };
}

const round = (value: number): number => Math.round(value * 100) / 100;

async function readGoals(project: Project): Promise<ProjectGoalsReading> {
  const org = currentDbHandle();
  const orgId = orgIdOfHandle(org);
  const commit = await defaultBranchCommit(project);
  const document = commit && (await goalsAtCommit(commit));
  // Recorded visits are only at hand for the active organization, also for pinned work.
  if (outsideOrg(currentDbHandle).db !== org.db)
    throw new Error('the organization changed meanwhile');
  const now = Date.now();
  const readOne = async (measure: GoalMeasure): Promise<GoalMeasureReading> => {
    const source = goalMeasureSource(measure.source);
    let result: GoalMeasureResult;
    let failed = false;
    try {
      result = source
        ? await source.read({ project, org, orgId, measure, now })
        : { unreadable: `Agent Hub has no source called ${measure.source}.` };
      if ('value' in result && !Number.isFinite(result.value)) throw new Error('not a number');
    } catch (err) {
      console.error(`[goals] ${measure.source} of ${project.id} could not be read:`, err);
      result = { unreadable: 'Agent Hub could not read this now.' };
      failed = true;
    }
    const read = 'value' in result ? result : null;
    const value = read && round(read.value);
    if (source && !source.entered) {
      const series = [org.db, project.id, measureKey(measure)] as const;
      const { basis = null } = result;
      if (value !== null) recordGoalValue(...series, value, new Date(now), null, basis);
      else if ('unreadable' in result) {
        // A failure says nothing about the figure, so what was read earlier that day stays.
        recordGoalGap(...series, result.unreadable, new Date(now), { keepValue: failed, basis });
      }
    }
    return {
      ...measure,
      sourceLabel: source?.label ?? null,
      sourceDescription: source?.description ?? null,
      valueUnit: measure.unit ?? source?.unit ?? '',
      value,
      readAt: read && (read.enteredAt ?? new Date(now).toISOString()),
      reason: 'unreadable' in result ? result.unreadable : null,
      entered: source?.entered === true,
      enteredBy: read?.enteredBy ?? null,
    };
  };
  return { document, measures: await Promise.all((document?.goals?.measures ?? []).map(readOne)) };
}

// Another org can have a project with the same id.
const slotOf = (project: Project): string => `${currentDbHandle().db.name}:${project.id}`;

/**
 * Null for a project created without the self-running option. At most
 * {@link GOALS_CACHE_MS} old; `fresh` looks at everything again.
 */
export async function readProjectGoals(
  project: Project,
  opts: { fresh?: boolean } = {},
): Promise<ProjectGoalsReading | null> {
  if (!project.autonomy) return null;
  const slot = slotOf(project);
  const known = cache.get(slot);
  if (!opts.fresh && known && Date.now() - known.at < GOALS_CACHE_MS) return known.reading;
  const entry = { at: Date.now(), reading: readGoals(project) };
  cache.set(slot, entry);
  entry.reading.catch(() => {
    if (cache.get(slot) === entry) cache.delete(slot);
  });
  return entry.reading;
}

/** Store the number a person entered for a measure. */
export function enterGoalValue(
  project: Project,
  measure: GoalMeasure,
  value: number,
  userId: string | null,
): void {
  recordGoalValue(currentDbHandle().db, project.id, measureKey(measure), value, new Date(), userId);
  cache.delete(slotOf(project));
}

/** The readings of a measure from one UTC day to another, both included, oldest first. */
export function goalMeasureHistory(
  project: Project,
  measure: GoalMeasure,
  fromDay: string,
  toDay: string,
): GoalReading[] {
  if (!project.autonomy) return [];
  return goalReadingsBetween(currentDbHandle().db, project.id, measureKey(measure), fromDay, toDay);
}

/** The last reading at `at`. A day keeps one, so it can be from the day before. */
export function goalMeasureAt(
  project: Project,
  measure: GoalMeasure,
  at: Date,
): GoalReading | null {
  if (!project.autonomy) return null;
  return latestGoalReading(currentDbHandle().db, project.id, measureKey(measure), at.toISOString());
}

/** Read every measure once, so its history has the days on which nobody looked. */
export async function recordGoalMeasures(projects: readonly Project[]): Promise<void> {
  const handle = currentDbHandle();
  const { db } = handle;
  for (const project of projects.filter((p) => p.autonomy?.enabled)) {
    // The list is of the organization that was active when this began.
    if (currentDbHandle().db !== db) return;
    correctSignUpHistory(db, orgIdOfHandle(handle), project.id);
    await readProjectGoals(project, { fresh: true }).catch((err: unknown) => {
      console.error(`[goals] the measures of ${project.id} were not recorded:`, err);
    });
  }
}

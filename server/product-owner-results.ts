/**
 * Whether the measure of an epic moved, from the values the Hub kept by day. Worked out
 * here so that the agent that planned the epic never judges its own result.
 */
import { currentDbHandle, getStmts } from './db.js';
import { correctSignUpHistory } from './goal-measures/sign-up-history.js';
import { orgIdOfHandle } from './org-databases.js';
import { goalMeasureAt } from './project-goals.js';
import type { ProductRunRow } from './product-owner-schema.js';
import { listProductRuns, patchProductRun } from './product-owner-store.js';
import type { KanbanEpicRow, Project } from './types.js';
import { goalMeasureSource, sameBasis } from './goal-measure-registry.js';
import type { GoalMeasure } from '../shared/utils/projectGoals.js';
import type { EpicReview, ProductCase } from '../shared/utils/productOwner.js';

const DAY_MS = 86_400_000;

export const parsedCase = (run: Pick<ProductRunRow, 'case_json'>): ProductCase | null =>
  run.case_json ? (JSON.parse(run.case_json) as ProductCase) : null;

function review(project: Project, run: ProductRunRow, dueAt: number, now: number): EpicReview {
  const measure = run.measure_json ? (JSON.parse(run.measure_json) as GoalMeasure) : null;
  const epic = getStmts().getKanbanEpic.get(run.epic_id) as KanbanEpicRow | undefined;
  const direction = parsedCase(run)?.direction ?? null;
  const shipped = run.epic_shipped_at!;
  const base = {
    epicId: run.epic_id!,
    epicName: epic?.name ?? 'a deleted epic',
    measureName: measure?.name ?? null,
    unit: measure ? (measure.unit ?? goalMeasureSource(measure.source)?.unit ?? '') : '',
    ...{ direction, before: run.measure_before, after: null },
    shippedAt: new Date(shipped).toISOString(),
    judgedAt: new Date(now).toISOString(),
  };
  const unknown = (reason: string): EpicReview => ({ ...base, result: 'unknown', reason });
  if (!measure || !direction) return unknown('It served no measure.');
  if (base.before === null) {
    const started = run.epic_started_at;
    const why = started && goalMeasureAt(project, measure, new Date(started))?.unreadable;
    return unknown(
      why
        ? `The measure could not be read when it started. ${why}`
        : 'The measure had no value when it started.',
    );
  }
  const last = goalMeasureAt(project, measure, new Date(dueAt));
  if (!last || Date.parse(last.readAt) <= shipped) {
    return unknown('The measure got no new value after it shipped.');
  }
  if (last.value === null) {
    return unknown(
      `The measure could not be read after it shipped. ${last.unreadable ?? ''}`.trim(),
    );
  }
  if (!sameBasis(measure.source, last.basis, run.measure_before_basis)) {
    // Only the income of the app has a basis: the Stripe account it was read from.
    return {
      ...unknown(
        run.measure_before_basis && last.basis
          ? 'Another Stripe account was connected in between, so the values before and after do not compare.'
          : 'It is not recorded which Stripe account one of the values is from, so the two do not compare.',
      ),
      before: null,
    };
  }
  const change = last.value - base.before;
  const moved = direction === 'up' ? change > 0 : change < 0;
  return { ...base, after: last.value, result: moved ? 'moved' : 'not_moved', reason: null };
}

/** Judge every shipped epic whose measure has had its time, once. */
export function judgeShippedEpics(project: Project, measureDays: number, now: number): void {
  // A result is final, and visits nobody measured can have been reported since the last
  // snapshot of the measures.
  const org = currentDbHandle();
  correctSignUpHistory(org.db, orgIdOfHandle(org), project.id);
  for (const run of listProductRuns(project.id)) {
    if (run.state !== 'started' || !run.epic_shipped_at || run.result_json) continue;
    const dueAt = run.epic_shipped_at + measureDays * DAY_MS;
    if (dueAt > now) continue;
    patchProductRun(run.id, { result_json: JSON.stringify(review(project, run, dueAt, now)) });
  }
}

/**
 * Results no earlier run named, for the run that plans now. What an attempt of that same
 * run was given is given to its next one too, and a failed run named nothing.
 */
export function unreportedReviews(projectId: string, runId: string): EpicReview[] {
  const runs = listProductRuns(projectId);
  const named = new Set(
    runs
      .filter((r) => r.state !== 'failed' && r.id !== runId)
      .flatMap((r) => (JSON.parse(r.reviews_json) as EpicReview[]).map((e) => e.epicId)),
  );
  return runs
    .flatMap((r) => (r.result_json ? [JSON.parse(r.result_json) as EpicReview] : []))
    .filter((r) => !named.has(r.epicId))
    .reverse();
}

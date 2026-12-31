/**
 * Rows of launches (`launch-run-schema.ts`), and what other modules ask about one.
 * No decisions about how a launch goes on: those are in `launch-run.ts`.
 */
import { randomUUID } from 'crypto';
import { getDb } from './db.js';
import type { LaunchRunRow, LaunchStepRow } from './launch-run-schema.js';
import { isProductionAppSize, type ProductionAppSize } from './preview/production-app-size.js';
import type { Project } from './types.js';
import { LAUNCH_STEPS, type LaunchStepId } from '../shared/utils/launchRun.js';

/**
 * The settings a project is created with so that its agents finish work without a person:
 * a change that passed Finalize is merged, and the acceptance cases of a ticket are
 * approved by the Hub. A person can change both in the project's settings.
 */
export const launchProjectSettings = (): Pick<
  Project,
  'githubWorkflow' | 'acceptanceCasesApproval'
> => ({ githubWorkflow: { autoMerge: true }, acceptanceCasesApproval: 'auto' });

/**
 * Record the launch of a project that is being created. Called from there only, so no
 * existing project can get one. False when the project has one already or was created
 * without the option.
 */
export function createLaunchRun(
  project: Project,
  input: {
    description: string;
    createdBy: string | null;
    appSize?: ProductionAppSize | null;
    now?: number;
  },
): boolean {
  const description = input.description.trim();
  if (!project.autonomy || !description) return false;
  const db = getDb();
  const now = input.now ?? Date.now();
  return db.transaction(() => {
    const made = db
      .prepare(
        `INSERT INTO launch_runs (project_id, id, state, step, description, created_by, app_size, created_at)
         VALUES (?, ?, 'running', 'plan', ?, ?, ?, ?) ON CONFLICT(project_id) DO NOTHING`,
      )
      .run(
        project.id,
        randomUUID(),
        description,
        input.createdBy,
        input.appSize ?? null,
        now,
      ).changes;
    if (!made) return false;
    const step = db.prepare('INSERT INTO launch_run_steps (project_id, step) VALUES (?, ?)');
    for (const id of LAUNCH_STEPS) step.run(project.id, id);
    patchLaunchStep(project.id, 'plan', { state: 'running', started_at: now });
    return true;
  })();
}

export const getLaunchRun = (projectId: string): LaunchRunRow | null =>
  (getDb().prepare('SELECT * FROM launch_runs WHERE project_id = ?').get(projectId) as
    | LaunchRunRow
    | undefined) ?? null;

/** Whether the project was created with a launch, over or not. */
export const hasLaunch = (project: Project): boolean =>
  !!project.autonomy && getLaunchRun(project.id) !== null;

/** The size the app of a launched project starts with, when one was chosen. */
export function launchAppSize(projectId: string): ProductionAppSize | null {
  const size = getLaunchRun(projectId)?.app_size;
  return isProductionAppSize(size) ? size : null;
}

/** Launches with something left to do: a step, or a notice that is not delivered. */
export const listOpenLaunchRuns = (): LaunchRunRow[] =>
  getDb()
    .prepare(
      `SELECT * FROM launch_runs WHERE state IN ('running','waiting') OR notice IS NOT NULL
        ORDER BY created_at`,
    )
    .all() as LaunchRunRow[];

export const getLaunchStep = (projectId: string, step: LaunchStepId): LaunchStepRow =>
  getDb()
    .prepare('SELECT * FROM launch_run_steps WHERE project_id = ? AND step = ?')
    .get(projectId, step) as LaunchStepRow;

export function listLaunchSteps(projectId: string): LaunchStepRow[] {
  const rows = getDb()
    .prepare('SELECT * FROM launch_run_steps WHERE project_id = ?')
    .all(projectId) as LaunchStepRow[];
  return LAUNCH_STEPS.flatMap((id) => rows.filter((r) => r.step === id));
}

const assignments = (patch: object): string =>
  Object.keys(patch)
    .map((column) => `${column} = @${column}`)
    .join(', ');

export function patchLaunchRun(
  projectId: string,
  patch: Partial<Omit<LaunchRunRow, 'project_id' | 'id'>>,
): void {
  getDb()
    .prepare(`UPDATE launch_runs SET ${assignments(patch)} WHERE project_id = @_project`)
    .run({ ...patch, _project: projectId });
}

export function patchLaunchStep(
  projectId: string,
  step: LaunchStepId,
  patch: Partial<Omit<LaunchStepRow, 'project_id' | 'step'>>,
): void {
  getDb()
    .prepare(
      `UPDATE launch_run_steps SET ${assignments(patch)}
        WHERE project_id = @_project AND step = @_step`,
    )
    .run({ ...patch, _project: projectId, _step: step });
}

/** The launch whose epic this session is planning now, with nobody there to answer it. */
export function launchPlannedIn(sessionId: string | null | undefined): LaunchRunRow | null {
  if (!sessionId) return null;
  return (
    (getDb()
      .prepare(
        `SELECT r.* FROM launch_run_steps s JOIN launch_runs r USING (project_id)
          WHERE s.session_id = ? AND s.step = 'plan' AND r.step = 'plan'
            AND r.state IN ('running','waiting') AND s.counted IS NOT s.session_id`,
      )
      .get(sessionId) as LaunchRunRow | undefined) ?? null
  );
}

/**
 * Whether merges to the default branch must not deploy yet: the project is being
 * launched, and what is merged until its first deploy is a part of an app.
 */
export function launchHoldsMergeDeploys(projectId: string): boolean {
  const run = getLaunchRun(projectId);
  return run !== null && run.state !== 'done';
}

export function deleteLaunchRun(projectId: string): void {
  const db = getDb();
  db.prepare('DELETE FROM launch_run_steps WHERE project_id = ?').run(projectId);
  db.prepare('DELETE FROM launch_runs WHERE project_id = ?').run(projectId);
}

/**
 * Changes QA could not finish testing because the AI engine of its agent kept
 * failing: the first case passed, the other two were never reached.
 *
 *   - "Color cards by label" in the fixture project, two days old. QA has worked
 *     there since, so nobody is notified about it;
 *   - "Print a daily total" in the project "QA Engine Down", which has Finalize QA
 *     on and no newer result. The Hub's own alert check notifies the Admins within
 *     a minute.
 */
import { randomUUID } from 'crypto';
import { currentDbHandle } from '../db.js';
import { saveProjects } from '../project-model.js';
import {
  completeQaRunIfCovered,
  markQaRunRunning,
  recordQaResult,
  startQaRun,
} from '../qa-status.js';
import type { Project } from '../types.js';
import {
  finishFixtureRound,
  insertFixtureChecks,
  insertFixtureEnvironment,
  insertFixturePlan,
  insertFixtureRun,
  MINUTE,
} from './qa-rows.js';
import type { HubRequest } from './seed.js';

export const ENGINE_DOWN_PROJECT_ID = 'qa-engine-down';
const HEAD_SHA = 'e9f3'.repeat(10);
const REASON =
  'The AI engine of the QA agent failed 3 times in a row. The last error: claude-code stopped before it finished the turn.';

/** Adds what an earlier start has not added yet. */
export async function seedFixtureQaEngineFaults(opts: {
  request: HubRequest;
  cwd: string;
  /** The fixture project. */
  projectId: string;
  findProject: (id: string) => Project | null | undefined;
  engineDownProjectId?: string;
}): Promise<void> {
  const { request, cwd, findProject, engineDownProjectId: id = ENGINE_DOWN_PROJECT_ID } = opts;
  if (!findProject(id)) {
    const res = await request('POST', '/api/projects', {
      json: { id, name: 'QA Engine Down', cwd, color: '#ef4444' },
    });
    if (res.status !== 201) {
      throw new Error(`Preview fixture: creating ${id} answered ${res.status}`);
    }
  }
  // Set directly: over the API it takes a readiness check that found the project testable.
  findProject(id)!.finalizeQa = { mode: 'advisory' };
  saveProjects();

  seedFault(opts.projectId, 46 * 60, 'Color cards by label', [
    ['A label colors its card', 'Open the board and give "Fix login" the label "bug"'],
    ['The color stays after a reload', 'Reload the board'],
    ['A card without a label has no color', 'Remove the label again'],
  ]);
  seedFault(id, 20, 'Print a daily total', [
    ['The total is on the page', 'Open the day report'],
    ['The total adds up', 'Compare it with the list above it'],
    ['An empty day shows zero', 'Open the report of a day without orders'],
  ]);
}

function seedFault(
  projectId: string,
  minutesAgo: number,
  title: string,
  cases: ReadonlyArray<readonly [title: string, steps: string]>,
): void {
  const { db, stmts: s } = currentDbHandle();
  const known = db
    .prepare('SELECT 1 FROM finalize_runs WHERE project_id = ? AND head_sha = ?')
    .get(projectId, HEAD_SHA);
  if (known) return;
  db.transaction(() => {
    const endedAt = Date.now() - minutesAgo * MINUTE;
    const run = insertFixtureRun({
      ...{ projectId, sessionId: randomUUID(), ownerId: null, headSha: HEAD_SHA },
      branch: `feature/${title.toLowerCase().replace(/\W+/g, '-')}`,
      ...{ startedAt: endedAt - 20 * MINUTE, endedAt },
    });
    const plan = insertFixturePlan(run, {
      ...{ title, goal: '' },
      cases: cases.map(([name, steps]) => ({ title: name, steps, expected: `${name}.` })),
    });
    insertFixtureChecks(run, 1, endedAt - 9 * MINUTE);
    const environmentId = insertFixtureEnvironment(run, {
      ...{ attempt: 1, bootedAt: endedAt - 8 * MINUTE, endedAt },
    });
    const { run: qaRun } = startQaRun(plan.id, {});
    s.setQaRunFinalizeEnvironment.run(environmentId, HEAD_SHA, qaRun.id);
    markQaRunRunning(qaRun.id);
    plan.cases.forEach((c, i) =>
      recordQaResult(
        qaRun.id,
        c.id,
        i === 0
          ? { verdict: 'pass', actual: 'As expected.' }
          : { verdict: 'blocked', actual: REASON },
      ),
    );
    db.prepare('UPDATE qa_runs SET agent_error = ? WHERE id = ?').run(REASON, qaRun.id);
    completeQaRunIfCovered(qaRun.id);
    finishFixtureRound(run, {
      ...{ plan, environmentId, qaRunIds: [qaRun.id], round: 1, fixRounds: 0, endedAt },
      stop: { code: 'qa_agent_failed', reason: REASON },
      followUp: { kind: 'none' },
    });
  })();
}

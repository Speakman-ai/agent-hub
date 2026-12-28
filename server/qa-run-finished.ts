/**
 * What happens once a QA run reaches passed / failed, through the results route
 * or the finish action: file finding cards, post the run summary, and let the
 * auto-rerun trigger see the outcome.
 */
import type { AssignCardDeps } from './kanban-assign.js';
import { processQaAutoRerun } from './qa-auto-rerun.js';
import { fileQaFindingCards } from './qa-findings.js';
import { postQaRunSummary } from './qa-results.js';
import type { QaRunLaunchDeps } from './qa-run-launch.js';
import type { QaPlanRow } from './types.js';

export type QaRunFinishedDeps = AssignCardDeps & QaRunLaunchDeps;

/**
 * Card rows and result links are written before the first await inside
 * `fileQaFindingCards`, so the summary already links them; assignment (the
 * fix-session spawn) completes in the background.
 */
export function afterQaRunFinished(deps: QaRunFinishedDeps, plan: QaPlanRow, runId: string): void {
  fileQaFindingCards(deps, runId)
    .then((outcomes) => {
      if (outcomes.length > 0) {
        deps.broadcast({
          type: 'qa_update',
          projectId: plan.project_id,
          planId: plan.id,
          action: 'findings_filed',
          runId,
        });
      }
    })
    .catch((err) => console.error(`[qa] filing finding cards failed run=${runId}:`, err));
  const project = deps.findProject(plan.project_id);
  if (project) postQaRunSummary({ broadcast: deps.broadcast, project }, runId);
  // A failed run at the iteration cap notifies the owner now; the other
  // trigger conditions wait on card and deployment updates.
  void processQaAutoRerun(deps, plan.id);
}

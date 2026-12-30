/** Whether a QA setup session has shown that its commit passes the readiness check. */
import type { DbHandle } from './db.js';
import { defaultBranchCommit, type QaSetupCommit } from './finalize/qa-setup.js';
import { isOnBranch, loadQaReadiness } from './qa-readiness.js';
import type { Project } from './types.js';
import { isQaTestable, qaReadinessGap } from '../shared/utils/qaReadiness.js';

export type QaSetupProof =
  | { ok: true; at: number }
  | { ok: false; message: string; gap: ReturnType<typeof qaReadinessGap> };

/** When setup was shown to work at this commit, or what is missing. */
export async function qaSetupProof(
  org: DbHandle,
  project: Project,
  sessionId: string,
  commit: QaSetupCommit,
): Promise<QaSetupProof> {
  const state = await loadQaReadiness(org, project, { id: sessionId, commit });
  const { result } = state;
  if (result && isQaTestable(result.level)) {
    if (result.headSha === commit.headSha && !state.outOfDate) {
      return { ok: true, at: result.finishedAt! };
    }
  }
  // Nothing was changed here and the project passes already.
  const own = await loadQaReadiness(org, project);
  const tip = await defaultBranchCommit(project);
  if (own.canTurnOn && !own.outOfDate && tip && (await isOnBranch(tip, commit.headSha))) {
    return { ok: true, at: own.result!.finishedAt! };
  }
  const gap = qaReadinessGap(result);
  return {
    ok: false,
    gap,
    message: gap
      ? `${gap.message} Next step: ${gap.nextStep}`
      : 'The last check passed, but the commit or the settings changed since. Commit everything, then run the readiness check again.',
  };
}

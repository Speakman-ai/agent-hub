/**
 * Finalize QA can only be turned on for a project the readiness check found
 * testable. Runs before the project PATCH handler, which is synchronous.
 *
 * Only the step from `off` is guarded: a project that already has QA on keeps
 * it, and may switch between modes and change limits. A person can turn it on
 * anyway with `overrideReadiness`, because some apps cannot pass every check.
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { currentDbHandle } from './db.js';
import { parseFinalizeQaPatch } from './finalize/qa-gate-policy.js';
import { loadQaReadiness } from './qa-readiness.js';
import { isAgentCaller } from './routes/approvals.js';
import type { RouteDeps } from './types.js';
import { finalizeQaMode, type FinalizeQaPatch } from '../shared/utils/finalizeQa.js';
import { FINALIZE_QA_NOT_READY_CODE } from '../shared/utils/qaReadiness.js';

export function finalizeQaTurnOnGate(deps: Pick<RouteDeps, 'findProject'>): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const raw = (req.body as { finalizeQa?: FinalizeQaPatch | null } | undefined)?.finalizeQa;
    const project = raw && deps.findProject(req.params.projectId as string);
    // The handler answers for a missing project or an invalid patch.
    const patch = project && parseFinalizeQaPatch(raw);
    if (!patch || !patch.ok || finalizeQaMode(patch.value) === 'off') return next();
    if (finalizeQaMode(project.finalizeQa) !== 'off') return next();

    if (raw.overrideReadiness === true) {
      if (isAgentCaller(req)) {
        res.status(403).json({
          error:
            'Only a person can turn on Finalize QA without a passed readiness check. Fix what the check reports instead.',
          code: 'override_needs_person',
        });
        return;
      }
      console.log(`[qa-readiness] project=${project.id}: Finalize QA turned on by override`);
      return next();
    }
    try {
      const { canTurnOn, gap } = await loadQaReadiness(currentDbHandle(), project);
      if (canTurnOn || !gap) return next();
      res.status(409).json({
        error: `Finalize QA cannot be turned on yet. ${gap.message} Next step: ${gap.nextStep}`,
        code: FINALIZE_QA_NOT_READY_CODE,
        gap,
      });
    } catch (err) {
      console.error(`[qa-readiness] reading the readiness of ${project.id} failed:`, err);
      res.status(500).json({ error: 'The QA readiness of this project could not be read.' });
    }
  };
}

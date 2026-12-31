/**
 * Admin view of running QA, PR and production environments (`/api/running-environments`).
 *
 * Works on the active organization, which is the one the caller's role was
 * checked in. Stopping is for people: an agent holds its owner's role through
 * its key, and must not end environments of other sessions with it.
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import type { RunningEnvironmentsWire } from '../../shared/utils/runningEnvironments.js';
import { currentDbHandle, type DbHandle } from '../db.js';
import {
  finalizeQaEnvironments,
  qaEnvironmentSlotUsage,
} from '../finalize/qa-environment-setup.js';
import { createQaEnvironmentStore, type QaEnvironment } from '../finalize/qa-environment-store.js';
import { getActiveOrgId, getAllOrgs, getOrg } from '../orgs.js';
import { getCurrentInstanceId, getInstance } from '../preview/production-environment-store.js';
import { stopProductionApp } from '../preview/production-deploy.js';
import { edgeMaySendTo } from '../preview/production-edge-routes.js';
import { stopProductionInstance } from '../preview/production-environment.js';
import { createPrEnvironmentStore } from '../preview/pr-environments.js';
import { readEnvironmentSweep, readRunningEnvironments } from '../preview/running-environments.js';
import { resolveVisibilityCaller } from '../project-visibility-middleware.js';
import { cancelQaRun } from '../qa-status.js';
import { requireRole } from '../roles.js';
import type { Project, RouteDeps } from '../types.js';
import { isAgentCaller } from './approvals.js';
import { StopParams } from './running-environments.openapi.js';

const BASE = '/api/running-environments';

/** A teardown can take minutes. The page shows how it goes, so only its start is awaited. */
const PR_STOP_WAIT_MS = 2_000;

function peopleOnly(req: Request, res: Response, next: NextFunction): void {
  if (isAgentCaller(req)) {
    res.status(403).json({ error: 'Environments must be stopped by a person, not an agent.' });
    return;
  }
  next();
}

export default function createRunningEnvironmentsRoutes(
  deps: Pick<RouteDeps, 'findProject' | 'prEnvironments' | 'broadcast'>,
): Router {
  const router = Router();
  const findProject = (id: string) => deps.findProject(id) as Project | null;

  /** End it now, tear it down in the background, and end the QA run that was using it. */
  function stopQa(org: DbHandle, env: QaEnvironment): void {
    // The row is marked before this returns, so the QA stage sees why its run ended.
    void finalizeQaEnvironments()
      .stop(env.id, 'stopped_by_admin')
      .catch((err: unknown) => console.warn(`[qa-env] stop of ${env.id} failed:`, err));
    const runs = org.db
      .prepare(
        `SELECT id, plan_id AS planId FROM qa_runs
          WHERE finalize_environment_id = ? AND status IN ('queued', 'running')`,
      )
      .all(env.id) as Array<{ id: string; planId: string }>;
    for (const run of runs) {
      try {
        cancelQaRun(run.id);
        deps.broadcast({
          type: 'qa_update',
          projectId: env.projectId,
          planId: run.planId,
          action: 'run_cancelled',
          runId: run.id,
        });
      } catch (err) {
        // It ended by itself meanwhile.
        console.warn(`[qa-env] cancel of QA run ${run.id} failed:`, (err as Error).message);
      }
    }
  }

  router.get(BASE, requireRole('Admin'), (req: Request, res: Response) => {
    const org = currentDbHandle();
    const orgId = getActiveOrgId();
    const now = Date.now();
    const ctx = {
      org,
      orgId,
      orgIds: new Set(getAllOrgs().map((o) => o.id)),
      findProject,
      caller: resolveVisibilityCaller(req),
      now,
    };
    const body: RunningEnvironmentsWire = {
      organization: getOrg(orgId)?.name ?? orgId,
      now,
      environments: readRunningEnvironments(ctx),
      qaSlots: qaEnvironmentSlotUsage(),
      sweep: readEnvironmentSweep(ctx),
    };
    res.json(body);
  });

  router.post(
    `${BASE}/stop-all-qa`,
    requireRole('Admin'),
    peopleOnly,
    (_req: Request, res: Response) => {
      const org = currentDbHandle();
      const live = createQaEnvironmentStore(org.db)
        .listOwed()
        .filter((env) => env.cleanup === 'none')
        // Waiting ones first, or they would take the slots that come free.
        .sort((a, b) => Number(b.waitingReason !== null) - Number(a.waitingReason !== null));
      for (const env of live) stopQa(org, env);
      res.json({ stopped: live.length });
    },
  );

  router.post(
    `${BASE}/:kind/:id/stop`,
    requireRole('Admin'),
    peopleOnly,
    async (req: Request, res: Response) => {
      const params = StopParams.safeParse(req.params);
      if (!params.success) {
        res.status(400).json({ error: 'Unknown kind of environment.' });
        return;
      }
      const { kind, id } = params.data;
      const org = currentDbHandle();
      const notFound = () => void res.status(404).json({ error: 'Environment not found.' });

      if (kind === 'production') {
        const instance = getInstance(id);
        if (instance?.orgId !== getActiveOrgId()) return notFound();
        // The one visitors get stands for the app, a second one only for itself.
        const isApp = getCurrentInstanceId(instance.orgId, instance.projectId) === id;
        if (!isApp && edgeMaySendTo(instance)) {
          res.status(409).json({
            error:
              'The production edge may still send visitors to this version. Try again in a minute, or stop the app.',
          });
          return;
        }
        res.json({
          stopped: isApp
            ? stopProductionApp(instance.projectId, deps.broadcast)
            : stopProductionInstance(id),
        });
        return;
      }
      if (kind === 'qa') {
        const env = createQaEnvironmentStore(org.db).get(id);
        if (!env) return notFound();
        const stopped = env.cleanup !== 'done';
        if (stopped) stopQa(org, env);
        res.json({ stopped });
        return;
      }

      const row = createPrEnvironmentStore(org.db).getById(id);
      if (!row || !deps.prEnvironments) return notFound();
      const project = findProject(row.project_id);
      if (!project) {
        res.status(409).json({
          error: 'Its project no longer exists. It is removed when its time limit runs out.',
        });
        return;
      }
      const pr = { source: row.source, prNumber: row.pr_number };
      const stop = deps.prEnvironments.pin().stop(project, pr);
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          stop,
          new Promise((resolve) => (timer = setTimeout(resolve, PR_STOP_WAIT_MS))),
        ]);
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
        return;
      } finally {
        clearTimeout(timer);
        stop.catch((err: unknown) => console.warn(`[pr-env] stop of ${id} failed:`, err));
      }
      res.json({ stopped: row.status !== 'stopped' || row.cleanup_pending === 1 });
    },
  );

  return router;
}

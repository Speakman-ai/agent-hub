/**
 * What the QA agent sends while it tests an environment
 * (`/api/projects/:projectId/qa/plans/:planId/runs/:runId`): the verdict of each
 * case, whether a test account could sign in, and the end of the run. Its
 * `qa.sh` wrapper calls these; the run itself is started by Finalize or the
 * readiness check.
 *
 * Every rule about runs and results lives in `qa-status.ts`; this file validates
 * input, scopes rows to the project, and maps `QaStatusError` onto HTTP. Access
 * matches the board routes: the project visibility gate on
 * `/api/projects/:projectId` runs first, then an unknown project 404s here.
 *
 * Every change broadcasts `qa_update` with `projectId` and `planId`, which the
 * broadcast filter delivers by project visibility.
 */
import { Router, type Request, type Response } from 'express';
import type { z } from 'zod';
import { getStmts } from '../db.js';
import { captureQaCaseEvidence } from '../qa-case-evidence.js';
import { QaLoginError, qaLoginBlock, reportQaSignIn } from '../qa-logins.js';
import { noteReadinessAnswer, readinessAnswerProblem } from '../qa-readiness-answers.js';
import {
  parseQaArtifactIds,
  postQaRunSummary,
  qaScreenshotsBySession,
  type QaScreenshot,
} from '../qa-results.js';
import { noteQaVerdict } from '../qa-run-video.js';
import {
  completeQaRunIfCovered,
  finishQaRun,
  qaMissingData,
  qaRunCaseIds,
  QaStatusError,
  recordQaResult,
  recordRemainingQaResults,
} from '../qa-status.js';
import type { QaPlanRow, QaResultRow, QaRunRow, RouteDeps } from '../types.js';
import { RecordQaResultRequestSchema, ReportQaSignInRequestSchema } from './qa-runs.openapi.js';

function serializeRun(r: QaRunRow) {
  return {
    id: r.id,
    planId: r.plan_id,
    iteration: r.iteration,
    scope: r.scope,
    status: r.status,
    caseIds: qaRunCaseIds(r),
    sessionId: r.session_id,
    startedBy: r.started_by,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    createdAt: r.created_at,
  };
}

function serializeResult(r: QaResultRow, screenshots: Map<string, QaScreenshot>) {
  const ids = parseQaArtifactIds(r.screenshot_artifact_ids);
  const missingData = qaMissingData(r);
  const login = qaLoginBlock(r);
  return {
    id: r.id,
    runId: r.run_id,
    caseId: r.case_id,
    caseVersion: r.case_version,
    verdict: r.verdict,
    actual: r.actual,
    notes: r.notes,
    blockedReason: missingData === null ? (login?.reason ?? null) : ('missing_test_data' as const),
    missingData,
    blockedAccount: login ? { id: login.accountId, label: login.account } : null,
    screenshotArtifactIds: ids,
    screenshots: ids.map((id) => screenshots.get(id)).filter((x): x is QaScreenshot => !!x),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** A run's results with screenshot metadata from the run session's artifacts. */
function serializeResults(run: QaRunRow) {
  const results = getStmts().listQaResultsByRun.all(run.id);
  const screenshots = qaScreenshotsBySession(
    run.session_id,
    results.flatMap((r) => parseQaArtifactIds(r.screenshot_artifact_ids)),
  );
  return results.map((r) => serializeResult(r, screenshots));
}

function parse<T extends z.ZodTypeAny>(
  schema: T,
  value: unknown,
  res: Response,
): z.infer<T> | undefined {
  const result = schema.safeParse(value);
  if (!result.success) {
    const first = result.error.issues[0];
    res.status(400).json({
      error: first?.message ?? 'Validation failed',
      details: result.error.issues.map((i) => ({ path: i.path, message: i.message })),
    });
    return undefined;
  }
  return result.data;
}

export default function createQaRunRoutes(
  deps: Pick<RouteDeps, 'findProject' | 'broadcast'>,
): Router {
  const { findProject, broadcast } = deps;
  const router = Router();
  const RUN = '/api/projects/:projectId/qa/plans/:planId/runs/:runId';

  const emit = (plan: QaPlanRow, runId: string, extra: Record<string, unknown>) =>
    broadcast({ type: 'qa_update', projectId: plan.project_id, planId: plan.id, runId, ...extra });

  /** Find the run in this project, answer for it, and map lifecycle errors to HTTP. */
  const handle =
    (fn: (args: { plan: QaPlanRow; run: QaRunRow }, req: Request, res: Response) => unknown) =>
    async (req: Request, res: Response): Promise<void> => {
      try {
        const projectId = req.params.projectId as string;
        const project = findProject(projectId);
        const plan = project && getStmts().getQaPlan.get(req.params.planId as string);
        const run =
          plan?.project_id === projectId
            ? getStmts().getQaRun.get(req.params.runId as string)
            : undefined;
        if (!plan || !run || run.plan_id !== plan.id) {
          return void res
            .status(404)
            .json({ error: `${project ? 'QA run' : 'Project'} not found` });
        }
        if (!run.finalize_environment_id) {
          return void res.status(409).json({
            error: 'This QA run has no environment of its own, so nothing can be recorded for it.',
            code: 'no_environment',
          });
        }
        await fn({ plan, run }, req, res);
      } catch (e) {
        if (e instanceof QaStatusError) {
          return void res.status(e.status).json({ ...e.details, error: e.message, code: e.code });
        }
        if (e instanceof QaLoginError) {
          return void res.status(e.status).json({ error: e.message, code: e.code });
        }
        console.error('[qa] route error:', e);
        if (!res.headersSent) res.status(500).json({ error: 'Internal error' });
      }
    };

  const finished = (plan: QaPlanRow, runId: string) => {
    emit(plan, runId, { action: 'run_finished' });
    postQaRunSummary(deps, runId);
  };

  router.get(
    RUN,
    handle(({ run }, _req, res) => {
      res.json({ run: serializeRun(run), results: serializeResults(run) });
    }),
  );

  router.post(
    `${RUN}/finish`,
    handle(({ plan, run }, _req, res) => {
      const updated = finishQaRun(run.id);
      finished(plan, run.id);
      res.json({ run: serializeRun(updated) });
    }),
  );

  router.post(
    `${RUN}/results`,
    handle(({ plan, run }, req, res) => {
      const body = parse(RecordQaResultRequestSchema, req.body, res);
      if (!body) return;
      const { caseId, allRemaining, ...input } = body;
      const readinessCase = plan.kind === 'readiness' ? getStmts().getQaCase.get(caseId) : null;
      if (readinessCase) {
        const problem = readinessAnswerProblem(readinessCase, input);
        if (problem) return void res.status(400).json({ error: problem, code: 'invalid_answer' });
      }
      const recorded = allRemaining
        ? recordRemainingQaResults(run.id, caseId, input)
        : [recordQaResult(run.id, caseId, input).case_id];
      const result = getStmts()
        .listQaResultsByRun.all(run.id)
        .find((r) => r.case_id === caseId)!;
      // Before the run can finish, which closes its browser.
      captureQaCaseEvidence(run.id, caseId);
      for (const id of recorded) {
        noteQaVerdict(run.id, id, result.verdict);
        emit(plan, run.id, { action: 'result_recorded', caseId: id });
      }
      if (readinessCase) noteReadinessAnswer(run, readinessCase);
      const ended = completeQaRunIfCovered(run.id);
      if (ended) finished(plan, run.id);
      res.json({
        result: serializeResults(run).find((r) => r.id === result.id)!,
        run: serializeRun(ended ?? getStmts().getQaRun.get(run.id)!),
      });
    }),
  );

  router.post(
    `${RUN}/sign-ins`,
    handle(async ({ plan, run }, req, res) => {
      const body = parse(ReportQaSignInRequestSchema, req.body, res);
      if (!body) return;
      if (run.status !== 'running') {
        return void res
          .status(409)
          .json({ error: `QA run ${run.iteration} is ${run.status}`, code: 'run_not_running' });
      }
      if (plan.kind === 'readiness') {
        return void res.status(400).json({
          error: 'A readiness check reports sign-ins in the --notes of its cases instead.',
          code: 'not_finalize_run',
        });
      }
      res.json({ signIn: await reportQaSignIn(run, body) });
    }),
  );

  return router;
}

/**
 * What Finalize QA tested in a project, for the QA page: the list, one entry
 * with its rounds, and the evidence behind a round. Read-only. Nothing here
 * goes through the finalized session, which may be gone; who may read what is
 * `finalize/qa-read-access.ts`. The project visibility gate is in front.
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { currentDbHandle, type DbHandle } from '../db.js';
import {
  findFinalizeQaScreenshot,
  loadFinalizeQaRunReport,
  type FinalizeQaRunFilter,
} from '../finalize/qa-fix-findings.js';
import {
  listQaHistory,
  loadQaHistoryDetail,
  resolveQaHistoryLink,
} from '../finalize/qa-history.js';
import { readFinalizeQaEnvironmentLog } from '../finalize/qa-progress.js';
import { mayReadFinalizeQaRun, qaReaderOf, type QaReader } from '../finalize/qa-read-access.js';
import { sendQaScreenshot } from '../finalize/send-qa-screenshot.js';
import type { RouteDeps } from '../types.js';
import { QaHistoryLinkQuery, QaHistoryListQuery } from './qa-history.openapi.js';

const BASE = '/api/projects/:projectId/qa';

export default function createQaHistoryRoutes(
  deps: Pick<RouteDeps, 'findProject' | 'config'>,
): Router {
  const router = Router();

  interface Context {
    org: DbHandle;
    reader: QaReader;
    projectId: string;
    params: Record<string, string>;
    /** Runs of this project the caller may read. */
    mayRead: FinalizeQaRunFilter;
  }
  const get = (path: string, handler: (ctx: Context, req: Request, res: Response) => unknown) =>
    router.get(`${BASE}${path}`, async (req, res) => {
      const params = req.params as Record<string, string>;
      const projectId = params.projectId!;
      if (!deps.findProject(projectId)) {
        return void res.status(404).json({ error: 'Project not found' });
      }
      const org = currentDbHandle();
      const reader = qaReaderOf(req as AuthenticatedRequest);
      try {
        await handler(
          {
            org,
            reader,
            projectId,
            params,
            mayRead: (run) =>
              run.project_id === projectId && mayReadFinalizeQaRun(org, reader, run.id),
          },
          req,
          res,
        );
      } catch (err) {
        console.error(`[qa-history] GET ${path} for project=${projectId} failed:`, err);
        if (!res.headersSent) res.status(500).json({ error: 'Internal error' });
      }
    });

  get('/history', ({ org, reader, projectId }, req, res) => {
    const query = QaHistoryListQuery.safeParse(req.query);
    if (!query.success) return res.status(400).json({ error: query.error.issues[0]!.message });
    const { result, q, cursor, limit } = query.data;
    return res.json(
      listQaHistory(org, reader, { projectId, filter: result, search: q, cursor, limit }),
    );
  });

  get('/history-link', ({ org, reader, projectId }, req, res) => {
    const query = QaHistoryLinkQuery.safeParse(req.query);
    if (!query.success) return res.status(400).json({ error: query.error.issues[0]!.message });
    const { plan, run } = query.data;
    return res.json(
      resolveQaHistoryLink(org, reader, projectId, { planId: plan ?? null, runId: run ?? null }),
    );
  });

  get('/history/:entryId', ({ org, reader, projectId, params }, _req, res) => {
    const detail = loadQaHistoryDetail(org, reader, projectId, params.entryId!);
    return detail ? res.json(detail) : res.status(404).json({ error: 'QA result not found' });
  });

  get('/runs/:runId/evidence', ({ org, mayRead, params }, _req, res) => {
    const found = loadFinalizeQaRunReport(org, mayRead, params.runId!);
    return found
      ? res.json({ runId: found.run.id, runStatus: found.run.status, report: found.report })
      : res.status(404).json({ error: 'QA run not found' });
  });

  get('/runs/:runId/screenshots/:artifactId', ({ org, mayRead, params }, _req, res) =>
    sendQaScreenshot(
      res,
      findFinalizeQaScreenshot(org, mayRead, params.runId!, params.artifactId!),
      deps.config,
    ),
  );

  get('/run-environments/:environmentId/log', ({ org, mayRead, params }, _req, res) => {
    const log = readFinalizeQaEnvironmentLog(org, mayRead, params.environmentId!);
    return log ? res.json(log) : res.status(404).json({ error: 'QA environment not found' });
  });

  return router;
}

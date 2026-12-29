/**
 * What Finalize QA tested in a project, for the QA page: the list, one entry
 * with its rounds, the evidence behind a round, and the report over them. All a
 * person can change is whether QA missed something in a change. Nothing here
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
  clearQaMiss,
  listQaHistory,
  loadQaHistoryDetail,
  markQaMiss,
  resolveQaHistoryLink,
} from '../finalize/qa-history.js';
import { readFinalizeQaEnvironmentLog } from '../finalize/qa-progress.js';
import { mayReadFinalizeQaRun, qaReaderOf, type QaReader } from '../finalize/qa-read-access.js';
import { loadQaReport, qaReportEntryIds } from '../finalize/qa-report.js';
import { sendQaScreenshot } from '../finalize/send-qa-screenshot.js';
import type { RouteDeps } from '../types.js';
import { canMarkQaMiss, type QaHistoryEntry } from '../../shared/utils/qaHistory.js';
import { QA_MISS_EVENT_ACTION } from '../../shared/utils/qaReport.js';
import { isAgentCaller } from './approvals.js';
import {
  QaHistoryLinkQuery,
  QaHistoryListQuery,
  QaMissRequestSchema,
  QaReportQuery,
} from './qa-history.openapi.js';

const BASE = '/api/projects/:projectId/qa';

interface Refused {
  status: 400 | 409;
  error: string;
}

export default function createQaHistoryRoutes(
  deps: Pick<RouteDeps, 'findProject' | 'config' | 'broadcast'>,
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
  type Handler = (ctx: Context, req: Request, res: Response) => unknown;
  const route = (method: 'get' | 'put' | 'delete', path: string, handler: Handler) =>
    router[method](`${BASE}${path}`, async (req, res) => {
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
        console.error(`[qa-history] ${req.method} ${path} for project=${projectId} failed:`, err);
        if (!res.headersSent) res.status(500).json({ error: 'Internal error' });
      }
    });
  const get = (path: string, handler: Handler) => route('get', path, handler);

  get('/history', async ({ org, reader, projectId }, req, res) => {
    const query = QaHistoryListQuery.safeParse(req.query);
    if (!query.success) return res.status(400).json({ error: query.error.issues[0]!.message });
    const { result, q, cursor, limit, group, days } = query.data;
    const ids = group && (await qaReportEntryIds(org, reader, projectId, group, days));
    return res.json(
      listQaHistory(org, reader, { projectId, filter: result, search: q, cursor, limit, ids }),
    );
  });

  get('/report', async ({ org, reader, projectId }, req, res) => {
    const query = QaReportQuery.safeParse(req.query);
    if (!query.success) return res.status(400).json({ error: query.error.issues[0]!.message });
    const project = deps.findProject(projectId)!;
    return res.json(await loadQaReport(org, reader, project, query.data.days));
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

  /** Answers with the entry after `change`, when a person who may read it asks. */
  const judge = (
    method: 'put' | 'delete',
    change: (ctx: Context, entry: QaHistoryEntry, req: Request) => Refused | undefined,
  ) =>
    route(method, '/history/:entryId/missed', (ctx, req, res) => {
      const { org, reader, projectId, params } = ctx;
      const load = () => loadQaHistoryDetail(org, reader, projectId, params.entryId!)?.entry;
      const entry = load();
      if (!entry) return res.status(404).json({ error: 'QA result not found' });
      if (isAgentCaller(req)) {
        return res
          .status(403)
          .json({ error: 'Only a person can say whether QA missed something.' });
      }
      const refused = change(ctx, entry, req);
      if (refused) return res.status(refused.status).json({ error: refused.error });
      deps.broadcast({ type: 'qa_update', action: QA_MISS_EVENT_ACTION, projectId });
      return res.json(load());
    });

  judge('put', ({ org, reader, projectId }, entry, req) => {
    const body = QaMissRequestSchema.safeParse(req.body ?? {});
    if (!body.success) return { status: 400, error: body.error.issues[0]!.message };
    if (!canMarkQaMiss(entry)) {
      return { status: 409, error: 'QA has not finished testing this change, or did not test it.' };
    }
    const { note } = body.data;
    markQaMiss(org, { projectId, entryId: entry.id, note, userId: reader.userId });
    return undefined;
  });

  judge('delete', ({ org, projectId }, entry) => {
    clearQaMiss(org, projectId, entry.id);
    return undefined;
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

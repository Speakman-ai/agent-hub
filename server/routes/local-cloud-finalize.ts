/**
 * /api/local/sessions/:sessionId/cloud-finalize: Finalize on a local session of
 * a project linked to a remote Hub hands the work to a cloud session. Local
 * mode only, and only a person can trigger it. The logic lives in
 * `server/local-cloud-finalize.ts`.
 */
import { Router, type Request, type Response } from 'express';
import { isLocalBundledServer } from '../local-mode.js';
import { sessionWorksInPlace } from '../project-mode.js';
import { isAgentCaller } from './approvals.js';
import {
  CloudFinalizeError,
  folderKey,
  inspectCloudFinalize,
  pollCloudFinalizeStatus,
  retryCloudRelink,
  runCloudFinalize,
  type CloudFinalizeContext,
} from '../local-cloud-finalize.js';
import type { AgentLookup, MessageRow, Project, SessionRow, Stmts } from '../types.js';
import { CloudFinalizeBody } from './local-cloud-finalize.openapi.js';

export interface LocalCloudFinalizeDeps {
  stmts: Pick<Stmts, 'getSession' | 'getMessages'>;
  findAgent: (agentId: string) => AgentLookup | null;
  activeProcesses?: Map<string, unknown>;
  broadcast?: (data: Record<string, unknown>) => void;
}

function sendError(res: Response, e: unknown) {
  if (e instanceof CloudFinalizeError) {
    res.status(e.status).json({ error: e.message, code: e.code, ...(e.details ?? {}) });
    return;
  }
  res
    .status(500)
    .json({ error: (e as Error)?.message || 'Cloud Finalize failed', code: 'internal' });
}

export default function createLocalCloudFinalizeRoutes(deps: LocalCloudFinalizeDeps): Router {
  const router = Router();

  function guard(req: Request, res: Response): boolean {
    if (!isLocalBundledServer()) {
      res.status(400).json({
        error: 'Cloud Finalize runs from the local desktop app.',
        code: 'requires_local_mode',
      });
      return false;
    }
    if (isAgentCaller(req)) {
      res.status(403).json({
        error: 'Cloud Finalize is started by a person, not an agent.',
        code: 'agent_caller',
      });
      return false;
    }
    return true;
  }

  function context(req: Request, res: Response): CloudFinalizeContext | null {
    const sessionId = String(req.params.sessionId);
    const session = deps.stmts.getSession.get(sessionId) as SessionRow | undefined;
    if (!session) {
      res.status(404).json({ error: 'Session not found', code: 'unknown_session' });
      return null;
    }
    const project: Project | null = deps.findAgent(session.agent_id)?.project ?? null;
    return {
      project,
      session,
      messages: () => deps.stmts.getMessages.all(sessionId) as MessageRow[],
    };
  }

  /** A session with a running agent turn that edits `cwd` in place. */
  function busySessionInFolder(cwd: string): string | null {
    const key = folderKey(cwd);
    for (const id of deps.activeProcesses?.keys() ?? []) {
      const row = deps.stmts.getSession.get(id) as SessionRow | undefined;
      if (!row) continue;
      const p = deps.findAgent(row.agent_id)?.project ?? null;
      if (p && sessionWorksInPlace(p, row) && folderKey(p.cwd) === key) return id;
    }
    return null;
  }

  const base = '/api/local/sessions/:sessionId/cloud-finalize';

  router.get(base, async (req: Request, res: Response) => {
    if (!guard(req, res)) return;
    const ctx = context(req, res);
    if (!ctx) return;
    try {
      res.json(await inspectCloudFinalize(ctx));
    } catch (e) {
      sendError(res, e);
    }
  });

  router.post(base, async (req: Request, res: Response) => {
    if (!guard(req, res)) return;
    const parsed = CloudFinalizeBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? 'Invalid body',
        code: 'invalid_request',
      });
      return;
    }
    const ctx = context(req, res);
    if (!ctx) return;
    try {
      res.json(
        await runCloudFinalize(ctx, parsed.data, {
          busySessionInFolder: (cwd) => busySessionInFolder(cwd),
          broadcast: deps.broadcast,
        }),
      );
    } catch (e) {
      sendError(res, e);
    }
  });

  router.post(`${base}/relink`, async (req: Request, res: Response) => {
    if (!guard(req, res)) return;
    if (!context(req, res)) return;
    try {
      res.json(await retryCloudRelink(String(req.params.sessionId)));
    } catch (e) {
      sendError(res, e);
    }
  });

  router.get(`${base}/status`, async (req: Request, res: Response) => {
    if (!guard(req, res)) return;
    if (!context(req, res)) return;
    try {
      res.json(await pollCloudFinalizeStatus(String(req.params.sessionId)));
    } catch (e) {
      sendError(res, e);
    }
  });

  return router;
}

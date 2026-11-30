/**
 * Read surface for a session's verification evidence (see
 * server/verification-evidence.ts). Finalize review and the native PR page
 * read it to show what the dev agent proved in the preview before the diff.
 * Schemas live in `verification-evidence.openapi.ts`.
 *
 * The PR routes sit under `/api/projects/:projectId`, so the project
 * visibility gate decides access: anyone who can read the PR can read its
 * session's evidence and screenshots, not only the session owner.
 */
import { Router, type Request, type Response } from 'express';
import type { ArtifactRow, Project, PullRequestRow, RouteDeps } from '../types.js';
import type { AuthenticatedRequest } from '../auth.js';
import { userOwnsSession } from '../session-ownership.js';
import {
  getSessionVerificationGate,
  listVerificationEvidence,
  sessionIdForPullRequestBranch,
  withArtifactUrls,
} from '../verification-evidence.js';
import {
  getArtifactStoreForLocation,
  ArtifactStoreUnavailableError,
} from '../artifacts/artifact-store.js';
import { sniffContentType } from '../mime-extensions.js';

/** Screenshots only: anything else could render active content in the app origin. */
const RASTER_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export default function createVerificationEvidenceRoutes(deps: RouteDeps): Router {
  const { stmts, findAgent } = deps;
  const router = Router();

  router.get('/api/sessions/:sessionId/verification', async (req: Request, res: Response) => {
    const sessionId = req.params.sessionId as string;
    if (!userOwnsSession(req as AuthenticatedRequest, sessionId)) {
      return res.status(404).json({ error: 'Session not found' });
    }
    const gate = await getSessionVerificationGate({ stmts, findAgent }, sessionId);
    if (!gate) return res.status(404).json({ error: 'Session not found' });
    return res.json(gate);
  });

  /** The PR's project, row, and Hub session, or an error already sent. */
  function resolvePull(
    req: Request,
    res: Response,
  ): { project: Project; pr: PullRequestRow; sessionId: string | null } | null {
    const project = deps.findProject(req.params.projectId as string);
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return null;
    }
    const number = Number.parseInt(String(req.params.number), 10);
    if (!Number.isFinite(number) || number <= 0) {
      res.status(400).json({ error: 'Invalid PR number' });
      return null;
    }
    const pr = stmts.getPullRequestByNumber.get(project.id, number) as PullRequestRow | undefined;
    if (!pr) {
      res.status(404).json({ error: 'Pull request not found' });
      return null;
    }
    const sessionId = sessionIdForPullRequestBranch(
      { stmts, findAgent },
      project.id,
      pr.head_branch,
    );
    return { project, pr, sessionId };
  }

  router.get(
    '/api/projects/:projectId/pulls/:number/verification',
    async (req: Request, res: Response) => {
      const ctx = resolvePull(req, res);
      if (!ctx) return;
      if (!ctx.sessionId) return res.json({ sessionId: null, gate: null });
      const gate = await getSessionVerificationGate({ stmts, findAgent }, ctx.sessionId);
      if (!gate) return res.json({ sessionId: null, gate: null });
      const base = `/api/projects/${encodeURIComponent(ctx.project.id)}/pulls/${ctx.pr.number}/verification/artifacts`;
      return res.json({
        sessionId: ctx.sessionId,
        gate: withArtifactUrls(gate, (artifactId) => `${base}/${encodeURIComponent(artifactId)}`),
      });
    },
  );

  router.get(
    '/api/projects/:projectId/pulls/:number/verification/artifacts/:artifactId',
    async (req: Request, res: Response) => {
      const ctx = resolvePull(req, res);
      if (!ctx) return;
      const artifactId = req.params.artifactId as string;
      // Only screenshots attached to this PR's evidence, never arbitrary session artifacts.
      const referenced =
        ctx.sessionId !== null &&
        listVerificationEvidence(stmts, ctx.sessionId).some((e) => e.artifactId === artifactId);
      const row = referenced
        ? (stmts.getArtifact.get(artifactId) as ArtifactRow | undefined)
        : null;
      if (!row || row.session_id !== ctx.sessionId) {
        return res.status(404).json({ error: 'Screenshot not found' });
      }
      let buf: Buffer;
      try {
        buf = await getArtifactStoreForLocation(row, deps.config).getBuffer(row.storage_key);
      } catch (err: unknown) {
        if (err instanceof ArtifactStoreUnavailableError) {
          return res.status(503).json({ error: err.message });
        }
        return res.status(500).json({ error: 'Failed to read screenshot' });
      }
      // Typed from the bytes, not the agent-chosen filename or stored type.
      const type = sniffContentType(buf);
      if (!type || !RASTER_IMAGE_TYPES.has(type)) {
        return res.status(404).json({ error: 'Screenshot not found' });
      }
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Type', type);
      res.setHeader('Content-Length', String(buf.length));
      res.setHeader('Cache-Control', 'private, max-age=300');
      return res.send(buf);
    },
  );

  return router;
}

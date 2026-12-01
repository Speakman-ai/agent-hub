/**
 * Review of pending MEMORY.md changes proposed by the reflector. Listing is
 * open to project members; approve and reject are Admin+, and approving a
 * reflector proposal also needs a verified sign-in (API keys and the no-login
 * local mode get 403 `requires_person`). Approval is the only path that
 * applies a proposed delta to the project's memory.
 */
import { Router, type Request, type Response } from 'express';
import type { RouteDeps } from '../types.js';
import { requireRole } from '../roles.js';
import { isPersonRequest } from '../auth.js';
import hubConfig from '../config.js';
import { resolveMaxRetireShare } from '../memory-entries.js';
import {
  listMemoryProposals,
  reviewMemoryProposal,
  type ReviewMemoryProposalErrorCode,
} from '../memory-proposals.js';

const STATUS_BY_CODE: Record<ReviewMemoryProposalErrorCode, number> = {
  not_found: 404,
  already_reviewed: 409,
  requires_person: 403,
  target_gone: 409,
  target_not_shown: 409,
  stale: 409,
  refused: 409,
  io: 500,
};

export default function createMemoryProposalRoutes(deps: RouteDeps): Router {
  const { findProject, broadcast } = deps;
  const router = Router();

  router.get('/api/projects/:projectId/memory-proposals', (req: Request, res: Response) => {
    const project = findProject(req.params.projectId as string);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const status = typeof req.query.status === 'string' ? req.query.status : 'pending';
    if (
      status !== 'pending' &&
      status !== 'approved' &&
      status !== 'rejected' &&
      status !== 'all'
    ) {
      return res.status(400).json({ error: 'status must be pending|approved|rejected|all' });
    }
    if (!project.ahw) return res.json({ proposals: [] });
    try {
      return res.json({ proposals: listMemoryProposals(project.ahw, status) });
    } catch (err) {
      return res.status(500).json({ error: (err as Error).message });
    }
  });

  const review = (action: 'approve' | 'reject') => (req: Request, res: Response) => {
    const project = findProject(req.params.projectId as string);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    if (!project.ahw) return res.status(404).json({ error: 'Project has no workspace' });
    const proposalId = String(req.params.proposalId ?? '').trim();
    if (!proposalId) return res.status(400).json({ error: 'proposalId required' });
    const body = (req.body ?? {}) as { reason?: unknown; confirmedTargetText?: unknown };
    if (body.confirmedTargetText !== undefined && typeof body.confirmedTargetText !== 'string') {
      return res.status(400).json({ error: 'confirmedTargetText must be a string' });
    }
    const result = reviewMemoryProposal({
      workspace: project.ahw,
      proposalId,
      action,
      // Only a verified login counts as a person; agent runs use API or spawn keys.
      reviewerIsPerson: isPersonRequest(req),
      reason: typeof body.reason === 'string' ? body.reason : undefined,
      confirmedTargetText: body.confirmedTargetText,
      maxRetireShare: resolveMaxRetireShare(hubConfig.memoryMaxRetireShare),
    });
    if (!result.ok) {
      return res.status(STATUS_BY_CODE[result.code]).json({
        error: result.error,
        code: result.code,
        ...(result.currentText !== undefined ? { currentText: result.currentText } : {}),
      });
    }
    // Same event as skill lessons: both clients refresh the review area on it.
    broadcast({
      type: 'skill_improvement_update',
      projectId: project.id,
      kind: 'memory',
      proposalId,
      action: result.record.status,
    });
    return res.json({ ok: true, proposal: result.record });
  };

  router.post(
    '/api/projects/:projectId/memory-proposals/:proposalId/approve',
    requireRole('Admin'),
    review('approve'),
  );
  router.post(
    '/api/projects/:projectId/memory-proposals/:proposalId/reject',
    requireRole('Admin'),
    review('reject'),
  );

  return router;
}

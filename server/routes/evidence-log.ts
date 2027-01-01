/**
 * The evidence log of a project created with the self-running option, and its export. An
 * Admin or Owner reads it, as a person: never an agent, which could otherwise carry out
 * who did what. Any other project answers 404.
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { getActiveOrgId } from '../orgs.js';
import { hasAtLeastRole } from '../roles.js';
import { readEvidenceLog } from '../security-evidence-log.js';
import { saveEvidenceRetention } from '../security-evidence-store.js';
import type { Project, RouteDeps } from '../types.js';
import {
  EVIDENCE_MAX_DAYS,
  dayStart,
  evidenceCsv,
  evidenceFileName,
  hasEvidenceLog,
} from '../../shared/utils/securityEvidence.js';
import {
  EvidenceExportSchema,
  EvidencePeriodSchema,
  EvidenceRetentionSchema,
} from './evidence-log.openapi.js';
import { autonomyPersonRefusal } from './project-autonomy.js';

const DAY_MS = 86_400_000;

export default function createEvidenceLogRoutes(deps: Pick<RouteDeps, 'findProject'>): Router {
  const router = Router();

  function allowed(req: Request, res: Response): Project | null {
    const project = deps.findProject(String(req.params.projectId));
    if (!project || !hasEvidenceLog(project)) {
      res.status(404).json({ error: 'Project not found' });
      return null;
    }
    const { authLocalOrgBypass, authRole } = req as AuthenticatedRequest;
    if (autonomyPersonRefusal(req) || !(authLocalOrgBypass || hasAtLeastRole(authRole, 'Admin'))) {
      res.status(403).json({ error: 'Only an Admin or Owner can open the evidence log.' });
      return null;
    }
    return project;
  }

  const read = (project: Project, period: { from: string; to: string }, res: Response) => {
    const from = dayStart(period.from);
    const to = dayStart(period.to);
    if (from === null || to === null || to <= from || to - from > EVIDENCE_MAX_DAYS * DAY_MS) {
      res
        .status(400)
        .json({ error: `The period is at least one day and at most ${EVIDENCE_MAX_DAYS}.` });
      return null;
    }
    return readEvidenceLog(project, getActiveOrgId(), { from, to });
  };

  const invalid = (res: Response, message: string | undefined): void => {
    res.status(400).json({ error: message ?? 'Invalid request' });
  };

  router.get('/api/projects/:projectId/evidence-log', (req: Request, res: Response) => {
    const project = allowed(req, res);
    if (!project) return;
    const query = EvidencePeriodSchema.safeParse(req.query);
    if (!query.success) return invalid(res, query.error.issues[0]?.message);
    const log = read(project, query.data, res);
    if (log) res.json(log);
  });

  router.get('/api/projects/:projectId/evidence-log/export', (req: Request, res: Response) => {
    const project = allowed(req, res);
    if (!project) return;
    const query = EvidenceExportSchema.safeParse(req.query);
    if (!query.success) return invalid(res, query.error.issues[0]?.message);
    const log = read(project, query.data, res);
    if (!log) return;
    const format = query.data.format ?? 'json';
    res.attachment(evidenceFileName(log, format));
    if (format === 'csv') res.type('text/csv').send(evidenceCsv(log));
    else res.type('application/json').send(JSON.stringify(log, null, 2));
  });

  router.put('/api/projects/:projectId/evidence-log/retention', (req: Request, res: Response) => {
    const project = allowed(req, res);
    if (!project) return;
    const body = EvidenceRetentionSchema.safeParse(req.body);
    if (!body.success) return invalid(res, body.error.issues[0]?.message);
    saveEvidenceRetention(project.id, body.data.retentionDays);
    res.json({ projectId: project.id, retentionDays: body.data.retentionDays });
  });

  return router;
}

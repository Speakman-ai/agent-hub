/**
 * The operations reports of a self-running project. Reading needs what every
 * `/api/projects/:projectId/*` route needs: the project visibility gate in front of the
 * routers answers 404 to anyone who cannot open the project. So do these for a project
 * created without the option, or with it turned off.
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import {
  getReport,
  listReports,
  readReportSettings,
  reportListItem,
  reportScheduleOf,
  reportWire,
  saveReportSettings,
} from '../operations-report-store.js';
import { hasAtLeastRole } from '../roles.js';
import type { Project, RouteDeps } from '../types.js';
import { hasReports, type OperationsReportsWire } from '../../shared/utils/operationsReport.js';
import { autonomyPersonRefusal } from './project-autonomy.js';
import { ReportScheduleSchema } from './operations-reports.openapi.js';

/** Over a year of weekly ones. Older reports stay readable at their address. */
const REPORTS_SHOWN = 60;
const DAY_MS = 86_400_000;

export default function createOperationsReportsRoutes(
  deps: Pick<RouteDeps, 'findProject'>,
): Router {
  const router = Router();

  function reported(req: Request, res: Response): Project | null {
    const project = deps.findProject(String(req.params.projectId));
    if (project && hasReports(project)) return project;
    res.status(404).json({ error: 'Project not found' });
    return null;
  }

  /** An Admin, or the person the reports go to. Never an agent. */
  function mayChange(req: Request, project: Project): boolean {
    const { authLocalOrgBypass, authRole, authUserId } = req as AuthenticatedRequest;
    if (autonomyPersonRefusal(req)) return false;
    return (
      !!authLocalOrgBypass ||
      hasAtLeastRole(authRole, 'Admin') ||
      (!!authUserId && authUserId === project.autonomy?.ownerUserId)
    );
  }

  const send = (req: Request, res: Response, project: Project): void => {
    const wire: OperationsReportsWire = {
      projectId: project.id,
      ...reportScheduleOf(project.id, Date.now()),
      canChange: mayChange(req, project),
      reports: listReports(project.id, REPORTS_SHOWN).map(reportListItem),
    };
    res.json(wire);
  };

  router.get('/api/projects/:projectId/operations-reports', (req: Request, res: Response) => {
    const project = reported(req, res);
    if (project) send(req, res, project);
  });

  router.get(
    '/api/projects/:projectId/operations-reports/:reportId',
    (req: Request, res: Response) => {
      const project = reported(req, res);
      if (!project) return;
      const row = getReport(project.id, String(req.params.reportId));
      if (row) res.json(reportWire(row));
      else res.status(404).json({ error: 'Report not found' });
    },
  );

  router.put(
    '/api/projects/:projectId/operations-reports/schedule',
    (req: Request, res: Response) => {
      const project = reported(req, res);
      if (!project) return;
      if (!mayChange(req, project)) {
        res.status(403).json({
          error: 'Only an Admin, or the person the reports go to, can change the schedule.',
        });
        return;
      }
      const parsed = ReportScheduleSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid schedule' });
        return;
      }
      const now = Date.now();
      const today = Math.floor(now / DAY_MS) * DAY_MS;
      saveReportSettings(project.id, {
        schedule: parsed.data,
        coveredTo: readReportSettings(project.id)?.coveredTo ?? today,
        changedAt: now,
      });
      send(req, res, project);
    },
  );

  return router;
}

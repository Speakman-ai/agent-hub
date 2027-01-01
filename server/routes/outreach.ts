/**
 * The drafts of the outreach agent of a self-running project (`outreach.ts`), what a person
 * answers to them, and the settings. A project created without the option answers 404.
 *
 *   GET  /api/projects/:projectId/outreach/drafts
 *   GET  /api/projects/:projectId/outreach/waiting
 *   PUT  /api/projects/:projectId/outreach/drafts/:draftId
 *   POST /api/projects/:projectId/outreach/drafts/:draftId/approve
 *   POST /api/projects/:projectId/outreach/drafts/:draftId/decline
 *   POST /api/projects/:projectId/outreach/drafts/:draftId/sent
 *   PUT  /api/projects/:projectId/outreach/settings
 *
 * Every change is a person's own. The agent hands its drafts in through its session
 * (`outreach-drafting.ts`), and no route creates one.
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { isPersonStart } from '../person-caller.js';
import { stayInOrg } from '../org-work.js';
import { withUnaskedAccount } from '../outreach-account.js';
import { withSendingWithoutAsking } from '../outreach-ask.js';
import { outreachCounts } from '../outreach-attention.js';
import { getDraft } from '../outreach-drafts-store.js';
import type { OutreachDraftRow } from '../outreach-schema.js';
import {
  approveDraft,
  declineDraft,
  editDraft,
  fingerprintOf,
  markSentByPerson,
  type OutreachResult,
} from '../outreach-send.js';
import { outreachEvent, outreachWire } from '../outreach.js';
import { autonomyUpdatedEvent, storeAutonomy } from '../project-autonomy-pause.js';
import type { Project, RouteDeps } from '../types.js';
import { wakeOutreach } from '../outreach-wake.js';
import {
  OUTREACH_ERROR,
  OUTREACH_SENDABLE,
  type OutreachErrorCode,
} from '../../shared/utils/outreach.js';
import type { ProjectAutonomy } from '../../shared/utils/projectAutonomy.js';
import { autonomyWriteRefusal, isAutonomyOwner, outreachOwnerRefusal } from './project-autonomy.js';
import {
  ApproveSchema,
  DeclineSchema,
  EditSchema,
  SentSchema,
  SettingsSchema,
} from './outreach.openapi.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const STATUS: Partial<Record<OutreachErrorCode, number>> = {
  [OUTREACH_ERROR.notFound]: 404,
  [OUTREACH_ERROR.requiresPerson]: 403,
  [OUTREACH_ERROR.requiresOwner]: 403,
  [OUTREACH_ERROR.refused]: 422,
};

export default function createOutreachRoutes(
  deps: Pick<RouteDeps, 'findProject' | 'saveProjects' | 'broadcast' | 'config'>,
): Router {
  const router = Router();

  const projectOf = (req: Request, res: Response): Project | null => {
    const project = deps.findProject(String(req.params.projectId));
    if (project?.autonomy) return project;
    res.status(404).json({ error: 'Project not found' });
    return null;
  };

  const mayChange = (req: Request, project: Project): boolean =>
    isPersonStart(req) && autonomyWriteRefusal(req, project) === null;
  /** A message leaves the owner's mailbox in the owner's name, so nobody else answers for it. */
  const mayDecide = (req: Request, project: Project, row: OutreachDraftRow): boolean =>
    isAutonomyOwner(req, project) || (row.kind !== 'message' && mayChange(req, project));

  const answer = (req: Request, res: Response, project: Project): void => {
    res.json(
      outreachWire(project, {
        config: deps.config,
        canChange: mayChange(req, project) || isAutonomyOwner(req, project),
        canSendWithoutAsking: isAutonomyOwner(req, project),
        canDecide: (row) => mayDecide(req, project, row),
      }),
    );
  };

  /** One answer of a person to one draft. */
  const decide =
    (run: (project: Project, row: OutreachDraftRow, req: Request) => OutreachResult | string) =>
    (req: Request, res: Response): void => {
      const project = projectOf(req, res);
      if (!project) return;
      const row = getDraft(String(req.params.draftId));
      if (row?.project_id !== project.id) {
        res.status(404).json({ error: 'Draft not found', code: OUTREACH_ERROR.notFound });
        return;
      }
      if (!isPersonStart(req)) {
        res.status(403).json({
          error: 'Drafts are answered by a person signed in to Agent Hub.',
          code: OUTREACH_ERROR.requiresPerson,
        });
        return;
      }
      if (!mayDecide(req, project, row)) {
        res.status(403).json({
          error:
            row.kind === 'message'
              ? 'A message goes out from the Gmail of the person this project runs as, so only they can answer for it.'
              : 'This action requires the Admin role or higher.',
          code: OUTREACH_ERROR.requiresOwner,
        });
        return;
      }
      const result = stayInOrg(() => run(project, row, req));
      if (typeof result === 'string') {
        res.status(400).json({ error: result });
        return;
      }
      deps.broadcast(outreachEvent(project.id));
      if (result.ok) answer(req, res, project);
      else
        res.status(STATUS[result.code] ?? 409).json({ error: result.message, code: result.code });
    };

  const changedUnless = (same: boolean): OutreachResult | null =>
    !same
      ? {
          ...{ ok: false, code: OUTREACH_ERROR.changed },
          message: 'The draft was changed since you opened it. Read it again.',
        }
      : null;
  const changed = (row: OutreachDraftRow, revision: number | undefined) =>
    changedUnless(revision === undefined || revision === row.revision);
  const wrong = (error: { issues: Array<{ path: PropertyKey[]; message: string }> }): string =>
    error.issues.map((i) => `${i.path.map(String).join('.')}: ${i.message}`).join('; ');

  router.get('/api/projects/:projectId/outreach/drafts', (req: Request, res: Response) => {
    const project = projectOf(req, res);
    if (project) answer(req, res, project);
  });

  router.get('/api/projects/:projectId/outreach/waiting', (req: Request, res: Response) => {
    const project = projectOf(req, res);
    if (project) {
      res.json(outreachCounts(project, Date.now(), (row) => mayDecide(req, project, row)));
    }
  });

  router.put(
    '/api/projects/:projectId/outreach/drafts/:draftId',
    decide((project, row, req) => {
      const parsed = EditSchema.safeParse(req.body ?? {});
      if (!parsed.success) return wrong(parsed.error);
      const { revision, ...edit } = parsed.data;
      return changed(row, revision) ?? editDraft(project, row, edit);
    }),
  );

  router.post(
    '/api/projects/:projectId/outreach/drafts/:draftId/approve',
    decide((project, row, req) => {
      const parsed = ApproveSchema.safeParse(req.body ?? {});
      if (!parsed.success) return wrong(parsed.error);
      const by = (req as AuthenticatedRequest).authUserId ?? 'local';
      const { revision, fingerprint, sendsFrom } = parsed.data;
      return (
        changed(row, revision) ??
        changedUnless(fingerprint === undefined || fingerprint === fingerprintOf(project, row)) ??
        approveDraft(project, row, by, Date.now(), sendsFrom)
      );
    }),
  );

  router.post(
    '/api/projects/:projectId/outreach/drafts/:draftId/decline',
    decide((project, row, req) => {
      const parsed = DeclineSchema.safeParse(req.body ?? {});
      if (!parsed.success) return wrong(parsed.error);
      const { reason, neverContact = false } = parsed.data;
      return declineDraft(project, row, { reason, neverContact });
    }),
  );

  router.post(
    '/api/projects/:projectId/outreach/drafts/:draftId/sent',
    decide((project, row, req) => {
      const parsed = SentSchema.safeParse(req.body ?? {});
      if (!parsed.success) return wrong(parsed.error);
      const { sentAt, url } = parsed.data;
      const now = Date.now();
      // The clock of whoever says so may be a little ahead.
      const at = sentAt === undefined ? now : Date.parse(sentAt);
      if (at > now + 5 * MINUTE) return 'sentAt: the day is in the future';
      if (at < row.created_at - DAY) return 'sentAt: the day is before the draft was written';
      return markSentByPerson(project, row, { at: Math.min(at, now), url }, now);
    }),
  );

  router.put('/api/projects/:projectId/outreach/settings', (req: Request, res: Response) => {
    const project = projectOf(req, res);
    if (!project) return;
    const refused = autonomyWriteRefusal(req, project);
    // The owner keeps the switches of their own mailbox whatever their role is.
    if (refused && !isAutonomyOwner(req, project)) {
      res.status(refused.status).json(refused.body);
      return;
    }
    if (!isPersonStart(req)) {
      res.status(403).json({
        error:
          'These settings are changed by a person signed in to Agent Hub, not with an API key.',
        code: OUTREACH_ERROR.requiresPerson,
      });
      return;
    }
    const parsed = SettingsSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: wrong(parsed.error) });
      return;
    }
    const { sendWithoutAsking = {}, dailyLimits, ...rest } = parsed.data;
    const current = project.autonomy!;
    let next: ProjectAutonomy = {
      ...current,
      outreach: {
        ...current.outreach,
        ...rest,
        dailyLimits: { ...current.outreach?.dailyLimits, ...dailyLimits },
      },
    };
    for (const kind of OUTREACH_SENDABLE) {
      const on = sendWithoutAsking[kind];
      if (on !== undefined) next = withSendingWithoutAsking(next, kind, on);
    }
    // Saying it again is for the account that is shown now.
    next = withUnaskedAccount(project, next, sendWithoutAsking.message !== undefined);
    const notOwner = outreachOwnerRefusal(req, project, next);
    if (notOwner) {
      res.status(notOwner.status).json(notOwner.body);
      return;
    }
    storeAutonomy(
      project,
      next,
      deps.saveProjects,
      (req as AuthenticatedRequest).authUserId ?? null,
    );
    deps.broadcast(autonomyUpdatedEvent(project.id));
    deps.broadcast(outreachEvent(project.id));
    answer(req, res, project);
    wakeOutreach();
  });

  return router;
}

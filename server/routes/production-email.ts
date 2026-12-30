/**
 * Email of a self-running project's production app: what it sent, how its announcements
 * stand, and the mail of its test environments. A project created without the option
 * answers 404 to all of it.
 *
 *   GET  /api/projects/:projectId/production/email[?environment=pr-12]
 *   POST /api/projects/:projectId/production/email/announcements/:id/answer
 *   POST /api/projects/:projectId/production/email/announcements/resume
 *
 * The two changes are a person's own answer, as Admin. An agent is refused.
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { z, registerPath } from '../openapi/registry.js';
import { getActiveOrgId } from '../orgs.js';
import { isPersonStart } from '../person-caller.js';
import {
  allowAnnouncementsAgain,
  answerAnnouncement,
  readProductionEmail,
  type MailResult,
} from '../preview/production-email.js';
import { hasAtLeastRole } from '../roles.js';
import type { Project, RouteDeps } from '../types.js';
import {
  ANNOUNCEMENT_STATES,
  PRODUCTION_EMAIL_STATES,
} from '../../shared/utils/productionEmail.js';

const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const err = (description: string) => ({
  description,
  content: json(z.object({ error: z.string(), code: z.string().optional() })),
});
const AnswerSchema = z.object({ allow: z.boolean() }).strict();
const kind = z.enum(['transactional', 'announcement']);

const Body = z.object({
  state: z.enum(PRODUCTION_EMAIL_STATES).openapi({
    description:
      '`limited`: Amazon SES sends to verified addresses only, until the operator has production access. `stopped`: too many complaints or bounces, so announcements are refused and transactional mail goes on. `trouble`: the operator has to look at `detail`.',
  }),
  detail: z.string().nullable(),
  address: z.string().nullable().openapi({ example: 'shop@example-apps.com' }),
  today: z
    .object({
      sent: z.number().int().openapi({ description: 'Transactional mails, UTC day.' }),
      limit: z.number().int(),
      announcements: z.number().int(),
      announcementLimit: z.number().int(),
    })
    .nullable(),
  rates: z
    .object({
      sent: z.number().int(),
      bounces: z.number().int(),
      complaints: z.number().int(),
      maxBounceRate: z.number(),
      maxComplaintRate: z.number(),
    })
    .nullable()
    .openapi({ description: 'The last 30 days, or since announcements were allowed again.' }),
  subscribers: z.number().int().nullable(),
  stop: z.object({ reason: z.enum(['complaints', 'bounces']), at: z.number() }).nullable(),
  domain: z
    .object({
      hostname: z.string(),
      ready: z.boolean(),
      detail: z.string().nullable(),
      records: z.array(
        z.object({
          type: z.string(),
          name: z.string(),
          value: z.string(),
          purpose: z.string(),
          ok: z.boolean(),
          detail: z.string().nullable(),
        }),
      ),
    })
    .nullable()
    .openapi({ description: 'The custom domain as a sender.' }),
  announcements: z.array(
    z.object({
      id: z.string(),
      subject: z.string(),
      text: z.string().openapi({ description: 'Empty once it ended.' }),
      recipients: z.number().int().nullable(),
      sent: z.number().int(),
      askedBy: z.string(),
      state: z.enum(ANNOUNCEMENT_STATES),
      detail: z.string().nullable(),
      createdAt: z.number(),
    }),
  ),
  messages: z
    .array(
      z.object({
        id: z.string(),
        kind,
        recipient: z.string().openapi({ example: 'a***@example.org' }),
        state: z.string(),
        detail: z.string().nullable(),
        createdAt: z.number(),
      }),
    )
    .openapi({ description: 'The newest 20, without subject or text.' }),
  testMail: z
    .array(
      z.object({
        id: z.string(),
        environment: z.string(),
        kind,
        recipient: z.string(),
        subject: z.string(),
        text: z.string(),
        createdAt: z.number(),
      }),
    )
    .openapi({
      description:
        'What pull request and QA environments would have sent, the newest 20. Links in it work, such as a sign-in link.',
    }),
  canManage: z.boolean().openapi({ description: 'A person with the Admin role is asking.' }),
});

const BASE = '/api/projects/{projectId}/production/email';
const Params = z.object({ projectId: z.string() });
const notHere = err('No such project, or it was created without the self-running option.');
const personOnly = err(
  'Not an Admin, or not a person signed in to Agent Hub (`production_email_requires_person`).',
);
const done = { description: 'Done.', content: json(Body) };

registerPath({
  method: 'get',
  path: BASE,
  tags: ['Environments'],
  summary: "Email of a self-running project's app",
  request: {
    params: Params,
    query: z.object({
      environment: z.string().optional().openapi({
        description: 'Test mail of this environment only, such as `pr-12`.',
      }),
    }),
  },
  responses: { 200: { description: 'Its state.', content: json(Body) }, 404: notHere },
});
registerPath({
  method: 'post',
  path: `${BASE}/announcements/{announcementId}/answer`,
  tags: ['Environments'],
  summary: 'Send a waiting announcement, or not (Admin)',
  description: 'People only: agent credentials are refused.',
  request: {
    params: Params.extend({ announcementId: z.string() }),
    body: { content: json(AnswerSchema) },
  },
  responses: {
    200: done,
    400: err('`allow` is missing.'),
    403: personOnly,
    404: err('No such project or announcement.'),
    409: err('It does not wait for an answer (`announcement_not_waiting`).'),
  },
});
registerPath({
  method: 'post',
  path: `${BASE}/announcements/resume`,
  tags: ['Environments'],
  summary: 'Allow announcements again after a stop (Admin)',
  description:
    'People only: agent credentials are refused. Bounces and complaints are counted anew from now on.',
  request: { params: Params },
  responses: {
    200: done,
    403: personOnly,
    404: notHere,
    409: err('They are not stopped (`announcements_not_stopped`).'),
  },
});

export default function createProductionEmailRoutes(deps: Pick<RouteDeps, 'findProject'>): Router {
  const router = Router();
  const isAdmin = (req: Request): boolean => {
    const { authLocalOrgBypass, authRole } = req as AuthenticatedRequest;
    return !!authLocalOrgBypass || hasAtLeastRole(authRole, 'Admin');
  };

  /** The project, or null after a 404 was sent. */
  function selfRunning(req: Request, res: Response): Project | null {
    const project = deps.findProject(String(req.params.projectId)) as Project | null;
    if (project?.autonomy) return project;
    res.status(404).json({ error: 'Project not found' });
    return null;
  }

  const send = (req: Request, res: Response, project: Project): void => {
    const { environment } = req.query;
    res.json(
      readProductionEmail(project, {
        canManage: isAdmin(req) && isPersonStart(req),
        environment: typeof environment === 'string' ? environment : null,
      }),
    );
  };

  /** One change by a person. 404 comes first, so that other projects show nothing. */
  const change =
    (run: (req: Request, project: Project) => MailResult | string) =>
    (req: Request, res: Response): void => {
      const project = selfRunning(req, res);
      if (!project) return;
      if (!isAdmin(req)) {
        res.status(403).json({ error: 'This action requires the Admin role or higher.' });
        return;
      }
      if (!isPersonStart(req)) {
        res.status(403).json({
          error: 'Announcements are allowed by a person signed in to Agent Hub.',
          code: 'production_email_requires_person',
        });
        return;
      }
      const result = run(req, project);
      if (typeof result === 'string') res.status(400).json({ error: result });
      else if (result.ok) send(req, res, project);
      else {
        res
          .status(result.code === 'no_such_announcement' ? 404 : 409)
          .json({ error: result.message, code: result.code });
      }
    };

  const keyOf = (project: Project) => ({ orgId: getActiveOrgId(), projectId: project.id });

  router.get('/api/projects/:projectId/production/email', (req: Request, res: Response) => {
    const project = selfRunning(req, res);
    if (project) send(req, res, project);
  });

  router.post(
    '/api/projects/:projectId/production/email/announcements/resume',
    change((_req, project) => allowAnnouncementsAgain(keyOf(project))),
  );

  router.post(
    '/api/projects/:projectId/production/email/announcements/:announcementId/answer',
    change((req, project) => {
      const parsed = AnswerSchema.safeParse(req.body ?? {});
      if (!parsed.success) return '"allow" must be true or false.';
      return answerAnnouncement({
        ...{ key: keyOf(project), id: String(req.params.announcementId) },
        allow: parsed.data.allow,
        userId: (req as AuthenticatedRequest).authUserId ?? null,
      });
    }),
  );

  return router;
}

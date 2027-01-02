/**
 * Refunds, disputes and failed renewals of the app of a self-running project.
 *
 *   GET /api/projects/:projectId/billing-events
 *   PUT /api/projects/:projectId/billing-events/levels   when a rate counts as too high
 *
 * A project created without the option answers 404. There is no route that refunds, answers
 * a dispute or writes to a buyer.
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { readBillingEvents } from '../billing/billing-events.js';
import { saveRateLevels } from '../billing/billing-events-store.js';
import { z, registerPath } from '../openapi/registry.js';
import { isPersonStart } from '../person-caller.js';
import { hasAtLeastRole, requireRole } from '../roles.js';
import type { Project, RouteDeps } from '../types.js';
import {
  BILLING_EVENTS_SHOWN,
  BILLING_EVENT_KINDS,
  BILLING_RATE_KINDS,
  RATE_LEVEL_RANGE,
  RATE_MIN_PAYMENTS,
  RATE_WINDOW_DAYS,
} from '../../shared/utils/billingEvents.js';

const Params = z.object({ projectId: z.string() });
const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const err = (description: string) => ({
  description,
  content: json(z.object({ error: z.string(), code: z.string().optional() })),
});

const Level = z.number().min(RATE_LEVEL_RANGE.min).max(RATE_LEVEL_RANGE.max);
const Levels = z
  .object({ dispute_rate: Level, refund_rate: Level })
  .strict()
  .openapi({ description: 'In percent of the payments.' });

const Body = z.object({
  projectId: z.string(),
  connected: z.boolean().openapi({
    description: 'Whether a live Stripe account is connected. Without one the lists are empty.',
  }),
  sharedAccount: z.boolean().openapi({
    description: 'Another project uses the account too, and the events are of both.',
  }),
  readUntil: z.string().nullable(),
  problem: z.string().nullable().openapi({
    description: 'Why events can be missing. An empty list then does not mean that there are none.',
  }),
  events: z
    .array(
      z.object({
        id: z.string(),
        kind: z.enum(BILLING_EVENT_KINDS),
        at: z.string(),
        amount: z.number().int().nullable().openapi({
          description: 'In the smallest unit. Null for a renewal, whose invoice cannot be read.',
        }),
        currency: z.string().nullable(),
        status: z.string().openapi({
          description: "Stripe's status, or `open`, `recovered` or `ended` for a renewal.",
        }),
        reason: z.string().nullable().openapi({ description: "One of Stripe's codes." }),
        dueBy: z.string().nullable().openapi({
          description: 'Until when evidence can be added to a dispute.',
        }),
        paidAt: z.string().nullable(),
        currentPlans: z.array(z.string()).openapi({
          description:
            'What the subscriptions it can be about are on now, as last read. Not what the buyer had when paying, which is not known.',
        }),
        endedPlans: z.array(z.string()).openapi({
          description: 'The same of subscriptions that ended: what they were on last.',
        }),
        link: z.string().openapi({ description: 'Its page in the Stripe Dashboard.' }),
      }),
    )
    .openapi({ description: `The newest ${BILLING_EVENTS_SHOWN}, newest first.` }),
  total: z.number().int(),
  rates: z
    .array(
      z.object({
        kind: z.enum(BILLING_RATE_KINDS),
        level: z.number(),
        percent: z
          .number()
          .nullable()
          .openapi({
            description: `Null while Stripe was not read, or with fewer than ${RATE_MIN_PAYMENTS.dispute_rate} payments (disputes) or ${RATE_MIN_PAYMENTS.refund_rate} (refunds) in the last ${RATE_WINDOW_DAYS} days.`,
          }),
        problem: z.string().nullable(),
        payments: z.number().int().nullable(),
        count: z.number().int().nullable(),
        above: z.boolean(),
      }),
    )
    .openapi({ description: `Of the last ${RATE_WINDOW_DAYS} days.` }),
  canChange: z.boolean(),
});

const path = '/api/projects/{projectId}/billing-events';
const notHere = err('No such project, or it was created without the self-running option.');

registerPath({
  method: 'get',
  path,
  tags: ['Projects'],
  summary: 'Refunds, disputes and failed renewals of an app, and how frequent they are',
  description:
    'Only for projects created with the self-running option. Reads what the Hub has stored and makes no call to Stripe. It holds no name, address or card of a buyer. Questions of buyers that Stripe passes to the seller are in none of its API objects and not listed.',
  request: { params: Params },
  responses: {
    200: { description: 'The events.', content: json(Body) },
    404: notHere,
    500: err('The events could not be read.'),
  },
});
registerPath({
  method: 'put',
  path: `${path}/levels`,
  tags: ['Projects'],
  summary: 'Set above which dispute and refund rate the owner is told (Admin)',
  request: { params: Params, body: { content: json(Levels) } },
  responses: {
    200: {
      description: 'Stored. The rates are held against it in the next round.',
      content: json(Body),
    },
    400: err('Not a percentage in range.'),
    403: err('Not an Admin, or not a person (`person_required`).'),
    404: notHere,
  },
});

export default function createBillingEventsRoutes(
  deps: Pick<RouteDeps, 'findProject' | 'broadcast'>,
): Router {
  const router = Router();
  const BASE = '/api/projects/:projectId/billing-events';

  function selfRunning(req: Request, res: Response): Project | null {
    const project = deps.findProject(String(req.params.projectId)) as Project | null;
    if (project?.autonomy) return project;
    res.status(404).json({ error: 'Project not found' });
    return null;
  }
  const canChange = (req: Request): boolean => {
    const { authLocalOrgBypass, authRole } = req as AuthenticatedRequest;
    return isPersonStart(req) && (!!authLocalOrgBypass || hasAtLeastRole(authRole, 'Admin'));
  };

  router.get(BASE, (req: Request, res: Response) => {
    const project = selfRunning(req, res);
    if (!project) return;
    try {
      res.json(readBillingEvents(project, { canChange: canChange(req) }));
    } catch (e) {
      console.error('[billing] the events could not be read:', e);
      res.status(500).json({ error: 'The billing events could not be read' });
    }
  });

  router.put(`${BASE}/levels`, requireRole('Admin'), (req: Request, res: Response) => {
    const project = selfRunning(req, res);
    if (!project) return;
    // An agent could raise a level to hide what it is meant to repair.
    if (!isPersonStart(req)) {
      res.status(403).json({
        error: 'Only a person signed in to Agent Hub can change the levels.',
        code: 'person_required',
      });
      return;
    }
    const levels = Levels.safeParse(req.body ?? {});
    if (!levels.success) {
      const { min, max } = RATE_LEVEL_RANGE;
      res.status(400).json({ error: `Both levels are a percentage from ${min} to ${max}.` });
      return;
    }
    saveRateLevels(project.id, levels.data);
    deps.broadcast({ type: 'projects_updated', projectId: project.id });
    res.json(readBillingEvents(project, { canChange: canChange(req) }));
  });

  return router;
}

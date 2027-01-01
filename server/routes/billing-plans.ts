/**
 * The plans of a self-running project.
 *
 *   GET /api/projects/:projectId/billing/plans
 *   PUT /api/projects/:projectId/billing/plans   one change: save, archive, move_subscribers, withdraw
 *
 * A project created without the option answers 404. Changes need the Admin role. What an
 * agent may do alone, and what waits for a person (202), is in `billing/price-change.ts`.
 */
import { Router, type Request, type Response } from 'express';
import { agentCallerSession } from '../agent-epic-start.js';
import type { AuthenticatedRequest } from '../auth.js';
import { readBillingPlans } from '../billing/plan-catalog.js';
import { changePlans, type PlanActor } from '../billing/price-change.js';
import { currentDbHandle } from '../db.js';
import { z, registerComponent, registerPath } from '../openapi/registry.js';
import { orgBroadcast, stayInOrg } from '../org-work.js';
import { getActiveOrgId } from '../orgs.js';
import { isAgentCaller, isPersonStart } from '../person-caller.js';
import { isProductAgent } from '../product-owner-agent.js';
import { hasAtLeastRole, requireRole } from '../roles.js';
import type { Project, RouteDeps, SessionRow } from '../types.js';
import { getUserById } from '../users-store.js';
import {
  MAX_TRIAL_DAYS,
  PLAN_BILLINGS,
  PLAN_CHANGE_KINDS,
  PLAN_CHANGE_STATES,
  PLAN_CURRENCY_IDS,
  PLAN_NAME_MAX,
  PLAN_REASON_MAX,
  PLAN_TAX_CODE_IDS,
  REFUSED_BILLINGS,
} from '../../shared/utils/billingPlans.js';

const Params = z.object({ projectId: z.string() });
const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const err = (description: string) => ({
  description,
  content: json(z.object({ error: z.string(), code: z.string().optional() })),
});

const Money = z.number().min(0);
const Reason = z.string().max(PLAN_REASON_MAX).optional();
const PlanFields = z
  .object({
    name: z.string().trim().min(1).max(PLAN_NAME_MAX).optional(),
    billing: z
      .enum([...PLAN_BILLINGS, ...REFUSED_BILLINGS])
      .optional()
      .openapi({
        description:
          '`usage` and `invoice` are refused: Stripe Managed Payments supports neither (`not_supported_by_provider`).',
      }),
    price: Money.optional().openapi({ description: 'As people write it: 20 or 9.99.' }),
    currency: z.enum(PLAN_CURRENCY_IDS).optional(),
    trialDays: z.number().int().min(0).max(MAX_TRIAL_DAYS).optional(),
    taxCode: z.enum(PLAN_TAX_CODE_IDS).optional(),
    limits: z
      .object({
        lowest: Money.nullable().optional(),
        highest: Money.nullable().optional(),
        step: Money.nullable().optional(),
        everyDays: z.number().int().min(0).max(3650).optional(),
      })
      .strict()
      .optional()
      .openapi({ description: 'Only for a person signed in to Agent Hub.' }),
  })
  .strict();
const CommandSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('save'),
      planId: z.string().optional().openapi({ description: 'Left out for a new plan.' }),
      plan: PlanFields,
      reason: Reason,
    })
    .strict(),
  z.object({ action: z.literal('archive'), planId: z.string(), reason: Reason }).strict(),
  z.object({ action: z.literal('move_subscribers'), planId: z.string(), reason: Reason }).strict(),
  z.object({ action: z.literal('withdraw'), changeId: z.string() }).strict(),
]);

const Priced = {
  amount: z.number().int().openapi({ description: 'In the smallest unit of the currency.' }),
  currency: z.enum(PLAN_CURRENCY_IDS),
  billing: z.enum(PLAN_BILLINGS),
};
const InStripe = z.object({
  state: z.enum(['applied', 'pending', 'problem', 'off', 'none']),
  priceId: z.string().nullable(),
  detail: z.string().nullable(),
});
const Body = registerComponent(
  'BillingPlans',
  z.object({
    plans: z.array(
      z.object({
        id: z.string(),
        key: z.string().openapi({ description: "What the app's code knows it by." }),
        values: z.object({
          name: z.string(),
          ...Priced,
          trialDays: z.number().int(),
          taxCode: z.enum(PLAN_TAX_CODE_IDS).nullable(),
          lowest: z.number().int().nullable(),
          highest: z.number().int().nullable(),
          step: z.number().int().nullable(),
          everyDays: z.number().int(),
        }),
        stripe: z.object({ live: InStripe, sandbox: InStripe }),
        inApp: z.object(Priced).nullable().openapi({
          description: 'What the running app sells. It gets a new price with its next deploy.',
        }),
        earlier: z.array(
          z.object({
            ...Priced,
            priceId: z.string(),
            subscribers: z.number().int().nullable().openapi({
              description: 'Null while they are not counted.',
            }),
          }),
        ),
        nextChangeAt: z.string().nullable(),
      }),
    ),
    changes: z
      .array(
        z.object({
          id: z.string(),
          planId: z.string(),
          kind: z.enum(PLAN_CHANGE_KINDS),
          state: z.enum(PLAN_CHANGE_STATES).openapi({
            description:
              '`pending`: Stripe has not confirmed it and it is tried again. `allowed`: a person still has to move the subscribers in Stripe.',
          }),
          text: z.string(),
          reason: z.string().nullable(),
          by: z.string(),
          allowedBy: z.string().nullable(),
          detail: z.string().nullable(),
          createdAt: z.string(),
          appliedAt: z.string().nullable(),
          liveAt: z.string().nullable(),
          superseded: z.boolean().openapi({
            description: 'A later change reached the app in its place, so it never was live.',
          }),
          previousAccount: z.boolean().openapi({
            description:
              'It was confirmed by, or is about the subscribers of, a Stripe account the project no longer has.',
          }),
        }),
      )
      .openapi({ description: 'The newest 20.' }),
    app: z.enum(['none', 'unread', 'behind', 'current']).openapi({
      description: 'Whether the running app has the plans as they stand here.',
    }),
    mode: z.enum(['live', 'sandbox']).nullable(),
    canChange: z.boolean(),
  }),
);

const path = '/api/projects/{projectId}/billing/plans';
const notHere = err('No such project, or it was created without the self-running option.');

registerPath({
  method: 'get',
  path,
  tags: ['Environments'],
  summary: 'The plans and prices of an app, and their limits',
  request: { params: Params },
  responses: { 200: { description: 'The catalog.', content: json(Body) }, 404: notHere },
});
registerPath({
  method: 'put',
  path,
  tags: ['Environments'],
  summary: 'Change one plan (Admin)',
  description:
    "A person's change is applied in Stripe first. The product owner agent changes a price alone inside the plan's limits, for new subscribers only. Anything else not sent by a person waits for one.",
  request: { params: Params, body: { content: json(CommandSchema) } },
  responses: {
    200: {
      description: 'Applied, or `pending` in `changes` while Stripe has not confirmed it.',
      content: json(Body),
    },
    202: { description: 'It waits for a person.', content: json(Body) },
    400: err(
      'Not a plan: `invalid_request`, `invalid_plan`, `not_supported_by_provider`, `reason_required`.',
    ),
    403: err('Not an Admin, or `person_required`.'),
    404: err('No such project, plan or change.'),
    409: err(
      'Refused: `outside_limits`, `name_taken`, `another_kind_of_plan`, `stripe_not_connected`, `change_pending`, `change_waiting`, `automatic_work_held`, `nothing_changes`, `nobody_to_move`, `move_in_stripe`, `plan_not_in_stripe`, `stripe_account_changed`, or `plan_not_changed` with what Stripe said.',
    ),
    502: err('Stripe gave no answer, so nobody was asked (`stripe_no_answer`).'),
  },
});

const STATUS: { [code: string]: number } = {
  invalid_plan: 400,
  not_supported_by_provider: 400,
  reason_required: 400,
  person_required: 403,
  no_such_plan: 404,
  no_such_change: 404,
  stripe_no_answer: 502,
};

export default function createBillingPlansRoutes(
  deps: Pick<RouteDeps, 'findProject' | 'broadcast'>,
): Router {
  const router = Router();
  const BASE = '/api/projects/:projectId/billing/plans';

  function selfRunning(req: Request, res: Response): Project | null {
    const project = deps.findProject(req.params.projectId as string) as Project | null;
    if (project?.autonomy) return project;
    res.status(404).json({ error: 'Project not found' });
    return null;
  }
  const canChange = (req: Request): boolean => {
    const { authLocalOrgBypass, authRole } = req as AuthenticatedRequest;
    return isPersonStart(req) && (!!authLocalOrgBypass || hasAtLeastRole(authRole, 'Admin'));
  };

  function actorOf(req: Request, project: Project): PlanActor {
    const userId = (req as AuthenticatedRequest).authUserId ?? null;
    if (isPersonStart(req)) {
      const name = (userId && getUserById(userId)?.username) || 'a person';
      return { kind: 'person', name, userId };
    }
    const id = agentCallerSession(req);
    const session = id
      ? (currentDbHandle().stmts.getSession.get(id) as SessionRow | undefined)
      : undefined;
    // Only an agent of this project, whatever session the call names.
    const agent = project.agents?.find((a) => a.id === session?.agent_id);
    if (!agent) {
      const name = isAgentCaller(req) ? 'An agent' : 'A script with an API key';
      return { kind: 'agent', name, userId: null };
    }
    const kind = isProductAgent(agent) ? 'product_owner' : 'agent';
    return { kind, name: agent.name, userId: null };
  }

  router.get(BASE, (req: Request, res: Response) => {
    const project = selfRunning(req, res);
    if (project) res.json(readBillingPlans(project, canChange(req)));
  });

  router.put(BASE, requireRole('Admin'), async (req: Request, res: Response) => {
    const project = selfRunning(req, res);
    if (!project) return;
    const parsed = CommandSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      const error = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
      res.status(400).json({ error, code: 'invalid_request' });
      return;
    }
    const orgId = getActiveOrgId();
    const actor = actorOf(req, project);
    try {
      // Stripe takes a while, and another organization can be active when it has answered.
      const result = await stayInOrg(async () => {
        const changed = await changePlans({ project, actor, command: parsed.data, orgId });
        if (changed.ok) {
          orgBroadcast(deps.broadcast)({ type: 'projects_updated', projectId: project.id });
        }
        return changed;
      });
      if (!result.ok) {
        res.status(STATUS[result.code] ?? 409).json({ error: result.message, code: result.code });
        return;
      }
      res.status(result.waiting ? 202 : 200).json(readBillingPlans(project, canChange(req), orgId));
    } catch (e) {
      console.error(`[plans] changing a plan of ${project.id} failed:`, e);
      res.status(500).json({ error: 'The plan could not be changed. Try again.' });
    }
  });

  return router;
}

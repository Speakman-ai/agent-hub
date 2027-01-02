/**
 * The Stripe account of a self-running project.
 *
 *   GET    /api/projects/:projectId/billing/connection
 *   PUT    /api/projects/:projectId/billing/connection/:mode                 connect or replace
 *   PUT    /api/projects/:projectId/billing/connection/:mode/webhook-secret
 *   DELETE /api/projects/:projectId/billing/connection/:mode
 *   POST   /api/projects/:projectId/billing/connection/check
 *
 * A project created without the option answers 404 to all of them. Changes need the Admin
 * role. One that no person sent in Agent Hub waits for a person's answer and answers 202;
 * keys that came with it are not read. No answer holds more of a key than its last four
 * characters.
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import {
  askForStripeChange,
  checkStripeConnection,
  connectStripe,
  disconnectStripe,
  readBillingConnection,
  setStripeWebhookSecret,
  type StripeResult,
} from '../billing/stripe-connection.js';
import { currentDbHandle } from '../db.js';
import { z, registerComponent, registerPath } from '../openapi/registry.js';
import { getActiveOrgId } from '../orgs.js';
import { isAgentCaller, isPersonStart } from '../person-caller.js';
import { hasAtLeastRole, requireRole } from '../roles.js';
import type { Project, RouteDeps, SessionRow } from '../types.js';
import {
  STRIPE_KEY_NAMES,
  STRIPE_MODES,
  STRIPE_REFUSED,
} from '../../shared/utils/billingConnection.js';
import { callingSessionId } from './qa-route-helpers.js';

const Params = z.object({ projectId: z.string() });
const ModeParams = Params.extend({ mode: z.enum(STRIPE_MODES) });
const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const err = (description: string) => ({
  description,
  content: json(z.object({ error: z.string(), code: z.string().optional() })),
});

const Key = z.string().min(1).max(500);
const ConnectSchema = z
  .object({
    hubKey: Key.openapi({
      description: 'Restricted key for Agent Hub: writes products and prices, reads the rest.',
    }),
    appKey: Key.openapi({ description: 'Restricted key for the app: checkout and portal.' }),
    levelsConfirmed: z.boolean().openapi({
      description:
        'The person set the levels as listed. Stripe does not let a key say whether it has Read or Write.',
    }),
    managedPayments: z.boolean().openapi({
      description: 'The person saw Managed Payments as active. Has to be true for `live`.',
    }),
    webhookSecret: z.string().max(500).optional(),
    accountId: z.string().max(100).optional().openapi({
      description: 'Only after `stripe_account_unknown`.',
    }),
    confirmSharedWith: z.array(z.string().max(200)).max(50).optional().openapi({
      description: 'The `id` of each project in the `sharedWith` of `stripe_account_shared`.',
    }),
  })
  .strict();
const WebhookSecretSchema = z.object({ secret: z.string().max(500).nullable() }).strict();

const Connection = registerComponent(
  'StripeConnection',
  z.object({
    mode: z.enum(STRIPE_MODES),
    accountId: z.string(),
    accountFrom: z.enum(['stripe', 'person']),
    hubKeyLast4: z.string(),
    appKeyLast4: z.string(),
    hasWebhookSecret: z.boolean(),
    state: z.enum(['working', 'broken']).openapi({
      description: 'From the last check that got an answer.',
    }),
    problems: z.array(z.string()),
    lastCheck: z.object({
      at: z.number().openapi({ description: 'Epoch ms.' }),
      result: z.enum(['working', 'broken', 'unknown']).openapi({
        description: '`unknown`: Stripe gave no answer. It changes nothing else.',
      }),
      detail: z.string().nullable(),
    }),
    managedPayments: z.object({
      expected: z.boolean().openapi({
        description: 'False for a sandbox that is meant to use ordinary Checkout.',
      }),
      state: z.enum(['active', 'off', 'unknown']),
      from: z.enum(['stripe', 'person']).nullable().openapi({
        description:
          '`stripe`: seen on the newest checkout. `person`: confirmed when it was connected, since Stripe does not report it to keys.',
      }),
      at: z.number().nullable(),
    }),
    refusals: z
      .array(
        z.object({
          what: z.enum(STRIPE_REFUSED),
          since: z.number(),
          lastAt: z.number().openapi({ description: 'When the app last reported it.' }),
        }),
      )
      .openapi({
        description:
          'What the running app reports that Stripe refuses it, which Stripe has not confirmed. `checkout`: checkouts, for a reason Stripe does not name. The others: the app key has no Write on Checkout Sessions or Customer Portal. Empty for a sandbox.',
      }),
    appHasKey: z.boolean().nullable().openapi({
      description:
        'Whether the running app is known to have been started with this app key. When false, what Stripe refuses it is not in `refusals` before its next deploy or start. Null for a sandbox and while no app runs.',
    }),
    unconfirmedWrites: z
      .array(z.object({ key: z.enum(STRIPE_KEY_NAMES), permission: z.string() }))
      .openapi({
        description:
          'Permissions no write has gone through with since these keys were entered. Until then only the person says that the key has Write.',
      }),
    connectedAt: z.number(),
    sharedWith: z.array(z.string()).openapi({
      description: 'Names of other projects that use the same account.',
    }),
  }),
);
const Body = registerComponent(
  'BillingConnection',
  z.object({
    live: Connection.nullable(),
    sandbox: Connection.nullable(),
    request: z
      .object({
        mode: z.enum(STRIPE_MODES),
        action: z.enum(['connect', 'replace', 'disconnect']),
        askedBy: z.string(),
        state: z.enum(['waiting', 'allowed', 'done', 'denied', 'failed']),
        detail: z.string().nullable(),
        createdAt: z.number(),
      })
      .nullable()
      .openapi({
        description:
          'The last change that was not sent by a person. `allowed`: the person still has to enter the keys.',
      }),
    webhookUrl: z.string().nullable(),
    canChange: z.boolean(),
  }),
);

const notHere = err('No such project, or it was created without the self-running option.');
const waits = {
  description: 'It waits for a person. Keys in the request were not read.',
  content: json(Body),
};
const noPerson = err(
  'Not an Admin, or `person_required`: only a person signed in to Agent Hub can do it.',
);
const path = '/api/projects/{projectId}/billing/connection';

registerPath({
  method: 'get',
  path,
  tags: ['Environments'],
  summary: 'The Stripe account of a project, live and sandbox',
  request: { params: Params },
  responses: { 200: { description: 'How both stand.', content: json(Body) }, 404: notHere },
});
registerPath({
  method: 'put',
  path: `${path}/{mode}`,
  tags: ['Environments'],
  summary: 'Connect a Stripe account or replace its keys (Admin)',
  description:
    'Both keys are tried against Stripe with read requests first. Not sent by a person signed in to Agent Hub, it changes nothing and a person is asked.',
  request: { params: ModeParams, body: { content: json(ConnectSchema) } },
  responses: {
    200: { description: 'Connected.', content: json(Body) },
    202: waits,
    400: err(
      'Not usable: `wrong_stripe_key`, `invalid_webhook_secret`, `invalid_account_id`, `levels_not_confirmed`, `managed_payments_off`.',
    ),
    403: noPerson,
    404: notHere,
    409: {
      description:
        'Refused after asking Stripe: `stripe_key_refused` names the permission. Also `stripe_accounts_differ`, `stripe_account_unknown`, `stripe_account_shared`, `stripe_changed_meanwhile`.',
      content: json(
        z.object({
          error: z.string(),
          code: z.string(),
          sharedWith: z.array(z.object({ id: z.string(), name: z.string() })).optional(),
        }),
      ),
    },
    502: err('Stripe gave no answer, and nothing was saved (`stripe_no_answer`).'),
  },
});
registerPath({
  method: 'put',
  path: `${path}/{mode}/webhook-secret`,
  tags: ['Environments'],
  summary: "Store the signing secret of the app's Stripe webhook (Admin)",
  description: 'Only for a person signed in to Agent Hub. Null takes it away.',
  request: { params: ModeParams, body: { content: json(WebhookSecretSchema) } },
  responses: {
    200: { description: 'Stored.', content: json(Body) },
    400: err('Not a signing secret (`invalid_webhook_secret`).'),
    403: noPerson,
    404: err('No such project or connection.'),
  },
});
registerPath({
  method: 'delete',
  path: `${path}/{mode}`,
  tags: ['Environments'],
  summary: 'Disconnect a Stripe account (Admin)',
  description:
    'Deletes both keys. Not sent by a person signed in to Agent Hub, it changes nothing until a person allows it.',
  request: { params: ModeParams },
  responses: {
    200: { description: 'Disconnected.', content: json(Body) },
    202: waits,
    403: noPerson,
    404: err('No such project or connection.'),
    409: err('Another change waits for a person (`stripe_change_waiting`).'),
  },
});
registerPath({
  method: 'post',
  path: `${path}/check`,
  tags: ['Environments'],
  summary: 'Check the Stripe keys of a project now (Admin)',
  request: { params: Params },
  responses: {
    200: { description: 'What was found.', content: json(Body) },
    403: err('Not an Admin.'),
    404: notHere,
  },
});

const STATUS: { [code: string]: number } = {
  wrong_stripe_key: 400,
  invalid_webhook_secret: 400,
  invalid_account_id: 400,
  levels_not_confirmed: 400,
  managed_payments_off: 400,
  person_required: 403,
  stripe_not_connected: 404,
  no_such_project: 404,
  stripe_no_answer: 502,
};
/** Two looks closer together find the same. */
const CHECK_AGAIN_AFTER_MS = 5000;

export default function createBillingConnectionRoutes(
  deps: Pick<RouteDeps, 'findProject'>,
): Router {
  const router = Router();
  const BASE = '/api/projects/:projectId/billing/connection';

  /** The project and mode, or null after a 404 was sent. */
  function selfRunning(req: Request, res: Response): Project | null {
    const project = deps.findProject(req.params.projectId as string) as Project | null;
    const mode = req.params.mode as string | undefined;
    if (project?.autonomy && (!mode || STRIPE_MODES.includes(mode as never))) return project;
    res.status(404).json({ error: project?.autonomy ? 'Not found' : 'Project not found' });
    return null;
  }
  const modeOf = (req: Request) => req.params.mode as (typeof STRIPE_MODES)[number];
  const userOf = (req: Request) => (req as AuthenticatedRequest).authUserId ?? null;

  const canChange = (req: Request): boolean => {
    const { authLocalOrgBypass, authRole } = req as AuthenticatedRequest;
    return isPersonStart(req) && (!!authLocalOrgBypass || hasAtLeastRole(authRole, 'Admin'));
  };

  /** Who asks, for the person who has to judge it. */
  function callerName(req: Request, project: Project): string {
    const id = callingSessionId(req);
    const session = id
      ? (currentDbHandle().stmts.getSession.get(id) as SessionRow | undefined)
      : undefined;
    const agent = project.agents?.find((a) => a.id === session?.agent_id)?.name;
    if (agent) return session?.name ? `${agent} in "${session.name}"` : agent;
    return isAgentCaller(req) ? 'An agent' : 'A script with an API key';
  }

  function answer(
    req: Request,
    res: Response,
    project: Project,
    result: StripeResult,
    { waiting = false, orgId = getActiveOrgId() } = {},
  ): void {
    if (!result.ok) {
      const { code, message, sharedWith } = result;
      res
        .status(STATUS[code] ?? 409)
        .json({ error: message, code, ...(sharedWith && { sharedWith }) });
      return;
    }
    res.status(waiting ? 202 : 200).json(readBillingConnection(project, canChange(req), orgId));
  }

  function ask(
    req: Request,
    res: Response,
    project: Project,
    action: 'connect' | 'disconnect',
  ): void {
    const askedBy = callerName(req, project);
    const result = askForStripeChange({ project, mode: modeOf(req), action, askedBy });
    answer(req, res, project, result, { waiting: true });
  }

  router.get(BASE, (req: Request, res: Response) => {
    const project = selfRunning(req, res);
    if (project) res.json(readBillingConnection(project, canChange(req)));
  });

  router.put(`${BASE}/:mode`, requireRole('Admin'), async (req: Request, res: Response) => {
    const project = selfRunning(req, res);
    if (!project) return;
    if (!isPersonStart(req)) return ask(req, res, project, 'connect');
    const parsed = ConnectSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      // Without what was sent, which can hold a key in the wrong field.
      res.status(400).json({ error: 'Invalid request body', code: 'invalid_request' });
      return;
    }
    // Stripe takes a while, and another organization can be active when it has answered.
    const orgId = getActiveOrgId();
    try {
      const result = await connectStripe({
        ...{ project, mode: modeOf(req), input: parsed.data, userId: userOf(req), orgId },
        stillThere: () => getActiveOrgId() !== orgId || !!deps.findProject(project.id),
      });
      answer(req, res, project, result, { orgId });
    } catch (e) {
      console.error(`[stripe] connecting ${project.id} failed:`, e);
      res.status(500).json({ error: 'The account could not be connected. Try again.' });
    }
  });

  router.put(
    `${BASE}/:mode/webhook-secret`,
    requireRole('Admin'),
    (req: Request, res: Response) => {
      const project = selfRunning(req, res);
      if (!project) return;
      if (!isPersonStart(req)) {
        res.status(403).json({
          error: 'Only a person signed in to Agent Hub can store a signing secret.',
          code: 'person_required',
        });
        return;
      }
      const parsed = WebhookSecretSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request body', code: 'invalid_request' });
        return;
      }
      const key = { orgId: getActiveOrgId(), projectId: project.id };
      answer(req, res, project, setStripeWebhookSecret(key, modeOf(req), parsed.data.secret));
    },
  );

  router.delete(`${BASE}/:mode`, requireRole('Admin'), (req: Request, res: Response) => {
    const project = selfRunning(req, res);
    if (!project) return;
    if (!isPersonStart(req)) return ask(req, res, project, 'disconnect');
    const key = { orgId: getActiveOrgId(), projectId: project.id };
    answer(req, res, project, disconnectStripe(key, modeOf(req), userOf(req)));
  });

  router.post(`${BASE}/check`, requireRole('Admin'), async (req: Request, res: Response) => {
    const project = selfRunning(req, res);
    if (!project) return;
    const orgId = getActiveOrgId();
    const known = readBillingConnection(project, false, orgId);
    const due = STRIPE_MODES.filter((mode) => {
      const at = known[mode]?.lastCheck.at;
      return at !== undefined && Date.now() - at >= CHECK_AGAIN_AFTER_MS;
    });
    const key = { orgId, projectId: project.id };
    await Promise.all(due.map((mode) => checkStripeConnection(key, mode)));
    res.json(readBillingConnection(project, canChange(req), orgId));
  });

  return router;
}

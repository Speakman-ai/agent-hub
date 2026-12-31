/**
 * Where a self-running project's production app is reached, and its custom domain.
 *
 *   GET    /api/projects/:projectId/production/domain
 *   PUT    /api/projects/:projectId/production/domain            use a domain
 *   DELETE /api/projects/:projectId/production/domain/:hostname  remove one
 *   POST   /api/projects/:projectId/production/domain/check      look at DNS now
 *
 * A project created without the option answers 404 to all of them. Changes need the
 * Admin role. One that no person sent in Agent Hub waits for a person's answer
 * (`changeDomain`, which calls `requirePersonFor`) and answers 202.
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { currentDbHandle } from '../db.js';
import { z, registerPath } from '../openapi/registry.js';
import { isAgentCaller, isPersonStart } from '../person-caller.js';
import {
  changeDomain,
  checkDomain,
  readProductionDomain,
  type DomainAction,
} from '../preview/production-domains.js';
import { listDomains } from '../preview/production-domains-store.js';
import { edgeProblem } from '../preview/production-edge.js';
import { edgeSetup } from '../preview/production-edge-settings.js';
import { getActiveOrgId } from '../orgs.js';
import { hasAtLeastRole, requireRole } from '../roles.js';
import type { Project, RouteDeps, SessionRow } from '../types.js';
import {
  DOMAIN_RECORD_TYPES,
  PRODUCTION_DOMAIN_STATES,
  domainHasEnded,
} from '../../shared/utils/productionDomain.js';
import { callingSessionId } from './qa-route-helpers.js';

const Params = z.object({ projectId: z.string() });
const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const err = (description: string) => ({
  description,
  content: json(z.object({ error: z.string(), code: z.string().optional() })),
});

const SetDomainSchema = z
  .object({
    hostname: z.string().min(1).max(300).openapi({ example: 'shop.example.com' }),
  })
  .strict();

const Record = z.object({ type: z.enum(DOMAIN_RECORD_TYPES), name: z.string(), value: z.string() });
const Body = z.object({
  address: z
    .object({
      url: z.string().openapi({ example: 'https://shop.example-apps.com' }),
      redirectsTo: z.string().nullable(),
    })
    .nullable()
    .openapi({
      description:
        'The built-in address. Null while this Hub gives apps none, or this project got none.',
    }),
  problem: z.string().nullable().openapi({
    description: 'Why the address is missing or may not work, for people.',
  }),
  domains: z
    .array(
      z.object({
        hostname: z.string(),
        state: z.enum(PRODUCTION_DOMAIN_STATES).openapi({
          description:
            '`checking`: its DNS is not right yet. `issuing`: DNS is right and the certificate is on its way. `gave_up`: it did not work for 7 days. `moved_away`: it was live and its DNS points elsewhere. The last two are neither served nor checked until the domain is set again.',
        }),
        detail: z.string().nullable(),
        checkedAt: z.number().nullable().openapi({ description: 'Epoch ms.' }),
        names: z.array(
          z.object({
            hostname: z.string(),
            redirects: z.boolean().openapi({
              description: 'The `www` or bare name beside the domain, which redirects to it.',
            }),
            ok: z.boolean(),
            detail: z.string().nullable(),
            records: z.array(Record).openapi({ description: 'All of these.' }),
            alternative: Record.nullable().openapi({
              description:
                'For a bare domain: an ALIAS, ANAME or flattened CNAME in place of `records`.',
            }),
          }),
        ),
        otherRecords: z.array(
          Record.extend({ purpose: z.string(), ok: z.boolean(), detail: z.string().nullable() }),
        ),
      }),
    )
    .openapi({ description: 'The live one first, then the one that is to replace it.' }),
  request: z
    .object({
      action: z.enum(['set', 'remove']),
      hostname: z.string(),
      askedBy: z.string(),
      state: z.enum(['waiting', 'done', 'denied', 'failed']),
      detail: z.string().nullable(),
      createdAt: z.number(),
    })
    .nullable()
    .openapi({ description: 'The last change that was not sent by a person.' }),
  canChange: z.boolean(),
});

const notHere = err('No such project, or it was created without the self-running option.');
const changeResponses = {
  200: { description: 'Done.', content: json(Body) },
  202: { description: 'It waits for a person to allow it.', content: json(Body) },
  400: err('Not a domain that can be used. `code`: `invalid_domain` or `reserved_domain`.'),
  403: err('Not an Admin, or `person_required` while the option is off.'),
  404: notHere,
  409: err(
    'Not possible now: `domain_taken`, `domain_already_set`, `domain_change_waiting`, `production_edge_not_set_up`.',
  ),
};
const path = '/api/projects/{projectId}/production/domain';

registerPath({
  method: 'get',
  path,
  tags: ['Environments'],
  summary: 'The web address and custom domain of a production app',
  request: { params: Params },
  responses: { 200: { description: 'Its addresses.', content: json(Body) }, 404: notHere },
});
registerPath({
  method: 'put',
  path,
  tags: ['Environments'],
  summary: 'Use a custom domain for the production app (Admin)',
  description:
    'A live domain keeps working until the new one does. Not sent by a person signed in to Agent Hub, it changes nothing until a person allows it.',
  request: { params: Params, body: { content: json(SetDomainSchema) } },
  responses: changeResponses,
});
registerPath({
  method: 'delete',
  path: `${path}/{hostname}`,
  tags: ['Environments'],
  summary: 'Remove a custom domain of the production app (Admin)',
  description:
    'The built-in address answers again. Not sent by a person signed in to Agent Hub, it changes nothing until a person allows it.',
  request: { params: Params.extend({ hostname: z.string() }) },
  responses: { ...changeResponses, 404: err('No such project or domain.') },
});
registerPath({
  method: 'post',
  path: `${path}/check`,
  tags: ['Environments'],
  summary: 'Look at the DNS of a production domain now (Admin)',
  request: { params: Params },
  responses: {
    200: { description: 'What was found.', content: json(Body) },
    403: err('Not an Admin.'),
    404: notHere,
    409: err('This Hub has no production edge (`production_edge_not_set_up`).'),
  },
});

const STATUS: { [code: string]: number } = {
  invalid_domain: 400,
  reserved_domain: 400,
  person_required: 403,
  no_such_domain: 404,
};
/** Two looks closer together find the same. */
const CHECK_AGAIN_AFTER_MS = 5000;

export default function createProductionDomainRoutes(deps: Pick<RouteDeps, 'findProject'>): Router {
  const router = Router();
  const BASE = '/api/projects/:projectId/production/domain';

  /** The project, or null after a 404 was sent. */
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
  const body = (req: Request, project: Project, orgId = getActiveOrgId()) =>
    readProductionDomain(project, edgeProblem(), canChange(req), orgId);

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

  function change(req: Request, res: Response, action: DomainAction, hostname: string): void {
    const project = selfRunning(req, res);
    if (!project) return;
    const result = changeDomain({
      ...{ project, action, hostname },
      by: isPersonStart(req)
        ? { person: true, userId: (req as AuthenticatedRequest).authUserId ?? null }
        : { person: false, name: callerName(req, project) },
    });
    if (!result.ok) {
      res.status(STATUS[result.code] ?? 409).json({ error: result.message, code: result.code });
      return;
    }
    res.status(result.waiting ? 202 : 200).json(body(req, project));
  }

  router.get(BASE, (req: Request, res: Response) => {
    const project = selfRunning(req, res);
    if (project) res.json(body(req, project));
  });

  router.put(BASE, requireRole('Admin'), (req: Request, res: Response) => {
    if (!selfRunning(req, res)) return;
    const parsed = SetDomainSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid request body', code: 'invalid_domain' });
      return;
    }
    change(req, res, 'set', parsed.data.hostname);
  });

  router.delete(`${BASE}/:hostname`, requireRole('Admin'), (req: Request, res: Response) =>
    change(req, res, 'remove', req.params.hostname as string),
  );

  router.post(`${BASE}/check`, requireRole('Admin'), async (req: Request, res: Response) => {
    const project = selfRunning(req, res);
    if (!project) return;
    if (edgeSetup().state !== 'ready') {
      res.status(409).json({
        error: 'Only the Hub with the production edge checks domains.',
        code: 'production_edge_not_set_up',
      });
      return;
    }
    // The checks wait for DNS, and another organization can be active when they are done.
    const orgId = getActiveOrgId();
    try {
      const due = listDomains({ orgId, projectId: project.id }).filter(
        (d) => !domainHasEnded(d.state) && Date.now() - (d.checkedAt ?? 0) >= CHECK_AGAIN_AFTER_MS,
      );
      await Promise.all(due.map((d) => checkDomain(d.id)));
      res.json(body(req, project, orgId));
    } catch (e) {
      console.error(`[production-domains] check for ${project.id} failed:`, e);
      res.status(500).json({ error: 'The domain could not be checked. Try again.' });
    }
  });

  return router;
}

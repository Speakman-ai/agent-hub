/**
 * OpenAPI registrations for the desktop Hub gateway (`server/hub-gateway.ts`).
 *
 * The gateway itself adds no paths: on the desktop server, requests to the
 * existing project, session, agent and message routes of a project linked
 * with `remoteLink.gateway` are answered by the linked Hub. It adds the error
 * envelope below to those routes, and the status route.
 */
import { z, registerPath, registerComponent } from '../openapi/registry.js';

export const HubGatewayErrorSchema = registerComponent(
  'HubGatewayError',
  z
    .object({
      error: z.string(),
      code: z
        .enum(['hub_offline', 'hub_slow', 'hub_auth', 'project_ambiguous', 'session_unlinked'])
        .openapi({
          description:
            '`hub_offline` (HTTP 502): the Hub did not answer within the remote timeout. `hub_slow` (HTTP 504): the Hub is up but did not finish the request within about 5 minutes; the project stays online. `hub_auth` (HTTP 422): there is no saved sign-in for the Hub, or the Hub rejected it. `project_ambiguous` (HTTP 409): a session or message id belongs to several linked projects and the request has no `X-Agent-Hub-Project` header naming one of them. `session_unlinked` (HTTP 409): a Hub session this computer ran belongs to a local project that no longer links its Hub.',
        }),
      projectId: z
        .string()
        .nullable()
        .openapi({ description: 'Local id of the linked project; null for `project_ambiguous`.' }),
      hub: z.string().nullable().openapi({ description: 'Host of the linked Hub.' }),
      projectIds: z.array(z.string()).optional().openapi({
        description: '`project_ambiguous` only: the linked projects that have the id.',
      }),
    })
    .openapi({
      description:
        'Returned by any forwarded route of a linked project when its Hub cannot serve it. Never contains the Hub key.',
    }),
);

const GatewayProject = z.object({
  projectId: z.string().openapi({ description: 'Local project id.' }),
  hub: z.string().openapi({ description: 'Hub host.' }),
  hubUrl: z.string(),
  remoteProjectId: z.string().openapi({ description: 'Project id on the Hub.' }),
  status: z.enum(['unknown', 'ok', 'offline', 'signed_out']).openapi({
    description: 'Result of the last forwarded call; `unknown` before the first.',
  }),
  rejectedSignIns: z.array(z.string()).openapi({
    description:
      'For `signed_out`: ids of the saved sign-ins (`GET /api/local/remote-hubs`) whose key the Hub refused, when known. A new sign-in gets a new id. Empty for other statuses.',
  }),
});

registerPath({
  method: 'get',
  path: '/api/local/hub-gateway/projects',
  tags: ['Local'],
  summary: 'List linked projects served by their Hub',
  description:
    "Desktop app only. Projects whose REST calls the local server forwards to the linked Hub project, with the reachability seen on the last forwarded call. Project, session, agent (`/api/agents/{id}/...` and `GET /api/agents?projectId=`) and message routes of these projects are answered by the Hub with project ids rewritten to the local id; the bare `/api/projects/{id}` row stays local. Agents on a linked Hub carry ids unique on this machine, `hub~{hubKey}~{agentId}` (hubKey: 12 hex chars of the SHA-256 of the Hub base URL), in every response (agent lists, `agent_id`-style fields) and are rewritten back on requests; `/api/agents/{id}/...` with such an id goes to that Hub through any project linked to it, and any other agent id stays local. Project ids of every linked project on the Hub are rewritten both ways, not only the routed one. A session or message id goes to the project named by the `X-Agent-Hub-Project` header (the project the UI shows) once that project's Hub confirms it; otherwise to the linked project it was seen on (`project_ambiguous` when several), else to whichever linked Hub has it. A local session or message stays local. `GET /api/projects` and `GET /api/agents` list each linked project's agents from its Hub. `POST /api/agents` with a linked `projectId` creates the agent on that Hub. Errors use `HubGatewayError`.",
  responses: {
    200: {
      description: 'Linked projects.',
      content: {
        'application/json': { schema: z.object({ projects: z.array(GatewayProject) }) },
      },
    },
    404: {
      description: 'Not a desktop server.',
      content: {
        'application/json': { schema: z.object({ error: z.string(), code: z.string() }) },
      },
    },
  },
});

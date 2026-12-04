/**
 * OpenAPI registrations for `server/routes/local-remote-proxy.ts`. The routes
 * are a passthrough: request and response bodies are those of the matching
 * remote `/api/projects/{id}/board/...` or `/api/projects/{id}/wiki/...` route.
 */

import { z, registerPath, registerComponent } from '../openapi/registry.js';

const ErrorResponse = registerComponent(
  'RemoteProxyErrorResponse',
  z
    .object({
      error: z.string(),
      code: z.string().openapi({
        description:
          'Machine-readable reason: `not_found` (not a local desktop server), `not_linked`, `not_proxied`, `signed_out`, `remote_unreachable`, `unavailable`.',
      }),
    })
    .openapi({ description: 'Error envelope.' }),
);

const Params = z.object({
  projectId: z
    .string()
    .openapi({ description: 'Local project id. Rewritten to the linked remote project id.' }),
  rest: z.string().openapi({
    description:
      'Path under the project: `board`, `board/...` (cards, comments, epics, phases, blockers, card templates), `wiki`, `wiki/...`, `skills`, `skills/...`, or for GET only `notes`, `notes/...` and `memory`. Anything else is 404.',
  }),
});
const Passthrough = z.unknown().openapi({ description: 'Body of the matching remote route.' });
const json = (schema: z.ZodTypeAny) => ({ 'application/json': { schema } });
const err = (description: string) => ({ description, content: json(ErrorResponse) });

const PATH = '/api/local/remote-proxy/api/projects/{projectId}/{rest}';
const DESCRIPTION =
  'Forwards a board, wiki or skill request from a session of a linked local project to the remote Hub project, with the key saved in the desktop app. The session header is not forwarded; `sessionId` / `session_id` are removed from card create and update bodies, and cards the session creates or links are recorded locally for the handoff. For a session the cloud Hub runs on this machine, whose id is the cloud id, card and epic creates carry that id instead.';
const responses = {
  200: { description: 'The remote response, passed through.', content: json(Passthrough) },
  404: err(
    'Not a local desktop server, the project is not linked, or the path and method are not allowed.',
  ),
  422: err('The remote Hub rejected the saved key, or there is none (`code: signed_out`).'),
  502: err('The remote Hub could not be reached (`code: remote_unreachable`).'),
  503: err('Not running inside the desktop app (`code: unavailable`).'),
};

function op(method: 'get' | 'post' | 'put' | 'patch' | 'delete') {
  const withBody = method === 'post' || method === 'put' || method === 'patch';
  return {
    method,
    path: PATH,
    tags: ['Local'],
    summary: `Proxy a ${method.toUpperCase()} board or wiki request to the linked remote project`,
    description: DESCRIPTION,
    request: withBody
      ? { params: Params, body: { content: json(Passthrough) } }
      : { params: Params },
    responses,
  };
}

registerPath(op('get'));
registerPath(op('post'));
registerPath(op('put'));
registerPath(op('patch'));
registerPath(op('delete'));

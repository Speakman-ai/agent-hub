/**
 * Zod schemas + OpenAPI registrations for `server/routes/local-project-link.ts`.
 */

import { z, registerPath, registerComponent } from '../openapi/registry.js';

const ErrorResponse = registerComponent(
  'ProjectLinkErrorResponse',
  z
    .object({
      error: z.string(),
      code: z.string().openapi({
        description:
          'Machine-readable reason: `project_link_requires_local_mode`, `agent_caller`, `invalid_request`, `unknown_project`, `not_work_in_place`, `not_git_repo`, `not_hosted`, `git_remote_missing`, `remote_name_taken`, `unknown_remote`, `invalid_remote_name`, `git_failed`, `unknown_hub`, `unknown_remote_project`, `signed_out`, `unreachable`, `unavailable`, `timeout`.',
      }),
      check: z
        .unknown()
        .optional()
        .openapi({ description: 'The git-remote check, when the refusal came from it.' }),
    })
    .openapi({ description: 'Error envelope.' }),
);

export const ProjectRemoteLinkSchema = registerComponent(
  'ProjectRemoteLink',
  z
    .object({
      hubId: z.string(),
      hubUrl: z.string().openapi({ description: 'Remote Hub base URL at link time.' }),
      projectId: z.string().openapi({ description: 'Project id on the remote Hub.' }),
      projectName: z.string(),
      gitRemoteName: z
        .string()
        .openapi({ description: "Remote in the folder that points at the project's hosted repo." }),
      linkedAt: z.string(),
    })
    .openapi({ description: "A local project's link to a project on a remote Hub." }),
);

const GitRemoteSchema = z.object({
  name: z.string(),
  url: z.string().openapi({ description: 'Remote URL with any userinfo removed.' }),
});

export const ProjectLinkCheckSchema = registerComponent(
  'ProjectLinkCheck',
  z.object({
    verdict: z.enum(['matched', 'missing', 'not_git_repo', 'not_hosted']).openapi({
      description:
        '`matched`: a remote already points at the hosted repo. `missing`: none does; the remote project has a hosted repo, so one can be added. `not_git_repo`: the folder is not a git repo, linking is refused. `not_hosted`: the remote project has no hosted repo.',
    }),
    hubId: z.string(),
    hubUrl: z.string(),
    remoteProject: z.object({ id: z.string(), name: z.string() }),
    expectedUrl: z
      .string()
      .openapi({ description: 'Plain URL (`<hub>/git/<projectId>.git`) a new remote points at.' }),
    matchedRemote: z.string().nullable(),
    remotes: z.array(GitRemoteSchema),
    suggestedRemoteName: z.string(),
    message: z.string(),
  }),
);

export const CheckQuery = z.object({
  hubId: z.string().min(1, 'hubId is required'),
  remoteProjectId: z.string().min(1, 'remoteProjectId is required'),
});

export const LinkBody = z
  .object({
    hubId: z.string().min(1, 'hubId is required'),
    remoteProjectId: z.string().min(1, 'remoteProjectId is required'),
    gitRemote: z
      .object({
        action: z.enum(['add', 'set-url']),
        name: z.string().min(1).max(64),
      })
      .optional()
      .openapi({
        description:
          'When no remote points at the hosted repo: `add` a new remote, or `set-url` to repoint an existing one. Only the plain URL is written; the key never is.',
      }),
  })
  .openapi({ description: 'Body for PUT /api/local/projects/{projectId}/remote-link.' });

const Params = z.object({ projectId: z.string() });
const json = (schema: z.ZodTypeAny) => ({ 'application/json': { schema } });
const err = (description: string) => ({ description, content: json(ErrorResponse) });

const common = {
  400: err(
    'Not a local desktop server, not a work-in-place project, not a git repo, or a bad request.',
  ),
  404: err('Unknown local project, remote Hub, or remote project.'),
  422: err('The remote Hub rejected the saved key (`code: signed_out`).'),
  502: err('The remote Hub could not be reached.'),
  503: err('Not running inside the desktop app.'),
};

registerPath({
  method: 'get',
  path: '/api/local/projects/{projectId}/remote-link/check',
  tags: ['Local'],
  summary: 'Check whether a local folder can be linked to a remote Hub project',
  description: 'Reads the folder remotes and the remote project. Saves nothing.',
  request: { params: Params, query: CheckQuery },
  responses: {
    200: { description: 'The git-remote verdict.', content: json(ProjectLinkCheckSchema) },
    ...common,
  },
});

registerPath({
  method: 'put',
  path: '/api/local/projects/{projectId}/remote-link',
  tags: ['Local'],
  summary: 'Link a local work-in-place project to a remote Hub project',
  request: { params: Params, body: { content: json(LinkBody) } },
  responses: {
    200: {
      description: 'Linked.',
      content: json(
        z.object({ remoteLink: ProjectRemoteLinkSchema, check: ProjectLinkCheckSchema }),
      ),
    },
    ...common,
    403: err('Called with agent credentials.'),
    409: err(
      'No remote points at the hosted repo and `gitRemote` was not given, the name is taken, or the remote project has no hosted repo.',
    ),
  },
});

registerPath({
  method: 'delete',
  path: '/api/local/projects/{projectId}/remote-link',
  tags: ['Local'],
  summary: 'Unlink a local project from its remote Hub project',
  description: 'Clears the link only. The folder and any git remote stay as they are.',
  request: { params: Params },
  responses: {
    200: { description: 'Unlinked.', content: json(z.object({ ok: z.literal(true) })) },
    400: err('Not a local desktop server.'),
    403: err('Called with agent credentials.'),
    404: err('Unknown local project.'),
  },
});

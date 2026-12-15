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
          'Machine-readable reason: `project_link_requires_local_mode`, `agent_caller`, `invalid_request`, `unknown_project`, `not_work_in_place`, `not_git_repo`, `not_hosted`, `git_remote_missing`, `remote_name_taken`, `unknown_remote`, `invalid_remote_name`, `git_failed`, `already_added`, `folder_in_use`, `invalid_folder`, `unknown_hub`, `unknown_remote_project`, `signed_out`, `unreachable`, `unavailable`, `timeout`, `sessions_running`, `link_in_progress`, `transfer_target_locked`, `already_linked`, `download_required`.',
      }),
      check: z
        .unknown()
        .optional()
        .openapi({ description: 'The git-remote check, when the refusal came from it.' }),
      busySessionIds: z
        .array(z.string())
        .optional()
        .openapi({ description: 'Local sessions still running when linking waits for idle.' }),
      projectId: z.string().optional().openapi({
        description:
          'For `already_added` and `folder_in_use`: the local project that already holds it.',
      }),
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
        .openapi({ description: "Remote in the folder that points at the project's repo." }),
      source: z.enum(['hub', 'github']).optional().openapi({
        description:
          'Where the repo lives: hosted on the remote Hub, or on GitHub. Absent on older links, which are Hub-hosted.',
      }),
      githubRepo: z
        .string()
        .optional()
        .openapi({ description: '`owner/repo` when `source` is `github`.' }),
      linkedAt: z.string(),
      archiveBundleId: z.string().optional(),
      gateway: z.boolean().optional().openapi({
        description:
          "The project's data lives on the Hub; the desktop server forwards the project's REST calls to it.",
      }),
    })
    .openapi({ description: "A local project's link to a project on a remote Hub." }),
);

const Transport = z.enum(['https', 'ssh']);

const GitRemoteSchema = z.object({
  name: z.string(),
  url: z.string().openapi({ description: 'Remote URL with any userinfo removed.' }),
});

export const ProjectLinkCheckSchema = registerComponent(
  'ProjectLinkCheck',
  z.object({
    verdict: z.enum(['matched', 'missing', 'not_git_repo', 'not_hosted']).openapi({
      description:
        "`matched`: a remote already points at the project's repo. `missing`: none does, so one can be added. `not_git_repo`: the folder is not a git repo, linking is refused. `not_hosted`: the remote project has neither a Hub-hosted repo nor a GitHub repository.",
    }),
    hubId: z.string(),
    hubUrl: z.string(),
    remoteProject: z.object({ id: z.string(), name: z.string() }),
    source: z.enum(['hub', 'github']).nullable().openapi({
      description:
        "`hub` when the remote Hub hosts the repo, else `github` from the remote project's `githubRepo` or github.com `repoUrl`. Null when neither exists or the folder was not checked.",
    }),
    githubRepo: z.string().nullable().openapi({ description: '`owner/repo` for a GitHub source.' }),
    expectedUrl: z.string().openapi({
      description:
        'Plain URL a new remote points at: `<hub>/git/<projectId>.git`, or the GitHub URL in `github.transport`.',
    }),
    github: z
      .object({
        transport: Transport.openapi({
          description: "The folder's other GitHub remotes' transport, else https.",
        }),
        urls: z.object({ https: z.string(), ssh: z.string() }),
      })
      .nullable()
      .openapi({ description: 'GitHub source: the remote URL per transport.' }),
    matchedRemote: z.string().nullable(),
    remotes: z.array(GitRemoteSchema),
    suggestedRemoteName: z.string(),
    message: z.string(),
  }),
);

export const CheckQuery = z.object({
  hubId: z.string().min(1, 'hubId is required'),
  remoteProjectId: z.string().min(1, 'remoteProjectId is required'),
  transport: Transport.optional().openapi({
    description: 'GitHub source: build `expectedUrl` with this transport instead of the default.',
  }),
});

export const LinkBody = z
  .object({
    hubId: z.string().min(1, 'hubId is required'),
    remoteProjectId: z.string().min(1, 'remoteProjectId is required'),
    transport: Transport.optional().openapi({
      description:
        "GitHub source: the transport of the URL `gitRemote` writes. Defaults to the folder's other GitHub remotes, else https.",
    }),
    gitRemote: z
      .object({
        action: z.enum(['add', 'set-url']),
        name: z.string().min(1).max(64),
      })
      .optional()
      .openapi({
        description:
          "When no remote points at the project's repo: `add` a new remote, or `set-url` to repoint an existing one. Only the plain URL is written; the key never is.",
      }),
    gateway: z.boolean().optional().openapi({
      description:
        "Serve the project's data from the Hub: the desktop server forwards its project, session and agent calls there. Always enabled after confirmed upload; false is retained only for old callers and is ignored.",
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

export const LinkTransferSchema = registerComponent(
  'ProjectLinkTransfer',
  z.object({
    bundleId: z.string(),
    phase: z.enum(['waiting', 'uploading', 'failed', 'imported', 'archived', 'restoring']),
    remoteLink: ProjectRemoteLinkSchema,
    check: ProjectLinkCheckSchema.nullable().openapi({
      description:
        'Null while unlinking a project that was added from a Hub, never uploaded, and while migrating a link made before linking uploaded data (no folder check is redone).',
    }),
    error: z.string().nullable(),
    unlink: z
      .object({ bundleId: z.string(), header: z.record(z.string(), z.unknown()) })
      .optional()
      .openapi({ description: 'During `restoring`: the downloaded Hub bundle being applied.' }),
  }),
);
registerPath({
  method: 'get',
  path: '/api/local/projects/{projectId}/remote-link/status',
  tags: ['Local'],
  summary: 'Read persisted local project upload progress and retry target',
  request: { params: Params },
  responses: {
    200: {
      description: 'No transfer, or the durable upload/archive state.',
      content: json(z.object({ transfer: LinkTransferSchema.nullable() })),
    },
    ...common,
    403: err('Called with agent credentials.'),
  },
});

registerPath({
  method: 'put',
  path: '/api/local/projects/{projectId}/remote-link',
  tags: ['Local'],
  summary: 'Upload local project data and switch to its Hub project',
  description:
    'Persists the exact export and bundle id for retries. Waits with sessions_running until local work is idle; freezes local writes until confirmed import. On success keeps the local data read-only and enables the Hub gateway. Retry the same target after failure or restart.',
  request: { params: Params, body: { content: json(LinkBody) } },
  responses: {
    200: {
      description: 'Linked.',
      content: json(
        z.object({
          remoteLink: ProjectRemoteLinkSchema,
          check: ProjectLinkCheckSchema.nullable().openapi({
            description: 'Null when this resumed the migration of an older link.',
          }),
        }),
      ),
    },
    ...common,
    403: err('Called with agent credentials.'),
    409: err(
      "Running local sessions (sessions_running), another link request (link_in_progress), a different saved transfer target (transfer_target_locked), or no remote points at the project's repo and `gitRemote` was not given, the name is taken, or the remote project has neither a hosted repo nor a GitHub repository.",
    ),
  },
});

registerPath({
  method: 'delete',
  path: '/api/local/projects/{projectId}/folder',
  tags: ['Local'],
  summary: "Let go of a Hub project's folder on this computer",
  description:
    'For a project whose data lives on a Hub. The project stays in the app and keeps its Hub data; only the link to the local folder is cleared, and nothing in the folder is deleted. A project with no folder answers unchanged.',
  request: { params: Params },
  responses: {
    200: {
      description: 'The project without a folder.',
      content: json(
        z.object({ project: z.object({ id: z.string(), cwd: z.string() }).passthrough() }),
      ),
    },
    400: err('Not a local desktop server.'),
    403: err('Called with agent credentials.'),
    404: err('Unknown local project.'),
    409: err(
      'Not a Hub project (not_hub_project), or a Local session is still working (sessions_busy).',
    ),
  },
});

registerPath({
  method: 'delete',
  path: '/api/local/projects/{projectId}/remote-link',
  tags: ['Local'],
  summary: 'Unlink a local project from its remote Hub project',
  description:
    'Legacy links only. Links whose data lives on the Hub (transfer-backed or gateway) return download_required: use POST .../remote-link/unlink, which downloads a copy first.',
  request: { params: Params },
  responses: {
    200: { description: 'Unlinked.', content: json(z.object({ ok: z.literal(true) })) },
    400: err('Not a local desktop server.'),
    409: err('Current Hub data must be downloaded before unlinking (download_required).'),
    403: err('Called with agent credentials.'),
    404: err('Unknown local project.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/local/projects/{projectId}/remote-link/unlink',
  tags: ['Local'],
  summary: 'Download the Hub project and unlink',
  description:
    "Downloads a copy of the Hub project's board, epics, wiki and sessions, replaces this computer's rows of the project (its archive from linking and the desktop runner's rows for Hub sessions) with it, then clears the link. The Hub keeps everything; Hub sessions are neither moved nor stopped. Until the copy is applied the project stays linked; a retry resumes the saved download once local rows were replaced.",
  request: { params: Params },
  responses: {
    200: { description: 'Unlinked.', content: json(z.object({ ok: z.literal(true) })) },
    ...common,
    403: err('Called with agent credentials.'),
    409: err(
      'Not linked (not_linked), no Hub data to download (not_gateway), linking unfinished or another request running (link_in_progress), or a session is mid-turn on this computer (sessions_running).',
    ),
    500: err('The download could not be applied (restore_failed); the project is still linked.'),
    502: err('The Hub export failed (download_failed); the project is still linked.'),
  },
});

export const RemoteRepoSourceSchema = registerComponent(
  'RemoteRepoSource',
  z.object({
    remoteProject: z.object({ id: z.string(), name: z.string() }),
    source: z.enum(['hub', 'github']).nullable().openapi({
      description:
        "`hub` when the remote Hub hosts the repo, else `github` from the remote project's `githubRepo` or github.com `repoUrl`. Null when neither exists, so there is nothing to clone.",
    }),
    githubRepo: z.string().nullable().openapi({ description: '`owner/repo` for a GitHub source.' }),
    githubUrls: z
      .object({ https: z.string(), ssh: z.string() })
      .nullable()
      .openapi({ description: 'GitHub source: the clone URL per transport.' }),
  }),
);

registerPath({
  method: 'get',
  path: '/api/local/remote-hubs/{hubId}/projects/{remoteProjectId}/repo-source',
  tags: ['Local'],
  summary: "Where a remote Hub project's repo can be cloned from",
  description:
    'Used by the desktop app before cloning a remote project for its first local session. Reads the remote project with the stored key. Saves nothing.',
  request: { params: z.object({ hubId: z.string(), remoteProjectId: z.string() }) },
  responses: {
    200: { description: 'The repo source.', content: json(RemoteRepoSourceSchema) },
    400: err('Not a local desktop server.'),
    403: err('Called with agent credentials.'),
    404: err('Unknown remote Hub or remote project.'),
    422: err('The remote Hub rejected the saved key (`code: signed_out`).'),
    502: err('The remote Hub could not be reached.'),
    503: err('Not running inside the desktop app.'),
  },
});

export const CreateLinkedBody = z
  .object({
    hubId: z.string().min(1, 'hubId is required'),
    remoteProjectId: z.string().min(1, 'remoteProjectId is required'),
    folder: z.string().nullable().optional().openapi({
      description:
        "Absolute path of an existing checkout of the project's repo. Omit for no folder: the project's first Local session asks for one.",
    }),
    transport: Transport.optional(),
    gitRemote: z
      .object({ action: z.enum(['add', 'set-url']), name: z.string().min(1).max(64) })
      .optional()
      .openapi({
        description:
          "With `folder`, when no remote there points at the project's repo: add or repoint one.",
      }),
    engine: z
      .string()
      .optional()
      .openapi({ description: 'Engine of the local dev agent. Defaults to claude-code.' }),
  })
  .openapi({ description: 'Body for POST /api/local/linked-projects.' });

registerPath({
  method: 'post',
  path: '/api/local/linked-projects',
  tags: ['Local'],
  summary: 'Add a project from a remote Hub to the desktop app',
  description:
    'Creates one local project row linked to the Hub project with the gateway on, so its data is served from the Hub. A folder, when given, must be a checkout of the project repo. A project already added without a folder gets the folder attached (200) instead.',
  request: { body: { content: json(CreateLinkedBody) } },
  responses: {
    201: {
      description: 'Added.',
      content: json(z.object({ project: z.record(z.string(), z.unknown()), created: z.boolean() })),
    },
    200: {
      description: 'Folder attached to the project added earlier.',
      content: json(z.object({ project: z.record(z.string(), z.unknown()), created: z.boolean() })),
    },
    ...common,
    403: err('Called with agent credentials.'),
    409: err(
      'Already added (`already_added`), the folder is another project (`folder_in_use`), or the folder has no remote for the repo and `gitRemote` was not given.',
    ),
  },
});

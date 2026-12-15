/**
 * Zod schemas + OpenAPI registrations for `server/routes/local-remote-hubs.ts`.
 */

import { MACHINE_REVIEW_ENGINES } from '../../shared/utils/engineStartFailure.js';
import { z, registerPath, registerComponent } from '../openapi/registry.js';

const ErrorResponse = registerComponent(
  'RemoteHubErrorResponse',
  z
    .object({
      error: z.string(),
      code: z.string().openapi({
        description:
          'Machine-readable reason: `remote_hubs_require_local_mode`, `agent_caller`, `invalid_url`, `invalid_request`, `not_personal_key`, `no_reusable_sign_in`, `signed_out`, `unknown_hub`, `busy`, `unreachable`, `mint_failed`, `keystore_unavailable`, `unavailable`, `timeout`, `internal`.',
      }),
    })
    .openapi({ description: 'Error envelope.' }),
);

export const RemoteHubSchema = registerComponent(
  'RemoteHub',
  z
    .object({
      id: z.string(),
      url: z.string().openapi({ description: 'Hub base URL, e.g. `https://hub.example.com`.' }),
      label: z.string(),
      keyId: z
        .string()
        .nullable()
        .openapi({ description: 'Remote key id, known when this app minted the key.' }),
      keyPrefix: z
        .string()
        .openapi({ description: 'First characters of the key, as listed on the Hub.' }),
      mintedByUs: z
        .boolean()
        .openapi({ description: 'True when this app created the key from a saved sign-in.' }),
      user: z
        .object({
          id: z.string(),
          email: z.string().nullable(),
          username: z.string().nullable(),
        })
        .nullable(),
      addedAt: z.string(),
      lastVerifiedAt: z.string().nullable(),
      status: z.enum(['ok', 'signed_out', 'unreachable']),
      statusMessage: z.string().nullable(),
      runner: z
        .object({
          allowed: z
            .boolean()
            .openapi({ description: 'The user allowed this Hub to run local sessions here.' }),
          automatedTurns: z.boolean().optional().openapi({
            description:
              'Automation the user started on this Hub (epics, pollers, reviews) may run turns here. On by default; only applies while local sessions are allowed.',
          }),
          workerSessionCap: z.number().int().min(1).max(32).nullable().optional().openapi({
            description:
              'Epic worker sessions this machine runs at once for this Hub. Null uses the Hub default.',
          }),
          hubWorkerSessionCap: z.number().int().min(1).max(32).nullable().optional().openapi({
            description:
              "The Hub's default for that cap, from its last welcome. Null before the first one or from a Hub that does not send it.",
          }),
          reviewerEngine: z.string().nullable().optional().openapi({
            description:
              "The engine reviews from this Hub run with on this computer. Null uses the reviewer agent's engine.",
          }),
          state: z.enum(['off', 'connecting', 'connected', 'retrying', 'stopped']),
          message: z.string().nullable(),
        })
        .optional()
        .openapi({
          description:
            "This machine's desktop runner connection to the Hub. `stopped` needs the user: the key was rejected or the versions differ.",
        }),
    })
    .openapi({
      description:
        'A remote Hub this desktop install can call as the user. Never includes the key.',
    }),
);

const ReuseCandidateSchema = z.object({
  url: z.string(),
  kind: z.enum(['session', 'api_key']).openapi({
    description:
      '`session`: the app holds a sign-in for this Hub and will mint a dedicated key. `api_key`: the app holds a personal key for it.',
  }),
});

export const AddRemoteHubBody = z
  .discriminatedUnion('source', [
    z.object({
      source: z.literal('manual'),
      url: z.string().min(1, 'url is required'),
      apiKey: z.string().min(1, 'apiKey is required').openapi({
        description: 'Personal API key (`ahub_...`). The global key is refused.',
      }),
      label: z.string().max(100).optional(),
    }),
    z.object({
      source: z.literal('reuse'),
      url: z.string().min(1, 'url is required'),
      label: z.string().max(100).optional(),
    }),
    z
      .object({
        source: z.literal('login'),
        url: z.string().min(1, 'url is required'),
        label: z.string().max(100).optional(),
      })
      .openapi({
        description:
          "Open the Hub's own login page in a desktop app window. The JWT it issues mints a personal key and is then discarded; the request waits until the person signs in or closes the window.",
      }),
  ])
  .openapi({ description: 'Body for POST /api/local/remote-hubs.' });

export const SetRemoteHubRunnerBody = z
  .object({
    allowed: z.boolean().optional(),
    automatedTurns: z.boolean().optional().openapi({
      description:
        'Allow automated turns from this Hub on this computer. Turning it on needs local sessions allowed.',
    }),
    workerSessionCap: z.number().finite().nullable().optional().openapi({
      description:
        'How many epic worker sessions this computer runs at once for this Hub, rounded and clamped to 1 to 32. Null goes back to the Hub default. Setting a number needs automated turns allowed. Workers already running are not stopped when it is lowered.',
    }),
    reviewerEngine: z.enum(MACHINE_REVIEW_ENGINES).nullable().optional().openapi({
      description:
        "The engine reviews from this Hub run with on this computer (on-demand reviews and Finalize reviews). Null goes back to the reviewer agent's engine.",
    }),
  })
  .refine(
    (b) =>
      b.allowed !== undefined ||
      b.automatedTurns !== undefined ||
      b.workerSessionCap !== undefined ||
      b.reviewerEngine !== undefined,
    { message: 'allowed, automatedTurns, workerSessionCap or reviewerEngine is required' },
  )
  .openapi({ description: 'Body for PUT /api/local/remote-hubs/{hubId}/runner.' });

const HubIdParams = z.object({ hubId: z.string() });

const RemoteRevokeSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('revoked') }),
  z.object({ status: z.literal('skipped') }),
  z.object({ status: z.literal('failed'), message: z.string() }),
]);

const HubProjectSyncResultSchema = z.object({
  hubId: z.string(),
  added: z.array(z.string()),
  renamed: z.array(z.string()),
  removed: z.array(z.string()),
  skipped: z.array(z.string()),
});

const localOnly = {
  description:
    'Not a local desktop server (`code: remote_hubs_require_local_mode`), or a bad request.',
  content: { 'application/json': { schema: ErrorResponse } },
};
const agentCaller = {
  description: 'Called with agent credentials.',
  content: { 'application/json': { schema: ErrorResponse } },
};
const bridgeErrors = {
  404: {
    description: 'No remote Hub with this id.',
    content: { 'application/json': { schema: ErrorResponse } },
  },
  409: {
    description: 'Another change to the same Hub is still running (`code: busy`).',
    content: { 'application/json': { schema: ErrorResponse } },
  },
  422: {
    description: 'The Hub rejected the key (`code: signed_out`).',
    content: { 'application/json': { schema: ErrorResponse } },
  },
  502: {
    description: 'The Hub could not be reached or did not create a key.',
    content: { 'application/json': { schema: ErrorResponse } },
  },
  503: {
    description: 'Not running inside the desktop app, or no secure storage on this computer.',
    content: { 'application/json': { schema: ErrorResponse } },
  },
  504: {
    description: 'The desktop app did not answer in time.',
    content: { 'application/json': { schema: ErrorResponse } },
  },
};

registerPath({
  method: 'get',
  path: '/api/local/remote-hubs',
  tags: ['Local'],
  summary: 'List remote Hubs this desktop install can call (local desktop app only)',
  description:
    '`available: false` when the server is not running inside the desktop app; the UI hides the section then.',
  responses: {
    200: {
      description: 'Remote Hubs and Hubs the app can sign in to with credentials it already holds.',
      content: {
        'application/json': {
          schema: z.object({
            available: z.boolean(),
            hubs: z.array(RemoteHubSchema),
            reuseCandidates: z.array(ReuseCandidateSchema),
          }),
        },
      },
    },
    400: localOnly,
    403: agentCaller,
    ...bridgeErrors,
  },
});

registerPath({
  method: 'post',
  path: '/api/local/remote-hubs',
  tags: ['Local'],
  summary:
    'Add a remote Hub by signing in on its login page, by personal API key, or by reusing a saved sign-in',
  description:
    "The key is checked with the connection probe and `/api/auth/me` on the Hub, then stored encrypted by the desktop app. `login` opens the Hub's login page in a desktop app window and, once the person signs in, mints a dedicated key named `Agent Hub desktop (<hostname>)` with the JWT, which is never stored. `reuse` with a saved sign-in mints the same kind of key. Adding a URL that is already stored replaces it and revokes a key this app minted for it. `login` answers 400 `cancelled` when the window is closed without signing in, 409 `busy` when a sign-in window for that Hub is already open, and 504 `timeout` when the window stayed open too long.",
  request: { body: { content: { 'application/json': { schema: AddRemoteHubBody } } } },
  responses: {
    201: {
      description:
        'Stored. `replacedKeyRevoke` reports the revoke of a different key this app had minted for the same Hub (`skipped` when there was none); on `failed` the user should revoke it on the Hub.',
      content: {
        'application/json': {
          schema: z.object({
            hub: RemoteHubSchema,
            replacedKeyRevoke: RemoteRevokeSchema,
            sync: HubProjectSyncResultSchema.nullable().openapi({
              description:
                "What signing in brought into this app from the Hub's projects (see POST .../sync). Null when the sync failed or did not run; the sign-in still stands.",
            }),
          }),
        },
      },
    },
    400: localOnly,
    403: agentCaller,
    ...bridgeErrors,
  },
});

registerPath({
  method: 'post',
  path: '/api/local/remote-hubs/{hubId}/verify',
  tags: ['Local'],
  summary: 'Re-check a remote Hub key and update its status',
  request: { params: HubIdParams },
  responses: {
    200: {
      description: 'The Hub with its new status (`ok`, `signed_out` or `unreachable`).',
      content: { 'application/json': { schema: z.object({ hub: RemoteHubSchema }) } },
    },
    400: localOnly,
    403: agentCaller,
    ...bridgeErrors,
  },
});

registerPath({
  method: 'post',
  path: '/api/local/remote-hubs/{hubId}/sync',
  tags: ['Local'],
  summary: "Bring a remote Hub's projects into this desktop app",
  description:
    'Every project the signed-in person can see on the Hub becomes a project of this app whose data is served from the Hub, with no folder until one is linked in project settings. Renames on the Hub carry over unless the local name was changed. A project no longer visible on the Hub is removed when it has no folder and no work in flight here; projects with a folder stay. Also runs after a sign-in, after a successful re-verify, and every 10 minutes.',
  request: { params: HubIdParams },
  responses: {
    200: {
      description:
        'Local project ids added, renamed and removed, and Hub project ids that could not be read this round.',
      content: {
        'application/json': {
          schema: HubProjectSyncResultSchema,
        },
      },
    },
    400: localOnly,
    403: agentCaller,
    ...bridgeErrors,
  },
});

registerPath({
  method: 'get',
  path: '/api/local/remote-hubs/{hubId}/projects',
  tags: ['Local'],
  summary: 'List the caller projects on a remote Hub, using the stored key',
  description:
    'Calls `/api/projects` on the Hub with the stored personal key. When the Hub rejects the key, the Hub is marked signed out and this answers 422 `signed_out`. A Hub answer that is not a project list answers 502 `unreachable`.',
  request: { params: HubIdParams },
  responses: {
    200: {
      description: 'Projects visible to the key owner.',
      content: {
        'application/json': {
          schema: z.object({
            projects: z.array(
              z.object({
                id: z.string(),
                name: z.string(),
                agentIds: z.array(z.string()).describe('Ids of the project agents on the Hub.'),
              }),
            ),
          }),
        },
      },
    },
    400: localOnly,
    403: agentCaller,
    ...bridgeErrors,
  },
});

registerPath({
  method: 'delete',
  path: '/api/local/remote-hubs/{hubId}',
  tags: ['Local'],
  summary: 'Remove a remote Hub and its stored key',
  description:
    'When this app minted the key, it also tries to revoke it on the Hub; `remoteRevoke` reports the outcome. The local copy is removed either way.',
  request: { params: HubIdParams },
  responses: {
    200: {
      description: 'Removed.',
      content: {
        'application/json': {
          schema: z.object({
            ok: z.literal(true),
            remoteRevoke: RemoteRevokeSchema,
          }),
        },
      },
    },
    400: localOnly,
    403: agentCaller,
    ...bridgeErrors,
  },
});

registerPath({
  method: 'put',
  path: '/api/local/remote-hubs/{hubId}/runner',
  tags: ['Local'],
  summary:
    'Allow or stop local sessions and automated turns from a remote Hub on this machine, and set its epic worker limit',
  description:
    "Local sessions are off by default. When on, the desktop app keeps a connection to the Hub so the Hub can run desktop-run sessions in folders linked to its projects, with this machine's own environment and CLI login. `automatedTurns` (on by default) lets automation the user started on that Hub run turns here; turning it off takes effect at once without reconnecting. `workerSessionCap` sets how many epic worker sessions the Hub runs here at once; the Hub uses it for the next card it dispatches. `reviewerEngine` sets the engine reviews from that Hub run with here.",
  request: {
    params: HubIdParams,
    body: { content: { 'application/json': { schema: SetRemoteHubRunnerBody } } },
  },
  responses: {
    200: {
      description: 'The Hub with its updated `runner` status.',
      content: { 'application/json': { schema: z.object({ hub: RemoteHubSchema }) } },
    },
    400: localOnly,
    403: agentCaller,
    ...bridgeErrors,
  },
});

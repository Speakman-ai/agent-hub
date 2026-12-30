/**
 * Zod schemas + OpenAPI registrations for the guided QA setup session
 * (`server/routes/qa-setup-wizard.ts`).
 */
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import { UNATTENDED_START_CONFLICT, UnattendedSetupBody } from './setup-records.openapi.js';
import { FINALIZE_QA_MODES } from '../../shared/utils/finalizeQa.js';
import { QA_READINESS_LEVELS } from '../../shared/utils/qaReadiness.js';
import { QA_ENV_LIMITS } from '../qa-environments.js';

const BASE = '/api/projects/{projectId}/qa-setup';
const TAGS = ['QA'];

const text = (max: number) => z.string().trim().min(1).max(max);

const AccountInput = z
  .object({
    label: text(QA_ENV_LIMITS.label).openapi({
      description: 'The role, such as `Admin`. An account with the same label is updated.',
    }),
    username: text(QA_ENV_LIMITS.username),
    notes: z.string().trim().max(QA_ENV_LIMITS.accountNotes).optional(),
    passwordSecret: z
      .string()
      .regex(/^QA_[A-Z0-9_]{1,60}$/, 'must look like QA_ADMIN_PASSWORD')
      .optional()
      .openapi({
        description:
          'Project secret that holds the password, for the seed to read from its environment. Its value is kept when it has one, and generated otherwise. Also added to the dev server’s `secretKeys`.',
      }),
    password: z.string().min(1).max(QA_ENV_LIMITS.password).optional().openapi({
      description: 'A fixed development password the repository already contains.',
    }),
    passwordFrom: z
      .object({ requestId: z.string().min(1), field: z.string().min(1) })
      .strict()
      .optional()
      .openapi({
        description:
          'Take it from what a person entered in an `agenthub:credential-request` card of the calling session.',
      }),
  })
  .strict()
  .refine((a) => a.passwordSecret || a.password || a.passwordFrom, {
    message: 'needs passwordSecret, password or passwordFrom',
  })
  .refine((a) => !(a.password && a.passwordFrom), {
    message: 'takes password or passwordFrom, not both',
  });

export const SaveQaSetupAccountsRequestSchema = z
  .object({ accounts: z.array(AccountInput).min(1).max(10) })
  .strict();

export const SetQaSetupLinkRequestSchema = z.object({ hidden: z.boolean() }).strict();

const sessionId = z.string().min(1).optional().openapi({
  description: 'The setup session. Defaults to the session that calls.',
});
export const CompleteQaSetupRequestSchema = z.union([
  z
    .object({
      sessionId,
      turnOn: z.boolean().openapi({
        description: 'Whether the person agreed to turn QA on in advisory mode.',
      }),
    })
    .strict(),
  z
    .object({
      sessionId,
      notApplicable: text(500).openapi({
        description: 'Why QA does not apply, in a sentence for a person.',
      }),
    })
    .strict(),
]);

const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const err = (description: string) => ({
  description,
  content: json(z.object({ error: z.string(), code: z.string().optional() })),
});
const params = z.object({ projectId: z.string() });

const State = registerComponent(
  'QaSetupState',
  z
    .object({
      notApplicable: z.object({ reason: z.string(), at: z.number().int() }).nullable(),
      turnOn: z
        .object({
          status: z.enum(['waiting_for_merge', 'checking', 'failed']),
          sessionId: z.string(),
          sessionName: z.string().nullable(),
          agentId: z.string().nullable(),
          message: z.string().nullable(),
          updatedAt: z.number().int(),
        })
        .nullable()
        .openapi({
          description:
            'QA is to be turned on once the setup session’s work is on the default branch, or could not be. Null once it is on.',
        }),
    })
    .openapi({ description: 'What guided QA setup recorded for a project.' }),
);

const Link = registerComponent(
  'QaSetupLink',
  z
    .object({
      mayStart: z.boolean().openapi({ description: 'The caller is an Admin.' }),
      hidden: z.boolean().openapi({ description: 'Hidden for everyone in the project.' }),
      offered: z.boolean().openapi({
        description:
          'Show "Set up QA" where a Finalize run skipped QA: the caller may start it, it is not hidden, QA is on and applies, and its setup still misses something.',
      }),
    })
    .openapi({ description: 'The offer to set up QA in session timelines.' }),
);

const Command = z.object({ command: z.string(), cwd: z.string(), where: z.string() });
const Draft = registerComponent(
  'QaSetupDraft',
  z
    .object({
      cwd: z.string(),
      empty: z.boolean(),
      webInterface: z.object({ found: z.boolean().nullable(), signals: z.array(z.string()) }),
      databases: z.array(z.object({ engine: z.string(), where: z.string() })),
      migrations: z.array(Command),
      seedCommands: z.array(Command),
      dataSources: z.array(
        z.object({ kind: z.enum(['seed', 'factory', 'fixture']), path: z.string() }),
      ),
      dumps: z.array(z.string()),
      featureMap: z.boolean(),
      truncated: z.boolean(),
      environment: z
        .record(z.string(), z.unknown())
        .openapi({ description: 'As from `GET /finalize/qa-setup`.' }),
      preview: z.record(z.string(), z.unknown()).nullable(),
      devServer: z.record(z.string(), z.unknown()).nullable(),
      devServerScan: z.record(z.string(), z.unknown()).nullable().openapi({
        description: 'The dev server wizard’s draft, when there is nothing to boot yet.',
      }),
      accounts: z.array(
        z.object({ label: z.string(), username: z.string(), hasPassword: z.boolean() }),
      ),
      readiness: z.object({
        level: z.enum(QA_READINESS_LEVELS).nullable(),
        outOfDate: z.boolean(),
        canTurnOn: z.boolean(),
        gap: z.record(z.string(), z.unknown()).nullable(),
      }),
      qaMode: z.enum(FINALIZE_QA_MODES),
    })
    .openapi({ description: 'What the setup session starts from.' }),
);

registerPath({
  method: 'get',
  path: BASE,
  tags: TAGS,
  summary: 'Read what guided QA setup recorded for a project',
  request: { params },
  responses: {
    200: { description: 'The state.', content: json(State) },
    404: err('Project not found.'),
  },
});

registerPath({
  method: 'delete',
  path: BASE,
  tags: TAGS,
  summary: 'Forget what guided QA setup recorded',
  description: 'Undoes "QA does not apply", or cancels a turn-on that waits for a merge. Admin.',
  request: { params },
  responses: {
    200: { description: 'The state, now empty.', content: json(State) },
    403: err('Not an Admin.'),
    404: err('Project not found.'),
  },
});

const Offer = z.object({
  offer: z.enum(['ready', 'after_merge']).nullable().openapi({
    description:
      '`after_merge`: the app was seen running in a session, and setup can start once it is merged.',
  }),
});

registerPath({
  method: 'get',
  path: `${BASE}/offer`,
  tags: TAGS,
  summary: 'Read whether to offer QA setup for a newly added project',
  description:
    'Null for people who may not start it, for projects without a web interface, and for projects that were not just added. An app without code is offered it once its dev-server preview first became ready. Scans the repository on the first call.',
  request: { params },
  responses: {
    200: { description: 'The offer.', content: json(Offer) },
    404: err('Project not found.'),
  },
});

registerPath({
  method: 'delete',
  path: `${BASE}/offer`,
  tags: TAGS,
  summary: 'Dismiss the offer of QA setup for good',
  description: 'Setup can still be started from settings. Admin.',
  request: { params },
  responses: {
    200: { description: 'Dismissed.', content: json(Offer) },
    403: err('Not an Admin.'),
    404: err('Project not found.'),
  },
});

registerPath({
  method: 'get',
  path: `${BASE}/link`,
  tags: TAGS,
  summary: 'Read whether to offer guided QA setup in session timelines',
  request: { params },
  responses: {
    200: { description: 'For the caller.', content: json(Link) },
    404: err('Project not found.'),
  },
});

registerPath({
  method: 'put',
  path: `${BASE}/link`,
  tags: TAGS,
  summary: 'Hide or show the offer of guided QA setup in session timelines',
  description: 'For everyone in the project. Admin.',
  request: { params, body: { content: json(SetQaSetupLinkRequestSchema), required: true } },
  responses: {
    200: { description: 'The new state.', content: json(Link) },
    400: err('Invalid body.'),
    403: err('Not an Admin.'),
    404: err('Project not found.'),
  },
});

registerPath({
  method: 'get',
  path: `${BASE}/draft`,
  tags: TAGS,
  summary: 'Read what a QA setup session would start from',
  description: 'Scans the repository and the saved settings. Admin.',
  request: { params },
  responses: {
    200: { description: 'The draft.', content: json(z.object({ draft: Draft })) },
    400: err('The project has no repository folder.'),
    403: err('Not an Admin.'),
    404: err('Project not found.'),
  },
});

registerPath({
  method: 'post',
  path: `${BASE}/wizard`,
  tags: TAGS,
  summary: 'Start the guided QA setup session',
  description:
    'Opens a worktree session with the `qa-setup` skill and the draft in its first message. Admin.',
  request: { params, body: { content: json(UnattendedSetupBody), required: false } },
  responses: {
    201: {
      description: 'Started.',
      content: json(
        z.object({
          sessionId: z.string(),
          agentId: z.string(),
          draft: Draft,
          session: z.unknown().openapi({ description: 'The new `sessions` row.' }),
        }),
      ),
    },
    400: err('The project has no repository folder, or no agent that can change code.'),
    403: err('Not an Admin.'),
    404: err('Project not found.'),
    409: err(
      `QA is recorded as not applying (\`qa_not_applicable\`). Undo that first. ${UNATTENDED_START_CONFLICT}`,
    ),
  },
});

registerPath({
  method: 'post',
  path: `${BASE}/accounts`,
  tags: TAGS,
  summary: 'Save test accounts for the QA environment',
  description:
    'Adds or updates logins of the project’s Finalize QA environment. The answer never holds a password. Admin; adding a secret to the dev server follows the rules of its commands.',
  request: { params, body: { content: json(SaveQaSetupAccountsRequestSchema), required: true } },
  responses: {
    200: {
      description: 'Saved.',
      content: json(
        z.object({
          accounts: z.array(
            z.object({
              id: z.string(),
              label: z.string(),
              username: z.string(),
              hasPassword: z.boolean(),
            }),
          ),
          secretNames: z.array(z.string()).openapi({
            description:
              'Secrets that hold the passwords. A `preview:` stack also has to list them under `secrets`.',
          }),
          devServerSecretKeys: z.array(z.string()),
        }),
      ),
    },
    400: err('Invalid body.'),
    403: err('Not an Admin, or an agent that may not change the dev server.'),
    404: err('Project not found.'),
    409: err('The credential request has no such value.'),
  },
});

registerPath({
  method: 'post',
  path: `${BASE}/complete`,
  tags: TAGS,
  summary: 'End the guided QA setup session',
  description:
    'Refused until the readiness check passed at the session’s commit, unless QA does not apply. With `turnOn`, QA is turned on once that commit is on the default branch: at once when it is, else after the merge. Admin; the caller must own the session.',
  request: { params, body: { content: json(CompleteQaSetupRequestSchema), required: true } },
  responses: {
    200: {
      description: 'Ended. `message` is for the person.',
      content: json(
        z.object({
          outcome: z.enum([
            'on',
            'waiting_for_merge',
            'checking',
            'failed',
            'off',
            'not_applicable',
          ]),
          message: z.string(),
        }),
      ),
    },
    400: err('Invalid body.'),
    403: err('Not an Admin.'),
    404: err('Project or session not found.'),
    409: err('The readiness check has not passed at this commit (`qa_not_ready`).'),
  },
});

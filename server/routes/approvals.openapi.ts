/**
 * Zod schemas + OpenAPI registrations for agent approvals
 * (`server/routes/approvals.ts`).
 */

import { z, registerPath, registerComponent } from '../openapi/registry.js';

const ErrorResponse = registerComponent(
  'ApprovalErrorResponse',
  z.object({ error: z.string() }).openapi({ description: 'Error envelope.' }),
);

export const ApprovalStatusSchema = z.enum(['pending', 'allowed', 'denied', 'cancelled']);
export const ApprovalResolutionSchema = z.enum([
  'allow_once',
  'always_allow',
  'auto_allowed',
  'allow_session',
  'session_allowed',
  'deny',
  'timeout',
  'aborted',
]);
export const ApprovalDecisionSchema = z.enum([
  'allow_once',
  'always_allow',
  'allow_session',
  'deny',
]);

export const ApprovalSchema = registerComponent(
  'Approval',
  z
    .object({
      id: z.string(),
      sessionId: z.string(),
      agentId: z.string(),
      projectId: z.string().nullable(),
      action: z
        .string()
        .openapi({ description: 'Normalized verb, e.g. `send`, `delete`, `purchase`.' }),
      target: z.string().openapi({ description: 'What the action affects (URL, recipient, ...).' }),
      domain: z
        .string()
        .nullable()
        .openapi({ description: 'Site the request is about; null for free-text targets.' }),
      details: z.string(),
      commandTool: z.string().nullable().openapi({
        description:
          'Claude tool name (`Bash`, `Edit`, ...) when the request came from a project with Ask before commands on; null otherwise.',
      }),
      alwaysAskKind: z.string().nullable().openapi({
        description:
          'Kind of action the project always asks a person about (`production_deploy`, `purchase`, ...); null for any other request. Such a request cannot be remembered, and `agentId` and `sessionId` are empty when no session raised it.',
      }),
      status: ApprovalStatusSchema,
      resolution: ApprovalResolutionSchema.nullable(),
      ruleId: z
        .string()
        .nullable()
        .openapi({ description: 'Rule saved by, or that auto-allowed, this request.' }),
      canRemember: z.boolean().openapi({
        description:
          'The remembering answer (`always_allow`) is offered: it saves a rule (the request has an owner, a project, and a domain or a rememberable command key), or grants this session (`rememberScope: session`).',
      }),
      rememberScope: z.enum(['rule', 'session']).nullable().openapi({
        description:
          '`rule`: `always_allow` saves a rule. `session`: `always_allow` is "Allow for this session" (the `use_chrome` request raised by the first chrome op of a session) and saves no rule. Null when it cannot be remembered.',
      }),
      sessionGrant: z
        .object({ action: z.string(), domain: z.string().nullable() })
        .nullable()
        .openapi({
          description:
            'What an `allow_session` answer would allow for the rest of the session: every request for `action`, or only on `domain` when set. Null when the request is not pending or cannot be allowed for the session (commands, Chrome access, a host gate with no site).',
        }),
      requestedAt: z.number().int().openapi({ description: 'Epoch ms.' }),
      expiresAt: z
        .number()
        .int()
        .openapi({ description: 'Epoch ms; unanswered requests are denied then.' }),
      resolvedAt: z.number().int().nullable(),
    })
    .openapi({ description: 'An agent request to perform an irreversible action.' }),
);

export const ApprovalRuleSchema = registerComponent(
  'ApprovalRule',
  z.object({
    id: z.string(),
    profileId: z.string().openapi({ description: 'Browser profile the rule is scoped to.' }),
    userId: z.string(),
    domain: z.string(),
    action: z.string(),
    effect: z.enum(['allow', 'require']).openapi({
      description: '`require` always asks, even when an `allow` rule matches.',
    }),
    sourceRequestId: z.string().nullable(),
    createdAt: z.string(),
  }),
);

export const CommandApprovalRuleSchema = registerComponent(
  'CommandApprovalRule',
  z.object({
    id: z.string(),
    userId: z.string(),
    projectId: z.string(),
    projectName: z.string().openapi({
      description: 'Display name of the project, or its id when the project no longer exists.',
    }),
    tool: z.string().openapi({ description: 'Claude tool name, e.g. `Bash` or `Edit`.' }),
    ruleKey: z.string().openapi({
      description:
        'What the rule allows for that tool: a command prefix for Bash, a file path for edits, a host for WebFetch, `*` for other tools.',
    }),
    sourceRequestId: z.string().nullable(),
    createdAt: z.string(),
  }),
);

const ApprovalIdParams = z.object({ approvalId: z.string() });
const RuleIdParams = z.object({ ruleId: z.string() });

const unauthenticated = {
  description: 'Not authenticated.',
  content: { 'application/json': { schema: ErrorResponse } },
};
const agentCaller = {
  description:
    "Called with agent credentials (global API key, any agent key: spawn, spawn-recovery or autopilot, any key on the desktop app's local server, or X-Agent-Hub-Session-Id). Only people answer approvals.",
  content: { 'application/json': { schema: ErrorResponse } },
};
const notFound = {
  description: 'No approval with this id is visible to the caller.',
  content: { 'application/json': { schema: ErrorResponse } },
};

registerPath({
  method: 'get',
  path: '/api/me/approvals',
  tags: ['Approvals'],
  summary: 'List approvals raised by the caller sessions',
  description:
    "Readable by a session's agent (spawn key or `X-Agent-Hub-Session-Id`): it lists that session owner's approvals. Answering stays human-only.",
  request: {
    query: z.object({
      status: ApprovalStatusSchema.optional(),
      sessionId: z.string().optional(),
    }),
  },
  responses: {
    200: {
      description: 'Newest first, up to 100.',
      content: {
        'application/json': {
          schema: z.object({
            approvals: z.array(
              ApprovalSchema.extend({
                sessionName: z.string().nullable(),
                projectName: z.string().nullable(),
              }),
            ),
          }),
        },
      },
    },
    400: {
      description: 'Unknown status filter.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
    401: unauthenticated,
    403: {
      description:
        'Agent credentials without a session the caller owns (only the global API key may name any session).',
      content: { 'application/json': { schema: ErrorResponse } },
    },
  },
});

registerPath({
  method: 'get',
  path: '/api/me/approvals/{approvalId}',
  tags: ['Approvals'],
  summary: 'Read one approval',
  request: { params: ApprovalIdParams },
  responses: {
    200: {
      description: 'The approval.',
      content: { 'application/json': { schema: ApprovalSchema } },
    },
    401: unauthenticated,
    403: agentCaller,
    404: notFound,
  },
});

registerPath({
  method: 'post',
  path: '/api/me/approvals/{approvalId}/answer',
  tags: ['Approvals'],
  summary: 'Answer a pending approval',
  description:
    'Resumes the agent turn waiting on it. `always_allow` also saves a rule for (browser profile, domain, action), or for (project, tool, command key) on an Ask before commands request, so later matching requests are approved without asking. Requests with neither cannot be remembered. On a `use_chrome` request (`rememberScope: session`) it means Allow for this session: later chrome ops of that session run without asking, and no rule is saved. `allow_session` (offered when `sessionGrant` is set) allows this request and later ones in the same session that `sessionGrant` covers, until the session is archived or deleted or the Hub restarts; a require rule still asks. A request with `alwaysAskKind` is never remembered, and takes an answer only from a signed-in person, not from a personal API key.',
  request: {
    params: ApprovalIdParams,
    body: {
      content: { 'application/json': { schema: z.object({ decision: ApprovalDecisionSchema }) } },
    },
  },
  responses: {
    200: {
      description: 'Answered.',
      content: {
        'application/json': {
          schema: z.object({ approval: ApprovalSchema, ruleId: z.string().nullable() }),
        },
      },
    },
    400: {
      description: 'Invalid decision, or `allow_session` on a request that cannot offer it.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
    401: unauthenticated,
    403: agentCaller,
    404: notFound,
    409: {
      description:
        'Already answered, expired (denied), or its turn is gone (stopped or the Hub restarted).',
      content: {
        'application/json': {
          schema: z.object({ error: z.string(), approval: ApprovalSchema.optional() }),
        },
      },
    },
  },
});

registerPath({
  method: 'get',
  path: '/api/me/approval-rules',
  tags: ['Approvals'],
  summary: 'List the caller remembered approval rules',
  responses: {
    200: {
      description:
        'Browser rules ordered by domain then action, and Always allow rules for Ask before commands ordered by project, tool and key.',
      content: {
        'application/json': {
          schema: z.object({
            rules: z.array(ApprovalRuleSchema),
            commandRules: z.array(CommandApprovalRuleSchema),
          }),
        },
      },
    },
    401: unauthenticated,
    403: agentCaller,
  },
});

registerPath({
  method: 'post',
  path: '/api/me/approval-rules',
  tags: ['Approvals'],
  summary: 'Save an approval rule on one of the caller browser profiles',
  description:
    'A `require` rule makes the matching action ask every time, beating any always-allow rule and an `allow` domain policy. It also covers subdomains, and `action: "*"` matches every action. `allow` rules match the exact host and action. Idempotent: saving an existing rule returns it.',
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({
            profileId: z.string(),
            domain: z.string().openapi({ description: 'Hostname or URL; reduced to the host.' }),
            action: z.string().openapi({
              description: 'Verb such as `click`, `type`, `send`, or `*` (require only).',
            }),
            effect: z
              .enum(['allow', 'require'])
              .optional()
              .openapi({ description: 'Default `require`.' }),
          }),
        },
      },
    },
  },
  responses: {
    201: {
      description: 'The saved rule.',
      content: { 'application/json': { schema: z.object({ rule: ApprovalRuleSchema }) } },
    },
    400: {
      description: 'Bad effect, domain or action.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
    401: unauthenticated,
    403: agentCaller,
    404: {
      description: 'No browser profile with this id belongs to the caller.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
  },
});

registerPath({
  method: 'delete',
  path: '/api/me/approval-rules/{ruleId}',
  tags: ['Approvals'],
  summary: 'Delete one of the caller approval rules',
  request: { params: RuleIdParams },
  responses: {
    200: {
      description: 'Deleted.',
      content: { 'application/json': { schema: z.object({ ok: z.literal(true) }) } },
    },
    401: unauthenticated,
    403: agentCaller,
    404: {
      description: 'No rule with this id belongs to the caller.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
  },
});

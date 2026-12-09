/**
 * Zod schemas + OpenAPI registrations for the caller's personal rules
 * (`server/routes/user-rules.ts`).
 */

import { z, registerPath, registerComponent } from '../openapi/registry.js';

const ErrorResponse = registerComponent(
  'PersonalRuleErrorResponse',
  z.object({ error: z.string() }).openapi({ description: 'Error envelope.' }),
);

const Globs = z.union([z.string(), z.array(z.string())]).openapi({
  description:
    'Path globs: a list, or one string of comma-separated globs as Cursor writes them (commas inside `{}` do not split).',
});

export const PersonalRuleSchema = registerComponent(
  'PersonalRule',
  z
    .object({
      id: z.string(),
      projectId: z
        .string()
        .nullable()
        .openapi({ description: 'Project the rule applies to; null means all of my projects.' }),
      name: z.string().openapi({
        description: 'Unique per (user, project). Prompts list it as `personal:<name>`.',
      }),
      description: z.string().nullable(),
      globs: z.array(z.string()),
      alwaysApply: z.boolean(),
      mode: z.enum(['always', 'auto', 'agent', 'manual']).openapi({
        description: 'Derived like committed rules: always, globs, description, else manual.',
      }),
      body: z.string(),
      enabled: z.boolean(),
      createdAt: z.string(),
      updatedAt: z.string(),
    })
    .openapi({
      description:
        "One of the caller's personal rules. Stored in the Hub, never committed, applied only to sessions the caller owns.",
    }),
);

export const PersonalRuleCreateSchema = z.object({
  projectId: z.string().min(1).nullable().optional().openapi({
    description: 'Omit or null for a rule that applies to all of my projects.',
  }),
  name: z.string(),
  description: z.string().nullable().optional(),
  globs: Globs.optional(),
  alwaysApply: z.boolean().optional(),
  body: z.string().openapi({ description: 'Rule text, at most 32 KB (UTF-8 bytes).' }),
  enabled: z.boolean().optional(),
});

export const PersonalRuleUpdateSchema = z
  .object({
    name: z.string().optional(),
    description: z.string().nullable().optional(),
    globs: Globs.optional(),
    alwaysApply: z.boolean().optional(),
    body: z.string().optional(),
    enabled: z.boolean().optional(),
  })
  .openapi({ description: 'Fields to change. A rule cannot move to another project.' });

const ListQuery = z.object({
  projectId: z.string().optional().openapi({
    description:
      "That project's rules plus the all-project rules. Omit to list every rule of the caller.",
  }),
});

const IdParams = z.object({ id: z.string() });
const IdQuery = z.object({
  projectId: z.string().optional().openapi({
    description:
      "Project whose rule list the rule was read from: the rule must be that project's or an all-project rule. The desktop app uses it to send the call for a linked project to its Hub.",
  }),
});

const CreateQuery = z.object({
  projectId: z.string().optional().openapi({
    description:
      'Project whose settings the rule is created from, used only for routing when the body has no `projectId`: in the desktop app, a project linked to a Hub sends the call to that Hub.',
  }),
});

const ruleResponse = (description: string) => ({
  description,
  content: { 'application/json': { schema: PersonalRuleSchema } },
});
const err = (description: string) => ({
  description,
  content: { 'application/json': { schema: ErrorResponse } },
});
const unauthenticated = err('Not authenticated.');
const notFound = err('No rule with this id belongs to the caller.');
const invalid = err('Invalid name, globs, description, or a body over 32 KB.');
const conflict = err('The caller already has a rule with this name in this scope.');

registerPath({
  method: 'get',
  path: '/api/me/rules',
  tags: ['Personal Rules'],
  summary: "List the caller's personal rules",
  description:
    'Always scoped to the caller. Project rules come before all-project rules, each sorted by name. In the desktop app, a `projectId` naming a project linked to a Hub is answered by that Hub.',
  request: { query: ListQuery },
  responses: {
    200: {
      description: 'Rules.',
      content: {
        'application/json': {
          schema: registerComponent(
            'PersonalRulesResponse',
            z.object({ rules: z.array(PersonalRuleSchema) }),
          ),
        },
      },
    },
    401: unauthenticated,
  },
});

registerPath({
  method: 'post',
  path: '/api/me/rules',
  tags: ['Personal Rules'],
  summary: 'Create a personal rule',
  description:
    'In the desktop app, a rule for a project linked to a Hub, or an all-project rule created with `?projectId` naming one, is created on that Hub; other all-project rules stay local.',
  request: {
    query: CreateQuery,
    body: { content: { 'application/json': { schema: PersonalRuleCreateSchema } } },
  },
  responses: {
    201: ruleResponse('Created rule.'),
    400: err('Invalid input or unknown project.'),
    401: unauthenticated,
    409: conflict,
  },
});

registerPath({
  method: 'put',
  path: '/api/me/rules/{id}',
  tags: ['Personal Rules'],
  summary: 'Update one of the caller personal rules',
  request: {
    params: IdParams,
    query: IdQuery,
    body: { content: { 'application/json': { schema: PersonalRuleUpdateSchema } } },
  },
  responses: {
    200: ruleResponse('Updated rule.'),
    400: invalid,
    401: unauthenticated,
    404: notFound,
    409: conflict,
  },
});

registerPath({
  method: 'delete',
  path: '/api/me/rules/{id}',
  tags: ['Personal Rules'],
  summary: 'Delete one of the caller personal rules',
  request: { params: IdParams, query: IdQuery },
  responses: {
    204: { description: 'Deleted.' },
    401: unauthenticated,
    404: notFound,
  },
});

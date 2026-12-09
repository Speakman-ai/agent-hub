/**
 * Zod schemas + OpenAPI registrations for the project rules routes
 * (`server/routes/project-rules.ts`).
 */
import { z, registerPath, registerComponent } from '../openapi/registry.js';

const jsonContent = <T extends z.ZodTypeAny>(schema: T) => ({
  'application/json': { schema },
});

const ErrorResponse = registerComponent(
  'ProjectRulesErrorResponse',
  z
    .object({ error: z.string(), message: z.string().optional() })
    .openapi({ description: 'Error envelope for project rules routes.' }),
);

const errorResponse = (description: string) => ({
  description,
  content: jsonContent(ErrorResponse),
});

const RuleSummary = registerComponent(
  'ProjectRuleSummary',
  z
    .object({
      name: z.string().openapi({
        description:
          'Unique name. `.agent-hub/rules` rules use their path without extension (`style/react`); `.cursor/rules` and `.claude/rules` get a `cursor:` or `claude:` prefix; root files are `CLAUDE.md` and `AGENTS.md`.',
      }),
      source: z.enum(['agent-hub', 'cursor', 'claude', 'claude-md', 'agents-md']),
      path: z.string().openapi({ description: 'Repo-relative path.' }),
      description: z.string().nullable(),
      globs: z
        .array(z.string())
        .openapi({ description: '`globs`, or Claude `paths`. Brace sets are kept unexpanded.' }),
      alwaysApply: z.boolean(),
      mode: z.enum(['always', 'auto', 'agent', 'manual']).openapi({
        description:
          '`always` when alwaysApply, else `auto` with globs, else `agent` with a description, else `manual`. A rule with a parse error is always `manual`.',
      }),
      bytes: z.number().int().openapi({ description: 'UTF-8 byte length of the body.' }),
      parseError: z
        .string()
        .nullable()
        .openapi({ description: 'Why the frontmatter failed to parse.' }),
    })
    .openapi({ description: 'One committed rule, without its body.' }),
);

const Rule = registerComponent(
  'ProjectRule',
  RuleSummary.extend({
    body: z.string().openapi({ description: 'Rule text without frontmatter.' }),
  }).openapi({ description: 'One committed rule with its body.' }),
);

const LoadError = registerComponent(
  'ProjectRuleLoadError',
  z.object({ path: z.string(), message: z.string() }).openapi({
    description:
      'A file that was skipped: symlink outside the checkout, over 256 KB, unreadable, or a duplicate name.',
  }),
);

const params = z.object({ projectId: z.string() });
const query = z.object({
  sessionId: z
    .string()
    .optional()
    .openapi({ description: "Read this session's worktree instead of the project checkout." }),
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/rules',
  tags: ['Projects'],
  summary: "List the project's committed rules",
  description:
    'Reads `.agent-hub/rules/**/*.md`, `.cursor/rules/**/*.mdc`, `.claude/rules/**/*.md`, and repo-root `CLAUDE.md` and `AGENTS.md`. Bodies are omitted; fetch one rule for its body.',
  request: { params, query },
  responses: {
    200: {
      description: 'Rules and load errors.',
      content: jsonContent(
        registerComponent(
          'ProjectRulesResponse',
          z.object({
            project_id: z.string(),
            session_id: z.string().nullable(),
            rules: z.array(RuleSummary),
            errors: z.array(LoadError),
          }),
        ),
      ),
    },
    400: errorResponse('Malformed sessionId.'),
    404: errorResponse('Project not found, or the session is not readable or not in this project.'),
    409: errorResponse('No checkout or worktree to read.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/rules/{name}',
  tags: ['Projects'],
  summary: 'Get one committed rule with its body',
  description: 'The name may contain `/`, sent raw or percent-encoded.',
  request: { params: params.extend({ name: z.string() }), query },
  responses: {
    200: {
      description: 'The rule.',
      content: jsonContent(
        z.object({ project_id: z.string(), session_id: z.string().nullable(), rule: Rule }),
      ),
    },
    400: errorResponse('Malformed sessionId.'),
    404: errorResponse('Project, session or rule not found.'),
    409: errorResponse('No checkout or worktree to read.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/rule-match',
  tags: ['Projects'],
  summary: 'Rules that would attach to a file',
  description:
    "Committed rules and the caller's enabled personal rules that attach when `path` is in play: every `always` rule, and each `auto` rule with a glob matching the path (a glob without `/` matches the file name in any directory). Rules an engine loads natively are not filtered out.",
  request: {
    params,
    query: query.extend({
      path: z
        .string()
        .openapi({ description: 'Repo-relative file path, e.g. `client/src/App.tsx`.' }),
    }),
  },
  responses: {
    200: {
      description: 'Matching rules, committed first.',
      content: jsonContent(
        registerComponent(
          'RuleMatchResponse',
          z.object({
            project_id: z.string(),
            session_id: z.string().nullable(),
            path: z.string().openapi({ description: 'The tested path, normalized.' }),
            rules: z.array(
              z.object({
                name: z.string(),
                source: z.enum([
                  'agent-hub',
                  'cursor',
                  'claude',
                  'claude-md',
                  'agents-md',
                  'personal',
                ]),
                path: z
                  .string()
                  .openapi({ description: "Repo-relative file; '' for a personal rule." }),
                mode: z.enum(['always', 'auto', 'agent', 'manual']),
                reason: z.enum(['always', 'glob']),
                glob: z.string().nullable().openapi({ description: 'The glob that matched.' }),
                bytes: z.number().int(),
              }),
            ),
          }),
        ),
      ),
    },
    400: errorResponse('Missing path or malformed sessionId.'),
    404: errorResponse('Project not found, or the session is not readable or not in this project.'),
    409: errorResponse('No checkout or worktree to read.'),
  },
});

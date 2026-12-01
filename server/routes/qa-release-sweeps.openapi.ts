/**
 * Zod schemas + OpenAPI registrations for release sweeps
 * (`server/routes/qa-release-sweeps.ts`).
 */
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import {
  QA_RELEASE_SWEEP_MAX_FEATURE_CAP,
  QA_RELEASE_SWEEP_MAX_TOKEN_BUDGET,
  QA_RELEASE_SWEEP_MIN_TOKEN_BUDGET,
  QA_RELEASE_SWEEP_STATUSES,
  QA_VERDICTS,
} from '../qa-schema.js';
import { RELEASE_SWEEP_SKIP_REASONS } from '../qa-release-sweep.js';

const TargetSchema = z.object({
  environment: z.string().trim().min(1, 'environment is required').max(100).openapi({
    description: 'Deploy environment name, as in .agent-hub/deploy.yaml.',
  }),
  enabled: z.boolean().openapi({
    description: 'Start a sweep after every successful deploy to this environment.',
  }),
  targetUrl: z.string().max(2000).openapi({
    description: 'http(s) URL of the deployed app the sweep walks. Required to enable.',
  }),
});

export const UpdateReleaseSweepSettingsRequestSchema = z.object({
  autoFix: z.boolean().optional().openapi({
    description:
      'Assign sweep finding cards to the dev agent so a fix session starts. Off by default. Fixes ship through Finalize; the sweep never merges.',
  }),
  featureCap: z.number().int().min(1).max(QA_RELEASE_SWEEP_MAX_FEATURE_CAP).optional().openapi({
    description: 'Most features one sweep checks; the rest are reported as skipped.',
  }),
  tokenBudget: z
    .number()
    .int()
    .min(QA_RELEASE_SWEEP_MIN_TOKEN_BUDGET)
    .max(QA_RELEASE_SWEEP_MAX_TOKEN_BUDGET)
    .optional()
    .openapi({ description: 'Tokens one sweep may spend before the server stops it.' }),
  targets: z.array(TargetSchema).max(50).optional().openapi({
    description: 'Per-environment opt-in and target URL. Upserts by environment.',
  }),
});

export const StartReleaseSweepRequestSchema = z.object({
  environment: z.string().trim().min(1, 'environment is required').max(100),
});

export const ListReleaseSweepsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).optional(),
});

const SettingsComponent = registerComponent(
  'QaReleaseSweepSettings',
  z
    .object({
      autoFix: z.boolean(),
      featureCap: z.number().int(),
      tokenBudget: z.number().int(),
      targets: z.array(TargetSchema),
      environments: z.array(z.string()).openapi({
        description: 'Deploy environments the project knows, for the settings picker.',
      }),
    })
    .openapi({ description: "A project's release sweep settings." }),
);

const SkipSchema = z.object({
  featureId: z.string(),
  name: z.string(),
  reason: z.enum(RELEASE_SWEEP_SKIP_REASONS),
  detail: z.string().optional(),
});

const SweepComponent = registerComponent(
  'QaReleaseSweep',
  z
    .object({
      id: z.string(),
      projectId: z.string(),
      environment: z.string(),
      deploymentId: z.string(),
      deploymentRef: z.string().nullable(),
      targetUrl: z.string(),
      status: z.enum(QA_RELEASE_SWEEP_STATUSES),
      planId: z.string().nullable(),
      runId: z.string().nullable(),
      sessionId: z.string().nullable().openapi({
        description: "The run session; screenshot ids are this session's artifacts.",
      }),
      featureTotal: z.number().int(),
      featureCap: z.number().int(),
      tokenBudget: z.number().int(),
      tokensUsed: z.number().int(),
      budgetExhausted: z.boolean(),
      error: z.string().nullable(),
      createdAt: z.string(),
      finishedAt: z.string().nullable(),
      counts: z.object({
        checked: z.number().int(),
        passed: z.number().int(),
        failed: z.number().int(),
        skipped: z.number().int(),
      }),
      features: z.array(
        z.object({
          featureId: z.string(),
          name: z.string(),
          caseId: z.string(),
          verdict: z.enum(QA_VERDICTS).nullable(),
          actual: z.string(),
          screenshotArtifactIds: z.array(z.string()),
          findingCardId: z.string().nullable(),
        }),
      ),
      skipped: z.array(SkipSchema),
    })
    .openapi({
      description:
        'One release sweep: the QA agent walking the feature map after a deploy, with per-feature verdicts and every feature it skipped.',
    }),
);

const ErrorResponse = z.object({ error: z.string(), code: z.string().optional() });
const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const err = (description: string) => ({ description, content: json(ErrorResponse) });
const ok = <T extends z.ZodTypeAny>(description: string, schema: T) => ({
  description,
  content: json(schema),
});

const TAGS = ['QA'];
const BASE = '/api/projects/{projectId}/qa/release-sweeps';
const projectParams = z.object({ projectId: z.string() });

registerPath({
  method: 'get',
  path: BASE,
  tags: TAGS,
  summary: "List the project's recent release sweeps, newest first",
  request: { params: projectParams, query: ListReleaseSweepsQuerySchema },
  responses: {
    200: ok('Recent sweeps.', z.object({ sweeps: z.array(SweepComponent) })),
    404: err('Project not found.'),
  },
});

registerPath({
  method: 'post',
  path: BASE,
  tags: TAGS,
  summary: 'Start a release sweep of an environment now',
  description:
    "Walks the feature map against the environment's target URL, labelled with its latest successful deploy. The environment must be opted in.",
  request: { params: projectParams, body: { content: json(StartReleaseSweepRequestSchema) } },
  responses: {
    201: ok(
      'The sweep (failed with an error when it could not run).',
      z.object({ sweep: SweepComponent }),
    ),
    400: err('Validation failed.'),
    403: err('Requires the Admin role.'),
    404: err('Project not found.'),
    409: err(
      'The environment is not opted in, has no target URL, or a sweep of it is already running.',
    ),
  },
});

registerPath({
  method: 'get',
  path: `${BASE}/settings`,
  tags: TAGS,
  summary: "Get the project's release sweep settings",
  request: { params: projectParams },
  responses: {
    200: ok('Settings.', z.object({ settings: SettingsComponent })),
    404: err('Project not found.'),
  },
});

registerPath({
  method: 'put',
  path: `${BASE}/settings`,
  tags: TAGS,
  summary: "Update the project's release sweep settings",
  request: {
    params: projectParams,
    body: { content: json(UpdateReleaseSweepSettingsRequestSchema) },
  },
  responses: {
    200: ok('Updated settings.', z.object({ settings: SettingsComponent })),
    400: err('Validation failed.'),
    403: err('Requires the Admin role.'),
    404: err('Project not found.'),
  },
});

registerPath({
  method: 'get',
  path: `${BASE}/{sweepId}`,
  tags: TAGS,
  summary: 'Get one release sweep',
  request: { params: projectParams.extend({ sweepId: z.string() }) },
  responses: {
    200: ok('The sweep.', z.object({ sweep: SweepComponent })),
    404: err('Project or sweep not found.'),
  },
});

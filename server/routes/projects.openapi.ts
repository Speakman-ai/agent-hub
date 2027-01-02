/**
 * Zod schemas + OpenAPI registrations for the projects route group.
 *
 * Most of `server/routes/projects.ts` is still on the legacy
 * hand-rolled-validation path (see the `allowed_unregistered: 14` entry
 * in `scripts/openapi-coverage-baseline.json`). This file registers the
 * routes that have been brought up to the schema-first contract — new
 * routes land here so they don't push the baseline upward.
 *
 * Add a `registerPath` block here whenever you add a new project route,
 * then re-run `npm run generate:openapi` to refresh
 * `docs/api/openapi.yaml`.
 */

import { z, registerPath, registerComponent } from '../openapi/registry.js';
import { SignalsPatchSchema } from '../signals/signal-settings.js';
import { ProjectAutonomySchema } from '../openapi/schemas/project-autonomy.js';
import { AutonomyCreateSchema, AutonomyPatchSchema } from '../project-autonomy.js';
import { CreateProjectBranchRequestSchema } from '../create-remote-branch.js';
import {
  ACCEPTANCE_CASES_MODES,
  ACCEPTANCE_CASE_APPROVALS,
} from '../../shared/utils/acceptanceCases.js';
import { FINALIZE_QA_LIMITS, FINALIZE_QA_MODES } from '../../shared/utils/finalizeQa.js';
import { ProjectIconSchema } from '../openapi/schemas/project-icon.js';

// Component schemas

export const ProjectOrderRequestSchema = z
  .object({
    projectIds: z.array(z.string().min(1, 'projectIds must contain non-empty strings')).openapi({
      description:
        'Permutation of the caller-visible project ids. Must cover the same set GET /api/projects returns for this user — no missing ids, no extras, no duplicates.',
    }),
  })
  .openapi({
    description: 'Body for PUT /api/projects/order — the new project order.',
  });

export const ProjectOrderResponseComponent = registerComponent(
  'ProjectOrderResponse',
  z
    .object({
      projectIds: z.array(z.string()).openapi({
        description:
          'Caller-visible project ids in their persisted order after the reorder commit.',
      }),
    })
    .openapi({
      description:
        'Confirmation of the new project order. Mirrors the visibility-filtered slice the caller would see from GET /api/projects.',
    }),
);

export const ProjectOrderErrorComponent = registerComponent(
  'ProjectOrderErrorResponse',
  z
    .object({
      error: z.string(),
    })
    .openapi({
      description:
        'Error envelope returned when the reorder payload is malformed or references projects the caller cannot see.',
    }),
);

const TestSelectionSettingsSchema = registerComponent(
  'TestSelectionSettings',
  z
    .object({
      mode: z.enum(['full', 'dynamic']).optional().openapi({
        description:
          '`full` (default) runs every ci.yaml job instance. `dynamic` runs only the instances a change needs and requires `ciOnPush.enabled`. Unknown values read as `full`.',
      }),
      alwaysRun: z
        .array(z.string().max(200))
        .max(100)
        .optional()
        .openapi({ description: 'Job ids that run on every selected run.' }),
      fullRunPaths: z.array(z.string().max(200)).max(100).optional().openapi({
        description:
          'Globs that force a full run when a changed file matches. Added to the built-in defaults (lockfiles, manifests, test-runner config, `.agent-hub/ci.yaml`, Dockerfiles, compose files, migrations).',
      }),
    })
    .openapi({ description: 'Finalize dynamic test selection setting.' }),
);

const finalizeQaLimitSchema = (key: keyof typeof FINALIZE_QA_LIMITS, description: string) => {
  const limit = FINALIZE_QA_LIMITS[key];
  return z
    .number()
    .int()
    .min(limit.min)
    .max(limit.max)
    .optional()
    .openapi({ description: `${description} Reads as ${limit.default} when unset.` });
};

const FinalizeQaSettingsSchema = registerComponent(
  'FinalizeQaSettings',
  z
    .object({
      mode: z.enum(FINALIZE_QA_MODES).optional().openapi({
        description:
          '`off` (default when unset) runs no QA. `advisory` sends failing cases back to the session and never withholds the push. `required` also withholds automated push and merge until QA passes.',
      }),
      maxCases: finalizeQaLimitSchema('maxCases', 'Most test cases in one run.'),
      maxFixRounds: finalizeQaLimitSchema(
        'maxFixRounds',
        'Most times failing cases go back to the session for a fix.',
      ),
      timeoutMinutes: finalizeQaLimitSchema(
        'timeoutMinutes',
        'Time limit for the QA run. Environment boot has its own limit from the preview or dev-server config.',
      ),
      productionLikeData: z.boolean().optional().openapi({
        description:
          "The project says its QA environment runs on data like production's. Decides between the readiness levels `testable` and `production_like`.",
      }),
    })
    .openapi({ description: 'Finalize QA stage setting.' }),
);

const AcceptanceCasesSchema = z.enum(ACCEPTANCE_CASES_MODES).openapi({
  description:
    '`on`: a session drafts acceptance cases and has them approved before it writes code. Reads as `off` when unset.',
});
const AcceptanceCasesApprovalSchema = z.enum(ACCEPTANCE_CASE_APPROVALS).openapi({
  description:
    'Who approves the cases in new sessions: `person`, their owner, or `auto`, the Hub. Existing sessions keep their own `acceptance_case_approval`. Reads as `person` when unset.',
});

const FinalizeQaPatchSchema = FinalizeQaSettingsSchema.extend({
  overrideReadiness: z.boolean().optional().openapi({
    description:
      'Turn QA on although the readiness check does not allow it. Refused (403) for agents. Not stored.',
  }),
});

const BaseDriftSettingsSchema = registerComponent(
  'BaseDriftSettings',
  z
    .object({
      mode: z.enum(['full', 'fast', 'off']).optional().openapi({
        description:
          'What Finalize does when the base gains changes that collide with the branch while checks run (a git conflict, or both sides changing a `hazardPaths` folder), and whether native PR merges re-check it. A base that merges cleanly outside `hazardPaths` re-runs nothing. `full` (default) re-runs review and every job, `fast` does too unless conflicts were only in registry files merged automatically (`.agent-hub/base-drift.yaml`), then only the jobs that check those, `off` skips both the push-time and merge-time checks. Unknown values read as `full`.',
      }),
      hazardPaths: z.array(z.string().max(200)).max(50).optional().openapi({
        description:
          'Globs where two changes collide as soon as they touch the same folder, even when git merges them cleanly. Defaults to migrations directories.',
      }),
      mergeCheckJobs: z.array(z.string().max(200)).max(50).optional().openapi({
        description:
          "ci.yaml job ids run on the would-be merge commit (current base plus PR head) when a native PR's base gained colliding changes since its checks ran. Passing lets the merge proceed, and a merge attempted while they run arms auto-merge. Empty means the PR must be updated first.",
      }),
      autoUpdatePrs: z.boolean().optional().openapi({
        description:
          'When the default branch gains changes that collide with an open native PR, run Update branch on the PR so its checks re-run against the new base.',
      }),
    })
    .openapi({ description: 'Base-drift policy for Finalize pushes and native PR merges.' }),
);

const CiOnPushSettingsSchema = registerComponent(
  'CiOnPushSettings',
  z
    .object({
      enabled: z.boolean().optional().openapi({
        description: 'Run the full ci.yaml suite on every new default-branch commit.',
      }),
      autoFix: z.boolean().optional().openapi({
        description:
          'When a default-branch run goes red, assign the breakage card to an agent so a fix session starts right away. Needs `enabled`.',
      }),
      autoFixAgentId: z.string().nullable().optional().openapi({
        description:
          'Agent that works the fix session. Null or unset uses the first dev agent. Must be an agent on the project.',
      }),
    })
    .openapi({ description: 'CI on push (default-branch full CI) settings.' }),
);

// ProjectDetail — minimal partial schema documenting only the fields
// callers should be able to rely on at the OpenAPI contract layer. The
// full Project shape (agents, githubWorkflow, prEnv, ...) is huge and
// still on the hand-rolled validation path; rather than capture every
// field today we passthrough() unknown keys so this registration is
// strictly additive — extra fields a client sees in the wire response
// stay valid. A future "schematise the rest of Project" follow-up can
// grow this object without breaking existing consumers.
export const ProjectDetailComponent = registerComponent(
  'ProjectDetail',
  z
    .object({
      icon: ProjectIconSchema,
      color: z.string().optional(),
      id: z.string().openapi({ description: 'Project slug — unique within the install.' }),
      name: z.string().openapi({ description: 'Human-readable project name.' }),
      cwd: z
        .string()
        .optional()
        .openapi({ description: 'Absolute path to the project working directory on disk.' }),
      githubRepo: z.string().optional().nullable().openapi({
        description:
          'GitHub repo in `owner/repo` form (e.g. `Speakman-ai/agent-hub`). Empty/null when the project has no GitHub remote.',
      }),
      ciOnPush: CiOnPushSettingsSchema.optional(),
      testSelection: TestSelectionSettingsSchema.optional(),
      finalizeQa: FinalizeQaSettingsSchema.optional(),
      acceptanceCases: AcceptanceCasesSchema.optional(),
      acceptanceCasesApproval: AcceptanceCasesApprovalSchema.optional(),
      signals: SignalsPatchSchema.optional().openapi({
        description:
          'Which production signals become cards and sessions. Absent until it was set once: everything off, `cardsPerDay` 20, `maxSessions` 2. All fields are there once it is stored.',
      }),
      baseDrift: BaseDriftSettingsSchema.optional(),
      autonomy: ProjectAutonomySchema.optional(),
      defaultSessionMode: z
        .enum(['manual', 'review', 'push', 'merge', 'consult'])
        .optional()
        .openapi({
          description:
            "Returned by `GET /api/projects` and `GET /api/projects/{projectId}`. The mode a new session in this project starts at for the caller when nobody picks one: `consult` for a workflow project, else the caller's default automation level for the project (`PUT /api/projects/{projectId}/user-settings`), else `manual` (Build). `review` is Build and Review, `push` Build and Push, `merge` Auto Merge. Session forward cards that name no mode start here.",
        }),
    })
    .passthrough()
    .openapi({
      description:
        'Project detail response. Includes the full Project shape stored in `projects.json`. Additional fields beyond the documented ones (agents, githubWorkflow, prEnv, …) flow through via passthrough — schematise as that legacy surface migrates onto the schema-first contract.',
    }),
);

export const ProjectDetailErrorComponent = registerComponent(
  'ProjectDetailErrorResponse',
  z
    .object({
      error: z.string(),
    })
    .openapi({
      description: 'Error envelope returned when the project slug is unknown.',
    }),
);

const ProjectAnalysisEngineSchema = z.enum(['claude-code', 'cursor-agent', 'codex-cli']).openapi({
  description:
    'Agent CLI engine to use for project analysis. Gemini is excluded because it is reserved for embeddings/RAG.',
});

export const ProjectAnalyzeRequestSchema = z
  .object({
    cwd: z.string().min(1).openapi({
      description: 'Directory to analyze. `~` is expanded against the server process HOME.',
    }),
    engine: ProjectAnalysisEngineSchema.optional().openapi({
      description:
        'Optional selected analysis engine. When supplied, analysis uses this engine only and returns a targeted setup error if it cannot run.',
    }),
    model: z.string().min(1).optional().openapi({
      description:
        'Optional selected model. Must belong to the selected engine, or to one of the supported project-analysis engines when engine is omitted.',
    }),
  })
  .openapi({ description: 'Body for POST /api/projects/analyze.' });

export const ProjectAnalyzeResponseComponent = registerComponent(
  'ProjectAnalyzeResponse',
  z
    .object({
      analyzeId: z.string().openapi({
        description:
          'Opaque id used to correlate WebSocket analyze-progress / analyze-complete / analyze-error events.',
      }),
    })
    .openapi({ description: 'Analysis job accepted.' }),
);

export const ProjectAnalyzeErrorComponent = registerComponent(
  'ProjectAnalyzeErrorResponse',
  z
    .object({
      error: z.string(),
      code: z.string().optional(),
      acceptedEngines: z.array(ProjectAnalysisEngineSchema).optional(),
      acceptedModels: z
        .union([z.array(z.string()), z.record(z.string(), z.array(z.string()))])
        .optional(),
      availability: z.record(z.string(), z.object({}).passthrough()).optional(),
    })
    .openapi({
      description:
        'Error envelope returned when the cwd, selected engine/model, or engine setup is invalid.',
    }),
);

const WikiIntakeCategorySchema = z
  .enum([
    'general',
    'api-docs',
    'architecture',
    'conventions',
    'test-patterns',
    'troubleshooting',
    'onboarding',
  ])
  .openapi({
    description:
      'Starter wiki page category. Unknown values submitted to the legacy handler are normalized to `onboarding`.',
  });

export const ProjectOnboardWikiPageSchema = z
  .object({
    title: z.string().min(1).max(160).openapi({
      description: 'Starter wiki page title reviewed by the user in the Open Project wizard.',
    }),
    content: z.string().optional().openapi({
      description: 'Markdown body for the starter wiki page.',
    }),
    category: WikiIntakeCategorySchema.optional().openapi({
      description: 'Wiki category for the starter page.',
    }),
  })
  .openapi({
    description:
      'Generated wiki page draft from project analysis, optionally edited by the user before onboarding.',
  });

export const ProjectOnboardRequestSchema = z
  .object({
    project: z
      .object({
        id: z.string().min(1).openapi({ description: 'New project slug.' }),
        name: z.string().optional().openapi({ description: 'Human-readable project name.' }),
        cwd: z.string().optional().openapi({ description: 'Project working directory.' }),
        color: z.string().optional().openapi({ description: 'Sidebar accent color.' }),
        icon: ProjectIconSchema,
        githubRepo: z
          .object({
            owner: z.string(),
            repo: z.string(),
          })
          .optional()
          .openapi({ description: 'GitHub repository selected during onboarding.' }),
        preCommitCommands: z.unknown().optional(),
        sessionStartupCommandsAll: z.unknown().optional(),
        checkHealCommands: z.unknown().optional(),
        checkHealMaxRounds: z.unknown().optional(),
        workInPlace: z.boolean().optional().openapi({
          description:
            'Local desktop server only: sessions edit `cwd` directly with no per-session worktree. Defaults to `true` on a local server and is ignored on a hosted Hub.',
        }),
      })
      .passthrough(),
    agents: z
      .array(
        z
          .object({
            id: z.string(),
            name: z.string().optional(),
            role: z.string().optional(),
            engine: z.string().optional(),
            systemPrompt: z.string().optional(),
            color: z.string().optional(),
            identity: z.string().optional(),
          })
          .passthrough(),
      )
      .optional()
      .openapi({ description: 'Reviewed dev agent roster generated by analysis.' }),
    contextFiles: z.record(z.string(), z.string()).optional().openapi({
      description: 'Reviewed workspace context files written into the project data directory.',
    }),
    commands: z
      .object({
        install: z.string().nullable().optional(),
        build: z.string().nullable().optional(),
        test: z.string().nullable().optional(),
        lint: z.string().nullable().optional(),
      })
      .optional()
      .nullable()
      .openapi({ description: 'Detected project commands.' }),
    wikiPages: z.array(ProjectOnboardWikiPageSchema).optional().openapi({
      description:
        'Reviewed starter wiki pages generated during project analysis. Empty or omitted means no wiki pages are seeded.',
    }),
  })
  .openapi({ description: 'Body for POST /api/projects/onboard.' });

export const ProjectOnboardErrorComponent = registerComponent(
  'ProjectOnboardErrorResponse',
  z
    .object({
      error: z.string(),
      message: z.string().optional(),
    })
    .openapi({
      description: 'Error envelope returned when onboarding validation or setup fails.',
    }),
);

// Path registrations

const jsonContent = <T extends z.ZodTypeAny>(schema: T) => ({
  'application/json': { schema },
});

// PUT /api/projects/order
registerPath({
  method: 'put',
  path: '/api/projects/order',
  tags: ['Projects'],
  summary: 'Reorder the caller-visible project list',
  description:
    'Reorders `projects.json` so the caller-visible slice matches the supplied id list. ' +
    'Projects the caller cannot see (e.g. private projects owned by other users) keep their absolute slot — only the visible subset is permuted. ' +
    'Broadcasts `projects_updated` over the WebSocket on success so other open clients refresh their sidebars.',
  request: {
    body: { content: jsonContent(ProjectOrderRequestSchema) },
  },
  responses: {
    200: {
      description: 'Reorder accepted; returns the new caller-visible order.',
      content: jsonContent(ProjectOrderResponseComponent),
    },
    400: {
      description:
        'Validation failed — body shape was wrong, an id was unknown or inaccessible, an id was missing, or duplicates were supplied.',
      content: jsonContent(ProjectOrderErrorComponent),
    },
  },
});

// GET /api/projects/:projectId
registerPath({
  method: 'get',
  path: '/api/projects/{projectId}',
  tags: ['Projects'],
  summary: 'Get a single project by slug',
  description:
    'Returns the full project record from `projects.json`. ' +
    'The response is a superset of the `Project` row shape — extra fields flow through via `passthrough()` while the schema-first migration is in progress. ' +
    'Visibility-filtered: a project resolves for its owner, its assigned members, and (for shared projects) org Owners, plus the local-bundle and global API key bypass. Agent keys act as the user they were minted for. Any other caller gets the same 404 as for a missing project. Org Owners do not read private projects they do not own.',
  request: {
    params: z.object({
      projectId: z.string().openapi({ description: 'Project slug (e.g. `agent-hub`).' }),
    }),
  },
  responses: {
    200: {
      description: 'Project detail.',
      content: jsonContent(ProjectDetailComponent),
    },
    404: {
      description: 'No project with this slug, or the caller cannot see it.',
      content: jsonContent(ProjectDetailErrorComponent),
    },
  },
});

// POST /api/projects/analyze
registerPath({
  method: 'post',
  path: '/api/projects/analyze',
  tags: ['Projects'],
  summary: 'Analyze a local or cloned project directory',
  description:
    'Starts an asynchronous project-analysis run for the Open Project wizard. ' +
    'The response returns an `analyzeId`; progress and completion arrive over WebSocket events. ' +
    'Callers may select the engine/model from `/api/config/models` before starting analysis.',
  request: {
    body: { content: jsonContent(ProjectAnalyzeRequestSchema) },
  },
  responses: {
    200: {
      description: 'Analysis was accepted and will stream progress over WebSocket.',
      content: jsonContent(ProjectAnalyzeResponseComponent),
    },
    400: {
      description: 'Invalid cwd, selected engine/model, or no usable selected engine.',
      content: jsonContent(ProjectAnalyzeErrorComponent),
    },
    500: {
      description: 'Unexpected engine-selection failure.',
      content: jsonContent(ProjectAnalyzeErrorComponent),
    },
  },
});

// POST /api/projects/onboard
registerPath({
  method: 'post',
  path: '/api/projects/onboard',
  tags: ['Projects'],
  summary: 'Create a project from reviewed analysis output',
  description:
    'Creates a project from the Open Project wizard review step. Persists the selected dev agent roster, context files, detected commands, optional GitHub link, and reviewed starter wiki pages.',
  request: {
    body: { content: jsonContent(ProjectOnboardRequestSchema) },
  },
  responses: {
    201: {
      description: 'Project created.',
      content: jsonContent(ProjectDetailComponent),
    },
    400: {
      description:
        'Invalid project id, duplicate-free roster validation failure, or invalid options.',
      content: jsonContent(ProjectOnboardErrorComponent),
    },
    409: {
      description: 'A project with the requested id already exists.',
      content: jsonContent(ProjectOnboardErrorComponent),
    },
    500: {
      description: 'Project setup failed after validation.',
      content: jsonContent(ProjectOnboardErrorComponent),
    },
  },
});

// POST /api/projects/open-folder
export const ProjectOpenFolderRequestSchema = z
  .object({
    path: z.string().min(1).openapi({
      description: 'Absolute path of the folder to open. A leading `~` expands to the home dir.',
    }),
    name: z.string().optional().openapi({
      description: 'Project name. Defaults to the folder name; the slug is derived from it.',
    }),
    engine: z.string().optional().openapi({
      description: 'Engine for the single dev agent. Defaults to `claude-code`.',
    }),
  })
  .openapi({ description: 'Body for POST /api/projects/open-folder.' });

registerPath({
  method: 'post',
  path: '/api/projects/open-folder',
  tags: ['Projects'],
  summary: 'Open a local folder as a project (local desktop app only)',
  description:
    'One-step project creation for the local desktop app. Creates a project with the folder as cwd, the folder name as its name (slug de-duplicated), one dev agent and work-in-place sessions. When a project already uses the folder as cwd, returns that project instead. Refused on hosted Hubs.',
  request: {
    body: { content: jsonContent(ProjectOpenFolderRequestSchema) },
  },
  responses: {
    200: {
      description: 'A project already uses this folder; it is returned unchanged.',
      content: jsonContent(ProjectDetailComponent),
    },
    201: {
      description: 'Project created.',
      content: jsonContent(ProjectDetailComponent),
    },
    400: {
      description:
        'Not a local desktop server (`code: open_folder_requires_local_mode`), or the path is missing, relative, or not a folder.',
      content: jsonContent(ProjectOnboardErrorComponent),
    },
    500: {
      description: 'Project setup failed after validation.',
      content: jsonContent(ProjectOnboardErrorComponent),
    },
  },
});

// Per-user project settings

const FinalizeAutomationLevelSchema = z.enum(['manual', 'review', 'push', 'merge']).openapi({
  description:
    'Finalize automation level: `manual` (Build), `review` (Build and Review), `push` (Build and Push), `merge` (Auto Merge).',
});

export const UserProjectSettingsComponent = registerComponent(
  'UserProjectSettings',
  z
    .object({
      projectId: z.string().openapi({ description: 'Project slug.' }),
      defaultFinalizeAutomation: FinalizeAutomationLevelSchema.nullable().openapi({
        description:
          "The requesting user's default Finalize automation level for new ad-hoc sessions in this project, or null when they have set no preference (the session falls back to the global default `manual`).",
      }),
    })
    .openapi({
      description:
        'Per-user, project-scoped settings for the authenticated caller. Scoped strictly to the requesting user.',
    }),
);

export const UserProjectSettingsRequestSchema = z
  .object({
    defaultFinalizeAutomation: FinalizeAutomationLevelSchema.nullable().optional().openapi({
      description:
        'The default Finalize automation level to store for the requesting user in this project. A known level sets it; `null` clears it; omitting the key leaves the existing value unchanged.',
    }),
  })
  .openapi({ description: 'Body for PUT /api/projects/{projectId}/user-settings.' });

export const UserProjectSettingsErrorComponent = registerComponent(
  'UserProjectSettingsErrorResponse',
  z.object({ error: z.string() }).openapi({
    description:
      'Error envelope: 404 when the project is missing or not visible to the caller; 400 when the body is malformed.',
  }),
);

const userSettingsParams = z.object({
  projectId: z.string().openapi({ description: 'Project slug (e.g. `agent-hub`).' }),
});

// GET /api/projects/:projectId/user-settings
registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/user-settings',
  tags: ['Projects'],
  summary: "Read the caller's per-project settings",
  description:
    "Returns the authenticated caller's per-project settings — currently their default Finalize automation level for new ad-hoc sessions. Scoped to the requesting user; never exposes another user's preference.",
  request: { params: userSettingsParams },
  responses: {
    200: {
      description: 'Per-user project settings.',
      content: jsonContent(UserProjectSettingsComponent),
    },
    404: {
      description: 'No project with this slug, or the caller cannot see it.',
      content: jsonContent(UserProjectSettingsErrorComponent),
    },
  },
});

// PUT /api/projects/:projectId/user-settings
registerPath({
  method: 'put',
  path: '/api/projects/{projectId}/user-settings',
  tags: ['Projects'],
  summary: "Update the caller's per-project settings",
  description:
    "Upserts the authenticated caller's per-project settings. Send `defaultFinalizeAutomation` as a known level to set it, `null` to clear it, or omit the key to leave it unchanged. Returns the resulting settings.",
  request: {
    params: userSettingsParams,
    body: { content: jsonContent(UserProjectSettingsRequestSchema) },
  },
  responses: {
    200: {
      description: 'Updated per-user project settings.',
      content: jsonContent(UserProjectSettingsComponent),
    },
    400: {
      description: 'Malformed body.',
      content: jsonContent(UserProjectSettingsErrorComponent),
    },
    404: {
      description: 'No project with this slug, or the caller cannot see it.',
      content: jsonContent(UserProjectSettingsErrorComponent),
    },
  },
});

// Setup status

const EngineSetupStatusSchema = z
  .object({
    available: z.boolean().openapi({
      description:
        'Whether the engine binary responded to `<bin> --version` within the probe timeout.',
    }),
    authenticated: z.boolean().openapi({
      description:
        'Whether the requesting user has working credentials for this engine (per-account; no host fallback).',
    }),
    path: z.string().openapi({ description: 'Resolved path to the engine binary.' }),
  })
  .openapi({ description: 'Availability + auth state for a single agent engine.' });

export const SetupStatusComponent = registerComponent(
  'SetupStatusResponse',
  z
    .object({
      firstRun: z.boolean().openapi({
        description:
          'True when no projects exist yet — the client may open the first-project flow after onboarding.',
      }),
      authConfigured: z.boolean().openapi({
        description: 'True once an Agent Hub Owner record exists (auth.json / users table).',
      }),
      onboardingComplete: z.boolean().openapi({
        description:
          'True once the interactive SetupWizard has finished. Authoritative gate for resuming an interrupted first-run (e.g. password-manager kickout after Owner creation). Legacy installs without the flag treat authConfigured as complete.',
      }),
      localMode: z.boolean().openapi({
        description:
          'True when the server runs with `AGENT_HUB_MODE=local`. The client then asks only for a username on first run (POST /api/auth/local-setup) instead of an email and password.',
      }),
      canCompleteOnboarding: z.boolean().openapi({
        description:
          "Whether THIS caller may finish instance onboarding (POST /api/setup/complete). Resolved server-side from the caller's CURRENT org-membership role (same gate the complete endpoint enforces) so a promotion/demotion after login cannot strand them. The client keys the Owner-only wizard ending off this rather than the login-cached role.",
      }),
      hasAnyAiCredentials: z.boolean().openapi({
        description: 'True when the requesting user has at least one working engine credential.',
      }),
      engineAuth: z
        .object({
          'claude-code': z.boolean(),
          'cursor-agent': z.boolean(),
          'codex-cli': z.boolean(),
        })
        .openapi({ description: 'Per-engine authentication state for the requesting user.' }),
      engines: z
        .object({
          'claude-code': EngineSetupStatusSchema,
          'cursor-agent': EngineSetupStatusSchema,
          'codex-cli': EngineSetupStatusSchema,
          'grok-cli': EngineSetupStatusSchema,
          'muse-code': EngineSetupStatusSchema,
        })
        .openapi({ description: 'Per-engine binary availability + auth + resolved path.' }),
      dataDir: z.string().openapi({ description: 'Resolved Agent Hub data directory.' }),
      projectsDir: z.string().openapi({ description: 'Resolved per-project data root.' }),
    })
    .openapi({
      description:
        'Boot-time setup + engine status. Hit on every app load to decide whether to show the setup wizard and which engines are usable.',
    }),
);

// GET /api/setup/status
registerPath({
  method: 'get',
  path: '/api/setup/status',
  tags: ['Projects'],
  summary: 'Boot-time setup + engine availability status',
  description:
    'Reports first-run / auth-configured / onboarding-complete state, the requesting user’s per-engine credential status, and each engine binary’s availability and resolved path. Probes `<bin> --version` in parallel with a 5s timeout per engine. Drives the client’s setup-wizard gating on app load.',
  responses: {
    200: {
      description: 'Setup + engine status.',
      content: jsonContent(SetupStatusComponent),
    },
  },
});

// POST /api/setup/complete
registerPath({
  method: 'post',
  path: '/api/setup/complete',
  tags: ['Projects'],
  summary: 'Mark interactive first-run SetupWizard complete',
  description:
    'Persists `onboardingComplete: true` in config.json so a later reload does not re-open the SetupWizard. Called when the client finishes the wizard (Open Project). Distinct from Owner creation via POST /api/auth/setup. Requires the Owner role — the flag is global instance state, so a non-Owner must not be able to mark another operator’s interrupted first-run as finished.',
  responses: {
    200: {
      description: 'Onboarding marked complete.',
      content: jsonContent(
        z
          .object({
            ok: z.literal(true),
            onboardingComplete: z.literal(true),
          })
          .openapi({ description: 'Confirmation that onboarding is complete.' }),
      ),
    },
    403: {
      description: 'Caller is authenticated but not an Owner.',
      content: jsonContent(z.object({ error: z.string() })),
    },
    500: {
      description: 'Failed to persist the flag.',
      content: jsonContent(z.object({ error: z.string() })),
    },
  },
});

// Per-project member assignment (Owner-managed visibility ACL)

const jsonContentMembers = <T extends z.ZodTypeAny>(schema: T) => ({
  'application/json': { schema },
});

export const ProjectMemberComponent = registerComponent(
  'ProjectMember',
  z
    .object({
      userId: z.string().openapi({ description: 'Assigned user id.' }),
      username: z.string().openapi({ description: 'Assigned user’s username.' }),
      addedBy: z.string().nullable().openapi({
        description:
          'User id of the Owner who made the assignment; null if that user was later deleted.',
      }),
      createdAt: z.string().openapi({ description: 'When the assignment was made.' }),
    })
    .openapi({ description: 'A user assigned to a project (a visibility-ACL row).' }),
);

export const ProjectMembersListComponent = registerComponent(
  'ProjectMembersList',
  z
    .object({
      projectId: z.string(),
      ownerUserId: z.string().nullable().openapi({
        description:
          'The project creator; always effectively a member (sees the project) even without an explicit row.',
      }),
      visibility: z.enum(['shared', 'private']).openapi({
        description:
          'Project visibility. Shared projects with no members are org-visible; private projects with no members are owner-only.',
      }),
      restricted: z.boolean().openapi({
        description:
          'True when the project has an active assignment ACL, even if it currently has zero assigned users. False means no explicit member ACL; combine with visibility to determine whether the project is org-visible (shared) or owner-only (private).',
      }),
      members: z.array(ProjectMemberComponent),
    })
    .openapi({ description: 'The assignment ACL for a project.' }),
);

export const ProjectMemberAddedComponent = registerComponent(
  'ProjectMemberAdded',
  z
    .object({
      projectId: z.string(),
      userId: z.string(),
      username: z.string(),
    })
    .openapi({ description: 'Confirmation that a user was assigned to a project.' }),
);

export const ProjectMemberRemovedComponent = registerComponent(
  'ProjectMemberRemoved',
  z
    .object({
      projectId: z.string(),
      userId: z.string(),
      removed: z.literal(true),
    })
    .openapi({ description: 'Confirmation that a user was unassigned from a project.' }),
);

const ProjectMemberErrorComponent = registerComponent(
  'ProjectMemberErrorResponse',
  z.object({ error: z.string() }).openapi({
    description: 'Error envelope for the project-member routes.',
  }),
);

// GET /api/projects/:projectId/members
registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/members',
  tags: ['Projects'],
  summary: 'List the users assigned to a project',
  description:
    'Returns the project’s visibility ACL. Owner-only (org Owner role, or the local-bundle / global-apiKey break-glass). ' +
    '`restricted: false` means no assignment ACL: shared projects are org-visible and private projects are owner-only. `restricted: true` means assignment-gated even if no users are currently assigned.',
  request: {
    params: z.object({ projectId: z.string() }),
  },
  responses: {
    200: {
      description: 'The project member list.',
      content: jsonContentMembers(ProjectMembersListComponent),
    },
    403: {
      description: 'Caller is not an Owner.',
      content: jsonContentMembers(ProjectMemberErrorComponent),
    },
    404: {
      description: 'Project not found (or not visible to the caller).',
      content: jsonContentMembers(ProjectMemberErrorComponent),
    },
  },
});

// POST /api/projects/:projectId/members
registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/members',
  tags: ['Projects'],
  summary: 'Assign a user to a project',
  description:
    'Adds a user to the project’s visibility ACL so they can see and enter it. Owner-only. ' +
    'Assigning the first member flips the project from org-visible to members-only. Idempotent — re-assigning an existing member is a no-op. ' +
    'Broadcasts `projects_updated` over the WebSocket.',
  request: {
    params: z.object({ projectId: z.string() }),
    body: {
      content: jsonContentMembers(
        z.object({ userId: z.string().openapi({ description: 'Id of the org user to assign.' }) }),
      ),
    },
  },
  responses: {
    200: {
      description: 'User was already assigned; no new row was created.',
      content: jsonContentMembers(ProjectMemberAddedComponent),
    },
    201: {
      description: 'User assigned.',
      content: jsonContentMembers(ProjectMemberAddedComponent),
    },
    400: {
      description: 'Missing userId, or the user is not a member of this org.',
      content: jsonContentMembers(ProjectMemberErrorComponent),
    },
    403: {
      description: 'Caller is not an Owner.',
      content: jsonContentMembers(ProjectMemberErrorComponent),
    },
    404: {
      description: 'Project or user not found.',
      content: jsonContentMembers(ProjectMemberErrorComponent),
    },
  },
});

// DELETE /api/projects/:projectId/members/:userId
registerPath({
  method: 'delete',
  path: '/api/projects/{projectId}/members/{userId}',
  tags: ['Projects'],
  summary: 'Unassign a user from a project',
  description:
    'Removes a user from the project’s visibility ACL. Owner-only. ' +
    'Removing the last member keeps the assignment ACL active, so a restricted shared project does not reopen to the whole org. Broadcasts `projects_updated`.',
  request: {
    params: z.object({ projectId: z.string(), userId: z.string() }),
  },
  responses: {
    200: {
      description: 'User unassigned.',
      content: jsonContentMembers(ProjectMemberRemovedComponent),
    },
    403: {
      description: 'Caller is not an Owner.',
      content: jsonContentMembers(ProjectMemberErrorComponent),
    },
    404: {
      description: 'Project not found, or the user was not a member.',
      content: jsonContentMembers(ProjectMemberErrorComponent),
    },
  },
});

registerPath({
  method: 'get',
  path: '/api/projects',
  tags: ['Projects'],
  summary: 'List visible projects with agents and module enablement',
  responses: {
    200: { description: 'Visible projects', content: jsonContent(z.array(ProjectDetailComponent)) },
  },
});

// These legacy bodies accept additional project configuration fields.
export const ProjectUpdateRequestSchema = z
  .object({
    name: z.string().optional(),
    cwd: z.string().optional(),
    color: z.string().optional(),
    icon: ProjectIconSchema,
    testSelection: TestSelectionSettingsSchema.nullable().optional().openapi({
      description:
        'Merged over the stored value; `null` clears it. `mode: dynamic` is rejected with `400` unless `ciOnPush.enabled` is on, and turning `ciOnPush` off while dynamic is on is rejected the same way.',
    }),
    acceptanceCases: AcceptanceCasesSchema.nullable().optional().openapi({
      description:
        '`null` clears it. Only a person may set it; an agent credential gets 403 `person_only`.',
    }),
    acceptanceCasesApproval: AcceptanceCasesApprovalSchema.nullable().optional().openapi({
      description:
        '`null` clears it. Only a person may set it; an agent credential gets 403 `person_only`. Does not change existing sessions.',
    }),
    signals: SignalsPatchSchema.nullable().optional().openapi({
      description:
        'Merged over the stored value; `null` clears it. Only a person may set it; an agent credential gets 403 `person_only`. A new `sessionOwnerUserId` needs the Admin role (403 `signals_owner_requires_admin`), must be a member who can open the project (400 `signals_owner_not_member`) and gets a notification. `autoCreateSessions` without `fileCards` (`signals_sessions_need_cards`) or without an owner (`signals_owner_required`) is refused with 400.',
    }),
    finalizeQa: FinalizeQaPatchSchema.nullable().optional().openapi({
      description:
        'Merged over the stored value; `null` clears it. Turning `mode` on from `off` is rejected with `409` `finalize_qa_not_ready` while the QA readiness check is below `testable`.',
    }),
    baseDrift: BaseDriftSettingsSchema.nullable().optional().openapi({
      description: 'Merged over the stored value; `null` clears it.',
    }),
    finalizeReview: z
      .object({ allowDiffOnly: z.boolean().optional() })
      .nullable()
      .optional()
      .openapi({
        description:
          'Finalize review policy, merged over the stored value; `null` clears it. `allowDiffOnly` (default false): when the reviewer cannot read the worktree, review the diff alone and mark the verdict diff-only instead of failing the review step as infrastructure.',
      }),
    autonomy: AutonomyPatchSchema.optional().openapi({
      description:
        'Turn the self-running option off or back on, change its level, its model spend caps or its monthly total cap, or replace the list of actions that always wait for a person (`alwaysAsk`). `self_running` without a cap gets `400` `autonomy_model_spend_cap_required`. Only for a project created with it: any other project gets `409` `autonomy_only_at_creation`. Admin or Owner signed in as a person; agents get `403`. A change that can loosen a limit (turning it off, `self_running`, `modelSpend`, `totalSpend`, `alwaysAsk`) also refuses a personal API key. Pausing has its own routes.',
    }),
    workInPlace: z.boolean().nullable().optional().openapi({
      description:
        'Local desktop server only: new sessions edit the project folder directly instead of a per-session worktree. A hosted Hub returns `400`. `null` clears it.',
    }),
    askBeforeCommands: z.boolean().nullable().optional().openapi({
      description:
        'Local desktop server, work-in-place projects only: Claude asks the person in chat (an approval card) before each command, file edit, or read outside the project folder, instead of running with full access. Sessions on other engines are refused while it is on. Turning it on from a hosted Hub returns `400`. Turning it off (`false` or `null`) with agent credentials (any `x-api-key` or the `X-Agent-Hub-Session-Id` header) returns `403`.',
    }),
    syncDefaultBranch: z.boolean().nullable().optional().openapi({
      description:
        "Local desktop server only: keep the project folder's default branch fast-forwarded to its remote (GitHub, or the linked Hub's repo with the saved Remote Hub key), checked every two minutes. Local commits, uncommitted changes on the checked-out branch, and a merge or rebase in progress are never touched. Turning it on from a hosted Hub returns `400`. `false` or `null` turns it off.",
    }),
    noGuardrails: z.object({ enabled: z.boolean().optional() }).nullable().optional().openapi({
      description:
        'Allows the No Guardrails session mode, where the agent may `git push` / `gh pr create` directly. Default off; `null` clears it. Requires an Admin or Owner signed in as a person: every API key (global, personal, or session spawn key) gets `403`.',
    }),
    commitAsOwner: z.object({ enabled: z.boolean().optional() }).nullable().optional().openapi({
      description:
        "When enabled, session commits and the Hub's merge commits of them are authored as the session owner's connected GitHub account (GitHub username and ID-based noreply email). Sessions whose owner has no GitHub connection keep the Agent Hub identity. Default off; `null` clears it.",
    }),
    reflector: z
      .object({
        enabled: z.boolean().optional(),
        dailyCap: z.number().int().min(1).max(50).optional(),
      })
      .nullable()
      .optional()
      .openapi({
        description:
          'Reflector: after a Finalize run ends in `fix_no_progress`, or a review finding repeats across rounds, a separate tool-less model run may propose one skill lesson. Proposals land as pending improvements that only a signed-in person can approve. It also proposes checks for mistakes that keep coming back (`/check-proposals`), for which rule-like sentences people write to agents are kept for 30 days; turning it off deletes them at once. Default off. `dailyCap` (1-50, default 3) limits reflector runs per project per UTC day. Merged over the stored value; `null` clears it.',
      }),
    prePushHook: z
      .object({
        enabled: z.boolean().optional(),
        command: z.string().max(20000).optional(),
        timeoutSec: z.number().int().min(1).max(1800).optional(),
      })
      .nullable()
      .optional()
      .openapi({
        description:
          "Shell command Finalize runs with `bash -c` in the checkout right before it pushes to GitHub (ignored for Agent Hub-hosted repos). It gets the push's GitHub token plus `AGENT_HUB_BRANCH`, `AGENT_HUB_BASE_BRANCH`, `AGENT_HUB_HEAD_SHA`, `AGENT_HUB_SESSION_ID`, `AGENT_HUB_CARD_ID`, `AGENT_HUB_CARD_TITLE`, `AGENT_HUB_GITHUB_REPO`, `AGENT_HUB_EXISTING_PR_URL`, and `AGENT_HUB_PR_BODY_APPEND` (a file whose contents are added to the PR body). It may rename the branch; Finalize pushes the new name. A non-zero exit, a timeout (default 300s), or a moved HEAD fails the push. Merged over the stored value; `null` clears it. Requires an Admin or Owner signed in as a person: the global API key and session spawn keys get `403`.",
      }),
  })
  .passthrough();

registerPath({
  method: 'post',
  path: '/api/projects',
  tags: ['Projects'],
  summary: 'Create a project',
  request: {
    body: {
      content: jsonContent(
        ProjectUpdateRequestSchema.extend({
          id: z.string().regex(/^[a-zA-Z0-9-]+$/),
          autonomy: AutonomyCreateSchema.nullable().optional().openapi({
            description:
              'Create the project with the self-running option. This is the only time it can be chosen. The caller becomes its owner; agents get `403`.',
          }),
        }),
      ),
    },
  },
  responses: {
    201: { description: 'Created project', content: jsonContent(ProjectDetailComponent) },
    400: {
      description: 'Invalid project configuration',
      content: jsonContent(ProjectDetailErrorComponent),
    },
    409: {
      description: 'Project id already exists',
      content: jsonContent(ProjectDetailErrorComponent),
    },
  },
});
registerPath({
  method: 'patch',
  path: '/api/projects/{projectId}',
  tags: ['Projects'],
  summary: 'Update project configuration',
  request: {
    params: z.object({ projectId: z.string() }),
    body: { content: jsonContent(ProjectUpdateRequestSchema) },
  },
  responses: {
    200: { description: 'Updated project', content: jsonContent(ProjectDetailComponent) },
    400: {
      description: 'Invalid project configuration',
      content: jsonContent(ProjectDetailErrorComponent),
    },
    403: {
      description: 'Project cannot be modified by this caller',
      content: jsonContent(ProjectDetailErrorComponent),
    },
    404: { description: 'Project not found', content: jsonContent(ProjectDetailErrorComponent) },
    409: {
      description: 'Project configuration conflict',
      content: jsonContent(ProjectDetailErrorComponent),
    },
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/settings',
  tags: ['Projects'],
  summary: 'Read project settings from its owning Hub',
  description:
    'Same payload and visibility rules as `GET /api/projects/{projectId}`. For linked desktop projects, reads from the Hub while preserving the desktop identity, folder and connection.',
  request: { params: z.object({ projectId: z.string() }) },
  responses: {
    200: { description: 'Project settings', content: jsonContent(ProjectDetailComponent) },
    404: {
      description: 'No project with this slug, or the caller cannot see it.',
      content: jsonContent(ProjectDetailErrorComponent),
    },
  },
});
registerPath({
  method: 'patch',
  path: '/api/projects/{projectId}/settings',
  tags: ['Projects'],
  summary: 'Update project settings on its owning Hub',
  description:
    'For linked desktop projects, writes to the Hub. Local identity, folder and connection fields are rejected; edit those through the local project row.',
  request: {
    params: z.object({ projectId: z.string() }),
    body: {
      content: jsonContent(
        ProjectUpdateRequestSchema.omit({
          cwd: true,
          workInPlace: true,
          askBeforeCommands: true,
          syncDefaultBranch: true,
        }),
      ),
    },
  },
  responses: {
    200: { description: 'Project settings', content: jsonContent(ProjectDetailComponent) },
    400: {
      description: 'Invalid settings or local-only fields',
      content: jsonContent(ProjectDetailErrorComponent),
    },
    403: {
      description: 'Project cannot be modified by this caller',
      content: jsonContent(ProjectDetailErrorComponent),
    },
    404: { description: 'Project not found', content: jsonContent(ProjectDetailErrorComponent) },
    409: {
      description: 'Project configuration conflict',
      content: jsonContent(ProjectDetailErrorComponent),
    },
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/branches',
  tags: ['Projects'],
  summary: 'Create a branch on the project remote',
  description:
    'Creates the branch on `origin` at the tip of the default branch. An existing branch is never moved.',
  request: {
    params: z.object({ projectId: z.string() }),
    body: { content: jsonContent(CreateProjectBranchRequestSchema) },
  },
  responses: {
    201: {
      description: 'Branch created',
      content: jsonContent(
        z.object({
          name: z.string(),
          from: z.string().openapi({ description: 'Default branch it was cut from.' }),
        }),
      ),
    },
    400: {
      description: 'Invalid branch name, or the project has no usable checkout or origin',
      content: jsonContent(ProjectDetailErrorComponent),
    },
    404: { description: 'Project not found', content: jsonContent(ProjectDetailErrorComponent) },
    409: {
      description:
        'The branch exists, conflicts with an existing branch path, or the remote has no default branch',
      content: jsonContent(ProjectDetailErrorComponent),
    },
    500: {
      description: 'The remote refused the push or could not be reached',
      content: jsonContent(ProjectDetailErrorComponent),
    },
  },
});

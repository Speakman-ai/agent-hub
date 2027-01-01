/**
 * Zod schemas + OpenAPI path registrations for
 * the dependency security-audit routes. Kept in a companion file so the
 * route module stays focused on handlers (the project convention for
 * larger route files).
 */

import { z, registerPath, registerComponent } from '../openapi/registry.js';

const jsonContent = <T extends z.ZodTypeAny>(schema: T) => ({
  'application/json': { schema },
});

const ErrorResponse = z.object({ error: z.string() });

export const SeveritySchema = z.enum(['critical', 'high', 'medium', 'low', 'unknown']);

/** On findings of a project with the self-running option on. */
export const AutomaticFixSchema = z
  .object({
    state: z
      .enum(['waiting', 'asked', 'running', 'merged', 'unverified', 'next_epic', 'person'])
      .openapi({
        description:
          '`unverified`: a fix was merged, and Agent Hub could not tell whether it worked. It is neither repaired nor open work.',
      }),
    text: z.string().openapi({
      description: 'How it stands, or why no fix was started, in full sentences.',
    }),
    sessionId: z.string().nullable(),
    cardId: z.string().nullable(),
  })
  .optional()
  .openapi({
    description:
      'What Agent Hub does by itself about an open critical finding of a self-running project. Absent for every other finding and project.',
  });

/** On findings of a project with the self-running option on. */
export const FindingTrackingSchema = z
  .object({
    state: z.enum(['open', 'fix_in_progress', 'fix_unverified', 'fixed', 'dismissed']).openapi({
      description:
        '`fix_unverified`: a fix was merged, and no scan has confirmed yet that it worked. Its `status` is `open`.',
    }),
    scanStatus: z.enum(['open', 'fixed', 'dismissed']).openapi({
      description:
        'What the scans alone say. Can be `fixed` while `status` is `open`: a scan of a version without the fix missed the finding, and none has confirmed the fix.',
    }),
    fixLive: z.boolean().nullable().openapi({
      description: 'Whether the merged fix is live. Null: not known, or no fix is waited for.',
    }),
    text: z.string().nullable(),
    scans: z
      .array(
        z.object({
          at: z.number(),
          result: z
            .enum(['found', 'not_found', 'rule_skipped', 'failed', 'unknown'])
            .openapi({ description: '`unknown`: what this scan said was not kept.' }),
          commit: z.string().nullable(),
          deploymentId: z.string().nullable(),
          hasFix: z.boolean().nullable(),
        }),
      )
      .openapi({
        description:
          'What the newest scans of the live site since the merge saw, and of which version.',
      }),
  })
  .optional()
  .openapi({
    description:
      'How a finding of a self-running project stands. `status`, the status filter and the counts follow it. Absent for every other project, where `status` is what the scans say.',
  });

export const SecurityFindingSchema = registerComponent(
  'SecurityFinding',
  z.object({
    id: z.string(),
    project_id: z.string(),
    ecosystem: z.string(),
    package_name: z.string(),
    package_version: z.string(),
    advisory_id: z.string(),
    severity: SeveritySchema,
    summary: z.string(),
    fixed_version: z.string().nullable(),
    advisory_url: z.string(),
    manifest_path: z.string(),
    status: z.enum(['open', 'fixed', 'dismissed']),
    first_seen_at: z.number(),
    last_seen_at: z.number(),
    scan_ref: z.string().nullable(),
    automaticFix: AutomaticFixSchema,
    tracking: FindingTrackingSchema,
    category: z.literal('dependency').openapi({
      description: 'Always `dependency` for OSV dependency findings.',
    }),
    // NOTE: the internal `last_scan_id` persistence marker is intentionally NOT
    // part of this public DTO — the route maps rows through toFindingDto() to
    // strip it so an implementation detail never becomes API contract.
  }),
);

export const SeverityCountsSchema = z.object({
  critical: z.number(),
  high: z.number(),
  medium: z.number(),
  low: z.number(),
  unknown: z.number(),
});

export const ScanCategorySchema = z.enum(['secret', 'code', 'iac', 'cloud', 'live_site']).openapi({
  description: '`live_site` exists only on a project created with the self-running option.',
});
export const FindingCategorySchema = z
  .enum(['dependency', 'secret', 'code', 'iac', 'cloud', 'live_site'])
  .openapi({
    description: '`live_site` exists only on a project created with the self-running option.',
  });

export const ScanFindingTriageSchema = z.object({
  verdict: z.enum(['likely_real', 'likely_false_positive', 'needs_review']),
  explanation: z.string(),
  suggestedFix: z.string().optional(),
  model: z.string().optional().openapi({ description: 'Model that produced the verdict.' }),
  triagedAt: z.number(),
});

export const SecurityScanFindingSchema = registerComponent(
  'SecurityScanFinding',
  z.object({
    id: z.string(),
    project_id: z.string(),
    category: ScanCategorySchema,
    scanner: z.string().openapi({
      description: 'Engine, e.g. gitleaks, opengrep, opengrep-compose, trivy, zizmor, aws.',
    }),
    rule_id: z.string(),
    severity: SeveritySchema,
    title: z.string(),
    description: z.string(),
    file_path: z.string().nullable(),
    line: z.number().nullable(),
    resource: z.string().nullable().openapi({
      description:
        'Cloud resource (ARN or region/id) for cloud findings, the page for live_site ones.',
    }),
    fingerprint: z.string(),
    controls: z.array(z.string()).openapi({ description: 'Mapped CIS AWS / SOC 2 control ids.' }),
    snippet: z.string().nullable().openapi({
      description: 'Matched text. For secret findings only a short masked prefix is stored.',
    }),
    status: z.enum(['open', 'fixed', 'dismissed']),
    dismiss_reason: z.string().nullable(),
    dismissed_by: z.string().nullable(),
    dismissed_at: z.number().nullable(),
    triage: ScanFindingTriageSchema.nullable().openapi({
      description: 'Advisory AI triage verdict; never changes the status.',
    }),
    first_seen_at: z.number(),
    last_seen_at: z.number(),
    automaticFix: AutomaticFixSchema,
    tracking: FindingTrackingSchema,
  }),
);

export const AnyFindingSchema = z.union([SecurityFindingSchema, SecurityScanFindingSchema]);

export const FindingsListSchema = z.object({
  findings: z.array(AnyFindingSchema).openapi({
    description:
      'Dependency and scanner findings in one list, newest activity first. Read `category` to tell them apart.',
  }),
  /** Open-finding counts by severity (independent of the `status` filter). */
  openCounts: SeverityCountsSchema.openapi({
    description:
      'Open DEPENDENCY findings by severity, independent of the status and category filters.',
  }),
  countsByCategory: z
    .object({
      dependency: SeverityCountsSchema,
      secret: SeverityCountsSchema,
      code: SeverityCountsSchema,
      iac: SeverityCountsSchema,
      cloud: SeverityCountsSchema,
      live_site: SeverityCountsSchema.optional(),
    })
    .openapi({
      description: 'Open findings by category and severity, independent of the filters.',
    }),
});

/**
 * Compact summary of the session dispatched by the scan-path Autofix. `null`
 * when autofix was not requested, the repo is not Hub-hosted, the scan was a
 * dry run, there were no open findings, or dispatch failed (the failure reason
 * is reported separately in `fixSessionError`).
 */
export const FixSessionSummarySchema = z
  .object({
    sessionId: z.string(),
    agentId: z.string(),
    findingCount: z.number(),
    reused: z.boolean().openapi({
      description:
        'True when an already-running security-fix session was reused instead of starting a new one (idempotency guard).',
    }),
  })
  .nullable();

/**
 * Result of the per-finding Fix / batch "fix all" actions. Both dispatch an
 * agent session to resolve the open findings (bump + re-resolve lockfile +
 * tests); Finalize opens the PR at session end. `sessionId`/`agentId`/`session`
 * are null only for the batch route when no finding matched the threshold
 * (nothing to do — 200, not an error). `session` is the created session row.
 */
export const FixSessionResultSchema = z.object({
  sessionId: z.string().nullable(),
  agentId: z.string().nullable(),
  findingCount: z.number(),
  reused: z.boolean().openapi({
    description:
      'True when an already-running security-fix session was reused (200) instead of a new one being started (201).',
  }),
  session: z.record(z.string(), z.unknown()).nullable(),
  cardId: z.string().nullable().optional().openapi({
    description:
      'Kanban card linked to the session. Set for secret, code and IaC findings; absent for dependency fixes.',
  }),
});

export const FixableCategorySchema = z.enum(['dependency', 'secret', 'code', 'iac']);

/** Batch fix answer: the first session's fields plus one entry per category. */
export const BatchFixResultSchema = FixSessionResultSchema.extend({
  sessions: z
    .array(
      z.object({
        category: FixableCategorySchema,
        sessionId: z.string(),
        agentId: z.string(),
        findingCount: z.number().openapi({ description: 'Findings handed to the session.' }),
        omittedCount: z.number().openapi({
          description:
            'Matching findings left out because the category has more than one session takes. Run the fix again once this session is done.',
        }),
        reused: z.boolean(),
        cardId: z.string().nullable(),
      }),
    )
    .openapi({ description: 'One session per category that had matching open findings.' }),
  skipped: z.array(z.object({ category: FixableCategorySchema, error: z.string() })).openapi({
    description: 'Categories with matching open findings whose session could not be started.',
  }),
});

export const CloudFixRefusalSchema = z.object({
  error: z.string(),
  guidance: z.string().optional().openapi({
    description:
      'For a cloud finding: how to fix it in AWS (resource, scope, remediation). No session is started.',
  }),
});

export const ScanResultSchema = z.object({
  ref: z.string(),
  dryRun: z.boolean().openapi({
    description:
      'True when the scanned ref is not the default-branch tip: the scan ran for visibility but persisted nothing (no findings, no sweep, no card). new/updated/fixed/suppressed/cardId are all empty in this case.',
  }),
  scannedManifests: z.array(z.string()),
  failedManifests: z.array(z.string()).openapi({
    description: 'Lockfiles matched but unreadable/unparsable this scan (findings preserved).',
  }),
  truncated: z.boolean().openapi({
    description: 'True when more lockfiles existed than the per-scan cap; overflow not scanned.',
  }),
  dependencyCount: z.number(),
  vulnerableFindings: z.number().openapi({
    description: 'Vulnerable dependency occurrences detected this scan (persisted or not).',
  }),
  newFindings: z.number(),
  reopened: z
    .number()
    .openapi({ description: 'Previously-fixed findings that reappeared this scan (regressions).' }),
  updated: z.number(),
  fixed: z.number(),
  suppressed: z.number(),
  cardId: z.string().nullable(),
  fixSession: FixSessionSummarySchema.openapi({
    description:
      'Set when Autofix was requested (securityAutoPr.enabled or autoPr:true) on a Hub-hosted repo and the persisted scan found open findings: the agent session dispatched to resolve them. null when autofix was not requested, this was a dry run, there were no open findings, or dispatch failed (see fixSessionError).',
  }),
  fixSessionError: z.string().nullable().openapi({
    description:
      'Set when Autofix wanted to dispatch (open findings exist) but could not — currently only "no eligible agent on the roster". Distinguishes a configuration problem from a legitimate no-op (no open findings), where it is null.',
  }),
});

// `.strict()` on the mutating bodies: a typo'd key (e.g. `supress`,
// `generateCards`) is REJECTED with 400 rather than silently stripped, which
// would otherwise fall through to a side-effecting default (still suppress /
// still create a card).
export const DismissRequestSchema = z
  .object({
    reason: z.string().max(500).optional(),
    /**
     * Dependency findings: when true (default), also suppress the advisory on
     * future re-scans. Scanner findings stay dismissed regardless.
     */
    suppress: z.boolean().optional(),
  })
  .strict();

export const FindingsQuerySchema = z.object({
  status: z.enum(['open', 'fixed', 'dismissed']).optional(),
  category: FindingCategorySchema.optional().openapi({
    description: 'Only findings of this category. Omit for every category.',
  }),
});

// Severity threshold a batch fix may target. Excludes `unknown` — there is no
// "fix everything at or above unknown"; the unscoped fix-all (omit minSeverity)
// is what sweeps unknown-severity findings in too.
export const FixThresholdSchema = z.enum(['critical', 'high', 'medium', 'low']);

export const BatchFixRequestSchema = z
  .object({
    minSeverity: FixThresholdSchema.optional().openapi({
      description:
        'Only fix findings at or above this severity (threshold, not exact): ' +
        '`high` fixes critical AND high. Omit to fix every fixable finding ' +
        'regardless of severity.',
    }),
    categories: z
      .array(FixableCategorySchema)
      .min(1)
      .optional()
      .openapi({
        description:
          'Finding categories to fix, one session each. Omit for dependencies only. Cloud ' +
          'findings are fixed in AWS and are not accepted.',
      }),
  })
  .strict();

export const ScanRequestSchema = z
  .object({
    ref: z
      .string()
      .min(1)
      .optional()
      .openapi({ description: 'Branch/commit. Defaults to default branch.' }),
    generateCard: z
      .boolean()
      .optional()
      .openapi({ description: 'Open a card for new findings (default true).' }),
    autoPr: z
      .boolean()
      .optional()
      .openapi({
        description:
          'Dispatch an agent session to resolve fixable findings after the scan, even ' +
          'when the project has not set securityAutoPr.enabled. An explicit Autofix click ' +
          'is its own opt-in. Requires gitHost: agenthub; ignored otherwise. With `categories`, ' +
          'one session starts per category (cloud excepted) for the open findings this scan ' +
          'confirmed; a failed, unavailable or dry-run scan starts none. Sessions start once ' +
          'the background scan ends; 409 when the project has no agent to run them.',
      }),
    categories: z
      .array(FindingCategorySchema)
      .min(1)
      .optional()
      .openapi({
        description:
          'Run a full scan of these categories in the background and answer 202 with a run group id. ' +
          'Requested categories run even when the project turned them off. Omit for the synchronous ' +
          'dependency-only scan (200 with the scan summary). Cannot be combined with `ref`: the ' +
          'scanners only read the default-branch tip.',
      }),
  })
  .strict();

export const ScanStartedSchema = registerComponent(
  'SecurityScanStarted',
  z.object({
    runGroupId: z.string().openapi({
      description: 'Id of this scan. Sent again on the `security_scan_update` websocket events.',
    }),
    startedAt: z.number(),
    categories: z.array(FindingCategorySchema),
  }),
);

export const ScanInProgressSchema = z.object({
  runGroupId: z.string(),
  startedAt: z.number(),
  trigger: z.enum(['manual', 'schedule', 'push', 'deploy']),
  categories: z.array(FindingCategorySchema),
});

export const ScanBusySchema = z.object({
  error: z.string(),
  inProgress: ScanInProgressSchema.optional().openapi({
    description: 'The scan that is running, when the conflict is a running scan.',
  }),
});

export const SecurityScanRunSchema = registerComponent(
  'SecurityScanRun',
  z.object({
    id: z.string(),
    category: FindingCategorySchema,
    scanner: z.string().openapi({
      description:
        'Engine: osv (dependency), gitleaks, gitleaks-repo-rules, opengrep, trivy, zizmor, opengrep-compose, aws, live-site.',
    }),
    status: z.enum(['succeeded', 'failed', 'unavailable']),
    ref: z
      .string()
      .nullable()
      .openapi({ description: 'Commit or branch scanned; `aws` for cloud runs.' }),
    started_at: z.number(),
    finished_at: z.number(),
    duration_ms: z.number(),
    finding_count: z.number().openapi({ description: 'Findings the run reported.' }),
    new_count: z.number(),
    reopened_count: z.number(),
    fixed_count: z.number(),
    tool_version: z.string().nullable(),
    error: z.string().nullable().openapi({ description: 'Why the run failed (status failed).' }),
    unavailable_reason: z
      .string()
      .nullable()
      .openapi({ description: 'Why the engine could not run here (status unavailable).' }),
    not_evaluated: z
      .array(z.object({ ruleId: z.string(), reason: z.string() }))
      .openapi({ description: 'Rules the run could not evaluate (e.g. a denied AWS call).' }),
  }),
);

const CategoryRunsSchema = z.object({
  enabled: z.boolean().openapi({
    description:
      'Whether scheduled and push scans include this category (securityScan.categories, with cloud on by default only when an AWS monitoring profile is designated). On a self-running project every category is on unless turned off.',
  }),
  latest: z
    .array(SecurityScanRunSchema)
    .openapi({ description: 'Latest run of each scanner in this category.' }),
});

export const SecurityRunsResponseSchema = registerComponent(
  'SecurityScanRuns',
  z.object({
    inProgress: ScanInProgressSchema.nullable().openapi({
      description: 'The scan running for the project now, or null.',
    }),
    categories: z.object({
      dependency: CategoryRunsSchema,
      secret: CategoryRunsSchema,
      code: CategoryRunsSchema,
      iac: CategoryRunsSchema,
      cloud: CategoryRunsSchema,
      live_site: CategoryRunsSchema.optional(),
    }),
    tools: z
      .array(
        z.object({
          engine: z.string(),
          categories: z.array(FindingCategorySchema),
          available: z.boolean(),
          version: z.string().nullable(),
          reason: z.string().nullable(),
        }),
      )
      .openapi({
        description:
          'Engine availability on this Hub: scanner binaries present, and for aws an AWS monitoring profile configured. A category with several engines (iac: trivy, zizmor, opengrep) lists each.',
      }),
  }),
);

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/security-audit/findings',
  tags: ['Projects'],
  summary: 'List security findings for a project',
  description:
    'Returns dependency findings and secret / code / IaC / cloud scanner findings in one list, each with a `category`. Filter with `status` (open / fixed / dismissed) and `category`. `openCounts` stays the open dependency count by severity; `countsByCategory` has open counts for every category.',
  request: {
    params: z.object({ projectId: z.string() }),
    query: FindingsQuerySchema,
  },
  responses: {
    200: { description: 'Findings + severity counts.', content: jsonContent(FindingsListSchema) },
    400: { description: 'Invalid status or category filter.', content: jsonContent(ErrorResponse) },
    404: { description: 'Unknown project.', content: jsonContent(ErrorResponse) },
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/security-audit/scan',
  tags: ['Projects'],
  summary: 'Run a security scan now',
  description:
    'Without `categories`: the synchronous dependency scan. Scans the Hub-hosted repo (default branch unless `ref` is given): parses npm lockfiles (`package-lock.json`, `npm-shrinkwrap.json`) and Python/PyPI lockfiles (`requirements.txt` plus common `*requirements*.txt` variants, `poetry.lock`, `Pipfile.lock`), queries the OSV advisory database, persists findings with de-dupe, and opens a kanban card for genuinely new findings. Persistence is restricted to the default-branch tip: scanning any other `ref` is a read-only dry run (`dryRun: true`, nothing written).\n\nWith `categories`: starts a full scan of those categories (dependency, secret, code, iac, cloud) in the background and answers 202. The secret, code and IaC scanners share one export of the default-branch tip; each scanner records a run (see `GET .../security-audit/runs`), and one card opens per scan for its new or reopened dependency findings and high/critical scanner findings (the dependency scan opens no separate card here). A `security_scan_update` websocket event (`state`: started, finished) is sent with the run group id.\n\nOne scan runs per project at a time across manual, scheduled and push triggers: 409 while one runs. Requires gitHost: agenthub (a cloud-only scan does not) and the Admin role.',
  request: {
    params: z.object({ projectId: z.string() }),
    body: {
      required: false,
      content: jsonContent(ScanRequestSchema),
    },
  },
  responses: {
    200: { description: 'Dependency scan summary.', content: jsonContent(ScanResultSchema) },
    202: { description: 'Full scan started.', content: jsonContent(ScanStartedSchema) },
    400: {
      description: 'Invalid request body, or the requested ref does not resolve.',
      content: jsonContent(ErrorResponse),
    },
    403: { description: 'Caller lacks the Admin role.', content: jsonContent(ErrorResponse) },
    404: { description: 'Unknown project.', content: jsonContent(ErrorResponse) },
    409: {
      description:
        'A scan is already running, the project is not Hub-hosted, or the repo is empty.',
      content: jsonContent(ScanBusySchema),
    },
    500: { description: 'Scan failed.', content: jsonContent(ErrorResponse) },
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/security-audit/runs',
  tags: ['Projects'],
  summary: 'Latest security scan runs and engine availability',
  description:
    'For each category (dependency, secret, code, iac, cloud): whether automatic scans include it and the latest run of each of its scanners (status, timing, counts, tool version, error or unavailable reason, rules not evaluated). Also the scan in progress, if any, and which engines can run on this Hub.',
  request: { params: z.object({ projectId: z.string() }) },
  responses: {
    200: {
      description: 'Runs and availability.',
      content: jsonContent(SecurityRunsResponseSchema),
    },
    404: { description: 'Unknown project.', content: jsonContent(ErrorResponse) },
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/security-audit/findings/{id}/fix',
  tags: ['Projects'],
  summary: 'Dispatch an agent session to resolve a finding',
  description:
    "For a dependency finding: dispatches an agent session to resolve the project's open dependency findings (not just the clicked row — the session fixes them all in one branch → one PR). The agent bumps each package to its fixed version, re-resolves the lockfile with the real package manager, and runs the tests; Finalize opens the PR at session end. Works for any ecosystem (npm + pip). Idempotent: if a security-fix session is already running for the project, the existing one is returned (200, reused:true) instead of starting a duplicate. For a secret, code or IaC scanner finding: starts a dev-agent session on a new worktree for that one finding and links it to a new kanban card (`cardId`); a secret finding's prompt carries only the masked match and states that a human must rotate the credential. A cloud finding is refused with 409 and `guidance` on fixing it in AWS. Requires gitHost: agenthub, the Admin role, an open finding, and an eligible agent on the roster.",
  request: {
    params: z.object({ projectId: z.string(), id: z.string() }),
  },
  responses: {
    200: {
      description: 'An already-running fix session was reused (reused:true).',
      content: jsonContent(FixSessionResultSchema),
    },
    201: {
      description: 'A new session was dispatched to resolve the findings.',
      content: jsonContent(FixSessionResultSchema),
    },
    403: { description: 'Caller lacks the Admin role.', content: jsonContent(ErrorResponse) },
    404: { description: 'Unknown project or finding.', content: jsonContent(ErrorResponse) },
    409: {
      description:
        'Project is not Hub-hosted, the finding is not open, the finding is a cloud finding (fixed in AWS; `guidance` says how), a scanner finding was clicked in a workflow project (no worktree to isolate the fix), or no eligible agent is available.',
      content: jsonContent(CloudFixRefusalSchema),
    },
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/security-audit/fix',
  tags: ['Projects'],
  summary: 'Dispatch agent sessions to resolve all findings, by category and severity',
  description:
    'Dispatches one agent session per requested category (dependencies only when `categories` is omitted) to resolve its open findings, optionally narrowed to a severity threshold (`high` = critical AND high; omit to include all). Finalize opens each PR. `sessions` lists what was started, `skipped` what could not be. Idempotent: an already-running fix session for the category is reused (200, reused:true) rather than duplicated. Requires gitHost: agenthub and the Admin role. Returns 201 with a newly-dispatched session, or 200 when a session was reused or no finding matched the threshold (null session).',
  request: {
    params: z.object({ projectId: z.string() }),
    body: { required: false, content: jsonContent(BatchFixRequestSchema) },
  },
  responses: {
    200: {
      description:
        'An already-running session was reused (reused:true), or no finding matched the threshold (null session).',
      content: jsonContent(BatchFixResultSchema),
    },
    201: {
      description: 'A new session was dispatched to resolve the findings.',
      content: jsonContent(BatchFixResultSchema),
    },
    400: {
      description: 'Invalid request body (e.g. an unknown key or bad minSeverity).',
      content: jsonContent(ErrorResponse),
    },
    403: { description: 'Caller lacks the Admin role.', content: jsonContent(ErrorResponse) },
    404: { description: 'Unknown project.', content: jsonContent(ErrorResponse) },
    409: {
      description:
        'Project is not Hub-hosted, or no requested category with findings could start a session.',
      content: jsonContent(ErrorResponse),
    },
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/security-audit/findings/{id}/dismiss',
  tags: ['Projects'],
  summary: 'Dismiss a dependency or scanner finding',
  description:
    'Marks a finding dismissed; `id` may name a dependency or a scanner finding. For a dependency finding, `suppress` (default true) records a suppression so the advisory stays dismissed on future re-scans and is excluded from card generation. A scanner finding stays dismissed across re-scans and stores `reason` on the row. Requires the Admin role.',
  request: {
    params: z.object({ projectId: z.string(), id: z.string() }),
    body: { required: false, content: jsonContent(DismissRequestSchema) },
  },
  responses: {
    200: { description: 'Updated finding.', content: jsonContent(AnyFindingSchema) },
    400: {
      description: 'Invalid request body (e.g. an unknown key).',
      content: jsonContent(ErrorResponse),
    },
    403: { description: 'Caller lacks the Admin role.', content: jsonContent(ErrorResponse) },
    404: { description: 'Unknown project or finding.', content: jsonContent(ErrorResponse) },
  },
});

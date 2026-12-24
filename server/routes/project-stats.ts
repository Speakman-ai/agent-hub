/**
 * Per-project Stats page read surface.
 *
 * Serves daily / weekly / monthly time series for six product metrics
 * (PRs merged, support tickets resolved, tickets made, tickets completed,
 * epics completed, model most used) and the Finalize outcome ledger. Mounted behind authMiddleware + the
 * project visibility gate like every other `/api/projects/:projectId/*`
 * router. Aggregation lives in ../project-stats.ts; the completion/resolution
 * timestamps it reads are maintained by the triggers in ../stats-completion.ts.
 */

import { Router, type Request, type Response } from 'express';
import type { Project, RouteDeps } from '../types.js';
import { getDb } from '../db.js';
import { z, registerPath } from '../openapi/registry.js';
import {
  computeProjectStats,
  normalizeBucketCount,
  STAT_GRANULARITIES,
  type StatGranularity,
} from '../project-stats.js';
import {
  computeQualityStats,
  normalizeQualityMonths,
  QUALITY_MONTHS_MAX,
} from '../agent-quality-stats.js';
import {
  computePipelineStats,
  normalizePipelineMonths,
  PIPELINE_MONTHS_MAX,
  PIPELINE_TOP_INFRA_REASONS,
} from '../pipeline-stats.js';
import { computeSessionHistory, normalizeSessionHistoryLimit } from '../project-session-history.js';
import { parseRange } from '../finalize/metrics.js';
import {
  aggregateOutcomes,
  isOutcomeGroupBy,
  isOutcomeRunResult,
  loadOutcomeLedger,
  loadOutcomeRuns,
  OUTCOME_GROUP_BYS,
  OUTCOME_RUN_RESULTS,
  OUTCOME_RUNS_DEFAULT_LIMIT,
  OUTCOME_RUNS_MAX_LIMIT,
  OUTCOME_TOP_N,
} from '../finalize/outcomes-report.js';
import type { AuthenticatedRequest } from '../auth.js';
import {
  callerCanReadAllSessions,
  createOwnerNameResolver,
  resolveOwnerUserId,
} from '../session-ownership.js';

const jsonContent = <T extends z.ZodTypeAny>(schema: T) => ({
  'application/json': { schema },
});

const ErrorResponse = z.object({ error: z.string() });

const GranularitySchema = z.enum(['day', 'week', 'month']);

const StatBucketSchema = z.object({
  start: z.string(),
  label: z.string(),
});

const SeriesSchema = z.object({
  prs_merged: z.array(z.number().int()),
  support_tickets_resolved: z.array(z.number().int()),
  tickets_made: z.array(z.number().int()),
  tickets_completed: z.array(z.number().int()),
  epics_completed: z.array(z.number().int()),
});

const TotalsSchema = z.object({
  prs_merged: z.number().int(),
  support_tickets_resolved: z.number().int(),
  tickets_made: z.number().int(),
  tickets_completed: z.number().int(),
  epics_completed: z.number().int(),
});

const ProjectStatsResponseSchema = z.object({
  granularity: GranularitySchema,
  buckets: z.array(StatBucketSchema),
  series: SeriesSchema,
  totals: TotalsSchema,
  model_usage: z.array(z.object({ model: z.string(), count: z.number().int() })),
  top_model: z.string().nullable(),
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/stats',
  tags: ['Projects'],
  summary: 'Per-project product metrics over time',
  description:
    'Daily / weekly / monthly time series for PRs merged, support tickets resolved, tickets made, tickets completed, epics completed, and model usage. Completion metrics use the completed_at / resolved_at timestamps maintained by DB triggers.',
  request: {
    params: z.object({ projectId: z.string() }),
    query: z.object({
      granularity: GranularitySchema.optional(),
      buckets: z.coerce.number().int().optional(),
    }),
  },
  responses: {
    200: {
      description: 'Project stats time series.',
      content: jsonContent(ProjectStatsResponseSchema),
    },
    404: { description: 'Unknown project.', content: jsonContent(ErrorResponse) },
    500: { description: 'Stats could not be read.', content: jsonContent(ErrorResponse) },
  },
});

const SessionHistoryRowSchema = z.object({
  session_id: z.string(),
  agent_id: z.string(),
  title: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
  card: z
    .object({
      id: z.string(),
      short_id: z.number().int().nullable(),
      card_prefix: z.string().nullable(),
      title: z.string(),
    })
    .nullable(),
  pr: z
    .object({
      number: z.number().int().nullable(),
      url: z.string(),
      title: z.string().nullable(),
      status: z.string().nullable(),
    })
    .nullable(),
  review_rounds: z.number().int(),
  finalize_review_rounds: z.number().int(),
  pr_reviews: z.number().int(),
  ci_rounds: z.number().int(),
  ship_seconds: z.number().int().nullable(),
  shipped_via: z.enum(['merged', 'pushed']).nullable(),
  shipped_at: z.string().nullable(),
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/stats/sessions',
  tags: ['Projects'],
  summary: 'Recent work-session history for the Stats page',
  description:
    'Most recently updated sessions of the project that have a linked card, a PR, or a Finalize run. Each row carries the linked card, the linked PR, review rounds (in-hub Finalize review rounds plus formal native-PR reviews), CI rounds (distinct Finalize rounds that executed CI jobs), and time to ship (seconds from the first user prompt to the PR merge, or to the latest push when unmerged; null when the session never pushed code).',
  request: {
    params: z.object({ projectId: z.string() }),
    query: z.object({ limit: z.coerce.number().int().optional() }),
  },
  responses: {
    200: {
      description: 'Session history rows, newest first.',
      content: jsonContent(z.object({ sessions: z.array(SessionHistoryRowSchema) })),
    },
    404: { description: 'Unknown project.', content: jsonContent(ErrorResponse) },
    500: { description: 'History could not be read.', content: jsonContent(ErrorResponse) },
  },
});

const QualityStatsResponseSchema = z.object({
  buckets: z.array(StatBucketSchema).openapi({ description: 'UTC months, oldest first.' }),
  reverts: z.object({
    default_branch: z.string().nullable(),
    history_available: z.boolean().openapi({
      description:
        'False when no git history could be read (no hosted repo and no project checkout); revert counts are then all zero.',
    }),
    merged_source: z.enum(['native_prs', 'merge_commits', 'none']).openapi({
      description:
        '`native_prs`: merged Hub PR rows into the default branch. `merge_commits`: first-parent merge commits, used only when the project has no native PR rows.',
    }),
    reverts: z.array(z.number().int()).openapi({
      description:
        'Rollbacks of commits already on the default branch, per month of the default-branch commit that brought the revert in. A revert is a commit whose subject starts with `Revert "` or whose body has `This reverts commit <sha>`; it is resolved to the commit it undoes (by sha, else by the quoted title) and counts once per target and integration commit, so a revert PR whose merge message repeats the revert counts once. Reverts of feature-branch-only commits are not counted.',
    }),
    merged_prs: z.array(z.number().int()),
    revert_rate: z.array(z.number().nullable()).openapi({
      description:
        '`reverts / merged_prs` per month; null when no PR merged that month or no git history could be read.',
    }),
    total_reverts: z.number().int(),
    total_merged_prs: z.number().int(),
  }),
  corrections: z.object({
    shipped_cumulative: z.array(z.number().int()).openapi({
      description: 'Correction checks whose session merged, running total at each month end.',
    }),
    started_cumulative: z.array(z.number().int()).openapi({
      description: 'Every correction check ever started (shipped or not), running total.',
    }),
    shipped_total: z.number().int(),
    started_total: z.number().int(),
    shipped_without_rule_name: z.number().int(),
  }),
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/stats/quality',
  tags: ['Projects'],
  summary: 'Revert rate and corrections turned into checks, per month',
  description:
    'Monthly revert rate on the default branch next to merged PR count, and the cumulative count of correction checks. Revert rate only counts rollbacks, so it undercounts bugs. Git history is read from the hosted bare repo or the project checkout and cached per branch head.',
  request: {
    params: z.object({ projectId: z.string() }),
    query: z.object({
      months: z.coerce
        .number()
        .int()
        .optional()
        .openapi({ description: `Defaults to 12, at most ${QUALITY_MONTHS_MAX}.` }),
    }),
  },
  responses: {
    200: { description: 'Quality series.', content: jsonContent(QualityStatsResponseSchema) },
    404: { description: 'Unknown project.', content: jsonContent(ErrorResponse) },
    500: { description: 'Stats could not be read.', content: jsonContent(ErrorResponse) },
  },
});

const PipelineStatsResponseSchema = z.object({
  months: z.number().int(),
  since: z
    .string()
    .openapi({ description: 'Window start (UTC `YYYY-MM-DD`), first day of the oldest month.' }),
  commits: z.object({
    default_branch: z.string().nullable(),
    history_available: z.boolean().openapi({
      description: 'False when no git history could be read; commit counts are then zero.',
    }),
    total: z
      .number()
      .int()
      .openapi({ description: 'First-parent commits on the default branch in the window.' }),
    agent: z.number().int().openapi({
      description:
        'The message has a Co-Authored-By trailer naming an AI engine, a `Generated with [Claude|Cursor|Codex|Gemini` footer or an `agent-hub/<agent>/session-<id>` branch name, or the commit merged a Hub PR from such a session branch. The author email is ignored: native merges are always authored `agent-hub@localhost`.',
    }),
    unmarked: z.number().int().openapi({
      description:
        'No agent marker. An upper bound on hand-written work: some engines commit without a trailer.',
    }),
    automation: z
      .number()
      .int()
      .openapi({ description: 'Bot authors (`[bot]`) and the release and mirror bots.' }),
  }),
  pull_requests: z.object({
    merged: z
      .number()
      .int()
      .openapi({ description: 'Hub PRs merged in the window, any base branch.' }),
    closed_unmerged: z
      .number()
      .int()
      .openapi({ description: 'Hub PRs closed without merging in the window.' }),
  }),
  review: z.object({
    sessions: z.number().int().openapi({
      description:
        'Sessions (or sessionless runs) whose first Finalize review round falls in the window.',
    }),
    first_round_approved: z
      .number()
      .int()
      .openapi({ description: 'Of those, approved on the first round.' }),
    rounds: z.number().int().openapi({ description: 'Review rounds in the window.' }),
    changes_requested_rounds: z.number().int(),
  }),
  finalize: z.object({
    runs: z.number().int().openapi({ description: 'Finalize runs started in the window.' }),
    infra_error: z.number().int(),
    timed_out: z.number().int(),
    top_infra_reasons: z.array(z.object({ reason: z.string(), count: z.number().int() })).openapi({
      description: `Most common \`infra_error\` failure reasons, at most ${PIPELINE_TOP_INFRA_REASONS}. An interruption superseded by an automatic re-run is grouped with the plain interruption.`,
    }),
  }),
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/stats/pipeline',
  tags: ['Projects'],
  summary: 'Agent authorship, PR merge, review and Finalize infra numbers',
  description:
    'Window totals for the pipeline panel: authorship of first-parent default-branch commits (agent, no agent marker, automation), PRs merged vs closed unmerged, Finalize review first-round approval, and Finalize infra errors and timeouts with the top failure reasons.',
  request: {
    params: z.object({ projectId: z.string() }),
    query: z.object({
      months: z.coerce
        .number()
        .int()
        .optional()
        .openapi({ description: `Defaults to 12, at most ${PIPELINE_MONTHS_MAX}.` }),
    }),
  },
  responses: {
    200: { description: 'Pipeline totals.', content: jsonContent(PipelineStatsResponseSchema) },
    404: { description: 'Unknown project.', content: jsonContent(ErrorResponse) },
    500: { description: 'Stats could not be read.', content: jsonContent(ErrorResponse) },
  },
});

const OutcomeStatsShape = {
  runs: z.number().int().openapi({ description: 'Completed Finalize runs in the window.' }),
  passed: z.number().int().openapi({
    description: 'Runs that ended `pushed`, `succeeded` or `ready_to_push`.',
  }),
  failed: z
    .number()
    .int()
    .openapi({ description: 'Runs that ended in any other non-cancelled status.' }),
  cancelled: z.number().int(),
  pass_rate: z.number().nullable().openapi({
    description:
      '`passed / (runs - cancelled)` in 0..1; null when no run settled, never a division by zero.',
  }),
  mean_fix_rounds: z.number().nullable().openapi({
    description: 'Mean fix dispatches per run; null when no run recorded a count.',
  }),
  review_findings: z.number().int().openapi({
    description: 'Reviewer findings across every review round of the counted runs.',
  }),
  top_review_categories: z
    .array(z.object({ category: z.string(), count: z.number().int() }))
    .openapi({ description: `Most frequent finding categories, at most ${OUTCOME_TOP_N}.` }),
  tool_errors: z.number().int().openapi({ description: 'Tool errors attributed to this group.' }),
  top_tool_errors: z
    .array(z.object({ tool: z.string(), count: z.number().int() }))
    .openapi({ description: `Tools with the most errors, at most ${OUTCOME_TOP_N}.` }),
};

const OutcomeGroupSchema = z.object({
  key: z.string().nullable().openapi({
    description:
      'Agent id, model, or card label depending on `group_by`. Null means the attribute was unknown (no agent, no model, or no card labels).',
  }),
  ...OutcomeStatsShape,
});

const OutcomesResponseSchema = z.object({
  project_id: z.string(),
  group_by: z.enum(OUTCOME_GROUP_BYS),
  range: z.object({
    from_ms: z.number().int(),
    to_ms: z.number().int(),
    from_iso: z.string(),
    to_iso: z.string(),
  }),
  totals: z.object(OutcomeStatsShape).openapi({
    description: 'Whole-window figures. Each run, finding and tool error counts once here.',
  }),
  unattributed_tool_errors: z.number().int().openapi({
    description:
      'Tool errors counted in `totals` but in no group: under `model` / `label`, errors from sessions without a run in the window. Always 0 for `agent`.',
  }),
  groups: z.array(OutcomeGroupSchema).openapi({
    description:
      'One entry per group, most runs first. Can be empty while `totals.tool_errors` is positive (see `unattributed_tool_errors`).',
  }),
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/outcomes',
  tags: ['Projects'],
  summary: 'Finalize run outcomes grouped by agent, model, or card label',
  description: [
    'Reads the outcome ledger: one summary per completed Finalize run, reviewer findings from every review round, and recorded tool errors.',
    '',
    'Card labels are a comma-separated list on the card. With `group_by=label` a run counts once under each of its labels, so group figures can add up to more than `totals`.',
    '',
    'Tool errors group by their own agent under `group_by=agent`. Under `model` and `label` they are attributed through the session of a run in the window; errors from other sessions only count in `totals`.',
  ].join('\n'),
  request: {
    params: z.object({ projectId: z.string() }),
    query: z.object({
      range: z.string().optional().openapi({
        description:
          'Relative window ending now (`7d`, `24h`, `90d`) or `<isoFrom>..<isoTo>` half-open interval. Defaults to `30d`; at most one year.',
      }),
      group_by: z
        .enum(OUTCOME_GROUP_BYS)
        .optional()
        .openapi({ description: 'Defaults to `agent`.' }),
    }),
  },
  responses: {
    200: {
      description: 'Outcome figures for the window.',
      content: jsonContent(OutcomesResponseSchema),
    },
    400: {
      description: '`invalid_range` or `invalid_group_by`.',
      content: jsonContent(ErrorResponse),
    },
    404: { description: 'Unknown project.', content: jsonContent(ErrorResponse) },
    500: { description: 'Outcomes could not be read.', content: jsonContent(ErrorResponse) },
  },
});

const OutcomeRunSchema = z.object({
  run_id: z.string(),
  session_id: z.string().nullable(),
  session_name: z.string().nullable().openapi({
    description: 'Null for a run with no session, or once the session row has been purged.',
  }),
  session_owner_user_id: z.string().nullable().openapi({
    description:
      'Owner of the session the run finalized. Null for a run with no session or an unowned session.',
  }),
  session_owner_name: z.string().nullable().openapi({
    description: "The owner's username, or null when there is no owner or the user is unknown.",
  }),
  agent_id: z.string().nullable(),
  card_id: z.string().nullable(),
  branch: z.string().nullable(),
  pr_url: z.string().nullable(),
  outcome: z.enum(OUTCOME_RUN_RESULTS).openapi({
    description:
      '`passed` for a green run (pushed, succeeded, ready_to_push); `changes_requested` for a run that did not pass on a reviewer rejection; otherwise `failed` or `cancelled`.',
  }),
  final_status: z.string().openapi({ description: 'Raw finalize_runs status at completion.' }),
  reviewer_verdict: z.string().nullable(),
  failure_reason: z.string().nullable(),
  fix_round_count: z.number().int().nullable(),
  review_rounds: z
    .array(
      z.object({
        round: z.number().int(),
        verdict: z.string(),
        finding_count: z.number().int(),
        created_at: z.number().int().openapi({ description: 'Unix ms.' }),
      }),
    )
    .openapi({
      description: 'Every reviewer pass of the run, first round first. Empty when none ran.',
    }),
  started_at: z.number().int().nullable().openapi({ description: 'Unix ms.' }),
  ended_at: z.number().int().nullable().openapi({ description: 'Unix ms.' }),
  completed_at: z.number().int().openapi({ description: 'Unix ms the outcome was recorded.' }),
});

const OutcomeRunsResponseSchema = z.object({
  project_id: z.string(),
  range: z.object({
    from_ms: z.number().int(),
    to_ms: z.number().int(),
    from_iso: z.string(),
    to_iso: z.string(),
  }),
  scope: z.enum(['all', 'own']).openapi({
    description:
      '`all` for org Admins/Owners and the break-glass API key; `own` limits the list to runs of sessions the caller owns.',
  }),
  truncated: z.boolean().openapi({ description: 'More runs matched than `limit`.' }),
  runs: z.array(OutcomeRunSchema),
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/outcomes/runs',
  tags: ['Projects'],
  summary: 'Finalize runs in a window, one row per run',
  description: [
    'Lists the runs behind `/outcomes` newest first, each with its session, session owner, agent, outcome, fix rounds, reviewer verdict per round and timestamps.',
    '',
    'Org Admins/Owners and the break-glass API key see every run, and can read each listed session through `/api/sessions/{sessionId}/messages`. Other callers see only runs of sessions they own.',
  ].join('\n'),
  request: {
    params: z.object({ projectId: z.string() }),
    query: z.object({
      range: z.string().optional().openapi({
        description: 'Same syntax as `/outcomes`. Defaults to `30d`.',
      }),
      outcome: z.enum(OUTCOME_RUN_RESULTS).optional(),
      limit: z.coerce
        .number()
        .int()
        .min(1)
        .max(OUTCOME_RUNS_MAX_LIMIT)
        .optional()
        .openapi({ description: `Defaults to ${OUTCOME_RUNS_DEFAULT_LIMIT}.` }),
    }),
  },
  responses: {
    200: { description: 'Runs in the window.', content: jsonContent(OutcomeRunsResponseSchema) },
    400: {
      description: '`invalid_range`, `invalid_outcome` or `invalid_limit`.',
      content: jsonContent(ErrorResponse),
    },
    404: { description: 'Unknown project.', content: jsonContent(ErrorResponse) },
    500: { description: 'Runs could not be read.', content: jsonContent(ErrorResponse) },
  },
});

export default function createProjectStatsRoutes(deps: RouteDeps): Router {
  const router = Router();

  const findProjectOr404 = (req: Request, res: Response): Project | null => {
    const project = deps.findProject(req.params.projectId as string);
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return null;
    }
    return project;
  };

  router.get('/api/projects/:projectId/stats', (req: Request, res: Response) => {
    const project = findProjectOr404(req, res);
    if (!project) return;

    const granularityRaw =
      typeof req.query.granularity === 'string' ? req.query.granularity : 'day';
    const granularity: StatGranularity = (STAT_GRANULARITIES as readonly string[]).includes(
      granularityRaw,
    )
      ? (granularityRaw as StatGranularity)
      : 'day';

    const bucketsRaw = Number.parseInt((req.query.buckets as string) || '', 10);
    const count = normalizeBucketCount(
      granularity,
      Number.isFinite(bucketsRaw) ? bucketsRaw : undefined,
    );

    const agentIds = deps
      .allAgents()
      .filter((a) => a.projectId === project.id)
      .map((a) => a.id);

    try {
      const stats = computeProjectStats(getDb(), {
        projectId: project.id,
        agentIds,
        granularity,
        count,
        now: new Date(),
      });
      res.json(stats);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to read project stats',
      });
    }
  });

  router.get('/api/projects/:projectId/stats/sessions', (req: Request, res: Response) => {
    const project = findProjectOr404(req, res);
    if (!project) return;
    const limitRaw = Number.parseInt((req.query.limit as string) || '', 10);
    const limit = normalizeSessionHistoryLimit(Number.isFinite(limitRaw) ? limitRaw : undefined);
    const agentIds = deps
      .allAgents()
      .filter((a) => a.projectId === project.id)
      .map((a) => a.id);
    try {
      res.json({
        sessions: computeSessionHistory(getDb(), { projectId: project.id, agentIds, limit }),
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to read session history',
      });
    }
  });

  router.get('/api/projects/:projectId/stats/quality', async (req: Request, res: Response) => {
    const project = findProjectOr404(req, res);
    if (!project) return;
    const monthsRaw = Number.parseInt((req.query.months as string) || '', 10);
    try {
      res.json(
        await computeQualityStats(getDb(), {
          project,
          months: normalizeQualityMonths(Number.isFinite(monthsRaw) ? monthsRaw : undefined),
          now: new Date(),
        }),
      );
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to read quality stats',
      });
    }
  });

  router.get('/api/projects/:projectId/stats/pipeline', async (req: Request, res: Response) => {
    const project = findProjectOr404(req, res);
    if (!project) return;
    const monthsRaw = Number.parseInt((req.query.months as string) || '', 10);
    try {
      res.json(
        await computePipelineStats(getDb(), {
          project,
          months: normalizePipelineMonths(Number.isFinite(monthsRaw) ? monthsRaw : undefined),
          now: new Date(),
        }),
      );
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to read pipeline stats',
      });
    }
  });

  router.get('/api/projects/:projectId/outcomes', (req: Request, res: Response) => {
    const project = findProjectOr404(req, res);
    if (!project) return;
    const range = parseRange(typeof req.query.range === 'string' ? req.query.range : '30d');
    if (!range) return res.status(400).json({ error: 'invalid_range' });
    const groupByRaw = req.query.group_by ?? 'agent';
    if (!isOutcomeGroupBy(groupByRaw)) return res.status(400).json({ error: 'invalid_group_by' });
    try {
      const ledger = loadOutcomeLedger(getDb(), { projectId: project.id, ...range });
      res.json({
        project_id: project.id,
        group_by: groupByRaw,
        range: {
          from_ms: range.fromMs,
          to_ms: range.toMs,
          from_iso: new Date(range.fromMs).toISOString(),
          to_iso: new Date(range.toMs).toISOString(),
        },
        ...aggregateOutcomes(ledger, groupByRaw),
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to read outcomes',
      });
    }
  });

  router.get('/api/projects/:projectId/outcomes/runs', (req: Request, res: Response) => {
    const project = findProjectOr404(req, res);
    if (!project) return;
    const range = parseRange(typeof req.query.range === 'string' ? req.query.range : '30d');
    if (!range) return res.status(400).json({ error: 'invalid_range' });
    const outcome = req.query.outcome;
    if (outcome !== undefined && !isOutcomeRunResult(outcome)) {
      return res.status(400).json({ error: 'invalid_outcome' });
    }
    let limit: number | undefined;
    if (req.query.limit !== undefined) {
      limit = Number(req.query.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > OUTCOME_RUNS_MAX_LIMIT) {
        return res.status(400).json({ error: 'invalid_limit' });
      }
    }
    const authReq = req as AuthenticatedRequest;
    const seeAll = callerCanReadAllSessions(authReq);
    try {
      const { runs, truncated } = loadOutcomeRuns(getDb(), {
        projectId: project.id,
        ...range,
        ...(seeAll ? {} : { ownerUserId: resolveOwnerUserId(authReq) }),
        outcome,
        limit,
      });
      const ownerName = createOwnerNameResolver();
      res.json({
        project_id: project.id,
        range: {
          from_ms: range.fromMs,
          to_ms: range.toMs,
          from_iso: new Date(range.fromMs).toISOString(),
          to_iso: new Date(range.toMs).toISOString(),
        },
        scope: seeAll ? 'all' : 'own',
        truncated,
        runs: runs.map((run) => ({
          ...run,
          session_owner_name: ownerName(run.session_owner_user_id),
        })),
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to read outcome runs',
      });
    }
  });

  return router;
}

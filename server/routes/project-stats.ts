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
import {
  computePipelineMetrics,
  loadPipelineFacts,
  parsePipelineWindow,
} from '../pipeline-metrics.js';
import {
  PIPELINE_ITEMS_DEFAULT_LIMIT,
  PIPELINE_ITEMS_MAX_LIMIT,
  pipelineItems,
} from '../pipeline-metrics-items.js';
import { listEscapedDefects } from '../signals/escaped-defects.js';
import { EscapedDefectLinkSchema } from './escaped-defects.openapi.js';
import { getOrgsDb } from '../orgs.js';
import { listUsers } from '../users-store.js';
import {
  NO_COST_DATA,
  NOT_ENOUGH_DATA,
  PIPELINE_BUCKETS,
  PIPELINE_FIGURES,
  PIPELINE_MIN_SAMPLE,
  type PipelineFigureKey,
  type PipelineItems,
  type PipelineStatsWithMetrics,
} from '../../shared/utils/pipelineMetrics.js';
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
import { getAuthRecord } from '../auth-store.js';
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

const count = (description: string) => z.number().int().openapi({ description });

/** The fields every figure has, with what its rate, numerator and denominator are. */
const figureShape = (rate: string, numerator: string, denominator: string) => ({
  rate: z
    .number()
    .nullable()
    .openapi({
      description: `${rate} Null when \`denominator\` is below ${PIPELINE_MIN_SAMPLE}; \`reason\` then says why.`,
    }),
  numerator: count(numerator),
  denominator: count(`Sample size: ${denominator}`),
  enough: z.boolean().openapi({
    description: `Whether \`denominator\` is at least ${PIPELINE_MIN_SAMPLE}. Without that there is no rate.`,
  }),
  reason: z
    .string()
    .nullable()
    .openapi({
      description: `Why \`rate\` is null: \`${NOT_ENOUGH_DATA}\`. Null when there is a rate.`,
    }),
});

const pipelineGroupShape = {
  merged_cards: count(
    'Cards with a change that merged in the window. Merges come from pull requests on this Hub and from GitHub and local merges the Hub saw; one without a card is not counted.',
  ),
  merged_changes: count(
    'Merges of those cards. More than `merged_cards` when a card merged twice. The first-pass rates count these.',
  ),
  unmerged_runs: count(
    'Finalize runs that ended in the window and led to no merge so far, with a run and its automatic infrastructure retries as one. They are in none of the figures.',
  ),
  review_first_pass: z
    .object({
      ...figureShape(
        'Share of merged changes that Finalize review approved in the first round.',
        'Merged changes whose first review round approved.',
        'merged changes with a review round.',
      ),
      excluded: z.object({
        not_reviewed: count('Merged changes without a recorded review round.'),
      }),
    })
    .openapi({
      description:
        'The first round over every Finalize run of the change, so a change that was rejected, fixed and finalized again is not a first pass. Differs from `review.first_round_approved`, which counts every session by the time of its first round, merged or not, and once for all of its merges.',
    }),
  ci_first_pass: z
    .object({
      ...figureShape(
        'Share of merged changes whose checks never failed because of the change.',
        'Merged changes without such a failure.',
        'merged changes with a check that ran, without those in `excluded`.',
      ),
      excluded: z.object({
        infra_error: count(
          'Merged changes with a run that got to the checks and ended with an infrastructure error, such as a lost runner, a full disk or a Hub restart.',
        ),
        no_checks: count('Merged changes for which no check ran.'),
      }),
    })
    .openapi({
      description:
        'A failure is a check job that failed at the end of a round. Not counted as one: a job that passed on the same commit later in the run, the last failure of a job that Finalize recorded as a recovered flake or as failing on the default branch already. Its failures on earlier commits count, since a fix can have come after them. Every other failed job counts, also when it was a flake that Finalize could not tell from a fix because the commit had changed. A job that passed on its own configured retry within a round leaves no trace and counts as passed. Runs without a history per round are judged by the last state of their steps.',
    }),
  qa_first_pass: z
    .object({
      ...figureShape(
        'Share of merged changes whose first QA round passed.',
        'Merged changes whose first QA round with a result passed, without a fix round before it.',
        'merged changes for which QA came to pass or fail.',
      ),
      excluded: z.object({
        qa_off: count(
          'Merged changes QA did not test: it was off, could not run for the project, or was stopped before a result.',
        ),
        nothing_to_test: count('Merged changes in which QA found nothing to test.'),
        not_verified: count('Merged changes QA tested without coming to pass or fail.'),
      }),
    })
    .openapi({ description: 'From the first QA round over every Finalize run of the change.' }),
  human_touches: z
    .object({
      ...figureShape(
        'Mean number of touches per merged card.',
        'Touches: `messages` plus `approvals`.',
        'merged cards whose sessions still exist.',
      ),
      messages: count(
        "User messages after the first in each of the card's sessions, before and after the merge.",
      ),
      approvals: count(
        "Approvals by a person: acceptance cases approved or marked as not needed (one per list), an agent's requests for approval that a person answered, and approving reviews on the pull request. Without accounts a review counts unless an agent signed it with its name.",
      ),
      median: z.number().nullable().openapi({
        description: 'Median number of touches per card. Null when `rate` is.',
      }),
      zero_touch_cards: count('Cards nobody touched.'),
      zero_touch_share: z.number().nullable().openapi({
        description: '`zero_touch_cards / denominator`. Null when `rate` is.',
      }),
      excluded: z.object({
        no_session: count('Merged cards without a session.'),
        session_deleted: count('Merged cards with a deleted session, whose messages are gone.'),
      }),
    })
    .openapi({
      description:
        "Messages the Hub wrote are left out: wake-ups of background commands, pollers and QA checks, messages, rulings and wake-ups of the epic manager, card briefs, resumes after a restart, and the answers to approval requests. Finalize's fix requests are system messages. In a project with the self-running option only messages marked as a person's count. Elsewhere the Hub's messages are known by their wording, so these count too: a message another agent sent over the API, and one a button wrote for the person who pressed it, such as Continue after a change of model. Pressing Push or Merge is not a touch. A session that worked on several cards counts for each.",
    }),
  escaped_defects: z
    .object({
      ...figureShape(
        'Defects per merged card. Above 1 when cards have several.',
        'Distinct production defects (signal cards, rollbacks, reverts) linked to a card that merged in the window, at high confidence or better, or confirmed by a person.',
        'merged cards.',
      ),
      cards_with_defects: count('Merged cards with at least one of those defects.'),
      provisional: z.boolean().openapi({
        description:
          'The window has merges of the last 14 days, or could have. A defect is linked up to 14 days after the merge, so the figure can still rise.',
      }),
    })
    .openapi({
      description:
        'By the time the card merged, not by when the defect showed. A defect linked to several cards counts once here, and once for each agent or period that has one of the cards. A link to a card whose merge the Hub did not see is left out.',
    }),
  cost_per_card: z
    .object({
      rate: z
        .number()
        .nullable()
        .openapi({
          description: `Mean cost of the model runs per merged card, in US dollars. Null when \`denominator\` is below ${PIPELINE_MIN_SAMPLE}.`,
        }),
      numerator: z.number().nullable().openapi({
        description:
          'US dollars spent in the sessions of those cards: what the engines reported, or else tokens at list price. A session shared by two cards is counted once. Null, not zero, when nothing was recorded.',
      }),
      denominator: count('Sample size: merged cards with a recorded cost.'),
      enough: z
        .boolean()
        .openapi({ description: `Whether \`denominator\` is at least ${PIPELINE_MIN_SAMPLE}.` }),
      reason: z
        .string()
        .nullable()
        .openapi({
          description: `Why \`rate\` is null: \`${NOT_ENOUGH_DATA}\`, or \`${NO_COST_DATA}\`.`,
        }),
      complete: z.boolean().openapi({
        description:
          'False when some model runs have no known cost, so the figure is a lower bound, and when there is no figure.',
      }),
      excluded: z.object({ no_cost_data: count('Merged cards without a recorded cost.') }),
    })
    .openapi({
      description:
        "Model runs in the card's sessions, with review rounds in them. Not the QA agent, which has sessions of its own.",
    }),
};

const PipelineMetricsSchema = z
  .object({
    window: z.object({
      since: z.string().openapi({ description: 'Start of the window (ISO), included.' }),
      until: z.string().openapi({ description: 'End of the window (ISO), excluded.' }),
      bucket: z.enum(PIPELINE_BUCKETS).openapi({ description: 'Period of one `series` entry.' }),
      min_sample: count('The denominator a figure needs for a rate.'),
      maturing_since: z.string().openapi({
        description: 'Merges from here on are younger than 14 days (ISO).',
      }),
    }),
    overall: z
      .object(pipelineGroupShape)
      .openapi({ description: 'The figures of the whole window.' }),
    by_agent: z
      .array(
        z.object({
          agent_id: z.string().nullable().openapi({
            description: 'The agent that built the change. Null when it is not known.',
          }),
          ...pipelineGroupShape,
        }),
      )
      .openapi({ description: 'The same per agent, most merged cards first.' }),
    series: z
      .array(
        z.object({
          start: z.string().openapi({ description: 'Start of the period (ISO), included.' }),
          end: z.string().openapi({ description: 'End of the period (ISO), excluded.' }),
          ...pipelineGroupShape,
        }),
      )
      .openapi({
        description:
          'The same per UTC day, week from Monday, or month, oldest first and without gaps. The window can cut the first and last short. A card that merged in two periods is in both.',
      }),
  })
  .openapi({
    description:
      'How the pipeline does, over merged changes by the time they merged. Computed on read.',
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
  pipeline: PipelineMetricsSchema,
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/stats/pipeline',
  tags: ['Projects'],
  summary: 'Agent authorship, PR merge, review and Finalize infra numbers, and pipeline metrics',
  description: [
    'Window totals for the pipeline panel: authorship of first-parent default-branch commits (agent, no agent marker, automation), PRs merged vs closed unmerged, Finalize review first-round approval, and Finalize infra errors and timeouts with the top failure reasons.',
    '',
    '`pipeline` says how often review, checks and QA pass the first time, how often a person steps in, how many defects escape to production, and what a merged card costs, in total, per agent and per period. `since`, `until` and `bucket` only change `pipeline`; without them it covers the same `months` as the rest.',
  ].join('\n'),
  request: {
    params: z.object({ projectId: z.string() }),
    query: z.object({
      months: z.coerce
        .number()
        .int()
        .optional()
        .openapi({ description: `Defaults to 12, at most ${PIPELINE_MONTHS_MAX}.` }),
      since: z.string().optional().openapi({
        description:
          'Start of the `pipeline` window, included: a UTC day (`YYYY-MM-DD`) or an ISO time with its zone. Defaults to the start of `months`.',
      }),
      until: z.string().optional().openapi({
        description:
          'End of the `pipeline` window, excluded, in the same form. Defaults to now, and is never later. The window can be 750 days long.',
      }),
      bucket: z.enum(PIPELINE_BUCKETS).optional().openapi({
        description: 'Period of one entry of `pipeline.series`. Defaults to `month`; at most 370.',
      }),
    }),
  },
  responses: {
    200: { description: 'Pipeline totals.', content: jsonContent(PipelineStatsResponseSchema) },
    400: {
      description:
        '`invalid_since`, `invalid_until`, `invalid_bucket`, `empty_window`, `window_too_long` or `too_many_buckets`.',
      content: jsonContent(ErrorResponse),
    },
    404: { description: 'Unknown project.', content: jsonContent(ErrorResponse) },
    500: { description: 'Stats could not be read.', content: jsonContent(ErrorResponse) },
  },
});

const PipelineItemsResponseSchema = z.object({
  figure: z.enum(PIPELINE_FIGURES),
  window: z.object({
    since: z.string().openapi({ description: 'Included (ISO).' }),
    until: z.string().openapi({ description: 'Excluded (ISO).' }),
  }),
  total: count('How many there are without `limit`. For escaped defects, distinct defects.'),
  items: z
    .array(
      z.object({
        card: z.object({
          id: z.string(),
          title: z.string(),
          short_id: z.number().int().nullable(),
          card_prefix: z.string().nullable(),
        }),
        agent_id: z.string().nullable().openapi({ description: 'The agent that built it.' }),
        merged_at: z.string(),
        pr_url: z.string(),
        pr_number: z.number().int().nullable(),
        run_id: z.string().nullable().openapi({
          description:
            'The Finalize run that was not a first pass. For the other figures, the last run of the change.',
        }),
        session: z.object({ id: z.string(), agent_id: z.string() }).nullable().openapi({
          description: 'The session of that run. Null when it was deleted.',
        }),
        touches: z
          .object({ messages: z.number().int(), approvals: z.number().int() })
          .nullable()
          .openapi({ description: 'Of the card. Null when its messages are gone.' }),
        cost_usd: z.number().nullable().openapi({
          description: "Recorded cost of the card's sessions in US dollars. Null when none is.",
        }),
      }),
    )
    .openapi({
      description:
        'First-pass figures: the merged changes that were not a first pass, newest first. Human touches and cost: the merged cards with any, highest first. Empty for escaped defects.',
    }),
  defects: z.array(EscapedDefectLinkSchema).openapi({
    description:
      'For `escaped_defects`: the links of the defects counted, the defect seen last first. A defect with several suspected cards has a link for each. Empty for other figures.',
  }),
}) satisfies z.ZodType<PipelineItems>;

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/stats/pipeline/items',
  tags: ['Projects'],
  summary: 'The changes, cards or defects behind a pipeline figure',
  description:
    'Read from the same facts as `pipeline` in `/stats/pipeline`, by the time of the merge, so the list matches the figure of the same window and agent.',
  request: {
    params: z.object({ projectId: z.string() }),
    query: z.object({
      figure: z.enum(PIPELINE_FIGURES),
      since: z.string().optional().openapi({ description: 'As in `/stats/pipeline`.' }),
      until: z.string().optional().openapi({ description: 'As in `/stats/pipeline`.' }),
      months: z.coerce.number().int().optional().openapi({ description: 'Without `since`.' }),
      agentId: z.string().optional().openapi({
        description:
          'Only what this agent built, as in `by_agent`. Empty: what an unknown agent built.',
      }),
      limit: z.coerce
        .number()
        .int()
        .min(1)
        .max(PIPELINE_ITEMS_MAX_LIMIT)
        .optional()
        .openapi({ description: `Defaults to ${PIPELINE_ITEMS_DEFAULT_LIMIT}.` }),
    }),
  },
  responses: {
    200: { description: 'What is behind it.', content: jsonContent(PipelineItemsResponseSchema) },
    400: {
      description:
        '`invalid_figure`, `invalid_limit`, `invalid_since`, `invalid_until`, `empty_window` or `window_too_long`.',
      content: jsonContent(ErrorResponse),
    },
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

/**
 * The names under which a pull request review of a person can be stored. Without
 * accounts everybody is `user`, or `local` in the desktop app. Once there are
 * accounts, `user` is the global API key, which only agents and scripts use.
 */
function personReviewerNames(): string[] {
  const names = listUsers().flatMap((user) => [user.username, user.id]);
  return getAuthRecord() ? [...names, 'local'] : [...names, 'local', 'user'];
}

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

  /** What a pipeline request asks for, or why it cannot be answered. */
  const readPipelineQuery = (query: Request['query'], bucket: unknown) => {
    const monthsRaw = Number.parseInt((query.months as string) || '', 10);
    const months = normalizePipelineMonths(Number.isFinite(monthsRaw) ? monthsRaw : undefined);
    const now = new Date();
    const { since, until } = query;
    return { months, now, window: parsePipelineWindow({ since, until, bucket }, { months, now }) };
  };
  const pipelineFactSources = (project: Project) => ({
    projectId: project.id,
    marksPersonMessages: Boolean(project.autonomy),
    orgsDb: getOrgsDb(),
    personNames: personReviewerNames(),
  });

  router.get('/api/projects/:projectId/stats/pipeline', async (req: Request, res: Response) => {
    const project = findProjectOr404(req, res);
    if (!project) return;
    const { months, now, window } = readPipelineQuery(req.query, req.query.bucket);
    if ('error' in window) return res.status(400).json({ error: window.error });
    try {
      // The active organization can change during a wait.
      const db = getDb();
      const facts = await loadPipelineFacts(db, { ...pipelineFactSources(project), window, now });
      const stats: PipelineStatsWithMetrics = {
        ...(await computePipelineStats(db, { project, months, now })),
        pipeline: computePipelineMetrics(facts, window, now),
      };
      res.json(stats);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to read pipeline stats',
      });
    }
  });

  router.get(
    '/api/projects/:projectId/stats/pipeline/items',
    async (req: Request, res: Response) => {
      const project = findProjectOr404(req, res);
      if (!project) return;
      const figure = req.query.figure as PipelineFigureKey;
      if (!PIPELINE_FIGURES.includes(figure)) {
        return res.status(400).json({ error: 'invalid_figure' });
      }
      const limit = Number(req.query.limit ?? PIPELINE_ITEMS_DEFAULT_LIMIT);
      if (!Number.isInteger(limit) || limit < 1 || limit > PIPELINE_ITEMS_MAX_LIMIT) {
        return res.status(400).json({ error: 'invalid_limit' });
      }
      const { now, window } = readPipelineQuery(req.query, undefined);
      if ('error' in window) return res.status(400).json({ error: window.error });
      const agentId = typeof req.query.agentId === 'string' ? req.query.agentId || null : undefined;
      try {
        // Both before a wait, during which the active organization can change.
        const db = getDb();
        const links =
          figure === 'escaped_defects' ? listEscapedDefects({ projectId: project.id }) : [];
        const facts = await loadPipelineFacts(db, { ...pipelineFactSources(project), window, now });
        res.json(pipelineItems(db, facts, { figure, window, agentId, limit, links }));
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to read pipeline items',
        });
      }
    },
  );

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

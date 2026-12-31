/**
 * Zod schemas + OpenAPI registrations for the finalize route group.
 *
 * Surface area at v0 is read-only: the side-panel UI inspects reviewer
 * threads tied to a finalize run, and the session view discovers its
 * most-recent run via a convenience lookup. There are no mutating
 * endpoints here — the orchestrator and the reviewer-dispatch helper
 * own every write to `finalize_runs` and `reviewer_threads`.
 */

import {
  ENGINE_START_FAILURE_KINDS,
  MACHINE_REVIEW_ENGINES,
} from '../../shared/utils/engineStartFailure.js';
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import { levelApprovalRequiredResponse } from './level-approval.openapi.js';
import { METRIC_NAMES } from '../finalize/metrics.js';
import { QA_VERDICTS } from '../qa-schema.js';
import { ACCEPTANCE_CASE_DECIDERS } from '../../shared/utils/acceptanceCases.js';
import {
  FINALIZE_QA_CASE_ORIGINS,
  FINALIZE_QA_CASE_RESULTS,
} from '../../shared/utils/finalizeQa.js';
import { QA_SCREEN_SIZES } from '../../shared/utils/qaScreenSize.js';
import { FINDING_REPLY_OUTCOMES } from '../finalize/finding-replies.js';

const FINALIZE_RUN_STATUSES = [
  'queued',
  'rebasing',
  'reviewing',
  'running',
  'dispatching',
  'pushing',
  'ready_to_push',
  'pushed',
  'succeeded',
  'failed',
  'timed_out',
  'infra_error',
  'cancelled',
  'stalled_no_response',
  'disputed',
] as const;

const FINALIZE_RUN_PHASES = ['rebase', 'review', 'tasks', 'qa', 'dispatching', 'push'] as const;

const TRIGGER_SOURCES = ['ui_button', 'agent_block'] as const;

const ReviewerVerdictEnum = z.enum(['approved', 'changes_requested']);

const FindingReplySchema = z.object({
  id: z.string(),
  kind: z.enum(['reply', 'dispute']).openapi({
    description: '`dispute`: the reply disputes the finding and gives the reason.',
  }),
  body: z.string(),
  author: z.string(),
  createdAt: z.number().int().openapi({ description: 'Unix millis.' }),
  outcome: z.enum(FINDING_REPLY_OUTCOMES).optional().openapi({
    description:
      'Absent on replies to an on-demand review finding, which no review pass weighs. What the review made of it. `pending`: no review pass has weighed it yet; it goes to the next one. `sent`: a plain reply the reviewer was shown. `withdrawn` / `upheld`: the reviewer dropped the disputed finding, or kept it and stopped the run as `disputed`. `not_sent`: the finding was settled or gone before a pass ran.',
  }),
});

export const ReviewerThreadComponent = registerComponent(
  'ReviewerThread',
  z
    .object({
      id: z.string(),
      run_id: z.string(),
      file_path: z.string(),
      /** 1-indexed start line in the head revision of `file_path`; null for file-level notes. */
      line_start: z.number().int().nullable(),
      /** 1-indexed end line; equal to `line_start` for single-line notes; null when `line_start` is null. */
      line_end: z.number().int().nullable(),
      body: z.string(),
      author: z.string(),
      created_at: z.number().int(),
      replies: z.array(FindingReplySchema).openapi({
        description: 'Replies and disputes people left on the finding, oldest first.',
      }),
    })
    .openapi({
      description:
        'One diff-anchored finding produced by the cold-eye reviewer agent during the review phase of a Finalize run.',
    }),
);

const EarlierFindingSchema = z
  .object({
    id: z.string(),
    file_path: z.string(),
    line_start: z.number().int().nullable(),
    line_end: z.number().int().nullable(),
    body: z.string(),
    round: z.number().int(),
    replies: z.array(FindingReplySchema),
  })
  .openapi({
    description:
      'A finding of an earlier review pass of the run that people replied to and the latest pass no longer shows, with those replies.',
  });

export const ReviewerThreadsResponseSchema = registerComponent(
  'ReviewerThreadsResponse',
  z
    .object({
      run_id: z.string(),
      reviewer_verdict: ReviewerVerdictEnum.nullable().openapi({
        description:
          'Reviewer verdict for the run (`approved` / `changes_requested`); `null` while the review phase is still pending.',
      }),
      threads: z.array(ReviewerThreadComponent),
      earlier_findings: z.array(EarlierFindingSchema).openapi({
        description:
          'Findings of earlier passes that have replies, so the outcome of a dispute on a withdrawn finding stays visible.',
      }),
    })
    .openapi({
      description:
        'All reviewer threads for a finalize run, ordered by `file_path ASC, line_start ASC, created_at ASC` so the side-panel can group by file without re-sorting.',
    }),
);

export const FinalizeRunComponent = registerComponent(
  'FinalizeRun',
  z
    .object({
      id: z.string(),
      card_id: z.string(),
      session_id: z.string().nullable(),
      project_id: z.string(),
      branch: z.string(),
      head_sha: z.string(),
      idempotency_key: z.string(),
      status: z.enum(FINALIZE_RUN_STATUSES),
      phase: z.enum(FINALIZE_RUN_PHASES).nullable(),
      trigger_source: z.enum(TRIGGER_SOURCES),
      worktree_path: z.string().nullable(),
      triggered_by_user_id: z.string(),
      author_name: z.string(),
      author_email: z.string(),
      reviewer_verdict: ReviewerVerdictEnum.nullable(),
      failure_reason: z.string().nullable(),
      failed_step_index: z.number().int().nullable(),
      failed_step_name: z.string().nullable(),
      failed_step_exit_code: z.number().int().nullable(),
      retry_of_run_id: z.string().nullable(),
      active_seconds_consumed: z.number().int(),
      started_at: z.number().int(),
      ended_at: z.number().int().nullable(),
      pr_url: z.string().nullable(),
      phase_detail: z.string().nullable().optional().openapi({
        description:
          "Raw JSON of what the current phase waits on (`{kind:'waiting_for_machine',machine,since,expiresAt}`, `{kind:'waiting_for_qa_environment',reason,since}`, `{kind:'waiting_for_landing_turn',runsAhead,since}`, `{kind:'waiting_for_disk_space',disk,free,needed,since}`, `{kind:'machine_hold_expired',machine}` or `{kind:'machine_automation_off',machine}`); `null` when nothing. Also sent parsed as `phase_detail` on `finalize_run_phase_changed`.",
      }),
      qa_outcome: z.string().nullable().optional().openapi({
        description:
          "Raw JSON of the QA stage's result (`{status,mode,headSha,testedHeadSha,testedBaseSha,reasonCode,reason,qaFault?,planId,qaRunId,environmentId,round,fixRounds,recordedAt}`, `status` one of `passed`, `failed`, `nothing_to_test`, `not_verified`, `skipped`); `null` when the project has Finalize QA off.",
      }),
      test_selection: z.string().nullable().optional().openapi({
        description:
          'Raw JSON of the dynamic test-selection manifest (see `FinalizeTestSelection`); `null` for full-mode runs. Endpoints that parse it expose `testSelection` / `test_selection` as an object.',
      }),
    })
    .openapi({ description: 'A single finalize_runs row.' }),
);

export const TestSelectionComponent = registerComponent(
  'FinalizeTestSelection',
  z
    .object({
      mode: z.literal('dynamic'),
      forcedFullReason: z.string().nullable().openapi({
        description:
          'Why every instance ran instead of a selection (fullRunPaths match, missing/stale inventory, reviewer `selection: full`, selection error, ...). `null` when the selection was applied.',
      }),
      inventorySha: z.string().nullable().openapi({
        description:
          'Default-branch commit of the JUnit test inventory used to map files to instances.',
      }),
      instances: z.array(
        z.object({
          jobId: z.string(),
          matrixKey: z
            .string()
            .openapi({ description: 'Matrix shard key; empty for non-matrix jobs.' }),
          selected: z.boolean().openapi({
            description: 'False when the instance was skipped (step rows read `not_selected`).',
          }),
          sources: z.array(z.enum(['session', 'reviewer', 'always', 'needs', 'unmapped', 'diff'])),
          files: z
            .array(z.string())
            .openapi({ description: 'Test files that pulled the instance in.' }),
          reasons: z.array(z.string()),
        }),
      ),
    })
    .openapi({
      description:
        "Dynamic test-selection manifest for a Finalize run's latest checks round: which job instances ran, which were skipped, and why.",
    }),
);

export const FinalizeRunStepComponent = registerComponent(
  'FinalizeRunStep',
  z
    .object({
      index: z.number().int(),
      name: z.string(),
      state: z.enum(['queued', 'running', 'passed', 'failed', 'skipped', 'not_selected']).openapi({
        description:
          '`not_selected`: dynamic test selection left this instance out; it counts as a pass.',
      }),
      exitCode: z.number().int().nullable(),
      startedAt: z.number().int().nullable(),
      endedAt: z.number().int().nullable(),
    })
    .openapi({ description: 'One CI step row from a Finalize run.' }),
);

export const FinalizePhaseSummaryComponent = registerComponent(
  'FinalizePhaseSummary',
  z
    .object({
      run_id: z.string(),
      status: z.string(),
      mode: z.enum(['full', 'checks', 'review']),
      head_sha: z.string(),
      validated_head_sha: z.string().nullable(),
      ended_at: z.number().int().nullable(),
    })
    .openapi({
      description:
        'Done-state for one Finalize phase (checks or review). Resolved from the latest run that exercised that phase — either a phase-scoped run or a combined `full` run.',
    }),
);

export const InheritedFailuresComponent = registerComponent(
  'FinalizeInheritedFailures',
  z
    .object({
      count: z.number().int().openapi({ description: 'Failed instances that were inherited.' }),
      instances: z.array(
        z.object({
          jobId: z.string(),
          matrixKey: z.string(),
          firstFailingSha: z.string().openapi({
            description: 'Default-branch commit where the instance first failed.',
          }),
        }),
      ),
      breakageId: z.string().nullable(),
      cardId: z.string().nullable().openapi({
        description: 'Kanban card tracking the default-branch breakage, when one was opened.',
      }),
    })
    .openapi({
      description:
        "The run's only failures were instances already failing on the default branch at its base. The run skipped its fix turn and those instances do not block push/merge.",
    }),
);

const FinalizeQaCaseOriginSchema = z.enum(FINALIZE_QA_CASE_ORIGINS).nullable().optional().openapi({
  description:
    '`approved`: an acceptance case approved before the build. `diff`: written for the finished change. `null` when that was not recorded.',
});

export const FinalizeQaProgressComponent = registerComponent(
  'FinalizeQaProgress',
  z
    .object({
      runId: z.string(),
      round: z.number().int(),
      headSha: z.string(),
      mode: z.enum(['advisory', 'required']),
      active: z.boolean().openapi({ description: 'The round is still going.' }),
      waitingForChecks: z.boolean().openapi({
        description: 'The CI checks of the round still run; the tests start after them.',
      }),
      environment: z
        .object({
          id: z.string(),
          status: z.enum(['pending', 'starting', 'ready', 'failed', 'lost', 'stopped']),
          waitingReason: z.string().nullable(),
          detail: z.string().nullable(),
          number: z.number().int(),
          startedAt: z.number().nullable(),
          readyAt: z.number().nullable(),
        })
        .nullable(),
      plan: z
        .object({
          state: z.enum(['drafting', 'ready', 'nothing_to_test', 'failed']),
          source: z.enum(['card_plan', 'agent', 'rule']).nullable(),
          reason: z.string().nullable().openapi({
            description:
              'Why it failed or has nothing to test; with `card_plan`, why no cases were added to the approved ones.',
          }),
          omittedCases: z.number().int(),
          approvedBy: z.enum(ACCEPTANCE_CASE_DECIDERS).nullable().optional().openapi({
            description:
              'Who approved the acceptance cases the plan starts with: a person (`user`) or the Hub (`auto`). `null` when it has none.',
          }),
        })
        .nullable(),
      qaRunId: z.string().nullable(),
      recheckQaRunId: z.string().nullable(),
      watchable: z.boolean().openapi({
        description:
          'A QA agent is driving a browser now. Watch it, view only, on the WebSocket `/api/sessions/{sessionId}/finalize-qa/browser/ws`.',
      }),
      cases: z.array(
        z.object({
          caseId: z.string(),
          number: z.number().int(),
          title: z.string(),
          steps: z.string(),
          expected: z.string(),
          screenSize: z.enum(QA_SCREEN_SIZES),
          origin: FinalizeQaCaseOriginSchema,
          attempts: z.array(
            z.object({ qaRunId: z.string(), verdict: z.enum(QA_VERDICTS).nullable() }),
          ),
        }),
      ),
      outcome: z.record(z.string(), z.unknown()).nullable().openapi({
        description: "The round's result, as in `qa_outcome` of the run; `null` until it ends.",
      }),
      followUp: z.object({ kind: z.string() }).passthrough().nullable(),
      withheld: z.boolean().openapi({
        description: 'Required mode, and automation may not push this result.',
      }),
    })
    .openapi({ description: 'One round of the Finalize QA stage.' }),
);

export const LatestFinalizeRunResponseSchema = registerComponent(
  'LatestFinalizeRunForSessionResponse',
  z
    .object({
      run: FinalizeRunComponent.nullable().openapi({
        description: '`null` when the session has never triggered a Finalize run.',
      }),
      steps: z.array(FinalizeRunStepComponent).openapi({
        description: 'Persisted CI step states for the latest run; empty when no run.',
      }),
      currentHeadSha: z.string().nullable().openapi({
        description:
          "The session worktree's live `git rev-parse HEAD` at request time, or `null` when the worktree is missing or HEAD could not be resolved.",
      }),
      stale: z.boolean().openapi({
        description:
          "True when the latest run's `head_sha` no longer matches the worktree's current HEAD — i.e. the agent committed new work after this run finished, so the run's results predate the current code. Clients (and `finalize.sh latest`) should surface this and trigger a fresh run rather than acting on the stale results. Fail-safe `false` when HEAD cannot be resolved.",
      }),
      testSelection: TestSelectionComponent.nullable().openapi({
        description:
          'Parsed test-selection manifest of the latest run in dynamic mode; `null` for full-mode runs.',
      }),
      inheritedFailures: InheritedFailuresComponent.nullable().openapi({
        description:
          'Set when the latest run passed with inherited default-branch failures (shown as `Tested (inherited failures: N)`); `null` otherwise.',
      }),
      qa_progress: FinalizeQaProgressComponent.nullable().openapi({
        description:
          'The newest QA round of the run, live or finished; `null` when the project has Finalize QA off. The `finalize_qa_progress` WebSocket event carries the same object as `progress`.',
      }),
      phases: z
        .object({
          checks: FinalizePhaseSummaryComponent.nullable(),
          review: FinalizePhaseSummaryComponent.nullable(),
        })
        .openapi({
          description:
            'Independent per-phase done-state powering the split "Run Tests" / "Reviewer" buttons. Each is `null` until that phase has run for the session.',
        }),
    })
    .openapi({ description: 'Latest Finalize run for a given session.' }),
);

const ErrorResponse = registerComponent(
  'FinalizeErrorResponse',
  z.object({ error: z.string() }).openapi({ description: 'Error envelope for finalize routes.' }),
);

const jsonContent = <T extends z.ZodTypeAny>(schema: T) => ({
  'application/json': { schema },
});

const errorResponse = (description: string) => ({
  description,
  content: jsonContent(ErrorResponse),
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/finalize/{runId}/reviewer-threads',
  tags: ['Finalize'],
  summary: 'List reviewer threads for a Finalize run',
  description:
    'Returns every diff-anchored reviewer thread tied to the run with the replies and disputes people left on it, earlier findings of the run that have replies, and the run-level verdict. Replies are written from the Code mode editor (`POST /api/sessions/{sessionId}/finalize-findings/{findingId}/replies`).',
  request: {
    params: z.object({
      projectId: z.string().openapi({ description: 'Project slug or id.' }),
      runId: z.string().openapi({ description: 'finalize_runs.id.' }),
    }),
  },
  responses: {
    200: {
      description: 'Reviewer threads for the run.',
      content: jsonContent(ReviewerThreadsResponseSchema),
    },
    404: errorResponse('Project not found, or finalize run not found in this project.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/finalize-runs/latest',
  tags: ['Finalize'],
  summary: 'Most-recent Finalize run for a session',
  description:
    'Convenience lookup so the session-view side-panel can resolve a run id from a session id. Returns `{ run: null }` when the session has never triggered a Finalize run (never 404 — "no runs yet" is the normal first-load state).',
  request: {
    params: z.object({
      sessionId: z.string().openapi({ description: 'sessions.id.' }),
    }),
    query: z.object({
      includeStale: z
        .enum(['0', '1', 'true', 'false', 'yes', 'no', 'on', 'off'])
        .optional()
        .openapi({
          description:
            'Pass `0`/`false`/`no`/`off` to skip the `git rev-parse HEAD` spawn that computes `stale`/`currentHeadSha`. The web/mobile live-checks views pass `0` because they only read `run`/`steps`/`phases`; skipping the spawn removes it from a hot-path poll so queued step rows render immediately during a busy run. Defaults to on, so the agent CLI (`finalize.sh latest`) still gets staleness without changing its call.',
        }),
    }),
  },
  responses: {
    200: {
      description: 'Latest finalize_runs row for the session, or `null`.',
      content: jsonContent(LatestFinalizeRunResponseSchema),
    },
  },
});

const FinalizeQaAttemptFields = {
  verdict: z.enum(QA_VERDICTS).nullable(),
  actual: z.string(),
  missingData: z.string().nullable().openapi({
    description:
      'Which records do not exist, when that is why the case is `blocked`; `null` otherwise.',
  }),
  login: z
    .object({
      reason: z.string(),
      accountId: z.string(),
      account: z.string(),
      detail: z.string(),
    })
    .nullable()
    .optional()
    .openapi({
      description:
        'The test account that could not sign in and what the app said, when that is why the case is `blocked`.',
    }),
  notes: z.string(),
  evidence: z
    .object({
      consoleErrors: z.array(z.string()),
      failedRequests: z.array(z.string()),
    })
    .nullable()
    .openapi({
      description:
        'What the browser recorded while the case ran, credentials masked; `null` when it was not recorded.',
    }),
  screenshots: z.array(z.object({ id: z.string(), filename: z.string(), contentType: z.string() })),
};

export const FinalizeQaEnvironmentLogSchema = z.object({
  status: z.enum(['pending', 'starting', 'ready', 'failed', 'lost', 'stopped']),
  detail: z.string().nullable(),
  lines: z.array(z.string()),
});

export const FinalizeQaReportResponseSchema = registerComponent(
  'FinalizeQaReportResponse',
  z.object({
    runId: z.string().nullable(),
    runStatus: z.enum(FINALIZE_RUN_STATUSES).nullable(),
    report: z
      .object({
        outcome: z.record(z.string(), z.unknown()).nullable().openapi({
          description:
            "The QA stage's result, as in `qa_outcome` of the run. `null` when the project has Finalize QA off.",
        }),
        qaRunId: z.string().nullable(),
        testedHeadSha: z.string().nullable().openapi({
          description:
            'The commit the cases ran on. While a round is in progress these are the results of the round before it.',
        }),
        cases: z.array(
          z.object({
            number: z.number().int(),
            title: z.string(),
            steps: z.string(),
            expected: z.string(),
            screenSize: z.enum(QA_SCREEN_SIZES),
            origin: FinalizeQaCaseOriginSchema,
            result: z.enum(FINALIZE_QA_CASE_RESULTS).openapi({
              description:
                'What the case came to. A failure counts (`failed`) only after a second attempt failed too; `flaky` passed the second time. `withdrawn` and `upheld` are findings the session agent disputed.',
            }),
            reasonCode: z.string().nullable().openapi({
              description:
                'Why the case is `not_verified`: `blocked`, `missing_test_data`, `missing_data_disputed`, `login_refused`, `login_broken`, `not_tested`, `recheck_blocked` or `not_rechecked`. `null` for any other result.',
            }),
            dispute: z
              .object({ finding: z.string(), reason: z.string(), answer: z.string() })
              .nullable()
              .openapi({
                description:
                  "What QA had reported, the session agent's argument, and what QA said after testing again; all shortened.",
              }),
            ...FinalizeQaAttemptFields,
            attempts: z
              .array(z.object({ qaRunId: z.string(), ...FinalizeQaAttemptFields }))
              .openapi({
                description:
                  'Oldest first; a second one only after a failure. `qaRunId` is the run to read its screenshots from. The fields beside `attempts` repeat the newest attempt with a verdict.',
              }),
          }),
        ),
        boot: z
          .object({
            detail: z.string(),
            step: z.string().nullable(),
            excerpt: z.array(z.string()),
            tail: z.array(z.string()),
          })
          .nullable()
          .openapi({ description: 'Set when the app did not start, so no case ran.' }),
      })
      .nullable(),
  }),
);

registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/finalize-qa',
  tags: ['Finalize'],
  summary: "QA results of a session's most recent Finalize run",
  description:
    'Every case with its verdict, evidence and screenshot ids, or why the app did not start. `finalize.sh qa` prints it.',
  request: {
    params: z.object({ sessionId: z.string() }),
    query: z.object({
      qaRunId: z.string().optional().openapi({
        description:
          "Read the round this QA run belongs to instead of the latest one, also while it is going. Only QA runs that tested one of this session's own Finalize runs; `outcome` is `null` then.",
      }),
    }),
  },
  responses: {
    200: {
      description: 'The results; `report` is `null` when the session has no Finalize run.',
      content: jsonContent(FinalizeQaReportResponseSchema),
    },
    404: errorResponse('Session or QA run not found.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/finalize-qa/environments/{environmentId}/log',
  tags: ['Finalize'],
  summary: 'Start log of a Finalize QA environment',
  description:
    "What the project's build, migrations, seed and start printed while the app was brought up for QA, known passwords removed. Stays readable after the environment is gone.",
  request: { params: z.object({ sessionId: z.string(), environmentId: z.string() }) },
  responses: {
    200: {
      description: 'The log, oldest line first.',
      content: jsonContent(FinalizeQaEnvironmentLogSchema),
    },
    404: errorResponse("Session not found, or not an environment of this session's Finalize runs."),
  },
});

registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/finalize-qa/{qaRunId}/screenshots/{artifactId}',
  tags: ['Finalize'],
  summary: 'Download a Finalize QA screenshot',
  description:
    "Serves an image the QA agent attached to a result, only for QA runs that tested one of this session's own Finalize runs.",
  request: {
    params: z.object({ sessionId: z.string(), qaRunId: z.string(), artifactId: z.string() }),
  },
  responses: {
    200: {
      description: 'The image.',
      content: { 'image/*': { schema: z.string().openapi({ format: 'binary' }) } },
    },
    404: errorResponse("Session not found, or not a screenshot of this session's QA runs."),
    503: errorResponse('The artifact storage is unavailable.'),
  },
});

// POST /api/projects/:projectId/cards/:cardId/finalize

const StartFinalizeRunRequest = registerComponent(
  'StartFinalizeRunRequest',
  z
    .object({
      mode: z.enum(['full', 'checks', 'review']).optional().openapi({
        description:
          'Which phases to run. `full` (default — the one Finalize button) = rebase + reviewer + checks. `checks` / `review` are legacy single-phase modes retained for back-compat and automation; the UI only sends `full`. Folded into the idempotency key so historical single-phase rows keep their own keys.',
      }),
      machineId: z.string().max(128).optional().openapi({
        description:
          "Desktop-run sessions only: the desktop machine the caller's client is on. Finalize hands such a session to the Hub, which starts only when this matches the session's machine (409 `desktop_run_wrong_machine` otherwise), including a Review with another engine pick.",
      }),
      reviewerEngine: z.enum(MACHINE_REVIEW_ENGINES).optional().openapi({
        description:
          "Desktop-run sessions only: the engine picked with Review with another engine, offered after a review that ran on the machine could not start its engine. Finalize hands the session to the Hub, and the Hub run reviews with this engine instead of the reviewer agent's. It must be one of the engines the session's latest failed run reported as able to start there (`reviewEngine.engineChoices` in the ship state): 400 `reviewer_engine_not_local` for a session that does not run on a machine, `invalid_reviewer_engine` for an unknown engine, 409 `reviewer_engine_not_offered` for one the machine did not report.",
      }),
      rememberReviewerEngine: z.boolean().optional().openapi({
        description:
          'Ignored: Finalize reviews on the Hub, so there is no machine reviewer engine to save. Accepted so clients that still send it validate.',
      }),
    })
    .openapi({
      description:
        'Optional `mode` selects which phases run (defaults to `full`). The rest of the run is keyed off the card, its linked session, and the resolved HEAD SHA.',
    }),
);

const StartFinalizeRunResponse = registerComponent(
  'StartFinalizeRunResponse',
  z
    .object({
      run_id: z.string().nullable().openapi({
        description:
          'The `finalize_runs.id` for this run. `null` only when the run started but the row was not visible within the synchronous poll window (the 202 fallback).',
      }),
      status: z.enum(FINALIZE_RUN_STATUSES).openapi({
        description: 'Status of the run at response time — `queued` for fresh starts.',
      }),
      reused: z.boolean().openapi({
        description:
          'True when the idempotency key matched an existing terminal row and that row was returned as-is.',
      }),
    })
    .openapi({ description: 'A new or reused Finalize run.' }),
);

const StartFinalizeRunPending = registerComponent(
  'StartFinalizeRunPending',
  z
    .object({
      ok: z.literal(true).openapi({
        description: 'Acknowledgement marker for the 202 fallback envelope.',
      }),
      run_id: z.null().openapi({
        description:
          'Always `null` on the 202 path — the row was not visible within the synchronous poll window. Clients fall back to the WS event stream or `GET /api/sessions/:sessionId/finalize-runs/latest` to discover the id.',
      }),
      status: z.enum(['queued', 'handing_off']).openapi({
        description:
          '`queued` when the run started but its row was not yet visible. `handing_off` for a desktop-run session: its machine pushes the branch, the Hub takes the session over and runs the whole Finalize pipeline at the chosen level. Nothing of Finalize runs on the machine. Progress and failures are posted in the session.',
      }),
      message: z.string().openapi({
        description: 'Human-readable note explaining the fallback.',
      }),
    })
    .openapi({
      description:
        'Fallback envelope returned when the orchestrator fired but the row insert was not visible within ~300ms, or when a desktop-run session is being handed off to the Hub. Distinct shape from `StartFinalizeRunResponse` so OpenAPI clients can branch on it.',
    }),
);

const StartFinalizeRunInFlight = registerComponent(
  'StartFinalizeRunInFlight',
  z
    .object({
      error: z.literal('in_flight'),
      run_id: z.string(),
      status: z.enum(FINALIZE_RUN_STATUSES),
      message: z.string(),
    })
    .openapi({
      description:
        'Conflict envelope returned when a non-terminal Finalize run already exists for the same (project, branch, head_sha).',
    }),
);

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/cards/{cardId}/finalize',
  tags: ['Finalize'],
  summary: 'Start a Finalize Code Changes run for a card',
  description: [
    "Kicks off the Finalize pipeline against the card's linked session.",
    'Idempotent on (project, branch, head_sha) per §4 — clicking the button',
    'twice against the same HEAD returns the same row id.',
    '',
    'Returns 200 with the row id when the run was created (`reused: false`) or',
    'when an idempotency match returned a TERMINAL row (`reused: true`).',
    'Returns 409 when an idempotency match is non-terminal (a run is in flight).',
    '',
    'Requires session ownership — non-owners receive 404 to mask existence.',
  ].join('\n'),
  request: {
    params: z.object({
      projectId: z.string(),
      cardId: z.string(),
    }),
    body: { content: jsonContent(StartFinalizeRunRequest) },
  },
  responses: {
    200: {
      description: 'Run created or terminal row reused.',
      content: jsonContent(StartFinalizeRunResponse),
    },
    202: {
      description:
        'Run started but the row was not visible within the synchronous poll window — clients should fall back to the WS event stream. The 202 body uses a distinct envelope (`StartFinalizeRunPending`) from the 200 path so OpenAPI consumers can discriminate by `run_id: null`.',
      content: jsonContent(StartFinalizeRunPending),
    },
    400: errorResponse(
      'Missing session linkage, missing worktree, missing branch, or HEAD SHA could not be resolved.',
    ),
    403: levelApprovalRequiredResponse(
      'started Finalize on a session at Push or Auto Merge (approval action `finalize_push` / `finalize_merge`)',
    ),
    404: errorResponse('Project or card not found, or caller does not own the session.'),
    409: {
      description:
        'A non-terminal Finalize run already exists for this (branch, head_sha), or the session is a spike (`spike_session`: spike code never ships).',
      content: jsonContent(StartFinalizeRunInFlight),
    },
    410: errorResponse(
      'The request body included a `jobs` filter. Single-job Finalize runs were removed — Finalize always runs the full pipeline. Resend without `jobs`. Error code: `jobs_unsupported`.',
    ),
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/sessions/{sessionId}/finalize',
  tags: ['Finalize'],
  summary: 'Start Finalize for a session (auto-creates kanban card)',
  description: [
    'Same pipeline as the card-scoped finalize trigger, but accepts a session id',
    'directly. When the session has no linked kanban card, one is created on the',
    'project board (In Progress column, titled from the session name) before the',
    'run starts.',
  ].join('\n'),
  request: {
    params: z.object({
      projectId: z.string(),
      sessionId: z.string(),
    }),
    body: { content: jsonContent(StartFinalizeRunRequest) },
  },
  responses: {
    200: {
      description: 'Run created or terminal row reused. Includes `card_id` and `card_created`.',
      content: jsonContent(
        StartFinalizeRunResponse.extend({
          card_id: z.string(),
          card_created: z.boolean(),
        }),
      ),
    },
    202: {
      description: 'Run started but row not yet visible.',
      content: jsonContent(
        StartFinalizeRunPending.extend({
          card_id: z.string(),
          card_created: z.boolean(),
        }),
      ),
    },
    400: errorResponse('Missing worktree, branch, or HEAD SHA.'),
    403: levelApprovalRequiredResponse(
      'started Finalize on a session at Push or Auto Merge (approval action `finalize_push` / `finalize_merge`)',
    ),
    404: errorResponse('Project or session not found, or caller does not own the session.'),
    409: {
      description:
        'A non-terminal Finalize run already exists for this (branch, head_sha), or the session is a spike (`spike_session`: spike code never ships).',
      content: jsonContent(StartFinalizeRunInFlight),
    },
    410: errorResponse(
      'The request body included a `jobs` filter. Single-job Finalize runs were removed — Finalize always runs the full pipeline. Resend without `jobs`. Error code: `jobs_unsupported`.',
    ),
  },
});

// POST /api/projects/:projectId/finalize/:runId/cancel

const CancelFinalizeRunRequest = registerComponent(
  'CancelFinalizeRunRequest',
  z.object({}).openapi({ description: 'Body is empty.' }),
);

const PushFinalizeRunRequest = registerComponent(
  'PushFinalizeRunRequest',
  z
    .object({
      force: z.boolean().optional().openapi({
        description: 'Operator override — push even when gates have not passed.',
      }),
    })
    .openapi({ description: 'Optional push overrides.' }),
);

const FinalizeStepOutputLine = registerComponent(
  'FinalizeStepOutputLine',
  z.object({
    stream: z.enum(['stdout', 'stderr']),
    text: z.string(),
    created_at: z.string(),
  }),
);

const FormalTraceChange = registerComponent(
  'FormalTraceChange',
  z.object({
    name: z.string(),
    // Absent at step 1 and for a variable new at that step.
    before: z.string().optional(),
    after: z.string(),
  }),
);

const FormalTraceStep = registerComponent(
  'FormalTraceStep',
  z.object({
    step: z.number().int(),
    action: z.string(),
    changes: z.array(FormalTraceChange),
  }),
);

const FormalTraceFailure = registerComponent(
  'FormalTraceFailure',
  z.object({
    model: z.string(),
    config: z.string(),
    spec: z.string(),
    state: z.enum(['violation', 'mutation-passed', 'error', 'unexpected']),
    kind: z.string(),
    rule: z.string().nullable(),
    ruleText: z.string(),
    message: z.string(),
    steps: z.array(FormalTraceStep),
    ending: z.string().nullable(),
    notes: z.array(z.string()),
  }),
);

const FormalTraceView = registerComponent(
  'FormalTraceView',
  z.object({
    schema: z.number().int(),
    failures: z.array(FormalTraceFailure),
    problems: z.array(z.string()),
  }),
);

export const FinalizeStepOutputResponseSchema = registerComponent(
  'FinalizeStepOutputResponse',
  z.object({
    run_id: z.string(),
    step_index: z.number().int(),
    lines: z.array(FinalizeStepOutputLine),
    // Present when output was served from the finalize log store. `truncated`
    // is true if the stored slice was capped at the byte limit; `total_lines`
    // is the full line count the step emitted.
    truncated: z.boolean().optional(),
    total_lines: z.number().int().optional(),
    // Present when the step printed a formal-verify report line with at least
    // one failed run: the counterexample, parsed for display.
    formal_trace: FormalTraceView.optional(),
  }),
);

const CancelFinalizeRunResponse = registerComponent(
  'CancelFinalizeRunResponse',
  z
    .object({
      ok: z.literal(true),
      status: z.literal('cancelled'),
    })
    .openapi({ description: 'Cancellation confirmation.' }),
);

const CancelFinalizeRunTerminal = registerComponent(
  'CancelFinalizeRunTerminal',
  z
    .object({
      error: z.literal('terminal'),
      status: z.enum(FINALIZE_RUN_STATUSES),
      message: z.string(),
    })
    .openapi({
      description: 'Conflict envelope returned when the run is already in a terminal state.',
    }),
);

// GET /api/projects/:projectId/finalize/metrics

// Single source of truth — imported directly from the metrics module so
// adding a new metric to the union can't silently drift the OpenAPI
// enum. `z.enum` requires a non-empty readonly tuple, so we re-cast the
// imported readonly array preserving its literal types.
const FINALIZE_METRIC_NAMES = METRIC_NAMES as unknown as readonly [
  (typeof METRIC_NAMES)[number],
  ...(typeof METRIC_NAMES)[number][],
];

const LabelMap = z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]));

const HistogramSummarySchema = registerComponent(
  'FinalizeMetricHistogramSummary',
  z
    .object({
      count: z.number().int(),
      min: z.number().nullable(),
      max: z.number().nullable(),
      avg: z.number().nullable(),
      p50: z.number().nullable(),
      p95: z.number().nullable(),
      p99: z.number().nullable(),
    })
    .openapi({
      description:
        'Standard summary for histogram-class metrics. Quantiles use linear interpolation (Type 7). `null` fields signal zero samples in the window.',
    }),
);

const CounterAggregateSchema = registerComponent(
  'FinalizeMetricCounterAggregate',
  z
    .object({
      metric: z.enum(FINALIZE_METRIC_NAMES),
      kind: z.literal('counter'),
      count: z.number().int(),
      groups: z.array(
        z.object({
          labels: LabelMap,
          count: z.number().int(),
        }),
      ),
    })
    .openapi({
      description:
        'Counter aggregate: total `count` of rows in the window plus a breakdown per distinct label combination.',
    }),
);

const HistogramAggregateSchema = registerComponent(
  'FinalizeMetricHistogramAggregate',
  z
    .object({
      metric: z.enum(FINALIZE_METRIC_NAMES),
      kind: z.literal('histogram'),
      summary: HistogramSummarySchema,
      groups: z.array(
        z.object({
          labels: LabelMap,
          summary: HistogramSummarySchema,
        }),
      ),
    })
    .openapi({
      description:
        'Histogram aggregate: summary across all rows in the window plus a per-label-combination breakdown.',
    }),
);

const MetricsResponseSchema = registerComponent(
  'FinalizeMetricsResponse',
  z
    .object({
      project_id: z.string(),
      range: z.object({
        from_ms: z.number().int(),
        to_ms: z.number().int(),
        from_iso: z.string(),
        to_iso: z.string(),
      }),
      sample_count: z.number().int().openapi({
        description: 'Number of metric event rows the read query touched.',
      }),
      metrics: z.array(z.union([CounterAggregateSchema, HistogramAggregateSchema])),
    })
    .openapi({
      description:
        'Aggregated adoption metrics for the requested time window. Counter and histogram metrics share the same `metrics` array; clients discriminate via the `kind` field.',
    }),
);

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/finalize/metrics',
  tags: ['Finalize'],
  summary: 'Aggregated Finalize adoption metrics for a project',
  description: [
    'Counters and histogram summaries over the requested time window.',
    'See wiki `finalize-code-changes-architecture-v0` §14 for the metric',
    'vocabulary. No dashboard at v0 — the endpoint plus ad-hoc SQL is the',
    'dogfood-window read surface.',
    '',
    'Range syntax: `<N><m|h|d>` for a relative window ending now (e.g. `24h`,',
    '`7d`), or `<isoFrom>..<isoTo>` for an explicit half-open `[from, to)`',
    'interval (the `..` separator avoids collision with ISO8601 colons).',
    'Defaults to the last 24 hours.',
    '',
    'Optional `metrics=...` filter accepts a comma-separated subset of metric',
    'names. Unknown names are silently dropped; every requested known name',
    'is present in the response, even when zero rows landed.',
  ].join('\n'),
  request: {
    params: z.object({
      projectId: z.string(),
    }),
    query: z.object({
      range: z.string().optional().openapi({ description: 'Time window. See description.' }),
      metrics: z
        .string()
        .optional()
        .openapi({
          description: `Comma-separated subset: ${FINALIZE_METRIC_NAMES.join(', ')}.`,
        }),
    }),
  },
  responses: {
    200: {
      description: 'Aggregated metrics for the window.',
      content: jsonContent(MetricsResponseSchema),
    },
    400: errorResponse('Range or metrics filter could not be parsed.'),
    404: errorResponse('Project not found.'),
  },
});

const JobResourcesResponseSchema = registerComponent(
  'FinalizeJobResourcesResponse',
  z
    .object({
      project_id: z.string(),
      run_id: z.string(),
      jobs: z.array(
        z.object({
          job_name: z.string(),
          matrix_key: z.string(),
          peak_mem_bytes: z.number().nullable(),
          mem_total_bytes: z.number().nullable(),
          peak_cpu_percent: z.number().nullable(),
          observed_at: z.number(),
        }),
      ),
    })
    .openapi({
      description:
        'Per-CI-job resource high-water marks (peak host memory + peak CPU) for one Finalize run, reported by the runner at job end. One entry per (job_name, matrix_key).',
    }),
);

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/finalize/{runId}/job-resources',
  tags: ['Finalize'],
  summary: 'Per-job resource usage for a Finalize run',
  description:
    'Peak host memory and peak CPU each CI job reached during the run. One job per host on the fleet, so host memory == job memory. Empty `jobs` when no runner reported a summary (e.g. Hub-local runs or older runs).',
  request: {
    params: z.object({ projectId: z.string(), runId: z.string() }),
  },
  responses: {
    200: {
      description: 'Per-job resource high-water marks.',
      content: jsonContent(JobResourcesResponseSchema),
    },
    404: errorResponse('Project not found.'),
    500: errorResponse('Resource rows could not be read.'),
  },
});

const FinalizeShipGateResponseSchema = registerComponent(
  'FinalizeShipGateResponse',
  z
    .object({
      allowed: z.boolean(),
      code: z.string(),
      message: z.string(),
      run_id: z.string().nullable().optional(),
      failure_reason: z.string().nullable().optional(),
    })
    .openapi({
      description:
        'Direct shipping by session agents is blocked, including sessions without a worktree or CI config. Use Finalize Code Changes to ship.',
    }),
);

const ShipStateRunSchema = z.object({
  id: z.string(),
  status: z.enum(FINALIZE_RUN_STATUSES),
  phase: z.enum(FINALIZE_RUN_PHASES).nullable(),
  mode: z.enum(['full', 'checks', 'review']),
  level: z.enum(['manual', 'review', 'push', 'merge']).openapi({
    description: "The session's Finalize automation level.",
  }),
  headSha: z.string(),
  startedAt: z.number().int().openapi({ description: 'Unix millis.' }),
  endedAt: z.number().int().nullable().openapi({ description: 'Unix millis; null while running.' }),
  active: z.boolean().openapi({
    description:
      'True while the run is still working. False once it ended or parked at `ready_to_push`.',
  }),
  failureReason: z.string().nullable(),
  reviewerVerdict: ReviewerVerdictEnum.nullable(),
  reviewerDiffOnly: z.enum(['no_access', 'reads_failed']).nullable().openapi({
    description:
      'Set when the latest review pass did not read the worktree and reviewed the diff alone: `no_access` (the read check failed and the project allows diff-only reviews) or `reads_failed` (its sandbox refused every read). Null when it read the worktree.',
  }),
  prUrl: z.string().nullable(),
  pushedLevel: z.enum(['manual', 'review', 'push', 'merge']).nullable().openapi({
    description:
      'The automation level the run pushed under; null until it pushes. `merge` means the PR merges once its checks pass.',
  }),
  ranOn: z.string().nullable().openapi({
    description:
      "The machine name when the run's steps ran on the session's machine (a desktop-run session's rebase, review and review fixes); null when they ran on the Hub.",
  }),
  handingOff: z.boolean().openapi({
    description:
      'True while an approved machine run (`ranOn` set, `ready_to_push`) is being handed to the Hub. False when no hand-off is running: the run stopped at approval, or a hand-off failed and Finalize can be pressed again.',
  }),
  phaseDetail: z.string().nullable().openapi({
    description:
      "One line on what the run's current phase waits for, or why it stopped waiting: `Waiting for <machine> to reconnect` while a local step waits for the session's offline machine, `<machine> did not reconnect in time` or `Automated turns are turned off on <machine>` when it gave up, or the readable reason when the review's engine could not start on the machine. Null when there is nothing to add.",
  }),
  reviewEngine: z
    .object({
      machine: z.string(),
      engine: z.string().openapi({ description: 'The engine that could not start.' }),
      failure: z.enum(ENGINE_START_FAILURE_KINDS),
      engineChoices: z.array(z.enum(MACHINE_REVIEW_ENGINES)).openapi({
        description:
          'Engines that passed the start check on the machine; may be empty. Pass one as `reviewerEngine` when starting Finalize again.',
      }),
      message: z
        .string()
        .openapi({ description: 'The readable reason, with no paths or command lines.' }),
    })
    .nullable()
    .openapi({
      description:
        "Set on a failed run whose machine review could not start the reviewer's engine (Review with another engine); null otherwise.",
    }),
  prMerge: z
    .object({
      state: z.enum(['pending', 'open', 'merged', 'closed', 'unknown']).openapi({
        description:
          "A Hub-hosted PR's own status. For a github.com PR pushed at Auto Merge, the Hub reads the PR from GitHub in the background (at most every two minutes, for a day after the push) and keeps a merge it saw: `pending` until the first answer. `unknown` when the Hub cannot tell (no GitHub repo or token, GitHub refuses the PR, or the push is older than a day with no answer).",
      }),
      number: z.number().int().nullable(),
      at: z.number().int().nullable().openapi({
        description: 'Unix millis of the merge or close; null while open or unknown.',
      }),
      refusal: z.string().nullable().openapi({
        description:
          'Why the automated merge did not go through (blocked, or the last turn errored), while the PR is not merged or closed.',
      }),
    })
    .nullable()
    .openapi({ description: "Merge state of the run's PR; null when the run has no PR." }),
});

const ShipStateJobSchema = z.object({
  jobId: z.string(),
  matrixKey: z.string().openapi({ description: 'Matrix shard key; empty for non-matrix jobs.' }),
  state: z.enum(['queued', 'running', 'passed', 'failed', 'skipped', 'not_selected']),
  exitCode: z.number().int().nullable(),
  startedAt: z.number().int().nullable(),
  endedAt: z.number().int().nullable(),
  logStepIndex: z.number().int().nullable().openapi({
    description:
      'Step whose output explains the job (its first failed step, else its last), for the step output route.',
  }),
  failuresCapped: z.boolean().openapi({
    description:
      "True when some of the job's lint or typecheck failures were not stored: the Hub keeps a bounded number per job and per run, and parses only the step output it kept.",
  }),
});

const ShipStateFailureSchema = z.object({
  jobId: z.string().nullable().openapi({ description: 'Null when the run failed outside a job.' }),
  matrixKey: z.string().nullable(),
  kind: z.enum(['test', 'lint', 'typecheck', 'other']).openapi({
    description:
      '`test` for a failed testcase; `lint` or `typecheck` for an ESLint or tsc error parsed from the failed step output; for a job-level failure, guessed from the job and step names.',
  }),
  message: z.string(),
  stepIndex: z.number().int().nullable(),
  testName: z.string().nullable().openapi({
    description:
      "Failed testcase from the job instance's JUnit reports; null for a job-level failure (the instance wrote no JUnit, or the run failed outside a job).",
  }),
  path: z.string().nullable().openapi({
    description:
      'Repo-relative file: the test file from the JUnit report, or the file an ESLint or tsc error names. Null when the source names no file or one outside the repo.',
  }),
  line: z.number().int().nullable(),
  column: z.number().int().nullable(),
});

export const ShipStateFindingReplySchema = FindingReplySchema;

const ShipStateFindingSchema = z.object({
  id: z.string(),
  severity: z.number().int().nullable().openapi({ description: '1 to 10; null when unscored.' }),
  body: z.string(),
  status: z.enum(['open', 'disputed', 'settled']).openapi({
    description:
      '`disputed`: the agent disputed it, the reviewer upheld it, and no ruling is in yet. `settled`: a ruling sided with the agent, or the latest review pass no longer raised it.',
  }),
  path: z.string().nullable().openapi({
    description:
      'Repo-relative file. An absolute path outside the run worktree is passed through unchanged.',
  }),
  line: z.number().int().nullable(),
  endLine: z.number().int().nullable(),
  round: z.number().int().nullable().openapi({ description: 'Review pass the finding came from.' }),
  commit: z.string().nullable().openapi({
    description:
      "The commit the finding's review pass read; `line` and `endLine` are as of it. Null when it was not recorded.",
  }),
  replies: z.array(ShipStateFindingReplySchema).openapi({
    description: 'Replies a person left on the finding, oldest first.',
  }),
  onDemand: z.literal(true).optional().openapi({
    description:
      "From the session's latest on-demand review, not a Finalize run: `round` is null, `commit` is the working-tree snapshot it read, and it cannot be disputed.",
  }),
});

const ShipStateOnDemandReviewSchema = z.object({
  id: z.string(),
  status: z.enum(['running', 'approved', 'changes_requested', 'no_changes', 'failed', 'cancelled']),
  verdict: z.string().nullable(),
  startedAt: z.number().int().openapi({ description: 'Unix millis.' }),
  endedAt: z.number().int().nullable(),
  baseBranch: z.string().nullable(),
  baseSource: z.enum(['remote', 'local', 'none']).nullable().openapi({
    description:
      'Where the base came from: a freshly fetched remote copy, the local branch, or neither. Null on older reviews.',
  }),
  baseRemote: z.string().nullable().openapi({
    description: 'The remote whose copy was the base, when `baseSource` is `remote`.',
  }),
  message: z.string().nullable().openapi({
    description: 'Why it failed, was cancelled, or had nothing to review.',
  }),
  ranOn: z.string().nullable(),
  findingCount: z.number().int(),
  partial: z.boolean(),
  changesInProgress: z.boolean(),
  diffOnly: z.enum(['no_access', 'reads_failed']).nullable().openapi({
    description:
      'Why the reviewer read only the diff: `no_access` (it could not read the worktree) or `reads_failed` (its sandbox refused every file read). Null when it read the worktree, and on older reviews.',
  }),
});

export const FinalizeShipStateResponseSchema = registerComponent(
  'FinalizeShipStateResponse',
  z
    .object({
      run: ShipStateRunSchema.nullable().openapi({
        description: '`null` when the session has never run Finalize.',
      }),
      jobs: z.array(ShipStateJobSchema),
      failures: z.array(ShipStateFailureSchema).openapi({
        description:
          'One per failed testcase of a failed job instance, one per failed instance with no JUnit failures, or one for a run that failed outside a job.',
      }),
      findings: z.array(ShipStateFindingSchema).openapi({
        description:
          "Reviewer findings from the latest run's latest review pass, plus the previous pass's findings the latest no longer raised (status `settled`), then the latest on-demand review's findings (`onDemand: true`).",
      }),
      onDemandReview: ShipStateOnDemandReviewSchema.nullable().openapi({
        description:
          "The session's latest on-demand review (a review run on request, outside Finalize); null when it never had one.",
      }),
    })
    .openapi({
      description:
        "The session's latest Finalize run, its jobs, failures and reviewer findings, read from stored rows.",
    }),
);

registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/finalize-ship-state',
  tags: ['Finalize'],
  summary: 'Finalize ship state for a session',
  description:
    'One snapshot of the latest run for clients that follow it by polling, such as the desktop Code mode editor. Never 404s for a readable session with no runs: `run` is null. For a github.com PR pushed at Auto Merge it starts a background GitHub check and does not wait for it.',
  request: {
    params: z.object({ sessionId: z.string() }),
  },
  responses: {
    200: {
      description: 'Ship state for the session.',
      content: jsonContent(FinalizeShipStateResponseSchema),
    },
    404: errorResponse('Session not found or not readable.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/finalize-ship-gate',
  tags: ['Finalize'],
  summary: 'Check whether direct PR creation is allowed',
  description:
    'Returns a denial and actionable guidance for direct git push or gh pr create by session agents. Finalize owns shipping, including updates to existing PRs and projects without CI config.',
  request: {
    params: z.object({ sessionId: z.string() }),
    query: z.object({ action: z.enum(['git_push', 'gh_pr_create']).optional() }),
  },
  responses: {
    200: {
      description: 'Ship-gate decision.',
      content: jsonContent(FinalizeShipGateResponseSchema),
    },
    404: errorResponse('Session not found or not readable.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/sessions/{sessionId}/finalize',
  tags: ['Finalize'],
  summary: 'Start Finalize for a session (auto-creates kanban card)',
  description: [
    'Same pipeline as the card-scoped finalize trigger, but accepts a session id',
    'directly. When the session has no linked kanban card, one is created on the',
    'project board (In Progress column, titled from the session name) before the',
    'run starts.',
  ].join('\n'),
  request: {
    params: z.object({
      projectId: z.string(),
      sessionId: z.string(),
    }),
    body: { content: jsonContent(StartFinalizeRunRequest) },
  },
  responses: {
    200: {
      description: 'Run created or terminal row reused. Includes `card_id` and `card_created`.',
      content: jsonContent(
        StartFinalizeRunResponse.extend({
          card_id: z.string(),
          card_created: z.boolean(),
        }),
      ),
    },
    202: {
      description: 'Run started but row not yet visible.',
      content: jsonContent(
        StartFinalizeRunPending.extend({
          card_id: z.string(),
          card_created: z.boolean(),
        }),
      ),
    },
    400: errorResponse('Missing worktree, branch, or HEAD SHA.'),
    403: levelApprovalRequiredResponse(
      'started Finalize on a session at Push or Auto Merge (approval action `finalize_push` / `finalize_merge`)',
    ),
    404: errorResponse('Project or session not found, or caller does not own the session.'),
    409: {
      description:
        'A non-terminal Finalize run already exists for this (branch, head_sha), or the session is a spike (`spike_session`: spike code never ships).',
      content: jsonContent(StartFinalizeRunInFlight),
    },
    410: errorResponse(
      'The request body included a `jobs` filter. Single-job Finalize runs were removed — Finalize always runs the full pipeline. Resend without `jobs`. Error code: `jobs_unsupported`.',
    ),
  },
});

const PushFinalizeRunResponse = registerComponent(
  'PushFinalizeRunResponse',
  z
    .object({
      ok: z.literal(true),
      pr_url: z.string(),
      status: z.literal('pushed'),
    })
    .openapi({ description: 'Push + PR creation succeeded.' }),
);

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/finalize/{runId}/push',
  tags: ['Finalize'],
  summary: 'Push to GitHub after checks pass',
  description:
    'Runs git push + gh pr create for a `ready_to_push` finalize run. Requires an explicit operator click — Finalize itself does not push. In a session at Push or Auto Merge the click stands in for the automatic push, so an Auto Merge PR is then merged automatically, after this responds and through the same gates.',
  request: {
    params: z.object({ projectId: z.string(), runId: z.string() }),
    body: { content: jsonContent(PushFinalizeRunRequest) },
  },
  responses: {
    200: {
      description: 'PR opened.',
      content: jsonContent(PushFinalizeRunResponse),
    },
    404: errorResponse('Project, run, or session not found.'),
    409: errorResponse(
      'Run is not ready_to_push (unless force=true, which only a Build session may send: `finalize_required` otherwise), HEAD moved since checks passed, the worktree is on the repository default or PR base branch (`push_base_branch`) or on a branch another session in the repository holds (`push_branch_held`), Finalize is running for the session (`finalize_active`), another push of the session is in progress (`push_in_flight`), or an agent turn is running (`session_busy`), or the session is a spike (`spike_session`).',
    ),
    502: errorResponse('GitHub push or PR creation failed.'),
    503: errorResponse(
      'The push failed because the Hub host was briefly out of resources or a git lock was busy (`push_transient_failure`). The run is still `ready_to_push`.',
    ),
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/finalize/{runId}/steps/{stepIndex}/output',
  tags: ['Finalize'],
  summary: 'CI step output log',
  description:
    'Returns streamed stdout/stderr lines captured for one CI step. Project-level push and PR CI logs follow project visibility; session-owned Finalize logs also require session access. When the log carries a `::formal-verify-report::` line from a formal-verify step, `formal_trace` holds each failed model check: the broken rule in plain words and the counterexample steps with only the changed variables.',
  request: {
    params: z.object({
      projectId: z.string(),
      runId: z.string(),
      stepIndex: z.coerce.number().int().min(1),
    }),
  },
  responses: {
    200: {
      description: 'Step log lines.',
      content: jsonContent(FinalizeStepOutputResponseSchema),
    },
    404: errorResponse('Project, run, or readable session not found.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/sessions/{sessionId}/push-to-github',
  tags: ['Finalize'],
  summary: 'Push session work to GitHub',
  description:
    'Operator-initiated push for a session worktree. Uses the latest finalize run when ready; `force: true` bypasses gate checks.',
  request: {
    params: z.object({ projectId: z.string(), sessionId: z.string() }),
    body: { content: jsonContent(PushFinalizeRunRequest) },
  },
  responses: {
    200: {
      description: 'PR opened.',
      content: jsonContent(PushFinalizeRunResponse),
    },
    404: errorResponse('Project or session not found.'),
    409: errorResponse(
      'Finalize checks have not passed (confirm with force=true), `force` was sent from a session that is not Build (`finalize_required`), the worktree is on the repository default or PR base branch (`push_base_branch`) or on a branch another session in the repository holds (`push_branch_held`), Finalize is running for the session (`finalize_active`), another push of the session is in progress (`push_in_flight`), or an agent turn is running (`session_busy`), or the session is a spike (`spike_session`).',
    ),
    502: errorResponse('GitHub push or PR creation failed.'),
    503: errorResponse(
      'The push failed because the Hub host was briefly out of resources or a git lock was busy (`push_transient_failure`). The run is still `ready_to_push`.',
    ),
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/finalize/{runId}/cancel',
  tags: ['Finalize'],
  summary: 'Cancel an in-flight Finalize run',
  description: [
    'Flips the row to `cancelled` and broadcasts `finalize_run_phase_changed`',
    "and `finalize_run_completed`. Trips the orchestrator's in-process",
    '`CancelSignal` (via the run-abort registry) so the fix-dispatch loop and any',
    'in-flight reviewer turn stop instead of dispatching another fix, kills the',
    "originating session's agent turn, and broadcasts an `interrupted` event so",
    'the session falls idle and waits for user input. The UI subscribes to the',
    'broadcast pair.',
  ].join('\n'),
  request: {
    params: z.object({
      projectId: z.string(),
      runId: z.string(),
    }),
    body: { content: jsonContent(CancelFinalizeRunRequest) },
  },
  responses: {
    200: {
      description: 'Run was flipped to cancelled.',
      content: jsonContent(CancelFinalizeRunResponse),
    },
    404: errorResponse(
      'Project not found, run not found, run belongs to a different project, or caller does not own the linked session.',
    ),
    409: {
      description: 'Run is already terminal.',
      content: jsonContent(CancelFinalizeRunTerminal),
    },
  },
});

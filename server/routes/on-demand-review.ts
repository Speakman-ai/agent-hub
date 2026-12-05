/**
 * On-demand review of a session's current changes, outside Finalize (see
 * on-demand-review/service.ts). The session owner starts, cancels and reads
 * it; nothing here commits, pushes or creates a Finalize run.
 */
import { Router, Request, Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { userCanReadSession, userOwnsSession } from '../session-ownership.js';
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import { ON_DEMAND_REVIEW_STATUSES } from '../on-demand-review/store.js';
import type { OnDemandReviewService } from '../on-demand-review/service.js';
import { MACHINE_REVIEW_ENGINES } from '../../shared/utils/engineStartFailure.js';
import {
  REVIEW_BRANCH_NAME_MAX,
  reviewBranchNameProblem,
} from '../../shared/utils/reviewBranchName.js';
import { REVIEW_BRANCHES_MAX_LIMIT } from '../on-demand-review/branches.js';

const OnDemandFindingSchema = z.object({
  id: z.string(),
  path: z
    .string()
    .nullable()
    .openapi({ description: 'Repo-relative file; null for a general note.' }),
  lineStart: z.number().int().nullable(),
  lineEnd: z.number().int().nullable(),
  severity: z.number().int().nullable().openapi({ description: '1 to 10; null when unscored.' }),
  body: z.string(),
});

export const OnDemandReviewSchema = registerComponent(
  'OnDemandReview',
  z
    .object({
      id: z.string(),
      sessionId: z.string(),
      status: z.enum(ON_DEMAND_REVIEW_STATUSES),
      verdict: z.enum(['approved', 'changes_requested']).nullable(),
      startedAt: z.number().int().openapi({ description: 'Unix millis.' }),
      endedAt: z.number().int().nullable(),
      baseBranch: z.string().nullable(),
      baseSource: z.enum(['remote', 'local', 'none']).nullable().openapi({
        description:
          'Where the base came from: `remote` (the freshly fetched origin copy), `local` (the local branch, which has no origin copy) or `none` (no such branch, so only the changes since the last commit). Null on older reviews.',
      }),
      baseRemote: z.string().nullable().openapi({
        description:
          'The remote whose freshly fetched copy was the base (`origin` first, else another remote with the branch); null unless `baseSource` is `remote`.',
      }),
      baseChosen: z.boolean().openapi({
        description: 'The person chose `baseBranch` for this review instead of the default.',
      }),
      headSha: z.string().nullable().openapi({
        description:
          'The working-tree snapshot commit the reviewer read (on no ref); finding lines are as of it.',
      }),
      message: z.string().nullable().openapi({
        description: 'Why it failed, was cancelled, or had nothing to review.',
      }),
      baseNote: z.string().nullable().openapi({
        description: 'Why the base is not the freshly fetched branch, when it is not.',
      }),
      ranOn: z.string().nullable().openapi({
        description: 'The machine it ran on (a desktop-run session); null: this server.',
      }),
      changedFileCount: z.number().int().nullable(),
      partial: z.boolean().openapi({
        description: 'Part of the diff did not fit the reviewer prompt size budget.',
      }),
      changesInProgress: z.boolean().openapi({
        description: 'The session agent was working while the review read the changes.',
      }),
      engine: z.string().nullable().openapi({
        description: 'The engine the review ran with; null on older reviews.',
      }),
      engineChoices: z.array(z.string()).nullable().openapi({
        description:
          'Set when the engine could not start where the review runs: the engines that passed the start check there, for Review with another engine. May be empty.',
      }),
      diffOnly: z.enum(['no_access', 'reads_failed']).nullable().openapi({
        description:
          'Why the reviewer read only the diff: `no_access` (it could not read the worktree) or `reads_failed` (its sandbox refused every file read). Null when it read the worktree, and on older reviews.',
      }),
      findings: z.array(OnDemandFindingSchema),
    })
    .openapi({
      description:
        "A review of the session's current changes (uncommitted work included) against the base branch, run on the machine the code is on. Not a Finalize run.",
    }),
);

const ErrorSchema = registerComponent(
  'OnDemandReviewError',
  z.object({ error: z.string(), message: z.string() }),
);

const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const params = z.object({ sessionId: z.string() });

const StartBodySchema = z
  .object({
    engine: z.enum(MACHINE_REVIEW_ENGINES).optional().openapi({
      description:
        "Run this review with this engine instead of the reviewer agent's, with its default model.",
    }),
    rememberEngine: z.boolean().optional().openapi({
      description:
        "With `engine`, on a desktop-run session: also save it as the machine's reviewer engine for this Hub.",
    }),
    baseBranch: z.string().max(REVIEW_BRANCH_NAME_MAX).nullable().optional().openapi({
      description:
        "The branch to compare against. A name: that branch (its freshly fetched origin copy when it has one, else the local branch), remembered for this session's next reviews once it proves usable; a branch that does not exist, is the session's own branch, or shares no history is refused. `null`: the default (the session's PR base, else the project's default branch), and forget the remembered one. Absent: the remembered one, else the default. Never changes the session's PR base or what Finalize targets.",
    }),
  })
  .strict();

const BranchesQuerySchema = z.object({
  q: z.string().max(200).optional().openapi({ description: 'Case-insensitive substring.' }),
  limit: z.coerce.number().int().min(1).max(REVIEW_BRANCHES_MAX_LIMIT).optional(),
});

const ReviewBranchSchema = z.object({
  name: z.string(),
  local: z.boolean(),
  remote: z.boolean().openapi({
    description: 'A remote has it; the review compares with that copy, freshly fetched.',
  }),
  remotes: z.array(z.string()).openapi({
    description:
      'The remotes that have it, origin first. Empty when the machine did not say (older desktop apps).',
  }),
  isDefault: z.boolean(),
  remembered: z.boolean(),
  recent: z.boolean().openapi({ description: 'Chosen for an earlier review of this session.' }),
  committedAt: z.number().int().nullable().openapi({ description: 'Unix seconds.' }),
});

const BranchesSchema = registerComponent(
  'OnDemandReviewBranches',
  z.object({
    supported: z.boolean().openapi({
      description: 'False when the machine cannot list branches (an older desktop app).',
    }),
    message: z.string().nullable(),
    defaultBranch: z.string().nullable(),
    baseChoice: z.string().nullable().openapi({
      description: "The session's remembered branch; null: the default.",
    }),
    branches: z.array(ReviewBranchSchema),
  }),
);

registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/on-demand-review',
  tags: ['Finalize'],
  summary: "Review the session's current changes now",
  description:
    "Starts a review of the session's current changes against its base branch, uncommitted work included, with the project's reviewer agent on the machine the session runs on. Nothing is committed, pushed or rebased and no Finalize run is created. While one runs, the running one is returned. With no changes it finishes as `no_changes` without running the reviewer. Only for desktop-run sessions and sessions on the desktop app's local server.",
  request: {
    params,
    body: { required: false, content: json(StartBodySchema) },
  },
  responses: {
    202: {
      description: 'Started, or already running (`alreadyRunning`).',
      content: json(z.object({ review: OnDemandReviewSchema, alreadyRunning: z.boolean() })),
    },
    400: {
      description: 'The body is not valid (`invalid_body`, `invalid_base_branch`).',
      content: json(ErrorSchema),
    },
    404: {
      description: 'Session not found or not owned by the caller.',
      content: json(ErrorSchema),
    },
    409: {
      description:
        'Refused: `invalid_engine`, `invalid_base_branch`, `not_on_this_machine` (a session the Hub runs), `finalize_reviewing`, `machine_offline`, `no_reviewer`, `unsupported`.',
      content: json(ErrorSchema),
    },
  },
});

registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/on-demand-review/branches',
  tags: ['Finalize'],
  summary: 'Branches an on-demand review can compare against',
  description:
    "Local and remote branches of the session's repository, read on the machine that holds its code (only names cross to the Hub), one entry per name. Ordered: the remembered choice, earlier choices, then newest commit; the default is marked. For a desktop app too old to list them, `supported` is false; that app also cannot review against a chosen branch, only the default.",
  request: { params, query: BranchesQuerySchema },
  responses: {
    200: { description: 'The branches.', content: json(BranchesSchema) },
    400: { description: 'The query is not valid (`invalid_query`).', content: json(ErrorSchema) },
    404: {
      description: 'Session not found or not owned by the caller.',
      content: json(ErrorSchema),
    },
    409: {
      description: 'Refused: `not_on_this_machine`.',
      content: json(ErrorSchema),
    },
  },
});

registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/on-demand-review/cancel',
  tags: ['Finalize'],
  summary: 'Cancel the running on-demand review',
  request: { params },
  responses: {
    200: { description: 'Cancelling.', content: json(z.object({ review: OnDemandReviewSchema })) },
    404: {
      description: 'Session not found or not owned by the caller.',
      content: json(ErrorSchema),
    },
    409: { description: 'No review is running (`not_running`).', content: json(ErrorSchema) },
  },
});

registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/on-demand-review',
  tags: ['Finalize'],
  summary: "The session's latest on-demand review",
  request: { params },
  responses: {
    200: {
      description: 'The latest review with its findings, and the kept history without findings.',
      content: json(
        z.object({
          review: OnDemandReviewSchema.nullable(),
          running: z.boolean(),
          history: z.array(OnDemandReviewSchema),
          baseChoice: z.string().nullable().openapi({
            description:
              "The branch the session's next review compares against when nobody picks; null: the default.",
          }),
        }),
      ),
    },
    404: { description: 'Session not found or not readable.', content: json(ErrorSchema) },
  },
});

export default function createOnDemandReviewRoutes(service: OnDemandReviewService): Router {
  const router = Router();
  const notFound = (res: Response) =>
    res.status(404).json({ error: 'not_found', message: 'Session not found.' });

  router.post('/api/sessions/:sessionId/on-demand-review', (req: Request, res: Response) => {
    const sessionId = req.params.sessionId as string;
    const authReq = req as AuthenticatedRequest;
    if (!userOwnsSession(authReq, sessionId)) return notFound(res);
    const body = StartBodySchema.safeParse(req.body ?? {});
    if (!body.success) {
      return res.status(400).json({
        error: 'invalid_body',
        message: `engine must be one of ${MACHINE_REVIEW_ENGINES.join(', ')}, rememberEngine a boolean, and baseBranch a branch name or null.`,
      });
    }
    const base = body.data.baseBranch;
    const problem = typeof base === 'string' ? reviewBranchNameProblem(base) : null;
    if (problem) return res.status(400).json({ error: 'invalid_base_branch', message: problem });
    const result = service.start({
      sessionId,
      userId: authReq.authUserId ?? null,
      engine: body.data.engine ?? null,
      rememberEngine: body.data.rememberEngine === true,
      ...(base !== undefined ? { baseBranch: base } : {}),
    });
    if (result.kind === 'refused') {
      if (result.error === 'not_found') return notFound(res);
      return res.status(409).json({ error: result.error, message: result.message });
    }
    return res
      .status(202)
      .json({ review: result.review, alreadyRunning: result.kind === 'running' });
  });

  router.get(
    '/api/sessions/:sessionId/on-demand-review/branches',
    async (req: Request, res: Response) => {
      const sessionId = req.params.sessionId as string;
      if (!userOwnsSession(req as AuthenticatedRequest, sessionId)) return notFound(res);
      const query = BranchesQuerySchema.safeParse(req.query ?? {});
      if (!query.success) {
        return res.status(400).json({
          error: 'invalid_query',
          message: `q must be at most 200 characters and limit from 1 to ${REVIEW_BRANCHES_MAX_LIMIT}.`,
        });
      }
      const result = await service.branches({
        sessionId,
        query: query.data.q ?? null,
        ...(query.data.limit ? { limit: query.data.limit } : {}),
      });
      if (result.kind === 'refused') {
        if (result.error === 'not_found') return notFound(res);
        return res.status(409).json({ error: result.error, message: result.message });
      }
      return res.json(result.branches);
    },
  );

  router.post('/api/sessions/:sessionId/on-demand-review/cancel', (req: Request, res: Response) => {
    const sessionId = req.params.sessionId as string;
    if (!userOwnsSession(req as AuthenticatedRequest, sessionId)) return notFound(res);
    const result = service.cancel(sessionId);
    if (result.kind === 'not_running') {
      return res.status(409).json({
        error: 'not_running',
        message: 'No on-demand review is running for this session.',
      });
    }
    return res.json({ review: result.review });
  });

  router.get('/api/sessions/:sessionId/on-demand-review', (req: Request, res: Response) => {
    const sessionId = req.params.sessionId as string;
    if (!userCanReadSession(req as AuthenticatedRequest, sessionId)) return notFound(res);
    return res.json({
      review: service.latest(sessionId),
      running: service.isRunning(sessionId),
      history: service.history(sessionId),
      baseChoice: service.baseChoice(sessionId),
    });
  });

  return router;
}

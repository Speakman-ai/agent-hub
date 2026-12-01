/**
 * Check suggestions for review findings that keep coming back (see
 * `server/finding-check-suggestions.ts`).
 *
 *   GET    /api/projects/:projectId/finding-check-suggestions                      project-wide list
 *   GET    /api/finalize-runs/:runId/check-suggestions                             patterns one run raised
 *   POST   /api/projects/:projectId/finding-check-suggestions/:findingKey/dismissal stop suggesting a pattern
 *   DELETE /api/projects/:projectId/finding-check-suggestions/:findingKey/dismissal undo that
 *   GET    /api/projects/:projectId/finding-check-suggestions/settings             threshold
 *   PUT    /api/projects/:projectId/finding-check-suggestions/settings             change it
 */
import { Router, type Request, type Response } from 'express';
import {
  DEFAULT_FINDING_CHECK_THRESHOLD,
  MAX_FINDING_CHECK_THRESHOLD,
  MIN_FINDING_CHECK_THRESHOLD,
} from '../../shared/utils/correctionCheck.js';
import type { AuthenticatedRequest } from '../auth.js';
import {
  dismissFindingCheckSuggestion,
  findingKeyExists,
  getFindingCheckSettings,
  listFindingCheckSuggestions,
  projectIdForFinalizeRun,
  setFindingCheckThreshold,
  undismissFindingCheckSuggestion,
} from '../finding-check-suggestions.js';
import { registerComponent, registerPath, z } from '../openapi/registry.js';
import { canViewProject } from '../project-visibility.js';
import { resolveVisibilityCaller } from '../project-visibility-middleware.js';
import { userCanReadSession } from '../session-ownership.js';
import type { Project, RouteDeps } from '../types.js';

export const FindingCheckSettingsRequestSchema = z
  .object({
    threshold: z
      .number()
      .int()
      .min(MIN_FINDING_CHECK_THRESHOLD)
      .max(MAX_FINDING_CHECK_THRESHOLD)
      .openapi({
        description: `Separate sessions a finding pattern must be raised in before a check is suggested. Default ${DEFAULT_FINDING_CHECK_THRESHOLD}.`,
      }),
  })
  .openapi('FindingCheckSettingsRequest');

const FindingCheckSettings = registerComponent(
  'FindingCheckSettings',
  z.object({
    threshold: z.number().int(),
    updatedBy: z.string().nullable(),
    updatedAt: z.number().int().nullable().openapi({ description: 'Unix millis; null = default.' }),
  }),
);

const FindingCheckSuggestionSchema = registerComponent(
  'FindingCheckSuggestion',
  z.object({
    findingKey: z.string().openapi({ description: 'Finding fingerprint (file + category).' }),
    filePath: z.string(),
    category: z.string(),
    sessionCount: z.number().int().openapi({ description: 'Separate sessions that raised it.' }),
    lastRaisedAt: z.number().int(),
    sourceFindingId: z.string().nullable().openapi({
      description:
        'Most recent finding with a reviewer thread from a session you can read; null when none is readable. Pass as `sourceId` with `sourceType: "finding"` to `POST /api/correction-checks`.',
    }),
    sourceBody: z.string().nullable(),
    examples: z
      .array(
        z.object({
          sessionId: z.string(),
          name: z.string().nullable().openapi({ description: 'Null when not readable by you.' }),
          agentId: z.string().nullable(),
          lastRaisedAt: z.number().int(),
        }),
      )
      .openapi({ description: 'Up to 5 sessions, most recent first.' }),
    latestRoundInRun: z.number().int().nullable().optional().openapi({
      description: 'Run-scoped list only: latest round of that run that raised the pattern.',
    }),
  }),
);

const SuggestionListResponse = z.object({
  projectId: z.string(),
  threshold: z.number().int(),
  suggestions: z.array(FindingCheckSuggestionSchema),
});

const FindingCheckDismissal = registerComponent(
  'FindingCheckDismissal',
  z.object({
    projectId: z.string(),
    findingKey: z.string(),
    dismissedBy: z.string().nullable(),
    dismissedAt: z.number().int(),
  }),
);

const ErrorResponse = z.object({ error: z.string(), code: z.string().optional() });
const errorContent = { 'application/json': { schema: ErrorResponse } };
const listContent = { 'application/json': { schema: SuggestionListResponse } };
const projectParams = z.object({ projectId: z.string() });
const keyParams = z.object({ projectId: z.string(), findingKey: z.string() });

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/finding-check-suggestions',
  tags: ['Finalize'],
  summary: 'List review findings that should become checks',
  description:
    "Finding patterns (file + category) the reviewer raised in at least the project's threshold of separate sessions, excluding patterns that already have a correction check or were dismissed.",
  request: { params: projectParams },
  responses: {
    200: { description: 'Suggestions, most sessions first.', content: listContent },
    404: { description: 'Project not found or not visible.', content: errorContent },
  },
});

registerPath({
  method: 'get',
  path: '/api/finalize-runs/{runId}/check-suggestions',
  tags: ['Finalize'],
  summary: 'Check suggestions for the patterns one Finalize run raised',
  request: { params: z.object({ runId: z.string() }) },
  responses: {
    200: { description: 'Suggestions with `latestRoundInRun`.', content: listContent },
    404: { description: 'Run not found or not visible.', content: errorContent },
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/finding-check-suggestions/{findingKey}/dismissal',
  tags: ['Finalize'],
  summary: 'Stop suggesting a check for a finding pattern',
  description: 'Permanent for the project until the dismissal is deleted.',
  request: { params: keyParams },
  responses: {
    200: {
      description: 'The dismissal (the first one if already dismissed).',
      content: { 'application/json': { schema: z.object({ dismissal: FindingCheckDismissal }) } },
    },
    404: { description: 'Project or finding pattern not found.', content: errorContent },
  },
});

registerPath({
  method: 'delete',
  path: '/api/projects/{projectId}/finding-check-suggestions/{findingKey}/dismissal',
  tags: ['Finalize'],
  summary: 'Undo a dismissed check suggestion',
  request: { params: keyParams },
  responses: {
    200: {
      description: 'Dismissal removed.',
      content: { 'application/json': { schema: z.object({ ok: z.literal(true) }) } },
    },
    404: {
      description: 'Project not found, or the pattern was not dismissed.',
      content: errorContent,
    },
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/finding-check-suggestions/settings',
  tags: ['Finalize'],
  summary: 'Repeated-finding suggestion threshold',
  request: { params: projectParams },
  responses: {
    200: {
      description: 'Current settings (defaults when never set).',
      content: { 'application/json': { schema: FindingCheckSettings } },
    },
    404: { description: 'Project not found or not visible.', content: errorContent },
  },
});

registerPath({
  method: 'put',
  path: '/api/projects/{projectId}/finding-check-suggestions/settings',
  tags: ['Finalize'],
  summary: 'Set the repeated-finding suggestion threshold',
  request: {
    params: projectParams,
    body: { content: { 'application/json': { schema: FindingCheckSettingsRequestSchema } } },
  },
  responses: {
    200: {
      description: 'Updated settings.',
      content: { 'application/json': { schema: FindingCheckSettings } },
    },
    400: { description: 'Threshold missing or out of range.', content: errorContent },
    404: { description: 'Project not found or not visible.', content: errorContent },
  },
});

export type FindingCheckSuggestionRouteDeps = Pick<RouteDeps, 'findProject'>;

export default function createFindingCheckSuggestionRoutes(
  deps: FindingCheckSuggestionRouteDeps,
): Router {
  const router = Router();

  const visibleProject = (req: Request, projectId: string): Project | null => {
    const project = deps.findProject(projectId);
    if (!project || !canViewProject(project, resolveVisibilityCaller(req))) return null;
    return project;
  };

  // Sessions the caller cannot read stay counted, but their names and
  // finding text never leave the server.
  const readable = (req: Request) => (sessionId: string) =>
    userCanReadSession(req as AuthenticatedRequest, sessionId);

  const caller = (req: Request): string | null => (req as AuthenticatedRequest).authUserId ?? null;

  router.get('/api/projects/:projectId/finding-check-suggestions', (req, res: Response) => {
    const project = visibleProject(req, String(req.params.projectId));
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    const { threshold } = getFindingCheckSettings(project.id);
    res.json({
      projectId: project.id,
      threshold,
      suggestions: listFindingCheckSuggestions(project.id, {
        threshold,
        canReadSession: readable(req),
      }),
    });
  });

  router.get('/api/finalize-runs/:runId/check-suggestions', (req, res: Response) => {
    const runId = String(req.params.runId);
    const projectId = projectIdForFinalizeRun(runId);
    const project = projectId ? visibleProject(req, projectId) : null;
    if (!project) {
      res.status(404).json({ error: 'Run not found' });
      return;
    }
    const { threshold } = getFindingCheckSettings(project.id);
    res.json({
      projectId: project.id,
      threshold,
      suggestions: listFindingCheckSuggestions(project.id, {
        threshold,
        runId,
        canReadSession: readable(req),
      }),
    });
  });

  router.post(
    '/api/projects/:projectId/finding-check-suggestions/:findingKey/dismissal',
    (req, res: Response) => {
      const project = visibleProject(req, String(req.params.projectId));
      const findingKey = String(req.params.findingKey);
      if (!project || !findingKeyExists(project.id, findingKey)) {
        res.status(404).json({ error: 'Finding pattern not found' });
        return;
      }
      res.json({
        dismissal: dismissFindingCheckSuggestion(project.id, findingKey, caller(req)),
      });
    },
  );

  router.delete(
    '/api/projects/:projectId/finding-check-suggestions/:findingKey/dismissal',
    (req, res: Response) => {
      const project = visibleProject(req, String(req.params.projectId));
      if (!project || !undismissFindingCheckSuggestion(project.id, String(req.params.findingKey))) {
        res.status(404).json({ error: 'No dismissal for this pattern' });
        return;
      }
      res.json({ ok: true });
    },
  );

  router.get('/api/projects/:projectId/finding-check-suggestions/settings', (req, res) => {
    const project = visibleProject(req, String(req.params.projectId));
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    res.json(getFindingCheckSettings(project.id));
  });

  router.put('/api/projects/:projectId/finding-check-suggestions/settings', (req, res) => {
    const project = visibleProject(req, String(req.params.projectId));
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    const parsed = FindingCheckSettingsRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: `threshold must be a whole number from ${MIN_FINDING_CHECK_THRESHOLD} to ${MAX_FINDING_CHECK_THRESHOLD}`,
        code: 'invalid_request',
      });
      return;
    }
    res.json(setFindingCheckThreshold(project.id, parsed.data.threshold, caller(req)));
  });

  return router;
}

/**
 * Zod schemas + OpenAPI registration for server/routes/verification-evidence.ts.
 */
import { z, registerPath, registerComponent } from '../openapi/registry.js';

const EvidenceComponent = registerComponent(
  'VerificationEvidence',
  z
    .object({
      id: z.string(),
      sessionId: z.string(),
      featureId: z.string(),
      featureName: z.string(),
      proof: z.array(z.string()).openapi({ description: 'Proof statements from the feature map.' }),
      result: z.enum(['pass', 'fail', 'unverifiable']).openapi({
        description:
          '`unverifiable`: this preview cannot exercise the feature (the note says why). It does not block the gate and is not a failure.',
      }),
      commitSha: z.string().nullable().openapi({ description: 'Worktree HEAD at capture.' }),
      fingerprint: z.string().nullable().openapi({
        description: 'Hash of the feature’s changed files at capture; a mismatch means stale.',
      }),
      note: z.string().nullable(),
      artifactId: z.string().nullable(),
      artifactUrl: z
        .string()
        .nullable()
        .openapi({ description: 'Relative URL of the screenshot.' }),
      createdBy: z.string().nullable(),
      createdAt: z.string(),
    })
    .openapi({ description: 'One recorded check of a feature in the session preview.' }),
);

const FeatureVerificationComponent = registerComponent(
  'FeatureVerification',
  z.object({
    featureId: z.string(),
    featureName: z.string(),
    route: z.string().nullable(),
    steps: z.array(z.string()),
    proof: z.array(z.string()),
    changedPaths: z.array(z.string()),
    fingerprint: z.string(),
    state: z.enum(['missing', 'stale', 'failed', 'passed', 'unverifiable']),
    latest: EvidenceComponent.nullable(),
  }),
);

const VerificationGateComponent = registerComponent(
  'VerificationGate',
  z
    .object({
      status: z.enum(['skipped', 'needs_verification', 'failed', 'passed']),
      skipReason: z
        .enum([
          'no_worktree',
          'no_preview',
          'no_feature_map',
          'feature_map_invalid',
          'base_unresolved',
          'no_mapped_changes',
          'shipped',
        ])
        .openapi({
          description:
            '`shipped`: the worktree is at a commit Finalize pushed (or a merged PR head of the session branch) with nothing on top.',
        })
        .nullable(),
      message: z.string(),
      headSha: z.string().nullable(),
      features: z.array(FeatureVerificationComponent),
      evidence: z.array(EvidenceComponent).openapi({ description: 'All evidence, newest first.' }),
    })
    .openapi({ description: 'Verification state of the features a session’s diff touches.' }),
);

registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/verification',
  tags: ['Sessions'],
  summary: 'Verification evidence for a session’s changed features',
  description:
    'Maps the session worktree’s changed files (against the merge base with origin/main, plus untracked files) to features in `.agent-hub/features.yaml` and reports, per feature, whether the dev agent recorded current preview evidence and whether it passed. Evidence is current when the feature’s changed files are unchanged since capture. Returns `skipped` with a reason when the project has no preview or feature map, no changed file maps to a feature, or the worktree is at a commit that already shipped through Finalize. A feature recorded `unverifiable` (the preview cannot reach it) does not block the gate. Advisory only; it never blocks Finalize.',
  request: {
    params: z.object({ sessionId: z.string().openapi({ description: 'Session ID.' }) }),
  },
  responses: {
    200: {
      description: 'Verification gate.',
      content: { 'application/json': { schema: VerificationGateComponent } },
    },
    404: {
      description: 'Session not found / not owned by caller.',
      content: { 'application/json': { schema: z.object({ error: z.string() }) } },
    },
  },
});

const PullParams = z.object({
  projectId: z.string().openapi({ description: 'Project ID.' }),
  number: z.string().openapi({ description: 'Pull request number.' }),
});

const ErrorBody = { 'application/json': { schema: z.object({ error: z.string() }) } };

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/pulls/{number}/verification',
  tags: ['Pull Requests'],
  summary: 'Verification evidence for the session behind a pull request',
  description:
    'Resolves an Agent Hub-hosted PR to the session whose worktree branch is its head branch, then returns that session’s verification gate (same shape as `GET /api/sessions/{sessionId}/verification`). Screenshot URLs point at the PR-scoped screenshot route, so anyone who can read the PR can view them. `sessionId` and `gate` are null when no single session in the project owns the head branch.',
  request: { params: PullParams },
  responses: {
    200: {
      description: 'Session and its verification gate, or nulls when the PR has no session.',
      content: {
        'application/json': {
          schema: z.object({
            sessionId: z.string().nullable(),
            gate: VerificationGateComponent.nullable(),
          }),
        },
      },
    },
    400: { description: 'Invalid PR number.', content: ErrorBody },
    404: { description: 'Project or pull request not found.', content: ErrorBody },
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/pulls/{number}/verification/artifacts/{artifactId}',
  tags: ['Pull Requests'],
  summary: 'Screenshot attached to a pull request’s verification evidence',
  description:
    'Serves the image bytes of a screenshot referenced by the PR session’s verification evidence. Any other artifact, or a non-raster file, returns 404.',
  request: {
    params: PullParams.extend({
      artifactId: z.string().openapi({ description: 'Artifact ID from the evidence record.' }),
    }),
  },
  responses: {
    200: {
      description: 'PNG, JPEG, WebP or GIF bytes.',
      content: { 'image/png': { schema: z.string().openapi({ format: 'binary' }) } },
    },
    400: { description: 'Invalid PR number.', content: ErrorBody },
    404: { description: 'Not a screenshot of this PR’s evidence.', content: ErrorBody },
    503: { description: 'Artifact storage unavailable.', content: ErrorBody },
  },
});

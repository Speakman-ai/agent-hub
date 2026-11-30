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
      result: z.enum(['pass', 'fail']),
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
    state: z.enum(['missing', 'stale', 'failed', 'passed']),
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
        ])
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
    'Maps the session worktree’s changed files (against the merge base with origin/main, plus untracked files) to features in `.agent-hub/features.yaml` and reports, per feature, whether the dev agent recorded current preview evidence and whether it passed. Evidence is current when the feature’s changed files are unchanged since capture. Returns `skipped` with a reason when the project has no preview or feature map, or no changed file maps to a feature. Advisory only; it never blocks Finalize.',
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

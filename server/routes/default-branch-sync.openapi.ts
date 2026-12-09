/**
 * Zod schemas + OpenAPI registration for the local default branch sync
 * routes (`server/routes/default-branch-sync.ts`).
 */
import { z, registerPath, registerComponent } from '../openapi/registry.js';

const jsonContent = <T extends z.ZodTypeAny>(schema: T) => ({
  'application/json': { schema },
});

const ErrorResponse = registerComponent('DefaultBranchSyncError', z.object({ error: z.string() }));

const SyncResult = registerComponent(
  'DefaultBranchSyncResult',
  z.object({
    status: z.enum(['updated', 'up_to_date', 'skipped', 'diverged', 'dirty', 'busy', 'error']),
    message: z.string().openapi({ description: 'What happened, in plain language.' }),
    remote: z.string().optional(),
    branch: z.string().optional(),
    beforeSha: z.string().nullable().optional(),
    afterSha: z.string().optional(),
    checkedAt: z.string().openapi({ description: 'ISO time of the check.' }),
  }),
);

const SyncState = registerComponent(
  'DefaultBranchSyncState',
  z.object({
    enabled: z.boolean().openapi({
      description: 'The project has `syncDefaultBranch` on and this server runs the sync.',
    }),
    available: z.boolean().openapi({
      description: 'This server can sync project folders (the local desktop app).',
    }),
    last: SyncResult.nullable().openapi({
      description: 'The last sync since this server started, or null.',
    }),
  }),
);

const params = z.object({ projectId: z.string() });

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/default-branch-sync',
  tags: ['Projects'],
  summary: "Last sync of the project folder's default branch",
  description:
    'Desktop app: whether the project folder keeps its default branch current with its remote, and the last result. Served by this machine even for a project linked to a Hub.',
  request: { params },
  responses: {
    200: { description: 'Sync state', content: jsonContent(SyncState) },
    404: { description: 'Project not found', content: jsonContent(ErrorResponse) },
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/default-branch-sync',
  tags: ['Projects'],
  summary: "Sync the project folder's default branch now",
  description:
    'Desktop app: fetch the remote default branch and fast-forward the local one. Local commits, uncommitted changes on the checked-out branch and a merge or rebase in progress are left alone and reported in `status`. `409` when the setting is off or the server is a hosted Hub.',
  request: { params },
  responses: {
    200: { description: 'Sync result', content: jsonContent(SyncResult) },
    404: { description: 'Project not found', content: jsonContent(ErrorResponse) },
    409: { description: 'Sync is not on for this project', content: jsonContent(ErrorResponse) },
  },
});

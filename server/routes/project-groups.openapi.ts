/**
 * Zod schemas + OpenAPI registrations for per-user project group labels
 * (`server/routes/project-groups.ts`).
 */
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import { PROJECT_GROUP_LABEL_MAX } from '../project-groups-store.js';

const ErrorResponse = registerComponent(
  'ProjectGroupsErrorResponse',
  z.object({ error: z.string() }).openapi({ description: 'Error envelope.' }),
);

export const ProjectGroupsSchema = registerComponent(
  'ProjectGroups',
  z
    .object({
      labels: z.array(z.string()).openapi({
        description:
          "The caller's group labels in display order. Only labels some project carries.",
      }),
      projects: z.record(z.string(), z.string()).openapi({
        description: 'Project id to group label for the projects the caller has labelled.',
      }),
    })
    .openapi({ description: "The caller's own grouping of projects in the project switcher." }),
);

export const UpdateProjectGroupsRequestSchema = registerComponent(
  'UpdateProjectGroupsRequest',
  z
    .object({
      projectId: z
        .string()
        .min(1)
        .optional()
        .openapi({ description: 'Project to label. Requires `label`.' }),
      label: z.string().max(PROJECT_GROUP_LABEL_MAX).nullable().optional().openapi({
        description: 'Label for `projectId`. Trimmed; null, empty or whitespace clears the label.',
      }),
      labels: z.array(z.string().max(PROJECT_GROUP_LABEL_MAX)).max(500).optional().openapi({
        description:
          'New label order. Listed labels come first; unlisted ones keep their order after them. Unknown labels are ignored.',
      }),
    })
    .strict()
    .refine((b) => b.projectId !== undefined || b.labels !== undefined, {
      message: 'Send projectId with label, labels, or both',
    })
    .refine((b) => (b.projectId === undefined) === (b.label === undefined), {
      message: 'projectId and label go together',
    }),
);

const err = (description: string) => ({
  description,
  content: { 'application/json': { schema: ErrorResponse } },
});

registerPath({
  method: 'get',
  path: '/api/me/project-groups',
  tags: ['Projects'],
  summary: "Get the caller's project group labels",
  description:
    'Per user. Only projects the caller can see are returned. On the desktop app, labels for Hub-linked projects are stored locally under the local project id.',
  responses: {
    200: {
      description: 'Label order and project-to-label map.',
      content: { 'application/json': { schema: ProjectGroupsSchema } },
    },
    401: err('Not authenticated.'),
  },
});

registerPath({
  method: 'put',
  path: '/api/me/project-groups',
  tags: ['Projects'],
  summary: "Set or clear a project's group label, or reorder labels",
  description: 'A label that no project carries any more is dropped from the order.',
  request: {
    body: { content: { 'application/json': { schema: UpdateProjectGroupsRequestSchema } } },
  },
  responses: {
    200: {
      description: 'The updated grouping.',
      content: { 'application/json': { schema: ProjectGroupsSchema } },
    },
    400: err('Invalid body.'),
    401: err('Not authenticated.'),
    404: err('Project not found or not visible to the caller.'),
  },
});

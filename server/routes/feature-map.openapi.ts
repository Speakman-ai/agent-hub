/**
 * Zod schemas + OpenAPI registrations for the feature map routes
 * (`server/routes/feature-map.ts`).
 */
import { z, registerPath, registerComponent } from '../openapi/registry.js';

const jsonContent = <T extends z.ZodTypeAny>(schema: T) => ({
  'application/json': { schema },
});

const FeatureMapError = registerComponent(
  'FeatureMapError',
  z
    .object({
      message: z.string(),
      line: z.number().int().nullable().openapi({ description: '1-based line in the YAML file.' }),
      path: z
        .string()
        .nullable()
        .openapi({ description: 'Dotted key path, e.g. `features.3.steps`.' }),
    })
    .openapi({ description: 'Why `.agent-hub/features.yaml` failed to parse or validate.' }),
);

const ErrorResponse = registerComponent(
  'FeatureMapErrorResponse',
  z
    .object({
      error: z.string(),
      message: z.string().optional(),
      line: z.number().int().nullable().optional(),
      path: z.string().nullable().optional(),
    })
    .openapi({ description: 'Error envelope for feature map routes.' }),
);

const errorResponse = (description: string) => ({
  description,
  content: jsonContent(ErrorResponse),
});

const FeatureEntry = registerComponent(
  'FeatureEntry',
  z
    .object({
      id: z.string().openapi({ description: 'Stable kebab-case id.' }),
      name: z.string().openapi({ description: "Feature name from the user's point of view." }),
      aliases: z.array(z.string()),
      requiresSignIn: z.boolean().optional().openapi({
        description:
          'Whether the server answers the route only after signing in. Left out when the map does not say.',
      }),
      signUp: z.boolean().optional().openapi({
        description:
          'Whether the route is the sign-up page of the deployed app, at most one in a map.',
      }),
      description: z.string().nullable(),
      route: z.string().nullable().openapi({ description: 'Route a user opens first.' }),
      steps: z.array(z.string()).openapi({ description: 'How a user reaches and uses it.' }),
      proof: z
        .array(z.string())
        .openapi({ description: 'Observable outcomes that prove it works.' }),
      paths: z.array(z.string()).openapi({ description: 'Repo path globs the feature owns.' }),
    })
    .openapi({ description: 'One feature map entry.' }),
);

const params = z.object({ projectId: z.string() });

const GetResponse = registerComponent(
  'FeatureMapResponse',
  z
    .object({
      project_id: z.string(),
      path: z.string().openapi({ description: 'Repo-relative path of the map file.' }),
      exists: z.boolean(),
      content: z.string().nullable().openapi({ description: 'Raw YAML, null when absent.' }),
      features: z.array(FeatureEntry).openapi({ description: 'Empty when the file is malformed.' }),
      error: FeatureMapError.nullable(),
    })
    .openapi({ description: "The project's feature map." }),
);

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/features',
  tags: ['Projects'],
  summary: "Get the project's feature map",
  description:
    'Reads `.agent-hub/features.yaml` from the project checkout. A malformed file still returns 200 with `error` set and no features.',
  request: { params },
  responses: {
    200: { description: 'Feature map.', content: jsonContent(GetResponse) },
    404: errorResponse('Project not found.'),
    409: errorResponse('Project has no checkout directory.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/features/list',
  tags: ['Projects'],
  summary: 'List feature ids and names',
  description: 'Cheap listing for tools that iterate the whole map.',
  request: { params },
  responses: {
    200: {
      description: 'Feature ids and names.',
      content: jsonContent(
        z.object({
          project_id: z.string(),
          features: z.array(z.object({ id: z.string(), name: z.string() })),
          error: FeatureMapError.nullable(),
        }),
      ),
    },
    404: errorResponse('Project not found.'),
    409: errorResponse('Project has no checkout directory.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/features/{featureId}',
  tags: ['Projects'],
  summary: 'Get one feature map entry',
  request: { params: params.extend({ featureId: z.string() }) },
  responses: {
    200: {
      description: 'The entry.',
      content: jsonContent(z.object({ project_id: z.string(), feature: FeatureEntry })),
    },
    404: errorResponse('Project or feature not found.'),
    409: errorResponse('Project has no checkout directory.'),
    422: errorResponse('The feature map file is malformed.'),
  },
});

registerPath({
  method: 'put',
  path: '/api/projects/{projectId}/features',
  tags: ['Projects'],
  summary: "Replace the project's feature map",
  description:
    'Admin+. Validates the YAML, then writes `.agent-hub/features.yaml` in the project checkout. The file is not committed.',
  request: {
    params,
    body: {
      content: jsonContent(
        z.object({ content: z.string().openapi({ description: 'Full YAML text.' }) }),
      ),
    },
  },
  responses: {
    200: {
      description: 'Saved.',
      content: jsonContent(
        z.object({ ok: z.literal(true), project_id: z.string(), features: z.array(FeatureEntry) }),
      ),
    },
    400: errorResponse('Missing content or `feature_map_invalid` with line and path.'),
    403: errorResponse('Caller lacks the Admin role.'),
    404: errorResponse('Project not found.'),
    409: errorResponse('Project has no checkout directory.'),
    500: errorResponse('Write failed.'),
  },
});

/**
 * Zod schemas + OpenAPI registrations for the caller's product tour progress
 * (`server/routes/me-tours.ts`).
 */

import { z, registerPath, registerComponent } from '../openapi/registry.js';

const ErrorResponse = registerComponent(
  'TourStateErrorResponse',
  z.object({ error: z.string() }).openapi({ description: 'Error envelope.' }),
);

export const TOUR_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PART_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

export const TourIdParamSchema = z.object({
  tourId: z
    .string()
    .regex(TOUR_ID_PATTERN)
    .openapi({ description: 'Tour id, e.g. `main` or `code-mode`.' }),
});

export const PutTourStateRequestSchema = registerComponent(
  'PutTourStateRequest',
  z
    .object({
      status: z.enum(['completed', 'dismissed']).openapi({
        description: '`completed` when the user finished, `dismissed` on Skip or Esc.',
      }),
      version: z.number().int().min(1).max(1_000_000).openapi({
        description: 'Version of the tour the user saw. A newer client version shows it again.',
      }),
      completedParts: z.array(z.string().regex(PART_PATTERN)).max(32).default([]).openapi({
        description: 'Parts of the tour the user finished, e.g. `["a"]`.',
      }),
    })
    .strict()
    .openapi({ description: 'What the user did with a tour.' }),
);

export const TourStateSchema = registerComponent(
  'TourState',
  z
    .object({
      tourId: z.string(),
      status: z.enum(['completed', 'dismissed']),
      version: z.number().int(),
      completedParts: z.array(z.string()),
      updatedAt: z.string(),
    })
    .openapi({ description: 'One tour the caller has finished or dismissed.' }),
);

export const TourStateListSchema = registerComponent(
  'TourStateList',
  z.object({ tours: z.array(TourStateSchema) }).openapi({
    description: 'Every tour with a stored state for the caller. Absent = never seen.',
  }),
);

registerPath({
  method: 'get',
  path: '/api/me/tours',
  tags: ['Tours'],
  summary: "List the calling user's product tour progress",
  responses: {
    200: {
      description: 'Stored tour states.',
      content: { 'application/json': { schema: TourStateListSchema } },
    },
    401: {
      description: 'Not authenticated.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
  },
});

registerPath({
  method: 'put',
  path: '/api/me/tours/{tourId}',
  tags: ['Tours'],
  summary: 'Record that the caller finished or dismissed a tour',
  request: {
    params: TourIdParamSchema,
    body: { content: { 'application/json': { schema: PutTourStateRequestSchema } } },
  },
  responses: {
    200: {
      description: 'The stored state.',
      content: { 'application/json': { schema: TourStateSchema } },
    },
    400: {
      description: 'Bad tour id or body.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
    401: {
      description: 'Not authenticated.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
  },
});

/** Schemas of `production-database.ts`. */
import { z, registerPath } from '../openapi/registry.js';
import {
  DATABASE_RESTORE_STATES,
  PRODUCTION_DATABASE_STATES,
} from '../../shared/utils/productionDatabase.js';

const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const err = (description: string) => ({
  description,
  content: json(z.object({ error: z.string(), code: z.string().optional() })),
});
const time = (description: string) => z.string().openapi({ description });

export const RestoreRequestSchema = z
  .object({
    time: z.string().datetime({ offset: true }).openapi({
      description: 'The moment to go back to, to the second, inside `backup`.',
      example: '2026-12-30T14:05:09Z',
    }),
  })
  .strict();

const Body = z.object({
  state: z.enum(PRODUCTION_DATABASE_STATES).openapi({
    description: '`none`: the app has none yet. `waiting`: it is being made.',
  }),
  detail: z.string().nullable(),
  sizeBytes: z.number().int().nullable(),
  limitBytes: z.number().int().nullable().openapi({
    description: 'The owner is told at 80% and 100%. Nothing is stopped at the limit.',
  }),
  measuredAt: z.string().nullable(),
  backup: z
    .object({ from: z.string(), to: z.string(), retentionDays: z.number().int() })
    .nullable()
    .openapi({ description: 'A restore can go to any second from `from` to `to`.' }),
  drill: z
    .object({ ok: z.boolean(), detail: z.string(), at: z.string() })
    .nullable()
    .openapi({ description: 'The last weekly test that the newest backup can be restored.' }),
  databases: z.array(
    z.object({
      id: z.string(),
      active: z.boolean().openapi({ description: 'The app gets this one at its next start.' }),
      inUse: z.boolean().openapi({ description: 'The app was last started with this one.' }),
      restoredTo: z.string().nullable(),
      createdAt: z.string(),
    }),
  ),
  restores: z.array(
    z.object({
      id: z.string(),
      state: z.enum(DATABASE_RESTORE_STATES),
      restoreTo: time('What was asked for.'),
      detail: z.string().nullable(),
      startedAt: z.string(),
      finishedAt: z.string().nullable(),
    }),
  ),
  password: z
    .object({
      changedAt: z.string(),
      state: z.enum(['settled', 'changing', 'old_still_works']),
    })
    .nullable(),
  canManage: z.boolean().openapi({ description: 'Whether this caller is an Admin or Owner.' }),
});

const BASE = '/api/projects/{projectId}/production/database';
const Project = z.object({ projectId: z.string() });
const One = z.object({ projectId: z.string(), databaseId: z.string() });
const notHere = err('No such project, or it was created without the self-running option.');
const personOnly = err(
  'Not an Admin, or not a person signed in to Agent Hub (`production_database_requires_person`).',
);
const refused = err(
  'Not possible now. `code` says why, such as `restore_time_not_covered`, `restore_under_way`, `too_many_databases`, `database_in_use` or `production_database_not_ready`.',
);

registerPath({
  method: 'get',
  path: BASE,
  tags: ['Environments'],
  summary: "The database of a self-running project's production app",
  description: 'Holds no address, user name or password.',
  request: { params: Project },
  responses: { 200: { description: 'Its state.', content: json(Body) }, 404: notHere },
});

registerPath({
  method: 'post',
  path: `${BASE}/restores`,
  tags: ['Environments'],
  summary: 'Restore into a new database (Admin)',
  description:
    'People only: agent credentials are refused. The database in use is not changed, and the app goes on using it.',
  request: { params: Project, body: { content: json(RestoreRequestSchema) } },
  responses: {
    202: { description: 'It is on its way.', content: json(Body) },
    400: err('Not a time.'),
    403: personOnly,
    404: notHere,
    409: refused,
  },
});

registerPath({
  method: 'post',
  path: `${BASE}/databases/{databaseId}/use`,
  tags: ['Environments'],
  summary: 'Switch the app to another of its databases (Admin)',
  description:
    'People only: agent credentials are refused. Takes effect when the app is next started. The database it used is kept.',
  request: { params: One },
  responses: {
    200: { description: 'Switched.', content: json(Body) },
    403: personOnly,
    404: notHere,
    409: refused,
  },
});

registerPath({
  method: 'delete',
  path: `${BASE}/databases/{databaseId}`,
  tags: ['Environments'],
  summary: 'Delete a database the app does not use (Admin)',
  description: 'People only: agent credentials are refused.',
  request: { params: One },
  responses: {
    200: { description: 'It is being deleted.', content: json(Body) },
    403: personOnly,
    404: notHere,
    409: refused,
  },
});

registerPath({
  method: 'post',
  path: `${BASE}/password`,
  tags: ['Environments'],
  summary: 'Change the password of the database (Admin)',
  description:
    'People only: agent credentials are refused. The app gets the new password when it is next started. The old one works until no running copy of the app uses it. The answer does not hold the password.',
  request: { params: Project },
  responses: {
    202: { description: 'It is being changed.', content: json(Body) },
    403: personOnly,
    404: notHere,
    409: refused,
  },
});

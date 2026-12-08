/**
 * Zod schemas + OpenAPI registrations for `server/routes/epic-run-target.ts`.
 */
import { z, registerPath, registerComponent } from '../openapi/registry.js';

export const EpicRunTargetSchema = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('cloud') }),
    z.object({ kind: z.literal('local') }).openapi({
      description:
        'A project that lives only in the desktop app: its workers run on this computer, and the target cannot be changed.',
    }),
    z.object({
      kind: z.literal('desktop'),
      machineId: z.string().nullable().openapi({
        description: "Null when the machine is another person's: the Hub never names it.",
      }),
      machineName: z.string().nullable().openapi({
        description: 'Reads "another person\'s computer" when the machine is not the caller\'s.',
      }),
      userId: z.string().openapi({ description: 'Whose machine it is.' }),
      otherPerson: z.boolean().optional().openapi({
        description: "True when the machine is another person's; its id and name are withheld.",
      }),
    }),
  ])
  .openapi('EpicRunTarget', {
    description:
      "Where the epic's worker sessions run: the cloud, a desktop machine, or this computer for a project with no Hub.",
  });

export const KnownDesktopMachineSchema = registerComponent(
  'KnownDesktopMachine',
  z
    .object({
      machineId: z.string(),
      machineName: z.string(),
      userId: z.string().nullable().optional().openapi({
        description: 'The caller: whose machine it is.',
      }),
      online: z.boolean(),
      linked: z.boolean().nullable().openapi({
        description: 'A folder on the machine is linked to the project. Null while it is offline.',
      }),
    })
    .openapi({
      description:
        "One of the caller's desktop machines for the project: connected now, or used for a desktop-run session before.",
    }),
);

export const EpicRunTargetViewSchema = registerComponent(
  'EpicRunTargetView',
  z.object({
    target: EpicRunTargetSchema,
    wait: z.string().nullable().openapi({
      description: "Why dispatch to the epic's machine is waiting right now, or null.",
    }),
    machines: z.array(KnownDesktopMachineSchema).openapi({
      description: "The caller's machines the epic could run its workers on.",
    }),
    canSetMachine: z.boolean().openapi({
      description:
        'The caller may pick one of their machines: they started the epic, or nobody has yet.',
    }),
  }),
);

export const SetEpicRunTargetRequestSchema = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('cloud') }),
    z.object({ kind: z.literal('desktop'), machineId: z.string().trim().min(1).max(200) }),
  ])
  .openapi('SetEpicRunTargetRequest');

const ErrorResponse = z.object({ error: z.string() });
const params = z.object({ projectId: z.string(), epicId: z.string() });

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/board/epics/{epicId}/run-target',
  tags: ['Board'],
  summary: "Where an epic's workers run, and the caller's machines to choose from",
  request: { params },
  responses: {
    200: {
      description: 'The current target and choices.',
      content: { 'application/json': { schema: EpicRunTargetViewSchema } },
    },
    404: {
      description: 'Feature not found.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
  },
});

registerPath({
  method: 'put',
  path: '/api/projects/{projectId}/board/epics/{epicId}/run-target',
  tags: ['Board'],
  summary: "Set where an epic's workers run",
  description:
    "Cloud is the default and anyone who can edit the epic may choose it. A desktop target must be one of the signed-in caller's own machines, and only the person who started the epic (or anyone, before it was started) may set it. Workers already running stay where they are; cards dispatched afterwards follow the new target. Phases use the epic's target.",
  request: {
    params,
    body: { content: { 'application/json': { schema: SetEpicRunTargetRequestSchema } } },
  },
  responses: {
    200: {
      description: 'The target after the change.',
      content: { 'application/json': { schema: EpicRunTargetViewSchema } },
    },
    400: {
      description: 'Invalid body, or the machine is not one of the caller’s for this project.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
    403: {
      description:
        'No signed-in user for a desktop target, or someone other than the epic’s starter asked for one.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
    409: {
      description:
        'The project lives only in the desktop app, so its workers always run on this computer.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
    404: {
      description: 'Feature not found.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
  },
});

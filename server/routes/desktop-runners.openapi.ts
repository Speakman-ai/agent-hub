/**
 * Zod schemas + OpenAPI registrations for `server/routes/desktop-runners.ts`.
 */

import { z, registerPath, registerComponent } from '../openapi/registry.js';

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/desktop-runners',
  tags: ['Desktop runners'],
  summary: "List the caller's connected machines and whether this project has a linked folder",
  request: { params: z.object({ projectId: z.string() }) },
  responses: {
    200: {
      description: 'Connected machines belonging to the caller.',
      content: {
        'application/json': {
          schema: z.object({
            runners: z.array(
              z.object({
                machineId: z.string(),
                machineName: z.string(),
                userId: z.string().openapi({ description: 'The caller: whose machine it is.' }),
                linked: z.boolean(),
              }),
            ),
            detachedMachineIds: z.array(z.string()).openapi({
              description:
                'Machines the caller detached from this project. Not in `runners`; their sessions belong under Cloud.',
            }),
          }),
        },
      },
    },
    401: {
      description: 'A signed-in user is required.',
      content: { 'application/json': { schema: z.object({ error: z.string() }) } },
    },
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/desktop-runners/{machineId}/detach',
  tags: ['Desktop runners'],
  summary: "Detach one of the caller's machines from this project",
  description:
    "Hides the machine's section in this project for the caller; its sessions are kept and listed under Cloud. The machine is back in the project once it connects with a folder linked to it.",
  request: { params: z.object({ projectId: z.string(), machineId: z.string() }) },
  responses: {
    200: {
      description: 'Detached.',
      content: {
        'application/json': {
          schema: z.object({ ok: z.literal(true), machineId: z.string() }),
        },
      },
    },
    401: {
      description: 'A signed-in user is required.',
      content: { 'application/json': { schema: z.object({ error: z.string() }) } },
    },
    409: {
      description: 'The machine is connected with a folder linked to this project.',
      content: {
        'application/json': {
          schema: z.object({ error: z.string(), code: z.literal('machine_linked') }),
        },
      },
    },
  },
});

export const DesktopRunnerSchema = registerComponent(
  'DesktopRunner',
  z
    .object({
      machineId: z
        .string()
        .openapi({ description: 'Stable id the desktop app keeps per install.' }),
      machineName: z.string(),
      userId: z.string().openapi({ description: 'The caller: whose machine it is.' }),
      appVersion: z.string(),
      connectedAt: z.string(),
      folders: z
        .array(
          z.object({
            remoteProjectId: z.string(),
            folderName: z
              .string()
              .openapi({ description: 'Basename of the linked local folder. No full path.' }),
          }),
        )
        .openapi({ description: 'Projects on this Hub the machine has a linked folder for.' }),
    })
    .openapi({ description: "A desktop app connected to this Hub with the caller's key." }),
);

registerPath({
  method: 'get',
  path: '/api/desktop-runners',
  tags: ['Desktop runners'],
  summary: "List the caller's desktop apps connected to this Hub",
  description:
    'Machines connected over `/api/desktop-runner/ws` with one of the caller\'s personal API keys and with "Allow local sessions" on. Other users\' machines are never listed.',
  responses: {
    200: {
      description: 'Connected machines.',
      content: {
        'application/json': { schema: z.object({ runners: z.array(DesktopRunnerSchema) }) },
      },
    },
    401: {
      description: 'No per-user identity on the request (for example the global API key).',
      content: { 'application/json': { schema: z.object({ error: z.string() }) } },
    },
  },
});

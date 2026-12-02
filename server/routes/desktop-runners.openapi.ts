/**
 * Zod schemas + OpenAPI registrations for `server/routes/desktop-runners.ts`.
 */

import { z, registerPath, registerComponent } from '../openapi/registry.js';

export const DesktopRunnerSchema = registerComponent(
  'DesktopRunner',
  z
    .object({
      machineId: z
        .string()
        .openapi({ description: 'Stable id the desktop app keeps per install.' }),
      machineName: z.string(),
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

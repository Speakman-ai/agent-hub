/**
 * Zod schemas + OpenAPI registration for `server/routes/local-running-turns.ts`.
 */
import { z, registerPath, registerComponent } from '../openapi/registry.js';

export const LocalRunningTurnsSchema = registerComponent(
  'LocalRunningTurns',
  z
    .object({
      turns: z.array(
        z.object({
          sessionId: z.string(),
          name: z.string().nullable().openapi({ description: 'Session name, when it has one.' }),
        }),
      ),
    })
    .openapi({ description: 'Agent turns running on this desktop app right now.' }),
);

registerPath({
  method: 'get',
  path: '/api/local/running-turns',
  tags: ['Desktop'],
  summary: 'List agent turns running in the desktop app (local mode only)',
  description:
    'The desktop app reads this before restarting to install an update, so it can offer to wait for running turns instead of stopping them. Includes turns typed by the owner and automated ones. 400 outside local mode.',
  responses: {
    200: {
      description: 'Running turns, oldest session id first.',
      content: { 'application/json': { schema: LocalRunningTurnsSchema } },
    },
    400: { description: 'Not the bundled desktop server.' },
  },
});

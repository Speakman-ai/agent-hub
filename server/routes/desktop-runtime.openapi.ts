/**
 * Zod schemas + OpenAPI registration for `server/routes/desktop-runtime.ts`.
 */
import { z, registerPath, registerComponent } from '../openapi/registry.js';

export const DesktopRuntimeStatusSchema = registerComponent(
  'DesktopRuntimeStatus',
  z
    .object({
      available: z.boolean().openapi({
        description:
          'Whether desktops can run on this host. Always true: desktops run in containers.',
      }),
      configured: z.enum(['auto', 'container']).openapi({
        description: 'The `desktopRuntime` config value.',
      }),
      kind: z.enum(['container']).openapi({ description: 'Active backend.' }),
      containerPlacement: z.enum(['runner-fleet', 'hub-docker']).openapi({
        description: 'Where container desktops run.',
      }),
      reason: z.string().openapi({ description: 'Where desktops run on this host.' }),
      screen: z.object({ width: z.number().int(), height: z.number().int() }),
    })
    .openapi({ description: 'Agent desktop runtime backend for this host.' }),
);

registerPath({
  method: 'get',
  path: '/api/desktop/runtime',
  tags: ['Desktop'],
  summary: 'Report the active agent desktop runtime backend and why',
  responses: {
    200: {
      description: 'Backend selection for this host.',
      content: { 'application/json': { schema: DesktopRuntimeStatusSchema } },
    },
  },
});

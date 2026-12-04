/**
 * Zod schemas + OpenAPI registrations for `server/routes/desktop-setup.ts`.
 */
import { ENGINE_START_FAILURE_KINDS } from '../../shared/utils/engineStartFailure.js';
import { SETUP_ENGINES } from '../../shared/utils/desktopSetup.js';
import { z, registerPath, registerComponent } from '../openapi/registry.js';

const ErrorResponse = registerComponent(
  'DesktopSetupErrorResponse',
  z
    .object({
      error: z.string(),
      code: z.string().openapi({
        description:
          'Machine-readable reason: `requires_local_mode`, `agent_caller`, `unknown_engine`.',
      }),
    })
    .openapi({ description: 'Error envelope.' }),
);

export const SetupEngineCheckSchema = registerComponent(
  'DesktopSetupEngineCheck',
  z
    .object({
      engine: z.string(),
      status: z.enum(['ready', ...ENGINE_START_FAILURE_KINDS]).openapi({
        description:
          '`ready`: the CLI starts. Otherwise why it does not: not installed, install broken, not signed in, or failed to start.',
      }),
      auth: z.enum(['signed_in', 'api_key', 'unknown']).optional().openapi({
        description:
          'With `ready`: signed in per its status command, an API key in its environment, or no cheap way to tell.',
      }),
    })
    .openapi({ description: "One engine CLI's start check on this computer." }),
);

export const EngineParam = z.object({
  engine: z.enum(SETUP_ENGINES).openapi({ description: 'Engine id, e.g. `claude-code`.' }),
});

registerPath({
  method: 'get',
  path: '/api/desktop-setup/engines',
  tags: ['Local'],
  summary: 'Which agent CLIs start and are signed in on this computer (local desktop app only)',
  description:
    'Runs the same engine start check local reviews use, for every engine first-run setup lists. A pass is cached briefly; `recheck=1` runs the check again now.',
  request: {
    query: z.object({
      recheck: z.enum(['0', '1']).optional(),
    }),
  },
  responses: {
    200: {
      description: 'Per-engine results, in setup order, and the computer platform.',
      content: {
        'application/json': {
          schema: z.object({
            platform: z.string().openapi({ description: '`darwin`, `linux` or `win32`.' }),
            engines: z.array(SetupEngineCheckSchema),
          }),
        },
      },
    },
    400: {
      description: 'Not the desktop app local server.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
  },
});

registerPath({
  method: 'post',
  path: '/api/desktop-setup/engines/{engine}/test',
  tags: ['Local'],
  summary: 'Send one short test request through an agent CLI (local desktop app only)',
  description:
    'For a CLI with no cheap sign-in check. Sends a minimal prompt with the user account; only called when the person presses Test.',
  request: { params: EngineParam },
  responses: {
    200: {
      description: 'Whether the CLI answered.',
      content: {
        'application/json': {
          schema: z.object({
            result: z.enum(['passed', 'failed']),
            message: z.string().nullable(),
          }),
        },
      },
    },
    400: {
      description: 'Not the desktop app local server, or an unknown engine.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
    403: {
      description: 'Agents may not send requests on the user account from here.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
  },
});

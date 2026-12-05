/**
 * Zod schemas + OpenAPI registrations for `server/routes/local-network.ts`.
 */
import { z, registerPath, registerComponent } from '../openapi/registry.js';

export const LocalNetworkStatusSchema = registerComponent(
  'LocalNetworkStatus',
  z
    .object({
      networkAccess: z.boolean().openapi({
        description: 'Whether other devices may reach the desktop server (with the pairing token).',
      }),
      boundHost: z.string().openapi({ description: 'Address the server is listening on now.' }),
      port: z.number().int(),
      restartRequired: z.boolean().openapi({
        description: 'True when the setting needs an app restart to change the bind address.',
      }),
      pairingTokenSet: z.boolean(),
      pairingTokenCreatedAt: z.string().nullable(),
      upgradeNoticePending: z.boolean().openapi({
        description: 'An upgrade kept network access on and the owner has not seen the notice.',
      }),
      addresses: z.array(z.string()).openapi({
        description: 'URLs other devices can use to reach this machine. Empty when access is off.',
      }),
    })
    .openapi({ description: 'Desktop app network access state. Loopback callers only.' }),
);

const LocalNetworkUpdateSchema = z.object({
  networkAccess: z.boolean().optional(),
  dismissUpgradeNotice: z.boolean().optional(),
});

const PairingTokenResponseSchema = LocalNetworkStatusSchema.extend({
  token: z.string().openapi({
    description: 'The new pairing token. Shown once: the server keeps only its hash.',
  }),
});

const PairRequestSchema = z.object({ token: z.string() });
const ErrorSchema = z.object({ error: z.string() });

const notLocal = {
  403: {
    description: 'Caller is not on loopback.',
    content: { 'application/json': { schema: ErrorSchema } },
  },
  404: {
    description: 'Not the desktop app (local mode).',
    content: { 'application/json': { schema: ErrorSchema } },
  },
};

registerPath({
  method: 'get',
  path: '/api/local-network',
  tags: ['Desktop'],
  summary: 'Read desktop network access and pairing state',
  responses: {
    200: {
      description: 'Current state.',
      content: { 'application/json': { schema: LocalNetworkStatusSchema } },
    },
    ...notLocal,
  },
});

registerPath({
  method: 'put',
  path: '/api/local-network',
  tags: ['Desktop'],
  summary: 'Turn desktop network access on or off, or dismiss the upgrade notice',
  request: { body: { content: { 'application/json': { schema: LocalNetworkUpdateSchema } } } },
  responses: {
    200: {
      description: 'Updated state.',
      content: { 'application/json': { schema: LocalNetworkStatusSchema } },
    },
    400: {
      description: 'Invalid body.',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    ...notLocal,
  },
});

registerPath({
  method: 'post',
  path: '/api/local-network/pairing-token',
  tags: ['Desktop'],
  summary: 'Generate a new pairing token, replacing the old one',
  responses: {
    200: {
      description: 'The new token and updated state.',
      content: { 'application/json': { schema: PairingTokenResponseSchema } },
    },
    ...notLocal,
  },
});

registerPath({
  method: 'post',
  path: '/api/local-network/pair',
  tags: ['Desktop'],
  summary: 'Pair this device with the desktop app using its pairing token',
  description:
    'Sets an HttpOnly, SameSite=Strict cookie holding the token so the web client on another device is admitted.',
  request: { body: { content: { 'application/json': { schema: PairRequestSchema } } } },
  responses: {
    204: { description: 'Paired. The response sets the pairing cookie.' },
    401: {
      description: 'Token does not match.',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    404: {
      description: 'Not the desktop app (local mode).',
      content: { 'application/json': { schema: ErrorSchema } },
    },
  },
});

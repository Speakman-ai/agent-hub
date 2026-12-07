/**
 * Zod schemas + OpenAPI registrations for `server/routes/chrome-extension.ts`
 * and the extension's WebSocket.
 */

import { z, registerPath, registerComponent } from '../openapi/registry.js';

export const ChromeBrowserSchema = registerComponent(
  'ChromeBrowser',
  z
    .object({
      browserName: z
        .string()
        .openapi({ description: 'Name the extension reports, e.g. "Chrome 131 on macOS".' }),
      extensionVersion: z.string(),
      connectedAt: z.string(),
    })
    .openapi({ description: "A Chrome browser connected to this Hub with the caller's key." }),
);

const ErrorSchema = z.object({ error: z.string() });

registerPath({
  method: 'get',
  path: '/api/chrome-extension/status',
  tags: ['Chrome extension'],
  summary: "Whether the caller's Chrome is connected to this Hub",
  description:
    "Browsers connected over `/api/chrome-extension/ws` with one of the caller's personal API keys, newest first. Agents in the caller's sessions can read tabs of these browsers through the `chrome` tool. Other users' browsers are never listed.",
  responses: {
    200: {
      description: 'Connection state.',
      content: {
        'application/json': {
          schema: z.object({ connected: z.boolean(), browsers: z.array(ChromeBrowserSchema) }),
        },
      },
    },
    401: {
      description: 'No per-user identity on the request (for example the global API key).',
      content: { 'application/json': { schema: ErrorSchema } },
    },
  },
});

registerPath({
  method: 'get',
  path: '/api/chrome-extension/ws',
  tags: ['Chrome extension'],
  summary: 'WebSocket the Agent Hub Chrome extension connects to',
  description: [
    'Upgrade to a WebSocket. Offer two subprotocols: `agenthub-chrome-extension.v1` and `agenthub.key.<personal ahub_ key>`; the Hub echoes only the first. The global API key and JWTs are refused because they name no user to own the browser.',
    '',
    "Frames are JSON (`shared/utils/chromeExtensionProtocol.ts`). The extension sends `hello` (`protocolVersion`, `browserId`, `browserName`, `extensionVersion`, `sessions` it holds tab groups for) within 10 s, then `ping` at least every 20 s, `op-result` for each op, and `list-sessions` to list sessions a tab can be attached to. The Hub sends `welcome`, `op` (a devtools read request for one of the user's sessions), `session-closed` (close that session's tab group) and `sessions`.",
  ].join('\n'),
  responses: {
    101: { description: 'Switching protocols.' },
    400: { description: 'The extension subprotocol was not offered.' },
    401: { description: 'No valid personal API key was offered.' },
  },
});

const ChromeConnectRequestSchema = z
  .object({
    requestId: z.string(),
    sessionId: z.string(),
    reason: z.string().openapi({ description: 'What the agent wants the Chrome for.' }),
    requestedAt: z.number(),
    expiresAt: z.number(),
  })
  .openapi({ description: 'A turn parked until the session owner connects their Chrome.' });

const SessionIdParam = z.object({ sessionId: z.string() });

registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/chrome-connect',
  tags: ['Chrome extension'],
  summary: 'The Connect your Chrome card of a session',
  description:
    "Whether the session's turn waits for the caller's Chrome (the agent's `chrome` op `connect`), and whether a Chrome of the caller is connected now. Only the session owner may read it. The card closes when the owner's extension connects; another user's extension never resumes it.",
  request: { params: SessionIdParam },
  responses: {
    200: {
      description: 'Card state.',
      content: {
        'application/json': {
          schema: z.object({
            request: ChromeConnectRequestSchema.nullable(),
            connected: z.boolean(),
            hubUrl: z
              .string()
              .nullable()
              .openapi({ description: "The Hub's public address when configured." }),
          }),
        },
      },
    },
    401: {
      description: 'No per-user identity on the request.',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    404: {
      description: 'No such session, or the caller does not own it.',
      content: { 'application/json': { schema: ErrorSchema } },
    },
  },
});

registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/chrome-connect/cancel',
  tags: ['Chrome extension'],
  summary: 'Cancel a Connect your Chrome card',
  description:
    'Ends the wait; the agent gets a refusal observation and the turn continues. `requestId` must match the open card, so a stale Cancel cannot end a newer one.',
  request: {
    params: SessionIdParam,
    body: {
      content: { 'application/json': { schema: z.object({ requestId: z.string() }) } },
    },
  },
  responses: {
    200: {
      description: 'Cancelled.',
      content: { 'application/json': { schema: z.object({ ok: z.literal(true) }) } },
    },
    400: {
      description: 'requestId missing.',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    401: {
      description: 'No per-user identity on the request.',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    404: {
      description: 'No such session, or the caller does not own it.',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    409: {
      description: 'Nothing is waiting, or the card was already closed.',
      content: { 'application/json': { schema: ErrorSchema } },
    },
  },
});

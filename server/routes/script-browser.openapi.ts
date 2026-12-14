import { z, registerPath } from '../openapi/registry.js';

registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/script-browser',
  summary: "Start or reuse the session's script browser",
  description:
    "Returns the DevTools address of a Chromium the agent's Playwright scripts connect to with `chromium.connectOverCDP`, so the human can watch them in the Agent browser pane. Starts it on first call; later calls return the running one and keep it open.",
  tags: ['Sessions'],
  request: {
    params: z.object({ sessionId: z.string().openapi({ description: 'Chat session id.' }) }),
  },
  responses: {
    200: {
      description: 'The script browser is running.',
      content: {
        'application/json': {
          schema: z.object({
            cdpUrl: z
              .string()
              .openapi({ description: 'Loopback DevTools address, e.g. http://127.0.0.1:43363.' }),
            started: z.boolean().openapi({ description: 'True when this call started it.' }),
          }),
        },
      },
    },
    403: { description: "The agent's browser tools are off" },
    404: { description: 'Session not found' },
    503: { description: 'Chromium could not start' },
  },
});

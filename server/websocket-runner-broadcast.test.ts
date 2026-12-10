import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import { WebSocket } from 'ws';

const notify = vi.hoisted(() => vi.fn(async () => {}));
const triggers = vi.hoisted(() => vi.fn());
vi.mock('./notification-fanout.js', () => ({ handleBroadcastForNotifications: notify }));
vi.mock('./chat-trigger-router.js', () => ({
  isChatTriggerSourceType: (type: unknown) => type === 'message',
  routeBroadcastToChatTriggers: triggers,
}));

import createWebSocket from './websocket.js';
import { GATEWAY_SCOPE_FIELD } from './hub-gateway-ws.js';
import type { WebSocketDeps } from './types.js';

type Received = Record<string, unknown>;

async function withServer(
  run: (ctx: {
    broadcast: (e: Record<string, unknown>) => void;
    relay: (e: Record<string, unknown>) => void;
    got: Received[];
  }) => Promise<void>,
) {
  const server = createServer();
  const { broadcast, deliverRelayed } = createWebSocket(server, {
    getProjects: () => [],
    handleChat: vi.fn().mockResolvedValue(undefined),
    handleCancel: vi.fn(),
    handleDequeue: vi.fn(),
    handleEditQueueItem: vi.fn(),
    handleDesignChat: vi.fn().mockResolvedValue(undefined),
    handleDesignCancel: vi.fn(),
    isRunnerSession: (id: string) => id === 'runner-1',
  } as WebSocketDeps);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const got: Received[] = [];
  ws.on('message', (raw) => got.push(JSON.parse(raw.toString()) as Received));
  try {
    await new Promise<void>((resolve, reject) => {
      ws.on('error', reject);
      ws.on('open', () => resolve());
    });
    await run({ broadcast, relay: deliverRelayed, got });
  } finally {
    ws.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const byType = (got: Received[], type: string) => got.filter((e) => e.type === type);

describe('broadcast for a Hub session run on this machine', () => {
  beforeEach(() => {
    notify.mockClear();
    triggers.mockClear();
  });

  it('leaves the turn to the Hub relay, so the window gets one message event', async () => {
    await withServer(async ({ broadcast, relay, got }) => {
      const row = { id: 'm1', session_id: 'runner-1', role: 'assistant', content: 'hi' };
      broadcast({ type: 'message', message: row });
      broadcast({ type: 'stream_chunk', sessionId: 'runner-1', text: 'hi' });
      relay({ type: 'message', message: row, [GATEWAY_SCOPE_FIELD]: 'hub:https://hub.test' });
      relay({ type: 'done', sessionId: 'runner-1' });
      await vi.waitFor(() => expect(byType(got, 'done')).toHaveLength(1), { timeout: 2000 });
      const messages = byType(got, 'message');
      expect(messages).toHaveLength(1);
      expect(messages[0][GATEWAY_SCOPE_FIELD]).toBe('hub:https://hub.test');
      expect(byType(got, 'stream_chunk')).toHaveLength(0);
    });
  });

  it('still runs the notification and chat-trigger fan-outs', async () => {
    await withServer(async ({ broadcast }) => {
      broadcast({ type: 'message', message: { id: 'm1', session_id: 'runner-1' } });
      await vi.waitFor(() => expect(triggers).toHaveBeenCalledTimes(1), { timeout: 2000 });
      expect(notify).toHaveBeenCalledTimes(1);
    });
  });

  it('delivers machine-owned events locally', async () => {
    await withServer(async ({ broadcast, got }) => {
      broadcast({
        type: 'background_shell_update',
        sessionId: 'runner-1',
        shell: { id: 's1', session_id: 'runner-1', status: 'running' },
      });
      broadcast({ type: 'background_shell_log', sessionId: 'runner-1', shellId: 's1', chunk: 'x' });
      broadcast({ type: 'agenthub_preview', kind: 'preview_refresh', sessionId: 'runner-1' });
      await vi.waitFor(() => expect(byType(got, 'agenthub_preview')).toHaveLength(1), {
        timeout: 2000,
      });
      expect(byType(got, 'background_shell_update')).toHaveLength(1);
      expect(byType(got, 'background_shell_log')).toHaveLength(1);
    });
  });

  it('leaves a true local session untouched', async () => {
    await withServer(async ({ broadcast, got }) => {
      broadcast({ type: 'message', message: { id: 'm2', session_id: 'local-1' } });
      broadcast({ type: 'stream_chunk', sessionId: 'local-1', text: 'a' });
      await vi.waitFor(() => expect(byType(got, 'stream_chunk')).toHaveLength(1), {
        timeout: 2000,
      });
      expect(byType(got, 'message')).toHaveLength(1);
    });
  });
});

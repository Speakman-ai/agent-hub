import { describe, it, expect, vi } from 'vitest';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import { WebSocket } from 'ws';
import createWebSocket from './websocket.js';
import type { WebSocketDeps } from './types.js';

type Received = Record<string, unknown>;

async function withServer(
  handleEditQueueItem: WebSocketDeps['handleEditQueueItem'],
  run: (ws: WebSocket, got: Received[]) => Promise<void>,
) {
  const server = createServer();
  createWebSocket(server, {
    getProjects: () => [],
    handleChat: vi.fn().mockResolvedValue(undefined),
    handleCancel: vi.fn(),
    handleDequeue: vi.fn(),
    handleEditQueueItem,
    handleDesignChat: vi.fn().mockResolvedValue(undefined),
    handleDesignCancel: vi.fn(),
  } as unknown as WebSocketDeps);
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
    await run(ws, got);
  } finally {
    ws.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const edit = { type: 'edit_queue_item', sessionId: 's1', messageId: 'm1', content: 'notice' };

describe('edit_queue_item refusal', () => {
  it('tells the sender why and puts the stored text back', async () => {
    const handler = vi.fn(() => ({
      error: 'That text is an Agent Hub system notice',
      currentContent: 'second',
    }));
    await withServer(handler, async (ws, got) => {
      ws.send(JSON.stringify(edit));
      await vi.waitFor(() => expect(got.some((e) => e.type === 'queue_item_edited')).toBe(true), {
        timeout: 2000,
      });
      expect(handler).toHaveBeenCalledWith('s1', 'm1', 'notice', true);
      expect(got.find((e) => e.type === 'error')).toMatchObject({
        sessionId: 's1',
        error: expect.stringContaining('system notice'),
      });
      expect(got.find((e) => e.type === 'queue_item_edited')).toMatchObject({
        sessionId: 's1',
        messageId: 'm1',
        content: 'second',
      });
    });
  });

  it('sends nothing extra for an applied edit', async () => {
    const handler = vi.fn(() => null);
    await withServer(handler, async (ws, got) => {
      ws.send(JSON.stringify(edit));
      await vi.waitFor(() => expect(handler).toHaveBeenCalled(), { timeout: 2000 });
      await new Promise((r) => setTimeout(r, 50));
      expect(got.filter((e) => e.type === 'error' || e.type === 'queue_item_edited')).toEqual([]);
    });
  });
});

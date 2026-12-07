import { describe, it, expect, vi } from 'vitest';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import { WebSocket } from 'ws';
import createWebSocket from './websocket.js';
import type { HubGatewayWs } from './hub-gateway-ws.js';
import type { WebSocketDeps } from './types.js';

async function withServer(
  hubGateway: HubGatewayWs,
  handlers: Partial<WebSocketDeps>,
  run: (ws: WebSocket, deliver: (e: Record<string, unknown>) => void) => Promise<void>,
) {
  const server = createServer();
  const { deliverRelayed } = createWebSocket(server, {
    getProjects: () => [],
    handleChat: vi.fn().mockResolvedValue(undefined),
    handleCancel: vi.fn(),
    handleDequeue: vi.fn(),
    handleEditQueueItem: vi.fn(),
    handleDesignChat: vi.fn().mockResolvedValue(undefined),
    handleDesignCancel: vi.fn(),
    ...handlers,
    hubGateway,
  } as WebSocketDeps);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  try {
    await new Promise<void>((resolve, reject) => {
      ws.on('error', reject);
      ws.on('open', () => resolve());
    });
    await run(ws, deliverRelayed);
  } finally {
    ws.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('WebSocket wiring of the Hub gateway relay', () => {
  it('sends linked-session frames to the gateway and the rest to local handlers, in order', async () => {
    const order: string[] = [];
    const gateway: HubGatewayWs = {
      active: () => true,
      forward: vi.fn(async (_client, msg) => {
        // A slow Hub lookup must not let a later frame overtake this one.
        await new Promise((r) => setTimeout(r, 30));
        if (msg.sessionId === 'remote') {
          order.push(`hub:${String(msg.type)}`);
          return true;
        }
        return false;
      }),
      sync: vi.fn(),
      close: vi.fn(),
      resync: vi.fn(),
      statusEvents: () => [],
    };
    const handleChat = vi.fn(async () => {
      order.push('local:chat');
    });
    const handleCancel = vi.fn(() => {
      order.push('local:cancel');
    });
    await withServer(gateway, { handleChat, handleCancel }, async (ws) => {
      ws.send(JSON.stringify({ type: 'chat', agentId: 'a', sessionId: 'remote', content: 'x' }));
      ws.send(JSON.stringify({ type: 'cancel', sessionId: 'local' }));
      ws.send(JSON.stringify({ type: 'cancel', sessionId: 'remote' }));
      await vi.waitFor(() => expect(order).toHaveLength(3), { timeout: 2000 });
      expect(order).toEqual(['hub:chat', 'local:cancel', 'hub:cancel']);
      expect(handleChat).not.toHaveBeenCalled();
      expect(gateway.sync).toHaveBeenCalled();
    });
  });

  it('delivers relayed events to UI sockets', async () => {
    const gateway: HubGatewayWs = {
      active: () => false,
      forward: vi.fn(async () => false),
      sync: vi.fn(),
      close: vi.fn(),
      resync: vi.fn(),
      statusEvents: () => [],
    };
    await withServer(gateway, {}, async (ws, deliver) => {
      const got: unknown[] = [];
      ws.on('message', (raw) => got.push(JSON.parse(raw.toString())));
      deliver({ type: 'kanban_update', projectId: 'local-a' });
      await vi.waitFor(
        () => expect(got).toContainEqual({ type: 'kanban_update', projectId: 'local-a' }),
        { timeout: 2000 },
      );
    });
  });

  it('asks the gateway to resync when a UI socket connects', async () => {
    const gateway: HubGatewayWs = {
      active: () => true,
      forward: vi.fn(async () => false),
      sync: vi.fn(),
      close: vi.fn(),
      resync: vi.fn(),
      statusEvents: () => [],
    };
    await withServer(gateway, {}, async () => {
      await vi.waitFor(() => expect(gateway.resync).toHaveBeenCalledTimes(1), { timeout: 2000 });
    });
  });

  it('answers a resync request with the list snapshots', async () => {
    const gateway: HubGatewayWs = {
      active: () => false,
      forward: vi.fn(async () => false),
      sync: vi.fn(),
      close: vi.fn(),
      resync: vi.fn(),
      statusEvents: () => [],
    };
    await withServer(gateway, {}, async (ws) => {
      const got: Array<Record<string, unknown>> = [];
      // Skip the connect snapshots, then ask again.
      await new Promise((r) => setTimeout(r, 100));
      ws.on('message', (raw) => got.push(JSON.parse(raw.toString())));
      ws.send(JSON.stringify({ type: 'snapshots_resync' }));
      await vi.waitFor(
        () =>
          expect(got.map((e) => e.type)).toEqual(
            expect.arrayContaining([
              'active-tasks-snapshot',
              'awaiting-input-snapshot',
              'session-needs-input-snapshot',
            ]),
          ),
        { timeout: 2000 },
      );
    });
  });

  it('answers a resync with the preview state too, not only the list snapshots', async () => {
    const gateway: HubGatewayWs = {
      active: () => false,
      forward: vi.fn(async () => false),
      sync: vi.fn(),
      close: vi.fn(),
      resync: vi.fn(),
      statusEvents: () => [],
    };
    const runtime = {
      listActive: () => [
        {
          id: 'g1',
          session_id: 's1',
          status: 'starting',
          url: 'http://localhost:4100',
          port: 4100,
        },
      ],
      getLogTail: () => [],
    };
    await withServer(gateway, { getPreviewSnapshotRuntime: () => runtime }, async (ws) => {
      const got: Array<Record<string, unknown>> = [];
      await new Promise((r) => setTimeout(r, 100));
      ws.on('message', (raw) => got.push(JSON.parse(raw.toString())));
      ws.send(JSON.stringify({ type: 'snapshots_resync' }));
      await vi.waitFor(
        () =>
          expect(got).toContainEqual(
            expect.objectContaining({ type: 'agenthub_preview', sessionId: 's1', previewId: 'g1' }),
          ),
        { timeout: 2000 },
      );
    });
  });

  it('tells a newly connected UI socket every linked project status', async () => {
    const status = { type: 'hub_gateway_status', projectId: 'local-a', status: 'offline' };
    const gateway: HubGatewayWs = {
      active: () => true,
      forward: vi.fn(async () => false),
      sync: vi.fn(),
      close: vi.fn(),
      resync: vi.fn(),
      statusEvents: () => [status],
    };
    const server = createServer();
    createWebSocket(server, {
      getProjects: () => [],
      handleChat: vi.fn().mockResolvedValue(undefined),
      handleCancel: vi.fn(),
      handleDequeue: vi.fn(),
      handleEditQueueItem: vi.fn(),
      handleDesignChat: vi.fn().mockResolvedValue(undefined),
      handleDesignCancel: vi.fn(),
      hubGateway: gateway,
    } as WebSocketDeps);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    // A second window connecting later still learns the status it missed.
    for (let i = 0; i < 2; i++) {
      const got: unknown[] = [];
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      ws.on('message', (raw) => got.push(JSON.parse(raw.toString())));
      await vi.waitFor(() => expect(got).toContainEqual(status), { timeout: 2000 });
      ws.close();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});

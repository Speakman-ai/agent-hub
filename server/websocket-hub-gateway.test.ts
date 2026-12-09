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

describe('Hub-level events follow the project each window shows', () => {
  const HUB = 'https://a.example.com';
  const projects = [
    {
      id: 'hub-proj',
      name: 'hub-proj',
      agents: [],
      remoteLink: { hubUrl: HUB, projectId: 'acme', gateway: true },
    },
    { id: 'plain', name: 'plain', agents: [] },
  ];

  it("sends a Hub's events to windows on its projects and the local server's to the others", async () => {
    const prevMode = process.env.AGENT_HUB_MODE;
    process.env.AGENT_HUB_MODE = 'local';
    const server = createServer();
    const { deliverRelayed, broadcast } = createWebSocket(server, {
      getProjects: () => projects,
      handleChat: vi.fn().mockResolvedValue(undefined),
      handleCancel: vi.fn(),
      handleDequeue: vi.fn(),
      handleEditQueueItem: vi.fn(),
      handleDesignChat: vi.fn().mockResolvedValue(undefined),
      handleDesignCancel: vi.fn(),
    } as unknown as WebSocketDeps);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const open = async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      const got: Array<Record<string, unknown>> = [];
      ws.on('message', (raw) => got.push(JSON.parse(raw.toString())));
      await new Promise<void>((resolve, reject) => {
        ws.on('error', reject);
        ws.on('open', () => resolve());
      });
      return { ws, got };
    };
    const onHub = await open();
    const onLocal = await open();
    const noFrame = await open();
    try {
      onHub.ws.send(JSON.stringify({ type: 'active_project', projectId: 'hub-proj' }));
      onLocal.ws.send(JSON.stringify({ type: 'active_project', projectId: 'plain' }));
      // A ping after the frame: its pong means the frame was handled.
      for (const c of [onHub, onLocal]) c.ws.send(JSON.stringify({ type: 'ping' }));
      await vi.waitFor(
        () =>
          expect([onHub, onLocal].every((c) => c.got.some((e) => e.type === 'pong'))).toBe(true),
        { timeout: 2000 },
      );

      deliverRelayed(
        { type: 'reminder_update', ownerUserId: 'u', reminder: { id: 'hub' } },
        {
          activeHub: HUB,
        },
      );
      broadcast({ type: 'reminder_update', ownerUserId: 'u', reminder: { id: 'local' } });
      // Project events are unaffected by the window's project.
      deliverRelayed({ type: 'kanban_update', projectId: 'hub-proj' });

      const reminders = (c: { got: Array<Record<string, unknown>> }) =>
        c.got
          .filter((e) => e.type === 'reminder_update')
          .map((e) => (e.reminder as { id: string }).id);
      for (const c of [onHub, onLocal, noFrame]) {
        await vi.waitFor(() => expect(c.got.some((e) => e.type === 'kanban_update')).toBe(true), {
          timeout: 2000,
        });
      }
      expect(reminders(onHub)).toEqual(['hub']);
      expect(reminders(onLocal)).toEqual(['local']);
      expect(reminders(noFrame)).toEqual(['local']);

      // The bell's approvals follow the same rule.
      deliverRelayed(
        { type: 'approval_requested', approval: { id: 'hub-ap' } },
        { activeHub: HUB },
      );
      broadcast({ type: 'approval_requested', approval: { id: 'local-ap' } });
      const approvals = (c: { got: Array<Record<string, unknown>> }) =>
        c.got
          .filter((e) => e.type === 'approval_requested')
          .map((e) => (e.approval as { id: string }).id);
      await vi.waitFor(() => expect(approvals(onLocal)).toEqual(['local-ap']), { timeout: 2000 });
      await vi.waitFor(() => expect(approvals(onHub)).toEqual(['hub-ap']), { timeout: 2000 });

      // Switching the Hub window to a local project stops the Hub's events.
      onHub.ws.send(JSON.stringify({ type: 'active_project', projectId: 'plain' }));
      onHub.ws.send(JSON.stringify({ type: 'ping' }));
      await vi.waitFor(() => expect(onHub.got.filter((e) => e.type === 'pong')).toHaveLength(2), {
        timeout: 2000,
      });
      deliverRelayed({ type: 'reminder_update', reminder: { id: 'hub2' } }, { activeHub: HUB });
      broadcast({ type: 'reminder_update', ownerUserId: 'u', reminder: { id: 'local2' } });
      await vi.waitFor(() => expect(reminders(onHub)).toEqual(['hub', 'local2']), {
        timeout: 2000,
      });
    } finally {
      for (const c of [onHub, onLocal, noFrame]) c.ws.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (prevMode === undefined) delete process.env.AGENT_HUB_MODE;
      else process.env.AGENT_HUB_MODE = prevMode;
    }
  });
});

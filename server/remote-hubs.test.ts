import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import {
  REMOTE_HUB_BRIDGE_REQUEST,
  REMOTE_HUB_BRIDGE_RESPONSE,
  REMOTE_HUB_NETWORK_OP_TIMEOUT_MS,
  REMOTE_HUB_PERSON_OP_TIMEOUT_MS,
  RemoteHubBridgeError,
  createRemoteHubBridge,
  getRunnerMachine,
  listRemoteHubs,
  remoteHubFetch,
  confirmDevServerCommand,
  setRemoteHubBridge,
  setRemoteHubsChangedNotifier,
  type RemoteHubBridge,
} from './remote-hubs.js';

const KEY = 'ahub_personalkey000000000000';

/** A fake Electron parent on the other end of the fork IPC channel. */
function fakeParent(answer?: (msg: { id: string; op: string; args: unknown }) => unknown) {
  const proc = Object.assign(new EventEmitter(), {
    connected: true,
    send: vi.fn((msg: { id: string; op: string; args: unknown }) => {
      if (answer) {
        const reply = answer(msg);
        queueMicrotask(() => proc.emit('message', reply));
      }
      return true;
    }),
  });
  return proc;
}

afterEach(() => {
  setRemoteHubsChangedNotifier(null);
});

describe('createRemoteHubBridge', () => {
  it('is unavailable outside local mode or without an IPC channel', async () => {
    const noIpc = Object.assign(new EventEmitter(), {});
    expect(createRemoteHubBridge(noIpc, { isLocal: () => true }).available()).toBe(false);
    expect(createRemoteHubBridge(fakeParent(), { isLocal: () => false }).available()).toBe(false);
    await expect(
      createRemoteHubBridge(noIpc, { isLocal: () => true }).request('list'),
    ).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('matches responses to requests by id and ignores other messages', async () => {
    const proc = fakeParent((msg) => ({
      type: REMOTE_HUB_BRIDGE_RESPONSE,
      id: msg.id,
      ok: true,
      result: { op: msg.op },
    }));
    const bridge = createRemoteHubBridge(proc, { isLocal: () => true });
    const [a, b] = await Promise.all([bridge.request('list'), bridge.request('candidates')]);
    expect(a).toEqual({ op: 'list' });
    expect(b).toEqual({ op: 'candidates' });
    expect(proc.send.mock.calls[0][0]).toMatchObject({
      type: REMOTE_HUB_BRIDGE_REQUEST,
      op: 'list',
    });
    proc.emit('message', { type: 'unrelated' });
  });

  it('surfaces the error code main returns, e.g. an unknown origin', async () => {
    const proc = fakeParent((msg) => ({
      type: REMOTE_HUB_BRIDGE_RESPONSE,
      id: msg.id,
      ok: false,
      error: { code: 'unknown_hub', message: 'No remote Hub with that URL.' },
    }));
    const bridge = createRemoteHubBridge(proc, { isLocal: () => true });
    await expect(
      bridge.request('getKey', { url: 'https://nope.example.com' }),
    ).rejects.toMatchObject({
      code: 'unknown_hub',
    });
  });

  it('times out when main never answers', async () => {
    vi.useFakeTimers();
    try {
      const bridge = createRemoteHubBridge(fakeParent(), { isLocal: () => true, timeoutMs: 50 });
      const p = bridge.request('list');
      const assertion = expect(p).rejects.toMatchObject({ code: 'timeout' });
      await vi.advanceTimersByTimeAsync(60);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('bridge deadlines', () => {
  it('gives ops that call the Hub longer than quick lookups', async () => {
    vi.useFakeTimers();
    try {
      const bridge = createRemoteHubBridge(fakeParent(), {
        isLocal: () => true,
        timeoutMs: 50,
        networkTimeoutMs: 500,
      });
      let addSettled = false;
      const add = bridge.request('addReuse', { url: 'https://hub.example.com' });
      add.catch(() => {}).finally(() => (addSettled = true));
      const list = bridge.request('list');
      const listAssertion = expect(list).rejects.toMatchObject({ code: 'timeout' });
      await vi.advanceTimersByTimeAsync(60);
      await listAssertion;
      expect(addSettled).toBe(false);
      const addAssertion = expect(add).rejects.toMatchObject({ code: 'timeout' });
      await vi.advanceTimersByTimeAsync(500);
      await addAssertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits for a Hub login page sign-in as long as for a person, past the network deadline', async () => {
    vi.useFakeTimers();
    try {
      const bridge = createRemoteHubBridge(fakeParent(), {
        isLocal: () => true,
        timeoutMs: 50,
        networkTimeoutMs: 500,
      });
      let settled = false;
      const login = bridge.request('addLogin', { url: 'https://hub.example.com' });
      login.catch(() => {}).finally(() => (settled = true));
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(settled).toBe(false);
      const assertion = expect(login).rejects.toMatchObject({ code: 'timeout' });
      await vi.advanceTimersByTimeAsync(REMOTE_HUB_PERSON_OP_TIMEOUT_MS);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it('defaults the network deadline above the worst-case addReuse chain', () => {
    // mint + health + authed probe + /api/auth/me + cleanup revoke, 10s each.
    expect(REMOTE_HUB_NETWORK_OP_TIMEOUT_MS).toBeGreaterThan(5 * 10_000);
  });
});

describe('remoteHubFetch', () => {
  function useBridge(handler: (op: string, args: Record<string, unknown>) => unknown) {
    const request = vi.fn(async (op: string, args: Record<string, unknown> = {}) =>
      handler(op, args),
    );
    const prev = setRemoteHubBridge({
      available: () => true,
      request: request as unknown as RemoteHubBridge['request'],
    });
    return { request, restore: () => setRemoteHubBridge(prev) };
  }

  it('sends the personal key to the Hub only', async () => {
    const { restore } = useBridge((op) => (op === 'getKey' ? { url: 'x', key: KEY } : null));
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }));
    try {
      await remoteHubFetch('https://hub.example.com/', '/api/projects', {}, fetchImpl as never);
      const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe('https://hub.example.com/api/projects');
      expect(new Headers(init.headers).get('X-API-Key')).toBe(KEY);
      expect(init.redirect).toBe('error');
    } finally {
      restore();
    }
  });

  it('marks the Hub signed out on 401 and notifies the UI', async () => {
    const { request, restore } = useBridge((op) =>
      op === 'getKey' ? { url: 'x', key: KEY } : { status: 'signed_out' },
    );
    const notify = vi.fn();
    setRemoteHubsChangedNotifier(notify);
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ code: 'invalid_session' }), { status: 401 }),
    );
    try {
      const res = await remoteHubFetch('https://hub.example.com', '/api/x', {}, fetchImpl as never);
      expect(res.status).toBe(401);
      expect(request).toHaveBeenCalledWith('markSignedOut', {
        url: 'https://hub.example.com',
        message: 'The Hub answered HTTP 401 to the saved key.',
      });
      expect(notify).toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('names the record the key came from when marking signed out', async () => {
    const { request, restore } = useBridge((op) =>
      op === 'getKey' ? { url: 'x', hubId: 'h-old', key: KEY } : { status: 'signed_out' },
    );
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 401 }));
    try {
      await remoteHubFetch('https://hub.example.com', '/api/x', {}, fetchImpl as never);
      expect(request).toHaveBeenCalledWith('markSignedOut', {
        url: 'https://hub.example.com',
        message: 'The Hub answered HTTP 401 to the saved key.',
        hubId: 'h-old',
      });
    } finally {
      restore();
    }
  });

  it('does not mark signed out on a permission 403', async () => {
    const { request, restore } = useBridge(() => ({ url: 'x', key: KEY }));
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ error: 'Admin only' }), { status: 403 }),
    );
    try {
      await remoteHubFetch('https://hub.example.com', '/api/x', {}, fetchImpl as never);
      expect(request).not.toHaveBeenCalledWith('markSignedOut', expect.anything());
    } finally {
      restore();
    }
  });

  it('listRemoteHubs is empty when the bridge is unavailable', async () => {
    const prev = setRemoteHubBridge({
      available: () => false,
      request: vi.fn() as unknown as RemoteHubBridge['request'],
    });
    try {
      expect(await listRemoteHubs()).toEqual([]);
    } finally {
      setRemoteHubBridge(prev);
    }
  });
});

describe('getRunnerMachine', () => {
  function withBridge(request: RemoteHubBridge['request'], available = true) {
    const prev = setRemoteHubBridge({ available: () => available, request });
    return () => setRemoteHubBridge(prev);
  }

  it("returns Electron main's machine for a Hub, or null when there is none", async () => {
    const calls: unknown[] = [];
    let restore = withBridge((async (op: string, args: unknown) => {
      calls.push([op, args]);
      return { machineId: 'mac-1', machineName: 'Studio Mac' };
    }) as RemoteHubBridge['request']);
    try {
      expect(await getRunnerMachine('https://hub.test')).toEqual({
        machineId: 'mac-1',
        machineName: 'Studio Mac',
      });
      expect(calls).toEqual([['runnerMachine', { url: 'https://hub.test' }]]);
    } finally {
      restore();
    }
    restore = withBridge((async () => null) as RemoteHubBridge['request']);
    try {
      expect(await getRunnerMachine('https://hub.test')).toBeNull();
    } finally {
      restore();
    }
    restore = withBridge((async () => ({})) as RemoteHubBridge['request'], false);
    try {
      expect(await getRunnerMachine('https://hub.test')).toBeNull();
    } finally {
      restore();
    }
  });

  it('treats a desktop app without the op as no machine, and surfaces other failures', async () => {
    let restore = withBridge((async () => {
      throw new RemoteHubBridgeError('invalid_request', 'Unknown op runnerMachine');
    }) as RemoteHubBridge['request']);
    try {
      expect(await getRunnerMachine('https://hub.test')).toBeNull();
    } finally {
      restore();
    }
    restore = withBridge((async () => {
      throw new RemoteHubBridgeError('timeout', 'The desktop app did not answer in time.');
    }) as RemoteHubBridge['request']);
    try {
      await expect(getRunnerMachine('https://hub.test')).rejects.toThrow(/did not answer/);
    } finally {
      restore();
    }
  });
});

describe('confirmDevServerCommand', () => {
  const args = {
    hubUrl: 'https://h',
    projectId: 'p',
    command: 'npm run dev',
    cwd: '.',
    droppedEnv: [],
  };

  it("is the person's answer from the desktop app", async () => {
    const request = vi.fn(async () => true);
    const prev = setRemoteHubBridge({ available: () => true, request } as never);
    try {
      expect(await confirmDevServerCommand(args)).toBe(true);
      expect(request).toHaveBeenCalledWith('confirmDevServerCommand', args);
    } finally {
      setRemoteHubBridge(prev);
    }
  });

  it('is false when nobody can be asked', async () => {
    const prev = setRemoteHubBridge({ available: () => false, request: vi.fn() } as never);
    try {
      expect(await confirmDevServerCommand(args)).toBe(false);
    } finally {
      setRemoteHubBridge(prev);
    }
  });
});

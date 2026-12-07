import express from 'express';
import request from 'supertest';
import { ChromeExtensionRegistry } from './registry.js';
import {
  __resetChromeConnectForTests,
  attachChromeConnectToRegistry,
  createChromeConnect,
  createRelayedChromeConnect,
  getPendingChromeConnect,
  waitForChromeConnect,
} from './chrome-connect-handoff.js';
import { parseChromeAction, runChromeReActStep, type ChromeTransport } from './chrome-react.js';
import { chromeTransportFor } from './session-transport.js';
import { answerChromeOp } from './hub-relay.js';
import createChromeExtensionRoutes from '../routes/chrome-extension.js';
import {
  CHROME_CONNECT_REQUESTED_EVENT,
  CHROME_CONNECT_RESOLVED_EVENT,
} from '../../shared/utils/chromeConnect.js';
import type { DevtoolsResult } from '../../shared/utils/devtoolsTool.js';

const alice = 'user-alice';
const bob = 'user-bob';

function connectBrowser(registry: ChromeExtensionRegistry, userId: string, browserId = 'b1') {
  return registry.register(
    userId,
    { browserId, browserName: 'Chrome', extensionVersion: '0.1.0' },
    { send: () => true, close: vi.fn() },
  );
}

const ctx = {
  sessionId: 's1',
  ownerUserId: alice,
  agentId: 'dev',
  agentName: 'Dev',
  projectId: 'p1',
  sessionName: 'Session',
};

/** Let queued microtasks run so a parked step reaches its wait. */
const flush = () => new Promise((r) => setTimeout(r, 0));

let registry: ChromeExtensionRegistry;
let detach: () => void;

beforeEach(() => {
  registry = new ChromeExtensionRegistry();
  detach = attachChromeConnectToRegistry(registry);
});

afterEach(() => {
  detach();
  __resetChromeConnectForTests();
});

function aliceStep(broadcast = vi.fn()) {
  const transport = chromeTransportFor({
    sessionId: 's1',
    ownerUserId: alice,
    cloudRun: false,
    registry,
  });
  const audit = vi.fn();
  const step = runChromeReActStep(
    's1',
    { op: 'connect', reason: 'Read your inbox' },
    {
      transport,
      audit,
      connect: createChromeConnect(ctx, {
        broadcast,
        isConnected: () => transport.connected() === true,
      }),
    },
  );
  return { step, broadcast, transport };
}

describe('chrome connect op', () => {
  it('parses connect with its reason, without needing a connected browser', () => {
    expect(parseChromeAction({ op: 'connect', reason: ' Inbox ' })).toEqual({
      ok: true,
      action: { op: 'connect', reason: 'Inbox' },
    });
  });

  it("pauses the turn and resumes when the owner's extension connects", async () => {
    const { step, broadcast } = aliceStep();
    await flush();
    const pending = getPendingChromeConnect('s1');
    expect(pending).toMatchObject({ ownerUserId: alice, reason: 'Read your inbox' });
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: CHROME_CONNECT_REQUESTED_EVENT,
        sessionId: 's1',
        request: expect.objectContaining({ requestId: pending!.requestId }),
      }),
    );

    connectBrowser(registry, alice);
    const out = await step;
    expect(out).toMatchObject({ hostExit: 0, hostDetail: 'connected' });
    expect(out.markdown).toMatch(/Their Chrome is connected/);
    expect(getPendingChromeConnect('s1')).toBeNull();
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({ type: CHROME_CONNECT_RESOLVED_EVENT, outcome: 'connected' }),
    );
  });

  it("stays parked when another user's extension connects", async () => {
    const { step } = aliceStep();
    let settled = false;
    void step.then(() => (settled = true));
    await flush();
    connectBrowser(registry, bob);
    await flush();
    expect(settled).toBe(false);
    expect(getPendingChromeConnect('s1')).not.toBeNull();
    connectBrowser(registry, alice);
    await expect(step).resolves.toMatchObject({ hostDetail: 'connected' });
  });

  it('answers already connected at once, without a card or an access approval', async () => {
    connectBrowser(registry, alice);
    const broadcast = vi.fn();
    const gate = vi.fn();
    const transport = chromeTransportFor({
      sessionId: 's1',
      ownerUserId: alice,
      cloudRun: false,
      registry,
    });
    const out = await runChromeReActStep(
      's1',
      { op: 'connect', reason: '' },
      {
        transport,
        sessionGate: gate,
        audit: vi.fn(),
        connect: createChromeConnect(ctx, { broadcast, isConnected: () => true }),
      },
    );
    expect(out).toMatchObject({ hostExit: 0, hostDetail: 'already_connected' });
    expect(broadcast).not.toHaveBeenCalled();
    expect(gate).not.toHaveBeenCalled();
    expect(getPendingChromeConnect('s1')).toBeNull();
  });

  it('never drives the extension while waiting', async () => {
    const drive = vi.fn();
    const transport: ChromeTransport = { connected: () => false, drive };
    const step = runChromeReActStep(
      's1',
      { op: 'connect', reason: '' },
      {
        transport,
        audit: vi.fn(),
        connect: createChromeConnect(ctx, { isConnected: () => false }),
      },
    );
    await flush();
    connectBrowser(registry, alice);
    await step;
    expect(drive).not.toHaveBeenCalled();
  });

  it('times out with a refusal', async () => {
    const r = await waitForChromeConnect(ctx, '', { isConnected: () => false, timeoutMs: 5 });
    expect(r.outcome).toBe('timeout');
  });
});

describe('chrome connect routes', () => {
  function app(userId: string | null) {
    const a = express();
    a.use(express.json());
    a.use((req, _res, next) => {
      if (userId) (req as unknown as { authUserId: string }).authUserId = userId;
      next();
    });
    a.use(
      createChromeExtensionRoutes({
        registry,
        ownerOf: (id) => (id === 's1' ? alice : null),
        hubUrl: () => 'https://hub.test',
      }),
    );
    return a;
  }

  it('shows the card to the owner and resumes the turn with a refusal on Cancel', async () => {
    const { step, broadcast } = aliceStep();
    await flush();
    const state = await request(app(alice)).get('/api/sessions/s1/chrome-connect');
    expect(state.status).toBe(200);
    expect(state.body).toMatchObject({
      connected: false,
      hubUrl: 'https://hub.test',
      request: { sessionId: 's1', reason: 'Read your inbox' },
    });
    expect(state.body.request.ownerUserId).toBeUndefined();

    const stale = await request(app(alice))
      .post('/api/sessions/s1/chrome-connect/cancel')
      .send({ requestId: 'other' });
    expect(stale.status).toBe(409);

    const ok = await request(app(alice))
      .post('/api/sessions/s1/chrome-connect/cancel')
      .send({ requestId: state.body.request.requestId });
    expect(ok.status).toBe(200);
    const out = await step;
    expect(out).toMatchObject({ hostExit: 1, hostDetail: 'chrome_connect_cancelled' });
    expect(out.markdown).toMatch(/cancelled connecting their Chrome/);
    expect(out.haltRemaining).toBeTruthy();
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({ type: CHROME_CONNECT_RESOLVED_EVENT, outcome: 'cancelled' }),
    );
  });

  it('hides the card from anyone but the owner and refuses their Cancel', async () => {
    const { step } = aliceStep();
    await flush();
    const requestId = getPendingChromeConnect('s1')!.requestId;
    expect((await request(app(bob)).get('/api/sessions/s1/chrome-connect')).status).toBe(404);
    expect(
      (await request(app(bob)).post('/api/sessions/s1/chrome-connect/cancel').send({ requestId }))
        .status,
    ).toBe(404);
    expect((await request(app(null)).get('/api/sessions/s1/chrome-connect')).status).toBe(401);
    expect(getPendingChromeConnect('s1')).not.toBeNull();
    connectBrowser(registry, alice);
    await step;
  });
});

describe('chrome connect for desktop-run sessions', () => {
  const SESSION = {
    id: 's1',
    runner_kind: 'desktop',
    runner_machine_id: 'mac-1',
    runner_machine_name: 'Mac',
    deleted_at: null,
  };

  it('waits on the Hub for the owner and relays the outcome to the machine', async () => {
    const requestConnect = vi.fn((userId: string, sessionId: string, reason: string) =>
      waitForChromeConnect({ ...ctx, sessionId, ownerUserId: userId }, reason, {
        isConnected: () => registry.isConnected(userId),
      }),
    );
    const deps = {
      runners: { on: vi.fn(), off: vi.fn(), sendChromeOpReply: vi.fn(() => true) },
      chrome: registry,
      getSession: (id: string) => (id === 's1' ? (SESSION as never) : undefined),
      ownerOf: (id: string) => (id === 's1' ? alice : null),
      requestConnect,
    };
    const machine: ChromeTransport = {
      connected: () => null,
      drive: async (sid, action) =>
        (
          await answerChromeOp(deps, alice, 'mac-1', {
            type: 'chrome-op',
            requestId: 'r1',
            sessionId: sid,
            action,
          })
        ).result,
    };
    const step = createRelayedChromeConnect(machine)('s1', 'Inbox');
    await flush();
    expect(requestConnect).toHaveBeenCalledWith(alice, 's1', 'Inbox');
    connectBrowser(registry, bob);
    await flush();
    expect(getPendingChromeConnect('s1')).not.toBeNull();
    connectBrowser(registry, alice);
    await expect(step).resolves.toMatchObject({ hostExit: 0, hostDetail: 'connected' });

    // Another user's machine cannot start a wait for the session.
    const refused = await answerChromeOp(deps, bob, 'mac-1', {
      type: 'chrome-op',
      requestId: 'r2',
      sessionId: 's1',
      action: { op: 'chrome_connect', reason: '' },
    });
    expect(refused.result.ok).toBe(false);
  });

  it('tells the Hub to close the card when the turn stops on the machine', async () => {
    let stopped = false;
    const calls: string[] = [];
    let release: (r: DevtoolsResult) => void = () => {};
    const machine: ChromeTransport = {
      connected: () => null,
      drive: (_sid, action) => {
        calls.push(action.op);
        if (action.op === 'chrome_connect') return new Promise((r) => (release = r));
        return Promise.resolve({ ok: true, tab: null, data: { op: 'chrome_access_done' } });
      },
    };
    const step = createRelayedChromeConnect(machine, { isCancelled: () => stopped, pollMs: 5 })(
      's1',
      '',
    );
    stopped = true;
    const out = await step;
    expect(out.hostDetail).toBe('chrome_connect_aborted');
    expect(calls).toEqual(['chrome_connect', 'chrome_connect_cancel']);
    release({ ok: true, tab: null, data: { op: 'chrome_connect', outcome: 'aborted' } });
  });
});

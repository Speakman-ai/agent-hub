import '../test/setup.js';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DevtoolsResult, DevtoolsTabInfo } from '../../shared/utils/devtoolsTool.js';
import type { DevtoolsSitePolicy } from '../devtools/devtools-site-policy.js';

let TMP_DIR = '';
vi.mock('../config.js', async (orig) => {
  const actual = (await orig()) as { default: Record<string, unknown> };
  return {
    ...actual,
    default: new Proxy(actual.default, {
      get(target, prop) {
        if (prop === 'dataDir') return TMP_DIR;
        return Reflect.get(target, prop);
      },
    }),
  };
});

const { initOrgsDb, setOrgsDbPathForTests } = await import('../orgs.js');
const { createUser } = await import('../users-store.js');
const { __resetSecretCryptoForTests } = await import('../secret-crypto.js');
const store = await import('../approvals-store.js');
const ap = await import('../approval-requests.js');
const grant = await import('./chrome-session-grant.js');
const react = await import('./chrome-react.js');
const { observeBroadcastForChrome } = await import('./hub-wiring.js');
const { ChromeExtensionRegistry } = await import('./registry.js');
const { chromeTransportFor } = await import('./session-transport.js');
const { answerChromeOp, createChromeHubRelay } = await import('./hub-relay.js');
const { EventEmitter } = await import('node:events');

let alice: string;
let bob: string;
let events: Record<string, unknown>[];

function ctx(ownerUserId: string | null = alice, sessionId = 'sess-1') {
  return {
    sessionId,
    ownerUserId,
    agentId: 'agent-a',
    agentName: 'Dev',
    projectId: 'proj-1',
    sessionName: 'Notifications',
  };
}

const deps = () => ({ broadcast: (d: Record<string, unknown>) => events.push(d) });

/** Id of the newest approval card raised, once it is pending. */
async function pendingId(): Promise<string> {
  await vi.waitFor(() =>
    expect(events.filter((e) => e.type === ap.APPROVAL_REQUESTED_EVENT).length).toBeGreaterThan(0),
  );
  const raised = events.filter((e) => e.type === ap.APPROVAL_REQUESTED_EVENT);
  const id = (raised[raised.length - 1]!.approval as { id: string }).id;
  events = [];
  return id;
}

function raisedCount(): number {
  return events.filter((e) => e.type === ap.APPROVAL_REQUESTED_EVENT).length;
}

function tab(url: string): DevtoolsTabInfo {
  return {
    id: 7,
    url,
    title: 'Page',
    active: true,
    loading: false,
    capture: null,
    documentOrigin: new URL(url).origin,
    frameOrigins: [],
  };
}

function connectedTransport() {
  const opened: DevtoolsResult = {
    ok: true,
    tab: tab('https://github.com/notifications'),
    data: { op: 'tabs', tabs: [] },
  };
  const drive = vi.fn(async () => opened);
  return { connected: () => true, drive };
}

function blocking(host: string): DevtoolsSitePolicy {
  return {
    snapshot: async () => ({
      applies: true,
      blockedBy: (u: string) => (new URL(u).hostname === host ? host : null),
    }),
    authorize: async () => ({ ok: true }) as never,
  };
}

beforeEach(() => {
  TMP_DIR = mkdtempSync(path.join(tmpdir(), 'chrome-grant-'));
  __resetSecretCryptoForTests();
  setOrgsDbPathForTests(path.join(TMP_DIR, 'orgs.db'));
  initOrgsDb();
  alice = createUser({ username: 'alice', passwordHash: 'x' }).id;
  bob = createUser({ username: 'bob', passwordHash: 'x' }).id;
  events = [];
  grant.__resetChromeSessionGrantsForTests();
});

afterEach(() => {
  ap.__resetApprovalWaitersForTests();
});

describe('chrome session approval', () => {
  it('raises an Allow for this session card before the first op reaches Chrome', async () => {
    const t = connectedTransport();
    const gate = grant.createChromeSessionGate(ctx(), deps());
    const step = react.runChromeReActStep(
      'sess-1',
      { op: 'new_tab', url: 'https://github.com/notifications' } as never,
      { transport: t, sessionGate: gate, audit: vi.fn() },
    );
    const id = await pendingId();
    expect(t.drive).not.toHaveBeenCalled();
    const card = ap.serializeApproval(store.getApprovalRequest(id)!);
    expect(card).toMatchObject({
      action: grant.CHROME_SESSION_APPROVAL_ACTION,
      canRemember: true,
      rememberScope: 'session',
      sessionId: 'sess-1',
    });
    ap.answerApprovalRequest(id, 'allow_once', alice);
    expect((await step).hostExit).toBe(0);
    expect(t.drive).toHaveBeenCalledTimes(1);
  });

  it('Deny returns a refusal and the next op asks again', async () => {
    const gate = grant.createChromeSessionGate(ctx(), deps());
    const first = gate('sess-1', 'tabs');
    ap.answerApprovalRequest(await pendingId(), 'deny', alice);
    const denied = await first;
    expect(denied).toMatchObject({ allow: false, hostDetail: 'chrome_access_denied' });
    expect((denied as { markdown: string }).markdown).toMatch(/denied this session access/);

    const second = gate('sess-1', 'tabs');
    ap.answerApprovalRequest(await pendingId(), 'allow_once', alice);
    expect(await second).toEqual({ allow: true });
  });

  it('a denial halts the rest of the batch with a refusal observation', async () => {
    const t = connectedTransport();
    const step = react.runChromeReActStep('sess-1', { op: 'tabs' } as never, {
      transport: t,
      sessionGate: grant.createChromeSessionGate(ctx(), deps()),
      audit: vi.fn(),
    });
    ap.answerApprovalRequest(await pendingId(), 'deny', alice);
    const out = await step;
    expect(out).toMatchObject({ hostExit: 1, hostDetail: 'chrome_access_denied' });
    expect(out.haltRemaining).toBe('chrome_access_denied');
    expect(t.drive).not.toHaveBeenCalled();
  });

  it('Allow once covers only that op', async () => {
    const gate = grant.createChromeSessionGate(ctx(), deps());
    const first = gate('sess-1', 'tabs');
    ap.answerApprovalRequest(await pendingId(), 'allow_once', alice);
    expect(await first).toEqual({ allow: true });
    expect(grant.chromeSessionGranted(alice, 'sess-1')).toBe(false);

    void gate('sess-1', 'dom');
    await pendingId();
  });

  it('Allow for this session covers later ops without asking and saves no rule', async () => {
    const gate = grant.createChromeSessionGate(ctx(), deps());
    const first = gate('sess-1', 'tabs');
    const id = await pendingId();
    const answered = ap.answerApprovalRequest(id, 'always_allow', alice);
    expect(answered).toMatchObject({ ok: true, rule: null });
    expect(store.getApprovalRequest(id)?.ruleId).toBeNull();
    expect(await first).toEqual({ allow: true });

    expect(await gate('sess-1', 'dom')).toEqual({ allow: true });
    expect(await gate('sess-1', 'screenshot')).toEqual({ allow: true });
    expect(raisedCount()).toBe(0);
  });

  it('a grant never covers another session or another user', async () => {
    const aliceGate = grant.createChromeSessionGate(ctx(alice, 'sess-1'), deps());
    const first = aliceGate('sess-1', 'tabs');
    ap.answerApprovalRequest(await pendingId(), 'always_allow', alice);
    await first;

    // Alice's other session asks.
    void grant.createChromeSessionGate(ctx(alice, 'sess-2'), deps())('sess-2', 'tabs');
    expect(store.getApprovalRequest(await pendingId())?.sessionId).toBe('sess-2');
    // Bob's session with the same id asks too.
    void grant.createChromeSessionGate(ctx(bob, 'sess-1'), deps())('sess-1', 'tabs');
    expect(store.getApprovalRequest(await pendingId())?.userId).toBe(bob);
    expect(grant.chromeSessionGranted(bob, 'sess-1')).toBe(false);
    expect(grant.chromeRelayPermitted(bob, 'sess-1')).toBe(false);
  });

  it('archiving the session ends the grant', async () => {
    const gate = grant.createChromeSessionGate(ctx(), deps());
    const first = gate('sess-1', 'tabs');
    ap.answerApprovalRequest(await pendingId(), 'always_allow', alice);
    await first;
    observeBroadcastForChrome(
      { type: 'session_deleted', sessionId: 'sess-1' },
      { registry: { closeSession: vi.fn() }, ownerOf: () => alice },
    );
    expect(grant.chromeSessionGranted(alice, 'sess-1')).toBe(false);
    void gate('sess-1', 'tabs');
    await pendingId();
  });

  it('archiving while the card waits closes it; a late answer grants nothing', async () => {
    const t = connectedTransport();
    let live = true;
    const gate = grant.createChromeSessionGate(ctx(), deps(), { sessionLive: () => live });
    const step = react.runChromeReActStep(
      'sess-1',
      { op: 'new_tab', url: 'https://github.com/notifications' } as never,
      { transport: t, sessionGate: gate, audit: vi.fn() },
    );
    const id = await pendingId();
    live = false;
    observeBroadcastForChrome(
      { type: 'session_deleted', sessionId: 'sess-1' },
      { registry: { closeSession: vi.fn() }, ownerOf: () => alice },
    );
    expect(store.getApprovalRequest(id)?.status).toBe('cancelled');
    expect(ap.answerApprovalRequest(id, 'always_allow', alice)).toMatchObject({
      ok: false,
      code: 'not_pending',
    });
    const out = await step;
    expect(out.hostDetail).toBe('chrome_access_session_ended');
    expect(t.drive).not.toHaveBeenCalled();
    expect(grant.chromeSessionGranted(alice, 'sess-1')).toBe(false);
    expect(grant.chromeRelayPermitted(alice, 'sess-1')).toBe(false);
  });

  it('an answer that lands as the session ends grants nothing, and a restore asks afresh', async () => {
    let live = true;
    const gate = grant.createChromeSessionGate(ctx(), deps(), { sessionLive: () => live });
    const first = gate('sess-1', 'tabs');
    const id = await pendingId();
    // The session row is archived, but the answer races ahead of the broadcast.
    live = false;
    ap.answerApprovalRequest(id, 'always_allow', alice);
    expect(await first).toMatchObject({ allow: false, hostDetail: 'chrome_access_session_ended' });
    expect(grant.chromeSessionGranted(alice, 'sess-1')).toBe(false);

    // Archived: refused without raising a card.
    expect(await gate('sess-1', 'tabs')).toMatchObject({
      hostDetail: 'chrome_access_session_ended',
    });
    expect(raisedCount()).toBe(0);

    // Restored: the next op asks again.
    live = true;
    void gate('sess-1', 'tabs');
    await pendingId();
  });

  it('a session grant stops covering ops once the session row is archived', async () => {
    grant.__recordChromeAccessForTests(alice, 'sess-1', 'session');
    const out = await grant.createChromeSessionGate(ctx(), deps(), {
      sessionLive: () => grant.chromeSessionLive({ deleted_at: '2026-12-07' }),
    })('sess-1', 'tabs');
    expect(out).toMatchObject({ allow: false, hostDetail: 'chrome_access_session_ended' });
    expect(grant.chromeSessionLive({ discarded_at: 'x' })).toBe(false);
    expect(grant.chromeSessionLive(undefined)).toBe(false);
    expect(grant.chromeSessionLive({ deleted_at: null })).toBe(true);
  });

  it('site policy still applies after the session grant', async () => {
    grant.__recordChromeAccessForTests(alice, 'sess-1', 'session');
    const t = connectedTransport();
    const out = await react.runChromeReActStep(
      'sess-1',
      { op: 'new_tab', url: 'https://evil.test/' } as never,
      {
        transport: t,
        sitePolicy: blocking('evil.test'),
        sessionGate: grant.createChromeSessionGate(ctx(), deps()),
        audit: vi.fn(),
      },
    );
    expect(out.hostDetail).toBe('blocked_domain');
    expect(t.drive).not.toHaveBeenCalled();
    expect(raisedCount()).toBe(0);
  });

  it('a session without an owner is refused without a card', async () => {
    const out = await grant.createChromeSessionGate(ctx(null), deps())('sess-1', 'tabs');
    expect(out).toMatchObject({ allow: false, hostDetail: 'chrome_access_no_owner' });
    expect(raisedCount()).toBe(0);
  });

  it('agents cannot raise the Chrome approval through the approval tool', async () => {
    const out = await ap.runApprovalReActStep(
      { op: 'request', action: 'use_chrome', target: 'your Chrome' },
      ctx(),
      deps(),
    );
    expect(out.hostDetail).toBe('reserved_action');
    expect(raisedCount()).toBe(0);
  });
});

describe('relayed gate (desktop-run sessions)', () => {
  it('asks the Hub with chrome_access and maps its answers', async () => {
    const drive = vi.fn(
      async (): Promise<DevtoolsResult> => ({
        ok: true,
        tab: null,
        data: { op: 'chrome_access', scope: 'once' },
      }),
    );
    const gate = grant.createRelayedChromeSessionGate({ connected: () => null, drive });
    const once = await gate('s1', 'dom');
    expect(once).toMatchObject({ allow: true });
    expect(drive).toHaveBeenCalledWith(
      's1',
      { op: 'chrome_access', forOp: 'dom' },
      { timeoutMs: ap.APPROVAL_TIMEOUT_MS },
    );
    await (once as { release: () => Promise<void> }).release();
    expect(drive).toHaveBeenLastCalledWith(
      's1',
      { op: 'chrome_access_done' },
      { timeoutMs: 10_000 },
    );

    drive.mockResolvedValueOnce({
      ok: false,
      op: 'chrome_access',
      code: 'refused',
      error: '## Chrome: dom not allowed\n\nno',
    });
    expect(await gate('s1', 'dom')).toMatchObject({
      allow: false,
      markdown: '## Chrome: dom not allowed\n\nno',
    });

    drive.mockResolvedValueOnce({
      ok: false,
      op: 'chrome_access',
      code: 'refused',
      error: 'This op is not relayed to Chrome.',
    });
    expect(await gate('s1', 'dom')).toMatchObject({
      allow: false,
      hostDetail: 'chrome_access_unavailable',
    });
  });
});

describe('Allow once across a slow site approval (desktop-run)', () => {
  it('keeps the op allowed while its site approval waits past two minutes, then ends it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    try {
      const page = tab('https://mail.test/inbox');
      const extension = vi.fn(async (_u: string, _s: string, action: { op: string }) =>
        action.op === 'tabs'
          ? ({ ok: true, tab: null, data: { op: 'tabs', tabs: [page] } } as DevtoolsResult)
          : ({
              ok: true,
              tab: page,
              data: {
                op: 'storage',
                origin: 'https://mail.test',
                masked: true,
                local: [{ key: 'theme', value: 'dark' }],
                totals: { local: 1 },
              },
            } as DevtoolsResult),
      );
      // The Hub side: the session runs on mac-1 for alice; Allow once is answered at once.
      const hub = {
        runners: { on: vi.fn(), off: vi.fn(), sendChromeOpReply: vi.fn(() => true) },
        chrome: { drive: extension as never, isConnected: () => true },
        getSession: (id: string) =>
          ({
            id,
            runner_kind: 'desktop',
            runner_machine_id: 'mac-1',
            runner_machine_name: 'Mac',
            deleted_at: null,
          }) as never,
        ownerOf: () => alice,
        requestAccess: async (u: string, sid: string) => {
          grant.__recordChromeAccessForTests(u, sid, 'once');
          return { allow: true as const, scope: 'once' as const };
        },
      };
      let n = 0;
      // The machine side: every call relays to the Hub.
      const relayed = {
        connected: () => null,
        drive: async (sid: string, action: unknown) =>
          (
            await answerChromeOp(hub, alice, 'mac-1', {
              type: 'chrome-op',
              requestId: `r${++n}`,
              sessionId: sid,
              action: action as never,
            })
          ).result,
      };
      // The site is "ask": the human answers the storage approval three minutes later.
      const askPolicy: DevtoolsSitePolicy = {
        snapshot: async () => ({ applies: true, blockedBy: () => null }),
        authorize: async () => {
          vi.setSystemTime(Date.now() + 3 * 60_000);
          return { proceed: true, host: 'mail.test' };
        },
      };
      const out = await react.runChromeReActStep(
        'sess-1',
        { op: 'storage', kinds: ['local'] } as never,
        {
          transport: relayed,
          sitePolicy: askPolicy,
          sessionGate: grant.createRelayedChromeSessionGate(relayed),
          audit: vi.fn(),
        },
      );
      expect(out.hostExit).toBe(0);
      expect(extension).toHaveBeenCalledWith(
        alice,
        'sess-1',
        expect.objectContaining({ op: 'storage' }),
        expect.anything(),
      );
      // The op finished, so its Allow once answer covers nothing more.
      expect(grant.chromeRelayPermitted(alice, 'sess-1')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Stop during a relayed approval (desktop-run)', () => {
  it('refuses at once, closes the Hub card, and a late Allow runs nothing', async () => {
    const extension = vi.fn(
      async () => ({ ok: true, tab: null, data: { op: 'tabs', tabs: [] } }) as DevtoolsResult,
    );
    const hub = {
      runners: { on: vi.fn(), off: vi.fn(), sendChromeOpReply: vi.fn(() => true) },
      chrome: { drive: extension as never, isConnected: () => true },
      getSession: (id: string) =>
        ({
          id,
          runner_kind: 'desktop',
          runner_machine_id: 'mac-1',
          runner_machine_name: 'Mac',
          deleted_at: null,
        }) as never,
      ownerOf: () => alice,
      // The real Hub path: the card is raised in the approvals table.
      requestAccess: (u: string, sid: string, forOp: string) =>
        grant.requestChromeAccess(ctx(u, sid), forOp, deps()),
    };
    let n = 0;
    const relayed = {
      connected: () => null,
      drive: async (sid: string, action: unknown) =>
        (
          await answerChromeOp(hub, alice, 'mac-1', {
            type: 'chrome-op',
            requestId: `r${++n}`,
            sessionId: sid,
            action: action as never,
          })
        ).result,
    };
    let stopped = false;
    const step = react.runChromeReActStep(
      'sess-1',
      { op: 'new_tab', url: 'https://github.com/notifications' } as never,
      {
        transport: relayed,
        sessionGate: grant.createRelayedChromeSessionGate(relayed, {
          isCancelled: () => stopped,
          pollMs: 5,
        }),
        audit: vi.fn(),
      },
    );
    const id = await pendingId();
    stopped = true;
    const out = await step;
    expect(out.hostDetail).toBe('chrome_access_aborted');
    expect(out.markdown).toContain('The user stopped this turn');
    await vi.waitFor(() => expect(store.getApprovalRequest(id)?.status).toBe('cancelled'));
    // Web, mobile and Electron drop the card on this broadcast.
    expect(events).toContainEqual(
      expect.objectContaining({ type: ap.APPROVAL_RESOLVED_EVENT, approvalId: id }),
    );
    expect(ap.answerApprovalRequest(id, 'allow_once', alice)).toMatchObject({
      ok: false,
      code: 'not_pending',
    });
    expect(grant.chromeRelayPermitted(alice, 'sess-1')).toBe(false);
    expect(extension).not.toHaveBeenCalled();

    // The cancel granted nothing: the next op raises a fresh card.
    stopped = false;
    const again = react.runChromeReActStep('sess-1', { op: 'tabs' } as never, {
      transport: relayed,
      sessionGate: grant.createRelayedChromeSessionGate(relayed, {
        isCancelled: () => stopped,
        pollMs: 5,
      }),
      audit: vi.fn(),
    });
    const fresh = await pendingId();
    expect(fresh).not.toBe(id);
    expect(store.getApprovalRequest(fresh)?.status).toBe('pending');
    stopped = true;
    expect((await again).hostDetail).toBe('chrome_access_aborted');
  });

  it('gives the same observation as a Stop pressed on the Hub', async () => {
    // A Hub-side Stop reaches the machine as a turn cancel and ends the wait
    // through the same gate, so both Stops read the same to the agent.
    const results: string[] = [];
    for (let i = 0; i < 2; i++) {
      let stopped = false;
      const gate = grant.createRelayedChromeSessionGate(
        {
          connected: () => null,
          drive: (async (_sid: string, action: { op: string }) => {
            if (action.op === 'chrome_access') return new Promise(() => {});
            return { ok: true, tab: null, data: { op: 'chrome_access_done' } };
          }) as never,
        },
        { isCancelled: () => stopped, pollMs: 5 },
      );
      const p = gate('s1', 'dom');
      stopped = true;
      const r = await p;
      expect(r).toMatchObject({ allow: false, hostDetail: 'chrome_access_aborted' });
      results.push((r as { markdown: string }).markdown);
    }
    expect(results[0]).toBe(results[1]);
  });

  it("closes the card when the machine's connection drops while it waits", async () => {
    const runners = Object.assign(new EventEmitter(), { sendChromeOpReply: vi.fn(() => true) });
    const session = (id: string) =>
      ({
        id,
        runner_kind: 'desktop',
        runner_machine_id: 'mac-1',
        runner_machine_name: 'Mac',
        deleted_at: null,
      }) as never;
    const relay = createChromeHubRelay({
      runners: runners as never,
      chrome: { drive: vi.fn() as never, isConnected: () => true },
      getSession: session,
      ownerOf: () => alice,
      requestAccess: (u: string, sid: string, forOp: string) =>
        grant.requestChromeAccess(ctx(u, sid), forOp, deps()),
      logger: { warn: vi.fn() },
    });
    try {
      const ask = (sessionId: string, requestId: string) =>
        runners.emit('chrome-op', {
          userId: alice,
          machineId: 'mac-1',
          frame: {
            type: 'chrome-op',
            requestId,
            sessionId,
            action: { op: 'chrome_access', forOp: 'dom' },
          },
        });
      ask('sess-1', 'r1');
      const id = await pendingId();
      // Another machine of the same user dropping leaves the card up.
      runners.emit('disconnect', { userId: alice, machineId: 'mac-2' });
      runners.emit('disconnect', { userId: bob, machineId: 'mac-1' });
      expect(store.getApprovalRequest(id)?.status).toBe('pending');

      runners.emit('disconnect', { userId: alice, machineId: 'mac-1' });
      await vi.waitFor(() => expect(store.getApprovalRequest(id)?.status).toBe('cancelled'));
      expect(events).toContainEqual(
        expect.objectContaining({ type: ap.APPROVAL_RESOLVED_EVENT, approvalId: id }),
      );
      await vi.waitFor(() =>
        expect(runners.sendChromeOpReply).toHaveBeenCalledWith(
          alice,
          'mac-1',
          expect.objectContaining({
            requestId: 'r1',
            result: expect.objectContaining({ ok: false }),
          }),
        ),
      );
      expect(grant.chromeRelayPermitted(alice, 'sess-1')).toBe(false);

      // After reconnecting, the next op raises a fresh card.
      ask('sess-1', 'r2');
      const fresh = await pendingId();
      expect(fresh).not.toBe(id);
      expect(store.getApprovalRequest(fresh)?.status).toBe('pending');
      grant.cancelChromeAccessCards('sess-1', 'test_cleanup');
    } finally {
      grant.cancelChromeAccessCards('sess-1', 'test_cleanup');
      relay.dispose();
    }
    expect(runners.listenerCount('disconnect')).toBe(0);
    expect(runners.listenerCount('chrome-op')).toBe(0);
  });

  it("keeps a replacement connection's wait when the dropped one's reply settles after it started", async () => {
    const runners = Object.assign(new EventEmitter(), { sendChromeOpReply: vi.fn(() => true) });
    const relay = createChromeHubRelay({
      runners: runners as never,
      chrome: { drive: vi.fn() as never, isConnected: () => true },
      getSession: (id: string) =>
        ({
          id,
          runner_kind: 'desktop',
          runner_machine_id: 'mac-1',
          runner_machine_name: 'Mac',
          deleted_at: null,
        }) as never,
      ownerOf: () => alice,
      requestAccess: (u: string, sid: string, forOp: string) =>
        grant.requestChromeAccess(ctx(u, sid), forOp, deps()),
      logger: { warn: vi.fn() },
    });
    const ask = (requestId: string) =>
      runners.emit('chrome-op', {
        userId: alice,
        machineId: 'mac-1',
        frame: {
          type: 'chrome-op',
          requestId,
          sessionId: 'sess-1',
          action: { op: 'chrome_access', forOp: 'dom' },
        },
      });
    try {
      ask('r1');
      const first = await pendingId();
      // The drop cancels r1, but its reply settles only on a later microtask:
      // the replacement connection's r2 starts before that.
      runners.emit('disconnect', { userId: alice, machineId: 'mac-1' });
      ask('r2');
      await vi.waitFor(() =>
        expect(runners.sendChromeOpReply).toHaveBeenCalledWith(
          alice,
          'mac-1',
          expect.objectContaining({ requestId: 'r1' }),
        ),
      );
      expect(store.getApprovalRequest(first)?.status).toBe('cancelled');
      const second = await pendingId();
      expect(second).not.toBe(first);
      expect(store.getApprovalRequest(second)?.status).toBe('pending');

      runners.emit('disconnect', { userId: alice, machineId: 'mac-1' });
      await vi.waitFor(() => expect(store.getApprovalRequest(second)?.status).toBe('cancelled'));
    } finally {
      grant.cancelChromeAccessCards('sess-1', 'test_cleanup');
      relay.dispose();
    }
  });

  it('drops an Allow that races the Stop and ends its once grant on the Hub', async () => {
    let stopped = false;
    const drive = vi.fn(async (_sid: string, action: { op: string }): Promise<DevtoolsResult> => {
      if (action.op === 'chrome_access') {
        stopped = true;
        return { ok: true, tab: null, data: { op: 'chrome_access', scope: 'once' } };
      }
      return { ok: true, tab: null, data: { op: 'chrome_access_done' } };
    });
    const gate = grant.createRelayedChromeSessionGate(
      { connected: () => null, drive: drive as never },
      { isCancelled: () => stopped, pollMs: 5 },
    );
    expect(await gate('s1', 'dom')).toMatchObject({
      allow: false,
      hostDetail: 'chrome_access_aborted',
    });
    expect(drive).toHaveBeenLastCalledWith(
      's1',
      { op: 'chrome_access_cancel' },
      { timeoutMs: 10_000 },
    );
  });
});

function expectConnectOnly(section: string): void {
  expect(section).toContain('{"tool":"chrome","op":"connect"');
  expect(section).toMatch(/not connected/i);
  for (const op of ['new_tab', 'screenshot', 'network', 'tabs']) {
    expect(section).not.toContain(`"op":"${op}"`);
  }
}

describe('chrome prompt section', () => {
  it("describes the tool only while the owner's extension is connected, else only connect", async () => {
    const registry = new ChromeExtensionRegistry();
    const transport = chromeTransportFor({
      sessionId: 'sess-1',
      ownerUserId: alice,
      cloudRun: false,
      registry: {
        isConnected: (u) => registry.isConnected(u) || connected.has(u ?? ''),
        drive: registry.drive.bind(registry),
      },
    });
    const connected = new Set<string>();
    expectConnectOnly(await react.chromePromptSectionFor(transport, 'sess-1', true));

    connected.add(alice);
    const full = await react.chromePromptSectionFor(transport, 'sess-1', true);
    expect(full).toContain("## The human's Chrome (chrome tool)");
    expect(full).toMatch(/Keep using the Hub `browser` tool by default/);
    expect(full).toMatch(/asks you to use their browser, or the task needs their logged-in state/);
    expect(full).toMatch(/waits for the human to allow it/);
    const short = await react.chromePromptSectionFor(transport, 'sess-1', false);
    expect(short).toMatch(/Keep the Hub `browser` as the default/);
    expect(short.length).toBeLessThan(full.length);

    connected.delete(alice);
    expectConnectOnly(await react.chromePromptSectionFor(transport, 'sess-1', false));
  });

  it("does not describe the tool for a session whose owner is someone else's connected user", async () => {
    const transport = chromeTransportFor({
      sessionId: 'sess-1',
      ownerUserId: bob,
      cloudRun: false,
      registry: { isConnected: (u) => u === alice, drive: vi.fn() as never },
    });
    expectConnectOnly(await react.chromePromptSectionFor(transport, 'sess-1', true));
  });
});

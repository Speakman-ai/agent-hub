import { EventEmitter } from 'node:events';
import { answerChromeOp, createChromeHubRelay } from './hub-relay.js';
import { observeBroadcastForChrome } from './hub-wiring.js';
import {
  __recordChromeAccessForTests,
  __resetChromeSessionGrantsForTests,
  chromeRelayPermitted,
  CHROME_ONCE_MAX_MS,
} from './chrome-session-grant.js';
import {
  parseHubToRunnerFrame,
  parseRunnerToHubFrame,
  type RunnerChromeOpFrame,
} from '../../shared/utils/desktopRunnerProtocol.js';
import type { DevtoolsResult } from '../../shared/utils/devtoolsTool.js';

const OK: DevtoolsResult = { ok: true, tab: null, data: { op: 'tabs', tabs: [] } };
const SESSIONS: Record<
  string,
  { owner: string; machine: string; deleted?: boolean; discarded?: boolean }
> = {
  s1: { owner: 'ana', machine: 'mac-1' },
  gone: { owner: 'ana', machine: 'mac-1', deleted: true },
  dropped: { owner: 'ana', machine: 'mac-1', discarded: true },
};

function deps() {
  const drive = vi.fn(async () => OK);
  return {
    drive,
    d: {
      runners: { on: vi.fn(), off: vi.fn(), sendChromeOpReply: vi.fn(() => true) },
      chrome: { drive, isConnected: vi.fn((u: string | null | undefined) => u === 'ana') },
      getSession: (id: string) =>
        SESSIONS[id]
          ? ({
              id,
              runner_kind: 'desktop',
              runner_machine_id: SESSIONS[id].machine,
              runner_machine_name: 'Mac',
              deleted_at: SESSIONS[id].deleted ? '2026-01-01' : null,
              discarded_at: SESSIONS[id].discarded ? '2026-01-01' : null,
            } as never)
          : undefined,
      ownerOf: (id: string) => SESSIONS[id]?.owner ?? null,
    },
  };
}

const frame = (sessionId: string, op = 'tabs'): RunnerChromeOpFrame => ({
  type: 'chrome-op',
  requestId: 'r1',
  sessionId,
  action: { op } as never,
});

beforeEach(() => {
  __resetChromeSessionGrantsForTests();
  __recordChromeAccessForTests('ana', 's1', 'session');
});

describe('chrome hub relay', () => {
  it("drives the session owner's browser for the session's own machine", async () => {
    const { d, drive } = deps();
    const reply = await answerChromeOp(d, 'ana', 'mac-1', frame('s1'));
    expect(reply).toEqual({
      type: 'chrome-op-reply',
      requestId: 'r1',
      sessionId: 's1',
      result: OK,
    });
    expect(drive).toHaveBeenCalledWith('ana', 's1', { op: 'tabs' }, {});
  });

  it('answers not connected for another user, another machine, or an archived session', async () => {
    const { d, drive } = deps();
    for (const [user, machine, sid] of [
      ['bob', 'mac-1', 's1'],
      ['ana', 'mac-2', 's1'],
      ['ana', 'mac-1', 'gone'],
      ['ana', 'mac-1', 'dropped'],
      ['ana', 'mac-1', 'missing'],
    ]) {
      const reply = await answerChromeOp(d, user, machine, frame(sid));
      expect(reply.result).toMatchObject({ ok: false, code: 'no_window' });
    }
    expect(drive).not.toHaveBeenCalled();
  });

  it('relays new_tab with the session name for the group title', async () => {
    const { d, drive } = deps();
    const named = {
      ...d,
      getSession: (id: string) =>
        ({ ...(d.getSession(id) as unknown as object), name: 'Invoices' }) as never,
    };
    await answerChromeOp(named, 'ana', 'mac-1', {
      ...frame('s1', 'new_tab'),
      action: { op: 'new_tab', url: 'https://a.test/' } as never,
    });
    expect(drive).toHaveBeenCalledWith(
      'ana',
      's1',
      { op: 'new_tab', url: 'https://a.test/' },
      { sessionName: 'Invoices' },
    );
  });

  it('relays drive ops with the origin the machine checked, and refuses desktop-only ops', async () => {
    const { d, drive } = deps();
    await answerChromeOp(d, 'ana', 'mac-1', {
      ...frame('s1', 'click'),
      expectOrigin: 'https://github.com',
    });
    expect(drive).toHaveBeenCalledWith(
      'ana',
      's1',
      { op: 'click' },
      { expectOrigin: 'https://github.com' },
    );
    drive.mockClear();
    for (const op of ['evaluate', 'intercept', 'trace', 'set_breakpoint', 'flow_run']) {
      const reply = await answerChromeOp(d, 'ana', 'mac-1', frame('s1', op));
      expect(reply.result).toMatchObject({ ok: false, code: 'refused' });
    }
    expect(drive).not.toHaveBeenCalled();
  });

  it('listens on the runner registry and sends the reply back', async () => {
    const { d } = deps();
    const runners = Object.assign(new EventEmitter(), { sendChromeOpReply: vi.fn(() => true) });
    const relay = createChromeHubRelay({ ...d, runners: runners as never });
    runners.emit('chrome-op', { userId: 'ana', machineId: 'mac-1', frame: frame('s1') });
    await vi.waitFor(() => expect(runners.sendChromeOpReply).toHaveBeenCalled());
    expect(runners.sendChromeOpReply).toHaveBeenCalledWith(
      'ana',
      'mac-1',
      expect.objectContaining({ type: 'chrome-op-reply', result: OK }),
    );
    relay.dispose();
    expect(runners.listenerCount('chrome-op')).toBe(0);
    expect(runners.listenerCount('disconnect')).toBe(0);
  });

  it("answers a machine's chrome_access_cancel only for that machine, and ends an Allow once", async () => {
    __resetChromeSessionGrantsForTests();
    __recordChromeAccessForTests('ana', 's1', 'once');
    const { d } = deps();
    const cancel = {
      ...frame('s1'),
      action: { op: 'chrome_access_cancel' },
    } as RunnerChromeOpFrame;
    const other = await answerChromeOp(d, 'ana', 'mac-2', cancel);
    expect(other.result).toMatchObject({ ok: false, code: 'no_window' });
    expect(chromeRelayPermitted('ana', 's1')).toBe(true);
    const ok = await answerChromeOp(d, 'ana', 'mac-1', cancel);
    expect(ok.result).toEqual({ ok: true, tab: null, data: { op: 'chrome_access_done' } });
    expect(chromeRelayPermitted('ana', 's1')).toBe(false);
  });

  it('round-trips the runner frames', () => {
    const up = parseRunnerToHubFrame(
      JSON.stringify({ ...frame('s1', 'dom'), expectOrigin: null, timeoutMs: 1e9 }),
    );
    expect(up).toMatchObject({
      ok: true,
      frame: { type: 'chrome-op', sessionId: 's1', expectOrigin: null, timeoutMs: 600_000 },
    });
    const down = parseHubToRunnerFrame(
      JSON.stringify({ type: 'chrome-op-reply', requestId: 'r1', sessionId: 's1', result: OK }),
    );
    expect(down).toMatchObject({ ok: true, frame: { result: OK } });
    const bad = parseHubToRunnerFrame(
      JSON.stringify({ type: 'chrome-op-reply', requestId: 'r1', sessionId: 's1', result: {} }),
    );
    expect(bad.ok).toBe(false);
  });

  it("closes an archived session's group in its owner's browsers only and ends its grant", () => {
    const closeSession = vi.fn();
    observeBroadcastForChrome(
      { type: 'session_deleted', sessionId: 's1' },
      { registry: { closeSession }, ownerOf: () => 'ana' },
    );
    observeBroadcastForChrome(
      { type: 'session_updated', sessionId: 's1' },
      {
        registry: { closeSession },
        ownerOf: () => 'ana',
      },
    );
    expect(closeSession).toHaveBeenCalledTimes(1);
    expect(closeSession).toHaveBeenCalledWith('ana', 's1');
    expect(chromeRelayPermitted('ana', 's1')).toBe(false);
  });
});

describe('chrome hub relay: session grant', () => {
  const access = (sessionId: string, forOp = 'tabs'): RunnerChromeOpFrame => ({
    ...frame(sessionId),
    action: { op: 'chrome_access', forOp },
  });

  it('refuses relayed ops no grant covers, but still answers probe', async () => {
    __resetChromeSessionGrantsForTests();
    const { d, drive } = deps();
    const reply = await answerChromeOp(d, 'ana', 'mac-1', frame('s1'));
    expect(reply.result).toMatchObject({ ok: false, code: 'refused' });
    expect(drive).not.toHaveBeenCalled();
    const probe = await answerChromeOp(d, 'ana', 'mac-1', frame('s1', 'probe'));
    expect(probe.result).toEqual({ ok: true, tab: null, data: { op: 'probe', connected: true } });
    expect(drive).not.toHaveBeenCalled();
  });

  it('answers probe itself: connected only when the owner has a browser here', async () => {
    const { d, drive } = deps();
    const offline = { ...d, chrome: { drive, isConnected: () => false } };
    const no = await answerChromeOp(offline, 'ana', 'mac-1', frame('s1', 'probe'));
    expect(no.result).toMatchObject({ ok: false, code: 'no_window' });
    const otherMachine = await answerChromeOp(d, 'ana', 'mac-2', frame('s1', 'probe'));
    expect(otherMachine.result).toMatchObject({ ok: false, code: 'no_window' });
    expect(drive).not.toHaveBeenCalled();
  });

  it('asks the Hub for access and relays its answer', async () => {
    __resetChromeSessionGrantsForTests();
    const { d } = deps();
    const requestAccess = vi.fn(async () => ({ allow: true as const, scope: 'once' as const }));
    const ok = await answerChromeOp({ ...d, requestAccess }, 'ana', 'mac-1', access('s1', 'dom'));
    expect(requestAccess).toHaveBeenCalledWith('ana', 's1', 'dom');
    expect(ok.result).toEqual({
      ok: true,
      tab: null,
      data: { op: 'chrome_access', scope: 'once' },
    });
    const denied = await answerChromeOp(
      {
        ...d,
        requestAccess: async () => ({
          allow: false as const,
          markdown: '## Chrome: dom not allowed\n\ndenied',
          hostDetail: 'chrome_access_denied',
        }),
      },
      'ana',
      'mac-1',
      access('s1', 'dom'),
    );
    expect(denied.result).toMatchObject({
      ok: false,
      code: 'refused',
      error: '## Chrome: dom not allowed\n\ndenied',
    });
  });

  it('never asks for another machine, user or a Hub without the asker', async () => {
    const { d } = deps();
    const requestAccess = vi.fn();
    const other = await answerChromeOp({ ...d, requestAccess }, 'bob', 'mac-1', access('s1'));
    expect(other.result).toMatchObject({ ok: false, code: 'no_window' });
    expect(requestAccess).not.toHaveBeenCalled();
    const old = await answerChromeOp(d, 'ana', 'mac-1', access('s1'));
    expect(old.result).toMatchObject({ ok: false, code: 'failed' });
  });

  it('lets Allow once cover its op until the machine reports it done, and not another session or user', async () => {
    __resetChromeSessionGrantsForTests();
    __recordChromeAccessForTests('ana', 's1', 'once', 1_000);
    expect(chromeRelayPermitted('ana', 's1', 1_001)).toBe(true);
    // Outlasts a site approval that takes the full approval timeout.
    expect(chromeRelayPermitted('ana', 's1', 1_000 + 24 * 3_600_000)).toBe(true);
    expect(chromeRelayPermitted('ana', 's1', 1_000 + CHROME_ONCE_MAX_MS)).toBe(false);
    expect(chromeRelayPermitted('ana', 's2', 1_001)).toBe(false);
    expect(chromeRelayPermitted('bob', 's1', 1_001)).toBe(false);

    const { d } = deps();
    const otherMachine = await answerChromeOp(d, 'ana', 'mac-2', {
      ...frame('s1'),
      action: { op: 'chrome_access_done' },
    });
    expect(otherMachine.result).toMatchObject({ ok: false, code: 'no_window' });
    expect(chromeRelayPermitted('ana', 's1', 1_001)).toBe(true);
    const done = await answerChromeOp(d, 'ana', 'mac-1', {
      ...frame('s1'),
      action: { op: 'chrome_access_done' },
    });
    expect(done.result).toMatchObject({ ok: true });
    expect(chromeRelayPermitted('ana', 's1', 1_001)).toBe(false);
  });

  it('keeps a session grant when an op reports done', async () => {
    const { d } = deps();
    await answerChromeOp(d, 'ana', 'mac-1', {
      ...frame('s1'),
      action: { op: 'chrome_access_done' },
    });
    expect(chromeRelayPermitted('ana', 's1')).toBe(true);
  });
});

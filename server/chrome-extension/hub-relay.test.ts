import { EventEmitter } from 'node:events';
import { answerChromeOp, createChromeHubRelay } from './hub-relay.js';
import { observeBroadcastForChrome } from './hub-wiring.js';
import {
  parseHubToRunnerFrame,
  parseRunnerToHubFrame,
  type RunnerChromeOpFrame,
} from '../../shared/utils/desktopRunnerProtocol.js';
import type { DevtoolsResult } from '../../shared/utils/devtoolsTool.js';

const OK: DevtoolsResult = { ok: true, tab: null, data: { op: 'tabs', tabs: [] } };
const SESSIONS: Record<string, { owner: string; machine: string; deleted?: boolean }> = {
  s1: { owner: 'ana', machine: 'mac-1' },
  gone: { owner: 'ana', machine: 'mac-1', deleted: true },
};

function deps() {
  const drive = vi.fn(async () => OK);
  return {
    drive,
    d: {
      runners: { on: vi.fn(), off: vi.fn(), sendChromeOpReply: vi.fn(() => true) },
      chrome: { drive },
      getSession: (id: string) =>
        SESSIONS[id]
          ? ({
              id,
              runner_kind: 'desktop',
              runner_machine_id: SESSIONS[id].machine,
              runner_machine_name: 'Mac',
              deleted_at: SESSIONS[id].deleted ? '2026-01-01' : null,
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

  it('does not relay ops other than reads', async () => {
    const { d, drive } = deps();
    const reply = await answerChromeOp(d, 'ana', 'mac-1', frame('s1', 'click'));
    expect(reply.result).toMatchObject({ ok: false, code: 'refused' });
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

  it("closes an archived session's group in its owner's browsers only", () => {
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
  });
});

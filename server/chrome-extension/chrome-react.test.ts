import {
  chromeConnected,
  chromeOpClass,
  chromePromptSectionFor,
  parseChromeAction,
  runChromeReActStep,
  type ChromeTransport,
} from './chrome-react.js';
import { chromeTransportFor } from './session-transport.js';
import { ChromeExtensionRegistry } from './registry.js';
import type { DevtoolsSitePolicy } from '../devtools/devtools-site-policy.js';
import type { DevtoolsResult, DevtoolsTabInfo } from '../../shared/utils/devtoolsTool.js';
import { CHROME_NOT_CONNECTED_ERROR } from '../../shared/utils/chromeExtensionProtocol.js';

const audit = vi.fn();

function tab(url: string, id = 7): DevtoolsTabInfo {
  return {
    id,
    url,
    title: 'Page',
    active: true,
    loading: false,
    capture: null,
    documentOrigin: new URL(url).origin,
    frameOrigins: [],
  };
}

function transport(
  answer: (action: { op: string }) => DevtoolsResult,
  connected: boolean | null = true,
): ChromeTransport & { drive: ReturnType<typeof vi.fn> } {
  const drive = vi.fn(async (_sid: string, action: { op: string }) => answer(action));
  return { connected: () => connected, drive } as never;
}

const domResult = (t: DevtoolsTabInfo): DevtoolsResult => ({
  ok: true,
  tab: t,
  data: {
    op: 'dom',
    matches: 1,
    index: 0,
    html: '<h1>Inbox</h1>',
    htmlChars: 14,
    box: null,
    styles: null,
    rules: null,
  },
});

function reads(t: DevtoolsTabInfo) {
  return (action: { op: string }): DevtoolsResult =>
    action.op === 'tabs' ? { ok: true, tab: null, data: { op: 'tabs', tabs: [t] } } : domResult(t);
}

function policy(blockedHost: string | null): DevtoolsSitePolicy {
  return {
    snapshot: async () => ({
      applies: true,
      blockedBy: (u: string) =>
        blockedHost && new URL(u).hostname === blockedHost ? blockedHost : null,
    }),
    authorize: async () => ({ ok: true }) as never,
  };
}

describe('chrome op classes', () => {
  it('reads read ops, refuses advanced ops as desktop-only and drive ops as unavailable', () => {
    expect(chromeOpClass('screenshot')).toBe('read');
    expect(chromeOpClass('network_detail')).toBe('read');
    expect(chromeOpClass('trace')).toBe('desktop_only');
    expect(chromeOpClass('set_breakpoint')).toBe('desktop_only');
    expect(chromeOpClass('flow_run')).toBe('desktop_only');
    expect(chromeOpClass('intercept')).toBe('desktop_only');
    expect(chromeOpClass('click')).toBe('drive');
    expect(chromeOpClass('new_tab')).toBe('open');
    expect(chromeOpClass('bogus')).toBe('unknown');
  });

  it('parses agent actions', () => {
    expect(parseChromeAction({ op: 'DOM', selector: 'h1' })).toMatchObject({
      ok: true,
      action: { op: 'dom', selector: 'h1' },
    });
    expect(parseChromeAction({ op: 'heap' })).toEqual({ ok: true, action: { op: 'heap' } });
    const bad = parseChromeAction({ op: 'nope' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.detail).toMatch(/^chrome action requires op/);
  });
});

describe('runChromeReActStep', () => {
  beforeEach(() => audit.mockReset());

  it('answers not connected without touching a browser when the owner has none', async () => {
    const t = transport(reads(tab('https://mail.test/')), false);
    const out = await runChromeReActStep('s1', { op: 'tabs' }, { transport: t, audit });
    expect(out).toMatchObject({ hostExit: 2, hostDetail: 'chrome_not_connected' });
    expect(out.markdown).toContain(CHROME_NOT_CONNECTED_ERROR);
    expect(t.drive).not.toHaveBeenCalled();
  });

  it('reports a mid-session drop from the browser as not connected', async () => {
    const t = transport(
      (a) => ({ ok: false, op: a.op, code: 'no_window', error: CHROME_NOT_CONNECTED_ERROR }),
      null,
    );
    const out = await runChromeReActStep('s1', { op: 'dom', selector: 'h1' } as never, {
      transport: t,
      audit,
    });
    expect(out.hostExit).toBe(2);
    expect(out.markdown).toContain(CHROME_NOT_CONNECTED_ERROR);
  });

  it('answers not connected for every op, including refused ones, when offline', async () => {
    const t = transport(reads(tab('https://mail.test/')), false);
    for (const op of ['trace', 'click', 'new_tab']) {
      const out = await runChromeReActStep('s1', { op, url: 'https://a.test/' } as never, {
        transport: t,
        audit,
      });
      expect(out.hostDetail).toBe('chrome_not_connected');
      expect(out.markdown).toContain(CHROME_NOT_CONNECTED_ERROR);
    }
    expect(t.drive).not.toHaveBeenCalled();
  });

  it('asks a relay with a probe before refusing a non-read op', async () => {
    const offline = transport(
      (a) => ({ ok: false, op: a.op, code: 'no_window', error: CHROME_NOT_CONNECTED_ERROR }),
      null,
    );
    const out = await runChromeReActStep('s1', { op: 'trace' }, { transport: offline, audit });
    expect(out.hostDetail).toBe('chrome_not_connected');
    expect(offline.drive.mock.calls[0][1]).toEqual({ op: 'probe' });
    const online = transport(
      () => ({ ok: true, tab: null, data: { op: 'probe', connected: true } }),
      null,
    );
    const adv = await runChromeReActStep('s1', { op: 'trace' }, { transport: online, audit });
    expect(adv.hostDetail).toBe('desktop_only');
  });

  it('reads a relay as connected only on a successful probe', async () => {
    for (const r of [
      { ok: false, op: 'probe', code: 'timeout', error: 'The Hub did not answer in time.' },
      { ok: false, op: 'probe', code: 'failed', error: 'boom' },
      { ok: false, op: 'probe', code: 'no_tab', error: 'none' },
      { ok: true, tab: null, data: { op: 'tabs', tabs: [] } },
    ] as DevtoolsResult[]) {
      expect(
        await chromeConnected(
          transport(() => r, null),
          's1',
        ),
      ).toBe(false);
      const section = await chromePromptSectionFor(
        transport(() => r, null),
        's1',
        true,
      );
      expect(section).toContain('"op":"connect"');
      expect(section).not.toContain('new_tab');
    }
    const yes = transport(
      () => ({ ok: true, tab: null, data: { op: 'probe', connected: true } }),
      null,
    );
    expect(await chromeConnected(yes, 's1')).toBe(true);
    expect(await chromePromptSectionFor(yes, 's1', true)).toContain('chrome tool');
  });

  it("opens a tab in the session's group unless the site is blocked", async () => {
    const opened = transport(() => ({
      ok: true,
      tab: tab('https://billing.test/', 42),
      data: { op: 'tabs', tabs: [] },
    }));
    const ok = await runChromeReActStep(
      's1',
      { op: 'new_tab', url: 'https://billing.test/' } as never,
      {
        transport: opened,
        sitePolicy: policy(null),
        audit,
      },
    );
    expect(ok).toMatchObject({ hostExit: 0, hostDetail: 'new_tab' });
    expect(ok.markdown).toContain('tab 42');
    expect(opened.drive).toHaveBeenCalledWith('s1', {
      op: 'new_tab',
      url: 'https://billing.test/',
    });
    const blocked = transport(() => ({ ok: true, tab: null, data: { op: 'tabs', tabs: [] } }));
    const no = await runChromeReActStep(
      's1',
      { op: 'new_tab', url: 'https://evil.test/x' } as never,
      {
        transport: blocked,
        sitePolicy: policy('evil.test'),
        audit,
      },
    );
    expect(no).toMatchObject({ hostExit: 1, hostDetail: 'blocked_domain' });
    expect(no.haltRemaining).toBeTruthy();
    expect(blocked.drive).not.toHaveBeenCalled();
    expect(parseChromeAction({ op: 'new_tab' }).ok).toBe(false);
  });

  it('refuses advanced ops naming the desktop Code mode browser, and drive ops', async () => {
    const t = transport(reads(tab('https://mail.test/')));
    const adv = await runChromeReActStep('s1', { op: 'trace' }, { transport: t, audit });
    expect(adv.hostDetail).toBe('desktop_only');
    expect(adv.markdown).toMatch(/Code mode window/);
    const drv = await runChromeReActStep('s1', { op: 'click' }, { transport: t, audit });
    expect(drv.hostDetail).toBe('not_supported');
    expect(t.drive).not.toHaveBeenCalled();
    expect(chromeOpClass('new_tab')).toBe('open');
  });

  it('reads a page through the transport with the chrome surface', async () => {
    const t = transport(reads(tab('https://mail.test/inbox')));
    const out = await runChromeReActStep('s1', { op: 'dom', selector: 'h1' } as never, {
      transport: t,
      sitePolicy: policy(null),
      audit,
    });
    expect(out.hostExit).toBe(0);
    expect(out.markdown).toContain('## Chrome');
    expect(out.markdown).toContain('<h1>Inbox</h1>');
    expect(out.markdown).toContain("Surface: chrome (the human's own Chrome");
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ op: 'chrome:dom', ok: true }));
  });

  it('applies the site policy: a blocked tab is not read', async () => {
    const t = transport(reads(tab('https://evil.test/')));
    const out = await runChromeReActStep('s1', { op: 'dom', selector: 'h1' } as never, {
      transport: t,
      sitePolicy: policy('evil.test'),
      audit,
    });
    expect(out).toMatchObject({ hostExit: 1, hostDetail: 'blocked_domain' });
    expect(t.drive).toHaveBeenCalledTimes(1);
    expect(t.drive.mock.calls[0][1]).toEqual({ op: 'tabs' });
  });

  it('stops at the session gate when it refuses', async () => {
    const t = transport(reads(tab('https://mail.test/')));
    const out = await runChromeReActStep(
      's1',
      { op: 'tabs' },
      {
        transport: t,
        audit,
        sessionGate: async () => ({
          allow: false,
          markdown: '## Chrome: denied',
          hostDetail: 'chrome_denied',
        }),
      },
    );
    expect(out).toMatchObject({ hostDetail: 'chrome_denied', haltRemaining: 'chrome_denied' });
    expect(t.drive).not.toHaveBeenCalled();
  });
});

describe('chromeTransportFor', () => {
  it("binds a session to its owner's browser only", async () => {
    const registry = new ChromeExtensionRegistry();
    const sent: unknown[] = [];
    registry.register(
      'ana',
      { browserId: 'b1', browserName: 'Chrome', extensionVersion: '0.1.0' },
      { send: (f) => (sent.push(f), true), close: () => {} },
    );
    // Bob's session sees no browser, even though Ana's is connected.
    const bobs = chromeTransportFor({
      sessionId: 'bob-s',
      ownerUserId: 'bob',
      cloudRun: false,
      registry,
    });
    expect(bobs.connected()).toBe(false);
    expect(await bobs.drive('bob-s', { op: 'tabs' })).toMatchObject({ code: 'no_window' });
    const noOwner = chromeTransportFor({
      sessionId: 'x',
      ownerUserId: null,
      cloudRun: false,
      registry,
    });
    expect(noOwner.connected()).toBe(false);
    expect(sent).toEqual([]);

    // Ana's session drives her browser, always under its own session id.
    const anas = chromeTransportFor({
      sessionId: 'ana-s',
      ownerUserId: 'ana',
      cloudRun: false,
      registry,
    });
    expect(anas.connected()).toBe(true);
    void anas.drive('someone-else', { op: 'tabs' });
    expect(sent[0]).toMatchObject({ type: 'op', request: { sessionId: 'ana-s' } });
  });

  it('relays a desktop-run session through its machine, or reads as not connected without one', async () => {
    const relay = vi.fn(
      async () => ({ ok: true, tab: null, data: { op: 'tabs', tabs: [] } }) as DevtoolsResult,
    );
    const t = chromeTransportFor({ sessionId: 's', ownerUserId: 'ana', cloudRun: true, relay });
    expect(t.connected()).toBeNull();
    await t.drive('s', { op: 'tabs' });
    expect(relay).toHaveBeenCalledWith('s', { op: 'tabs' }, undefined);
    const none = chromeTransportFor({
      sessionId: 's',
      ownerUserId: 'ana',
      cloudRun: true,
      relay: null,
    });
    expect(none.connected()).toBe(false);
  });
});

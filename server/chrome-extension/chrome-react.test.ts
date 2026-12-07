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
import {
  CHROME_DRIVE_OPS,
  CHROME_NOT_CONNECTED_ERROR,
} from '../../shared/utils/chromeExtensionProtocol.js';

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
    authorize: async () => ({ proceed: true, host: null }),
  };
}

describe('chrome op classes', () => {
  it('reads read ops, drives drive ops, refuses advanced ops as desktop-only', () => {
    expect(chromeOpClass('screenshot')).toBe('read');
    expect(chromeOpClass('network_detail')).toBe('read');
    expect(chromeOpClass('trace')).toBe('desktop_only');
    expect(chromeOpClass('set_breakpoint')).toBe('desktop_only');
    expect(chromeOpClass('flow_run')).toBe('desktop_only');
    expect(chromeOpClass('intercept')).toBe('desktop_only');
    for (const op of CHROME_DRIVE_OPS) expect(chromeOpClass(op)).toBe('drive');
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

  it('refuses every advanced op naming the desktop Code mode browser', async () => {
    const t = transport(reads(tab('https://mail.test/')));
    const advanced = [
      'trace',
      'heap',
      'coverage',
      'set_breakpoint',
      'pause',
      'step_over',
      'flow_run',
      'flow_list',
      'intercept',
      'intercept_list',
      'intercept_remove',
      'evaluate',
      'set_cookie',
      'set_storage',
      'upload',
      'emulate',
      'throttle',
    ];
    for (const op of advanced) {
      expect(chromeOpClass(op)).toBe('desktop_only');
      const parsed = parseChromeAction({ op });
      expect(parsed.ok).toBe(true);
      const out = await runChromeReActStep('s1', { op }, { transport: t, audit });
      expect(out.hostDetail).toBe('desktop_only');
      expect(out.markdown).toMatch(/desktop app's Code mode window/);
    }
    expect(t.drive).not.toHaveBeenCalled();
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

describe('chrome drive ops', () => {
  beforeEach(() => audit.mockReset());

  /** A browser with one tab: reads list it, drive ops answer with a control result. */
  function driving(t: DevtoolsTabInfo, landedOn: DevtoolsTabInfo = t, extra = {}) {
    return transport((a) => {
      if (a.op === 'tabs') return { ok: true, tab: null, data: { op: 'tabs', tabs: [t] } };
      return {
        ok: true,
        tab: landedOn,
        data: { op: a.op, summary: `Did ${a.op}.`, ...extra },
      } as DevtoolsResult;
    });
  }

  function askPolicy(answer: 'allow' | 'deny', blockedHost: string | null = null) {
    const checks: Array<{ kind: string; url: string; description: string }> = [];
    const p: DevtoolsSitePolicy = {
      snapshot: policy(blockedHost).snapshot,
      authorize: async (check) => {
        checks.push(check as never);
        return answer === 'allow'
          ? { proceed: true, host: new URL(check.url).host, notice: 'Approved by the human.' }
          : {
              proceed: false,
              markdown: '## Chrome: click denied',
              hostDetail: 'approval_denied',
              summary: 'denied',
              halt: 'denied',
            };
      },
    };
    return { p, checks };
  }

  it('parses a drive op with the devtools control parser and runs it on the pinned tab', async () => {
    const parsed = parseChromeAction({
      op: 'type',
      target: 'input[name=q]',
      text: 'hub',
      submit: true,
    });
    expect(parsed).toMatchObject({
      ok: true,
      action: { op: 'type', text: 'hub', submit: true, clear: true },
    });
    if (!parsed.ok) throw new Error(parsed.detail);
    const t = driving(tab('https://github.com/'));
    const { p, checks } = askPolicy('allow');
    const out = await runChromeReActStep('s1', parsed.action, {
      transport: t,
      sitePolicy: p,
      audit,
    });
    expect(out.hostExit).toBe(0);
    expect(out.markdown).toContain('## Chrome: type (tab 7');
    expect(out.markdown).toContain('Approved by the human.');
    expect(out.markdown).toContain("Surface: chrome (the human's own Chrome");
    // Listed first, then sent pinned to the tab and the origin that was checked.
    expect(t.drive.mock.calls[0][1]).toEqual({ op: 'tabs' });
    expect(t.drive.mock.calls[1][1]).toMatchObject({ op: 'type', tab: 7 });
    expect(t.drive.mock.calls[1][2]).toEqual({ expectOrigin: 'https://github.com' });
    expect(checks[0]).toMatchObject({ kind: 'input', url: 'https://github.com/' });
    expect(checks[0].description).toContain("in the human's Chrome");
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ op: 'chrome:type', ok: true }));
  });

  it('refuses input on a blocked site without driving it', async () => {
    const t = driving(tab('https://evil.test/'));
    const out = await runChromeReActStep(
      's1',
      { op: 'click', target: 'a', button: 'left', clickCount: 1, modifiers: [] } as never,
      { transport: t, sitePolicy: askPolicy('allow', 'evil.test').p, audit },
    );
    expect(out).toMatchObject({ hostExit: 1, hostDetail: 'blocked_domain' });
    expect(out.markdown).toContain('## Chrome: click refused');
    expect(out.haltRemaining).toMatch(/^chrome click/);
    expect(t.drive.mock.calls.map((c) => c[1].op)).toEqual(['tabs']);
  });

  it('refuses a navigate to a blocked destination before it reaches the browser', async () => {
    const t = driving(tab('https://github.com/'));
    const out = await runChromeReActStep(
      's1',
      { op: 'navigate', url: 'https://evil.test/' } as never,
      { transport: t, sitePolicy: askPolicy('allow', 'evil.test').p, audit },
    );
    expect(out.hostDetail).toBe('blocked_domain');
    expect(t.drive.mock.calls.map((c) => c[1].op)).toEqual(['tabs']);
  });

  it('asks before navigating to an ask site, and a denial never reaches the browser', async () => {
    const t = driving(tab('https://github.com/'));
    const { p, checks } = askPolicy('deny');
    const out = await runChromeReActStep(
      's1',
      { op: 'navigate', url: 'https://bank.test/pay' } as never,
      { transport: t, sitePolicy: p, audit },
    );
    expect(checks[0]).toMatchObject({
      kind: 'input',
      action: 'devtools_navigate',
      url: 'https://bank.test/pay',
    });
    expect(checks[0].description).toContain("in the human's Chrome");
    expect(out).toMatchObject({ hostExit: 1, hostDetail: 'approval_denied' });
    expect(t.drive.mock.calls.map((c) => c[1].op)).toEqual(['tabs']);
  });

  it('navigates once the human allows the destination', async () => {
    const t = driving(tab('https://github.com/'), tab('https://bank.test/pay'));
    const out = await runChromeReActStep(
      's1',
      { op: 'navigate', url: 'https://bank.test/pay' } as never,
      { transport: t, sitePolicy: askPolicy('allow').p, audit },
    );
    expect(out.hostExit).toBe(0);
    expect(out.markdown).toContain('Approved by the human.');
    expect(t.drive.mock.calls.map((c) => c[1].op)).toEqual(['tabs', 'navigate']);
  });

  /** A browser whose back step would load `dest`. */
  function history(dest: string) {
    const here = tab('https://github.com/');
    return transport((a: any) => {
      if (a.op === 'tabs') return { ok: true, tab: null, data: { op: 'tabs', tabs: [here] } };
      if (a.peek) {
        return {
          ok: true,
          tab: here,
          data: {
            op: a.op,
            summary: 'peek',
            page: { url: dest, title: '', navigated: false, loading: false },
          },
        } as DevtoolsResult;
      }
      return {
        ok: true,
        tab: tab(dest),
        data: { op: a.op, summary: `Went ${a.op}.` },
      } as DevtoolsResult;
    });
  }

  it('refuses a back step whose history destination is blocked, before taking it', async () => {
    const t = history('https://evil.test/inbox');
    const out = await runChromeReActStep('s1', { op: 'back', timeoutMs: 5000 } as never, {
      transport: t,
      sitePolicy: askPolicy('allow', 'evil.test').p,
      audit,
    });
    expect(out.hostDetail).toBe('blocked_domain');
    const sent = t.drive.mock.calls.map((c) => c[1]);
    expect(sent.map((a) => a.op)).toEqual(['tabs', 'back']);
    expect(sent[1]).toMatchObject({ peek: true });
  });

  it('asks before a back step to an ask site; a denial never takes it', async () => {
    const t = history('https://bank.test/');
    const { p, checks } = askPolicy('deny');
    const out = await runChromeReActStep('s1', { op: 'forward', timeoutMs: 5000 } as never, {
      transport: t,
      sitePolicy: p,
      audit,
    });
    expect(checks[0]).toMatchObject({ action: 'devtools_navigate', url: 'https://bank.test/' });
    expect(out.hostDetail).toBe('approval_denied');
    expect(t.drive.mock.calls.filter((c) => !c[1].peek).map((c) => c[1].op)).toEqual(['tabs']);
  });

  it('takes an allowed history step only to the destination it checked', async () => {
    const t = history('https://a.test/');
    const out = await runChromeReActStep('s1', { op: 'back', timeoutMs: 5000 } as never, {
      transport: t,
      sitePolicy: askPolicy('allow').p,
      audit,
    });
    expect(out.hostExit).toBe(0);
    expect(t.drive.mock.calls[2][1]).toMatchObject({ op: 'back', expectUrl: 'https://a.test/' });
  });

  it('asks before reloading an ask site; a denial never reloads', async () => {
    const t = driving(tab('https://bank.test/'));
    const { p, checks } = askPolicy('deny');
    const out = await runChromeReActStep('s1', { op: 'reload', timeoutMs: 5000 } as never, {
      transport: t,
      sitePolicy: p,
      audit,
    });
    expect(checks[0]).toMatchObject({ action: 'devtools_navigate', url: 'https://bank.test/' });
    expect(out.hostDetail).toBe('approval_denied');
    expect(t.drive.mock.calls.map((c) => c[1].op)).toEqual(['tabs']);
  });

  it('asks before opening an ask site in a new tab', async () => {
    const t = driving(tab('https://github.com/'));
    const { p, checks } = askPolicy('deny');
    const out = await runChromeReActStep(
      's1',
      { op: 'new_tab', url: 'https://bank.test/' } as never,
      { transport: t, sitePolicy: p, audit },
    );
    expect(checks[0]).toMatchObject({ action: 'devtools_navigate', url: 'https://bank.test/' });
    expect(out.hostDetail).toBe('approval_denied');
    expect(t.drive).not.toHaveBeenCalled();
  });

  it('refuses to close a tab on a blocked site', async () => {
    const t = driving(tab('https://evil.test/'));
    const out = await runChromeReActStep('s1', { op: 'close_tab', tab: 7 } as never, {
      transport: t,
      sitePolicy: askPolicy('allow', 'evil.test').p,
      audit,
    });
    expect(out.hostDetail).toBe('blocked_domain');
    expect(t.drive.mock.calls.map((c) => c[1].op)).toEqual(['tabs']);
  });

  it('asks before closing a tab on an ask site; a denial keeps it open', async () => {
    const t = driving(tab('https://bank.test/'));
    const { p, checks } = askPolicy('deny');
    const out = await runChromeReActStep('s1', { op: 'close_tab', tab: 7 } as never, {
      transport: t,
      sitePolicy: p,
      audit,
    });
    expect(checks[0]).toMatchObject({ action: 'devtools_close_tab', url: 'https://bank.test/' });
    expect(out.hostDetail).toBe('approval_denied');
    expect(t.drive.mock.calls.map((c) => c[1].op)).toEqual(['tabs']);
  });

  it('closes an allowed tab pinned to the site it checked', async () => {
    const t = driving(tab('https://github.com/'));
    const out = await runChromeReActStep('s1', { op: 'close_tab' } as never, {
      transport: t,
      sitePolicy: askPolicy('allow').p,
      audit,
    });
    expect(out.hostExit).toBe(0);
    expect(t.drive.mock.calls[1][1]).toEqual({ op: 'close_tab', tab: 7 });
    expect(t.drive.mock.calls[1][2]).toEqual({ expectOrigin: 'https://github.com' });
  });

  it('stops when the human denies the ask approval', async () => {
    const t = driving(tab('https://bank.test/'));
    const out = await runChromeReActStep(
      's1',
      { op: 'click', target: 'Pay', button: 'left', clickCount: 1, modifiers: [] } as never,
      { transport: t, sitePolicy: askPolicy('deny').p, audit },
    );
    expect(out).toMatchObject({
      hostExit: 1,
      hostDetail: 'approval_denied',
      haltRemaining: 'denied',
    });
    expect(t.drive.mock.calls.map((c) => c[1].op)).toEqual(['tabs']);
  });

  it('withholds a page a click landed on when that site is blocked', async () => {
    const t = driving(tab('https://github.com/'), tab('https://evil.test/'));
    const out = await runChromeReActStep(
      's1',
      { op: 'click', target: 'a', button: 'left', clickCount: 1, modifiers: [] } as never,
      { transport: t, sitePolicy: askPolicy('allow', 'evil.test').p, audit },
    );
    expect(out.hostDetail).toBe('blocked_domain');
    expect(out.markdown).toContain('may not read');
  });

  it('passes a sign-in hand-off from the extension to the agent', async () => {
    const t = driving(tab('https://github.com/'), tab('https://github.com/login'), {
      handoff: 'sign_in',
      details: ['This tab is on a sign-in form. Ask the human to sign in in that tab themselves.'],
    });
    const out = await runChromeReActStep(
      's1',
      { op: 'navigate', url: 'https://github.com/login' } as never,
      {
        transport: t,
        sitePolicy: askPolicy('allow').p,
        audit,
      },
    );
    expect(out.hostExit).toBe(0);
    expect(out.markdown).toContain('sign-in form');
  });

  it('reports a busy tab as the extension answered it', async () => {
    const t = transport((a) =>
      a.op === 'tabs'
        ? { ok: true, tab: null, data: { op: 'tabs', tabs: [tab('https://github.com/')] } }
        : { ok: false, op: a.op, code: 'busy', error: 'The human is using this tab right now.' },
    );
    const out = await runChromeReActStep('s1', { op: 'scroll', direction: 'down' } as never, {
      transport: t,
      sitePolicy: askPolicy('allow').p,
      audit,
    });
    expect(out).toMatchObject({ hostExit: 1, hostDetail: 'busy' });
    expect(out.markdown).toContain('## Chrome: scroll failed');
  });

  it('asks the session gate before any drive op reaches the browser', async () => {
    const t = driving(tab('https://github.com/'));
    const gate = vi.fn(async () => ({
      allow: false as const,
      markdown: '## Chrome: denied',
      hostDetail: 'chrome_denied',
    }));
    const out = await runChromeReActStep(
      's1',
      { op: 'navigate', url: 'https://github.com/' } as never,
      { transport: t, sitePolicy: askPolicy('allow').p, sessionGate: gate, audit },
    );
    expect(gate).toHaveBeenCalledWith('s1', 'navigate');
    expect(out.hostDetail).toBe('chrome_denied');
    expect(t.drive).not.toHaveBeenCalled();
  });

  it('describes the drive ops in the prompt while connected', async () => {
    const section = await chromePromptSectionFor(driving(tab('https://github.com/')), 's1', true);
    for (const op of CHROME_DRIVE_OPS) expect(section).toContain(`\`${op}\``);
    expect(section).toMatch(/Never type a password/);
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

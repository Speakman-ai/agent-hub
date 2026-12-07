import {
  readsOnly,
  createChromeControl,
  PASSWORD_FIELD_REFUSAL,
  SIGN_IN_HANDOFF_TEXT,
} from '../src/control.js';
import { createExtensionHost } from '../src/extension-host.js';
import {
  ACTIVE_ELEMENT,
  CHECKED_STATE,
  FIELD_INFO,
  FOCUS_ELEMENT,
  FOCUS_FRAME,
  FOCUSED_NODE,
  FOCUSED_SECRET,
  FOREIGN_FRAME_FOCUS,
  POINT_NODE,
  POINT_FRAME,
  READ_FIELD,
  RESOLVE_TARGET,
  SCROLL_TO_EDGE,
  SECRET_FIELD,
  SELECT_OPTIONS,
  SIGN_IN_GATE,
} from '../../shared/utils/devtoolsPageScripts.js';
import { parseDevtoolsAction } from '../../shared/utils/devtoolsTool.js';
import type { DevtoolsResult } from '../../shared/utils/devtoolsTool.js';
import type { DebuggerTarget } from '../src/debugger-target.js';
import type { SessionTabs } from '../src/session-tabs.js';

type Listener = (...args: any[]) => void;

interface FakePage {
  url: string;
  /** What RESOLVE_TARGET reports for the target. */
  target: Record<string, unknown>;
  secretField?: boolean;
  gate?: 'sign_in' | 'captcha' | null;
  /**
   * Fields in Tab order, true for a password field. The focused one is
   * `focus` (-1: the op's target, `secretField`); Tab moves to the next.
   */
  fields?: boolean[];
  focus?: number;
  /** Keyboard focus sits in an embedded frame of another site (the input watch cannot hear it). */
  foreignFocus?: boolean;
  /** The focused field already holds a value (FOCUS_ELEMENT reports had). */
  had?: boolean;
  /**
   * The element focus or the pointer resolves to is an ordinary element
   * hosting a closed shadow root with an embedded frame or a password field,
   * which page script cannot see and DOM.describeNode can.
   */
  closedShadow?: 'frame' | 'password';
  /** The page has keyboard focus (for FOREIGN_FRAME_FOCUS). */
  pageFocused?: boolean;
  /** After this many typed characters the page itself moves focus to the next field. */
  moveFocusAfterChars?: number;
}

function fakeTarget(page: FakePage) {
  const listeners = new Map<string, Set<Listener>>();
  const on = (event: string, fn: Listener) => {
    const set = listeners.get(event) ?? new Set();
    set.add(fn);
    listeners.set(event, set);
  };
  const sent: Array<{ method: string; params: any }> = [];
  const scripts: Record<string, (params: any) => unknown> = {
    [RESOLVE_TARGET]: (p) =>
      p.arguments[2].value === 'element' ? { objectId: 'el-1' } : { value: page.target },
    [POINT_FRAME]: () => ({ value: { ok: true } }),
    [FOCUS_FRAME]: () => ({ value: { ok: true } }),
    [FOCUS_ELEMENT]: (p) => {
      if (p.objectId === 'el-1') page.focus = -1;
      return { value: { focused: true, had: !!page.had, atEnd: true } };
    },
    [ACTIVE_ELEMENT]: () => ({
      objectId: (page.focus ?? -1) < 0 ? 'el-1' : `field-${page.focus}`,
    }),
    [FIELD_INFO]: () => ({
      value: { editable: true, disabled: false, readonly: false, desc: 'input' },
    }),
    [READ_FIELD]: () => ({ value: { value: 'agent hub', chars: 9 } }),
    [CHECKED_STATE]: () => ({ value: { checked: null } }),
    [FOCUSED_SECRET]: () => {
      const f = page.focus ?? -1;
      return { value: { secret: f < 0 ? !!page.secretField : !!page.fields?.[f] } };
    },
    [FOREIGN_FRAME_FOCUS]: () => ({
      value: {
        busy: !!page.foreignFocus,
        frame: page.foreignFocus ? 'https://editor.test/' : null,
        focused: !!page.foreignFocus || !!page.pageFocused,
      },
    }),
    [FOCUSED_NODE]: () => ({ objectId: 'node-1' }),
    [POINT_NODE]: () => ({ objectId: 'node-1' }),
    [SECRET_FIELD]: (p) => {
      const m = /^field-(\d+)$/.exec(String(p.objectId));
      return { value: { secret: m ? !!page.fields?.[Number(m[1])] : !!page.secretField } };
    },
    [SIGN_IN_GATE]: () => ({ value: { kind: page.gate ?? null } }),
    [SELECT_OPTIONS]: () => ({ value: { ok: true, chosen: ['fr'] } }),
    [SCROLL_TO_EDGE]: () => ({ value: { y: 0, max: 100 } }),
  };
  let history = {
    currentIndex: 1,
    entries: [
      { id: 10, url: 'https://a.test/' },
      { id: 11, url: page.url },
    ],
  };
  let typed = 0;
  const sendCommand = vi.fn(async (method: string, params: any = {}) => {
    sent.push({ method, params });
    switch (method) {
      case 'Page.getFrameTree':
        return { frameTree: { frame: { id: 'main', securityOrigin: new URL(page.url).origin } } };
      case 'Page.createIsolatedWorld':
        return { executionContextId: 5 };
      case 'Runtime.callFunctionOn': {
        const fn = scripts[params.functionDeclaration];
        if (!fn)
          throw new Error(`unexpected script ${String(params.functionDeclaration).slice(0, 40)}`);
        const r = fn(params) as { value?: unknown; objectId?: string };
        return { result: r };
      }
      case 'DOM.describeNode': {
        const inner =
          page.closedShadow === 'frame'
            ? [{ nodeName: 'IFRAME', attributes: ['src', 'https://editor.test/'] }]
            : page.closedShadow === 'password'
              ? [{ nodeName: 'INPUT', attributes: ['type', 'password'] }]
              : [];
        return {
          node: {
            nodeName: 'DIV',
            attributes: [],
            ...(page.closedShadow
              ? {
                  shadowRoots: [
                    { nodeName: '#document-fragment', shadowRootType: 'closed', children: inner },
                  ],
                }
              : {}),
          },
        };
      }
      case 'Input.dispatchKeyEvent':
        if (params.key === 'Tab' && params.type !== 'keyUp') page.focus = (page.focus ?? -1) + 1;
        if (params.type === 'keyDown' && typeof params.text === 'string') {
          typed++;
          // The page's own handler moves focus, as an auto-advancing code input does.
          if (page.moveFocusAfterChars !== undefined && typed === page.moveFocusAfterChars) {
            page.focus = (page.focus ?? -1) + 1;
          }
        }
        return {};
      case 'Page.getLayoutMetrics':
        return { cssLayoutViewport: { clientWidth: 1000, clientHeight: 600 } };
      case 'Page.getNavigationHistory':
        return history;
      case 'Page.navigateToHistoryEntry':
        history = { ...history, currentIndex: history.currentIndex - 1 };
        page.url = 'https://a.test/';
        return {};
      case 'Page.navigate':
        page.url = params.url;
        return { frameId: 'main' };
      default:
        return {};
    }
  });
  const target = {
    debugger: {
      sendCommand,
      on(event: string, fn: Listener) {
        on(`dbg:${event}`, fn);
      },
    },
    getURL: () => page.url,
    on(event: string, fn: Listener) {
      on(event, fn);
      return target;
    },
  } as unknown as DebuggerTarget;
  return {
    target,
    sent,
    sendCommand,
    /** A protocol event from the tab. */
    event(method: string, params: object) {
      for (const fn of [...(listeners.get('dbg:message') ?? [])]) fn(null, method, params);
    },
    /** The main frame moved to another document. */
    navigateTo(url: string) {
      page.url = url;
      for (const fn of [...(listeners.get('did-navigate') ?? [])]) fn(null, url);
    },
  };
}

/** Let the watch's install commands (two awaited protocol calls) finish. */
const watchInstalled = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function fakeTabs(entries: Record<string, Record<number, DebuggerTarget>>) {
  const active = new Map<string, number>();
  const closed: number[] = [];
  /** Runs where the removal waits its turn in the tab queue (tests put input there). */
  let beforeClose: () => Promise<void> = async () => {};
  const tabs = {
    tabOf(sessionId: string, tabId: number) {
      const target = entries[sessionId]?.[tabId];
      return target ? { tabId, target, title: 'Page', loading: false } : null;
    },
    activeTabOf(sessionId: string) {
      if (active.has(sessionId)) return active.get(sessionId)!;
      const ids = Object.keys(entries[sessionId] ?? {}).map(Number);
      return ids.length ? ids[0] : null;
    },
    markActive(sessionId: string, tabId: number) {
      if (!entries[sessionId]?.[tabId]) return false;
      active.set(sessionId, tabId);
      return true;
    },
    async closeTab(sessionId: string, tabId: number, guard?: () => Promise<void>) {
      if (!entries[sessionId]?.[tabId]) return false;
      await beforeClose();
      await guard?.();
      delete entries[sessionId][tabId];
      active.delete(sessionId);
      closed.push(tabId);
      return true;
    },
    recorderOf: () => null,
  };
  return {
    tabs: tabs as unknown as SessionTabs,
    closed,
    onBeforeClose: (fn: () => Promise<void>) => (beforeClose = fn),
  };
}

function act(raw: Record<string, unknown>) {
  const r = parseDevtoolsAction(raw);
  if (!r.ok) throw new Error(r.detail);
  return r.action;
}

const BUTTON = {
  found: true,
  count: 1,
  desc: 'button "Search"',
  visible: true,
  enabled: true,
  stable: true,
  covered: null,
  editable: true,
  center: { x: 40, y: 20 },
  tag: 'button',
};

/** A clock the waits advance, so turn-taking runs without real time. */
function clock() {
  let t = 1_000_000;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += Math.max(ms, 1);
    },
    advance: (ms: number) => {
      t += ms;
    },
  };
}

function setup(page: Partial<FakePage> = {}) {
  const p: FakePage = { url: 'https://github.com/', target: BUTTON, ...page };
  const tab = fakeTarget(p);
  const other = fakeTarget({ url: 'https://mail.test/', target: BUTTON });
  const { tabs, closed } = fakeTabs({ s1: { 7: tab.target }, s2: { 9: other.target } });
  const c = clock();
  const control = createChromeControl({ tabs, now: c.now, sleep: c.sleep });
  control.watch(7, tab.target);
  return { page: p, tab, other, control, clock: c, closed };
}

const run = (
  control: ReturnType<typeof createChromeControl>,
  raw: Record<string, unknown>,
  expectOrigin?: string | null,
) =>
  control.run({
    sessionId: 's1',
    action: act(raw),
    ...(expectOrigin !== undefined ? { expectOrigin } : {}),
  });

describe('chrome drive ops', () => {
  it('clicks with protocol mouse events at the target center', async () => {
    const { control, tab } = setup();
    const r = await run(control, { op: 'click', target: 'Search' }, 'https://github.com');
    expect(r).toMatchObject({ ok: true, tab: { id: 7 }, data: { op: 'click' } });
    if (r.ok) expect((r.data as { summary: string }).summary).toBe('Clicked button "Search".');
    const mouse = tab.sent
      .filter((c) => c.method === 'Input.dispatchMouseEvent')
      .map((c) => c.params.type);
    expect(mouse).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
  });

  it('types key by key and reads the field back', async () => {
    const { control, tab } = setup({ target: { ...BUTTON, desc: 'input "q"', tag: 'input' } });
    const r = await run(
      control,
      { op: 'type', target: 'input[name=q]', text: 'hi', submit: true },
      'https://github.com',
    );
    expect(r.ok).toBe(true);
    const keys = tab.sent
      .filter((c) => c.method === 'Input.dispatchKeyEvent')
      .map((c) => c.params.key);
    expect(keys).toEqual(['h', 'h', 'i', 'i', 'Enter', 'Enter']);
  });

  it('never types into a password field: hands the sign-in to the person', async () => {
    const { control, tab } = setup({ secretField: true, target: { ...BUTTON, tag: 'input' } });
    const r = await run(
      control,
      { op: 'type', target: '#password', text: 'guess' },
      'https://github.com',
    );
    expect(r).toMatchObject({ ok: false, code: 'refused', error: PASSWORD_FIELD_REFUSAL });
    expect(tab.sent.some((c) => c.method.startsWith('Input.'))).toBe(false);
  });

  it('says so when an op leaves the tab on a sign-in form', async () => {
    const { control } = setup({ gate: 'sign_in' });
    const r = await run(control, { op: 'navigate', url: 'https://github.com/login' });
    expect(r).toMatchObject({ ok: true, data: { handoff: 'sign_in' } });
    if (r.ok) expect((r.data as { details?: string[] }).details).toContain(SIGN_IN_HANDOFF_TEXT);
  });

  it('refuses when the tab moved off the checked site', async () => {
    const { control, tab } = setup({ url: 'https://evil.test/' });
    const r = await run(control, { op: 'click', target: 'Search' }, 'https://github.com');
    expect(r).toMatchObject({ ok: false, code: 'tab_changed' });
    expect(tab.sent.some((c) => c.method.startsWith('Input.'))).toBe(false);
  });

  it('goes back through the history and refuses non-web navigations', async () => {
    const { control, page } = setup();
    const back = await run(control, { op: 'back' });
    expect(back.ok).toBe(true);
    expect(page.url).toBe('https://a.test/');
    const r = await control.run({
      sessionId: 's1',
      action: { op: 'navigate', url: 'file:///etc/passwd' },
    });
    expect(r).toMatchObject({ ok: false, code: 'refused' });
  });

  it('acts only on the session’s own tabs', async () => {
    const { control, other } = setup();
    const r = await run(control, { op: 'click', target: 'Search', tab: 9 });
    expect(r).toMatchObject({ ok: false, code: 'no_tab' });
    expect(other.sendCommand).not.toHaveBeenCalled();
    const none = await control.run({
      sessionId: 's3',
      action: act({ op: 'scroll', direction: 'down' }),
    });
    expect(none).toMatchObject({ ok: false, code: 'no_tab' });
  });

  it('switches the working tab and closes tabs of the session only', async () => {
    const { control, closed } = setup();
    expect(
      await control.run({ sessionId: 's1', action: { op: 'switch_tab', tab: 9 } }),
    ).toMatchObject({
      ok: false,
      code: 'no_tab',
    });
    const r = await control.run({ sessionId: 's1', action: { op: 'close_tab', tab: 7 } });
    expect(r).toMatchObject({ ok: true, data: { op: 'close_tab' } });
    expect(closed).toEqual([7]);
  });

  it('answers ops it does not run', async () => {
    const { control } = setup();
    const r = await control.run({ sessionId: 's1', action: { op: 'evaluate', expression: '1' } });
    expect(r).toMatchObject({ ok: false, code: 'unknown_request' });
  });
});

describe('password and one-time-code fields', () => {
  const typedText = (sent: Array<{ method: string; params: any }>) =>
    sent.filter(
      (c) =>
        c.method === 'Input.insertText' ||
        (c.method === 'Input.dispatchKeyEvent' && typeof c.params.text === 'string'),
    );

  it('refuses printable keys pressed into a targeted password field', async () => {
    const { control, tab } = setup({ secretField: true, target: { ...BUTTON, tag: 'input' } });
    const r = await run(
      control,
      { op: 'press', target: '#password', keys: ['h', 'u', 'n', 't', 'e', 'r', '2'] },
      'https://github.com',
    );
    expect(r).toMatchObject({ ok: false, code: 'refused', error: PASSWORD_FIELD_REFUSAL });
    expect(typedText(tab.sent)).toEqual([]);
  });

  it('refuses printable keys into an already focused password field', async () => {
    const { control, tab } = setup({ fields: [true], focus: 0 });
    const r = await run(control, { op: 'press', keys: ['a'] }, 'https://github.com');
    expect(r).toMatchObject({ ok: false, code: 'refused' });
    expect(typedText(tab.sent)).toEqual([]);
  });

  it('lets Tab move focus but refuses the keys once it lands on a password field', async () => {
    const { control, tab } = setup({ fields: [false, true], focus: 0 });
    const r = await run(control, { op: 'press', keys: ['a', 'Tab', 'b'] }, 'https://github.com');
    expect(r).toMatchObject({ ok: false, code: 'refused' });
    expect(typedText(tab.sent).map((c) => c.params.text)).toEqual(['a']);
  });

  it('refuses untargeted typing into the focused password field', async () => {
    const { control, tab } = setup({ fields: [true], focus: 0 });
    const r = await run(control, { op: 'type', text: 'secret' }, 'https://github.com');
    expect(r).toMatchObject({ ok: false, code: 'refused' });
    expect(typedText(tab.sent)).toEqual([]);
  });

  it('sends no key at all into a password field, Backspace and Enter included', async () => {
    const { control, tab } = setup({ fields: [true], focus: 0 });
    for (const key of ['Backspace', 'Enter', 'Delete', 'Control+V']) {
      const r = await run(control, { op: 'press', keys: [key] }, 'https://github.com');
      expect(r).toMatchObject({ ok: false, code: 'refused' });
    }
    expect(tab.sent.some((c) => c.method.startsWith('Input.dispatchKey'))).toBe(false);
  });

  it('does not clear a populated password field before refusing it', async () => {
    const { control, tab } = setup({
      secretField: true,
      had: true,
      target: { ...BUTTON, desc: 'input "password"', tag: 'input' },
    });
    const r = await run(
      control,
      { op: 'type', target: '#password', text: 'new' },
      'https://github.com',
    );
    expect(r).toMatchObject({ ok: false, code: 'refused', error: PASSWORD_FIELD_REFUSAL });
    // Not even the Backspace that would replace the stored value.
    expect(tab.sent.some((c) => c.method.startsWith('Input.dispatchKey'))).toBe(false);
    expect(tab.sent.some((c) => c.method === 'Input.insertText')).toBe(false);
  });

  it('presses keys normally in a plain field', async () => {
    const { control } = setup({ fields: [false], focus: 0 });
    const r = await run(control, { op: 'press', keys: ['Enter'] }, 'https://github.com');
    expect(r.ok).toBe(true);
  });

  it('refuses keys when the focused field cannot be seen', async () => {
    const { control, tab } = setup({ fields: [false], focus: 0 });
    const base = tab.sendCommand.getMockImplementation()!;
    tab.sendCommand.mockImplementation((async (method: string, params: any) => {
      if (method === 'Runtime.callFunctionOn' && params.functionDeclaration === FOCUSED_SECRET) {
        return { result: { value: { secret: null } } };
      }
      return base(method, params);
    }) as never);
    const r = await run(control, { op: 'press', keys: ['a'] }, 'https://github.com');
    expect(r).toMatchObject({ ok: false, code: 'refused' });
    if (!r.ok) expect(r.error).toContain('could not tell');
  });
});

describe('turn-taking with the person', () => {
  it('waits out a burst of the person’s input, then acts', async () => {
    const { control, tab, clock } = setup();
    tab.event('Runtime.bindingCalled', { name: '__agentHubHumanInput', payload: 'keydown' });
    clock.advance(500);
    const r = await run(control, { op: 'scroll', direction: 'down' }, 'https://github.com');
    expect(r.ok).toBe(true);
  });

  it('refuses as busy while the person keeps typing', async () => {
    const { control, tab, clock } = setup();
    // The person types throughout: every wait sees fresh input.
    const sleep = clock.sleep;
    const typing = vi.fn(async (ms: number) => {
      await sleep(ms);
      tab.event('Runtime.bindingCalled', { name: '__agentHubHumanInput', payload: 'keydown' });
    });
    const control2 = createChromeControl({
      tabs: fakeTabs({ s1: { 7: tab.target } }).tabs,
      now: clock.now,
      sleep: typing,
    });
    control2.watch(7, tab.target);
    tab.event('Runtime.bindingCalled', { name: '__agentHubHumanInput', payload: 'keydown' });
    const r: DevtoolsResult = await control2.run({
      sessionId: 's1',
      action: act({ op: 'click', target: 'Search' }),
    });
    expect(r).toMatchObject({ ok: false, code: 'busy' });
    if (!r.ok) expect(r.error).toContain('in their Chrome');
    expect(tab.sent.some((c) => c.method.startsWith('Input.'))).toBe(false);
    void control;
  });

  it('does not close a tab while the person keeps using it', async () => {
    const { tab, clock, closed } = setup();
    const typing = vi.fn(async (ms: number) => {
      await clock.sleep(ms);
      tab.event('Runtime.bindingCalled', { name: '__agentHubHumanInput', payload: 'keydown' });
    });
    const fake = fakeTabs({ s1: { 7: tab.target } });
    const c = createChromeControl({ tabs: fake.tabs, now: clock.now, sleep: typing });
    c.watch(7, tab.target);
    tab.event('Runtime.bindingCalled', { name: '__agentHubHumanInput', payload: 'keydown' });
    const r = await c.run({ sessionId: 's1', action: { op: 'close_tab', tab: 7 } });
    expect(r).toMatchObject({ ok: false, code: 'busy' });
    expect(fake.closed).toEqual([]);
    expect(closed).toEqual([]);
  });

  it('does not count the agent’s own dispatched input as the person’s', async () => {
    const { control, tab } = setup();
    const base = tab.sendCommand.getMockImplementation()!;
    tab.sendCommand.mockImplementation((async (method: string, params: any) => {
      // Chrome reports the agent's own trusted click to the watch.
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
        tab.event('Runtime.bindingCalled', {
          name: '__agentHubHumanInput',
          payload: 'pointerdown',
        });
      }
      return base(method, params);
    }) as never);
    expect((await run(control, { op: 'click', target: 'Search' }, 'https://github.com')).ok).toBe(
      true,
    );
    // Right after: nothing waits, the input was the agent's.
    expect((await run(control, { op: 'click', target: 'Search' }, 'https://github.com')).ok).toBe(
      true,
    );
  });

  /** A control whose every wait sees the person typing again. */
  function typingThroughout() {
    const p: FakePage = { url: 'https://github.com/', target: BUTTON };
    const tab = fakeTarget(p);
    const fake = fakeTabs({ s1: { 7: tab.target } });
    const c = clock();
    let typing = false;
    const control = createChromeControl({
      tabs: fake.tabs,
      now: c.now,
      sleep: async (ms: number) => {
        await c.sleep(ms);
        if (typing) {
          tab.event('Runtime.bindingCalled', { name: '__agentHubHumanInput', payload: 'keydown' });
        }
      },
    });
    control.watch(7, tab.target);
    return { tab, control, closed: fake.closed, startTyping: () => (typing = true), page: p };
  }

  it('refuses a queued close_tab after the person typed during a long wait', async () => {
    const { control, closed, startTyping } = typingThroughout();
    await watchInstalled();
    const waiting = control.run({
      sessionId: 's1',
      action: act({ op: 'wait', ms: 3000 }),
      expectOrigin: 'https://github.com',
    });
    startTyping();
    const closing = control.run({ sessionId: 's1', action: { op: 'close_tab', tab: 7 } });
    expect((await waiting).ok).toBe(true);
    expect(await closing).toMatchObject({ ok: false, code: 'busy' });
    expect(closed).toEqual([]);
  });

  it('stops before clicking when the person starts typing while the op waits for its target', async () => {
    const { control, tab, startTyping, page } = typingThroughout();
    // The target appears only after a few polls; the person starts typing meanwhile.
    let polls = 0;
    page.target = new Proxy(
      { ...BUTTON },
      {
        get: (t, k) => {
          if (k === 'visible') {
            polls++;
            if (polls === 2) startTyping();
            return polls > 3;
          }
          return (t as any)[k];
        },
      },
    );
    const r = await run(control, { op: 'click', target: 'Search' }, 'https://github.com');
    expect(r).toMatchObject({ ok: false, code: 'busy' });
    expect(tab.sent.some((c) => c.method === 'Input.dispatchMouseEvent')).toBe(false);
  });

  /** Page scripts and input the op sent, by name. */
  const acted = (sent: Array<{ method: string; params: any }>) =>
    sent.filter(
      (c) =>
        c.method.startsWith('Input.') ||
        (c.method === 'Runtime.callFunctionOn' &&
          [SELECT_OPTIONS, FOCUS_ELEMENT, SCROLL_TO_EDGE].includes(c.params.functionDeclaration)),
    );

  /** A target that becomes ready only after a few polls; the person starts typing at the second. */
  function pendingTarget(start: () => void, base: Record<string, unknown>, gate: string) {
    let polls = 0;
    return new Proxy(
      { ...base },
      {
        get: (t, k) => {
          if (k === gate) {
            polls++;
            if (polls === 2) start();
            return polls > 3;
          }
          return (t as any)[k];
        },
      },
    );
  }

  it('does not choose an option when the person starts typing while the select is pending', async () => {
    const { control, tab, startTyping, page } = typingThroughout();
    page.target = pendingTarget(startTyping, { ...BUTTON, tag: 'select' }, 'enabled');
    const r = await run(
      control,
      { op: 'select', target: '#country', value: 'fr' },
      'https://github.com',
    );
    expect(r).toMatchObject({ ok: false, code: 'busy' });
    expect(acted(tab.sent)).toEqual([]);
  });

  it('does not move focus into a field while the person types elsewhere', async () => {
    const { control, tab, startTyping, page } = typingThroughout();
    page.target = pendingTarget(startTyping, { ...BUTTON, tag: 'input' }, 'visible');
    const r = await run(control, { op: 'type', target: '#q', text: 'hi' }, 'https://github.com');
    expect(r).toMatchObject({ ok: false, code: 'busy' });
    expect(acted(tab.sent)).toEqual([]);
  });

  it('does not scroll the page under the person', async () => {
    const { control, tab, startTyping } = typingThroughout();
    startTyping();
    tab.event('Runtime.bindingCalled', { name: '__agentHubHumanInput', payload: 'keydown' });
    const r = await control.run({
      sessionId: 's1',
      action: act({ op: 'scroll', direction: 'top' }),
      expectOrigin: 'https://github.com',
    });
    expect(r).toMatchObject({ ok: false, code: 'busy' });
    expect(acted(tab.sent)).toEqual([]);
  });

  it('stops when the person’s focus moves into another site’s frame after the op was admitted', async () => {
    const { control, tab, page } = setup();
    // Admitted while the page is free; the person clicks into an embedded
    // editor of another site while the op still waits for its target.
    page.target = pendingTarget(() => (page.foreignFocus = true), { ...BUTTON }, 'visible');
    const r = await run(control, { op: 'click', target: 'Search' }, 'https://github.com');
    expect(r).toMatchObject({ ok: false, code: 'busy' });
    if (!r.ok) expect(r.error).toContain('embedded frame');
    expect(acted(tab.sent)).toEqual([]);
  });

  it('stops a select the same way', async () => {
    const { control, tab, page } = setup();
    page.target = pendingTarget(
      () => (page.foreignFocus = true),
      { ...BUTTON, tag: 'select' },
      'enabled',
    );
    const r = await run(control, { op: 'select', target: '#c', value: 'fr' }, 'https://github.com');
    expect(r).toMatchObject({ ok: false, code: 'busy' });
    expect(acted(tab.sent)).toEqual([]);
  });

  it('treats only known reads as reads', () => {
    const call = (fn: string, args: unknown[] = []) => ({
      functionDeclaration: fn,
      arguments: args.map((value) => ({ value })),
    });
    expect(readsOnly('Page.getFrameTree', {})).toBe(true);
    expect(readsOnly('Runtime.callFunctionOn', call(READ_FIELD))).toBe(true);
    expect(readsOnly('Runtime.callFunctionOn', call(RESOLVE_TARGET, ['a', 0, 'info', false]))).toBe(
      true,
    );
    // Finding a target with scrolling, focusing, selecting, scrolling and anything unknown act.
    expect(readsOnly('Runtime.callFunctionOn', call(RESOLVE_TARGET, ['a', 0, 'info', true]))).toBe(
      false,
    );
    for (const fn of [SELECT_OPTIONS, FOCUS_ELEMENT, SCROLL_TO_EDGE, 'function () {}']) {
      expect(readsOnly('Runtime.callFunctionOn', call(fn))).toBe(false);
    }
    expect(readsOnly('Runtime.evaluate', {})).toBe(false);
    expect(readsOnly('Page.navigate', {})).toBe(false);
  });

  it('installs the input watch in its own isolated world', () => {
    const { tab } = setup();
    expect(tab.sent).toContainEqual({
      method: 'Runtime.addBinding',
      params: { name: '__agentHubHumanInput', executionContextName: 'agenthub-turn' },
    });
  });
});

describe('dialogs', () => {
  it('stops at a confirm the op opened and answers it with the dialog op', async () => {
    const { control, tab } = setup();
    await watchInstalled();
    const base = tab.sendCommand.getMockImplementation()!;
    tab.sendCommand.mockImplementation((async (method: string, params: any) => {
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
        tab.event('Page.javascriptDialogOpening', {
          type: 'confirm',
          message: 'Delete?',
          url: 'https://github.com/',
        });
        return new Promise(() => {});
      }
      return base(method, params);
    }) as never);
    const r = await run(control, { op: 'click', target: 'Delete' }, 'https://github.com');
    expect(r).toMatchObject({
      ok: true,
      data: { dialog: { type: 'confirm', message: 'Delete?' } },
    });
    const answered = await run(control, { op: 'dialog', accept: false }, 'https://github.com');
    expect(answered).toMatchObject({ ok: true, data: { op: 'dialog' } });
    expect(tab.sendCommand).toHaveBeenCalledWith('Page.handleJavaScriptDialog', { accept: false });
  });
});

describe('an op stopped at a dialog', () => {
  it('sends nothing more once the dialog is answered and its held key goes through', async () => {
    const { control, tab, page } = setup({
      target: { ...BUTTON, desc: 'input "q"', tag: 'input' },
    });
    let release: (() => void) | null = null;
    const base = tab.sendCommand.getMockImplementation()!;
    tab.sendCommand.mockImplementation((async (method: string, params: any) => {
      // The second key opens a confirm; the page holds the key until it is answered.
      if (method === 'Input.dispatchKeyEvent' && params.key === 'b' && params.type === 'keyDown') {
        tab.sent.push({ method, params });
        tab.event('Page.javascriptDialogOpening', {
          type: 'confirm',
          message: 'Leave?',
          url: page.url,
        });
        return new Promise((resolve) => {
          release = () => resolve({});
        });
      }
      if (method === 'Page.handleJavaScriptDialog') {
        tab.sent.push({ method, params });
        release?.();
        return {};
      }
      return base(method, params);
    }) as never);
    const r = await run(control, { op: 'type', target: 'q', text: 'abcdef' }, 'https://github.com');
    expect(r).toMatchObject({ ok: true, data: { dialog: { type: 'confirm' } } });
    const answered = await run(control, { op: 'dialog', accept: false }, 'https://github.com');
    expect(answered.ok).toBe(true);
    // Let the old body run on after its held key resolved.
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const keys = tab.sent
      .filter((c) => c.method === 'Input.dispatchKeyEvent' && c.params.type === 'keyDown')
      .map((c) => c.params.key);
    expect(keys).toEqual(['a', 'b']);
  });
});

describe('one gate for every command and every piece of text', () => {
  const typedText = (sent: Array<{ method: string; params: any }>) =>
    sent
      .filter(
        (c) =>
          c.method === 'Input.insertText' ||
          (c.method === 'Input.dispatchKeyEvent' && typeof c.params.text === 'string'),
      )
      .map((c) => c.params.text);

  it('stops typing when the page itself moves focus to a password field mid-text', async () => {
    const { control, tab } = setup({ fields: [false, true], focus: 0, moveFocusAfterChars: 1 });
    const r = await run(control, { op: 'type', text: 'abc' }, 'https://github.com');
    expect(r).toMatchObject({ ok: false, code: 'refused', error: PASSWORD_FIELD_REFUSAL });
    expect(typedText(tab.sent)).toEqual(['a']);
  });

  it('checks the focused field before the very first character, after focus and clear', async () => {
    const { control, tab } = setup({
      secretField: true,
      target: { ...BUTTON, desc: 'input "otp"', tag: 'input' },
    });
    const r = await run(
      control,
      { op: 'type', target: '#otp', text: '123456' },
      'https://github.com',
    );
    expect(r).toMatchObject({ ok: false, code: 'refused' });
    expect(typedText(tab.sent)).toEqual([]);
  });

  it('frees the tab when a command never answers, and the late answer sends nothing more', async () => {
    const p: FakePage = { url: 'https://github.com/', target: BUTTON };
    const tab = fakeTarget(p);
    const { tabs } = fakeTabs({ s1: { 7: tab.target } });
    const control = createChromeControl({ tabs, opBudgetMs: 200 });
    control.watch(7, tab.target);
    await watchInstalled();
    const base = tab.sendCommand.getMockImplementation()!;
    let release: (() => void) | null = null;
    tab.sendCommand.mockImplementation((async (method: string, params: any) => {
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed' && !release) {
        tab.sent.push({ method, params });
        // A click handler that never returns.
        return new Promise((resolve) => {
          release = () => resolve({});
        });
      }
      return base(method, params);
    }) as never);
    const started = Date.now();
    const r = await run(control, { op: 'click', target: 'Search' }, 'https://github.com');
    expect(r).toMatchObject({ ok: false, code: 'timeout' });
    expect(Date.now() - started).toBeLessThan(2000);
    // The queue is free: the next op runs.
    const next = await run(control, { op: 'scroll', direction: 'down' }, 'https://github.com');
    expect(next.ok).toBe(true);
    const before = tab.sent.filter((c) => c.method === 'Input.dispatchMouseEvent').length;
    release!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(tab.sent.filter((c) => c.method === 'Input.dispatchMouseEvent').length).toBe(before);
  });
});

describe('focus in an embedded frame of another site', () => {
  it('refuses as busy, since the person may be typing where the watch cannot hear', async () => {
    const { control, tab } = setup({ foreignFocus: true });
    const r = await run(control, { op: 'click', target: 'Search' }, 'https://github.com');
    expect(r).toMatchObject({ ok: false, code: 'busy' });
    if (!r.ok) expect(r.error).toContain('embedded frame');
    expect(tab.sent.some((c) => c.method.startsWith('Input.'))).toBe(false);
  });

  it('does not close the tab either', async () => {
    const { control, closed } = setup({ foreignFocus: true });
    const r = await control.run({ sessionId: 's1', action: { op: 'close_tab', tab: 7 } });
    expect(r).toMatchObject({ ok: false, code: 'busy' });
    expect(closed).toEqual([]);
  });
});

describe('closed shadow roots on ordinary elements', () => {
  it('refuses keys when focus is in a closed root holding a password field', async () => {
    const { control, tab } = setup({ fields: [false], focus: 0, closedShadow: 'password' });
    const r = await run(control, { op: 'press', keys: ['a'] }, 'https://github.com');
    expect(r).toMatchObject({ ok: false, code: 'refused', error: PASSWORD_FIELD_REFUSAL });
    expect(tab.sent.some((c) => c.method.startsWith('Input.dispatchKey'))).toBe(false);
  });

  it('refuses a click that would land in a frame inside a closed root', async () => {
    const { control, tab } = setup({ closedShadow: 'frame' });
    const r = await run(control, { op: 'click', target: 'Search' }, 'https://github.com');
    expect(r).toMatchObject({ ok: false, code: 'refused' });
    if (!r.ok) expect(r.error).toContain('closed web component');
    expect(tab.sent.some((c) => c.method === 'Input.dispatchMouseEvent')).toBe(false);
  });

  it('waits, then refuses, while the person’s focus is in a frame inside a closed root', async () => {
    const { control, closed } = setup({ closedShadow: 'frame', pageFocused: true });
    const r = await control.run({ sessionId: 's1', action: { op: 'close_tab', tab: 7 } });
    expect(r).toMatchObject({ ok: false, code: 'busy' });
    expect(closed).toEqual([]);
  });
});

describe('history steps the Hub authorizes first', () => {
  it('peeks at the destination without loading it', async () => {
    const { control, tab, page } = setup();
    const r = await control.run({
      sessionId: 's1',
      action: { op: 'back', peek: true, timeoutMs: 5000 },
    });
    expect(r).toMatchObject({ ok: true, data: { op: 'back', page: { url: 'https://a.test/' } } });
    expect(page.url).toBe('https://github.com/');
    expect(tab.sent.some((c) => c.method === 'Page.navigateToHistoryEntry')).toBe(false);
  });

  it('refuses the step when it no longer goes where the Hub checked', async () => {
    const { control, tab } = setup();
    const r = await control.run({
      sessionId: 's1',
      action: { op: 'back', expectUrl: 'https://elsewhere.test/', timeoutMs: 5000 },
    });
    expect(r).toMatchObject({ ok: false, code: 'tab_changed' });
    expect(tab.sent.some((c) => c.method === 'Page.navigateToHistoryEntry')).toBe(false);
  });
});

describe('telling the agent’s own input from the person’s', () => {
  const report = (type: string, key = '') => ({
    name: '__agentHubHumanInput',
    payload: JSON.stringify({ type, key }),
  });

  /** A page whose watch reports every key the agent sends, as Chrome does. */
  function echoing(extra?: (params: any) => void) {
    const env = setup({ target: { ...BUTTON, desc: 'input "q"', tag: 'input' } });
    const base = env.tab.sendCommand.getMockImplementation()!;
    env.tab.sendCommand.mockImplementation((async (method: string, params: any) => {
      const r = await base(method, params);
      if (method === 'Input.dispatchKeyEvent' && params.type === 'keyDown') {
        env.tab.event('Runtime.bindingCalled', report('keydown', params.key));
        extra?.(params);
      }
      return r;
    }) as never);
    return env;
  }

  it('takes the agent’s own keys as its own, however fast they come', async () => {
    const { control } = echoing();
    const r = await run(
      control,
      { op: 'type', target: '#q', text: 'abcdef' },
      'https://github.com',
    );
    expect(r.ok).toBe(true);
    // Nothing was taken as the person's: the next op does not wait.
    const next = await run(control, { op: 'scroll', direction: 'down' }, 'https://github.com');
    expect(next.ok).toBe(true);
  });

  it('stops at the person’s click between two of the agent’s keystrokes', async () => {
    const env = echoing((params) => {
      if (params.key === 'b') env.tab.event('Runtime.bindingCalled', report('pointerdown'));
    });
    const r = await run(
      env.control,
      { op: 'type', target: '#q', text: 'abcd' },
      'https://github.com',
    );
    expect(r).toMatchObject({ ok: false, code: 'busy' });
    const downs = env.tab.sent
      .filter((c) => c.method === 'Input.dispatchKeyEvent' && c.params.type === 'keyDown')
      .map((c) => c.params.key);
    expect(downs).toEqual(['a', 'b']);
  });

  it('stops at the person’s own key between the agent’s, even the same kind of event', async () => {
    const env = echoing((params) => {
      if (params.key === 'a') env.tab.event('Runtime.bindingCalled', report('keydown', 'x'));
    });
    const r = await run(
      env.control,
      { op: 'type', target: '#q', text: 'abc' },
      'https://github.com',
    );
    expect(r).toMatchObject({ ok: false, code: 'busy' });
  });
});

describe('the page changing while the busy check reads it', () => {
  function movesDuringCheck() {
    const env = setup();
    const base = env.tab.sendCommand.getMockImplementation()!;
    let armed = false;
    env.tab.sendCommand.mockImplementation((async (method: string, params: any) => {
      if (
        armed &&
        method === 'Runtime.callFunctionOn' &&
        params.functionDeclaration === FOREIGN_FRAME_FOCUS
      ) {
        armed = false;
        env.tab.navigateTo('https://evil.test/');
      }
      return base(method, params);
    }) as never);
    return { ...env, arm: () => (armed = true) };
  }

  it('sends no input to the page the tab moved to', async () => {
    const env = movesDuringCheck();
    // The target is found on the checked site; the tab moves while the
    // first click event waits for the busy check.
    const base = env.tab.sendCommand.getMockImplementation()!;
    env.tab.sendCommand.mockImplementation((async (method: string, params: any) => {
      if (method === 'Runtime.callFunctionOn' && params.functionDeclaration === POINT_NODE) {
        env.arm();
      }
      return base(method, params);
    }) as never);
    const r = await run(env.control, { op: 'click', target: 'Search' }, 'https://github.com');
    expect(r).toMatchObject({ ok: false, code: 'tab_changed' });
    // The pointer moved over the target on the checked page; nothing reached the new one.
    const mouse = env.tab.sent.filter((c) => c.method === 'Input.dispatchMouseEvent');
    expect(mouse.map((c) => c.params.type)).toEqual(['mouseMoved']);
    expect(env.page.url).toBe('https://evil.test/');
  });

  it('does not reload the page the tab moved to', async () => {
    const env = movesDuringCheck();
    env.arm();
    const r = await env.control.run({
      sessionId: 's1',
      action: act({ op: 'reload' }),
      expectOrigin: 'https://github.com',
    });
    expect(r).toMatchObject({ ok: false, code: 'tab_changed' });
    expect(env.tab.sent.some((c) => c.method === 'Page.reload')).toBe(false);
  });
});

describe('no input watch, no acting', () => {
  function withWatch(install: 'pending' | 'failing') {
    const p: FakePage = { url: 'https://github.com/', target: BUTTON };
    const tab = fakeTarget(p);
    const base = tab.sendCommand.getMockImplementation()!;
    tab.sendCommand.mockImplementation((async (method: string, params: any) => {
      if (method === 'Runtime.addBinding') {
        tab.sent.push({ method, params });
        if (install === 'pending') return new Promise(() => {});
        throw new Error('Cannot add binding');
      }
      return base(method, params);
    }) as never);
    const fake = fakeTabs({ s1: { 7: tab.target } });
    const c = clock();
    const control = createChromeControl({ tabs: fake.tabs, now: c.now, sleep: c.sleep });
    control.watch(7, tab.target);
    return { tab, control, closed: fake.closed };
  }

  it('refuses to act while the watch is still being installed', async () => {
    const { control, tab } = withWatch('pending');
    const r = await run(control, { op: 'click', target: 'Search' }, 'https://github.com');
    expect(r).toMatchObject({ ok: false, code: 'busy' });
    if (!r.ok) expect(r.error).toContain('input watch');
    expect(tab.sent.some((c) => c.method.startsWith('Input.'))).toBe(false);
  });

  it('refuses to act, or close the tab, when the watch cannot be installed, and tries again', async () => {
    const { control, tab, closed } = withWatch('failing');
    await watchInstalled();
    const r = await run(control, { op: 'type', target: '#q', text: 'hi' }, 'https://github.com');
    expect(r).toMatchObject({ ok: false, code: 'busy' });
    const c = await control.run({ sessionId: 's1', action: { op: 'close_tab', tab: 7 } });
    expect(c).toMatchObject({ ok: false, code: 'busy' });
    expect(closed).toEqual([]);
    expect(tab.sent.some((x) => x.method.startsWith('Input.'))).toBe(false);
    expect(tab.sent.filter((x) => x.method === 'Runtime.addBinding').length).toBeGreaterThan(1);
  });
});

describe('closing a tab, and checks that cannot answer', () => {
  function env(opts: { probe?: (params: any) => unknown } = {}) {
    const p: FakePage = { url: 'https://github.com/', target: BUTTON };
    const tab = fakeTarget(p);
    const base = tab.sendCommand.getMockImplementation()!;
    tab.sendCommand.mockImplementation((async (method: string, params: any) => {
      if (
        opts.probe &&
        method === 'Runtime.callFunctionOn' &&
        params.functionDeclaration === FOREIGN_FRAME_FOCUS
      ) {
        return opts.probe(params);
      }
      return base(method, params);
    }) as never);
    const fake = fakeTabs({ s1: { 7: tab.target } });
    const c = clock();
    const control = createChromeControl({ tabs: fake.tabs, now: c.now, sleep: c.sleep });
    control.watch(7, tab.target);
    return { tab, page: p, control, fake };
  }
  const humanKey = {
    name: '__agentHubHumanInput',
    payload: JSON.stringify({ type: 'keydown', key: 'q' }),
  };

  it('a frame check that fails cannot let the agent close or navigate', async () => {
    const e = env({
      probe: () => {
        throw new Error('Execution context was destroyed');
      },
    });
    await watchInstalled();
    const c = await e.control.run({ sessionId: 's1', action: { op: 'close_tab', tab: 7 } });
    expect(c).toMatchObject({ ok: false, code: 'busy' });
    const n = await e.control.run({
      sessionId: 's1',
      action: act({ op: 'navigate', url: 'https://github.com/x' }),
    });
    expect(n).toMatchObject({ ok: false, code: 'busy' });
    expect(e.fake.closed).toEqual([]);
    expect(e.tab.sent.some((x) => x.method === 'Page.navigate')).toBe(false);
  });

  it('a frame check with no answer counts as busy too', async () => {
    const e = env({ probe: () => ({ result: {} }) });
    await watchInstalled();
    const c = await e.control.run({ sessionId: 's1', action: { op: 'close_tab', tab: 7 } });
    expect(c).toMatchObject({ ok: false, code: 'busy' });
    expect(e.fake.closed).toEqual([]);
  });

  it('keeps the tab when the person types while the closing check reads the page', async () => {
    let calls = 0;
    const e = env({
      probe: () => {
        // The second check is the one at the removal; the person types during it.
        if (++calls === 2) e.tab.event('Runtime.bindingCalled', humanKey);
        return { result: { value: { busy: false, focused: false } } };
      },
    });
    await watchInstalled();
    const c = await e.control.run({ sessionId: 's1', action: { op: 'close_tab', tab: 7 } });
    expect(c).toMatchObject({ ok: false, code: 'busy' });
    expect(e.fake.closed).toEqual([]);
  });

  it('keeps the tab when the person types while its removal waits in the queue', async () => {
    const e = env();
    await watchInstalled();
    e.fake.onBeforeClose(async () => {
      e.tab.event('Runtime.bindingCalled', humanKey);
    });
    const c = await e.control.run({ sessionId: 's1', action: { op: 'close_tab', tab: 7 } });
    expect(c).toMatchObject({ ok: false, code: 'busy' });
    expect(e.fake.closed).toEqual([]);
  });

  it('keeps a tab that moved to another site since the Hub checked it', async () => {
    const e = env();
    await watchInstalled();
    e.tab.navigateTo('https://evil.test/');
    const c = await e.control.run({
      sessionId: 's1',
      action: { op: 'close_tab', tab: 7 },
      expectOrigin: 'https://github.com',
    });
    expect(c).toMatchObject({ ok: false, code: 'tab_changed' });
    expect(e.fake.closed).toEqual([]);
  });
});

describe('focus moving while the busy check reads the page', () => {
  it('sends no key to a password field focus moved to during the check', async () => {
    const env = setup({ target: { ...BUTTON, desc: 'input "q"', tag: 'input' }, fields: [true] });
    await watchInstalled();
    const base = env.tab.sendCommand.getMockImplementation()!;
    let focused = false;
    env.tab.sendCommand.mockImplementation((async (method: string, params: any) => {
      if (method === 'Runtime.callFunctionOn') {
        if (params.functionDeclaration === FOCUS_ELEMENT) focused = true;
        // A page timer moves focus to the password field during the check.
        if (params.functionDeclaration === FOREIGN_FRAME_FOCUS && focused) env.page.focus = 0;
      }
      return base(method, params);
    }) as never);
    const r = await run(
      env.control,
      { op: 'type', target: '#q', text: 'hello' },
      'https://github.com',
    );
    expect(r).toMatchObject({ ok: false, code: 'refused', error: PASSWORD_FIELD_REFUSAL });
    expect(
      env.tab.sent.some(
        (c) => c.method === 'Input.dispatchKeyEvent' || c.method === 'Input.insertText',
      ),
    ).toBe(false);
  });
});

describe('dialogs from a site the op was not checked for', () => {
  function redirecting(dialogUrl: string) {
    const { control, tab, page } = setup();
    const base = tab.sendCommand.getMockImplementation()!;
    tab.sendCommand.mockImplementation((async (method: string, params: any) => {
      if (method === 'Page.navigate') {
        // The approved page redirects; the landed page opens a confirm.
        page.url = dialogUrl;
        tab.event('Page.javascriptDialogOpening', {
          type: 'confirm',
          message: 'Authorize payment?',
          url: dialogUrl,
        });
        return { frameId: 'main' };
      }
      return base(method, params);
    }) as never);
    return { control, tab };
  }

  it('never answers a dialog from the site a navigation redirected to', async () => {
    const { control, tab } = redirecting('https://evil.test/pay');
    const r = await control.run({
      sessionId: 's1',
      action: act({ op: 'navigate', url: 'https://good.test/', dialog: 'accept' }),
    });
    expect(r).toMatchObject({ ok: true, data: { dialog: { type: 'confirm' } } });
    expect(tab.sendCommand).not.toHaveBeenCalledWith(
      'Page.handleJavaScriptDialog',
      expect.anything(),
    );
    // A later dialog op pinned to the original site does not answer it either.
    const answer = await run(control, { op: 'dialog', accept: true }, 'https://good.test');
    expect(answer).toMatchObject({ ok: false });
    expect(tab.sendCommand).not.toHaveBeenCalledWith(
      'Page.handleJavaScriptDialog',
      expect.anything(),
    );
  });

  it('answers a dialog from the destination it was authorized for', async () => {
    const { control, tab } = redirecting('https://good.test/done');
    const r = await control.run({
      sessionId: 's1',
      action: act({ op: 'navigate', url: 'https://good.test/', dialog: 'accept' }),
    });
    expect(r.ok).toBe(true);
    expect(tab.sendCommand).toHaveBeenCalledWith('Page.handleJavaScriptDialog', {
      accept: true,
    });
  });
});

describe('a page frozen under its own dialog', () => {
  /** As in Chromium: page script does not run while a confirm or prompt is open. */
  function frozenUnderDialog() {
    const env = setup();
    let dialogOpen = false;
    let pending: Array<() => void> = [];
    const base = env.tab.sendCommand.getMockImplementation()!;
    env.tab.sendCommand.mockImplementation((async (method: string, params: any) => {
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
        env.tab.sent.push({ method, params });
        dialogOpen = true;
        env.tab.event('Page.javascriptDialogOpening', {
          type: 'confirm',
          message: 'Delete?',
          url: 'https://github.com/',
        });
        return new Promise<object>((resolve) => pending.push(() => resolve({})));
      }
      if (method === 'Runtime.callFunctionOn' && dialogOpen) {
        // Held until the dialog is answered.
        await new Promise<void>((resolve) => pending.push(resolve));
      }
      if (method === 'Page.handleJavaScriptDialog') {
        env.tab.sent.push({ method, params });
        dialogOpen = false;
        env.tab.event('Page.javascriptDialogClosed', {});
        const run = pending;
        pending = [];
        for (const fn of run) fn();
        return {};
      }
      return base(method, params);
    }) as never);
    return env;
  }

  it('answers the confirm a click opened with the dialog op', async () => {
    const env = frozenUnderDialog();
    await watchInstalled();
    const r = await run(env.control, { op: 'click', target: 'Delete' }, 'https://github.com');
    expect(r).toMatchObject({ ok: true, data: { dialog: { type: 'confirm' } } });
    const started = Date.now();
    const answered = await run(env.control, { op: 'dialog', accept: false }, 'https://github.com');
    expect(answered).toMatchObject({ ok: true, data: { op: 'dialog' } });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(env.tab.sendCommand).toHaveBeenCalledWith('Page.handleJavaScriptDialog', {
      accept: false,
    });
  });

  it('answers it with another op’s dialog policy too', async () => {
    const env = frozenUnderDialog();
    await watchInstalled();
    await run(env.control, { op: 'click', target: 'Delete' }, 'https://github.com');
    const next = await run(
      env.control,
      { op: 'click', target: 'Delete', dialog: 'dismiss' },
      'https://github.com',
    );
    expect(env.tab.sendCommand).toHaveBeenCalledWith('Page.handleJavaScriptDialog', {
      accept: false,
    });
    expect(next.ok).toBe(true);
  });

  it('still waits out the person’s input while the dialog is open', async () => {
    const env = frozenUnderDialog();
    await watchInstalled();
    await run(env.control, { op: 'click', target: 'Delete' }, 'https://github.com');
    env.tab.event('Runtime.bindingCalled', {
      name: '__agentHubHumanInput',
      payload: JSON.stringify({ type: 'keydown', key: 'q' }),
    });
    const typedAt = env.clock.now();
    const r = await run(env.control, { op: 'dialog', accept: true }, 'https://github.com');
    expect(r.ok).toBe(true);
    // Answered only once the person had been idle long enough.
    expect(env.clock.now() - typedAt).toBeGreaterThanOrEqual(1500);
  });
});

describe('extension host routing', () => {
  it('sends drive ops to the control and reads to the inspector', async () => {
    const control = { run: vi.fn(async () => ({ ok: true }) as never) };
    const inspector = { run: vi.fn(async () => ({ ok: true }) as never) };
    const tabs = { resolve: () => ({}) } as unknown as SessionTabs;
    const host = createExtensionHost({ tabs, send: () => true, control, inspector });
    await host.runOp({
      type: 'op',
      id: '1',
      request: { sessionId: 's1', action: { op: 'click' } as never },
    });
    await host.runOp({
      type: 'op',
      id: '2',
      request: { sessionId: 's1', action: { op: 'dom' } as never },
    });
    expect(control.run).toHaveBeenCalledTimes(1);
    expect(inspector.run).toHaveBeenCalledTimes(1);
  });
});

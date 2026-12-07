import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FLOW_RECORDER_BINDING,
  FLOW_RECORDER_SCRIPT,
  FLOW_RUN_SECRETS_TTL_MS,
  createFlowRecorder,
  createFlowRunSecrets,
  parseFlowCommand,
  parseFlowPageEvent,
  saveFlowFile,
  sealFlowSteps,
} from './debug-browser-flows.js';
import { createFlowSiteSealer } from './flow-site-seal.js';
import { createDevtoolsRouter } from './debug-browser-control.js';
import {
  CHECKED_STATE,
  MASK_SECRET_FIELD,
  READ_FIELD,
  RESOLVE_TARGET,
  SELECT_OPTIONS,
} from '../shared/utils/devtoolsPageScripts.js';
import { isDomainHeld } from '../shared/utils/devtoolsControl.js';
import {
  FLOW_MAX_PLACEHOLDERS,
  FLOW_MAX_STEPS,
  createFlowStepBuilder,
  flowSecretToken,
  flowSelectorTarget,
  parseFlowFile,
} from '../shared/utils/devtoolsFlows.js';
import { parseDevtoolsAction } from '../shared/utils/devtoolsTool.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'flow-rec-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const PAGE = `<!doctype html><body>
  <form>
    <label for="email">Email</label><input id="email" name="email" type="email">
    <label for="pw">Password</label><input id="pw" name="pw" type="password">
    <label for="code">Code</label><input id="code" name="verify" autocomplete="one-time-code">
    <label for="alias">Alias</label><input id="alias" name="a" type="text">
    <select id="list" name="list"><option>Inbox</option><option>Groceries</option></select>
    <input type="checkbox" id="done"><label for="done">Done</label>
    <button type="submit" class="css-1x2y3z" data-testid="sign-in">Sign in</button>
  </form>
</body>`;

/**
 * The real recorder script in a DOM. jsdom cannot make trusted events, so the
 * script's isTrusted gate is lifted here; everything else runs as shipped.
 */
function recordedPage() {
  const dom = new JSDOM(PAGE, { url: 'http://localhost:3000/login', runScripts: 'outside-only' });
  const w = dom.window as any;
  const sent: string[] = [];
  w[FLOW_RECORDER_BINDING] = (payload: string) => sent.push(payload);
  w.eval(FLOW_RECORDER_SCRIPT.replace(/!e\.isTrusted/g, 'false'));
  const events = () => sent.map((p) => parseFlowPageEvent(p, 0)!);
  const type = (id: string, value: string) => {
    const el = w.document.getElementById(id);
    el.value = value;
    el.dispatchEvent(new w.Event('input', { bubbles: true }));
  };
  return { w, sent, events, type };
}

describe('the in-page recorder script', () => {
  it('reports clicks with selector candidates and never a generated class', () => {
    const p = recordedPage();
    p.w.document
      .querySelector('button')
      .dispatchEvent(new p.w.MouseEvent('click', { bubbles: true }));
    const [ev] = p.events();
    expect(ev).toMatchObject({
      type: 'click',
      el: {
        tag: 'button',
        role: 'button',
        name: 'Sign in',
        testIds: [{ attr: 'data-testid', value: 'sign-in', count: 1 }],
      },
    });
    expect(ev.type === 'click' && ev.el.cssPath).not.toContain('css-1x2y3z');
  });

  it('sends typed values for plain fields and null for secret ones', () => {
    const p = recordedPage();
    p.type('email', 'ana@example.com');
    p.type('pw', 'hunter2');
    p.type('code', '123456');
    const evs = p.events();
    expect(evs[0]).toMatchObject({
      type: 'input',
      value: 'ana@example.com',
      el: { label: 'Email' },
    });
    expect(evs[1]).toMatchObject({ type: 'input', value: null, el: { secret: true } });
    expect(evs[2]).toMatchObject({ type: 'input', value: null });
    expect(p.sent.join('\n')).not.toContain('hunter2');
    expect(p.sent.join('\n')).not.toContain('123456');
  });

  it('reports a field that turns into a password field, and sends no value after', async () => {
    const p = recordedPage();
    p.type('alias', '4321');
    p.w.document.getElementById('alias').setAttribute('type', 'password');
    await new Promise((r) => setTimeout(r, 0));
    p.w.document.getElementById('alias').setAttribute('type', 'text');
    p.type('alias', '9999');
    const evs = p.events();
    expect(evs.map((e) => e.type)).toEqual(['input', 'secret', 'input']);
    expect(evs[2]).toMatchObject({ value: null });
  });

  it('keeps a password field secret when it is revealed before typing, inserted later or changed mid-task', async () => {
    const p = recordedPage();
    const pw = p.w.document.getElementById('pw');
    // Show password, then type: the field was a password field when recording began.
    pw.setAttribute('type', 'text');
    await new Promise((r) => setTimeout(r, 0));
    p.type('pw', 'hunter2');
    // A password field the page adds later, revealed and typed into in the same task,
    // before the observer would have delivered the change.
    const late = p.w.document.createElement('input');
    late.id = 'late';
    late.setAttribute('type', 'password');
    p.w.document.body.append(late);
    await new Promise((r) => setTimeout(r, 0));
    late.setAttribute('type', 'text');
    p.type('late', 'swordfish');
    const fresh = p.w.document.createElement('input');
    fresh.id = 'fresh';
    fresh.setAttribute('type', 'password');
    p.w.document.body.append(fresh);
    fresh.setAttribute('type', 'text');
    p.type('fresh', 'opensesame');
    const all = p.sent.join('\n');
    for (const secret of ['hunter2', 'swordfish', 'opensesame']) expect(all).not.toContain(secret);
    const b = createFlowStepBuilder();
    for (const ev of p.events()) b.add(ev);
    const saved = JSON.stringify(b.steps());
    for (const secret of ['hunter2', 'swordfish', 'opensesame'])
      expect(saved).not.toContain(secret);
    expect(
      b
        .steps()
        .filter((s) => s.action === 'fill')
        .every((s) => s.action === 'fill' && s.placeholder),
    ).toBe(true);
  });

  it('reports selects, checkboxes and Enter', () => {
    const p = recordedPage();
    const list = p.w.document.getElementById('list');
    list.value = 'Groceries';
    list.dispatchEvent(new p.w.Event('change', { bubbles: true }));
    const box = p.w.document.getElementById('done');
    box.checked = true;
    box.dispatchEvent(new p.w.Event('change', { bubbles: true }));
    p.w.document.getElementById('email').focus();
    p.w.document.dispatchEvent(new p.w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(p.events()).toMatchObject([
      { type: 'select', values: ['Groceries'] },
      { type: 'check', checked: true, el: { label: 'Done' } },
      { type: 'key', key: 'Enter', el: { id: 'email' } },
    ]);
  });
});

describe('parseFlowPageEvent', () => {
  it('drops a value the page marked secret and rejects malformed events', () => {
    const ev = parseFlowPageEvent(
      JSON.stringify({ type: 'input', el: { tag: 'input', secret: true }, value: 'leak' }),
      1,
    );
    expect(ev).toEqual({ type: 'input', el: { tag: 'input', secret: true }, value: null, ts: 1 });
    expect(parseFlowPageEvent('{', 1)).toBeNull();
    expect(parseFlowPageEvent(JSON.stringify({ type: 'click', el: { tag: '<x>' } }), 1)).toBeNull();
    expect(parseFlowPageEvent(JSON.stringify({ type: 'key', key: 'a', el: null }), 1)).toBeNull();
  });
});

describe('parseFlowCommand', () => {
  it('accepts the shell page commands and nothing else', () => {
    expect(parseFlowCommand({ op: 'flowRecord' })).toEqual({ op: 'flowRecord' });
    expect(parseFlowCommand({ op: 'flowSave', name: '  Login ' })).toEqual({
      op: 'flowSave',
      name: 'Login',
    });
    expect(parseFlowCommand({ op: 'flowSave', name: '' })).toBeNull();
    expect(parseFlowCommand({ op: 'flowDeleteStep', index: -1 })).toBeNull();
    expect(
      parseFlowCommand({ op: 'flowPromptAnswer', values: { password: 'x', 'bad key': 'y' } }),
    ).toEqual({
      op: 'flowPromptAnswer',
      values: { password: 'x' },
    });
    expect(parseFlowCommand({ op: 'navigate' })).toBeNull();
  });
});

describe('saveFlowFile', () => {
  const flow = { schemaVersion: 1, name: 'Login', steps: [] };

  it('saves under .agent-hub/flows and never over an existing flow', async () => {
    expect(await saveFlowFile(dir, flow)).toEqual({
      ok: true,
      relative: '.agent-hub/flows/login.json',
    });
    expect(await saveFlowFile(dir, flow)).toEqual({
      ok: true,
      relative: '.agent-hub/flows/login-2.json',
    });
    expect(readdirSync(path.join(dir, '.agent-hub/flows')).sort()).toEqual([
      'login-2.json',
      'login.json',
    ]);
  });

  it("never writes through a link at a flow file's name", async () => {
    const outside = mkdtempSync(path.join(os.tmpdir(), 'outside-'));
    try {
      mkdirSync(path.join(dir, '.agent-hub/flows'), { recursive: true });
      symlinkSync(path.join(outside, 'x.json'), path.join(dir, '.agent-hub/flows/login.json'));
      expect(await saveFlowFile(dir, flow)).toEqual({
        ok: true,
        relative: '.agent-hub/flows/login-2.json',
      });
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('refuses a flows folder that leads outside the session folder', async () => {
    const outside = mkdtempSync(path.join(os.tmpdir(), 'outside-'));
    try {
      symlinkSync(outside, path.join(dir, '.agent-hub'));
      const r = await saveFlowFile(dir, flow);
      expect(r.ok).toBe(false);
      expect(readdirSync(outside)).toEqual(['flows']);
      expect(readdirSync(path.join(outside, 'flows'))).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

/** A capture recorder with one recording tab; `emit` plays protocol events. */
function fakeCapture() {
  const watchers = new Map<number, Set<(m: string, p: any, s?: string) => void>>();
  const commands: Array<{ tabId: number; method: string; params?: any }> = [];
  const attach = new Map<number, { state: string; since: number }>();
  /** Per method: runs inside the command, before it answers (as Chromium fires events). */
  const during = new Map<string, (params: any) => void>();
  /** Per method: the command answers only once this settles. */
  const hold = new Map<string, Promise<unknown>>();
  const capture = {
    command: vi.fn(async (tabId: number, method: string, params?: object) => {
      commands.push({ tabId, method, params });
      during.get(method)?.(params);
      const wait = hold.get(method);
      if (wait) await wait;
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 's1' };
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'F1' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
      return {};
    }),
    watchProtocol: (tabId: number, w: (m: string, p: any, s?: string) => void) => {
      const set = watchers.get(tabId) ?? new Set();
      set.add(w);
      watchers.set(tabId, set);
      return () => set.delete(w);
    },
    attachState: (tabId: number) => attach.get(tabId) ?? { state: 'recording', since: 1 },
  };
  const emit = (tabId: number, method: string, params: any) => {
    for (const w of watchers.get(tabId) ?? []) w(method, params, undefined);
  };
  const page = (tabId: number, ev: object) =>
    emit(tabId, 'Runtime.bindingCalled', {
      name: FLOW_RECORDER_BINDING,
      payload: JSON.stringify(ev),
    });
  const watcherCount = (tabId: number) => watchers.get(tabId)?.size ?? 0;
  const setAttach = (tabId: number, state: string, since: number) =>
    attach.set(tabId, { state, since });
  return { capture, commands, emit, page, during, hold, watcherCount, setAttach };
}

describe('createFlowRecorder', () => {
  it('records the person, not the agent, and saves a flow with no secret in it', async () => {
    const c = fakeCapture();
    let agent = false;
    const onChange = vi.fn();
    const rec = createFlowRecorder({
      capture: c.capture,
      folder: () => dir,
      agentHolds: () => agent,
      onChange,
      now: () => 1000,
    });
    await rec.toggle({ id: 1, url: 'http://localhost:3000/login' });
    expect(rec.view().state).toBe('recording');
    // Recording starts with no agent op having run: the recorder turns on and
    // holds the Page domain itself, or navigation events never arrive.
    expect(isDomainHeld(c.capture, 1, 'Page')).toBe(true);
    expect(c.commands.map((x) => x.method)).toEqual([
      'Page.enable',
      'Runtime.addBinding',
      'Page.addScriptToEvaluateOnNewDocument',
      'Page.getFrameTree',
      'Page.createIsolatedWorld',
      'Runtime.evaluate',
    ]);
    expect(c.commands[1].params).toEqual({
      name: FLOW_RECORDER_BINDING,
      executionContextName: 'agent-hub-flow-recorder',
    });
    const email = {
      tag: 'input',
      type: 'email',
      role: 'textbox',
      label: 'Email',
      labelCount: 1,
      editable: true,
    };
    const pw = {
      tag: 'input',
      type: 'password',
      role: 'textbox',
      label: 'Password',
      labelCount: 1,
      editable: true,
    };
    c.page(1, { type: 'input', el: email, value: 'ana@example.com' });
    // A value the page should have held back is dropped all the same.
    c.page(1, { type: 'input', el: pw, value: 'hunter2' });
    agent = true;
    c.page(1, { type: 'click', el: { tag: 'button', role: 'button', name: 'Agent click' } });
    agent = false;
    c.page(1, {
      type: 'click',
      el: { tag: 'button', role: 'button', name: 'Sign in', roleCount: 1 },
    });
    c.emit(1, 'Page.frameNavigated', { frame: { id: 'F1', url: 'http://localhost:3000/home' } });
    expect(rec.view().steps.map((s) => s.text)).toEqual([
      'Go to http://localhost:3000/login',
      'Fill textbox "Email" with "ana@example.com"',
      'Fill textbox "Password" with {password}',
      'Click button "Sign in", then /home',
    ]);
    expect(rec.view().steps[1].canPlaceholder).toBe(true);
    await rec.toggle(null);
    expect(rec.view().state).toBe('naming');
    expect(c.commands.map((x) => x.method)).toContain('Page.removeScriptToEvaluateOnNewDocument');
    await rec.save('Login');
    expect(rec.view().state).toBe('idle');
    const text = readFileSync(path.join(dir, '.agent-hub/flows/login.json'), 'utf8');
    expect(text).not.toContain('hunter2');
    const parsed = parseFlowFile(JSON.parse(text));
    expect(parsed.ok && parsed.flow.steps).toHaveLength(4);
    rec.dispose();
  });

  it('keeps the site each field was typed on, from Chromium, and seals secret fills to it', async () => {
    const c = fakeCapture();
    const sealer = createFlowSiteSealer(Buffer.alloc(32, 3));
    let agent = false;
    const rec = createFlowRecorder({
      capture: c.capture,
      folder: () => dir,
      agentHolds: () => agent,
      onChange: () => {},
      now: () => 1000,
      sealer,
    });
    await rec.toggle({ id: 1, url: 'https://app.example.com/login' });
    const pw = { tag: 'input', type: 'password', label: 'Password', labelCount: 1, editable: true };
    // The page cannot name its own site: an origin in its event is ignored.
    c.page(1, { type: 'input', el: pw, value: null, origin: 'https://evil.example' });
    c.emit(1, 'Page.frameNavigated', {
      frame: {
        id: 'F1',
        url: 'https://sso.example.org/auth',
        securityOrigin: 'https://sso.example.org',
      },
    });
    c.page(1, { type: 'input', el: { ...pw, label: 'SSO password' }, value: null });
    // An agent op moves the tab: its navigation is not recorded, but later typing is on the new site.
    agent = true;
    c.emit(1, 'Page.frameNavigated', {
      frame: {
        id: 'F1',
        url: 'https://other.example.net/x',
        securityOrigin: 'https://other.example.net',
      },
    });
    agent = false;
    c.page(1, { type: 'input', el: { ...pw, label: 'Other password' }, value: null });
    // A prompt the person answers is sealed to the page it opened on.
    c.page(1, {
      type: 'click',
      el: { tag: 'button', role: 'button', name: 'Token', roleCount: 1 },
    });
    c.emit(1, 'Page.javascriptDialogOpening', {
      type: 'prompt',
      message: 'API token',
      frameId: 'F1',
      url: 'https://other.example.net/x',
    });
    c.emit(1, 'Page.javascriptDialogClosed', { result: true, userInput: 'never-read' });
    // A cross-origin iframe's prompt belongs to the iframe's site, not the page around it.
    c.page(1, {
      type: 'click',
      el: { tag: 'button', role: 'button', name: 'Pay', roleCount: 1 },
    });
    c.emit(1, 'Page.javascriptDialogOpening', {
      type: 'prompt',
      message: 'Card PIN',
      frameId: 'PAY',
      url: 'https://pay.example.com/widget?x=1',
    });
    c.emit(1, 'Page.javascriptDialogClosed', { result: true, userInput: 'never-read' });
    // A frame with no address of its own records no site, so its answer is always asked for.
    c.page(1, {
      type: 'click',
      el: { tag: 'button', role: 'button', name: 'Blank', roleCount: 1 },
    });
    c.emit(1, 'Page.javascriptDialogOpening', {
      type: 'prompt',
      message: 'Code',
      frameId: 'BLANK',
      url: 'about:blank',
    });
    c.emit(1, 'Page.javascriptDialogClosed', { result: true, userInput: 'never-read' });
    await rec.toggle(null);
    await rec.save('Login');
    const flow = JSON.parse(readFileSync(path.join(dir, '.agent-hub/flows/login.json'), 'utf8'));
    const fills = flow.steps.filter((s: any) => s.action === 'fill');
    expect(fills.map((f: any) => f.site)).toEqual([
      'https://app.example.com',
      'https://sso.example.org',
      'https://other.example.net',
    ]);
    expect(JSON.stringify(flow.steps)).not.toContain('other.example.net/x');
    const [prompt, pay, blank] = flow.steps.filter((s: any) => s.dialogPlaceholder);
    expect(prompt.dialogSite).toBe('https://other.example.net');
    expect(
      sealer.verify(prompt.dialogPlaceholder, prompt.dialogSite, prompt.dialogSiteSeal, 'prompt'),
    ).toBe(true);
    // Sealed as a prompt answer: the same seal does not pass for a fill.
    expect(sealer.verify(prompt.dialogPlaceholder, prompt.dialogSite, prompt.dialogSiteSeal)).toBe(
      false,
    );
    expect(pay.dialogSite).toBe('https://pay.example.com');
    expect(sealer.verify(pay.dialogPlaceholder, pay.dialogSite, pay.dialogSiteSeal, 'prompt')).toBe(
      true,
    );
    expect(blank).not.toHaveProperty('dialogSite');
    expect(blank).not.toHaveProperty('dialogSiteSeal');
    expect(JSON.stringify(flow)).not.toContain('never-read');
    expect(sealer.verify(fills[0].placeholder, fills[0].site, fills[0].siteSeal)).toBe(true);
    expect(sealer.verify(fills[1].placeholder, fills[1].site, fills[1].siteSeal)).toBe(true);
    expect(parseFlowFile(flow).ok).toBe(true);
    rec.dispose();
  });

  it('cannot start while the tab is not recorded, and stops when the tab closes', async () => {
    const c = fakeCapture();
    const rec = createFlowRecorder({
      capture: { ...c.capture, attachState: () => ({ state: 'paused' }) },
      folder: () => dir,
      agentHolds: () => false,
      onChange: () => {},
    });
    await rec.toggle({ id: 1, url: 'http://localhost:3000/' });
    expect(rec.view()).toMatchObject({ state: 'idle', message: expect.stringContaining('Rec') });
    const rec2 = createFlowRecorder({
      capture: c.capture,
      folder: () => dir,
      agentHolds: () => false,
      onChange: () => {},
    });
    await rec2.toggle({ id: 1, url: 'http://localhost:3000/' });
    rec2.tabClosed(1);
    expect(rec2.view().state).toBe('naming');
    rec.dispose();
    rec2.dispose();
  });
});

describe('flow run secrets', () => {
  it('hold values per run, answer a prompt and drop everything when the run ends', () => {
    let t = 0;
    const s = createFlowRunSecrets({ now: () => t });
    s.deposit('run-a', { email: 'a@b.c' });
    expect(s.ask('run-a', 'Login', [{ name: 'password', label: 'Password', secret: true }])).toBe(
      'waiting',
    );
    expect(s.promptView()).toEqual({
      runId: 'run-a',
      flow: 'Login',
      fields: [{ name: 'password', label: 'Password' }],
    });
    s.answer({ password: '' });
    expect(s.promptState('run-a')).toBe('waiting');
    s.answer({ password: 'hunter2' });
    expect(s.promptState('run-a')).toBe('ready');
    expect(s.value('run-a', 'password', null)).toEqual({ value: 'hunter2' });
    s.end('run-a');
    expect(s.value('run-a', 'password', null).value).toBeUndefined();
    s.deposit('run-b', { password: 'x' });
    t += FLOW_RUN_SECRETS_TTL_MS + 1;
    expect(s.value('run-b', 'password', null).value).toBeUndefined();
    // A prompt field named like a prototype member is not answered by the prototype.
    s.ask('run-p', 'X', [{ name: 'constructor', label: 'C', secret: true }]);
    s.answer(Object.create(null));
    expect(s.promptState('run-p')).toBe('waiting');
    s.answer({});
    expect(s.promptState('run-p')).toBe('waiting');
    s.end('run-p');
    s.ask('run-c', 'X', [{ name: 'a', label: 'A', secret: true }]);
    s.answer(null);
    expect(s.promptState('run-c')).toBe('cancelled');
  });

  it('are typed by the router in place of a run token, and only for that run', async () => {
    const secrets = createFlowRunSecrets();
    secrets.deposit('run-12345678', { password: 'hunter2' });
    const control = {
      run: vi.fn(async () => ({ ok: true, tab: null, data: { op: 'type', summary: 'ok' } }) as any),
    };
    const router = createDevtoolsRouter({
      inspector: { run: vi.fn() },
      resolve: () => ({
        browser: { state: () => ({ activeId: 1 }) } as any,
        control: control as any,
        folder: null,
        flowSecrets: secrets,
      }),
    });
    const typed = (text: string) => {
      const a = parseDevtoolsAction({ op: 'type', target: '#pw', text });
      if (!a.ok) throw new Error(a.detail);
      return router.run({
        sessionId: 's1',
        hubUrl: null,
        action: JSON.parse(JSON.stringify(a.action)),
      });
    };
    await typed(flowSecretToken('run-12345678', 'password'));
    expect((control.run.mock.calls[0] as any[])[0]).toMatchObject({ op: 'type', text: 'hunter2' });
    const other = await typed(flowSecretToken('run-other00', 'password'));
    expect(other).toMatchObject({ ok: false, code: 'bad_request' });
    expect(control.run).toHaveBeenCalledTimes(1);
    const prompted = await router.run({
      sessionId: 's1',
      hubUrl: null,
      action: {
        op: 'flow_prompt',
        runId: 'run-12345678',
        flow: 'Login',
        placeholders: [{ name: 'otp', label: 'Code', secret: true }],
      },
    });
    expect(prompted).toMatchObject({ ok: true, data: { op: 'flow_internal', state: 'waiting' } });
    await router.run({
      sessionId: 's1',
      hubUrl: null,
      action: { op: 'flow_end', runId: 'run-12345678' },
    });
    expect(secrets.value('run-12345678', 'password', null).value).toBeUndefined();
  });

  const sealer = createFlowSiteSealer(Buffer.alloc(32, 7));
  const GOOD = 'https://app.example.com';

  it('hold a stored value only with sealed sites and release it only on one', () => {
    const s = createFlowRunSecrets({ sealer });
    // A value with no bindings of its own is refused, never bound by the prototype.
    expect(s.deposit('run-0', { constructor: 'x' }, {}).held).toEqual([]);
    const r = s.deposit(
      'run-1',
      { password: 'hunter2', token: 't0k' },
      {
        password: [{ site: GOOD, seal: sealer.seal('password', GOOD) }],
        // Edited to another site: its seal is the one made for GOOD.
        token: [{ site: 'https://evil.example', seal: sealer.seal('token', GOOD) }],
      },
    );
    expect(r.held).toEqual(['password']);
    expect(r.refused).toEqual([
      expect.objectContaining({ name: 'token', reason: expect.stringContaining('evil.example') }),
    ]);
    expect(s.value('run-1', 'password', GOOD)).toEqual({ value: 'hunter2' });
    const elsewhere = s.value('run-1', 'password', 'https://evil.example');
    expect(elsewhere.value).toBeUndefined();
    expect(elsewhere).toMatchObject({ refused: expect.stringContaining(GOOD) });
    expect(JSON.stringify(elsewhere)).not.toContain('hunter2');
    expect(s.value('run-1', 'password', null).value).toBeUndefined();
  });

  it('refuse a stored value whose seal another computer made, or with no sealer at all', () => {
    const other = createFlowSiteSealer(Buffer.alloc(32, 9));
    const s = createFlowRunSecrets({ sealer });
    const b = { password: [{ site: GOOD, seal: other.seal('password', GOOD) }] };
    expect(s.deposit('run-1', { password: 'x' }, b).held).toEqual([]);
    const none = createFlowRunSecrets();
    expect(
      none.deposit(
        'run-1',
        { password: 'x' },
        { password: [{ site: GOOD, seal: sealer.seal('password', GOOD) }] },
      ).held,
    ).toEqual([]);
  });

  it('accept a loopback base URL the run moved the sealed origin to, and nothing else', () => {
    const s = createFlowRunSecrets({ sealer });
    s.deposit(
      'run-1',
      { password: 'hunter2' },
      {
        password: [
          { site: GOOD, seal: sealer.seal('password', GOOD), rebasedTo: 'http://localhost:5173' },
        ],
      },
    );
    expect(s.value('run-1', 'password', 'http://localhost:5173').value).toBe('hunter2');
    const t = createFlowRunSecrets({ sealer });
    t.deposit(
      'run-1',
      { password: 'hunter2' },
      {
        password: [
          { site: GOOD, seal: sealer.seal('password', GOOD), rebasedTo: 'https://evil.example' },
        ],
      },
    );
    expect(t.value('run-1', 'password', 'https://evil.example').value).toBeUndefined();
  });

  it('let the router type a stored value only on the site the server pinned the op to', async () => {
    const secrets = createFlowRunSecrets({ sealer });
    const control = {
      run: vi.fn(async () => ({ ok: true, tab: null, data: { op: 'type', summary: 'ok' } }) as any),
    };
    const router = createDevtoolsRouter({
      inspector: { run: vi.fn() },
      resolve: () => ({
        browser: { state: () => ({ activeId: 1 }) } as any,
        control: control as any,
        folder: null,
        flowSecrets: secrets,
      }),
    });
    const deposited = await router.run({
      sessionId: 's1',
      hubUrl: null,
      action: {
        op: 'flow_secrets',
        runId: 'run-12345678',
        values: { password: 'hunter2' },
        bindings: { password: [{ site: GOOD, seal: sealer.seal('password', GOOD) }] },
      },
    });
    expect(deposited).toMatchObject({ ok: true, data: { held: ['password'] } });
    const a = parseDevtoolsAction({
      op: 'type',
      target: '#pw',
      text: flowSecretToken('run-12345678', 'password'),
    });
    if (!a.ok) throw new Error(a.detail);
    const run = (expectOrigin: string) =>
      router.run({
        sessionId: 's1',
        hubUrl: null,
        action: JSON.parse(JSON.stringify(a.action)),
        expectOrigin,
      } as any);
    const refused = await run('https://evil.example');
    expect(refused).toMatchObject({ ok: false, code: 'refused' });
    expect(JSON.stringify(refused)).not.toContain('hunter2');
    expect(control.run).not.toHaveBeenCalled();
    await run(GOOD);
    expect((control.run.mock.calls[0] as any[])[0]).toMatchObject({ text: 'hunter2' });
  });
});

describe('sealFlowSteps', () => {
  it('seals secret fills with a site and strips seals the app did not make', () => {
    const sealer = createFlowSiteSealer(Buffer.alloc(32, 7));
    const target = { selectors: [{ kind: 'label' as const, value: 'Password' }] };
    const out = sealFlowSteps(
      [
        { action: 'fill', target, placeholder: 'password', site: 'https://a.example' },
        { action: 'fill', target, value: 'ana', site: 'https://a.example' },
        { action: 'fill', target, placeholder: 'otp' },
      ],
      sealer,
    );
    expect(out[0]).toMatchObject({ siteSeal: sealer.seal('password', 'https://a.example') });
    expect(sealer.verify('password', 'https://a.example', (out[0] as any).siteSeal)).toBe(true);
    expect(sealer.verify('password', 'https://b.example', (out[0] as any).siteSeal)).toBe(false);
    expect(out[1]).not.toHaveProperty('siteSeal');
    expect(out[2]).not.toHaveProperty('siteSeal');
  });
});

describe('CHECKED_STATE', () => {
  it('reads a checkbox, the control of its label, aria-checked, and nothing else', () => {
    const dom = new JSDOM(
      `<input type="checkbox" id="a" checked><label for="a" id="l">A</label><div role="switch" aria-checked="false" id="s"></div><button id="b">B</button>`,
      { runScripts: 'outside-only' },
    );
    const w = dom.window as any;
    const fn = w.eval(`(${CHECKED_STATE})`);
    const at = (id: string) => fn.call(w.document.getElementById(id));
    expect(at('a')).toEqual({ checked: true });
    expect(at('l')).toEqual({ checked: true });
    expect(at('s')).toEqual({ checked: false });
    expect(at('b')).toEqual({ checked: null });
  });
});

describe('replay targets in the control resolver', () => {
  const html = `<!doctype html><body>
    <input id="wrong" aria-label="Other" placeholder="Email">
    <input id="right" aria-label="Email">
    <label for="name">Name</label><input id="name">
    <label>Phone <input id="phone"></label>
    <div id="card"><span id="inner">Open menu</span></div>
    <p id="long">Open menu for this item</p>
    <button id="go" aria-label="Go now">Go</button>
  </body>`;
  function resolver() {
    const dom = new JSDOM(html, { runScripts: 'outside-only' });
    const w = dom.window as any;
    w.HTMLElement.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, width: 10, height: 10 });
    const resolve = w.eval(`(${RESOLVE_TARGET})`);
    return async (sel: Parameters<typeof flowSelectorTarget>[0]) =>
      ((await resolve.call(w, flowSelectorTarget(sel), 0, 'element', false)) as any)?.id ?? null;
  }

  it('resolve labels exactly, never by placeholder or partial text', async () => {
    const find = resolver();
    expect(await find({ kind: 'label', value: 'Email' })).toBe('right');
    expect(await find({ kind: 'label', value: 'Name' })).toBe('name');
    expect(await find({ kind: 'label', value: 'Phone' })).toBe('phone');
    expect(await find({ kind: 'label', value: 'Emai' })).toBeNull();
    expect(await find({ kind: 'text', value: 'Open menu' })).toBe('inner');
    expect(await find({ kind: 'role', role: 'button', name: 'Go now' })).toBe('go');
  });
});

describe('saving and uploads while recording', () => {
  it('never saves a flow the loader would reject', async () => {
    const steps = Array.from({ length: FLOW_MAX_STEPS + 1 }, () => ({
      action: 'navigate' as const,
      url: 'http://localhost:3000/',
    }));
    const r = await saveFlowFile(dir, { schemaVersion: 1, name: 'Big', steps });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('not saved') });
    expect(() => readdirSync(path.join(dir, '.agent-hub/flows'))).toThrow();
  });

  function recorderWith(
    choose: (o: { multiple: boolean; defaultPath: string | null }) => Promise<string[] | null>,
  ) {
    const c = fakeCapture();
    const rec = createFlowRecorder({
      capture: c.capture,
      folder: () => dir,
      agentHolds: () => false,
      onChange: () => {},
      chooseFiles: choose,
    });
    return { c, rec };
  }
  const fileInput = { tag: 'input', type: 'file', label: 'Avatar', labelCount: 1 };

  it('records a chosen file by its path in the session folder, nested folders included', async () => {
    mkdirSync(path.join(dir, 'fixtures', 'img'), { recursive: true });
    writeFileSync(path.join(dir, 'fixtures', 'img', 'avatar.png'), 'x');
    const choose = vi.fn(async () => [path.join(dir, 'fixtures', 'img', 'avatar.png')]);
    const { c, rec } = recorderWith(choose);
    await rec.toggle({ id: 1, url: 'http://localhost:3000/' });
    expect(c.commands.map((x) => x.method)).toContain('Page.setInterceptFileChooserDialog');
    c.emit(1, 'Page.fileChooserOpened', { backendNodeId: 42, mode: 'selectSingle' });
    await vi.waitFor(() =>
      expect(c.commands.find((x) => x.method === 'DOM.setFileInputFiles')).toBeTruthy(),
    );
    expect(choose).toHaveBeenCalledWith({ multiple: false, defaultPath: dir });
    expect(c.commands.find((x) => x.method === 'DOM.setFileInputFiles')!.params).toEqual({
      files: [path.join(dir, 'fixtures', 'img', 'avatar.png')],
      backendNodeId: 42,
    });
    c.page(1, { type: 'file', el: fileInput, files: ['avatar.png'] });
    expect(rec.view().steps.at(-1)!.text).toBe('Upload fixtures/img/avatar.png to input "Avatar"');
    rec.dispose();
  });

  it('does not record a file from outside the session folder, or one not chosen through the app', async () => {
    const outside = mkdtempSync(path.join(os.tmpdir(), 'outside-'));
    try {
      writeFileSync(path.join(outside, 'a.png'), 'x');
      const { c, rec } = recorderWith(async () => [path.join(outside, 'a.png')]);
      await rec.toggle({ id: 1, url: 'http://localhost:3000/' });
      c.emit(1, 'Page.fileChooserOpened', { backendNodeId: 1, mode: 'selectSingle' });
      await vi.waitFor(() =>
        expect(c.commands.find((x) => x.method === 'DOM.setFileInputFiles')).toBeTruthy(),
      );
      c.page(1, { type: 'file', el: fileInput, files: ['a.png'] });
      // Only the starting page: the upload was not recorded.
      expect(rec.view().steps).toHaveLength(1);
      expect(rec.view().message).toMatch(/inside the session folder/);
      c.page(1, { type: 'file', el: fileInput, files: ['b.png'] });
      expect(rec.view().message).toMatch(/file button/);
      expect(rec.view().steps).toHaveLength(1);
      rec.dispose();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('file choice ordering', () => {
  const fileInput = { tag: 'input', type: 'file', label: 'Avatar', labelCount: 1 };

  it('records the upload when the page reports it while the files are still being set', async () => {
    mkdirSync(path.join(dir, 'fixtures', 'img'), { recursive: true });
    writeFileSync(path.join(dir, 'fixtures', 'img', 'avatar.png'), 'x');
    const c = fakeCapture();
    // Chromium fires change (and so the binding) during DOM.setFileInputFiles.
    c.during.set('DOM.setFileInputFiles', () =>
      c.page(1, { type: 'file', el: fileInput, files: ['avatar.png'] }),
    );
    const rec = createFlowRecorder({
      capture: c.capture,
      folder: () => dir,
      agentHolds: () => false,
      onChange: () => {},
      chooseFiles: async () => [path.join(dir, 'fixtures', 'img', 'avatar.png')],
    });
    await rec.toggle({ id: 1, url: 'http://localhost:3000/' });
    c.emit(1, 'Page.fileChooserOpened', { backendNodeId: 7, mode: 'selectSingle' });
    await vi.waitFor(() =>
      expect(rec.view().steps.at(-1)!.text).toBe(
        'Upload fixtures/img/avatar.png to input "Avatar"',
      ),
    );
    rec.dispose();
  });

  it('does not let a choice whose files were never set label a later change', async () => {
    writeFileSync(path.join(dir, 'a.png'), 'x');
    const c = fakeCapture();
    c.during.set('DOM.setFileInputFiles', () => {
      throw new Error('node gone');
    });
    const rec = createFlowRecorder({
      capture: c.capture,
      folder: () => dir,
      agentHolds: () => false,
      onChange: () => {},
      chooseFiles: async () => [path.join(dir, 'a.png')],
    });
    await rec.toggle({ id: 1, url: 'http://localhost:3000/' });
    c.emit(1, 'Page.fileChooserOpened', { backendNodeId: 7, mode: 'selectSingle' });
    await vi.waitFor(() =>
      expect(c.commands.some((x) => x.method === 'DOM.setFileInputFiles')).toBe(true),
    );
    await new Promise((r) => setTimeout(r, 0));
    c.page(1, { type: 'file', el: fileInput, files: ['a.png'] });
    expect(rec.view().steps).toHaveLength(1);
    expect(rec.view().message).toMatch(/file button/);
    rec.dispose();
  });
});

describe('what the agent does while recording', () => {
  it('records no navigation the agent made, of either kind, and keeps the frame id for later ones', async () => {
    const c = fakeCapture();
    let agent = false;
    let t = 1000;
    const rec = createFlowRecorder({
      capture: c.capture,
      folder: () => dir,
      agentHolds: () => agent,
      onChange: () => {},
      now: () => t,
    });
    await rec.toggle({ id: 1, url: 'http://localhost:3000/' });
    agent = true;
    t += 5000;
    c.emit(1, 'Page.frameNavigated', { frame: { id: 'F2', url: 'http://localhost:3000/agent' } });
    c.emit(1, 'Page.navigatedWithinDocument', {
      frameId: 'F2',
      url: 'http://localhost:3000/#/agent',
    });
    expect(rec.view().steps.map((s) => s.text)).toEqual(['Go to http://localhost:3000/']);
    agent = false;
    t += 5000;
    // The new document's frame id was kept: the person's in-page navigation is recorded.
    c.emit(1, 'Page.navigatedWithinDocument', {
      frameId: 'F2',
      url: 'http://localhost:3000/#/mine',
    });
    expect(rec.view().steps.map((s) => s.text)).toEqual([
      'Go to http://localhost:3000/',
      'Go to http://localhost:3000/#/mine',
    ]);
    // A tab the agent opens right after the person's click is not followed.
    c.page(1, { type: 'click', el: { tag: 'button', role: 'button', name: 'Open', roleCount: 1 } });
    agent = true;
    await rec.tabCreated(9, 1);
    expect(rec.view().tabId).toBe(1);
    rec.dispose();
  });
});

describe('recording setup and teardown', () => {
  it('a stop during a slow start leaves no second watcher after a restart', async () => {
    const c = fakeCapture();
    let release!: () => void;
    c.hold.set('Page.enable', new Promise<void>((r) => (release = r)));
    const rec = createFlowRecorder({
      capture: c.capture,
      folder: () => dir,
      agentHolds: () => false,
      onChange: () => {},
    });
    const tab = { id: 1, url: 'http://localhost:3000/' };
    const first = rec.toggle(tab);
    const stopped = rec.toggle(null);
    rec.discard();
    c.hold.delete('Page.enable');
    const second = rec.toggle(tab);
    release();
    await Promise.all([first, stopped, second]);
    expect(c.watcherCount(1)).toBe(1);
    c.page(1, { type: 'click', el: { tag: 'button', role: 'button', name: 'Save', roleCount: 1 } });
    expect(rec.view().steps.map((s) => s.text)).toEqual([
      'Go to http://localhost:3000/',
      'Click button "Save"',
    ]);
    rec.dispose();
  });
});

describe('selects whose options share a label', () => {
  const html = `<!doctype html><body><select id="s" name="s">
    <option value="a">Same</option><option value="b">Same</option></select></body>`;

  it('are recorded by option value and replayed by exact value', async () => {
    const dom = new JSDOM(html, { runScripts: 'outside-only' });
    const w = dom.window as any;
    const sent: string[] = [];
    w[FLOW_RECORDER_BINDING] = (payload: string) => sent.push(payload);
    w.eval(FLOW_RECORDER_SCRIPT.replace(/!e\.isTrusted/g, 'false'));
    const sel = w.document.getElementById('s');
    sel.value = 'b';
    sel.dispatchEvent(new w.Event('change', { bubbles: true }));
    const ev = parseFlowPageEvent(sent[0], 0);
    expect(ev).toMatchObject({ type: 'select', values: ['b'], labels: ['Same'] });

    const choose = w.eval(`(${SELECT_OPTIONS})`);
    sel.value = 'a';
    expect(choose.call(sel, ['b'], true)).toMatchObject({ ok: true });
    expect(sel.value).toBe('b');
    // By label, the first option with it wins: why recorded values are exact.
    expect(choose.call(sel, ['Same'], false)).toMatchObject({ ok: true });
    expect(sel.value).toBe('a');
    expect(choose.call(sel, ['Same'], true)).toMatchObject({ ok: false });
  });
});

describe('what is installed always follows what is recorded', () => {
  const click = (c: ReturnType<typeof fakeCapture>, tab: number) =>
    c.page(tab, { type: 'click', el: { tag: 'a', role: 'link', name: 'Open', roleCount: 1 } });
  const lastInterception = (c: ReturnType<typeof fakeCapture>, tab: number) =>
    c.commands
      .filter((x) => x.tabId === tab && x.method === 'Page.setInterceptFileChooserDialog')
      .at(-1)?.params?.enabled ?? false;
  const settle = async (rec: { view(): unknown }, c: ReturnType<typeof fakeCapture>) => {
    for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r, 0));
    void rec;
    void c;
  };

  it('a Stop while popup teardown is pending leaves nothing installed on either tab', async () => {
    const c = fakeCapture();
    const rec = createFlowRecorder({
      capture: c.capture,
      folder: () => dir,
      agentHolds: () => false,
      onChange: () => {},
      chooseFiles: async () => null,
    });
    await rec.toggle({ id: 1, url: 'http://localhost:3000/' });
    click(c, 1);
    let release!: () => void;
    c.hold.set('Page.removeScriptToEvaluateOnNewDocument', new Promise<void>((r) => (release = r)));
    const following = rec.tabCreated(2, 1);
    const stopped = rec.toggle(null);
    expect(rec.view().state).toBe('naming');
    release();
    c.hold.clear();
    await Promise.all([following, stopped]);
    await settle(rec, c);
    expect(c.watcherCount(1)).toBe(0);
    expect(c.watcherCount(2)).toBe(0);
    expect(lastInterception(c, 2)).toBe(false);
    expect(lastInterception(c, 1)).toBe(false);
    rec.dispose();
  });

  it('holds for any interleaving of start, stop, discard, popups, closed tabs and slow commands', async () => {
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let round = 0; round < 40; round++) {
      const c = fakeCapture();
      const rec = createFlowRecorder({
        capture: c.capture,
        folder: () => dir,
        agentHolds: () => false,
        onChange: () => {},
        chooseFiles: async () => null,
      });
      const pending: Array<Promise<unknown>> = [];
      const releases: Array<() => void> = [];
      for (let step = 0; step < 8; step++) {
        switch (rand(7)) {
          case 0:
            pending.push(rec.toggle({ id: 1 + rand(3), url: 'http://localhost:3000/' }));
            break;
          case 1:
            pending.push(rec.toggle(null));
            break;
          case 2:
            rec.discard();
            break;
          case 3: {
            const v = rec.view();
            if (v.tabId !== null) click(c, v.tabId);
            pending.push(rec.tabCreated(1 + rand(3), rec.view().tabId));
            break;
          }
          case 4: {
            const v = rec.view();
            if (v.tabId !== null) rec.tabClosed(v.tabId);
            break;
          }
          case 5: {
            const method = [
              'Page.enable',
              'Runtime.addBinding',
              'Page.removeScriptToEvaluateOnNewDocument',
            ][rand(3)];
            c.hold.set(method, new Promise<void>((r) => releases.push(r)));
            break;
          }
          default:
            for (const r of releases.splice(0)) r();
            c.hold.clear();
        }
        await new Promise((r) => setTimeout(r, 0));
      }
      for (const r of releases.splice(0)) r();
      c.hold.clear();
      await Promise.all(pending);
      await settle(rec, c);
      const v = rec.view();
      for (const tab of [1, 2, 3]) {
        const wanted = v.state === 'recording' && v.tabId === tab ? 1 : 0;
        expect(c.watcherCount(tab), `round ${round} tab ${tab}`).toBe(wanted);
        expect(lastInterception(c, tab), `round ${round} tab ${tab}`).toBe(wanted === 1);
      }
      rec.dispose();
    }
  });
});

describe('saving while the person moves on', () => {
  it('a save that finishes after Discard and a new Record leaves the new recording alone', async () => {
    const c = fakeCapture();
    let finish!: (r: { ok: true; relative: string }) => void;
    const save = vi.fn(() => new Promise<{ ok: true; relative: string }>((r) => (finish = r)));
    const rec = createFlowRecorder({
      capture: c.capture,
      folder: () => dir,
      agentHolds: () => false,
      onChange: () => {},
      save,
    });
    await rec.toggle({ id: 1, url: 'http://localhost:3000/old' });
    await rec.toggle(null);
    expect(rec.view().state).toBe('naming');
    const saving = rec.save('Old');
    // Pressing Save again while it writes does not write a second file.
    await rec.save('Old');
    expect(save).toHaveBeenCalledTimes(1);
    rec.discard();
    await rec.toggle({ id: 1, url: 'http://localhost:3000/new' });
    finish({ ok: true, relative: '.agent-hub/flows/old.json' });
    await saving;
    expect(rec.view()).toMatchObject({
      state: 'recording',
      tabId: 1,
      steps: [{ text: 'Go to http://localhost:3000/new' }],
    });
    rec.dispose();
  });

  it('a save that finishes on the same recording ends it as before', async () => {
    const c = fakeCapture();
    const rec = createFlowRecorder({
      capture: c.capture,
      folder: () => dir,
      agentHolds: () => false,
      onChange: () => {},
    });
    await rec.toggle({ id: 1, url: 'http://localhost:3000/' });
    await rec.toggle(null);
    await rec.save('Same');
    expect(rec.view()).toMatchObject({ state: 'idle', steps: [] });
    expect(rec.view().message).toContain('.agent-hub/flows/same.json');
    rec.dispose();
  });
});

describe('placeholders and cleared selects in Electron', () => {
  it('asks for all 21 placeholders and reports ready only when every one is answered', async () => {
    const secrets = createFlowRunSecrets();
    const router = createDevtoolsRouter({
      inspector: { run: vi.fn() },
      resolve: () => ({
        browser: { state: () => ({ activeId: 1 }) } as any,
        control: null,
        folder: null,
        flowSecrets: secrets,
      }),
    });
    const placeholders = Array.from({ length: 21 }, (_, i) => ({
      name: `p${i}`,
      label: `F${i}`,
      secret: true,
    }));
    const asked = await router.run({
      sessionId: 's1',
      hubUrl: null,
      action: { op: 'flow_prompt', runId: 'run-12345678', flow: 'Many', placeholders },
    });
    expect(asked).toMatchObject({ ok: true });
    expect(secrets.promptView()!.fields).toHaveLength(21);
    const twenty = Object.fromEntries(placeholders.slice(0, 20).map((p) => [p.name, 'v']));
    secrets.answer(twenty);
    expect(secrets.promptState('run-12345678')).toBe('waiting');
    secrets.answer({ ...twenty, p20: 'v' });
    const status = await router.run({
      sessionId: 's1',
      hubUrl: null,
      action: { op: 'flow_prompt_status', runId: 'run-12345678' },
    });
    expect(status).toMatchObject({ ok: true, data: { state: 'ready' } });
    expect((status as any).data.held).toHaveLength(21);
    const tooMany = await router.run({
      sessionId: 's1',
      hubUrl: null,
      action: {
        op: 'flow_prompt',
        runId: 'run-87654321',
        flow: 'Too many',
        placeholders: Array.from({ length: FLOW_MAX_PLACEHOLDERS + 1 }, (_, i) => ({
          name: `q${i}`,
          label: 'x',
          secret: true,
        })),
      },
    });
    expect(tooMany).toMatchObject({ ok: false, code: 'bad_request' });
  });

  it('clears a multiple select, and refuses to clear a single one', () => {
    const dom = new JSDOM(
      `<select id="m" multiple><option value="a" selected>A</option><option value="b" selected>B</option></select><select id="s"><option value="a">A</option></select>`,
      { runScripts: 'outside-only' },
    );
    const w = dom.window as any;
    const choose = w.eval(`(${SELECT_OPTIONS})`);
    const m = w.document.getElementById('m');
    expect(choose.call(m, [], true)).toMatchObject({ ok: true, chosen: [] });
    expect(Array.from(m.selectedOptions)).toHaveLength(0);
    expect(choose.call(w.document.getElementById('s'), [], true)).toMatchObject({ ok: false });
  });
});

describe('toolbar navigations within a page', () => {
  it('records a hash route the person typed as its own step, not a redirect or an expected URL', async () => {
    const c = fakeCapture();
    let t = 1000;
    const rec = createFlowRecorder({
      capture: c.capture,
      folder: () => dir,
      agentHolds: () => false,
      onChange: () => {},
      now: () => t,
    });
    await rec.toggle({ id: 1, url: 'http://localhost:3000/#/home' });
    // Right after the start: without the typed mark this was taken as a redirect.
    t += 100;
    rec.noteTypedNavigation();
    c.emit(1, 'Page.navigatedWithinDocument', {
      frameId: 'F1',
      url: 'http://localhost:3000/#/settings',
    });
    // Right after a click: without the mark it became the click's expected URL.
    t += 100;
    c.page(1, { type: 'click', el: { tag: 'button', role: 'button', name: 'Save', roleCount: 1 } });
    t += 100;
    rec.noteTypedNavigation();
    c.emit(1, 'Page.navigatedWithinDocument', {
      frameId: 'F1',
      url: 'http://localhost:3000/#/about',
    });
    expect(rec.view().steps.map((s) => s.text)).toEqual([
      'Go to http://localhost:3000/#/home',
      'Go to http://localhost:3000/#/settings',
      'Click button "Save"',
      'Go to http://localhost:3000/#/about',
    ]);
    // The mark is used once: a redirect right after a typed navigation is the page's,
    // so the typed URL stays the step and replay follows the same redirect.
    t += 100;
    rec.noteTypedNavigation();
    c.emit(1, 'Page.frameNavigated', { frame: { id: 'F2', url: 'http://localhost:3000/old' } });
    t += 50;
    c.emit(1, 'Page.frameNavigated', { frame: { id: 'F3', url: 'http://localhost:3000/new' } });
    expect(rec.view().steps.at(-1)!.text).toBe('Go to http://localhost:3000/old');
    expect(rec.view().steps).toHaveLength(5);
    rec.dispose();
  });
});

describe('what the recorder learns from the browser', () => {
  const clickSave = (c: ReturnType<typeof fakeCapture>) =>
    c.page(1, { type: 'click', el: { tag: 'button', role: 'button', name: 'Save', roleCount: 1 } });

  it("follows only a popup the recorded tab opened, never a New tab or another tab's popup", async () => {
    const c = fakeCapture();
    const rec = createFlowRecorder({
      capture: c.capture,
      folder: () => dir,
      agentHolds: () => false,
      onChange: () => {},
    });
    await rec.toggle({ id: 1, url: 'http://localhost:3000/' });
    clickSave(c);
    await rec.tabCreated(3, null);
    await rec.tabCreated(4, 2);
    expect(rec.view().tabId).toBe(1);
    expect(rec.view().steps.at(-1)!.text).toBe('Click button "Save"');
    await rec.tabCreated(5, 1);
    expect(rec.view().tabId).toBe(5);
    expect(rec.view().steps.at(-1)!.text).toBe('Click button "Save" (opens a tab)');
    rec.dispose();
  });

  it("sets the recorder up again after the tab's connection is paused and resumed", async () => {
    const c = fakeCapture();
    c.setAttach(1, 'recording', 1);
    let t = 1000;
    const rec = createFlowRecorder({
      capture: c.capture,
      folder: () => dir,
      agentHolds: () => false,
      onChange: () => {},
      now: () => t,
    });
    await rec.toggle({ id: 1, url: 'http://localhost:3000/' });
    const bindings = () => c.commands.filter((x) => x.method === 'Runtime.addBinding').length;
    expect(bindings()).toBe(1);
    // A state event on the same live attachment changes nothing.
    await rec.connectionChanged(1);
    expect(bindings()).toBe(1);
    expect(c.watcherCount(1)).toBe(1);
    // Rec off: the session and all set up on it are gone; the bar says recording waits.
    c.setAttach(1, 'paused', 1);
    await rec.connectionChanged(1);
    expect(c.watcherCount(1)).toBe(0);
    expect(rec.view()).toMatchObject({
      state: 'recording',
      message: expect.stringContaining('Rec'),
    });
    // Rec on again: a new attachment, set up again, and the person's actions are recorded.
    c.setAttach(1, 'recording', 2);
    await rec.connectionChanged(1);
    expect(bindings()).toBe(2);
    expect(c.watcherCount(1)).toBe(1);
    t += 10_000;
    c.emit(1, 'Page.frameNavigated', { frame: { id: 'F1', url: 'http://localhost:3000/next' } });
    c.page(1, {
      type: 'input',
      el: {
        tag: 'input',
        type: 'text',
        role: 'textbox',
        label: 'Q',
        labelCount: 1,
        editable: true,
      },
      value: 'milk',
    });
    expect(rec.view().steps.map((s) => s.text)).toEqual([
      'Go to http://localhost:3000/',
      'Go to http://localhost:3000/next',
      'Fill textbox "Q" with "milk"',
    ]);
    rec.dispose();
  });
});

describe('dialogs while recording', () => {
  it("records the person's answer to a confirm, not an alert, on the step that opened it", async () => {
    const c = fakeCapture();
    const rec = createFlowRecorder({
      capture: c.capture,
      folder: () => dir,
      agentHolds: () => false,
      onChange: () => {},
    });
    await rec.toggle({ id: 1, url: 'http://localhost:3000/' });
    const click = (name: string) =>
      c.page(1, { type: 'click', el: { tag: 'button', role: 'button', name, roleCount: 1 } });
    click('Hello');
    c.emit(1, 'Page.javascriptDialogOpening', { type: 'alert', message: 'Hi' });
    c.emit(1, 'Page.javascriptDialogClosed', { result: true });
    click('Delete');
    c.emit(1, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'Delete?' });
    c.emit(1, 'Page.javascriptDialogClosed', { result: false });
    expect(rec.view().steps.map((s) => s.text)).toEqual([
      'Go to http://localhost:3000/',
      'Click button "Hello"',
      'Click button "Delete", dismissing its dialog',
    ]);
    click('Rename');
    c.emit(1, 'Page.javascriptDialogOpening', { type: 'prompt', message: 'Name?' });
    c.emit(1, 'Page.javascriptDialogClosed', { result: true, userInput: 'sk-SECRET-123' });
    expect(rec.view().steps.at(-1)!.text).toBe(
      'Click button "Rename", accepting its dialog with {name}',
    );
    // The answer is never kept: not in the bar, not in the saved file.
    expect(JSON.stringify(rec.view())).not.toContain('sk-SECRET-123');
    await rec.toggle(null);
    await rec.save('Rename');
    const saved = readFileSync(path.join(dir, '.agent-hub/flows/rename.json'), 'utf8');
    expect(saved).not.toContain('sk-SECRET-123');
    expect(saved).toContain('"dialogPlaceholder": "name"');
    rec.dispose();
  });
});

describe('prompt answers through the router', () => {
  it("hands the controller a prompt answer instead of the token, and refuses another run's token", async () => {
    const secrets = createFlowRunSecrets();
    secrets.deposit('run-12345678', { api_token: 'sk-SECRET-123' });
    const control = {
      run: vi.fn(
        async () => ({ ok: true, tab: null, data: { op: 'click', summary: 'ok' } }) as any,
      ),
    };
    const router = createDevtoolsRouter({
      inspector: { run: vi.fn() },
      resolve: () => ({
        browser: { state: () => ({ activeId: 1 }) } as any,
        control: control as any,
        folder: null,
        flowSecrets: secrets,
      }),
    });
    const click = (dialogText: string) => {
      const a = parseDevtoolsAction({ op: 'click', target: '#c', dialog: 'accept', dialogText });
      if (!a.ok) throw new Error(a.detail);
      return router.run({
        sessionId: 's1',
        hubUrl: null,
        action: JSON.parse(JSON.stringify(a.action)),
      });
    };
    await click(flowSecretToken('run-12345678', 'api_token'));
    const [sent, , , opts] = control.run.mock.calls[0] as any[];
    // Neither the token nor the value travels in the op; the value is released
    // only when the prompt opens.
    expect(sent).toMatchObject({ op: 'click' });
    expect(sent).not.toHaveProperty('dialogText');
    expect(JSON.stringify(sent)).not.toContain('sk-SECRET-123');
    expect(opts.promptAnswer('http://localhost:3000')).toEqual({ value: 'sk-SECRET-123' });
    expect(await click(flowSecretToken('run-other00', 'api_token'))).toMatchObject({
      ok: false,
      code: 'bad_request',
    });
    expect(control.run).toHaveBeenCalledTimes(1);
  });
});

describe('a file choice that finishes after the recording moved on', () => {
  const setup = (agent: { holds: boolean }) => {
    const c = fakeCapture();
    let resolve!: (paths: string[] | null) => void;
    const rec = createFlowRecorder({
      capture: c.capture,
      folder: () => dir,
      agentHolds: () => agent.holds,
      onChange: () => {},
      chooseFiles: () => new Promise((r) => (resolve = r)),
    });
    return { c, rec, choose: (paths: string[] | null) => resolve(paths) };
  };
  const setFiles = (c: ReturnType<typeof fakeCapture>) =>
    c.commands.filter((x) => x.method === 'DOM.setFileInputFiles');

  for (const [what, act] of [
    ['discard', (rec: any) => rec.discard()],
    ['stop', (rec: any) => rec.toggle(null)],
    ['an agent op taking the tab', (_rec: any, agent: { holds: boolean }) => (agent.holds = true)],
  ] as const) {
    it(`is dropped after ${what}`, async () => {
      writeFileSync(path.join(dir, 'a.png'), 'x');
      const agent = { holds: false };
      const t = setup(agent);
      await t.rec.toggle({ id: 1, url: 'http://localhost:3000/' });
      t.c.emit(1, 'Page.fileChooserOpened', { backendNodeId: 7, mode: 'selectSingle' });
      await new Promise((r) => setTimeout(r, 0));
      await act(t.rec, agent);
      t.choose([path.join(dir, 'a.png')]);
      for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
      expect(setFiles(t.c)).toEqual([]);
      t.rec.dispose();
    });
  }
});

describe('fields marked secret by a run', () => {
  it('read back only as a length, whatever is typed into them later', () => {
    const dom = new JSDOM('<input id="otp" type="text" value="123456">', {
      runScripts: 'outside-only',
    });
    const w = dom.window as any;
    const el = w.document.getElementById('otp');
    const read = w.eval(`(${READ_FIELD})`);
    expect(read.call(el)).toEqual({ value: '123456', chars: 6 });
    // jsdom has no -webkit-text-security (Chromium does, see the real-Chromium test);
    // the secret mark is what readback honors.
    w.eval(`(${MASK_SECRET_FIELD})`).call(el);
    el.value = '1234567';
    expect(read.call(el)).toEqual({ password: true, chars: 7 });
  });
});

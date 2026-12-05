import {
  readdirSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  existsSync,
} from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runDevtoolsReActStep, type DevtoolsDriveFn } from './devtools-react.js';
import { localDevtoolsSitePolicy } from './devtools-site-policy.js';
import { hubFlowValues, resolveWritablePath, writeInside } from './devtools-flows.js';
import type { BrowserDomainGate, BrowserGateResult } from '../browser-domain-policy.js';
import {
  parseDevtoolsAction,
  type DevtoolsAction,
  type DevtoolsResult,
  type DevtoolsTabInfo,
} from '../../shared/utils/devtoolsTool.js';
import {
  FLOW_SECRET_PREFIX,
  exportFlowAsPlaywright,
  serializeFlow,
  type FlowFile,
  type FlowStep,
} from '../../shared/utils/devtoolsFlows.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'flows-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const act = (raw: Record<string, unknown>): DevtoolsAction => {
  const r = parseDevtoolsAction(raw);
  if (!r.ok) throw new Error(r.detail);
  return r.action;
};

/** A seal as the desktop app writes one; Electron checks it, the server only passes it on. */
const SEAL = 'c2VhbGVkLWJ5LXRoZS1hcHAtZm9yLXRoaXMtc2l0ZQ';

const LOGIN: FlowFile = {
  schemaVersion: 1,
  name: 'Login',
  steps: [
    { action: 'navigate', url: 'http://localhost:3000/login' },
    {
      action: 'fill',
      target: {
        selectors: [
          { kind: 'label', value: 'Email' },
          { kind: 'name', tag: 'input', value: 'email' },
        ],
        desc: 'textbox "Email"',
      },
      value: 'ana@example.com',
    },
    {
      action: 'fill',
      target: { selectors: [{ kind: 'label', value: 'Password' }], desc: 'textbox "Password"' },
      placeholder: 'password',
      site: 'http://localhost:3000',
      siteSeal: SEAL,
    },
    {
      action: 'click',
      target: { selectors: [{ kind: 'role', role: 'button', name: 'Sign in' }] },
      expectUrl: '/home',
    },
  ],
};

function saveFlow(flow: FlowFile, slug = 'login') {
  mkdirSync(path.join(dir, '.agent-hub', 'flows'), { recursive: true });
  writeFileSync(path.join(dir, '.agent-hub', 'flows', `${slug}.json`), serializeFlow(flow));
}

function tab(url: string): DevtoolsTabInfo {
  return {
    id: 1,
    url,
    title: 't',
    active: true,
    loading: false,
    capture: { state: 'recording', since: 0 },
    documentOrigin: new URL(url).origin,
  };
}

type Answer = (a: Record<string, any>) => DevtoolsResult | undefined;

/** A debug browser on `url` that records every op; `answer` overrides replies. */
/**
 * `lands`: where the page is after an op, as a route on the same origin
 * (the click that signs in lands on /home). navigate goes to its URL.
 */
function browser(
  url = 'http://localhost:3000/login',
  answer?: Answer,
  lands: (a: Record<string, any>) => string | undefined = (a) =>
    a.op === 'click' && String(a.target).includes('Sign in') ? '/home' : undefined,
) {
  const calls: Array<Record<string, any>> = [];
  let promptPolls = 0;
  const held = new Set<string>();
  let prompted: string[] = [];
  const ok = (data: any): DevtoolsResult => ({ ok: true, tab: tab(url), data });
  const drive: DevtoolsDriveFn = vi.fn(async (_s, a) => {
    const action = a as Record<string, any>;
    calls.push(action);
    const custom = answer?.(action);
    if (custom) return custom;
    if (action.op === 'navigate') url = action.url;
    const to = lands(action);
    if (to) url = new URL(to, url).toString();
    switch (action.op) {
      case 'tabs':
        return ok({ op: 'tabs', tabs: [tab(url)] });
      case 'console':
      case 'errors':
      case 'network':
        return ok({ op: action.op, records: [], total: 0, dropped: 0, lastId: 40 });
      case 'screenshot':
        return ok({
          op: 'screenshot',
          mode: 'viewport',
          mime: 'image/png',
          width: 10,
          height: 10,
          imageBase64: 'aGk=',
          text: 'Sign in',
          textChars: 7,
        });
      case 'flow_prompt_status': {
        // Like Electron: values deposited, plus the prompt's once the person answered.
        promptPolls++;
        const ready = promptPolls >= 2;
        if (ready) for (const n of prompted) held.add(n);
        return ok({
          op: 'flow_internal',
          state: prompted.length ? (ready ? 'ready' : 'waiting') : 'none',
          held: [...held],
        });
      }
      case 'flow_secrets':
        for (const k of Object.keys(action.values ?? {})) held.add(k);
        return ok({ op: 'flow_internal', held: [...held] });
      case 'flow_prompt':
        prompted = (action.placeholders ?? []).map((p: { name: string }) => p.name);
        return ok({ op: 'flow_internal', state: 'waiting' });
      case 'flow_end':
        held.clear();
        return ok({ op: 'flow_internal' });
      default:
        return ok({ op: action.op, summary: `did ${action.op}` });
    }
  });
  return { drive, calls, ops: () => calls.map((c) => c.op) };
}

function deps(drive: DevtoolsDriveFn, extra: Record<string, unknown> = {}) {
  const audit = vi.fn();
  return {
    audit,
    deps: {
      context: { drive },
      audit,
      saveScreenshot: () => ['Screenshot saved: /tmp/shot.png'],
      flows: { worktree: dir, ...extra },
      ...(extra.sitePolicy ? { sitePolicy: extra.sitePolicy as any } : {}),
    },
  };
}

const sleepless = { sleep: async () => {} };

describe('flow_list, flow_show and flow_edit', () => {
  it('lists valid and invalid flow files', async () => {
    saveFlow(LOGIN);
    writeFileSync(path.join(dir, '.agent-hub', 'flows', 'broken.json'), '{"schemaVersion":1}');
    const { deps: d } = deps(browser().drive);
    const out = await runDevtoolsReActStep('s-1', act({ op: 'flow_list' }), d);
    expect(out.hostExit).toBe(0);
    expect(out.markdown).toContain('"Login" (login.json): 4 step(s), asks for {password}');
    expect(out.markdown).toContain('broken.json: INVALID');
  });

  it('works without a Code mode window', async () => {
    saveFlow(LOGIN);
    const out = await runDevtoolsReActStep('s-1', act({ op: 'flow_show', name: 'login' }), {
      context: null,
      audit: vi.fn(),
      flows: { worktree: dir },
    });
    expect(out.hostExit).toBe(0);
    expect(out.markdown).toContain('4. Click role button "Sign in", then /home');
    expect(out.markdown).toContain('selectors: label "Email" | input[name="email"]');
  });

  it('saves an edit and refuses one that breaks the flow', async () => {
    saveFlow(LOGIN);
    const { deps: d } = deps(browser().drive);
    const out = await runDevtoolsReActStep(
      's-1',
      act({ op: 'flow_edit', name: 'Login', remove: [2], description: 'Signs in' }),
      d,
    );
    expect(out.hostExit).toBe(0);
    const file = JSON.parse(readFileSync(path.join(dir, '.agent-hub/flows/login.json'), 'utf8'));
    expect(file.steps).toHaveLength(3);
    expect(file.description).toBe('Signs in');
    const bad = await runDevtoolsReActStep(
      's-1',
      act({ op: 'flow_edit', name: 'Login', replace: { step: 1, with: { action: 'click' } } }),
      d,
    );
    expect(bad.hostExit).toBe(1);
    expect(bad.markdown).toContain('Nothing was saved');
  });
});

describe('flow_run', () => {
  it('runs every step through the control ops and reports success in one line', async () => {
    saveFlow(LOGIN);
    const b = browser();
    const { deps: d } = deps(b.drive, {
      credentialValues: () => ({ ok: true, values: { Password: 'hunter2' } }),
    });
    const out = await runDevtoolsReActStep(
      's-1',
      act({ op: 'flow_run', name: 'Login', credentials: 'login-creds' }),
      { ...d, ...sleepless } as any,
    );
    expect(out.hostExit).toBe(0);
    expect(out.markdown).toMatch(/^Flow "Login" passed: 4 step\(s\) in \d+\.\d s\.$/);
    const acted = b.calls.filter((c) => !['tabs', 'console', 'errors', 'network'].includes(c.op));
    expect(acted.map((c) => c.op)).toEqual([
      'flow_secrets',
      // Every needed value is confirmed held before the first step.
      'flow_prompt_status',
      'navigate',
      'type',
      'type',
      'click',
      'flow_end',
    ]);
    // The value goes to Electron once, for the run; the type op carries only a token.
    expect(acted[0].values).toEqual({ password: 'hunter2' });
    expect(acted[3].text).toBe('ana@example.com');
    expect(acted[4].text.startsWith(FLOW_SECRET_PREFIX)).toBe(true);
    expect(acted[4].text).not.toContain('hunter2');
    // The expected route is checked on the tab itself, not through a substring wait.
    expect(b.calls.at(-2)!.op).toBe('tabs');
  });

  it('never puts a placeholder value in the observation or the audit log', async () => {
    saveFlow(LOGIN);
    const b = browser();
    const { deps: d, audit } = deps(b.drive, {
      credentialValues: () => ({ ok: true, values: { password: 'hunter2' } }),
    });
    const out = await runDevtoolsReActStep(
      's-1',
      act({ op: 'flow_run', name: 'Login', credentials: 'c' }),
      { ...d, ...sleepless } as any,
    );
    expect(out.markdown).not.toContain('hunter2');
    expect(JSON.stringify(audit.mock.calls)).not.toContain('hunter2');
  });

  it('asks the person in the Browser view when no credentials are given', async () => {
    saveFlow(LOGIN);
    const b = browser();
    const { deps: d } = deps(b.drive, sleepless);
    const out = await runDevtoolsReActStep('s-1', act({ op: 'flow_run', name: 'Login' }), d as any);
    expect(out.hostExit).toBe(0);
    const prompt = b.calls.find((c) => c.op === 'flow_prompt');
    expect(prompt).toMatchObject({
      flow: 'Login',
      placeholders: [{ name: 'password', label: 'textbox "Password"' }],
    });
    // Two polls until answered, then the check that every value is held.
    expect(b.ops().filter((o) => o === 'flow_prompt_status')).toHaveLength(3);
  });

  it('does not start when the person cancels the prompt', async () => {
    saveFlow(LOGIN);
    const b = browser(undefined, (a) =>
      a.op === 'flow_prompt_status'
        ? { ok: true, tab: null, data: { op: 'flow_internal', state: 'cancelled' } }
        : undefined,
    );
    const { deps: d } = deps(b.drive, sleepless);
    const out = await runDevtoolsReActStep('s-1', act({ op: 'flow_run', name: 'Login' }), d as any);
    expect(out.hostExit).toBe(1);
    expect(out.markdown).toContain('the person cancelled the prompt');
    expect(b.ops()).not.toContain('navigate');
    expect(b.ops()).toContain('flow_end');
  });

  it('reports a missing element with the fallbacks tried, a screenshot, console and network', async () => {
    saveFlow(LOGIN);
    const b = browser(undefined, (a) => {
      if (a.op === 'type' && !String(a.text).startsWith(FLOW_SECRET_PREFIX)) {
        return {
          ok: false,
          op: 'type',
          code: 'no_match',
          error: `Nothing matches ${a.target}. Nearest: input#mail "E-mail"`,
        };
      }
      if (a.op === 'console' && a.since) {
        return {
          ok: true,
          tab: tab('http://localhost:3000/login'),
          data: {
            op: 'console',
            records: [
              {
                kind: 'console',
                id: 41,
                ts: Date.now(),
                level: 'error',
                source: 'console-api',
                type: 'error',
                text: 'TypeError: form is undefined',
                url: null,
                stack: null,
                contextOrigin: 'http://localhost:3000',
              } as any,
            ],
            total: 1,
            dropped: 0,
            lastId: 41,
          },
        };
      }
      return undefined;
    });
    const { deps: d } = deps(b.drive, {
      credentialValues: () => ({ ok: true, values: { password: 'x' } }),
    });
    const out = await runDevtoolsReActStep(
      's-1',
      act({ op: 'flow_run', name: 'Login', credentials: 'c' }),
      { ...d, ...sleepless } as any,
    );
    expect(out.hostExit).toBe(1);
    expect(out.hostDetail).toBe('not_found');
    expect(out.markdown).toContain('failed at step 2');
    expect(out.markdown).toContain('Why: not found. Nothing matches');
    expect(out.markdown).toContain('Nearest: input#mail "E-mail"');
    expect(out.markdown).toContain('Tried: label "Email"; input[name="email"]');
    expect(out.markdown).toContain('1. ok');
    expect(out.markdown).toContain('2. FAILED');
    expect(out.markdown).toContain('Screenshot saved: /tmp/shot.png');
    expect(out.markdown).toContain('TypeError: form is undefined');
    expect(out.markdown).toContain('### Failed requests since the run started');
    // The capture reads start after where the run began.
    const consoleRead = b.calls.filter((c) => c.op === 'console').at(-1)!;
    expect(consoleRead.since).toEqual({ id: 40 });
    expect(b.ops()).toContain('flow_end');
  });

  it('reports a navigation that did not happen', async () => {
    saveFlow(LOGIN);
    // The click does not leave /login.
    const b = browser(undefined, undefined, () => undefined);
    const { deps: d } = deps(b.drive, {
      credentialValues: () => ({ ok: true, values: { password: 'x' } }),
    });
    const out = await runDevtoolsReActStep(
      's-1',
      act({ op: 'flow_run', name: 'Login', credentials: 'c' }),
      { ...d, ...sleepless } as any,
    );
    expect(out.hostDetail).toBe('navigation');
    expect(out.markdown).toContain('failed at step 4');
    expect(out.markdown).toContain('did not reach /home');
  });

  it('replays check and uncheck as the state to reach, not a toggle', async () => {
    saveFlow({
      schemaVersion: 1,
      name: 'Prefs',
      steps: [
        { action: 'check', target: { selectors: [{ kind: 'label', value: 'Done' }] } },
        { action: 'uncheck', target: { selectors: [{ kind: 'label', value: 'Spam' }] } },
      ],
    });
    const b = browser();
    const { deps: d } = deps(b.drive);
    const out = await runDevtoolsReActStep('s-1', act({ op: 'flow_run', name: 'Prefs' }), d as any);
    expect(out.hostExit).toBe(0);
    expect(b.calls.filter((c) => c.op === 'click').map((c) => [c.target, c.ensure])).toEqual([
      [expect.stringContaining('="Done"'), 'checked'],
      [expect.stringContaining('="Spam"'), 'unchecked'],
    ]);
  });

  it('follows the tab an Enter opens and runs the next steps on it', async () => {
    saveFlow({
      schemaVersion: 1,
      name: 'Help',
      steps: [
        {
          action: 'press',
          key: 'Enter',
          target: { selectors: [{ kind: 'text', value: 'Help' }] },
          popup: true,
        },
        { action: 'click', target: { selectors: [{ kind: 'text', value: 'Search' }] } },
      ],
    });
    let pressed = false;
    const b = browser(undefined, (a) => {
      if (a.op === 'press') pressed = true;
      if (a.op !== 'tabs') return undefined;
      const t = (id: number) => ({
        ...tab('http://localhost:3000/'),
        id,
        ...(id !== 1 ? { openerId: 1 } : {}),
      });
      const tabs = pressed ? [t(1), t(4)] : [t(1)];
      return { ok: true, tab: tabs[0], data: { op: 'tabs', tabs } };
    });
    const { deps: d } = deps(b.drive);
    const out = await runDevtoolsReActStep('s-1', act({ op: 'flow_run', name: 'Help' }), d as any);
    expect(out.hostExit).toBe(0);
    expect(b.calls.find((c) => c.op === 'switch_tab')).toMatchObject({ tab: 4 });
    expect(b.calls.filter((c) => c.op === 'click').at(-1)).toMatchObject({ tab: 4 });
  });

  it('compares hash and query routes whole: a page left on another route fails', async () => {
    const flow = (expectUrl: string): FlowFile => ({
      schemaVersion: 1,
      name: 'Spa',
      steps: [
        { action: 'navigate', url: 'http://localhost:3000/#/login' },
        { action: 'click', target: { selectors: [{ kind: 'text', value: 'Go' }] }, expectUrl },
      ],
    });
    const run = async (expectUrl: string, landsOn: string | undefined) => {
      saveFlow(flow(expectUrl), 'spa');
      const b = browser('http://localhost:3000/#/login', undefined, (a) =>
        a.op === 'click' ? landsOn : undefined,
      );
      const { deps: d } = deps(b.drive, sleepless);
      return runDevtoolsReActStep('s-1', act({ op: 'flow_run', name: 'Spa' }), d as any);
    };
    expect((await run('/#/home', '/#/home')).hostExit).toBe(0);
    const stayed = await run('/#/home', undefined);
    expect(stayed.hostDetail).toBe('navigation');
    expect(stayed.markdown).toContain('did not reach /#/home');
    expect((await run('/search?q=milk', '/search?q=milk')).hostExit).toBe(0);
    // The page really reaches the URL with its secret parameter, which the recording dropped.
    expect((await run('/search?q=milk', '/search?q=milk&code=abc')).hostExit).toBe(0);
    expect((await run('/search?q=milk', '/search?q=eggs')).hostDetail).toBe('navigation');
  });

  it('replays a recorded select by exact option value', async () => {
    saveFlow({
      schemaVersion: 1,
      name: 'Size',
      steps: [
        {
          action: 'select',
          target: { selectors: [{ kind: 'label', value: 'Size' }] },
          values: ['b'],
          labels: ['Same'],
        },
        {
          action: 'select',
          target: { selectors: [{ kind: 'label', value: 'Country' }] },
          values: ['France'],
        },
      ],
    });
    const b = browser();
    const { deps: d } = deps(b.drive);
    const out = await runDevtoolsReActStep('s-1', act({ op: 'flow_run', name: 'Size' }), d as any);
    expect(out.hostExit).toBe(0);
    const selects = b.calls.filter((c) => c.op === 'select');
    expect(selects[0]).toMatchObject({ values: ['b'], exact: true });
    expect(selects[1].exact).toBeUndefined();
  });

  it('waits for a popup the page opens after async work', async () => {
    saveFlow({
      schemaVersion: 1,
      name: 'Late',
      steps: [
        {
          action: 'click',
          target: { selectors: [{ kind: 'text', value: 'Open' }] },
          popup: true,
        },
      ],
    });
    let clicked = false;
    let tabsAfter = 0;
    const b = browser(undefined, (a) => {
      if (a.op === 'click') clicked = true;
      if (a.op !== 'tabs') return undefined;
      const t = (id: number) => ({
        ...tab('http://localhost:3000/'),
        id,
        ...(id !== 1 ? { openerId: 1 } : {}),
      });
      // The new tab appears on the third look after the click.
      const tabs = clicked && ++tabsAfter >= 3 ? [t(1), t(5)] : [t(1)];
      return { ok: true, tab: tabs[0], data: { op: 'tabs', tabs } };
    });
    const { deps: d } = deps(b.drive, sleepless);
    const out = await runDevtoolsReActStep('s-1', act({ op: 'flow_run', name: 'Late' }), d as any);
    expect(out.hostExit).toBe(0);
    expect(b.calls.find((c) => c.op === 'switch_tab')).toMatchObject({ tab: 5 });
  });

  it('keeps every step on the tab the run started on, whatever tab becomes active', async () => {
    saveFlow({
      schemaVersion: 1,
      name: 'Pinned',
      steps: [
        { action: 'click', target: { selectors: [{ kind: 'text', value: 'One' }] } },
        { action: 'click', target: { selectors: [{ kind: 'text', value: 'Two' }] } },
      ],
    });
    let clicks = 0;
    const b = browser(undefined, (a) => {
      if (a.op === 'click') clicks++;
      if (a.op !== 'tabs') return undefined;
      // After the first click the person makes tab 2 active.
      const t = (id: number, active: boolean) => ({ ...tab('http://localhost:3000/'), id, active });
      const tabs = clicks ? [t(1, false), t(2, true)] : [t(1, true), t(2, false)];
      return { ok: true, tab: tabs[0], data: { op: 'tabs', tabs } };
    });
    const { deps: d } = deps(b.drive);
    const out = await runDevtoolsReActStep(
      's-1',
      act({ op: 'flow_run', name: 'Pinned' }),
      d as any,
    );
    expect(out.hostExit).toBe(0);
    expect(b.calls.filter((c) => c.op === 'click').map((c) => c.tab)).toEqual([1, 1]);
  });

  it('reports an unexpected error as a failed run and still ends it', async () => {
    saveFlow(LOGIN);
    const b = browser(undefined, (a) => {
      if (a.op === 'click') throw new Error('IPC gone');
      return undefined;
    });
    const { deps: d } = deps(b.drive, {
      credentialValues: () => ({ ok: true, values: { password: 'x' } }),
    });
    const out = await runDevtoolsReActStep(
      's-1',
      act({ op: 'flow_run', name: 'Login', credentials: 'c' }),
      d as any,
    );
    expect(out.hostExit).toBe(1);
    expect(out.markdown).toContain('IPC gone');
    expect(b.ops().at(-1)).toBe('flow_end');
    expect(b.ops().filter((o) => o === 'flow_end')).toHaveLength(1);
  });

  it('does not start when a needed value is not held, before any step runs', async () => {
    saveFlow(LOGIN);
    const b = browser(undefined, (a) =>
      a.op === 'flow_prompt_status'
        ? { ok: true, tab: null, data: { op: 'flow_internal', state: 'ready', held: [] } }
        : undefined,
    );
    const { deps: d } = deps(b.drive, sleepless);
    const out = await runDevtoolsReActStep('s-1', act({ op: 'flow_run', name: 'Login' }), d as any);
    expect(out.hostDetail).toBe('no_values');
    expect(out.markdown).toContain('no value is held for {password}');
    expect(b.ops()).not.toContain('navigate');
    expect(b.ops().at(-1)).toBe('flow_end');
  });

  it('replays a cleared multiple select as an empty selection', async () => {
    saveFlow({
      schemaVersion: 1,
      name: 'Tags',
      steps: [
        {
          action: 'select',
          target: { selectors: [{ kind: 'label', value: 'Tags' }] },
          values: [],
          labels: [],
        },
      ],
    });
    const b = browser();
    const { deps: d } = deps(b.drive);
    const out = await runDevtoolsReActStep('s-1', act({ op: 'flow_run', name: 'Tags' }), d as any);
    expect(out.hostExit).toBe(0);
    expect(b.calls.find((c) => c.op === 'select')).toMatchObject({ values: [], exact: true });
  });

  it("follows only the tab the run's tab opened, never an unrelated new tab", async () => {
    saveFlow({
      schemaVersion: 1,
      name: 'Opener',
      steps: [
        {
          action: 'click',
          target: { selectors: [{ kind: 'text', value: 'Open' }] },
          popup: true,
        },
        { action: 'click', target: { selectors: [{ kind: 'text', value: 'Inside' }] } },
      ],
    });
    const run = async (popupAppears: boolean) => {
      let clicked = false;
      let looks = 0;
      const b = browser(undefined, (a) => {
        if (a.op === 'click') clicked = true;
        if (a.op !== 'tabs') return undefined;
        const t = (id: number, openerId?: number) => ({
          ...tab('http://localhost:3000/'),
          id,
          ...(openerId ? { openerId } : {}),
        });
        // The person opens tab 8 (higher id, no opener) first; the popup (6) comes later.
        const tabs = [t(1)];
        if (clicked) tabs.push(t(8));
        if (clicked && popupAppears && ++looks >= 2) tabs.push(t(6, 1));
        return { ok: true, tab: tabs[0], data: { op: 'tabs', tabs } };
      });
      const { deps: d } = deps(b.drive, sleepless);
      const out = await runDevtoolsReActStep(
        's-1',
        act({ op: 'flow_run', name: 'Opener' }),
        d as any,
      );
      return { out, b };
    };
    const ok = await run(true);
    expect(ok.out.hostExit).toBe(0);
    expect(ok.b.calls.find((c) => c.op === 'switch_tab')).toMatchObject({ tab: 6 });
    expect(ok.b.calls.filter((c) => c.op === 'click').at(-1)).toMatchObject({ tab: 6 });
    // Only the unrelated tab appears: the popup step fails instead of moving there.
    const none = await run(false);
    expect(none.out.hostDetail).toBe('navigation');
    expect(none.out.markdown).toContain('expected to open a new tab from tab 1');
    expect(none.b.calls.find((c) => c.op === 'switch_tab')).toBeUndefined();
  });

  it('fails the popup step when switching to the popup fails', async () => {
    saveFlow({
      schemaVersion: 1,
      name: 'Gone',
      steps: [
        {
          action: 'click',
          target: { selectors: [{ kind: 'text', value: 'Open' }] },
          popup: true,
        },
      ],
    });
    let clicked = false;
    const b = browser(undefined, (a) => {
      if (a.op === 'click') clicked = true;
      if (a.op === 'switch_tab') {
        return { ok: false, op: 'switch_tab', code: 'no_tab', error: 'No tab 6: it closed.' };
      }
      if (a.op !== 'tabs') return undefined;
      const t = (id: number, openerId?: number) => ({
        ...tab('http://localhost:3000/'),
        id,
        ...(openerId ? { openerId } : {}),
      });
      const tabs = clicked ? [t(1), t(6, 1)] : [t(1)];
      return { ok: true, tab: tabs[0], data: { op: 'tabs', tabs } };
    });
    const { deps: d } = deps(b.drive, sleepless);
    const out = await runDevtoolsReActStep('s-1', act({ op: 'flow_run', name: 'Gone' }), d as any);
    expect(out.hostExit).toBe(1);
    expect(out.markdown).toContain('failed at step 1');
    expect(out.markdown).toContain('No tab 6: it closed.');
    expect(out.markdown).not.toContain('passed');
  });

  it('fails a step whose action stopped at an unanswered confirm, and replays a recorded answer', async () => {
    const run = async (steps: FlowStep[]) => {
      saveFlow({ schemaVersion: 1, name: 'Delete', steps }, 'delete');
      const b = browser(undefined, (a) =>
        (a.op === 'click' || a.op === 'press') && !a.dialog
          ? {
              ok: true,
              tab: tab('http://localhost:3000/'),
              data: {
                op: a.op,
                summary: `did ${a.op}`,
                dialog: { type: 'confirm', message: 'Delete?', url: 'http://localhost:3000/' },
              },
            }
          : undefined,
      );
      const { deps: d } = deps(b.drive);
      const out = await runDevtoolsReActStep(
        's-1',
        act({ op: 'flow_run', name: 'Delete' }),
        d as any,
      );
      return { out, b };
    };
    const del = { selectors: [{ kind: 'text' as const, value: 'Delete' }] };
    const clicked = await run([{ action: 'click', target: del }]);
    expect(clicked.out.hostExit).toBe(1);
    expect(clicked.out.hostDetail).toBe('dialog');
    expect(clicked.out.markdown).toContain('failed at step 1');
    expect(clicked.out.markdown).toContain('Delete?');
    expect(clicked.out.markdown).not.toContain('passed');
    // A targetless key press goes through the same check.
    const pressed = await run([{ action: 'press', key: 'Enter' }]);
    expect(pressed.out.hostDetail).toBe('dialog');
    // Recorded with the person's answer: the op carries it and the step completes.
    const answered = await run([{ action: 'click', target: del, dialog: 'accept' }]);
    expect(answered.out.hostExit).toBe(0);
    expect(answered.b.calls.find((c) => c.op === 'click')).toMatchObject({ dialog: 'accept' });
  });

  it("asks for a prompt's answer at run time and never shows it", async () => {
    const token = (sealed: boolean): FlowFile => ({
      schemaVersion: 1,
      name: 'Token',
      steps: [
        {
          action: 'click',
          target: { selectors: [{ kind: 'text', value: 'Connect' }] },
          dialog: 'accept',
          dialogPlaceholder: 'api_token',
          ...(sealed ? { dialogSite: 'http://localhost:3000', dialogSiteSeal: SEAL } : {}),
        },
      ],
    });
    saveFlow(token(true), 'token');
    const b = browser();
    const { deps: d, audit } = deps(b.drive, {
      credentialValues: () => ({ ok: true, values: { api_token: 'sk-SECRET-123' } }),
      ...sleepless,
    });
    const out = await runDevtoolsReActStep(
      's-1',
      act({ op: 'flow_run', name: 'Token', credentials: 'c' }),
      d as any,
    );
    expect(out.hostExit).toBe(0);
    const click = b.calls.find((c) => c.op === 'click')!;
    expect(click.dialog).toBe('accept');
    expect(click.dialogText.startsWith(FLOW_SECRET_PREFIX)).toBe(true);
    // A prompt answer sealed to its page takes the stored value, bound to that page.
    expect(b.calls.find((c) => c.op === 'flow_secrets')).toMatchObject({
      values: { api_token: 'sk-SECRET-123' },
      bindings: { api_token: [{ site: 'http://localhost:3000', seal: SEAL }] },
    });
    expect(b.ops()).not.toContain('flow_prompt');
    expect(out.markdown).not.toContain('sk-SECRET-123');
    expect(JSON.stringify(audit.mock.calls)).not.toContain('sk-SECRET-123');

    // Without a sealed page the person types it instead.
    saveFlow(token(false), 'token');
    b.calls.length = 0;
    const unsealed = await runDevtoolsReActStep(
      's-1',
      act({ op: 'flow_run', name: 'Token', credentials: 'c' }),
      d as any,
    );
    expect(unsealed.hostExit).toBe(0);
    expect(b.calls.find((c) => c.op === 'flow_secrets')).toBeUndefined();
    expect(b.calls.find((c) => c.op === 'flow_prompt')).toMatchObject({
      placeholders: [{ name: 'api_token' }],
    });
    expect(unsealed.markdown).not.toContain('sk-SECRET-123');
  });

  it('starts from a step and moves the flow origin to baseUrl', async () => {
    saveFlow({
      ...LOGIN,
      steps: [
        { action: 'navigate', url: 'http://localhost:3000/login' },
        { action: 'navigate', url: 'http://localhost:3000/home?tab=2' },
        { action: 'navigate', url: 'https://example.com/docs' },
      ],
    });
    const b = browser();
    const { deps: d } = deps(b.drive);
    const out = await runDevtoolsReActStep(
      's-1',
      act({ op: 'flow_run', name: 'Login', from: 2, baseUrl: 'http://localhost:5173' }),
      d as any,
    );
    expect(out.hostExit).toBe(0);
    expect(b.calls.filter((c) => c.op === 'navigate').map((c) => c.url)).toEqual([
      'http://localhost:5173/home?tab=2',
      'https://example.com/docs',
    ]);
  });

  it('applies the site policy to each step: an ask site raises an approval per input step', async () => {
    saveFlow({
      schemaVersion: 1,
      name: 'Remote',
      steps: [
        { action: 'navigate', url: 'https://ask.example.com/a' },
        { action: 'click', target: { selectors: [{ kind: 'text', value: 'One' }] } },
        { action: 'click', target: { selectors: [{ kind: 'text', value: 'Two' }] } },
      ],
    });
    const asked: string[] = [];
    let approve = true;
    const gate = (async (req: any): Promise<BrowserGateResult> => {
      if (!req.gated) return { proceed: true, host: 'ask.example.com' };
      asked.push(req.description ?? req.url);
      return approve
        ? { proceed: true, host: 'ask.example.com' }
        : {
            proceed: false,
            markdown: '## denied',
            hostDetail: 'approval_denied',
            summary: '',
            halt: 'denied',
          };
    }) as BrowserDomainGate;
    gate.blockedBy = () => null;
    const b = browser('https://ask.example.com/a');
    const { deps: d } = deps(b.drive, { sitePolicy: localDevtoolsSitePolicy(gate) });
    const out = await runDevtoolsReActStep(
      's-1',
      act({ op: 'flow_run', name: 'Remote' }),
      d as any,
    );
    expect(out.hostExit).toBe(0);
    expect(asked).toHaveLength(2);
    // Denied on the first click: the run stops there and reads nothing more.
    asked.length = 0;
    approve = false;
    b.calls.length = 0;
    const denied = await runDevtoolsReActStep(
      's-1',
      act({ op: 'flow_run', name: 'Remote' }),
      d as any,
    );
    expect(denied.hostExit).toBe(1);
    expect(denied.haltRemaining).toBe('denied');
    expect(denied.markdown).toContain('failed at step 2');
    expect(asked).toHaveLength(1);
    expect(b.ops()).not.toContain('screenshot');
    expect(b.calls.filter((c) => c.op === 'click')).toHaveLength(0);
  });
});

describe('flow_run placeholder values from stored sources', () => {
  const SECRET = 'S3cret-from-store!';
  const REMOTE: FlowFile = {
    schemaVersion: 1,
    name: 'Bank',
    steps: [
      { action: 'navigate', url: 'https://bank.example.com/login' },
      {
        action: 'fill',
        target: { selectors: [{ kind: 'label', value: 'User' }] },
        placeholder: 'user',
        site: 'https://bank.example.com',
        siteSeal: SEAL,
      },
      {
        action: 'fill',
        target: { selectors: [{ kind: 'label', value: 'Password' }] },
        placeholder: 'password',
        site: 'https://bank.example.com',
        siteSeal: SEAL,
      },
    ],
    sources: { password: { skill: 'bank', key: 'BANK_PASSWORD' } },
  };

  /** Every string the run produced that anyone but Electron's flow_secrets could see. */
  function visible(out: { markdown: string }, audit: { mock: { calls: unknown[] } }, b: any) {
    const flows = path.join(dir, '.agent-hub', 'flows');
    const files = existsSync(flows)
      ? readdirSync(flows).map((f) => readFileSync(path.join(flows, f), 'utf8'))
      : [];
    return [
      out.markdown,
      JSON.stringify(audit.mock.calls),
      JSON.stringify(b.calls.filter((c: any) => c.op !== 'flow_secrets')),
      ...files,
    ].join('\n');
  }

  function allowAll(asked: any[] = []) {
    const gate = (async (req: any): Promise<BrowserGateResult> => {
      asked.push(req);
      return { proceed: true, host: 'bank.example.com' };
    }) as BrowserDomainGate;
    gate.blockedBy = () => null;
    return localDevtoolsSitePolicy(gate);
  }

  it('takes a skill credential and a request field, holds them with their sealed site, and never shows them', async () => {
    saveFlow(REMOTE, 'bank');
    const b = browser('https://bank.example.com/login');
    const skills = vi.fn(() => ({ ok: true as const, values: { 'bank/BANK_PASSWORD': SECRET } }));
    const asked: any[] = [];
    const { deps: d, audit } = deps(b.drive, {
      credentialValues: () => ({ ok: true, values: { username: 'ana' } }),
      skillCredentialValues: skills,
      sitePolicy: allowAll(asked),
      ...sleepless,
    });
    const out = await runDevtoolsReActStep(
      's-1',
      act({
        op: 'flow_run',
        name: 'Bank',
        credentials: 'req-1',
        sources: { user: { field: 'username' } },
      }),
      { ...d, ...sleepless } as any,
    );
    expect(out.hostExit).toBe(0);
    expect(skills).toHaveBeenCalledWith([{ skill: 'bank', key: 'BANK_PASSWORD' }]);
    const deposit = b.calls.find((c) => c.op === 'flow_secrets')!;
    expect(deposit.values).toEqual({ user: 'ana', password: SECRET });
    expect(deposit.bindings).toEqual({
      user: [{ site: 'https://bank.example.com', seal: SEAL }],
      password: [{ site: 'https://bank.example.com', seal: SEAL }],
    });
    // The person approves each stored value on a site off loopback; the card names the source.
    const secretAsks = asked.filter((r) => r.op === 'devtools_flow_secret');
    expect(secretAsks.map((r) => r.description)).toEqual([
      'Flow "Bank" types credential request field "username" as {user} into a field on https://bank.example.com',
      'Flow "Bank" types skill credential bank/BANK_PASSWORD as {password} into a field on https://bank.example.com',
    ]);
    expect(secretAsks.every((r) => r.askUnlessAllowed)).toBe(true);
    expect(b.ops()).not.toContain('flow_prompt');
    expect(visible(out, audit, b)).not.toContain(SECRET);
    expect(visible(out, audit, b)).not.toContain('ana"');
  });

  it('stops before anything is typed when the person denies a stored secret', async () => {
    saveFlow(REMOTE, 'bank');
    const b = browser('https://bank.example.com/login');
    const gate = (async (req: any): Promise<BrowserGateResult> =>
      req.op === 'devtools_flow_secret'
        ? {
            proceed: false,
            markdown: '## denied',
            hostDetail: 'approval_denied',
            summary: '',
            halt: 'denied',
          }
        : { proceed: true, host: 'bank.example.com' }) as BrowserDomainGate;
    gate.blockedBy = () => null;
    const { deps: d } = deps(b.drive, {
      skillCredentialValues: () => ({ ok: true, values: { 'bank/BANK_PASSWORD': SECRET } }),
      sitePolicy: localDevtoolsSitePolicy(gate),
    });
    const out = await runDevtoolsReActStep('s-1', act({ op: 'flow_run', name: 'Bank' }), {
      ...d,
      ...sleepless,
    } as any);
    expect(out.hostExit).toBe(1);
    expect(out.haltRemaining).toBe('denied');
    expect(b.ops()).not.toContain('flow_secrets');
    expect(b.ops()).not.toContain('type');
    expect(b.ops().at(-1)).toBe('flow_end');
  });

  it.each([
    [
      'an undeclared key',
      {
        ok: false,
        code: 'undeclared',
        error: 'Skill "bank" does not declare the credential BANK_PASSWORD.',
      },
      'credentials_undeclared',
      'BANK_PASSWORD',
    ],
    [
      'a key with no stored value',
      { ok: false, code: 'not_stored', error: 'No value is stored for bank/BANK_PASSWORD.' },
      'credentials_not_stored',
      'bank/BANK_PASSWORD',
    ],
    [
      'a refusal for another owner',
      { ok: false, code: 'refused', error: 'Only the session owner can read its secrets.' },
      'credentials_refused',
      'session owner',
    ],
  ])('fails on %s, naming it, and never runs with an empty value', async (_n, r, detail, named) => {
    saveFlow(REMOTE, 'bank');
    const b = browser('https://bank.example.com/login');
    const { deps: d } = deps(b.drive, {
      skillCredentialValues: () => r,
      sitePolicy: allowAll(),
    });
    const out = await runDevtoolsReActStep('s-1', act({ op: 'flow_run', name: 'Bank' }), {
      ...d,
      ...sleepless,
    } as any);
    expect(out.hostExit).toBe(1);
    expect(out.hostDetail).toBe(detail);
    expect(out.markdown).toContain(named);
    expect(b.ops()).not.toContain('flow_secrets');
    expect(b.ops()).not.toContain('flow_prompt');
    expect(b.ops()).not.toContain('type');
  });

  it.each([
    ['missing', 'Credential request "gone" has not been submitted for this session.'],
    ['expired', 'Credential request "gone" expired.'],
  ])('fails on a %s credential request', async (code, error) => {
    saveFlow(LOGIN);
    const b = browser();
    const { deps: d } = deps(b.drive, {
      credentialValues: () => ({ ok: false, code, error }),
    });
    const out = await runDevtoolsReActStep(
      's-1',
      act({ op: 'flow_run', name: 'Login', credentials: 'gone' }),
      { ...d, ...sleepless } as any,
    );
    expect(out.hostExit).toBe(1);
    expect(out.hostDetail).toBe(`credentials_${code}`);
    expect(out.markdown).toContain(error);
    expect(b.ops()).not.toContain('type');
  });

  it('asks the person, saying the Hub needs updating, when the Hub is too old', async () => {
    saveFlow(REMOTE, 'bank');
    const b = browser('https://bank.example.com/login');
    const { deps: d } = deps(b.drive, {
      skillCredentialValues: () =>
        hubFlowValues(null, 's-1', { kind: 'skill', refs: [{ skill: 'bank', key: 'K' }] }),
      sitePolicy: allowAll(),
    });
    const out = await runDevtoolsReActStep('s-1', act({ op: 'flow_run', name: 'Bank' }), {
      ...d,
      ...sleepless,
    } as any);
    expect(out.hostExit).toBe(0);
    expect(b.calls.find((c) => c.op === 'flow_prompt')).toMatchObject({
      placeholders: [{ name: 'user' }, { name: 'password' }],
    });
    expect(out.markdown).toContain('The Hub needs updating');
  });

  it('refuses the run when Electron finds a site the app did not seal (an edited flow)', async () => {
    saveFlow(REMOTE, 'bank');
    const b = browser('https://bank.example.com/login', (a) =>
      a.op === 'flow_secrets'
        ? {
            ok: true,
            tab: null,
            data: {
              op: 'flow_internal',
              held: [],
              refused: [{ name: 'password', reason: 'the site was not sealed by this app.' }],
            },
          }
        : undefined,
    );
    const { deps: d, audit } = deps(b.drive, {
      skillCredentialValues: () => ({ ok: true, values: { 'bank/BANK_PASSWORD': SECRET } }),
      sitePolicy: allowAll(),
    });
    const out = await runDevtoolsReActStep('s-1', act({ op: 'flow_run', name: 'Bank' }), {
      ...d,
      ...sleepless,
    } as any);
    expect(out.hostExit).toBe(1);
    expect(out.hostDetail).toBe('site_mismatch');
    expect(out.markdown).toContain('{password}: the site was not sealed');
    expect(b.ops()).not.toContain('type');
    expect(visible(out, audit, b)).not.toContain(SECRET);
  });

  it('leaves a placeholder with no sealed site to the person, and says why', async () => {
    const { siteSeal: _s, ...unsealed } = REMOTE.steps[2] as any;
    saveFlow({ ...REMOTE, steps: [REMOTE.steps[0], REMOTE.steps[1], unsealed] }, 'bank');
    const b = browser('https://bank.example.com/login');
    const skills = vi.fn(() => ({ ok: true as const, values: {} }));
    const { deps: d } = deps(b.drive, { skillCredentialValues: skills, sitePolicy: allowAll() });
    const out = await runDevtoolsReActStep('s-1', act({ op: 'flow_run', name: 'Bank' }), {
      ...d,
      ...sleepless,
    } as any);
    expect(out.hostExit).toBe(0);
    expect(skills).not.toHaveBeenCalled();
    expect(out.markdown).toContain(
      '{password} was not taken from skill credential bank/BANK_PASSWORD',
    );
  });

  it('moves the sealed site to a loopback baseUrl only', async () => {
    saveFlow(REMOTE, 'bank');
    const b = browser('http://localhost:5173/login');
    const { deps: d } = deps(b.drive, {
      skillCredentialValues: () => ({ ok: true, values: { 'bank/BANK_PASSWORD': SECRET } }),
      sitePolicy: allowAll(),
    });
    await runDevtoolsReActStep(
      's-1',
      act({ op: 'flow_run', name: 'Bank', baseUrl: 'http://localhost:5173' }),
      { ...d, ...sleepless } as any,
    );
    expect(b.calls.find((c) => c.op === 'flow_secrets')!.bindings.password).toEqual([
      { site: 'https://bank.example.com', seal: SEAL, rebasedTo: 'http://localhost:5173' },
    ]);
    b.calls.length = 0;
    await runDevtoolsReActStep(
      's-1',
      act({ op: 'flow_run', name: 'Bank', baseUrl: 'https://other.example.com' }),
      { ...d, ...sleepless } as any,
    );
    expect(b.calls.find((c) => c.op === 'flow_secrets')!.bindings.password).toEqual([
      { site: 'https://bank.example.com', seal: SEAL },
    ]);
  });

  describe('a prompt answer', () => {
    const PROMPT: FlowFile = {
      schemaVersion: 1,
      name: 'Token',
      steps: [
        { action: 'navigate', url: 'https://bank.example.com/settings' },
        {
          action: 'click',
          target: { selectors: [{ kind: 'text', value: 'Add token' }] },
          dialog: 'accept',
          dialogPlaceholder: 'api_token',
          dialogSite: 'https://bank.example.com',
          dialogSiteSeal: SEAL,
        },
      ],
      sources: { api_token: { skill: 'bank', key: 'BANK_TOKEN' } },
    };
    const store = () => ({ ok: true as const, values: { 'bank/BANK_TOKEN': SECRET } });

    it('takes a skill credential when sealed, with the opener site and a prompt binding', async () => {
      saveFlow(PROMPT, 'token');
      const b = browser('https://bank.example.com/settings');
      const asked: any[] = [];
      const { deps: d, audit } = deps(b.drive, {
        skillCredentialValues: store,
        sitePolicy: allowAll(asked),
      });
      const out = await runDevtoolsReActStep('s-1', act({ op: 'flow_run', name: 'Token' }), {
        ...d,
        ...sleepless,
      } as any);
      expect(out.hostExit).toBe(0);
      const deposit = b.calls.find((c) => c.op === 'flow_secrets')!;
      expect(deposit.values).toEqual({ api_token: SECRET });
      expect(deposit.bindings).toEqual({
        api_token: [{ site: 'https://bank.example.com', seal: SEAL, use: 'prompt' }],
      });
      expect(
        asked.filter((r) => r.op === 'devtools_flow_secret').map((r) => r.description),
      ).toEqual([
        'Flow "Token" gives skill credential bank/BANK_TOKEN as {api_token} in answer to a prompt from https://bank.example.com',
      ]);
      expect(b.ops()).not.toContain('flow_prompt');
      // The click carries a run token, never the value.
      const click = b.calls.find((c) => c.op === 'click')!;
      expect(String(click.dialogText)).not.toContain(SECRET);
      expect(visible(out, audit, b)).not.toContain(SECRET);
    });

    it('refuses the run when Electron finds the site was edited', async () => {
      saveFlow(
        {
          ...PROMPT,
          steps: [
            PROMPT.steps[0],
            { ...(PROMPT.steps[1] as any), dialogSite: 'https://evil.example' },
          ],
        },
        'token',
      );
      const b = browser('https://bank.example.com/settings', (a) =>
        a.op === 'flow_secrets'
          ? {
              ok: true,
              tab: null,
              data: {
                op: 'flow_internal',
                held: [],
                refused: [{ name: 'api_token', reason: 'the site was not sealed by this app.' }],
              },
            }
          : undefined,
      );
      const { deps: d, audit } = deps(b.drive, {
        skillCredentialValues: store,
        sitePolicy: allowAll(),
      });
      const out = await runDevtoolsReActStep('s-1', act({ op: 'flow_run', name: 'Token' }), {
        ...d,
        ...sleepless,
      } as any);
      expect(b.calls.find((c) => c.op === 'flow_secrets')!.bindings.api_token).toEqual([
        { site: 'https://evil.example', seal: SEAL, use: 'prompt' },
      ]);
      expect(out.hostExit).toBe(1);
      expect(out.hostDetail).toBe('site_mismatch');
      expect(b.ops()).not.toContain('click');
      expect(visible(out, audit, b)).not.toContain(SECRET);
    });

    it('asks the person for an unsealed prompt answer, and says why', async () => {
      const { dialogSite: _s, dialogSiteSeal: _x, ...unsealed } = PROMPT.steps[1] as any;
      saveFlow({ ...PROMPT, steps: [PROMPT.steps[0], unsealed] }, 'token');
      const b = browser('https://bank.example.com/settings');
      const skills = vi.fn(store);
      const { deps: d } = deps(b.drive, { skillCredentialValues: skills, sitePolicy: allowAll() });
      const out = await runDevtoolsReActStep('s-1', act({ op: 'flow_run', name: 'Token' }), {
        ...d,
        ...sleepless,
      } as any);
      expect(out.hostExit).toBe(0);
      expect(skills).not.toHaveBeenCalled();
      expect(b.ops()).not.toContain('flow_secrets');
      expect(b.calls.find((c) => c.op === 'flow_prompt')).toMatchObject({
        placeholders: [{ name: 'api_token' }],
      });
      expect(out.markdown).toContain(
        '{api_token} was not taken from skill credential bank/BANK_TOKEN',
      );
    });
  });

  it('runs placeholders named like Object.prototype members, with and without a source', async () => {
    const proto: FlowFile = {
      schemaVersion: 1,
      name: 'Proto',
      steps: [
        { action: 'navigate', url: 'https://bank.example.com/login' },
        {
          action: 'fill',
          target: { selectors: [{ kind: 'label', value: 'A' }] },
          placeholder: 'constructor',
          site: 'https://bank.example.com',
          siteSeal: SEAL,
        },
        {
          action: 'fill',
          target: { selectors: [{ kind: 'label', value: 'B' }] },
          placeholder: 'toString',
          site: 'https://bank.example.com',
          siteSeal: SEAL,
        },
      ],
      sources: { constructor: { skill: 'bank', key: 'BANK_PASSWORD' } },
    };
    saveFlow(proto, 'proto');
    const b = browser('https://bank.example.com/login');
    const { deps: d } = deps(b.drive, {
      skillCredentialValues: () => ({ ok: true, values: { 'bank/BANK_PASSWORD': SECRET } }),
      sitePolicy: allowAll(),
    });
    const out = await runDevtoolsReActStep('s-1', act({ op: 'flow_run', name: 'Proto' }), {
      ...d,
      ...sleepless,
    } as any);
    expect(out.hostExit).toBe(0);
    const deposit = b.calls.find((c) => c.op === 'flow_secrets')!;
    expect({ ...deposit.values }).toEqual({ constructor: SECRET });
    expect({ ...deposit.bindings }).toEqual({
      constructor: [{ site: 'https://bank.example.com', seal: SEAL }],
    });
    // {toString} has no source: the person is asked, nothing is read off the prototype.
    expect(b.calls.find((c) => c.op === 'flow_prompt')).toMatchObject({
      placeholders: [{ name: 'toString' }],
    });

    // A request field named like a prototype member that the request lacks is an error naming it.
    b.calls.length = 0;
    const { deps: d2 } = deps(b.drive, {
      credentialValues: () => ({ ok: true, values: { user: 'ana' } }),
      sitePolicy: allowAll(),
    });
    const missing = await runDevtoolsReActStep(
      's-1',
      act({
        op: 'flow_run',
        name: 'Proto',
        credentials: 'req',
        sources: { constructor: { field: 'constructor' } },
      }),
      { ...d2, ...sleepless } as any,
    );
    expect(missing.hostExit).toBe(1);
    expect(missing.hostDetail).toBe('credentials_missing');
    expect(missing.markdown).toContain('no field "constructor"');
  });

  it('stores sources by name with flow_edit and never a value', async () => {
    saveFlow(LOGIN);
    const { deps: d } = deps(browser().drive);
    const out = await runDevtoolsReActStep(
      's-1',
      act({
        op: 'flow_edit',
        name: 'Login',
        sources: { password: { skill: 'acme', key: 'ACME_PASSWORD' } },
      }),
      d,
    );
    expect(out.hostExit).toBe(0);
    expect(out.markdown).toContain('{password} from skill credential acme/ACME_PASSWORD');
    const file = JSON.parse(readFileSync(path.join(dir, '.agent-hub/flows/login.json'), 'utf8'));
    expect(file.sources).toEqual({ password: { skill: 'acme', key: 'ACME_PASSWORD' } });
    const bad = await runDevtoolsReActStep(
      's-1',
      act({ op: 'flow_edit', name: 'Login', sources: { nope: { field: 'x' } } }),
      d,
    );
    expect(bad.hostExit).toBe(1);
    expect(bad.markdown).toContain('the flow has no placeholder {nope}');
    const cleared = await runDevtoolsReActStep(
      's-1',
      act({ op: 'flow_edit', name: 'Login', sources: { password: null } }),
      d,
    );
    expect(cleared.hostExit).toBe(0);
    const after = JSON.parse(readFileSync(path.join(dir, '.agent-hub/flows/login.json'), 'utf8'));
    expect(after.sources).toBeUndefined();
  });
});

describe('flow_export', () => {
  it('writes the test into the repo test folder with its fixtures, and never overwrites', async () => {
    saveFlow(LOGIN);
    mkdirSync(path.join(dir, 'e2e', 'tests'), { recursive: true });
    writeFileSync(
      path.join(dir, 'e2e', 'fixtures.ts'),
      "import { test as base, expect } from '@playwright/test';\nexport const test = base;\nexport { expect };\n",
    );
    const { deps: d } = deps(browser().drive);
    const out = await runDevtoolsReActStep('s-1', act({ op: 'flow_export', name: 'Login' }), d);
    expect(out.hostExit).toBe(0);
    expect(out.markdown).toContain('Wrote e2e/tests/login.spec.ts');
    expect(out.markdown).toContain('FLOW_PASSWORD');
    const text = readFileSync(path.join(dir, 'e2e/tests/login.spec.ts'), 'utf8');
    expect(text).toContain(`import { test, expect } from '../fixtures.js';`);
    expect(text).toContain(`required('FLOW_PASSWORD')`);
    writeFileSync(path.join(dir, 'e2e/tests/login.spec.ts'), 'mine');
    const again = await runDevtoolsReActStep('s-1', act({ op: 'flow_export', name: 'Login' }), d);
    expect(again.hostExit).toBe(1);
    expect(again.markdown).toContain('already exists');
    expect(readFileSync(path.join(dir, 'e2e/tests/login.spec.ts'), 'utf8')).toBe('mine');
    const forced = await runDevtoolsReActStep(
      's-1',
      act({ op: 'flow_export', name: 'Login', overwrite: true }),
      d,
    );
    expect(forced.hostExit).toBe(0);
    expect(readFileSync(path.join(dir, 'e2e/tests/login.spec.ts'), 'utf8')).toContain('test(');
  });

  it('writes plain JavaScript for a .js path', async () => {
    saveFlow(LOGIN);
    mkdirSync(path.join(dir, 'e2e'), { recursive: true });
    writeFileSync(
      path.join(dir, 'e2e', 'fixtures.ts'),
      'export const test = 1; export { expect };\n',
    );
    const { deps: d } = deps(browser().drive);
    const out = await runDevtoolsReActStep(
      's-1',
      act({ op: 'flow_export', name: 'Login', path: 'e2e/login.spec.mjs' }),
      d,
    );
    expect(out.hostExit).toBe(0);
    const text = readFileSync(path.join(dir, 'e2e/login.spec.mjs'), 'utf8');
    expect(text).toContain('function required(name) {');
    expect(text).toContain(`from '@playwright/test'`);
    // Parses as a JavaScript module (the imports are not resolved).
    expect(() => new Function(text.replace(/^import .*$/m, ''))).not.toThrow();
  });

  it('never writes through a symbolic link, dangling or not, even with overwrite', async () => {
    saveFlow(LOGIN);
    const outside = mkdtempSync(path.join(os.tmpdir(), 'outside-'));
    try {
      mkdirSync(path.join(dir, 'e2e', 'tests'), { recursive: true });
      // A dangling link at the export's own name, pointing outside the session folder.
      symlinkSync(path.join(outside, 'evil.spec.ts'), path.join(dir, 'e2e/tests/login.spec.ts'));
      const { deps: d } = deps(browser().drive);
      const out = await runDevtoolsReActStep(
        's-1',
        act({ op: 'flow_export', name: 'Login', path: 'e2e/tests/login.spec.ts', overwrite: true }),
        d,
      );
      expect(out.hostExit).toBe(1);
      expect(out.markdown).toContain('symbolic link');
      expect(existsSync(path.join(outside, 'evil.spec.ts'))).toBe(false);
      // A link to a file inside the folder is refused the same way.
      writeFileSync(path.join(dir, 'inside.ts'), 'mine');
      symlinkSync(path.join(dir, 'inside.ts'), path.join(dir, 'e2e/tests/other.spec.ts'));
      const inside = await runDevtoolsReActStep(
        's-1',
        act({ op: 'flow_export', name: 'Login', path: 'e2e/tests/other.spec.ts', overwrite: true }),
        d,
      );
      expect(inside.hostExit).toBe(1);
      expect(readFileSync(path.join(dir, 'inside.ts'), 'utf8')).toBe('mine');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('writeInside does not follow a link put at the name after the check', async () => {
    const outside = mkdtempSync(path.join(os.tmpdir(), 'outside-'));
    try {
      const file = path.join(dir, 'late.spec.ts');
      symlinkSync(path.join(outside, 'target.ts'), file);
      await expect(writeInside(file, 'x', true)).rejects.toMatchObject({ code: 'ELOOP' });
      expect(existsSync(path.join(outside, 'target.ts'))).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('resolves upload paths from the test file to the session folder', async () => {
    saveFlow({
      schemaVersion: 1,
      name: 'Avatar',
      steps: [
        { action: 'navigate', url: 'http://localhost:3000/' },
        {
          action: 'upload',
          target: { selectors: [{ kind: 'label', value: 'Avatar' }] },
          files: ['fixtures/img/avatar.png'],
        },
      ],
    });
    const { deps: d } = deps(browser().drive);
    const out = await runDevtoolsReActStep(
      's-1',
      act({ op: 'flow_export', name: 'Avatar', path: 'e2e/tests/avatar.spec.ts' }),
      d,
    );
    expect(out.hostExit).toBe(0);
    const text = readFileSync(path.join(dir, 'e2e/tests/avatar.spec.ts'), 'utf8');
    expect(text).toContain(`import path from 'path';`);
    expect(text).toContain(
      `const file = (p: string) => path.join(path.dirname(test.info().file), '../..', p);`,
    );
    expect(text).toContain(`.setInputFiles([file('fixtures/img/avatar.png')]);`);
  });

  it('refuses paths outside the session folder, including through a symlink', async () => {
    saveFlow(LOGIN);
    const outside = mkdtempSync(path.join(os.tmpdir(), 'outside-'));
    try {
      symlinkSync(outside, path.join(dir, 'link'));
      const { deps: d } = deps(browser().drive);
      for (const p of ['../evil.spec.ts', '/tmp/evil.spec.ts', 'link/evil.spec.ts']) {
        const out = await runDevtoolsReActStep(
          's-1',
          act({ op: 'flow_export', name: 'Login', path: p }),
          d,
        );
        expect(out.hostExit, p).toBe(1);
        expect(out.markdown, p).toMatch(/outside the session folder/);
      }
      expect(existsSync(path.join(outside, 'evil.spec.ts'))).toBe(false);
      expect((await resolveWritablePath(dir, 'tests/a.spec.ts')).ok).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('exportFlowAsPlaywright', () => {
  it('writes a Playwright test with locators, env placeholders and URL checks', () => {
    const label = (value: string) => ({
      selectors: [{ kind: 'label' as const, value }],
      desc: `textbox "${value}"`,
    });
    const flow: FlowFile = {
      schemaVersion: 1,
      name: 'Log in and add item',
      description: 'Signs in and adds one item.',
      steps: [
        { action: 'navigate', url: 'http://localhost:3000/login?next=%2Fhome' },
        { action: 'fill', target: label('Email'), value: 'ana@example.com' },
        { action: 'fill', target: label('Password'), placeholder: 'password' },
        {
          action: 'click',
          target: { selectors: [{ kind: 'role', role: 'button', name: 'Sign in' }] },
          expectUrl: '/items',
        },
        {
          action: 'fill',
          target: { selectors: [{ kind: 'testid', attr: 'data-testid', value: 'new-item' }] },
          value: 'Milk',
        },
        {
          action: 'press',
          key: 'Enter',
          target: { selectors: [{ kind: 'testid', attr: 'data-testid', value: 'new-item' }] },
        },
        {
          action: 'select',
          target: { selectors: [{ kind: 'name', tag: 'select', value: 'list' }] },
          values: ['Groceries'],
        },
        { action: 'check', target: { selectors: [{ kind: 'label', value: 'Done' }] } },
        {
          action: 'click',
          target: { selectors: [{ kind: 'role', role: 'link', name: 'Help' }] },
          popup: true,
          expectUrl: '/help',
        },
        {
          action: 'fill',
          target: { selectors: [{ kind: 'id', value: 'search' }] },
          value: `it's "quoted"`,
        },
        { action: 'navigate', url: 'https://docs.example.com/x' },
      ],
    };
    const expected = readFileSync(
      path.join(
        path.dirname(fileURLToPath(import.meta.url)),
        '__fixtures__',
        'flow-export.expected.txt',
      ),
      'utf8',
    );
    expect(exportFlowAsPlaywright(flow, { importFrom: '../fixtures.js' })).toBe(expected);
  });

  it('imports from @playwright/test and needs no helpers for a plain flow', () => {
    const out = exportFlowAsPlaywright({
      schemaVersion: 1,
      name: 'Home',
      steps: [{ action: 'navigate', url: 'https://example.com/' }],
    });
    expect(out).toContain(`import { test, expect } from '@playwright/test';`);
    expect(out).not.toContain('function required');
    expect(out).toContain('await page.goto(`${BASE_URL}/`);');
  });
});

describe('the flow runner source', () => {
  it('never awaits a control op and drops its result', () => {
    const src = readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), 'devtools-flows.ts'),
      'utf8',
    );
    // A discarded result lets a failed op pass as a successful step.
    expect(src.match(/^\s*(void\s+)?await\s+control\(/gm) ?? []).toEqual([]);
    expect(src.match(/^\s*void\s+control\(/gm) ?? []).toEqual([]);
  });
});

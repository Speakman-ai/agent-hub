import { mkdtempSync, mkdirSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import {
  chordEvents,
  createBrowserControl,
  createDevtoolsRouter,
  dialogAnswer,
  isDomainHeld,
  treeFrameOrigin,
  typingSteps,
  type ControlBrowser,
  type ControlCapture,
} from './debug-browser-control.js';
import {
  ACTIVE_ELEMENT,
  FIELD_INFO,
  FILE_INPUT_FOR,
  FOCUS_FRAME,
  POINT_FRAME,
  FILE_INPUT_INFO,
  FOCUS_ELEMENT,
  READ_FIELD,
  CHECKED_STATE,
  MASK_SECRET_FIELD,
  RESOLVE_TARGET,
  SERIALIZE_VALUE,
} from '../shared/utils/devtoolsPageScripts.js';
import { parseKeyChord, type DevtoolsControlAction } from '../shared/utils/devtoolsControl.js';
import { parseDevtoolsAction, type DevtoolsResult } from '../shared/utils/devtoolsTool.js';
import { flowSecretToken } from '../shared/utils/devtoolsFlows.js';
import { createFlowRunSecrets } from './debug-browser-flows.js';
import { createFlowSiteSealer } from './flow-site-seal.js';

const ORIGIN = 'http://localhost:3000';

const act = (raw: Record<string, unknown>): DevtoolsControlAction => {
  const r = parseDevtoolsAction(raw);
  if (!r.ok) throw new Error(r.detail);
  return r.action as DevtoolsControlAction;
};

type Info = Record<string, unknown>;
const READY: Info = {
  found: true,
  count: 1,
  desc: 'button#save "Save"',
  visible: true,
  enabled: true,
  editable: false,
  stable: true,
  covered: null,
  center: { x: 50, y: 60 },
  tag: 'button',
};

/**
 * A tab's DevTools client: records commands, answers the page scripts with
 * `info`, and lets a test hook any command.
 */
function fakeWorld(
  opts: {
    info?: Info | (() => Info);
    origin?: string;
    onSleep?: () => void;
    /** A real pause instead of the virtual clock, for waits that must block. */
    realSleep?: boolean;
    /** The page refuses the secret-field mask. */
    maskFails?: boolean;
    /** A checkbox target's state; a click toggles it unless `stuck`. */
    checkbox?: { checked: boolean | null; stuck?: boolean };
  } = {},
) {
  let clock = 1_000_000;
  const sent: Array<{ method: string; params: any; session?: string }> = [];
  let children: Array<{ sessionId: string; type: string; url: string }> = [];
  const watchers = new Set<(m: string, p: any, s?: string) => void>();
  let attach: { state: 'recording' | 'paused'; since: number } = { state: 'recording', since: 1 };
  let navMark = 0;
  let netRecords: Array<{ kind: string; state: string; resourceType: string }> = [];
  let netLastId = 0;
  let loading = false;
  let url = `${ORIGIN}/form`;
  const hooks = new Map<string, (params: any, session?: string) => Promise<any> | any>();
  const emit = (method: string, params: any, session?: string) => {
    for (const w of [...watchers]) w(method, params, session);
  };
  const info = () => (typeof opts.info === 'function' ? opts.info() : (opts.info ?? READY));
  const command = vi.fn(
    async (_tab: number, method: string, params: any = {}, session?: string) => {
      sent.push({ method, params, ...(session ? { session } : {}) });
      const hook = hooks.get(method);
      if (hook) return hook(params, session);
      switch (method) {
        case 'Page.getFrameTree':
          return { frameTree: { frame: { id: 'F1', securityOrigin: opts.origin ?? ORIGIN } } };
        case 'Page.createIsolatedWorld':
          return { executionContextId: 7 };
        case 'Runtime.callFunctionOn': {
          const fn = params.functionDeclaration;
          const args = (params.arguments ?? []).map((a: { value: unknown }) => a.value);
          if (fn === RESOLVE_TARGET) {
            return args[2] === 'element'
              ? { result: { objectId: 'el-1' } }
              : { result: { value: info() } };
          }
          if (fn === FOCUS_ELEMENT) return { result: { value: { focused: true, had: true } } };
          if (fn === READ_FIELD) return { result: { value: { value: 'hello', chars: 5 } } };
          if (fn === MASK_SECRET_FIELD) return { result: { value: { ok: !opts.maskFails } } };
          if (fn === CHECKED_STATE) {
            return { result: { value: { checked: opts.checkbox?.checked ?? null } } };
          }
          if (fn === FILE_INPUT_FOR) return { result: { objectId: 'file-1' } };
          if (fn === FILE_INPUT_INFO) return { result: { value: { multiple: false } } };
          if (fn === SERIALIZE_VALUE) return { result: { value: { text: '{"a":1}', chars: 7 } } };
          if (fn === FOCUS_FRAME || fn === POINT_FRAME) return { result: { value: { ok: true } } };
          if (fn === ACTIVE_ELEMENT) return { result: { objectId: 'active-1' } };
          if (fn === FIELD_INFO) {
            return {
              result: {
                value: { editable: true, disabled: false, readonly: false, desc: 'input#q' },
              },
            };
          }
          return { result: { value: { length: 1, y: 0, max: 0 } } };
        }
        case 'Input.dispatchMouseEvent':
          if (
            params.type === 'mouseReleased' &&
            opts.checkbox &&
            !opts.checkbox.stuck &&
            opts.checkbox.checked !== null
          ) {
            opts.checkbox.checked = !opts.checkbox.checked;
          }
          return {};
        case 'Page.getLayoutMetrics':
          return { cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } };
        default:
          return {};
      }
    },
  );
  const capture: ControlCapture = {
    command,
    watchProtocol: (_tab, w) => {
      watchers.add(w);
      return () => watchers.delete(w);
    },
    attachState: () => attach,
    childTargets: () => children.map((c) => ({ ...c })),
    query: (_tab: number, buffer: string) =>
      buffer === 'network' ? { lastId: netLastId, records: netRecords } : { lastId: navMark },
  };
  const tabs = [{ id: 1 }];
  let active: number | null = 1;
  const browser: ControlBrowser = {
    listTabs: () =>
      tabs.map((t) => ({
        id: t.id,
        title: 'Form',
        url,
        favicon: null,
        loading: false,
        canGoBack: true,
        canGoForward: false,
        crashed: null,
      })),
    state: () => ({ tabs: browser.listTabs(), activeId: active, message: null }),
    webContentsOf: (id) =>
      tabs.some((t) => t.id === id)
        ? { id: 100 + id, getURL: () => url, getTitle: () => 'Form', isLoading: () => loading }
        : null,
    navigateTab: vi.fn((_id: number, to: string) => {
      if (to.includes(':3051'))
        return { ok: false as const, message: 'This address belongs to Agent Hub itself' };
      url = to;
      navMark++;
      return { ok: true as const };
    }),
    historyTab: vi.fn(() => true),
    openTab: vi.fn(() => {
      tabs.push({ id: 2 });
      active = 2;
      return { ok: true as const, tabId: 2 };
    }),
    activate: vi.fn((id: number) => {
      if (!tabs.some((t) => t.id === id)) return false;
      active = id;
      return true;
    }),
    closeTab: vi.fn((id: number) => {
      const i = tabs.findIndex((t) => t.id === id);
      if (i < 0) return false;
      tabs.splice(i, 1);
      active = tabs[0]?.id ?? null;
      return true;
    }),
  };
  const geo = vi.fn();
  const onChange = vi.fn();
  const control = createBrowserControl({
    browser,
    capture,
    onChange,
    setGeolocationAllowed: geo,
    now: () => clock,
    sleep: opts.realSleep
      ? (ms) => new Promise<void>((r) => setTimeout(r, ms))
      : async (ms) => {
          clock += ms;
          opts.onSleep?.();
        },
    actingLingerMs: 0,
    pageScriptTimeoutMs: 50,
    commandTimeoutMs: 1000,
  });
  return {
    control,
    capture,
    browser,
    sent,
    emit,
    hooks,
    geo,
    onChange,
    methods: () => sent.map((s) => s.method),
    inputs: () => sent.filter((s) => s.method.startsWith('Input.')),
    advance: (ms: number) => (clock += ms),
    clock: () => clock,
    setAttach: (a: typeof attach) => (attach = a),
    setLoading: (on: boolean) => {
      loading = on;
    },
    setNetwork: (records: Array<{ kind: string; state: string; resourceType: string }>) => {
      netRecords = records;
      netLastId++;
    },
    navigate: (to: string) => {
      url = to;
      navMark++;
    },
    setChildren: (list: Array<{ sessionId: string; type: string; url: string }>) => {
      children = list;
    },
  };
}

const ok = (r: DevtoolsResult) => {
  if (!r.ok) throw new Error(`${r.code}: ${r.error}`);
  return r.data as any;
};

describe('input ops', () => {
  it('clicks the center of the resolved element with a realistic event sequence', async () => {
    const w = fakeWorld();
    const r = ok(await w.control.run(act({ op: 'click', target: 'Save' }), 1));
    expect(r.summary).toBe('Clicked button#save "Save".');
    expect(
      w.inputs().map((i) => [i.params.type, i.params.x, i.params.y, i.params.clickCount]),
    ).toEqual([
      ['mouseMoved', 50, 60, undefined],
      ['mousePressed', 50, 60, 1],
      ['mouseReleased', 50, 60, 1],
    ]);
    expect(r.page).toMatchObject({ url: `${ORIGIN}/form`, navigated: false });
  });

  it('makes a checkbox checked or unchecked: clicks only when needed and checks the result', async () => {
    const box = { checked: true as boolean | null };
    const w = fakeWorld({ checkbox: box });
    const same = ok(
      await w.control.run(act({ op: 'click', target: '#done', ensure: 'checked' }), 1),
    );
    expect(same.summary).toContain('already checked; not clicked');
    expect(w.inputs()).toHaveLength(0);
    const flip = ok(await w.control.run(act({ op: 'click', target: '#done', checked: false }), 1));
    expect(flip.summary).toContain('unchecked now');
    expect(box.checked).toBe(false);
    const stuck = fakeWorld({ checkbox: { checked: false, stuck: true } });
    const r = await stuck.control.run(act({ op: 'click', target: '#done', ensure: 'checked' }), 1);
    expect(r).toMatchObject({ ok: false, code: 'failed' });
    const plain = fakeWorld({ checkbox: { checked: null } });
    const notBox = await plain.control.run(
      act({ op: 'click', target: '#a', ensure: 'checked' }),
      1,
    );
    expect(notBox).toMatchObject({ ok: false, code: 'not_interactable' });
    expect(plain.inputs()).toHaveLength(0);
  });

  it('double clicks with modifiers', async () => {
    const w = fakeWorld();
    await w.control.run(act({ op: 'click', target: '#a', double: true, modifiers: ['Shift'] }), 1);
    const pressed = w.inputs().filter((i) => i.params.type === 'mousePressed');
    expect(pressed.map((p) => p.params.clickCount)).toEqual([1, 2]);
    expect(pressed[0].params.modifiers).toBe(8);
  });

  it('refuses a covered element with what covers it, after waiting', async () => {
    const w = fakeWorld({ info: { ...READY, covered: 'div.modal-backdrop' } });
    const r = await w.control.run(act({ op: 'click', target: '#save', timeoutMs: 500 }), 1);
    expect(r).toMatchObject({ ok: false, code: 'not_interactable' });
    expect((r as { error: string }).error).toContain('div.modal-backdrop');
    expect(w.inputs()).toHaveLength(0);
  });

  it('waits for an element that appears', async () => {
    let calls = 0;
    const w = fakeWorld({
      info: () => (++calls < 3 ? { found: false, count: 0, nearest: [] } : READY),
    });
    ok(await w.control.run(act({ op: 'click', target: '#late' }), 1));
    expect(calls).toBeGreaterThanOrEqual(3);
  });

  it('names the nearest candidates when nothing matches', async () => {
    const w = fakeWorld({ info: { found: false, count: 0, nearest: ['button "Sign in"'] } });
    const r = await w.control.run(act({ op: 'click', target: 'Sign up', timeoutMs: 200 }), 1);
    expect(r).toMatchObject({ ok: false, code: 'no_match' });
    expect((r as { error: string }).error).toContain('Nearest: button "Sign in"');
  });

  it('types into a field: focus, clear, key by key, then reports what it holds', async () => {
    const w = fakeWorld({ info: { ...READY, desc: 'input#q', tag: 'input', editable: true } });
    const r = ok(
      await w.control.run(act({ op: 'type', target: '#q', text: 'hi', submit: true }), 1),
    );
    const keys = w.sent
      .filter((s) => s.method === 'Input.dispatchKeyEvent')
      .map((s) => `${s.params.type}:${s.params.key}`);
    expect(keys).toEqual([
      'rawKeyDown:Backspace',
      'keyUp:Backspace',
      'keyDown:h',
      'keyUp:h',
      'keyDown:i',
      'keyUp:i',
      'keyDown:Enter',
      'keyUp:Enter',
    ]);
    expect(r.summary).toBe(
      'Typed 2 character(s) into input#q and pressed Enter. The field now holds "hello".',
    );
  });

  it('without a target, types into the focused field and replaces what it holds', async () => {
    const w = fakeWorld();
    const r = ok(await w.control.run(act({ op: 'type', text: 'new' }), 1));
    const keys = w.sent
      .filter((s) => s.method === 'Input.dispatchKeyEvent' && s.params.type !== 'keyUp')
      .map((s) => s.params.key);
    expect(keys).toEqual(['Backspace', 'n', 'e', 'w']);
    const focus = w.sent.find(
      (s) =>
        s.method === 'Runtime.callFunctionOn' && s.params.functionDeclaration === FOCUS_ELEMENT,
    )!;
    expect(focus.params.objectId).toBe('active-1');
    expect(focus.params.arguments[0].value).toBe('clear');
    expect(r.summary).toContain('into the focused input#q');
  });

  it('without a target, append puts the caret at the end before typing', async () => {
    const w = fakeWorld();
    ok(await w.control.run(act({ op: 'type', text: 'x', append: true }), 1));
    const keys = w.sent
      .filter((s) => s.method === 'Input.dispatchKeyEvent' && s.params.type !== 'keyUp')
      .map((s) => s.params.key);
    expect(keys).toEqual(['x']);
    const focus = w.sent.find(
      (s) =>
        s.method === 'Runtime.callFunctionOn' && s.params.functionDeclaration === FOCUS_ELEMENT,
    )!;
    expect(focus.params.arguments[0].value).toBe('end');
  });

  it('append presses End in a field whose caret script cannot place', async () => {
    const w = fakeWorld();
    w.hooks.set('Runtime.callFunctionOn', (p) => {
      if (p.functionDeclaration === ACTIVE_ELEMENT) return { result: { objectId: 'email' } };
      if (p.functionDeclaration === FIELD_INFO) {
        return {
          result: {
            value: { editable: true, disabled: false, readonly: false, desc: 'input#mail' },
          },
        };
      }
      if (p.functionDeclaration === FOCUS_ELEMENT) {
        return { result: { value: { focused: true, had: true, atEnd: false } } };
      }
      return { result: { value: { ok: true } } };
    });
    ok(await w.control.run(act({ op: 'type', text: 'x', append: true }), 1));
    const keys = w.sent
      .filter((s) => s.method === 'Input.dispatchKeyEvent' && s.params.type !== 'keyUp')
      .map((s) => s.params.key);
    expect(keys).toEqual(['End', 'x']);
  });

  it('without a target, refuses when no text field has focus', async () => {
    const w = fakeWorld();
    w.hooks.set('Runtime.callFunctionOn', (p) => {
      if (p.functionDeclaration === ACTIVE_ELEMENT)
        return { result: { type: 'object', subtype: 'null' } };
      return { result: { value: { ok: true } } };
    });
    const none = await w.control.run(act({ op: 'type', text: 'x', submit: true }), 1);
    expect(none).toMatchObject({ ok: false, code: 'not_interactable' });
    w.hooks.set('Runtime.callFunctionOn', (p) => {
      if (p.functionDeclaration === ACTIVE_ELEMENT) return { result: { objectId: 'btn' } };
      if (p.functionDeclaration === FIELD_INFO)
        return { result: { value: { editable: false, desc: 'button#go' } } };
      return { result: { value: { ok: true } } };
    });
    const button = await w.control.run(act({ op: 'type', text: 'x', submit: true }), 1);
    expect(button).toMatchObject({ ok: false, code: 'not_interactable' });
    expect(w.methods()).not.toContain('Input.dispatchKeyEvent');
  });

  it('sends no keys when a targeted press cannot focus its target', async () => {
    const w = fakeWorld({ info: { ...READY, desc: 'div.card', tag: 'div' } });
    w.hooks.set('Runtime.callFunctionOn', (p) => {
      if (p.functionDeclaration === RESOLVE_TARGET) {
        return p.arguments?.[2]?.value === 'element'
          ? { result: { objectId: 'el-1' } }
          : { result: { value: { ...READY, desc: 'div.card', tag: 'div' } } };
      }
      if (p.functionDeclaration === FOCUS_ELEMENT)
        return { result: { value: { focused: false, had: false } } };
      return { result: { value: { ok: true } } };
    });
    const r = await w.control.run(act({ op: 'press', key: 'Enter', target: '.card' }), 1);
    expect(r).toMatchObject({ ok: false, code: 'not_interactable' });
    expect(w.inputs()).toHaveLength(0);
  });

  it('refuses typing into something that is not a text field', async () => {
    const w = fakeWorld();
    const r = await w.control.run(
      act({ op: 'type', target: '#save', text: 'x', timeoutMs: 100 }),
      1,
    );
    expect(r).toMatchObject({ ok: false, code: 'not_interactable' });
  });

  it('presses chords and hovers', async () => {
    const w = fakeWorld();
    ok(await w.control.run(act({ op: 'press', key: 'Control+A' }), 1));
    expect(
      w.sent.filter((s) => s.method === 'Input.dispatchKeyEvent').map((s) => s.params.type),
    ).toEqual(['rawKeyDown', 'rawKeyDown', 'keyUp', 'keyUp']);
    ok(await w.control.run(act({ op: 'hover', target: '#save' }), 1));
    expect(w.inputs().at(-1)!.params).toMatchObject({ type: 'mouseMoved', x: 50, y: 60 });
  });
});

describe('key and typing sequences', () => {
  it('types text a chord at a time, upper case with Shift', () => {
    const chord = parseKeyChord('Shift+a');
    if (typeof chord === 'string') throw new Error(chord);
    expect(chordEvents(chord).map((e) => [e.type, e.key, e.text ?? null, e.modifiers])).toEqual([
      ['rawKeyDown', 'Shift', null, 8],
      ['keyDown', 'A', 'A', 8],
      ['keyUp', 'A', null, 8],
      ['keyUp', 'Shift', null, 0],
    ]);
  });

  it('Shift gives the shifted key of a US keyboard: digits and punctuation too', () => {
    const down = (name: string) => {
      const chord = parseKeyChord(name);
      if (typeof chord === 'string') throw new Error(chord);
      return chordEvents(chord).find(
        (e) =>
          e.type === 'keyDown' ||
          (e.type === 'rawKeyDown' && e.key !== 'Shift' && e.key !== 'Control'),
      )!;
    };
    expect(down('Shift+1')).toMatchObject({
      key: '!',
      code: 'Digit1',
      text: '!',
      unmodifiedText: '!',
      windowsVirtualKeyCode: 49,
      modifiers: 8,
    });
    expect(down('Shift+/')).toMatchObject({ key: '?', code: 'Slash', text: '?' });
    expect(down('Shift+-')).toMatchObject({ key: '_', code: 'Minus', text: '_' });
    expect(down("Shift+'")).toMatchObject({ key: '"', code: 'Quote', text: '"' });
    expect(down('Shift+a')).toMatchObject({ key: 'A', code: 'KeyA', text: 'A' });
    // A shortcut types no text but names the shifted key.
    const ctrl = down('Control+Shift+1');
    expect(ctrl).toMatchObject({ type: 'rawKeyDown', key: '!', code: 'Digit1' });
    expect(ctrl.text).toBeUndefined();
    // Keys without a shifted form are unchanged.
    expect(down('Shift+Tab')).toMatchObject({ key: 'Tab', code: 'Tab' });
  });

  it('types punctuation as the keys that make it', () => {
    const steps = typingSteps('a!?');
    expect(steps.map((s) => ('keys' in s ? s.keys[0] : s))).toEqual([
      expect.objectContaining({ key: 'a', code: 'KeyA', text: 'a' }),
      expect.objectContaining({ key: '!', code: 'Digit1', text: '!' }),
      expect.objectContaining({ key: '?', code: 'Slash', text: '?' }),
    ]);
  });

  it('inserts characters without a key, and long text in one go', () => {
    expect(typingSteps('é1')).toEqual([
      { insert: 'é' },
      expect.objectContaining({ keys: expect.any(Array) }),
    ]);
    expect(typingSteps('x'.repeat(300))).toEqual([{ insert: 'x'.repeat(300) }]);
  });
});

describe('JavaScript dialogs', () => {
  it('answers an alert the op opens and carries on', async () => {
    const w = fakeWorld();
    w.hooks.set('Input.dispatchMouseEvent', (p) => {
      if (p.type === 'mouseReleased')
        w.emit('Page.javascriptDialogOpening', { type: 'alert', message: 'Saved!', url: ORIGIN });
      return {};
    });
    const r = ok(await w.control.run(act({ op: 'click', target: '#save' }), 1));
    expect(r.dialogsHandled).toEqual([
      expect.objectContaining({ type: 'alert', message: 'Saved!', accepted: true }),
    ]);
    expect(w.sent.find((s) => s.method === 'Page.handleJavaScriptDialog')!.params).toEqual({
      accept: true,
    });
  });

  it('types the given text into a prompt the op opens and accepts', async () => {
    const w = fakeWorld();
    w.hooks.set('Input.dispatchMouseEvent', (p) => {
      if (p.type === 'mouseReleased')
        w.emit('Page.javascriptDialogOpening', { type: 'prompt', message: 'Name?', url: ORIGIN });
      return {};
    });
    ok(
      await w.control.run(
        act({ op: 'click', target: '#rename', dialog: 'accept', dialogText: 'Groceries' }),
        1,
      ),
    );
    expect(w.sent.find((s) => s.method === 'Page.handleJavaScriptDialog')!.params).toEqual({
      accept: true,
      promptText: 'Groceries',
    });
    expect(parseDevtoolsAction({ op: 'click', target: '#x', dialogText: 'a' }).ok).toBe(false);
  });

  it('stops at a confirm instead of hanging, and names it', async () => {
    const w = fakeWorld();
    w.hooks.set('Input.dispatchMouseEvent', (p) => {
      if (p.type !== 'mouseReleased') return {};
      w.emit('Page.javascriptDialogOpening', { type: 'confirm', message: 'Delete?', url: ORIGIN });
      return new Promise(() => {}); // the renderer waits for the dialog
    });
    const r = ok(await w.control.run(act({ op: 'click', target: '#delete' }), 1));
    expect(r.dialog).toMatchObject({ type: 'confirm', message: 'Delete?' });
    expect(r.summary).toContain('confirm dialog');
    // The next page op is held up until the agent answers.
    const blocked = await w.control.run(act({ op: 'click', target: '#x' }), 1);
    expect(blocked).toMatchObject({ ok: false, code: 'busy' });
    w.hooks.delete('Input.dispatchMouseEvent');
    const answered = ok(await w.control.run(act({ op: 'dialog', accept: false }), 1));
    expect(answered.summary).toBe('Dismissed the confirm dialog.');
    expect(answered.summary).not.toContain('Delete?');
    expect(w.sent.filter((s) => s.method === 'Page.handleJavaScriptDialog').at(-1)!.params).toEqual(
      { accept: false },
    );
  });

  it("an op's dialog argument answers an open dialog first", async () => {
    const w = fakeWorld();
    await w.control.run(act({ op: 'status' }), 1);
    w.emit('Page.javascriptDialogOpening', {
      type: 'prompt',
      message: 'Name?',
      url: ORIGIN,
      defaultPrompt: '',
    });
    const r = ok(await w.control.run(act({ op: 'click', target: '#save', dialog: 'dismiss' }), 1));
    expect(r.dialogsHandled[0]).toMatchObject({ type: 'prompt', accepted: false });
  });

  it('default answers: alerts and leaving the page go through, questions wait', () => {
    const d = (type: 'alert' | 'confirm' | 'prompt' | 'beforeunload') => ({
      type,
      message: '',
      url: '',
    });
    expect(dialogAnswer(d('alert'), undefined)).toBe(true);
    expect(dialogAnswer(d('beforeunload'), undefined)).toBe(true);
    expect(dialogAnswer(d('confirm'), undefined)).toBeNull();
    expect(dialogAnswer(d('confirm'), 'accept')).toBe(true);
    expect(dialogAnswer(d('alert'), 'leave')).toBeNull();
  });
});

describe('input into frames of another site', () => {
  it('sends no keys while focus is in a frame the page cannot reach', async () => {
    const w = fakeWorld();
    w.hooks.set('Runtime.callFunctionOn', (p) =>
      p.functionDeclaration === FOCUS_FRAME
        ? { result: { value: { ok: false, frame: 'https://blocked.example.com/login' } } }
        : { result: { value: { ok: true } } },
    );
    const pressed = await w.control.run(act({ op: 'press', key: 'Enter' }), 1, ORIGIN);
    expect(pressed).toMatchObject({ ok: false, code: 'refused' });
    expect((pressed as { error: string }).error).toContain('blocked.example.com');
    const typed = await w.control.run(act({ op: 'type', text: 'secret' }), 1, ORIGIN);
    expect(typed).toMatchObject({ ok: false, code: 'refused' });
    expect(w.methods()).not.toContain('Input.dispatchKeyEvent');
    expect(w.methods()).not.toContain('Input.insertText');
  });

  it('stops a key sequence when Tab moves focus into such a frame', async () => {
    const w = fakeWorld();
    let tabbed = false;
    w.hooks.set('Input.dispatchKeyEvent', (p) => {
      if (p.key === 'Tab' && p.type === 'keyUp') tabbed = true;
      return {};
    });
    const base = w.hooks;
    base.set('Runtime.callFunctionOn', (p) =>
      p.functionDeclaration === FOCUS_FRAME
        ? {
            result: {
              value: tabbed ? { ok: false, frame: 'https://ask.example.com/' } : { ok: true },
            },
          }
        : { result: { value: { ok: true } } },
    );
    const r = await w.control.run(act({ op: 'press', keys: ['Tab', 'Enter'] }), 1, ORIGIN);
    expect(r).toMatchObject({ ok: false, code: 'refused' });
    const keys = w.sent
      .filter((s) => s.method === 'Input.dispatchKeyEvent')
      .map((s) => s.params.key);
    expect(keys).not.toContain('Enter');
  });

  it('sends no click into a cross-site iframe under the pointer', async () => {
    const w = fakeWorld();
    w.hooks.set('Runtime.callFunctionOn', (p) => {
      if (p.functionDeclaration === POINT_FRAME) {
        return { result: { value: { ok: false, frame: 'https://blocked.example.com/pay' } } };
      }
      if (p.functionDeclaration === RESOLVE_TARGET) return { result: { value: READY } };
      return { result: { value: { ok: true } } };
    });
    const r = await w.control.run(act({ op: 'click', target: '#pay' }), 1, ORIGIN);
    expect(r).toMatchObject({ ok: false, code: 'refused' });
    expect(w.inputs()).toHaveLength(0);
  });

  it("answers no confirm from another site's frame", async () => {
    const w = fakeWorld();
    await w.control.run(act({ op: 'status' }), 1);
    w.emit('Page.javascriptDialogOpening', {
      type: 'confirm',
      message: 'Transfer?',
      url: 'https://blocked.example.com/frame',
    });
    expect(await w.control.run(act({ op: 'dialog', accept: true }), 1)).toMatchObject({
      ok: false,
      code: 'refused',
    });
    // An op's dialog argument does not answer it either.
    expect(
      await w.control.run(act({ op: 'click', target: '#a', dialog: 'accept' }), 1),
    ).toMatchObject({ ok: false, code: 'busy' });
    expect(w.methods()).not.toContain('Page.handleJavaScriptDialog');
  });
});

describe('the op holds its authority from its first step', () => {
  it('answers no dialog when the tab moved to another site before the op ran', async () => {
    const w = fakeWorld();
    await w.control.run(act({ op: 'status' }), 1);
    // The server checked localhost; the tab is now on a blocked site with a confirm open.
    w.navigate('https://blocked.example.com/');
    w.emit('Page.frameNavigated', {
      frame: { id: 'F1', securityOrigin: 'https://blocked.example.com' },
    });
    w.emit('Page.javascriptDialogOpening', {
      type: 'confirm',
      message: 'Wire the money?',
      url: 'https://blocked.example.com/',
    });
    const r = await w.control.run(act({ op: 'click', target: '#a', dialog: 'accept' }), 1, ORIGIN);
    expect(r).toMatchObject({ ok: false, code: 'tab_changed' });
    expect((r as { error: string }).error).not.toContain('Wire the money');
    expect(w.methods()).not.toContain('Page.handleJavaScriptDialog');
    const answered = await w.control.run(act({ op: 'dialog', accept: true }), 1, ORIGIN);
    expect(answered).toMatchObject({ ok: false, code: 'tab_changed' });
    expect(w.methods()).not.toContain('Page.handleJavaScriptDialog');
  });

  it('a navigation op leaves a page question for the agent instead of answering it', async () => {
    const w = fakeWorld();
    await w.control.run(act({ op: 'status' }), 1);
    w.emit('Page.javascriptDialogOpening', { type: 'confirm', message: 'Leave?', url: ORIGIN });
    const r = ok(await w.control.run(act({ op: 'reload', dialog: 'accept' }), 1));
    expect(r.dialog).toMatchObject({ type: 'confirm' });
    expect(w.methods()).not.toContain('Page.handleJavaScriptDialog');
  });

  it('stops when the person presses Take over while the op waits for its target', async () => {
    let polls = 0;
    const w = fakeWorld({
      info: () => (++polls < 3 ? { found: false, count: 0, nearest: [] } : READY),
      onSleep: () => {
        if (polls === 1) w.control.takeOver(1);
      },
    });
    const r = await w.control.run(act({ op: 'click', target: '#late' }), 1, ORIGIN);
    expect(r).toMatchObject({ ok: false, code: 'busy' });
    expect((r as { error: string }).error).toContain('Take over');
    expect(w.inputs()).toHaveLength(0);
  });

  it('stops typing when the person takes over mid-sequence', async () => {
    const w = fakeWorld({ info: { ...READY, desc: 'input#q', tag: 'input', editable: true } });
    w.hooks.set('Input.dispatchKeyEvent', (p) => {
      if (p.key === 'h' && p.type === 'keyUp') w.control.takeOver(1);
      return {};
    });
    const r = await w.control.run(act({ op: 'type', target: '#q', text: 'hi' }), 1, ORIGIN);
    expect(r).toMatchObject({ ok: false, code: 'busy' });
    const keys = w.sent
      .filter((s) => s.method === 'Input.dispatchKeyEvent')
      .map((s) => s.params.key);
    expect(keys).toContain('h');
    expect(keys).not.toContain('i');
  });

  it('while an op holds the tab, input events reported by the tab are not taken as the person', async () => {
    // The cover keeps the person's input off the page; what the tab reports
    // then is the agent's own input, however long after it was sent.
    const w = fakeWorld();
    w.hooks.set('Input.dispatchMouseEvent', () => {
      w.control.noteHumanInput(1);
      w.advance(500);
      return {};
    });
    ok(await w.control.run(act({ op: 'click', target: '#a' }), 1, ORIGIN));
    expect(w.inputs()).toHaveLength(3);
    expect(w.control.tabControl(1).holding).toBe(false);
  });
});

describe('Take over and Reset stop an op at once', () => {
  it('a long wait ends as soon as the person presses Take over, and the tab is released', async () => {
    const w = fakeWorld({ realSleep: true });
    const running = w.control.run(act({ op: 'wait', ms: 20_000, timeoutMs: 20_000 }), 1);
    await new Promise((r) => setTimeout(r, 20));
    expect(w.control.tabControl(1).holding).toBe(true);
    w.control.takeOver(1);
    expect(await running).toMatchObject({ ok: false, code: 'busy' });
    expect(w.control.tabControl(1).holding).toBe(false);
  });

  it("Take over during an evaluate in a frame stops the page's running script", async () => {
    const w = fakeWorld();
    withFrames(w);
    // The frame's script loops forever: Runtime.callFunctionOn never answers.
    w.hooks.set('Runtime.callFunctionOn', (p) =>
      p.objectId === 'doc-C1' ? new Promise(() => {}) : { result: { value: { ok: true } } },
    );
    const running = w.control.run(
      act({ op: 'evaluate', expression: 'while (true) {}', frame: '#child', timeoutMs: 20_000 }),
      1,
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(w.methods()).not.toContain('Runtime.terminateExecution');
    w.control.takeOver(1);
    expect(w.methods()).toContain('Runtime.terminateExecution');
    expect(await running).toMatchObject({ ok: false, code: 'busy' });
    expect(w.control.tabControl(1).holding).toBe(false);
  });

  it("Take over while a click handler is stuck stops the page's script before the tab is released", async () => {
    const w = fakeWorld();
    w.hooks.set('Input.dispatchMouseEvent', (p) =>
      p.type === 'mousePressed' ? new Promise(() => {}) : {},
    );
    const running = w.control.run(act({ op: 'click', target: '#a', timeoutMs: 20_000 }), 1, ORIGIN);
    await new Promise((r) => setTimeout(r, 20));
    w.control.takeOver(1);
    expect(w.methods()).toContain('Runtime.terminateExecution');
    expect(await running).toMatchObject({ ok: false, code: 'busy' });
    expect(w.control.tabControl(1).holding).toBe(false);
  });

  it('the tab is not covered while the person keeps typing; the op waits and is refused', async () => {
    let typing = true;
    const coveredWhileTyping: boolean[] = [];
    const w = fakeWorld({
      onSleep: () => {
        coveredWhileTyping.push(w.control.tabControl(1).holding);
        if (typing) w.control.noteHumanInput(1);
      },
    });
    w.control.noteHumanInput(1);
    const r = await w.control.run(act({ op: 'press', key: 'Enter' }), 1, ORIGIN);
    expect(r).toMatchObject({ ok: false, code: 'busy' });
    expect(coveredWhileTyping.length).toBeGreaterThan(0);
    expect(coveredWhileTyping.every((c) => c === false)).toBe(true);
    expect(w.methods()).not.toContain('Input.dispatchKeyEvent');
    // Once they stop, the op takes the tab and acts.
    typing = false;
    let heldWhenActing = false;
    w.hooks.set('Input.dispatchKeyEvent', () => {
      heldWhenActing = w.control.tabControl(1).holding;
      return {};
    });
    ok(await w.control.run(act({ op: 'press', key: 'Enter' }), 1, ORIGIN));
    expect(heldWhenActing).toBe(true);
  });

  it('Take over during a wait with no script running stops no script', async () => {
    const w = fakeWorld({ realSleep: true });
    const running = w.control.run(act({ op: 'wait', ms: 20_000, timeoutMs: 20_000 }), 1);
    await new Promise((r) => setTimeout(r, 20));
    w.control.takeOver(1);
    await running;
    expect(w.methods()).not.toContain('Runtime.terminateExecution');
  });

  it('Reset during a running evaluate stops its script too', async () => {
    const w = fakeWorld();
    w.hooks.set('Runtime.evaluate', () => new Promise(() => {}));
    const running = w.control.run(
      act({ op: 'evaluate', expression: 'while (true) {}', timeoutMs: 20_000 }),
      1,
    );
    await new Promise((r) => setTimeout(r, 20));
    await w.control.resetByHuman(1);
    expect(await running).toMatchObject({ ok: false, code: 'tab_changed' });
    expect(w.methods()).toContain('Runtime.terminateExecution');
  });

  it('a navigation stops when Take over comes during tab setup', async () => {
    const w = fakeWorld();
    let first = true;
    w.hooks.set('Page.getFrameTree', () => {
      if (first) {
        first = false;
        w.control.takeOver(1);
      }
      return { frameTree: { frame: { id: 'F1', securityOrigin: ORIGIN } } };
    });
    const r = await w.control.run(act({ op: 'navigate', url: 'http://localhost:4000/' }), 1);
    expect(r).toMatchObject({ ok: false, code: 'busy' });
    expect(w.browser.navigateTab).not.toHaveBeenCalled();
  });

  it('Reset stops a running op at once but not one still waiting its turn', async () => {
    const w = fakeWorld({ realSleep: true });
    const running = w.control.run(act({ op: 'wait', ms: 20_000, timeoutMs: 20_000 }), 1);
    const queuedOp = w.control.run(act({ op: 'wait', ms: 10, timeoutMs: 1000 }), 1);
    await new Promise((r) => setTimeout(r, 20));
    await w.control.resetByHuman(1);
    expect(await running).toMatchObject({ ok: false, code: 'tab_changed' });
    ok(await queuedOp);
  });
});

describe('one deadline per op', () => {
  it('sends nothing once the op has used its time, even if its target turns up', async () => {
    let polls = 0;
    const w = fakeWorld({
      info: () => (++polls < 3 ? { found: false, count: 0, nearest: [] } : READY),
      onSleep: () => {
        if (polls === 2) w.advance(30_000);
      },
    });
    const r = await w.control.run(
      act({ op: 'click', target: '#late', timeoutMs: 25_000 }),
      1,
      ORIGIN,
    );
    expect(r).toMatchObject({ ok: false });
    expect(w.inputs()).toHaveLength(0);
  });

  it('settling after an action is cut to what is left', async () => {
    const w = fakeWorld();
    let clicked = -1;
    w.hooks.set('Input.dispatchMouseEvent', (p) => {
      if (p.type === 'mouseReleased') clicked = w.clock();
      return {};
    });
    // The page keeps loading after the click.
    w.setLoading(true);
    const started = w.clock();
    ok(await w.control.run(act({ op: 'click', target: '#a' }), 1, ORIGIN));
    expect(clicked).toBeGreaterThan(0);
    expect(w.clock() - started).toBeLessThanOrEqual(27_000 + 200);
  });

  it('an op that waited behind others past its time does nothing', async () => {
    const w = fakeWorld();
    let release: () => void = () => {};
    w.hooks.set(
      'Runtime.evaluate',
      () =>
        new Promise(
          (resolve) => (release = () => resolve({ result: { type: 'number', value: 1 } })),
        ),
    );
    const firstOp = w.control.run(act({ op: 'evaluate', expression: '1', timeoutMs: 5000 }), 1);
    await new Promise((r) => setTimeout(r, 0));
    const secondOp = w.control.run(act({ op: 'press', key: 'Enter' }), 1, ORIGIN);
    await new Promise((r) => setTimeout(r, 0));
    w.advance(28_000);
    release();
    await firstOp;
    expect(await secondOp).toMatchObject({ ok: false, code: 'timeout' });
    expect(w.methods()).not.toContain('Input.dispatchKeyEvent');
  });
});

describe('timed waits', () => {
  it('waits the whole time it reports', async () => {
    const w = fakeWorld();
    const start = w.clock();
    const r = ok(await w.control.run(act({ op: 'wait', ms: 10_000 }), 1));
    expect(r.summary).toBe('Waited 10000 ms.');
    expect(w.clock() - start).toBeGreaterThanOrEqual(10_000);
  });

  it('refuses up front a wait longer than the op has left, without waiting', async () => {
    const w = fakeWorld();
    const r = await w.control.run(
      { op: 'wait', for: { kind: 'time', ms: 10_000 }, timeoutMs: 100 } as DevtoolsControlAction,
      1,
    );
    expect(r).toMatchObject({ ok: false, code: 'timeout' });
    expect((r as { error: string }).error).toContain('Nothing was waited');
    // With the op's own time limit nearly used up.
    const later = fakeWorld();
    later.hooks.set('Page.getFrameTree', () => {
      later.advance(20_000);
      return { frameTree: { frame: { id: 'F1', securityOrigin: ORIGIN } } };
    });
    const late = await later.control.run(act({ op: 'wait', ms: 10_000 }), 1);
    expect(late).toMatchObject({ ok: false, code: 'timeout' });
  });
});

describe('waiting for network idle', () => {
  const pending = { kind: 'network', state: 'pending', resourceType: 'Fetch' };
  it('counts a request already open before the agent first used the tab', async () => {
    const w = fakeWorld();
    w.setNetwork([pending]);
    const r = await w.control.run(act({ op: 'wait', for: 'networkidle', timeoutMs: 2000 }), 1);
    expect(r).toMatchObject({ ok: false, code: 'timeout' });
    expect((r as { error: string }).error).toContain('1 request(s) still open');
  });

  it('is idle once nothing is open, ignoring long-lived streams', async () => {
    const w = fakeWorld();
    w.setNetwork([
      { kind: 'network', state: 'finished', resourceType: 'Fetch' },
      { kind: 'network', state: 'pending', resourceType: 'EventSource' },
      { kind: 'marker', state: '', resourceType: '' },
    ]);
    ok(await w.control.run(act({ op: 'wait', for: 'networkidle', timeoutMs: 2000 }), 1));
  });
});

describe('upload', () => {
  function worktree() {
    const root = mkdtempSync(path.join(os.tmpdir(), 'ah-upload-'));
    mkdirSync(path.join(root, 'fixtures'));
    writeFileSync(path.join(root, 'fixtures', 'a.png'), 'png');
    const outside = mkdtempSync(path.join(os.tmpdir(), 'ah-outside-'));
    writeFileSync(path.join(outside, 'secret.txt'), 'x');
    return { root, outside };
  }

  it('attaches a worktree file to the file input', async () => {
    const { root } = worktree();
    const w = fakeWorld();
    const r = ok(
      await w.control.run(
        act({ op: 'upload', target: '#file', files: 'fixtures/a.png' }),
        1,
        undefined,
        { worktree: root },
      ),
    );
    const set = w.sent.find((s) => s.method === 'DOM.setFileInputFiles')!;
    expect(set.params.objectId).toBe('file-1');
    expect(set.params.files[0].endsWith(path.join('fixtures', 'a.png'))).toBe(true);
    expect(r.summary).toContain('Attached "fixtures/a.png"');
  });

  it('refuses paths outside the worktree, through .. or absolute', async () => {
    const { root, outside } = worktree();
    for (const p of [
      '../' + path.basename(outside) + '/secret.txt',
      path.join(outside, 'secret.txt'),
    ]) {
      const w = fakeWorld();
      const r = await w.control.run(
        act({ op: 'upload', target: '#file', files: p }),
        1,
        undefined,
        { worktree: root },
      );
      expect(r).toMatchObject({ ok: false, code: 'refused' });
      expect(w.methods()).not.toContain('DOM.setFileInputFiles');
    }
  });

  it('attaches to a hidden file input (a custom upload widget)', async () => {
    const { root } = worktree();
    const w = fakeWorld({
      info: { ...READY, visible: false, stable: false, desc: 'input#file[type=file]' },
    });
    ok(
      await w.control.run(
        act({ op: 'upload', target: '#file', files: 'fixtures/a.png', timeoutMs: 100 }),
        1,
        undefined,
        { worktree: root },
      ),
    );
    expect(w.methods()).toContain('DOM.setFileInputFiles');
  });

  it('chooses in a hidden native select', async () => {
    const w = fakeWorld({
      info: { ...READY, visible: false, stable: false, tag: 'select', desc: 'select#c' },
    });
    w.hooks.set('Runtime.callFunctionOn', (p) => {
      if (p.functionDeclaration === RESOLVE_TARGET) {
        return p.arguments?.[2]?.value === 'element'
          ? { result: { objectId: 'sel' } }
          : {
              result: {
                value: { ...READY, visible: false, stable: false, tag: 'select', desc: 'select#c' },
              },
            };
      }
      return { result: { value: { ok: true, chosen: ['France'] } } };
    });
    const r = ok(
      await w.control.run(act({ op: 'select', target: '#c', value: 'fr', timeoutMs: 100 }), 1),
    );
    expect(r.summary).toContain('"France"');
  });

  it('refuses several files for a single-file input, and needs a worktree', async () => {
    const { root } = worktree();
    writeFileSync(path.join(root, 'b.txt'), 'b');
    const w = fakeWorld();
    const r = await w.control.run(
      act({ op: 'upload', target: '#file', files: ['fixtures/a.png', 'b.txt'] }),
      1,
      undefined,
      { worktree: root },
    );
    expect(r).toMatchObject({ ok: false, code: 'bad_request' });
    const none = await w.control.run(
      act({ op: 'upload', target: '#file', files: 'b.txt' }),
      1,
      undefined,
      { worktree: null },
    );
    expect(none).toMatchObject({ ok: false, code: 'failed' });
  });
});

describe('evaluate', () => {
  it('returns objects serialized, with the size cap', async () => {
    const w = fakeWorld();
    w.hooks.set('Runtime.evaluate', () => ({ result: { type: 'object', objectId: 'o1' } }));
    const r = ok(await w.control.run(act({ op: 'evaluate', expression: '({a:1})' }), 1));
    expect(r.value).toEqual({ type: 'object', text: '{"a":1}', chars: 7, truncated: false });
    const call = w.sent.find((s) => s.method === 'Runtime.evaluate')!.params;
    expect(call).toMatchObject({
      awaitPromise: true,
      replMode: true,
      userGesture: true,
      timeout: 5000,
    });
    expect(w.methods()).toContain('Runtime.releaseObjectGroup');
  });

  it('returns primitives and cuts long strings', async () => {
    const w = fakeWorld();
    w.hooks.set('Runtime.evaluate', () => ({
      result: { type: 'string', value: 'y'.repeat(1000) },
    }));
    const r = ok(await w.control.run(act({ op: 'evaluate', expression: 's', maxBytes: 300 }), 1));
    expect(r.value.text).toHaveLength(300);
    expect(r.value).toMatchObject({ type: 'string', truncated: true, chars: 1002 });
  });

  it('reports a thrown error with its stack', async () => {
    const w = fakeWorld();
    w.hooks.set('Runtime.evaluate', () => ({
      result: { type: 'object', subtype: 'error' },
      exceptionDetails: {
        text: 'Uncaught',
        lineNumber: 0,
        columnNumber: 4,
        exception: { description: 'TypeError: x is not a function\n    at <anonymous>:1:5' },
      },
    }));
    const r = ok(await w.control.run(act({ op: 'evaluate', expression: 'x()' }), 1));
    expect(r.exception).toEqual({
      message: 'TypeError: x is not a function',
      stack: '    at <anonymous>:1:5',
      line: 1,
      column: 5,
    });
  });

  it('times out a promise that never settles', async () => {
    const w = fakeWorld();
    w.hooks.set('Runtime.evaluate', () => new Promise(() => {}));
    const r = await w.control.run(
      act({ op: 'evaluate', expression: 'new Promise(()=>{})', timeoutMs: 20 }),
      1,
    );
    expect(r).toMatchObject({ ok: false, code: 'timeout' });
    expect((r as { error: string }).error).toContain('20 ms');
  });

  it('bounds reading the result too: a getter that never returns stops the script and frees the tab', async () => {
    const w = fakeWorld();
    w.hooks.set('Runtime.evaluate', () => ({ result: { type: 'object', objectId: 'o1' } }));
    w.hooks.set('Runtime.callFunctionOn', (p) =>
      p.functionDeclaration === SERIALIZE_VALUE
        ? new Promise(() => {})
        : { result: { value: { ok: true } } },
    );
    const r = await w.control.run(
      act({ op: 'evaluate', expression: '({ get value() { while (true) {} } })', timeoutMs: 30 }),
      1,
    );
    expect(r).toMatchObject({ ok: false, code: 'timeout' });
    expect(w.methods()).toContain('Runtime.terminateExecution');
    // The tab's queue is free for the next op.
    w.hooks.delete('Runtime.callFunctionOn');
    w.hooks.delete('Runtime.evaluate');
    ok(await w.control.run(act({ op: 'status' }), 1));
  });

  it('a command left waiting behind a dialog is not stopped when it times out', async () => {
    const w = fakeWorld();
    w.hooks.set('Input.dispatchMouseEvent', (p) => {
      if (p.type !== 'mouseReleased') return {};
      w.emit('Page.javascriptDialogOpening', { type: 'confirm', message: 'Sure?', url: ORIGIN });
      return new Promise(() => {});
    });
    ok(await w.control.run(act({ op: 'click', target: '#a' }), 1));
    await new Promise((r) => setTimeout(r, 1100));
    expect(w.methods()).not.toContain('Runtime.terminateExecution');
  });

  it('a page helper script that never answers is stopped, and so is any command', async () => {
    const w = fakeWorld();
    w.hooks.set('Runtime.callFunctionOn', () => new Promise(() => {}));
    const r = await w.control.run(act({ op: 'click', target: '#a' }), 1);
    expect(r).toMatchObject({ ok: false, code: 'timeout' });
    expect(w.methods()).toContain('Runtime.terminateExecution');
    w.hooks.delete('Runtime.callFunctionOn');
    w.hooks.set('Input.dispatchMouseEvent', () => new Promise(() => {}));
    const hung = await w.control.run(act({ op: 'click', target: '#a' }), 1);
    expect(hung).toMatchObject({ ok: false, code: 'timeout' });
    w.hooks.delete('Input.dispatchMouseEvent');
    ok(await w.control.run(act({ op: 'click', target: '#a' }), 1));
  });

  it("an evaluate stopped by a dialog never stops a later op's script when its deadline passes", async () => {
    const w = fakeWorld();
    w.hooks.set('Runtime.evaluate', () => {
      w.emit('Page.javascriptDialogOpening', {
        type: 'confirm',
        message: 'Continue?',
        url: ORIGIN,
      });
      return new Promise(() => {});
    });
    const first = ok(
      await w.control.run(
        act({
          op: 'evaluate',
          expression: "confirm('Continue?'); new Promise(() => {})",
          timeoutMs: 30,
        }),
        1,
      ),
    );
    expect(first.dialog).toMatchObject({ type: 'confirm' });
    ok(await w.control.run(act({ op: 'dialog', accept: true }), 1));
    // A later evaluate runs while the first one's deadline passes.
    let release: () => void = () => {};
    w.hooks.set(
      'Runtime.evaluate',
      () =>
        new Promise(
          (resolve) => (release = () => resolve({ result: { type: 'number', value: 2 } })),
        ),
    );
    const second = w.control.run(act({ op: 'evaluate', expression: '1+1', timeoutMs: 2000 }), 1);
    await new Promise((r) => setTimeout(r, 400));
    expect(w.methods()).not.toContain('Runtime.terminateExecution');
    release();
    expect(ok(await second).value).toMatchObject({ text: '2' });
  });

  it("runs in a same-origin frame by selector, through the frame's own document", async () => {
    const w = fakeWorld();
    withFrames(w);
    w.hooks.set('Runtime.callFunctionOn', (p) =>
      p.objectId === 'doc-C1'
        ? { result: { type: 'number', value: 3 } }
        : { result: { value: {} } },
    );
    const r = ok(
      await w.control.run(act({ op: 'evaluate', expression: '1+2', frame: '#child' }), 1),
    );
    expect(r.value).toMatchObject({ type: 'number', text: '3' });
    expect(r.frame).toMatchObject({ id: 'C1', origin: ORIGIN, outOfProcess: false });
    const call = w.sent.find(
      (s) => s.method === 'Runtime.callFunctionOn' && s.params?.objectId === 'doc-C1',
    )!;
    expect(call.params.functionDeclaration).toContain('globalThis.eval');
    expect(call.session).toBeUndefined();
  });

  it('runs in an out-of-process iframe on its own session, by frame id and by URL', async () => {
    const w = fakeWorld();
    withFrames(w);
    const byId = ok(
      await w.control.run(
        act({ op: 'evaluate', expression: 'location.host', frame: OOPIF_ID, frameOrigin: PAY }),
        1,
      ),
    );
    expect(byId.value).toMatchObject({ text: '"pay.example"' });
    const call = w.sent.find(
      (s) => s.method === 'Runtime.callFunctionOn' && s.params?.objectId === `doc-${OOPIF_ID}`,
    )!;
    expect(call.session).toBe('S-pay');
    expect(call.params.arguments).toEqual([{ value: 'location.host' }]);
    const byUrl = ok(
      await w.control.run(
        act({ op: 'evaluate', expression: '1', frame: 'url:pay.example/*', frameOrigin: PAY }),
        1,
      ),
    );
    expect(byUrl.frame).toMatchObject({ id: OOPIF_ID, outOfProcess: true });
  });

  it('runs in an iframe nested in an out-of-process frame through that session', async () => {
    const w = fakeWorld();
    withFrames(w);
    w.hooks.set('Runtime.callFunctionOn', (p, s) =>
      p.objectId === 'doc-N1' && s === 'S-pay'
        ? { result: { type: 'string', value: 'nested' } }
        : { result: { value: {} } },
    );
    const r = ok(
      await w.control.run(
        act({ op: 'evaluate', expression: 'name', frame: 'N1', frameOrigin: PAY }),
        1,
      ),
    );
    expect(r.value).toMatchObject({ text: '"nested"' });
    expect(
      w.sent.find((s) => s.method === 'Page.createIsolatedWorld' && s.params.frameId === 'N1')!,
    ).toMatchObject({
      session: 'S-pay',
      params: { frameId: 'N1' },
    });
  });

  it('refuses a frame that shows another site than the server judged, and an unpinned cross-site one', async () => {
    const w = fakeWorld();
    withFrames(w);
    expect(
      await w.control.run(
        act({
          op: 'evaluate',
          expression: '1',
          frame: OOPIF_ID,
          frameOrigin: 'https://other.example',
        }),
        1,
      ),
    ).toMatchObject({ ok: false, code: 'tab_changed' });
    expect(
      await w.control.run(act({ op: 'evaluate', expression: '1', frame: OOPIF_ID }), 1),
    ).toMatchObject({ ok: false, code: 'tab_changed' });
    expect(w.sent.some((s) => s.session === 'S-pay' && s.method === 'Runtime.evaluate')).toBe(
      false,
    );
  });

  it('runs nothing when the frame navigated to another site after it was looked up', async () => {
    const w = fakeWorld();
    const { realOrigin } = withFrames(w);
    // The tree said pay.example; the document in the frame now is another site's.
    realOrigin[OOPIF_ID] = 'https://evil.example';
    expect(
      await w.control.run(
        act({ op: 'evaluate', expression: 'steal()', frame: OOPIF_ID, frameOrigin: PAY }),
        1,
      ),
    ).toMatchObject({ ok: false, code: 'tab_changed' });
    expect(
      w.sent.some(
        (s) =>
          s.method === 'Runtime.callFunctionOn' &&
          JSON.stringify(s.params.arguments ?? []).includes('steal()'),
      ),
    ).toBe(false);
  });

  it('an out-of-process frame keeps its session when the page tree fills the frame cap', async () => {
    const w = fakeWorld();
    withFrames(w);
    const base = w.hooks.get('Page.getFrameTree')!;
    w.hooks.set('Page.getFrameTree', (p, s) => {
      if (s) return base(p, s);
      const fillers = Array.from({ length: 199 }, (_, i) => ({
        frame: { id: `X${i}`, parentId: 'F1', url: `${ORIGIN}/x`, securityOrigin: ORIGIN },
      }));
      return {
        frameTree: {
          frame: { id: 'F1', url: `${ORIGIN}/form`, securityOrigin: ORIGIN },
          childFrames: [
            { frame: { id: OOPIF_ID, parentId: 'F1', url: `${PAY}/form`, securityOrigin: PAY } },
            ...fillers,
          ],
        },
      };
    });
    const r = ok(
      await w.control.run(
        act({ op: 'evaluate', expression: '1', frame: OOPIF_ID, frameOrigin: PAY }),
        1,
      ),
    );
    expect(r.frame).toMatchObject({ outOfProcess: true });
    expect(
      w.sent.find(
        (s) => s.method === 'Runtime.callFunctionOn' && s.params?.objectId === `doc-${OOPIF_ID}`,
      )!.session,
    ).toBe('S-pay');
  });

  it('runs in srcdoc and about:blank frames by the origin they inherit', async () => {
    const w = fakeWorld();
    const { realOrigin } = withFrames(w);
    for (const id of ['S1', 'B1']) {
      const r = ok(await w.control.run(act({ op: 'evaluate', expression: '1', frame: id }), 1));
      expect(r.frame).toMatchObject({ id, origin: ORIGIN });
      expect(
        w.sent.some(
          (s) => s.method === 'Runtime.callFunctionOn' && s.params?.objectId === `doc-${id}`,
        ),
      ).toBe(true);
    }
    // An opaque (sandboxed) document is refused.
    realOrigin.B1 = 'null';
    expect(
      await w.control.run(act({ op: 'evaluate', expression: '1', frame: 'B1' }), 1),
    ).toMatchObject({ ok: false, code: 'tab_changed' });
  });

  it('a frame the tree reports opaque is listed with no site and never runs', async () => {
    const w = fakeWorld();
    withFrames(w);
    const base = w.hooks.get('Page.getFrameTree')!;
    w.hooks.set('Page.getFrameTree', (p, s) => {
      const tree = base(p, s);
      if (!s) {
        tree.frameTree.childFrames.push({
          frame: { id: 'X1', parentId: 'F1', url: 'about:srcdoc', securityOrigin: 'null' },
        });
      }
      return tree;
    });
    const listed = ok(await w.control.run(act({ op: 'frames' }), 1));
    expect(listed.frames.find((f: any) => f.id === 'X1').origin).toBeNull();
    expect(
      await w.control.run(act({ op: 'evaluate', expression: '1', frame: 'X1' }), 1),
    ).toMatchObject({ ok: false, code: 'tab_changed' });
  });

  it('names a frame that matches nothing', async () => {
    const w = fakeWorld();
    withFrames(w);
    expect(
      await w.control.run(act({ op: 'evaluate', expression: '1', frame: 'url:nowhere' }), 1),
    ).toMatchObject({ ok: false, code: 'no_match' });
  });

  it('lists every frame with its site, out-of-process ones from their sessions', async () => {
    const w = fakeWorld();
    withFrames(w);
    const r = ok(await w.control.run(act({ op: 'frames' }), 1));
    expect(r.frames.map((f: any) => [f.id, f.origin, f.outOfProcess])).toEqual([
      ['F1', ORIGIN, false],
      ['C1', ORIGIN, false],
      ['S1', ORIGIN, false],
      ['B1', ORIGIN, false],
      [OOPIF_ID, PAY, true],
      ['N1', PAY, true],
    ]);
    const one = ok(await w.control.run(act({ op: 'frames', frame: '#pay' }), 1));
    expect(one.frames).toEqual([expect.objectContaining({ id: OOPIF_ID })]);
  });
});

const PAY = 'https://pay.example';
const OOPIF_ID = 'AB'.repeat(16);

/**
 * A page with a same-origin iframe (C1, element #child) and an out-of-process
 * iframe of pay.example (element #pay) on child session S-pay, which holds a
 * nested frame N1.
 */
function withFrames(w: ReturnType<typeof fakeWorld>) {
  /** Each frame's real security origin, as an isolated world in it reads it. */
  const realOrigin: Record<string, string> = {
    F1: ORIGIN,
    C1: ORIGIN,
    S1: ORIGIN,
    B1: ORIGIN,
    [OOPIF_ID]: PAY,
    N1: PAY,
  };
  w.setChildren([{ sessionId: 'S-pay', type: 'iframe', url: `${PAY}/form` }]);
  w.hooks.set('Page.getFrameTree', (_p, s) =>
    s === 'S-pay'
      ? {
          frameTree: {
            frame: { id: OOPIF_ID, parentId: 'F1', url: `${PAY}/form`, securityOrigin: PAY },
            childFrames: [
              { frame: { id: 'N1', parentId: OOPIF_ID, url: `${PAY}/n`, securityOrigin: PAY } },
            ],
          },
        }
      : {
          frameTree: {
            frame: { id: 'F1', url: `${ORIGIN}/form`, securityOrigin: ORIGIN },
            childFrames: [
              { frame: { id: 'C1', parentId: 'F1', url: `${ORIGIN}/c`, securityOrigin: ORIGIN } },
              // Chromium reports "://" for a srcdoc frame; its document has the parent's origin.
              { frame: { id: 'S1', parentId: 'F1', url: 'about:srcdoc', securityOrigin: '://' } },
              { frame: { id: 'B1', parentId: 'F1', url: 'about:blank', securityOrigin: '://' } },
              { frame: { id: OOPIF_ID, parentId: 'F1', url: `${PAY}/form`, securityOrigin: PAY } },
            ],
          },
        },
  );
  const contexts = new Map<number, string>();
  const nodes: string[] = [];
  const nodeOf = (frameId: string) => {
    if (!nodes.includes(frameId)) nodes.push(frameId);
    return nodes.indexOf(frameId) + 1;
  };
  w.hooks.set('Page.createIsolatedWorld', (p) => {
    const id = 500 + contexts.size;
    contexts.set(id, p.frameId);
    return { executionContextId: id };
  });
  w.hooks.set('Runtime.evaluate', (p, s) => {
    const frameId = contexts.get(p.contextId);
    if (frameId && p.expression === 'self.origin')
      return { result: { type: 'string', value: realOrigin[frameId] } };
    if (frameId && p.expression === 'document')
      return { result: { type: 'object', objectId: `iso-${frameId}` } };
    if (String(p.expression).startsWith('document.querySelector('))
      return {
        result: { type: 'object', objectId: p.expression.includes('#pay') ? 'el-pay' : 'el-child' },
      };
    void s;
    return { result: { type: 'number', value: 1 } };
  });
  w.hooks.set('DOM.describeNode', (p) =>
    p.objectId === 'el-pay'
      ? { node: { frameId: OOPIF_ID } }
      : p.objectId === 'el-child'
        ? { node: { frameId: 'C1' } }
        : { node: { backendNodeId: nodeOf(String(p.objectId).slice(4)) } },
  );
  w.hooks.set('DOM.resolveNode', (p) => ({
    object: { objectId: `doc-${nodes[p.backendNodeId - 1]}` },
  }));
  w.hooks.set('Runtime.callFunctionOn', (p) =>
    p.objectId === `doc-${OOPIF_ID}`
      ? { result: { type: 'string', value: 'pay.example' } }
      : { result: { value: {} } },
  );
  return { realOrigin };
}

describe('cookies and storage', () => {
  it('sets a cookie on the tab site and reports no value', async () => {
    const w = fakeWorld();
    const r = ok(
      await w.control.run(act({ op: 'set_cookie', name: 'sid', value: 'tok', httpOnly: true }), 1),
    );
    expect(w.sent.find((s) => s.method === 'Network.setCookie')!.params).toMatchObject({
      name: 'sid',
      value: 'tok',
      url: `${ORIGIN}/`,
      httpOnly: true,
    });
    expect(r.summary).not.toContain('tok');
    w.hooks.set('Network.setCookie', () => ({ success: false }));
    expect(
      await w.control.run(act({ op: 'set_cookie', name: 'x', value: 'y', path: '/a' }), 1),
    ).toMatchObject({ ok: false, code: 'bad_request' });
  });

  it("refuses a cookie domain that is not the tab's site before sending anything", async () => {
    const w = fakeWorld();
    for (const raw of [
      { op: 'delete_cookie', name: 'session', domain: 'blocked.example.com' },
      { op: 'set_cookie', name: 'session', value: 'x', domain: '.bank.example' },
      { op: 'delete_cookie', name: 'session', domain: 'host' },
    ]) {
      const r = await w.control.run(act(raw), 1);
      expect(r).toMatchObject({ ok: false, code: 'refused' });
    }
    expect(w.methods()).not.toContain('Network.deleteCookies');
    expect(w.methods()).not.toContain('Network.setCookie');
    // The tab's own host is fine.
    ok(await w.control.run(act({ op: 'delete_cookie', name: 'a', domain: 'localhost' }), 1));
    expect(w.methods()).toContain('Network.deleteCookies');
  });

  it("clears every cookie of the tab's site at any path, and no other site's", async () => {
    const w = fakeWorld();
    w.hooks.set('Storage.getCookies', () => ({
      cookies: [
        { name: 'a', domain: 'localhost', path: '/' },
        { name: 'b', domain: 'localhost', path: '/app' },
        { name: 'c', domain: '.example.com', path: '/' },
      ],
    }));
    const r = ok(await w.control.run(act({ op: 'clear_storage', kind: 'cookies' }), 1));
    expect(r.summary).toBe(`Cleared 2 cookie(s) of ${ORIGIN}.`);
    expect(w.sent.filter((s) => s.method === 'Network.deleteCookies').map((s) => s.params)).toEqual(
      [
        { name: 'a', domain: 'localhost', path: '/' },
        { name: 'b', domain: 'localhost', path: '/app' },
      ],
    );
    ok(await w.control.run(act({ op: 'clear_storage' }), 1));
    expect(w.sent.find((s) => s.method === 'Storage.clearDataForOrigin')!.params).toEqual({
      origin: ORIGIN,
      storageTypes: 'all',
    });
  });
});

describe('interception, emulation and throttling state', () => {
  it('shows active state in the badge, lists it, and Reset by the person clears it', async () => {
    const w = fakeWorld();
    ok(await w.control.run(act({ op: 'intercept', url: '*/api/*', body: '[]' }), 1));
    ok(await w.control.run(act({ op: 'throttle', network: 'slow3g', cpu: 4 }), 1));
    ok(
      await w.control.run(
        act({ op: 'emulate', device: 'iphone-15', geolocation: { lat: 1, lng: 2 } }),
        1,
      ),
    );
    expect(w.geo).toHaveBeenCalledWith(101, true);
    expect(w.control.tabControl(1).badge).toBe('1 intercept · Slow 3G · CPU 4x · iPhone 15 · geo');
    const status = ok(await w.control.run(act({ op: 'status' }), 1)).status;
    expect(status.rules[0]).toMatchObject({ id: 'r1', action: 'stub', origin: ORIGIN });
    expect(status.emulation.device).toBe('iphone-15');
    expect(isDomainHeld(w.capture, 1, 'Page')).toBe(true);

    await w.control.resetByHuman(1);
    expect(w.control.tabControl(1).badge).toBeNull();
    expect(w.methods()).toEqual(
      expect.arrayContaining([
        'Fetch.disable',
        'Emulation.clearDeviceMetricsOverride',
        'Emulation.clearGeolocationOverride',
        'Emulation.setCPUThrottlingRate',
      ]),
    );
    expect(
      w.sent.filter((s) => s.method === 'Network.emulateNetworkConditions').at(-1)!.params,
    ).toMatchObject({
      downloadThroughput: -1,
    });
    expect(w.geo).toHaveBeenLastCalledWith(101, false);
    // The agent hears of it once, on its next op.
    const next = ok(await w.control.run(act({ op: 'status' }), 1));
    expect(next.details.join(' ')).toContain('The human pressed Reset');
    expect(next.status.humanReset).not.toBeNull();
    const after = ok(await w.control.run(act({ op: 'status' }), 1));
    expect(after.details ?? []).toEqual([]);
  });

  it('removes rules by id and the agent can reset everything', async () => {
    const w = fakeWorld();
    ok(await w.control.run(act({ op: 'intercept', url: '/a', action: 'block' }), 1));
    ok(await w.control.run(act({ op: 'intercept', url: '/b', action: 'block' }), 1));
    expect(
      ok(await w.control.run(act({ op: 'intercept_remove', id: 'r1' }), 1)).status.rules.map(
        (r: any) => r.id,
      ),
    ).toEqual(['r2']);
    expect(await w.control.run(act({ op: 'intercept_remove', id: 'r9' }), 1)).toMatchObject({
      ok: false,
    });
    ok(await w.control.run(act({ op: 'emulate', timezone: 'Asia/Tokyo', locale: 'ja-JP' }), 1));
    const r = ok(await w.control.run(act({ op: 'reset' }), 1));
    expect(r.summary).toBe('Reset 1 interception rule(s), emulation.');
    expect(
      w.sent.find(
        (s) => s.method === 'Emulation.setTimezoneOverride' && s.params.timezoneId === '',
      ),
    ).toBeTruthy();
    expect(w.control.tabControl(1).badge).toBeNull();
  });

  it('a desktop preset after a phone clears the phone user agent and touch, and device null clears all three', async () => {
    const w = fakeWorld();
    ok(await w.control.run(act({ op: 'emulate', device: 'iphone-15' }), 1));
    ok(await w.control.run(act({ op: 'emulate', device: 'desktop-1920' }), 1));
    const ua = w.sent
      .filter((s) => s.method === 'Emulation.setUserAgentOverride')
      .map((s) => s.params.userAgent);
    expect(ua.at(-1)).toBe('');
    expect(
      w.sent.filter((s) => s.method === 'Emulation.setTouchEmulationEnabled').at(-1)!.params,
    ).toEqual({ enabled: false });
    expect(w.control.tabControl(1).badge).toBe('Desktop 1920x1080');
    ok(await w.control.run(act({ op: 'emulate', device: 'iphone-15' }), 1));
    const before = w.sent.length;
    ok(await w.control.run(act({ op: 'emulate', device: null }), 1));
    expect(w.sent.slice(before).map((s) => s.method)).toEqual(
      expect.arrayContaining([
        'Emulation.clearDeviceMetricsOverride',
        'Emulation.setUserAgentOverride',
        'Emulation.setTouchEmulationEnabled',
      ]),
    );
    expect(w.control.tabControl(1).badge).toBeNull();
  });

  it('Reset during an emulate op wins: the op sends nothing more and Reset clears again after it', async () => {
    const w = fakeWorld();
    ok(await w.control.run(act({ op: 'throttle', cpu: 2 }), 1));
    let release: () => void = () => {};
    w.hooks.set(
      'Emulation.setDeviceMetricsOverride',
      () => new Promise<object>((resolve) => (release = () => resolve({}))),
    );
    const running = w.control.run(act({ op: 'emulate', device: 'iphone-15', locale: 'fr-FR' }), 1);
    await new Promise((r) => setTimeout(r, 0));
    const reset = w.control.resetByHuman(1);
    await new Promise((r) => setTimeout(r, 0));
    release();
    const r = await running;
    await reset;
    expect(r).toMatchObject({ ok: false, code: 'tab_changed' });
    // Nothing of the op after the Reset: no phone user agent, no locale.
    expect(
      w.sent.some(
        (s) => s.method === 'Emulation.setUserAgentOverride' && s.params.userAgent !== '',
      ),
    ).toBe(false);
    expect(w.sent.some((s) => s.method === 'Emulation.setLocaleOverride' && s.params.locale)).toBe(
      false,
    );
    // The last word on the viewport is a clear.
    const metrics = w.sent
      .filter((s) => s.method.includes('DeviceMetricsOverride'))
      .map((s) => s.method);
    expect(metrics.at(-1)).toBe('Emulation.clearDeviceMetricsOverride');
    expect(w.control.tabControl(1).badge).toBeNull();
    const next = ok(await w.control.run(act({ op: 'status' }), 1));
    expect(next.details.join(' ')).toContain('The human pressed Reset');
  });

  it('clears one emulation setting with null', async () => {
    const w = fakeWorld();
    ok(
      await w.control.run(
        act({ op: 'emulate', viewport: { width: 400, height: 800 }, userAgent: 'UA/1' }),
        1,
      ),
    );
    expect(w.control.tabControl(1).badge).toBe('400x800 · UA');
    ok(await w.control.run(act({ op: 'emulate', viewport: null, userAgent: null }), 1));
    expect(w.control.tabControl(1).badge).toBeNull();
    expect(
      w.sent.filter((s) => s.method === 'Emulation.setUserAgentOverride').at(-1)!.params,
    ).toEqual({ userAgent: '' });
  });

  it('a dropped or paused connection clears the state and tells the agent', async () => {
    const w = fakeWorld();
    ok(await w.control.run(act({ op: 'intercept', url: '/a', action: 'block' }), 1));
    w.setAttach({ state: 'paused', since: 5 });
    w.control.connectionChanged(1);
    await new Promise((r) => setTimeout(r, 0));
    expect(w.control.hasState(1)).toBe(false);
    expect(isDomainHeld(w.capture, 1, 'Page')).toBe(false);
    expect(await w.control.run(act({ op: 'click', target: '#a' }), 1)).toMatchObject({
      ok: false,
      code: 'not_attached',
    });
    w.setAttach({ state: 'recording', since: 6 });
    const r = ok(await w.control.run(act({ op: 'status' }), 1));
    expect(r.details.join(' ')).toContain('paused recording');
  });

  it('closing the tab tears everything down', async () => {
    const w = fakeWorld();
    ok(await w.control.run(act({ op: 'emulate', geolocation: { lat: 1, lng: 2 } }), 1));
    w.control.tabClosed(1);
    await new Promise((r) => setTimeout(r, 0));
    expect(w.control.hasState(1)).toBe(false);
    expect(w.geo).toHaveBeenLastCalledWith(101, false);
    expect(w.control.tabControl(1).badge).toBeNull();
  });
});

describe('turn-taking, pinning and navigation', () => {
  it('waits for the person to stop using the tab before it acts', async () => {
    const w = fakeWorld();
    w.control.noteHumanInput(1);
    const humanAt = w.clock();
    let clickAt = -1;
    w.hooks.set('Input.dispatchMouseEvent', () => {
      if (clickAt < 0) clickAt = w.clock();
      return {};
    });
    ok(await w.control.run(act({ op: 'click', target: '#a' }), 1));
    expect(clickAt - humanAt).toBeGreaterThanOrEqual(1500);
  });

  it('stops when the person presses Take over while the tab is being set up for the op', async () => {
    const w = fakeWorld();
    let first = true;
    w.hooks.set('Page.getFrameTree', () => {
      if (first) {
        first = false;
        w.control.takeOver(1);
        w.advance(10);
      }
      return { frameTree: { frame: { id: 'F1', securityOrigin: ORIGIN } } };
    });
    const r = await w.control.run(act({ op: 'press', keys: ['Enter', 'Enter'] }), 1, ORIGIN);
    expect(r).toMatchObject({ ok: false, code: 'busy' });
    expect(w.methods()).not.toContain('Input.dispatchKeyEvent');
  });

  it('Take over refuses the ops already queued for the tab, not later ones', async () => {
    const w = fakeWorld();
    let release: () => void = () => {};
    w.hooks.set(
      'Runtime.evaluate',
      () =>
        new Promise(
          (resolve) => (release = () => resolve({ result: { type: 'number', value: 1 } })),
        ),
    );
    const firstOp = w.control.run(act({ op: 'evaluate', expression: '1', timeoutMs: 5000 }), 1);
    await new Promise((r) => setTimeout(r, 0));
    const secondOp = w.control.run(act({ op: 'press', key: 'Enter' }), 1, ORIGIN);
    await new Promise((r) => setTimeout(r, 0));
    expect(w.control.tabControl(1).holding).toBe(true);
    w.control.takeOver(1);
    w.advance(1);
    release();
    // The first op's command was already in flight; it completes, and nothing after it runs.
    await firstOp;
    expect(await secondOp).toMatchObject({ ok: false, code: 'busy' });
    expect(w.methods()).not.toContain('Input.dispatchKeyEvent');
    // An op that arrives after the Take over runs.
    w.hooks.delete('Runtime.evaluate');
    ok(await w.control.run(act({ op: 'press', key: 'Enter' }), 1, ORIGIN));
  });

  it('input while the agent acts is its own, not the person', async () => {
    const w = fakeWorld();
    w.hooks.set('Input.dispatchMouseEvent', () => {
      w.control.noteHumanInput(1);
      expect(w.control.tabControl(1).acting).toBe(true);
      return {};
    });
    ok(await w.control.run(act({ op: 'click', target: '#a' }), 1));
    w.hooks.delete('Input.dispatchMouseEvent');
    ok(await w.control.run(act({ op: 'click', target: '#a' }), 1));
  });

  it('stops without acting when the page moves to another site while the op waits for its target', async () => {
    let polls = 0;
    const w = fakeWorld({
      info: () => {
        polls++;
        if (polls === 2) {
          w.navigate('https://blocked.example.com/');
          w.emit('Page.frameNavigated', {
            frame: { id: 'F1', securityOrigin: 'https://blocked.example.com' },
          });
        }
        return polls < 3 ? { found: false, count: 0, nearest: [] } : READY;
      },
    });
    const r = await w.control.run(act({ op: 'click', target: '#buy' }), 1, ORIGIN);
    expect(r).toMatchObject({ ok: false, code: 'tab_changed' });
    expect((r as { error: string }).error).toContain('blocked.example.com');
    expect(w.inputs()).toHaveLength(0);
    const typed = await w.control.run(act({ op: 'type', target: '#q', text: 'x' }), 1, ORIGIN);
    expect(typed).toMatchObject({ ok: false, code: 'tab_changed' });
    expect(w.methods()).not.toContain('Input.dispatchKeyEvent');
  });

  it('an op that stopped at a dialog types nothing more when the page resumes', async () => {
    const w = fakeWorld({ info: { ...READY, desc: 'input#q', tag: 'input', editable: true } });
    let release: () => void = () => {};
    w.hooks.set('Input.dispatchKeyEvent', (p) => {
      if (p.type === 'keyDown' && p.key === 'h') {
        w.emit('Page.javascriptDialogOpening', { type: 'confirm', message: 'Sure?', url: ORIGIN });
        return new Promise<object>((resolve) => (release = () => resolve({})));
      }
      return {};
    });
    const r = ok(await w.control.run(act({ op: 'type', target: '#q', text: 'hi' }), 1, ORIGIN));
    expect(r.dialog).toMatchObject({ type: 'confirm' });
    release();
    await new Promise((res) => setTimeout(res, 0));
    const keys = w.sent
      .filter((s) => s.method === 'Input.dispatchKeyEvent')
      .map((s) => s.params.key);
    expect(keys).not.toContain('i');
  });

  it('refuses when the tab moved off the site the server checked', async () => {
    const w = fakeWorld();
    const r = await w.control.run(
      act({ op: 'evaluate', expression: '1' }),
      1,
      'https://other.example',
    );
    expect(r).toMatchObject({ ok: false, code: 'tab_changed' });
    expect(w.methods()).not.toContain('Runtime.evaluate');
  });

  it('navigates through the browser manager, which refuses the app ports', async () => {
    const w = fakeWorld();
    const r = ok(await w.control.run(act({ op: 'navigate', url: 'http://localhost:4000/x' }), 1));
    expect(r.page).toMatchObject({ url: 'http://localhost:4000/x', navigated: true });
    const refused = await w.control.run(act({ op: 'navigate', url: 'http://127.0.0.1:3051/' }), 1);
    expect(refused).toMatchObject({ ok: false, code: 'refused' });
    ok(await w.control.run(act({ op: 'back' }), 1));
    expect(w.browser.historyTab).toHaveBeenCalledWith(1, 'back');
  });

  it('opens, switches and closes tabs', async () => {
    const w = fakeWorld();
    const opened = await w.control.run(act({ op: 'new_tab', url: 'http://localhost:5000' }), null);
    expect(opened).toMatchObject({ ok: true, tab: { id: 2, active: true } });
    ok(await w.control.run(act({ op: 'switch_tab', tab: 1 }), 1));
    expect(w.browser.activate).toHaveBeenCalledWith(1);
    const closed = ok(await w.control.run(act({ op: 'close_tab', tab: 2 }), 2));
    expect(closed.summary).toContain('Closed tab 2');
  });
});

describe('frame origins for interception', () => {
  const pauseFrom = (w: ReturnType<typeof fakeWorld>, requestId: string, frameId: string) =>
    w.emit('Fetch.requestPaused', {
      requestId,
      frameId,
      resourceType: 'Script',
      request: { url: 'https://cdn.example/a.js', method: 'GET', headers: {} },
    });
  const answerOf = (w: ReturnType<typeof fakeWorld>, id: string) =>
    w.sent.find((s) => s.params?.requestId === id)?.method;
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it('drops an origin lookup that finishes after the frame navigated to an opaque document', async () => {
    const w = fakeWorld();
    withFrames(w);
    // The srcdoc frame's origin lookup hangs until released.
    // Every srcdoc and about:blank lookup hangs until released.
    const waiting: Array<() => void> = [];
    const base = w.hooks.get('Runtime.evaluate')!;
    w.hooks.set('Runtime.evaluate', (p, s) =>
      p.expression === 'self.origin'
        ? new Promise((r) => waiting.push(() => r({ result: { type: 'string', value: ORIGIN } })))
        : base(p, s),
    );
    ok(await w.control.run(act({ op: 'intercept', url: '*', action: 'block' }), 1));
    await tick();
    expect(waiting.length).toBeGreaterThan(0);
    // The frame navigates to a sandboxed (opaque) document before the lookup answers.
    w.emit('Page.frameNavigated', {
      frame: { id: 'S1', parentId: 'F1', url: 'about:srcdoc', securityOrigin: 'null' },
    });
    for (const go of waiting) go();
    await tick();
    pauseFrom(w, 'opaque-req', 'S1');
    await tick();
    expect(answerOf(w, 'opaque-req')).toBe('Fetch.continueRequest');
  });

  it('an older frame tree read does not undo a navigation or revive a detached frame', async () => {
    const w = fakeWorld();
    let finishTree: () => void = () => {};
    w.hooks.set(
      'Page.getFrameTree',
      () =>
        new Promise((r) => {
          finishTree = () =>
            r({
              frameTree: {
                frame: { id: 'F1', securityOrigin: ORIGIN },
                childFrames: [
                  { frame: { id: 'C1', parentId: 'F1', securityOrigin: ORIGIN } },
                  { frame: { id: 'C2', parentId: 'F1', securityOrigin: ORIGIN } },
                ],
              },
            });
        }),
    );
    const adding = w.control.run(act({ op: 'intercept', url: '*', action: 'block' }), 1);
    await tick();
    // While the tree is read: C1 moves to another site, C2 goes away.
    w.emit('Page.frameNavigated', {
      frame: { id: 'C1', parentId: 'F1', securityOrigin: 'https://blocked.example' },
    });
    w.emit('Page.frameDetached', { frameId: 'C2' });
    finishTree();
    ok(await adding);
    pauseFrom(w, 'c1', 'C1');
    pauseFrom(w, 'c2', 'C2');
    await tick();
    expect(answerOf(w, 'c1')).toBe('Fetch.continueRequest');
    expect(answerOf(w, 'c2')).toBe('Fetch.continueRequest');
  });

  it("reads a srcdoc frame's origin from its document when the tree reports none", async () => {
    const w = fakeWorld();
    withFrames(w);
    ok(await w.control.run(act({ op: 'intercept', url: '*', action: 'block' }), 1));
    await new Promise((r) => setTimeout(r, 0));
    w.emit('Fetch.requestPaused', {
      requestId: 'srcdoc-req',
      frameId: 'S1',
      resourceType: 'Script',
      request: { url: 'https://cdn.example/a.js', method: 'GET', headers: {} },
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(w.sent.find((s) => s.params?.requestId === 'srcdoc-req')?.method).toBe(
      'Fetch.failRequest',
    );
    expect(treeFrameOrigin('://')).toBeUndefined();
    expect(treeFrameOrigin('null')).toBeNull();
    expect(treeFrameOrigin('https://a.example')).toBe('https://a.example');
  });

  it('learns frames from the tree and from navigations, and forgets detached ones', async () => {
    const w = fakeWorld();
    w.hooks.set('Page.getFrameTree', () => ({
      frameTree: {
        frame: { id: 'F1', securityOrigin: ORIGIN },
        childFrames: [
          { frame: { id: 'C1', parentId: 'F1', securityOrigin: 'https://blocked.example' } },
        ],
      },
    }));
    ok(await w.control.run(act({ op: 'intercept', url: '*', action: 'block' }), 1));
    const pause = (requestId: string, frameId: string) =>
      w.emit('Fetch.requestPaused', {
        requestId,
        frameId,
        resourceType: 'Script',
        request: { url: 'https://cdn.example/a.js', method: 'GET', headers: {} },
      });
    const answer = (id: string) => w.sent.find((s) => s.params?.requestId === id)?.method;
    pause('main', 'F1');
    pause('child', 'C1');
    await new Promise((r) => setTimeout(r, 0));
    expect(answer('main')).toBe('Fetch.failRequest');
    expect(answer('child')).toBe('Fetch.continueRequest');
    // The child navigates to the page's own site: now it is the approved site.
    w.emit('Page.frameNavigated', { frame: { id: 'C1', parentId: 'F1', securityOrigin: ORIGIN } });
    pause('child2', 'C1');
    w.emit('Page.frameDetached', { frameId: 'C1' });
    pause('child3', 'C1');
    await new Promise((r) => setTimeout(r, 0));
    expect(answer('child2')).toBe('Fetch.failRequest');
    expect(answer('child3')).toBe('Fetch.continueRequest');
  });
});

describe('the devtools router', () => {
  it("opens the agent's file in the asking session's window only", async () => {
    const w = fakeWorld();
    const openFile = vi.fn(async (_id: string, file: { path: string }) =>
      file.path.startsWith('..')
        ? { ok: false as const, error: 'outside the worktree' }
        : { ok: true as const },
    );
    const router = createDevtoolsRouter({
      inspector: { run: vi.fn() },
      resolve: (id, hubUrl) =>
        id === 's1' && hubUrl === null
          ? { browser: w.browser, control: w.control, folder: null }
          : null,
      openFile,
    });
    const run = (path: string, hubUrl: string | null = null) =>
      router.run({ sessionId: 's1', hubUrl, action: { op: 'open_file', path, line: 7 } });
    expect(await run('src/a.ts')).toMatchObject({ ok: true, data: { op: 'open_file' } });
    expect(openFile).toHaveBeenCalledWith('s1', { path: 'src/a.ts', line: 7, column: undefined });
    expect(await run('../x')).toMatchObject({ ok: false, error: 'outside the worktree' });
    openFile.mockClear();
    expect(await run('src/a.ts', 'https://other.example.com')).toMatchObject({
      ok: false,
      code: 'no_window',
    });
    expect(await run('')).toMatchObject({ ok: false, code: 'bad_request' });
    expect(openFile).not.toHaveBeenCalled();
  });

  it('accepts the parsed form the server sends, for every kind of op', async () => {
    const w = fakeWorld();
    const router = createDevtoolsRouter({
      inspector: { run: vi.fn() },
      resolve: () => ({ browser: w.browser, control: w.control, folder: null }),
    });
    for (const raw of [
      { op: 'intercept', url: '*/api/*', action: 'stub', status: 201, body: '[]' },
      { op: 'press', keys: ['Tab', 'Control+A'] },
      { op: 'wait', selector: '#a' },
      { op: 'throttle', network: { latency: 100, download: 800, upload: 400 }, cpu: 3 },
      { op: 'emulate', device: 'iphone-15', timezone: 'Asia/Tokyo' },
    ]) {
      // What the local server sends: the action as it parsed it, through JSON.
      const action = JSON.parse(JSON.stringify(act(raw)));
      const r = await router.run({ sessionId: 's1', hubUrl: null, action });
      expect(r, raw.op).toMatchObject({ ok: true, data: { op: raw.op } });
    }
    const net = w.sent.find((s) => s.method === 'Network.emulateNetworkConditions')!.params;
    expect(net).toMatchObject({
      latency: 100,
      downloadThroughput: 100_000,
      uploadThroughput: 50_000,
    });
    expect(w.sent.find((s) => s.method === 'Emulation.setCPUThrottlingRate')!.params).toEqual({
      rate: 3,
    });
    expect(w.control.tabControl(1).badge).toContain('1 intercept');
  });

  it('sends control ops to the controller and reads to the inspector, marking intercepted requests', async () => {
    const w = fakeWorld();
    ok(await w.control.run(act({ op: 'intercept', url: '/api/*', action: 'block' }), 1));
    w.emit('Fetch.requestPaused', {
      requestId: 'f1',
      frameId: 'F1',
      networkId: 'req-1',
      resourceType: 'Fetch',
      request: { url: `${ORIGIN}/api/x`, method: 'GET', headers: {} },
    });
    const inspector = {
      run: vi.fn(
        async (): Promise<DevtoolsResult> => ({
          ok: true,
          tab: null,
          data: {
            op: 'network',
            total: 2,
            dropped: 0,
            lastId: 2,
            records: [
              { kind: 'network', requestId: 'req-1' },
              { kind: 'network', requestId: 'req-2' },
            ] as any,
          },
        }),
      ),
    };
    const router = createDevtoolsRouter({
      inspector,
      resolve: () => ({ browser: w.browser, control: w.control, folder: null }),
    });
    const listed = await router.run({
      sessionId: 's1',
      hubUrl: null,
      action: { op: 'network' } as any,
    });
    expect(listed).toMatchObject({ ok: true });
    // The inspector answered with no tab, so nothing to mark.
    expect((listed as any).data.intercepted).toBeUndefined();
    inspector.run.mockResolvedValueOnce({
      ok: true,
      tab: { id: 1 } as any,
      data: {
        op: 'network',
        total: 1,
        dropped: 0,
        lastId: 1,
        records: [{ kind: 'network', requestId: 'req-1' }] as any,
      },
    });
    const marked = await router.run({
      sessionId: 's1',
      hubUrl: null,
      action: { op: 'network' } as any,
    });
    expect((marked as any).data.intercepted).toEqual({ 'req-1': 'r1 block' });

    const clicked = await router.run({
      sessionId: 's1',
      hubUrl: null,
      action: { op: 'click', target: '#a' } as any,
    });
    expect(clicked).toMatchObject({ ok: true, data: { op: 'click' } });
    expect(inspector.run).toHaveBeenCalledTimes(2);
    const bad = await router.run({ sessionId: 's1', hubUrl: null, action: { op: 'click' } as any });
    expect(bad).toMatchObject({ ok: false, code: 'bad_request' });
    // What the person can watch brings the browser forward; bookkeeping does not.
    const revealForAgent = vi.fn();
    const seen = createDevtoolsRouter({
      inspector,
      resolve: () => ({
        browser: w.browser,
        control: w.control,
        folder: null,
        revealForAgent,
      }),
    });
    const run = (action: unknown) =>
      seen.run({ sessionId: 's1', hubUrl: null, action: action as any });
    await run({ op: 'network' });
    await run({ op: 'status' });
    expect(revealForAgent).not.toHaveBeenCalled();
    await run({ op: 'reload' });
    await run({ op: 'screenshot' });
    await run({ op: 'reload', tab: 2 });
    await run({ op: 'screenshot', tab: 2 });
    // The tab the op acts on; a read without one leaves the selected tab.
    expect(revealForAgent.mock.calls).toEqual([[1], [null], [2], [2]]);
    const none = createDevtoolsRouter({ inspector, resolve: () => null });
    expect(
      await none.run({
        sessionId: 's1',
        hubUrl: null,
        action: { op: 'click', target: '#a' } as any,
      }),
    ).toMatchObject({ ok: false, code: 'no_window' });
  });
});

describe('the devtools router and measurements', () => {
  it('passes a trace or coverage result through as the inspector built it', async () => {
    const w = fakeWorld();
    const frozen = { emulation: {}, throttle: { cpuRate: 4 }, interceptRules: 0 };
    const result = {
      ok: true as const,
      tab: { id: 1 } as any,
      data: { op: 'trace', state: 'done', conditions: frozen } as any,
    };
    const router = createDevtoolsRouter({
      inspector: { run: vi.fn(async () => result) },
      resolve: () => ({ browser: w.browser, control: w.control, folder: null }),
    });
    // The tab has no throttling now: the result keeps what the recording ran under.
    const r = await router.run({
      sessionId: 's1',
      hubUrl: null,
      action: { op: 'trace', mode: 'stop' } as any,
    });
    expect((r as any).data.conditions).toEqual(frozen);
  });

  it('conditionsFor reports what the control ops set on a tab', async () => {
    const w = fakeWorld();
    expect(w.control.conditionsFor(1)).toEqual({ emulation: {}, throttle: {}, interceptRules: 0 });
    const router = createDevtoolsRouter({
      inspector: { run: vi.fn() },
      resolve: () => ({ browser: w.browser, control: w.control, folder: null }),
    });
    for (const raw of [
      { op: 'throttle', network: 'slow3g', cpu: 4 },
      { op: 'emulate', device: 'iphone-15' },
    ]) {
      const action = JSON.parse(JSON.stringify(act(raw)));
      expect(await router.run({ sessionId: 's1', hubUrl: null, action })).toMatchObject({
        ok: true,
      });
    }
    expect(w.control.conditionsFor(1)).toMatchObject({
      throttle: { cpuRate: 4, network: { preset: 'slow3g' } },
      emulation: { device: 'iphone-15' },
    });
  });
});

describe('interception in out-of-process iframes and service workers', () => {
  const swRequest = (requestId: string) => ({
    requestId,
    resourceType: 'Fetch',
    request: { url: `${ORIGIN}/api/items`, method: 'GET', headers: {} },
  });

  it('routes child-session events to the rules and answers on the arriving session', async () => {
    const w = fakeWorld();
    w.setChildren([{ sessionId: 'S-pay', type: 'iframe', url: `${PAY}/form` }]);
    ok(await w.control.run(act({ op: 'intercept', url: '*/api/*', body: '[]' }), 1));
    expect(w.sent.some((s) => s.session === 'S-pay' && s.method === 'Fetch.enable')).toBe(true);
    w.emit(
      'Fetch.requestPaused',
      {
        requestId: 'p1',
        frameId: OOPIF_ID,
        resourceType: 'XHR',
        request: { url: `${PAY}/api/charge`, method: 'POST', headers: {} },
      },
      'S-pay',
    );
    // A service worker attaching later is held, gets Fetch, then its request is stubbed.
    w.emit('Target.attachedToTarget', {
      sessionId: 'S-sw',
      targetInfo: { type: 'service_worker', url: `${ORIGIN}/sw.js` },
      waitingForDebugger: true,
    });
    w.emit('Fetch.requestPaused', swRequest('w1'), 'S-sw');
    await new Promise((r) => setTimeout(r, 0));
    const answer = (id: string) => w.sent.find((s) => s.params?.requestId === id);
    expect(answer('p1')).toMatchObject({ method: 'Fetch.fulfillRequest', session: 'S-pay' });
    expect(answer('w1')).toMatchObject({ method: 'Fetch.fulfillRequest', session: 'S-sw' });
    const status = ok(await w.control.run(act({ op: 'status' }), 1)).status;
    expect(status.reach).toEqual({ frames: 1, workers: 0, serviceWorkers: 1 });
    expect(w.control.tabControl(1).detail.join('\n')).toContain('1 out-of-process frame(s)');
  });

  it('lets a child request through on its session when no rules exist', async () => {
    const w = fakeWorld();
    ok(await w.control.run(act({ op: 'status' }), 1));
    w.emit('Fetch.requestPaused', swRequest('x'), 'S-sw');
    await new Promise((r) => setTimeout(r, 0));
    expect(w.sent.find((s) => s.params?.requestId === 'x')).toMatchObject({
      method: 'Fetch.continueRequest',
      session: 'S-sw',
    });
  });

  it('tells the agent what a service worker hides from the rules and offers the bypass', async () => {
    const w = fakeWorld();
    w.setChildren([{ sessionId: 'S-sw', type: 'service_worker', url: `${ORIGIN}/sw.js` }]);
    const added = ok(await w.control.run(act({ op: 'intercept', url: '*/api/*', body: '[]' }), 1));
    expect(added.details.join('\n')).toMatch(/answers from its own cache.*bypass_service_worker/);
    // No hit yet: the list says why that may be.
    const listed = ok(await w.control.run(act({ op: 'intercept_list' }), 1));
    expect(listed.details.join('\n')).toContain('a rule with 0 hits may be why');
    const on = ok(await w.control.run(act({ op: 'bypass_service_worker' }), 1));
    expect(w.sent.find((s) => s.method === 'Network.setBypassServiceWorker')!.params).toEqual({
      bypass: true,
    });
    expect(on.status.serviceWorkerBypass).toBe(true);
    expect(w.control.tabControl(1).badge).toBe('1 intercept · SW bypass');
    // With the bypass on the note goes.
    expect(ok(await w.control.run(act({ op: 'intercept_list' }), 1)).details ?? []).toEqual([]);
    const reset = ok(await w.control.run(act({ op: 'reset' }), 1));
    expect(reset.summary).toContain('service worker bypass');
    expect(
      w.sent.filter((s) => s.method === 'Network.setBypassServiceWorker').at(-1)!.params,
    ).toEqual({ bypass: false });
    expect(w.control.tabControl(1).badge).toBeNull();
  });
});

describe('flow placeholder values through the router', () => {
  it('types the held value and never reads a non-password field back into the result', async () => {
    const w = fakeWorld({ info: { ...READY, desc: 'input#otp', tag: 'input', editable: true } });
    const secrets = createFlowRunSecrets();
    secrets.deposit('run-12345678', { otp: 'hello' });
    const router = createDevtoolsRouter({
      inspector: { run: vi.fn() },
      resolve: () => ({
        browser: w.browser,
        control: w.control,
        folder: null,
        flowSecrets: secrets,
      }),
    });
    const type = (text: string) =>
      router.run({
        sessionId: 's1',
        hubUrl: null,
        action: JSON.parse(JSON.stringify(act({ op: 'type', target: '#otp', text }))),
      });
    const r = ok(await type(flowSecretToken('run-12345678', 'otp')));
    expect(r.summary).toBe('Typed 5 character(s) into input#otp. The field holds 5 character(s).');
    expect(JSON.stringify(r)).not.toContain('hello');
    const typed = w.sent
      .filter((s) => s.method === 'Input.dispatchKeyEvent' && s.params.type === 'keyDown')
      .map((s) => s.params.key)
      .join('');
    expect(typed).toBe('hello');
    // Ordinary typing still reports what the field holds.
    expect(ok(await type('abc')).summary).toContain('The field now holds "hello"');
  });
});

describe('a stored prompt answer, released when the prompt opens', () => {
  const sealer = createFlowSiteSealer(Buffer.alloc(32, 5));
  const SECRET = 'sk-STORED-9f8e7d';
  const RUN = 'run-12345678';
  type Opening = { type: string; url: string; frameId?: string; message?: string };

  /** A click that opens `dialog`, run as a flow step with a run token for the prompt's answer. */
  async function runStep(
    dialog: Opening,
    deposit: (s: ReturnType<typeof createFlowRunSecrets>) => void,
    before?: (w: ReturnType<typeof fakeWorld>) => void,
  ) {
    const w = fakeWorld();
    const secrets = createFlowRunSecrets({ sealer });
    deposit(secrets);
    await w.control.run(act({ op: 'status' }), 1);
    before?.(w);
    w.hooks.set('Input.dispatchMouseEvent', (p) => {
      if (p.type !== 'mouseReleased') return {};
      w.emit('Page.javascriptDialogOpening', { message: 'Paste your token', ...dialog });
      return {};
    });
    const router = createDevtoolsRouter({
      inspector: { run: vi.fn() },
      resolve: () => ({
        browser: w.browser,
        control: w.control,
        folder: null,
        flowSecrets: secrets,
      }),
    });
    const r = await router.run({
      sessionId: 's1',
      hubUrl: null,
      expectOrigin: ORIGIN,
      action: JSON.parse(
        JSON.stringify(
          act({
            op: 'click',
            target: '#token',
            dialog: 'accept',
            dialogText: flowSecretToken(RUN, 'api_token'),
          }),
        ),
      ),
    } as any);
    const answers = w.sent.filter((x) => x.method === 'Page.handleJavaScriptDialog');
    return { r, answers, w };
  }
  const promptSealed = (site: string, seal = sealer.seal('api_token', site, 'prompt')) => ({
    api_token: [{ site, seal, use: 'prompt' as const }],
  });

  it('answers a prompt the sealed site opened with the stored value, and never reports it', async () => {
    const { r, answers } = await runStep({ type: 'prompt', url: `${ORIGIN}/settings` }, (s) =>
      s.deposit(RUN, { api_token: SECRET }, promptSealed(ORIGIN)),
    );
    expect(r.ok).toBe(true);
    expect(answers.map((a) => a.params)).toEqual([{ accept: true, promptText: SECRET }]);
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });

  it('refuses when the step reaches a prompt opened by another site, and leaves it open', async () => {
    const { r, answers } = await runStep({ type: 'prompt', url: 'http://127.0.0.1:4000/' }, (s) =>
      s.deposit(RUN, { api_token: SECRET }, promptSealed('http://127.0.0.1:4000')),
    );
    // The page the step started on is ORIGIN, but the prompt's opener is judged.
    expect(answers).toEqual([]);
    expect(JSON.stringify(r)).not.toContain(SECRET);
    const other = await runStep({ type: 'prompt', url: `${ORIGIN}/` }, (s) =>
      s.deposit(RUN, { api_token: SECRET }, promptSealed('http://localhost:9999')),
    );
    expect(other.r).toMatchObject({ ok: false, code: 'refused' });
    expect((other.r as any).error).toContain('opened by http://localhost:3000');
    expect(other.answers).toEqual([]);
    expect(JSON.stringify(other.r)).not.toContain(SECRET);
  });

  it('judges an about:blank frame by its committed origin, not the page around it', async () => {
    const { r, answers } = await runStep(
      { type: 'prompt', url: `${ORIGIN}/`, frameId: 'IF1' },
      (s) => s.deposit(RUN, { api_token: SECRET }, promptSealed(ORIGIN)),
      (w) =>
        w.emit('Page.frameNavigated', {
          frame: {
            id: 'IF1',
            parentId: 'F0',
            url: 'about:blank',
            securityOrigin: 'https://ads.example',
          },
        }),
    );
    expect(r).toMatchObject({ ok: false, code: 'refused' });
    expect(answers).toEqual([]);
  });

  it('refuses a named frame whose committed origin is opaque or unknown, even with a matching URL', async () => {
    const opaque = await runStep(
      { type: 'prompt', url: `${ORIGIN}/`, frameId: 'SBX' },
      (s) => s.deposit(RUN, { api_token: SECRET }, promptSealed(ORIGIN)),
      (w) =>
        w.emit('Page.frameNavigated', {
          frame: { id: 'SBX', parentId: 'F0', url: `${ORIGIN}/sandboxed`, securityOrigin: 'null' },
        }),
    );
    expect(opaque.r).toMatchObject({ ok: false, code: 'refused' });
    expect(opaque.answers).toEqual([]);
    const unknown = await runStep({ type: 'prompt', url: `${ORIGIN}/`, frameId: 'NEVER' }, (s) =>
      s.deposit(RUN, { api_token: SECRET }, promptSealed(ORIGIN)),
    );
    expect(unknown.r).toMatchObject({ ok: false, code: 'refused' });
    expect(unknown.answers).toEqual([]);
    const known = await runStep(
      { type: 'prompt', url: `${ORIGIN}/`, frameId: 'OK' },
      (s) => s.deposit(RUN, { api_token: SECRET }, promptSealed(ORIGIN)),
      (w) =>
        w.emit('Page.frameNavigated', {
          frame: { id: 'OK', parentId: 'F0', url: `${ORIGIN}/x`, securityOrigin: ORIGIN },
        }),
    );
    expect(known.answers.map((a) => a.params)).toEqual([{ accept: true, promptText: SECRET }]);
  });

  it('does not take a seal made for a fill, or one for another placeholder', async () => {
    for (const seal of [
      sealer.seal('api_token', ORIGIN),
      sealer.seal('password', ORIGIN, 'prompt'),
    ]) {
      const secrets = createFlowRunSecrets({ sealer });
      const d = secrets.deposit(RUN, { api_token: SECRET }, promptSealed(ORIGIN, seal));
      expect(d.refused.map((x) => x.name)).toEqual(['api_token']);
    }
    // A prompt seal does not let the value be typed into a field either.
    const secrets = createFlowRunSecrets({ sealer });
    secrets.deposit(RUN, { api_token: SECRET }, promptSealed(ORIGIN));
    expect(secrets.value(RUN, 'api_token', ORIGIN, 'prompt')).toEqual({ value: SECRET });
    expect(secrets.value(RUN, 'api_token', ORIGIN)).toMatchObject({ refused: expect.any(String) });
  });

  it('never gives a stored value to an alert, confirm or leave-page dialog', async () => {
    const { r, answers } = await runStep({ type: 'alert', url: `${ORIGIN}/` }, (s) =>
      s.deposit(RUN, { api_token: SECRET }, promptSealed(ORIGIN)),
    );
    expect(r.ok).toBe(true);
    expect(answers.map((a) => a.params)).toEqual([{ accept: true }]);
    const confirm = await runStep({ type: 'confirm', url: `${ORIGIN}/` }, (s) =>
      s.deposit(RUN, { api_token: SECRET }, promptSealed(ORIGIN)),
    );
    expect(confirm.answers.map((a) => a.params)).toEqual([{ accept: true }]);
    expect(JSON.stringify([r, confirm.r])).not.toContain(SECRET);
  });

  it("answers with the person's own value without a site check, as before", async () => {
    const { r, answers } = await runStep({ type: 'prompt', url: `${ORIGIN}/other` }, (s) =>
      s.deposit(RUN, { api_token: 'typed-by-person' }),
    );
    expect(r.ok).toBe(true);
    expect(answers.map((a) => a.params)).toEqual([{ accept: true, promptText: 'typed-by-person' }]);
  });
});

describe('masking fields that receive a held secret', () => {
  const masks = (w: ReturnType<typeof fakeWorld>) =>
    w.sent.filter(
      (s) =>
        s.method === 'Runtime.callFunctionOn' && s.params.functionDeclaration === MASK_SECRET_FIELD,
    );
  const keys = (w: ReturnType<typeof fakeWorld>) =>
    w.sent.filter((s) => s.method === 'Input.dispatchKeyEvent');
  const field = { ...READY, desc: 'input#otp', tag: 'input', editable: true };

  it('masks the field before typing a held secret, never for ordinary typing', async () => {
    const w = fakeWorld({ info: field });
    ok(
      await w.control.run(
        { ...act({ op: 'type', target: '#otp', text: 'abc' }), secret: true } as any,
        1,
      ),
    );
    expect(masks(w)).toHaveLength(1);
    const maskAt = w.sent.indexOf(masks(w)[0]);
    expect(w.sent.findIndex((s) => s.method === 'Input.dispatchKeyEvent')).toBeGreaterThan(maskAt);
    const plain = fakeWorld({ info: field });
    ok(await plain.control.run(act({ op: 'type', target: '#q', text: 'abc' }), 1));
    expect(masks(plain)).toHaveLength(0);
  });

  it('does not type a held secret into a field it could not mask', async () => {
    const w = fakeWorld({ info: field, maskFails: true });
    const r = await w.control.run(
      { ...act({ op: 'type', target: '#otp', text: 'abc' }), secret: true } as any,
      1,
    );
    expect(r).toMatchObject({ ok: false, code: 'failed' });
    expect(keys(w)).toHaveLength(0);
  });
});

import { describe, expect, it } from 'vitest';
import { FLOW_RECORDER_SCRIPT } from './devtoolsFlowRecorderScript.js';
import {
  FLOW_MAX_PLACEHOLDERS,
  FLOW_MAX_STEPS,
  FLOW_SCHEMA_VERSION,
  applyFlowEdit,
  flowPlaceholderBindings,
  chooseFlowSelectors,
  createFlowStepBuilder,
  describeFlowStep,
  exportFlowAsPlaywright,
  flowPlaceholders,
  flowSiteSealInput,
  flowRoute,
  flowRouteSource,
  flowRouteMatches,
  flowSafeUrl,
  flowSecretToken,
  flowStepControlRaw,
  flowSelectorTarget,
  flowSlug,
  isSecretFlowField,
  looksGenerated,
  parseDevtoolsFlowAction,
  parseFlowFile,
  parseFlowSecretToken,
  rebaseFlowUrl,
  serializeFlow,
  type FlowElementInfo,
  type FlowFile,
} from './devtoolsFlows.js';
import { parseDevtoolsAction } from './devtoolsTool.js';

const field = (extra: Partial<FlowElementInfo> = {}): FlowElementInfo => ({
  tag: 'input',
  type: 'text',
  role: 'textbox',
  editable: true,
  cssPath: 'form > input:nth-of-type(1)',
  ...extra,
});

describe('chooseFlowSelectors', () => {
  it('prefers a test id, then role and name, and keeps fallbacks', () => {
    const sel = chooseFlowSelectors({
      tag: 'button',
      role: 'button',
      name: 'Save',
      roleCount: 1,
      testIds: [{ attr: 'data-testid', value: 'save', count: 1 }],
      id: 'save-btn',
      idCount: 1,
      cssPath: '#toolbar > button',
    });
    expect(sel).toEqual([
      { kind: 'testid', attr: 'data-testid', value: 'save' },
      { kind: 'role', role: 'button', name: 'Save' },
      { kind: 'id', value: 'save-btn' },
    ]);
  });

  it('uses role and name for a button with no test id', () => {
    const sel = chooseFlowSelectors({
      tag: 'button',
      role: 'button',
      name: 'Sign in',
      roleCount: 1,
      text: 'Sign in',
      cssPath: 'form > button',
    });
    expect(sel[0]).toEqual({ kind: 'role', role: 'button', name: 'Sign in' });
    expect(sel).toContainEqual({ kind: 'css', value: 'form > button' });
  });

  it('uses the label for a form field', () => {
    const sel = chooseFlowSelectors(
      field({ label: 'Email', labelCount: 1, name: 'Email', nameAttr: 'email', nameCount: 1 }),
    );
    expect(sel[0]).toEqual({ kind: 'label', value: 'Email' });
    expect(sel[1]).toEqual({ kind: 'name', tag: 'input', value: 'email' });
  });

  it('passes over generated ids and test ids', () => {
    expect(looksGenerated('css-1x2y3z')).toBe(true);
    expect(looksGenerated(':r1:')).toBe(true);
    expect(looksGenerated('sc-bdVaJa')).toBe(true);
    expect(looksGenerated('a8f3c9d2e1')).toBe(true);
    expect(looksGenerated('login-form')).toBe(false);
    const sel = chooseFlowSelectors({
      tag: 'div',
      id: ':r1:',
      testIds: [{ attr: 'data-testid', value: 'css-1x2y3z', count: 1 }],
      text: 'Open',
      textCount: 1,
      cssPath: '#app > div',
    });
    expect(sel.map((s) => s.kind)).toEqual(['text', 'css']);
  });

  it('puts selectors that match several elements after unique ones', () => {
    const sel = chooseFlowSelectors({
      tag: 'button',
      role: 'button',
      name: 'Delete',
      roleCount: 4,
      id: 'del-3',
      idCount: 1,
      cssPath: 'li:nth-of-type(3) > button',
    });
    expect(sel[0]).toEqual({ kind: 'id', value: 'del-3' });
    expect(sel).toHaveLength(3);
    expect(sel[2]).toEqual({ kind: 'role', role: 'button', name: 'Delete' });
  });

  it('maps each selector to a control-op target and keeps quotes safe', () => {
    expect(flowSelectorTarget({ kind: 'testid', attr: 'data-testid', value: 'a"b' })).toBe(
      '[data-testid="a\\"b"]',
    );
    const label = flowSelectorTarget({ kind: 'label', value: 'Email' });
    expect(label.startsWith('//*[(self::input')).toBe(true);
    expect(label).toContain('normalize-space(@aria-label)="Email"');
    expect(label).not.toContain('text=');
    expect(flowSelectorTarget({ kind: 'text', value: '  Open\n menu ' })).toContain(
      'normalize-space(.)="Open menu"',
    );
    expect(flowSelectorTarget({ kind: 'id', value: '1bad' })).toBe('[id="1bad"]');
    expect(flowSelectorTarget({ kind: 'css', value: 'form > input' })).toBe('css=form > input');
    const role = flowSelectorTarget({ kind: 'role', role: 'button', name: `it's "x"` });
    expect(role.startsWith('//*[(self::button')).toBe(true);
    expect(role).toContain(`concat("it's ", '"', "x", '"', "")`);
  });
});

describe('createFlowStepBuilder', () => {
  const email = field({ label: 'Email', labelCount: 1 });
  const button: FlowElementInfo = {
    tag: 'button',
    role: 'button',
    name: 'Sign in',
    roleCount: 1,
    cssPath: 'form > button',
  };

  it('coalesces typing into one fill with the final value and drops focus clicks', () => {
    const b = createFlowStepBuilder();
    b.add({ type: 'navigate', url: 'http://localhost:3000/login', typed: true, ts: 0 });
    b.add({ type: 'click', el: email, ts: 100 });
    b.add({ type: 'input', el: email, value: 'a', ts: 110 });
    b.add({ type: 'input', el: email, value: 'ana@example.com', ts: 300 });
    b.add({ type: 'click', el: button, ts: 500 });
    b.add({ type: 'navigate', url: 'http://localhost:3000/home?x=1', typed: false, ts: 900 });
    expect(b.steps()).toEqual([
      { action: 'navigate', url: 'http://localhost:3000/login' },
      {
        action: 'fill',
        target: {
          selectors: [{ kind: 'label', value: 'Email' }, expect.anything()],
          desc: 'textbox "Email"',
        },
        value: 'ana@example.com',
      },
      {
        action: 'click',
        target: expect.objectContaining({ desc: 'button "Sign in"' }),
        expectUrl: '/home?x=1',
      },
    ]);
  });

  it('records a navigation long after the last action as its own step, and drops redirects', () => {
    const b = createFlowStepBuilder();
    b.add({ type: 'navigate', url: 'http://localhost:3000/', typed: true, ts: 0 });
    b.add({ type: 'navigate', url: 'http://localhost:3000/login', typed: false, ts: 200 });
    b.add({ type: 'click', el: button, ts: 1000 });
    b.add({ type: 'navigate', url: 'http://localhost:3000/later', typed: false, ts: 9000 });
    const steps = b.steps();
    expect(steps.map((s) => s.action)).toEqual(['navigate', 'click', 'navigate']);
    expect(steps[0]).toEqual({ action: 'navigate', url: 'http://localhost:3000/' });
  });

  it('records select, check, Enter and popups', () => {
    const b = createFlowStepBuilder();
    const select: FlowElementInfo = {
      tag: 'select',
      role: 'combobox',
      label: 'List',
      labelCount: 1,
    };
    const box: FlowElementInfo = {
      tag: 'input',
      type: 'checkbox',
      role: 'checkbox',
      label: 'Done',
      labelCount: 1,
    };
    b.add({ type: 'click', el: select, ts: 0 });
    b.add({ type: 'select', el: select, values: ['Groceries'], ts: 10 });
    b.add({ type: 'click', el: box, ts: 20 });
    b.add({ type: 'check', el: box, checked: true, ts: 30 });
    b.add({ type: 'input', el: email, value: 'x', ts: 40 });
    b.add({ type: 'key', key: 'Enter', el: email, ts: 50 });
    b.add({ type: 'key', key: 'a', el: email, ts: 55 });
    b.add({ type: 'click', el: button, ts: 60 });
    b.add({ type: 'popup', ts: 70 });
    expect(b.steps().map((s) => s.action)).toEqual(['select', 'check', 'fill', 'press', 'click']);
    expect(b.steps()[4]).toMatchObject({ action: 'click', popup: true });
  });

  it('never keeps a value typed into a password field', () => {
    const b = createFlowStepBuilder();
    const pw = field({ type: 'password', label: 'Password', labelCount: 1 });
    b.add({ type: 'input', el: pw, value: 'hunter2', ts: 0 });
    const steps = b.steps();
    expect(steps).toEqual([{ action: 'fill', target: expect.anything(), placeholder: 'password' }]);
    expect(JSON.stringify(steps)).not.toContain('hunter2');
  });

  it('treats one-time codes, card fields and secret names as secret', () => {
    expect(isSecretFlowField(field({ autocomplete: 'one-time-code' }))).toBe(true);
    expect(isSecretFlowField(field({ autocomplete: 'cc-number' }))).toBe(true);
    expect(isSecretFlowField(field({ nameAttr: 'api_key' }))).toBe(true);
    expect(isSecretFlowField(field({ id: 'otp-input' }))).toBe(true);
    expect(isSecretFlowField(field({ nameAttr: 'email', autocomplete: 'email' }))).toBe(false);
  });

  it('drops a value already recorded when the field turns into a password field', () => {
    const b = createFlowStepBuilder();
    const pin = field({ label: 'PIN', labelCount: 1 });
    b.add({ type: 'input', el: pin, value: '4321', ts: 0 });
    expect(b.steps()[0]).toMatchObject({ value: '4321' });
    b.add({ type: 'click', el: button, ts: 10 });
    b.add({ type: 'secret', el: { ...pin, type: 'password', secret: true }, ts: 20 });
    // Typing again after the type changed back to text stays a placeholder.
    b.add({ type: 'input', el: pin, value: '9999', ts: 30 });
    const text = JSON.stringify(b.steps());
    expect(text).not.toContain('4321');
    expect(text).not.toContain('9999');
    expect(b.steps()[0]).toMatchObject({ action: 'fill', placeholder: 'pin' });
  });

  it('lets the person delete a step and turn a value into a placeholder', () => {
    const b = createFlowStepBuilder();
    b.add({ type: 'input', el: email, value: 'ana@example.com', ts: 0 });
    b.add({ type: 'click', el: button, ts: 10 });
    expect(b.toPlaceholder(0)).toBe(true);
    expect(b.steps()[0]).toEqual({
      action: 'fill',
      target: expect.anything(),
      placeholder: 'email',
    });
    expect(b.remove(1)).toBe(true);
    expect(b.steps()).toHaveLength(1);
    expect(b.toPlaceholder(0)).toBe(false);
  });

  it('keeps a field private after Ask, even when the person types into it again', () => {
    const b = createFlowStepBuilder();
    b.add({ type: 'input', el: email, value: 'private', ts: 0 });
    b.add({ type: 'click', el: button, ts: 10 });
    b.add({ type: 'input', el: email, value: 'earlier-too', ts: 20 });
    expect(b.toPlaceholder(0)).toBe(true);
    b.add({ type: 'input', el: email, value: 'private-more', ts: 30 });
    const text = JSON.stringify(b.steps());
    expect(text).not.toContain('private');
    expect(text).not.toContain('earlier-too');
    expect(b.steps().filter((s) => s.action === 'fill')).toEqual([
      expect.objectContaining({ placeholder: 'email' }),
      expect.objectContaining({ placeholder: 'email' }),
    ]);
  });

  it('drops the click a recorded Enter causes, and keeps a Space or pointer click', () => {
    const b = createFlowStepBuilder();
    b.add({ type: 'input', el: email, value: 'x', ts: 0 });
    b.add({ type: 'key', key: 'Enter', el: email, ts: 10 });
    b.add({ type: 'click', el: button, keyboard: true, ts: 15 });
    expect(b.steps().map((s) => s.action)).toEqual(['fill', 'press']);
    // A keyboard click with no Enter before it (Space on a button) is the person's.
    b.add({ type: 'click', el: button, keyboard: true, ts: 5000 });
    b.add({ type: 'key', key: 'Enter', el: email, ts: 6000 });
    b.add({ type: 'click', el: button, ts: 6005 });
    expect(b.steps().map((s) => s.action)).toEqual(['fill', 'press', 'click', 'press', 'click']);
  });

  it('keeps the tab an Enter opens on the press step, and exports it', () => {
    const link: FlowElementInfo = { tag: 'a', role: 'link', name: 'Help', roleCount: 1 };
    const b = createFlowStepBuilder();
    b.add({ type: 'key', key: 'Enter', el: link, ts: 0 });
    b.add({ type: 'click', el: link, keyboard: true, ts: 5 });
    b.add({ type: 'popup', ts: 50 });
    expect(b.steps()).toEqual([
      { action: 'press', key: 'Enter', target: expect.anything(), popup: true },
    ]);
    const out = exportFlowAsPlaywright({ schemaVersion: 1, name: 'Help', steps: b.steps() });
    expect(out).toContain(`const popupPromise = page.waitForEvent('popup');`);
    expect(out).toContain(
      `await page.getByRole('link', { name: 'Help', exact: true }).press('Enter');`,
    );
  });

  it('keeps only steps a flow file accepts, and stops at the step limit', () => {
    const b = createFlowStepBuilder();
    const select: FlowElementInfo = {
      tag: 'select',
      role: 'combobox',
      label: 'Tags',
      labelCount: 1,
    };
    // More options than the select op takes: refused, with the reason.
    const many = Array.from({ length: 51 }, (_, i) => `o${i}`);
    b.add({ type: 'select', el: select, values: many, ts: 0 });
    expect(b.steps()).toHaveLength(0);
    expect(b.problem()).toMatch(/was not recorded: .*select takes at most 50 values/);
    for (let i = 0; i < FLOW_MAX_STEPS + 5; i++) {
      b.add({
        type: 'click',
        el: { tag: 'button', role: 'button', name: `B${i}`, roleCount: 1 },
        ts: i * 10_000,
      });
    }
    expect(b.steps()).toHaveLength(FLOW_MAX_STEPS);
    expect(b.full()).toBe(true);
    expect(b.problem()).toMatch(/at most|the most a flow can hold/);
    const parsed = parseFlowFile(
      JSON.parse(serializeFlow({ schemaVersion: 1, name: 'Big', steps: b.steps() })),
    );
    expect(parsed.ok).toBe(true);
  });

  it('records hash and query routes whole, and exports an exact URL check', () => {
    const b = createFlowStepBuilder();
    b.add({ type: 'navigate', url: 'http://localhost:3000/#/login', typed: true, ts: 0 });
    b.add({ type: 'click', el: button, ts: 100 });
    b.add({ type: 'navigate', url: 'http://localhost:3000/#/home', typed: false, ts: 200 });
    b.add({ type: 'click', el: button, ts: 5000 });
    b.add({
      type: 'navigate',
      url: 'http://localhost:3000/search?q=milk&code=s3',
      typed: false,
      ts: 5100,
    });
    expect(b.steps().map((s) => ('expectUrl' in s ? s.expectUrl : undefined))).toEqual([
      undefined,
      '/#/home',
      '/search?q=milk',
    ]);
    expect(flowRoute('https://x.test/search?q=milk&token=abc#/a')).toBe('/search?q=milk#/a');
    expect(flowRouteMatches('/#/home', 'http://localhost:5173/#/home')).toBe(true);
    expect(flowRouteMatches('/#/home', 'http://localhost:3000/#/login')).toBe(false);
    // The export checks each destination with the same route rule replay uses,
    // including the unsanitized URL the page really reaches (?code=s3).
    const out = exportFlowAsPlaywright({ schemaVersion: 1, name: 'Spa', steps: b.steps() });
    const checks = [
      ...out.matchAll(/expect\.poll\(\(\) => flowRoute\(page\.url\(\)\)\)\.toBe\(('[^']*')\)/g),
    ].map((m) => new Function(`return ${m[1]}`)() as string);
    expect(checks).toEqual(['/#/home', '/search?q=milk']);
    const exported = exportedRoute();
    const reached = 'http://localhost:3000/search?q=milk&code=s3';
    expect(flowRouteMatches('/search?q=milk', reached)).toBe(true);
    expect(exported(reached)).toBe('/search?q=milk');
    expect(exported('http://localhost:3000/#/login')).not.toBe('/#/home');
  });

  it('exports a route function that agrees with flowRoute on every URL', () => {
    const exported = exportedRoute();
    for (const url of [
      'http://localhost:3000/',
      'http://localhost:3000/#/home',
      'http://u:p@localhost:3000/cb?code=abc&page=2#access_token=x',
      'https://x.test/search?q=milk&Token=abc&q=eggs#/a',
      'https://x.test/a%20b/?x=a+b&API_KEY=1&my-secret=2&tokenizer=3',
      'https://x.test/p?session_id=1&sessionid=2&sig=3&ok',
      'https://x.test/#/route?x=1',
      'https://x.test/#k=v',
      'https://x.test/?',
      'http://localhost:3000/#/search?q=milk',
      'http://localhost:3000/#/search?q=milk&token=abc&page=2',
      'http://localhost:3000/#/settings?tab=profile',
      'http://localhost:3000/cb#access_token=x&state=y',
      'http://localhost:3000/#tab=2',
      'http://localhost:3000/#section-3',
    ]) {
      expect(exported(url), url).toBe(flowRoute(url));
    }
  });

  it('keeps a select by option value, shows its label, and exports an exact value match', () => {
    const b = createFlowStepBuilder();
    const select: FlowElementInfo = {
      tag: 'select',
      role: 'combobox',
      label: 'Size',
      labelCount: 1,
    };
    b.add({ type: 'select', el: select, values: ['b'], labels: ['Same'], ts: 0 });
    expect(b.steps()).toEqual([
      { action: 'select', target: expect.anything(), values: ['b'], labels: ['Same'] },
    ]);
    expect(describeFlowStep(b.steps()[0])).toBe('Choose "Same" in combobox "Size"');
    const out = exportFlowAsPlaywright({ schemaVersion: 1, name: 'S', steps: b.steps() });
    expect(out).toContain(`.selectOption({ value: 'b' });`);
    // Hand-written values keep value-or-label matching.
    const hand = exportFlowAsPlaywright({
      schemaVersion: 1,
      name: 'S',
      steps: [
        {
          action: 'select',
          target: b.steps()[0].action === 'select' ? (b.steps()[0] as any).target : null,
          values: ['France'],
        },
      ],
    });
    expect(hand).toContain(`.selectOption('France');`);
    expect(
      parseFlowFile({
        schemaVersion: 1,
        name: 'S',
        steps: [{ ...b.steps()[0], labels: ['x', 'y'] }],
      }).ok,
    ).toBe(false);
  });

  it('never merges typing or a choice across a navigation', () => {
    const search = field({ label: 'Search', labelCount: 1 });
    const b = createFlowStepBuilder();
    b.add({ type: 'input', el: search, value: 'first', ts: 0 });
    b.add({ type: 'navigate', url: 'http://localhost:3000/results', typed: false, ts: 100 });
    b.add({ type: 'input', el: search, value: 'second', ts: 200 });
    expect(b.steps()).toEqual([
      { action: 'fill', target: expect.anything(), value: 'first', expectUrl: '/results' },
      { action: 'fill', target: expect.anything(), value: 'second' },
    ]);
    const list: FlowElementInfo = { tag: 'select', role: 'combobox', label: 'List', labelCount: 1 };
    const c = createFlowStepBuilder();
    c.add({ type: 'select', el: list, values: ['a'], ts: 0 });
    c.add({ type: 'navigate', url: 'http://localhost:3000/?list=a', typed: false, ts: 100 });
    c.add({ type: 'select', el: list, values: ['b'], ts: 200 });
    // A navigation long after: its own step, and still a boundary.
    c.add({ type: 'navigate', url: 'http://localhost:3000/later', typed: false, ts: 9000 });
    c.add({ type: 'select', el: list, values: ['c'], ts: 9100 });
    expect(c.steps().map((s) => (s.action === 'select' ? s.values[0] : s.action))).toEqual([
      'a',
      'b',
      'navigate',
      'c',
    ]);
    expect(c.steps()[0]).toMatchObject({ expectUrl: '/?list=a' });
    // Without a navigation between them, typing still coalesces.
    const d = createFlowStepBuilder();
    d.add({ type: 'input', el: search, value: 'a', ts: 0 });
    d.add({ type: 'input', el: search, value: 'ab', ts: 10 });
    expect(d.steps()).toHaveLength(1);
  });

  it('keeps a cleared multiple select as its final, empty state', () => {
    const tags: FlowElementInfo = { tag: 'select', role: 'listbox', label: 'Tags', labelCount: 1 };
    const b = createFlowStepBuilder();
    b.add({ type: 'select', el: tags, values: ['a'], labels: ['A'], ts: 0 });
    b.add({ type: 'select', el: tags, values: [], labels: [], ts: 10 });
    expect(b.steps()).toEqual([
      { action: 'select', target: expect.anything(), values: [], labels: [] },
    ]);
    expect(describeFlowStep(b.steps()[0])).toBe('Clear the selection in listbox "Tags"');
    const out = exportFlowAsPlaywright({ schemaVersion: 1, name: 'T', steps: b.steps() });
    expect(out).toContain('.selectOption([]);');
  });

  it('refuses a flow that asks for more placeholders than a run can ask for', () => {
    const steps = Array.from({ length: FLOW_MAX_PLACEHOLDERS + 1 }, (_, i) => ({
      action: 'fill',
      target: { selectors: [{ kind: 'label', value: `F${i}` }] },
      placeholder: `p${i}`,
    }));
    const r = parseFlowFile({ schemaVersion: 1, name: 'Many', steps });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.at(-1)).toMatch(/at most 50/);
    expect(parseFlowFile({ schemaVersion: 1, name: 'Ok', steps: steps.slice(0, 21) }).ok).toBe(
      true,
    );
  });

  it("keeps the person's answer to a confirm on the step that opened it", () => {
    const b = createFlowStepBuilder();
    b.add({ type: 'click', el: button, ts: 0 });
    b.add({ type: 'dialog', accepted: true, ts: 50 });
    expect(b.steps()[0]).toMatchObject({ action: 'click', dialog: 'accept' });
    expect(describeFlowStep(b.steps()[0])).toBe('Click button "Sign in", accepting its dialog');
    const out = exportFlowAsPlaywright({ schemaVersion: 1, name: 'D', steps: b.steps() });
    const at = (needle: string) => out.indexOf(needle);
    expect(at(`page.once('dialog', (dialog) => dialog.accept());`)).toBeGreaterThan(0);
    expect(at(`page.once('dialog'`)).toBeLessThan(at('.click();'));
    expect(
      parseFlowFile({
        schemaVersion: 1,
        name: 'x',
        steps: [{ action: 'navigate', url: 'http://localhost:3000/', dialog: 'accept' }],
      }).ok,
    ).toBe(false);
    expect(
      parseFlowFile({
        schemaVersion: 1,
        name: 'x',
        steps: [
          {
            action: 'click',
            target: { selectors: [{ kind: 'text', value: 'X' }] },
            dialog: 'maybe',
          },
        ],
      }).ok,
    ).toBe(false);
  });

  it("asks for a prompt's answer at run time instead of keeping it", () => {
    const b = createFlowStepBuilder();
    b.add({ type: 'click', el: button, ts: 0 });
    b.add({ type: 'dialog', accepted: true, prompt: 'Enter your API token', ts: 50 });
    const step = b.steps()[0];
    expect(step).toMatchObject({ dialog: 'accept', dialogPlaceholder: 'enter_your_api_token' });
    expect(step).not.toHaveProperty('dialogText');
    expect(describeFlowStep(step)).toBe(
      'Click button "Sign in", accepting its dialog with {enter_your_api_token}',
    );
    expect(flowPlaceholders([step])).toEqual([
      {
        name: 'enter_your_api_token',
        label: 'the prompt button "Sign in" opens',
        secret: true,
      },
    ]);
    // Replay sends the run's token, which Electron swaps for the held value.
    expect(flowStepControlRaw(step, '#x', { dialogText: 'TOKEN' })).toMatchObject({
      dialog: 'accept',
      dialogText: 'TOKEN',
    });
    const out = exportFlowAsPlaywright({ schemaVersion: 1, name: 'P', steps: b.steps() });
    expect(out).toContain(
      `page.once('dialog', (dialog) => dialog.accept(required('FLOW_ENTER_YOUR_API_TOKEN')));`,
    );
    const t = { selectors: [{ kind: 'text' as const, value: 'X' }] };
    const one = (extra: Record<string, unknown>) =>
      parseFlowFile({
        schemaVersion: 1,
        name: 'x',
        steps: [{ action: 'click', target: t, ...extra }],
      }).ok;
    expect(one({ dialog: 'dismiss', dialogText: 'a' })).toBe(false);
    expect(one({ dialog: 'accept', dialogPlaceholder: 'p', dialogText: 'a' })).toBe(false);
    // Text the agent writes into a flow by hand still replays as written.
    expect(one({ dialog: 'accept', dialogText: 'Groceries' })).toBe(true);
  });

  it('keeps a field click that opens suggestions, and drops one the next step on that field replaces', () => {
    const city = field({ label: 'City', labelCount: 1 });
    const london: FlowElementInfo = { tag: 'li', role: 'option', name: 'London', roleCount: 1 };
    const a = createFlowStepBuilder();
    a.add({ type: 'click', el: city, ts: 0 });
    a.add({ type: 'click', el: london, ts: 100 });
    expect(a.steps().map(describeFlowStep)).toEqual([
      'Click textbox "City"',
      'Click option "London"',
    ]);

    const box: FlowElementInfo = {
      tag: 'input',
      type: 'checkbox',
      role: 'checkbox',
      label: 'Done',
      labelCount: 1,
    };
    const label: FlowElementInfo = { tag: 'label', text: 'Done', textCount: 1, control: box };
    const list: FlowElementInfo = { tag: 'select', role: 'combobox', label: 'List', labelCount: 1 };
    const file: FlowElementInfo = { tag: 'input', type: 'file', label: 'Avatar', labelCount: 1 };
    const b = createFlowStepBuilder();
    b.add({ type: 'click', el: city, ts: 0 });
    b.add({ type: 'input', el: city, value: 'Lon', ts: 10 });
    b.add({ type: 'click', el: label, ts: 20 });
    b.add({ type: 'check', el: box, checked: true, ts: 30 });
    b.add({ type: 'click', el: list, ts: 40 });
    b.add({ type: 'select', el: list, values: ['b'], ts: 50 });
    b.add({ type: 'click', el: file, ts: 60 });
    b.add({ type: 'file', el: file, files: ['a.png'], ts: 70 });
    expect(b.steps().map((s) => s.action)).toEqual(['fill', 'check', 'select', 'upload']);
  });

  it('never drops or merges into a step that navigated or answered a dialog', () => {
    const search = field({ label: 'Search', labelCount: 1 });
    // A field click that led somewhere stays, with where it led.
    const a = createFlowStepBuilder();
    a.add({ type: 'navigate', url: 'http://localhost:3000/', typed: true, ts: 0 });
    a.add({ type: 'click', el: search, ts: 5000 });
    a.add({ type: 'navigate', url: 'http://localhost:3000/search', typed: false, ts: 5100 });
    a.add({ type: 'input', el: search, value: 'milk', ts: 5200 });
    expect(a.steps().map(describeFlowStep)).toEqual([
      'Go to http://localhost:3000/',
      'Click textbox "Search", then /search',
      'Fill textbox "Search" with "milk"',
    ]);
    // A field click whose prompt the person answered stays, with the answer.
    const b = createFlowStepBuilder();
    b.add({ type: 'click', el: search, ts: 0 });
    b.add({ type: 'dialog', accepted: true, prompt: 'Code?', ts: 10 });
    b.add({ type: 'input', el: search, value: 'milk', ts: 20 });
    expect(b.steps().map((s) => s.action)).toEqual(['click', 'fill']);
    expect(b.steps()[0]).toMatchObject({ dialog: 'accept', dialogPlaceholder: 'code' });
    // Typing that follows a fill which answered a dialog is a new fill, not a merge.
    const c = createFlowStepBuilder();
    c.add({ type: 'input', el: search, value: 'a', ts: 0 });
    c.add({ type: 'dialog', accepted: false, ts: 10 });
    c.add({ type: 'input', el: search, value: 'ab', ts: 20 });
    expect(c.steps()).toEqual([
      expect.objectContaining({ action: 'fill', value: 'a', dialog: 'dismiss' }),
      expect.objectContaining({ action: 'fill', value: 'ab' }),
    ]);
  });

  it('keeps hash-router routes with their query, and drops only secrets from fragments', () => {
    expect(flowSafeUrl('http://localhost:3000/#/search?q=milk')).toBe(
      'http://localhost:3000/#/search?q=milk',
    );
    expect(flowRoute('http://localhost:3000/#/search?q=milk&token=abc&page=2')).toBe(
      '/#/search?q=milk&page=2',
    );
    expect(flowRoute('http://localhost:3000/cb#access_token=x&state=y')).toBe('/cb');
    expect(flowRoute('http://localhost:3000/#tab=2')).toBe('/#tab=2');
    expect(flowRouteMatches('/', 'http://localhost:3000/#/settings?tab=profile')).toBe(false);
    // Recording keeps the route, and the export checks it.
    const b = createFlowStepBuilder();
    b.add({ type: 'navigate', url: 'http://localhost:3000/#/home', typed: true, ts: 0 });
    b.add({ type: 'click', el: button, ts: 5000 });
    b.add({
      type: 'navigate',
      url: 'http://localhost:3000/#/search?q=milk',
      typed: false,
      ts: 5100,
    });
    expect(b.steps()[1]).toMatchObject({ expectUrl: '/#/search?q=milk' });
    const out = exportFlowAsPlaywright({ schemaVersion: 1, name: 'H', steps: b.steps() });
    expect(out).toContain(`toBe('/#/search?q=milk')`);
    expect(exportedRoute()('http://localhost:5173/#/search?q=milk')).toBe('/#/search?q=milk');
  });

  it('strips secret query parameters and value fragments from recorded URLs', () => {
    expect(flowSafeUrl('http://u:p@localhost:3000/cb?code=abc&page=2#access_token=x')).toBe(
      'http://localhost:3000/cb?page=2',
    );
    expect(flowSafeUrl('javascript:alert(1)')).toBeNull();
  });
});

describe('flow files', () => {
  const flow: FlowFile = {
    schemaVersion: 1,
    name: 'Login',
    steps: [
      { action: 'navigate', url: 'http://localhost:3000/login' },
      {
        action: 'fill',
        target: { selectors: [{ kind: 'label', value: 'Password' }], desc: 'textbox "Password"' },
        placeholder: 'password',
      },
    ],
  };

  it('round-trips through the file text', () => {
    const parsed = parseFlowFile(JSON.parse(serializeFlow(flow)));
    expect(parsed).toEqual({ ok: true, flow });
    expect(flowPlaceholders(flow.steps)).toEqual([
      { name: 'password', label: 'textbox "Password"', secret: true },
    ]);
  });

  it('refuses newer schema versions and malformed steps with each problem named', () => {
    const newer = parseFlowFile({ ...flow, schemaVersion: FLOW_SCHEMA_VERSION + 1 });
    expect(newer.ok).toBe(false);
    if (!newer.ok) expect(newer.errors[0]).toMatch(/newer than this app reads/);
    const bad = parseFlowFile({
      ...flow,
      steps: [
        {
          action: 'fill',
          target: { selectors: [{ kind: 'label', value: 'A' }] },
          value: 'x',
          placeholder: 'y',
        },
        { action: 'navigate', url: 'file:///etc/passwd' },
        { action: 'click', target: { selectors: [{ kind: 'nope', value: 'x' }] } },
      ],
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.errors).toEqual([
        'step 1: fill needs exactly one of "value" or "placeholder"',
        'step 2: navigate needs "url" (http or https)',
        expect.stringMatching(/^step 3 selector 1: unknown selector kind "nope"/),
      ]);
    }
    expect(parseFlowFile({ name: 'x', steps: [] }).ok).toBe(false);
  });

  it('accepts only steps the control op would take', () => {
    const t = { selectors: [{ kind: 'label' as const, value: 'Q' }] };
    const one = (step: unknown) => parseFlowFile({ schemaVersion: 1, name: 'x', steps: [step] });
    const badKey = one({ action: 'press', key: 'NotAKey', target: t });
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) expect(badKey.errors[0]).toMatch(/^step 1: press/);
    expect(one({ action: 'press', key: 'Control+A' }).ok).toBe(true);
    expect(one({ action: 'wait', ms: 59_000 }).ok).toBe(false);
    expect(one({ action: 'wait', ms: 500 }).ok).toBe(true);
    expect(one({ action: 'fill', target: t, placeholder: 'pw' }).ok).toBe(true);
  });

  it('applies edits and validates the result', () => {
    const edited = applyFlowEdit(flow, {
      op: 'flow_edit',
      name: 'Login',
      insert: { at: 3, step: { action: 'wait', ms: 200 } },
      rename: 'Sign in',
    });
    expect(edited.ok && edited.flow.steps.map((s) => s.action)).toEqual([
      'navigate',
      'fill',
      'wait',
    ]);
    expect(edited.ok && edited.flow.name).toBe('Sign in');
    const removed = applyFlowEdit(flow, { op: 'flow_edit', name: 'Login', remove: [9] });
    expect(removed).toEqual({ ok: false, errors: ['remove: no step 9'] });
    const broken = applyFlowEdit(flow, {
      op: 'flow_edit',
      name: 'Login',
      replace: { step: 1, with: { action: 'navigate' } },
    });
    expect(broken.ok).toBe(false);
  });

  it('names files and placeholders safely', () => {
    expect(flowSlug('Log in & add item!')).toBe('log-in-add-item');
    expect(flowSlug('***')).toBe('flow');
  });

  it('moves the flow origin to a base URL override', () => {
    expect(
      rebaseFlowUrl(
        'http://localhost:3000/a?b=1',
        'http://localhost:3000',
        'http://localhost:5173',
      ),
    ).toBe('http://localhost:5173/a?b=1');
    expect(
      rebaseFlowUrl(
        'https://other.example.com/x',
        'http://localhost:3000',
        'http://localhost:5173',
      ),
    ).toBe('https://other.example.com/x');
  });

  it('round-trips run tokens', () => {
    expect(parseFlowSecretToken(flowSecretToken('run-1', 'password'))).toEqual({
      runId: 'run-1',
      name: 'password',
    });
    expect(parseFlowSecretToken('password')).toBeNull();
  });
});

describe('flow ops', () => {
  it('are parsed through the devtools tool parser', () => {
    expect(parseDevtoolsAction({ op: 'flow_list' })).toEqual({
      ok: true,
      action: { op: 'flow_list' },
    });
    expect(
      parseDevtoolsAction({
        op: 'flow_run',
        name: 'Login',
        from: '2',
        baseUrl: 'http://localhost:5173',
        credentials: 'login-creds',
      }),
    ).toEqual({
      ok: true,
      action: {
        op: 'flow_run',
        name: 'Login',
        from: 2,
        baseUrl: 'http://localhost:5173',
        credentials: 'login-creds',
      },
    });
    expect(parseDevtoolsAction({ op: 'flow_run' }).ok).toBe(false);
    expect(parseDevtoolsAction({ op: 'flow_export', name: 'x', path: 'a.txt' }).ok).toBe(false);
    expect(parseDevtoolsFlowAction('flow_edit', { name: 'x' }).ok).toBe(false);
    expect(parseDevtoolsAction({ op: 'flow_secrets', runId: 'r' }).ok).toBe(false);
  });
});

describe('exported source with hostile flow text', () => {
  it('keeps names, descriptions and page labels inside comments and strings', () => {
    const evil = '*/ globalThis.exportInjected = true; /*';
    const flow: FlowFile = {
      schemaVersion: 1,
      name: `Login */ globalThis.exportInjected = true; //\nline`,
      description: `first line\n${evil}\r\nlast \u2028 line`,
      steps: [
        { action: 'navigate', url: 'http://localhost:3000/' },
        {
          action: 'fill',
          target: {
            selectors: [{ kind: 'label', value: `x'); globalThis.exportInjected = true; ('` }],
            // A label read from the page.
            desc: `textbox "${evil}\nmore"`,
          },
          placeholder: 'secret',
        },
        { action: 'wait', url: '/a/*/b' },
      ],
    };
    for (const language of ['ts', 'js'] as const) {
      const out = exportFlowAsPlaywright(flow, { language });
      const header = out.slice(0, out.indexOf(' */') + 3);
      expect(header.split('*/')).toHaveLength(2);
      if (language === 'js') {
        const body = out.replace(/^import .*$/m, '');
        const test = (_name: string, fn: (a: { page: unknown }) => unknown) => fn;
        // Defining the module body must not run any injected statement.
        new Function('test', 'expect', 'process', body)(test, () => ({}), { env: {} });
        expect((globalThis as Record<string, unknown>).exportInjected).toBeUndefined();
      }
    }
  });
});

describe('the in-page recorder script', () => {
  it('is valid JavaScript', () => {
    expect(() => new Function(FLOW_RECORDER_SCRIPT)).not.toThrow();
  });
});

/** The route function an export carries, as plain JavaScript. */
function exportedRoute(): (url: string) => string {
  return new Function(`${flowRouteSource(false).join('\n')}\nreturn flowRoute;`)() as (
    url: string,
  ) => string;
}

describe('placeholder sites and sources', () => {
  const SEAL = 'c2VhbGVkLWJ5LXRoZS1hcHAtZm9yLXRoaXMtc2l0ZQ';
  const pw = (extra: Record<string, unknown> = {}) => ({
    action: 'fill',
    target: { selectors: [{ kind: 'label', value: 'Password' }] },
    placeholder: 'password',
    ...extra,
  });
  const flow = (steps: unknown[], extra: Record<string, unknown> = {}) =>
    parseFlowFile({ schemaVersion: 1, name: 'F', steps, ...extra });

  it('keeps a fill site and seal, and refuses ones that are not', () => {
    const ok = flow([pw({ site: 'https://a.example', siteSeal: SEAL })]);
    expect(ok.ok && ok.flow.steps[0]).toMatchObject({ site: 'https://a.example', siteSeal: SEAL });
    expect(flow([pw({ site: 'https://a.example/path' })]).ok).toBe(false);
    expect(flow([pw({ site: 'javascript:alert(1)' })]).ok).toBe(false);
    expect(flow([pw({ siteSeal: SEAL })]).ok).toBe(false);
    const valueFill = { ...pw(), placeholder: undefined, value: 'v', site: 'https://a.example' };
    expect(flow([{ ...valueFill, siteSeal: SEAL }]).ok).toBe(false);
  });

  it('keeps a prompt answer site and seal only with a dialogPlaceholder', () => {
    const click = {
      action: 'click',
      target: { selectors: [{ kind: 'text', value: 'Go' }] },
      dialog: 'accept',
    };
    const ok = flow([
      {
        ...click,
        dialogPlaceholder: 'token',
        dialogSite: 'https://a.example',
        dialogSiteSeal: SEAL,
      },
    ]);
    expect(ok.ok && ok.flow.steps[0]).toMatchObject({
      dialogSite: 'https://a.example',
      dialogSiteSeal: SEAL,
    });
    expect(flow([{ ...click, dialogSite: 'https://a.example' }]).ok).toBe(false);
    expect(flow([{ ...click, dialogPlaceholder: 'token', dialogSite: 'nope' }]).ok).toBe(false);
  });

  it('records the page origin with a prompt answer', () => {
    const b = createFlowStepBuilder();
    b.add({ type: 'navigate', url: 'https://a.example/', typed: true, ts: 0 });
    b.add({
      type: 'click',
      el: { tag: 'button', role: 'button', name: 'Go', roleCount: 1 },
      ts: 1,
    });
    b.add({ type: 'dialog', accepted: true, prompt: 'Token', ts: 2, origin: 'https://a.example' });
    expect(b.steps()[1]).toMatchObject({
      dialog: 'accept',
      dialogPlaceholder: 'token',
      dialogSite: 'https://a.example',
    });
  });

  it('validates sources: names only, of placeholders the flow has', () => {
    const ok = flow([pw()], { sources: { password: { skill: 'acme', key: 'ACME_PASSWORD' } } });
    expect(ok.ok && ok.flow.sources).toEqual({ password: { skill: 'acme', key: 'ACME_PASSWORD' } });
    expect(flow([pw()], { sources: { other: { field: 'x' } } })).toMatchObject({
      ok: false,
      errors: ['"sources": the flow has no placeholder {other}'],
    });
    // A value is never a source.
    expect(flow([pw()], { sources: { password: { value: 'hunter2' } } }).ok).toBe(false);
    expect(flow([pw()], { sources: { password: { skill: 'acme', key: 'bad key' } } }).ok).toBe(
      false,
    );
  });

  it('parses flow_run sources and flow_edit source changes', () => {
    expect(
      parseDevtoolsFlowAction('flow_run', {
        name: 'F',
        sources: { password: { skill: 'acme', key: 'K' } },
      }),
    ).toMatchObject({ ok: true, action: { sources: { password: { skill: 'acme', key: 'K' } } } });
    expect(parseDevtoolsFlowAction('flow_run', { name: 'F', sources: { password: 'x' } }).ok).toBe(
      false,
    );
    const edit = parseDevtoolsFlowAction('flow_edit', {
      name: 'F',
      sources: { password: null },
    });
    expect(edit).toMatchObject({ ok: true, action: { sources: { password: null } } });
    const parsed = flow([pw()], { sources: { password: { field: 'pw' } } });
    if (!parsed.ok || !edit.ok) throw new Error('setup');
    const cleared = applyFlowEdit(parsed.flow, edit.action as any);
    expect(cleared.ok && cleared.flow.sources).toBeUndefined();
  });

  it('binds a placeholder only when every use has a sealed site', () => {
    const steps = [
      { action: 'navigate' as const, url: 'https://a.example/login' },
      pw({ site: 'https://a.example', siteSeal: SEAL }),
      pw({ site: 'https://b.example', siteSeal: SEAL }),
      { ...pw(), placeholder: 'otp', site: 'https://a.example' },
      {
        action: 'click' as const,
        target: { selectors: [{ kind: 'text' as const, value: 'Go' }] },
        dialog: 'accept' as const,
        dialogPlaceholder: 'answer',
      },
    ];
    const r = flowPlaceholderBindings(
      steps as any,
      'https://a.example',
      'http://localhost:5173',
      (o) => o.startsWith('http://localhost'),
    );
    expect(r.bindings).toEqual({
      password: [
        { site: 'https://a.example', seal: SEAL, rebasedTo: 'http://localhost:5173' },
        { site: 'https://b.example', seal: SEAL },
      ],
    });
    expect(r.unbound.sort()).toEqual(['answer', 'otp']);
    // A prompt answer sealed to its page is bound like a fill.
    const sealed = flowPlaceholderBindings(
      [{ ...steps[4], dialogSite: 'https://a.example', dialogSiteSeal: SEAL }] as any,
      null,
      undefined,
      () => false,
    );
    expect(sealed).toEqual({
      bindings: { answer: [{ site: 'https://a.example', seal: SEAL, use: 'prompt' }] },
      unbound: [],
    });
    // A base URL off loopback moves nothing.
    const off = flowPlaceholderBindings(
      steps as any,
      'https://a.example',
      'https://c.example',
      () => false,
    );
    expect(off.bindings.password[0]).not.toHaveProperty('rebasedTo');
  });

  it('keeps a fill and a prompt answer on one site as two bindings, and names the prompt site', () => {
    const steps = [
      pw({ placeholder: 'token', site: 'https://a.example', siteSeal: SEAL }),
      {
        action: 'click' as const,
        target: { selectors: [{ kind: 'text' as const, value: 'Go' }], desc: 'button "Go"' },
        dialog: 'accept' as const,
        dialogPlaceholder: 'answer',
        dialogSite: 'https://pay.example',
        dialogSiteSeal: SEAL,
      },
      {
        action: 'click' as const,
        target: { selectors: [{ kind: 'text' as const, value: 'Again' }] },
        dialog: 'accept' as const,
        dialogPlaceholder: 'token',
        dialogSite: 'https://a.example',
        dialogSiteSeal: SEAL,
      },
    ];
    expect(flowPlaceholderBindings(steps as any, null, undefined, () => false).bindings).toEqual({
      token: [
        { site: 'https://a.example', seal: SEAL },
        { site: 'https://a.example', seal: SEAL, use: 'prompt' },
      ],
      answer: [{ site: 'https://pay.example', seal: SEAL, use: 'prompt' }],
    });
    expect(flowPlaceholders(steps as any).find((p) => p.name === 'answer')!.label).toBe(
      'the prompt button "Go" opens on https://pay.example',
    );
  });

  it('seals a prompt answer apart from a fill', () => {
    expect(flowSiteSealInput('p', 'https://a.example', 'prompt')).not.toBe(
      flowSiteSealInput('p', 'https://a.example'),
    );
  });

  it('records the origin main gives a typed field on its fill', () => {
    const b = createFlowStepBuilder();
    b.add({ type: 'navigate', url: 'https://a.example/login', typed: true, ts: 0 });
    b.add({
      type: 'input',
      el: { tag: 'input', type: 'password', label: 'Password', labelCount: 1, editable: true },
      value: null,
      ts: 1,
      origin: 'https://a.example',
    });
    expect(b.steps()[1]).toMatchObject({ placeholder: 'password', site: 'https://a.example' });
  });

  it('handles placeholders named like Object.prototype members', () => {
    for (const name of ['constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
      const parsed = flow(
        [
          {
            action: 'fill',
            target: { selectors: [{ kind: 'label', value: 'P' }] },
            placeholder: name,
            site: 'https://a.example',
            siteSeal: SEAL,
          },
        ],
        { sources: { [name]: { skill: 'acme', key: 'K' } } },
      );
      if (!parsed.ok) throw new Error(parsed.errors.join('; '));
      expect(parsed.flow.sources).toEqual({ [name]: { skill: 'acme', key: 'K' } });
      const r = flowPlaceholderBindings(parsed.flow.steps, null, undefined, () => false);
      expect(r.bindings[name]).toEqual([{ site: 'https://a.example', seal: SEAL }]);
      // Without one in the flow, no source is read from the prototype either.
      const bare = flow([{ ...parsed.flow.steps[0] }]);
      expect(bare.ok && bare.flow.sources).toBeUndefined();
    }
  });
});

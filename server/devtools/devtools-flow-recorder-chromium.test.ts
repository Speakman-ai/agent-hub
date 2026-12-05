import '../test/setup.js';
import { existsSync } from 'fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { MASK_SECRET_FIELD, READ_FIELD } from '../../electron/debug-browser-page-scripts.js';
import {
  FLOW_RECORDER_BINDING,
  FLOW_RECORDER_SCRIPT,
} from '../../shared/utils/devtoolsFlowRecorderScript.js';
import {
  chooseFlowSelectors,
  createFlowStepBuilder,
  describeFlowStep,
  flowSelectorTarget,
  type FlowElementInfo,
  type FlowRecordEvent,
} from '../../shared/utils/devtoolsFlows.js';

const chromiumPath = (() => {
  try {
    return chromium.executablePath();
  } catch {
    return '';
  }
})();
const haveChromium = !!chromiumPath && existsSync(chromiumPath);

const PAGE = `<!doctype html><body>
  <form onsubmit="event.preventDefault(); document.body.dataset.submits = String(Number(document.body.dataset.submits || 0) + 1)">
    <label for="q">Search</label><input id="q" name="q">
    <label for="pw">Password</label><input id="pw" type="password">
    <button type="submit">Go</button>
  </form>
</body>`;

// Real Chromium: what the page reports for Enter in a form (a keydown plus a
// trusted click on the submit button) is browser behavior a DOM fake does not have.
describe.skipIf(!haveChromium)('the flow recorder script in real Chromium', () => {
  let browser: Browser;
  let page: Page;
  let events: FlowRecordEvent[];

  beforeAll(async () => {
    browser = await chromium.launch();
  });
  afterAll(async () => {
    await browser?.close();
  });
  async function open(html: string) {
    events = [];
    page = await browser.newPage();
    await page.exposeFunction(FLOW_RECORDER_BINDING, (payload: string) => {
      const raw = JSON.parse(payload);
      events.push({ ...raw, ts: Date.now() });
    });
    await page.addInitScript(FLOW_RECORDER_SCRIPT);
    await page.setContent(html);
    await page.evaluate(FLOW_RECORDER_SCRIPT);
  }
  beforeEach(async () => {
    await open(PAGE);
  });

  const steps = () => {
    const b = createFlowStepBuilder();
    for (const ev of events) b.add(ev);
    return b.steps().map(describeFlowStep);
  };

  it('records Enter in a field once: no extra click on the submit button', async () => {
    await page.click('#q');
    await page.keyboard.type('milk');
    await page.keyboard.press('Enter');
    await expect.poll(() => page.evaluate(() => document.body.dataset.submits)).toBe('1');
    await expect.poll(() => events.some((e) => e.type === 'click' && e.keyboard)).toBe(true);
    expect(steps()).toEqual([
      'Fill textbox "Search" with "milk"',
      'Press Enter in textbox "Search"',
    ]);
  });

  it('records a pointer click on the submit button', async () => {
    await page.click('#q');
    await page.keyboard.type('milk');
    await page.mouse.click(
      ...(await page
        .locator('button')
        .boundingBox()
        .then((b) => [b!.x + 5, b!.y + 5] as const)),
    );
    await expect.poll(() => steps().length).toBe(2);
    expect(steps()[1]).toBe('Click button "Go"');
  });

  it('never sends a password field value to the binding', async () => {
    await page.click('#pw');
    await page.keyboard.type('hunter2');
    await expect.poll(() => events.length).toBeGreaterThan(0);
    expect(JSON.stringify(events)).not.toContain('hunter2');
  });

  it('records selectors that replay resolves to the same element', async () => {
    await page.close();
    await open(`<!doctype html><body>
      <input id="wrong" aria-label="Other" placeholder="Email">
      <input id="right" aria-label="Email">
      <button>Save</button><button>Save</button>
    </body>`);
    await page.click('#right');
    await page.keyboard.type('a@b.c');
    await expect.poll(() => events.filter((e) => e.type === 'input').length).toBeGreaterThan(0);
    const input = events.filter((e) => e.type === 'input').at(-1)!;
    const sel = chooseFlowSelectors((input as { el: FlowElementInfo }).el);
    expect(sel[0]).toEqual({ kind: 'label', value: 'Email' });
    for (const s of sel) {
      const target = flowSelectorTarget(s);
      const id = await page.evaluate((t) => {
        const xp = t.startsWith('//') ? t : null;
        const el = xp
          ? (document.evaluate(xp, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null)
              .singleNodeValue as Element | null)
          : document.querySelector(t.replace(/^css=/, ''));
        return el?.id ?? null;
      }, target);
      expect(id, JSON.stringify(s)).toBe('right');
    }
    // Two buttons named Save: the role selector is not unique, so it is not first.
    await page.locator('button').first().click();
    const click = events.filter((e) => e.type === 'click').at(-1) as { el: FlowElementInfo };
    expect(click.el.roleCount).toBe(2);
    expect(chooseFlowSelectors(click.el)[0].kind).not.toBe('role');
  });

  it('encodes CSS attribute values exactly: quotes, backslashes and line breaks', async () => {
    const value = 'a"b\\c\nd';
    await page.evaluate((v) => {
      const el = document.createElement('div');
      el.id = 't';
      el.setAttribute('data-testid', v);
      document.body.append(el);
    }, value);
    const target = flowSelectorTarget({ kind: 'testid', attr: 'data-testid', value });
    expect(await page.evaluate((t) => document.querySelector(t)?.id ?? null, target)).toBe('t');
  });

  it('records a checkbox ticked through its label as one check step', async () => {
    await page.close();
    await open(`<!doctype html><body>
      <input type="checkbox" id="done"><label for="done">Done</label>
      <label><input type="checkbox" id="wrapped"> Wrapped</label>
    </body>`);
    await page.click('label[for="done"]');
    await page.click('text=Wrapped');
    await expect.poll(() => events.filter((e) => e.type === 'check').length).toBe(2);
    // The browser reports a label click, a click on its control, then the change.
    expect(events.filter((e) => e.type === 'click').length).toBeGreaterThanOrEqual(2);
    expect(steps()).toEqual(['Check checkbox "Done"', 'Check checkbox "Wrapped"']);
  });

  it('never sends a password revealed with a Show button before typing', async () => {
    await page.close();
    await open(`<!doctype html><body>
      <label for="pw">Password</label><input id="pw" type="password">
      <button id="show" onclick="document.getElementById('pw').type = 'text'">Show</button>
    </body>`);
    await page.click('#show');
    await page.click('#pw');
    await page.keyboard.type('hunter2');
    await expect.poll(() => events.filter((e) => e.type === 'input').length).toBeGreaterThan(0);
    expect(JSON.stringify(events)).not.toContain('hunter2');
    expect(steps().join('\n')).not.toContain('hunter2');
    expect(steps()).toContain('Fill textbox "Password" with {password}');
  });

  it('the secret-field mask draws dots even after the page reveals the field', async () => {
    await page.close();
    await open(`<!doctype html><body><input id="pw" type="password"></body>`);
    await page.evaluate(`(${MASK_SECRET_FIELD}).call(document.getElementById('pw'))`);
    await page.fill('#pw', 'hunter2');
    await page.evaluate(() => {
      (document.getElementById('pw') as HTMLInputElement).type = 'text';
    });
    const after = await page.evaluate(() => {
      const el = document.getElementById('pw') as HTMLInputElement;
      return {
        value: el.value,
        security: getComputedStyle(el).getPropertyValue('-webkit-text-security'),
      };
    });
    expect(after).toEqual({ value: 'hunter2', security: 'disc' });
  });

  it('a field that received a held secret reads back only its length, even after ordinary typing', async () => {
    await page.close();
    await open(`<!doctype html><body><input id="otp" type="text"></body>`);
    await page.evaluate(`(${MASK_SECRET_FIELD}).call(document.getElementById('otp'))`);
    await page.fill('#otp', '123456');
    // A later ordinary type with append, as a control op would do it.
    await page.click('#otp');
    await page.keyboard.press('End');
    await page.keyboard.type('7');
    const read = await page.evaluate(`(${READ_FIELD}).call(document.getElementById('otp'))`);
    expect(read).toEqual({ password: true, chars: 7 });
    expect(JSON.stringify(read)).not.toContain('123456');
  });
});

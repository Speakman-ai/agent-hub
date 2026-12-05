import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import {
  ACTIVE_ELEMENT,
  FILE_INPUT_FOR,
  FOCUS_ELEMENT,
  FOCUS_FRAME,
  POINT_FRAME,
  RESOLVE_TARGET,
  SELECT_OPTIONS,
  SERIALIZE_VALUE,
  STORAGE_WRITE,
} from './debug-browser-page-scripts.js';

const PAGE = `<!doctype html><body>
  <nav><a href="/home" id="home">Home</a></nav>
  <form>
    <label for="email">Email address</label><input id="email" name="email">
    <input id="pw" type="password" placeholder="Password">
    <select id="country"><option value="us">United States</option><option value="fr">France</option></select>
    <label id="up">Avatar <input type="file" id="file"></label>
    <button type="submit" class="primary big">Sign in</button>
    <button disabled>Disabled one</button>
    <div style="display:none"><button id="hidden">Sign in</button></div>
  </form>
  <p>Some long paragraph that mentions sign in only in passing and should lose to the button.</p>
</body>`;

/** The page in a DOM with a box for every rendered element (jsdom has no layout). */
function page() {
  const dom = new JSDOM(PAGE, { url: 'http://localhost:3000/', runScripts: 'outside-only' });
  const w = dom.window as unknown as Window & { eval(src: string): any };
  (w as any).HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    let el: HTMLElement | null = this;
    while (el) {
      if (w.getComputedStyle(el).display === 'none') return { x: 0, y: 0, width: 0, height: 0 };
      el = el.parentElement;
    }
    return { x: 10, y: 20, width: 100, height: 30 };
  };
  const fn = (src: string) => w.eval(`(${src})`);
  const resolve = fn(RESOLVE_TARGET);
  const info = (target: string, index = 0) => resolve.call(w, target, index, 'info', false);
  const element = (target: string, index = 0) => resolve.call(w, target, index, 'element', false);
  return { w, doc: w.document, fn, info, element };
}

describe('target resolution in the page', () => {
  it('finds by CSS and describes the element', async () => {
    const { info } = page();
    const r = await info('#email');
    expect(r).toMatchObject({
      found: true,
      how: 'css',
      tag: 'input',
      editable: true,
      enabled: true,
    });
    expect(r.desc).toBe('input#email "Email address"');
    expect(r.center).toEqual({ x: 60, y: 35 });
  });

  it('finds by visible text, preferring the interactive and visible element', async () => {
    const { info, element } = page();
    const r = await info('Sign in');
    expect(r.how).toBe('text');
    expect(r.desc).toBe('button.primary.big[type=submit] "Sign in"');
    expect(r.visible).toBe(true);
    expect((await element('Sign in')).id).toBe('');
  });

  it('finds an input by its label, placeholder or text= prefix', async () => {
    const { element } = page();
    expect((await element('Email address')).id).toBe('email');
    expect((await element('Password')).id).toBe('pw');
    expect((await element('text="Home"')).id).toBe('home');
  });

  it('takes valid CSS with spaces (descendant selectors) as CSS, and prose as text', async () => {
    const { info, element } = page();
    expect((await element('form input')).id).toBe('email');
    expect((await info('form input')).how).toBe('css');
    expect((await element('nav > a')).id).toBe('home');
    expect((await element('form select#country')).id).toBe('country');
    // Valid as CSS but matches nothing, and reads as words: visible text.
    expect(await info('Sign in')).toMatchObject({ found: true, how: 'text' });
    expect((await element('Email address')).id).toBe('email');
    // Looks like a selector and matches nothing: stays a CSS miss.
    expect(await info('#missing')).toMatchObject({ found: false, how: 'css' });
  });

  it('finds by XPath', async () => {
    const { element } = page();
    expect((await element('//select[@id="country"]')).id).toBe('country');
    expect((await element('xpath=//a')).id).toBe('home');
  });

  it('reports a disabled element and a missing one with nearby candidates', async () => {
    const { info } = page();
    expect(await info('Disabled one')).toMatchObject({ found: true, enabled: false });
    const missing = await info('Sign up');
    expect(missing.found).toBe(false);
    expect(missing.nearest.join(' ')).toContain('Sign in');
  });

  it('picks among matches by index', async () => {
    const { info } = page();
    expect((await info('button', 1)).desc).toBe('button "Disabled one"');
    expect(await info('button', 9)).toMatchObject({ found: false, outOfRange: true });
  });
});

describe('page helpers', () => {
  it('chooses select options by value or label and fires change', () => {
    const { fn, doc, w } = page();
    const select = doc.getElementById('country') as HTMLSelectElement;
    let changed = 0;
    select.addEventListener('change', () => changed++);
    const choose = fn(SELECT_OPTIONS);
    expect(choose.call(select, ['France'])).toEqual({ ok: true, chosen: ['France'] });
    expect(select.value).toBe('fr');
    expect(changed).toBe(1);
    const miss = choose.call(select, ['Spain']);
    expect(miss.ok).toBe(false);
    expect(miss.options).toEqual(['United States (us)', 'France (fr)']);
    void w;
  });

  it('finds the file input behind a label', () => {
    const { fn, doc } = page();
    const fileFor = fn(FILE_INPUT_FOR);
    expect(fileFor.call(doc.getElementById('up')).id).toBe('file');
    expect(fileFor.call(doc.getElementById('email'))).toBeNull();
  });

  it('append puts the caret after what the field holds', () => {
    const { fn, doc } = page();
    const focus = fn(FOCUS_ELEMENT);
    const input = doc.getElementById('email') as HTMLInputElement;
    input.value = 'old';
    input.setSelectionRange(1, 1);
    expect(focus.call(input, 'end')).toMatchObject({ focused: true, had: true, atEnd: true });
    expect([input.selectionStart, input.selectionEnd]).toEqual([3, 3]);
    // keep leaves the selection; clear selects all.
    input.setSelectionRange(1, 2);
    focus.call(input, 'keep');
    expect([input.selectionStart, input.selectionEnd]).toEqual([1, 2]);
    focus.call(input, 'clear');
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 3]);
    // An email input cannot place its caret from script.
    const mail = doc.createElement('input');
    mail.type = 'email';
    mail.value = 'a@b.c';
    doc.body.appendChild(mail);
    expect(focus.call(mail, 'end')).toMatchObject({ atEnd: false });
  });

  it('append in a contenteditable collapses the selection to its end', () => {
    const { fn, doc, w } = page();
    const div = doc.createElement('div');
    div.contentEditable = 'true';
    div.textContent = 'old text';
    doc.body.appendChild(div);
    Object.defineProperty(div, 'isContentEditable', { get: () => true });
    fn(FOCUS_ELEMENT).call(div, 'end');
    const sel = (w as any).getSelection();
    expect(sel.isCollapsed).toBe(true);
    expect(sel.anchorNode === div || div.contains(sel.anchorNode)).toBe(true);
  });

  it('serializes without running getters', () => {
    const { fn } = page();
    let ran = false;
    const obj = {
      plain: 1,
      get value() {
        ran = true;
        for (;;) {
          // never returns
        }
      },
    };
    const r = fn(SERIALIZE_VALUE).call(obj, 1000);
    expect(JSON.parse(r.text)).toEqual({ plain: 1, value: '[getter]' });
    expect(ran).toBe(false);
  });

  it('focuses a field inside a same-site iframe by its own document', () => {
    const { fn, doc } = page();
    const frame = doc.createElement('iframe');
    doc.body.appendChild(frame);
    const inner = frame.contentDocument!;
    inner.body.innerHTML = '<input id="inner" value="old">';
    const input = inner.getElementById('inner') as HTMLInputElement;
    input.focus();
    expect(fn(FOCUS_ELEMENT).call(input, true)).toEqual({ focused: true, had: true, atEnd: true });
    const active = fn(ACTIVE_ELEMENT).call(null);
    expect(active).toBe(input);
  });

  it('serializes values with cycles, maps and a size cap', () => {
    const { fn, w } = page();
    const ser = fn(SERIALIZE_VALUE);
    const o: any = { a: 1, m: new (w as any).Map([['k', 2]]) };
    o.self = o;
    const r = ser.call(o, 10_000);
    expect(JSON.parse(r.text)).toEqual({ a: 1, m: { '[Map]': [['k', 2]] }, self: '[circular]' });
    const big = ser.call({ s: 'x'.repeat(500) }, 50);
    expect(big.text.length).toBe(50);
    expect(big.chars).toBeGreaterThan(500);
  });

  it('writes and clears storage', () => {
    const { fn, w } = page();
    const write = fn(STORAGE_WRITE);
    expect(write.call(w, 'local', 'set', 'k', 'v')).toEqual({ length: 1 });
    expect((w as any).localStorage.getItem('k')).toBe('v');
    write.call(w, 'local', 'clear', '', '');
    expect((w as any).localStorage.length).toBe(0);
  });
});

describe('where input lands', () => {
  it('follows focus into a reachable frame and refuses one it cannot reach', async () => {
    const { fn, doc, w } = page();
    const focusFrame = fn(FOCUS_FRAME);
    expect(focusFrame.call(w)).toEqual({ ok: true });
    const frame = doc.createElement('iframe');
    frame.src = 'https://blocked.example.com/login';
    doc.body.appendChild(frame);
    Object.defineProperty(doc, 'activeElement', { configurable: true, get: () => frame });
    Object.defineProperty(frame, 'contentDocument', { configurable: true, get: () => null });
    expect(focusFrame.call(w)).toEqual({ ok: false, frame: 'https://blocked.example.com/login' });
  });

  it('refuses a point over a frame it cannot reach', () => {
    const { fn, doc, w } = page();
    const frame = doc.createElement('iframe');
    frame.src = 'https://blocked.example.com/pay';
    doc.body.appendChild(frame);
    Object.defineProperty(frame, 'contentDocument', { configurable: true, get: () => null });
    (doc as any).elementFromPoint = () => frame;
    expect(fn(POINT_FRAME).call(w, 5, 5)).toEqual({
      ok: false,
      frame: 'https://blocked.example.com/pay',
    });
    (doc as any).elementFromPoint = () => doc.body;
    expect(fn(POINT_FRAME).call(w, 5, 5)).toEqual({ ok: true });
  });
});

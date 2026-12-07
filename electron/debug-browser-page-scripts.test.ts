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
  FOCUSED_NODE,
  FOCUSED_SECRET,
  FOREIGN_FRAME_FOCUS,
  POINT_NODE,
  SECRET_FIELD,
  SERIALIZE_VALUE,
  SIGN_IN_GATE,
  STORAGE_WRITE,
} from '../shared/utils/devtoolsPageScripts.js';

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

describe('sign-in and CAPTCHA detection (the Chrome extension hands these to the person)', () => {
  it('sees a visible password field as a sign-in form, and its field as secret', () => {
    const { fn, w, doc } = page();
    expect(fn(SIGN_IN_GATE).call(w)).toEqual({ kind: 'sign_in' });
    expect(fn(SECRET_FIELD).call(doc.getElementById('pw'))).toEqual({ secret: true });
    expect(fn(SECRET_FIELD).call(doc.getElementById('email'))).toEqual({ secret: false });
  });

  it('marks one-time-code fields secret and ignores hidden password fields', () => {
    const { fn, w, doc } = page();
    const otp = doc.createElement('input');
    otp.setAttribute('autocomplete', 'one-time-code');
    expect(fn(SECRET_FIELD).call(otp)).toEqual({ secret: true });
    (doc.getElementById('pw') as HTMLElement).style.display = 'none';
    expect(fn(SIGN_IN_GATE).call(w)).toEqual({ kind: null });
  });

  it('sees a CAPTCHA first', () => {
    const { fn, w, doc } = page();
    const box = doc.createElement('div');
    box.className = 'g-recaptcha';
    doc.body.appendChild(box);
    expect(fn(SIGN_IN_GATE).call(w)).toEqual({ kind: 'captcha' });
  });
});

describe('what has keyboard focus (Chrome extension text guard and turn-taking)', () => {
  it('says whether the focused field is a password field', () => {
    const { fn, w, doc } = page();
    (doc.getElementById('email') as HTMLElement).focus();
    expect(fn(FOCUSED_SECRET).call(w)).toEqual({ secret: false });
    (doc.getElementById('pw') as HTMLElement).focus();
    expect(fn(FOCUSED_SECRET).call(w)).toEqual({ secret: true });
  });

  it('follows focus into an open shadow root to a password field', () => {
    const { fn, w, doc } = page();
    const host = doc.createElement('login-box');
    doc.body.appendChild(host);
    const root = host.attachShadow({ mode: 'open' });
    const pw = doc.createElement('input');
    pw.type = 'password';
    root.appendChild(pw);
    pw.focus();
    expect(doc.activeElement).toBe(host);
    expect(fn(FOCUSED_SECRET).call(w)).toEqual({ secret: true });
    pw.type = 'text';
    pw.setAttribute('autocomplete', 'one-time-code');
    expect(fn(FOCUSED_SECRET).call(w)).toEqual({ secret: true });
  });

  it('follows focus into an open root on an ordinary div', () => {
    const { fn, w, doc } = page();
    const host = doc.createElement('div');
    doc.body.appendChild(host);
    const pw = doc.createElement('input');
    pw.type = 'password';
    host.attachShadow({ mode: 'open' }).appendChild(pw);
    pw.focus();
    expect(fn(FOCUSED_SECRET).call(w)).toEqual({ secret: true });
    expect(fn(ACTIVE_ELEMENT).call(w)).toBe(pw);
  });

  it('hands a closed root on an ordinary div to the protocol check: the node is its host', () => {
    const { fn, w, doc } = page();
    const host = doc.createElement('div');
    doc.body.appendChild(host);
    const pw = doc.createElement('input');
    pw.type = 'password';
    host.attachShadow({ mode: 'closed' }).appendChild(pw);
    pw.focus();
    expect(doc.activeElement).toBe(host);
    expect(fn(FOCUSED_NODE).call(w)).toBe(host);
  });

  it('sees focus in a cross-site editor inside an open shadow root', () => {
    const { fn, w, doc } = page();
    const host = doc.createElement('rich-editor');
    doc.body.appendChild(host);
    const frame = doc.createElement('iframe');
    frame.src = 'https://editor.test/';
    frame.tabIndex = 0;
    Object.defineProperty(frame, 'contentDocument', { get: () => null });
    host.attachShadow({ mode: 'open' }).appendChild(frame);
    frame.focus();
    (doc as any).hasFocus = () => true;
    expect(fn(FOCUS_FRAME).call(w)).toEqual({ ok: false, frame: 'https://editor.test/' });
    expect(fn(FOREIGN_FRAME_FOCUS).call(w)).toMatchObject({
      busy: true,
      frame: 'https://editor.test/',
    });
    expect(fn(FOCUSED_SECRET).call(w)).toEqual({ secret: null });
  });

  it('follows a pointer hit through an open shadow root to a cross-site frame', () => {
    const { fn, w, doc } = page();
    const host = doc.createElement('div');
    doc.body.appendChild(host);
    const root = host.attachShadow({ mode: 'open' });
    const frame = doc.createElement('iframe');
    frame.src = 'https://editor.test/';
    Object.defineProperty(frame, 'contentDocument', { get: () => null });
    root.appendChild(frame);
    (doc as any).elementFromPoint = () => host;
    (root as any).elementFromPoint = () => frame;
    expect(fn(POINT_FRAME).call(w, 5, 5)).toEqual({ ok: false, frame: 'https://editor.test/' });
    expect(fn(POINT_NODE).call(w, 5, 5)).toBe(frame);
  });

  it('finds a sign-in form inside a same-site frame', () => {
    const { fn, w, doc } = page();
    (doc.getElementById('pw') as HTMLElement).remove();
    expect(fn(SIGN_IN_GATE).call(w)).toEqual({ kind: null });
    const frame = doc.createElement('iframe');
    doc.body.appendChild(frame);
    const inner = frame.contentDocument!;
    const innerWin = inner.defaultView as any;
    innerWin.HTMLElement.prototype.getBoundingClientRect = () => ({
      x: 0,
      y: 0,
      width: 80,
      height: 20,
    });
    const pw = inner.createElement('input');
    pw.type = 'password';
    inner.body.appendChild(pw);
    expect(fn(SIGN_IN_GATE).call(w)).toEqual({ kind: 'sign_in' });
    pw.style.display = 'none';
    expect(fn(SIGN_IN_GATE).call(w)).toEqual({ kind: null });
  });

  it('finds a sign-in form inside a web component', () => {
    const { fn, w, doc } = page();
    (doc.getElementById('pw') as HTMLElement).remove();
    const host = doc.createElement('login-box');
    doc.body.appendChild(host);
    const pw = doc.createElement('input');
    pw.type = 'password';
    host.attachShadow({ mode: 'open' }).appendChild(pw);
    expect(fn(SIGN_IN_GATE).call(w)).toEqual({ kind: 'sign_in' });
  });

  it('is not busy when focus is in the page itself', () => {
    const { fn, w, doc } = page();
    (doc.getElementById('email') as HTMLElement).focus();
    (doc as any).hasFocus = () => true;
    expect(fn(FOREIGN_FRAME_FOCUS).call(w)).toMatchObject({ busy: false });
  });
});

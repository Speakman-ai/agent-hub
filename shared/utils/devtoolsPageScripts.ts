/**
 * Functions the control ops run inside a page (the desktop debug browser, the Chrome extension), as source text
 * for Runtime.callFunctionOn. They run in an isolated world (its own
 * globals, the page's DOM), so a page that overrides querySelector or
 * focus cannot change what they do.
 *
 * Kept as plain JavaScript strings: a compiled TypeScript function could
 * carry helpers the bundler adds, which do not exist in the page. Tests
 * evaluate the same strings against a DOM.
 */

/**
 * Find a target and describe it. `target` is CSS, XPath (`//…`, `(//…`,
 * `xpath=…`), `css=…`, `text=…`, or plain words (visible text, a label, an
 * aria-label, a placeholder, a title or alt). Visible matches come first;
 * `index` picks among them.
 *
 * mode `element`: the element itself (or null), for a remote object.
 * mode `info`: a plain description: whether it is found, visible, enabled,
 * editable, stable over 50 ms and not covered at its center, its center in
 * viewport CSS pixels, and when nothing matches the nearest candidates.
 * `scroll` scrolls it to the middle of the viewport first.
 */
export const RESOLVE_TARGET = `async function (target, index, mode, scroll) {
  const doc = document;
  const t = String(target).trim();
  const norm = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();
  const lower = (s) => norm(s).toLowerCase();
  const INTERACTIVE = 'a[href],button,input,select,textarea,label,summary,option,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[role=textbox],[role=combobox],[contenteditable=""],[contenteditable=true],[onclick],[tabindex]';
  const visible = (el) => {
    if (!el.isConnected) return false;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const labelOf = (el) => {
    const parts = [];
    const aria = el.getAttribute && el.getAttribute('aria-label');
    if (aria) parts.push(aria);
    const by = el.getAttribute && el.getAttribute('aria-labelledby');
    if (by) for (const id of by.split(/\\s+/)) { const l = doc.getElementById(id); if (l) parts.push(l.textContent); }
    if (el.labels) for (const l of el.labels) parts.push(l.textContent);
    for (const a of ['placeholder', 'title', 'alt']) { const v = el.getAttribute && el.getAttribute(a); if (v) parts.push(v); }
    if (el.tagName === 'INPUT' && /^(submit|button|reset)$/i.test(el.type || '')) parts.push(el.value);
    return parts.map(norm).filter(Boolean);
  };
  const nameOf = (el) => {
    const l = labelOf(el);
    if (l.length) return l[0];
    return norm(el.innerText != null ? el.innerText : el.textContent);
  };
  const describe = (el) => {
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    else if (el.classList && el.classList.length) s += '.' + Array.from(el.classList).slice(0, 2).join('.');
    const type = el.getAttribute('type');
    if (type && (el.tagName === 'INPUT' || el.tagName === 'BUTTON')) s += '[type=' + type + ']';
    const n = nameOf(el).slice(0, 60);
    return n ? s + ' "' + n + '"' : s;
  };
  const byXPath = (xp) => {
    const out = [];
    const r = doc.evaluate(xp, doc, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    for (let i = 0; i < r.snapshotLength; i++) { const n = r.snapshotItem(i); if (n && n.nodeType === 1) out.push(n); }
    return out;
  };
  const byText = (text) => {
    const want = lower(text.replace(/^["']|["']$/g, ''));
    if (!want) return [];
    const scored = [];
    const all = doc.querySelectorAll('body *');
    const max = Math.min(all.length, 20000);
    for (let i = 0; i < max; i++) {
      const el = all[i];
      const tag = el.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') continue;
      let score = 0;
      for (const l of labelOf(el)) {
        const v = l.toLowerCase();
        if (v === want) score = Math.max(score, 4);
        else if (v.includes(want)) score = Math.max(score, 2);
      }
      const own = lower(el.textContent);
      if (own === want) score = Math.max(score, 3);
      else if (own.includes(want) && own.length <= want.length * 3 + 20) score = Math.max(score, 1);
      if (!score) continue;
      scored.push({ el, score: score + (el.matches(INTERACTIVE) ? 2 : 0) });
    }
    const kept = scored.filter((a) => !scored.some((b) => b !== a && a.el.contains(b.el) && b.score >= a.score));
    kept.sort((a, b) => b.score - a.score);
    return kept.map((k) => k.el);
  };
  const looksLikeSelector = (s) => {
    if (/[\\s\\u00a0]/.test(s) && !/[\\[(>~+]/.test(s)) return false;
    if (/^[#.\\[*]/.test(s)) return true;
    if (/^[a-zA-Z][\\w-]*([#.\\[:][^\\s]*)?$/.test(s)) return /[#.\\[:]/.test(s) || /^(a|button|input|select|textarea|form|label|div|span|img|li|ul|ol|table|tr|td|th|h[1-6]|p|nav|header|footer|main|section|article|iframe|option|summary|details|dialog|body|html)$/i.test(s);
    return /[>~+\\[\\]]/.test(s);
  };
  let matches = [];
  let invalid = null;
  let how = 'css';
  if (/^xpath=/i.test(t) || t.startsWith('//') || t.startsWith('(//')) {
    how = 'xpath';
    try { matches = byXPath(t.replace(/^xpath=/i, '')); } catch (e) { invalid = String(e && e.message || e); }
  } else if (/^text=/i.test(t)) {
    how = 'text';
    matches = byText(t.slice(5));
  } else if (/^css=/i.test(t)) {
    try { matches = Array.from(doc.querySelectorAll(t.slice(4))); }
    catch (e) { invalid = String(e && e.message || e); }
  } else {
    // Valid CSS is tried first (descendant selectors like "form input" have
    // spaces); text is the fallback when it is not CSS, or when CSS matches
    // nothing and the target does not look like a selector ("Sign in").
    let css = null;
    try { css = Array.from(doc.querySelectorAll(t)); }
    catch (e) { invalid = String(e && e.message || e); }
    if (css && (css.length || looksLikeSelector(t))) {
      matches = css;
    } else {
      how = 'text';
      matches = byText(t);
    }
  }
  const shown = matches.filter(visible);
  const pool = shown.length ? shown : matches;
  const el = pool[index || 0] || null;
  if (mode === 'element') return el;
  if (!el) {
    const words = lower(t.replace(/^(text|css|xpath)=/i, '')).split(/[^a-z0-9]+/).filter((w) => w.length > 2);
    const near = [];
    for (const c of doc.querySelectorAll(INTERACTIVE)) {
      if (near.length >= 5) break;
      if (!visible(c)) continue;
      const n = lower(nameOf(c) + ' ' + (c.id || '') + ' ' + (c.getAttribute('name') || ''));
      if (!words.length || words.some((w) => n.includes(w))) near.push(describe(c));
    }
    return { found: false, count: matches.length, how, invalid, outOfRange: pool.length > 0, nearest: near };
  }
  if (scroll && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const rect = () => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; };
  const r1 = rect();
  await new Promise((res) => setTimeout(res, 50));
  const r2 = rect();
  const stable = Math.abs(r1.x - r2.x) < 1 && Math.abs(r1.y - r2.y) < 1 && Math.abs(r1.width - r2.width) < 1 && Math.abs(r1.height - r2.height) < 1;
  const vw = window.innerWidth || doc.documentElement.clientWidth;
  const vh = window.innerHeight || doc.documentElement.clientHeight;
  const cx = Math.min(Math.max(r2.x + r2.width / 2, 0), Math.max(vw - 1, 0));
  const cy = Math.min(Math.max(r2.y + r2.height / 2, 0), Math.max(vh - 1, 0));
  let covered = null;
  if (visible(el) && typeof doc.elementFromPoint === 'function') {
    const hit = doc.elementFromPoint(cx, cy);
    const related = hit && (hit === el || el.contains(hit) || (el.labels && Array.from(el.labels).some((l) => l === hit || l.contains(hit))) || (hit.tagName === 'LABEL' && hit.control === el));
    if (hit && !related) covered = describe(hit);
  }
  const tag = el.tagName.toLowerCase();
  const inputType = tag === 'input' ? String(el.type || 'text').toLowerCase() : null;
  const disabled = !!(el.matches && el.matches(':disabled')) || el.getAttribute('aria-disabled') === 'true';
  const editable = !!el.isContentEditable || tag === 'textarea' || (tag === 'input' && !/^(checkbox|radio|submit|button|reset|file|image|range|color|hidden)$/.test(inputType || ''));
  return {
    found: true, count: matches.length, index: index || 0, how, invalid, desc: describe(el), tag, inputType,
    visible: visible(el), enabled: !disabled, editable, stable, covered,
    inViewport: r2.x + r2.width > 0 && r2.y + r2.height > 0 && r2.x < vw && r2.y < vh,
    center: { x: cx, y: cy }, rect: r2,
    readonly: !!el.readOnly,
  };
}`;

/**
 * Focus the element (`this`) and place the caret for typing: `clear` selects
 * what it holds so the next key replaces it, `end` puts the caret after it
 * (append), `keep` leaves the selection (a key press). `atEnd` false means
 * the caret could not be placed from script and End must move it.
 */
export const FOCUS_ELEMENT = `function (mode) {
  // The element's own document and window: it may be in a same-site iframe.
  const doc = this.ownerDocument || document;
  const win = doc.defaultView || window;
  const m = mode === true ? 'clear' : mode === false ? 'keep' : mode;
  if (typeof this.focus === 'function') this.focus();
  let had = false;
  let atEnd = true;
  const isValueField = typeof this.value === 'string' && (this.tagName === 'INPUT' || this.tagName === 'TEXTAREA');
  if (isValueField) had = this.value.length > 0;
  else if (this.isContentEditable) had = (this.textContent || '').length > 0;
  if (m === 'clear') {
    if (isValueField && typeof this.select === 'function') this.select();
    else if (this.isContentEditable) {
      const r = doc.createRange();
      r.selectNodeContents(this);
      const s = win.getSelection();
      s.removeAllRanges();
      s.addRange(r);
    }
  } else if (m === 'end') {
    if (isValueField) {
      try {
        this.setSelectionRange(this.value.length, this.value.length);
      } catch (e) {
        atEnd = false;
      }
    } else if (this.isContentEditable) {
      const r = doc.createRange();
      r.selectNodeContents(this);
      r.collapse(false);
      const s = win.getSelection();
      s.removeAllRanges();
      s.addRange(r);
    }
  }
  const a = doc.activeElement;
  return { focused: a === this || (!!a && this.contains(a)), had, atEnd };
}`;

/** What a field (`this`) holds after typing; passwords are not read back. */
/**
 * Whether a checkbox, radio or switch (`this`, or the control of a label
 * `this`) is checked: the input's own state, else aria-checked. Null when it
 * is none of these.
 */
export const CHECKED_STATE = `function () {
  const el = this.tagName === 'LABEL' && this.control ? this.control : this;
  if (el.tagName === 'INPUT' && /^(checkbox|radio)$/i.test(el.type || '')) return { checked: !!el.checked };
  const aria = el.getAttribute && el.getAttribute('aria-checked');
  if (aria === 'true' || aria === 'false') return { checked: aria === 'true' };
  return { checked: null };
}`;

/**
 * Mark a field (`this`) as holding a flow's secret value: its text is drawn
 * as dots whatever its type becomes later, so screenshots show no value, and
 * control ops that read the field back report only its length. The value
 * itself is untouched; the page holds it like anything typed into it.
 */
export const MASK_SECRET_FIELD = `function () {
  // Marked in this isolated world (the page cannot see or clear it), so every
  // later read of the field by a control op treats it as secret.
  this.__agentHubSecret = true;
  this.style.setProperty('-webkit-text-security', 'disc', 'important');
  return { ok: this.style.getPropertyValue('-webkit-text-security') === 'disc' || this.style.cssText.indexOf('text-security') >= 0 };
}`;

export const READ_FIELD = `function () {
  if (this.__agentHubSecret || (this.tagName === 'INPUT' && String(this.type).toLowerCase() === 'password')) {
    const v = typeof this.value === 'string' ? this.value : (this.innerText || '');
    return { password: true, chars: String(v).length };
  }
  const v = typeof this.value === 'string' ? this.value : (this.innerText || '');
  return { value: v.slice(0, 200), chars: v.length };
}`;

/**
 * Choose options of a select (`this`) by value or visible label, exact
 * first, then ignoring case, and fire input and change as a person's choice would.
 */
export const SELECT_OPTIONS = `function (values, exact) {
  if (this.tagName !== 'SELECT') return { ok: false, error: 'not a select element' };
  const opts = Array.from(this.options);
  const label = (o) => String(o.label || o.textContent || '').replace(/\\s+/g, ' ').trim();
  const chosen = [];
  if (!values.length && !this.multiple) return { ok: false, error: 'a single-choice select always has an option chosen; it cannot be cleared' };
  for (const want of values) {
    const w = String(want);
    const hit = exact ? opts.find((o) => o.value === w) : (opts.find((o) => o.value === w) || opts.find((o) => label(o) === w) ||
      opts.find((o) => o.value.toLowerCase() === w.toLowerCase() || label(o).toLowerCase() === w.toLowerCase()));
    if (!hit) return { ok: false, error: 'no option ' + JSON.stringify(w), options: opts.slice(0, 40).map((o) => label(o) + (o.value !== label(o) ? ' (' + o.value + ')' : '')) };
    if (hit.disabled) return { ok: false, error: 'option ' + JSON.stringify(label(hit)) + ' is disabled' };
    chosen.push(hit);
    if (!this.multiple) break;
  }
  if (this.multiple) for (const o of opts) o.selected = chosen.includes(o);
  else this.value = chosen[0].value;
  this.dispatchEvent(new Event('input', { bubbles: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true, chosen: chosen.map(label) };
}`;

/** The file input for `this`: itself, the input a label is for, or one inside it. */
export const FILE_INPUT_FOR = `function () {
  if (this.tagName === 'INPUT' && String(this.type).toLowerCase() === 'file') return this;
  if (this.tagName === 'LABEL' && this.control && String(this.control.type).toLowerCase() === 'file') return this.control;
  return this.querySelector ? this.querySelector('input[type=file]') : null;
}`;

export const FILE_INPUT_INFO = `function () {
  return { multiple: !!this.multiple, accept: this.getAttribute('accept') || '' };
}`;

/** Scroll the page or `this` to an edge; the position after. */
export const SCROLL_TO_EDGE = `function (edge) {
  const el = this === window || !this || this === document ? null : this;
  const box = el || document.scrollingElement || document.documentElement;
  if (edge === 'top') box.scrollTo ? box.scrollTo(0, 0) : (box.scrollTop = 0);
  else box.scrollTo ? box.scrollTo(box.scrollLeft, box.scrollHeight) : (box.scrollTop = box.scrollHeight);
  return { y: Math.round(box.scrollTop), max: Math.max(0, Math.round(box.scrollHeight - box.clientHeight)) };
}`;

/** The scroll position of the page or `this`. */
export const SCROLL_POSITION = `function () {
  const el = this === window || !this || this === document ? null : this;
  const box = el || document.scrollingElement || document.documentElement;
  return { x: Math.round(box.scrollLeft), y: Math.round(box.scrollTop), maxY: Math.max(0, Math.round(box.scrollHeight - box.clientHeight)) };
}`;

export const READY_STATE = `function () { return document.readyState; }`;

/** Write, remove or clear localStorage or sessionStorage of the page's origin. */
export const STORAGE_WRITE = `function (kind, action, key, value) {
  const s = kind === 'local' ? localStorage : sessionStorage;
  if (action === 'set') s.setItem(key, value);
  else if (action === 'remove') s.removeItem(key);
  else s.clear();
  return { length: s.length };
}`;

/**
 * Turn a page value (`this`) into JSON text the agent can read: cycles and
 * depth cut, Map and Set as entries, elements by tag and id, at most `max`
 * characters.
 */
export const SERIALIZE_VALUE = `function (max) {
  const seen = new WeakSet();
  const el = (n) => { let s = '<' + n.tagName.toLowerCase(); if (n.id) s += ' id="' + n.id + '"'; if (n.className && typeof n.className === 'string') s += ' class="' + n.className.slice(0, 60) + '"'; return s + '>'; };
  const walk = (v, depth) => {
    if (v === null || typeof v !== 'object') {
      if (typeof v === 'bigint') return v.toString() + 'n';
      if (typeof v === 'function') return '[function ' + (v.name || 'anonymous') + ']';
      if (typeof v === 'symbol') return v.toString();
      if (typeof v === 'number' && !isFinite(v)) return String(v);
      return v;
    }
    if (typeof Node !== 'undefined' && v instanceof Node) return v.nodeType === 1 ? el(v) : '[' + v.nodeName + ']';
    if (seen.has(v)) return '[circular]';
    if (depth > 8) return '[…]';
    seen.add(v);
    if (v instanceof Date) return v.toISOString();
    if (v instanceof RegExp) return v.toString();
    if (v instanceof Error) return v.name + ': ' + v.message;
    if (v instanceof Map) return { '[Map]': Array.from(v.entries()).slice(0, 200).map(([k, x]) => [walk(k, depth + 1), walk(x, depth + 1)]) };
    if (v instanceof Set) return { '[Set]': Array.from(v.values()).slice(0, 200).map((x) => walk(x, depth + 1)) };
    if (Array.isArray(v) || ArrayBuffer.isView(v)) return Array.from(v).slice(0, 1000).map((x) => walk(x, depth + 1));
    const out = {};
    let n = 0;
    // Own data properties only: a getter is page code that may never return.
    for (const k of Object.keys(v)) {
      if (n++ >= 500) { out['…'] = 'more keys'; break; }
      let d;
      try { d = Object.getOwnPropertyDescriptor(v, k); } catch (e) { d = undefined; }
      if (!d) { out[k] = '[unreadable]'; continue; }
      if (!('value' in d)) { out[k] = d.get ? '[getter]' : '[setter]'; continue; }
      try { out[k] = walk(d.value, depth + 1); } catch (e) { out[k] = '[unreadable]'; }
    }
    return out;
  };
  let text;
  try { text = JSON.stringify(walk(this, 0), null, 1); } catch (e) { text = String(this); }
  if (text === undefined) text = String(this);
  return { text: text.length > max ? text.slice(0, max) : text, chars: text.length };
}`;

/**
 * What a pointer event at (x, y) in the viewport hits, followed into open
 * shadow roots and into reachable frames in whatever order they nest.
 * `unreadable` names a frame whose document cannot be reached (another site,
 * sandboxed); `el` is then that frame element. A closed shadow root stops at
 * its host (see RESOLVE_FOCUS).
 */
const RESOLVE_POINT = `function resolvePoint(x, y) {
  let scope = document;
  let px = x;
  let py = y;
  let el = null;
  for (let depth = 0; depth < 50; depth++) {
    const hit = typeof scope.elementFromPoint === 'function' ? scope.elementFromPoint(px, py) : null;
    if (!hit || hit === el) return { el: el, unreadable: null };
    el = hit;
    if (el.shadowRoot) { scope = el.shadowRoot; continue; }
    const tag = el.tagName;
    if (tag !== 'IFRAME' && tag !== 'FRAME' && tag !== 'OBJECT' && tag !== 'EMBED') return { el: el, unreadable: null };
    let inner = null;
    try { inner = el.contentDocument; } catch (e) { inner = null; }
    if (!inner) return { el: el, unreadable: String(el.src || el.data || tag.toLowerCase()).slice(0, 200) };
    const r = el.getBoundingClientRect();
    px -= r.left + (el.clientLeft || 0);
    py -= r.top + (el.clientTop || 0);
    scope = inner;
    el = null;
  }
  return { el: el, unreadable: 'deeply nested frames or components' };
}`;

/** Whether a pointer event at (x, y) lands in a document the page can reach; `frame` names the one it cannot. */
export const POINT_FRAME = `function (x, y) {
  const resolvePoint = ${RESOLVE_POINT};
  const p = resolvePoint(x, y);
  return p.unreadable ? { ok: false, frame: p.unreadable } : { ok: true };
}`;

/** The element a pointer event at (x, y) hits, for asking the protocol about a closed shadow root. */
export const POINT_NODE = `function (x, y) {
  const resolvePoint = ${RESOLVE_POINT};
  return resolvePoint(x, y).el;
}`;

/** Whether an element (`this`) takes typed text, and how to name it. */
export const FIELD_INFO = `function () {
  const tag = this.tagName.toLowerCase();
  const type = tag === 'input' ? String(this.type || 'text').toLowerCase() : null;
  const editable = !!this.isContentEditable || tag === 'textarea' || (tag === 'input' && !/^(checkbox|radio|submit|button|reset|file|image|range|color|hidden)$/.test(type || ''));
  const disabled = !!(this.matches && this.matches(':disabled')) || this.getAttribute('aria-disabled') === 'true';
  let desc = tag;
  if (this.id) desc += '#' + this.id;
  else if (this.getAttribute('name')) desc += '[name=' + this.getAttribute('name') + ']';
  return { editable, disabled, readonly: !!this.readOnly, desc };
}`;

/**
 * Whether the page waits for the person: a CAPTCHA or bot check, or a
 * sign-in form (a visible password or one-time-code field). In their own
 * browser the agent hands these to the person instead of filling them in.
 */
export const SIGN_IN_GATE = `function () {
  const shown = (el) => {
    // Each element by its own window: it may sit in an embedded frame.
    const win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
    const st = win.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  // The document, every open shadow root and every frame document the page
  // can reach (sign-in forms sit in web components and same-site frames too),
  // in whatever order they nest, as the keyboard resolver follows them.
  const roots = [document];
  for (let i = 0; i < roots.length && roots.length < 500; i++) {
    for (const el of roots[i].querySelectorAll('*')) {
      if (el.shadowRoot) roots.push(el.shadowRoot);
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        let inner = null;
        try { inner = el.contentDocument; } catch (e) { inner = null; }
        if (inner) roots.push(inner);
      }
    }
  }
  const any = (sel) => roots.some((r) => Array.from(r.querySelectorAll(sel)).some(shown));
  const captcha = 'iframe[src*="recaptcha"],iframe[src*="hcaptcha.com"],iframe[src*="challenges.cloudflare.com"],iframe[src*="arkoselabs"],.g-recaptcha,.h-captcha,.cf-turnstile,#challenge-form,#cf-challenge-running';
  if (any(captcha)) return { kind: 'captcha' };
  const secret = 'input[type=password],input[autocomplete="current-password"],input[autocomplete="one-time-code"]';
  if (any(secret)) return { kind: 'sign_in' };
  return { kind: null };
}`;

/** Whether a field (`this`) takes a password or one-time code. */
export const SECRET_FIELD = `function () {
  if (this.tagName !== 'INPUT') return { secret: false };
  const type = String(this.type || '').toLowerCase();
  const ac = String(this.getAttribute('autocomplete') || '').toLowerCase();
  return { secret: type === 'password' || /(^|\\s)(current-password|new-password|one-time-code)(\\s|$)/.test(ac) };
}`;

/**
 * The one place page scripts find where keyboard input goes: the focused
 * element, followed into open shadow roots and into frames the page can
 * reach, in whatever order they nest. `unreadable` names what it could not
 * look into (a frame of another site or a sandboxed one, nesting too deep);
 * `el` is then that frame element. A closed shadow root cannot be seen from
 * a page at all: `el` is its host, and callers that must know ask the
 * DevTools protocol (DOM.describeNode with pierce) about `el`.
 */
const RESOLVE_FOCUS = `function resolveFocus() {
  let el = document.activeElement;
  for (let depth = 0; el; depth++) {
    if (depth > 50) return { el: el, unreadable: 'deeply nested frames or components' };
    const root = el.shadowRoot;
    if (root && root.activeElement) { el = root.activeElement; continue; }
    const tag = el.tagName;
    if (tag === 'IFRAME' || tag === 'FRAME' || tag === 'OBJECT' || tag === 'EMBED') {
      let inner = null;
      try { inner = el.contentDocument; } catch (e) { inner = null; }
      if (!inner) return { el: el, unreadable: String(el.src || el.data || tag.toLowerCase()).slice(0, 200) };
      el = inner.activeElement;
      continue;
    }
    break;
  }
  const none = !el || el.tagName === 'BODY' || el.tagName === 'HTML';
  return { el: none ? null : el, unreadable: null };
}`;

/**
 * Where keyboard input would land: `ok` false when it is inside a frame
 * whose document cannot be reached (another site, or a sandboxed frame),
 * which means the keys would go to a document nobody checked, with the
 * frame's address.
 */
export const FOCUS_FRAME = `function () {
  const resolveFocus = ${RESOLVE_FOCUS};
  const f = resolveFocus();
  return f.unreadable ? { ok: false, frame: f.unreadable } : { ok: true };
}`;

/**
 * The element keyboard input goes to (see RESOLVE_FOCUS). Null when focus is
 * on the page itself or somewhere the page cannot reach (FOCUS_FRAME refuses that).
 */
export const ACTIVE_ELEMENT = `function () {
  const resolveFocus = ${RESOLVE_FOCUS};
  const f = resolveFocus();
  return f.unreadable ? null : f.el;
}`;

/**
 * The element focus resolves to, even a frame the page cannot read into:
 * for asking the DevTools protocol whether it hosts a closed shadow root.
 */
export const FOCUSED_NODE = `function () {
  const resolveFocus = ${RESOLVE_FOCUS};
  return resolveFocus().el;
}`;

/**
 * Whether the element keyboard input goes to now is a password or one-time
 * code field. `secret: null` when the real input cannot be seen (a frame of
 * another site, nesting too deep), which the caller treats as secret. A
 * closed shadow root answers false here; the caller checks FOCUSED_NODE
 * over the protocol for one.
 */
export const FOCUSED_SECRET = `function () {
  const resolveFocus = ${RESOLVE_FOCUS};
  const f = resolveFocus();
  if (f.unreadable) return { secret: null };
  const el = f.el;
  if (!el || el.tagName !== 'INPUT') return { secret: false };
  const type = String(el.type || '').toLowerCase();
  const ac = String(el.getAttribute('autocomplete') || '').toLowerCase();
  return { secret: type === 'password' || /(^|\\s)(current-password|new-password|one-time-code)(\\s|$)/.test(ac) };
}`;

/**
 * Whether the person may be typing somewhere the input watch cannot hear:
 * the page has focus (its tab is in front, its window focused) and that
 * focus is inside a frame the page cannot reach, whose events never reach
 * this document. `focused` says whether the page has focus at all, so the
 * caller knows to ask the protocol about a closed shadow root too.
 */
export const FOREIGN_FRAME_FOCUS = `function () {
  if (!document.hasFocus()) return { busy: false, focused: false };
  const resolveFocus = ${RESOLVE_FOCUS};
  const f = resolveFocus();
  return { busy: !!f.unreadable, frame: f.unreadable, focused: true };
}`;

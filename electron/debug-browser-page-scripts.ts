/**
 * Functions the control ops run inside a debug browser page, as source text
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
 * Where keyboard input would land: follows focus into iframes the page can
 * reach (same origin, so the site the op was checked for). A focused frame
 * whose document cannot be reached (another site, or a sandboxed frame)
 * means the keys would go to a document nobody checked: `ok` false, with
 * the frame's address.
 */
export const FOCUS_FRAME = `function () {
  let doc = document;
  for (let depth = 0; depth < 20; depth++) {
    const el = doc.activeElement;
    if (!el) return { ok: true };
    const tag = el.tagName;
    if (tag !== 'IFRAME' && tag !== 'FRAME' && tag !== 'OBJECT' && tag !== 'EMBED') return { ok: true };
    let inner = null;
    try { inner = el.contentDocument; } catch (e) { inner = null; }
    if (!inner) return { ok: false, frame: String(el.src || el.data || tag.toLowerCase()).slice(0, 200) };
    doc = inner;
  }
  return { ok: false, frame: 'deeply nested frames' };
}`;

/**
 * Where a pointer event at (x, y) in the viewport would land: follows the hit
 * element into reachable iframes; `ok` false when it is a frame whose
 * document cannot be reached (another site or sandboxed).
 */
export const POINT_FRAME = `function (x, y) {
  let doc = document;
  let px = x;
  let py = y;
  for (let depth = 0; depth < 20; depth++) {
    const el = typeof doc.elementFromPoint === 'function' ? doc.elementFromPoint(px, py) : null;
    if (!el) return { ok: true };
    const tag = el.tagName;
    if (tag !== 'IFRAME' && tag !== 'FRAME' && tag !== 'OBJECT' && tag !== 'EMBED') return { ok: true };
    let inner = null;
    try { inner = el.contentDocument; } catch (e) { inner = null; }
    if (!inner) return { ok: false, frame: String(el.src || el.data || tag.toLowerCase()).slice(0, 200) };
    const r = el.getBoundingClientRect();
    px -= r.left + (el.clientLeft || 0);
    py -= r.top + (el.clientTop || 0);
    doc = inner;
  }
  return { ok: false, frame: 'deeply nested frames' };
}`;

/**
 * The element keyboard input goes to: the focused element, followed into
 * frames the page can reach. Null when focus is on the page itself or in a
 * frame of another site (FOCUS_FRAME refuses that one).
 */
export const ACTIVE_ELEMENT = `function () {
  let doc = document;
  for (let depth = 0; depth < 20; depth++) {
    const el = doc.activeElement;
    if (!el || el === doc.body || el === doc.documentElement) return null;
    const tag = el.tagName;
    if (tag !== 'IFRAME' && tag !== 'FRAME') return el;
    let inner = null;
    try { inner = el.contentDocument; } catch (e) { inner = null; }
    if (!inner) return null;
    doc = inner;
  }
  return null;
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

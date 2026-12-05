/**
 * The in-page half of flow recording (devtoolsFlows.ts), as source text the
 * desktop app injects into an isolated world of the debug browser page.
 * Kept in shared/ so tests can run it in a real browser as well as a DOM.
 */
import { FLOW_ROLE_XPATH, FLOW_XPATH_TEMPLATES, GENERATED_TOKEN_SOURCE } from './devtoolsFlows.js';

export const FLOW_RECORDER_BINDING = '__agentHubFlowEvent';

/**
 * The in-page recorder. Plain JavaScript, run in the isolated world of the
 * top frame only (child frames are not recorded: control ops act on the main
 * document). Secret fields are decided here, so their values never reach the
 * binding.
 */
export const FLOW_RECORDER_SCRIPT = `(function () {
  if (window !== window.top) return;
  if (globalThis.__agentHubFlowRecorder) return;
  globalThis.__agentHubFlowRecorder = true;
  const BINDING = ${JSON.stringify(FLOW_RECORDER_BINDING)};
  const GENERATED = new RegExp(${JSON.stringify(GENERATED_TOKEN_SOURCE)}, 'i');
  const SECRET_NAME = /(passw|passwd|pwd|secret|token|otp|one.?time|cvv|cvc|card.?num|cc.?num|api.?key|apikey|ssn|^pin$|^code$|auth|session|signature)/i;
  const SECRET_AUTOCOMPLETE = /(^|\\s)(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year)(\\s|$)/i;
  const TEST_ATTRS = ['data-testid', 'data-test-id', 'data-test', 'data-cy', 'data-qa'];
  const TEXT_TYPES = /^(text|email|password|search|tel|url|number|date|datetime-local|month|week|time|)$/i;
  const secretFields = new WeakSet();
  let flushTypeChanges = () => {};
  const send = (ev) => { try { globalThis[BINDING](JSON.stringify(ev)); } catch (e) {} };
  const norm = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();
  const esc = (v) => (window.CSS && CSS.escape ? CSS.escape(v) : String(v).replace(/["\\\\]/g, '\\\\$&'));
  const count = (sel) => { try { return document.querySelectorAll(sel).length; } catch (e) { return 99; } };
  const isText = (el) => (el.tagName === 'INPUT' && TEXT_TYPES.test(el.type || '')) || el.tagName === 'TEXTAREA' || el.isContentEditable;
  const isSecret = (el) => {
    if (!el || !el.getAttribute) return false;
    if (secretFields.has(el)) return true;
    const ac = el.getAttribute('autocomplete') || '';
    const s = (el.tagName === 'INPUT' && String(el.type).toLowerCase() === 'password') || SECRET_AUTOCOMPLETE.test(ac) || SECRET_NAME.test(el.getAttribute('name') || '') || SECRET_NAME.test(el.id || '');
    if (s) secretFields.add(el);
    return s;
  };
  const roleOf = (el) => {
    const r = el.getAttribute('role');
    if (r) return r.split(/\\s+/)[0].toLowerCase();
    const t = el.tagName;
    const type = String(el.type || '').toLowerCase();
    if (t === 'A' && el.hasAttribute('href')) return 'link';
    if (t === 'BUTTON' || t === 'SUMMARY') return 'button';
    if (t === 'INPUT') {
      if (/^(submit|button|reset|image)$/.test(type)) return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'search') return 'searchbox';
      if (type === 'number') return 'spinbutton';
      if (type === 'range') return 'slider';
      if (TEXT_TYPES.test(type)) return 'textbox';
      return undefined;
    }
    if (t === 'TEXTAREA') return 'textbox';
    if (t === 'SELECT') return el.multiple ? 'listbox' : 'combobox';
    if (t === 'OPTION') return 'option';
    if (/^H[1-6]$/.test(t)) return 'heading';
    return undefined;
  };
  const labelOf = (el) => {
    const aria = el.getAttribute('aria-label');
    if (aria) return norm(aria);
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const t = by.split(/\\s+/).map((id) => { const l = document.getElementById(id); return l ? l.textContent : ''; }).join(' ');
      if (norm(t)) return norm(t);
    }
    if (el.labels && el.labels.length) {
      const l = el.labels[0];
      const clone = l.cloneNode(true);
      for (const c of clone.querySelectorAll('input,select,textarea')) c.remove();
      if (norm(clone.textContent)) return norm(clone.textContent);
    }
    return undefined;
  };
  const nameOf = (el) => {
    const l = labelOf(el);
    if (l) return l;
    if (el.tagName === 'INPUT' && /^(submit|button|reset)$/i.test(el.type || '')) return norm(el.value);
    if (!isText(el) && el.tagName !== 'SELECT') {
      const t = norm(el.innerText != null ? el.innerText : el.textContent);
      if (t) return t;
    }
    const alt = el.querySelector && el.querySelector('img[alt]');
    return norm(el.getAttribute('title') || (alt && alt.getAttribute('alt')) || '') || undefined;
  };
  // Uniqueness is judged with the exact XPaths replay resolves (devtoolsFlows.ts),
  // so a selector counted as unique here is the element replay finds.
  const XPATHS = ${JSON.stringify(FLOW_XPATH_TEMPLATES)};
  const ROLE_XPATH = ${JSON.stringify(FLOW_ROLE_XPATH)};
  const xlit = (v) => {
    if (v.indexOf('"') < 0) return '"' + v + '"';
    if (v.indexOf("'") < 0) return "'" + v + "'";
    return 'concat(' + v.split('"').map((p) => '"' + p + '"').join(", '\\"', ") + ')';
  };
  const xpathFor = (kind, value, role) => {
    const roleTest = ROLE_XPATH[role] || '@role=' + xlit(role || '');
    return XPATHS[kind].split('$ROLE').join(roleTest).split('$V').join(xlit(norm(value)));
  };
  // Matches of a selector, or 0 when none of them is the element (or inside it,
  // or holding it): replay would act on something else.
  const xcount = (kind, el, value, role) => {
    let r;
    try { r = document.evaluate(xpathFor(kind, value, role), document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null); } catch (e) { return 0; }
    let hit = false;
    for (let i = 0; i < r.snapshotLength; i++) { const n = r.snapshotItem(i); if (n === el || el.contains(n) || n.contains(el)) { hit = true; break; } }
    return hit ? r.snapshotLength : 0;
  };
  const stableClasses = (el) => Array.from(el.classList || []).filter((c) => !GENERATED.test(c) && /^[A-Za-z_][\\w-]*$/.test(c)).slice(0, 2);
  const cssPath = (el) => {
    const parts = [];
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 5; depth++) {
      if (cur.id && !GENERATED.test(cur.id) && /^[A-Za-z_][\\w-]*$/.test(cur.id)) { parts.unshift('#' + cur.id); break; }
      let seg = cur.tagName.toLowerCase();
      const cls = stableClasses(cur);
      if (cls.length) seg += '.' + cls.join('.');
      const parent = cur.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (same.length > 1) seg += ':nth-of-type(' + (same.indexOf(cur) + 1) + ')';
      }
      parts.unshift(seg);
      const sel = parts.join(' > ');
      if (count(sel) === 1) return sel;
      if (cur.tagName === 'BODY') break;
      cur = parent;
    }
    return parts.join(' > ');
  };
  const describe = (el, withControl) => {
    const info = { tag: el.tagName.toLowerCase() };
    const type = el.getAttribute('type');
    if (type) info.type = type.toLowerCase();
    const role = roleOf(el);
    if (role) info.role = role;
    const name = nameOf(el);
    if (name && name.length <= 200) { info.name = name; if (role) info.roleCount = xcount('role', el, name, role); }
    const label = labelOf(el);
    if (label && label.length <= 200) { info.label = label; info.labelCount = xcount('label', el, label); }
    const ph = el.getAttribute('placeholder');
    if (ph) { info.placeholder = norm(ph); info.placeholderCount = count('[placeholder="' + esc(ph) + '"]'); }
    if (el.id) { info.id = el.id; info.idCount = count('[id="' + esc(el.id) + '"]'); }
    const nm = el.getAttribute('name');
    if (nm) { info.nameAttr = nm; info.nameCount = count(info.tag + '[name="' + esc(nm) + '"]'); }
    const ids = [];
    for (const a of TEST_ATTRS) { const v = el.getAttribute(a); if (v) ids.push({ attr: a, value: v, count: count('[' + a + '="' + esc(v) + '"]') }); }
    if (ids.length) info.testIds = ids;
    if (!isText(el) && el.tagName !== 'SELECT') {
      const text = norm(el.innerText != null ? el.innerText : el.textContent);
      if (text && text.length <= 80) { info.text = text; info.textCount = xcount('text', el, text); }
    }
    info.cssPath = cssPath(el);
    const ac = el.getAttribute('autocomplete');
    if (ac) info.autocomplete = ac;
    if (isText(el)) info.editable = true;
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') { if (isSecret(el)) info.secret = true; }
    if (el.tagName === 'INPUT' && /^(checkbox|radio)$/i.test(el.type || '')) info.checked = !!el.checked;
    if (withControl && el.tagName === 'LABEL' && el.control) info.control = describe(el.control, false);
    return info;
  };
  const ACTIONABLE = 'a[href],button,input,select,textarea,label,summary,option,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[role=treeitem],[onclick],[contenteditable=""],[contenteditable=true]';
  const actionable = (t) => {
    const el = t && t.nodeType === 1 ? t : t && t.parentElement;
    if (!el) return null;
    return (el.closest && el.closest(ACTIONABLE)) || el;
  };
  addEventListener('click', (e) => {
    if (!e.isTrusted) return;
    const el = actionable(e.target);
    // detail 0: a click no pointer made (Enter or Space on a control, or a
    // form's implicit submission when Enter is pressed in a field).
    if (el) send({ type: 'click', el: describe(el, true), keyboard: e.detail === 0 });
  }, true);
  addEventListener('input', (e) => {
    if (!e.isTrusted) return;
    const el = e.target;
    if (!el || el.nodeType !== 1 || !isText(el)) return;
    flushTypeChanges();
    const secret = isSecret(el);
    send({ type: 'input', el: describe(el, false), value: secret ? null : (el.isContentEditable ? el.innerText : el.value) });
  }, true);
  addEventListener('change', (e) => {
    if (!e.isTrusted) return;
    const el = e.target;
    if (!el || el.nodeType !== 1) return;
    if (el.tagName === 'SELECT') {
      // The option's value is what identifies it (two options can share a label); the label is for people.
      const picked = Array.from(el.selectedOptions || []);
      send({ type: 'select', el: describe(el, false), values: picked.map((o) => o.value), labels: picked.map((o) => norm(o.label || o.text)) });
    } else if (el.tagName === 'INPUT' && /^(checkbox|radio)$/i.test(el.type || '')) {
      send({ type: 'check', el: describe(el, false), checked: !!el.checked });
    } else if (el.tagName === 'INPUT' && String(el.type).toLowerCase() === 'file') {
      send({ type: 'file', el: describe(el, false), files: Array.from(el.files || []).map((f) => f.name).slice(0, 20) });
    }
  }, true);
  addEventListener('keydown', (e) => {
    if (!e.isTrusted || (e.key !== 'Enter' && e.key !== 'Escape')) return;
    if (e.isComposing) return;
    const el = document.activeElement;
    const field = el && el !== document.body && el.nodeType === 1 ? el : null;
    if (field && field.tagName === 'TEXTAREA' && e.key === 'Enter') return;
    send({ type: 'key', key: e.key, el: field ? describe(field, false) : null });
  }, true);
  // Secrecy belongs to the field, not to its type at one moment: a field that
  // was ever a password field stays secret when a Show button makes it text.
  const isPasswordInput = (el) => el && el.tagName === 'INPUT' && String(el.getAttribute('type') || '').toLowerCase() === 'password';
  const markPasswords = (root) => {
    if (!root || root.nodeType !== 1) return;
    if (isPasswordInput(root)) secretFields.add(root);
    if (root.querySelectorAll) for (const el of root.querySelectorAll('input')) if (isPasswordInput(el)) secretFields.add(el);
  };
  markPasswords(document.documentElement);
  const onMutations = (list) => {
    for (const m of list) {
      if (m.type === 'childList') {
        for (const n of m.addedNodes) markPasswords(n);
        continue;
      }
      const el = m.target;
      if (!el || el.tagName !== 'INPUT') continue;
      const was = String(m.oldValue || '').toLowerCase() === 'password';
      if ((was || isPasswordInput(el)) && !secretFields.has(el)) {
        secretFields.add(el);
        // Typed into before it turned secret: the recorder drops what it kept.
        send({ type: 'secret', el: describe(el, false) });
      }
    }
  };
  const observer = new MutationObserver(onMutations);
  observer.observe(document.documentElement || document, {
    attributes: true,
    attributeFilter: ['type'],
    attributeOldValue: true,
    childList: true,
    subtree: true,
  });
  // Type changes the observer has not delivered yet are applied before any input is judged.
  flushTypeChanges = () => onMutations(observer.takeRecords());
})();`;

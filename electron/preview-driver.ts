/**
 * The preview browser for desktop-run sessions: a hidden Electron window
 * per session, pinned to the app's `http://localhost:<port>` origin.
 *
 * The agent's `preview` tool runs in the bundled local server, which sends
 * each drive op here over the fork IPC channel (see
 * server/desktop-runner/local-host.ts). Ops mirror the cloud preview tool:
 * navigate by route, click, type, press, select, scroll, wait, read_page, extract,
 * screenshot, close.
 *
 * Pinning: only loopback http origins are accepted. Main-frame requests to any
 * other origin are cancelled before they leave (webRequest), in-page
 * navigations and redirects off the origin are prevented, and popups are
 * denied. The server re-checks the URL each op returns as a backstop.
 */

import { parseKeyChord, shiftedKey } from '../shared/utils/devtoolsControl.js';
import { toElectronInputEvents } from './preview-screencast.js';

export interface DriverRequest {
  sessionId: string;
  /** The Hub whose session this is; the window belongs to it. */
  hubUrl?: string | null;
  origin: string;
  op: string;
  args: Record<string, unknown>;
}

export interface DriverResult {
  ok: boolean;
  op: string;
  data?: unknown;
  error?: string;
  imageBase64?: string;
  url?: string | null;
}

interface NavEvent {
  preventDefault(): void;
  url?: string;
}

/** The slice of Electron's WebContents the driver uses. */
export interface DriverWebContents {
  loadURL(url: string): Promise<void>;
  getURL(): string;
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
  sendInputEvent(event: object): void;
  capturePage(): Promise<{
    toJPEG(quality: number): Buffer;
    isEmpty(): boolean;
    getSize(): { width: number; height: number };
  }>;
  on(event: 'will-navigate' | 'will-redirect', fn: (e: NavEvent, url?: string) => void): unknown;
  setWindowOpenHandler(fn: (details: { url: string }) => { action: 'deny' }): void;
  session: {
    webRequest: {
      onBeforeRequest(
        filter: { urls: string[] },
        fn: (
          details: { url: string; resourceType: string },
          callback: (response: { cancel: boolean }) => void,
        ) => void,
      ): void;
    };
  };
}

export interface DriverWindow {
  webContents: DriverWebContents;
  isDestroyed(): boolean;
  destroy(): void;
}

export interface PreviewDriverDeps {
  /** A hidden, sandboxed window in its own in-memory partition. */
  createWindow(sessionId: string): DriverWindow;
  opTimeoutMs?: number;
  /** A session's window opened or closed, or an agent op started or ended in it. */
  onChange?: (sessionId: string) => void;
}

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TEXT_MAX = 20_000;

/** Whether `origin` is a plain-http loopback origin the driver may pin to. */
export function isLoopbackPreviewOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    if (u.protocol !== 'http:' || u.origin !== origin) return false;
    return u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
  } catch {
    return false;
  }
}

export function sameOrigin(url: string | undefined | null, origin: string): boolean {
  if (!url) return false;
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

/** Find an element by CSS selector, else by visible text, label, placeholder or aria-label. */
const FIND = `
const __ahFind = (target) => {
  const t = String(target || '').trim();
  if (!t) return null;
  try { const el = document.querySelector(t); if (el) return el; } catch (_) {}
  const want = t.toLowerCase();
  const text = (el) => (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.title || '').trim().toLowerCase();
  const sel = 'button, a, [role=button], input, textarea, select, label, [contenteditable=true], summary, [tabindex]';
  const all = Array.from(document.querySelectorAll(sel)).filter((el) => el.offsetParent !== null || el === document.activeElement);
  let hit = all.find((el) => text(el) === want) || all.find((el) => text(el).includes(want));
  if (hit && hit.tagName === 'LABEL') {
    const forId = hit.getAttribute('for');
    hit = (forId && document.getElementById(forId)) || hit.querySelector('input, textarea, select') || hit;
  }
  return hit || null;
};
const __ahDescribe = (el) => ({ tag: el.tagName.toLowerCase(), text: (el.innerText || el.value || '').trim().slice(0, 120) });
`;

function script(body: string, args: Record<string, unknown>): string {
  return `(async () => { const args = ${JSON.stringify(args)}; ${FIND} ${body} })()`;
}

const CLICK = `
const el = __ahFind(args.target);
if (!el) return { ok: false, error: 'No element matches ' + JSON.stringify(args.target) };
el.scrollIntoView({ block: 'center' });
el.click();
return { ok: true, data: __ahDescribe(el) };
`;

/**
 * A right or middle click as page events: `el.click()` only makes a left one.
 * A context menu often sits on a plain container (a card, a row), so text that
 * matches no control falls back to the innermost element showing it.
 */
const ALT_CLICK = `
const want = String(args.target || '').trim().toLowerCase();
const shown = (el) => el.getClientRects().length > 0 && (el.innerText || '').trim().toLowerCase();
const byText = () => {
  if (!want) return null;
  const all = Array.from(document.body.querySelectorAll('*')).filter((el) => (shown(el) || '').includes(want));
  return all.find((el) => !all.some((o) => o !== el && el.contains(o))) || null;
};
const el = __ahFind(args.target) || byText();
if (!el) return { ok: false, error: 'No element matches ' + JSON.stringify(args.target) };
el.scrollIntoView({ block: 'center' });
const box = el.getBoundingClientRect();
const right = args.button === 'right';
const at = { bubbles: true, cancelable: true, composed: true, view: window, button: right ? 2 : 1, clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 };
const held = { ...at, buttons: right ? 2 : 4 };
const pointer = { pointerId: 1, pointerType: 'mouse', isPrimary: true };
el.dispatchEvent(new PointerEvent('pointerdown', { ...held, ...pointer }));
el.dispatchEvent(new MouseEvent('mousedown', { ...held, detail: 1 }));
if (right) el.dispatchEvent(new PointerEvent('contextmenu', { ...held, ...pointer }));
el.dispatchEvent(new PointerEvent('pointerup', { ...at, ...pointer }));
el.dispatchEvent(new MouseEvent('mouseup', { ...at, detail: 1 }));
el.dispatchEvent(new PointerEvent('auxclick', { ...at, ...pointer, detail: 1 }));
return { ok: true, data: { ...__ahDescribe(el), button: args.button } };
`;

const FOCUS = `
const el = __ahFind(args.target);
if (!el) return { ok: false, error: 'No element matches ' + JSON.stringify(args.target) };
el.scrollIntoView({ block: 'center' });
el.focus();
return { ok: true, data: __ahDescribe(el) };
`;

/** Electron input events for one key or chord; a string is what is wrong with it. */
export function keyPressEvents(key: string): Array<Record<string, unknown>> | string {
  const chord = parseKeyChord(key);
  if (typeof chord === 'string') return chord;
  const mods = chord.modifiers;
  const def = mods.includes('Shift') ? shiftedKey(chord.key) : chord.key;
  const events = toElectronInputEvents({
    kind: 'key',
    type: 'press',
    key: def.key,
    modifiers: {
      alt: mods.includes('Alt'),
      ctrl: mods.includes('Control'),
      meta: mods.includes('Meta'),
      shift: mods.includes('Shift'),
    },
  });
  if (!events) return `Key ${JSON.stringify(key)} is not supported in this preview`;
  // Enter submits a form or breaks a line on its character event, not on keydown.
  if (def.key === 'Enter') events.splice(1, 0, { ...events[0], type: 'char' });
  return events;
}

const TYPE = `
const el = __ahFind(args.target);
if (!el) return { ok: false, error: 'No element matches ' + JSON.stringify(args.target) };
el.focus();
const text = String(args.text ?? '');
if (el.isContentEditable) {
  document.execCommand('selectAll', false);
  document.execCommand('insertText', false, text);
} else if ('value' in el) {
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) setter.call(el, text); else el.value = text;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
} else {
  return { ok: false, error: 'The element does not accept text' };
}
return { ok: true, data: __ahDescribe(el) };
`;

const SELECT = `
const el = __ahFind(args.target);
if (!el || el.tagName !== 'SELECT') return { ok: false, error: 'No dropdown matches ' + JSON.stringify(args.target) };
const want = String(args.text ?? '').trim().toLowerCase();
const opt = Array.from(el.options).find((o) => o.value.toLowerCase() === want || o.text.trim().toLowerCase() === want);
if (!opt) return { ok: false, error: 'No option ' + JSON.stringify(args.text) + '; options: ' + Array.from(el.options).map((o) => o.text.trim()).join(', ') };
el.value = opt.value;
el.dispatchEvent(new Event('input', { bubbles: true }));
el.dispatchEvent(new Event('change', { bubbles: true }));
return { ok: true, data: { selected: opt.value, label: opt.text.trim() } };
`;

const SCROLL = `
const d = String(args.direction || 'down').toLowerCase();
if (d === 'top') window.scrollTo(0, 0);
else if (d === 'bottom') window.scrollTo(0, document.body.scrollHeight);
else if (d === 'up') window.scrollBy(0, -window.innerHeight * 0.8);
else if (d === 'down') window.scrollBy(0, window.innerHeight * 0.8);
else return { ok: false, error: 'direction must be up, down, top or bottom' };
return { ok: true, data: { scrollY: window.scrollY } };
`;

const WAIT = `
const c = String(args.condition || 'load').trim();
const deadline = Date.now() + Number(args.timeoutMs || 15000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const selector = c.startsWith('selector:') ? c.slice(9).trim() : (['load', 'domcontentloaded', 'networkidle'].includes(c) ? null : c);
while (Date.now() < deadline) {
  if (selector) { if (__ahFind(selector)) return { ok: true, data: { condition: c } }; }
  else if (c === 'domcontentloaded' ? document.readyState !== 'loading' : document.readyState === 'complete') {
    if (c === 'networkidle') await sleep(500);
    return { ok: true, data: { condition: c } };
  }
  await sleep(100);
}
return { ok: false, error: 'Timed out waiting for ' + c };
`;

const READ_PAGE = `
const max = ${TEXT_MAX};
const text = (document.body?.innerText || '').slice(0, max);
const cssPath = (el) => {
  if (el.id) return '#' + CSS.escape(el.id);
  if (el.name) return el.tagName.toLowerCase() + '[name="' + el.name + '"]';
  const parts = [];
  for (let n = el; n && n.nodeType === 1 && parts.length < 5; n = n.parentElement) {
    const i = Array.from(n.parentElement?.children || []).filter((c) => c.tagName === n.tagName).indexOf(n);
    parts.unshift(n.tagName.toLowerCase() + (i > 0 ? ':nth-of-type(' + (i + 1) + ')' : ''));
  }
  return parts.join(' > ');
};
const labelOf = (el) => (el.labels?.[0]?.innerText || el.getAttribute('aria-label') || el.placeholder || el.name || '').trim();
const fields = Array.from(document.querySelectorAll('input, textarea, select'))
  .filter((el) => el.type !== 'hidden' && el.offsetParent !== null)
  .slice(0, 100)
  .map((el) => ({
    selector: cssPath(el),
    tag: el.tagName.toLowerCase(),
    type: el.type || null,
    label: labelOf(el),
    value: el.type === 'password' ? '' : String(el.value ?? '').slice(0, 200),
    ...(el.tagName === 'SELECT' ? { options: Array.from(el.options).slice(0, 50).map((o) => o.text.trim()) } : {}),
  }));
return { ok: true, data: { title: document.title, text, truncated: (document.body?.innerText || '').length > max, fields } };
`;

const EXTRACT = `
const max = ${TEXT_MAX};
const full = document.body?.innerText || '';
return { ok: true, data: { title: document.title, instruction: args.instruction ?? null, text: full.slice(0, max), truncated: full.length > max } };
`;

const SCRIPTS: Record<string, string> = {
  click: CLICK,
  type: TYPE,
  select: SELECT,
  scroll: SCROLL,
  wait: WAIT,
  read_page: READ_PAGE,
  extract: EXTRACT,
};

interface Pinned {
  win: DriverWindow;
  origin: string;
  /** The Hub whose agent opened the window; only it may watch or drive it from a pane. */
  hubUrl: string | null;
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

export function createPreviewDriver(deps: PreviewDriverDeps) {
  const opTimeoutMs = deps.opTimeoutMs ?? 30_000;
  const windows = new Map<string, Pinned>();
  // Agent ops in flight per session: human input from the pane waits them out.
  const inFlight = new Map<string, number>();
  const changed = (sessionId: string) => {
    try {
      deps.onChange?.(sessionId);
    } catch {
      /* a listener must not fail the op */
    }
  };
  const enter = (sessionId: string) => {
    inFlight.set(sessionId, (inFlight.get(sessionId) ?? 0) + 1);
    changed(sessionId);
  };
  const leave = (sessionId: string) => {
    const n = (inFlight.get(sessionId) ?? 1) - 1;
    if (n > 0) inFlight.set(sessionId, n);
    else inFlight.delete(sessionId);
    changed(sessionId);
  };

  function dropWindow(sessionId: string, pinned: Pinned) {
    if (windows.get(sessionId) !== pinned) return;
    windows.delete(sessionId);
    if (!pinned.win.isDestroyed()) pinned.win.destroy();
    changed(sessionId);
  }

  function windowFor(sessionId: string, origin: string, hubUrl: string | null): Pinned {
    const existing = windows.get(sessionId);
    if (existing && !existing.win.isDestroyed()) {
      if (existing.hubUrl === hubUrl) {
        existing.origin = origin;
        return existing;
      }
      // Another Hub's session with this id: never hand it the old page.
      dropWindow(sessionId, existing);
    }
    const win = deps.createWindow(sessionId);
    const pinned: Pinned = { win, origin, hubUrl };
    const wc = win.webContents;
    // Request-time pin: a main-frame request off the origin never leaves.
    wc.session.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
      const offOrigin =
        details.resourceType === 'mainFrame' && !sameOrigin(details.url, pinned.origin);
      callback({ cancel: offOrigin });
    });
    const guard = (e: NavEvent, url?: string) => {
      if (!sameOrigin(url ?? e.url, pinned.origin)) e.preventDefault();
    };
    wc.on('will-navigate', guard);
    wc.on('will-redirect', guard);
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    windows.set(sessionId, pinned);
    changed(sessionId);
    return pinned;
  }

  async function runOp(pinned: Pinned, req: DriverRequest): Promise<DriverResult> {
    const wc = pinned.win.webContents;
    const url = () => {
      try {
        return wc.getURL() || null;
      } catch {
        return null;
      }
    };
    const { op, origin, args } = req;
    if (op === 'navigate') {
      const route = typeof args.route === 'string' ? args.route : '/';
      if (!route.startsWith('/') || route.startsWith('//')) {
        return { ok: false, op, error: 'route must be a path starting with /', url: url() };
      }
      await wc.loadURL(origin + route);
      return { ok: true, op, data: { url: url() }, url: url() };
    }
    // Fresh windows sit on about:blank; open the app first.
    if (!sameOrigin(url(), origin)) await wc.loadURL(`${origin}/`);
    if (op === 'screenshot') {
      const image = await wc.capturePage();
      if (image.isEmpty())
        return { ok: false, op, error: 'The page has not painted yet.', url: url() };
      const { width, height } = image.getSize();
      return {
        ok: true,
        op,
        data: { mime: 'image/jpeg', width, height },
        imageBase64: image.toJPEG(80).toString('base64'),
        url: url(),
      };
    }
    if (op === 'press') {
      const events = keyPressEvents(typeof args.key === 'string' ? args.key : '');
      if (typeof events === 'string') return { ok: false, op, error: events, url: url() };
      if (typeof args.target === 'string' && args.target.trim()) {
        const focused = (await wc.executeJavaScript(script(FOCUS, args), true)) as {
          ok?: boolean;
          error?: string;
        } | null;
        if (focused?.ok !== true) {
          return { ok: false, op, error: focused?.error || 'press failed', url: url() };
        }
      }
      for (const ev of events) wc.sendInputEvent(ev);
      await new Promise((res) => setTimeout(res, 300));
      return { ok: true, op, data: { key: args.key }, url: url() };
    }
    const button = args.button ?? 'left';
    if (op === 'click' && button !== 'left' && button !== 'right' && button !== 'middle') {
      return { ok: false, op, error: 'button must be left, right or middle', url: url() };
    }
    const body = op === 'click' && button !== 'left' ? ALT_CLICK : SCRIPTS[op];
    if (!body) return { ok: false, op, error: `Unsupported op "${op}"`, url: url() };
    const scriptArgs =
      op === 'wait' ? { ...args, timeoutMs: Math.max(1000, opTimeoutMs - 2000) } : args;
    const r = (await wc.executeJavaScript(script(body, scriptArgs), true)) as {
      ok?: boolean;
      data?: unknown;
      error?: string;
    } | null;
    // A click may start a navigation; give it a moment so the URL is current.
    if (op === 'click' || op === 'type') await new Promise((res) => setTimeout(res, 300));
    return {
      ok: r?.ok === true,
      op,
      ...(r?.data !== undefined ? { data: r.data } : {}),
      ...(r?.ok === true ? {} : { error: r?.error || `${op} failed` }),
      url: url(),
    };
  }

  return {
    async run(req: DriverRequest): Promise<DriverResult> {
      const op = typeof req.op === 'string' ? req.op : '';
      if (!SESSION_ID_RE.test(req.sessionId ?? '')) {
        return { ok: false, op, error: 'Invalid session id.' };
      }
      if (!isLoopbackPreviewOrigin(req.origin)) {
        return { ok: false, op, error: 'The preview browser only opens http://localhost origins.' };
      }
      if (op === 'close') {
        const existing = windows.get(req.sessionId);
        windows.delete(req.sessionId);
        if (existing && !existing.win.isDestroyed()) existing.win.destroy();
        if (existing) changed(req.sessionId);
        return { ok: true, op, data: { closed: !!existing }, url: null };
      }
      enter(req.sessionId);
      // The busy count ends when the op really stops: when it settles, or when
      // a timeout tears its window down. Never while its script or load runs on.
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        leave(req.sessionId);
      };
      let pinned: Pinned;
      try {
        pinned = windowFor(req.sessionId, req.origin, req.hubUrl ?? null);
      } catch (err) {
        release();
        return { ok: false, op, error: (err as Error)?.message || `${op} failed`, url: null };
      }
      const current = () => {
        try {
          return pinned.win.isDestroyed() ? null : pinned.win.webContents.getURL() || null;
        } catch {
          return null;
        }
      };
      const work = runOp(pinned, { ...req, args: req.args ?? {} });
      void work.then(release, release);
      try {
        return await withTimeout(work, opTimeoutMs, op);
      } catch (err) {
        const timedOut = !released;
        const url = current();
        if (timedOut) {
          // The op is still running in the page; close the window so it stops.
          dropWindow(req.sessionId, pinned);
          release();
        }
        return { ok: false, op, error: (err as Error)?.message || `${op} failed`, url };
      }
    },
    closeAll() {
      const ids = [...windows.keys()];
      for (const { win } of windows.values()) if (!win.isDestroyed()) win.destroy();
      windows.clear();
      for (const id of ids) changed(id);
    },
    /** The session's live window and the origin it is pinned to. */
    windowOf(
      sessionId: string,
    ): { win: DriverWindow; origin: string; hubUrl: string | null } | null {
      const pinned = windows.get(sessionId);
      if (!pinned || pinned.win.isDestroyed()) return null;
      return { win: pinned.win, origin: pinned.origin, hubUrl: pinned.hubUrl };
    },
    /** True while an agent op runs in the session's window. */
    isBusy(sessionId: string): boolean {
      return (inFlight.get(sessionId) ?? 0) > 0;
    },
    /** True for a hidden window this driver created. */
    owns(win: unknown): boolean {
      for (const pinned of windows.values()) if (pinned.win === win) return true;
      return false;
    },
  };
}

/**
 * Call when a window closes. Hidden preview windows count as windows to
 * Electron, so once only they remain, close them: the app's last-window
 * lifecycle (`window-all-closed`, quit on Windows/Linux) then runs as if
 * they never existed.
 */
export function closePreviewWindowsWhenUiGone(
  remaining: readonly unknown[],
  driver: Pick<PreviewDriver, 'owns' | 'closeAll'>,
): boolean {
  if (remaining.length === 0 || !remaining.every((w) => driver.owns(w))) return false;
  driver.closeAll();
  return true;
}

export type PreviewDriver = ReturnType<typeof createPreviewDriver>;

/**
 * Handle one message from the local server. Returns false when it is not a
 * preview op. The result goes back with the same id.
 */
export function handlePreviewOpMessage(
  raw: unknown,
  driver: Pick<PreviewDriver, 'run'>,
  reply: (msg: { type: string; id: string; result: DriverResult }) => void,
  channels: { op: string; result: string },
): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const msg = raw as Record<string, unknown>;
  if (msg.type !== channels.op) return false;
  if (typeof msg.id !== 'string') return true;
  const id = msg.id;
  const req: DriverRequest = {
    sessionId: typeof msg.sessionId === 'string' ? msg.sessionId : '',
    hubUrl: typeof msg.hubUrl === 'string' ? msg.hubUrl : null,
    origin: typeof msg.origin === 'string' ? msg.origin : '',
    op: typeof msg.op === 'string' ? msg.op : '',
    args:
      msg.args && typeof msg.args === 'object' && !Array.isArray(msg.args)
        ? (msg.args as Record<string, unknown>)
        : {},
  };
  void driver
    .run(req)
    .catch((err: unknown) => ({
      ok: false,
      op: req.op,
      error: (err as Error)?.message || 'Preview op failed.',
    }))
    .then((result) => reply({ type: channels.result, id, result }));
  return true;
}

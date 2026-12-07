/**
 * The `devtools` tool's ops that drive and change the debug browser: input
 * and navigation (control), script evaluation, cookie and storage writes,
 * request interception, throttling and emulation. Read ops are in
 * devtoolsTool.ts, which lists these too, so every op is defined once here
 * in shared/ for every browser that can serve them.
 *
 * `DEVTOOLS_CONTROL_OP_KINDS` decides how the site policy treats each op off
 * loopback (loopback is always open); see `DevtoolsActionKind` there.
 *
 * Plain TypeScript, no runtime imports from devtoolsTool.ts (it imports this
 * module) and no Zod: Electron main imports it.
 */
import type { DevtoolsActionKind, DevtoolsTabInfo } from './devtoolsTool.js';

export const DEVTOOLS_CONTROL_OPS = [
  // control
  'navigate',
  'back',
  'forward',
  'reload',
  'click',
  'type',
  'select',
  'scroll',
  'wait',
  'press',
  'hover',
  'upload',
  'dialog',
  'new_tab',
  'switch_tab',
  'close_tab',
  // advanced
  'evaluate',
  'set_cookie',
  'delete_cookie',
  'set_storage',
  'remove_storage',
  'clear_storage',
  'intercept',
  'intercept_list',
  'intercept_remove',
  'bypass_service_worker',
  'frames',
  'throttle',
  'emulate',
  'clear_cache',
  // state
  'status',
  'reset',
] as const;
export type DevtoolsControlOp = (typeof DEVTOOLS_CONTROL_OPS)[number];

const CONTROL_OP_SET: ReadonlySet<string> = new Set(DEVTOOLS_CONTROL_OPS);

export function isDevtoolsControlOp(op: unknown): op is DevtoolsControlOp {
  return typeof op === 'string' && CONTROL_OP_SET.has(op);
}

/**
 * How the site policy judges each op, by the tab's site unless noted:
 * - `navigate`: the destination URL; blocked sites refuse, nothing asks.
 *   back, forward and reload have no destination before they run, so the
 *   page they land on is checked after.
 * - `input`: like the cloud browser tool's click and type: blocked sites
 *   refuse, `ask` sites raise an approval.
 * - `read`: blocked sites refuse, everything else runs (scroll, wait,
 *   throttling, emulation, cache clearing).
 * - `evaluate`, `write_storage`, `intercept`: ask on every site the human
 *   has not allowed.
 * - `none`: no site is read or changed (tab switching and closing, the
 *   agent's own state and undoing it), so no check.
 */
export const DEVTOOLS_CONTROL_OP_KINDS: Readonly<
  Record<DevtoolsControlOp, DevtoolsActionKind | 'none'>
> = Object.freeze({
  navigate: 'navigate',
  back: 'navigate',
  forward: 'navigate',
  reload: 'navigate',
  new_tab: 'navigate',
  click: 'input',
  type: 'input',
  select: 'input',
  press: 'input',
  hover: 'input',
  upload: 'input',
  dialog: 'input',
  scroll: 'read',
  wait: 'read',
  throttle: 'read',
  emulate: 'read',
  clear_cache: 'read',
  evaluate: 'evaluate',
  set_cookie: 'write_storage',
  delete_cookie: 'write_storage',
  set_storage: 'write_storage',
  remove_storage: 'write_storage',
  clear_storage: 'write_storage',
  intercept: 'intercept',
  intercept_list: 'none',
  intercept_remove: 'none',
  bypass_service_worker: 'read',
  frames: 'read',
  switch_tab: 'none',
  close_tab: 'none',
  status: 'none',
  reset: 'none',
});

export function devtoolsControlOpKind(op: DevtoolsControlOp): DevtoolsActionKind | 'none' {
  return DEVTOOLS_CONTROL_OP_KINDS[op];
}

/** The approval action key for a kind: Always allow remembers (site, key). */
export function devtoolsApprovalAction(kind: DevtoolsActionKind): string {
  return `devtools_${kind}`;
}

// ------------------------------------------------------------- held domains

/**
 * Protocol domains the agent's control ops keep enabled on a tab's page
 * session, per recorder. The inspector enables and disables domains around
 * each read; it leaves these on, or a read would turn off the Page events
 * that dialogs are heard by.
 */
const heldDomains = new WeakMap<object, Map<number, Set<string>>>();

export function isDomainHeld(capture: object, tabId: number, domain: string): boolean {
  return heldDomains.get(capture)?.get(tabId)?.has(domain) ?? false;
}

/** Keep a domain on (or let it go) for the agent's control ops on a tab. */
export function holdDomain(capture: object, tabId: number, domain: string, on: boolean): void {
  let byTab = heldDomains.get(capture);
  if (!byTab) {
    byTab = new Map();
    heldDomains.set(capture, byTab);
  }
  const set = byTab.get(tabId) ?? new Set<string>();
  if (on) set.add(domain);
  else set.delete(domain);
  if (set.size) byTab.set(tabId, set);
  else byTab.delete(tabId);
}

// ------------------------------------------------------------- limits

export const CONTROL_DEFAULT_TIMEOUT_MS = 5_000;
/** Op deadlines stay under the local server's 30 s wait for an answer from the desktop app. */
export const CONTROL_MAX_TIMEOUT_MS = 25_000;
export const NAVIGATION_TIMEOUT_MS = 15_000;
export const EVALUATE_DEFAULT_TIMEOUT_MS = 5_000;
export const EVALUATE_MAX_TIMEOUT_MS = 25_000;
export const EVALUATE_DEFAULT_BYTES = 8 * 1024;
export const EVALUATE_MAX_BYTES = 64 * 1024;
export const EVALUATE_MAX_EXPRESSION_CHARS = 100_000;
export const TYPE_MAX_CHARS = 10_000;
/** Longer text goes in with one insertText instead of key by key. */
export const TYPE_KEY_BY_KEY_CHARS = 200;
export const UPLOAD_MAX_FILES = 10;
export const SELECT_MAX_VALUES = 50;
export const INTERCEPT_MAX_RULES = 20;
export const INTERCEPT_MAX_DELAY_MS = 30_000;
export const INTERCEPT_MAX_BODY_CHARS = 512 * 1024;
/** A paused request is let through after this long whatever happened to its handler. */
export const INTERCEPT_HANDLE_TIMEOUT_MS = INTERCEPT_MAX_DELAY_MS + 5_000;
export const CPU_THROTTLE_MAX_RATE = 20;

// ------------------------------------------------------------- keys

export interface KeyDefinition {
  key: string;
  code: string;
  keyCode: number;
  /** Text the key types, for keys that type one. */
  text?: string;
  location?: number;
}

const NAMED_KEYS: Record<string, KeyDefinition> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  insert: { key: 'Insert', code: 'Insert', keyCode: 45 },
  shift: { key: 'Shift', code: 'ShiftLeft', keyCode: 16, location: 1 },
  control: { key: 'Control', code: 'ControlLeft', keyCode: 17, location: 1 },
  alt: { key: 'Alt', code: 'AltLeft', keyCode: 18, location: 1 },
  meta: { key: 'Meta', code: 'MetaLeft', keyCode: 91, location: 1 },
};
const KEY_ALIASES: Record<string, string> = {
  return: 'enter',
  esc: 'escape',
  del: 'delete',
  up: 'arrowup',
  down: 'arrowdown',
  left: 'arrowleft',
  right: 'arrowright',
  ctrl: 'control',
  cmd: 'meta',
  command: 'meta',
  option: 'alt',
  ' ': 'space',
};

/** Modifier bits of Input.dispatchKeyEvent and dispatchMouseEvent. */
export const MODIFIER_BITS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 } as const;
export type ModifierName = keyof typeof MODIFIER_BITS;

/** The key a name or a single character stands for; null when unknown. */
/**
 * The printable keys of a US keyboard: code, key code, and the character
 * without and with Shift. Every character the agent types or presses is
 * resolved here, so a key, its code and the text it types always agree.
 */
const US_KEYS: ReadonlyArray<
  readonly [code: string, keyCode: number, plain: string, shifted: string]
> = [
  ...'abcdefghijklmnopqrstuvwxyz'
    .split('')
    .map(
      (c) => [`Key${c.toUpperCase()}`, c.toUpperCase().charCodeAt(0), c, c.toUpperCase()] as const,
    ),
  ...'1234567890'
    .split('')
    .map((d, i) => [`Digit${d}`, 48 + Number(d), d, '!@#$%^&*()'[i]] as const),
  ['Minus', 189, '-', '_'],
  ['Equal', 187, '=', '+'],
  ['BracketLeft', 219, '[', '{'],
  ['BracketRight', 221, ']', '}'],
  ['Backslash', 220, '\\', '|'],
  ['Semicolon', 186, ';', ':'],
  ['Quote', 222, "'", '"'],
  ['Comma', 188, ',', '<'],
  ['Period', 190, '.', '>'],
  ['Slash', 191, '/', '?'],
  ['Backquote', 192, '`', '~'],
];

const BY_CHAR = new Map<string, { code: string; keyCode: number; shifted: boolean }>();
const BY_CODE = new Map<string, { plain: string; shifted: string }>();
for (const [code, keyCode, plain, shifted] of US_KEYS) {
  BY_CHAR.set(plain, { code, keyCode, shifted: false });
  BY_CHAR.set(shifted, { code, keyCode, shifted: true });
  BY_CODE.set(code, { plain, shifted });
}

/** The key a name or a single character stands for; null when unknown. */
export function keyDefinition(name: string): KeyDefinition | null {
  if (name.length === 1) {
    const ch = name;
    if (ch === ' ') return NAMED_KEYS.space;
    const k = BY_CHAR.get(ch);
    if (k) return { key: ch, code: k.code, keyCode: k.keyCode, text: ch };
    // Not on the keyboard (accents, emoji): typed as inserted text.
    return { key: ch, code: '', keyCode: 0, text: ch };
  }
  const lower = name.toLowerCase();
  const named = NAMED_KEYS[KEY_ALIASES[lower] ?? lower];
  if (named) return named;
  const f = /^f([1-9]|1[0-2])$/.exec(lower);
  if (f) return { key: `F${f[1]}`, code: `F${f[1]}`, keyCode: 111 + Number(f[1]) };
  return null;
}

/**
 * The key with Shift held, as the keyboard makes it: `a` gives `A`, `1`
 * gives `!`, `/` gives `?`. Keys without a shifted form are unchanged.
 */
export function shiftedKey(def: KeyDefinition): KeyDefinition {
  const pair = BY_CODE.get(def.code);
  if (!pair) return def;
  return { ...def, key: pair.shifted, text: pair.shifted };
}

export interface KeyChord {
  modifiers: ModifierName[];
  key: KeyDefinition;
}

/**
 * One chord: `Enter`, `Control+A`, `Shift+Tab`, `Meta+Shift+K`. `+` alone,
 * or as the last part (`Control++`), is the plus key.
 */
export function parseKeyChord(text: string): KeyChord | string {
  const t = text.trim();
  if (!t) return 'empty key';
  const parts =
    t === '+' ? ['+'] : t.endsWith('++') ? [...t.slice(0, -2).split('+'), '+'] : t.split('+');
  const modifiers: ModifierName[] = [];
  for (const raw of parts.slice(0, -1)) {
    const def = keyDefinition(raw.trim());
    const mod = def && (['Alt', 'Control', 'Meta', 'Shift'] as const).find((m) => m === def.key);
    if (!mod) return `${JSON.stringify(raw)} is not a modifier (use Control, Shift, Alt or Meta)`;
    if (!modifiers.includes(mod)) modifiers.push(mod);
  }
  const last = parts[parts.length - 1];
  const key = keyDefinition(last.length === 1 ? last : last.trim());
  if (!key) return `unknown key ${JSON.stringify(last)}`;
  return { modifiers, key };
}

export function modifierBits(mods: readonly ModifierName[]): number {
  return mods.reduce((n, m) => n | MODIFIER_BITS[m], 0);
}

// ------------------------------------------------------------- interception

export type InterceptAction = 'block' | 'delay' | 'modify' | 'stub';
export const INTERCEPT_ACTIONS: readonly InterceptAction[] = ['block', 'delay', 'modify', 'stub'];

/** Resource types as the protocol names them (Network.ResourceType). */
export const RESOURCE_TYPES = [
  'Document',
  'Stylesheet',
  'Image',
  'Media',
  'Font',
  'Script',
  'TextTrack',
  'XHR',
  'Fetch',
  'Prefetch',
  'EventSource',
  'WebSocket',
  'Manifest',
  'SignedExchange',
  'Ping',
  'CSPViolationReport',
  'Preflight',
  'Other',
] as const;

export interface InterceptRuleSpec {
  /** Glob over the full URL: `*` any run of characters, `?` one character. */
  url: string;
  method?: string;
  resourceType?: string[];
  action: InterceptAction;
  delayMs?: number;
  /** modify: headers set on the request (null removes one). */
  requestHeaders?: Record<string, string | null>;
  /** modify or stub: the response status. */
  status?: number;
  /** modify or stub: response headers (null removes one when modifying). */
  responseHeaders?: Record<string, string | null>;
  /** modify or stub: the response body as text. */
  body?: string;
  /** Stop after this many matches. */
  times?: number;
}

export interface InterceptRule extends InterceptRuleSpec {
  id: string;
  /** The site the rule was set up (and approved) on; it applies only while the tab shows it. */
  origin: string | null;
  createdAt: number;
  hits: number;
}

function globSource(glob: string): string {
  let out = '';
  for (const ch of glob) {
    if (ch === '*') out += '.*';
    else if (ch === '?') out += '.';
    else out += ch.replace(/[.+^${}()|[\]\\/]/g, '\\$&');
  }
  return out;
}

/**
 * Whether a URL matches a rule's pattern. A pattern with a scheme
 * (`https://api.example.com/*`) matches the whole URL; one without
 * (`/api/users*`, `*.png`) matches anywhere in it.
 */
export function interceptUrlMatches(pattern: string, url: string): boolean {
  const anchored = /^[a-z][a-z0-9+.-]*:\/\//i.test(pattern) || pattern.startsWith('*');
  const src = globSource(pattern);
  return new RegExp(anchored ? `^${src}$` : src, 'i').test(url);
}

/**
 * The pattern handed to Fetch.enable: the narrowest one that still catches
 * every URL the rule matches. Fetch patterns match the whole URL and use the
 * same wildcards; an unanchored pattern gets `*` on both sides.
 */
export function fetchUrlPattern(pattern: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(pattern) || pattern.startsWith('*')) return pattern;
  return `*${pattern}*`;
}

export interface PausedRequestInfo {
  url: string;
  method: string;
  resourceType: string;
  /** The tab's document origin when the request paused; null when unknown. */
  pageOrigin: string | null;
  /** The origin of the frame that made the request; null when unknown. */
  frameOrigin: string | null;
  /** Paused after the response arrived (Fetch requestStage Response). */
  responseStage: boolean;
  /**
   * Paused on a child target's session (an out-of-process iframe or a
   * worker) rather than the tab's page session.
   */
  childTarget?: boolean;
}

/** Rules that need the response before they can act. */
export function interceptNeedsResponse(rule: InterceptRuleSpec): boolean {
  return (
    rule.action === 'modify' &&
    (rule.status !== undefined || rule.responseHeaders !== undefined || rule.body !== undefined)
  );
}

function webOrigin(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
}

/**
 * The origin of the document that will use a paused request's response,
 * which is what a rule must be approved for: a page load (Document, top
 * level or in a frame) becomes a document of its own URL's origin; any other
 * request is used by the frame that made it (a script runs in that frame).
 * Null when it cannot be told; such a request is never touched.
 */
export function interceptConsumer(req: PausedRequestInfo): string | null {
  return req.resourceType.toLowerCase() === 'document' ? webOrigin(req.url) : req.frameOrigin;
}

/**
 * The rule that handles a paused request, or null to let it through: the
 * first live rule for its stage whose pattern, method and type match, set up
 * on the site the tab shows now.
 */
export function matchInterceptRule(
  rules: readonly InterceptRule[],
  req: PausedRequestInfo,
): InterceptRule | null {
  for (const rule of rules) {
    if (rule.times !== undefined && rule.hits >= rule.times) continue;
    if (interceptNeedsResponse(rule) !== req.responseStage) continue;
    // Only while the tab shows the site the rule was approved on, and only
    // for responses that site's own documents will use (interceptConsumer).
    if (rule.origin === null || rule.origin !== req.pageOrigin) continue;
    // A frame or worker in a child target belongs to the tab: the rule
    // reaches it while the tab's top-level page is the bound site, whatever
    // the frame's or worker's own site. The approval says so.
    if (!req.childTarget && interceptConsumer(req) !== rule.origin) continue;
    if (rule.method && rule.method.toUpperCase() !== req.method.toUpperCase()) continue;
    if (rule.resourceType?.length) {
      const t = req.resourceType.toLowerCase();
      if (!rule.resourceType.some((r) => r.toLowerCase() === t)) continue;
    }
    if (!interceptUrlMatches(rule.url, req.url)) continue;
    return rule;
  }
  return null;
}

/** Header list after a rule's changes: null removes, names compare case-insensitively. */
export function applyHeaderChanges(
  headers: ReadonlyArray<{ name: string; value: string }>,
  changes: Record<string, string | null> | undefined,
): Array<{ name: string; value: string }> {
  if (!changes) return headers.map((h) => ({ ...h }));
  const lower = new Map(Object.keys(changes).map((k) => [k.toLowerCase(), k]));
  const out = headers
    .filter((h) => !lower.has(h.name.toLowerCase()))
    .map((h) => ({ name: h.name, value: h.value }));
  for (const [name, value] of Object.entries(changes)) {
    if (value !== null) out.push({ name, value });
  }
  return out;
}

/** What a rule does, in a few words: `block`, `delay 300ms`, `stub 200`, `modify status 500`. */
export function interceptActionLabel(r: InterceptRuleSpec): string {
  return r.action === 'block'
    ? 'block'
    : r.action === 'delay'
      ? `delay ${r.delayMs ?? 0}ms`
      : r.action === 'stub'
        ? `stub ${r.status ?? 200}`
        : `modify${r.status !== undefined ? ` status ${r.status}` : ''}${r.requestHeaders ? ' request headers' : ''}${r.responseHeaders ? ' response headers' : ''}${r.body !== undefined ? ' body' : ''}`;
}

export function describeInterceptRule(r: InterceptRuleSpec & { id?: string }): string {
  const what = interceptActionLabel(r);
  const filters = [
    r.method ? r.method.toUpperCase() : null,
    r.resourceType?.length ? r.resourceType.join('|') : null,
  ]
    .filter(Boolean)
    .join(' ');
  return `${r.id ? `${r.id} ` : ''}${what} ${filters ? `${filters} ` : ''}${r.url}${r.times !== undefined ? ` (${r.times}x)` : ''}`;
}

// ------------------------------------------------------------- throttling and emulation

export interface NetworkConditions {
  offline: boolean;
  /** Added round trip, ms. */
  latency: number;
  /** Bytes per second; -1 for no limit. */
  downloadThroughput: number;
  uploadThroughput: number;
}

/** Chrome DevTools' presets. */
export const NETWORK_PRESETS: Readonly<Record<string, NetworkConditions & { label: string }>> =
  Object.freeze({
    offline: {
      label: 'Offline',
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
    },
    slow3g: {
      label: 'Slow 3G',
      offline: false,
      latency: 2000,
      downloadThroughput: 50_000,
      uploadThroughput: 50_000,
    },
    fast3g: {
      label: 'Fast 3G',
      offline: false,
      latency: 563,
      downloadThroughput: 180_000,
      uploadThroughput: 84_375,
    },
    '4g': {
      label: '4G',
      offline: false,
      latency: 165,
      downloadThroughput: 1_125_000,
      uploadThroughput: 187_500,
    },
  });

export interface DeviceViewport {
  width: number;
  height: number;
  deviceScaleFactor: number;
  mobile: boolean;
}

export interface DevicePreset {
  label: string;
  viewport: DeviceViewport;
  userAgent: string;
  touch: boolean;
}

export const DEVICE_PRESETS: Readonly<Record<string, DevicePreset>> = Object.freeze({
  'iphone-15': {
    label: 'iPhone 15',
    viewport: { width: 393, height: 852, deviceScaleFactor: 3, mobile: true },
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    touch: true,
  },
  'pixel-8': {
    label: 'Pixel 8',
    viewport: { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true },
    userAgent:
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
    touch: true,
  },
  ipad: {
    label: 'iPad',
    viewport: { width: 820, height: 1180, deviceScaleFactor: 2, mobile: true },
    userAgent:
      'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    touch: true,
  },
  'laptop-1366': {
    label: 'Laptop 1366x768',
    viewport: { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false },
    userAgent: '',
    touch: false,
  },
  'desktop-1920': {
    label: 'Desktop 1920x1080',
    viewport: { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false },
    userAgent: '',
    touch: false,
  },
});

export interface Geolocation {
  latitude: number;
  longitude: number;
  accuracy: number;
}

/** What is overridden on a tab now. Absent fields are not overridden. */
export interface EmulationState {
  device?: string;
  viewport?: DeviceViewport;
  userAgent?: string;
  touch?: boolean;
  locale?: string;
  timezone?: string;
  geolocation?: Geolocation;
}

export interface ThrottleState {
  network?: (NetworkConditions & { preset?: string }) | null;
  cpuRate?: number | null;
}

export interface DevtoolsDialogInfo {
  type: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
  message: string;
  defaultPrompt?: string;
  url: string;
}

/** Child targets of a tab that interception rules reach, attached now. */
export interface InterceptReach {
  /** Out-of-process iframes. */
  frames: number;
  /** Dedicated and shared workers. */
  workers: number;
  serviceWorkers: number;
}

export interface DevtoolsControlStatus {
  rules: InterceptRule[];
  /** Page requests skip the service worker (Network.setBypassServiceWorker). */
  serviceWorkerBypass?: boolean;
  /** Child targets the rules reach now; absent when not known. */
  reach?: InterceptReach;
  emulation: EmulationState;
  throttle: ThrottleState;
  dialog: DevtoolsDialogInfo | null;
  /** The person pressed Reset since the agent last looked. */
  humanReset: { at: number } | null;
}

/** The few words the Browser view badge shows; null when nothing is active. */
export function controlBadgeText(s: {
  rules: readonly unknown[];
  emulation: EmulationState;
  throttle: ThrottleState;
  serviceWorkerBypass?: boolean;
}): string | null {
  const parts: string[] = [];
  if (s.rules.length) parts.push(`${s.rules.length} intercept${s.rules.length === 1 ? '' : 's'}`);
  if (s.serviceWorkerBypass) parts.push('SW bypass');
  const net = s.throttle.network;
  if (net) {
    parts.push(
      net.preset ? (NETWORK_PRESETS[net.preset]?.label ?? net.preset) : 'Network throttled',
    );
  }
  if (s.throttle.cpuRate && s.throttle.cpuRate > 1) parts.push(`CPU ${s.throttle.cpuRate}x`);
  const e = s.emulation;
  if (e.device) parts.push(DEVICE_PRESETS[e.device]?.label ?? e.device);
  else if (e.viewport) parts.push(`${e.viewport.width}x${e.viewport.height}`);
  const others = [
    e.userAgent !== undefined && !e.device ? 'UA' : null,
    e.touch !== undefined && !e.device ? 'touch' : null,
    e.locale ? e.locale : null,
    e.timezone ? e.timezone : null,
    e.geolocation ? 'geo' : null,
  ].filter((x): x is string => !!x);
  parts.push(...others);
  return parts.length ? parts.join(' · ') : null;
}

export function controlIsActive(s: {
  rules: readonly unknown[];
  emulation: EmulationState;
  throttle: ThrottleState;
}): boolean {
  return controlBadgeText(s) !== null;
}

// ------------------------------------------------------------- actions

interface TabArg {
  tab?: number;
}

export type WaitFor =
  | { kind: 'load' | 'domcontentloaded' | 'networkidle' }
  | { kind: 'selector'; selector: string; state: 'visible' | 'attached' | 'hidden' }
  | { kind: 'url'; url: string }
  | { kind: 'time'; ms: number };

/** What to do with a JavaScript dialog an op opens; the default answers alerts only. */
export type DialogPolicy = 'accept' | 'dismiss' | 'leave';

interface InputCommon extends TabArg {
  /** CSS, XPath (`//…`, `xpath=…`) or visible text (`text=…` or plain words). */
  target: string;
  /** Which match, 0-based, when the target matches several. */
  index?: number;
  timeoutMs?: number;
  dialog?: DialogPolicy;
  /** With "dialog":"accept": the text typed into a prompt the op opens. */
  dialogText?: string;
}

export type DevtoolsControlAction =
  | ({ op: 'navigate'; url: string; dialog?: DialogPolicy; timeoutMs?: number } & TabArg)
  | ({ op: 'reload'; dialog?: DialogPolicy; timeoutMs?: number } & TabArg)
  | ({
      op: 'back' | 'forward';
      dialog?: DialogPolicy;
      timeoutMs?: number;
      /**
       * Set by the server, never by the agent's parser: `peek` answers where
       * the step would go without taking it; `expectUrl` takes it only while
       * it still goes there (the destination the server authorized).
       */
      peek?: boolean;
      expectUrl?: string;
    } & TabArg)
  | ({
      op: 'click';
      button: 'left' | 'right' | 'middle';
      clickCount: number;
      modifiers: ModifierName[];
      /**
       * A checkbox, radio or switch (or its label) should end in this state:
       * not clicked when it already is, and checked after the click.
       */
      ensure?: 'checked' | 'unchecked';
    } & InputCommon)
  | ({ op: 'hover' } & InputCommon)
  | ({
      op: 'type';
      text: string;
      /** Replace what the field holds (default) or add to it. */
      clear: boolean;
      /** Press Enter afterwards. */
      submit: boolean;
      /**
       * The text is a secret (a flow placeholder value): nothing typed is
       * read back into the result. Set by Electron main when it swaps a run
       * token for the value; the agent's parser never produces it.
       */
      secret?: boolean;
      target?: string;
      index?: number;
      timeoutMs?: number;
      dialog?: DialogPolicy;
      /** With "dialog":"accept": the text typed into a prompt the op opens. */
      dialogText?: string;
    } & TabArg)
  | ({
      op: 'select';
      values: string[];
      /** Match option values only, never labels (recorded flows, whose options can share a label). */
      exact?: boolean;
    } & InputCommon)
  | ({
      op: 'scroll';
      direction: 'up' | 'down' | 'left' | 'right' | 'top' | 'bottom';
      amount?: number;
      target?: string;
      index?: number;
    } & TabArg)
  | ({ op: 'wait'; for: WaitFor; timeoutMs: number } & TabArg)
  | ({
      op: 'press';
      keys: KeyChord[];
      /** As typed, for the observation. */
      keyNames: string[];
      target?: string;
      index?: number;
      timeoutMs?: number;
      dialog?: DialogPolicy;
      /** With "dialog":"accept": the text typed into a prompt the op opens. */
      dialogText?: string;
    } & TabArg)
  | ({ op: 'upload'; files: string[] } & InputCommon)
  | ({ op: 'dialog'; accept: boolean; promptText?: string } & TabArg)
  | ({ op: 'new_tab'; url?: string; timeoutMs?: number } & TabArg)
  | { op: 'switch_tab'; tab: number }
  | { op: 'close_tab'; tab?: number }
  | ({
      op: 'evaluate';
      expression: string;
      /**
       * Run in an iframe instead of the page: a frame id (from the `frames`
       * op), `url:` and a substring or glob of the frame's URL, or a CSS
       * selector of the iframe element in the page. Any origin, in process
       * or out of it.
       */
      frame?: string;
      /**
       * Set by the server, never the agent: the frame's site it judged.
       * The browser refuses when the frame shows another site by then.
       */
      frameOrigin?: string | null;
      awaitPromise: boolean;
      timeoutMs: number;
      maxBytes: number;
    } & TabArg)
  | ({
      op: 'set_cookie';
      name: string;
      value: string;
      domain?: string;
      path?: string;
      /** Epoch seconds; absent for a session cookie. */
      expires?: number;
      httpOnly?: boolean;
      secure?: boolean;
      sameSite?: 'Strict' | 'Lax' | 'None';
    } & TabArg)
  | ({ op: 'delete_cookie'; name: string; domain?: string; path?: string } & TabArg)
  | ({ op: 'set_storage'; kind: 'local' | 'session'; key: string; value: string } & TabArg)
  | ({ op: 'remove_storage'; kind: 'local' | 'session'; key: string } & TabArg)
  | ({ op: 'clear_storage'; kinds: Array<'cookies' | 'local' | 'session' | 'all'> } & TabArg)
  | ({ op: 'intercept'; rule: InterceptRuleSpec } & TabArg)
  | ({ op: 'intercept_list' } & TabArg)
  | ({ op: 'intercept_remove'; id: string | 'all' } & TabArg)
  | ({ op: 'bypass_service_worker'; on: boolean } & TabArg)
  | ({
      op: 'frames';
      /** Only the frame this names (as evaluate's `frame`): resolved, not listed. */
      frame?: string;
    } & TabArg)
  | ({
      op: 'throttle';
      network?: (NetworkConditions & { preset?: string }) | null;
      cpuRate?: number | null;
    } & TabArg)
  | ({
      op: 'emulate';
      device?: string | null;
      viewport?: DeviceViewport | null;
      userAgent?: string | null;
      touch?: boolean | null;
      locale?: string | null;
      timezone?: string | null;
      geolocation?: Geolocation | null;
      /** Clear every override first. */
      reset?: boolean;
    } & TabArg)
  | ({ op: 'clear_cache' } & TabArg)
  | ({ op: 'status' } & TabArg)
  | ({ op: 'reset' } & TabArg);

export type DevtoolsControlParse =
  | { ok: true; action: DevtoolsControlAction }
  | { ok: false; detail: string };

// ------------------------------------------------------------- cookies

/**
 * Whether a cookie domain an op names belongs to `host`: the host itself or
 * a parent domain of it (`.example.com` for `app.example.com`), never a bare
 * top-level label or an unrelated site.
 */
export function cookieDomainAllowed(domain: string, host: string): boolean {
  const d = domain.trim().toLowerCase().replace(/^\./, '');
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (!d) return false;
  if (d === h) return true;
  return d.includes('.') && h.endsWith(`.${d}`);
}

// ------------------------------------------------------------- URLs

/**
 * An address the agent gave, made absolute the way the address bar does: a
 * bare host gets http when it is loopback, an IP or has a port, else https.
 * Only http, https and about:blank; null for anything else (file:,
 * javascript:, chrome:) or text that is not an address.
 */
export function normalizeDevtoolsUrl(text: string): string | null {
  const t = text.trim();
  if (!t || /\s/.test(t)) return null;
  if (t === 'about:blank') return t;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(t);
  const hostWithPort = /^[^/:]+:\d+(?:[/?#]|$)/.test(t);
  if (scheme && !hostWithPort) {
    const s = scheme[1].toLowerCase();
    if (s !== 'http' && s !== 'https') return null;
    try {
      return new URL(t).href;
    } catch {
      return null;
    }
  }
  try {
    const u = new URL(`http://${t}`);
    const h = u.hostname.toLowerCase();
    const plain =
      h === 'localhost' ||
      h.endsWith('.localhost') ||
      /^\d{1,3}(\.\d{1,3}){3}$/.test(h) ||
      h.startsWith('[') ||
      u.port !== '';
    if (!plain && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(h)) return null;
    return plain ? u.href : new URL(`https://${t}`).href;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------- parsing helpers

function s(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function rawStr(v: unknown): string | undefined {
  return typeof v === 'string'
    ? v
    : typeof v === 'number' || typeof v === 'boolean'
      ? String(v)
      : undefined;
}

function n(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim())) return Number(v.trim());
  return undefined;
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const x = n(v);
  if (x === undefined) return fallback;
  return Math.min(Math.max(Math.round(x), min), max);
}

function asList(v: unknown): unknown[] {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

export const DIALOG_TEXT_MAX_CHARS = 10_000;

/** "dialogText": what to type into a prompt the op opens; only with "dialog":"accept". */
function dialogTextArg(raw: Record<string, unknown>): { dialogText?: string } | string {
  if (raw.dialogText === undefined) return {};
  if (typeof raw.dialogText !== 'string' || raw.dialogText.length > DIALOG_TEXT_MAX_CHARS)
    return 'dialogText must be text';
  if (dialogPolicy(raw.dialog) !== 'accept') return 'dialogText needs "dialog":"accept"';
  return { dialogText: raw.dialogText };
}

function dialogPolicy(v: unknown): DialogPolicy | undefined | null {
  if (v === undefined) return undefined;
  if (v === true || v === 'accept') return 'accept';
  if (v === false || v === 'dismiss') return 'dismiss';
  if (v === 'leave') return 'leave';
  return null;
}

function headerMap(v: unknown, what: string): Record<string, string | null> | string | undefined {
  if (v === undefined) return undefined;
  if (!v || typeof v !== 'object' || Array.isArray(v))
    return `${what} must be an object of name: value`;
  const out: Record<string, string | null> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(k))
      return `${what}: ${JSON.stringify(k)} is not a header name`;
    if (val === null) out[k] = null;
    else {
      const t = rawStr(val);
      if (t === undefined || /[\r\n]/.test(t))
        return `${what}: the value of ${k} must be one line of text`;
      out[k] = t;
    }
  }
  return out;
}

function timeoutArg(raw: Record<string, unknown>, fallback: number, max: number): number {
  return clampInt(raw.timeoutMs ?? raw.timeout, 0, max, fallback);
}

function inputCommon(
  raw: Record<string, unknown>,
  tab: TabArg,
  op: string,
): (InputCommon & TabArg) | string {
  const target = s(raw.target ?? raw.selector);
  if (!target) return `devtools ${op} requires target (CSS, XPath or visible text)`;
  const dialog = dialogPolicy(raw.dialog);
  if (dialog === null) return `devtools ${op} dialog must be accept, dismiss or leave`;
  const text = dialogTextArg(raw);
  if (typeof text === 'string') return `devtools ${op} ${text}`;
  const index = n(raw.index);
  return {
    ...tab,
    target,
    ...(index !== undefined ? { index: Math.max(0, Math.floor(index)) } : {}),
    timeoutMs: timeoutArg(raw, CONTROL_DEFAULT_TIMEOUT_MS, CONTROL_MAX_TIMEOUT_MS),
    ...(dialog ? { dialog } : {}),
    ...text,
  };
}

function nullable<T>(
  raw: Record<string, unknown>,
  key: string,
  parse: (v: unknown) => T | { error: string },
): T | null | undefined | { error: string } {
  if (!(key in raw)) return undefined;
  const v = raw[key];
  if (v === null || v === false || v === 'none' || v === 'off' || v === 'reset') return null;
  return parse(v);
}

/** A parser that reports errors as text, for `nullable`. */
function errs<T extends object | number>(f: (v: unknown) => T | string) {
  return (v: unknown): T | { error: string } => {
    const r = f(v);
    return typeof r === 'string' ? { error: r } : r;
  };
}

function isErr(v: unknown): v is { error: string } {
  return (
    !!v &&
    typeof v === 'object' &&
    'error' in v &&
    typeof (v as { error: unknown }).error === 'string'
  );
}

function parseViewport(v: unknown): DeviceViewport | string {
  if (!v || typeof v !== 'object') return 'viewport must be {"width":…,"height":…}';
  const o = v as Record<string, unknown>;
  const width = n(o.width);
  const height = n(o.height);
  if (!width || !height || width < 100 || height < 100 || width > 4000 || height > 4000) {
    return 'viewport width and height must be 100 to 4000';
  }
  const dpr = n(o.deviceScaleFactor ?? o.dpr) ?? 1;
  if (dpr <= 0 || dpr > 5) return 'viewport deviceScaleFactor must be above 0 and at most 5';
  return {
    width: Math.round(width),
    height: Math.round(height),
    deviceScaleFactor: dpr,
    mobile: o.mobile === true,
  };
}

function parseGeo(v: unknown): Geolocation | string {
  if (!v || typeof v !== 'object') return 'geolocation must be {"latitude":…,"longitude":…}';
  const o = v as Record<string, unknown>;
  const latitude = n(o.latitude ?? o.lat);
  const longitude = n(o.longitude ?? o.lng ?? o.lon);
  if (latitude === undefined || latitude < -90 || latitude > 90)
    return 'latitude must be -90 to 90';
  if (longitude === undefined || longitude < -180 || longitude > 180)
    return 'longitude must be -180 to 180';
  return { latitude, longitude, accuracy: Math.max(1, n(o.accuracy) ?? 50) };
}

function parseNetwork(v: unknown): (NetworkConditions & { preset?: string }) | string {
  if (typeof v === 'string') {
    const key = v
      .trim()
      .toLowerCase()
      .replace(/[\s_-]/g, '');
    const preset = NETWORK_PRESETS[key];
    if (!preset)
      return `network must be one of ${Object.keys(NETWORK_PRESETS).join(', ')}, "none" or {latency,download,upload}`;
    const { label: _label, ...c } = preset;
    return { ...c, preset: key };
  }
  if (!v || typeof v !== 'object')
    return 'network must be a preset name or {latency,download,upload}';
  const o = v as Record<string, unknown>;
  // Already parsed (the form the server sends on to the browser): bytes per second.
  if (typeof o.downloadThroughput === 'number' || typeof o.uploadThroughput === 'number') {
    const bps = (x: unknown) => {
      const b = n(x);
      return b === undefined || b < 0 ? -1 : Math.round(b);
    };
    const preset = typeof o.preset === 'string' && NETWORK_PRESETS[o.preset] ? o.preset : undefined;
    return {
      offline: o.offline === true,
      latency: clampInt(o.latency, 0, 60_000, 0),
      downloadThroughput: bps(o.downloadThroughput),
      uploadThroughput: bps(o.uploadThroughput),
      ...(preset ? { preset } : {}),
    };
  }
  const kbps = (x: unknown) => {
    const k = n(x);
    return k === undefined ? -1 : Math.max(0, Math.round((k * 1000) / 8));
  };
  return {
    offline: o.offline === true,
    latency: clampInt(o.latency ?? o.latencyMs, 0, 60_000, 0),
    downloadThroughput: kbps(o.download ?? o.downloadKbps),
    uploadThroughput: kbps(o.upload ?? o.uploadKbps),
  };
}

function parseRule(raw: Record<string, unknown>): InterceptRuleSpec | string {
  const url = s(raw.url ?? raw.pattern);
  if (!url) return 'devtools intercept requires url (a pattern such as "*/api/users*")';
  if (url.length > 2000) return 'devtools intercept url pattern is too long';
  const actionRaw =
    s(raw.action)?.toLowerCase() ??
    (raw.body !== undefined || raw.status !== undefined ? 'stub' : '');
  const action = INTERCEPT_ACTIONS.find((a) => a === actionRaw);
  if (!action) return 'devtools intercept action must be block, delay, modify or stub';
  const method = s(raw.method)?.toUpperCase();
  if (method && !/^[A-Z]+$/.test(method)) return 'devtools intercept method must be an HTTP method';
  const types: string[] = [];
  for (const t of asList(raw.resourceType ?? raw.type)) {
    const name = typeof t === 'string' ? t.trim().toLowerCase() : '';
    const hit = RESOURCE_TYPES.find((r) => r.toLowerCase() === name);
    if (!hit)
      return `devtools intercept resourceType ${JSON.stringify(t)} is unknown; use ${RESOURCE_TYPES.join(', ')}`;
    types.push(hit);
  }
  const requestHeaders = headerMap(raw.requestHeaders, 'requestHeaders');
  if (typeof requestHeaders === 'string') return `devtools intercept ${requestHeaders}`;
  const responseHeaders = headerMap(raw.responseHeaders ?? raw.headers, 'responseHeaders');
  if (typeof responseHeaders === 'string') return `devtools intercept ${responseHeaders}`;
  let body: string | undefined;
  if (raw.body !== undefined) {
    body = typeof raw.body === 'string' ? raw.body : JSON.stringify(raw.body);
    if (body.length > INTERCEPT_MAX_BODY_CHARS)
      return `devtools intercept body is over ${INTERCEPT_MAX_BODY_CHARS} characters`;
  }
  const status = n(raw.status);
  if (status !== undefined && (!Number.isInteger(status) || status < 100 || status > 599)) {
    return 'devtools intercept status must be 100 to 599';
  }
  const rule: InterceptRuleSpec = {
    url,
    action,
    ...(method ? { method } : {}),
    ...(types.length ? { resourceType: types } : {}),
  };
  if (action === 'delay') {
    const ms = n(raw.delayMs ?? raw.delay ?? raw.ms);
    if (ms === undefined || ms < 1) return 'devtools intercept delay needs delayMs';
    rule.delayMs = Math.min(Math.round(ms), INTERCEPT_MAX_DELAY_MS);
  }
  if (action === 'modify') {
    if (!requestHeaders && !responseHeaders && status === undefined && body === undefined) {
      return 'devtools intercept modify needs requestHeaders, status, responseHeaders or body';
    }
    if (requestHeaders && (responseHeaders || status !== undefined || body !== undefined)) {
      return 'devtools intercept modify changes the request (requestHeaders) or the response (status, responseHeaders, body), not both in one rule';
    }
  }
  if (action === 'stub' || action === 'modify') {
    if (requestHeaders) rule.requestHeaders = requestHeaders;
    if (responseHeaders) rule.responseHeaders = responseHeaders;
    if (status !== undefined) rule.status = status;
    if (body !== undefined) rule.body = body;
  }
  if (action === 'stub' && rule.status === undefined) rule.status = 200;
  const times = n(raw.times);
  if (times !== undefined && times >= 1) rule.times = Math.floor(times);
  return rule;
}

function parseWait(raw: Record<string, unknown>): WaitFor | string {
  // Already parsed: {kind, ...} as `for`.
  if (raw.for && typeof raw.for === 'object' && !Array.isArray(raw.for)) {
    const f = raw.for as Record<string, unknown>;
    const kind = typeof f.kind === 'string' ? f.kind : '';
    if (kind === 'selector')
      return parseWait({ for: 'selector', selector: f.selector, state: f.state });
    if (kind === 'url') return parseWait({ for: 'url', url: f.url });
    if (kind === 'time') return parseWait({ for: 'time', ms: f.ms });
    return parseWait({ for: kind });
  }
  const forRaw = raw.for ?? raw.condition;
  const selector = s(raw.selector ?? raw.target);
  const url = s(raw.url);
  const ms = n(raw.ms ?? raw.time);
  const cond = typeof forRaw === 'string' ? forRaw.trim().toLowerCase() : '';
  if (cond === 'load' || cond === 'domcontentloaded' || cond === 'networkidle')
    return { kind: cond };
  if (cond === 'selector' || (!cond && selector)) {
    if (!selector) return 'devtools wait for selector needs selector';
    const stateRaw = s(raw.state)?.toLowerCase() ?? 'visible';
    const state =
      stateRaw === 'attached' || stateRaw === 'hidden'
        ? stateRaw
        : stateRaw === 'visible'
          ? 'visible'
          : null;
    if (!state) return 'devtools wait state must be visible, attached or hidden';
    return { kind: 'selector', selector, state };
  }
  if (cond === 'url' || (!cond && url)) {
    if (!url) return 'devtools wait for url needs url (a substring or a glob with *)';
    return { kind: 'url', url };
  }
  if (cond === 'time' || cond === 'timeout' || (!cond && ms !== undefined)) {
    if (ms === undefined || ms < 0) return 'devtools wait for time needs ms';
    return { kind: 'time', ms: Math.min(Math.round(ms), CONTROL_MAX_TIMEOUT_MS) };
  }
  return 'devtools wait needs for: load, domcontentloaded, networkidle, selector (with selector), url (with url) or time (with ms)';
}

/**
 * Validate one control, evaluate, interception or emulation action. `tab`
 * was already parsed by the caller (parseDevtoolsAction).
 */
export function parseDevtoolsControlAction(
  op: DevtoolsControlOp,
  raw: Record<string, unknown>,
  tab: TabArg,
): DevtoolsControlParse {
  const ok = (action: DevtoolsControlAction): DevtoolsControlParse => ({ ok: true, action });
  const bad = (detail: string): DevtoolsControlParse => ({ ok: false, detail });
  switch (op) {
    case 'navigate': {
      const given = s(raw.url);
      if (!given) return bad('devtools navigate requires url');
      const url = normalizeDevtoolsUrl(given);
      if (!url) return bad('devtools navigate url must be a web address (http or https)');
      const dialog = dialogPolicy(raw.dialog);
      if (dialog === null) return bad('devtools navigate dialog must be accept, dismiss or leave');
      return ok({
        op,
        ...tab,
        url,
        timeoutMs: timeoutArg(raw, NAVIGATION_TIMEOUT_MS, CONTROL_MAX_TIMEOUT_MS),
        ...(dialog ? { dialog } : {}),
      });
    }
    case 'back':
    case 'forward':
    case 'reload': {
      const dialog = dialogPolicy(raw.dialog);
      if (dialog === null) return bad(`devtools ${op} dialog must be accept, dismiss or leave`);
      return ok({
        op,
        ...tab,
        timeoutMs: timeoutArg(raw, NAVIGATION_TIMEOUT_MS, CONTROL_MAX_TIMEOUT_MS),
        ...(dialog ? { dialog } : {}),
      });
    }
    case 'click': {
      const c = inputCommon(raw, tab, op);
      if (typeof c === 'string') return bad(c);
      const b = s(raw.button)?.toLowerCase() ?? 'left';
      if (b !== 'left' && b !== 'right' && b !== 'middle')
        return bad('devtools click button must be left, right or middle');
      const mods: ModifierName[] = [];
      for (const m of asList(raw.modifiers)) {
        const def = typeof m === 'string' ? keyDefinition(m.trim()) : null;
        const mod =
          def && (['Alt', 'Control', 'Meta', 'Shift'] as const).find((x) => x === def.key);
        if (!mod)
          return bad(
            `devtools click modifier ${JSON.stringify(m)} must be Control, Shift, Alt or Meta`,
          );
        mods.push(mod);
      }
      const clickCount = raw.double === true ? 2 : clampInt(raw.clickCount ?? raw.clicks, 1, 3, 1);
      const ensure =
        raw.ensure === 'checked' || raw.checked === true
          ? 'checked'
          : raw.ensure === 'unchecked' || raw.checked === false
            ? 'unchecked'
            : raw.ensure === undefined
              ? undefined
              : null;
      if (ensure === null) return bad('devtools click ensure must be checked or unchecked');
      return ok({
        op,
        ...c,
        button: b,
        clickCount,
        modifiers: mods,
        ...(ensure ? { ensure } : {}),
      });
    }
    case 'hover': {
      const c = inputCommon(raw, tab, op);
      return typeof c === 'string' ? bad(c) : ok({ op, ...c });
    }
    case 'type': {
      const text = rawStr(raw.text ?? raw.value);
      if (text === undefined) return bad('devtools type requires text');
      if (text.length > TYPE_MAX_CHARS)
        return bad(`devtools type text is over ${TYPE_MAX_CHARS} characters`);
      const target = s(raw.target ?? raw.selector);
      const dialog = dialogPolicy(raw.dialog);
      if (dialog === null) return bad('devtools type dialog must be accept, dismiss or leave');
      const dialogText = dialogTextArg(raw);
      if (typeof dialogText === 'string') return bad(`devtools type ${dialogText}`);
      const index = n(raw.index);
      return ok({
        op,
        ...tab,
        text,
        clear: raw.clear !== false && raw.append !== true,
        submit: raw.submit === true || raw.enter === true,
        ...(target ? { target } : {}),
        ...(index !== undefined ? { index: Math.max(0, Math.floor(index)) } : {}),
        timeoutMs: timeoutArg(raw, CONTROL_DEFAULT_TIMEOUT_MS, CONTROL_MAX_TIMEOUT_MS),
        ...(dialog ? { dialog } : {}),
        ...dialogText,
      });
    }
    case 'select': {
      const c = inputCommon(raw, tab, op);
      if (typeof c === 'string') return bad(c);
      const values = asList(raw.values ?? raw.value ?? raw.option)
        .map((v) => rawStr(v))
        .filter((v): v is string => v !== undefined);
      // An explicit empty list clears a multiple select's selection.
      const clearing = Array.isArray(raw.values) && raw.values.length === 0;
      if (!values.length && !clearing)
        return bad(
          'devtools select requires value (an option value or label), or "values":[] to clear a multiple select',
        );
      if (values.length > SELECT_MAX_VALUES)
        return bad(`devtools select takes at most ${SELECT_MAX_VALUES} values`);
      return ok({
        op,
        ...c,
        values,
        ...(raw.exact === true ? { exact: true } : {}),
      });
    }
    case 'scroll': {
      const d = s(raw.direction)?.toLowerCase() ?? (s(raw.target ?? raw.selector) ? 'down' : '');
      const dirs = ['up', 'down', 'left', 'right', 'top', 'bottom'] as const;
      const direction = dirs.find((x) => x === d);
      if (!direction)
        return bad('devtools scroll direction must be up, down, left, right, top or bottom');
      const amount = n(raw.amount ?? raw.pixels);
      const target = s(raw.target ?? raw.selector);
      const index = n(raw.index);
      return ok({
        op,
        ...tab,
        direction,
        ...(amount !== undefined
          ? { amount: Math.min(Math.max(Math.round(amount), 1), 100_000) }
          : {}),
        ...(target ? { target } : {}),
        ...(index !== undefined ? { index: Math.max(0, Math.floor(index)) } : {}),
      });
    }
    case 'wait': {
      const w = parseWait(raw);
      if (typeof w === 'string') return bad(w);
      const fallback = w.kind === 'time' ? w.ms + 1000 : CONTROL_DEFAULT_TIMEOUT_MS * 2;
      const timeoutMs = timeoutArg(raw, fallback, CONTROL_MAX_TIMEOUT_MS);
      if (w.kind === 'time' && timeoutMs < w.ms) {
        return bad(
          `devtools wait of ${w.ms} ms cannot finish within timeoutMs ${timeoutMs}; leave timeoutMs out or make it at least the wait`,
        );
      }
      return ok({
        op,
        ...tab,
        for: w,
        timeoutMs,
      });
    }
    case 'press': {
      // Already parsed: the chords are objects and keyNames holds them as typed.
      const names = asList(Array.isArray(raw.keyNames) ? raw.keyNames : (raw.keys ?? raw.key))
        .map((k) => (typeof k === 'string' ? k : ''))
        .filter(Boolean);
      if (!names.length)
        return bad('devtools press requires key (e.g. "Enter", "Control+A") or keys (a list)');
      if (names.length > 50) return bad('devtools press takes at most 50 keys');
      const keys: KeyChord[] = [];
      for (const name of names) {
        const chord = parseKeyChord(name);
        if (typeof chord === 'string') return bad(`devtools press: ${chord}`);
        keys.push(chord);
      }
      const target = s(raw.target ?? raw.selector);
      const dialog = dialogPolicy(raw.dialog);
      if (dialog === null) return bad('devtools press dialog must be accept, dismiss or leave');
      const dialogText = dialogTextArg(raw);
      if (typeof dialogText === 'string') return bad(`devtools press ${dialogText}`);
      const index = n(raw.index);
      return ok({
        op,
        ...tab,
        keys,
        keyNames: names,
        ...(target ? { target } : {}),
        ...(index !== undefined ? { index: Math.max(0, Math.floor(index)) } : {}),
        timeoutMs: timeoutArg(raw, CONTROL_DEFAULT_TIMEOUT_MS, CONTROL_MAX_TIMEOUT_MS),
        ...(dialog ? { dialog } : {}),
        ...dialogText,
      });
    }
    case 'upload': {
      const c = inputCommon(raw, tab, op);
      if (typeof c === 'string') return bad(c);
      const files = asList(raw.files ?? raw.file ?? raw.path)
        .map((f) => (typeof f === 'string' ? f.trim() : ''))
        .filter(Boolean);
      if (!files.length)
        return bad('devtools upload requires files (paths inside the session worktree)');
      if (files.length > UPLOAD_MAX_FILES)
        return bad(`devtools upload takes at most ${UPLOAD_MAX_FILES} files`);
      if (files.some((f) => f.length > 1000 || f.includes('\0')))
        return bad('devtools upload file path is not valid');
      return ok({ op, ...c, files });
    }
    case 'dialog': {
      const a = raw.accept ?? raw.action;
      const accept =
        a === true || a === 'accept' ? true : a === false || a === 'dismiss' ? false : null;
      if (accept === null) return bad('devtools dialog requires "accept": true or false');
      const promptText = rawStr(raw.promptText ?? raw.text);
      return ok({
        op,
        ...tab,
        accept,
        ...(promptText !== undefined ? { promptText: promptText.slice(0, 10_000) } : {}),
      });
    }
    case 'new_tab': {
      const given = s(raw.url);
      const url = given ? normalizeDevtoolsUrl(given) : undefined;
      if (url === null) return bad('devtools new_tab url must be a web address (http or https)');
      return ok({
        op,
        ...(url ? { url } : {}),
        timeoutMs: timeoutArg(raw, NAVIGATION_TIMEOUT_MS, CONTROL_MAX_TIMEOUT_MS),
      });
    }
    case 'switch_tab':
      if (tab.tab === undefined)
        return bad('devtools switch_tab requires tab (an id from {"op":"tabs"})');
      return ok({ op, tab: tab.tab });
    case 'close_tab':
      return ok({ op, ...tab });
    case 'evaluate': {
      const expression = rawStr(raw.expression ?? raw.script ?? raw.js);
      if (!expression || !expression.trim())
        return bad('devtools evaluate requires expression (JavaScript)');
      if (expression.length > EVALUATE_MAX_EXPRESSION_CHARS) {
        return bad(
          `devtools evaluate expression is over ${EVALUATE_MAX_EXPRESSION_CHARS} characters`,
        );
      }
      const frame = s(raw.frame);
      const frameOrigin =
        typeof raw.frameOrigin === 'string' && raw.frameOrigin ? raw.frameOrigin : undefined;
      return ok({
        op,
        ...tab,
        expression,
        ...(frame ? { frame } : {}),
        ...(frame && frameOrigin ? { frameOrigin } : {}),
        awaitPromise: raw.awaitPromise !== false,
        timeoutMs: timeoutArg(raw, EVALUATE_DEFAULT_TIMEOUT_MS, EVALUATE_MAX_TIMEOUT_MS),
        maxBytes: clampInt(raw.maxBytes, 256, EVALUATE_MAX_BYTES, EVALUATE_DEFAULT_BYTES),
      });
    }
    case 'set_cookie': {
      const name = s(raw.name);
      if (!name || /[;=\s]/.test(name))
        return bad('devtools set_cookie requires name (no spaces, ; or =)');
      const value = rawStr(raw.value);
      if (value === undefined || /[;\r\n]/.test(value))
        return bad('devtools set_cookie requires value (one line, no ;)');
      const sameRaw = s(raw.sameSite)?.toLowerCase();
      const sameSite =
        sameRaw === 'strict'
          ? 'Strict'
          : sameRaw === 'lax'
            ? 'Lax'
            : sameRaw === 'none'
              ? 'None'
              : undefined;
      if (sameRaw && !sameSite)
        return bad('devtools set_cookie sameSite must be Strict, Lax or None');
      const expires = n(raw.expires);
      const domain = s(raw.domain);
      const path = s(raw.path);
      return ok({
        op,
        ...tab,
        name,
        value: value.slice(0, 4096),
        ...(domain ? { domain } : {}),
        ...(path ? { path } : {}),
        ...(expires !== undefined ? { expires } : {}),
        ...(typeof raw.httpOnly === 'boolean' ? { httpOnly: raw.httpOnly } : {}),
        ...(typeof raw.secure === 'boolean' ? { secure: raw.secure } : {}),
        ...(sameSite ? { sameSite } : {}),
      });
    }
    case 'delete_cookie': {
      const name = s(raw.name);
      if (!name)
        return bad(
          'devtools delete_cookie requires name; clear every cookie with {"op":"clear_storage","kind":"cookies"}',
        );
      const domain = s(raw.domain);
      const path = s(raw.path);
      return ok({ op, ...tab, name, ...(domain ? { domain } : {}), ...(path ? { path } : {}) });
    }
    case 'set_storage':
    case 'remove_storage': {
      const k =
        s(raw.kind)
          ?.toLowerCase()
          .replace(/storage$/, '') ?? 'local';
      if (k !== 'local' && k !== 'session')
        return bad(`devtools ${op} kind must be local or session`);
      const key = rawStr(raw.key);
      if (!key) return bad(`devtools ${op} requires key`);
      if (op === 'remove_storage') return ok({ op, ...tab, kind: k, key });
      const value = rawStr(raw.value);
      if (value === undefined) return bad('devtools set_storage requires value');
      if (value.length > 1_000_000)
        return bad('devtools set_storage value is over 1,000,000 characters');
      return ok({ op, ...tab, kind: k, key, value });
    }
    case 'clear_storage': {
      const kinds: Array<'cookies' | 'local' | 'session' | 'all'> = [];
      const list = asList(raw.kind ?? raw.kinds);
      for (const k of list.length ? list : ['all']) {
        let t = typeof k === 'string' ? k.trim().toLowerCase() : '';
        if (t === 'cookie') t = 'cookies';
        if (t === 'localstorage') t = 'local';
        if (t === 'sessionstorage') t = 'session';
        if (t === 'site' || t === 'sitedata') t = 'all';
        if (t !== 'cookies' && t !== 'local' && t !== 'session' && t !== 'all') {
          return bad('devtools clear_storage kind must be cookies, local, session or all');
        }
        if (!kinds.includes(t)) kinds.push(t);
      }
      return ok({ op, ...tab, kinds });
    }
    case 'intercept': {
      // Already parsed: the rule's fields are under `rule`.
      const rule = parseRule(
        raw.rule && typeof raw.rule === 'object' && !Array.isArray(raw.rule)
          ? (raw.rule as Record<string, unknown>)
          : raw,
      );
      return typeof rule === 'string' ? bad(rule) : ok({ op, ...tab, rule });
    }
    case 'intercept_list':
      return ok({ op, ...tab });
    case 'frames': {
      const frame = s(raw.frame);
      return ok({ op, ...tab, ...(frame ? { frame } : {}) });
    }
    case 'bypass_service_worker': {
      const on = raw.on ?? raw.bypass ?? raw.enabled;
      if (on !== undefined && typeof on !== 'boolean')
        return bad('devtools bypass_service_worker on must be true or false');
      return ok({ op, ...tab, on: on !== false });
    }
    case 'intercept_remove': {
      const id = raw.all === true ? 'all' : s(raw.id ?? raw.rule);
      if (!id)
        return bad('devtools intercept_remove requires id (from intercept_list) or "all": true');
      return ok({ op, ...tab, id: id.toLowerCase() === 'all' ? 'all' : id });
    }
    case 'throttle': {
      const network = nullable(raw, 'network', errs(parseNetwork));
      if (isErr(network)) return bad(`devtools throttle: ${network.error}`);
      // Already parsed: `cpuRate` (null for none).
      const cpuRaw = 'cpuRate' in raw && !('cpu' in raw) ? { cpu: raw.cpuRate } : raw;
      const cpu = nullable(cpuRaw, 'cpu', (v) => {
        const r = n(v);
        if (r === undefined || r < 1)
          return { error: 'cpu must be a slowdown rate of 1 or more (4 = four times slower)' };
        return Math.min(r, CPU_THROTTLE_MAX_RATE);
      });
      if (isErr(cpu)) return bad(`devtools throttle: ${cpu.error}`);
      if (network === undefined && cpu === undefined) {
        return bad(
          'devtools throttle needs network (slow3g, fast3g, 4g, offline, none or {latency,download,upload}) or cpu (a rate, 1 for none)',
        );
      }
      return ok({
        op,
        ...tab,
        ...(network !== undefined ? { network } : {}),
        ...(cpu !== undefined ? { cpuRate: cpu === 1 ? null : cpu } : {}),
      });
    }
    case 'emulate': {
      const out: Extract<DevtoolsControlAction, { op: 'emulate' }> = { op, ...tab };
      if (raw.reset === true) out.reset = true;
      const device = nullable(raw, 'device', (v) => {
        const key = typeof v === 'string' ? v.trim().toLowerCase().replace(/\s+/g, '-') : '';
        return DEVICE_PRESETS[key]
          ? key
          : { error: `device must be one of ${Object.keys(DEVICE_PRESETS).join(', ')}` };
      });
      if (isErr(device)) return bad(`devtools emulate: ${device.error}`);
      if (device !== undefined) out.device = device;
      const viewport = nullable(raw, 'viewport', errs(parseViewport));
      if (isErr(viewport)) return bad(`devtools emulate: ${viewport.error}`);
      if (viewport !== undefined) out.viewport = viewport;
      const ua = nullable(raw, 'userAgent', (v) => {
        const t = rawStr(v);
        return t && t.length <= 1000 && !/[\r\n]/.test(t)
          ? t
          : { error: 'userAgent must be one line of text' };
      });
      if (isErr(ua)) return bad(`devtools emulate: ${ua.error}`);
      if (ua !== undefined) out.userAgent = ua;
      if ('touch' in raw) out.touch = raw.touch === null ? null : raw.touch === true;
      const locale = nullable(raw, 'locale', (v) => {
        const t = s(v);
        return t && /^[A-Za-z]{2,3}([_-][A-Za-z0-9]{2,8})*$/.test(t)
          ? t.replace('_', '-')
          : { error: 'locale must be a language tag such as fr-FR' };
      });
      if (isErr(locale)) return bad(`devtools emulate: ${locale.error}`);
      if (locale !== undefined) out.locale = locale;
      const timezone = nullable(raw, 'timezone', (v) => {
        const t = s(v);
        return t && /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/.test(t)
          ? t
          : { error: 'timezone must be an IANA name such as Europe/Paris' };
      });
      if (isErr(timezone)) return bad(`devtools emulate: ${timezone.error}`);
      if (timezone !== undefined) out.timezone = timezone;
      const geo = nullable(raw, 'geolocation', errs(parseGeo));
      if (isErr(geo)) return bad(`devtools emulate: ${geo.error}`);
      if (geo !== undefined) out.geolocation = geo;
      if (Object.keys(out).length === 1 + Object.keys(tab).length) {
        return bad(
          'devtools emulate needs device, viewport, userAgent, touch, locale, timezone, geolocation or "reset": true (null clears one)',
        );
      }
      return ok(out);
    }
    case 'clear_cache':
    case 'status':
    case 'reset':
      return ok({ op, ...tab });
  }
  return bad(`devtools op ${op as string} is not supported`);
}

// ------------------------------------------------------------- results

/** A JavaScript value read back from the page, cut to the requested size. */
export interface DevtoolsEvaluateValue {
  /** typeof, or `node`, `array`, `null`, `promise` (an unawaited one). */
  type: string;
  /** JSON for data, the description for nodes and functions. */
  text: string;
  /** Characters before the cut. */
  chars: number;
  truncated: boolean;
}

export interface DevtoolsEvaluateError {
  message: string;
  stack: string | null;
  line: number | null;
  column: number | null;
}

export interface DevtoolsControlData {
  op: DevtoolsControlOp;
  /** What was done and to what: `Clicked button "Save" (#save)`. */
  summary: string;
  /** Further lines for the observation. */
  details?: string[];
  /** The page after the op. */
  page?: { url: string; title: string; navigated: boolean; loading: boolean };
  /** A JavaScript dialog that is open now; ops wait on it. */
  dialog?: DevtoolsDialogInfo | null;
  /** Dialogs the op's default policy or argument answered. */
  dialogsHandled?: Array<DevtoolsDialogInfo & { accepted: boolean }>;
  value?: DevtoolsEvaluateValue;
  exception?: DevtoolsEvaluateError;
  status?: DevtoolsControlStatus;
  /** For `frames`: the tab's frames, page first. */
  frames?: DevtoolsFrameInfo[];
  /** For `evaluate` in a frame: the frame it ran in. */
  frame?: DevtoolsFrameInfo;
  /** For new_tab and switch_tab: the tab the agent works in now. */
  tab?: DevtoolsTabInfo;
  /**
   * The page now waits for the person (a sign-in form or a CAPTCHA), in a
   * browser that hands these to them: their own Chrome.
   */
  handoff?: 'sign_in' | 'captcha';
}

/** What a tab's emulation overrides are, in words ("none" when there are none). */
export function emulationText(e: EmulationState): string {
  const emu = [
    e.device ? `device ${DEVICE_PRESETS[e.device]?.label ?? e.device}` : null,
    e.viewport && !e.device
      ? `viewport ${e.viewport.width}x${e.viewport.height}@${e.viewport.deviceScaleFactor}x${e.viewport.mobile ? ' mobile' : ''}`
      : null,
    e.userAgent !== undefined && !e.device
      ? `user agent ${e.userAgent.length > 60 ? `${e.userAgent.slice(0, 60)}…` : e.userAgent}`
      : null,
    e.touch !== undefined && !e.device ? `touch ${e.touch ? 'on' : 'off'}` : null,
    e.locale ? `locale ${e.locale}` : null,
    e.timezone ? `time zone ${e.timezone}` : null,
    e.geolocation ? `geolocation ${e.geolocation.latitude},${e.geolocation.longitude}` : null,
  ].filter(Boolean);
  return emu.length ? emu.join(', ') : 'none';
}

/** What a tab's throttling is, in words ("none" when there is none). */
export function throttleText(t: ThrottleState): string {
  const net = t.network;
  const thr = [
    net
      ? `network ${net.preset ? (NETWORK_PRESETS[net.preset]?.label ?? net.preset) : `custom (latency ${net.latency} ms)`}`
      : null,
    t.cpuRate ? `CPU ${t.cpuRate}x` : null,
  ].filter(Boolean);
  return thr.length ? thr.join(', ') : 'none';
}

// ------------------------------------------------------------- frames

export interface DevtoolsFrameInfo {
  /** The protocol frame id; pass it as evaluate's `frame`. */
  id: string;
  parentId: string | null;
  url: string;
  /** The frame document's security origin; null when unknown or opaque. */
  origin: string | null;
  name?: string;
  /** In a process of its own (a child target session), not the page's. */
  outOfProcess: boolean;
}

/**
 * The frame an evaluate `frame` argument names when it is not a CSS
 * selector: an exact frame id, or `url:` and a substring or `*` glob of
 * the frame's URL (the first match, page order). `selector` when the
 * argument should be looked up in the page as a selector; null when an id
 * or URL form matched nothing.
 */
export function resolveFrameRef(
  frames: readonly DevtoolsFrameInfo[],
  ref: string,
): DevtoolsFrameInfo | 'selector' | null {
  const byId = frames.find((f) => f.id === ref);
  if (byId) return byId;
  const m = /^url:\s*(.+)$/i.exec(ref);
  if (m) {
    const want = m[1].trim();
    const children = frames.filter((f) => f.parentId !== null);
    return (
      children.find((f) =>
        want.includes('*') ? interceptUrlMatches(want, f.url) : f.url.includes(want),
      ) ?? null
    );
  }
  // A frame id is 32 hex digits; anything else is a selector.
  return /^[0-9A-F]{32}$/i.test(ref) ? null : 'selector';
}

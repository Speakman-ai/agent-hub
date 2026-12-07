/**
 * The page-driving half of the `devtools` control ops, shared by the browsers
 * that run them over the DevTools protocol: the desktop app's Code mode debug
 * browser (electron/debug-browser-control.ts) and the Agent Hub Chrome
 * extension (chrome-extension/src/control.ts).
 *
 * Nothing here knows how a browser is reached. Each browser hands in a
 * `ControlPage`: how to run a helper script in the page's isolated world
 * (shared/utils/devtoolsPageScripts.ts), how to send input, how to wait for
 * a navigation, and its clock. The op bodies (finding a target and waiting
 * until it can take input, clicking, typing, choosing an option, pressing
 * keys, scrolling, waiting for a condition) and their error messages are the
 * same in both, as are the turn-taking rule and the protocol events of key
 * and mouse input.
 */
import {
  CONTROL_DEFAULT_TIMEOUT_MS,
  TYPE_KEY_BY_KEY_CHARS,
  interceptUrlMatches,
  keyDefinition,
  modifierBits,
  shiftedKey,
  type DevtoolsControlAction,
  type DevtoolsControlData,
  type DevtoolsDialogInfo,
  type DialogPolicy,
  type KeyChord,
} from './devtoolsControl.js';
import type { DevtoolsErrorCode } from './devtoolsTool.js';
import {
  FOCUSED_NODE,
  FOCUSED_SECRET,
  FOCUS_FRAME,
  POINT_FRAME,
  POINT_NODE,
  ACTIVE_ELEMENT,
  CHECKED_STATE,
  FIELD_INFO,
  FOCUS_ELEMENT,
  MASK_SECRET_FIELD,
  READ_FIELD,
  READY_STATE,
  RESOLVE_TARGET,
  SCROLL_POSITION,
  SCROLL_TO_EDGE,
  SELECT_OPTIONS,
} from './devtoolsPageScripts.js';

/** The person's input this recent means they are using the tab. */
export const HUMAN_IDLE_MS = 1500;
/** How long an op waits for the person to stop before it is refused. */
export const HUMAN_WAIT_MS = 3000;
export const CONTROL_POLL_MS = 100;
export const NETWORK_IDLE_MS = 500;

/** An op that cannot go on; `code` and `message` are the agent's answer. */
export class ControlError extends Error {
  constructor(
    readonly code: DevtoolsErrorCode,
    message: string,
  ) {
    super(message);
  }
}

// ------------------------------------------------------------ turn-taking

/**
 * The busy refusal while the person uses the tab. `where` names where they
 * are using it: "in the Browser view", "in their Chrome".
 */
export function humanBusyMessage(where: string): string {
  return `The human is using this tab right now (clicking or typing ${where}), so the agent did not act. Wait for them to finish, or ask in chat.`;
}

/**
 * Wait until the person has not touched the tab for `idleMs`, or refuse as
 * busy at `deadline`. `lastInput` is when they last clicked, typed or
 * scrolled in it (0 when never).
 */
export async function waitForHumanIdle(opts: {
  lastInput: () => number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  idleMs: number;
  deadline: number;
  where: string;
}): Promise<void> {
  for (;;) {
    const quietFor = opts.now() - opts.lastInput();
    if (quietFor >= opts.idleMs) return;
    if (opts.now() >= opts.deadline) throw new ControlError('busy', humanBusyMessage(opts.where));
    await opts.sleep(Math.min(CONTROL_POLL_MS * 2, opts.idleMs - quietFor + 10));
  }
}

// ------------------------------------------------------------ dialogs and waits

/** The default answer to a dialog: alerts and leave-page prompts go through; questions wait for the agent. */
export function dialogAnswer(
  dialog: DevtoolsDialogInfo,
  policy: DialogPolicy | undefined,
): boolean | null {
  if (policy === 'accept') return true;
  if (policy === 'dismiss') return false;
  if (policy === 'leave') return null;
  return dialog.type === 'alert' || dialog.type === 'beforeunload' ? true : null;
}

/** Whether a URL matches a `wait` url: a glob with `*`, else a substring. */
export function waitUrlMatches(want: string, url: string): boolean {
  return want.includes('*') ? interceptUrlMatches(want, url) : url.includes(want);
}

// ------------------------------------------------------------ input events

/** The key events of one chord, in order. */
export function chordEvents(chord: KeyChord): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  let bits = 0;
  for (const m of chord.modifiers) {
    const def = keyDefinition(m)!;
    bits |= modifierBits([m]);
    events.push({
      type: 'rawKeyDown',
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      modifiers: bits,
      location: def.location ?? 0,
    });
  }
  const k = chord.key;
  // With Shift held the key is its shifted form on the keyboard (1 gives !).
  const shifted = chord.modifiers.includes('Shift') ? shiftedKey(k) : k;
  // Shortcuts (Control, Alt or Meta held) type no text.
  const typesText = !!shifted.text && !chord.modifiers.some((m) => m !== 'Shift');
  const text = typesText ? shifted.text : undefined;
  const base = {
    key: shifted.key,
    code: k.code,
    windowsVirtualKeyCode: k.keyCode,
    modifiers: bits,
    ...(k.location ? { location: k.location } : {}),
  };
  events.push({
    type: text ? 'keyDown' : 'rawKeyDown',
    ...base,
    ...(text ? { text, unmodifiedText: text } : {}),
  });
  events.push({ type: 'keyUp', ...base });
  for (const m of [...chord.modifiers].reverse()) {
    const def = keyDefinition(m)!;
    bits &= ~modifierBits([m]);
    events.push({
      type: 'keyUp',
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      modifiers: bits,
      location: def.location ?? 0,
    });
  }
  return events;
}

/**
 * How text is typed: key by key for short text, so pages that listen to
 * keydown see each key; characters without a key (accents, emoji) and long
 * text go in as inserted text.
 */
export function typingSteps(
  text: string,
): Array<{ keys: Array<Record<string, unknown>> } | { insert: string }> {
  if (text.length > TYPE_KEY_BY_KEY_CHARS) return [{ insert: text }];
  const steps: Array<{ keys: Array<Record<string, unknown>> } | { insert: string }> = [];
  for (const ch of Array.from(text)) {
    const def = ch === '\n' ? keyDefinition('Enter') : keyDefinition(ch);
    if (def && def.code) {
      const base = { key: def.key, code: def.code, windowsVirtualKeyCode: def.keyCode };
      const typed = def.text ?? ch;
      steps.push({
        keys: [
          { type: 'keyDown', ...base, text: typed, unmodifiedText: typed },
          { type: 'keyUp', ...base },
        ],
      });
    } else {
      const last = steps[steps.length - 1];
      if (last && 'insert' in last) last.insert += ch;
      else steps.push({ insert: ch });
    }
  }
  return steps;
}

/** The mouse events of a click at a point, in order. */
export function clickEvents(
  x: number,
  y: number,
  a: { button: 'left' | 'right' | 'middle'; clickCount: number; modifiers: KeyChord['modifiers'] },
): Array<Record<string, unknown>> {
  const modifiers = modifierBits(a.modifiers);
  const buttons = a.button === 'left' ? 1 : a.button === 'right' ? 2 : 4;
  const events: Array<Record<string, unknown>> = [{ type: 'mouseMoved', x, y, modifiers }];
  for (let i = 1; i <= a.clickCount; i++) {
    events.push(
      { type: 'mousePressed', x, y, button: a.button, buttons, clickCount: i, modifiers },
      { type: 'mouseReleased', x, y, button: a.button, buttons: 0, clickCount: i, modifiers },
    );
  }
  return events;
}

/** Input to a page over the protocol. */
export interface CdpInput {
  mouse(params: Record<string, unknown>): Promise<void>;
  keys(events: Array<Record<string, unknown>>): Promise<void>;
  /** Text with no key events (characters without a key, long text). */
  insert(text: string): Promise<void>;
  typeText(text: string): Promise<void>;
  clickAt(x: number, y: number, a: Parameters<typeof clickEvents>[2]): Promise<void>;
  wheel(x: number, y: number, dx: number, dy: number): Promise<void>;
}

/**
 * Input over a protocol `send`. `beforeInput` runs before every event (with
 * the pointer's point for mouse events): the browser's chance to refuse
 * input that would land somewhere the server did not check.
 * `beforeKeyboard` runs before every keyboard event and every inserted
 * text, whichever op sends it and whatever the key (Backspace and paste
 * change a field as much as a letter does): the browser's chance to refuse
 * keyboard input for the element focused at that moment, since a key or
 * the page itself can move focus between events. When given, it replaces
 * `beforeInput` for keyboard events and must judge where they land too.
 */
export function createCdpInput(io: {
  send(method: string, params: Record<string, unknown>): Promise<unknown>;
  beforeInput?(point?: { x: number; y: number }): Promise<void>;
  beforeKeyboard?(): Promise<void>;
}): CdpInput {
  const before = io.beforeInput ?? (async () => {});
  // A browser's keyboard check covers where the key lands as well, so it replaces `beforeInput` for keys.
  const keyboardCheck = io.beforeKeyboard ? () => io.beforeKeyboard!() : () => before();
  const mouse = async (params: Record<string, unknown>) => {
    await before({ x: Number(params.x), y: Number(params.y) });
    await io.send('Input.dispatchMouseEvent', params);
  };
  const keys = async (events: Array<Record<string, unknown>>) => {
    for (const e of events) {
      await keyboardCheck();
      await io.send('Input.dispatchKeyEvent', e);
    }
  };
  const insert = async (text: string) => {
    await keyboardCheck();
    await io.send('Input.insertText', { text });
  };
  return {
    mouse,
    keys,
    insert,
    async typeText(text) {
      for (const step of typingSteps(text)) {
        if ('insert' in step) await insert(step.insert);
        else await keys(step.keys);
      }
    },
    async clickAt(x, y, a) {
      for (const e of clickEvents(x, y, a)) await mouse(e);
    },
    async wheel(x, y, dx, dy) {
      await mouse({ type: 'mouseWheel', x, y, deltaX: dx, deltaY: dy });
    },
  };
}

// ------------------------------------------------------------ where input lands

const FRAME_TAGS = new Set(['IFRAME', 'FRAME', 'OBJECT', 'EMBED']);

function isSecretInput(attrs: string[]): boolean {
  let type = '';
  let ac = '';
  for (let i = 0; i + 1 < attrs.length; i += 2) {
    const name = attrs[i].toLowerCase();
    if (name === 'type') type = attrs[i + 1].toLowerCase();
    if (name === 'autocomplete') ac = attrs[i + 1].toLowerCase();
  }
  return (
    type === 'password' || /(^|\s)(current-password|new-password|one-time-code)(\s|$)/.test(ac)
  );
}

/** A node as DOM.describeNode (depth -1, pierce) returns it, as far as this reads it. */
export interface DescribedNode {
  nodeName?: string;
  attributes?: string[];
  children?: DescribedNode[];
  shadowRoots?: Array<DescribedNode & { shadowRootType?: string }>;
}

/**
 * What a closed shadow root under `node` holds that page script cannot see:
 * an embedded frame (input there goes to a document nobody checked), or a
 * password or one-time-code field. Open roots are left to page script.
 */
export function closedShadowRisk(node: DescribedNode | undefined): {
  frame: boolean;
  secret: boolean;
} {
  const risk = { frame: false, secret: false };
  let seen = 0;
  const walk = (n: DescribedNode | undefined, closed: boolean) => {
    if (!n || ++seen > 20_000) return;
    if (closed) {
      const name = String(n.nodeName ?? '').toUpperCase();
      if (FRAME_TAGS.has(name)) risk.frame = true;
      if (name === 'INPUT' && isSecretInput(n.attributes ?? [])) risk.secret = true;
    }
    for (const r of n.shadowRoots ?? []) walk(r, closed || r.shadowRootType === 'closed');
    for (const c of n.children ?? []) walk(c, closed);
  };
  walk(node, false);
  if (seen > 20_000) risk.frame = true;
  return risk;
}

/** How a browser looks at a page for `inputTarget`. */
export interface InputProbe {
  /** A page script in the isolated world: its value, or the remote object with `byValue: false`. */
  call(fn: string, args: unknown[], opts?: { byValue?: boolean }): Promise<any>;
  /** A protocol command on the page. */
  send(method: string, params: Record<string, unknown>): Promise<any>;
}

export interface InputTarget {
  /** Input would land in a document nobody checked (named); null when it lands in the checked one. */
  frame: string | null;
  /** Keyboard input goes to a password or one-time-code field; null when that cannot be told. */
  secret: boolean | null;
}

/**
 * Where input would land: pointer input at `point`, keyboard input when
 * absent. Page script follows open shadow roots and reachable frames (one
 * resolver for both, shared/utils/devtoolsPageScripts.ts); what it cannot
 * see, a closed shadow root on any element, is read over the protocol
 * (DOM.describeNode with pierce). Anything that cannot be read counts as
 * landing somewhere unchecked. `secrets` also judges the focused field.
 */
export async function inputTarget(
  probe: InputProbe,
  point?: { x: number; y: number },
  opts: { secrets?: boolean } = {},
): Promise<InputTarget> {
  const landing = point
    ? await probe.call(POINT_FRAME, [point.x, point.y])
    : await probe.call(FOCUS_FRAME, []);
  if (!landing?.ok) return { frame: String(landing?.frame ?? 'unknown'), secret: null };
  let secret: boolean | null = false;
  if (opts.secrets && !point) {
    const r = await probe.call(FOCUSED_SECRET, []);
    secret = r?.secret === true ? true : r?.secret === false ? false : null;
    if (secret === null) return { frame: null, secret: null };
  }
  const node = point
    ? await probe.call(POINT_NODE, [point.x, point.y], { byValue: false })
    : await probe.call(FOCUSED_NODE, [], { byValue: false });
  const objectId = typeof node?.objectId === 'string' ? node.objectId : null;
  if (!objectId) return { frame: null, secret };
  let described: { node?: DescribedNode } | undefined;
  try {
    described = await probe.send('DOM.describeNode', { objectId, depth: -1, pierce: true });
  } catch {
    return { frame: 'a web component the agent could not inspect', secret: null };
  }
  const risk = closedShadowRisk(described?.node);
  if (risk.frame) return { frame: 'an embedded frame inside a closed web component', secret: null };
  if (risk.secret) return { frame: null, secret: true };
  return { frame: null, secret };
}

/** The refusal when input would land in a document nobody checked. */
export function unlandedInputError(point: boolean, frame: string): ControlError {
  return new ControlError(
    'refused',
    `The ${point ? 'pointer' : 'keyboard'} input would land in a frame from another site (${frame}), which the site policy was not checked for, so nothing was sent there. Open that site in its own tab to act on it, or ask the human.`,
  );
}

// ------------------------------------------------------------ targets

export interface TargetInfo {
  found: boolean;
  count: number;
  desc?: string;
  visible?: boolean;
  enabled?: boolean;
  editable?: boolean;
  readonly?: boolean;
  stable?: boolean;
  covered?: string | null;
  center?: { x: number; y: number };
  tag?: string;
  inputType?: string | null;
  invalid?: string | null;
  outOfRange?: boolean;
  nearest?: string[];
}

export interface TargetNeed {
  enabled?: boolean;
  uncovered?: boolean;
  editable?: boolean;
  /**
   * The op acts on the element through the DOM, not the pointer (a file
   * input, a native select): being in the document is enough, hidden or not.
   */
  attachedOnly?: boolean;
}

export function targetReady(info: TargetInfo, need: TargetNeed): boolean {
  return (
    info.found &&
    (!!need.attachedOnly || (!!info.visible && !!info.stable)) &&
    (!need.enabled || !!info.enabled) &&
    (!need.uncovered || !info.covered) &&
    (!need.editable || (!!info.editable && !info.readonly))
  );
}

function cutText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Why a target never became ready, as the agent's error. */
export function targetError(
  info: TargetInfo,
  target: string,
  index: number | undefined,
  need: TargetNeed,
  timeoutMs: number,
): ControlError {
  const shown = JSON.stringify(target);
  if (!info.found) {
    const near = info.nearest?.length ? ` Nearest: ${info.nearest.join('; ')}.` : '';
    const why = info.invalid
      ? ` (not valid as CSS or XPath: ${cutText(info.invalid, 120)}; matched as text)`
      : '';
    return new ControlError(
      'no_match',
      info.outOfRange
        ? `${shown} matches fewer elements than index ${index}.${near}`
        : `No element matches ${shown}${why}.${near} Use CSS, XPath (//…) or the element's visible text, or read the page with {"op":"accessibility"}.`,
    );
  }
  const desc = info.desc ?? shown;
  const reason =
    !need.attachedOnly && !info.visible
      ? 'it is not visible (hidden, display:none or zero size)'
      : !need.attachedOnly && !info.stable
        ? 'it kept moving (an animation)'
        : need.enabled && !info.enabled
          ? 'it is disabled'
          : need.uncovered && info.covered
            ? `another element covers it: ${info.covered}`
            : need.editable && info.readonly
              ? 'it is read-only'
              : need.editable && !info.editable
                ? 'it is not a text field'
                : 'it did not become ready';
  return new ControlError(
    'not_interactable',
    `${desc} matched, but the agent cannot act on it: ${reason}. Waited ${timeoutMs} ms.`,
  );
}

// ------------------------------------------------------------ the page

/** One tab, as the shared op bodies drive it. */
export interface ControlPage {
  /**
   * Run a helper script in the page's isolated world, or on an element
   * (`objectId`); the value, or the remote object with `byValue: false`.
   */
  call(fn: string, args: unknown[], opts?: { byValue?: boolean; objectId?: string }): Promise<any>;
  /** The element a target names, as a remote object id. */
  element(target: string, index?: number): Promise<string>;
  /** Let go of the remote objects the op took. */
  release(): Promise<void>;
  input: CdpInput;
  /** Refuse when keyboard input would not land in the checked document. */
  assertInputLands(): Promise<void>;
  /** After input: give a navigation it started a moment to begin, then to load. */
  settle(): Promise<void>;
  sleep(ms: number): Promise<void>;
  now(): number;
  /** `ms`, cut to what the op has left. */
  budget(ms: number): number;
  /** What the op has left. */
  remaining(): number;
  viewportCenter(): Promise<{ x: number; y: number }>;
  url(): string;
  isLoading(): boolean;
  /** Requests open now and the newest request seen, for `networkidle`. */
  networkActivity?(): { open: number; lastId: number };
}

/**
 * Wait until the target is there, visible, stable and (for input) enabled
 * and not covered, scrolled into view. Throws an actionable error when the
 * time runs out.
 */
export async function waitTarget(
  page: ControlPage,
  target: string,
  index: number | undefined,
  timeoutMs: number,
  need: TargetNeed,
): Promise<TargetInfo> {
  const deadline = page.now() + page.budget(Math.max(timeoutMs, 0));
  let info: TargetInfo = { found: false, count: 0 };
  for (;;) {
    info = (await page.call(RESOLVE_TARGET, [target, index ?? 0, 'info', true])) ?? info;
    if (targetReady(info, need)) return info;
    if (page.now() >= deadline) break;
    await page.sleep(CONTROL_POLL_MS);
  }
  throw targetError(info, target, index, need, timeoutMs);
}

/** The control ops whose body is shared. */
export const PAGE_INPUT_OPS = [
  'click',
  'hover',
  'type',
  'select',
  'press',
  'scroll',
  'wait',
] as const;
export type PageInputOp = (typeof PAGE_INPUT_OPS)[number];

export function isPageInputOp(op: string): op is PageInputOp {
  return (PAGE_INPUT_OPS as readonly string[]).includes(op);
}

/**
 * Run one of `PAGE_INPUT_OPS` on a page. `data` shapes the result (the page
 * after the op, dialogs handled) around its summary.
 */
export async function runPageInputOp(
  page: ControlPage,
  a: Extract<DevtoolsControlAction, { op: PageInputOp }>,
  data: (summary: string) => DevtoolsControlData,
): Promise<DevtoolsControlData> {
  switch (a.op) {
    case 'click': {
      const info = await waitTarget(
        page,
        a.target,
        a.index,
        a.timeoutMs ?? CONTROL_DEFAULT_TIMEOUT_MS,
        { enabled: true, uncovered: true },
      );
      const checkedNow = async (): Promise<boolean | null> => {
        const objectId = await page.element(a.target, a.index);
        const r = await page.call(CHECKED_STATE, [], { objectId });
        return typeof r?.checked === 'boolean' ? r.checked : null;
      };
      if (a.ensure) {
        const want = a.ensure === 'checked';
        const before = await checkedNow();
        if (before === null) {
          throw new ControlError(
            'not_interactable',
            `${info.desc} is not a checkbox, radio or switch, so it cannot be made ${a.ensure}.`,
          );
        }
        if (before === want) {
          await page.release();
          return data(`${info.desc} is already ${a.ensure}; not clicked.`);
        }
      }
      await page.input.clickAt(info.center!.x, info.center!.y, a);
      await page.settle();
      if (a.ensure) {
        const after = await checkedNow().catch(() => null);
        await page.release();
        if (after !== (a.ensure === 'checked')) {
          throw new ControlError('failed', `${info.desc} is not ${a.ensure} after the click.`);
        }
        return data(`Clicked ${info.desc}; it is ${a.ensure} now.`);
      }
      const verb =
        a.clickCount === 2 ? 'Double-clicked' : a.button === 'right' ? 'Right-clicked' : 'Clicked';
      return data(
        `${verb} ${info.desc}${info.count > 1 ? ` (match ${(a.index ?? 0) + 1} of ${info.count})` : ''}.`,
      );
    }
    case 'hover': {
      const info = await waitTarget(
        page,
        a.target,
        a.index,
        a.timeoutMs ?? CONTROL_DEFAULT_TIMEOUT_MS,
        { uncovered: true },
      );
      await page.input.mouse({ type: 'mouseMoved', x: info.center!.x, y: info.center!.y });
      await page.sleep(100);
      return data(`Hovered over ${info.desc}.`);
    }
    case 'type': {
      // One path with or without a target: find the field, focus it,
      // clear it unless appending, type, read it back.
      let desc: string;
      let objectId: string;
      if (a.target) {
        const info = await waitTarget(
          page,
          a.target,
          a.index,
          a.timeoutMs ?? CONTROL_DEFAULT_TIMEOUT_MS,
          { enabled: true, editable: true },
        );
        desc = info.desc ?? a.target;
        objectId = await page.element(a.target, a.index);
      } else {
        await page.assertInputLands();
        const active = await page.call(ACTIVE_ELEMENT, [], { byValue: false });
        if (!active?.objectId) {
          throw new ControlError(
            'not_interactable',
            'No text field has keyboard focus, so nothing was typed. Pass "target" (the field), or click it first.',
          );
        }
        objectId = active.objectId as string;
        const field = await page.call(FIELD_INFO, [], { objectId });
        desc = `the focused ${field?.desc ?? 'element'}`;
        if (!field?.editable || field.disabled || field.readonly) {
          throw new ControlError(
            'not_interactable',
            `${desc} does not take typed text (${field?.disabled ? 'disabled' : field?.readonly ? 'read-only' : 'not a text field'}), so nothing was typed. Use {"op":"press"} for keys.`,
          );
        }
      }
      if (a.secret) {
        // A held secret is masked before it is typed, so no screenshot of
        // the page shows it afterwards, even if the page reveals the field.
        const masked = await page.call(MASK_SECRET_FIELD, [], { objectId }).catch(() => null);
        if (!masked?.ok) {
          throw new ControlError(
            'failed',
            `${desc} could not be masked, so the held value was not typed into it.`,
          );
        }
      }
      // Replace selects what the field holds; append puts the caret at its end.
      const focus = await page.call(FOCUS_ELEMENT, [a.clear ? 'clear' : 'end'], { objectId });
      if (!focus?.focused) {
        throw new ControlError(
          'not_interactable',
          `${desc} did not take keyboard focus, so nothing was typed.`,
        );
      }
      if (a.clear && focus.had) {
        await page.input.keys(chordEvents({ modifiers: [], key: keyDefinition('Backspace')! }));
      }
      // A field that cannot place its caret from script (email, number
      // inputs) gets there with the End key.
      if (!a.clear && focus.atEnd === false) {
        await page.input.keys(chordEvents({ modifiers: [], key: keyDefinition('End')! }));
      }
      await page.input.typeText(a.text);
      let after = '';
      const v = await page.call(READ_FIELD, [], { objectId }).catch(() => null);
      if (v?.password || a.secret) after = ` The field holds ${v?.chars ?? 0} character(s).`;
      else if (v && typeof v.value === 'string') {
        after = ` The field now holds ${JSON.stringify(cutText(v.value, 120))}${v.chars > 120 ? ` (${v.chars} chars)` : ''}.`;
      }
      if (a.submit) {
        await page.input.keys(chordEvents({ modifiers: [], key: keyDefinition('Enter')! }));
      }
      await page.release();
      await page.settle();
      return data(
        `Typed ${a.text.length} character(s) into ${desc}${a.submit ? ' and pressed Enter' : ''}.${after}`,
      );
    }
    case 'select': {
      const info = await waitTarget(
        page,
        a.target,
        a.index,
        a.timeoutMs ?? CONTROL_DEFAULT_TIMEOUT_MS,
        { enabled: true, attachedOnly: true },
      );
      if (info.tag !== 'select') {
        throw new ControlError(
          'not_interactable',
          `${info.desc} is not a <select>. For a custom dropdown, click it, then click the option.`,
        );
      }
      const objectId = await page.element(a.target, a.index);
      const r = await page.call(SELECT_OPTIONS, [a.values, !!a.exact], { objectId });
      await page.release();
      if (!r?.ok) {
        throw new ControlError(
          'no_match',
          `${info.desc}: ${r?.error ?? 'could not choose'}.${r?.options ? ` Options: ${r.options.join('; ')}` : ''}`,
        );
      }
      await page.settle();
      return data(
        r.chosen.length
          ? `Selected ${r.chosen.map((c: string) => JSON.stringify(c)).join(', ')} in ${info.desc}.`
          : `Cleared the selection in ${info.desc}.`,
      );
    }
    case 'press': {
      let desc = '';
      if (a.target) {
        const info = await waitTarget(
          page,
          a.target,
          a.index,
          a.timeoutMs ?? CONTROL_DEFAULT_TIMEOUT_MS,
          { enabled: true },
        );
        const objectId = await page.element(a.target, a.index);
        const focus = await page.call(FOCUS_ELEMENT, ['keep'], { objectId });
        await page.release();
        // Keys go to whatever has focus: if the target did not take it,
        // they would land on another element (Enter submitting another form).
        if (!focus?.focused) {
          throw new ControlError(
            'not_interactable',
            `${info.desc} does not take keyboard focus, so no keys were sent. Target a focusable element (a field, button or link), or click it first.`,
          );
        }
        desc = ` in ${info.desc}`;
      }
      for (const chord of a.keys) await page.input.keys(chordEvents(chord));
      await page.settle();
      return data(`Pressed ${a.keyNames.join(', ')}${desc}.`);
    }
    case 'scroll': {
      const step = a.amount ?? 600;
      let point: { x: number; y: number };
      let what = 'the page';
      let objectId: string | undefined;
      if (a.target) {
        const info = await waitTarget(page, a.target, a.index, CONTROL_DEFAULT_TIMEOUT_MS, {});
        point = info.center!;
        what = info.desc ?? a.target;
        objectId = await page.element(a.target, a.index);
      } else point = await page.viewportCenter();
      if (a.direction === 'top' || a.direction === 'bottom') {
        const pos = await page.call(SCROLL_TO_EDGE, [a.direction], objectId ? { objectId } : {});
        await page.release();
        return data(
          `Scrolled ${what} to the ${a.direction} (y ${pos?.y ?? '?'} of ${pos?.max ?? '?'}).`,
        );
      }
      const dx = a.direction === 'left' ? -step : a.direction === 'right' ? step : 0;
      const dy = a.direction === 'up' ? -step : a.direction === 'down' ? step : 0;
      await page.input.wheel(point.x, point.y, dx, dy);
      await page.sleep(150);
      const pos = await page
        .call(SCROLL_POSITION, [], objectId ? { objectId } : {})
        .catch(() => null);
      await page.release();
      return data(
        `Scrolled ${what} ${a.direction} by ${step}px${pos ? ` (y ${pos.y} of ${pos.maxY})` : ''}.`,
      );
    }
    case 'wait':
      return data(await waitForCondition(page, a));
  }
}

/** The `wait` op: until a condition holds, or a timeout error. */
export async function waitForCondition(
  page: ControlPage,
  a: Extract<DevtoolsControlAction, { op: 'wait' }>,
): Promise<string> {
  const deadline = page.now() + page.budget(a.timeoutMs);
  const timeout = (what: string) =>
    new ControlError(
      'timeout',
      `Waited ${a.timeoutMs} ms for ${what}; it did not happen. Raise "timeoutMs" (up to 25000) or check the page with {"op":"screenshot"}.`,
    );
  const w = a.for;
  switch (w.kind) {
    case 'time': {
      // Never report a wait it did not do: one longer than the op may still
      // take is refused up front, before anything waits.
      const allowed = Math.min(a.timeoutMs, page.remaining());
      if (w.ms > allowed) {
        throw new ControlError(
          'timeout',
          `A ${w.ms} ms wait does not fit: the op has ${Math.max(0, Math.floor(allowed))} ms left (its timeoutMs, or the op's time limit of about 27 s). Nothing was waited; use a shorter wait, or several.`,
        );
      }
      await page.sleep(w.ms);
      return `Waited ${w.ms} ms.`;
    }
    case 'load':
    case 'domcontentloaded': {
      for (;;) {
        const state = await page.call(READY_STATE, []).catch(() => 'loading');
        const done =
          w.kind === 'load' ? state === 'complete' && !page.isLoading() : state !== 'loading';
        if (done) return `The page reached ${w.kind === 'load' ? 'load' : 'DOMContentLoaded'}.`;
        if (page.now() >= deadline) throw timeout(w.kind);
        await page.sleep(CONTROL_POLL_MS);
      }
    }
    case 'networkidle': {
      const activity = page.networkActivity;
      if (!activity) throw new ControlError('failed', 'This browser cannot watch the network.');
      // The recorder's network buffer is the record of every request since
      // the tab was attached, so a request started before this op counts too.
      let quietSince = page.now();
      let seen = activity();
      for (;;) {
        const now = activity();
        if (now.open > 0 || now.lastId !== seen.lastId) quietSince = page.now();
        seen = now;
        if (now.open === 0 && page.now() - quietSince >= NETWORK_IDLE_MS) {
          return `The network was idle for ${NETWORK_IDLE_MS} ms.`;
        }
        if (page.now() >= deadline) {
          throw timeout(`the network to go idle (${now.open} request(s) still open)`);
        }
        await page.sleep(CONTROL_POLL_MS);
      }
    }
    case 'url':
      for (;;) {
        if (waitUrlMatches(w.url, page.url())) return `The URL matches ${JSON.stringify(w.url)}.`;
        if (page.now() >= deadline) throw timeout(`the URL to match ${JSON.stringify(w.url)}`);
        await page.sleep(CONTROL_POLL_MS);
      }
    case 'selector':
      for (;;) {
        const info = await page.call(RESOLVE_TARGET, [w.selector, 0, 'info', false]);
        const ok =
          w.state === 'hidden'
            ? !info?.found || !info.visible
            : w.state === 'attached'
              ? !!info?.found
              : !!(info?.found && info.visible);
        if (ok)
          return `${info?.desc ?? JSON.stringify(w.selector)} is ${w.state === 'hidden' ? 'hidden or gone' : w.state}.`;
        if (page.now() >= deadline) throw timeout(`${JSON.stringify(w.selector)} to be ${w.state}`);
        await page.sleep(CONTROL_POLL_MS);
      }
  }
}

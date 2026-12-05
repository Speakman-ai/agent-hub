/**
 * Recorded browser flows: a person's run-through in the debug browser saved
 * as named steps with stable selectors, which the agent can list, run, edit
 * and export as a Playwright test.
 *
 * "Flow" everywhere, so it is never mixed up with the capture recorder
 * (devtoolsRecorder.ts), which records console, errors and network.
 *
 * Flows are JSON files in the session folder under `FLOWS_DIR`, so they travel
 * with the repository and can be reviewed and edited as files. They never
 * hold a secret: a value typed into a password or other secret-looking field
 * is replaced by a named placeholder before it leaves the recorder, and the
 * runner asks for placeholder values when the flow runs.
 *
 * Plain TypeScript with no Zod and no runtime import of devtoolsTool.ts
 * (which imports this module): Electron main imports it.
 */
import { nameDict } from './nameDict.js';
import {
  CONTROL_MAX_TIMEOUT_MS,
  parseDevtoolsControlAction,
  type DevtoolsControlOp,
} from './devtoolsControl.js';
import {
  SECRET_PARAM_NAMES,
  SECRET_PARAM_PATTERN_SOURCE,
  isSecretParam,
} from './devtoolsCapture.js';

export const FLOW_SCHEMA_VERSION = 1;
/** Where flows live, relative to the session folder. */
export const FLOWS_DIR = '.agent-hub/flows';
export const FLOW_MAX_STEPS = 500;
/** Distinct placeholders one flow may ask for; a run asks for all of them at once. */
export const FLOW_MAX_PLACEHOLDERS = 50;
export const FLOW_NAME_MAX = 120;
/** Fallback selectors kept per target, after the primary one. */
export const FLOW_FALLBACKS = 2;
/** The longest wait step: one control op must finish within its own time limit. */
export const FLOW_WAIT_MAX_MS = CONTROL_MAX_TIMEOUT_MS - 1000;
/** Steps that replace a provisional click on their own field. */
const SUBSUMES: ReadonlySet<string> = new Set(['fill', 'select', 'check', 'uncheck', 'upload']);

/** A keyboard click this soon after a recorded Enter is that Enter's own effect. */
export const FLOW_KEY_CLICK_WINDOW_MS = 1000;
/** A navigation this soon after a page action is that action's result, not a step. */
export const FLOW_NAVIGATION_WINDOW_MS = 2500;

// ------------------------------------------------------------- schema

export type FlowSelector =
  | { kind: 'testid'; attr: string; value: string }
  | { kind: 'role'; role: string; name: string }
  | { kind: 'label'; value: string }
  | { kind: 'placeholder'; value: string }
  | { kind: 'id'; value: string }
  | { kind: 'name'; tag: string; value: string }
  | { kind: 'text'; value: string }
  | { kind: 'css'; value: string };

export const FLOW_SELECTOR_KINDS = [
  'testid',
  'role',
  'label',
  'placeholder',
  'id',
  'name',
  'text',
  'css',
] as const;

export interface FlowTarget {
  /** The primary selector first, then up to `FLOW_FALLBACKS` fallbacks. */
  selectors: FlowSelector[];
  /** The element as the person saw it (`button "Sign in"`), for context. */
  desc?: string;
}

/** How the person answered a confirm or prompt the step opened. */
export type FlowDialogAnswer = 'accept' | 'dismiss';
/** Steps that can open a dialog the person answered. */
const DIALOG_STEP_ACTIONS = new Set(['click', 'fill', 'select', 'check', 'uncheck', 'press']);

export type FlowStep =
  | { action: 'navigate'; url: string }
  | {
      action: 'click';
      target: FlowTarget;
      expectUrl?: string;
      popup?: boolean;
      dialog?: FlowDialogAnswer;
      /** Typed into the prompt the step opens, with dialog "accept". */
      dialogText?: string;
      /** A prompt's answer asked for at run time, never stored: a placeholder name. */
      dialogPlaceholder?: string;
      /** The origin of the page whose prompt the person answered, recorded by the app. */
      dialogSite?: string;
      /** The app's seal over (dialogPlaceholder, dialogSite); see `siteSeal`. */
      dialogSiteSeal?: string;
    }
  | {
      action: 'fill';
      target: FlowTarget;
      /** The typed value; absent when `placeholder` names it instead. */
      value?: string;
      /** A value the runner asks for (always the case for secret fields). */
      placeholder?: string;
      /** The origin of the page the person typed on, recorded by the app. */
      site?: string;
      /**
       * The desktop app's seal over (placeholder, site), made when the person
       * recorded the step. A stored secret is only typed on a sealed site.
       */
      siteSeal?: string;
      expectUrl?: string;
      dialog?: FlowDialogAnswer;
      /** Typed into the prompt the step opens, with dialog "accept". */
      dialogText?: string;
      /** A prompt's answer asked for at run time, never stored: a placeholder name. */
      dialogPlaceholder?: string;
      /** The origin of the page whose prompt the person answered, recorded by the app. */
      dialogSite?: string;
      /** The app's seal over (dialogPlaceholder, dialogSite); see `siteSeal`. */
      dialogSiteSeal?: string;
    }
  | {
      action: 'select';
      target: FlowTarget;
      /**
       * Options to choose. With `labels` (a recording), these are the exact
       * option values, which tell apart options that share a label; without
       * it, each matches an option's value or label, as the select op does.
       */
      values: string[];
      /** The chosen options' labels, for people; recorded with `values`. */
      labels?: string[];
      expectUrl?: string;
      dialog?: FlowDialogAnswer;
      /** Typed into the prompt the step opens, with dialog "accept". */
      dialogText?: string;
      /** A prompt's answer asked for at run time, never stored: a placeholder name. */
      dialogPlaceholder?: string;
      /** The origin of the page whose prompt the person answered, recorded by the app. */
      dialogSite?: string;
      /** The app's seal over (dialogPlaceholder, dialogSite); see `siteSeal`. */
      dialogSiteSeal?: string;
    }
  | {
      action: 'check' | 'uncheck';
      target: FlowTarget;
      dialog?: FlowDialogAnswer;
      dialogText?: string;
      /** A prompt's answer asked for at run time, never stored: a placeholder name. */
      dialogPlaceholder?: string;
      /** The origin of the page whose prompt the person answered, recorded by the app. */
      dialogSite?: string;
      /** The app's seal over (dialogPlaceholder, dialogSite); see `siteSeal`. */
      dialogSiteSeal?: string;
    }
  | {
      action: 'press';
      key: string;
      target?: FlowTarget;
      expectUrl?: string;
      popup?: boolean;
      dialog?: FlowDialogAnswer;
      /** Typed into the prompt the step opens, with dialog "accept". */
      dialogText?: string;
      /** A prompt's answer asked for at run time, never stored: a placeholder name. */
      dialogPlaceholder?: string;
      /** The origin of the page whose prompt the person answered, recorded by the app. */
      dialogSite?: string;
      /** The app's seal over (dialogPlaceholder, dialogSite); see `siteSeal`. */
      dialogSiteSeal?: string;
    }
  | { action: 'upload'; target: FlowTarget; files: string[] }
  | { action: 'wait'; url?: string; ms?: number };

export type FlowStepAction = FlowStep['action'];
export const FLOW_STEP_ACTIONS: readonly FlowStepAction[] = [
  'navigate',
  'click',
  'fill',
  'select',
  'check',
  'uncheck',
  'press',
  'upload',
  'wait',
];

export interface FlowFile {
  schemaVersion: number;
  name: string;
  description?: string;
  /** ISO time the flow was recorded. */
  recordedAt?: string;
  steps: FlowStep[];
  /** Where a run takes each placeholder's value from: names only, never a value. */
  sources?: Record<string, FlowSecretSource>;
}

/**
 * Where a placeholder's value comes from at run time. `field`: the field of
 * the credential request the run names with "credentials". `skill` and
 * `key`: a credential the session owner stored for that skill.
 */
export type FlowSecretSource = { field: string } | { skill: string; key: string };

const SKILL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CREDENTIAL_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const REQUEST_FIELD_RE = /^[A-Za-z0-9_.-]{1,64}$/;
/** A seal is base64url text. */
const SEAL_RE = /^[A-Za-z0-9_-]{16,128}$/;

/** One placeholder source, or the reason it is not one. */
export function checkFlowSecretSource(raw: unknown, where: string): FlowSecretSource | string {
  if (!isObj(raw)) return `${where}: a source is {"field":"…"} or {"skill":"…","key":"…"}`;
  const keys = Object.keys(raw).sort().join(',');
  if (keys === 'field') {
    return typeof raw.field === 'string' && REQUEST_FIELD_RE.test(raw.field)
      ? { field: raw.field }
      : `${where}: "field" must be a credential request field key`;
  }
  if (keys === 'key,skill') {
    if (typeof raw.skill !== 'string' || !SKILL_ID_RE.test(raw.skill))
      return `${where}: "skill" must be a skill id`;
    if (typeof raw.key !== 'string' || !CREDENTIAL_KEY_RE.test(raw.key))
      return `${where}: "key" must be a credential key the skill declares (like ACME_PASSWORD)`;
    return { skill: raw.skill, key: raw.key };
  }
  return `${where}: a source is {"field":"…"} or {"skill":"…","key":"…"}`;
}

/** Placeholder sources keyed by placeholder name; errors name each bad entry. */
export function checkFlowSecretSources(
  raw: unknown,
  where: string,
  errors: string[],
): Record<string, FlowSecretSource> | null {
  if (!isObj(raw)) {
    errors.push(`${where} must map placeholder names to sources`);
    return null;
  }
  const out = nameDict<FlowSecretSource>();
  const entries = Object.entries(raw);
  if (entries.length > FLOW_MAX_PLACEHOLDERS) {
    errors.push(`${where}: at most ${FLOW_MAX_PLACEHOLDERS} placeholders`);
    return null;
  }
  for (const [name, v] of entries) {
    if (!PLACEHOLDER_RE.test(name)) {
      errors.push(`${where}: ${JSON.stringify(name)} is not a placeholder name`);
      continue;
    }
    const src = checkFlowSecretSource(v, `${where}.${name}`);
    if (typeof src === 'string') errors.push(src);
    else out[name] = src;
  }
  return out;
}

/** How a source reads in a list: never a value, there is none. */
export function describeFlowSecretSource(src: FlowSecretSource): string {
  return 'field' in src
    ? `credential request field "${src.field}"`
    : `skill credential ${src.skill}/${src.key}`;
}

/** An http(s) origin, exactly as URL.origin writes it. */
export function isFlowSiteOrigin(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 2048) return false;
  try {
    const u = new URL(v);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.origin === v;
  } catch {
    return false;
  }
}

/**
 * How a placeholder's value is used: typed into a field, or given as the
 * answer to a page's prompt dialog. A seal is made for one use, so a fill's
 * seal copied onto a prompt step (or the other way round) does not check out.
 */
export type FlowSealUse = 'fill' | 'prompt';

/** The text the desktop app seals: the placeholder, the page's origin and the use. */
export function flowSiteSealInput(
  placeholder: string,
  site: string,
  use: FlowSealUse = 'fill',
): string {
  return `${use === 'prompt' ? 'agent-hub-flow-prompt' : 'agent-hub-flow-site'}\n${placeholder}\n${site}`;
}

/**
 * A site a stored secret may be typed on for one placeholder: the recorded
 * origin with its seal, and, when the run moved the flow's own origin to a
 * loopback `baseUrl`, that origin too.
 */
export interface FlowSiteBinding {
  site: string;
  seal: string;
  rebasedTo?: string;
  /** Set for a prompt answer; a fill otherwise. */
  use?: 'prompt';
}

/**
 * Per placeholder, the sites its uses were recorded on (a fill's page, or the
 * page whose prompt it answers). A placeholder with any use that has no
 * sealed site is listed in `unbound`: a stored secret is never sent for it.
 */
export function flowPlaceholderBindings(
  steps: readonly FlowStep[],
  flowOrigin: string | null,
  baseUrl: string | undefined,
  isLoopback: (origin: string) => boolean,
): { bindings: Record<string, FlowSiteBinding[]>; unbound: string[] } {
  const bindings = nameDict<FlowSiteBinding[]>();
  const unbound = new Set<string>();
  let rebased: string | null = null;
  if (baseUrl && flowOrigin) {
    try {
      const o = new URL(baseUrl).origin;
      if (isLoopback(o)) rebased = o;
    } catch {
      rebased = null;
    }
  }
  const use = (
    name: string,
    site: string | undefined,
    seal: string | undefined,
    kind: FlowSealUse,
  ) => {
    if (!site || !seal) {
      unbound.add(name);
      return;
    }
    const list = (bindings[name] ??= []);
    const prompt = kind === 'prompt';
    if (list.some((b) => b.site === site && b.seal === seal && (b.use === 'prompt') === prompt)) {
      return;
    }
    list.push({
      site,
      seal,
      ...(rebased && site === flowOrigin ? { rebasedTo: rebased } : {}),
      ...(prompt ? { use: 'prompt' as const } : {}),
    });
  };
  for (const s of steps) {
    if ('dialogPlaceholder' in s && s.dialogPlaceholder) {
      use(s.dialogPlaceholder, s.dialogSite, s.dialogSiteSeal, 'prompt');
    }
    if (s.action === 'fill' && s.placeholder) use(s.placeholder, s.site, s.siteSeal, 'fill');
  }
  for (const n of unbound) delete bindings[n];
  return { bindings, unbound: [...unbound] };
}

export interface FlowPlaceholder {
  name: string;
  /** The field it fills, for the prompt. */
  label: string;
  /** Typed into a secret-looking field: never shown, only asked for. */
  secret: boolean;
}

/** Keys a recorded flow presses as their own step; other keys are typing. */
export const FLOW_RECORDED_KEYS = ['Enter', 'Escape'] as const;

const PLACEHOLDER_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const KEY_RE = /^[A-Za-z0-9+]{1,40}$/;

// ------------------------------------------------------------- names

/** The file name a flow is saved under: lower case letters, digits and dashes. */
export function flowSlug(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  return slug || 'flow';
}

/** A placeholder name from a field's label or name: `Password` to `password`. */
export function placeholderName(base: string, taken: ReadonlySet<string>): string {
  let name = base
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  if (!/^[a-z]/.test(name)) name = name ? `value_${name}` : 'value';
  let out = name;
  for (let i = 2; taken.has(out); i++) out = `${name}_${i}`;
  return out;
}

/** The environment variable an exported test reads a placeholder from. */
export function placeholderEnvVar(name: string): string {
  return `FLOW_${name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
}

// ------------------------------------------------------------- validation

export type FlowParseResult = { ok: true; flow: FlowFile } | { ok: false; errors: string[] };

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function nonEmpty(v: unknown, max = 2000): v is string {
  return typeof v === 'string' && v.trim().length > 0 && v.length <= max;
}

function checkSelector(v: unknown, where: string, errors: string[]): FlowSelector | null {
  if (!isObj(v)) {
    errors.push(`${where}: a selector must be an object with "kind"`);
    return null;
  }
  const kind = v.kind;
  switch (kind) {
    case 'testid':
      if (!nonEmpty(v.attr, 100) || !/^data-[a-z0-9_-]+$/i.test(v.attr) || !nonEmpty(v.value)) {
        errors.push(`${where}: testid needs "attr" (a data- attribute) and "value"`);
        return null;
      }
      return { kind, attr: v.attr, value: v.value };
    case 'role':
      if (!nonEmpty(v.role, 40) || !/^[a-z]+$/.test(v.role) || !nonEmpty(v.name, 300)) {
        errors.push(`${where}: role needs "role" (lower case) and "name"`);
        return null;
      }
      return { kind, role: v.role, name: v.name };
    case 'name':
      if (!nonEmpty(v.tag, 40) || !/^[a-z][a-z0-9-]*$/.test(v.tag) || !nonEmpty(v.value, 300)) {
        errors.push(`${where}: name needs "tag" and "value"`);
        return null;
      }
      return { kind, tag: v.tag, value: v.value };
    case 'label':
    case 'placeholder':
    case 'id':
    case 'text':
    case 'css':
      if (!nonEmpty(v.value, kind === 'css' ? 1000 : 300)) {
        errors.push(`${where}: ${kind} needs a non-empty "value"`);
        return null;
      }
      return { kind, value: v.value };
    default:
      errors.push(
        `${where}: unknown selector kind ${JSON.stringify(kind)}; use ${FLOW_SELECTOR_KINDS.join(', ')}`,
      );
      return null;
  }
}

function checkTarget(v: unknown, where: string, errors: string[]): FlowTarget | null {
  if (!isObj(v) || !Array.isArray(v.selectors) || v.selectors.length === 0) {
    errors.push(`${where}: "target" needs a non-empty "selectors" list`);
    return null;
  }
  if (v.selectors.length > 1 + FLOW_FALLBACKS + 2) {
    errors.push(`${where}: at most ${1 + FLOW_FALLBACKS + 2} selectors per target`);
    return null;
  }
  const selectors: FlowSelector[] = [];
  for (const [i, s] of v.selectors.entries()) {
    const sel = checkSelector(s, `${where} selector ${i + 1}`, errors);
    if (!sel) return null;
    selectors.push(sel);
  }
  const out: FlowTarget = { selectors };
  if (nonEmpty(v.desc, 300)) out.desc = v.desc;
  return out;
}

function checkUrl(v: unknown): boolean {
  if (!nonEmpty(v, 8192)) return false;
  try {
    const u = new URL(v);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Control characters (U+0000 to U+001F, U+007F) and the line separators
 * U+2028 and U+2029, each replaced by `map`: they must never reach generated
 * source, a comment, a selector or a URL check as they are.
 */
export function mapUnsafeChars(v: string, map: (c: string) => string): string {
  let out = '';
  for (const c of v) {
    const n = c.charCodeAt(0);
    out += n < 0x20 || n === 0x7f || n === 0x2028 || n === 0x2029 ? map(c) : c;
  }
  return out;
}

function checkPath(v: unknown): boolean {
  return nonEmpty(v, 2048) && v.startsWith('/') && mapUnsafeChars(v, () => '') === v;
}

/** Validate one step; `where` names it in messages (`step 3`). */
export function checkFlowStep(raw: unknown, where: string, errors: string[]): FlowStep | null {
  let step = checkFlowStepShape(raw, where, errors);
  if (!step) return null;
  const dialog = isObj(raw) ? raw.dialog : undefined;
  if (dialog !== undefined) {
    if ((dialog !== 'accept' && dialog !== 'dismiss') || !DIALOG_STEP_ACTIONS.has(step.action)) {
      errors.push(
        `${where}: "dialog" is "accept" or "dismiss", on a click, fill, select, check, uncheck or press`,
      );
      return null;
    }
    step = { ...step, dialog } as FlowStep;
  }
  const dialogText = isObj(raw) ? raw.dialogText : undefined;
  if (dialogText !== undefined) {
    if (typeof dialogText !== 'string' || !('dialog' in step) || step.dialog !== 'accept') {
      errors.push(`${where}: "dialogText" is the prompt's text, with "dialog":"accept"`);
      return null;
    }
    step = { ...step, dialogText } as FlowStep;
  }
  const dialogPlaceholder = isObj(raw) ? raw.dialogPlaceholder : undefined;
  if (dialogPlaceholder !== undefined) {
    if (
      typeof dialogPlaceholder !== 'string' ||
      !PLACEHOLDER_RE.test(dialogPlaceholder) ||
      !('dialog' in step) ||
      step.dialog !== 'accept' ||
      dialogText !== undefined
    ) {
      errors.push(
        `${where}: "dialogPlaceholder" names the prompt's answer, with "dialog":"accept" and no "dialogText"`,
      );
      return null;
    }
    step = { ...step, dialogPlaceholder } as FlowStep;
  }
  const dialogSite = isObj(raw) ? raw.dialogSite : undefined;
  const dialogSiteSeal = isObj(raw) ? raw.dialogSiteSeal : undefined;
  if (dialogSite !== undefined || dialogSiteSeal !== undefined) {
    if (
      dialogPlaceholder === undefined ||
      !isFlowSiteOrigin(dialogSite) ||
      (dialogSiteSeal !== undefined &&
        (typeof dialogSiteSeal !== 'string' || !SEAL_RE.test(dialogSiteSeal)))
    ) {
      errors.push(
        `${where}: "dialogSite" is the origin of the page whose prompt "dialogPlaceholder" answers (with the app's "dialogSiteSeal")`,
      );
      return null;
    }
    step = {
      ...step,
      dialogSite,
      ...(dialogSiteSeal !== undefined ? { dialogSiteSeal } : {}),
    } as FlowStep;
  }
  // The step must also be one the control op takes, or replay could not run it.
  const problem = flowStepControlProblem(step);
  if (problem) {
    errors.push(`${where}: ${problem}`);
    return null;
  }
  return step;
}

function checkFlowStepShape(raw: unknown, where: string, errors: string[]): FlowStep | null {
  if (!isObj(raw)) {
    errors.push(`${where}: a step must be an object with "action"`);
    return null;
  }
  const action = raw.action;
  const target = () => checkTarget(raw.target, where, errors);
  const expect = (): string | undefined | null => {
    if (raw.expectUrl === undefined) return undefined;
    if (!checkPath(raw.expectUrl)) {
      errors.push(`${where}: "expectUrl" must be a route (path, query, fragment) starting with /`);
      return null;
    }
    return raw.expectUrl as string;
  };
  switch (action) {
    case 'navigate':
      if (!checkUrl(raw.url)) {
        errors.push(`${where}: navigate needs "url" (http or https)`);
        return null;
      }
      return { action, url: raw.url as string };
    case 'click': {
      const t = target();
      const e = expect();
      if (!t || e === null) return null;
      return {
        action,
        target: t,
        ...(e ? { expectUrl: e } : {}),
        ...(raw.popup === true ? { popup: true } : {}),
      };
    }
    case 'fill': {
      const t = target();
      const e = expect();
      if (!t || e === null) return null;
      const hasValue = raw.value !== undefined;
      const hasPh = raw.placeholder !== undefined;
      if (hasValue === hasPh) {
        errors.push(`${where}: fill needs exactly one of "value" or "placeholder"`);
        return null;
      }
      if (hasValue && (typeof raw.value !== 'string' || raw.value.length > 10_000)) {
        errors.push(`${where}: fill "value" must be a string`);
        return null;
      }
      if (hasPh && (typeof raw.placeholder !== 'string' || !PLACEHOLDER_RE.test(raw.placeholder))) {
        errors.push(
          `${where}: fill "placeholder" must be a name of letters, digits and underscores`,
        );
        return null;
      }
      if (raw.site !== undefined && !isFlowSiteOrigin(raw.site)) {
        errors.push(`${where}: fill "site" must be an origin like https://example.com`);
        return null;
      }
      if (
        raw.siteSeal !== undefined &&
        (typeof raw.siteSeal !== 'string' ||
          !SEAL_RE.test(raw.siteSeal) ||
          raw.site === undefined ||
          !hasPh)
      ) {
        errors.push(
          `${where}: fill "siteSeal" is the app's seal, on a placeholder fill with "site"`,
        );
        return null;
      }
      return {
        action,
        target: t,
        ...(hasValue ? { value: raw.value as string } : { placeholder: raw.placeholder as string }),
        ...(raw.site !== undefined ? { site: raw.site as string } : {}),
        ...(raw.siteSeal !== undefined ? { siteSeal: raw.siteSeal as string } : {}),
        ...(e ? { expectUrl: e } : {}),
      };
    }
    case 'select': {
      const t = target();
      const e = expect();
      if (!t || e === null) return null;
      const values = Array.isArray(raw.values) ? raw.values : [raw.values];
      // An empty list is the person clearing a multiple select.
      if (!Array.isArray(raw.values) && raw.values === undefined) {
        errors.push(`${where}: select needs "values", a list of option values or labels`);
        return null;
      }
      if (!values.every((x) => typeof x === 'string' && x.length <= 1000)) {
        errors.push(`${where}: select needs "values", a list of option values or labels`);
        return null;
      }
      let labels: string[] | undefined;
      if (raw.labels !== undefined) {
        if (
          !Array.isArray(raw.labels) ||
          raw.labels.length !== values.length ||
          !raw.labels.every((x) => typeof x === 'string' && x.length <= 1000)
        ) {
          errors.push(`${where}: select "labels" must list one label per value`);
          return null;
        }
        labels = raw.labels as string[];
      }
      return {
        action,
        target: t,
        values: values as string[],
        ...(labels ? { labels } : {}),
        ...(e ? { expectUrl: e } : {}),
      };
    }
    case 'check':
    case 'uncheck': {
      const t = target();
      return t ? { action, target: t } : null;
    }
    case 'press': {
      const e = expect();
      if (e === null) return null;
      if (typeof raw.key !== 'string' || !KEY_RE.test(raw.key)) {
        errors.push(`${where}: press needs "key" (Enter, Escape, Control+A)`);
        return null;
      }
      let t: FlowTarget | null | undefined;
      if (raw.target !== undefined) {
        t = target();
        if (!t) return null;
      }
      return {
        action,
        key: raw.key,
        ...(t ? { target: t } : {}),
        ...(e ? { expectUrl: e } : {}),
        ...(raw.popup === true ? { popup: true } : {}),
      };
    }
    case 'upload': {
      const t = target();
      if (!t) return null;
      const files = raw.files;
      if (
        !Array.isArray(files) ||
        !files.length ||
        !files.every((f) => nonEmpty(f, 1024) && !(f as string).includes('\0'))
      ) {
        errors.push(`${where}: upload needs "files", paths inside the session folder`);
        return null;
      }
      return { action, target: t, files: files as string[] };
    }
    case 'wait': {
      const url = raw.url;
      const ms = raw.ms;
      if (url !== undefined && !checkPath(url)) {
        errors.push(`${where}: wait "url" must be a route (path, query, fragment) starting with /`);
        return null;
      }
      if (
        ms !== undefined &&
        !(typeof ms === 'number' && Number.isInteger(ms) && ms >= 0 && ms <= FLOW_WAIT_MAX_MS)
      ) {
        errors.push(`${where}: wait "ms" must be 0 to ${FLOW_WAIT_MAX_MS}`);
        return null;
      }
      if (url === undefined && ms === undefined) {
        errors.push(`${where}: wait needs "url" or "ms"`);
        return null;
      }
      return {
        action,
        ...(url !== undefined ? { url: url as string } : {}),
        ...(ms !== undefined ? { ms: ms as number } : {}),
      };
    }
    default:
      errors.push(
        `${where}: unknown action ${JSON.stringify(action)}; use ${FLOW_STEP_ACTIONS.join(', ')}`,
      );
      return null;
  }
}

/** Validate a flow as loaded from its file (or as the agent edited it). */
export function parseFlowFile(raw: unknown): FlowParseResult {
  const errors: string[] = [];
  if (!isObj(raw)) return { ok: false, errors: ['a flow file must be a JSON object'] };
  const version = raw.schemaVersion;
  if (typeof version !== 'number' || !Number.isInteger(version)) {
    errors.push('"schemaVersion" is missing');
  } else if (version > FLOW_SCHEMA_VERSION) {
    errors.push(
      `"schemaVersion" ${version} is newer than this app reads (${FLOW_SCHEMA_VERSION}); update Agent Hub`,
    );
  } else if (version < 1) {
    errors.push(`"schemaVersion" ${version} is not a flow version`);
  }
  if (!nonEmpty(raw.name, FLOW_NAME_MAX))
    errors.push(`"name" must be 1 to ${FLOW_NAME_MAX} characters`);
  if (!Array.isArray(raw.steps)) errors.push('"steps" must be a list');
  else if (raw.steps.length > FLOW_MAX_STEPS) errors.push(`at most ${FLOW_MAX_STEPS} steps`);
  if (errors.length) return { ok: false, errors };
  const steps: FlowStep[] = [];
  (raw.steps as unknown[]).forEach((s, i) => {
    const step = checkFlowStep(s, `step ${i + 1}`, errors);
    if (step) steps.push(step);
  });
  const placeholders = flowPlaceholders(steps);
  const asked = placeholders.length;
  if (asked > FLOW_MAX_PLACEHOLDERS) {
    errors.push(`the flow asks for ${asked} placeholder values; at most ${FLOW_MAX_PLACEHOLDERS}`);
  }
  let sources: Record<string, FlowSecretSource> | null = null;
  if (raw.sources !== undefined) {
    sources = checkFlowSecretSources(raw.sources, '"sources"', errors);
    const names = new Set(placeholders.map((p) => p.name));
    for (const n of Object.keys(sources ?? {})) {
      if (!names.has(n)) errors.push(`"sources": the flow has no placeholder {${n}}`);
    }
  }
  if (errors.length) return { ok: false, errors };
  const flow: FlowFile = {
    schemaVersion: FLOW_SCHEMA_VERSION,
    name: (raw.name as string).trim(),
    ...(nonEmpty(raw.description, 2000) ? { description: raw.description } : {}),
    ...(nonEmpty(raw.recordedAt, 40) ? { recordedAt: raw.recordedAt } : {}),
    steps,
    ...(sources && Object.keys(sources).length ? { sources } : {}),
  };
  return { ok: true, flow };
}

/** The file text: stable key order, two-space indent, trailing newline. */
export function serializeFlow(flow: FlowFile): string {
  return `${JSON.stringify(flow, null, 2)}\n`;
}

/** Placeholders a flow's steps ask for, in step order. */
export function flowPlaceholders(steps: readonly FlowStep[]): FlowPlaceholder[] {
  const out = new Map<string, FlowPlaceholder>();
  for (const s of steps) {
    if (s.action === 'fill' && s.placeholder && !out.has(s.placeholder)) {
      out.set(s.placeholder, {
        name: s.placeholder,
        label: s.target.desc ?? s.placeholder,
        secret: true,
      });
    }
    const asked = 'dialogPlaceholder' in s ? s.dialogPlaceholder : undefined;
    if (asked && !out.has(asked)) {
      const on = 'target' in s && s.target ? (s.target.desc ?? asked) : asked;
      // The page wrote the prompt's message, so the label names where it opens instead.
      const where = 'dialogSite' in s && s.dialogSite ? ` on ${s.dialogSite}` : '';
      out.set(asked, { name: asked, label: `the prompt ${on} opens${where}`, secret: true });
    }
  }
  return [...out.values()];
}

// ------------------------------------------------------------- selector choice

/**
 * An element as the in-page flow recorder describes it. Counts say how many
 * elements in the document the same selector would match, so a selector that
 * is not unique is passed over.
 */
export interface FlowElementInfo {
  tag: string;
  type?: string;
  /** Explicit or implicit ARIA role. */
  role?: string;
  /** Accessible name (aria-label, labels, text, value, title, alt). */
  name?: string;
  /** Elements with the same role and name. */
  roleCount?: number;
  /** Text of the field's label, aria-label or aria-labelledby. */
  label?: string;
  labelCount?: number;
  placeholder?: string;
  placeholderCount?: number;
  id?: string;
  idCount?: number;
  /** The `name` attribute. */
  nameAttr?: string;
  nameCount?: number;
  testIds?: Array<{ attr: string; value: string; count: number }>;
  /** Visible text of the element, for links and buttons with no better name. */
  text?: string;
  textCount?: number;
  /** A short CSS path that avoids generated classes. */
  cssPath?: string;
  autocomplete?: string;
  /** The page found it secret-looking (password type, secret autocomplete). */
  secret?: boolean;
  /** For a label: the control it is for, by its own description. */
  control?: FlowElementInfo;
  /** For editable text fields. */
  editable?: boolean;
  checked?: boolean;
}

/**
 * Generated identifiers: hashes and counters that change between builds or
 * renders (`css-1x2y3z`, `sc-bdVaJa`, `jsx-123`, `:r1:`, `ember123`, long
 * hex or digit runs), which a selector must not depend on.
 */
export const GENERATED_TOKEN_SOURCE =
  '(^|[-_])(css|sc|jsx|emotion|styled|svelte|chakra|mui|makeStyles|tw)-[a-z0-9]{4,}|^:r[0-9a-z]+:$|^ember[0-9]+$|^(ng|v)-[a-z0-9]{4,}|[0-9]{4,}|[0-9a-f]{8,}|^[a-z0-9]*[0-9][a-z0-9]*[a-z][a-z0-9]*[0-9][a-z0-9]{3,}$|__[a-z0-9]{5,}$';
const GENERATED_TOKEN = new RegExp(GENERATED_TOKEN_SOURCE, 'i');

export function looksGenerated(token: string): boolean {
  return GENERATED_TOKEN.test(token);
}

/** Roles whose accessible name makes a good click target. */
const NAMED_ROLES = new Set([
  'button',
  'link',
  'tab',
  'menuitem',
  'option',
  'checkbox',
  'radio',
  'switch',
  'treeitem',
  'heading',
]);
const FIELD_ROLES = new Set([
  'textbox',
  'searchbox',
  'combobox',
  'spinbutton',
  'checkbox',
  'radio',
  'switch',
  'slider',
]);

function cleanText(s: string | undefined, max = 120): string | undefined {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t && t.length <= max ? t : undefined;
}

/** A double-quoted CSS string for any text (CSS escapes, not JSON's: `\n` means `n` in CSS). */
function cssString(v: string): string {
  return `"${mapUnsafeChars(v.replace(/["\\]/g, '\\$&'), (c) => `\\${c.charCodeAt(0).toString(16)} `)}"`;
}

function cssIdent(v: string): string {
  return /^[A-Za-z_][A-Za-z0-9_-]*$/.test(v) ? v : '';
}

function sameSelector(a: FlowSelector, b: FlowSelector): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Selectors for an element, best first, following the order Playwright's
 * codegen and the Chrome DevTools Recorder prefer: a test id attribute,
 * role and accessible name, the field's label, its placeholder, a stable
 * id, its name attribute, then a short CSS path. Generated identifiers and
 * selectors that match more than one element are passed over; when nothing
 * is unique the best non-unique one stays as a last resort. Returns the
 * primary selector and up to `FLOW_FALLBACKS` fallbacks.
 */
export function chooseFlowSelectors(info: FlowElementInfo): FlowSelector[] {
  const unique: FlowSelector[] = [];
  const shared: FlowSelector[] = [];
  const add = (sel: FlowSelector, count: number | undefined) => {
    // 0: the recorder found that replay would not reach this element with it.
    if (count === 0) return;
    (count === undefined || count === 1 ? unique : shared).push(sel);
  };
  for (const t of info.testIds ?? []) {
    if (cleanText(t.value, 200) && !looksGenerated(t.value)) {
      add({ kind: 'testid', attr: t.attr, value: t.value }, t.count);
    }
  }
  const role = info.role;
  const name = cleanText(info.name, 80);
  const isField =
    !!info.editable || (role !== undefined && FIELD_ROLES.has(role)) || info.tag === 'select';
  const label = cleanText(info.label, 80);
  if (isField && label) add({ kind: 'label', value: label }, info.labelCount);
  if (role && NAMED_ROLES.has(role) && name && !(isField && label && name === label)) {
    add({ kind: 'role', role, name }, info.roleCount);
  }
  const placeholder = cleanText(info.placeholder, 80);
  if (placeholder) add({ kind: 'placeholder', value: placeholder }, info.placeholderCount);
  if (info.id && cssIdent(info.id) && !looksGenerated(info.id)) {
    add({ kind: 'id', value: info.id }, info.idCount);
  }
  if (info.nameAttr && cleanText(info.nameAttr, 100) && !looksGenerated(info.nameAttr)) {
    add({ kind: 'name', tag: info.tag, value: info.nameAttr }, info.nameCount);
  }
  if (!isField) {
    const text = cleanText(info.text, 60);
    if (text && !(role && name === text && NAMED_ROLES.has(role))) {
      add({ kind: 'text', value: text }, info.textCount);
    }
  }
  if (info.cssPath) add({ kind: 'css', value: info.cssPath }, undefined);
  const ordered: FlowSelector[] = [];
  for (const s of [...unique, ...shared]) {
    if (!ordered.some((o) => sameSelector(o, s))) ordered.push(s);
  }
  if (!ordered.length) ordered.push({ kind: 'css', value: info.tag || '*' });
  return ordered.slice(0, 1 + FLOW_FALLBACKS);
}

/** How a person would name the element: `button "Sign in"`. */
export function describeFlowElement(info: FlowElementInfo): string {
  const what = info.role ?? info.tag;
  const name = cleanText(info.label ?? info.name ?? info.placeholder ?? info.text, 60);
  return name ? `${what} "${name}"` : what;
}

/** An XPath 1.0 string literal for any text, quotes included. */
export function xpathLiteral(v: string): string {
  if (!v.includes('"')) return `"${v}"`;
  if (!v.includes("'")) return `'${v}'`;
  return `concat(${v
    .split('"')
    .map((p) => `"${p}"`)
    .join(`, '"', `)})`;
}

/** Roles the role selector names by tag as well as by an explicit role attribute. */
export const FLOW_ROLE_XPATH: Readonly<Record<string, string>> = Object.freeze({
  button:
    'self::button or (self::input and (@type="submit" or @type="button" or @type="reset" or @type="image")) or @role="button"',
  link: '(self::a and @href) or @role="link"',
  heading:
    'self::h1 or self::h2 or self::h3 or self::h4 or self::h5 or self::h6 or @role="heading"',
  option: 'self::option or @role="option"',
});

const FIELD_XPATH =
  'self::input or self::select or self::textarea or @contenteditable="" or @contenteditable="true" or @role="textbox" or @role="combobox" or @role="searchbox" or @role="spinbutton"';

/**
 * Exact XPaths for the selector kinds that name an element by its text. The
 * recorder counts matches with these same expressions (devtoolsFlowRecorderScript.ts)
 * and replay resolves them, so a selector judged unique while recording is
 * the one replay finds; nothing falls back to fuzzy or partial text. `$V` is
 * the value as an XPath literal, `$ROLE` the role's tag test.
 * - label: a field whose aria-label is the value; else (no aria-label) one
 *   whose aria-labelledby element has that text; else one a label element
 *   with that text names (by `for` or by wrapping it). The order the
 *   recorder reads a field's label in.
 * - text: the innermost element whose whole text is the value.
 * - role: an element of the role whose text, aria-label, value or title is the value.
 */
export const FLOW_XPATH_TEMPLATES = Object.freeze({
  label: `//*[(${FIELD_XPATH}) and (normalize-space(@aria-label)=$V or (not(normalize-space(@aria-label)) and ((@aria-labelledby and normalize-space(id(@aria-labelledby))=$V) or (not(@aria-labelledby) and ((@id and @id=//label[normalize-space(.)=$V]/@for) or ancestor::label[normalize-space(.)=$V])))))]`,
  text: '//*[not(self::script or self::style or self::noscript or self::template or self::head or self::title)][normalize-space(.)=$V][not(.//*[normalize-space(.)=$V])]',
  role: '//*[($ROLE) and (normalize-space(.)=$V or normalize-space(@aria-label)=$V or normalize-space(@value)=$V or normalize-space(@title)=$V)]',
});

/** One of `FLOW_XPATH_TEMPLATES` filled in for a value (and a role). */
export function flowXPath(kind: 'label' | 'text' | 'role', value: string, role = ''): string {
  const roleTest = FLOW_ROLE_XPATH[role] ?? `@role=${xpathLiteral(role)}`;
  return FLOW_XPATH_TEMPLATES[kind]
    .split('$ROLE')
    .join(roleTest)
    .split('$V')
    .join(xpathLiteral(value.replace(/\s+/g, ' ').trim()));
}

/**
 * The control-op target (CSS, XPath or `text=`) a selector resolves to in
 * the debug browser: the same resolver every control op uses.
 */
export function flowSelectorTarget(sel: FlowSelector): string {
  switch (sel.kind) {
    case 'testid':
      return `[${sel.attr}=${cssString(sel.value)}]`;
    case 'id':
      return cssIdent(sel.value) ? `#${sel.value}` : `[id=${cssString(sel.value)}]`;
    case 'name':
      return `${sel.tag}[name=${cssString(sel.value)}]`;
    case 'placeholder':
      return `[placeholder=${cssString(sel.value)}]`;
    case 'css':
      return sel.value.startsWith('css=') ? sel.value : `css=${sel.value}`;
    case 'label':
      return flowXPath('label', sel.value);
    case 'text':
      return flowXPath('text', sel.value);
    case 'role': {
      return flowXPath('role', sel.name, sel.role);
    }
  }
}

/**
 * The control op a step runs as (shared/utils/devtoolsControl.ts), before a
 * `tab` is added: one translation for replay and for validation, so a step
 * the flow file accepts is a step the control op accepts. `target` is the
 * selector being tried; `text` is what a fill types (the run's token for a
 * placeholder). A wait step with both `url` and `ms` runs the time wait here;
 * its route is checked by the runner itself. Null for a wait with only `url`.
 */
export function flowStepControlRaw(
  step: FlowStep,
  target: string,
  opts: { url?: string; text?: string; dialogText?: string } = {},
): Record<string, unknown> | null {
  const raw = stepOp(step, target, opts);
  // The person's answer to a confirm or prompt the step opened: the op's dialog policy.
  if (!raw || !('dialog' in step) || !step.dialog) return raw;
  return {
    ...raw,
    dialog: step.dialog,
    ...(step.dialogPlaceholder && opts.dialogText !== undefined
      ? { dialogText: opts.dialogText }
      : step.dialogText !== undefined
        ? { dialogText: step.dialogText }
        : {}),
  };
}

function stepOp(
  step: FlowStep,
  target: string,
  opts: { url?: string; text?: string },
): Record<string, unknown> | null {
  switch (step.action) {
    case 'navigate':
      return { op: 'navigate', url: opts.url ?? step.url };
    case 'click':
      return { op: 'click', target };
    case 'check':
      return { op: 'click', target, ensure: 'checked' };
    case 'uncheck':
      return { op: 'click', target, ensure: 'unchecked' };
    case 'fill':
      return { op: 'type', target, text: opts.text ?? step.value ?? '' };
    case 'select':
      // Recorded values are option values: matched exactly, as the export does.
      return { op: 'select', target, values: step.values, ...(step.labels ? { exact: true } : {}) };
    case 'press':
      return step.target
        ? { op: 'press', target, keys: [step.key] }
        : { op: 'press', keys: [step.key] };
    case 'upload':
      return { op: 'upload', target, files: step.files };
    case 'wait':
      return step.ms !== undefined ? { op: 'wait', ms: step.ms } : null;
  }
}

/** Why the control op would refuse a step's op, or null when it accepts it. */
export function flowStepControlProblem(step: FlowStep): string | null {
  const target =
    'target' in step && step.target ? flowSelectorTarget(step.target.selectors[0]) : '';
  const raw = flowStepControlRaw(
    step,
    target,
    step.action === 'fill' && step.placeholder ? { text: 'x' } : {},
  );
  if (!raw) return null;
  const parsed = parseDevtoolsControlAction(raw.op as DevtoolsControlOp, raw, {});
  return parsed.ok ? null : parsed.detail.replace(/^devtools /, '');
}

const escapeUnsafe = (c: string) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`;

/** A single-quoted JavaScript string literal for any text. */
function jsString(v: string): string {
  return `'${mapUnsafeChars(v.replace(/\\/g, '\\\\').replace(/'/g, "\\'"), escapeUnsafe)}'`;
}

/**
 * Text for one line of a generated block comment: no line breaks or control
 * characters, and no comment terminator, so flow text (names, descriptions,
 * labels from the page) can never end the comment and become code.
 */
function commentText(v: string): string {
  return mapUnsafeChars(v, () => ' ').replace(/\*\//g, '* /');
}

/** The Playwright locator for a selector, on page variable `page`. */
export function flowSelectorLocator(sel: FlowSelector, page = 'page'): string {
  switch (sel.kind) {
    case 'testid':
      return sel.attr === 'data-testid'
        ? `${page}.getByTestId(${jsString(sel.value)})`
        : `${page}.locator(${jsString(`[${sel.attr}=${cssString(sel.value)}]`)})`;
    case 'role':
      return `${page}.getByRole(${jsString(sel.role)}, { name: ${jsString(sel.name)}, exact: true })`;
    case 'label':
      return `${page}.getByLabel(${jsString(sel.value)}, { exact: true })`;
    case 'placeholder':
      return `${page}.getByPlaceholder(${jsString(sel.value)}, { exact: true })`;
    case 'text':
      return `${page}.getByText(${jsString(sel.value)}, { exact: true })`;
    case 'id':
      return `${page}.locator(${jsString(cssIdent(sel.value) ? `#${sel.value}` : `[id=${cssString(sel.value)}]`)})`;
    case 'name':
      return `${page}.locator(${jsString(`${sel.tag}[name=${cssString(sel.value)}]`)})`;
    case 'css':
      return `${page}.locator(${jsString(sel.value.replace(/^css=/, ''))})`;
  }
}

export function describeFlowSelector(sel: FlowSelector): string {
  switch (sel.kind) {
    case 'testid':
      return `${sel.attr}=${JSON.stringify(sel.value)}`;
    case 'role':
      return `role ${sel.role} ${JSON.stringify(sel.name)}`;
    case 'name':
      return `${sel.tag}[name=${JSON.stringify(sel.value)}]`;
    default:
      return `${sel.kind} ${JSON.stringify(sel.value)}`;
  }
}

// ------------------------------------------------------------- recording

/** What the in-page recorder and main report while a flow records, in order. */
export type FlowRecordEvent =
  /** `keyboard`: no pointer made it (Enter or Space on a control, or a form's implicit submission). */
  | { type: 'click'; el: FlowElementInfo; ts: number; keyboard?: boolean }
  /**
   * A text field's current value; null when the field is secret (never sent).
   * `origin`: the tab's main document origin, added by the app (never the page).
   */
  | { type: 'input'; el: FlowElementInfo; value: string | null; ts: number; origin?: string }
  /** `values`: the chosen options' values; `labels`: their labels, for display. */
  | { type: 'select'; el: FlowElementInfo; values: string[]; labels?: string[]; ts: number }
  | { type: 'check'; el: FlowElementInfo; checked: boolean; ts: number }
  | { type: 'file'; el: FlowElementInfo; files: string[]; ts: number }
  | { type: 'key'; key: string; el: FlowElementInfo | null; ts: number }
  /** A field turned secret after it was typed into (type changed to password). */
  | { type: 'secret'; el: FlowElementInfo; ts: number }
  /** The tab's main document changed; `typed` when the person used the address bar. */
  | { type: 'navigate'; url: string; typed: boolean; ts: number }
  /** A page action opened a new tab, which recording follows. */
  | { type: 'popup'; ts: number }
  /** The person answered a confirm or prompt the last action opened. */
  /**
   * `prompt`: an accepted prompt's message. Its answer is never part of the
   * event: the step keeps a placeholder, as for a secret field.
   */
  | { type: 'dialog'; accepted: boolean; prompt?: string; ts: number; origin?: string };

/** Autocomplete values that mark a field secret. */
const SECRET_AUTOCOMPLETE =
  /(^|\s)(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year)(\s|$)/i;

/**
 * Whether a field's value must never be stored: password inputs, secret
 * autocomplete values (passwords, one-time codes, card numbers), and names
 * or ids matching the masking rules for secret parameters.
 */
export function isSecretFlowField(info: FlowElementInfo): boolean {
  if (info.secret) return true;
  if ((info.type ?? '').toLowerCase() === 'password') return true;
  if (info.autocomplete && SECRET_AUTOCOMPLETE.test(info.autocomplete)) return true;
  for (const n of [info.nameAttr, info.id]) {
    if (n && isSecretParam(n)) return true;
    if (n && /(passw|passcode|otp|cvv|cvc|card.?number|ssn|pin$)/i.test(n)) return true;
  }
  return false;
}

/**
 * A navigated URL as a flow keeps it: user info, secret-looking query
 * parameters (tokens, codes, keys, by the masking rules) and fragments that
 * carry values are dropped, since a flow file is meant to be committed.
 */
export function flowSafeUrl(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  u.username = '';
  u.password = '';
  for (const key of [...u.searchParams.keys()]) {
    if (isSecretParam(key)) u.searchParams.delete(key);
  }
  u.hash = safeFragment(u.hash);
  return u.toString();
}

/**
 * A URL fragment as a flow keeps it. A hash-router route (`#/search?q=milk`)
 * keeps its path and loses only secret parameters from its query. A fragment
 * that is only parameters is dropped when one is secret (an OAuth response,
 * `#access_token=...&state=...`) and kept otherwise (`#tab=2`). Anything else
 * is kept. flowRouteSource emits the same steps for exported tests.
 */
export function safeFragment(hash: string): string {
  if (!hash || hash === '#') return hash;
  const frag = hash.slice(1);
  const q = frag.indexOf('?');
  if (q >= 0) {
    const params = new URLSearchParams(frag.slice(q + 1));
    let removed = false;
    for (const key of [...params.keys()]) {
      if (isSecretParam(key)) {
        params.delete(key);
        removed = true;
      }
    }
    if (!removed) return hash;
    const rest = params.toString();
    return `#${frag.slice(0, q)}${rest ? `?${rest}` : ''}`;
  }
  if (frag.includes('=')) {
    for (const key of new URLSearchParams(frag).keys()) if (isSecretParam(key)) return '';
  }
  return hash;
}

/** The identity of a field across events: its best selector. */
function fieldKey(info: FlowElementInfo): string {
  return JSON.stringify(chooseFlowSelectors(info)[0]);
}

function targetOf(info: FlowElementInfo): FlowTarget {
  return { selectors: chooseFlowSelectors(info), desc: describeFlowElement(info) };
}

/**
 * Where a URL leads within its site: path, query and fragment, after
 * `flowSafeUrl` drops secret parameters. One definition for recording an
 * expected URL, checking it on replay, and asserting it in an export, so a
 * hash route (`/#/home`) or a query route (`/search?q=x`) is compared whole.
 */
export function flowRoute(url: string): string | null {
  const safe = flowSafeUrl(url);
  if (!safe) return null;
  const u = new URL(safe);
  return `${u.pathname || '/'}${u.search}${u.hash}`;
}

/** Whether a page URL is at a recorded route: the same route, any origin. */
export function flowRouteMatches(route: string, url: string): boolean {
  return flowRoute(url) === route;
}

function isChoiceInput(info: FlowElementInfo): boolean {
  const type = (info.type ?? '').toLowerCase();
  return info.tag === 'input' && (type === 'checkbox' || type === 'radio');
}

/**
 * Builds steps from recorded events incrementally, so the person sees the
 * flow as it grows. Typing coalesces into one fill per field with the final
 * value; clicks that only focus a field or toggle a checkbox give way to the
 * fill, select or check they lead to; a navigation shortly after a page
 * action becomes that step's expected URL rather than a step of its own.
 * A field that is ever secret keeps a placeholder and no value.
 */
export function createFlowStepBuilder() {
  const steps: FlowStep[] = [];
  /** Step index to the field key it acts on. */
  const keys: Array<string | null> = [];
  /** Step index to the time of the event that made or last changed it. */
  const times: number[] = [];
  const secretKeys = new Set<string>();
  const placeholderByKey = new Map<string, string>();

  const taken = () => {
    const set = new Set<string>();
    for (const s of steps) {
      if (s.action === 'fill' && s.placeholder) set.add(s.placeholder);
      if ('dialogPlaceholder' in s && s.dialogPlaceholder) set.add(s.dialogPlaceholder);
    }
    return set;
  };
  /** Why the last event added no step (an invalid step, or the flow is full); null when it did. */
  let problem: string | null = null;
  /**
   * Step index to whether a navigation happened after it. A sealed step is
   * finished: later typing or a later choice on the same field is a new
   * step, so a navigation between them (and its expected URL) is never lost.
   */
  const sealed: boolean[] = [];
  /**
   * Step index to whether it is a click on a field (a text field, select,
   * checkbox, file input, or a label for one) kept until the next step shows
   * whether it mattered: the fill or choice that follows on the same field
   * replaces it, while a click that opened suggestions or a picker stays.
   */
  const provisional: boolean[] = [];
  /** Whether the last step may still take in a change to the same field. */
  /**
   * Whether a step may still be rewritten (merged into, or dropped as
   * redundant): nothing happened after it (no navigation) and it carries no
   * effect of its own (an expected URL, a popup it opened, a dialog answer).
   * The one rule for every rewrite of an earlier step.
   */
  const plain = (i: number): boolean => {
    if (i < 0 || sealed[i]) return false;
    const s = steps[i] as FlowStep & Partial<Record<string, unknown>>;
    return !s.expectUrl && !s.popup && !s.dialog && !s.dialogText && !s.dialogPlaceholder;
  };
  const openFor = (last: number, key: string, action: 'fill' | 'select') =>
    plain(last) && keys[last] === key && steps[last].action === action;
  /**
   * Every step the builder keeps passes the same check a flow file is loaded
   * with, so a recording can always be saved, loaded, run and exported.
   */
  const valid = (step: FlowStep, where: string): FlowStep | null => {
    const errors: string[] = [];
    const checked = checkFlowStep(step, where, errors);
    if (!checked) problem = `${describeFlowStep(step)} was not recorded: ${errors.join('; ')}`;
    return checked;
  };
  const push = (step: FlowStep, key: string | null, ts: number, isProvisional = false) => {
    // A click kept provisionally on this same field is now proven redundant:
    // the fill, select, check or upload it led to does its job on replay.
    // Every plain click just before it on this same field (a label click and
    // the click the browser then sends to its control arrive as two).
    while (SUBSUMES.has(step.action) && key !== null) {
      const l = steps.length - 1;
      if (!(provisional[l] && plain(l) && keys[l] === key)) break;
      steps.splice(l, 1);
      keys.splice(l, 1);
      times.splice(l, 1);
      sealed.splice(l, 1);
      provisional.splice(l, 1);
    }
    if (steps.length >= FLOW_MAX_STEPS) {
      problem = `The flow has ${FLOW_MAX_STEPS} steps, the most a flow can hold.`;
      return;
    }
    const checked = valid(step, `step ${steps.length + 1}`);
    if (!checked) return;
    steps.push(checked);
    keys.push(key);
    times.push(ts);
    sealed.push(false);
    provisional.push(isProvisional);
  };
  const set = (i: number, step: FlowStep) => {
    const checked = valid(step, `step ${i + 1}`);
    if (checked) steps[i] = checked;
  };
  /** Make a fill a placeholder; if that cannot be a valid step, the step (and its value) goes. */
  const hideValue = (i: number, step: FlowStep) => {
    const checked = valid(step, `step ${i + 1}`);
    if (checked) steps[i] = checked;
    else {
      steps.splice(i, 1);
      keys.splice(i, 1);
      times.splice(i, 1);
      sealed.splice(i, 1);
      provisional.splice(i, 1);
    }
  };
  const placeholderFor = (key: string, info: FlowElementInfo): string => {
    const known = placeholderByKey.get(key);
    if (known) return known;
    const base =
      info.label ??
      info.nameAttr ??
      info.id ??
      info.placeholder ??
      (info.type === 'password' ? 'password' : 'secret');
    const name = placeholderName(base, taken());
    placeholderByKey.set(key, name);
    return name;
  };
  const makeSecret = (key: string, info: FlowElementInfo) => {
    secretKeys.add(key);
    // From the end: a step that cannot hold a placeholder is removed in place.
    for (let i = steps.length - 1; i >= 0; i--) {
      const s = steps[i];
      if (keys[i] === key && s.action === 'fill' && s.value !== undefined) {
        const { value: _dropped, ...rest } = s;
        hideValue(i, { ...rest, placeholder: placeholderFor(key, info) });
      }
    }
  };
  const lastActionIndex = (): number => {
    for (let i = steps.length - 1; i >= 0; i--) {
      if (steps[i].action !== 'wait') return i;
    }
    return -1;
  };

  function add(ev: FlowRecordEvent): void {
    problem = null;
    switch (ev.type) {
      case 'click': {
        const el = ev.el;
        // A native option click is the select's own; the select step replays it.
        if (el.tag === 'option') return;
        const onField =
          !!el.editable ||
          el.tag === 'select' ||
          isChoiceInput(el) ||
          (el.tag === 'input' && (el.type ?? '').toLowerCase() === 'file') ||
          (el.tag === 'label' && !!el.control);
        // Enter in a field submits its form through a click on the submit
        // button (Enter on a link or button clicks it too): the recorded
        // press already does that on replay, so a second click would repeat it.
        const last = steps[steps.length - 1];
        if (
          ev.keyboard &&
          last?.action === 'press' &&
          last.key === 'Enter' &&
          ev.ts - times[steps.length - 1] <= FLOW_KEY_CLICK_WINDOW_MS
        ) {
          return;
        }
        // A label stands for its control, so the control's step replaces it.
        const key = el.tag === 'label' && el.control ? fieldKey(el.control) : fieldKey(el);
        push({ action: 'click', target: targetOf(el) }, key, ev.ts, onField);
        return;
      }
      case 'input': {
        const key = fieldKey(ev.el);
        const secret = ev.value === null || secretKeys.has(key) || isSecretFlowField(ev.el);
        if (secret) secretKeys.add(key);
        const last = steps.length - 1;
        const site = isFlowSiteOrigin(ev.origin) ? { site: ev.origin } : {};
        const step: FlowStep = secret
          ? {
              action: 'fill',
              target: targetOf(ev.el),
              placeholder: placeholderFor(key, ev.el),
              ...site,
            }
          : { action: 'fill', target: targetOf(ev.el), value: ev.value ?? '', ...site };
        if (openFor(last, key, 'fill')) {
          set(last, step);
          times[last] = ev.ts;
        } else push(step, key, ev.ts);
        if (secret) makeSecret(key, ev.el);
        return;
      }
      case 'secret': {
        makeSecret(fieldKey(ev.el), ev.el);
        return;
      }
      case 'select': {
        const key = fieldKey(ev.el);
        const last = steps.length - 1;
        const step: FlowStep = {
          action: 'select',
          target: targetOf(ev.el),
          values: ev.values,
          ...(ev.labels ? { labels: ev.labels } : {}),
        };
        if (openFor(last, key, 'select')) {
          set(last, step);
          times[last] = ev.ts;
        } else push(step, key, ev.ts);
        return;
      }
      case 'check': {
        push(
          { action: ev.checked ? 'check' : 'uncheck', target: targetOf(ev.el) },
          fieldKey(ev.el),
          ev.ts,
        );
        return;
      }
      case 'file': {
        push(
          { action: 'upload', target: targetOf(ev.el), files: ev.files },
          fieldKey(ev.el),
          ev.ts,
        );
        return;
      }
      case 'key': {
        if (!(FLOW_RECORDED_KEYS as readonly string[]).includes(ev.key)) return;
        push(
          { action: 'press', key: ev.key, ...(ev.el ? { target: targetOf(ev.el) } : {}) },
          ev.el ? fieldKey(ev.el) : null,
          ev.ts,
        );
        return;
      }
      case 'dialog': {
        const i = lastActionIndex();
        const s = i >= 0 ? steps[i] : null;
        if (s && DIALOG_STEP_ACTIONS.has(s.action)) {
          const {
            dialogText: _text,
            dialogPlaceholder: _asked,
            dialogSite: _site,
            dialogSiteSeal: _seal,
            ...rest
          } = s as FlowStep & {
            dialogText?: string;
            dialogPlaceholder?: string;
            dialogSite?: string;
            dialogSiteSeal?: string;
          };
          const asked = ev.accepted && ev.prompt !== undefined;
          set(i, {
            ...rest,
            dialog: ev.accepted ? 'accept' : 'dismiss',
            // A prompt's answer can be anything, a token as easily as a name: it
            // is asked for when the flow runs, like a secret field's value.
            ...(asked
              ? { dialogPlaceholder: placeholderName(ev.prompt || 'prompt answer', taken()) }
              : {}),
            ...(asked && isFlowSiteOrigin(ev.origin) ? { dialogSite: ev.origin } : {}),
          } as FlowStep);
        }
        return;
      }
      case 'popup': {
        const i = lastActionIndex();
        const s = i >= 0 ? steps[i] : null;
        // A click, or an Enter (on a link or in a form) whose click was coalesced into it.
        if (s && (s.action === 'click' || s.action === 'press')) set(i, { ...s, popup: true });
        return;
      }
      case 'navigate': {
        // Whatever the navigation becomes, every step before it is finished.
        sealed.fill(true);
        const url = flowSafeUrl(ev.url);
        const path = url ? flowRoute(url) : null;
        if (!url || !path) return;
        const i = lastActionIndex();
        const recent = i >= 0 && ev.ts - times[i] <= FLOW_NAVIGATION_WINDOW_MS;
        const s = i >= 0 ? steps[i] : null;
        if (!ev.typed && recent && s) {
          // A redirect right after a navigate step, or the result of a page action.
          if (s.action === 'navigate') return;
          if (
            s.action === 'click' ||
            s.action === 'fill' ||
            s.action === 'select' ||
            s.action === 'press'
          ) {
            set(i, { ...s, expectUrl: path });
            times[i] = ev.ts;
            return;
          }
        }
        // A redirect replaces the navigate step it follows; a toolbar navigation is its own step.
        if (!ev.typed && s && s.action === 'navigate' && i === steps.length - 1 && recent) {
          set(i, { action: 'navigate', url });
          times[i] = ev.ts;
          return;
        }
        push({ action: 'navigate', url }, null, ev.ts);
        return;
      }
    }
  }

  return {
    add,
    /** Why the last event added no step; null when it did or needed none. */
    problem: () => problem,
    /** No more steps fit in the flow. */
    full: () => steps.length >= FLOW_MAX_STEPS,
    steps: (): FlowStep[] => steps.map((s) => ({ ...s })),
    remove(index: number): boolean {
      if (index < 0 || index >= steps.length) return false;
      steps.splice(index, 1);
      keys.splice(index, 1);
      times.splice(index, 1);
      sealed.splice(index, 1);
      provisional.splice(index, 1);
      return true;
    },
    /** The person marks a fill's value as a placeholder; the value is dropped. */
    toPlaceholder(index: number): boolean {
      const s = steps[index];
      if (!s || s.action !== 'fill' || s.value === undefined) return false;
      const { value: _dropped, ...rest } = s;
      const base = s.target.desc?.replace(/^[a-z]+ "|"$/g, '') ?? 'value';
      const name = placeholderName(base, taken());
      const key = keys[index];
      hideValue(index, { ...rest, placeholder: name });
      if (key) {
        // The person chose to keep this field private: later typing stays a
        // placeholder, and earlier fills of it drop their values too.
        placeholderByKey.set(key, name);
        secretKeys.add(key);
        for (let i = steps.length - 1; i >= 0; i--) {
          const other = steps[i];
          if (keys[i] === key && other.action === 'fill' && other.value !== undefined) {
            const { value: _gone, ...kept } = other;
            hideValue(i, { ...kept, placeholder: name });
          }
        }
      }
      return true;
    },
  };
}

/** One-line description of a step, for lists. Never shows a placeholder's value (it has none). */
export function describeFlowStep(step: FlowStep): string {
  const text = describeStepAction(step);
  return 'dialog' in step && step.dialog
    ? `${text}, ${step.dialog === 'accept' ? 'accepting' : 'dismissing'} its dialog${step.dialogPlaceholder ? ` with {${step.dialogPlaceholder}}` : step.dialogText !== undefined ? ` with ${JSON.stringify(step.dialogText.length > 60 ? `${step.dialogText.slice(0, 60)}…` : step.dialogText)}` : ''}`
    : text;
}

function describeStepAction(step: FlowStep): string {
  const on = (t: FlowTarget) => t.desc ?? describeFlowSelector(t.selectors[0]);
  const then = 'expectUrl' in step && step.expectUrl ? `, then ${step.expectUrl}` : '';
  switch (step.action) {
    case 'navigate':
      return `Go to ${step.url}`;
    case 'click':
      return `Click ${on(step.target)}${step.popup ? ' (opens a tab)' : ''}${then}`;
    case 'fill':
      return step.placeholder
        ? `Fill ${on(step.target)} with {${step.placeholder}}${then}`
        : `Fill ${on(step.target)} with ${JSON.stringify(step.value!.length > 60 ? `${step.value!.slice(0, 60)}…` : step.value)}${then}`;
    case 'select':
      return step.values.length
        ? `Choose ${(step.labels ?? step.values).map((v) => JSON.stringify(v)).join(', ')} in ${on(step.target)}${then}`
        : `Clear the selection in ${on(step.target)}${then}`;
    case 'check':
      return `Check ${on(step.target)}`;
    case 'uncheck':
      return `Uncheck ${on(step.target)}`;
    case 'press':
      return `Press ${step.key}${step.target ? ` in ${on(step.target)}` : ''}${step.popup ? ' (opens a tab)' : ''}${then}`;
    case 'upload':
      return `Upload ${step.files.join(', ')} to ${on(step.target)}`;
    case 'wait':
      return step.url ? `Wait for ${step.url}` : `Wait ${step.ms} ms`;
  }
}

// ------------------------------------------------------------- running

/** A navigate URL moved to `baseUrl`'s origin when it is on the flow's own origin. */
export function rebaseFlowUrl(
  url: string,
  flowOrigin: string | null,
  baseUrl: string | undefined,
): string {
  if (!baseUrl || !flowOrigin) return url;
  try {
    const u = new URL(url);
    if (u.origin !== flowOrigin) return url;
    const base = new URL(baseUrl);
    return `${base.origin}${u.pathname}${u.search}${u.hash}`;
  } catch {
    return url;
  }
}

/** The origin of a flow's first navigate step: what `baseUrl` replaces. */
export function flowOrigin(flow: FlowFile): string | null {
  const first = flow.steps.find((s) => s.action === 'navigate');
  if (!first || first.action !== 'navigate') return null;
  try {
    return new URL(first.url).origin;
  } catch {
    return null;
  }
}

/** Text a run types for a placeholder: Electron main swaps in the value it holds for the run. */
export const FLOW_SECRET_PREFIX = '\u0000agenthub-flow-secret:';

export function flowSecretToken(runId: string, name: string): string {
  return `${FLOW_SECRET_PREFIX}${runId}:${name}`;
}

export function parseFlowSecretToken(text: string): { runId: string; name: string } | null {
  if (!text.startsWith(FLOW_SECRET_PREFIX)) return null;
  const rest = text.slice(FLOW_SECRET_PREFIX.length);
  const i = rest.lastIndexOf(':');
  if (i <= 0) return null;
  return { runId: rest.slice(0, i), name: rest.slice(i + 1) };
}

// ------------------------------------------------------------- agent ops

export const DEVTOOLS_FLOW_OPS = [
  'flow_list',
  'flow_show',
  'flow_run',
  'flow_edit',
  'flow_export',
] as const;
export type DevtoolsFlowOp = (typeof DEVTOOLS_FLOW_OPS)[number];
const FLOW_OP_SET: ReadonlySet<string> = new Set(DEVTOOLS_FLOW_OPS);

export function isDevtoolsFlowOp(op: unknown): op is DevtoolsFlowOp {
  return typeof op === 'string' && FLOW_OP_SET.has(op);
}

/** Every devtools action may name a tab; only flow_run uses it. */
interface FlowTabArg {
  tab?: number;
}

export type DevtoolsFlowAction = FlowTabArg &
  (
    | { op: 'flow_list' }
    | { op: 'flow_show'; name: string }
    | {
        op: 'flow_run';
        name: string;
        /** 1-based step to start from. */
        from?: number;
        /** Run the flow's own origin against this one instead. */
        baseUrl?: string;
        /** A credential request (agenthub:credential-request) holding placeholder values. */
        credentials?: string;
        /** Per placeholder, where its value comes from; over the flow's own `sources`. */
        sources?: Record<string, FlowSecretSource>;
      }
    | {
        op: 'flow_edit';
        name: string;
        /** Replace every step. */
        steps?: unknown[];
        /** 1-based steps to remove. */
        remove?: number[];
        /** Insert before 1-based `at` (one past the end appends). */
        insert?: { at: number; step: unknown };
        /** Replace 1-based `step`. */
        replace?: { step: number; with: unknown };
        /** Turn a fill's value into a named placeholder. */
        placeholder?: { step: number; name: string };
        /** Set (or with null, clear) where placeholders take their values from. */
        sources?: Record<string, FlowSecretSource | null>;
        rename?: string;
        description?: string;
      }
    | { op: 'flow_export'; name: string; path?: string; overwrite: boolean }
  );

export type DevtoolsFlowParse =
  | { ok: true; action: DevtoolsFlowAction }
  | { ok: false; detail: string };

function posInt(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 1) return v;
  if (typeof v === 'string' && /^\d+$/.test(v.trim()) && Number(v) >= 1) return Number(v);
  return undefined;
}

export function parseDevtoolsFlowAction(
  op: DevtoolsFlowOp,
  raw: Record<string, unknown>,
): DevtoolsFlowParse {
  const bad = (detail: string): DevtoolsFlowParse => ({
    ok: false,
    detail: `devtools ${op}: ${detail}`,
  });
  if (op === 'flow_list') return { ok: true, action: { op } };
  const name =
    typeof raw.name === 'string'
      ? raw.name.trim()
      : typeof raw.flow === 'string'
        ? raw.flow.trim()
        : '';
  if (!name || name.length > FLOW_NAME_MAX)
    return bad('requires "name", a flow from {"op":"flow_list"}');
  switch (op) {
    case 'flow_show':
      return { ok: true, action: { op, name } };
    case 'flow_run': {
      const action: Extract<DevtoolsFlowAction, { op: 'flow_run' }> = { op, name };
      if (raw.from !== undefined) {
        const from = posInt(raw.from);
        if (!from) return bad('"from" must be a step number (1 is the first step)');
        action.from = from;
      }
      if (raw.baseUrl !== undefined) {
        if (!checkUrl(raw.baseUrl)) return bad('"baseUrl" must be an http or https address');
        action.baseUrl = raw.baseUrl as string;
      }
      if (raw.credentials !== undefined) {
        if (
          typeof raw.credentials !== 'string' ||
          !/^[A-Za-z0-9._:-]{1,128}$/.test(raw.credentials)
        )
          return bad('"credentials" must be the requestId of an agenthub:credential-request');
        action.credentials = raw.credentials;
      }
      if (raw.sources !== undefined) {
        const errors: string[] = [];
        const sources = checkFlowSecretSources(raw.sources, '"sources"', errors);
        if (!sources || errors.length) return bad(errors.join('; '));
        action.sources = sources;
      }
      if (raw.tab !== undefined) {
        const tab = posInt(raw.tab);
        if (!tab) return bad('"tab" must be a tab id from {"op":"tabs"}');
        action.tab = tab;
      }
      return { ok: true, action };
    }
    case 'flow_edit': {
      const action: Extract<DevtoolsFlowAction, { op: 'flow_edit' }> = { op, name };
      let any = false;
      if (raw.steps !== undefined) {
        if (!Array.isArray(raw.steps)) return bad('"steps" must be a list of steps');
        action.steps = raw.steps;
        any = true;
      }
      if (raw.remove !== undefined) {
        const list = Array.isArray(raw.remove) ? raw.remove : [raw.remove];
        const nums = list.map(posInt);
        if (!nums.length || nums.some((n) => n === undefined))
          return bad('"remove" must list step numbers');
        action.remove = nums as number[];
        any = true;
      }
      if (raw.insert !== undefined) {
        const ins = raw.insert as Record<string, unknown> | null;
        const at = ins && typeof ins === 'object' ? posInt(ins.at) : undefined;
        if (!at || !ins || ins.step === undefined)
          return bad('"insert" needs "at" (a step number) and "step"');
        action.insert = { at, step: ins.step };
        any = true;
      }
      if (raw.replace !== undefined) {
        const rep = raw.replace as Record<string, unknown> | null;
        const step = rep && typeof rep === 'object' ? posInt(rep.step) : undefined;
        if (!step || !rep || rep.with === undefined)
          return bad('"replace" needs "step" (a number) and "with"');
        action.replace = { step, with: rep.with };
        any = true;
      }
      if (raw.placeholder !== undefined) {
        const ph = raw.placeholder as Record<string, unknown> | null;
        const step = ph && typeof ph === 'object' ? posInt(ph.step) : undefined;
        const phName = ph && typeof ph.name === 'string' ? ph.name.trim() : '';
        if (!step || !PLACEHOLDER_RE.test(phName))
          return bad(
            '"placeholder" needs "step" (a fill step number) and "name" (letters, digits, underscores)',
          );
        action.placeholder = { step, name: phName };
        any = true;
      }
      if (raw.sources !== undefined) {
        if (!isObj(raw.sources)) return bad('"sources" must map placeholder names to sources');
        const out = nameDict<FlowSecretSource | null>();
        for (const [n, v] of Object.entries(raw.sources)) {
          if (!PLACEHOLDER_RE.test(n)) return bad(`${JSON.stringify(n)} is not a placeholder name`);
          if (v === null) {
            out[n] = null;
            continue;
          }
          const src = checkFlowSecretSource(v, `"sources".${n}`);
          if (typeof src === 'string') return bad(src);
          out[n] = src;
        }
        action.sources = out;
        any = true;
      }
      if (raw.rename !== undefined) {
        if (!nonEmpty(raw.rename, FLOW_NAME_MAX)) return bad('"rename" must be a new flow name');
        action.rename = (raw.rename as string).trim();
        any = true;
      }
      if (raw.description !== undefined) {
        if (typeof raw.description !== 'string' || raw.description.length > 2000)
          return bad('"description" must be text');
        action.description = raw.description;
        any = true;
      }
      if (!any)
        return bad(
          'give "steps", "remove", "insert", "replace", "placeholder", "sources", "rename" or "description"',
        );
      return { ok: true, action };
    }
    case 'flow_export': {
      let path: string | undefined;
      if (raw.path !== undefined) {
        if (!nonEmpty(raw.path, 1024) || (raw.path as string).includes('\0'))
          return bad('"path" must be a file path inside the session folder');
        path = (raw.path as string).trim();
        if (!/\.(spec|test)\.(ts|mts|js|mjs|cjs)$/.test(path))
          return bad('"path" must end in .spec.ts or .test.ts');
      }
      return {
        ok: true,
        action: { op, name, ...(path ? { path } : {}), overwrite: raw.overwrite === true },
      };
    }
  }
  return bad('unknown op');
}

/** Apply a `flow_edit` to a flow; the result is validated as a whole. */
export function applyFlowEdit(
  flow: FlowFile,
  edit: Extract<DevtoolsFlowAction, { op: 'flow_edit' }>,
): FlowParseResult {
  const steps: unknown[] = edit.steps ? [...edit.steps] : flow.steps.map((s) => ({ ...s }));
  const errors: string[] = [];
  if (edit.replace) {
    if (edit.replace.step > steps.length) errors.push(`replace: no step ${edit.replace.step}`);
    else steps[edit.replace.step - 1] = edit.replace.with;
  }
  if (edit.placeholder) {
    const s = steps[edit.placeholder.step - 1] as Record<string, unknown> | undefined;
    if (!s || s.action !== 'fill')
      errors.push(`placeholder: step ${edit.placeholder.step} is not a fill`);
    else {
      const { value: _dropped, ...rest } = s;
      steps[edit.placeholder.step - 1] = { ...rest, placeholder: edit.placeholder.name };
    }
  }
  if (edit.remove) {
    const drop = new Set(edit.remove);
    for (const n of drop) if (n > steps.length) errors.push(`remove: no step ${n}`);
    if (!errors.length) {
      for (let i = steps.length; i >= 1; i--) if (drop.has(i)) steps.splice(i - 1, 1);
    }
  }
  if (edit.insert) {
    if (edit.insert.at > steps.length + 1)
      errors.push(`insert: "at" ${edit.insert.at} is past the end (${steps.length + 1})`);
    else steps.splice(edit.insert.at - 1, 0, edit.insert.step);
  }
  if (errors.length) return { ok: false, errors };
  let sources: Record<string, FlowSecretSource> | undefined = flow.sources
    ? nameDict(Object.entries(flow.sources))
    : undefined;
  if (edit.sources) {
    sources ??= nameDict<FlowSecretSource>();
    for (const [n, v] of Object.entries(edit.sources)) {
      if (v === null) delete sources[n];
      else sources[n] = v;
    }
  }
  const { sources: _old, ...rest } = flow;
  return parseFlowFile({
    ...rest,
    name: edit.rename ?? flow.name,
    ...(edit.description !== undefined ? { description: edit.description } : {}),
    steps,
    ...(sources && Object.keys(sources).length ? { sources } : {}),
  });
}

// ------------------------------------------------------------- export

/**
 * Source of a `flowRoute` function for an exported test, built from the same
 * secret-parameter rules (devtoolsCapture.ts) and doing the same steps as
 * `flowSafeUrl` and `flowRoute`, so an export checks a URL exactly as replay
 * does. A test compares the two on many URLs.
 */
export function flowRouteSource(ts: boolean): string[] {
  const names = `[${SECRET_PARAM_NAMES.map(jsString).join(', ')}]`;
  return [
    '// Where a URL leads: path, query and fragment, with secret parameters and value',
    '// fragments dropped, as the recording kept it.',
    `const SECRET_PARAMS = new Set(${names});`,
    `const SECRET_PARAM = new RegExp(${jsString(SECRET_PARAM_PATTERN_SOURCE)}, 'i');`,
    `const isSecret = (key${ts ? ': string' : ''}) => SECRET_PARAMS.has(key.toLowerCase()) || SECRET_PARAM.test(key.toLowerCase());`,
    `function safeFragment(hash${ts ? ': string' : ''})${ts ? ': string' : ''} {`,
    "  if (!hash || hash === '#') return hash;",
    '  const frag = hash.slice(1);',
    "  const q = frag.indexOf('?');",
    '  if (q >= 0) {',
    '    const params = new URLSearchParams(frag.slice(q + 1));',
    '    let removed = false;',
    '    for (const key of [...params.keys()]) {',
    '      if (isSecret(key)) {',
    '        params.delete(key);',
    '        removed = true;',
    '      }',
    '    }',
    '    if (!removed) return hash;',
    '    const rest = params.toString();',
    "    return `#${frag.slice(0, q)}${rest ? `?${rest}` : ''}`;",
    '  }',
    "  if (frag.includes('=')) {",
    "    for (const key of new URLSearchParams(frag).keys()) if (isSecret(key)) return '';",
    '  }',
    '  return hash;',
    '}',
    `function flowRoute(url${ts ? ': string' : ''})${ts ? ': string' : ''} {`,
    '  const u = new URL(url);',
    "  u.username = '';",
    "  u.password = '';",
    '  for (const key of [...u.searchParams.keys()]) {',
    '    if (isSecret(key)) u.searchParams.delete(key);',
    '  }',
    '  u.hash = safeFragment(u.hash);',
    '  const safe = new URL(u.toString());',
    "  return `${safe.pathname || '/'}${safe.search}${safe.hash}`;",
    '}',
    '',
  ];
}

/**
 * selectOption arguments with the step's own matching: recorded option values
 * match by value only (`{ value }`), so options sharing a label stay apart;
 * hand-written values match a value or a label, as Playwright's strings do.
 */
function selectArgs(step: Extract<FlowStep, { action: 'select' }>): string {
  const one = (v: string) => (step.labels ? `{ value: ${jsString(v)} }` : jsString(v));
  // An empty list clears a multiple select, in Playwright as in replay.
  return step.values.length === 1 ? one(step.values[0]) : `[${step.values.map(one).join(', ')}]`;
}

/** The language an export path asks for: plain JavaScript for .js, .mjs and .cjs. */
export function flowExportLanguage(file: string): 'ts' | 'js' {
  return /\.(m|c)?js$/i.test(file) ? 'js' : 'ts';
}

/**
 * A flow as a Playwright test file: role, label and test id locators where
 * the recorded selector allows, a CSS locator otherwise. URLs on the flow's
 * own origin start from `FLOW_BASE_URL` (the recorded origin by default);
 * placeholders are read from `FLOW_<NAME>` environment variables, listed in
 * the header comment.
 */
export function exportFlowAsPlaywright(
  flow: FlowFile,
  opts: {
    importFrom?: string;
    language?: 'ts' | 'js';
    /**
     * The session folder relative to the test file's folder (`../..`):
     * upload paths are kept relative to the session folder and resolved from
     * the test file, since Playwright resolves bare relative paths against
     * whatever directory the run starts in.
     */
    filesBase?: string;
  } = {},
): string {
  const ts = (opts.language ?? 'ts') === 'ts';
  const hasUploads = flow.steps.some((s) => s.action === 'upload');
  const checksRoutes = flow.steps.some(
    (s) => ('expectUrl' in s && !!s.expectUrl) || (s.action === 'wait' && !!s.url),
  );
  const origin = flowOrigin(flow);
  const placeholders = flowPlaceholders(flow.steps);
  const lines: string[] = [];
  const header = [
    `Recorded flow ${JSON.stringify(flow.name)}, exported from the Agent Hub debug browser.`,
    ...(flow.description ? flow.description.split(/\r\n|\r|\n|\u2028|\u2029/) : []),
  ];
  if (placeholders.length) {
    header.push('', 'Needs these environment variables:');
    for (const p of placeholders) header.push(`  ${placeholderEnvVar(p.name)}: ${p.label}`);
  }
  if (origin) header.push(`Set FLOW_BASE_URL to run against another origin than ${origin}.`);
  lines.push(
    '/**',
    ...header.map((h) => commentText(h)).map((h) => (h.trim() ? ` * ${h}` : ' *')),
    ' */',
    '',
  );
  lines.push(
    `import { test, expect } from ${jsString(opts.importFrom ?? '@playwright/test')};`,
    ...(hasUploads ? [`import path from 'path';`] : []),
    '',
  );
  if (origin) {
    lines.push(`const BASE_URL = process.env.FLOW_BASE_URL ?? ${jsString(origin)};`, '');
  }
  if (checksRoutes) lines.push(...flowRouteSource(ts));
  if (placeholders.length) {
    lines.push(
      ts ? 'function required(name: string): string {' : 'function required(name) {',
      '  const value = process.env[name];',
      '  if (!value) throw new Error(`Set ${name} to run this test.`);',
      '  return value;',
      '}',
      '',
    );
  }
  lines.push(`test(${jsString(flow.name)}, async ({ page }) => {`);
  if (hasUploads) {
    lines.push(
      `  const file = (p${ts ? ': string' : ''}) => path.join(path.dirname(test.info().file), ${jsString(opts.filesBase ?? '.')}, p);`,
    );
  }
  let pageVar = 'page';
  let popups = 0;
  const body: string[] = [];
  const url = (u: string) => {
    if (origin) {
      try {
        const parsed = new URL(u);
        if (parsed.origin === origin) {
          const rest = `${parsed.pathname}${parsed.search}${parsed.hash}`;
          return `\`\${BASE_URL}${rest.replace(/[`\\$]/g, '\\$&')}\``;
        }
      } catch {
        // fall through
      }
    }
    return jsString(u);
  };
  const loc = (t: FlowTarget) => flowSelectorLocator(t.selectors[0], pageVar);
  const expectUrl = (path: string | undefined) => {
    if (path)
      body.push(`await expect.poll(() => flowRoute(${pageVar}.url())).toBe(${jsString(path)});`);
  };
  /** An action that opens a tab: later steps act on that tab. */
  const opensTab = (popup: boolean | undefined, line: string) => {
    if (!popup) {
      body.push(line);
      return;
    }
    popups += 1;
    const name = popups === 1 ? 'popup' : `popup${popups}`;
    body.push(`const ${name}Promise = ${pageVar}.waitForEvent('popup');`);
    body.push(line);
    body.push(`const ${name} = await ${name}Promise;`);
    pageVar = name;
  };
  for (const step of flow.steps) {
    // The person's answer to the dialog this step opens, registered before it.
    if ('dialog' in step && step.dialog) {
      const answer =
        step.dialog === 'accept' && step.dialogPlaceholder
          ? `accept(required(${jsString(placeholderEnvVar(step.dialogPlaceholder))}))`
          : step.dialog === 'accept' && step.dialogText !== undefined
            ? `accept(${jsString(step.dialogText)})`
            : `${step.dialog}()`;
      body.push(`${pageVar}.once('dialog', (dialog) => dialog.${answer});`);
    }
    switch (step.action) {
      case 'navigate':
        body.push(`await ${pageVar}.goto(${url(step.url)});`);
        break;
      case 'click':
        opensTab(step.popup, `await ${loc(step.target)}.click();`);
        expectUrl(step.expectUrl);
        break;
      case 'fill':
        body.push(
          `await ${loc(step.target)}.fill(${step.placeholder ? `required(${jsString(placeholderEnvVar(step.placeholder))})` : jsString(step.value ?? '')});`,
        );
        expectUrl(step.expectUrl);
        break;
      case 'select':
        body.push(`await ${loc(step.target)}.selectOption(${selectArgs(step)});`);
        expectUrl(step.expectUrl);
        break;
      case 'check':
        body.push(`await ${loc(step.target)}.check();`);
        break;
      case 'uncheck':
        body.push(`await ${loc(step.target)}.uncheck();`);
        break;
      case 'press':
        opensTab(
          step.popup,
          step.target
            ? `await ${loc(step.target)}.press(${jsString(step.key)});`
            : `await ${pageVar}.keyboard.press(${jsString(step.key)});`,
        );
        expectUrl(step.expectUrl);
        break;
      case 'upload':
        body.push(
          `await ${loc(step.target)}.setInputFiles([${step.files.map((f) => `file(${jsString(f)})`).join(', ')}]);`,
        );
        break;
      case 'wait':
        if (step.url)
          body.push(
            `await expect.poll(() => flowRoute(${pageVar}.url())).toBe(${jsString(step.url)});`,
          );
        if (step.ms !== undefined) body.push(`await ${pageVar}.waitForTimeout(${step.ms});`);
        break;
    }
  }
  lines.push(...body.map((b) => `  ${b}`), '});', '');
  return lines.join('\n');
}

// ------------------------------------------------------------- server to Electron

/**
 * Ops the local server sends Electron main while it runs a flow. They are
 * not agent ops (the agent's parser never produces them): they hand Electron
 * placeholder values to hold for one run, ask the person for missing ones in
 * the Browser view, and end the run, which drops every value it held.
 */
export type DevtoolsFlowInternalAction =
  | {
      op: 'flow_secrets';
      runId: string;
      values: Record<string, string>;
      /**
       * Values from a stored source (a credential request or a skill
       * credential) are held only with their sites: Electron checks each seal
       * and types the value only on a page at one of them. Values without
       * bindings are the person's own (typed in the Browser view).
       */
      bindings?: Record<string, FlowSiteBinding[]>;
    }
  | { op: 'flow_prompt'; runId: string; flow: string; placeholders: FlowPlaceholder[] }
  | { op: 'flow_prompt_status'; runId: string }
  | { op: 'flow_end'; runId: string };

export const DEVTOOLS_FLOW_INTERNAL_OPS = [
  'flow_secrets',
  'flow_prompt',
  'flow_prompt_status',
  'flow_end',
] as const;

export function isDevtoolsFlowInternalOp(op: unknown): op is DevtoolsFlowInternalAction['op'] {
  return typeof op === 'string' && (DEVTOOLS_FLOW_INTERNAL_OPS as readonly string[]).includes(op);
}

export type FlowPromptState = 'waiting' | 'ready' | 'cancelled' | 'none';

export interface DevtoolsFlowInternalData {
  op: 'flow_internal';
  /** flow_prompt and flow_prompt_status: where the person's answer stands. */
  state?: FlowPromptState;
  /** Placeholder names Electron holds values for in this run. */
  held?: string[];
  /** flow_secrets: names not held because a site's seal did not check out, with why. */
  refused?: Array<{ name: string; reason: string }>;
}

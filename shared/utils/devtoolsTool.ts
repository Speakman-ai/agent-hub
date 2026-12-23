/**
 * The agent's `devtools` ReAct tool: ops on a debug browser driven over the
 * DevTools protocol. Op names, argument parsing and result shapes live here
 * so every browser that can serve them (the Electron debug browser now, the
 * Hub's cloud browser later) offers the same set.
 *
 * Read ops are listed in `DEVTOOLS_READ_OPS`. Control, debugger and
 * performance ops join `DEVTOOLS_OPS` under their own names; every op takes
 * an optional `tab` (a tab id from `tabs`), defaulting to the active tab.
 *
 * Parsing is plain TypeScript, not Zod: this module is imported by Electron
 * main, which does not ship Zod.
 */
import type {
  CaptureAttachState,
  CaptureBodyResult,
  CaptureRecord,
  ConsoleLevel,
  ConsoleRecord,
  ExceptionRecord,
  NetworkRecord,
  StatusClass,
} from './devtoolsCapture.js';
import { MASK, isSecretParam } from './devtoolsCapture.js';
import {
  DEVTOOLS_CONTROL_OPS,
  isDevtoolsControlOp,
  parseDevtoolsControlAction,
  type DevtoolsControlAction,
  type DevtoolsControlData,
  type EmulationState,
  type ThrottleState,
} from './devtoolsControl.js';
import type { CoverageSummary, HeapComparison, HeapSummary, TraceSummary } from './devtoolsPerf.js';
import {
  DEVTOOLS_DEBUGGER_OPS,
  isDevtoolsDebuggerOp,
  parseDevtoolsDebuggerAction,
  type DevtoolsDebuggerAction,
  type DevtoolsDebuggerData,
} from './devtoolsDebugger.js';
import {
  DEVTOOLS_FLOW_OPS,
  isDevtoolsFlowOp,
  parseDevtoolsFlowAction,
  type DevtoolsFlowAction,
  type DevtoolsFlowInternalAction,
  type DevtoolsFlowInternalData,
} from './devtoolsFlows.js';

export const DEVTOOLS_TOOL = 'devtools';

export const DEVTOOLS_READ_OPS = [
  'tabs',
  'console',
  'errors',
  'network',
  'network_detail',
  'dom',
  'accessibility',
  'storage',
  'screenshot',
] as const;
export type DevtoolsReadOp = (typeof DEVTOOLS_READ_OPS)[number];

/** Ops that measure: a trace, a heap snapshot, coverage. Summaries in devtoolsPerf.ts. */
export const DEVTOOLS_PERF_OPS = ['trace', 'heap', 'coverage'] as const;
export type DevtoolsPerfOp = (typeof DEVTOOLS_PERF_OPS)[number];

export function isDevtoolsPerfOp(op: string): op is DevtoolsPerfOp {
  return (DEVTOOLS_PERF_OPS as readonly string[]).includes(op);
}

/** Every op the tool accepts: reads, control ops (devtoolsControl.ts), measuring ops, debugger ops (devtoolsDebugger.ts), then recorded flows (devtoolsFlows.ts). */
export const DEVTOOLS_OPS: readonly string[] = [
  ...DEVTOOLS_READ_OPS,
  ...DEVTOOLS_CONTROL_OPS,
  ...DEVTOOLS_PERF_OPS,
  ...DEVTOOLS_DEBUGGER_OPS,
  ...DEVTOOLS_FLOW_OPS,
];
export const DEVTOOLS_OP_SET: ReadonlySet<string> = new Set(DEVTOOLS_OPS);

/**
 * What a devtools op does to a site, which decides how the site policy
 * treats it off loopback (loopback is always open):
 * - `read`: plain reads. Refused on a blocked site, free elsewhere.
 * - `read_sensitive`: storage and request or response bodies. An `ask` site
 *   raises an approval.
 * - `navigate`: loading a URL; judged by the destination, refused on a
 *   blocked site, free elsewhere.
 * - `input`: clicks, typing, key presses, uploads and dialog answers, like
 *   the cloud browser tool's click and type: an `ask` site raises an approval.
 * - `evaluate`, `write_storage`, `intercept`, `pause`: script evaluation,
 *   cookie or storage writes, request interception or modification, pausing
 *   the page in the JS debugger. They ask on every site the human has not
 *   allowed (an allow policy or an Always allow rule), not only `ask` sites.
 */
export const DEVTOOLS_ACTION_KINDS = [
  'read',
  'read_sensitive',
  'navigate',
  'input',
  'evaluate',
  'write_storage',
  'intercept',
  'pause',
  /** A flow run types a stored secret (a credential request's or a skill credential's value). */
  'secret',
] as const;
export type DevtoolsActionKind = (typeof DEVTOOLS_ACTION_KINDS)[number];

export function isDevtoolsActionKind(v: unknown): v is DevtoolsActionKind {
  return typeof v === 'string' && (DEVTOOLS_ACTION_KINDS as readonly string[]).includes(v);
}

/** Kinds that change the page or what it sends; they need an allowed site or an approval. */
export function devtoolsKindIsControl(kind: DevtoolsActionKind): boolean {
  return kind !== 'read' && kind !== 'read_sensitive' && kind !== 'navigate' && kind !== 'input';
}

/** Kinds an `ask` site raises an approval for; the rest only meet block rules. */
export function devtoolsKindIsGated(kind: DevtoolsActionKind): boolean {
  return kind !== 'read' && kind !== 'navigate';
}

/**
 * Read ops the Hub's cloud surfaces (the `browser` and `preview` tools) offer
 * under the same names and arguments. `tabs` and `screenshot` are left out:
 * those tools drive one page and already have their own screenshot op.
 */
export const CLOUD_INSPECT_OPS = [
  'console',
  'errors',
  'network',
  'network_detail',
  'dom',
  'accessibility',
  'storage',
] as const;
export type CloudInspectOp = (typeof CLOUD_INSPECT_OPS)[number];
export const CLOUD_INSPECT_OP_SET: ReadonlySet<string> = new Set(CLOUD_INSPECT_OPS);

/**
 * Debug browser ops (request interception, the JavaScript debugger,
 * performance and memory) that only the desktop app's debug browser offers.
 * The cloud surfaces answer them with `desktopOnlyOpMessage` instead of
 * running them.
 */
export const DEVTOOLS_DESKTOP_ONLY_OPS = [
  'intercept',
  'interception',
  'block_request',
  'mock_response',
  'debugger',
  'breakpoint',
  'breakpoints',
  'set_breakpoint',
  'remove_breakpoint',
  'pause_on_exceptions',
  'pause',
  'wait_for_pause',
  'resume',
  'step_over',
  'step_into',
  'step_out',
  'call_stack',
  'scope',
  'evaluate_on_frame',
  'performance',
  'performance_trace',
  'trace',
  'memory',
  'heap',
  'heap_snapshot',
  'coverage',
] as const;
export const DEVTOOLS_DESKTOP_ONLY_OP_SET: ReadonlySet<string> = new Set(DEVTOOLS_DESKTOP_ONLY_OPS);

/** What a cloud surface says when asked for a desktop-only op. */
export function desktopOnlyOpMessage(tool: string, op: string): string {
  return [
    `## ${tool}: ${op} is desktop-only`,
    '',
    `\`${op}\` (request interception, the JavaScript debugger, performance and memory) is available only in the Agent Hub desktop app's debug browser, through the \`devtools\` tool in a Code mode window. The ${tool} tool can read console, errors, network, network_detail, dom, accessibility and storage. Nothing was done.`,
  ].join('\n');
}

export const DEVTOOLS_LIST_DEFAULT_LIMIT = { console: 50, errors: 20, network: 50 } as const;
export const DEVTOOLS_LIST_MAX_LIMIT = 200;
export const DEVTOOLS_DOM_DEFAULT_CHARS = 4000;
export const DEVTOOLS_DOM_MAX_CHARS = 20_000;
export const DEVTOOLS_AX_DEFAULT_NODES = 300;
export const DEVTOOLS_AX_MAX_NODES = 1000;
export const DEVTOOLS_BODY_DEFAULT_BYTES = 16 * 1024;
export const DEVTOOLS_BODY_MAX_BYTES = 256 * 1024;
/** Characters of a storage value shown. */
export const DEVTOOLS_STORAGE_VALUE_CHARS = 200;
export const DEVTOOLS_STORAGE_MAX_ITEMS = 100;
/** A full-page screenshot is cut to this height (CSS pixels). */
export const DEVTOOLS_FULL_PAGE_MAX_HEIGHT = 8000;
/** Characters of visible page text returned with a screenshot. */
export const DEVTOOLS_SCREENSHOT_TEXT_CHARS = 4000;

/** After the load event, a trace or coverage run around a load keeps recording this long. */
export const DEVTOOLS_SETTLE_DEFAULT_MS = 3000;
export const DEVTOOLS_SETTLE_MAX_MS = 10_000;
/** How long a load may take before a trace or coverage run stops waiting for it. */
export const DEVTOOLS_LOAD_TIMEOUT_MS = 30_000;
/** A trace started with mode `start` stops by itself after this long. */
export const DEVTOOLS_TRACE_DEFAULT_MS = 15_000;
export const DEVTOOLS_TRACE_MAX_MS = 60_000;
/** Coverage started with mode `start` stops by itself after this long. */
export const DEVTOOLS_COVERAGE_DEFAULT_MS = 30_000;
export const DEVTOOLS_COVERAGE_MAX_MS = 120_000;

/** Computed styles returned when `styles` is not given: the ones that explain most layout bugs. */
export const DEVTOOLS_DEFAULT_STYLES = [
  'display',
  'visibility',
  'opacity',
  'position',
  'z-index',
  'width',
  'height',
  'overflow',
  'color',
  'background-color',
  'font-size',
  'pointer-events',
] as const;

export type StorageKind = 'cookies' | 'local' | 'session' | 'indexeddb';
export const STORAGE_KINDS: readonly StorageKind[] = ['cookies', 'local', 'session', 'indexeddb'];

/** Records after an id, or at or after a time (epoch ms). */
export type DevtoolsSince = { id: number } | { ts: number };

/** A status filter: an exact code or a class (`4xx`, `failed`). */
export type DevtoolsStatusFilter = number | StatusClass;

interface TabArg {
  /** Tab id from `tabs`; the active tab when absent. */
  tab?: number;
}

export type DevtoolsAction =
  | ({ op: 'tabs' } & TabArg)
  | ({
      op: 'console';
      level?: ConsoleLevel[];
      text?: string;
      since?: DevtoolsSince;
      limit?: number;
    } & TabArg)
  | ({ op: 'errors'; text?: string; since?: DevtoolsSince; limit?: number } & TabArg)
  | ({
      op: 'network';
      status?: DevtoolsStatusFilter[];
      type?: string[];
      /** Case-insensitive substring, or a glob with `*`. */
      url?: string;
      method?: string;
      failed?: boolean;
      since?: DevtoolsSince;
      limit?: number;
    } & TabArg)
  | ({
      op: 'network_detail';
      /** Record id from `network`, or the protocol request id. */
      id: number | string;
      body: 'response' | 'request' | 'none';
      maxBytes?: number;
    } & TabArg)
  | ({
      op: 'dom';
      selector: string;
      /** Which match to show, 0-based. */
      index?: number;
      /** Named properties, `all`, or `none`; the default set when absent. */
      styles?: string[] | 'all' | 'none';
      box?: boolean;
      /** Matched CSS rules for the element. */
      rules?: boolean;
      maxChars?: number;
    } & TabArg)
  | ({ op: 'accessibility'; selector?: string; maxNodes?: number } & TabArg)
  | ({ op: 'storage'; kinds: StorageKind[]; filter?: string } & TabArg)
  | ({ op: 'screenshot'; mode: 'viewport' | 'full' | 'element'; selector?: string } & TabArg)
  | DevtoolsControlAction
  | DevtoolsDebuggerAction
  | ({ op: 'trace' } & DevtoolsCaptureArgs & TabArg)
  | ({ op: 'coverage' } & DevtoolsCaptureArgs & TabArg)
  | ({
      op: 'heap';
      /** Collect garbage first (default). */
      gc: boolean;
      /** Diff against the tab's previous snapshot taken this turn. */
      compare?: 'previous';
    } & TabArg)
  | DevtoolsFlowAction;

/**
 * How a trace or coverage run is framed: around a reload of the tab, around
 * loading `url` in it, or around an action window between `start` and `stop`
 * (the run stops by itself after `durationMs`). `cancel` stops a running one
 * and discards it.
 */
export type DevtoolsCaptureMode = 'reload' | 'navigate' | 'start' | 'stop' | 'cancel';

export interface DevtoolsCaptureArgs {
  mode: DevtoolsCaptureMode;
  /** navigate: an absolute http(s) URL. */
  url?: string;
  /** reload / navigate: keep recording this long after the load event. */
  settleMs?: number;
  /** start: stop by itself after this long. */
  durationMs?: number;
}

export type DevtoolsParseResult =
  | { ok: true; action: DevtoolsAction }
  | { ok: false; detail: string };

const CONSOLE_LEVELS: readonly ConsoleLevel[] = [
  'verbose',
  'debug',
  'log',
  'info',
  'warning',
  'error',
];

function list(v: unknown): unknown[] | undefined {
  if (v === undefined || v === null) return undefined;
  return Array.isArray(v) ? v : [v];
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function int(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.floor(v);
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) return Number(v.trim());
  return undefined;
}

function clampLimit(v: unknown, fallback: number): number {
  const n = int(v);
  if (n === undefined) return fallback;
  return Math.min(Math.max(n, 1), DEVTOOLS_LIST_MAX_LIMIT);
}

function clampMs(v: unknown, min: number, max: number): number | undefined {
  const n = int(v);
  return n === undefined ? undefined : Math.min(Math.max(n, min), max);
}

const CAPTURE_MODES: readonly DevtoolsCaptureMode[] = [
  'reload',
  'navigate',
  'start',
  'stop',
  'cancel',
];

function parseCaptureArgs(op: string, raw: Record<string, unknown>): DevtoolsCaptureArgs | string {
  const url = str(raw.url);
  const modeRaw = typeof raw.mode === 'string' ? raw.mode.trim().toLowerCase() : '';
  const mode = (modeRaw || (url ? 'navigate' : 'reload')) as DevtoolsCaptureMode;
  if (!CAPTURE_MODES.includes(mode)) {
    return `devtools ${op} mode must be ${CAPTURE_MODES.join(', ')}`;
  }
  if (mode === 'navigate') {
    let ok = false;
    try {
      const u = new URL(url ?? '');
      ok = u.protocol === 'http:' || u.protocol === 'https:';
    } catch {
      ok = false;
    }
    if (!ok) return `devtools ${op} mode navigate requires url, an absolute http(s) URL`;
  }
  const maxDuration = op === 'trace' ? DEVTOOLS_TRACE_MAX_MS : DEVTOOLS_COVERAGE_MAX_MS;
  const settleMs = clampMs(raw.settleMs, 0, DEVTOOLS_SETTLE_MAX_MS);
  const durationMs = clampMs(raw.durationMs, 1000, maxDuration);
  return {
    mode,
    ...(mode === 'navigate' ? { url } : {}),
    ...((mode === 'reload' || mode === 'navigate') && settleMs !== undefined ? { settleMs } : {}),
    ...(mode === 'start' && durationMs !== undefined ? { durationMs } : {}),
  };
}

const AGO_UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000 };

/**
 * `since`: a record id (number), a relative time (`30s`, `5m`, `2h`) or an
 * ISO timestamp. Null when it is none of these.
 */
export function parseDevtoolsSince(v: unknown, now: number): DevtoolsSince | null {
  if (typeof v === 'number' && Number.isFinite(v)) return { id: Math.floor(v) };
  // Already parsed (the form the server sends on to the browser).
  if (v && typeof v === 'object') {
    const o = v as { id?: unknown; ts?: unknown };
    if (typeof o.id === 'number' && Number.isFinite(o.id)) return { id: Math.floor(o.id) };
    if (typeof o.ts === 'number' && Number.isFinite(o.ts)) return { ts: o.ts };
    return null;
  }
  if (typeof v !== 'string' || !v.trim()) return null;
  const t = v.trim();
  if (/^\d+$/.test(t)) return { id: Number(t) };
  const ago = /^(\d+)\s*([smh])$/i.exec(t);
  if (ago) return { ts: now - Number(ago[1]) * AGO_UNITS[ago[2].toLowerCase()] };
  const ts = Date.parse(t);
  return Number.isNaN(ts) ? null : { ts };
}

function parseLevels(v: unknown): ConsoleLevel[] | string {
  const out: ConsoleLevel[] = [];
  for (const raw of list(v) ?? []) {
    let l = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (l === 'warn') l = 'warning';
    if (l === 'err' || l === 'errors') l = 'error';
    if (!(CONSOLE_LEVELS as readonly string[]).includes(l)) {
      return `unknown console level ${JSON.stringify(raw)}; use ${CONSOLE_LEVELS.join(', ')}`;
    }
    out.push(l as ConsoleLevel);
  }
  return out;
}

/** `404`, `"4xx"`, `"failed"`, or `"error"` (4xx, 5xx and failed). */
function parseStatus(v: unknown): DevtoolsStatusFilter[] | string {
  const out: DevtoolsStatusFilter[] = [];
  for (const raw of list(v) ?? []) {
    if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 100 && raw <= 599) {
      out.push(raw);
      continue;
    }
    // A class already parsed (4 for 4xx).
    if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 5) {
      out.push(raw as StatusClass);
      continue;
    }
    const t = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (/^\d{3}$/.test(t)) out.push(Number(t));
    else if (/^[1-5]xx$/.test(t)) out.push(Number(t[0]) as StatusClass);
    else if (t === 'failed') out.push('failed');
    else if (t === 'error' || t === 'errors') out.push(4, 5, 'failed');
    else
      return `unknown status ${JSON.stringify(raw)}; use a code (404), a class (4xx), "failed" or "error"`;
  }
  return out;
}

function parseKinds(v: unknown): StorageKind[] | string {
  const raw = list(v);
  if (!raw || raw.length === 0) return [...STORAGE_KINDS];
  const out = new Set<StorageKind>();
  for (const k of raw) {
    let t = typeof k === 'string' ? k.trim().toLowerCase() : '';
    if (t === 'all') return [...STORAGE_KINDS];
    if (t === 'cookie') t = 'cookies';
    if (t === 'localstorage') t = 'local';
    if (t === 'sessionstorage') t = 'session';
    if (t === 'idb') t = 'indexeddb';
    if (!(STORAGE_KINDS as readonly string[]).includes(t)) {
      return `unknown storage kind ${JSON.stringify(k)}; use ${STORAGE_KINDS.join(', ')} or all`;
    }
    out.add(t as StorageKind);
  }
  return [...out];
}

/**
 * Validate one `{"tool":"devtools", ...}` action. `now` resolves relative
 * `since` values.
 */
export function parseDevtoolsAction(
  raw: Record<string, unknown>,
  now: number = Date.now(),
): DevtoolsParseResult {
  const op = typeof raw.op === 'string' ? raw.op.trim().toLowerCase() : '';
  if (!DEVTOOLS_OP_SET.has(op)) {
    return { ok: false, detail: `devtools action requires op, one of: ${DEVTOOLS_OPS.join(', ')}` };
  }
  const tabArg: TabArg = {};
  if (raw.tab !== undefined) {
    const tab = int(raw.tab);
    if (tab === undefined || tab < 1) {
      return { ok: false, detail: 'devtools tab must be a tab id from {"op":"tabs"}' };
    }
    tabArg.tab = tab;
  }
  let since: DevtoolsSince | undefined;
  if (raw.since !== undefined) {
    const s = parseDevtoolsSince(raw.since, now);
    if (!s) {
      return {
        ok: false,
        detail: 'devtools since must be a record id, a relative time (30s, 5m, 2h) or an ISO time',
      };
    }
    since = s;
  }
  if (isDevtoolsControlOp(op)) return parseDevtoolsControlAction(op, raw, tabArg);
  if (isDevtoolsDebuggerOp(op)) return parseDevtoolsDebuggerAction(op, raw, tabArg);
  if (isDevtoolsFlowOp(op)) return parseDevtoolsFlowAction(op, raw);
  const text = str(raw.text);
  switch (op) {
    case 'tabs':
      return { ok: true, action: { op, ...tabArg } };
    case 'console': {
      const level = parseLevels(raw.level ?? raw.levels);
      if (typeof level === 'string') return { ok: false, detail: `devtools console: ${level}` };
      return {
        ok: true,
        action: {
          op,
          ...tabArg,
          ...(level.length ? { level } : {}),
          ...(text ? { text } : {}),
          ...(since ? { since } : {}),
          limit: clampLimit(raw.limit, DEVTOOLS_LIST_DEFAULT_LIMIT.console),
        },
      };
    }
    case 'errors':
      return {
        ok: true,
        action: {
          op,
          ...tabArg,
          ...(text ? { text } : {}),
          ...(since ? { since } : {}),
          limit: clampLimit(raw.limit, DEVTOOLS_LIST_DEFAULT_LIMIT.errors),
        },
      };
    case 'network': {
      const status = parseStatus(raw.status);
      if (typeof status === 'string') return { ok: false, detail: `devtools network: ${status}` };
      const type = (list(raw.type ?? raw.types) ?? [])
        .map((t) => (typeof t === 'string' ? t.trim() : ''))
        .filter(Boolean);
      const url = str(raw.url);
      const method = str(raw.method)?.toUpperCase();
      return {
        ok: true,
        action: {
          op,
          ...tabArg,
          ...(status.length ? { status } : {}),
          ...(type.length ? { type } : {}),
          ...(url ? { url } : {}),
          ...(method ? { method } : {}),
          ...(raw.failed === true ? { failed: true } : {}),
          ...(since ? { since } : {}),
          limit: clampLimit(raw.limit, DEVTOOLS_LIST_DEFAULT_LIMIT.network),
        },
      };
    }
    case 'network_detail': {
      const idRaw = raw.id ?? raw.request ?? raw.requestId;
      const id = int(idRaw) ?? str(idRaw);
      if (id === undefined) {
        return {
          ok: false,
          detail: 'devtools network_detail requires id (the record id from {"op":"network"})',
        };
      }
      const bodyRaw = raw.body;
      const body =
        bodyRaw === false || bodyRaw === 'none'
          ? 'none'
          : bodyRaw === 'request'
            ? 'request'
            : bodyRaw === undefined || bodyRaw === true || bodyRaw === 'response'
              ? 'response'
              : null;
      if (!body) {
        return {
          ok: false,
          detail: 'devtools network_detail body must be response, request or none',
        };
      }
      const maxBytes = int(raw.maxBytes);
      return {
        ok: true,
        action: {
          op,
          ...tabArg,
          id,
          body,
          ...(maxBytes !== undefined
            ? { maxBytes: Math.min(Math.max(maxBytes, 256), DEVTOOLS_BODY_MAX_BYTES) }
            : {}),
        },
      };
    }
    case 'dom': {
      const selector = str(raw.selector ?? raw.target);
      if (!selector) return { ok: false, detail: 'devtools dom requires selector (CSS)' };
      let styles: string[] | 'all' | 'none' | undefined;
      if (raw.styles === 'all' || raw.styles === true) styles = 'all';
      else if (raw.styles === 'none' || raw.styles === false) styles = 'none';
      else if (raw.styles !== undefined) {
        const names = (list(raw.styles) ?? [])
          .map((s) => (typeof s === 'string' ? s.trim().toLowerCase() : ''))
          .filter(Boolean);
        if (!names.length) {
          return {
            ok: false,
            detail: 'devtools dom styles must be property names, "all" or "none"',
          };
        }
        styles = names.slice(0, 100);
      }
      const index = int(raw.index);
      const maxChars = int(raw.maxChars);
      return {
        ok: true,
        action: {
          op,
          ...tabArg,
          selector,
          ...(index !== undefined ? { index: Math.max(0, index) } : {}),
          ...(styles !== undefined ? { styles } : {}),
          ...(raw.box === false ? { box: false } : {}),
          ...(raw.rules === true ? { rules: true } : {}),
          ...(maxChars !== undefined
            ? { maxChars: Math.min(Math.max(maxChars, 200), DEVTOOLS_DOM_MAX_CHARS) }
            : {}),
        },
      };
    }
    case 'accessibility': {
      const selector = str(raw.selector ?? raw.target);
      const maxNodes = int(raw.maxNodes);
      return {
        ok: true,
        action: {
          op,
          ...tabArg,
          ...(selector ? { selector } : {}),
          ...(maxNodes !== undefined
            ? { maxNodes: Math.min(Math.max(maxNodes, 10), DEVTOOLS_AX_MAX_NODES) }
            : {}),
        },
      };
    }
    case 'storage': {
      const kinds = parseKinds(raw.kind ?? raw.kinds);
      if (typeof kinds === 'string') return { ok: false, detail: `devtools storage: ${kinds}` };
      const filter = str(raw.filter ?? raw.key);
      return { ok: true, action: { op, ...tabArg, kinds, ...(filter ? { filter } : {}) } };
    }
    case 'screenshot': {
      const selector = str(raw.selector ?? raw.target);
      const modeRaw = typeof raw.mode === 'string' ? raw.mode.trim().toLowerCase() : '';
      const mode =
        modeRaw === 'full' ||
        modeRaw === 'fullpage' ||
        modeRaw === 'full_page' ||
        raw.fullPage === true
          ? 'full'
          : modeRaw === 'element' || (!modeRaw && selector)
            ? 'element'
            : modeRaw === '' || modeRaw === 'viewport'
              ? 'viewport'
              : null;
      if (!mode) {
        return { ok: false, detail: 'devtools screenshot mode must be viewport, full or element' };
      }
      if (mode === 'element' && !selector) {
        return { ok: false, detail: 'devtools screenshot mode element requires selector' };
      }
      return {
        ok: true,
        action: { op, ...tabArg, mode, ...(mode === 'element' ? { selector } : {}) },
      };
    }
    case 'trace':
    case 'coverage': {
      const args = parseCaptureArgs(op, raw);
      if (typeof args === 'string') return { ok: false, detail: args };
      return { ok: true, action: { op, ...tabArg, ...args } };
    }
    case 'heap': {
      if (raw.compare !== undefined && raw.compare !== 'previous' && raw.compare !== false) {
        return { ok: false, detail: 'devtools heap compare must be "previous"' };
      }
      return {
        ok: true,
        action: {
          op,
          ...tabArg,
          gc: raw.gc !== false,
          ...(raw.compare === 'previous' ? { compare: 'previous' as const } : {}),
        },
      };
    }
  }
  return { ok: false, detail: `devtools op ${op} is not supported` };
}

/**
 * Reads whose result can include child frames' content: a screenshot paints
 * every frame, and the accessibility tree takes in-process frames. Their
 * frame inventory is checked and watched; other page reads see only the
 * main document.
 */
export function readsChildFrames(op: string): boolean {
  return op === 'screenshot' || op === 'accessibility';
}

/**
 * Reads that can expose credentials the page holds: storage values, bodies,
 * and heap snapshots (anything the page keeps in memory).
 */
export function isSensitiveDevtoolsRead(action: DevtoolsAction): boolean {
  if (action.op === 'storage' || action.op === 'heap') return true;
  return action.op === 'network_detail' && action.body !== 'none';
}

// ------------------------------------------------------------- results

export type DevtoolsErrorCode =
  | 'busy'
  | 'refused'
  | 'not_interactable'
  | 'no_window'
  | 'not_here'
  | 'no_tab'
  | 'tab_changed'
  | 'no_match'
  | 'not_attached'
  | 'unknown_request'
  | 'bad_request'
  | 'timeout'
  | 'busy'
  | 'failed';

export interface DevtoolsTabInfo {
  id: number;
  url: string;
  title: string;
  active: boolean;
  loading: boolean;
  capture: CaptureAttachState | null;
  /**
   * The main frame's security origin as Chromium reports it
   * (Page.getFrameTree), which an about:blank or data: page does not show in
   * its URL. Null when it could not be read (recording paused, detached).
   */
  documentOrigin?: string | null;
  /** Security origins of the child frames (iframes); null when they could not be read. */
  frameOrigins?: string[] | null;
  /** The tab whose page opened this one (a popup), as Chromium reported it; absent otherwise. */
  openerId?: number | null;
}

/**
 * The web origin a URL or origin string names: http, https, ws and wss, and
 * a blob: URL's inner origin. Null for about:, data:, opaque ("null") and
 * anything else that names no site.
 */
export function webOriginOf(text: string | null | undefined): string | null {
  if (!text) return null;
  try {
    const u = new URL(text);
    if (u.protocol === 'blob:') return webOriginOf(u.pathname);
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol) || !u.hostname) return null;
    return u.origin;
  } catch {
    return null;
  }
}

/**
 * The site a tab's document belongs to: its security origin when Chromium
 * reported a web one, else its URL's origin. Null when neither names a
 * site (an about:blank page another page wrote, a data: page), which a
 * caller with a site policy must treat as unknown, never as allowed.
 */
export function tabSiteOrigin(tab: { url: string; documentOrigin?: string | null }): string | null {
  return webOriginOf(tab.documentOrigin) ?? webOriginOf(tab.url);
}

export interface DevtoolsListData<T extends CaptureRecord = CaptureRecord> {
  /** Newest last; markers (navigations, gaps) included. */
  records: T[];
  /** Matching entries (markers not counted) before the limit. */
  total: number;
  /** Entries the buffer dropped to its limits. */
  dropped: number;
  lastId: number;
  /**
   * network: requests the agent's interception rules acted on, by protocol
   * request id, with what was done (`r1 stub 200`).
   */
  intercepted?: Record<string, string>;
  /** Stack positions the source-map lookup did not resolve in time; they show their URL. */
  framesUnmapped?: number;
}

export interface DevtoolsBoxModel {
  /** x, y, width, height of each box in CSS pixels. */
  content: [number, number, number, number];
  padding: [number, number, number, number];
  border: [number, number, number, number];
  margin: [number, number, number, number];
}

export interface DevtoolsDomData {
  matches: number;
  index: number;
  html: string;
  /** Full outer HTML length in characters. */
  htmlChars: number;
  box: DevtoolsBoxModel | null;
  /** Why there is no box (element not rendered). */
  boxNote?: string;
  styles: Record<string, string> | null;
  /** Properties the element has in all, when a subset is shown. */
  styleCount?: number;
  rules: Array<{ selector: string; origin: string; source: string | null; css: string }> | null;
}

export interface DevtoolsCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** Epoch seconds; -1 for a session cookie. */
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: string | null;
  size: number;
}

export interface DevtoolsStorageItem {
  key: string;
  value: string;
  /** Full value length when it was cut. */
  chars: number;
}

export interface DevtoolsStorageData {
  origin: string;
  /** Values of secret-looking keys and all cookie values are masked. */
  masked: boolean;
  cookies?: DevtoolsCookie[];
  local?: DevtoolsStorageItem[];
  session?: DevtoolsStorageItem[];
  indexeddb?: string[];
  /** Totals before `filter` and the item cap. */
  totals: Partial<Record<StorageKind, number>>;
  errors?: Partial<Record<StorageKind, string>>;
}

export interface DevtoolsScreenshotData {
  mode: 'viewport' | 'full' | 'element';
  mime: 'image/jpeg' | 'image/png';
  width: number;
  height: number;
  imageBase64: string;
  /** The page was taller than the full-page cap. */
  clipped?: boolean;
  /** Visible text of the page, for engines that cannot view images. */
  text: string;
  textChars: number;
}

export interface DevtoolsAxData {
  text: string;
  /** Meaningful nodes in the tree or subtree. */
  nodes: number;
  shown: number;
}

/** A trace or heap snapshot written to disk on the machine running the browser. */
export interface DevtoolsCaptureFile {
  path: string;
  bytes: number;
  filename: string;
  contentType: string;
}

/** What the control ops had set on a recorded tab. */
export interface DevtoolsRunConditions {
  emulation: EmulationState;
  throttle: ThrottleState;
  /** Interception rules active on the tab. */
  interceptRules: number;
}

/** What a trace or coverage run was framed around. */
interface DevtoolsRunInfo {
  mode: 'reload' | 'navigate' | 'start';
  /** The page loaded (reload / navigate). */
  url: string | null;
  /** The load event did not fire within DEVTOOLS_LOAD_TIMEOUT_MS. */
  loadTimedOut?: boolean;
  /** A `start` run reached its duration and stopped by itself. */
  autoStopped?: boolean;
  /** Recording length, ms. */
  recordedMs: number;
  /** The tab the data was recorded on. */
  tabId: number;
  /**
   * Web origins of every document the tab showed while recording (main
   * frame and frames), tracked live: what the data can hold.
   */
  documents: string[];
  /** False when the list could not be kept whole; a policy then refuses the result. */
  provenanceComplete: boolean;
  /**
   * Throttling, emulation and interception set on the tab by the control
   * ops when the recording stopped; absent when they could not be read.
   */
  conditions?: DevtoolsRunConditions;
}

export type DevtoolsPerfData =
  | { op: 'trace' | 'coverage'; state: 'started'; stopsInMs: number }
  | { op: 'trace' | 'coverage'; state: 'cancelled'; stopped: boolean }
  | ({
      op: 'trace';
      state: 'done';
      summary: TraceSummary;
      /** Chromium's trace buffer filled; the end of the trace is missing. */
      dataLoss: boolean;
      /** From the recorder's network buffer, for the recorded window. */
      requests: { slowest: NetworkRecord[]; largest: NetworkRecord[]; total: number };
      file: DevtoolsCaptureFile | null;
    } & DevtoolsRunInfo)
  | ({ op: 'coverage'; state: 'done'; summary: CoverageSummary } & DevtoolsRunInfo)
  | {
      op: 'heap';
      gc: boolean;
      summary: HeapSummary;
      file: DevtoolsCaptureFile | null;
      /** This snapshot's place in the tab's series this turn. */
      snapshot?: DevtoolsHeapSnapshotInfo;
      /** Present when `compare` was asked for. */
      compare?: DevtoolsHeapCompareResult;
    };

/** A heap snapshot's number in its tab's series, and whether it is kept to compare with. */
export interface DevtoolsHeapSnapshotInfo {
  /** 1 for the first snapshot of the tab kept this turn. */
  index: number;
  /** Kept for the next comparison (only its summary, never the file). */
  kept: boolean;
  /** Why it is kept with net change only, or not kept. */
  keptNote?: string;
}

export type DevtoolsHeapCompareResult =
  | {
      state: 'done';
      /** The earlier snapshot's number (see DevtoolsHeapSnapshotInfo.index). */
      previousIndex: number;
      /** Time between the two snapshots. */
      elapsedMs: number;
      comparison: HeapComparison;
    }
  /** Nothing to compare with yet; this snapshot is kept for the next call. */
  | { state: 'none'; reason: string };

export type DevtoolsOkData =
  | { op: 'chrome_access'; scope: 'once' | 'session' }
  | { op: 'chrome_access_done' }
  | {
      op: 'chrome_connect';
      outcome: 'connected' | 'already_connected' | 'cancelled' | 'timeout' | 'aborted';
      detail?: string;
    }
  | { op: 'probe'; connected: true }
  | { op: 'open_file' }
  | { op: 'tabs'; tabs: DevtoolsTabInfo[] }
  | ({ op: 'console' } & DevtoolsListData<
      ConsoleRecord | Extract<CaptureRecord, { kind: 'marker' }>
    >)
  | ({ op: 'errors' } & DevtoolsListData<
      ExceptionRecord | Extract<CaptureRecord, { kind: 'marker' }>
    >)
  | ({ op: 'network' } & DevtoolsListData<
      NetworkRecord | Extract<CaptureRecord, { kind: 'marker' }>
    >)
  | {
      op: 'network_detail';
      record: NetworkRecord;
      body: CaptureBodyResult | null;
      bodyPart: 'response' | 'request' | null;
      framesUnmapped?: number;
    }
  | ({ op: 'dom' } & DevtoolsDomData)
  | ({ op: 'accessibility' } & DevtoolsAxData)
  | ({ op: 'storage' } & DevtoolsStorageData)
  | ({ op: 'screenshot' } & DevtoolsScreenshotData)
  | DevtoolsControlData
  | DevtoolsPerfData
  | DevtoolsDebuggerData
  | DevtoolsFlowInternalData;

export type DevtoolsResult =
  | {
      ok: true;
      tab: DevtoolsTabInfo | null;
      data: DevtoolsOkData;
    }
  | {
      ok: false;
      op: string;
      code: DevtoolsErrorCode;
      error: string;
      tab?: DevtoolsTabInfo | null;
    };

/** Server to Electron: one op on the session's debug browser. */
export interface DevtoolsRequest {
  sessionId: string;
  /** The Hub the session belongs to; null for a session of the local server. */
  hubUrl: string | null;
  /**
   * `probe` answers whether the session has a Code mode window; `end_turn`
   * stops and discards the session's running trace and coverage.
   * `open_file` (the `editor` tool) opens a session file in the window's editor.
   * `chrome_access` (chrome relay only) asks the session's Hub for the
   * owner's permission before the chrome op `forOp`; `chrome_access_done`
   * reports that op finished, ending an Allow once answer;
   * `chrome_access_cancel` reports the turn waiting on it stopped.
   * `chrome_connect` waits on the Hub for the owner's extension to connect
   * (the Connect your Chrome card); `chrome_connect_cancel` ends that wait.
   */
  action:
    | DevtoolsAction
    | { op: 'probe' }
    | { op: 'end_turn' }
    | { op: 'open_file'; path: string; line?: number; column?: number }
    | { op: 'chrome_access'; forOp: string }
    | { op: 'chrome_access_done' }
    | { op: 'chrome_access_cancel' }
    | { op: 'chrome_connect'; reason: string }
    | { op: 'chrome_connect_cancel' }
    | DevtoolsFlowInternalAction;
  /**
   * The origin the server checked policy for. Electron refuses the op when
   * the tab is on another origin by the time it runs.
   */
  expectOrigin?: string | null;
  /**
   * network_detail: the URL (agent view) of the request the server approved
   * the body for. Electron refuses when the record now names another URL.
   */
  expectRequestUrl?: string;
}

// ------------------------------------------------------------- filters

function matchesSince(r: CaptureRecord, since: DevtoolsSince | undefined): boolean {
  if (!since) return true;
  return 'id' in since ? r.id > since.id : r.ts >= since.ts;
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(escaped, 'i');
}

function includesCi(hay: string | null | undefined, needle: string): boolean {
  return !!hay && hay.toLowerCase().includes(needle.toLowerCase());
}

const API_TYPES = ['xhr', 'fetch'];

/** Whether a network record passes a `network` action's filters. */
export function matchesNetworkFilter(
  r: NetworkRecord,
  a: Extract<DevtoolsAction, { op: 'network' }>,
): boolean {
  if (a.failed && r.state !== 'failed') return false;
  if (a.method && r.method.toUpperCase() !== a.method) return false;
  if (a.status?.length) {
    const hit = a.status.some((s) =>
      typeof s === 'number' && s >= 100
        ? r.status === s
        : s === 'failed'
          ? r.state === 'failed'
          : r.status !== null && Math.floor(r.status / 100) === s,
    );
    if (!hit) return false;
  }
  if (a.type?.length) {
    const t = r.resourceType.toLowerCase();
    const hit = a.type.some((want) => {
      const w = want.toLowerCase();
      return w === t || (w === 'api' && API_TYPES.includes(t));
    });
    if (!hit) return false;
  }
  if (a.url) {
    if (a.url.includes('*') ? !globToRegExp(a.url).test(r.url) : !includesCi(r.url, a.url)) {
      return false;
    }
  }
  return true;
}

/**
 * Apply a list action's filters to one buffer's records (oldest first) and
 * keep the newest `limit` matches. Markers inside the shown range stay so
 * navigations and gaps are visible; they do not count toward the limit.
 */
export function selectDevtoolsRecords<T extends CaptureRecord>(
  records: T[],
  a: Extract<DevtoolsAction, { op: 'console' | 'errors' | 'network' }>,
): { records: T[]; total: number } {
  const want = (r: T): boolean => {
    if (!matchesSince(r, a.since)) return false;
    if (r.kind === 'marker') return true;
    if (a.op === 'console') {
      if (r.kind !== 'console') return false;
      if (a.level?.length && !a.level.includes(r.level)) return false;
      if (a.text && !includesCi(r.text, a.text) && !includesCi(r.url, a.text)) return false;
      return true;
    }
    if (a.op === 'errors') {
      if (r.kind !== 'exception') return false;
      if (a.text && !includesCi(r.message, a.text) && !includesCi(r.url, a.text)) return false;
      return true;
    }
    if (r.kind !== 'network') return false;
    return matchesNetworkFilter(r, a);
  };
  const matched = records.filter(want);
  const entries = matched.filter((r) => r.kind !== 'marker');
  const limit = a.limit ?? DEVTOOLS_LIST_DEFAULT_LIMIT[a.op];
  if (entries.length <= limit) {
    return { records: trimMarkers(matched), total: entries.length };
  }
  const firstShown = entries[entries.length - limit];
  const shown = matched.filter((r) => r.id >= firstShown.id);
  return { records: shown, total: entries.length };
}

/** Drop leading markers older than the first entry, keeping the last of them for context. */
function trimMarkers<T extends CaptureRecord>(records: T[]): T[] {
  const first = records.findIndex((r) => r.kind !== 'marker');
  if (first <= 1) return records;
  return records.slice(first - 1);
}

// ------------------------------------------------------------- storage masking

const SECRET_STORAGE_KEY =
  /(token|secret|passw|pwd|auth|session|sid|jwt|credential|api[-_]?key|bearer|cookie|private[-_]?key|signature|refresh|access[-_]?key|otp|csrf|xsrf)/i;
const JWT_VALUE = /^eyJ[\w-]+\.[\w-]+\.[\w-]*$/;

/** Whether a localStorage / sessionStorage key or value looks like it holds a credential. */
export function isSecretStorageEntry(key: string, value: string): boolean {
  return isSecretParam(key) || SECRET_STORAGE_KEY.test(key) || JWT_VALUE.test(value.trim());
}

/** One storage item for the agent: secret-looking values masked when `masked`, others capped. */
export function storageItemForAgent(
  key: string,
  value: string,
  masked: boolean,
): DevtoolsStorageItem {
  if (masked && isSecretStorageEntry(key, value)) return { key, value: MASK, chars: value.length };
  return {
    key,
    value:
      value.length > DEVTOOLS_STORAGE_VALUE_CHARS
        ? `${value.slice(0, DEVTOOLS_STORAGE_VALUE_CHARS)}…`
        : value,
    chars: value.length,
  };
}

// ------------------------------------------------------------- accessibility

/** The subset of a protocol AXNode the renderer reads. */
export interface AxNodeLike {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  value?: { value?: unknown };
  properties?: Array<{ name: string; value?: { value?: unknown } }>;
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
}

const HOISTED_ROLES = new Set(['generic', 'none', 'GenericContainer', 'presentation', 'Section']);
const SKIPPED_ROLES = new Set(['InlineTextBox', 'LineBreak']);
const SHOWN_PROPS = [
  'focused',
  'disabled',
  'checked',
  'pressed',
  'expanded',
  'selected',
  'required',
  'invalid',
  'level',
  'modal',
  'hidden',
];

function axText(v: { value?: unknown } | undefined): string {
  const x = v?.value;
  return typeof x === 'string'
    ? x
    : typeof x === 'number' || typeof x === 'boolean'
      ? String(x)
      : '';
}

function oneLine(s: string, max: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/**
 * The accessibility tree as indented text, pruned to nodes that mean
 * something to a reader: ignored nodes and text boxes go, unnamed generic
 * containers are skipped with their children lifted, and a text node that
 * repeats its parent's name is dropped. `rootBackendNodeId` limits it to the
 * subtree of one DOM element.
 */
export function renderAxTree(
  nodes: AxNodeLike[],
  opts: { rootBackendNodeId?: number; maxNodes?: number } = {},
): DevtoolsAxData & { found: boolean } {
  const maxNodes = opts.maxNodes ?? DEVTOOLS_AX_DEFAULT_NODES;
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  let roots: AxNodeLike[];
  if (opts.rootBackendNodeId !== undefined) {
    const hit = nodes.find((n) => n.backendDOMNodeId === opts.rootBackendNodeId);
    if (!hit) return { text: '', nodes: 0, shown: 0, found: false };
    roots = [hit];
  } else {
    roots = nodes.filter((n) => !n.parentId || !byId.has(n.parentId));
  }
  const lines: string[] = [];
  let count = 0;
  const seen = new Set<string>();
  const visit = (node: AxNodeLike, depth: number, parentName: string) => {
    if (seen.has(node.nodeId)) return;
    seen.add(node.nodeId);
    const role = axText(node.role);
    const name = oneLine(axText(node.name), 120);
    const kids = (node.childIds ?? [])
      .map((id) => byId.get(id))
      .filter((n): n is AxNodeLike => !!n);
    const lift =
      node.ignored ||
      SKIPPED_ROLES.has(role) ||
      (HOISTED_ROLES.has(role) && !name) ||
      (role === 'StaticText' && (!name || name === parentName));
    if (lift) {
      for (const k of kids) visit(k, depth, parentName);
      return;
    }
    count++;
    if (count <= maxNodes) {
      const props = (node.properties ?? [])
        .filter((p) => SHOWN_PROPS.includes(p.name))
        .map((p) => {
          const v = axText(p.value);
          return v === 'true' ? p.name : `${p.name}=${v}`;
        })
        .filter((p) => !p.endsWith('=false') && p !== 'false');
      const value = oneLine(axText(node.value), 80);
      const label = role === 'StaticText' ? 'text' : role || 'node';
      lines.push(
        `${'  '.repeat(depth)}${label}${name ? ` "${name}"` : ''}${value ? ` value="${value}"` : ''}${props.length ? ` [${props.join(', ')}]` : ''}`,
      );
    }
    for (const k of kids) visit(k, depth + 1, name);
  };
  for (const r of roots) visit(r, 0, '');
  return {
    text: lines.join('\n'),
    nodes: count,
    shown: Math.min(count, maxNodes),
    found: true,
  };
}

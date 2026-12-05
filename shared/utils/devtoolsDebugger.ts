/**
 * The `devtools` tool's JavaScript debugger ops: breakpoints by worktree
 * file (through source maps) or by script URL, logpoints, pause on
 * exceptions, the call stack, scope variables, evaluation in a frame,
 * stepping and resuming. Defined here once for every browser that can serve
 * them; the Electron debug browser runs them (debug-browser-debugger.ts).
 *
 * A paused page is never left frozen: Electron main resumes it when the
 * pause timeout fires, when the agent's turn ends, and whenever the person
 * presses Resume. `nextAutoResumeAt` is the timeout rule.
 *
 * Plain TypeScript, no runtime imports from devtoolsTool.ts (it imports this
 * module) and no Zod: Electron main imports it.
 */
import type { DevtoolsActionKind } from './devtoolsTool.js';
import type { DevtoolsEvaluateError, DevtoolsEvaluateValue } from './devtoolsControl.js';

export const DEVTOOLS_DEBUGGER_OPS = [
  'set_breakpoint',
  'remove_breakpoint',
  'breakpoints',
  'pause_on_exceptions',
  'pause',
  'wait_for_pause',
  'call_stack',
  'scope',
  'evaluate_on_frame',
  'step_over',
  'step_into',
  'step_out',
  'resume',
  'debugger',
] as const;
export type DevtoolsDebuggerOp = (typeof DEVTOOLS_DEBUGGER_OPS)[number];

const DEBUGGER_OP_SET: ReadonlySet<string> = new Set(DEVTOOLS_DEBUGGER_OPS);

export function isDevtoolsDebuggerOp(op: unknown): op is DevtoolsDebuggerOp {
  return typeof op === 'string' && DEBUGGER_OP_SET.has(op);
}

// ------------------------------------------------------------- limits

/** How long a pause lasts with no debugger op from the agent before the page resumes on its own. */
export const DEBUGGER_PAUSE_TIMEOUT_DEFAULT_MS = 60_000;
export const DEBUGGER_PAUSE_TIMEOUT_MIN_MS = 5_000;
export const DEBUGGER_PAUSE_TIMEOUT_MAX_MS = 300_000;
/** No pause outlasts this, however busy the agent keeps it. */
export const DEBUGGER_PAUSE_HARD_MAX_MS = 600_000;
export const DEBUGGER_WAIT_DEFAULT_MS = 10_000;
/** Under the local server's 30 s wait for an answer from the desktop app. */
export const DEBUGGER_WAIT_MAX_MS = 25_000;
export const DEBUGGER_STEP_WAIT_DEFAULT_MS = 3_000;
export const DEBUGGER_STEP_WAIT_MAX_MS = 10_000;
export const DEBUGGER_STACK_DEFAULT_FRAMES = 10;
export const DEBUGGER_STACK_MAX_FRAMES = 50;
export const DEBUGGER_SCOPE_DEFAULT_PROPS = 30;
export const DEBUGGER_SCOPE_MAX_PROPS = 200;
/** Characters of one variable's value shown in a scope listing. */
export const DEBUGGER_VALUE_CHARS = 160;
export const DEBUGGER_MAX_BREAKPOINTS = 50;
export const DEBUGGER_MAX_EXPRESSION_CHARS = 2_000;
/** Lines of source shown on each side of a paused line. */
export const DEBUGGER_CONTEXT_LINES = 3;
/** Globals listed by name only on request; the global scope is too large to list. */
export const DEBUGGER_MAX_GLOBALS = 20;

/**
 * When a pause auto-resumes: `timeoutMs` after the agent's latest debugger
 * op on the paused page, never later than `DEBUGGER_PAUSE_HARD_MAX_MS` after
 * the pause began.
 */
export function nextAutoResumeAt(p: { pausedAt: number; now: number; timeoutMs: number }): number {
  const timeout = clampNum(
    p.timeoutMs,
    DEBUGGER_PAUSE_TIMEOUT_MIN_MS,
    DEBUGGER_PAUSE_TIMEOUT_MAX_MS,
    DEBUGGER_PAUSE_TIMEOUT_DEFAULT_MS,
  );
  return Math.min(p.now + timeout, p.pausedAt + DEBUGGER_PAUSE_HARD_MAX_MS);
}

function clampNum(v: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(v)) return fallback;
  return Math.min(Math.max(v, min), max);
}

// ------------------------------------------------------------- actions

interface TabArg {
  tab?: number;
}

export type PauseOnExceptionsState = 'none' | 'uncaught' | 'caught' | 'all';

export type DevtoolsDebuggerAction =
  | ({
      op: 'set_breakpoint';
      /** A file in the session worktree (relative, or absolute inside it). */
      file?: string;
      /** A script URL: an exact http(s) URL, or a glob or substring of one. */
      url?: string;
      /** 1-based. */
      line: number;
      /** 1-based; the first statement on the line when absent. */
      column?: number;
      condition?: string;
      /** Logpoint: log this text (`{expr}` interpolates) instead of pausing. */
      log?: string;
      /** Keep it after the agent's turn ends (default: removed at turn end). */
      keep: boolean;
    } & TabArg)
  | ({ op: 'remove_breakpoint'; id: string } & TabArg)
  | ({ op: 'breakpoints' } & TabArg)
  | ({ op: 'pause_on_exceptions'; state: PauseOnExceptionsState; keep: boolean } & TabArg)
  | ({ op: 'pause' } & TabArg)
  | ({ op: 'wait_for_pause'; timeoutMs: number } & TabArg)
  | ({ op: 'call_stack'; frames: number } & TabArg)
  | ({
      op: 'scope';
      /** 0-based frame index from call_stack. */
      frame: number;
      /** Expand one value: `user.address`, `items[2]`, `map["key"]`. */
      path?: string[];
      pathText?: string;
      /** Named globals to show (window properties). */
      globals?: string[];
      maxProps: number;
    } & TabArg)
  | ({
      op: 'evaluate_on_frame';
      frame: number;
      expression: string;
      timeoutMs: number;
      maxBytes: number;
    } & TabArg)
  | ({ op: 'step_over' | 'step_into' | 'step_out'; timeoutMs: number } & TabArg)
  | ({ op: 'resume' } & TabArg)
  | ({
      op: 'debugger';
      pauseTimeoutMs?: number;
      blackbox?: boolean;
      /** Remove every breakpoint, stop pausing on exceptions, resume and turn the debugger off. */
      off?: boolean;
    } & TabArg);

export type DevtoolsDebuggerParse =
  | { ok: true; action: DevtoolsDebuggerAction }
  | { ok: false; detail: string };

/**
 * How the site policy judges each debugger op off loopback (see
 * `DevtoolsActionKind`): pausing needs an allowed site or an approval, and a
 * breakpoint with a condition or log message runs that expression in the
 * page, so it is an evaluation. Scope values are what the page holds in
 * memory: a sensitive read. Stepping and the stack only act on a pause the
 * agent was already allowed. Resuming, removing and listing are the agent's
 * own state and never wait on anything.
 */
export function devtoolsDebuggerActionKind(a: DevtoolsDebuggerAction): DevtoolsActionKind | 'none' {
  switch (a.op) {
    case 'set_breakpoint':
      return a.condition || a.log ? 'evaluate' : 'pause';
    case 'pause_on_exceptions':
      return a.state === 'none' ? 'none' : 'pause';
    case 'pause':
      return 'pause';
    case 'evaluate_on_frame':
      return 'evaluate';
    case 'scope':
      return 'read_sensitive';
    case 'wait_for_pause':
    case 'call_stack':
    case 'step_over':
    case 'step_into':
    case 'step_out':
      return 'read';
    case 'remove_breakpoint':
    case 'breakpoints':
    case 'resume':
    case 'debugger':
      return 'none';
  }
}

function s(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function n(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.floor(v);
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return Number(v.trim());
  return undefined;
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const x = n(v);
  if (x === undefined) return fallback;
  return Math.min(Math.max(x, min), max);
}

function bool(v: unknown): boolean | undefined {
  if (v === true || v === 'true') return true;
  if (v === false || v === 'false') return false;
  return undefined;
}

/**
 * A scope path: `user.address.city`, `items[2]`, `map["a key"]`. Null when
 * it does not parse.
 */
export function parseScopePath(text: string): string[] | null {
  const out: string[] = [];
  let i = 0;
  const t = text.trim();
  if (!t) return null;
  while (i < t.length) {
    if (t[i] === '.') {
      if (i === 0) return null;
      i++;
    }
    if (t[i] === '[') {
      const close = t.indexOf(']', i);
      if (close < 0) return null;
      let inner = t.slice(i + 1, close).trim();
      if (/^"(?:[^"\\]|\\.)*"$|^'(?:[^'\\]|\\.)*'$/.test(inner)) {
        inner = inner.slice(1, -1).replace(/\\(.)/g, '$1');
      } else if (!/^\d+$/.test(inner)) {
        return null;
      }
      out.push(inner);
      i = close + 1;
      continue;
    }
    const m = /^[A-Za-z_$][\w$]*/.exec(t.slice(i));
    if (!m) return null;
    out.push(m[0]);
    i += m[0].length;
  }
  return out.length ? out : null;
}

export function parseDevtoolsDebuggerAction(
  op: DevtoolsDebuggerOp,
  raw: Record<string, unknown>,
  tab: TabArg,
): DevtoolsDebuggerParse {
  const ok = (action: DevtoolsDebuggerAction): DevtoolsDebuggerParse => ({ ok: true, action });
  const bad = (detail: string): DevtoolsDebuggerParse => ({ ok: false, detail });
  const expr = (v: unknown, what: string): string | undefined | { error: string } => {
    if (v === undefined || v === null || v === '') return undefined;
    if (typeof v !== 'string') return { error: `devtools ${op} ${what} must be a string` };
    if (v.length > DEBUGGER_MAX_EXPRESSION_CHARS) {
      return {
        error: `devtools ${op} ${what} is longer than ${DEBUGGER_MAX_EXPRESSION_CHARS} characters`,
      };
    }
    return v.trim() || undefined;
  };
  const frameArg = (): number | string => {
    if (raw.frame === undefined) return 0;
    const f = n(raw.frame);
    if (f === undefined || f < 0 || f >= DEBUGGER_STACK_MAX_FRAMES) {
      return `devtools ${op} frame must be a frame index from call_stack (0 is the top)`;
    }
    return f;
  };
  switch (op) {
    case 'set_breakpoint': {
      const file = s(raw.file ?? raw.path);
      const url = s(raw.url);
      if (!file === !url)
        return bad('devtools set_breakpoint needs file (a worktree path) or url, not both');
      const line = n(raw.line);
      if (line === undefined || line < 1)
        return bad('devtools set_breakpoint line must be a line number (1 is the first)');
      let column: number | undefined;
      if (raw.column !== undefined) {
        column = n(raw.column);
        if (column === undefined || column < 1)
          return bad('devtools set_breakpoint column must be 1 or more');
      }
      const condition = expr(raw.condition, 'condition');
      if (typeof condition === 'object') return bad(condition.error);
      const log = expr(raw.log ?? raw.logMessage, 'log');
      if (typeof log === 'object') return bad(log.error);
      if (file && (file.includes('\0') || file.length > 1024))
        return bad('devtools set_breakpoint file is not a path');
      return ok({
        op,
        ...tab,
        ...(file ? { file } : {}),
        ...(url ? { url } : {}),
        line,
        ...(column !== undefined ? { column } : {}),
        ...(condition ? { condition } : {}),
        ...(log ? { log } : {}),
        keep: bool(raw.keep) ?? false,
      });
    }
    case 'remove_breakpoint': {
      if (raw.all === true || raw.id === 'all') return ok({ op, ...tab, id: 'all' });
      const id = s(raw.id);
      if (!id || !/^b\d{1,6}$/.test(id))
        return bad('devtools remove_breakpoint needs id (b1, from breakpoints) or "all": true');
      return ok({ op, ...tab, id });
    }
    case 'pause_on_exceptions': {
      const raw0 = raw.state ?? raw.on ?? raw.mode;
      const v = raw0 === true ? 'uncaught' : raw0 === false ? 'none' : s(raw0)?.toLowerCase();
      if (v !== 'none' && v !== 'uncaught' && v !== 'caught' && v !== 'all') {
        return bad('devtools pause_on_exceptions state must be none, uncaught or all');
      }
      return ok({ op, ...tab, state: v, keep: bool(raw.keep) ?? false });
    }
    case 'wait_for_pause':
      return ok({
        op,
        ...tab,
        timeoutMs: clampInt(raw.timeoutMs, 100, DEBUGGER_WAIT_MAX_MS, DEBUGGER_WAIT_DEFAULT_MS),
      });
    case 'call_stack':
      return ok({
        op,
        ...tab,
        frames: clampInt(
          raw.frames ?? raw.limit,
          1,
          DEBUGGER_STACK_MAX_FRAMES,
          DEBUGGER_STACK_DEFAULT_FRAMES,
        ),
      });
    case 'scope': {
      const frame = frameArg();
      if (typeof frame === 'string') return bad(frame);
      let path: string[] | undefined;
      let pathText = s(raw.pathText) ?? s(raw.path ?? raw.expand);
      const given = raw.path ?? raw.expand;
      if (Array.isArray(given)) {
        // Already parsed (the form the server sends on to the browser).
        if (
          !given.length ||
          given.length > 50 ||
          !given.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 200)
        ) {
          return bad('devtools scope path must look like user.address, items[2] or map["key"]');
        }
        path = given as string[];
        pathText ??= path.join('.');
      } else if (pathText) {
        const p = parseScopePath(pathText);
        if (!p)
          return bad('devtools scope path must look like user.address, items[2] or map["key"]');
        path = p;
      }
      let globals: string[] | undefined;
      if (raw.globals !== undefined) {
        const list = Array.isArray(raw.globals) ? raw.globals : [raw.globals];
        globals = [];
        for (const g of list) {
          if (typeof g !== 'string' || !/^[A-Za-z_$][\w$]*$/.test(g.trim())) {
            return bad('devtools scope globals must be global variable names');
          }
          globals.push(g.trim());
        }
        globals = globals.slice(0, DEBUGGER_MAX_GLOBALS);
      }
      return ok({
        op,
        ...tab,
        frame,
        ...(path ? { path, pathText } : {}),
        ...(globals?.length ? { globals } : {}),
        maxProps: clampInt(
          raw.maxProps ?? raw.limit,
          1,
          DEBUGGER_SCOPE_MAX_PROPS,
          DEBUGGER_SCOPE_DEFAULT_PROPS,
        ),
      });
    }
    case 'evaluate_on_frame': {
      const frame = frameArg();
      if (typeof frame === 'string') return bad(frame);
      const expression = typeof raw.expression === 'string' ? raw.expression : '';
      if (!expression.trim()) return bad('devtools evaluate_on_frame requires expression');
      if (expression.length > 100_000)
        return bad('devtools evaluate_on_frame expression is too long');
      return ok({
        op,
        ...tab,
        frame,
        expression,
        timeoutMs: clampInt(raw.timeoutMs, 100, 25_000, 5_000),
        maxBytes: clampInt(raw.maxBytes, 256, 64 * 1024, 8 * 1024),
      });
    }
    case 'step_over':
    case 'step_into':
    case 'step_out':
      return ok({
        op,
        ...tab,
        timeoutMs: clampInt(
          raw.timeoutMs,
          100,
          DEBUGGER_STEP_WAIT_MAX_MS,
          DEBUGGER_STEP_WAIT_DEFAULT_MS,
        ),
      });
    case 'debugger': {
      const out: DevtoolsDebuggerAction = { op, ...tab };
      const secs = raw.pauseTimeoutSec ?? raw.pauseTimeout;
      if (raw.pauseTimeoutMs !== undefined) {
        // Already parsed (the form the server sends on to the browser).
        const ms = n(raw.pauseTimeoutMs);
        if (ms === undefined) return bad('devtools debugger pauseTimeoutMs must be a number');
        out.pauseTimeoutMs = clampNum(
          ms,
          DEBUGGER_PAUSE_TIMEOUT_MIN_MS,
          DEBUGGER_PAUSE_TIMEOUT_MAX_MS,
          DEBUGGER_PAUSE_TIMEOUT_DEFAULT_MS,
        );
      } else if (secs !== undefined) {
        const v = n(secs);
        if (v === undefined)
          return bad('devtools debugger pauseTimeoutSec must be a number of seconds');
        out.pauseTimeoutMs = clampNum(
          v * 1000,
          DEBUGGER_PAUSE_TIMEOUT_MIN_MS,
          DEBUGGER_PAUSE_TIMEOUT_MAX_MS,
          DEBUGGER_PAUSE_TIMEOUT_DEFAULT_MS,
        );
      }
      const bb = bool(raw.blackbox);
      if (raw.blackbox !== undefined && bb === undefined)
        return bad('devtools debugger blackbox must be true or false');
      if (bb !== undefined) out.blackbox = bb;
      if (bool(raw.off) === true) out.off = true;
      return ok(out);
    }
    case 'breakpoints':
    case 'pause':
    case 'resume':
      return ok({ op, ...tab });
  }
  return bad(`devtools op ${op as string} is not supported`);
}

// ------------------------------------------------------------- logpoints

/**
 * The breakpoint condition that makes a logpoint: it logs and returns false,
 * so the page never pauses there. `{expr}` in the message is evaluated in
 * the paused frame; the line starts with `[logpoint <id>]` so the console op
 * can filter for it. With a condition, it logs only when the condition holds.
 */
export function logpointCondition(id: string, message: string, condition?: string): string {
  const args: string[] = [];
  let text = `[logpoint ${id}] `;
  const re = /\{([^{}]+)\}/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(message))) {
    text += message.slice(last, m.index);
    args.push(JSON.stringify(text), `(${m[1]})`);
    text = '';
    last = m.index + m[0].length;
  }
  text += message.slice(last);
  if (text) args.push(JSON.stringify(text));
  const log = `(console.log(${args.join(', ')}), false)`;
  return condition ? `((${condition}) ? ${log} : false)` : log;
}

// ------------------------------------------------------------- masking

const SECRET_VARIABLE =
  /(^|_)(token|secret|password|passwd|pwd|api_?key|private_?key|access_?key|secret_?key|credentials?|signature|cookie|authorization|bearer)(_|$)/i;

/**
 * Whether a variable or property name looks like it holds a credential:
 * `apiToken`, `access_token`, `password`, `privateKey`. camelCase splits
 * into words first. Plain `key` and `code` are not masked: in code they are
 * mostly loop variables and status codes.
 */
export function isSecretVariableName(name: string): boolean {
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[-\s.]+/g, '_');
  return SECRET_VARIABLE.test(words);
}

// ------------------------------------------------------------- results

/** 1-based generated position in a script. */
export interface DebugLocation {
  url: string;
  line: number;
  column: number;
}

/** 1-based original position: a worktree path when the source is in the session folder, else its URL. */
export interface DebugSourceLocation {
  path?: string;
  url?: string;
  line: number;
  column: number;
}

export interface DebugFrameInfo {
  index: number;
  functionName: string;
  generated: DebugLocation;
  source: DebugSourceLocation | null;
  /** node_modules, ignore-listed, or no source in the worktree. */
  library: boolean;
  /** Source lines around the paused line, for frames in the worktree. */
  snippet?: { startLine: number; lines: string[]; current: number };
}

export interface DebugPausedInfo {
  /** The protocol's reason: breakpoint, exception, promiseRejection, step, other, debugCommand… */
  reason: string;
  since: number;
  autoResumeAt: number;
  /** Agent breakpoint ids that were hit. */
  hitBreakpoints: string[];
  /** The thrown value, for an exception pause. */
  exception?: string;
  top: DebugFrameInfo | null;
  frameCount: number;
}

export interface DebugBreakpointInfo {
  id: string;
  file?: string;
  url?: string;
  line: number;
  column?: number;
  condition?: string;
  log?: string;
  keep: boolean;
  /** Where Chromium placed it; empty until a loaded script has code there. */
  locations: Array<{ generated: DebugLocation; source: DebugSourceLocation | null }>;
  hits: number;
}

export interface DebugVar {
  name: string;
  type: string;
  value: string;
  /** Holds more (an object or array) that `path` can expand. */
  expandable?: boolean;
  masked?: boolean;
}

export interface DebugScopeInfo {
  type: string;
  name?: string;
  vars: DebugVar[];
  total: number;
}

export interface DebuggerSettings {
  enabled: boolean;
  pauseOnExceptions: PauseOnExceptionsState;
  pauseTimeoutMs: number;
  blackbox: boolean;
}

export interface DevtoolsDebuggerData {
  op: DevtoolsDebuggerOp;
  summary: string;
  details?: string[];
  /** The page's pause state after the op; null when it is running. */
  paused?: DebugPausedInfo | null;
  frames?: DebugFrameInfo[];
  scopes?: DebugScopeInfo[];
  expanded?: { path: string; type: string; description: string; props: DebugVar[]; total: number };
  breakpoints?: DebugBreakpointInfo[];
  settings?: DebuggerSettings;
  value?: DevtoolsEvaluateValue;
  exception?: DevtoolsEvaluateError;
  /** What happened since the agent last looked: auto-resumes, the person's Resume, a lost connection. */
  notes?: string[];
}

// ------------------------------------------------------------- formatting

function cut(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/**
 * A remote object (Runtime.RemoteObject) as one short line. `maskName`
 * hides the values of preview properties whose names it accepts.
 */
export function remoteObjectText(
  o: unknown,
  max = DEBUGGER_VALUE_CHARS,
  maskName?: (name: string) => boolean,
): { type: string; text: string; expandable: boolean } {
  const r = (o ?? {}) as {
    type?: string;
    subtype?: string;
    value?: unknown;
    unserializableValue?: string;
    description?: string;
    className?: string;
    objectId?: string;
    preview?: {
      overflow?: boolean;
      properties?: Array<{ name: string; type: string; value?: string; subtype?: string }>;
      entries?: unknown[];
    };
  };
  const type = r.subtype && r.subtype !== 'null' ? r.subtype : (r.type ?? 'undefined');
  if (r.type === 'undefined') return { type: 'undefined', text: 'undefined', expandable: false };
  if (r.subtype === 'null') return { type: 'null', text: 'null', expandable: false };
  if (r.unserializableValue !== undefined)
    return { type, text: cut(r.unserializableValue, max), expandable: false };
  if (r.type === 'string')
    return { type, text: cut(JSON.stringify(r.value ?? ''), max), expandable: false };
  if (r.type === 'number' || r.type === 'boolean')
    return { type, text: String(r.value), expandable: false };
  if (r.type === 'function') {
    const head = String(r.description ?? 'function').split('\n')[0];
    return { type, text: cut(head, max), expandable: false };
  }
  if (r.type === 'object') {
    const desc = String(r.description ?? r.className ?? 'Object');
    const props = r.preview?.properties;
    if (props && !['error', 'node', 'regexp', 'date'].includes(r.subtype ?? '')) {
      const inner = props
        .map(
          (p) =>
            (r.subtype === 'array' ? '' : `${p.name}: `) +
            (maskName?.(p.name)
              ? '[masked]'
              : p.type === 'string'
                ? JSON.stringify(p.value ?? '')
                : (p.value ?? p.subtype ?? p.type)),
        )
        .join(', ');
      const more = r.preview?.overflow ? ', …' : '';
      const body =
        r.subtype === 'array'
          ? `${desc} [${inner}${more}]`
          : `${desc === 'Object' ? '' : `${desc} `}{${inner}${more}}`;
      return { type, text: cut(body, max), expandable: !!r.objectId };
    }
    return { type, text: cut(desc, max), expandable: !!r.objectId && r.subtype !== 'node' };
  }
  return { type, text: cut(String(r.description ?? r.value ?? type), max), expandable: false };
}

function loc(l: DebugLocation): string {
  const u = l.url.replace(/\?.*$/, '?…');
  return `${u || '<anonymous>'}:${l.line}:${l.column}`;
}

/** Where a frame is, in worktree terms when it can be. */
export function frameWhere(f: Pick<DebugFrameInfo, 'source' | 'generated'>): string {
  const src = f.source;
  if (src?.path) return `${src.path}:${src.line}:${src.column}`;
  if (src?.url) return `${src.url.replace(/\?.*$/, '')}:${src.line}:${src.column}`;
  return loc(f.generated);
}

export function formatFrame(f: DebugFrameInfo): string {
  const name = f.functionName || '(anonymous)';
  return `#${f.index} ${name} at ${frameWhere(f)}${f.library ? ' (library)' : ''}`;
}

function snippetLines(f: DebugFrameInfo): string[] {
  if (!f.snippet) return [];
  const width = String(f.snippet.startLine + f.snippet.lines.length).length;
  const out = ['```text'];
  f.snippet.lines.forEach((text, i) => {
    const no = f.snippet!.startLine + i;
    out.push(`${no === f.snippet!.current ? '>' : ' '} ${String(no).padStart(width)} | ${text}`);
  });
  out.push('```');
  return out;
}

function pausedLines(p: DebugPausedInfo, now: number): string[] {
  const where = p.top
    ? `${p.top.functionName || '(anonymous)'} at ${frameWhere(p.top)}`
    : 'an unknown location';
  const why =
    p.reason === 'exception' || p.reason === 'promiseRejection'
      ? `on ${p.reason === 'exception' ? 'an exception' : 'a promise rejection'}${p.exception ? `: ${cut(p.exception, 300)}` : ''}`
      : p.hitBreakpoints.length
        ? `at breakpoint ${p.hitBreakpoints.join(', ')}`
        : p.reason === 'step'
          ? 'after a step'
          : `(${p.reason})`;
  const secs = Math.max(0, Math.round((p.autoResumeAt - now) / 1000));
  return [
    `Paused ${why} in ${where}. ${p.frameCount} frame(s). The page resumes on its own in ${secs} s unless you run another debugger op, and when your turn ends.`,
  ];
}

function varLine(v: DebugVar): string {
  return `  ${v.name}: ${v.masked ? '[masked]' : v.value}${v.type && !['string', 'number', 'boolean', 'undefined', 'null'].includes(v.type) && !v.masked ? ` (${v.type})` : ''}`;
}

/** The observation lines of a debugger op that ran (without the heading or tab trailer). */
export function formatDebuggerData(d: DevtoolsDebuggerData, now: number = Date.now()): string[] {
  const lines: string[] = [d.summary];
  for (const note of d.notes ?? []) lines.push(`Note: ${note}`);
  if (d.paused) {
    lines.push('', ...pausedLines(d.paused, now));
    if (d.paused.top && !d.frames) lines.push(...snippetLines(d.paused.top));
  } else if (d.paused === null && d.op !== 'breakpoints' && d.op !== 'remove_breakpoint') {
    lines.push('The page is running (not paused).');
  }
  if (d.frames?.length) {
    lines.push('', 'Call stack (top first):');
    for (const f of d.frames) {
      lines.push(formatFrame(f));
      lines.push(...snippetLines(f));
    }
  }
  if (d.scopes) {
    for (const sc of d.scopes) {
      lines.push(
        '',
        `${sc.type}${sc.name ? ` (${sc.name})` : ''}${sc.total > sc.vars.length ? `, ${sc.vars.length} of ${sc.total} shown` : ''}:`,
      );
      if (!sc.vars.length) lines.push('  (none)');
      for (const v of sc.vars) lines.push(varLine(v));
    }
  }
  if (d.expanded) {
    const e = d.expanded;
    lines.push(
      '',
      `${e.path} = ${e.description}${e.total > e.props.length ? ` (${e.props.length} of ${e.total} properties shown)` : ''}:`,
    );
    if (!e.props.length) lines.push('  (no own properties)');
    for (const v of e.props) lines.push(varLine(v));
  }
  if (d.value) {
    const v = d.value;
    lines.push(
      '',
      `Result (${v.type}, ${v.chars} chars${v.truncated ? '; cut, pass a larger "maxBytes" to read more' : ''}):`,
      '```text',
      v.text,
      '```',
    );
  }
  if (d.exception) {
    const x = d.exception;
    lines.push('', `The expression threw: ${x.message}`);
    if (x.stack) lines.push('```text', x.stack, '```');
  }
  if (d.breakpoints) {
    lines.push(
      '',
      d.breakpoints.length ? `Breakpoints (${d.breakpoints.length}):` : 'Breakpoints: none.',
    );
    for (const b of d.breakpoints) lines.push(`  ${describeBreakpoint(b)}`);
  }
  if (d.settings) {
    const st = d.settings;
    lines.push(
      '',
      `Debugger ${st.enabled ? 'on' : 'off'} · pause on exceptions: ${st.pauseOnExceptions} · auto-resume after ${Math.round(st.pauseTimeoutMs / 1000)} s · library code ${st.blackbox ? 'skipped when stepping' : 'stepped into'}.`,
    );
  }
  if (d.details?.length) lines.push('', ...d.details);
  if (d.paused) {
    lines.push(
      '',
      'Next: {"op":"scope"} for local variables, {"op":"call_stack"}, {"op":"evaluate_on_frame","expression":"…"}, {"op":"step_over"} / step_into / step_out, or {"op":"resume"}.',
    );
  }
  return lines;
}

export function describeBreakpoint(b: DebugBreakpointInfo): string {
  const at = b.file ? `${b.file}:${b.line}` : `${b.url}:${b.line}`;
  const where = b.locations.length
    ? b.locations
        .slice(0, 3)
        .map((l) => (l.source?.path ? `${l.source.path}:${l.source.line}` : loc(l.generated)))
        .join(', ') + (b.locations.length > 3 ? `, +${b.locations.length - 3}` : '')
    : 'not placed yet (no loaded script has code there)';
  const extra = [
    b.log ? `logs ${JSON.stringify(cut(b.log, 80))}` : null,
    b.condition ? `if ${cut(b.condition, 80)}` : null,
    b.keep ? 'kept after the turn' : null,
    `${b.hits} hit(s)`,
  ].filter(Boolean);
  return `${b.id} ${b.log ? 'logpoint' : 'breakpoint'} ${at} → ${where} · ${extra.join(' · ')}`;
}

/** The few words the Browser view badge shows for the debugger; null when nothing is set. */
export function debuggerBadgeText(s: {
  breakpoints: number;
  logpoints: number;
  pauseOnExceptions: PauseOnExceptionsState;
}): string | null {
  const parts: string[] = [];
  if (s.breakpoints) parts.push(`${s.breakpoints} breakpoint${s.breakpoints === 1 ? '' : 's'}`);
  if (s.logpoints) parts.push(`${s.logpoints} logpoint${s.logpoints === 1 ? '' : 's'}`);
  if (s.pauseOnExceptions !== 'none')
    parts.push(`pause on ${s.pauseOnExceptions === 'uncaught' ? 'uncaught' : 'all'} exceptions`);
  return parts.length ? parts.join(' · ') : null;
}

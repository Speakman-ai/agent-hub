import { describe, expect, it } from 'vitest';
import {
  DEBUGGER_PAUSE_HARD_MAX_MS,
  DEBUGGER_PAUSE_TIMEOUT_MAX_MS,
  debuggerBadgeText,
  devtoolsDebuggerActionKind,
  formatDebuggerData,
  logpointCondition,
  nextAutoResumeAt,
  parseScopePath,
  remoteObjectText,
  type DebugFrameInfo,
  type DevtoolsDebuggerAction,
} from './devtoolsDebugger.js';
import { parseDevtoolsAction, DEVTOOLS_OPS, DEVTOOLS_DESKTOP_ONLY_OP_SET } from './devtoolsTool.js';

function parse(raw: Record<string, unknown>): DevtoolsDebuggerAction {
  const r = parseDevtoolsAction(raw);
  if (!r.ok) throw new Error(r.detail);
  return r.action as DevtoolsDebuggerAction;
}

describe('debugger op parsing', () => {
  it('lists every debugger op as a devtools op the cloud surfaces call desktop-only', () => {
    for (const op of [
      'set_breakpoint',
      'remove_breakpoint',
      'breakpoints',
      'pause_on_exceptions',
      'wait_for_pause',
      'call_stack',
      'scope',
      'evaluate_on_frame',
      'step_over',
      'resume',
      'debugger',
    ]) {
      expect(DEVTOOLS_OPS).toContain(op);
      expect(DEVTOOLS_DESKTOP_ONLY_OP_SET.has(op)).toBe(true);
    }
  });

  it('parses set_breakpoint by file or url, never both', () => {
    expect(parse({ op: 'set_breakpoint', file: 'src/a.ts', line: 12 })).toEqual({
      op: 'set_breakpoint',
      file: 'src/a.ts',
      line: 12,
      keep: false,
    });
    expect(
      parse({
        op: 'set_breakpoint',
        url: '*/app.js',
        line: '3',
        column: 5,
        log: 'x={x}',
        keep: true,
        tab: 2,
      }),
    ).toEqual({
      op: 'set_breakpoint',
      url: '*/app.js',
      line: 3,
      column: 5,
      log: 'x={x}',
      keep: true,
      tab: 2,
    });
    expect(parseDevtoolsAction({ op: 'set_breakpoint', line: 1 }).ok).toBe(false);
    expect(parseDevtoolsAction({ op: 'set_breakpoint', file: 'a', url: 'b', line: 1 }).ok).toBe(
      false,
    );
    expect(parseDevtoolsAction({ op: 'set_breakpoint', file: 'a', line: 0 }).ok).toBe(false);
    expect(
      parseDevtoolsAction({ op: 'set_breakpoint', file: 'a', line: 1, condition: 'x'.repeat(3000) })
        .ok,
    ).toBe(false);
  });

  it('clamps waits, frames and props, and parses scope paths', () => {
    expect(parse({ op: 'wait_for_pause', timeoutMs: 999_999 })).toMatchObject({
      timeoutMs: 25_000,
    });
    expect(parse({ op: 'call_stack', frames: 500 })).toMatchObject({ frames: 50 });
    expect(parse({ op: 'scope', path: 'user.items[2]["a b"]' })).toMatchObject({
      frame: 0,
      path: ['user', 'items', '2', 'a b'],
      maxProps: 30,
    });
    expect(parseDevtoolsAction({ op: 'scope', path: 'a..b' }).ok).toBe(false);
    expect(parseDevtoolsAction({ op: 'scope', globals: ['ok', 'not ok'] }).ok).toBe(false);
    expect(parse({ op: 'debugger', pauseTimeoutSec: 9999 })).toMatchObject({
      pauseTimeoutMs: DEBUGGER_PAUSE_TIMEOUT_MAX_MS,
    });
    expect(parse({ op: 'remove_breakpoint', all: true })).toMatchObject({ id: 'all' });
    expect(parseDevtoolsAction({ op: 'remove_breakpoint', id: 'x' }).ok).toBe(false);
    expect(parse({ op: 'pause_on_exceptions', state: 'all' })).toMatchObject({ state: 'all' });
    expect(parseDevtoolsAction({ op: 'pause_on_exceptions', state: 'sometimes' }).ok).toBe(false);
  });

  it('parseScopePath rejects malformed paths', () => {
    expect(parseScopePath('a.b')).toEqual(['a', 'b']);
    expect(parseScopePath("m['k\\'1']")).toEqual(['m', "k'1"]);
    expect(parseScopePath('.a')).toBeNull();
    expect(parseScopePath('a[x]')).toBeNull();
    expect(parseScopePath('')).toBeNull();
  });
});

describe('devtoolsDebuggerActionKind', () => {
  it('asks for pausing and evaluation, reads scope as sensitive, never gates resume', () => {
    expect(devtoolsDebuggerActionKind(parse({ op: 'set_breakpoint', file: 'a', line: 1 }))).toBe(
      'pause',
    );
    expect(
      devtoolsDebuggerActionKind(
        parse({ op: 'set_breakpoint', file: 'a', line: 1, condition: 'x' }),
      ),
    ).toBe('evaluate');
    expect(
      devtoolsDebuggerActionKind(parse({ op: 'set_breakpoint', file: 'a', line: 1, log: 'x' })),
    ).toBe('evaluate');
    expect(devtoolsDebuggerActionKind(parse({ op: 'evaluate_on_frame', expression: '1' }))).toBe(
      'evaluate',
    );
    expect(devtoolsDebuggerActionKind(parse({ op: 'scope' }))).toBe('read_sensitive');
    expect(devtoolsDebuggerActionKind(parse({ op: 'step_over' }))).toBe('read');
    expect(devtoolsDebuggerActionKind(parse({ op: 'pause_on_exceptions', state: 'none' }))).toBe(
      'none',
    );
    expect(
      devtoolsDebuggerActionKind(parse({ op: 'pause_on_exceptions', state: 'uncaught' })),
    ).toBe('pause');
    for (const op of ['resume', 'breakpoints', 'debugger']) {
      expect(devtoolsDebuggerActionKind(parse({ op }))).toBe('none');
    }
  });
});

describe('nextAutoResumeAt', () => {
  it('restarts the timeout on activity, within the hard maximum', () => {
    expect(nextAutoResumeAt({ pausedAt: 0, now: 0, timeoutMs: 60_000 })).toBe(60_000);
    expect(nextAutoResumeAt({ pausedAt: 0, now: 50_000, timeoutMs: 60_000 })).toBe(110_000);
    expect(
      nextAutoResumeAt({ pausedAt: 0, now: DEBUGGER_PAUSE_HARD_MAX_MS - 1000, timeoutMs: 300_000 }),
    ).toBe(DEBUGGER_PAUSE_HARD_MAX_MS);
    // Out-of-range timeouts are clamped.
    expect(nextAutoResumeAt({ pausedAt: 0, now: 0, timeoutMs: 10 ** 9 })).toBe(
      DEBUGGER_PAUSE_TIMEOUT_MAX_MS,
    );
    expect(nextAutoResumeAt({ pausedAt: 0, now: 0, timeoutMs: 1 })).toBe(5_000);
  });
});

describe('logpointCondition', () => {
  it('logs with interpolation and never pauses', () => {
    const c = logpointCondition('b2', 'total is {a + b} for {user.id}');
    expect(c).toBe('(console.log("[logpoint b2] total is ", (a + b), " for ", (user.id)), false)');
    const logged: unknown[][] = [];
    const run = new Function('console', 'a', 'b', 'user', `return ${c};`);
    expect(run({ log: (...x: unknown[]) => logged.push(x) }, 1, 2, { id: 7 })).toBe(false);
    expect(logged).toEqual([['[logpoint b2] total is ', 3, ' for ', 7]]);
    expect(logpointCondition('b1', 'hit', 'x > 1')).toBe(
      '((x > 1) ? (console.log("[logpoint b1] hit"), false) : false)',
    );
  });
});

describe('remoteObjectText', () => {
  it('renders primitives, objects with previews and arrays, and masks preview values', () => {
    expect(remoteObjectText({ type: 'string', value: 'hi' }).text).toBe('"hi"');
    expect(remoteObjectText({ type: 'number', value: 3 }).text).toBe('3');
    expect(remoteObjectText({ type: 'object', subtype: 'null', value: null }).text).toBe('null');
    expect(remoteObjectText({ type: 'undefined' }).text).toBe('undefined');
    const obj = {
      type: 'object',
      className: 'Object',
      description: 'Object',
      objectId: '1',
      preview: {
        overflow: true,
        properties: [
          { name: 'id', type: 'number', value: '7' },
          { name: 'token', type: 'string', value: 'sekrit' },
        ],
      },
    };
    expect(remoteObjectText(obj)).toEqual({
      type: 'object',
      text: '{id: 7, token: "sekrit", …}',
      expandable: true,
    });
    expect(remoteObjectText(obj, 160, (n) => n === 'token').text).toBe(
      '{id: 7, token: [masked], …}',
    );
    expect(
      remoteObjectText({
        type: 'object',
        subtype: 'array',
        description: 'Array(2)',
        objectId: '2',
        preview: {
          properties: [
            { name: '0', type: 'number', value: '1' },
            { name: '1', type: 'number', value: '2' },
          ],
        },
      }).text,
    ).toBe('Array(2) [1, 2]');
    expect(remoteObjectText({ type: 'string', value: 'x'.repeat(500) }, 20).text).toHaveLength(21);
    expect(
      remoteObjectText({ type: 'function', description: 'function f(a) {\n return a;\n}' }).text,
    ).toBe('function f(a) {');
  });
});

const frame = (i: number, over: Partial<DebugFrameInfo> = {}): DebugFrameInfo => ({
  index: i,
  functionName: `fn${i}`,
  generated: { url: 'http://localhost:5173/src/a.ts?t=1', line: 10 + i, column: 3 },
  source: { path: 'src/a.ts', line: 12 + i, column: 5 },
  library: false,
  ...over,
});

describe('formatDebuggerData', () => {
  it('formats a pause with worktree locations, the source around it and a next-op hint', () => {
    const lines = formatDebuggerData(
      {
        op: 'wait_for_pause',
        summary: 'The page is paused.',
        paused: {
          reason: 'other',
          since: 0,
          autoResumeAt: 45_000,
          hitBreakpoints: ['b1'],
          top: frame(0, { snippet: { startLine: 10, lines: ['a', 'b', 'c'], current: 11 } }),
          frameCount: 4,
        },
      },
      0,
    ).join('\n');
    expect(lines).toContain('Paused at breakpoint b1 in fn0 at src/a.ts:12:5. 4 frame(s).');
    expect(lines).toContain('resumes on its own in 45 s');
    expect(lines).toContain('> 11 | b');
    expect(lines).toContain('  10 | a');
    expect(lines).toContain('Next: {"op":"scope"}');
  });

  it('formats a stack, library frames and frames with only a generated URL', () => {
    const text = formatDebuggerData({
      op: 'call_stack',
      summary: 'Call stack (3 frame(s)).',
      frames: [
        frame(0),
        frame(1, {
          functionName: '',
          library: true,
          source: { url: 'http://cdn/x.js', line: 1, column: 2 },
        }),
        frame(2, { source: null }),
      ],
      paused: null,
    }).join('\n');
    expect(text).toContain('#0 fn0 at src/a.ts:12:5');
    expect(text).toContain('#1 (anonymous) at http://cdn/x.js:1:2 (library)');
    expect(text).toContain('#2 fn2 at http://localhost:5173/src/a.ts?…:12:3');
  });

  it('formats scopes with caps, masks and expansion', () => {
    const text = formatDebuggerData({
      op: 'scope',
      summary: 'Scope of frame #0.',
      scopes: [
        {
          type: 'local',
          vars: [
            { name: 'user', type: 'object', value: '{id: 7}', expandable: true },
            { name: 'password', type: 'string', value: '[masked]', masked: true },
            { name: 'n', type: 'number', value: '3' },
          ],
          total: 40,
        },
        { type: 'closure', name: 'outer', vars: [], total: 0 },
      ],
      expanded: {
        path: 'user',
        type: 'object',
        description: '{id: 7}',
        props: [{ name: 'id', type: 'number', value: '7' }],
        total: 1,
      },
    }).join('\n');
    expect(text).toContain('local, 3 of 40 shown:');
    expect(text).toContain('  user: {id: 7} (object)');
    expect(text).toContain('  password: [masked]');
    expect(text).toContain('  n: 3');
    expect(text).toContain('closure (outer):\n  (none)');
    expect(text).toContain('user = {id: 7}:\n  id: 7');
  });
});

describe('debuggerBadgeText', () => {
  it('names breakpoints, logpoints and exception pausing', () => {
    expect(
      debuggerBadgeText({ breakpoints: 0, logpoints: 0, pauseOnExceptions: 'none' }),
    ).toBeNull();
    expect(debuggerBadgeText({ breakpoints: 2, logpoints: 1, pauseOnExceptions: 'uncaught' })).toBe(
      '2 breakpoints · 1 logpoint · pause on uncaught exceptions',
    );
  });
});

describe('isSecretVariableName', () => {
  it('masks credential-looking JavaScript names, not loop keys', async () => {
    const { isSecretVariableName } = await import('./devtoolsDebugger.js');
    for (const n of [
      'apiToken',
      'access_token',
      'password',
      'privateKey',
      'csrfToken',
      'API_KEY',
      'credentials',
    ]) {
      expect(isSecretVariableName(n)).toBe(true);
    }
    for (const n of ['key', 'code', 'tokenizer', 'count', 'user', 'pass']) {
      expect(isSecretVariableName(n)).toBe(false);
    }
  });
});

describe('parsing what the server sends on to the browser', () => {
  // The local server parses the agent's action and sends the parsed action to
  // Electron, which parses it again: every op must come out the same.
  const RAW: Array<Record<string, unknown>> = [
    {
      op: 'set_breakpoint',
      file: 'src/a.ts',
      line: 3,
      column: 2,
      condition: ' x > 1 ',
      keep: true,
    },
    { op: 'set_breakpoint', url: '*/app.js', line: 1, log: 'n={n}' },
    { op: 'remove_breakpoint', id: 'b3' },
    { op: 'remove_breakpoint', all: true },
    { op: 'breakpoints', tab: 2 },
    { op: 'pause_on_exceptions', state: 'uncaught', keep: true },
    { op: 'pause' },
    { op: 'wait_for_pause', timeoutMs: 4000 },
    { op: 'call_stack', frames: 7 },
    { op: 'scope', frame: 1, path: 'user.items[2]["a b"]', globals: ['store'], maxProps: 12 },
    { op: 'scope', expand: 'cfg' },
    { op: 'evaluate_on_frame', frame: 2, expression: 'a+b', timeoutMs: 900, maxBytes: 2048 },
    { op: 'step_over', timeoutMs: 2000 },
    { op: 'step_into' },
    { op: 'step_out' },
    { op: 'resume' },
    { op: 'debugger', pauseTimeoutSec: 120, blackbox: false },
    { op: 'debugger', off: true },
  ];
  it.each(RAW)('keeps %o through a second parse', (raw) => {
    const once = parse(raw);
    const twice = parse(JSON.parse(JSON.stringify(once)) as Record<string, unknown>);
    expect(twice).toEqual(once);
  });

  it('keeps the scope expansion and the pause timeout specifically', () => {
    const scope = parse(parse({ op: 'scope', path: 'user.address' }) as never);
    expect(scope).toMatchObject({ path: ['user', 'address'], pathText: 'user.address' });
    const dbg = parse(parse({ op: 'debugger', pauseTimeoutSec: 120 }) as never);
    expect(dbg).toMatchObject({ pauseTimeoutMs: 120_000 });
    expect(parseDevtoolsAction({ op: 'scope', path: ['ok', ''] }).ok).toBe(false);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BLACKBOX_PATTERNS,
  agentActiveOf,
  agentIdleOf,
  breakpointUrlTarget,
  createBrowserDebugger,
  snippetAround,
} from './debug-browser-debugger.js';
import { clearSourceMapCache } from './debug-browser-sources.js';
import { createDevtoolsRouter } from './debug-browser-control.js';
import {
  DESKTOP_RUNNER_IPC_AGENT_ACTIVE,
  DESKTOP_RUNNER_IPC_AGENT_IDLE,
  DESKTOP_RUNNER_IPC_TURN_SNAPSHOT,
} from '../shared/utils/desktopRunnerProtocol.js';
import {
  DEBUGGER_PAUSE_TIMEOUT_DEFAULT_MS,
  type DevtoolsDebuggerAction,
  type DevtoolsDebuggerData,
} from '../shared/utils/devtoolsDebugger.js';
import { parseDevtoolsAction, type DevtoolsResult } from '../shared/utils/devtoolsTool.js';
import type { CaptureAttachState } from '../shared/utils/devtoolsCapture.js';

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function vlq(n: number): string {
  let v = n < 0 ? (-n << 1) | 1 : n << 1;
  let out = '';
  do {
    let digit = v & 31;
    v >>>= 5;
    if (v > 0) digit |= 32;
    out += B64[digit];
  } while (v > 0);
  return out;
}
function encode(lines: Array<Array<[number, number, number, number]>>): string {
  let src = 0;
  let line = 0;
  let col = 0;
  return lines
    .map((segs) => {
      let gen = 0;
      return segs
        .map((s) => {
          const out = vlq(s[0] - gen) + vlq(s[1] - src) + vlq(s[2] - line) + vlq(s[3] - col);
          gen = s[0];
          src = s[1];
          line = s[2];
          col = s[3];
          return out;
        })
        .join(',');
    })
    .join(';');
}
const inline = (map: object) =>
  `data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}`;

const APP_URL = 'http://localhost:5173/src/app.ts';
/** src/app.ts lines 0..9 map to generated lines 0..9, column 2. */
const APP_MAP = inline({
  version: 3,
  sources: ['/src/app.ts'],
  mappings: encode(Array.from({ length: 10 }, (_, i) => [[2, 0, i, 4]])),
});
const APP_SOURCE = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n');
const FILES: Record<string, string> = { 'src/app.ts': APP_SOURCE };

/**
 * The DevTools protocol commands the debugger may send, with their
 * parameters, from the protocol schema (js_protocol.json and
 * browser_protocol.json). The fake rejects anything else, as Chromium does.
 */
const PROTOCOL: Record<string, readonly string[]> = {
  'Debugger.disable': [],
  'Debugger.enable': ['maxScriptsCacheSize'],
  'Debugger.evaluateOnCallFrame': [
    'callFrameId',
    'expression',
    'objectGroup',
    'includeCommandLineAPI',
    'silent',
    'returnByValue',
    'generatePreview',
    'throwOnSideEffect',
    'timeout',
    'scopeNumber',
  ],
  'Debugger.pause': [],
  'Debugger.removeBreakpoint': ['breakpointId'],
  'Debugger.resume': ['terminateOnResume'],
  'Debugger.setBlackboxPatterns': ['patterns', 'skipAnonymous'],
  'Debugger.setBlackboxedRanges': ['scriptId', 'positions'],
  'Debugger.setBreakpoint': ['location', 'condition'],
  'Debugger.setInstrumentationBreakpoint': ['instrumentation'],
  'Debugger.setPauseOnExceptions': ['state'],
  'Debugger.stepInto': ['breakOnAsyncCall', 'skipList'],
  'Debugger.stepOut': [],
  'Debugger.stepOver': ['skipList', 'enterRanges'],
  'IO.close': ['handle'],
  'IO.read': ['handle', 'offset', 'size'],
  'Network.loadNetworkResource': ['frameId', 'url', 'options'],
  'Page.getFrameTree': [],
  'Runtime.callFunctionOn': [
    'functionDeclaration',
    'objectId',
    'arguments',
    'silent',
    'returnByValue',
    'generatePreview',
    'userGesture',
    'awaitPromise',
    'executionContextId',
    'objectGroup',
    'throwOnSideEffect',
    'uniqueContextId',
    'serializationOptions',
  ],
  'Runtime.getProperties': [
    'objectId',
    'ownProperties',
    'accessorPropertiesOnly',
    'generatePreview',
    'nonIndexedPropertiesOnly',
  ],
  'Runtime.releaseObjectGroup': ['objectGroup'],
};

/** Commands the fake refused; the code under test often swallows the rejection. */
const protocolErrors: string[] = [];
afterEach(() => {
  const errors = protocolErrors.splice(0);
  expect(errors, 'protocol commands Chromium would refuse').toEqual([]);
});

type Watcher = (method: string, params: any, sessionId: string | undefined) => void;

function harness(opts: { masked?: boolean } = {}) {
  /** While set, path resolution and breakpoint placement wait on it (an install in flight). */
  let pathGate: Promise<void> | null = null;
  let placeGate: Promise<void> | null = null;
  /** While set, the next frame-tree lookups wait on it (an op's preflight in flight). */
  let frameTreeGate: Promise<void> | null = null;
  /** While set, Debugger.removeBreakpoint waits on it (a slow cleanup). */
  let removeGate: Promise<void> | null = null;
  /** While set, Debugger.enable waits on it (Chromium slow to answer). */
  let enableGate: Promise<void> | null = null;
  /** Debugger.resume / Debugger.disable fail this many more times (Chromium answering with an error). */
  const failing = { resume: 0, disable: 0, remove: 0 };
  let now = 1_000_000;
  const timers: Array<{ at: number; fn: () => void; id: number; off?: boolean }> = [];
  let timerId = 0;
  const watchers = new Set<Watcher>();
  const sent: Array<[string, any]> = [];
  let attach: CaptureAttachState = {
    state: 'recording',
    since: 1,
  };
  const scripts = [
    { scriptId: '10', url: APP_URL, sourceMapURL: APP_MAP, hash: 'a', executionContextId: 1 },
    {
      scriptId: '11',
      url: 'http://localhost:5173/node_modules/.vite/deps/react.js',
      sourceMapURL: '',
      hash: 'b',
      executionContextId: 1,
    },
  ];
  let bpSeq = 0;
  let docOrigin = 'http://localhost:5173';
  const props: Record<string, any[]> = {};
  const emit = (method: string, params: any) => {
    for (const w of [...watchers]) w(method, params, undefined);
  };
  const command = vi.fn(async (_tab: number, method: string, params?: any) => {
    const known = PROTOCOL[method];
    const refuse = (why: string) => {
      protocolErrors.push(why);
      throw new Error(why);
    };
    if (!known) refuse(`'${method}' wasn't found`);
    for (const key of Object.keys(params ?? {})) {
      if (!known!.includes(key)) refuse(`${method} has no parameter ${key}`);
    }
    sent.push([method, params]);
    switch (method) {
      case 'Debugger.enable':
        if (enableGate) await enableGate;
        for (const s of scripts) {
          emit('Debugger.scriptParsed', {
            ...s,
            startLine: 0,
            startColumn: 0,
            executionContextAuxData: { frameId: 'F', isDefault: true },
          });
        }
        return { debuggerId: 'd' };
      case 'Debugger.resume':
        if (failing.resume > 0) {
          failing.resume--;
          throw new Error('Internal error');
        }
        queueMicrotask(() => emit('Debugger.resumed', {}));
        return {};
      case 'Debugger.removeBreakpoint':
        if (removeGate) await removeGate;
        if (failing.remove > 0) {
          failing.remove--;
          throw new Error('Internal error');
        }
        return {};
      case 'Debugger.disable':
        if (failing.disable > 0) {
          failing.disable--;
          throw new Error('Internal error');
        }
        return {};
      case 'Debugger.setBreakpoint':
        if (placeGate) await placeGate;
        return { breakpointId: `bp${++bpSeq}`, actualLocation: params.location };
      case 'Debugger.setInstrumentationBreakpoint':
        return { breakpointId: 'instr1' };
      case 'Page.getFrameTree':
        if (frameTreeGate) await frameTreeGate;
        return { frameTree: { frame: { id: 'F', securityOrigin: docOrigin } } };
      case 'Runtime.getProperties':
        return { result: props[params.objectId] ?? [] };
      case 'Debugger.evaluateOnCallFrame':
        if (params.expression === 'boom') {
          return {
            result: {},
            exceptionDetails: {
              text: 'Uncaught',
              exception: { description: 'Error: boom\n    at x' },
            },
          };
        }
        return { result: { type: 'number', value: 42 } };
      default:
        return {};
    }
  });
  const capture = {
    command,
    watchProtocol: (_tab: number, w: Watcher) => {
      watchers.add(w);
      return () => {
        watchers.delete(w);
      };
    },
    attachState: () => attach,
    isMasked: () => opts.masked ?? true,
  };
  const browser = {
    listTabs: () => [{ id: 1, url: 'http://localhost:5173/', title: 'App', loading: false }],
    state: () => ({ activeId: 1 }),
  };
  const onChange = vi.fn();
  const dbg = createBrowserDebugger({
    capture,
    browser,
    worktree: () => '/work',
    resolvePath: async (_root, requested) => {
      if (pathGate) await pathGate;
      const rel = requested.startsWith('/work/') ? requested.slice(6) : requested;
      return rel in FILES
        ? { ok: true, path: `/work/${rel}`, relative: rel }
        : { ok: false, error: `${requested} does not exist in this worktree.` };
    },
    readFile: async (p) => FILES[p.slice(6)] ?? '',
    onChange,
    now: () => now,
    setTimer: (fn, ms) => {
      const t = { at: now + ms, fn, id: ++timerId };
      timers.push(t);
      return t;
    },
    clearTimer: (h) => {
      if (h) (h as { off?: boolean }).off = true;
    },
  });
  const run = async (raw: Record<string, unknown>): Promise<DevtoolsResult> => {
    const parsed = parseDevtoolsAction(raw);
    if (!parsed.ok) throw new Error(parsed.detail);
    return dbg.run(parsed.action as DevtoolsDebuggerAction, 1, 'http://localhost:5173');
  };
  const data = async (raw: Record<string, unknown>): Promise<DevtoolsDebuggerData> => {
    const r = await run(raw);
    if (!r.ok) throw new Error(`${r.code}: ${r.error}`);
    return r.data as DevtoolsDebuggerData;
  };
  const advance = async (ms: number) => {
    now += ms;
    for (const t of timers.filter((x) => !x.off && x.at <= now)) {
      t.off = true;
      t.fn();
    }
    await flush();
  };
  const pauseAt = (line: number, over: Record<string, unknown> = {}) =>
    emit('Debugger.paused', {
      reason: 'other',
      hitBreakpoints: ['bp1'],
      callFrames: [
        {
          callFrameId: 'cf0',
          functionName: 'handleClick',
          url: APP_URL,
          location: { scriptId: '10', lineNumber: line, columnNumber: 2 },
          scopeChain: [
            { type: 'local', object: { objectId: 'local0' } },
            { type: 'closure', name: 'outer', object: { objectId: 'clo0' } },
            { type: 'global', object: { objectId: 'glob' } },
          ],
          this: { type: 'undefined' },
        },
        {
          callFrameId: 'cf1',
          functionName: 'dispatch',
          url: 'http://localhost:5173/node_modules/.vite/deps/react.js',
          location: { scriptId: '11', lineNumber: 100, columnNumber: 0 },
          scopeChain: [],
        },
      ],
      ...over,
    });
  return {
    dbg,
    run,
    data,
    sent,
    emit,
    props,
    advance,
    pauseAt,
    onChange,
    setAttach: (a: typeof attach) => (attach = a),
    failing,
    holdPaths: (gate: Promise<void> | null) => (pathGate = gate),
    holdFrameTree: (gate: Promise<void> | null) => (frameTreeGate = gate),
    holdRemoval: (gate: Promise<void> | null) => (removeGate = gate),
    holdEnable: (gate: Promise<void> | null) => (enableGate = gate),
    holdPlacement: (gate: Promise<void> | null) => (placeGate = gate),
    /** Protocol breakpoints set, as [scriptId, line, condition]. */
    sets: () =>
      sent
        .filter(([m]) => m === 'Debugger.setBreakpoint')
        .map(([, p]) => [p.location.scriptId, p.location.lineNumber, p.condition]),
    /** A new script is parsed in frame `frameId` and is about to run. */
    loadScript: (script: Record<string, unknown>, frameId = 'F') => {
      emit('Debugger.scriptParsed', {
        startLine: 0,
        startColumn: 0,
        hash: `h-${String(script.scriptId)}`,
        sourceMapURL: '',
        ...script,
        executionContextAuxData: { frameId, isDefault: true },
      });
      emit('Debugger.paused', {
        reason: 'instrumentation',
        data: { scriptId: script.scriptId, url: script.url },
        callFrames: [],
      });
    },
    /** The main document is replaced by one of `origin`, as Chromium reports it. */
    navigate: (origin: string) => {
      docOrigin = origin;
      emit('Runtime.executionContextsCleared', {});
      emit('Runtime.executionContextCreated', {
        context: { id: 99, origin, auxData: { frameId: 'F', isDefault: true } },
      });
    },
    methods: () => sent.map(([m]) => m),
  };
}

async function flush() {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

beforeEach(() => clearSourceMapCache());

describe('enabling the Debugger domain', () => {
  it('turns it on at the first op that needs it and off when nothing needs it', async () => {
    const h = harness();
    await h.data({ op: 'breakpoints' });
    expect(h.methods()).not.toContain('Debugger.enable');
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 3 });
    expect(h.methods()).toContain('Debugger.enable');
    expect(h.sent.find(([m]) => m === 'Debugger.setBlackboxPatterns')?.[1]).toEqual({
      patterns: BLACKBOX_PATTERNS,
    });
    await h.data({ op: 'remove_breakpoint', all: true });
    expect(h.methods()).toContain('Debugger.removeBreakpoint');
    expect(h.methods()).toContain('Debugger.disable');
  });

  it('blackboxes library scripts, and stops when asked', async () => {
    const h = harness();
    await h.data({ op: 'pause_on_exceptions', state: 'uncaught' });
    await flush();
    const ranges = h.sent.filter(([m]) => m === 'Debugger.setBlackboxedRanges');
    expect(ranges).toContainEqual([
      'Debugger.setBlackboxedRanges',
      { scriptId: '11', positions: [{ lineNumber: 0, columnNumber: 0 }] },
    ]);
    expect(ranges.find(([, p]) => p.scriptId === '10')?.[1].positions).toEqual([]);
    await h.data({ op: 'debugger', blackbox: false });
    await flush();
    expect(h.sent.filter(([m]) => m === 'Debugger.setBlackboxPatterns').pop()?.[1]).toEqual({
      patterns: [],
    });
    expect(
      h.sent
        .filter(([m, p]) => m === 'Debugger.setBlackboxedRanges' && p.scriptId === '11')
        .pop()?.[1].positions,
    ).toEqual([]);
  });
});

describe('breakpoints', () => {
  it('places a worktree file breakpoint on the generated script through its map', async () => {
    const h = harness();
    const d = await h.data({
      op: 'set_breakpoint',
      file: 'src/app.ts',
      line: 5,
      condition: 'x > 1',
    });
    const set = h.sent.find(([m]) => m === 'Debugger.setBreakpoint')?.[1];
    expect(set).toEqual({
      location: { scriptId: '10', lineNumber: 4, columnNumber: 2 },
      condition: 'x > 1',
    });
    expect(h.methods()).toContain('Debugger.setInstrumentationBreakpoint');
    expect(d.summary).toContain('b1 breakpoint src/app.ts:5 → src/app.ts:5');
    expect(d.details?.join(' ')).toContain('removed when your turn ends');
  });

  it('refuses files outside the worktree and turns logpoints into a non-pausing condition', async () => {
    const h = harness();
    const r = await h.run({ op: 'set_breakpoint', file: '../etc/passwd', line: 1 });
    expect(r.ok).toBe(false);
    const d = await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 2, log: 'n={n}' });
    const set = h.sent.filter(([m]) => m === 'Debugger.setBreakpoint').pop()?.[1];
    expect(set.condition).toBe('(console.log("[logpoint b1] n=", (n)), false)');
    expect(d.details?.join(' ')).toContain('[logpoint b1]');
  });

  it('sets URL breakpoints with a regex for patterns', () => {
    expect(breakpointUrlTarget('http://localhost:3000/a.js')).toEqual({
      url: 'http://localhost:3000/a.js',
    });
    expect(breakpointUrlTarget('*/assets/app*.js')).toEqual({ urlRegex: '.*/assets/app.*\\.js' });
  });

  it('places a file breakpoint when its script loads later', async () => {
    const h = harness();
    FILES['src/late.ts'] = 'a\nb\nc';
    try {
      const d = await h.data({ op: 'set_breakpoint', file: 'src/late.ts', line: 2 });
      expect(d.details?.join(' ')).toContain('No loaded script runs src/late.ts line 2 yet');
      h.loadScript({
        scriptId: '20',
        url: 'http://localhost:5173/src/late.ts',
        sourceMapURL: inline({
          version: 3,
          sources: ['/src/late.ts'],
          mappings: encode([[[0, 0, 1, 0]]]),
        }),
      });
      await flush();
      // Placed while the script waits to run, then the script is let go.
      expect(h.sets().pop()).toEqual(['20', 0, undefined]);
      expect(h.methods().filter((m) => m === 'Debugger.resume')).toHaveLength(1);
      expect(h.dbg.isPaused(1)).toBe(false);
    } finally {
      delete FILES['src/late.ts'];
    }
  });
});

describe('the pause lifecycle', () => {
  it('reports a pause in worktree terms with source around it, and shows it in the Browser view', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    h.pauseAt(4);
    await flush();
    expect(h.dbg.isPaused(1)).toBe(true);
    expect(h.dbg.tabStatus(1).paused).toMatchObject({ where: 'src/app.ts:5:5', reason: 'other' });
    expect(h.dbg.tabStatus(1).badge).toBe('1 breakpoint');
    const d = await h.data({ op: 'wait_for_pause' });
    expect(d.paused).toMatchObject({ hitBreakpoints: ['b1'], frameCount: 2 });
    expect(d.paused?.top?.snippet).toEqual({
      startLine: 2,
      lines: ['line 2', 'line 3', 'line 4', 'line 5', 'line 6', 'line 7', 'line 8'],
      current: 5,
    });
  });

  it('auto-resumes after the timeout, and each debugger op restarts it', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    h.pauseAt(4);
    await flush();
    await h.advance(DEBUGGER_PAUSE_TIMEOUT_DEFAULT_MS - 1000);
    expect(h.methods()).not.toContain('Debugger.resume');
    await h.data({ op: 'call_stack' });
    await h.advance(DEBUGGER_PAUSE_TIMEOUT_DEFAULT_MS - 1000);
    expect(h.methods()).not.toContain('Debugger.resume');
    await h.advance(2000);
    expect(h.methods()).toContain('Debugger.resume');
    expect(h.dbg.isPaused(1)).toBe(false);
    const d = await h.data({ op: 'breakpoints' });
    expect(d.notes?.[0]).toMatch(/resumed on its own/);
  });

  it('resumes and drops unkept breakpoints when the turn ends', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 7, keep: true });
    await h.data({ op: 'pause_on_exceptions', state: 'all' });
    h.pauseAt(4);
    await flush();
    await h.dbg.turnEnded();
    expect(h.dbg.isPaused(1)).toBe(false);
    expect(h.methods()).toContain('Debugger.resume');
    expect(
      h.sent.filter(([m]) => m === 'Debugger.removeBreakpoint').map(([, p]) => p.breakpointId),
    ).toEqual(['bp1']);
    expect(h.sent.filter(([m]) => m === 'Debugger.setPauseOnExceptions').pop()?.[1]).toEqual({
      state: 'none',
    });
    expect(h.dbg.tabStatus(1).badge).toBe('1 breakpoint');
    // The kept breakpoint pauses the page while no turn runs: resumed at once.
    const before = h.methods().filter((m) => m === 'Debugger.resume').length;
    h.pauseAt(6, { hitBreakpoints: ['bp2'] });
    await flush();
    expect(h.methods().filter((m) => m === 'Debugger.resume').length).toBe(before + 1);
    expect(h.dbg.isPaused(1)).toBe(false);
    const d = await h.data({ op: 'breakpoints' });
    expect(d.notes?.join(' ')).toMatch(/turn ended while the page was paused/);
    expect(d.notes?.join(' ')).toMatch(/while no turn of yours was running/);
  });

  it("lets the person's Resume and Reset win, and tells the agent", async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    h.pauseAt(4);
    await flush();
    await h.dbg.resumeByHuman(1);
    expect(h.dbg.isPaused(1)).toBe(false);
    let d = await h.data({ op: 'breakpoints' });
    expect(d.notes?.[0]).toMatch(/person pressed Resume/);
    h.pauseAt(4);
    await flush();
    await h.dbg.resetByHuman(1);
    expect(h.dbg.isPaused(1)).toBe(false);
    expect(h.dbg.tabStatus(1).badge).toBeNull();
    d = await h.data({ op: 'breakpoints' });
    expect(d.breakpoints).toEqual([]);
    expect(d.notes?.join(' ')).toMatch(/pressed Reset/);
  });

  it('forgets a closed tab without firing its timer, and a dropped connection', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    h.pauseAt(4);
    await flush();
    h.dbg.tabClosed(1);
    await h.advance(DEBUGGER_PAUSE_TIMEOUT_DEFAULT_MS * 2);
    expect(h.methods()).not.toContain('Debugger.resume');

    const g = harness();
    await g.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    g.pauseAt(4);
    await flush();
    g.setAttach({ state: 'detached', since: 2, reason: 'DevTools opened' });
    g.dbg.connectionChanged(1);
    expect(g.dbg.isPaused(1)).toBe(false);
    expect(g.dbg.tabStatus(1).badge).toBeNull();
    g.setAttach({ state: 'recording', since: 3 });
    const d = await g.data({ op: 'breakpoints' });
    expect(d.notes?.[0]).toMatch(/connection to the tab dropped/);
  });

  it('resumes every paused tab when the window closes', async () => {
    const h = harness();
    await h.data({ op: 'pause_on_exceptions', state: 'all' });
    h.pauseAt(4, {
      reason: 'exception',
      data: { type: 'object', subtype: 'error', description: 'TypeError: x' },
    });
    await flush();
    h.dbg.dispose();
    expect(h.methods()).toContain('Debugger.resume');
    expect(h.methods()).toContain('Debugger.disable');
  });

  it('steps and reports the next pause', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    h.pauseAt(4);
    await flush();
    const step = h.data({ op: 'step_over' });
    await flush();
    h.emit('Debugger.resumed', {});
    h.pauseAt(5, { hitBreakpoints: [], reason: 'step' });
    const d = await step;
    expect(h.methods()).toContain('Debugger.stepOver');
    expect(d.paused?.top?.source).toMatchObject({ path: 'src/app.ts', line: 6 });
  });
});

describe('stack, scope and evaluation', () => {
  it('maps the stack and marks library frames', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    h.pauseAt(4);
    await flush();
    const d = await h.data({ op: 'call_stack' });
    expect(
      d.frames?.map((f) => [f.functionName, f.source?.path ?? f.source?.url, f.library]),
    ).toEqual([
      ['handleClick', 'src/app.ts', false],
      ['dispatch', 'http://localhost:5173/node_modules/.vite/deps/react.js', true],
    ]);
    expect(d.frames?.[0].snippet?.current).toBe(5);
  });

  it('lists scope variables with masking and expands a path', async () => {
    const h = harness({ masked: true });
    h.props.local0 = [
      {
        name: 'user',
        value: {
          type: 'object',
          objectId: 'u1',
          description: 'Object',
          preview: { properties: [{ name: 'apiToken', type: 'string', value: 'abc' }] },
        },
      },
      { name: 'password', value: { type: 'string', value: 'hunter2' } },
      { name: 'count', value: { type: 'number', value: 3 } },
    ];
    h.props.clo0 = [
      { name: 'config', value: { type: 'object', objectId: 'c1', description: 'Object' } },
    ];
    h.props.u1 = [
      { name: 'id', value: { type: 'number', value: 7 } },
      { name: 'apiToken', value: { type: 'string', value: 'abc' } },
    ];
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    h.pauseAt(4);
    await flush();
    const d = await h.data({ op: 'scope' });
    const local = d.scopes?.find((s) => s.type === 'local');
    expect(local?.vars).toEqual([
      { name: 'user', type: 'object', value: '{apiToken: [masked]}', expandable: true },
      { name: 'password', type: 'string', value: '[masked]', masked: true },
      { name: 'count', type: 'number', value: '3' },
    ]);
    expect(d.scopes?.map((s) => s.type)).toEqual(['local', 'closure']);
    const e = await h.data({ op: 'scope', path: 'user' });
    expect(e.expanded?.props).toEqual([
      { name: 'id', type: 'number', value: '7' },
      { name: 'apiToken', type: 'string', value: '[masked]', masked: true },
    ]);
    const secret = await h.data({ op: 'scope', path: 'user.apiToken' });
    expect(secret.expanded).toMatchObject({ type: 'masked', description: '[masked]' });
    const missing = await h.run({ op: 'scope', path: 'nope' });
    expect(missing.ok).toBe(false);
  });

  it('shows scope values unmasked on a site the person unmasked', async () => {
    const h = harness({ masked: false });
    h.props.local0 = [{ name: 'password', value: { type: 'string', value: 'hunter2' } }];
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    h.pauseAt(4);
    await flush();
    const d = await h.data({ op: 'scope' });
    expect(d.scopes?.[0].vars[0]).toEqual({ name: 'password', type: 'string', value: '"hunter2"' });
  });

  it('evaluates in a frame and shapes exceptions', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    h.pauseAt(4);
    await flush();
    const v = await h.data({ op: 'evaluate_on_frame', expression: 'count * 14' });
    expect(v.value).toEqual({ type: 'number', text: '42', chars: 2, truncated: false });
    expect(h.sent.find(([m]) => m === 'Debugger.evaluateOnCallFrame')?.[1]).toMatchObject({
      callFrameId: 'cf0',
      expression: 'count * 14',
    });
    const x = await h.data({ op: 'evaluate_on_frame', expression: 'boom' });
    expect(x.exception).toMatchObject({ message: 'Error: boom', stack: '    at x' });
  });

  it('refuses frame ops when not paused and on a tab that moved site', async () => {
    const h = harness();
    const r = await h.run({ op: 'scope' });
    expect(r.ok === false && r.error).toMatch(/not paused/);
    const parsed = parseDevtoolsAction({ op: 'breakpoints' });
    const moved = await h.dbg.run(
      parsed.ok ? (parsed.action as DevtoolsDebuggerAction) : (null as never),
      1,
      'https://example.com',
    );
    expect(moved.ok === false && moved.code).toBe('tab_changed');
  });
});

describe('helpers', () => {
  it('cuts source around a line', () => {
    expect(snippetAround('a\nb\nc\nd', 1, 1)).toEqual({
      startLine: 1,
      lines: ['a', 'b'],
      current: 1,
    });
    expect(snippetAround('a', 5)).toBeNull();
  });

  it('cleans up on the agent idle message, not on a CLI exit snapshot', () => {
    expect(
      agentIdleOf({ type: DESKTOP_RUNNER_IPC_AGENT_IDLE, sessionId: 's1', hubUrl: null }),
    ).toBe('s1');
    // The end snapshot is sent when one CLI exits, before its ReAct actions run.
    expect(
      agentIdleOf({
        type: DESKTOP_RUNNER_IPC_TURN_SNAPSHOT,
        id: 'x',
        phase: 'end',
        sessionId: 's1',
        turnId: 't',
        folder: '/w',
      }),
    ).toBeNull();
    expect(agentIdleOf({ type: 'other' })).toBeNull();
    expect(
      agentActiveOf({ type: DESKTOP_RUNNER_IPC_AGENT_ACTIVE, sessionId: 's2', hubUrl: null }),
    ).toBe('s2');
    expect(agentActiveOf({ type: DESKTOP_RUNNER_IPC_AGENT_IDLE, sessionId: 's2' })).toBeNull();
  });
});

describe('the devtools router while the page is paused', () => {
  it('sends debugger ops to the debugger and refuses page input until it resumes', async () => {
    const h = harness();
    const control = { run: vi.fn(async () => ({ ok: true }) as unknown as DevtoolsResult) };
    const router = createDevtoolsRouter({
      inspector: { run: vi.fn() },
      resolve: () =>
        ({
          browser: { state: () => ({ activeId: 1 }) },
          control,
          debugger: h.dbg,
          folder: '/work',
        }) as never,
    });
    const set = await router.run({
      sessionId: 's1',
      hubUrl: null,
      action: { op: 'set_breakpoint', file: 'src/app.ts', line: 5 } as never,
      expectOrigin: 'http://localhost:5173',
    });
    expect(set.ok).toBe(true);
    h.pauseAt(4);
    await flush();
    const click = await router.run({
      sessionId: 's1',
      hubUrl: null,
      action: { op: 'click', target: '#go' } as never,
    });
    expect(click.ok === false && click.code).toBe('busy');
    expect(control.run).not.toHaveBeenCalled();
    const nav = await router.run({
      sessionId: 's1',
      hubUrl: null,
      action: { op: 'reload' } as never,
    });
    expect(nav.ok).toBe(true);
  });
});

describe('binding to the checked site', () => {
  it('places breakpoints only in scripts of the bound site, whatever the page names its variables', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', url: '*/app.ts', line: 3, condition: 'x > 1' });
    // The condition is the agent's own: no page-evaluated site check that a
    // local \`location\` could change, so it holds wherever the breakpoint sits.
    const [, , condition] = h.sets()[0];
    expect(condition).toBe('x > 1');
    const evaluate = new Function('location', 'x', `return (${condition});`);
    expect(evaluate({ pathname: '/' }, 2)).toBe(true);
    expect(evaluate({ origin: 'http://localhost:5173' }, 0)).toBe(false);
    // A script with a matching URL in a frame of another site gets nothing,
    // and is let run.
    h.emit('Runtime.executionContextCreated', {
      context: {
        id: 8,
        origin: 'https://ads.example.net',
        auxData: { frameId: 'AD', isDefault: true },
      },
    });
    const before = h.sets().length;
    h.loadScript({ scriptId: '31', url: 'https://ads.example.net/app.ts' }, 'AD');
    await flush();
    expect(h.sets().length).toBe(before);
    expect(h.methods()).toContain('Debugger.resume');
    // One of the bound site gets it.
    h.loadScript({ scriptId: '32', url: 'http://localhost:5173/other/app.ts' });
    await flush();
    expect(h.sets().pop()).toEqual(['32', 2, 'x > 1']);
  });

  it('removes breakpoints and exception pausing as soon as the tab leaves the site', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', url: '*/app.ts', line: 3, log: 'x={x}' });
    await h.data({ op: 'pause_on_exceptions', state: 'all' });
    h.navigate('https://blocked.example.com');
    await flush();
    expect(h.methods()).toContain('Debugger.removeBreakpoint');
    expect(h.sent.filter(([m]) => m === 'Debugger.setPauseOnExceptions').pop()?.[1]).toEqual({
      state: 'none',
    });
    expect(h.methods()).toContain('Debugger.disable');
    expect(h.dbg.tabStatus(1).badge).toBeNull();
  });

  it('resumes a pause in a frame of another site without reading it', async () => {
    const h = harness();
    await h.data({ op: 'pause_on_exceptions', state: 'all' });
    h.emit('Runtime.executionContextCreated', {
      context: {
        id: 7,
        origin: 'https://ads.example.net',
        auxData: { frameId: 'AD', isDefault: true },
      },
    });
    h.emit('Debugger.scriptParsed', {
      scriptId: '30',
      url: 'https://ads.example.net/ad.js',
      sourceMapURL: '',
      hash: 'ad',
      startLine: 0,
      startColumn: 0,
      executionContextAuxData: { frameId: 'AD', isDefault: true },
    });
    h.emit('Debugger.paused', {
      reason: 'exception',
      data: { type: 'object', subtype: 'error', description: 'Error: secret ad data' },
      callFrames: [
        {
          callFrameId: 'x',
          functionName: 'ad',
          location: { scriptId: '30', lineNumber: 0, columnNumber: 0 },
          scopeChain: [],
        },
      ],
    });
    await flush();
    expect(h.dbg.isPaused(1)).toBe(false);
    expect(h.methods()).toContain('Debugger.resume');
    const d = await h.data({ op: 'debugger' });
    expect(JSON.stringify(d)).not.toContain('secret ad data');
    expect(d.notes?.[0]).toMatch(
      /a script of https:\/\/ads\.example\.net.*resumed without reading it/,
    );
  });

  it('discards what an op read when the page navigated while it ran, even away and back', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5, keep: true });
    const waiting = h.run({ op: 'wait_for_pause', timeoutMs: 5000 });
    await flush();
    h.navigate('https://blocked.example.com');
    h.navigate('http://localhost:5173');
    const r = await waiting;
    expect(r.ok === false && r.code).toBe('tab_changed');
    // A pause on the new document is not attributed to the old op.
    expect(r.ok === false && r.tab?.documentOrigin).toBe('http://localhost:5173');
  });

  it('reports the origin read after the op, not before it', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    h.navigate('https://elsewhere.example.org');
    const r = await h.dbg.run({ op: 'breakpoints' } as DevtoolsDebuggerAction, 1);
    expect(r.tab?.documentOrigin).toBe('https://elsewhere.example.org');
  });
});

describe('file breakpoints across a rebuild', () => {
  const loadAt = (h: ReturnType<typeof harness>, scriptId: string, map: string) =>
    h.loadScript({ scriptId, url: APP_URL, sourceMapURL: map });

  it('places a breakpoint in each rebuilt script where its map puts the line, and nowhere when the line is gone', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    expect(h.sets()).toEqual([['10', 4, undefined]]);
    const moved = inline({
      version: 3,
      sources: ['/src/app.ts'],
      mappings: encode(Array.from({ length: 12 }, (_, i) => [[0, 0, Math.max(0, i - 4), 0]])),
    });
    h.navigate('http://localhost:5173');
    // The old document's placement goes with it.
    expect(
      h.sent.filter(([m]) => m === 'Debugger.removeBreakpoint').map(([, p]) => p.breakpointId),
    ).toEqual(['bp1']);
    // Same URL, rebuilt: src/app.ts line 5 (0-based 4) is now generated line 8.
    loadAt(h, '40', moved);
    await flush();
    expect(h.sets().pop()).toEqual(['40', 8, undefined]);
    h.navigate('http://localhost:5173');
    loadAt(
      h,
      '42',
      inline({ version: 3, sources: ['/src/other.ts'], mappings: encode([[[0, 0, 0, 0]]]) }),
    );
    await flush();
    expect(h.sets()).toHaveLength(2);
    const d = await h.data({ op: 'breakpoints' });
    expect(d.breakpoints?.[0].locations).toEqual([]);
  });
});

describe('the server to browser round trip', () => {
  it('keeps the pause timeout and the scope path that the server parsed', async () => {
    const h = harness();
    h.props.local0 = [
      { name: 'user', value: { type: 'object', objectId: 'u1', description: 'Object' } },
    ];
    h.props.u1 = [{ name: 'id', value: { type: 'number', value: 7 } }];
    const router = createDevtoolsRouter({
      inspector: { run: vi.fn() },
      resolve: () =>
        ({
          browser: { state: () => ({ activeId: 1 }) },
          control: null,
          debugger: h.dbg,
          folder: '/work',
        }) as never,
    });
    // What the local server sends: the action it already parsed.
    const sent = (raw: Record<string, unknown>) => {
      const p = parseDevtoolsAction(raw);
      if (!p.ok) throw new Error(p.detail);
      return router.run({
        sessionId: 's1',
        hubUrl: null,
        action: JSON.parse(JSON.stringify(p.action)),
        expectOrigin: 'http://localhost:5173',
      });
    };
    const dbg = await sent({ op: 'debugger', pauseTimeoutSec: 120 });
    expect(dbg.ok && (dbg.data as DevtoolsDebuggerData).settings?.pauseTimeoutMs).toBe(120_000);
    await sent({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    h.pauseAt(4);
    await flush();
    const scope = await sent({ op: 'scope', path: 'user' });
    expect(scope.ok && (scope.data as DevtoolsDebuggerData).expanded).toMatchObject({
      path: 'user',
      props: [{ name: 'id', value: '7' }],
    });
  });
});

describe('breakpoint locations across reloads', () => {
  it('lists only where a URL breakpoint sits in the current document', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', url: APP_URL, line: 3 });
    expect((await h.data({ op: 'breakpoints' })).breakpoints?.[0].locations).toHaveLength(1);
    for (let i = 0; i < 3; i++) {
      h.navigate('http://localhost:5173');
      h.loadScript({ scriptId: `5${i}`, url: APP_URL, sourceMapURL: APP_MAP });
      await flush();
    }
    expect((await h.data({ op: 'breakpoints' })).breakpoints?.[0].locations).toHaveLength(1);
  });
});

describe('Reset while debugger work is in flight', () => {
  it('sets nothing when Reset lands while a breakpoint is being resolved', async () => {
    const h = harness();
    let release!: () => void;
    h.holdPaths(new Promise<void>((r) => (release = r)));
    const pending = h.run({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    await flush();
    // Reset preempts at once; its cleanup waits in the queue behind the op.
    const resetting = h.dbg.resetByHuman(1);
    h.holdPaths(null);
    release();
    const r = await pending;
    await resetting;
    expect(r.ok === false && r.code).toBe('busy');
    expect(h.methods()).not.toContain('Debugger.enable');
    expect(h.sets()).toEqual([]);
    expect(h.dbg.tabStatus(1).badge).toBeNull();
  });

  it('takes back a placement that completes after Reset', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    let release!: () => void;
    h.holdPlacement(new Promise<void>((r) => (release = r)));
    const pending = h.run({ op: 'set_breakpoint', file: 'src/app.ts', line: 7 });
    await flush();
    const resetting = h.dbg.resetByHuman(1);
    h.holdPlacement(null);
    release();
    const r = await pending;
    await resetting;
    expect(r.ok).toBe(false);
    await flush();
    const removed = h.sent
      .filter(([m]) => m === 'Debugger.removeBreakpoint')
      .map(([, p]) => p.breakpointId);
    expect(removed).toContain('bp1');
    // The late placement went out before the debugger was turned off, and
    // protocol commands run in order, so the confirmed turn-off removed it.
    const lastSet = h.sent.map(([m]) => m).lastIndexOf('Debugger.setBreakpoint');
    const off = h.sent.map(([m]) => m).lastIndexOf('Debugger.disable');
    expect(lastSet).toBeGreaterThan(-1);
    expect(off).toBeGreaterThan(lastSet);
    expect(h.dbg.tabStatus(1).badge).toBeNull();
    expect((await h.data({ op: 'breakpoints' })).breakpoints).toEqual([]);
  });

  it('refuses ops queued before Reset', async () => {
    const h = harness();
    let release!: () => void;
    h.holdPaths(new Promise<void>((r) => (release = r)));
    const first = h.run({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    const queued = h.run({ op: 'pause_on_exceptions', state: 'all' });
    await flush();
    const resetting = h.dbg.resetByHuman(1);
    h.holdPaths(null);
    release();
    expect((await first).ok).toBe(false);
    await resetting;
    const q = await queued;
    expect(q.ok === false && q.code).toBe('busy');
    expect(h.sent.filter(([m]) => m === 'Debugger.setPauseOnExceptions')).toEqual([]);
  });
});

describe('waits across a Reset', () => {
  it('ends a wait_for_pause at Reset instead of reporting after it', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    const waiting = h.run({ op: 'wait_for_pause', timeoutMs: 20_000 });
    await flush();
    await h.dbg.resetByHuman(1);
    const r = await waiting;
    expect(r.ok === false && r.code).toBe('busy');
  });
});

describe('the script pause before each script runs', () => {
  it('goes when the last breakpoint does, even while exceptions still pause', async () => {
    const h = harness();
    await h.data({ op: 'pause_on_exceptions', state: 'all' });
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    expect(h.methods()).toContain('Debugger.setInstrumentationBreakpoint');
    await h.data({ op: 'remove_breakpoint', id: 'b1' });
    const removed = h.sent
      .filter(([m]) => m === 'Debugger.removeBreakpoint')
      .map(([, p]) => p.breakpointId);
    expect(removed).toEqual(['bp1', 'instr1']);
    // The domain stays on for exception pausing, without the per-script pause.
    expect(h.methods()).not.toContain('Debugger.disable');
    const d = await h.data({ op: 'debugger' });
    expect(d.settings).toMatchObject({ enabled: true, pauseOnExceptions: 'all' });
    // A new breakpoint sets it up again.
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 6 });
    expect(h.methods().filter((m) => m === 'Debugger.setInstrumentationBreakpoint')).toHaveLength(
      2,
    );
  });
});

describe('a resume Chromium does not take', () => {
  it('keeps the page marked paused with its Resume until a retry lands', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    h.pauseAt(4);
    await flush();
    h.failing.resume = 2;
    const resuming = h.dbg.resumeByHuman(1);
    await flush();
    // The first try failed: still paused, and the Browser view still offers Resume.
    expect(h.dbg.isPaused(1)).toBe(true);
    expect(h.dbg.tabStatus(1).paused).not.toBeNull();
    await h.advance(1000);
    await h.advance(1000);
    await resuming;
    expect(h.dbg.isPaused(1)).toBe(false);
    expect(h.methods().filter((m) => m === 'Debugger.resume')).toHaveLength(3);
    // The breakpoint is still there: only resuming was retried.
    expect(h.dbg.tabStatus(1).badge).toBe('1 breakpoint');
  });

  it('turns the debugger off to free the page when resuming keeps failing, and tells the agent', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    h.pauseAt(4);
    await flush();
    h.failing.resume = 99;
    const resuming = h.dbg.resumeByHuman(1);
    for (let i = 0; i < 5; i++) await h.advance(1000);
    await resuming;
    expect(h.methods()).toContain('Debugger.disable');
    expect(h.dbg.isPaused(1)).toBe(false);
    expect(h.dbg.tabStatus(1).badge).toBeNull();
    h.failing.resume = 0;
    const d = await h.data({ op: 'breakpoints' });
    expect(d.notes?.join(' ')).toMatch(/debugger was turned off/);
  });

  it('tries again later when even turning the debugger off fails', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    h.pauseAt(4);
    await flush();
    h.failing.resume = 3;
    h.failing.disable = 1;
    const resuming = h.dbg.resumeByHuman(1);
    for (let i = 0; i < 5; i++) await h.advance(1000);
    await resuming;
    // Nothing worked yet: the page is still shown as paused, with Resume.
    expect(h.dbg.isPaused(1)).toBe(true);
    await h.advance(5000);
    expect(h.dbg.isPaused(1)).toBe(false);
  });
});

describe('pauses the agent state says cannot happen', () => {
  it('lets an exception pause go after exception pausing was turned off, and turns it off again', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    await h.data({ op: 'pause_on_exceptions', state: 'all' });
    await h.data({ op: 'pause_on_exceptions', state: 'none' });
    const offs = h.sent.filter(
      ([m, p]) => m === 'Debugger.setPauseOnExceptions' && p.state === 'none',
    ).length;
    h.pauseAt(4, { reason: 'exception', hitBreakpoints: [] });
    await flush();
    expect(h.dbg.isPaused(1)).toBe(false);
    expect(h.methods()).toContain('Debugger.resume');
    expect(
      h.sent.filter(([m, p]) => m === 'Debugger.setPauseOnExceptions' && p.state === 'none').length,
    ).toBe(offs + 1);
  });

  it('lets a pause on a removed breakpoint go and removes it again', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 6 });
    await h.data({ op: 'remove_breakpoint', id: 'b1' });
    h.pauseAt(4, { hitBreakpoints: ['bp1'] });
    await flush();
    expect(h.dbg.isPaused(1)).toBe(false);
    expect(
      h.sent.filter(([m, p]) => m === 'Debugger.removeBreakpoint' && p.breakpointId === 'bp1'),
    ).toHaveLength(2);
  });
});

describe('the same module in two frames of the site', () => {
  it('places a file breakpoint in both', async () => {
    const h = harness();
    await h.data({ op: 'pause_on_exceptions', state: 'uncaught' });
    h.emit('Runtime.executionContextCreated', {
      context: {
        id: 2,
        origin: 'http://localhost:5173',
        auxData: { frameId: 'IF', isDefault: true },
      },
    });
    h.emit('Debugger.scriptParsed', {
      scriptId: '60',
      url: APP_URL,
      sourceMapURL: APP_MAP,
      hash: 'iframe-copy',
      startLine: 0,
      startColumn: 0,
      executionContextId: 2,
      executionContextAuxData: { frameId: 'IF', isDefault: true },
    });
    await flush();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    expect(
      h
        .sets()
        .map(([id]) => id)
        .sort(),
    ).toEqual(['10', '60']);
  });
});

describe('cleanup that Chromium does not take at first', () => {
  const removals = (h: ReturnType<typeof harness>, pid: string) =>
    h.sent.filter(([m, p]) => m === 'Debugger.removeBreakpoint' && p.breakpointId === pid).length;

  it('retries a failed breakpoint removal while a kept breakpoint keeps the debugger on', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5, log: 'n={n}' });
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 7, keep: true });
    h.failing.remove = 1;
    await h.data({ op: 'remove_breakpoint', id: 'b1' });
    // The logpoint is not forgotten while Chromium still has it: tried again.
    await h.advance(1000);
    expect(removals(h, 'bp1')).toBe(2);
    expect(h.methods()).not.toContain('Debugger.disable');
    expect(h.dbg.tabStatus(1).badge).toBe('1 breakpoint');
  });

  it('turns the debugger off when removal keeps failing, and tells the agent', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5, log: 'n={n}' });
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 7, keep: true });
    h.failing.remove = 99;
    await h.data({ op: 'remove_breakpoint', id: 'b1' });
    for (let i = 0; i < 4; i++) await h.advance(1000);
    expect(h.methods()).toContain('Debugger.disable');
    expect(h.dbg.tabStatus(1).badge).toBeNull();
    h.failing.remove = 0;
    const d = await h.data({ op: 'breakpoints' });
    expect(d.notes?.join(' ')).toMatch(/debugger was turned off/);
    expect(d.breakpoints).toEqual([]);
  });

  it('keeps a script pause on record with Resume until it can be released', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    h.failing.resume = 99;
    h.failing.disable = 99;
    h.loadScript({ scriptId: '70', url: 'http://localhost:5173/src/other.ts' });
    for (let i = 0; i < 4; i++) await h.advance(1000);
    // Stuck: the person sees it and the agent's page ops wait, but nothing of the frame is shown.
    expect(h.dbg.isPaused(1)).toBe(true);
    expect(h.dbg.tabStatus(1).paused).toMatchObject({ where: 'a script about to run' });
    const scope = await h.run({ op: 'scope' });
    expect(scope.ok).toBe(false);
    // The turn ends while it is stuck: still on record, not lost.
    await h.dbg.turnEnded();
    expect(h.dbg.isPaused(1)).toBe(true);
    h.failing.resume = 0;
    await h.advance(5000);
    expect(h.dbg.isPaused(1)).toBe(false);
    expect(h.dbg.tabStatus(1).paused).toBeNull();
  });

  it("keeps a pause in another site's frame on record until it can be released, and Resume releases it", async () => {
    const h = harness();
    await h.data({ op: 'pause_on_exceptions', state: 'all' });
    h.emit('Runtime.executionContextCreated', {
      context: {
        id: 9,
        origin: 'https://ads.example.net',
        auxData: { frameId: 'AD', isDefault: true },
      },
    });
    h.emit('Debugger.scriptParsed', {
      scriptId: '80',
      url: 'https://ads.example.net/ad.js',
      sourceMapURL: '',
      hash: 'ad2',
      startLine: 0,
      startColumn: 0,
      executionContextAuxData: { frameId: 'AD', isDefault: true },
    });
    h.failing.resume = 99;
    h.failing.disable = 99;
    h.emit('Debugger.paused', {
      reason: 'exception',
      callFrames: [
        {
          callFrameId: 'x',
          location: { scriptId: '80', lineNumber: 0, columnNumber: 0 },
          scopeChain: [],
        },
      ],
    });
    for (let i = 0; i < 4; i++) await h.advance(1000);
    expect(h.dbg.isPaused(1)).toBe(true);
    expect(h.dbg.tabStatus(1).paused?.where).toBe('a script the agent may not read');
    h.failing.resume = 0;
    await h.dbg.resumeByHuman(1);
    expect(h.dbg.isPaused(1)).toBe(false);
  });
});

describe('results report what Chromium confirmed', () => {
  it('a resume op whose resume fails says so and keeps the pause', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    h.pauseAt(4);
    await flush();
    h.failing.resume = 99;
    h.failing.disable = 99;
    const d = await h.data({ op: 'resume' });
    expect(d.summary).toMatch(/has not confirmed it runs yet/);
    expect(d.paused).not.toBeNull();
    expect(h.dbg.isPaused(1)).toBe(true);
    h.failing.resume = 0;
    const again = await h.data({ op: 'resume' });
    expect(again.summary).toBe('Resumed the page.');
    expect(h.dbg.isPaused(1)).toBe(false);
  });

  it('a resume op releases a stuck script pause, and says when it could not yet', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    h.failing.resume = 99;
    h.failing.disable = 99;
    h.loadScript({ scriptId: '90', url: 'http://localhost:5173/src/late2.ts' });
    await flush();
    expect(h.dbg.isPaused(1)).toBe(true);
    const d = await h.data({ op: 'resume' });
    expect(d.summary).toMatch(/has not confirmed/);
    expect(d.details).toEqual(['Still stopped: a script about to run.']);
    h.failing.resume = 0;
    const ok = await h.data({ op: 'resume' });
    expect(ok.summary).toBe('Resumed the page.');
    expect(h.dbg.isPaused(1)).toBe(false);
  });

  it('a remove that Chromium has not confirmed is reported as pending', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 7, keep: true });
    h.failing.remove = 2;
    const d = await h.data({ op: 'remove_breakpoint', id: 'b1' });
    expect(d.details?.join(' ')).toMatch(
      /Not confirmed by Chromium yet .*1 breakpoint\(s\) removed/,
    );
  });
});

describe('turn end on a running page', () => {
  it('turns exception pausing off even when a kept breakpoint keeps the debugger on', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5, keep: true });
    await h.data({ op: 'pause_on_exceptions', state: 'all' });
    await h.dbg.turnEnded();
    await flush();
    expect(h.sent.filter(([m]) => m === 'Debugger.setPauseOnExceptions').pop()?.[1]).toEqual({
      state: 'none',
    });
    expect(h.methods()).not.toContain('Debugger.disable');
    expect(h.dbg.tabStatus(1).badge).toBe('1 breakpoint');
  });
});

describe('pauses between turns', () => {
  it("never keeps a pause in another site's frame readable when it cannot be released", async () => {
    const h = harness();
    await h.data({ op: 'pause_on_exceptions', state: 'all', keep: true });
    h.emit('Runtime.executionContextCreated', {
      context: {
        id: 11,
        origin: 'https://ads.example.net',
        auxData: { frameId: 'AD', isDefault: true },
      },
    });
    h.emit('Debugger.scriptParsed', {
      scriptId: '95',
      url: 'https://ads.example.net/ad.js',
      sourceMapURL: '',
      hash: 'ad3',
      startLine: 0,
      startColumn: 0,
      executionContextAuxData: { frameId: 'AD', isDefault: true },
    });
    await h.dbg.turnEnded();
    h.failing.resume = 99;
    h.failing.disable = 99;
    h.emit('Debugger.paused', {
      reason: 'exception',
      callFrames: [
        {
          callFrameId: 'adframe',
          functionName: 'ad',
          location: { scriptId: '95', lineNumber: 0, columnNumber: 0 },
          scopeChain: [{ type: 'local', object: { objectId: 'adlocal' } }],
        },
      ],
    });
    h.props.adlocal = [{ name: 'secret', value: { type: 'string', value: 'ad data' } }];
    for (let i = 0; i < 4; i++) await h.advance(1000);
    // The page is stuck, and shown so, but nothing of the frame is readable.
    expect(h.dbg.isPaused(1)).toBe(true);
    const scope = await h.run({ op: 'scope' });
    expect(scope.ok).toBe(false);
    expect(JSON.stringify(scope)).not.toContain('ad data');
    const evaluate = await h.run({ op: 'evaluate_on_frame', expression: 'secret' });
    expect(evaluate.ok).toBe(false);
    expect(h.sent.filter(([m]) => m === 'Debugger.evaluateOnCallFrame')).toEqual([]);
  });

  it("owns a kept breakpoint's pause in the next turn before any debugger op", async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5, keep: true });
    await h.dbg.turnEnded();
    // The next interaction starts (the server's agent active message), and
    // the agent's click hits the breakpoint before it runs any debugger op.
    h.dbg.turnStarted();
    h.pauseAt(4, { hitBreakpoints: ['bp1'] });
    await flush();
    expect(h.dbg.isPaused(1)).toBe(true);
    const d = await h.data({ op: 'wait_for_pause' });
    expect(d.paused).toMatchObject({ hitBreakpoints: ['b1'] });
  });
});

describe('a release belongs to its own pause', () => {
  it('an old script pause finishing after Reset never resumes the newer pause', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    // A new script loads; placing the breakpoint in it is slow.
    let release!: () => void;
    h.holdPlacement(new Promise<void>((r) => (release = r)));
    h.loadScript({ scriptId: '71', url: APP_URL, sourceMapURL: APP_MAP });
    await flush();
    h.holdPlacement(null);
    // The person resets: the script pause is resumed and everything cleared.
    await h.dbg.resetByHuman(1);
    await flush();
    // A new breakpoint is set and the page pauses again (a debugger
    // statement here, so the pause hits no breakpoint id).
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 7 });
    h.pauseAt(6, { hitBreakpoints: [] });
    await flush();
    expect(h.dbg.isPaused(1)).toBe(true);
    const resumesBefore = h.methods().filter((m) => m === 'Debugger.resume').length;
    // The old placement completes now.
    release();
    await flush();
    await h.advance(5000);
    expect(h.methods().filter((m) => m === 'Debugger.resume').length).toBe(resumesBefore);
    expect(h.dbg.isPaused(1)).toBe(true);
    const d = await h.data({ op: 'wait_for_pause' });
    expect(d.paused).not.toBeNull();
  });
});

describe('an op keeps the generation it was queued in', () => {
  for (const [name, end] of [
    ['Reset', (h: ReturnType<typeof harness>) => h.dbg.resetByHuman(1)],
    ['the end of the turn', (h: ReturnType<typeof harness>) => h.dbg.turnEnded()],
  ] as const) {
    it(`sets nothing when ${name} lands during its frame-tree lookup`, async () => {
      const h = harness();
      // The tab is known to the debugger (an earlier op), so Reset reaches it.
      await h.data({ op: 'breakpoints' });
      let release!: () => void;
      h.holdFrameTree(new Promise<void>((r) => (release = r)));
      const pending = h.run({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
      await flush();
      const ending = end(h);
      h.holdFrameTree(null);
      release();
      const r = await pending;
      await ending;
      expect(r.ok === false && r.code).toBe('busy');
      expect(h.methods()).not.toContain('Debugger.enable');
      expect(h.sets()).toEqual([]);
      expect(h.dbg.tabStatus(1).badge).toBeNull();
    });
  }
});

describe('cleanup and the next turn', () => {
  it("a new turn started during the previous turn's slow cleanup keeps what it sets up", async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    let release!: () => void;
    h.holdRemoval(new Promise<void>((r) => (release = r)));
    // The turn ends; removing its breakpoint is slow.
    const ending = h.dbg.turnEnded();
    await flush();
    // The next turn starts and sets up exception pausing meanwhile.
    h.dbg.turnStarted();
    const setUp = h.run({ op: 'pause_on_exceptions', state: 'all' });
    await flush();
    h.holdRemoval(null);
    release();
    await ending;
    const r = await setUp;
    expect(r.ok).toBe(true);
    await flush();
    // The old cleanup ran first and did not clear the new turn's state.
    const d = await h.data({ op: 'debugger' });
    expect(d.settings).toMatchObject({ enabled: true, pauseOnExceptions: 'all' });
    expect(d.breakpoints).toEqual([]);
    expect(h.sent.filter(([m]) => m === 'Debugger.setPauseOnExceptions').pop()?.[1]).toEqual({
      state: 'all',
    });
  });
});

describe('commands Chromium answers after the timeout', () => {
  it('an enable that lands late, then a pause: the pause is still released and the debugger turned off', async () => {
    const h = harness();
    let release!: () => void;
    h.holdEnable(new Promise<void>((r) => (release = r)));
    const pending = h.run({ op: 'pause_on_exceptions', state: 'all' });
    await flush();
    await h.advance(27_000);
    const r = await pending;
    expect(r.ok === false && r.code).toBe('timeout');
    // The enable lands after all, and the page pauses.
    h.holdEnable(null);
    release();
    await flush();
    h.emit('Debugger.paused', {
      reason: 'other',
      callFrames: [
        {
          callFrameId: 'late',
          location: { scriptId: '10', lineNumber: 1, columnNumber: 0 },
          scopeChain: [],
        },
      ],
    });
    await flush();
    // The pause is not hidden: it is released, and the domain is turned off.
    expect(h.methods()).toContain('Debugger.resume');
    expect(h.methods()).toContain('Debugger.disable');
    expect(h.dbg.isPaused(1)).toBe(false);
  });

  it('a logpoint placement that lands after its timeout is taken out', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    let release!: () => void;
    h.holdPlacement(new Promise<void>((r) => (release = r)));
    const pending = h.run({ op: 'set_breakpoint', file: 'src/app.ts', line: 7, log: 'n={n}' });
    await flush();
    await h.advance(27_000);
    expect((await pending).ok).toBe(false);
    h.holdPlacement(null);
    release();
    await flush();
    // Its id was never recorded; the late answer names it, and it is removed.
    const lateId = `bp2`;
    expect(
      h.sent.filter(([m, p]) => m === 'Debugger.removeBreakpoint' && p.breakpointId === lateId),
    ).toHaveLength(1);
  });
});

describe('only approved pausing turns the debugger on', () => {
  it("wait_for_pause, a read that needs no approval, never turns it on, so a page debugger statement is not the agent's", async () => {
    const h = harness();
    // The server runs wait_for_pause without approval on any site it may read.
    const { devtoolsDebuggerActionKind } = await import('../shared/utils/devtoolsDebugger.js');
    const action = parseDevtoolsAction({ op: 'wait_for_pause', timeoutMs: 2000 });
    if (!action.ok) throw new Error(action.detail);
    expect(devtoolsDebuggerActionKind(action.action as DevtoolsDebuggerAction)).toBe('read');
    const d = await h.data({ op: 'wait_for_pause', timeoutMs: 2000 });
    expect(d.summary).toMatch(/Nothing is set up to pause the page/);
    expect(h.methods()).not.toContain('Debugger.enable');
    // A pause reaching the debugger anyway (a debugger statement) is not kept readable.
    h.pauseAt(4, { hitBreakpoints: [] });
    await flush();
    expect(h.dbg.isPaused(1)).toBe(false);
    expect((await h.run({ op: 'scope' })).ok).toBe(false);
  });

  it('after an approved breakpoint, wait_for_pause waits on it as before', async () => {
    const h = harness();
    await h.data({ op: 'set_breakpoint', file: 'src/app.ts', line: 5 });
    const waiting = h.data({ op: 'wait_for_pause', timeoutMs: 5000 });
    await flush();
    h.pauseAt(4);
    const d = await waiting;
    expect(d.paused).not.toBeNull();
  });
});

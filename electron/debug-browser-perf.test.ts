import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  createDebugBrowserPerf,
  describeNode,
  nodePerfFiles,
  type PerfCapture,
  type PerfFiles,
  type PerfRequest,
} from './debug-browser-perf.js';
import type { CaptureAttachState, NetworkRecord } from '../shared/utils/devtoolsCapture.js';
import { createHeapSnapshotSummarizer } from '../shared/utils/devtoolsPerf.js';
import type { DevtoolsRunConditions } from '../shared/utils/devtoolsTool.js';

type Watcher = (method: string, params: any, sessionId?: string) => void;
type Handler = (params: any, sessionId?: string) => unknown;

const NAV = 5_000_000;
const TRACE_TEXT = JSON.stringify({
  traceEvents: [
    { ph: 'M', name: 'thread_name', pid: 2, tid: 1, ts: 0, args: { name: 'CrRendererMain' } },
    {
      ph: 'R',
      name: 'navigationStart',
      pid: 2,
      tid: 1,
      ts: NAV,
      args: {
        frame: 'F',
        data: { documentLoaderURL: 'http://localhost:3000/', isLoadingMainFrame: true },
      },
    },
    {
      ph: 'I',
      name: 'firstContentfulPaint',
      pid: 2,
      tid: 1,
      ts: NAV + 200_000,
      args: { frame: 'F' },
    },
    {
      ph: 'I',
      name: 'largestContentfulPaint::Candidate',
      pid: 2,
      tid: 1,
      ts: NAV + 400_000,
      args: { frame: 'F', data: { nodeId: 31, type: 'text', size: 10 } },
    },
    { ph: 'X', name: 'RunTask', pid: 2, tid: 1, ts: NAV + 250_000, dur: 90_000 },
  ],
});

/** A disk that can be stalled: writes then stay pending until `flush`. */
function memFiles() {
  const store = new Map<string, string>();
  const aborted: string[] = [];
  let n = 0;
  const disk = { stalled: false, pending: 0, maxPending: 0 };
  const waiters: Array<() => void> = [];
  const flush = () => {
    disk.pending = 0;
    for (const w of waiters.splice(0)) w();
  };
  const files: PerfFiles = {
    create(kind) {
      const path = `/caps/${kind}-${++n}`;
      let buf = '';
      return {
        write: (c) => {
          buf += c;
          if (disk.stalled) {
            disk.pending += c.length;
            disk.maxPending = Math.max(disk.maxPending, disk.pending);
          }
        },
        bytes: () => buf.length,
        pending: () => disk.pending,
        drained: () =>
          disk.pending === 0 ? Promise.resolve() : new Promise<void>((r) => waiters.push(r)),
        close: async () => {
          store.set(path, buf);
          return {
            path,
            bytes: buf.length,
            filename: path.slice(6),
            contentType: 'application/json',
          };
        },
        abort: async () => {
          aborted.push(path);
        },
      };
    },
    read: async (p, on) => {
      const t = store.get(p) ?? '';
      for (let i = 0; i < t.length; i += 500) on(t.slice(i, i + 500));
    },
    remove: async (p) => {
      store.delete(p);
    },
  };
  return { files, store, aborted, disk, flush };
}

function net(id: number, ts: number, total: number, size: number): NetworkRecord {
  return {
    id,
    ts,
    pageUrl: 'http://localhost:3000/',
    kind: 'network',
    requestId: `r${id}`,
    method: 'GET',
    url: `http://localhost:3000/a/${id}`,
    resourceType: 'Script',
    state: 'finished',
    status: 200,
    statusText: 'OK',
    protocol: 'h2',
    mimeType: 'text/javascript',
    requestHeaders: {},
    responseHeaders: {},
    initiator: null,
    timing: {
      queued: null,
      dns: null,
      connect: null,
      ssl: null,
      send: null,
      wait: null,
      receive: null,
      total,
    },
    fromCache: false,
    fromServiceWorker: false,
    encodedSize: size,
    hasPostData: false,
    failure: null,
    redirects: [],
    documentUrl: 'http://localhost:3000/',
    target: { sessionId: null, type: 'page', url: '' },
  } as NetworkRecord;
}

/** A recorder client that answers like Chromium for the commands these ops send. */
function fakeCapture(over: Record<string, Handler> = {}) {
  const watchers = new Set<Watcher>();
  const stateListeners = new Set<(e: { tabId: number; attach: CaptureAttachState }) => void>();
  const sent: string[] = [];
  let attach: CaptureAttachState = { state: 'recording', since: 1 };
  const children: Array<{ sessionId: string | null; type: string; url: string }> = [];
  const detachWaiters = new Set<(err: Error) => void>();
  const netRecords = [net(1, 50, 900, 10), net(2, 2_000, 300, 9_000), net(3, 2_000, 1_200, 5)];
  const sentOn: string[] = [];
  const emit = (method: string, params: unknown = {}) => {
    for (const w of [...watchers]) w(method, params, undefined);
  };
  const subscribers = new Set<(e: { tabId: number; buffer: string; record: any }) => void>();
  let pageEnabled = 0;
  /**
   * A main-frame navigation as Chromium and Electron report it: the
   * recorder logs it from webContents events always, while the protocol's
   * Page.frameNavigated arrives only while Page is enabled.
   */
  const navigate = (url: string, sameDocument = false) => {
    if (pageEnabled > 0 && !sameDocument) emit('Page.frameNavigated', { frame: { id: 'F', url } });
    for (const l of [...subscribers]) {
      l({ tabId: 1, buffer: 'navigations', record: { kind: 'navigation', url, sameDocument } });
    }
  };
  const later = (fn: () => void) => void Promise.resolve().then(fn);
  let readAt = 0;
  const handlers: Record<string, Handler> = {
    'Tracing.end': () => {
      // Each end hands out a new stream, read from its start.
      readAt = 0;
      later(() => emit('Tracing.tracingComplete', { stream: 'S1', dataLossOccurred: false }));
      return {};
    },
    'IO.read': () => {
      const data = TRACE_TEXT.slice(readAt, readAt + 300);
      readAt += 300;
      return { data, eof: readAt >= TRACE_TEXT.length };
    },
    'Page.reload': () => {
      later(() => emit('Page.loadEventFired'));
      return {};
    },
    'DOM.describeNode': () => ({ node: { localName: 'h1', attributes: ['id', 'title'] } }),
    'Page.getFrameTree': () => ({ frameTree: { frame: { id: 'F' } } }),
    ...over,
  };
  const capture: PerfCapture = {
    command: vi.fn(async (_tab: number, method: string, params?: object, sessionId?: string) => {
      sent.push(method);
      if (!sessionId && method === 'Page.enable') pageEnabled = 1;
      if (!sessionId && method === 'Page.disable') pageEnabled = 0;
      if (sessionId) sentOn.push(`${method}@${sessionId}`);
      if (attach.state !== 'recording') {
        throw new Error(`The tab's DevTools connection is ${attach.state}.`);
      }
      const h = handlers[method];
      const out = h ? h(params, sessionId) : {};
      // Like Electron: a pending command rejects when the client detaches.
      if (out instanceof Promise) {
        return new Promise((resolve, reject) => {
          detachWaiters.add(reject);
          out.then(resolve, reject).finally(() => detachWaiters.delete(reject));
        });
      }
      return out;
    }) as never,
    watchProtocol: ((_tab: number, w: Watcher) => {
      watchers.add(w);
      return () => watchers.delete(w);
    }) as never,
    onState: ((l: (e: { tabId: number; attach: CaptureAttachState }) => void) => {
      stateListeners.add(l);
      return () => stateListeners.delete(l);
    }) as never,
    attachState: (() => attach) as never,
    childTargets: (() => children) as never,
    subscribe: ((l: (e: { tabId: number; buffer: string; record: any }) => void) => {
      subscribers.add(l);
      return () => subscribers.delete(l);
    }) as never,
    query: (() => ({
      records: netRecords,
      dropped: 0,
      lastId: 3,
      cut: false,
      attach,
    })) as never,
  };
  const setState = (state: CaptureAttachState) => {
    attach = state;
    if (state.state !== 'recording') {
      for (const reject of [...detachWaiters]) {
        reject(new Error(`The tab's DevTools connection is ${state.state}.`));
      }
    }
    for (const l of [...stateListeners]) l({ tabId: 1, attach: state });
  };
  return {
    capture,
    sent,
    emit,
    navigate,
    subscribers,
    setState,
    watchers,
    children,
    sentOn,
    netRecords,
  };
}

/** Timers that fire on demand, except zero-length waits. */
function manualTimers() {
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let id = 0;
  return {
    setTimer: (fn: () => void, ms: number) => {
      if (ms === 0) return setTimeout(fn, 0);
      timers.set(++id, { fn, ms });
      return id;
    },
    clearTimer: (h: unknown) => {
      if (typeof h === 'number') timers.delete(h);
      else clearTimeout(h as ReturnType<typeof setTimeout>);
    },
    fire(ms: number) {
      for (const [k, t] of [...timers]) {
        if (t.ms === ms) {
          timers.delete(k);
          t.fn();
        }
      }
    },
    pending: () => [...timers.values()].map((t) => t.ms),
  };
}

function setup(
  over: Record<string, Handler> = {},
  limits: Parameters<typeof createDebugBrowserPerf>[0]['limits'] = {},
) {
  const fc = fakeCapture(over);
  const mem = memFiles();
  const clock = manualTimers();
  const clockNow = { value: 2_000 };
  const perf = createDebugBrowserPerf({
    files: mem.files,
    now: () => clockNow.value,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    limits,
  });
  const queue = vi.fn(<T>(fn: () => Promise<T>) => fn());
  const req = (action: Record<string, unknown>, owner = 'local|s1', tabId = 1): PerfRequest => ({
    owner,
    action: action as never,
    tabId,
    tabUrl: 'http://localhost:3000/',
    capture: fc.capture,
    queue: queue as PerfRequest['queue'],
  });
  const run = (r: PerfRequest) => perf.run(r).then((o) => o.data);
  return { ...fc, ...mem, clock, clockNow, perf, req, queue, run };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('trace', () => {
  it('records around a reload, streams the trace to a file and summarizes it', async () => {
    const t = setup();
    const data = await t.run(t.req({ op: 'trace', mode: 'reload', settleMs: 0 }));
    expect(data).toMatchObject({ op: 'trace', state: 'done', mode: 'reload', dataLoss: false });
    if (data.op !== 'trace' || data.state !== 'done') throw new Error('shape');
    expect(data.summary.timings.fcp).toBe(200);
    expect(data.summary.lcp).toMatchObject({ ms: 400, nodeId: 31, element: 'h1#title' });
    expect(data.summary.longTasks.count).toBe(1);
    expect(t.store.get(data.file!.path)).toBe(TRACE_TEXT);
    // Requests of the recorded window only (the first one predates it), slowest first.
    expect(data.requests.slowest.map((r) => r.id)).toEqual([3, 2]);
    expect(data.requests.largest.map((r) => r.id)).toEqual([2, 3]);
    expect(t.sent).toEqual(
      expect.arrayContaining([
        'Page.enable',
        'Tracing.start',
        'Page.reload',
        'Tracing.end',
        'IO.read',
        'IO.close',
        'Page.disable',
      ]),
    );
    const start = (t.capture.command as any).mock.calls.find(
      (c: any[]) => c[1] === 'Tracing.start',
    )[2];
    expect(start).toMatchObject({ transferMode: 'ReturnAsStream', streamFormat: 'json' });
    expect(t.perf.state().trace).toBeNull();
    expect(t.perf.holds(t.capture, 1, 'Page')).toBe(false);
  });

  it('runs one trace at a time across sessions and tabs', async () => {
    const t = setup();
    await expect(t.run(t.req({ op: 'trace', mode: 'start' }))).resolves.toEqual({
      op: 'trace',
      state: 'started',
      stopsInMs: 15_000,
    });
    await expect(t.run(t.req({ op: 'trace', mode: 'reload' }, 'hub|s2', 2))).rejects.toMatchObject({
      code: 'busy',
      message: expect.stringMatching(/Another session's trace/),
    });
    await expect(t.run(t.req({ op: 'trace', mode: 'start' }))).rejects.toMatchObject({
      code: 'busy',
      message: expect.stringMatching(/already running in tab 1/),
    });
    const done = await t.run(t.req({ op: 'trace', mode: 'stop' }));
    expect(done).toMatchObject({ op: 'trace', state: 'done', mode: 'start' });
    expect(t.perf.state().trace).toBeNull();
  });

  it('answers busy when Chromium is already tracing, and frees the slot', async () => {
    const t = setup({
      'Tracing.start': () => {
        throw new Error('Tracing has already been started (possibly in another tab).');
      },
    });
    await expect(t.run(t.req({ op: 'trace' }))).rejects.toMatchObject({ code: 'busy' });
    expect(t.perf.state().trace).toBeNull();
    expect(t.perf.holds(t.capture, 1, 'Page')).toBe(false);
  });

  it('stops by itself after its duration and keeps the result for stop', async () => {
    const t = setup();
    await t.run(t.req({ op: 'trace', mode: 'start', durationMs: 5000 }));
    t.clock.fire(5000);
    await vi.waitFor(() => expect(t.perf.state().kept).toEqual(['local|s1|trace']));
    expect(t.perf.state().trace).toBeNull();
    const data = await t.run(t.req({ op: 'trace', mode: 'stop' }));
    expect(data).toMatchObject({ state: 'done', autoStopped: true });
    expect(t.perf.state().kept).toEqual([]);
  });

  it('a kept result expires and its file is removed', async () => {
    const t = setup();
    await t.run(t.req({ op: 'trace', mode: 'start', durationMs: 5000 }));
    t.clock.fire(5000);
    await vi.waitFor(() => expect(t.perf.state().kept).toHaveLength(1));
    expect(t.store.size).toBe(1);
    t.clock.fire(10 * 60_000);
    expect(t.perf.state().kept).toEqual([]);
    await flush();
    expect(t.store.size).toBe(0);
  });

  it('cleans up when the tab detaches: nothing is sent on the dead client', async () => {
    const t = setup();
    await t.run(t.req({ op: 'trace', mode: 'start' }));
    t.setState({ state: 'detached', since: 3, reason: 'devtools' } as CaptureAttachState);
    expect(t.perf.state().trace).toBeNull();
    expect(t.clock.pending()).toEqual([]);
    expect(t.sent).not.toContain('Tracing.end');
    await expect(t.run(t.req({ op: 'trace', mode: 'stop' }))).rejects.toMatchObject({
      code: 'bad_request',
    });
  });

  it('fails a reload trace whose tab closes while waiting for the load', async () => {
    const t = setup({ 'Page.reload': () => ({}) });
    const p = t.run(t.req({ op: 'trace', mode: 'reload' }));
    await vi.waitFor(() => expect(t.sent).toContain('Page.reload'));
    t.setState({ state: 'closed', since: 4 } as CaptureAttachState);
    await expect(p).rejects.toMatchObject({ code: 'not_attached' });
    expect(t.perf.state().trace).toBeNull();
    expect(t.perf.holds(t.capture, 1, 'Page')).toBe(false);
  });

  it('ends a running trace and closes its stream when the owner’s turn ends', async () => {
    const t = setup();
    await t.run(t.req({ op: 'trace', mode: 'start' }));
    await t.perf.endTurn('someone-else');
    expect(t.perf.state().trace).not.toBeNull();
    await t.perf.endTurn('local|s1');
    expect(t.perf.state().trace).toBeNull();
    expect(t.sent).toEqual(expect.arrayContaining(['Tracing.end', 'IO.close']));
    expect(t.sent).not.toContain('IO.read');
    expect(t.clock.pending()).not.toContain(15_000);
  });

  it('cancel discards a result that was stopping by itself', async () => {
    const t = setup();
    await t.run(t.req({ op: 'trace', mode: 'start', durationMs: 5000 }));
    t.clock.fire(5000);
    await expect(t.run(t.req({ op: 'trace', mode: 'cancel' }))).resolves.toEqual({
      op: 'trace',
      state: 'cancelled',
      stopped: true,
    });
    await flush();
    await flush();
    expect(t.perf.state().kept).toEqual([]);
    await vi.waitFor(() => expect(t.store.size).toBe(0));
  });

  it('a page navigation error fails the run and stops tracing', async () => {
    const t = setup({ 'Page.navigate': () => ({ errorText: 'net::ERR_NAME_NOT_RESOLVED' }) });
    await expect(
      t.run(t.req({ op: 'trace', mode: 'navigate', url: 'http://nope.localhost/' })),
    ).rejects.toMatchObject({ code: 'failed', message: expect.stringMatching(/ERR_NAME/) });
    expect(t.sent).toContain('Tracing.end');
    expect(t.perf.state().trace).toBeNull();
  });
});

describe('coverage', () => {
  it('collects JS and CSS coverage of the reloaded document only, and releases its domains', async () => {
    // The document before the reload has its own copy of a.css (c0) and app.js (s-old).
    const script = (scriptId: string) => ({
      scriptId,
      url: 'http://localhost:3000/app.js',
      functions: [
        { ranges: [{ startOffset: 0, endOffset: 1000, count: 1 }] },
        { ranges: [{ startOffset: 0, endOffset: 600, count: scriptId === 's-old' ? 1 : 0 }] },
      ],
    });
    let reloaded = false;
    const t = setup({
      'CSS.enable': () => {
        t.emit('CSS.styleSheetAdded', {
          header: { styleSheetId: 'c0', sourceURL: 'http://localhost:3000/a.css', length: 400 },
        });
        return {};
      },
      'Profiler.takePreciseCoverage': () => ({
        result: reloaded ? [script('s-old'), script('s-new')] : [script('s-old')],
      }),
      'CSS.stopRuleUsageTracking': () => ({
        ruleUsage: [
          { styleSheetId: 'c0', startOffset: 0, endOffset: 400, used: false },
          { styleSheetId: 'c1', startOffset: 0, endOffset: 100, used: true },
        ],
      }),
      'Page.reload': () => {
        reloaded = true;
        t.emit('CSS.styleSheetAdded', {
          header: { styleSheetId: 'c1', sourceURL: 'http://localhost:3000/a.css', length: 400 },
        });
        return {};
      },
    });
    const p = t.run(t.req({ op: 'coverage', mode: 'reload', settleMs: 0 }));
    await vi.waitFor(() => expect(t.sent).toContain('Page.reload'));
    expect(t.perf.holds(t.capture, 1, 'CSS')).toBe(true);
    expect(t.perf.holds(t.capture, 1, 'Profiler')).toBe(true);
    t.emit('Page.loadEventFired');
    const data = await p;
    expect(data).toMatchObject({
      op: 'coverage',
      state: 'done',
      summary: {
        js: { totalBytes: 1000, unusedBytes: 600, files: 1 },
        css: { totalBytes: 400, unusedBytes: 300, files: 1 },
      },
    });
    expect(t.perf.holds(t.capture, 1, 'CSS')).toBe(false);
    expect(t.sent).toEqual(
      expect.arrayContaining([
        'Profiler.startPreciseCoverage',
        'CSS.startRuleUsageTracking',
        'Profiler.stopPreciseCoverage',
        'CSS.disable',
        'DOM.disable',
        'Profiler.disable',
      ]),
    );
    // Domain steps run through the tab's read queue.
    expect(t.queue).toHaveBeenCalled();
  });

  it('keeps the measured coverage of a stylesheet the page removed during the window', async () => {
    const t = setup({
      'Profiler.takePreciseCoverage': () => ({ result: [] }),
      // Usage recorded before the removal is collected when it happens...
      'CSS.takeCoverageDelta': () => ({
        coverage: [{ styleSheetId: 'c9', startOffset: 0, endOffset: 20, used: true }],
      }),
      // ...and the final report no longer mentions the removed sheet.
      'CSS.stopRuleUsageTracking': () => ({ ruleUsage: [] }),
    });
    await t.run(t.req({ op: 'coverage', mode: 'start' }));
    t.emit('CSS.styleSheetAdded', {
      header: { styleSheetId: 'c9', sourceURL: 'http://localhost:3000/x.css', length: 50 },
    });
    t.emit('CSS.styleSheetRemoved', { styleSheetId: 'c9' });
    await vi.waitFor(() => expect(t.sent).toContain('CSS.takeCoverageDelta'));
    const data = await t.run(t.req({ op: 'coverage', mode: 'stop' }));
    expect(data).toMatchObject({
      summary: { css: { files: 1, totalBytes: 50, unusedBytes: 30 } },
    });
  });

  it('a domain another holder still needs is not disabled', async () => {
    const t = setup({
      'Profiler.takePreciseCoverage': () => ({ result: [] }),
      'CSS.stopRuleUsageTracking': () => ({ ruleUsage: [] }),
    });
    await t.run(t.req({ op: 'coverage', mode: 'start' }));
    // The trace names its LCP node with DOM enabled, then lets go of it.
    await t.run(t.req({ op: 'trace', mode: 'reload', settleMs: 0 }));
    expect(t.sent).toContain('DOM.describeNode');
    expect(t.sent).not.toContain('DOM.disable');
    expect(t.perf.holds(t.capture, 1, 'DOM')).toBe(true);
    await t.run(t.req({ op: 'coverage', mode: 'stop' }));
    expect(t.sent.filter((m) => m === 'DOM.disable')).toHaveLength(1);
    expect(t.perf.holds(t.capture, 1, 'DOM')).toBe(false);
  });
});

describe('heap', () => {
  const SNAPSHOT = JSON.stringify({
    snapshot: {
      meta: {
        node_fields: [
          'type',
          'name',
          'id',
          'self_size',
          'edge_count',
          'trace_node_id',
          'detachedness',
        ],
        node_types: [
          [
            'hidden',
            'array',
            'string',
            'object',
            'code',
            'closure',
            'regexp',
            'number',
            'native',
            'synthetic',
          ],
        ],
        edge_fields: ['type', 'name_or_index', 'to_node'],
        edge_types: [['context', 'element', 'property', 'internal', 'hidden', 'shortcut', 'weak']],
      },
      node_count: 3,
      edge_count: 2,
    },
    nodes: [9, 0, 1, 0, 1, 0, 0, 3, 1, 3, 100, 1, 0, 0, 8, 2, 5, 40, 0, 0, 2],
    edges: [5, 1, 7, 2, 3, 14],
    strings: ['', 'Window', 'HTMLDivElement', 'leak'],
  });

  function heapSetup(over: Record<string, Handler> = {}) {
    const t = setup({
      'HeapProfiler.takeHeapSnapshot': () => {
        for (let i = 0; i < SNAPSHOT.length; i += 50) {
          t.emit('HeapProfiler.addHeapSnapshotChunk', { chunk: SNAPSHOT.slice(i, i + 50) });
        }
        return {};
      },
      ...over,
    });
    return t;
  }

  it('takes a snapshot after garbage collection, saves it and summarizes it', async () => {
    const t = heapSetup();
    const data = await t.run(t.req({ op: 'heap', gc: true }));
    if (data.op !== 'heap') throw new Error('shape');
    expect(t.store.get(data.file!.path)).toBe(SNAPSHOT);
    expect(data.summary).toMatchObject({ totalBytes: 140, nodes: 3, retained: 'exact' });
    expect(data.summary.detached).toMatchObject({
      count: 1,
      samples: [{ type: 'HTMLDivElement', path: 'Window.leak → HTMLDivElement' }],
    });
    expect(t.sent).toEqual([
      'Page.enable',
      'HeapProfiler.enable',
      'HeapProfiler.collectGarbage',
      'HeapProfiler.takeHeapSnapshot',
      'Page.disable',
    ]);
    expect(t.perf.state().heap).toBeNull();
    // HeapProfiler stays on while the snapshot is kept for a comparison.
    expect(t.perf.holds(t.capture, 1, 'HeapProfiler')).toBe(true);
    await t.perf.endTurn('local|s1');
    await flush();
    expect(t.sent.at(-1)).toBe('HeapProfiler.disable');
    expect(t.perf.holds(t.capture, 1, 'HeapProfiler')).toBe(false);
  });

  it('skips garbage collection when asked, and runs one snapshot at a time', async () => {
    let release: () => void = () => {};
    const t = heapSetup({
      'HeapProfiler.takeHeapSnapshot': () =>
        new Promise((r) => {
          release = () => {
            t.emit('HeapProfiler.addHeapSnapshotChunk', { chunk: SNAPSHOT });
            r({});
          };
        }),
    });
    const first = t.run(t.req({ op: 'heap', gc: false }));
    await vi.waitFor(() => expect(t.sent).toContain('HeapProfiler.takeHeapSnapshot'));
    await expect(t.run(t.req({ op: 'heap', gc: true }, 'hub|s2'))).rejects.toMatchObject({
      code: 'busy',
    });
    release();
    await expect(first).resolves.toMatchObject({ op: 'heap', gc: false });
    expect(t.sent).not.toContain('HeapProfiler.collectGarbage');
  });

  it('drops the snapshot when the tab detaches mid-way', async () => {
    const t = heapSetup({ 'HeapProfiler.takeHeapSnapshot': () => new Promise(() => {}) });
    const p = t.run(t.req({ op: 'heap', gc: false }));
    await vi.waitFor(() => expect(t.sent).toContain('HeapProfiler.takeHeapSnapshot'));
    t.setState({ state: 'paused', since: 9 } as CaptureAttachState);
    await expect(p).rejects.toMatchObject({ code: 'not_attached' });
    expect(t.aborted).toHaveLength(1);
    expect(t.perf.state().heap).toBeNull();
    expect(t.perf.holds(t.capture, 1, 'HeapProfiler')).toBe(false);
  });

  it('times out a snapshot that runs too long, keeping the slot until it settles', async () => {
    let finish: () => void = () => {};
    const t = heapSetup({
      'HeapProfiler.takeHeapSnapshot': () => new Promise<object>((r) => (finish = () => r({}))),
    });
    const p = t.run(t.req({ op: 'heap', gc: false }));
    await vi.waitFor(() => expect(t.sent).toContain('HeapProfiler.takeHeapSnapshot'));
    t.clock.fire(180_000);
    await expect(p).rejects.toMatchObject({ code: 'timeout' });
    // Chromium is still taking it: no new snapshot, no domains turned off.
    expect(t.perf.state().heap).toBe('local|s1');
    await expect(t.run(t.req({ op: 'heap', gc: false }, 'hub|s2'))).rejects.toMatchObject({
      code: 'busy',
    });
    expect(t.sent).not.toContain('HeapProfiler.disable');
    finish();
    await vi.waitFor(() => expect(t.perf.state().heap).toBeNull());
    expect(t.sent).toEqual(expect.arrayContaining(['HeapProfiler.disable', 'Page.disable']));
  });

  it('a delayed garbage collection that outlives the timeout never starts a snapshot', async () => {
    let gcDone: () => void = () => {};
    const t = heapSetup({
      'HeapProfiler.collectGarbage': () => new Promise<object>((r) => (gcDone = () => r({}))),
    });
    const p = t.run(t.req({ op: 'heap', gc: true }));
    await vi.waitFor(() => expect(t.sent).toContain('HeapProfiler.collectGarbage'));
    t.clock.fire(180_000);
    await expect(p).rejects.toMatchObject({ code: 'timeout' });
    // A retry while the old collection is still running is told to wait.
    await expect(t.run(t.req({ op: 'heap', gc: false }))).rejects.toMatchObject({ code: 'busy' });
    gcDone();
    await vi.waitFor(() => expect(t.perf.state().heap).toBeNull());
    expect(t.sent).not.toContain('HeapProfiler.takeHeapSnapshot');
    const disableAt = t.sent.indexOf('HeapProfiler.disable');
    expect(disableAt).toBeGreaterThan(t.sent.indexOf('HeapProfiler.collectGarbage'));
    // Now a retry runs, and gets its own chunks only.
    await expect(t.run(t.req({ op: 'heap', gc: false }))).resolves.toMatchObject({ op: 'heap' });
  });
});

describe('describeNode', () => {
  it('names an element by tag, id, classes and image source', () => {
    expect(
      describeNode({
        localName: 'img',
        attributes: ['class', 'hero big', 'src', '/a.png', 'id', 'h'],
      }),
    ).toBe('img#h.hero.big src=/a.png');
    expect(describeNode({ nodeName: 'DIV' })).toBe('div');
    expect(describeNode(null)).toBeNull();
  });
});

describe('provenance and identity', () => {
  it('tracks every document origin live, frames included, and binds the result to its tab', async () => {
    const t = setup();
    await t.run(t.req({ op: 'trace', mode: 'start' }, 'local|s1', 1));
    t.emit('Network.requestWillBeSent', {
      type: 'Document',
      request: { url: 'https://evil.example.com/page' },
      documentURL: 'https://evil.example.com/page',
    });
    t.emit('Network.requestWillBeSent', {
      type: 'Script',
      request: { url: 'https://cdn.example.net/x.js' },
      documentURL: 'https://frame.example.org/inner',
    });
    t.emit('Target.attachedToTarget', { targetInfo: { url: 'https://oopif.example.io/' } });
    // A stop issued while another tab is active still answers for the recording tab.
    const out = await t.perf.run(t.req({ op: 'trace', mode: 'stop' }, 'local|s1', 2));
    expect(out.tabId).toBe(1);
    expect(out.capture).toBe(t.capture);
    if (out.data.op !== 'trace' || out.data.state !== 'done') throw new Error('shape');
    expect(out.data.tabId).toBe(1);
    expect(out.data.provenanceComplete).toBe(true);
    expect(out.data.documents).toEqual(
      expect.arrayContaining([
        'http://localhost:3000',
        'https://evil.example.com',
        'https://frame.example.org',
        'https://oopif.example.io',
      ]),
    );
    // A subresource origin is not a document.
    expect(out.data.documents).not.toContain('https://cdn.example.net');
  });

  it('marks provenance incomplete instead of dropping origins past the cap', async () => {
    const t = setup();
    await t.run(t.req({ op: 'coverage', mode: 'start' }));
    for (let i = 0; i < 2001; i++) {
      t.emit('Network.requestWillBeSent', {
        type: 'Document',
        request: { url: `https://site${i}.example.com/` },
      });
    }
    const data = await t.run(t.req({ op: 'coverage', mode: 'stop' }));
    expect(data).toMatchObject({ op: 'coverage', state: 'done', provenanceComplete: false });
  });

  it('a kept result keeps its recording tab', async () => {
    const t = setup();
    await t.run(t.req({ op: 'trace', mode: 'start', durationMs: 5000 }, 'local|s1', 1));
    t.clock.fire(5000);
    await vi.waitFor(() => expect(t.perf.state().kept).toHaveLength(1));
    const out = await t.perf.run(t.req({ op: 'trace', mode: 'stop' }, 'local|s1', 3));
    expect(out.tabId).toBe(1);
  });
});

describe('capture files on disk', () => {
  it('never reuses a path for two captures of one host in the same second', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-files-'));
    try {
      const files = nodePerfFiles(dir, () => Date.parse('2026-12-05T10:00:00Z'));
      const a = files.create('trace', 'localhost:3000');
      const b = files.create('trace', 'localhost:3000');
      a.write('first');
      b.write('second');
      const [fa, fb] = await Promise.all([a.close(), b.close()]);
      expect(fa.path).not.toBe(fb.path);
      expect(fs.readFileSync(fa.path, 'utf8')).toBe('first');
      expect(fs.readFileSync(fb.path, 'utf8')).toBe('second');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('one owner for every run state', () => {
  it('a cancel while Tracing.start is pending still ends the trace once it starts', async () => {
    let startTrace: () => void = () => {};
    const t = setup({
      'Tracing.start': () => new Promise<object>((r) => (startTrace = () => r({}))),
    });
    const started = t.run(t.req({ op: 'trace', mode: 'start' }));
    await vi.waitFor(() => expect(t.sent).toContain('Tracing.start'));
    const ended = t.perf.endTurn('local|s1');
    await flush();
    expect(t.sent).not.toContain('Tracing.end');
    startTrace();
    await ended;
    await expect(started).rejects.toMatchObject({ code: 'not_attached' });
    expect(t.sent).toEqual(expect.arrayContaining(['Tracing.end', 'IO.close']));
    expect(t.perf.state().trace).toBeNull();
    expect(t.clock.pending()).not.toContain(15_000);
  });

  it('a stop during automatic completion takes the result; nothing else keeps or deletes it', async () => {
    let readMore: () => void = () => {};
    let reads = 0;
    const t = setup({
      'IO.read': () => {
        reads++;
        if (reads === 1) {
          return new Promise((r) => (readMore = () => r({ data: TRACE_TEXT, eof: true })));
        }
        return { data: '', eof: true };
      },
    });
    await t.run(t.req({ op: 'trace', mode: 'start', durationMs: 5000 }));
    t.clock.fire(5000);
    await vi.waitFor(() => expect(t.sent).toContain('IO.read'));
    const stopped = t.run(t.req({ op: 'trace', mode: 'stop' }));
    readMore();
    const data = await stopped;
    expect(data).toMatchObject({ op: 'trace', state: 'done', autoStopped: true });
    await flush();
    expect(t.perf.state().kept).toEqual([]);
    await t.perf.endTurn('local|s1');
    await flush();
    if (data.op !== 'trace' || data.state !== 'done') throw new Error('shape');
    expect(t.store.has(data.file!.path)).toBe(true);
  });

  it('a stop while starting waits for the start, then stops what it started', async () => {
    let startTrace: () => void = () => {};
    const t = setup({
      'Tracing.start': () => new Promise<object>((r) => (startTrace = () => r({}))),
    });
    const started = t.run(t.req({ op: 'trace', mode: 'start' }));
    await vi.waitFor(() => expect(t.sent).toContain('Tracing.start'));
    const stopped = t.run(t.req({ op: 'trace', mode: 'stop' }));
    await flush();
    expect(t.sent).not.toContain('Tracing.end');
    startTrace();
    await expect(stopped).resolves.toMatchObject({ op: 'trace', state: 'done' });
    await expect(started).resolves.toMatchObject({ state: 'started', stopsInMs: 0 });
    expect(t.clock.pending()).not.toContain(15_000);
    expect(t.perf.state().kept).toEqual([]);
  });
});

describe('the slot is held until cleanup is done', () => {
  it('a new coverage run cannot start while a cancel is still stopping the old one', async () => {
    let finishStop: () => void = () => {};
    const t = setup({
      'Profiler.stopPreciseCoverage': () => new Promise<object>((r) => (finishStop = () => r({}))),
    });
    await t.run(t.req({ op: 'coverage', mode: 'start' }));
    const cancelled = t.run(t.req({ op: 'coverage', mode: 'cancel' }));
    await vi.waitFor(() => expect(t.sent).toContain('Profiler.stopPreciseCoverage'));
    // Another session tries to start on the same tab mid-cleanup.
    await expect(t.run(t.req({ op: 'coverage', mode: 'start' }, 'hub|s2'))).rejects.toMatchObject({
      code: 'busy',
      message: expect.stringMatching(/still being stopped/),
    });
    expect(t.sent.filter((m) => m === 'Profiler.startPreciseCoverage')).toHaveLength(1);
    finishStop();
    await expect(cancelled).resolves.toMatchObject({ state: 'cancelled', stopped: true });
    expect(t.perf.state().coverage).toBeNull();
    // Now it can start, and nothing stops it afterwards.
    await t.run(t.req({ op: 'coverage', mode: 'start' }, 'hub|s2'));
    expect(t.perf.state().coverage).toEqual({ owner: 'hub|s2', tabId: 1 });
    const stops = t.sent.filter((m) => m === 'Profiler.stopPreciseCoverage').length;
    await flush();
    expect(t.sent.filter((m) => m === 'Profiler.stopPreciseCoverage')).toHaveLength(stops);
    const ending = t.perf.endTurn('hub|s2');
    await vi.waitFor(() =>
      expect(t.sent.filter((m) => m === 'Profiler.stopPreciseCoverage')).toHaveLength(stops + 1),
    );
    finishStop();
    await ending;
  });

  it('the turn end of one session holds the trace slot until Chromium has ended it', async () => {
    let complete: () => void = () => {};
    const t = setup({
      'Tracing.end': () => {
        complete = () => t.emit('Tracing.tracingComplete', { stream: 'S1' });
        return {};
      },
    });
    await t.run(t.req({ op: 'trace', mode: 'start' }));
    const ending = t.perf.endTurn('local|s1');
    await vi.waitFor(() => expect(t.sent).toContain('Tracing.end'));
    expect(t.perf.state().trace).not.toBeNull();
    await expect(t.run(t.req({ op: 'trace', mode: 'start' }, 'hub|s2'))).rejects.toMatchObject({
      code: 'busy',
    });
    complete();
    await ending;
    expect(t.perf.state().trace).toBeNull();
  });
});

describe('result ownership', () => {
  /** Pause reading the capture back (summary building) until `resume`. */
  function pauseRead(t: ReturnType<typeof setup>) {
    let resume: () => void = () => {};
    const read = t.files.read;
    let paused = true;
    t.files.read = async (p, on) => {
      if (paused) {
        paused = false;
        await new Promise<void>((r) => (resume = r));
      }
      return read(p, on);
    };
    return () => resume();
  }

  it('a cancel during summary building revokes a claimed result and deletes its file', async () => {
    const t = setup();
    const resume = pauseRead(t);
    await t.run(t.req({ op: 'trace', mode: 'start' }));
    const stopped = t.run(t.req({ op: 'trace', mode: 'stop' }));
    // The slot is free once the trace is read; the summary is still being built.
    await vi.waitFor(() => expect(t.perf.state().trace).toBeNull());
    expect(t.store.size).toBe(1);
    await expect(t.run(t.req({ op: 'trace', mode: 'cancel' }))).resolves.toEqual({
      op: 'trace',
      state: 'cancelled',
      stopped: true,
    });
    resume();
    await expect(stopped).rejects.toMatchObject({ code: 'not_attached' });
    await flush();
    expect(t.store.size).toBe(0);
    expect(t.perf.state().kept).toEqual([]);
  });

  it('the turn end revokes a result still being built for a stop', async () => {
    const t = setup();
    const resume = pauseRead(t);
    await t.run(t.req({ op: 'trace', mode: 'start' }));
    const stopped = t.run(t.req({ op: 'trace', mode: 'stop' }));
    await vi.waitFor(() => expect(t.perf.state().trace).toBeNull());
    await t.perf.endTurn('local|s1');
    resume();
    await expect(stopped).rejects.toMatchObject({ code: 'not_attached' });
    await flush();
    expect(t.store.size).toBe(0);
  });

  it('two overlapping stops: the first gets the result, the second is refused', async () => {
    const t = setup();
    const resume = pauseRead(t);
    await t.run(t.req({ op: 'trace', mode: 'start' }));
    const first = t.run(t.req({ op: 'trace', mode: 'stop' }));
    await vi.waitFor(() => expect(t.perf.state().trace).toBeNull());
    await expect(t.run(t.req({ op: 'trace', mode: 'stop' }))).rejects.toMatchObject({
      code: 'busy',
      message: expect.stringMatching(/Another stop is already collecting/),
    });
    resume();
    const data = await first;
    if (data.op !== 'trace' || data.state !== 'done') throw new Error('shape');
    expect(t.store.has(data.file!.path)).toBe(true);
    await flush();
    expect(t.perf.state().kept).toEqual([]);
  });

  it('a stop during an automatic stop still claims it once; a second stop is refused', async () => {
    const t = setup();
    const resume = pauseRead(t);
    await t.run(t.req({ op: 'trace', mode: 'start', durationMs: 5000 }));
    t.clock.fire(5000);
    await vi.waitFor(() => expect(t.perf.state().trace).toBeNull());
    const first = t.run(t.req({ op: 'trace', mode: 'stop' }));
    await expect(t.run(t.req({ op: 'trace', mode: 'stop' }))).rejects.toMatchObject({
      code: 'busy',
    });
    resume();
    await expect(first).resolves.toMatchObject({ state: 'done', autoStopped: true });
    await flush();
    expect(t.perf.state().kept).toEqual([]);
  });
});

describe('slots are always released', () => {
  it('a capture file that cannot be created does not keep the heap slot', async () => {
    const t = setup();
    const create = t.files.create;
    t.files.create = () => {
      throw new Error('EACCES: permission denied');
    };
    await expect(t.run(t.req({ op: 'heap', gc: false }))).rejects.toMatchObject({ code: 'failed' });
    expect(t.perf.state().heap).toBeNull();
    t.files.create = create;
    // The next request is not told the app is busy.
    await expect(t.run(t.req({ op: 'heap', gc: false }))).rejects.not.toMatchObject({
      code: 'busy',
    });
    expect(t.perf.state().heap).toBeNull();
  });

  it('a trace whose watchers cannot be set up does not keep the trace slot', async () => {
    const t = setup();
    const onState = t.capture.onState;
    (t.capture as any).onState = () => {
      throw new Error('recorder gone');
    };
    await expect(t.run(t.req({ op: 'trace', mode: 'start' }))).rejects.toThrow(/recorder gone/);
    expect(t.perf.state().trace).toBeNull();
    (t.capture as any).onState = onState;
    await expect(t.run(t.req({ op: 'trace', mode: 'start' }))).resolves.toMatchObject({
      state: 'started',
    });
    await t.perf.endTurn('local|s1');
  });
});

describe('every in-progress stop is tracked on its own', () => {
  function pauseReads(t: ReturnType<typeof setup>) {
    const read = t.files.read;
    const waiting: Array<() => void> = [];
    t.files.read = async (p, on) => {
      await new Promise<void>((r) => waiting.push(r));
      return read(p, on);
    };
    return waiting;
  }

  it('turn end revokes two stops of one owner whose summaries are both pending', async () => {
    const t = setup();
    const waiting = pauseReads(t);
    await t.run(t.req({ op: 'trace', mode: 'start' }));
    const first = t.run(t.req({ op: 'trace', mode: 'stop' }));
    await vi.waitFor(() => expect(waiting).toHaveLength(1));
    // The slot is free while the first summary is built: a second trace runs and stops.
    await t.run(t.req({ op: 'trace', mode: 'start' }));
    const second = t.run(t.req({ op: 'trace', mode: 'stop' }));
    await vi.waitFor(() => expect(waiting).toHaveLength(2));
    expect(t.store.size).toBe(2);
    await t.perf.endTurn('local|s1');
    for (const resume of waiting) resume();
    await expect(first).rejects.toMatchObject({ code: 'not_attached' });
    await expect(second).rejects.toMatchObject({ code: 'not_attached' });
    await flush();
    expect(t.store.size).toBe(0);
  });

  it('cancel reaches every pending stop of that kind, and only that owner', async () => {
    const t = setup();
    const waiting = pauseReads(t);
    await t.run(t.req({ op: 'trace', mode: 'start' }));
    const mine = t.run(t.req({ op: 'trace', mode: 'stop' }));
    await vi.waitFor(() => expect(waiting).toHaveLength(1));
    await t.run(t.req({ op: 'trace', mode: 'start' }, 'hub|s2'));
    const theirs = t.run(t.req({ op: 'trace', mode: 'stop' }, 'hub|s2'));
    await vi.waitFor(() => expect(waiting).toHaveLength(2));
    await expect(t.run(t.req({ op: 'trace', mode: 'cancel' }))).resolves.toMatchObject({
      stopped: true,
    });
    for (const resume of waiting) resume();
    await expect(mine).rejects.toMatchObject({ code: 'not_attached' });
    await expect(theirs).resolves.toMatchObject({ state: 'done' });
  });
});

describe('heap snapshot frame events', () => {
  it('holds Page for the whole snapshot, so frame events are sent while it runs', async () => {
    let pageOn = false;
    const t = setup({
      'Page.enable': () => {
        pageOn = true;
        return {};
      },
      'Page.disable': () => {
        pageOn = false;
        return {};
      },
      'HeapProfiler.takeHeapSnapshot': () => {
        // Chromium sends frame events only to a client that enabled Page.
        if (pageOn) t.emit('Page.frameAttached', { frameId: 'child' });
        t.emit('HeapProfiler.addHeapSnapshotChunk', {
          chunk:
            '{"snapshot":{"meta":{"node_fields":[],"edge_fields":[]}},"nodes":[],"edges":[],"strings":[]}',
        });
        return {};
      },
    });
    const seen: string[] = [];
    t.capture.watchProtocol(1, (m: string) => {
      if (m.startsWith('Page.frame')) seen.push(m);
    });
    await t.run(t.req({ op: 'heap', gc: false }));
    expect(seen).toEqual(['Page.frameAttached']);
    expect(pageOn).toBe(false);
    expect(t.perf.holds(t.capture, 1, 'Page')).toBe(false);
  });
});

describe('opaque documents in provenance', () => {
  function pageGated() {
    let pageOn = false;
    const t = setup({
      'Page.enable': () => {
        pageOn = true;
        return {};
      },
      'Page.disable': () => {
        pageOn = false;
        return {};
      },
    });
    /** A frame event, sent only while Page is enabled, as Chromium does. */
    const navigated = (frame: Record<string, unknown>) => {
      if (pageOn) t.emit('Page.frameNavigated', { frame });
    };
    return { t, navigated };
  }

  it('an action window records a data: document the tab passed through', async () => {
    const { t, navigated } = pageGated();
    await t.run(t.req({ op: 'trace', mode: 'start' }));
    navigated({ id: 'F', url: 'data:text/html,<p>x</p>', securityOrigin: 'null' });
    navigated({ id: 'F', url: 'http://localhost:3000/', securityOrigin: 'http://localhost:3000' });
    const data = await t.run(t.req({ op: 'trace', mode: 'stop' }));
    if (data.op !== 'trace' || data.state !== 'done') throw new Error('shape');
    expect(data.documents).toEqual(
      expect.arrayContaining(['opaque:data', 'http://localhost:3000']),
    );
    expect(data.provenanceComplete).toBe(true);
  });

  it('records a sandboxed frame by its opaque security origin, not its URL', async () => {
    const { t, navigated } = pageGated();
    await t.run(t.req({ op: 'coverage', mode: 'start' }));
    navigated({
      id: 'C',
      parentId: 'F',
      url: 'http://localhost:3000/frame',
      securityOrigin: 'null',
    });
    // A data: document's own requests name it too.
    t.emit('Network.requestWillBeSent', {
      documentURL: 'data:text/html,y',
      request: { url: 'http://localhost:3000/a.js' },
    });
    const data = await t.run(t.req({ op: 'coverage', mode: 'stop' }));
    if (data.op !== 'coverage' || data.state !== 'done') throw new Error('shape');
    expect(data.documents).toEqual(expect.arrayContaining(['opaque:http', 'opaque:data']));
  });

  it('about:blank and about:srcdoc take their creator origin and are not markers', async () => {
    const { t, navigated } = pageGated();
    await t.run(t.req({ op: 'trace', mode: 'start' }));
    navigated({ id: 'B', parentId: 'F', url: 'about:blank' });
    t.emit('Network.requestWillBeSent', {
      documentURL: 'about:srcdoc',
      request: { url: 'http://localhost:3000/b.js' },
    });
    const data = await t.run(t.req({ op: 'trace', mode: 'stop' }));
    if (data.op !== 'trace' || data.state !== 'done') throw new Error('shape');
    expect(data.documents.filter((d) => d.startsWith('opaque:'))).toEqual([]);
  });
});

describe('documents present when recording starts', () => {
  it('records an existing opaque iframe that is removed before stop', async () => {
    const t = setup({
      'Page.getFrameTree': () => ({
        frameTree: {
          frame: {
            id: 'F',
            url: 'http://localhost:3000/',
            securityOrigin: 'http://localhost:3000',
          },
          childFrames: [
            { frame: { id: 'S', parentId: 'F', url: 'about:srcdoc', securityOrigin: 'null' } },
          ],
        },
      }),
    });
    await t.run(t.req({ op: 'trace', mode: 'start' }));
    // The sandboxed frame runs, then is removed: no event during the window names it.
    t.emit('Page.frameDetached', { frameId: 'S' });
    const data = await t.run(t.req({ op: 'trace', mode: 'stop' }));
    if (data.op !== 'trace' || data.state !== 'done') throw new Error('shape');
    expect(data.documents).toEqual(
      expect.arrayContaining(['http://localhost:3000', 'opaque:about']),
    );
    expect(data.provenanceComplete).toBe(true);
  });

  it("reads each out-of-process frame's own tree and holds Page on its session", async () => {
    const t = setup({
      'Page.getFrameTree': (_p: unknown, sessionId?: string) =>
        sessionId === 'S2'
          ? { frameTree: { frame: { id: 'O', url: 'data:text/html,x', securityOrigin: 'null' } } }
          : {
              frameTree: {
                frame: {
                  id: 'F',
                  url: 'http://localhost:3000/',
                  securityOrigin: 'http://localhost:3000',
                },
              },
            },
    });
    t.children.push({ sessionId: 'S2', type: 'iframe', url: 'https://widgets.example.com/' });
    await t.run(t.req({ op: 'coverage', mode: 'start' }));
    expect(t.sentOn).toEqual(expect.arrayContaining(['Page.enable@S2', 'Page.getFrameTree@S2']));
    expect(t.perf.holds(t.capture, 1, 'Page', 'S2')).toBe(true);
    const data = await t.run(t.req({ op: 'coverage', mode: 'stop' }));
    if (data.op !== 'coverage' || data.state !== 'done') throw new Error('shape');
    expect(data.documents).toContain('opaque:data');
    expect(t.sentOn).toContain('Page.disable@S2');
    expect(t.perf.holds(t.capture, 1, 'Page', 'S2')).toBe(false);
  });

  it('fails closed when the starting inventory cannot be read', async () => {
    const t = setup();
    t.children.push({ sessionId: null, type: 'iframe', url: 'https://x.example.com/' });
    await t.run(t.req({ op: 'trace', mode: 'start' }));
    const data = await t.run(t.req({ op: 'trace', mode: 'stop' }));
    expect(data).toMatchObject({ state: 'done', provenanceComplete: false });
  });

  it('holds Page on a frame that attaches during the recording', async () => {
    const t = setup();
    await t.run(t.req({ op: 'trace', mode: 'start' }));
    t.emit('Target.attachedToTarget', {
      sessionId: 'S9',
      targetInfo: { type: 'iframe', url: 'https://later.example.org/' },
    });
    await vi.waitFor(() => expect(t.sentOn).toContain('Page.enable@S9'));
    const data = await t.run(t.req({ op: 'trace', mode: 'stop' }));
    if (data.op !== 'trace' || data.state !== 'done') throw new Error('shape');
    expect(data.documents).toContain('https://later.example.org');
    expect(t.sentOn).toContain('Page.disable@S9');
  });
});

describe('startup is one tracked unit', () => {
  it('a cancel while Page.enable is pending leaves no hold or coverage running', async () => {
    let enablePage: () => void = () => {};
    const t = setup({
      'Page.enable': () => new Promise<object>((r) => (enablePage = () => r({}))),
    });
    const started = t.run(t.req({ op: 'coverage', mode: 'start' }));
    await vi.waitFor(() => expect(t.sent).toContain('Page.enable'));
    const cancelled = t.run(t.req({ op: 'coverage', mode: 'cancel' }));
    await flush();
    enablePage();
    await expect(cancelled).resolves.toMatchObject({ state: 'cancelled', stopped: true });
    await expect(started).rejects.toMatchObject({ code: 'not_attached' });
    expect(t.sent).not.toContain('Profiler.enable');
    expect(t.sent).not.toContain('Profiler.startPreciseCoverage');
    for (const d of ['Page', 'Profiler', 'DOM', 'CSS'])
      expect(t.perf.holds(t.capture, 1, d)).toBe(false);
    expect(t.perf.state().coverage).toBeNull();
    // Page was enabled by the start and is disabled by the cleanup.
    expect(t.sent.lastIndexOf('Page.disable')).toBeGreaterThan(t.sent.indexOf('Page.enable'));
  });

  it('a cancel while a trace startup is queued never starts tracing', async () => {
    let enablePage: () => void = () => {};
    const t = setup({
      'Page.enable': () => new Promise<object>((r) => (enablePage = () => r({}))),
    });
    const started = t.run(t.req({ op: 'trace', mode: 'start' }));
    await vi.waitFor(() => expect(t.sent).toContain('Page.enable'));
    const ended = t.perf.endTurn('local|s1');
    enablePage();
    await ended;
    await expect(started).rejects.toMatchObject({ code: 'not_attached' });
    expect(t.sent).not.toContain('Tracing.start');
    expect(t.perf.state().trace).toBeNull();
  });
});

describe('capture writes are bounded when the disk is slow', () => {
  it('a trace read waits for the disk once the backlog is reached', async () => {
    const t = setup({}, { traceWriteBacklogBytes: 250 });
    t.disk.stalled = true;
    const p = t.run(t.req({ op: 'trace', mode: 'reload', settleMs: 0 }));
    // The fake reads 300 characters at a time: past 250 pending, the next read waits.
    await vi.waitFor(() => expect(t.sent.filter((m) => m === 'IO.read')).toHaveLength(1));
    await flush();
    await flush();
    expect(t.sent.filter((m) => m === 'IO.read')).toHaveLength(1);
    expect(t.disk.maxPending).toBeLessThanOrEqual(250 + 300);
    t.disk.stalled = false;
    t.flush();
    await expect(p).resolves.toMatchObject({ op: 'trace', state: 'done' });
  });

  it('a heap snapshot is dropped, not buffered, when the disk falls behind', async () => {
    const t = setup(
      {
        'HeapProfiler.takeHeapSnapshot': () => {
          for (let i = 0; i < 50; i++)
            t.emit('HeapProfiler.addHeapSnapshotChunk', { chunk: 'x'.repeat(100) });
          return {};
        },
      },
      { heapWriteBacklogBytes: 1000 },
    );
    t.disk.stalled = true;
    await expect(t.run(t.req({ op: 'heap', gc: false }))).rejects.toMatchObject({
      code: 'failed',
      message: expect.stringMatching(/disk could not keep up/),
    });
    expect(t.disk.maxPending).toBeLessThanOrEqual(1000);
    expect(t.aborted).toHaveLength(1);
    expect(t.perf.state().heap).toBeNull();
    expect(t.perf.holds(t.capture, 1, 'HeapProfiler')).toBe(false);
  });
});

describe('the file sink reports its backlog', () => {
  it('pending counts unwritten bytes and drained waits for them', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-sink-'));
    try {
      const sink = nodePerfFiles(dir).create('trace', 'localhost');
      sink.write('x'.repeat(4 * 1024 * 1024));
      expect(sink.pending()).toBeGreaterThan(0);
      await sink.drained();
      expect(sink.pending()).toBe(0);
      const file = await sink.close();
      expect(fs.statSync(file.path).size).toBe(4 * 1024 * 1024);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('one owner for the tracing session', () => {
  it('closes the stream when the capture file cannot be created', async () => {
    const t = setup();
    await t.run(t.req({ op: 'trace', mode: 'start' }));
    t.files.create = () => {
      throw new Error('EACCES: permission denied');
    };
    await expect(t.run(t.req({ op: 'trace', mode: 'stop' }))).rejects.toThrow(/EACCES/);
    const closes = (t.capture.command as any).mock.calls.filter((c: any[]) => c[1] === 'IO.close');
    expect(closes.map((c: any[]) => c[2])).toEqual([{ handle: 'S1' }]);
    expect(t.sent.filter((m) => m === 'Tracing.end')).toHaveLength(1);
    expect(t.perf.state().trace).toBeNull();
  });

  it('a cancel during a stop shares its end and closes the stream the first end returned', async () => {
    let ends = 0;
    const t = setup({
      'Tracing.end': () => {
        ends++;
        // Chromium refuses a second end while the first is completing.
        if (ends > 1) throw new Error('Tracing is not started');
        return {};
      },
    });
    await t.run(t.req({ op: 'trace', mode: 'start' }));
    const stopped = t.run(t.req({ op: 'trace', mode: 'stop' }));
    await vi.waitFor(() => expect(t.sent).toContain('Tracing.end'));
    const cancelled = t.run(t.req({ op: 'trace', mode: 'cancel' }));
    await flush();
    // The completion arrives late, after the cancel.
    t.emit('Tracing.tracingComplete', { stream: 'S7' });
    await expect(cancelled).resolves.toMatchObject({ state: 'cancelled', stopped: true });
    await expect(stopped).rejects.toMatchObject({ code: 'not_attached' });
    expect(ends).toBe(1);
    const closes = (t.capture.command as any).mock.calls.filter((c: any[]) => c[1] === 'IO.close');
    expect(closes.map((c: any[]) => c[2])).toEqual([{ handle: 'S7' }]);
    expect(t.perf.state().trace).toBeNull();
  });

  it('a completion that arrives after the end timed out still has its stream closed', async () => {
    const t = setup({ 'Tracing.end': () => ({}) });
    await t.run(t.req({ op: 'trace', mode: 'start' }));
    const stopped = t.run(t.req({ op: 'trace', mode: 'stop' }));
    await vi.waitFor(() => expect(t.sent).toContain('Tracing.end'));
    t.clock.fire(30_000);
    await expect(stopped).rejects.toMatchObject({ code: 'timeout' });
    t.emit('Tracing.tracingComplete', { stream: 'S8' });
    await flush();
    const closes = (t.capture.command as any).mock.calls.filter((c: any[]) => c[1] === 'IO.close');
    expect(closes.map((c: any[]) => c[2])).toEqual([{ handle: 'S8' }]);
  });
});

describe('the window is frozen when recording stops', () => {
  it('a request made while the trace is being read back is not reported, nor is the read time', async () => {
    const t = setup({}, { traceWriteBacklogBytes: 250 });
    await t.run(t.req({ op: 'trace', mode: 'start' }));
    t.clockNow.value = 5_000;
    t.disk.stalled = true;
    const p = t.run(t.req({ op: 'trace', mode: 'stop' }));
    await vi.waitFor(() => expect(t.sent).toContain('IO.read'));
    // The page keeps polling while the trace downloads slowly.
    t.clockNow.value = 9_000;
    t.netRecords.push(net(9, 8_000, 5_000, 99_999));
    t.disk.stalled = false;
    t.flush();
    const data = await p;
    if (data.op !== 'trace' || data.state !== 'done') throw new Error('shape');
    expect(data.recordedMs).toBe(3_000);
    expect(data.requests.slowest.map((r) => r.id)).not.toContain(9);
    expect(data.requests.largest.map((r) => r.id)).not.toContain(9);
    expect(data.requests.total).toBe(2);
  });

  it('coverage reports the window up to the moment it stopped', async () => {
    const t = setup({
      'Profiler.takePreciseCoverage': () => {
        t.clockNow.value = 7_000;
        return { result: [] };
      },
      'CSS.stopRuleUsageTracking': () => ({ ruleUsage: [] }),
    });
    await t.run(t.req({ op: 'coverage', mode: 'start' }));
    t.clockNow.value = 4_000;
    const data = await t.run(t.req({ op: 'coverage', mode: 'stop' }));
    expect(data).toMatchObject({ recordedMs: 2_000 });
  });
});

describe('a capture cut short is never reported whole', () => {
  it('close rejects when the last pending write fails during close, and removes the file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-close-'));
    try {
      const { Writable } = await import('node:stream');
      let opened = '';
      const files = nodePerfFiles(dir, Date.now, (p) => {
        opened = p;
        fs.writeFileSync(p, 'partial');
        // Accepts the write, then fails it once close has begun.
        return new Writable({
          highWaterMark: 1,
          write(_chunk, _enc, cb) {
            setTimeout(() => cb(new Error('ENOSPC: no space left on device')), 5);
          },
        }) as unknown as fs.WriteStream;
      });
      const sink = files.create('trace', 'localhost');
      sink.write('{"traceEvents":[');
      await expect(sink.close()).rejects.toThrow(/ENOSPC/);
      expect(fs.existsSync(opened)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a trace stream that ends early is not summarized or kept', async () => {
    const t = setup({ 'IO.read': () => ({ data: TRACE_TEXT.slice(0, 300), eof: true }) });
    await expect(t.run(t.req({ op: 'trace', mode: 'reload', settleMs: 0 }))).rejects.toMatchObject({
      code: 'failed',
      message: expect.stringMatching(/incomplete/),
    });
    expect(t.store.size).toBe(0);
  });
});

describe('domains the control ops hold', () => {
  it('a measuring run leaves Page on when the control ops keep it on for dialogs', async () => {
    const { holdDomain } = await import('../shared/utils/devtoolsControl.js');
    const t = setup();
    holdDomain(t.capture, 1, 'Page', true);
    try {
      await t.run(t.req({ op: 'trace', mode: 'reload', settleMs: 0 }));
      expect(t.sent).toContain('Page.enable');
      expect(t.sent).not.toContain('Page.disable');
    } finally {
      holdDomain(t.capture, 1, 'Page', false);
    }
    await t.run(t.req({ op: 'trace', mode: 'reload', settleMs: 0 }));
    expect(t.sent).toContain('Page.disable');
  });
});

describe('conditions are frozen with the window', () => {
  it('a reset between an automatic stop and the retrieval does not change what is reported', async () => {
    const t = setup();
    let current: DevtoolsRunConditions = {
      emulation: {},
      throttle: { cpuRate: 4 },
      interceptRules: 0,
    };
    const req = (action: Record<string, unknown>) => ({
      ...t.req(action),
      conditions: () => current,
    });
    await t.run(req({ op: 'trace', mode: 'start', durationMs: 5000 }));
    t.clock.fire(5000);
    await vi.waitFor(() => expect(t.perf.state().kept).toHaveLength(1));
    // The human (or the agent) resets throttling before the result is collected.
    current = { emulation: {}, throttle: {}, interceptRules: 0 };
    const data = await t.run(req({ op: 'trace', mode: 'stop' }));
    expect(data).toMatchObject({
      state: 'done',
      autoStopped: true,
      conditions: { throttle: { cpuRate: 4 } },
    });
  });

  it('coverage freezes them when it stops, before its results are read', async () => {
    let current: DevtoolsRunConditions = {
      emulation: { device: 'pixel-8' },
      throttle: {},
      interceptRules: 1,
    };
    const t = setup({
      'Profiler.takePreciseCoverage': () => {
        current = { emulation: {}, throttle: {}, interceptRules: 0 };
        return { result: [] };
      },
      'CSS.stopRuleUsageTracking': () => ({ ruleUsage: [] }),
    });
    const req = (action: Record<string, unknown>) => ({
      ...t.req(action),
      conditions: () => current,
    });
    await t.run(req({ op: 'coverage', mode: 'start' }));
    const data = await t.run(req({ op: 'coverage', mode: 'stop' }));
    expect(data).toMatchObject({
      conditions: { emulation: { device: 'pixel-8' }, interceptRules: 1 },
    });
  });
});

describe('frame targets that attach while recording', () => {
  it('records an already-committed opaque document by its origin, even if removed before stop', async () => {
    const t = setup({
      'Page.getFrameTree': (_p: unknown, sessionId?: string) =>
        sessionId === 'S5'
          ? {
              frameTree: {
                frame: {
                  id: 'O',
                  url: 'https://widgets.example.com/',
                  securityOrigin: 'https://widgets.example.com',
                },
                childFrames: [
                  // A sandboxed document under an allowed URL: its origin is opaque.
                  {
                    frame: {
                      id: 'X',
                      parentId: 'O',
                      url: 'https://widgets.example.com/s',
                      securityOrigin: 'null',
                    },
                  },
                ],
              },
            }
          : {
              frameTree: {
                frame: {
                  id: 'F',
                  url: 'http://localhost:3000/',
                  securityOrigin: 'http://localhost:3000',
                },
              },
            },
    });
    await t.run(t.req({ op: 'trace', mode: 'start' }));
    t.emit('Target.attachedToTarget', {
      sessionId: 'S5',
      targetInfo: { type: 'iframe', url: 'https://widgets.example.com/' },
    });
    await vi.waitFor(() => expect(t.sentOn).toContain('Page.getFrameTree@S5'));
    // The frame goes away before the stop: only the inventory saw it.
    t.emit('Target.detachedFromTarget', { sessionId: 'S5' });
    const data = await t.run(t.req({ op: 'trace', mode: 'stop' }));
    if (data.op !== 'trace' || data.state !== 'done') throw new Error('shape');
    expect(data.documents).toEqual(
      expect.arrayContaining(['https://widgets.example.com', 'opaque:https']),
    );
    expect(data.provenanceComplete).toBe(true);
  });

  it('marks provenance incomplete when the attached frame cannot be inventoried', async () => {
    const t = setup({
      'Page.getFrameTree': (_p: unknown, sessionId?: string) => {
        if (sessionId === 'S6') throw new Error('Target closed');
        return {
          frameTree: {
            frame: {
              id: 'F',
              url: 'http://localhost:3000/',
              securityOrigin: 'http://localhost:3000',
            },
          },
        };
      },
    });
    await t.run(t.req({ op: 'coverage', mode: 'start' }));
    t.emit('Target.attachedToTarget', {
      sessionId: 'S6',
      targetInfo: { type: 'iframe', url: 'https://x.example.com/' },
    });
    await vi.waitFor(() => expect(t.sentOn).toContain('Page.getFrameTree@S6'));
    await flush();
    const data = await t.run(t.req({ op: 'coverage', mode: 'stop' }));
    expect(data).toMatchObject({ state: 'done', provenanceComplete: false });
  });
});

describe('heap comparison with the previous snapshot', () => {
  /** A snapshot of a root, a Window, Item objects and detached divs, by id. */
  function snap(items: number[], divs: number[] = []): string {
    const nodes: number[] = [9, 0, 1, 0, 0, 0, 1, 3, 1, 3, 100, 0, 0, 1];
    for (const id of items) nodes.push(3, 3, id, 40, 0, 0, 1);
    for (const id of divs) nodes.push(8, 2, id, 60, 0, 0, 2);
    return JSON.stringify({
      snapshot: {
        meta: {
          node_fields: [
            'type',
            'name',
            'id',
            'self_size',
            'edge_count',
            'trace_node_id',
            'detachedness',
          ],
          node_types: [
            [
              'hidden',
              'array',
              'string',
              'object',
              'code',
              'closure',
              'regexp',
              'number',
              'native',
              'synthetic',
            ],
          ],
          edge_fields: ['type', 'name_or_index', 'to_node'],
          edge_types: [
            ['context', 'element', 'property', 'internal', 'hidden', 'shortcut', 'weak'],
          ],
        },
        node_count: nodes.length / 7,
        edge_count: 0,
      },
      nodes,
      edges: [],
      strings: ['', 'Window', 'HTMLDivElement', 'Item'],
    });
  }

  function series(snapshots: string[]) {
    let i = 0;
    const t = setup({
      'HeapProfiler.takeHeapSnapshot': () => {
        t.emit('HeapProfiler.addHeapSnapshotChunk', {
          chunk: snapshots[Math.min(i++, snapshots.length - 1)],
        });
        return {};
      },
    });
    const heap = async (action: Record<string, unknown> = {}, owner?: string, tabUrl?: string) => {
      const r = t.req({ op: 'heap', gc: true, ...action }, owner);
      if (tabUrl) r.tabUrl = tabUrl;
      const data = await t.run(r);
      if (data.op !== 'heap') throw new Error('shape');
      return data;
    };
    return { ...t, heap };
  }

  it('with nothing kept, takes and keeps the snapshot and says a second call compares', async () => {
    const t = series([snap([5])]);
    const data = await t.heap({ compare: 'previous' });
    expect(data.compare).toEqual({
      state: 'none',
      reason: 'no earlier snapshot of this tab was taken this turn',
    });
    expect(data.snapshot).toEqual({ index: 1, kept: true });
    expect(t.perf.state().heapKept).toEqual([
      { owner: 'local|s1', tabId: 1, index: 1, reloaded: false, gap: false },
    ]);
  });

  it('compares by object id with the previous snapshot, plain or compare', async () => {
    const t = series([snap([5, 7]), snap([5, 9, 11, 13], [21, 23])]);
    await t.heap();
    t.clockNow.value += 42_000;
    const data = await t.heap({ compare: 'previous' });
    expect(data.snapshot?.index).toBe(2);
    if (data.compare?.state !== 'done') throw new Error('no comparison');
    expect(data.compare.previousIndex).toBe(1);
    expect(data.compare.elapsedMs).toBe(42_000);
    const c = data.compare.comparison;
    expect(c.mode).toBe('objects');
    expect(c.growers.map((g) => [g.name, g.added, g.freed, g.netBytes])).toEqual([
      ['HTMLDivElement', 2, 0, 120],
      ['Item', 3, 1, 80],
    ]);
    expect(c.newDetached).toEqual({ count: 2, byType: [{ type: 'HTMLDivElement', count: 2 }] });
    // Only the newest is kept.
    expect(t.perf.state().heapKept).toHaveLength(1);
  });

  it('keeps object ids valid across the series: HeapProfiler is not disabled in between', async () => {
    // Like V8: disabling HeapProfiler forgets object ids, so the next
    // snapshot numbers every object anew.
    let epoch = 0;
    let n = 0;
    const t = setup({
      'HeapProfiler.disable': () => {
        epoch++;
        return {};
      },
      'HeapProfiler.takeHeapSnapshot': () => {
        const items = n++ === 0 ? [5, 7] : [5, 7, 9];
        t.emit('HeapProfiler.addHeapSnapshotChunk', {
          chunk: snap(items.map((id) => id + epoch * 1000)),
        });
        return {};
      },
    });
    await t.run(t.req({ op: 'heap', gc: true }));
    const data = await t.run(t.req({ op: 'heap', gc: true, compare: 'previous' }));
    if (data.op !== 'heap' || data.compare?.state !== 'done') throw new Error('no comparison');
    expect(epoch).toBe(0);
    expect(data.compare.comparison.growers).toEqual([
      expect.objectContaining({ name: 'Item', added: 1, freed: 0 }),
    ]);
    // The previous basis was replaced, not released: still one hold.
    await t.perf.endTurn('local|s1');
    await flush();
    expect(epoch).toBe(1);
    expect(t.perf.holds(t.capture, 1, 'HeapProfiler')).toBe(false);
  });

  it('a snapshot whose turn ends while its file is read is not kept', async () => {
    const t = series([snap([5])]);
    const read = t.files.read;
    let resume: () => void = () => {};
    t.files.read = async (p, on) => {
      await new Promise<void>((r) => (resume = r));
      return read(p, on);
    };
    const pending = t.heap({ compare: 'previous' });
    await vi.waitFor(() => expect(t.sent).toContain('HeapProfiler.takeHeapSnapshot'));
    await flush();
    await t.perf.endTurn('local|s1');
    resume();
    const data = await pending;
    expect(data.compare).toEqual({
      state: 'none',
      reason: 'the turn ended or the tab stopped recording while the snapshot was taken',
    });
    expect(data.snapshot).toBeUndefined();
    await flush();
    expect(t.perf.state().heapKept).toEqual([]);
    expect(t.perf.holds(t.capture, 1, 'HeapProfiler')).toBe(false);
    expect(t.sent.at(-1)).toBe('HeapProfiler.disable');
  });

  it('a snapshot whose turn ends while Chromium takes it is not kept', async () => {
    let finish: () => void = () => {};
    const t = setup({
      'HeapProfiler.takeHeapSnapshot': () =>
        new Promise<object>((r) => {
          finish = () => {
            t.emit('HeapProfiler.addHeapSnapshotChunk', { chunk: snap([5]) });
            r({});
          };
        }),
    });
    const pending = t.run(t.req({ op: 'heap', gc: true }));
    await vi.waitFor(() => expect(t.sent).toContain('HeapProfiler.takeHeapSnapshot'));
    await t.perf.endTurn('local|s1');
    finish();
    await pending;
    await flush();
    expect(t.perf.state().heapKept).toEqual([]);
    expect(t.perf.holds(t.capture, 1, 'HeapProfiler')).toBe(false);
  });

  it('keeps snapshots in the order they were taken, whichever read finishes first', async () => {
    const t = series([snap([5]), snap([5, 7, 9])]);
    const read = t.files.read;
    let resumeFirst: () => void = () => {};
    let reads = 0;
    t.files.read = async (p, on) => {
      if (reads++ === 0) await new Promise<void>((r) => (resumeFirst = r));
      return read(p, on);
    };
    const a = t.heap();
    await vi.waitFor(() => expect(reads).toBe(1));
    // The slot is free while A's file is read: B is taken now.
    const b = t.heap({ compare: 'previous' });
    await vi.waitFor(() =>
      expect(t.sent.filter((m) => m === 'HeapProfiler.takeHeapSnapshot')).toHaveLength(2),
    );
    await flush();
    resumeFirst();
    const [first, second] = await Promise.all([a, b]);
    expect(first.snapshot?.index).toBe(1);
    expect(second.snapshot?.index).toBe(2);
    if (second.compare?.state !== 'done') throw new Error('no comparison');
    expect(second.compare.previousIndex).toBe(1);
    expect(second.compare.comparison.growers[0]).toMatchObject({ name: 'Item', added: 2 });
    expect(t.perf.state().heapKept).toEqual([expect.objectContaining({ index: 2 })]);
  });

  it('a basis larger than the limit on its own keeps totals only, or is not kept at all', async () => {
    const text = snap([5, 7, 9]);
    const probe = createHeapSnapshotSummarizer({ compareBasis: true });
    probe.write(text);
    probe.end();
    const full = probe.basis()!;
    const totalsOnly = full.bytes - full.objects!.ids.length * 17;
    const run = async (limit: number, snapshots: string[]) => {
      let i = 0;
      const t = setup(
        {
          'HeapProfiler.takeHeapSnapshot': () => {
            t.emit('HeapProfiler.addHeapSnapshotChunk', { chunk: snapshots[i++] ?? text });
            return {};
          },
        },
        { heapKeptMaxBytes: limit },
      );
      const heap = async () => {
        const d = await t.run(t.req({ op: 'heap', gc: true, compare: 'previous' }));
        if (d.op !== 'heap') throw new Error('shape');
        return d;
      };
      return { t, heap };
    };
    {
      const { t, heap } = await run(totalsOnly + 10, [text, snap([5, 7, 9, 11])]);
      const first = await heap();
      expect(first.snapshot).toMatchObject({
        kept: true,
        keptNote: expect.stringMatching(/do not fit/),
      });
      const second = await heap();
      if (second.compare?.state !== 'done') throw new Error('no comparison');
      expect(second.compare.comparison.mode).toBe('aggregate');
      expect(t.perf.state().heapKept).toHaveLength(1);
    }
    {
      const { t, heap } = await run(totalsOnly - 1, [text]);
      const first = await heap();
      expect(first.snapshot).toMatchObject({
        kept: false,
        keptNote: expect.stringMatching(/not kept/),
      });
      expect(t.perf.state().heapKept).toEqual([]);
      await flush();
      expect(t.perf.holds(t.capture, 1, 'HeapProfiler')).toBe(false);
    }
  });

  it('keeps the memory cap when an older snapshot of another tab finishes reading last', async () => {
    const text = snap([5, 7, 9]);
    const probe = createHeapSnapshotSummarizer({ compareBasis: true });
    probe.write(text);
    probe.end();
    const one = probe.basis()!.bytes;
    const t = setup(
      {
        'HeapProfiler.takeHeapSnapshot': () => {
          t.emit('HeapProfiler.addHeapSnapshotChunk', { chunk: text });
          return {};
        },
      },
      { heapKeptMaxBytes: one * 2 },
    );
    const read = t.files.read;
    let resumeA: () => void = () => {};
    let reads = 0;
    t.files.read = async (p, on) => {
      if (reads++ === 0) await new Promise<void>((r) => (resumeA = r));
      return read(p, on);
    };
    // A is taken first on tab 1 and read slowly; B and C on tabs 2 and 3 finish first.
    const a = t.run(t.req({ op: 'heap', gc: true }, 'local|s1', 1));
    await vi.waitFor(() => expect(reads).toBe(1));
    t.clockNow.value += 1;
    await t.run(t.req({ op: 'heap', gc: true }, 'local|s1', 2));
    t.clockNow.value += 1;
    await t.run(t.req({ op: 'heap', gc: true }, 'local|s1', 3));
    resumeA();
    await a;
    const kept = t.perf.state().heapKept;
    expect(kept).toHaveLength(2);
    expect(kept.map((e) => e.tabId)).toContain(1);
  });

  it('the next turn keeps its snapshots again', async () => {
    const t = series([snap([5]), snap([5, 7])]);
    await t.perf.endTurn('local|s1');
    await t.heap();
    const data = await t.heap({ compare: 'previous' });
    expect(data.compare?.state).toBe('done');
  });

  it('drops the kept summary when the turn ends', async () => {
    const t = series([snap([5]), snap([5, 7])]);
    await t.heap();
    await t.perf.endTurn('hub|other');
    expect(t.perf.state().heapKept).toHaveLength(1);
    await t.perf.endTurn('local|s1');
    expect(t.perf.state().heapKept).toEqual([]);
    expect(t.watchers.size).toBe(0);
    const data = await t.heap({ compare: 'previous' });
    expect(data.compare?.state).toBe('none');
    expect(data.snapshot?.index).toBe(1);
  });

  it('follows navigations between snapshots, while Page is off: same site is a reload, another site drops it', async () => {
    const t = series([snap([5]), snap([5, 7]), snap([5, 7, 9])]);
    await t.heap();
    // The snapshot's own Page hold is gone: only the recorder's log reports this.
    expect(t.sent.at(-1)).toBe('Page.disable');
    t.navigate('http://localhost:3000/next');
    const same = await t.heap({ compare: 'previous' });
    if (same.compare?.state !== 'done') throw new Error('no comparison');
    expect(same.compare.comparison.mode).toBe('aggregate');
    expect(same.compare.comparison.modeNote).toMatch(/reloaded/);
    // A fragment or history change keeps the document and its objects.
    t.navigate('http://localhost:3000/next#a', true);
    expect(t.perf.state().heapKept).toEqual([expect.objectContaining({ reloaded: false })]);
    t.navigate('https://example.com/');
    expect(t.perf.state().heapKept).toEqual([]);
    expect(t.subscribers.size).toBe(0);
  });

  it('leaving the site and coming back before the next call still drops it', async () => {
    const t = series([snap([5]), snap([5, 7])]);
    await t.heap();
    t.navigate('https://example.com/');
    t.navigate('http://localhost:3000/');
    const data = await t.heap({ compare: 'previous' });
    expect(data.compare).toEqual({
      state: 'none',
      reason: 'no earlier snapshot of this tab was taken this turn',
    });
  });

  it('compares totals only when the recorder has no navigation feed', async () => {
    const t = series([snap([5]), snap([5, 7])]);
    delete (t.capture as any).subscribe;
    await t.heap();
    const data = await t.heap({ compare: 'previous' });
    if (data.compare?.state !== 'done') throw new Error('no comparison');
    expect(data.compare.comparison.mode).toBe('aggregate');
  });

  it('drops it at the next call when the page is on another site (a navigation it missed)', async () => {
    const t = series([snap([5]), snap([5, 7])]);
    await t.heap();
    const data = await t.heap({ compare: 'previous' }, undefined, 'https://example.com/');
    expect(data.compare).toEqual({
      state: 'none',
      reason: 'the previous snapshot was of another site, so it was dropped',
    });
  });

  it('drops it when the tab or its window closes', async () => {
    const t = series([snap([5])]);
    await t.heap();
    t.setState({ state: 'closed', since: 5 } as CaptureAttachState);
    expect(t.perf.state().heapKept).toEqual([]);
  });

  it('compares aggregates after recording paused in between', async () => {
    const t = series([snap([5]), snap([5, 7])]);
    await t.heap();
    t.setState({ state: 'paused', since: 5 } as CaptureAttachState);
    t.setState({ state: 'recording', since: 6 } as CaptureAttachState);
    const data = await t.heap({ compare: 'previous' });
    if (data.compare?.state !== 'done') throw new Error('no comparison');
    expect(data.compare.comparison.modeNote).toMatch(/paused or detached/);
  });

  it('drops it when its result is discarded, and keeps tabs and sessions apart', async () => {
    const t = series([snap([5]), snap([5, 7])]);
    const first = await t.heap();
    await t.heap({}, 'hub|s2');
    expect(
      t.perf
        .state()
        .heapKept.map((e) => e.owner)
        .sort(),
    ).toEqual(['hub|s2', 'local|s1']);
    await t.perf.discard(first);
    expect(t.perf.state().heapKept.map((e) => e.owner)).toEqual(['hub|s2']);
  });

  it('keeps kept summaries under the memory cap, oldest dropped first', async () => {
    const t = setup(
      {
        'HeapProfiler.takeHeapSnapshot': () => {
          t.emit('HeapProfiler.addHeapSnapshotChunk', { chunk: snap([5, 7, 9]) });
          return {};
        },
      },
      { heapKeptMaxBytes: 500 },
    );
    await t.run(t.req({ op: 'heap', gc: true }, 'a|1'));
    t.clockNow.value += 1;
    await t.run(t.req({ op: 'heap', gc: true }, 'b|2'));
    t.clockNow.value += 1;
    await t.run(t.req({ op: 'heap', gc: true }, 'c|3'));
    const owners = t.perf.state().heapKept.map((e) => e.owner);
    expect(owners).toContain('c|3');
    expect(owners).not.toContain('a|1');
  });
});

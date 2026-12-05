import { describe, expect, it, vi } from 'vitest';
import {
  askPrompt,
  createProblemsDrawer,
  parseProblemsCommand,
  PROBLEMS_MAX_ROWS,
  problemRowOf,
  runProblemsCommand,
  type ProblemsView,
} from './debug-browser-problems.js';
import { mapRecordFrames, type FrameLocator } from '../shared/utils/devtoolsFrames.js';
import type {
  CaptureRecord,
  CaptureStackFrame,
  ConsoleRecord,
  ExceptionRecord,
  NetworkRecord,
} from '../shared/utils/devtoolsCapture.js';

const target = { sessionId: null, type: 'page', url: 'http://localhost:5173/' };
const APP = 'http://localhost:5173/src/App.tsx?t=1';

const frame = (url: string, line: number, column = 1, functionName = ''): CaptureStackFrame => ({
  functionName,
  url,
  line,
  column,
});

function consoleRec(
  id: number,
  level: ConsoleRecord['level'],
  text: string,
  stack: CaptureStackFrame[] | null = null,
): ConsoleRecord {
  return {
    kind: 'console',
    id,
    ts: 1_700_000_000_000 + id,
    pageUrl: 'http://localhost:5173/',
    level,
    type: level,
    source: 'console',
    text,
    args: [text],
    truncated: false,
    stack,
    url: null,
    contextOrigin: 'http://localhost:5173',
    target,
  };
}

function exceptionRec(id: number, over: Partial<ExceptionRecord> = {}): ExceptionRecord {
  return {
    kind: 'exception',
    id,
    ts: 1_700_000_000_000 + id,
    pageUrl: 'http://localhost:5173/',
    type: 'uncaught',
    message: 'TypeError: items is undefined',
    stack: [frame(APP, 12, 9, 'render')],
    url: null,
    line: null,
    column: null,
    handledLater: false,
    contextOrigin: 'http://localhost:5173',
    target,
    ...over,
  };
}

function requestRec(id: number, over: Partial<NetworkRecord> = {}): NetworkRecord {
  return {
    kind: 'network',
    id,
    ts: 1_700_000_000_000 + id,
    pageUrl: 'http://localhost:5173/',
    requestId: `r${id}`,
    method: 'GET',
    url: 'http://localhost:5173/api/items',
    resourceType: 'Fetch',
    state: 'finished',
    status: 200,
    statusText: 'OK',
    protocol: null,
    mimeType: null,
    requestHeaders: { Authorization: 'Bearer secret' },
    responseHeaders: {},
    initiator: {
      type: 'script',
      url: null,
      line: null,
      column: null,
      stack: [frame(APP, 30, 5, 'load')],
    },
    timing: null,
    fromCache: false,
    fromServiceWorker: false,
    encodedSize: null,
    hasPostData: false,
    failure: null,
    redirects: [],
    documentUrl: 'http://localhost:5173/',
    target,
    ...over,
  };
}

/** src/App.tsx maps with lines shifted by 10; anything else stays a URL. */
const locate: FrameLocator = async (url, line, column) =>
  url.startsWith('http://localhost:5173/src/App.tsx')
    ? { path: 'src/App.tsx', line: line + 10, column, name: null, library: false }
    : null;

/** A recorder holding these buffers, with the change subscription the drawer listens to. */
function recorder(buffers: Record<'console' | 'exceptions' | 'network', CaptureRecord[]>) {
  const listeners = new Set<(e: { tabId: number }) => void>();
  const views: string[] = [];
  return {
    buffers,
    views,
    query: (_tab: number, buffer: 'console' | 'exceptions' | 'network', _q: object, as: string) => {
      views.push(as);
      return { records: buffers[buffer] };
    },
    onChanged: (fn: (e: { tabId: number }) => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    changed: (tabId = 1) => {
      for (const fn of listeners) fn({ tabId });
    },
  };
}

function drawer(
  buffers: Record<'console' | 'exceptions' | 'network', CaptureRecord[]>,
  opts: { openFile?: () => Promise<{ ok: true } | { ok: false; error: string }> } = {},
) {
  const capture = recorder(buffers);
  const sent: ProblemsView[] = [];
  const timers: Array<() => void> = [];
  const openFile = vi.fn(opts.openFile ?? (async () => ({ ok: true as const })));
  const copyText = vi.fn();
  const ask = vi.fn(() => ({ ok: true as const }));
  const onOpenChange = vi.fn();
  let active: number | null = 1;
  const d = createProblemsDrawer({
    capture,
    frames: { map: (_tab, records, o) => mapRecordFrames(records, locate, o) },
    activeTab: () => active,
    send: (v) => sent.push(v),
    onOpenChange,
    openFile,
    copyText,
    ask,
    setTimer: (fn) => {
      timers.push(fn);
      return timers.length;
    },
    clearTimer: () => {},
  });
  const last = () => sent[sent.length - 1];
  const flushTimers = async () => {
    while (timers.length) timers.shift()!();
    await new Promise((r) => setTimeout(r, 0));
  };
  return {
    d,
    capture,
    sent,
    last,
    openFile,
    copyText,
    ask,
    onOpenChange,
    flushTimers,
    timers,
    setActive: (id: number | null) => (active = id),
  };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe('problem rows', () => {
  it('builds a row for each kind of problem, with the mapped top frame', async () => {
    const records: CaptureRecord[] = [
      consoleRec(1, 'error', 'Failed to load', [
        frame('http://localhost:5173/node_modules/.vite/deps/react.js', 1),
        frame(APP, 5, 3, 'App'),
      ]),
      consoleRec(2, 'warning', 'Deprecated'),
      consoleRec(3, 'log', 'hello'),
      exceptionRec(4),
      exceptionRec(5, { type: 'unhandled-rejection', message: 'Uncaught (in promise) nope' }),
      requestRec(6, {
        state: 'failed',
        status: null,
        failure: {
          errorText: 'net::ERR_FAILED',
          canceled: false,
          blockedReason: 'csp',
          corsError: null,
        },
      }),
      requestRec(7, { status: 500, statusText: 'Internal Server Error' }),
      requestRec(8),
    ];
    const { records: mapped } = await mapRecordFrames(records, locate);
    const rows = mapped.map(problemRowOf);
    expect(rows.map((r) => r?.kind ?? null)).toEqual([
      'error',
      'warning',
      null,
      'exception',
      'rejection',
      'request',
      'request',
      null,
    ]);
    // A library frame is not where the problem is: the first user-code frame is.
    expect(rows[0]!.frame).toEqual({
      label: 'App (src/App.tsx:15:3)',
      path: 'src/App.tsx',
      line: 15,
      column: 3,
      url: APP,
    });
    expect(rows[1]!.frame).toBeNull();
    expect(rows[3]!.frame).toMatchObject({ path: 'src/App.tsx', line: 22, column: 9 });
    expect(rows[5]).toMatchObject({
      message: 'GET http://localhost:5173/api/items',
      detail: 'Blocked (csp) · script',
      frame: { path: 'src/App.tsx', line: 40, label: 'load (src/App.tsx:40:5)' },
    });
    expect(rows[6]!.detail).toBe('500 Internal Server Error · script');
  });

  it('keeps the URL of a frame that is not in the worktree', () => {
    const row = problemRowOf(
      exceptionRec(1, { stack: [frame('https://cdn.example.com/widget.js', 1, 50, 'w')] }),
    );
    expect(row!.frame).toEqual({
      label: 'w (https://cdn.example.com/widget.js:1:50)',
      path: null,
      line: 1,
      column: 50,
      url: 'https://cdn.example.com/widget.js',
    });
  });

  it("uses an exception's own position when it has no stack", () => {
    const row = problemRowOf(
      exceptionRec(1, {
        stack: null,
        url: APP,
        line: 3,
        column: 4,
        source: { path: 'src/App.tsx', line: 13, column: 4, name: null },
      }),
    );
    expect(row!.frame).toMatchObject({ label: 'src/App.tsx:13:4', path: 'src/App.tsx', line: 13 });
  });

  it('writes an Ask agent prompt with the mapped location', () => {
    const row = problemRowOf(
      exceptionRec(1, {
        stack: [
          { ...frame(APP, 2), source: { path: 'src/App.tsx', line: 12, column: 1, name: null } },
        ],
      }),
    )!;
    expect(askPrompt(row)).toBe(
      [
        'This error happened in the Browser view:',
        'TypeError: items is undefined',
        'at src/App.tsx:12:1',
        'What is causing it?',
      ].join('\n'),
    );
  });
});

describe('Problems drawer', () => {
  const buffers = () => ({
    console: [
      consoleRec(1, 'error', 'Failed to load', [frame(APP, 5, 3)]),
      consoleRec(2, 'warning', 'Deprecated'),
    ] as CaptureRecord[],
    exceptions: [exceptionRec(3)] as CaptureRecord[],
    network: [
      requestRec(4, { status: 404, statusText: 'Not Found' }),
      requestRec(5),
    ] as CaptureRecord[],
  });

  it('counts errors and failed requests while closed, and lists them newest first when open', async () => {
    const h = drawer(buffers());
    await h.d.refresh();
    expect(h.last()).toMatchObject({
      open: false,
      rows: [],
      counts: { errors: 2, warnings: 1, requests: 1 },
      badge: 3,
    });
    h.d.toggle();
    expect(h.onOpenChange).toHaveBeenCalledWith(true);
    await settle();
    expect(h.last().rows.map((r) => r.id)).toEqual([4, 3, 2, 1]);
    // A human view: what the recorder holds, unmasked.
    expect(new Set(h.capture.views)).toEqual(new Set(['human']));
  });

  it('filters between errors and requests', async () => {
    const h = drawer(buffers());
    h.d.toggle(true);
    h.d.setFilter('requests');
    await settle();
    expect(h.last().rows.map((r) => r.kind)).toEqual(['request']);
    h.d.setFilter('errors');
    await settle();
    expect(h.last().rows.map((r) => r.id)).toEqual([3, 2, 1]);
    h.d.setFilter('nonsense');
    await settle();
    expect(h.last().filter).toBe('errors');
  });

  it('updates live from the recorder and keeps the list after Clear to new problems only', async () => {
    const h = drawer(buffers());
    h.d.toggle(true);
    await settle();
    h.capture.buffers.exceptions.push(exceptionRec(9, { message: 'new one' }));
    h.capture.changed(1);
    // Another tab's change does not redraw this one.
    h.capture.changed(2);
    await h.flushTimers();
    expect(h.last().rows[0]).toMatchObject({ id: 9, message: 'new one' });
    h.d.clear();
    await settle();
    expect(h.last().rows).toEqual([]);
    expect(h.last().badge).toBe(0);
    h.capture.buffers.console.push(consoleRec(10, 'error', 'after clear'));
    h.capture.changed(1);
    await h.flushTimers();
    expect(h.last().rows.map((r) => r.id)).toEqual([10]);
  });

  it('counts and filters every retained problem before cutting rows to the display cap', async () => {
    const warnings = Array.from({ length: PROBLEMS_MAX_ROWS + 5 }, (_, i) =>
      consoleRec(10 + i, 'warning', `w${i}`),
    );
    const h = drawer({
      console: warnings,
      exceptions: [],
      network: [requestRec(1, { status: 500, statusText: 'Internal Server Error' })],
    });
    await h.d.refresh();
    // The old failed request still counts, under hundreds of newer warnings.
    expect(h.last().counts).toEqual({
      errors: 0,
      warnings: PROBLEMS_MAX_ROWS + 5,
      requests: 1,
    });
    expect(h.last().badge).toBe(1);
    h.d.toggle(true);
    await settle();
    expect(h.last().rows).toHaveLength(PROBLEMS_MAX_ROWS);
    h.d.setFilter('requests');
    await settle();
    expect(h.last().rows.map((r) => r.id)).toEqual([1]);
  });

  it('shows a request that was pending at Clear and failed afterwards', async () => {
    const b = buffers();
    const pending = requestRec(6, { state: 'pending', status: null, statusText: '' });
    b.network.push(pending);
    const h = drawer(b);
    h.d.toggle(true);
    h.d.clear();
    await settle();
    expect(h.last().rows).toEqual([]);
    // The recorder updates the same record, keeping its id.
    pending.status = 500;
    pending.statusText = 'Internal Server Error';
    pending.state = 'finished';
    h.capture.changed(1);
    await h.flushTimers();
    expect(h.last().rows.map((r) => r.id)).toEqual([6]);
  });

  it('stops redrawing once lookups are done, even past the position cap', async () => {
    const many = Array.from({ length: 450 }, (_, i) => frame(APP, i + 1, 1));
    const h = drawer({
      console: [consoleRec(1, 'error', 'deep', many)],
      exceptions: [],
      network: [],
    });
    h.d.toggle(true);
    await settle();
    await settle();
    const sends = h.sent.length;
    expect(h.timers).toHaveLength(0);
    await h.flushTimers();
    expect(h.sent.length).toBe(sends);
  });

  it('follows the active tab and remembers Clear per tab', async () => {
    const h = drawer(buffers());
    h.d.toggle(true);
    h.d.clear();
    await settle();
    expect(h.last().rows).toEqual([]);
    h.setActive(2);
    await h.d.refresh();
    expect(h.last()).toMatchObject({ tabId: 2 });
    expect(h.last().rows.length).toBe(4);
    h.setActive(null);
    await h.d.refresh();
    expect(h.last()).toMatchObject({ tabId: null, rows: [], badge: 0 });
  });

  it('opens a mapped frame in the editor at its line', async () => {
    const h = drawer(buffers());
    h.d.toggle(true);
    await settle();
    await h.d.openRow(1);
    expect(h.openFile).toHaveBeenCalledWith({ path: 'src/App.tsx', line: 15, column: 3 });
    expect(h.last().notice).toBeNull();
  });

  it('never opens a frame outside the worktree, and offers its URL instead', async () => {
    const b = buffers();
    b.exceptions = [
      exceptionRec(3, { stack: [frame('https://cdn.example.com/widget.js', 1, 50)] }),
    ];
    const h = drawer(b);
    h.d.toggle(true);
    await settle();
    await h.d.openRow(3);
    expect(h.openFile).not.toHaveBeenCalled();
    expect(h.last().notice).toMatch(/not in the session folder/);
    await h.d.copyRow(3);
    expect(h.copyText).toHaveBeenCalledWith('https://cdn.example.com/widget.js:1:50');
    expect(h.last().notice).toBe('Copied the URL.');
  });

  it('says so when the editor is not ready or the file is gone', async () => {
    const h = drawer(buffers(), {
      openFile: async () => ({ ok: false, error: 'The editor is not connected to Agent Hub.' }),
    });
    h.d.toggle(true);
    await settle();
    await h.d.openRow(1);
    expect(h.last().notice).toBe(
      'Could not open src/App.tsx: The editor is not connected to Agent Hub.',
    );
  });

  it('acts only on rows it drew', async () => {
    const h = drawer(buffers());
    await h.d.refresh();
    // Closed: no rows were drawn, so there is nothing to open.
    await h.d.openRow(1);
    await h.d.openRow('1');
    expect(h.openFile).not.toHaveBeenCalled();
  });

  it('puts a problem in the composer without sending it', async () => {
    const h = drawer(buffers());
    h.d.toggle(true);
    await settle();
    await h.d.askRow(4);
    expect(h.ask).toHaveBeenCalledWith(
      expect.stringContaining('This request failed in the Browser view'),
    );
    expect(h.last().canAsk).toBe(true);
  });

  it('runs commands from the window page and refuses malformed ones', async () => {
    expect(parseProblemsCommand({ op: 'problemsOpen', id: 3 })).toEqual({
      op: 'problemsOpen',
      id: 3,
    });
    expect(parseProblemsCommand({ op: 'problemsOpen', id: '3' })).toBeNull();
    expect(parseProblemsCommand({ op: 'problemsOpen', id: -1 })).toBeNull();
    expect(parseProblemsCommand({ op: 'problemsFilter', filter: 'x' })).toBeNull();
    expect(parseProblemsCommand({ op: 'navigate', url: 'x' })).toBeNull();
    const h = drawer(buffers());
    await runProblemsCommand(h.d, { op: 'problems' });
    expect(h.d.isOpen()).toBe(true);
    await settle();
    await runProblemsCommand(h.d, { op: 'problemsOpen', id: 1 });
    expect(h.openFile).toHaveBeenCalled();
  });
});

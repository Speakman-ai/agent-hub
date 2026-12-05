import { describe, expect, it } from 'vitest';
import {
  formatFrame,
  mapRecordFrames,
  stackLines,
  topUserFrame,
  type FrameLocation,
  type FrameLocator,
} from './devtoolsFrames.js';
import type {
  CaptureStackFrame,
  ConsoleRecord,
  ExceptionRecord,
  NetworkRecord,
} from './devtoolsCapture.js';

const target = { sessionId: null, type: 'page', url: 'http://localhost:5173/' };

function consoleRec(stack: CaptureStackFrame[] | null, id = 1): ConsoleRecord {
  return {
    kind: 'console',
    id,
    ts: 0,
    pageUrl: 'http://localhost:5173/',
    level: 'error',
    type: 'error',
    source: 'console',
    text: 'boom',
    args: ['boom'],
    truncated: false,
    stack,
    url: null,
    contextOrigin: 'http://localhost:5173',
    target,
  };
}

function exceptionRec(over: Partial<ExceptionRecord> = {}): ExceptionRecord {
  return {
    kind: 'exception',
    id: 2,
    ts: 0,
    pageUrl: 'http://localhost:5173/',
    type: 'uncaught',
    message: 'TypeError: x is undefined',
    stack: null,
    url: null,
    line: null,
    column: null,
    handledLater: false,
    contextOrigin: 'http://localhost:5173',
    target,
    ...over,
  };
}

function networkRec(initiator: NetworkRecord['initiator']): NetworkRecord {
  return {
    kind: 'network',
    id: 3,
    ts: 0,
    pageUrl: 'http://localhost:5173/',
    requestId: 'r1',
    method: 'GET',
    url: 'http://localhost:5173/api/items',
    resourceType: 'Fetch',
    state: 'failed',
    status: null,
    statusText: '',
    protocol: null,
    mimeType: null,
    requestHeaders: {},
    responseHeaders: {},
    initiator,
    timing: null,
    fromCache: false,
    fromServiceWorker: false,
    encodedSize: null,
    hasPostData: false,
    failure: {
      errorText: 'net::ERR_CONNECTION_REFUSED',
      canceled: false,
      blockedReason: null,
      corsError: null,
    },
    redirects: [],
    documentUrl: 'http://localhost:5173/',
    target,
  };
}

const f = (url: string, line: number, column = 1, functionName = ''): CaptureStackFrame => ({
  functionName,
  url,
  line,
  column,
});

/** App code in src/App.tsx (lines shifted by 100), React in node_modules, anything else unknown. */
const locator: FrameLocator = async (url, line, column) => {
  if (url.includes('/src/App.tsx')) {
    return { path: 'src/App.tsx', line: line - 100, column, name: 'handleClick', library: false };
  }
  if (url.includes('react-dom')) {
    return {
      path: 'node_modules/react-dom/cjs/react-dom.js',
      line,
      column,
      name: null,
      library: true,
    };
  }
  return null;
};

describe('mapRecordFrames', () => {
  it('maps console stack frames to worktree files and leaves the rest as they were', async () => {
    const rec = consoleRec([
      f('http://localhost:5173/src/App.tsx?t=1', 142, 17, 'onClick'),
      f('http://localhost:5173/node_modules/.vite/deps/react-dom.js', 9000, 3),
      f('https://cdn.example.com/lib.js', 1, 50),
    ]);
    const { records, unmapped } = await mapRecordFrames([rec], locator);
    const stack = records[0].stack!;
    expect(stack[0].source).toEqual({
      path: 'src/App.tsx',
      line: 42,
      column: 17,
      name: 'handleClick',
    });
    expect(stack[0].library).toBeUndefined();
    expect(stack[1].library).toBe(true);
    expect(stack[2]).toEqual(rec.stack![2]);
    expect(unmapped).toBe(0);
    // The input is not changed.
    expect(rec.stack![0].source).toBeUndefined();
  });

  it("maps an exception's own position when it has no stack, and async parent frames", async () => {
    const { records } = await mapRecordFrames(
      [
        exceptionRec({ url: 'http://localhost:5173/src/App.tsx', line: 110, column: 5 }),
        exceptionRec({
          id: 9,
          stack: [
            f('http://localhost:5173/src/App.tsx', 101, 1, 'inner'),
            {
              ...f('http://localhost:5173/src/App.tsx', 120, 1, 'load'),
              asyncBoundary: 'Promise.then',
            },
          ],
        }),
      ],
      locator,
    );
    expect(records[0].source).toEqual({
      path: 'src/App.tsx',
      line: 10,
      column: 5,
      name: 'handleClick',
    });
    expect(records[1].stack![1]).toMatchObject({
      asyncBoundary: 'Promise.then',
      source: { path: 'src/App.tsx', line: 20 },
    });
  });

  it("maps a request initiator's stack and its parser position", async () => {
    const { records } = await mapRecordFrames(
      [
        networkRec({
          type: 'script',
          url: 'http://localhost:5173/src/App.tsx',
          line: 130,
          column: 2,
          stack: [f('http://localhost:5173/src/App.tsx', 130, 2, 'fetchItems')],
        }),
      ],
      locator,
    );
    const init = records[0].initiator!;
    expect(init.source).toMatchObject({ path: 'src/App.tsx', line: 30 });
    expect(init.stack![0].source).toMatchObject({ path: 'src/App.tsx', line: 30, column: 2 });
  });

  it('answers within the budget and counts frames whose maps are still loading', async () => {
    let release: (loc: FrameLocation) => void = () => {};
    const slow = new Promise<FrameLocation>((r) => (release = r));
    const calls: string[] = [];
    const locate: FrameLocator = (url, line, column) => {
      calls.push(url);
      return url.includes('huge') ? slow : locator(url, line, column);
    };
    const rec = consoleRec([
      f('http://localhost:5173/assets/huge.js', 1, 1),
      f('http://localhost:5173/src/App.tsx', 105, 1),
    ]);
    const r = await mapRecordFrames([rec], locate, { budgetMs: 5 });
    expect(r.unmapped).toBe(1);
    expect(r.records[0].stack![0].source).toBeUndefined();
    expect(r.records[0].stack![1].source?.line).toBe(5);
    release({ path: 'src/huge.ts', line: 1, column: 1, name: null, library: false });
    await r.settled;
    expect(calls).toHaveLength(2);
  });

  it('looks each position up once, and not past the cap', async () => {
    const seen: string[] = [];
    const locate: FrameLocator = async (url, line) => {
      seen.push(`${url}:${line}`);
      return null;
    };
    const frames = [f('http://a/x.js', 1), f('http://a/x.js', 1), f('http://a/x.js', 2)];
    const r = await mapRecordFrames([consoleRec(frames), consoleRec(frames, 2)], locate, {
      maxPositions: 1,
    });
    expect(seen).toHaveLength(1);
    expect(r.unmapped).toBe(1);
  });

  it('keeps capped positions out of pending, and fills the cap from the newest records', async () => {
    const seen: string[] = [];
    const locate: FrameLocator = async (url, line) => {
      seen.push(`${url}:${line}`);
      return null;
    };
    // Newest first, as the Problems drawer lists them.
    const r = await mapRecordFrames(
      [consoleRec([f('http://a/new.js', 1)], 5), consoleRec([f('http://a/old.js', 1)], 1)],
      locate,
      { maxPositions: 1 },
    );
    expect(seen).toEqual(['http://a/new.js:1']);
    expect(r.unmapped).toBe(1);
    expect(r.pending).toBe(0);
  });

  it('never looks up frames with no web URL', async () => {
    const seen: string[] = [];
    await mapRecordFrames(
      [consoleRec([f('', 1), f('chrome-extension://abc/x.js', 3)])],
      async (url) => {
        seen.push(url);
        return null;
      },
    );
    expect(seen).toEqual([]);
  });

  it('keeps a read alive when a lookup throws', async () => {
    const r = await mapRecordFrames([consoleRec([f('http://a/x.js', 1)])], () =>
      Promise.reject(new Error('gone')),
    );
    expect(r.records[0].stack![0].source).toBeUndefined();
    expect(r.unmapped).toBe(0);
  });
});

describe('frame formatting', () => {
  const mapped: CaptureStackFrame = {
    ...f('http://localhost:5173/src/App.tsx?t=1', 142, 17, 'onClick'),
    source: { path: 'src/App.tsx', line: 42, column: 17, name: 'handleClick' },
  };
  const lib = (n: number): CaptureStackFrame => ({
    ...f(`http://localhost:5173/node_modules/react-dom.js`, n),
    library: true,
  });

  it('shows the worktree location for mapped frames and the URL otherwise', () => {
    expect(formatFrame(mapped)).toBe('handleClick (src/App.tsx:42:17)');
    expect(formatFrame(f('https://cdn.example.com/lib.js', 1, 50, 'go'))).toBe(
      'go (https://cdn.example.com/lib.js:1:50)',
    );
    expect(formatFrame(f('', 3, 4))).toBe('<anonymous>:3:4');
  });

  it('picks the first user-code frame as the top', () => {
    expect(topUserFrame([lib(1), lib(2), mapped])).toBe(mapped);
    expect(topUserFrame([lib(1)])).toEqual(lib(1));
    expect(topUserFrame(null)).toBeNull();
  });

  it('collapses runs of library frames and marks async boundaries', () => {
    const lines = stackLines(
      [lib(1), lib(2), mapped, { ...lib(3), asyncBoundary: 'setTimeout' }, mapped],
      6,
      '',
    );
    expect(lines).toEqual([
      '… 2 library frames',
      'at handleClick (src/App.tsx:42:17)',
      '-- async: setTimeout --',
      '… 1 library frame',
      'at handleClick (src/App.tsx:42:17)',
    ]);
  });

  it('shows library frames when there is nothing else, and says how many were cut', () => {
    expect(stackLines([lib(1), lib(2), lib(3)], 2, '')).toEqual([
      'at http://localhost:5173/node_modules/react-dom.js:1:1',
      'at http://localhost:5173/node_modules/react-dom.js:2:1',
      '… 1 more',
    ]);
  });
});

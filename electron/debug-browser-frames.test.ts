import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createFrameMapper,
  SCRIPT_CHECK_FRESH_MS,
  sourceMappingUrlOf,
} from './debug-browser-frames.js';
import { createProblemsDrawer, type ProblemsView } from './debug-browser-problems.js';
import { clearSourceMapCache } from './debug-browser-sources.js';
import { createDevtoolsRouter } from './debug-browser-control.js';
import type {
  CaptureStackFrame,
  ConsoleRecord,
  ExceptionRecord,
} from '../shared/utils/devtoolsCapture.js';
import type { DevtoolsResult } from '../shared/utils/devtoolsTool.js';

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
/** Absolute segments [genCol, src, line, col] per generated line. */
function encodeMappings(lines: Array<Array<[number, number, number, number]>>): string {
  let src = 0;
  let line = 0;
  let col = 0;
  return lines
    .map((segs) => {
      let gen = 0;
      return segs
        .map((s) => {
          const out = vlq(s[0] - gen) + vlq(s[1] - src) + vlq(s[2] - line) + vlq(s[3] - col);
          [gen, src, line, col] = s;
          return out;
        })
        .join(',');
    })
    .join(';');
}

const inlineMap = (map: object) =>
  `data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}`;

/** Built so the test file itself carries no map comment for the test runner to follow. */
const MAP_COMMENT = ['//#', 'sourceMappingURL='].join(' ');

const ROOT = '/work';
const FILES = ['src/App.tsx', 'src/index.js', 'public/plain.js'];

/** The worktree holding FILES, resolved the way the editor bridge would. */
async function resolvePath(root: string, requested: string) {
  const rel = requested.startsWith(`${root}/`)
    ? requested.slice(root.length + 1)
    : requested.startsWith('/')
      ? null
      : requested;
  return rel && FILES.includes(rel)
    ? { ok: true as const, path: `${root}/${rel}`, relative: rel }
    : { ok: false as const, error: 'not in the worktree' };
}

/**
 * Scripts the page can load, by URL. A Vite module with an inline map, a
 * webpack bundle with a separate map, a plain worktree file with no map, a
 * script whose map is missing, a bundle of sources outside the folder, and a
 * third-party script.
 */
function site() {
  const vite = [
    'import { x } from "/node_modules/.vite/deps/react.js";',
    'export function App() { boom(); }',
    `${MAP_COMMENT}${inlineMap({
      version: 3,
      sources: ['/src/App.tsx'],
      mappings: encodeMappings([[[0, 0, 0, 0]], [[24, 0, 41, 4]]]),
    })}`,
  ].join('\n');
  const webpackMap = JSON.stringify({
    version: 3,
    sources: ['webpack://app/./src/index.js', 'webpack://app/./node_modules/react/index.js'],
    mappings: encodeMappings([
      [
        [0, 1, 0, 0],
        [10, 0, 9, 2],
      ],
    ]),
  });
  const texts: Record<string, string> = {
    'http://localhost:5173/src/App.tsx?t=1': vite,
    'http://localhost:3000/static/js/main.js': 'a();b();\n//# sourceMappingURL=main.js.map',
    'http://localhost:3000/static/js/main.js.map': webpackMap,
    'http://localhost:3000/public/plain.js': 'one();\ntwo();',
    'http://localhost:3000/static/js/nomap.js': 'x();\n//# sourceMappingURL=nomap.js.map',
    'http://localhost:3000/static/js/outside.js': `y();\n${MAP_COMMENT}${inlineMap({
      version: 3,
      sources: ['/elsewhere/lib.ts'],
      mappings: encodeMappings([[[0, 0, 4, 0]]]),
    })}`,
    'https://cdn.example.com/widget.js': 'w();',
  };
  const loadText = vi.fn(async (_tab: number, url: string) => texts[url] ?? null);
  return { texts, loadText };
}

function mapper(opts: { tabUrl?: string; nav?: { mark: number } } = {}) {
  const s = site();
  const nav = opts.nav ?? { mark: 1 };
  const clock = { now: 1_000_000 };
  const m = createFrameMapper({
    capture: {
      command: vi.fn(),
      query: () => ({ lastId: nav.mark }),
    },
    worktree: () => ROOT,
    tabUrl: () => opts.tabUrl ?? 'http://localhost:5173/',
    resolvePath,
    loadText: s.loadText,
    now: () => clock.now,
  });
  /** Past the window in which a finished script check is reused. */
  const later = () => (clock.now += SCRIPT_CHECK_FRESH_MS + 1);
  return { m, ...s, nav, later };
}

const frame = (url: string, line: number, column = 1, functionName = ''): CaptureStackFrame => ({
  functionName,
  url,
  line,
  column,
});

function consoleRec(stack: CaptureStackFrame[]): ConsoleRecord {
  return {
    kind: 'console',
    id: 1,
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
    target: { sessionId: null, type: 'page', url: 'http://localhost:5173/' },
  };
}

beforeEach(() => clearSourceMapCache());

describe('sourceMappingUrlOf', () => {
  it('reads the last sourceMappingURL comment at the end of a script', () => {
    expect(sourceMappingUrlOf('a();\n//# sourceMappingURL=a.js.map\n')).toBe('a.js.map');
    expect(
      sourceMappingUrlOf('//# sourceMappingURL=old.map\nb();\n//@ sourceMappingURL=b.map'),
    ).toBe('b.map');
    expect(sourceMappingUrlOf('c();\n/*# sourceMappingURL=c.map */')).toBe('c.map');
    expect(sourceMappingUrlOf('const s = "sourceMappingURL=no";')).toBe('');
  });
});

describe('frame mapper', () => {
  it('maps a Vite module through its inline map to a worktree file', async () => {
    const { m } = mapper();
    const loc = await m.locator(1)('http://localhost:5173/src/App.tsx?t=1', 2, 25);
    expect(loc).toEqual({
      path: 'src/App.tsx',
      line: 42,
      column: 5,
      name: null,
      library: false,
    });
  });

  it('loads a separate webpack map through the page and marks library sources', async () => {
    const { m, loadText } = mapper({ tabUrl: 'http://localhost:3000/' });
    const locate = m.locator(1);
    expect(await locate('http://localhost:3000/static/js/main.js', 1, 11)).toMatchObject({
      path: 'src/index.js',
      line: 10,
      column: 3,
      library: false,
    });
    expect(await locate('http://localhost:3000/static/js/main.js', 1, 1)).toMatchObject({
      path: null,
      library: true,
    });
    // The script and its map load once.
    expect(loadText.mock.calls.map((c) => c[1])).toEqual([
      'http://localhost:3000/static/js/main.js',
      'http://localhost:3000/static/js/main.js.map',
    ]);
  });

  it('maps a plain worktree file with no map line for line', async () => {
    const { m } = mapper({ tabUrl: 'http://localhost:3000/' });
    expect(await m.locator(1)('http://localhost:3000/public/plain.js', 2, 3)).toMatchObject({
      path: 'public/plain.js',
      line: 2,
      column: 3,
    });
  });

  it('keeps the URL when the map is missing or its sources are outside the folder', async () => {
    const { m } = mapper({ tabUrl: 'http://localhost:3000/' });
    const locate = m.locator(1);
    expect(await locate('http://localhost:3000/static/js/nomap.js', 1, 1)).toMatchObject({
      path: null,
    });
    expect(await locate('http://localhost:3000/static/js/outside.js', 1, 1)).toMatchObject({
      path: null,
      library: true,
    });
  });

  it('never loads a third-party script', async () => {
    const { m, loadText } = mapper();
    expect(await m.locator(1)('https://cdn.example.com/widget.js', 1, 1)).toBeNull();
    expect(loadText).not.toHaveBeenCalled();
  });

  it('loads scripts on the tab’s own origin even off loopback', async () => {
    const { m, loadText, texts } = mapper({ tabUrl: 'https://staging.example.com/app' });
    texts['https://staging.example.com/src/App.tsx?t=1'] =
      texts['http://localhost:5173/src/App.tsx?t=1'];
    expect(await m.locator(1)('https://staging.example.com/src/App.tsx?t=1', 2, 25)).toMatchObject({
      path: 'src/App.tsx',
      line: 42,
    });
    expect(loadText).toHaveBeenCalledTimes(1);
  });

  it('tries a failed script load again on the next read', async () => {
    const { m, loadText, texts, later } = mapper();
    const url = 'http://localhost:5173/src/late.js';
    expect(await m.locator(1)(url, 1, 1)).toBeNull();
    texts[url] = 'late();';
    FILES.push('src/late.js');
    try {
      later();
      expect(await m.locator(1)(url, 1, 1)).toMatchObject({ path: 'src/late.js' });
      expect(loadText).toHaveBeenCalledTimes(2);
    } finally {
      FILES.pop();
    }
  });

  it('checks a script once for every read and frame that asks while it runs or is fresh', async () => {
    const { m, loadText, later } = mapper();
    const url = 'http://localhost:5173/src/App.tsx?t=1';
    // Several frames of one read and a second read, all while the check runs.
    await Promise.all([
      m.locator(1)(url, 2, 25),
      m.locator(1)(url, 1, 1),
      m.locator(1)(url, 2, 30),
    ]);
    expect(loadText).toHaveBeenCalledTimes(1);
    // A read just after it finished reuses it.
    await m.locator(1)(url, 2, 25);
    expect(loadText).toHaveBeenCalledTimes(1);
    later();
    await m.locator(1)(url, 2, 25);
    expect(loadText).toHaveBeenCalledTimes(2);
  });

  it('follows a script replaced at the same URL without a navigation', async () => {
    const { m, loadText, texts, nav, later } = mapper();
    const url = 'http://localhost:5173/src/App.tsx?t=1';
    const build = (line: number) =>
      `boom();\n${MAP_COMMENT}${inlineMap({
        version: 3,
        sources: ['/src/App.tsx'],
        mappings: encodeMappings([[[0, 0, line, 0]]]),
      })}`;
    texts[url] = build(0);
    expect(await m.locator(1)(url, 1, 1)).toMatchObject({ path: 'src/App.tsx', line: 1 });
    // Rebuilt in place: same URL, new map, the navigation mark unchanged.
    texts[url] = build(10);
    expect(nav.mark).toBe(1);
    later();
    expect(await m.locator(1)(url, 1, 1)).toMatchObject({ path: 'src/App.tsx', line: 11 });
    expect(loadText).toHaveBeenCalledTimes(2);
    // Unchanged content keeps the parsed map.
    later();
    expect(await m.locator(1)(url, 1, 1)).toMatchObject({ line: 11 });
    expect(loadText).toHaveBeenCalledTimes(3);
  });

  it('answers from the map it has while a slow re-check runs, and reports a change it finds', async () => {
    const s = site();
    const url = 'http://localhost:5173/src/App.tsx?t=1';
    const clock = { now: 0 };
    let delay = 0;
    const changed = vi.fn();
    const m = createFrameMapper({
      capture: { command: vi.fn(), query: () => ({ lastId: 1 }) },
      worktree: () => ROOT,
      tabUrl: () => 'http://localhost:5173/',
      resolvePath,
      now: () => clock.now,
      onScriptChanged: changed,
      loadText: (tab, u) =>
        new Promise((resolve) => setTimeout(() => resolve(s.loadText(tab, u)), delay)),
    });
    expect(await m.locator(1)(url, 2, 25)).toMatchObject({ line: 42 });
    // Rebuilt on a slow server: the read does not wait for the whole check.
    const rebuilt = s.texts[url].replace('boom();', 'boom(); ');
    s.texts[url] = rebuilt;
    delay = 1000;
    clock.now += SCRIPT_CHECK_FRESH_MS + 1;
    const started = Date.now();
    expect(await m.locator(1)(url, 2, 25)).toMatchObject({ line: 42 });
    expect(Date.now() - started).toBeLessThan(900);
    expect(changed).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(1), { timeout: 2000 });
  });

  it('keeps a busy tab mapped past the script cap, dropping the least recently used', async () => {
    const loadText = vi.fn(async () => 'x();');
    FILES.push(...Array.from({ length: 501 }, (_, i) => `gen/s${i}.js`));
    try {
      const m = createFrameMapper({
        capture: { command: vi.fn(), query: () => ({ lastId: 1 }) },
        worktree: () => ROOT,
        tabUrl: () => 'http://localhost:5173/',
        resolvePath,
        now: () => 0,
        loadText,
      });
      const url = (i: number) => `http://localhost:5173/gen/s${i}.js`;
      for (let i = 0; i < 501; i++) await m.locator(1)(url(i), 1, 1);
      expect(loadText).toHaveBeenCalledTimes(501);
      // Still fresh: the newest script is not loaded again, the oldest was dropped.
      expect(await m.locator(1)(url(500), 1, 1)).toMatchObject({ path: 'gen/s500.js' });
      expect(loadText).toHaveBeenCalledTimes(501);
      expect(await m.locator(1)(url(0), 1, 1)).toMatchObject({ path: 'gen/s0.js' });
      expect(loadText).toHaveBeenCalledTimes(502);
    } finally {
      FILES.splice(FILES.length - 501, 501);
    }
  });

  it('loads a map again after it failed, though the script did not change', async () => {
    const { m, loadText, texts, later } = mapper({ tabUrl: 'http://localhost:3000/' });
    const script = 'http://localhost:3000/static/js/main.js';
    const mapUrl = 'http://localhost:3000/static/js/main.js.map';
    const map = texts[mapUrl];
    delete texts[mapUrl];
    // The dev server is restarting: the script loads, its map does not.
    expect(await m.locator(1)(script, 1, 11)).toMatchObject({ path: null });
    texts[mapUrl] = map;
    // Within the retry window the miss stands, without loading again.
    expect(await m.locator(1)(script, 1, 11)).toMatchObject({ path: null });
    expect(loadText.mock.calls.filter((c) => c[1] === mapUrl)).toHaveLength(1);
    later();
    expect(await m.locator(1)(script, 1, 11)).toMatchObject({ path: 'src/index.js', line: 10 });
    expect(loadText.mock.calls.filter((c) => c[1] === mapUrl)).toHaveLength(2);
  });

  it('maps nothing without a worktree', async () => {
    const s = site();
    const m = createFrameMapper({
      capture: { command: vi.fn(), query: () => ({ lastId: 0 }) },
      worktree: () => null,
      tabUrl: () => 'http://localhost:5173/',
      loadText: s.loadText,
    });
    expect(await m.locator(1)('http://localhost:5173/src/App.tsx?t=1', 2, 25)).toBeNull();
  });

  it('maps whole records for a read', async () => {
    const { m } = mapper();
    const r = await m.map(1, [
      consoleRec([
        frame('http://localhost:5173/node_modules/.vite/deps/react-dom.js', 50, 1),
        frame('http://localhost:5173/src/App.tsx?t=1', 2, 25, 'App'),
      ]),
    ]);
    expect(r.records[0].stack![1].source).toEqual({
      path: 'src/App.tsx',
      line: 42,
      column: 5,
      name: null,
    });
  });
});

describe('the Problems drawer on a slow dev server', () => {
  it('shows the mapped frame once a load slower than its budget finishes, without loading again', async () => {
    const s = site();
    const url = 'http://localhost:5173/src/App.tsx?t=1';
    const loadText = vi.fn(
      (tab: number, u: string) =>
        new Promise<string | null>((resolve) => setTimeout(() => resolve(s.loadText(tab, u)), 200)),
    );
    const m = createFrameMapper({
      capture: { command: vi.fn(), query: () => ({ lastId: 1 }) },
      worktree: () => ROOT,
      tabUrl: () => 'http://localhost:5173/',
      resolvePath,
      loadText,
    });
    const views: ProblemsView[] = [];
    const drawer = createProblemsDrawer({
      capture: {
        query: (_tab, buffer) => ({
          records: buffer === 'console' ? [consoleRec([frame(url, 2, 25, 'App')])] : [],
        }),
        onChanged: () => () => {},
      },
      frames: m,
      activeTab: () => 1,
      send: (v) => views.push(v),
      onOpenChange: () => {},
      openFile: async () => ({ ok: true }),
      copyText: () => {},
    });
    try {
      drawer.toggle(true);
      const deadline = Date.now() + 3000;
      while (!views.at(-1)?.rows[0]?.frame?.path && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(views.at(-1)!.rows[0].frame).toMatchObject({ path: 'src/App.tsx', line: 42 });
      // The first draw missed the budget; the redraw used the finished check.
      expect(views[0].rows[0].frame!.path).toBeNull();
      expect(loadText).toHaveBeenCalledTimes(1);
      // And it stops there.
      const drawn = views.length;
      await new Promise((r) => setTimeout(r, 500));
      expect(views.length).toBe(drawn);
    } finally {
      drawer.dispose();
    }
  });
});

describe('devtools reads through the router', () => {
  const exception: ExceptionRecord = {
    kind: 'exception',
    id: 7,
    ts: 0,
    pageUrl: 'http://localhost:5173/',
    type: 'uncaught',
    message: 'boom',
    stack: [frame('http://localhost:5173/src/App.tsx?t=1', 2, 25, 'App')],
    url: null,
    line: null,
    column: null,
    handledLater: false,
    contextOrigin: 'http://localhost:5173',
    target: { sessionId: null, type: 'page', url: 'http://localhost:5173/' },
  };
  const tab = {
    id: 1,
    url: 'http://localhost:5173/',
    title: '',
    active: true,
    loading: false,
    capture: null,
  };

  it('returns errors with their frames in worktree terms', async () => {
    const { m } = mapper();
    const read: DevtoolsResult = {
      ok: true,
      tab,
      data: { op: 'errors', records: [exception], total: 1, dropped: 0, lastId: 7 },
    };
    const router = createDevtoolsRouter({
      inspector: { run: vi.fn(async () => read) },
      resolve: () => ({ browser: {} as never, control: null, frames: m, folder: ROOT }),
    });
    const r = await router.run({
      sessionId: 's1',
      hubUrl: null,
      action: { op: 'errors' } as never,
    });
    expect(r.ok && r.data.op === 'errors' && r.data.records[0]).toMatchObject({
      stack: [{ source: { path: 'src/App.tsx', line: 42 } }],
    });
  });

  it('counts frames not mapped in time instead of waiting for them', async () => {
    const read: DevtoolsResult = {
      ok: true,
      tab,
      data: { op: 'errors', records: [exception], total: 1, dropped: 0, lastId: 7 },
    };
    const slow = {
      map: vi.fn(async (_tab: number, records: readonly unknown[]) => ({
        records,
        unmapped: 1,
        pending: 1,
        settled: Promise.resolve(),
      })),
    };
    const router = createDevtoolsRouter({
      inspector: { run: vi.fn(async () => read) },
      resolve: () => ({ browser: {} as never, control: null, frames: slow as never, folder: ROOT }),
    });
    const r = await router.run({
      sessionId: 's1',
      hubUrl: null,
      action: { op: 'errors' } as never,
    });
    expect(r.ok && r.data.op === 'errors' && r.data.framesUnmapped).toBe(1);
  });

  it('answers the read unmapped when mapping fails', async () => {
    const read: DevtoolsResult = {
      ok: true,
      tab,
      data: { op: 'errors', records: [exception], total: 1, dropped: 0, lastId: 7 },
    };
    const router = createDevtoolsRouter({
      inspector: { run: vi.fn(async () => read) },
      resolve: () => ({
        browser: {} as never,
        control: null,
        frames: { map: () => Promise.reject(new Error('x')) } as never,
        folder: ROOT,
      }),
    });
    expect(
      await router.run({ sessionId: 's1', hubUrl: null, action: { op: 'errors' } as never }),
    ).toEqual(read);
  });
});

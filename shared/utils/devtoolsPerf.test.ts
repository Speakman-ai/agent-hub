import { describe, expect, it } from 'vitest';
import {
  buildCoverageSummary,
  buildTraceSummary,
  createHeapSnapshotSummarizer,
  compareHeapSnapshots,
  type HeapCompareBasis,
  createTraceEventParser,
  cssSheetUnusedBytes,
  jsScriptUnusedBytes,
  summarizeHeapSnapshotText,
  summarizeTraceText,
  type TraceEvent,
} from './devtoolsPerf.js';

// ------------------------------------------------------------------ traces

const PID = 10;
const TID = 1;
const BROWSER = 1;
const NAV_TS = 1_000_000; // µs
const ms = (n: number) => NAV_TS + n * 1000;

/**
 * A page load: navigation at 0 ms, first byte at 40 ms, FCP 300, LCP 900
 * (an image), DCL 500, load 1200, two long tasks (120 ms and 70 ms) and one
 * short one, layout shifts in two windows, and CPU samples inside the tasks.
 */
function pageLoadTrace(): TraceEvent[] {
  const ev: TraceEvent[] = [
    { ph: 'M', name: 'thread_name', pid: PID, tid: TID, ts: 0, args: { name: 'CrRendererMain' } },
    { ph: 'M', name: 'thread_name', pid: 99, tid: 7, ts: 0, args: { name: 'CrRendererMain' } },
    {
      ph: 'I',
      name: 'TracingStartedInBrowser',
      pid: BROWSER,
      tid: 1,
      ts: NAV_TS - 50_000,
      args: { data: { frames: [{ frame: 'F1', url: 'http://localhost:5173/', processId: PID }] } },
    },
    {
      ph: 'R',
      name: 'navigationStart',
      cat: 'blink.user_timing',
      pid: PID,
      tid: TID,
      ts: NAV_TS,
      args: {
        frame: 'F1',
        data: { documentLoaderURL: 'http://localhost:5173/', isLoadingMainFrame: true },
      },
    },
    {
      ph: 'I',
      name: 'ResourceSendRequest',
      pid: BROWSER,
      tid: 1,
      ts: ms(1),
      args: {
        data: {
          requestId: 'R1',
          url: 'http://localhost:5173/',
          frame: 'F1',
          resourceType: 'Document',
        },
      },
    },
    {
      ph: 'I',
      name: 'ResourceReceiveResponse',
      pid: BROWSER,
      tid: 1,
      ts: ms(60),
      args: {
        data: {
          requestId: 'R1',
          timing: { requestTime: ms(2) / 1e6, receiveHeadersStart: 38, receiveHeadersEnd: 39 },
        },
      },
    },
    {
      ph: 'I',
      name: 'firstContentfulPaint',
      pid: PID,
      tid: TID,
      ts: ms(300),
      args: { frame: 'F1', data: {} },
    },
    {
      ph: 'I',
      name: 'largestContentfulPaint::Candidate',
      pid: PID,
      tid: TID,
      ts: ms(320),
      args: { frame: 'F1', data: { candidateIndex: 1, nodeId: 5, size: 1000, type: 'text' } },
    },
    {
      ph: 'I',
      name: 'largestContentfulPaint::Candidate',
      pid: PID,
      tid: TID,
      ts: ms(900),
      args: { frame: 'F1', data: { candidateIndex: 2, nodeId: 42, size: 90000, type: 'image' } },
    },
    {
      ph: 'I',
      name: 'LargestImagePaint::Candidate',
      pid: PID,
      tid: TID,
      ts: ms(900),
      args: { data: { DOMNodeId: 42, imageUrl: 'http://localhost:5173/hero.jpg' } },
    },
    {
      ph: 'I',
      name: 'MarkDOMContent',
      pid: PID,
      tid: TID,
      ts: ms(500),
      args: { data: { frame: 'F1' } },
    },
    {
      ph: 'I',
      name: 'MarkLoad',
      pid: PID,
      tid: TID,
      ts: ms(1200),
      args: { data: { frame: 'F1' } },
    },
    // Window 1: 0.1 + 0.05 (gap < 1 s). Window 2 after a 2 s gap: 0.2. One with input: ignored.
    shift(400, 0.1, [{ node_id: 7, old_rect: [0, 0, 100, 20], new_rect: [0, 120, 100, 20] }]),
    shift(800, 0.05, [{ node_id: 8 }]),
    shift(1000, 0.5, [], true),
    shift(3000, 0.2, [{ node_id: 9 }]),
    // Main thread: tasks with children.
    x('RunTask', 100, 120),
    x('FunctionCall', 105, 100),
    x('Layout', 210, 10),
    x('RunTask', 600, 70),
    x('EvaluateScript', 600, 60),
    x('Paint', 662, 5),
    x('RunTask', 1300, 20),
    x('UpdateLayoutTree', 1301, 10),
    // Another renderer's tasks are not this page's.
    { ph: 'X', name: 'RunTask', pid: 99, tid: 7, ts: ms(100), dur: 500_000 },
    // CPU samples: 1 ms apart from 100 ms to 220 ms (task 1) and 600-670 (task 2).
    {
      ph: 'P',
      name: 'Profile',
      id: '0x1',
      pid: PID,
      tid: TID,
      ts: ms(0),
      args: { data: { startTime: ms(0) } },
    },
  ];
  const nodes = [
    { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1, columnNumber: -1 } },
    {
      id: 2,
      parent: 1,
      callFrame: {
        functionName: 'render',
        url: 'http://localhost:5173/src/App.tsx',
        lineNumber: 41,
        columnNumber: 4,
      },
    },
    {
      id: 3,
      parent: 2,
      callFrame: {
        functionName: 'diff',
        url: 'http://localhost:5173/src/vdom.js',
        lineNumber: 9,
        columnNumber: 0,
      },
    },
    {
      id: 4,
      parent: 1,
      callFrame: {
        functionName: 'boot',
        url: 'http://localhost:5173/main.js',
        lineNumber: 0,
        columnNumber: 10,
      },
    },
    {
      id: 5,
      parent: 1,
      callFrame: { functionName: '(idle)', url: '', lineNumber: -1, columnNumber: -1 },
    },
  ];
  const samples: number[] = [];
  const deltas: number[] = [];
  let t = 0; // ms since profile start
  const at = (when: number, node: number) => {
    deltas.push((when - t) * 1000);
    t = when;
    samples.push(node);
  };
  for (let m = 100; m < 220; m++) at(m, m < 180 ? 3 : 2); // diff 80 ms, render 40 ms
  for (let m = 600; m < 670; m++) at(m, 4);
  at(670, 5);
  ev.push({
    ph: 'P',
    name: 'ProfileChunk',
    id: '0x1',
    pid: PID,
    tid: 3,
    ts: ms(700),
    args: { data: { cpuProfile: { nodes, samples }, timeDeltas: deltas } },
  });
  return ev;

  function x(name: string, start: number, dur: number): TraceEvent {
    return { ph: 'X', name, pid: PID, tid: TID, ts: ms(start), dur: dur * 1000 };
  }
  function shift(at: number, score: number, impacted: unknown[], input = false): TraceEvent {
    return {
      ph: 'I',
      name: 'LayoutShift',
      pid: PID,
      tid: TID,
      ts: ms(at),
      args: {
        frame: 'F1',
        data: {
          weighted_score_delta: score,
          score,
          had_recent_input: input,
          impacted_nodes: impacted,
        },
      },
    };
  }
}

describe('trace summary', () => {
  const s = buildTraceSummary(pageLoadTrace());

  it('reports load timings from navigation start', () => {
    expect(s.origin).toBe('navigation');
    expect(s.navigation).toEqual({ url: 'http://localhost:5173/', count: 1 });
    expect(s.timings).toEqual({ ttfb: 40, domContentLoaded: 500, load: 1200, fcp: 300 });
  });

  it('takes the last LCP candidate with its image', () => {
    expect(s.lcp).toEqual({
      ms: 900,
      type: 'image',
      size: 90000,
      nodeId: 42,
      url: 'http://localhost:5173/hero.jpg',
    });
  });

  it('an invalidate clears the LCP candidate', () => {
    const ev = pageLoadTrace();
    ev.push({
      ph: 'I',
      name: 'largestContentfulPaint::Invalidate',
      pid: PID,
      tid: TID,
      ts: ms(950),
      args: { frame: 'F1' },
    });
    expect(buildTraceSummary(ev).lcp).toBeNull();
  });

  it('computes CLS as the largest session window, ignoring shifts after input', () => {
    expect(s.cls.score).toBeCloseTo(0.2, 5);
    expect(s.cls.shifts).toBe(3);
    expect(s.cls.windows).toBe(2);
    expect(s.cls.largest[0]).toMatchObject({ atMs: 3000, score: 0.2, nodes: [{ nodeId: 9 }] });
    expect(s.cls.largest[1].nodes[0]).toEqual({
      nodeId: 7,
      from: [0, 0, 100, 20],
      to: [0, 120, 100, 20],
    });
  });

  it('finds long tasks on the page main thread with their top functions by self time', () => {
    expect(s.notes.mainThreadFound).toBe(true);
    expect(s.longTasks.count).toBe(2);
    expect(s.longTasks.totalMs).toBe(190);
    // TBT counts tasks after FCP (300 ms): only the 70 ms one, 20 ms over.
    expect(s.longTasks.tbtFrom).toBe('fcp');
    expect(s.longTasks.tbtMs).toBe(20);
    const [first, second] = s.longTasks.top;
    expect(first).toMatchObject({ atMs: 100, durMs: 120 });
    expect(first.functions.map((f) => [f.name, f.selfMs])).toEqual([
      ['diff', 80],
      ['render', 40],
    ]);
    expect(first.functions[1]).toMatchObject({
      url: 'http://localhost:5173/src/App.tsx',
      line: 42,
      column: 5,
    });
    expect(second.functions).toEqual([
      { name: 'boot', url: 'http://localhost:5173/main.js', line: 1, column: 11, selfMs: 70 },
    ]);
  });

  it('splits main-thread time by category using self time', () => {
    expect(s.mainThread).toEqual({
      scripting: 160,
      rendering: 20,
      painting: 5,
      loading: 0,
      other: 25,
      totalMs: 210,
    });
  });

  it('counts blocking time over the whole recording when there is no FCP', () => {
    const ev = pageLoadTrace().filter((e) => e.name !== 'firstContentfulPaint');
    const r = buildTraceSummary(ev);
    expect(r.longTasks.tbtFrom).toBe('recording');
    expect(r.longTasks.tbtMs).toBe(90);
  });

  it('without a navigation, times count from the start of the recording', () => {
    const ev = pageLoadTrace().filter((e) => e.name !== 'navigationStart');
    const r = buildTraceSummary(ev);
    expect(r.origin).toBe('recording');
    expect(r.navigation).toBeNull();
    expect(r.timings.ttfb).toBeNull();
  });

  it('parses a trace file in arbitrary chunks, object and bare-array forms', () => {
    const events = pageLoadTrace();
    // A string with braces, brackets and an escaped quote must not confuse the splitter.
    events.push({ ph: 'I', name: 'Note', pid: PID, tid: TID, ts: ms(5), args: { s: '{"]}[\\"' } });
    const text = JSON.stringify({ traceEvents: events, metadata: { 'trace-config': '{}' } });
    const chunks: string[] = [];
    for (let i = 0; i < text.length; i += 7) chunks.push(text.slice(i, i + 7));
    const fromChunks = summarizeTraceText(chunks);
    expect(fromChunks.notes.events).toBe(events.length);
    expect(fromChunks.timings).toEqual(s.timings);
    expect(fromChunks.longTasks).toEqual(s.longTasks);

    const seen: TraceEvent[] = [];
    const p = createTraceEventParser((e) => seen.push(e));
    const bare = JSON.stringify(events);
    p.write(bare.slice(0, 100));
    p.write(bare.slice(100));
    expect(seen).toHaveLength(events.length);
    expect(seen.at(-1)?.args.s).toBe('{"]}[\\"');
  });
});

// -------------------------------------------------------------------- heap

const NODE_FIELDS = [
  'type',
  'name',
  'id',
  'self_size',
  'edge_count',
  'trace_node_id',
  'detachedness',
];
const NODE_TYPES = [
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
  'concatenated string',
  'sliced string',
  'symbol',
  'bigint',
  'object shape',
];
const EDGE_TYPES = ['context', 'element', 'property', 'internal', 'hidden', 'shortcut', 'weak'];
const T = Object.fromEntries(NODE_TYPES.map((t, i) => [t, i]));
const E = Object.fromEntries(EDGE_TYPES.map((t, i) => [t, i]));

interface FixNode {
  type: string;
  name: string;
  self: number;
  detached?: boolean;
  /** Object id; by default its position. */
  id?: number;
  edges?: Array<{ type: string; name: string | number; to: number }>;
}

/** Serialize nodes (index 0 is the root) as a V8 heap snapshot. */
function snapshotText(nodes: FixNode[]): string {
  const strings: string[] = [''];
  const sid = (s: string) => {
    let i = strings.indexOf(s);
    if (i < 0) i = strings.push(s) - 1;
    return i;
  };
  const nodeArr: number[] = [];
  const edgeArr: number[] = [];
  nodes.forEach((n, i) => {
    const edges = n.edges ?? [];
    nodeArr.push(
      T[n.type],
      sid(n.name),
      n.id ?? i * 2 + 1,
      n.self,
      edges.length,
      0,
      n.detached ? 2 : 1,
    );
    for (const e of edges) {
      const name =
        e.type === 'element' || e.type === 'hidden' ? Number(e.name) : sid(String(e.name));
      edgeArr.push(E[e.type], name, e.to * NODE_FIELDS.length);
    }
  });
  return JSON.stringify({
    snapshot: {
      meta: {
        node_fields: NODE_FIELDS,
        node_types: [NODE_TYPES, 'string', 'number', 'number', 'number', 'number', 'number'],
        edge_fields: ['type', 'name_or_index', 'to_node'],
        edge_types: [EDGE_TYPES, 'string_or_number', 'node'],
      },
      node_count: nodes.length,
      edge_count: edgeArr.length / 3,
    },
    nodes: nodeArr,
    edges: edgeArr,
    trace_function_infos: [],
    trace_tree: [[1, 2, [3, 4]]],
    samples: [],
    locations: [],
    strings,
  });
}

/** A page that leaks two detached divs through `window.leaks` and keeps a store. */
const LEAK_PAGE: FixNode[] = [
  {
    type: 'synthetic',
    name: '',
    self: 0,
    edges: [
      { type: 'shortcut', name: 'Window', to: 1 },
      { type: 'element', name: 1, to: 2 },
    ],
  },
  {
    type: 'object',
    name: 'Window',
    self: 100,
    edges: [
      { type: 'property', name: 'leaks', to: 3 },
      { type: 'property', name: 'store', to: 4 },
    ],
  },
  { type: 'synthetic', name: '(GC roots)', self: 0, edges: [{ type: 'element', name: 0, to: 1 }] },
  {
    type: 'object',
    name: 'Array',
    self: 32,
    edges: [
      { type: 'element', name: 0, to: 5 },
      { type: 'element', name: 1, to: 6 },
    ],
  },
  {
    type: 'object',
    name: 'Store',
    self: 40,
    edges: [
      { type: 'property', name: 'items', to: 7 },
      { type: 'weak', name: 'cache', to: 8 },
    ],
  },
  { type: 'native', name: 'HTMLDivElement', self: 50, detached: true },
  {
    type: 'native',
    name: 'HTMLDivElement',
    self: 50,
    detached: true,
    edges: [{ type: 'element', name: 0, to: 11 }],
  },
  {
    type: 'array',
    name: '(object elements)',
    self: 1000,
    edges: [
      { type: 'element', name: 0, to: 9 },
      { type: 'element', name: 1, to: 10 },
    ],
  },
  { type: 'object', name: 'WeakTarget', self: 500 },
  { type: 'object', name: 'Item', self: 200 },
  { type: 'object', name: 'Item', self: 200 },
  { type: 'native', name: 'Text', self: 24, detached: true },
];

describe('heap snapshot summary', () => {
  const text = snapshotText(LEAK_PAGE);

  it('reports sizes by constructor', () => {
    const s = summarizeHeapSnapshotText([text]);
    expect(s.totalBytes).toBe(2196);
    expect(s.nodes).toBe(12);
    expect(s.retained).toBe('exact');
    expect(s.constructors.slice(0, 3)).toEqual([
      { name: '(array)', count: 1, selfBytes: 1000 },
      { name: 'WeakTarget', count: 1, selfBytes: 500 },
      { name: 'Item', count: 2, selfBytes: 400 },
    ]);
    expect(s.constructors.find((c) => c.name === 'HTMLDivElement')).toEqual({
      name: 'HTMLDivElement',
      count: 2,
      selfBytes: 100,
    });
  });

  it('ranks the largest objects by exact retained size with a retainer path', () => {
    const s = summarizeHeapSnapshotText([text]);
    expect(s.unreachable).toBe(1); // WeakTarget is only weakly held
    const byName = Object.fromEntries(s.largest.map((o) => [o.name, o]));
    expect(s.largest[0]).toMatchObject({ name: 'Window', retainedBytes: 100 + 32 + 124 + 1440 });
    expect(byName.Store).toMatchObject({ retainedBytes: 1440, selfBytes: 40, id: 9 });
    expect(byName.Store.path).toBe('Window.store → Store');
    expect(byName['(array)'].path).toBe('Window.store → Store.items → (array)');
  });

  it('reports detached DOM nodes by element type with a sample retainer path', () => {
    const s = summarizeHeapSnapshotText([text]);
    expect(s.detached.count).toBe(3);
    expect(s.detached.byType).toEqual([
      { type: 'HTMLDivElement', count: 2 },
      { type: 'Text', count: 1 },
    ]);
    expect(s.detached.samples[0]).toEqual({
      type: 'HTMLDivElement',
      id: 11,
      path: 'Window.leaks → Array[0] → HTMLDivElement',
    });
  });

  it('reads detached nodes by name in snapshots without a detachedness field', () => {
    const old = JSON.parse(text);
    const nf = old.snapshot.meta.node_fields.length;
    old.snapshot.meta.node_fields = old.snapshot.meta.node_fields.slice(0, nf - 1);
    old.snapshot.meta.node_types = old.snapshot.meta.node_types.slice(0, nf - 1);
    old.nodes = old.nodes.filter((_: number, i: number) => i % nf !== nf - 1);
    old.edges = old.edges.map((v: number, i: number) => (i % 3 === 2 ? (v / nf) * (nf - 1) : v));
    old.strings = old.strings.map((s: string) =>
      s === 'HTMLDivElement' ? 'Detached HTMLDivElement' : s,
    );
    const s = summarizeHeapSnapshotText([JSON.stringify(old)]);
    expect(s.detached.count).toBe(2);
    expect(s.detached.byType).toEqual([{ type: 'HTMLDivElement', count: 2 }]);
  });

  it('matches brute-force dominators on random graphs', () => {
    let seed = 7;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    for (let round = 0; round < 40; round++) {
      const count = 9;
      const nodes: FixNode[] = [{ type: 'synthetic', name: '', self: 0, edges: [] }];
      for (let i = 1; i <= count; i++) {
        nodes.push({
          type: 'object',
          name: `N${i}`,
          self: 1 + Math.floor(rand() * 100),
          edges: [],
        });
      }
      nodes[0].edges!.push({ type: 'property', name: 'a', to: 1 });
      for (let i = 0; i <= count; i++) {
        const k = Math.floor(rand() * 3);
        for (let j = 0; j < k; j++) {
          const to = 1 + Math.floor(rand() * count);
          nodes[i].edges!.push({ type: 'property', name: `p${j}`, to });
        }
      }
      const s = summarizeHeapSnapshotText([snapshotText(nodes)]);
      // Brute force: d dominates w when w is unreachable once d is removed.
      const reach = (skip: number) => {
        const seen = new Set<number>([0]);
        const stack = [0];
        while (stack.length) {
          const v = stack.pop()!;
          for (const e of nodes[v].edges ?? []) {
            if (e.to === skip || seen.has(e.to)) continue;
            seen.add(e.to);
            stack.push(e.to);
          }
        }
        return seen;
      };
      const all = reach(-1);
      for (const o of s.largest) {
        const idx = (o.id - 1) / 2;
        const without = reach(idx);
        let expected = 0;
        for (const w of all) if (w !== 0 && !without.has(w)) expected += nodes[w].self;
        expect(o.retainedBytes).toBe(expected);
      }
      expect(s.unreachable).toBe(nodes.length - all.size);
    }
  });

  it('parses a large snapshot from small chunks and skips retained sizes over the cap', () => {
    // A star of 50k nodes, generated and fed lazily so the text never exists whole.
    const count = 50_000;
    const strings = ['', 'Root', 'Leaf', 'x'];
    function* chunks(): Generator<string> {
      yield JSON.stringify({
        snapshot: {
          meta: {
            node_fields: NODE_FIELDS,
            node_types: [NODE_TYPES, 'string', 'number', 'number', 'number', 'number', 'number'],
            edge_fields: ['type', 'name_or_index', 'to_node'],
            edge_types: [EDGE_TYPES, 'string_or_number', 'node'],
          },
          node_count: count + 2,
          edge_count: count + 1,
        },
      }).slice(0, -1);
      yield ',"nodes":[';
      yield `${T.synthetic},0,1,0,1,0,0`;
      yield `,${T.object},1,3,64,${count},0,0`;
      for (let i = 1; i <= count; i++) yield `,${T.object},2,${i * 2 + 3},16,0,0,0`;
      yield `],"edges":[${E.element},0,${NODE_FIELDS.length}`;
      for (let i = 1; i <= count; i++) {
        yield `,${E.element},${i},${(i + 1) * NODE_FIELDS.length}`;
      }
      yield `],"strings":${JSON.stringify(strings)}}`;
    }
    const exact = createHeapSnapshotSummarizer();
    for (const c of chunks()) exact.write(c);
    const s = exact.end();
    expect(s.nodes).toBe(count + 2);
    expect(s.totalBytes).toBe(64 + count * 16);
    expect(s.retained).toBe('exact');
    expect(s.largest[0]).toMatchObject({ name: 'Root', retainedBytes: 64 + count * 16 });

    const capped = createHeapSnapshotSummarizer({ maxNodesForRetained: 1000 });
    for (const c of chunks()) capped.write(c);
    const c = capped.end();
    expect(c.retained).toBe('none');
    expect(c.retainedNote).toMatch(/over the 1000/);
    expect(c.largest).toEqual([]);
    expect(c.constructors[0]).toEqual({ name: 'Leaf', count, selfBytes: count * 16 });
  });

  it('decodes escaped strings across chunk boundaries', () => {
    const nodes: FixNode[] = [
      { type: 'synthetic', name: '', self: 0, edges: [{ type: 'property', name: 'a', to: 1 }] },
      { type: 'object', name: 'Café "Q"', self: 10 },
    ];
    const t = snapshotText(nodes);
    const parts: string[] = [];
    for (let i = 0; i < t.length; i += 3) parts.push(t.slice(i, i + 3));
    const s = summarizeHeapSnapshotText(parts);
    expect(s.constructors.map((c) => c.name)).toContain('Café "Q"');
  });

  it('rejects text that is not a heap snapshot', () => {
    expect(() => summarizeHeapSnapshotText(['{"traceEvents":[]}'])).toThrow(/heap snapshot/);
  });
});

// ---------------------------------------------------------------- coverage

describe('coverage summary', () => {
  it('counts bytes no executed block covers, innermost range winning', () => {
    const r = jsScriptUnusedBytes({
      url: 'a.js',
      functions: [
        { ranges: [{ startOffset: 0, endOffset: 1000, count: 1 }] },
        {
          functionName: 'never',
          ranges: [{ startOffset: 100, endOffset: 300, count: 0 }],
        },
        {
          functionName: 'sometimes',
          ranges: [
            { startOffset: 400, endOffset: 800, count: 3 },
            { startOffset: 500, endOffset: 600, count: 0 },
            { startOffset: 550, endOffset: 560, count: 1 },
          ],
        },
      ],
    });
    expect(r).toEqual({ total: 1000, unused: 200 + 90 });
  });

  it('counts CSS bytes outside used rules, merging overlaps', () => {
    expect(
      cssSheetUnusedBytes({ styleSheetId: 's', sourceURL: 'a.css', length: 1000 }, [
        { styleSheetId: 's', startOffset: 0, endOffset: 100, used: true },
        { styleSheetId: 's', startOffset: 50, endOffset: 150, used: true },
        { styleSheetId: 's', startOffset: 200, endOffset: 400, used: false },
      ]),
    ).toEqual({ total: 1000, unused: 850 });
  });

  it('aggregates per file, sorted by unused bytes', () => {
    const s = buildCoverageSummary(
      [
        {
          url: 'http://localhost:5173/app.js',
          functions: [{ ranges: [{ startOffset: 0, endOffset: 500, count: 1 }] }],
        },
        {
          url: 'http://localhost:5173/vendor.js',
          functions: [
            { ranges: [{ startOffset: 0, endOffset: 4000, count: 1 }] },
            { ranges: [{ startOffset: 0, endOffset: 3000, count: 0 }] },
          ],
        },
        // Two inline scripts in one document are one file.
        {
          url: 'http://localhost:5173/',
          functions: [{ ranges: [{ startOffset: 0, endOffset: 10, count: 0 }] }],
        },
        {
          url: 'http://localhost:5173/',
          functions: [{ ranges: [{ startOffset: 0, endOffset: 20, count: 1 }] }],
        },
        { url: '', functions: [{ ranges: [{ startOffset: 0, endOffset: 99, count: 1 }] }] },
      ],
      {
        sheets: [{ styleSheetId: 'c1', sourceURL: 'http://localhost:5173/site.css', length: 2000 }],
        usage: [{ styleSheetId: 'c1', startOffset: 0, endOffset: 500, used: true }],
      },
    );
    expect(s.js).toEqual({ totalBytes: 4530, unusedBytes: 3010, files: 3 });
    expect(s.css).toEqual({ totalBytes: 2000, unusedBytes: 1500, files: 1 });
    expect(s.anonymousScripts).toBe(1);
    expect(s.files.map((f) => [f.type, f.url, f.unusedBytes])).toEqual([
      ['js', 'http://localhost:5173/vendor.js', 3000],
      ['css', 'http://localhost:5173/site.css', 1500],
      ['js', 'http://localhost:5173/', 10],
      ['js', 'http://localhost:5173/app.js', 0],
    ]);
    expect(s.files[2].parts).toBe(2);
  });
});

describe('trace summary bound to the recorded tab', () => {
  /** Two tabs in one browser-wide trace: ours (F1, pid 10) and another (F2, pid 20). */
  function twoTabs(): TraceEvent[] {
    const nav = (frame: string, pid: number, url: string, ts: number): TraceEvent => ({
      ph: 'R',
      name: 'navigationStart',
      pid,
      tid: 1,
      ts,
      args: { frame, data: { documentLoaderURL: url, isLoadingMainFrame: true } },
    });
    return [
      { ph: 'M', name: 'thread_name', pid: 10, tid: 1, ts: 0, args: { name: 'CrRendererMain' } },
      { ph: 'M', name: 'thread_name', pid: 20, tid: 1, ts: 0, args: { name: 'CrRendererMain' } },
      {
        ph: 'I',
        name: 'TracingStartedInBrowser',
        pid: 1,
        tid: 1,
        ts: 1,
        args: {
          data: {
            frames: [
              { frame: 'F1', url: 'http://localhost:3000/', processId: 10 },
              { frame: 'F2', url: 'https://other.example.com/', processId: 20 },
            ],
          },
        },
      },
      nav('F2', 20, 'https://other.example.com/', 500_000),
      nav('F1', 10, 'http://localhost:3000/', 1_000_000),
      // The other tab's marks, flagged outermost main frame, must not count.
      {
        ph: 'I',
        name: 'firstContentfulPaint',
        pid: 20,
        tid: 1,
        ts: 1_050_000,
        args: { frame: 'F2', data: { isOutermostMainFrame: true } },
      },
      {
        ph: 'I',
        name: 'firstContentfulPaint',
        pid: 10,
        tid: 1,
        ts: 1_300_000,
        args: { frame: 'F1', data: {} },
      },
      { ph: 'X', name: 'RunTask', pid: 20, tid: 1, ts: 1_100_000, dur: 900_000 },
      { ph: 'X', name: 'RunTask', pid: 10, tid: 1, ts: 1_100_000, dur: 60_000 },
    ];
  }

  it('measures only the recorded frame and its renderer', () => {
    const s = buildTraceSummary(twoTabs(), { mainFrameId: 'F1' });
    expect(s.navigation?.url).toBe('http://localhost:3000/');
    expect(s.timings.fcp).toBe(300);
    expect(s.longTasks.count).toBe(1);
    expect(s.longTasks.top[0].durMs).toBe(60);
    expect(s.mainThread.totalMs).toBe(60);
  });

  it('finds no main thread rather than measuring another tab', () => {
    const ev = twoTabs().filter((e) => e.pid !== 10 || e.ph === 'M');
    const s = buildTraceSummary(ev, { mainFrameId: 'F1' });
    expect(s.longTasks.count).toBe(0);
    expect(s.timings.fcp).toBeNull();
  });
});

describe('trace summary with several loads', () => {
  it('measures the first load only: its interval and its renderer', () => {
    const nav = (pid: number, ts: number, url: string): TraceEvent => ({
      ph: 'R',
      name: 'navigationStart',
      pid,
      tid: 1,
      ts,
      args: { frame: 'F', data: { documentLoaderURL: url, isLoadingMainFrame: true } },
    });
    const ev: TraceEvent[] = [
      { ph: 'M', name: 'thread_name', pid: 10, tid: 1, ts: 0, args: { name: 'CrRendererMain' } },
      { ph: 'M', name: 'thread_name', pid: 30, tid: 1, ts: 0, args: { name: 'CrRendererMain' } },
      // The second load commits in another renderer; the browser reports it last.
      {
        ph: 'I',
        name: 'FrameCommittedInBrowser',
        pid: 1,
        tid: 1,
        ts: 3_000_000,
        args: { data: { frame: 'F', processId: 30 } },
      },
      nav(30, 3_000_000, 'http://localhost:3000/next'),
      nav(10, 1_000_000, 'http://localhost:3000/'),
      {
        ph: 'I',
        name: 'firstContentfulPaint',
        pid: 10,
        tid: 1,
        ts: 1_100_000,
        args: { frame: 'F' },
      },
      {
        ph: 'I',
        name: 'largestContentfulPaint::Candidate',
        pid: 10,
        tid: 1,
        ts: 1_150_000,
        args: { frame: 'F', data: { nodeId: 1, type: 'text' } },
      },
      {
        ph: 'I',
        name: 'largestContentfulPaint::Candidate',
        pid: 30,
        tid: 1,
        ts: 3_200_000,
        args: { frame: 'F', data: { nodeId: 2, type: 'image' } },
      },
      { ph: 'X', name: 'RunTask', pid: 10, tid: 1, ts: 1_200_000, dur: 200_000 },
      { ph: 'X', name: 'RunTask', pid: 30, tid: 1, ts: 3_100_000, dur: 60_000 },
    ];
    const s = buildTraceSummary(ev, { mainFrameId: 'F' });
    expect(s.navigation).toEqual({ url: 'http://localhost:3000/', count: 2 });
    expect(s.timings.fcp).toBe(100);
    expect(s.lcp).toMatchObject({ ms: 150, nodeId: 1 });
    expect(s.longTasks.count).toBe(1);
    expect(s.longTasks.top[0]).toMatchObject({ atMs: 200, durMs: 200 });
    expect(s.mainThread.totalMs).toBe(200);
  });
});

describe('trace summary of an action window', () => {
  /** A slow click handler in renderer 10, then a navigation to renderer 30 with only short tasks. */
  function clickThenNavigate(): TraceEvent[] {
    return [
      { ph: 'M', name: 'thread_name', pid: 10, tid: 1, ts: 0, args: { name: 'CrRendererMain' } },
      { ph: 'M', name: 'thread_name', pid: 30, tid: 1, ts: 0, args: { name: 'CrRendererMain' } },
      {
        ph: 'I',
        name: 'TracingStartedInBrowser',
        pid: 1,
        tid: 1,
        ts: 100_000,
        args: { data: { frames: [{ frame: 'F', url: 'http://localhost:3000/', processId: 10 }] } },
      },
      { ph: 'X', name: 'RunTask', pid: 10, tid: 1, ts: 500_000, dur: 200_000 },
      { ph: 'X', name: 'FunctionCall', pid: 10, tid: 1, ts: 500_000, dur: 190_000 },
      {
        ph: 'I',
        name: 'FrameCommittedInBrowser',
        pid: 1,
        tid: 1,
        ts: 1_000_000,
        args: { data: { frame: 'F', processId: 30 } },
      },
      {
        ph: 'R',
        name: 'navigationStart',
        pid: 30,
        tid: 1,
        ts: 1_000_000,
        args: {
          frame: 'F',
          data: { documentLoaderURL: 'http://localhost:3000/next', isLoadingMainFrame: true },
        },
      },
      {
        ph: 'I',
        name: 'firstContentfulPaint',
        pid: 30,
        tid: 1,
        ts: 1_200_000,
        args: { frame: 'F' },
      },
      { ph: 'X', name: 'RunTask', pid: 30, tid: 1, ts: 1_100_000, dur: 20_000 },
      {
        ph: 'P',
        name: 'Profile',
        id: '0x1',
        pid: 10,
        tid: 1,
        ts: 100_000,
        args: { data: { startTime: 100_000 } },
      },
      {
        ph: 'P',
        name: 'ProfileChunk',
        id: '0x1',
        pid: 10,
        tid: 1,
        ts: 800_000,
        args: {
          data: {
            cpuProfile: {
              nodes: [
                { id: 1, callFrame: { functionName: '(root)', url: '' } },
                {
                  id: 2,
                  parent: 1,
                  callFrame: {
                    functionName: 'onClick',
                    url: 'http://localhost:3000/app.js',
                    lineNumber: 9,
                    columnNumber: 0,
                  },
                },
              ],
              samples: [2, 2],
            },
            timeDeltas: [400_000, 100_000],
          },
        },
      },
    ];
  }

  it('keeps the slow action before a navigation, on the renderer it ran in', () => {
    const s = buildTraceSummary(clickThenNavigate(), { mainFrameId: 'F', window: 'recording' });
    expect(s.origin).toBe('recording');
    expect(s.longTasks.count).toBe(1);
    expect(s.longTasks.tbtFrom).toBe('recording');
    expect(s.longTasks.tbtMs).toBe(150);
    expect(s.longTasks.top[0]).toMatchObject({ atMs: 400, durMs: 200 });
    expect(s.longTasks.top[0].functions[0]).toMatchObject({ name: 'onClick', line: 10 });
    expect(s.mainThread.totalMs).toBe(220);
    // Load timings still describe the load in the window, from its navigation start.
    expect(s.timings.fcp).toBe(200);
  });

  it('a load window of the same trace measures only the load', () => {
    const s = buildTraceSummary(clickThenNavigate(), { mainFrameId: 'F', window: 'load' });
    expect(s.longTasks.count).toBe(0);
    expect(s.mainThread.totalMs).toBe(20);
  });
});

describe('total blocking time', () => {
  const load = (taskStart: number, taskDur: number, fcp: number): TraceEvent[] => [
    { ph: 'M', name: 'thread_name', pid: 10, tid: 1, ts: 0, args: { name: 'CrRendererMain' } },
    {
      ph: 'R',
      name: 'navigationStart',
      pid: 10,
      tid: 1,
      ts: 1_000_000,
      args: {
        frame: 'F',
        data: { documentLoaderURL: 'http://localhost:3000/', isLoadingMainFrame: true },
      },
    },
    {
      ph: 'I',
      name: 'firstContentfulPaint',
      pid: 10,
      tid: 1,
      ts: 1_000_000 + fcp * 1000,
      args: { frame: 'F' },
    },
    {
      ph: 'X',
      name: 'RunTask',
      pid: 10,
      tid: 1,
      ts: 1_000_000 + taskStart * 1000,
      dur: taskDur * 1000,
    },
    { ph: 'X', name: 'RunTask', pid: 10, tid: 1, ts: 1_000_000 + 900_000, dur: 1000 },
  ];

  it('counts the part of a task straddling FCP that blocks after it', () => {
    // A task from 100 to 500 ms with FCP at 200: clipped to 300 ms, 250 ms blocking.
    const s = buildTraceSummary(load(100, 400, 200), { mainFrameId: 'F' });
    expect(s.longTasks.tbtFrom).toBe('fcp');
    expect(s.longTasks.tbtMs).toBe(250);
  });

  it('a task whose part after FCP is under 50 ms does not block', () => {
    const s = buildTraceSummary(load(100, 140, 200), { mainFrameId: 'F' });
    expect(s.longTasks.count).toBe(1);
    expect(s.longTasks.tbtMs).toBe(0);
  });
});

describe('slices that straddle the load boundary', () => {
  it('a task begun before navigation counts for its part inside the load', () => {
    const ev: TraceEvent[] = [
      { ph: 'M', name: 'thread_name', pid: 10, tid: 1, ts: 0, args: { name: 'CrRendererMain' } },
      {
        ph: 'R',
        name: 'navigationStart',
        pid: 10,
        tid: 1,
        ts: 1_000_000,
        args: {
          frame: 'F',
          data: { documentLoaderURL: 'http://localhost:3000/', isLoadingMainFrame: true },
        },
      },
      {
        ph: 'I',
        name: 'firstContentfulPaint',
        pid: 10,
        tid: 1,
        ts: 1_100_000,
        args: { frame: 'F' },
      },
      // 900-1500 ms: 100 ms before navigation, 500 ms inside the load.
      { ph: 'X', name: 'RunTask', pid: 10, tid: 1, ts: 900_000, dur: 600_000 },
      { ph: 'X', name: 'EvaluateScript', pid: 10, tid: 1, ts: 900_000, dur: 600_000 },
    ];
    const s = buildTraceSummary(ev, { mainFrameId: 'F' });
    expect(s.longTasks.count).toBe(1);
    expect(s.longTasks.top[0]).toMatchObject({ atMs: -100, durMs: 600 });
    // 400 ms after FCP, less the 50 ms threshold.
    expect(s.longTasks.tbtMs).toBe(350);
    // Main-thread time is clipped to the load: 500 ms, all scripting.
    expect(s.mainThread).toMatchObject({ scripting: 500, totalMs: 500 });
  });
});

describe('truncated input', () => {
  it('the trace parser reports a document that did not close as incomplete', () => {
    const p = createTraceEventParser(() => {});
    p.write('{"traceEvents":[{"name":"a","ph":"X","ts":1,"dur":1,"pid":1,"tid":1},{"na');
    expect(p.stats().complete).toBe(false);
    p.write('me":"b"}]}');
    expect(p.stats().complete).toBe(true);
  });

  it('the heap summarizer refuses a snapshot cut short', () => {
    const whole = JSON.stringify({
      snapshot: {
        meta: {
          node_fields: ['type', 'name', 'id', 'self_size', 'edge_count'],
          node_types: [['synthetic', 'object']],
          edge_fields: ['type', 'name_or_index', 'to_node'],
          edge_types: [['property']],
        },
        node_count: 1,
        edge_count: 0,
      },
      nodes: [0, 0, 1, 0, 0],
      edges: [],
      strings: [''],
    });
    expect(() => summarizeHeapSnapshotText([whole.slice(0, whole.length - 20)])).toThrow(
      /incomplete/,
    );
    expect(() => summarizeHeapSnapshotText([whole])).not.toThrow();
  });
});

describe('heap sizes above 4 GiB', () => {
  const FIVE_GIB = 5 * 1024 * 1024 * 1024;
  const snap = () =>
    snapshotText([
      {
        type: 'synthetic',
        name: '',
        self: 0,
        edges: [{ type: 'shortcut', name: 'Window', to: 1 }],
      },
      {
        type: 'object',
        name: 'Window',
        self: 100,
        edges: [{ type: 'property', name: 'buf', to: 2 }],
      },
      { type: 'native', name: 'BackingStore', self: FIVE_GIB },
    ]);

  it('keeps a self size above 2^32 whole, in totals, constructors and retained sizes', () => {
    const s = summarizeHeapSnapshotText([snap()]);
    expect(s.retained).toBe('exact');
    expect(s.totalBytes).toBe(FIVE_GIB + 100);
    expect(s.constructors[0]).toEqual({ name: 'BackingStore', count: 1, selfBytes: FIVE_GIB });
    expect(s.largest[0]).toMatchObject({ name: 'Window', retainedBytes: FIVE_GIB + 100 });
    expect(s.largest.find((o) => o.name === 'BackingStore')).toMatchObject({
      selfBytes: FIVE_GIB,
      retainedBytes: FIVE_GIB,
    });
  });

  it('keeps it whole when the graph is over the cap (shallow sizes only)', () => {
    const s = summarizeHeapSnapshotText([snap()], { maxNodesForRetained: 1 });
    expect(s.retained).toBe('none');
    expect(s.totalBytes).toBe(FIVE_GIB + 100);
    expect(s.constructors[0]).toEqual({ name: 'BackingStore', count: 1, selfBytes: FIVE_GIB });
  });
});

describe('layout shift windows across loads', () => {
  it('an action window spanning two loads splits session windows at the navigation', () => {
    const nav = (ts: number, url: string): TraceEvent => ({
      ph: 'R',
      name: 'navigationStart',
      pid: 10,
      tid: 1,
      ts,
      args: { frame: 'F', data: { documentLoaderURL: url, isLoadingMainFrame: true } },
    });
    const shift = (ts: number): TraceEvent => ({
      ph: 'I',
      name: 'LayoutShift',
      pid: 10,
      tid: 1,
      ts,
      args: { frame: 'F', data: { weighted_score_delta: 0.2, had_recent_input: false } },
    });
    const ev: TraceEvent[] = [
      { ph: 'M', name: 'thread_name', pid: 10, tid: 1, ts: 0, args: { name: 'CrRendererMain' } },
      nav(1_000_000, 'http://localhost:3000/a'),
      shift(1_100_000),
      nav(1_500_000, 'http://localhost:3000/b'),
      shift(1_600_000),
    ];
    const s = buildTraceSummary(ev, { mainFrameId: 'F', window: 'recording' });
    expect(s.cls).toMatchObject({ score: 0.2, shifts: 2, windows: 2 });
  });
});

describe('heap snapshot comparison', () => {
  /** A page with `items` Item objects and `divs` detached divs, ids given. */
  function page(opts: {
    items: number[];
    divs?: number[];
    attachedDiv?: number;
    extra?: FixNode[];
  }): FixNode[] {
    const nodes: FixNode[] = [
      {
        type: 'synthetic',
        name: '',
        self: 0,
        id: 1,
        edges: [{ type: 'shortcut', name: 'Window', to: 1 }],
      },
      { type: 'object', name: 'Window', self: 100, id: 3 },
    ];
    for (const id of opts.items) nodes.push({ type: 'object', name: 'Item', self: 40, id });
    for (const id of opts.divs ?? []) {
      nodes.push({ type: 'native', name: 'HTMLDivElement', self: 60, id, detached: true });
    }
    if (opts.attachedDiv) {
      nodes.push({ type: 'native', name: 'HTMLDivElement', self: 60, id: opts.attachedDiv });
    }
    nodes.push(...(opts.extra ?? []));
    return nodes;
  }

  function basisOf(nodes: FixNode[], opts: { maxBasisObjects?: number } = {}): HeapCompareBasis {
    const s = createHeapSnapshotSummarizer({ compareBasis: true, ...opts });
    s.write(snapshotText(nodes));
    s.end();
    return s.basis()!;
  }

  it('keeps a basis only when asked', () => {
    const s = createHeapSnapshotSummarizer();
    s.write(snapshotText(page({ items: [5] })));
    s.end();
    expect(s.basis()).toBeNull();
  });

  it('matches objects by id: added, freed and kept, by constructor', () => {
    // Items 5 and 7 survive, 9 is freed, 11/13/15 are new; a Cache object is freed.
    const before = basisOf(
      page({ items: [5, 7, 9], extra: [{ type: 'object', name: 'Cache', self: 500, id: 21 }] }),
    );
    const after = basisOf(page({ items: [5, 7, 11, 13, 15] }));
    const c = compareHeapSnapshots(before, after);
    expect(c.mode).toBe('objects');
    expect(c.growers).toEqual([
      {
        name: 'Item',
        added: 3,
        freed: 1,
        addedBytes: 120,
        freedBytes: 40,
        netObjects: 2,
        netBytes: 80,
      },
    ]);
    expect(c.growerCount).toBe(1);
    expect(c.shrinkerCount).toBe(1); // Cache
    expect(c.totals).toMatchObject({ added: 3, freed: 2, addedBytes: 120, freedBytes: 540 });
    expect(c.totals.netObjects).toBe(1);
    expect(c.totals.netBytes).toBe(80 - 500);
  });

  it('counts a surviving object that grew toward its constructor', () => {
    const before = basisOf(
      page({ items: [], extra: [{ type: 'array', name: '', self: 100, id: 51 }] }),
    );
    const after = basisOf(
      page({ items: [], extra: [{ type: 'array', name: '', self: 4100, id: 51 }] }),
    );
    const c = compareHeapSnapshots(before, after);
    expect(c.mode).toBe('objects');
    expect(c.growers).toEqual([
      {
        name: '(array)',
        added: 0,
        freed: 0,
        addedBytes: 0,
        freedBytes: 0,
        netObjects: 0,
        netBytes: 4000,
      },
    ]);
    expect(c.totals).toMatchObject({ added: 0, freed: 0, netBytes: 4000 });
  });

  it('counts churn that nets to zero as neither growth nor shrink', () => {
    const c = compareHeapSnapshots(
      basisOf(page({ items: [5, 7] })),
      basisOf(page({ items: [9, 11] })),
    );
    expect(c.growers).toEqual([]);
    expect(c.shrinkerCount).toBe(0);
    expect(c.totals).toMatchObject({ added: 2, freed: 2 });
  });

  it('orders growers by net bytes, then net objects', () => {
    const before = basisOf(page({ items: [5] }));
    const after = basisOf(
      page({
        items: [5, 7],
        divs: [31, 33, 35],
        extra: [
          { type: 'object', name: 'Big', self: 1000, id: 41 },
          { type: 'object', name: 'Tiny', self: 0, id: 43 },
          { type: 'object', name: 'Tiny', self: 0, id: 45 },
        ],
      }),
    );
    const c = compareHeapSnapshots(before, after);
    expect(c.growers.map((g) => g.name)).toEqual(['Big', 'HTMLDivElement', 'Item', 'Tiny']);
    expect(c.growers[3]).toMatchObject({ netObjects: 2, netBytes: 0 });
  });

  it('reports detached DOM nodes that are new since the previous snapshot', () => {
    // Div 31 was detached already; 33 is new and detached; 35 existed attached and is now detached.
    const before = basisOf(page({ items: [], divs: [31], attachedDiv: 35 }));
    const after = basisOf(
      page({
        items: [],
        divs: [31, 33, 35],
        extra: [{ type: 'native', name: 'Text', self: 20, id: 37, detached: true }],
      }),
    );
    const c = compareHeapSnapshots(before, after);
    expect(c.newDetached).toEqual({
      count: 3,
      byType: [
        { type: 'HTMLDivElement', count: 2 },
        { type: 'Text', count: 1 },
      ],
    });
    expect(c.before.detached).toBe(1);
    expect(c.after.detached).toBe(4);
  });

  it('falls back to net change per constructor when object ids were not kept, and says why', () => {
    const before = basisOf(page({ items: [5, 7, 9] }), { maxBasisObjects: 3 });
    expect(before.objects).toBeNull();
    expect(before.objectsNote).toMatch(/more than the 3 whose ids are kept/);
    const after = basisOf(page({ items: [5, 7, 9, 11], divs: [31] }));
    const c = compareHeapSnapshots(before, after);
    expect(c.mode).toBe('aggregate');
    expect(c.modeNote).toMatch(/more than the 3/);
    expect(c.newDetached).toBeNull();
    const item = c.growers.find((g) => g.name === 'Item')!;
    expect(item).toEqual({
      name: 'Item',
      added: null,
      freed: null,
      addedBytes: null,
      freedBytes: null,
      netObjects: 1,
      netBytes: 40,
    });
    expect(c.after.detached - c.before.detached).toBe(1);
  });

  it('compares aggregates when the caller says identity does not hold (a reload)', () => {
    const before = basisOf(page({ items: [5, 7] }));
    const after = basisOf(page({ items: [105, 107, 109] }));
    const c = compareHeapSnapshots(before, after, {
      identity: false,
      identityNote: 'the page reloaded between the snapshots',
    });
    expect(c.mode).toBe('aggregate');
    expect(c.modeNote).toBe('the page reloaded between the snapshots');
    expect(c.growers[0]).toMatchObject({ name: 'Item', netObjects: 1, netBytes: 40, added: null });
  });

  it('keeps object ids sorted whatever order the snapshot lists them in', () => {
    const b = basisOf(page({ items: [99, 5, 51, 7] }));
    expect([...b.objects!.ids]).toEqual([1, 3, 5, 7, 51, 99]);
    expect(b.objects!.cls.length).toBe(6);
    expect(b.classes.find((c) => c.name === 'Item')).toEqual({
      name: 'Item',
      count: 4,
      selfBytes: 160,
    });
    expect(b.bytes).toBeGreaterThan(6 * 17);
  });

  it('marks detached nodes by name in snapshots without a detachedness field', () => {
    const strip = (nodes: FixNode[]) => {
      const old = JSON.parse(snapshotText(nodes));
      const nf = old.snapshot.meta.node_fields.length;
      old.snapshot.meta.node_fields = old.snapshot.meta.node_fields.slice(0, nf - 1);
      old.snapshot.meta.node_types = old.snapshot.meta.node_types.slice(0, nf - 1);
      old.nodes = old.nodes.filter((_: number, i: number) => i % nf !== nf - 1);
      old.edges = old.edges.map((v: number, i: number) => (i % 3 === 2 ? (v / nf) * (nf - 1) : v));
      old.strings = old.strings.map((x: string) =>
        x === 'HTMLDivElement' ? 'Detached HTMLDivElement' : x,
      );
      const s = createHeapSnapshotSummarizer({ compareBasis: true });
      s.write(JSON.stringify(old));
      s.end();
      return s.basis()!;
    };
    const c = compareHeapSnapshots(
      strip(page({ items: [], divs: [31] })),
      strip(page({ items: [], divs: [31, 33] })),
    );
    expect(c.newDetached).toEqual({ count: 1, byType: [{ type: 'HTMLDivElement', count: 1 }] });
  });
});

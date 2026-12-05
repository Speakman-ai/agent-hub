/**
 * Summaries for the `devtools` tool's performance and memory ops: a trace
 * recorded around a page load or an action window, a heap snapshot, and JS
 * and CSS coverage.
 *
 * Everything here is pure TypeScript over protocol data (trace events, heap
 * snapshot JSON, coverage results) fed in as text chunks or objects, so the
 * Electron debug browser and the Hub's cloud browser build the same summary,
 * and tests run on fixtures. Nothing here touches files, Node or Electron.
 *
 * Big inputs are streamed: `createTraceEventParser` hands out one event at a
 * time and the trace summarizer keeps only what it needs (compact arrays of
 * main-thread slices, CPU samples, a few dozen marker events);
 * `createHeapSnapshotSummarizer` keeps the node and edge arrays as typed
 * arrays and only the strings it will print.
 */

// ===================================================================== trace

/** Default categories: what the Performance panel records, minus screenshots. */
export const TRACE_CATEGORIES = [
  'devtools.timeline',
  'disabled-by-default-devtools.timeline',
  'disabled-by-default-devtools.timeline.frame',
  'disabled-by-default-devtools.timeline.stack',
  'v8.execute',
  'disabled-by-default-v8.cpu_profiler',
  'toplevel',
  'blink.console',
  'blink.user_timing',
  'loading',
  'latencyInfo',
] as const;

/** A task longer than this is a long task; the part above it is blocking time. */
export const LONG_TASK_MS = 50;
/** Long tasks shown with their top functions. */
export const TRACE_MAX_LONG_TASKS = 5;
export const TRACE_FUNCTIONS_PER_TASK = 3;
export const TRACE_MAX_SHIFTS = 5;
/** Slices kept for main-thread accounting; later ones are counted as dropped. */
export const TRACE_MAX_SLICES = 1_000_000;
export const TRACE_MAX_SAMPLES = 2_000_000;
/** Events read from one trace; the rest are skipped and counted. */
export const TRACE_MAX_EVENTS = 3_000_000;
/** A single event larger than this (characters) is skipped. */
const TRACE_MAX_EVENT_CHARS = 16 * 1024 * 1024;

export interface TraceEvent {
  name?: string;
  cat?: string;
  ph?: string;
  ts?: number;
  dur?: number;
  pid?: number;
  tid?: number;
  id?: string | number;
  args?: any;
}

export type MainThreadCategory = 'scripting' | 'rendering' | 'painting' | 'loading' | 'other';

export interface TraceFunction {
  name: string;
  url: string;
  /** 1-based. */
  line: number;
  column: number;
  selfMs: number;
}

export interface TraceLongTask {
  /** Start, ms from the summary's time origin. */
  atMs: number;
  durMs: number;
  /** Top functions by self time from the CPU samples inside the task. */
  functions: TraceFunction[];
}

export interface TraceShiftNode {
  /** Backend DOM node id; resolve it while the page is still loaded. */
  nodeId: number;
  /** Filled in by the browser when the node still exists, e.g. `div#banner.hero`. */
  element?: string;
  /** [x, y, width, height] before and after, CSS px. */
  from?: [number, number, number, number];
  to?: [number, number, number, number];
}

export interface TraceShift {
  atMs: number;
  score: number;
  nodes: TraceShiftNode[];
}

export interface TraceSummary {
  /** Where `atMs` / timing values count from. */
  origin: 'navigation' | 'recording';
  /** Recording length, ms. */
  windowMs: number;
  navigation: { url: string; count: number } | null;
  /** ms from navigation start; null when the trace has no such mark. */
  timings: {
    ttfb: number | null;
    domContentLoaded: number | null;
    load: number | null;
    fcp: number | null;
  };
  lcp: {
    ms: number;
    type: string | null;
    size: number | null;
    nodeId: number | null;
    url: string | null;
    element?: string;
  } | null;
  cls: {
    /** The largest session window (gaps of at most 1 s, windows of at most 5 s). */
    score: number;
    shifts: number;
    windows: number;
    largest: TraceShift[];
  };
  longTasks: {
    count: number;
    totalMs: number;
    /** Sum of the part above 50 ms, for tasks starting after FCP (or all when there is no FCP). */
    tbtMs: number;
    tbtFrom: 'fcp' | 'recording';
    top: TraceLongTask[];
  };
  /** Main-thread self time by category, ms. */
  mainThread: Record<MainThreadCategory, number> & { totalMs: number };
  /** Facts about the trace itself. */
  notes: {
    mainThreadFound: boolean;
    cpuSamples: number;
    events: number;
    eventsSkipped: number;
    slicesDropped: number;
  };
}

const TASK_NAMES = new Set([
  'RunTask',
  'ThreadControllerImpl::RunTask',
  'ThreadControllerImpl::DoWork',
  'TaskQueueManager::ProcessTaskFromWorkQueue',
]);

const CATEGORY_OF: Record<string, MainThreadCategory> = {};
for (const n of [
  'FunctionCall',
  'EvaluateScript',
  'v8.evaluateModule',
  'v8.compile',
  'v8.compileModule',
  'V8.CompileCode',
  'V8.CompileLazy',
  'v8.produceCache',
  'v8.produceModuleCache',
  'v8.run',
  'V8.Execute',
  'v8.callFunction',
  'EventDispatch',
  'TimerFire',
  'FireAnimationFrame',
  'FireIdleCallback',
  'RunMicrotasks',
  'XHRReadyStateChange',
  'XHRLoad',
  'CompileScript',
  'CacheScript',
  'v8.parseOnBackground',
  'MajorGC',
  'MinorGC',
  'V8.GCScavenger',
  'V8.GCCompactor',
  'V8.GCFinalizeMC',
  'V8.GC_MC_BACKGROUND_EVACUATE_COPY',
  'BlinkGC.AtomicPhase',
  'GCEvent',
  'BlinkGC.AtomicPauseMarkTransitiveClosure',
  'ThreadState::performIdleLazySweep',
])
  CATEGORY_OF[n] = 'scripting';
for (const n of [
  'Layout',
  'UpdateLayoutTree',
  'RecalculateStyles',
  'ScheduleStyleRecalculation',
  'InvalidateLayout',
  'UpdateLayerTree',
  'HitTest',
  'PrePaint',
  'Layerize',
  'IntersectionObserverController::computeIntersections',
  'ComputeIntersections',
  'ScrollLayer',
  'UpdateLayer',
])
  CATEGORY_OF[n] = 'rendering';
for (const n of [
  'Paint',
  'PaintImage',
  'PaintSetup',
  'Decode Image',
  'ImageDecodeTask',
  'Decode LazyPixelRef',
  'Draw LazyPixelRef',
  'Resize Image',
  'RasterTask',
  'CompositeLayers',
  'Commit',
  'Rasterize Paint',
  'GPUTask',
])
  CATEGORY_OF[n] = 'painting';
for (const n of [
  'ParseHTML',
  'ParseAuthorStyleSheet',
  'ResourceSendRequest',
  'ResourceWillSendRequest',
  'ResourceReceiveResponse',
  'ResourceReceivedData',
  'ResourceFinish',
])
  CATEGORY_OF[n] = 'loading';

/** Which main-thread category an event name counts toward; null when unknown. */
export function traceCategoryOf(name: string): MainThreadCategory | null {
  if (TASK_NAMES.has(name)) return 'other';
  return CATEGORY_OF[name] ?? null;
}

/**
 * Split a trace file (`{"traceEvents":[…]}` or a bare `[…]`) into events as
 * text arrives, without holding the file. Each complete event object is
 * parsed on its own.
 */
export function createTraceEventParser(onEvent: (e: TraceEvent) => void) {
  let depth = 0;
  let rootIsArray: boolean | null = null;
  let eventsDepth = -1; // depth of the events array once open
  let inString = false;
  let escaped = false;
  let key = '';
  let keyChars: string[] | null = null;
  let capture: string[] | null = null;
  let captureChars = 0;
  let captureTooBig = false;
  let events = 0;
  let skipped = 0;
  let bad = 0;

  function emit(text: string) {
    if (events >= TRACE_MAX_EVENTS) {
      skipped++;
      return;
    }
    let e: TraceEvent;
    try {
      e = JSON.parse(text);
    } catch {
      bad++;
      return;
    }
    events++;
    onEvent(e);
  }

  function write(chunk: string) {
    let captureStart = capture ? 0 : -1;
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk.charCodeAt(i);
      if (inString) {
        if (escaped) escaped = false;
        else if (c === 92 /* \ */) escaped = true;
        else if (c === 34 /* " */) {
          inString = false;
          if (keyChars) {
            key = keyChars.join('');
            keyChars = null;
          }
        } else if (keyChars && keyChars.length < 64) keyChars.push(chunk[i]);
        continue;
      }
      if (c === 34) {
        inString = true;
        if (depth === 1 && !rootIsArray && !capture) keyChars = [];
        continue;
      }
      if (c === 123 /* { */ || c === 91 /* [ */) {
        if (depth === 0) {
          rootIsArray = c === 91;
          if (rootIsArray) eventsDepth = 1;
        } else if (depth === 1 && !rootIsArray && c === 91 && key === 'traceEvents') {
          eventsDepth = 2;
        } else if (depth === eventsDepth && c === 123 && !capture) {
          capture = [];
          captureChars = 0;
          captureTooBig = false;
          captureStart = i;
        }
        depth++;
        continue;
      }
      if (c === 125 /* } */ || c === 93 /* ] */) {
        depth--;
        if (capture && depth === eventsDepth) {
          const piece = chunk.slice(captureStart, i + 1);
          captureChars += piece.length;
          if (!captureTooBig && captureChars <= TRACE_MAX_EVENT_CHARS) capture.push(piece);
          else captureTooBig = true;
          const text = captureTooBig ? null : capture.join('');
          capture = null;
          captureStart = -1;
          if (text === null) skipped++;
          else emit(text);
        } else if (depth === eventsDepth - 1 && c === 93) {
          eventsDepth = -1;
        }
      }
    }
    if (capture && captureStart >= 0) {
      const piece = chunk.slice(captureStart);
      captureChars += piece.length;
      if (!captureTooBig && captureChars <= TRACE_MAX_EVENT_CHARS) capture.push(piece);
      else {
        captureTooBig = true;
        capture.length = 0;
      }
    }
  }

  return {
    write,
    /** `complete`: the whole document was read (its outer value closed). */
    stats: () => ({ events, skipped, bad, complete: rootIsArray !== null && depth === 0 }),
  };
}

interface Mark {
  ts: number;
  frame: string | null;
  data: any;
}

/**
 * Build a trace summary from events added one at a time. Memory is bounded:
 * slices go into typed arrays up to `TRACE_MAX_SLICES`, samples up to
 * `TRACE_MAX_SAMPLES`, and only marker events are kept as objects.
 */
export interface TraceSummaryOptions {
  /**
   * The recorded tab's main frame (its DevTools frame id). A trace holds the
   * whole browser, every tab included: when given, only that frame's marks,
   * its renderer's main thread and that thread's CPU samples are measured,
   * and nothing is guessed from other tabs.
   */
  mainFrameId?: string;
  /**
   * What the recording frames. `load` (a reload or URL load): one load, its
   * interval and the renderer that loaded it. `recording` (a start/stop
   * action window): everything in the window, on every renderer the frame
   * used during it, so work before and after a navigation both count; load
   * timings still describe the first load in it.
   */
  window?: 'load' | 'recording';
}

export function createTraceSummarizer(opts: TraceSummaryOptions = {}) {
  const bound = opts.mainFrameId ?? null;
  const recordingWindow = opts.window === 'recording';
  // Slices (complete events) of every thread; the main thread is picked at the end.
  let cap = 4096;
  let sPid = new Float64Array(cap);
  let sTid = new Float64Array(cap);
  let sTs = new Float64Array(cap);
  let sDur = new Float64Array(cap);
  let sName = new Int32Array(cap);
  let slices = 0;
  let slicesDropped = 0;
  const names: string[] = [];
  const nameIds = new Map<string, number>();
  const openB = new Map<string, Array<{ ts: number; name: string }>>();

  const threadNames = new Map<string, string>();
  let minTs = Infinity;
  let maxTs = -Infinity;
  let eventCount = 0;
  let mainFrame: string | null = null;
  let mainFramePid: number | null = null;
  const commits: Array<{ ts: number; frame: string; pid: number | null; parent: boolean }> = [];
  const navs: Array<Mark & { pid: number | null; url: string }> = [];
  const fcps: Mark[] = [];
  const lcpEvents: Array<Mark & { invalidate: boolean }> = [];
  const imagePaints: Array<{ nodeId: number; url: string; frame: string | null }> = [];
  const dcl: Mark[] = [];
  const loads: Mark[] = [];
  const shifts: Array<Mark & { score: number; recentInput: boolean }> = [];
  const docRequests = new Map<string, { url: string; frame: string | null; sendTs: number }>();
  const docResponses = new Map<string, { ts: number; firstByteUs: number | null }>();
  // CPU profiles: key `${pid}:${id}`.
  const profiles = new Map<
    string,
    {
      pid: number;
      tid: number | null;
      startTime: number | null;
      nodes: Map<number, { frame: any; parent: number | null }>;
      samples: number[];
      deltas: number[];
    }
  >();
  let samplesKept = 0;

  function nameId(n: string): number {
    let id = nameIds.get(n);
    if (id === undefined) {
      id = names.length;
      names.push(n);
      nameIds.set(n, id);
    }
    return id;
  }

  function pushSlice(pid: number, tid: number, ts: number, dur: number, name: string) {
    if (slices >= TRACE_MAX_SLICES) {
      slicesDropped++;
      return;
    }
    if (slices === cap) {
      cap *= 2;
      const grow = <T extends Float64Array | Int32Array>(a: T, make: (n: number) => T): T => {
        const b = make(cap);
        b.set(a);
        return b;
      };
      sPid = grow(sPid, (n) => new Float64Array(n));
      sTid = grow(sTid, (n) => new Float64Array(n));
      sTs = grow(sTs, (n) => new Float64Array(n));
      sDur = grow(sDur, (n) => new Float64Array(n));
      sName = grow(sName, (n) => new Int32Array(n));
    }
    sPid[slices] = pid;
    sTid[slices] = tid;
    sTs[slices] = ts;
    sDur[slices] = dur;
    sName[slices] = nameId(name);
    slices++;
  }

  function profileOf(pid: number, id: unknown) {
    const k = `${pid}:${String(id)}`;
    let p = profiles.get(k);
    if (!p) {
      p = { pid, tid: null, startTime: null, nodes: new Map(), samples: [], deltas: [] };
      profiles.set(k, p);
    }
    return p;
  }

  function add(e: TraceEvent) {
    if (!e || typeof e !== 'object') return;
    eventCount++;
    const name = typeof e.name === 'string' ? e.name : '';
    const ph = typeof e.ph === 'string' ? e.ph : '';
    const ts = typeof e.ts === 'number' ? e.ts : NaN;
    const pid = typeof e.pid === 'number' ? e.pid : -1;
    const tid = typeof e.tid === 'number' ? e.tid : -1;
    const args = e.args ?? {};
    const data = args.data ?? {};
    if (ph === 'M') {
      if (name === 'thread_name' && typeof args.name === 'string') {
        threadNames.set(`${pid}:${tid}`, args.name);
      }
      return;
    }
    if (Number.isFinite(ts) && ts > 0) {
      if (ts < minTs) minTs = ts;
      const end = ts + (typeof e.dur === 'number' ? e.dur : 0);
      if (end > maxTs) maxTs = end;
    }
    switch (name) {
      case 'TracingStartedInBrowser': {
        for (const f of Array.isArray(data.frames) ? data.frames : []) {
          if (!f || typeof f.frame !== 'string') continue;
          if (bound ? f.frame === bound : !f.parent) {
            mainFrame = f.frame;
            mainFramePid = typeof f.processId === 'number' ? f.processId : mainFramePid;
          }
        }
        return;
      }
      case 'TracingStartedInPage':
        if (typeof data.page === 'string' && (!bound || data.page === bound)) {
          mainFrame = mainFrame ?? data.page;
          mainFramePid = mainFramePid ?? pid;
        }
        return;
      case 'FrameCommittedInBrowser':
        if (typeof data.frame === 'string') {
          commits.push({
            ts,
            frame: data.frame,
            pid: typeof data.processId === 'number' ? data.processId : null,
            parent: !!data.parent,
          });
        }
        return;
      case 'navigationStart':
        if (data.isLoadingMainFrame && typeof data.documentLoaderURL === 'string') {
          navs.push({
            ts,
            frame: typeof args.frame === 'string' ? args.frame : null,
            data,
            pid,
            url: data.documentLoaderURL,
          });
        }
        return;
      case 'firstContentfulPaint':
        fcps.push({ ts, frame: typeof args.frame === 'string' ? args.frame : null, data });
        return;
      case 'largestContentfulPaint::Candidate':
      case 'largestContentfulPaint::Invalidate':
        lcpEvents.push({
          ts,
          frame: typeof args.frame === 'string' ? args.frame : null,
          data,
          invalidate: name.endsWith('Invalidate'),
        });
        return;
      case 'LargestImagePaint::Candidate':
        if (typeof data.DOMNodeId === 'number' && typeof data.imageUrl === 'string') {
          imagePaints.push({
            nodeId: data.DOMNodeId,
            url: data.imageUrl,
            frame: typeof args.frame === 'string' ? args.frame : null,
          });
        }
        return;
      case 'MarkDOMContent':
        dcl.push({ ts, frame: typeof data.frame === 'string' ? data.frame : null, data });
        return;
      case 'MarkLoad':
        loads.push({ ts, frame: typeof data.frame === 'string' ? data.frame : null, data });
        return;
      case 'LayoutShift': {
        const score = Number(data.weighted_score_delta ?? data.score ?? 0);
        if (Number.isFinite(score)) {
          shifts.push({
            ts,
            frame: typeof args.frame === 'string' ? args.frame : null,
            data,
            score,
            recentInput: !!data.had_recent_input,
          });
        }
        return;
      }
      case 'ResourceSendRequest':
        if (data.resourceType === 'Document' && typeof data.requestId === 'string') {
          docRequests.set(data.requestId, {
            url: String(data.url ?? ''),
            frame: typeof data.frame === 'string' ? data.frame : null,
            sendTs: ts,
          });
        }
        break;
      case 'ResourceReceiveResponse':
        if (typeof data.requestId === 'string') {
          const t = data.timing;
          const start = Number(t?.receiveHeadersStart ?? t?.receiveHeadersEnd);
          const firstByteUs =
            t && typeof t.requestTime === 'number' && Number.isFinite(start) && start >= 0
              ? t.requestTime * 1e6 + start * 1000
              : null;
          docResponses.set(data.requestId, { ts, firstByteUs });
        }
        break;
      case 'Profile': {
        const p = profileOf(pid, e.id);
        p.tid = tid;
        if (typeof data.startTime === 'number') p.startTime = data.startTime;
        return;
      }
      case 'ProfileChunk': {
        const p = profileOf(pid, e.id);
        const cpu = data.cpuProfile ?? {};
        for (const n of Array.isArray(cpu.nodes) ? cpu.nodes : []) {
          if (typeof n?.id === 'number') {
            p.nodes.set(n.id, {
              frame: n.callFrame ?? {},
              parent: typeof n.parent === 'number' ? n.parent : null,
            });
          }
        }
        const samples = Array.isArray(cpu.samples) ? cpu.samples : [];
        const deltas = Array.isArray(data.timeDeltas) ? data.timeDeltas : [];
        for (let i = 0; i < samples.length; i++) {
          if (samplesKept >= TRACE_MAX_SAMPLES) break;
          p.samples.push(Number(samples[i]));
          p.deltas.push(Number(deltas[i] ?? 0));
          samplesKept++;
        }
        return;
      }
    }
    if (!name || pid < 0 || tid < 0 || !Number.isFinite(ts)) return;
    if (ph === 'X' && typeof e.dur === 'number' && e.dur >= 0) {
      pushSlice(pid, tid, ts, e.dur, name);
    } else if (ph === 'B') {
      const k = `${pid}:${tid}`;
      const stack = openB.get(k) ?? [];
      stack.push({ ts, name });
      openB.set(k, stack);
    } else if (ph === 'E') {
      const open = openB.get(`${pid}:${tid}`)?.pop();
      if (open) pushSlice(pid, tid, open.ts, Math.max(0, ts - open.ts), open.name);
    }
  }

  function finish(): TraceSummary {
    const round = (n: number) => Math.round(n * 10) / 10;
    const hasRange = Number.isFinite(minTs) && Number.isFinite(maxTs);
    const windowMs = hasRange ? round((maxTs - minTs) / 1000) : 0;

    // The main frame and the renderer process it ended up in.
    if (bound) mainFrame = bound;
    const mainCommits = commits.filter((c) => (mainFrame ? c.frame === mainFrame : !c.parent));
    if (!mainFrame && mainCommits.length) mainFrame = mainCommits[0].frame;
    // The measured load is the first one; every measurement below comes from
    // its interval (up to the next load of the frame) and its renderer, so
    // nothing is mixed in from another load.
    const frameNavs = navs
      .filter(
        (n) =>
          n.url &&
          n.url !== 'about:blank' &&
          (bound ? n.frame === bound : !mainFrame || !n.frame || n.frame === mainFrame),
      )
      .sort((a, b) => a.ts - b.ts);
    const nav = frameNavs[0];
    const navEnd = frameNavs.find((n) => nav && n.ts > nav.ts)?.ts ?? Infinity;
    if (!mainFrame && nav?.frame) mainFrame = nav.frame;
    const lastCommit = [...mainCommits].sort((a, b) => a.ts - b.ts).pop();
    // navigationStart is emitted by the renderer that loads the document.
    const rendererPid = nav
      ? nav.pid !== null && nav.pid >= 0
        ? nav.pid
        : (lastCommit?.pid ?? mainFramePid)
      : (lastCommit?.pid ?? mainFramePid ?? null);
    const inLoad = (ts: number) => (!nav || ts >= nav.ts) && ts < navEnd;
    const t0 = nav && !recordingWindow ? nav.ts : hasRange ? minTs : 0;
    const rel = (ts: number) => round((ts - t0) / 1000);
    /** Load timings count from navigation start in either window. */
    const relNav = (ts: number) => round((ts - (nav ? nav.ts : t0)) / 1000);
    /** Work counted: the whole recording, or the measured load's interval. */
    const inWindow = (ts: number) => recordingWindow || inLoad(ts);
    const measuredFrom = recordingWindow || !nav ? -Infinity : nav.ts;
    const measuredTo = recordingWindow ? Infinity : navEnd;
    const isMain = (m: Mark) => (bound ? m.frame === bound : isMainUnbound(m));
    const isMainUnbound = (m: Mark) =>
      !mainFrame ||
      m.frame === mainFrame ||
      m.data?.isOutermostMainFrame === true ||
      (m.frame === null && m.data?.isMainFrame === true);
    const after = (m: Mark) => inLoad(m.ts);
    const firstMark = (list: Mark[]) =>
      list.filter((m) => isMain(m) && after(m)).sort((a, b) => a.ts - b.ts)[0] ?? null;

    // TTFB from the main document's response.
    let ttfb: number | null = null;
    if (nav) {
      for (const [id, req] of docRequests) {
        if (!inLoad(req.sendTs)) continue;
        if (bound ? req.frame !== bound : mainFrame && req.frame && req.frame !== mainFrame)
          continue;
        const res = docResponses.get(id);
        if (!res) continue;
        const at = res.firstByteUs ?? res.ts;
        ttfb = round(Math.max(0, at - nav.ts) / 1000);
        break;
      }
    }
    const fcpMark = firstMark(fcps);
    const dclMark = firstMark(dcl);
    const loadMark = firstMark(loads);

    // LCP: the last candidate standing (an invalidate clears it).
    let lcpCandidate: Mark | null = null;
    for (const ev of [...lcpEvents].sort((a, b) => a.ts - b.ts)) {
      if (!isMain(ev) || !after(ev)) continue;
      lcpCandidate = ev.invalidate ? null : ev;
    }
    let lcp: TraceSummary['lcp'] = null;
    if (lcpCandidate) {
      const d = lcpCandidate.data ?? {};
      const nodeId = typeof d.nodeId === 'number' ? d.nodeId : null;
      const image =
        nodeId !== null
          ? imagePaints
              .filter(
                (p) => p.nodeId === nodeId && (!bound || p.frame === null || p.frame === bound),
              )
              .pop()
          : null;
      lcp = {
        ms: relNav(lcpCandidate.ts),
        type: typeof d.type === 'string' ? d.type : null,
        size: typeof d.size === 'number' ? d.size : null,
        nodeId,
        url: image?.url ?? null,
      };
    }

    // CLS: session windows of shifts without recent input.
    const counted = shifts
      .filter((s) => !s.recentInput && isMain(s) && inWindow(s.ts))
      .sort((a, b) => a.ts - b.ts);
    let best = 0;
    let windows = 0;
    let winStart = -Infinity;
    let last = -Infinity;
    let sum = 0;
    // A navigation starts a new page, and CLS is per page: a session window
    // never spans one, whatever the gap.
    const navTimes = frameNavs.map((n) => n.ts);
    const navBetween = (from: number, to: number) => navTimes.some((t) => t > from && t <= to);
    for (const s of counted) {
      if (s.ts - last > 1_000_000 || s.ts - winStart > 5_000_000 || navBetween(last, s.ts)) {
        windows++;
        winStart = s.ts;
        sum = 0;
      }
      sum += s.score;
      last = s.ts;
      if (sum > best) best = sum;
    }
    const rect = (r: unknown): [number, number, number, number] | undefined =>
      Array.isArray(r) && r.length >= 4 ? (r.slice(0, 4).map(Number) as any) : undefined;
    const largest: TraceShift[] = [...counted]
      .sort((a, b) => b.score - a.score)
      .slice(0, TRACE_MAX_SHIFTS)
      .map((s) => ({
        atMs: rel(s.ts),
        score: Math.round(s.score * 10_000) / 10_000,
        nodes: (Array.isArray(s.data.impacted_nodes) ? s.data.impacted_nodes : [])
          .filter((n: any) => typeof n?.node_id === 'number')
          .slice(0, 3)
          .map((n: any) => ({
            nodeId: n.node_id,
            ...(rect(n.old_rect) ? { from: rect(n.old_rect) } : {}),
            ...(rect(n.new_rect) ? { to: rect(n.new_rect) } : {}),
          })),
      }));

    // The main threads measured: in a load window the loading renderer's; in
    // a recording window every renderer the frame used during it (a
    // navigation can move it to another process). Each is the renderer's
    // CrRendererMain, else its busiest task runner.
    const taskTime = new Map<string, number>();
    for (let i = 0; i < slices; i++) {
      if (!TASK_NAMES.has(names[sName[i]])) continue;
      const k = `${sPid[i]}:${sTid[i]}`;
      taskTime.set(k, (taskTime.get(k) ?? 0) + sDur[i]);
    }
    const rendererMains = [...threadNames]
      .filter(([, n]) => n === 'CrRendererMain')
      .map(([k]) => k);
    const threadOf = (pid: number | null): string | undefined => {
      if (pid === null) return undefined;
      const inR = (k: string) => k.startsWith(`${pid}:`);
      return (
        rendererMains.find(inR) ??
        [...taskTime.entries()].filter(([k]) => inR(k)).sort((a, b) => b[1] - a[1])[0]?.[0]
      );
    };
    let threadKeys: string[];
    if (recordingWindow) {
      const pids = new Set<number>();
      for (const p of [
        mainFramePid,
        ...frameNavs.map((n) => n.pid),
        ...mainCommits.map((c) => c.pid),
      ]) {
        if (typeof p === 'number' && p >= 0) pids.add(p);
      }
      if (!pids.size && rendererPid !== null) pids.add(rendererPid);
      threadKeys = [...pids].map(threadOf).filter((k): k is string => !!k);
    } else {
      // Bound to a frame, only its own renderer counts: never another tab's.
      const pick = bound
        ? threadOf(rendererPid)
        : (threadOf(rendererPid) ??
          [...rendererMains].sort((a, b) => (taskTime.get(b) ?? 0) - (taskTime.get(a) ?? 0))[0] ??
          [...taskTime.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]);
      threadKeys = pick ? [pick] : [];
    }

    const mainThread = {
      scripting: 0,
      rendering: 0,
      painting: 0,
      loading: 0,
      other: 0,
      totalMs: 0,
    };
    const tasks: Array<{ ts: number; dur: number; thread: string }> = [];
    for (const threadKey of threadKeys) {
      const [mainPid, mainTid] = threadKey.split(':').map(Number);
      // Slices are taken by overlap with the measured interval, not by where
      // they start, and their time is clipped to it: a task that began just
      // before the navigation still counts for the part inside the load.
      const idx: number[] = [];
      const cStart = new Map<number, number>();
      const cEnd = new Map<number, number>();
      for (let i = 0; i < slices; i++) {
        if (sPid[i] !== mainPid || sTid[i] !== mainTid) continue;
        const start = sTs[i];
        const end = start + sDur[i];
        const overlaps =
          end > start
            ? start < measuredTo && end > measuredFrom
            : start >= measuredFrom && start < measuredTo;
        if (!overlaps) continue;
        idx.push(i);
        cStart.set(i, Math.max(start, measuredFrom));
        cEnd.set(i, Math.min(end, measuredTo));
      }
      idx.sort(
        (a, b) =>
          cStart.get(a)! - cStart.get(b)! ||
          cEnd.get(b)! - cStart.get(b)! - (cEnd.get(a)! - cStart.get(a)!),
      );
      const stack: Array<{ end: number; cat: MainThreadCategory }> = [];
      const self = new Float64Array(idx.length);
      const cats: MainThreadCategory[] = new Array(idx.length);
      const parentOf = new Int32Array(idx.length).fill(-1);
      const stackIdx: number[] = [];
      for (let j = 0; j < idx.length; j++) {
        const i = idx[j];
        const ts = cStart.get(i)!;
        const end = cEnd.get(i)!;
        while (stack.length && stack[stack.length - 1].end <= ts) {
          stack.pop();
          stackIdx.pop();
        }
        const parent = stack.length ? stackIdx[stackIdx.length - 1] : -1;
        const name = names[sName[i]];
        const cat = traceCategoryOf(name) ?? (parent >= 0 ? cats[parent] : 'other');
        cats[j] = cat;
        self[j] = end - ts;
        if (parent >= 0) {
          parentOf[j] = parent;
          // A child that runs past its parent is clipped to it.
          const pEnd = stack[stack.length - 1].end;
          self[parent] -= Math.min(end, pEnd) - ts;
        } else if (TASK_NAMES.has(name)) {
          // The whole task: whether it is long, and its blocking time (which
          // clips it to its own window below), depend on all of it.
          tasks.push({ ts: sTs[i], dur: sDur[i], thread: threadKey });
        }
        stack.push({ end, cat });
        stackIdx.push(j);
      }
      for (let j = 0; j < idx.length; j++) {
        const v = Math.max(0, self[j]) / 1000;
        mainThread[cats[j]] += v;
        mainThread.totalMs += v;
      }
    }
    for (const k of [
      'scripting',
      'rendering',
      'painting',
      'loading',
      'other',
      'totalMs',
    ] as const) {
      mainThread[k] = round(mainThread[k]);
    }

    // Long tasks and blocking time.
    const long = tasks.filter((t) => t.dur / 1000 > LONG_TASK_MS);
    const fcpTs = fcpMark?.ts ?? null;
    // As Chrome computes it (devtools-frontend TBTUtils): each task is
    // clipped to the window first, and the clipped part beyond 50 ms counts.
    // The window runs from FCP (a load) or the recording start, to the end
    // of the measured load or of the recording.
    const tbtStart = !recordingWindow && fcpTs !== null ? fcpTs : hasRange ? minTs : 0;
    const tbtEnd = recordingWindow ? maxTs : Math.min(navEnd, maxTs);
    const tbtMs = round(
      tasks.reduce((sum, t) => {
        const clipped = (Math.min(t.ts + t.dur, tbtEnd) - Math.max(t.ts, tbtStart)) / 1000;
        return clipped >= LONG_TASK_MS ? sum + clipped - LONG_TASK_MS : sum;
      }, 0),
    );

    // CPU samples per measured thread, in time order: a task's functions come
    // from its own thread's samples only.
    const samplesByThread = new Map<string, { times: number[]; frames: any[] }>();
    let cpuSamples = 0;
    for (const threadKey of threadKeys) {
      const [pid, tid] = threadKey.split(':').map(Number);
      const mine = [...profiles.values()].filter((p) => p.pid === pid);
      const forThread = mine.filter((p) => p.tid === tid);
      const ts: number[] = [];
      const fr: any[] = [];
      for (const p of forThread.length ? forThread : mine.length === 1 ? mine : []) {
        if (p.startTime === null) continue;
        let t = p.startTime;
        for (let i = 0; i < p.samples.length; i++) {
          t += p.deltas[i];
          ts.push(t);
          fr.push(p.nodes.get(p.samples[i])?.frame ?? null);
        }
      }
      const order = ts.map((_, i) => i).sort((a, b) => ts[a] - ts[b]);
      samplesByThread.set(threadKey, {
        times: order.map((i) => ts[i]),
        frames: order.map((i) => fr[i]),
      });
      cpuSamples += ts.length;
    }
    const lowerBound = (times: number[], x: number) => {
      let lo = 0;
      let hi = times.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (times[mid] < x) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
    const topFunctions = (ts: number, dur: number, thread: string): TraceFunction[] => {
      const end = ts + dur;
      const byFn = new Map<string, TraceFunction>();
      const { times: sTimes, frames: sFrames } = samplesByThread.get(thread) ?? {
        times: [],
        frames: [],
      };
      for (let i = lowerBound(sTimes, ts); i < sTimes.length && sTimes[i] < end; i++) {
        const f = sFrames[i];
        const fnName = typeof f?.functionName === 'string' ? f.functionName : '';
        if (fnName === '(idle)' || fnName === '(root)' || fnName === '(program)') continue;
        const next = i + 1 < sTimes.length ? Math.min(sTimes[i + 1], end) : end;
        const ms = Math.max(0, next - sTimes[i]) / 1000;
        const url = typeof f?.url === 'string' ? f.url : '';
        const line = (Number(f?.lineNumber) || 0) + 1;
        const column = (Number(f?.columnNumber) || 0) + 1;
        const k = `${fnName}|${url}|${line}|${column}`;
        const cur = byFn.get(k);
        if (cur) cur.selfMs += ms;
        else byFn.set(k, { name: fnName || '(anonymous)', url, line, column, selfMs: ms });
      }
      return [...byFn.values()]
        .sort((a, b) => b.selfMs - a.selfMs)
        .slice(0, TRACE_FUNCTIONS_PER_TASK)
        .map((f) => ({ ...f, selfMs: round(f.selfMs) }));
    };

    return {
      origin: nav && !recordingWindow ? 'navigation' : 'recording',
      windowMs,
      navigation: nav ? { url: nav.url, count: frameNavs.length } : null,
      timings: {
        ttfb,
        domContentLoaded: dclMark ? relNav(dclMark.ts) : null,
        load: loadMark ? relNav(loadMark.ts) : null,
        fcp: fcpMark ? relNav(fcpMark.ts) : null,
      },
      lcp,
      cls: {
        score: Math.round(best * 10_000) / 10_000,
        shifts: counted.length,
        windows,
        largest,
      },
      longTasks: {
        count: long.length,
        totalMs: round(long.reduce((s, t) => s + t.dur / 1000, 0)),
        tbtMs,
        tbtFrom: recordingWindow || fcpTs === null ? 'recording' : 'fcp',
        top: [...long]
          .sort((a, b) => b.dur - a.dur)
          .slice(0, TRACE_MAX_LONG_TASKS)
          .map((t) => ({
            atMs: rel(t.ts),
            durMs: round(t.dur / 1000),
            functions: topFunctions(t.ts, t.dur, t.thread),
          })),
      },
      mainThread,
      notes: {
        mainThreadFound: threadKeys.length > 0,
        cpuSamples,
        events: eventCount,
        eventsSkipped: 0,
        slicesDropped,
      },
    };
  }

  return { add, finish };
}

/** Summary of a whole trace given as events (tests, small traces). */
export function buildTraceSummary(
  events: TraceEvent[],
  opts: TraceSummaryOptions = {},
): TraceSummary {
  const s = createTraceSummarizer(opts);
  for (const e of events) s.add(e);
  return s.finish();
}

/** Summary of trace file text given in chunks. */
export function summarizeTraceText(
  chunks: Iterable<string>,
  opts: TraceSummaryOptions = {},
): TraceSummary {
  const s = createTraceSummarizer(opts);
  const p = createTraceEventParser((e) => s.add(e));
  for (const c of chunks) p.write(c);
  const out = s.finish();
  const st = p.stats();
  out.notes.eventsSkipped = st.skipped + st.bad;
  return out;
}

// ====================================================================== heap

/** Above these, retained sizes are not computed (shallow sizes and counts only). */
export const HEAP_MAX_NODES_FOR_RETAINED = 2_500_000;
export const HEAP_MAX_EDGES_FOR_RETAINED = 12_000_000;
export const HEAP_TOP_CONSTRUCTORS = 15;
export const HEAP_TOP_OBJECTS = 10;
export const HEAP_DETACHED_TYPES = 10;
export const HEAP_DETACHED_SAMPLES = 3;
const HEAP_PATH_MAX_HOPS = 10;
const HEAP_STRING_CHARS = 120;

export interface HeapConstructorRow {
  name: string;
  count: number;
  selfBytes: number;
}

export interface HeapObjectRow {
  name: string;
  /** Snapshot object id (the @id DevTools shows). */
  id: number;
  selfBytes: number;
  retainedBytes: number;
  /** From a GC root to the object, shortest path, e.g. `Window.store → Map → Foo`. */
  path: string;
}

export interface HeapSummary {
  totalBytes: number;
  nodes: number;
  edges: number;
  /** `exact` from the dominator tree; `none` when the snapshot was over the node or edge cap. */
  retained: 'exact' | 'none';
  /** Why retained sizes were not computed. */
  retainedNote?: string;
  constructors: HeapConstructorRow[];
  constructorCount: number;
  largest: HeapObjectRow[];
  /** Objects no GC root reaches (garbage the collector had not freed). */
  unreachable: number;
  detached: {
    count: number;
    byType: Array<{ type: string; count: number }>;
    samples: Array<{ type: string; id: number; path: string }>;
  };
}

/**
 * Objects whose ids a compare basis keeps, about 17 bytes each. Also the
 * packing span for sorting by id: ids are below 2^32, so id * 2^21 + index
 * stays an exact double.
 */
export const HEAP_COMPARE_MAX_OBJECTS = 2_000_000;
/** A basis object's id, class, size and detached flag, in bytes. */
export const HEAP_BASIS_BYTES_PER_OBJECT = 17;
const BASIS_INDEX_SPAN = 2 ** 21;
/** Constructors listed as growers in a comparison. */
export const HEAP_COMPARE_TOP = 15;

/**
 * What a later snapshot is compared against: every constructor's count and
 * size, and, when the snapshot was small enough, every object's id, class,
 * size and detached flag, sorted by id. Never the snapshot file or its strings.
 */
export interface HeapCompareBasis {
  totalBytes: number;
  nodes: number;
  /** Every constructor (class) of the snapshot; `objects.cls` indexes this list. */
  classes: Array<{ name: string; count: number; selfBytes: number }>;
  /** Detached DOM objects: native nodes, and JS wrappers counted separately. */
  detached: { native: number; object: number };
  objects: {
    /** Snapshot object ids, ascending. V8 keeps an object's id across snapshots of one page. */
    ids: Uint32Array;
    cls: Uint32Array;
    sizes: Float64Array;
    /** 1: a detached native DOM node, 2: a detached wrapper object, 0: neither. */
    detached: Uint8Array;
  } | null;
  /** Why `objects` is null. */
  objectsNote?: string;
  /** Rough memory the basis holds. */
  bytes: number;
}

/**
 * Parse a `.heapsnapshot` (V8 heap snapshot JSON) from text chunks and
 * summarize it. Numbers go straight into typed arrays; only the strings the
 * summary prints are kept, so the snapshot text itself is never held.
 */
export function createHeapSnapshotSummarizer(
  opts: {
    maxNodesForRetained?: number;
    maxEdgesForRetained?: number;
    /** Also build a compact basis for comparing with a later snapshot (see `basis()`). */
    compareBasis?: boolean;
    /** Above this many objects the basis keeps no object ids (net change only). */
    maxBasisObjects?: number;
  } = {},
) {
  const maxNodes = opts.maxNodesForRetained ?? HEAP_MAX_NODES_FOR_RETAINED;
  const maxEdges = opts.maxEdgesForRetained ?? HEAP_MAX_EDGES_FOR_RETAINED;
  const basisOn = !!opts.compareBasis;
  const maxBasis = Math.min(
    opts.maxBasisObjects ?? HEAP_COMPARE_MAX_OBJECTS,
    HEAP_COMPARE_MAX_OBJECTS,
  );

  type State =
    | 'start'
    | 'key'
    | 'keystr'
    | 'colon'
    | 'value'
    | 'capture'
    | 'nums'
    | 'strs'
    | 'str'
    | 'skip'
    | 'scalar'
    | 'done';
  let state: State = 'start';
  let key = '';
  let keyBuf = '';
  let esc = false;
  // capture (the small "snapshot" object) and skip share depth / string tracking
  let depth = 0;
  let inStr = false;
  let captureBuf: string[] = [];
  // numbers
  let numTarget: 'nodes' | 'edges' | null = null;
  let num = 0;
  let numHas = false;
  let numFrac = false;
  // strings
  let strIndex = 0;
  let strBuf: string[] | null = null;
  let strLen = 0;
  let uLeft = 0;
  let uCode = 0;

  let meta: any = null;
  let nodeFields: string[] = [];
  let edgeFields: string[] = [];
  let nodeTypes: string[] = [];
  let edgeTypes: string[] = [];
  let nfc = 0;
  let efc = 0;
  let declaredNodes = 0;
  let declaredEdges = 0;
  let storeGraph = false;
  let nodesArr = new Uint32Array(0);
  /**
   * Node self sizes, kept whole: V8 reports sizes above 4 GiB (large
   * external backing stores), which a 32-bit field would clamp. The other
   * node and edge fields are indexes and ids, far below 2^32 under the caps.
   */
  let selfSizes = new Float64Array(0);
  let edgesArr = new Uint32Array(0);
  let nodeVals = 0;
  let edgeVals = 0;
  const rowBuf: number[] = [];
  // streaming aggregation (works even when the graph is not stored)
  let totalBytes = 0;
  let nodeCount = 0;
  const classAgg = new Map<number, { count: number; self: number }>();
  const detachedAgg = new Map<number, number>();
  /** Names of native nodes, for snapshots that mark detached nodes only by name. */
  const nativeNames = new Set<number>();
  let detachedCount = 0;
  let iType = -1;
  let iName = -1;
  let iId = -1;
  let iSelf = -1;
  let iEdgeCount = -1;
  let iDetached = -1;
  let eType = -1;
  let eName = -1;
  let eTo = -1;
  let typeObject = -1;
  let typeNative = -1;
  let typeHidden = -1;
  let typeCode = -1;
  let typeSynthetic = -1;
  let edgeWeak = -1;
  let edgeShortcut = -1;
  let edgeElement = -1;
  let edgeHidden = -1;

  // compare basis: one entry per object, in snapshot order (sorted by id in end())
  let bCollect = false;
  let bNote: string | null = null;
  let bLen = 0;
  let bIds = new Uint32Array(0);
  let bKeys = new Uint32Array(0);
  let bSizes = new Float64Array(0);
  let bFlags = new Uint8Array(0);
  let basisOut: HeapCompareBasis | null = null;

  function basisGrow(min: number) {
    let cap = Math.max(1024, bIds.length);
    while (cap < min) cap *= 2;
    cap = Math.min(cap, maxBasis);
    const grow = <A extends Uint32Array | Float64Array | Uint8Array>(
      a: A,
      make: (n: number) => A,
    ) => {
      const b = make(cap);
      b.set(a.subarray(0, bLen));
      return b;
    };
    bIds = grow(bIds, (n) => new Uint32Array(n));
    bKeys = grow(bKeys, (n) => new Uint32Array(n));
    bSizes = grow(bSizes, (n) => new Float64Array(n));
    bFlags = grow(bFlags, (n) => new Uint8Array(n));
  }

  function basisStop(note: string) {
    bCollect = false;
    bNote = note;
    bLen = 0;
    bIds = new Uint32Array(0);
    bKeys = new Uint32Array(0);
    bSizes = new Float64Array(0);
    bFlags = new Uint8Array(0);
  }

  function tooManyForIds(n: number): string {
    return `the snapshot has ${n.toLocaleString('en-US')} objects, more than the ${maxBasis.toLocaleString('en-US')} whose ids are kept for a comparison`;
  }

  // analysis results (before strings)
  let analysis: {
    wanted: Set<number>;
    finish: (strings: Map<number, string>) => HeapSummary;
  } | null = null;
  const strings = new Map<number, string>();
  let keepAllStrings = true;

  function setupMeta(m: any) {
    meta = m;
    nodeFields = m?.meta?.node_fields ?? [];
    edgeFields = m?.meta?.edge_fields ?? [];
    nodeTypes = Array.isArray(m?.meta?.node_types?.[0]) ? m.meta.node_types[0] : [];
    edgeTypes = Array.isArray(m?.meta?.edge_types?.[0]) ? m.meta.edge_types[0] : [];
    nfc = nodeFields.length;
    efc = edgeFields.length;
    iType = nodeFields.indexOf('type');
    iName = nodeFields.indexOf('name');
    iId = nodeFields.indexOf('id');
    iSelf = nodeFields.indexOf('self_size');
    iEdgeCount = nodeFields.indexOf('edge_count');
    iDetached = nodeFields.indexOf('detachedness');
    eType = edgeFields.indexOf('type');
    eName = edgeFields.indexOf('name_or_index');
    eTo = edgeFields.indexOf('to_node');
    typeObject = nodeTypes.indexOf('object');
    typeNative = nodeTypes.indexOf('native');
    typeHidden = nodeTypes.indexOf('hidden');
    typeCode = nodeTypes.indexOf('code');
    typeSynthetic = nodeTypes.indexOf('synthetic');
    edgeWeak = edgeTypes.indexOf('weak');
    edgeShortcut = edgeTypes.indexOf('shortcut');
    edgeElement = edgeTypes.indexOf('element');
    edgeHidden = edgeTypes.indexOf('hidden');
    declaredNodes = Number(m?.node_count ?? 0);
    declaredEdges = Number(m?.edge_count ?? 0);
    storeGraph =
      nfc > 0 &&
      efc > 0 &&
      declaredNodes > 0 &&
      declaredNodes <= maxNodes &&
      declaredEdges <= maxEdges;
    if (storeGraph) {
      nodesArr = new Uint32Array(declaredNodes * nfc);
      selfSizes = new Float64Array(declaredNodes);
      edgesArr = new Uint32Array(declaredEdges * efc);
    }
    if (basisOn) {
      if (iId < 0 || nfc === 0) bNote = 'the snapshot has no object ids';
      else if (declaredNodes > maxBasis) bNote = tooManyForIds(declaredNodes);
      else {
        bCollect = true;
        basisGrow(Math.max(1, declaredNodes));
      }
    }
  }

  /** Classes: named for objects and native nodes, by type otherwise (DevTools' grouping). */
  function classKey(type: number, name: number): number {
    return type === typeObject || type === typeNative ? name + 64 : type;
  }

  function onNodeRow(row: number[]) {
    nodeCount++;
    const type = row[iType] ?? 0;
    const name = row[iName] ?? 0;
    const self = row[iSelf] ?? 0;
    totalBytes += self;
    const k = classKey(type, name);
    const agg = classAgg.get(k);
    if (agg) {
      agg.count++;
      agg.self += self;
    } else classAgg.set(k, { count: 1, self });
    if (iDetached < 0 && type === typeNative && nativeNames.size < 50_000) nativeNames.add(name);
    if (iDetached >= 0 && row[iDetached] === 2 && (type === typeNative || type === typeObject)) {
      // Count native nodes; a wrapper object is counted only when there is no native one.
      const dk = type === typeNative ? name : -1 - name;
      detachedAgg.set(dk, (detachedAgg.get(dk) ?? 0) + 1);
    }
    if (bCollect) {
      if (bLen >= maxBasis) basisStop(tooManyForIds(declaredNodes || nodeCount));
      else {
        if (bLen >= bIds.length) basisGrow(bLen + 1);
        const id = row[iId] ?? 0;
        bIds[bLen] = Math.min(id, 0xffffffff);
        bKeys[bLen] = k;
        bSizes[bLen] = self;
        bFlags[bLen] =
          iDetached >= 0 && row[iDetached] === 2
            ? type === typeNative
              ? 1
              : type === typeObject
                ? 2
                : 0
            : 0;
        bLen++;
      }
    }
  }

  function pushNumber(v: number) {
    if (numTarget === 'nodes') {
      if (storeGraph) {
        if (nodeVals < nodesArr.length) {
          if (nodeVals % nfc === iSelf) selfSizes[Math.floor(nodeVals / nfc)] = v;
          else nodesArr[nodeVals] = Math.min(v, 0xffffffff);
        }
      }
      nodeVals++;
      if (nfc > 0) {
        rowBuf.push(v);
        if (rowBuf.length === nfc) {
          onNodeRow(rowBuf);
          rowBuf.length = 0;
        }
      }
    } else if (numTarget === 'edges') {
      if (storeGraph && edgeVals < edgesArr.length) edgesArr[edgeVals] = Math.min(v, 0xffffffff);
      edgeVals++;
    }
  }

  function flushNum() {
    if (numHas) pushNumber(num);
    num = 0;
    numHas = false;
    numFrac = false;
  }

  function beginStrings() {
    if (!analysis && meta && nodeVals > 0) analysis = analyze();
    keepAllStrings = !analysis;
    strIndex = 0;
  }

  function stringDone() {
    if (strBuf) {
      strings.set(strIndex, strBuf.join(''));
      strBuf = null;
    }
    strIndex++;
  }

  function strChar(ch: string) {
    if (!strBuf) return;
    if (strLen < HEAP_STRING_CHARS) {
      strBuf.push(ch);
      strLen++;
    } else if (strLen === HEAP_STRING_CHARS) {
      strBuf.push('…');
      strLen++;
    }
  }

  function wantString(i: number): boolean {
    if (keepAllStrings) return true;
    return !!analysis?.wanted.has(i);
  }

  function write(chunk: string) {
    const n = chunk.length;
    for (let i = 0; i < n; i++) {
      const c = chunk.charCodeAt(i);
      switch (state) {
        case 'start':
          if (c === 123) state = 'key';
          break;
        case 'key':
          if (c === 34) {
            state = 'keystr';
            keyBuf = '';
          } else if (c === 125) state = 'done';
          break;
        case 'keystr':
          if (esc) {
            keyBuf += chunk[i];
            esc = false;
          } else if (c === 92) esc = true;
          else if (c === 34) {
            key = keyBuf;
            state = 'colon';
          } else if (keyBuf.length < 64) keyBuf += chunk[i];
          break;
        case 'colon':
          if (c === 58) state = 'value';
          break;
        case 'value':
          if (c === 32 || c === 10 || c === 13 || c === 9) break;
          if (key === 'snapshot' && c === 123) {
            state = 'capture';
            depth = 1;
            inStr = false;
            esc = false;
            captureBuf = ['{'];
          } else if ((key === 'nodes' || key === 'edges') && c === 91) {
            state = 'nums';
            numTarget = key;
            num = 0;
            numHas = false;
          } else if (key === 'strings' && c === 91) {
            state = 'strs';
            beginStrings();
          } else if (c === 123 || c === 91) {
            state = 'skip';
            depth = 1;
            inStr = false;
            esc = false;
          } else if (c === 34) {
            state = 'skip';
            depth = 0;
            inStr = true;
            esc = false;
          } else {
            state = 'scalar';
          }
          break;
        case 'capture': {
          // Find the closing brace fast, then copy the slice.
          const startI = i;
          for (; i < n; i++) {
            const d = chunk.charCodeAt(i);
            if (inStr) {
              if (esc) esc = false;
              else if (d === 92) esc = true;
              else if (d === 34) inStr = false;
            } else if (d === 34) inStr = true;
            else if (d === 123 || d === 91) depth++;
            else if (d === 125 || d === 93) {
              depth--;
              if (depth === 0) break;
            }
          }
          captureBuf.push(chunk.slice(startI, Math.min(i + 1, n)));
          if (i < n) {
            try {
              setupMeta(JSON.parse(captureBuf.join('')));
            } catch {
              setupMeta({});
            }
            captureBuf = [];
            state = 'key';
          }
          break;
        }
        case 'nums':
          if (c >= 48 && c <= 57) {
            if (!numFrac) num = num * 10 + (c - 48);
            numHas = true;
          } else if (c === 46 || c === 101 || c === 69) {
            numFrac = true;
          } else if (c === 44) flushNum();
          else if (c === 93) {
            flushNum();
            numTarget = null;
            state = 'key';
          }
          break;
        case 'strs':
          if (c === 34) {
            state = 'str';
            esc = false;
            uLeft = 0;
            strLen = 0;
            strBuf = wantString(strIndex) ? [] : null;
          } else if (c === 93) state = 'key';
          break;
        case 'str':
          if (uLeft > 0) {
            uCode = uCode * 16 + parseInt(chunk[i], 16);
            uLeft--;
            if (uLeft === 0) strChar(String.fromCharCode(uCode));
          } else if (esc) {
            esc = false;
            if (c === 117 /* u */) {
              uLeft = 4;
              uCode = 0;
            } else {
              const map: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' };
              strChar(map[chunk[i]] ?? chunk[i]);
            }
          } else if (c === 92) esc = true;
          else if (c === 34) {
            stringDone();
            state = 'strs';
          } else if (strBuf) {
            // Copy a run of plain characters at once.
            let j = i;
            while (j < n) {
              const d = chunk.charCodeAt(j);
              if (d === 34 || d === 92) break;
              j++;
            }
            const room = HEAP_STRING_CHARS - strLen;
            if (room > 0) {
              const piece = chunk.slice(i, Math.min(j, i + room));
              strBuf.push(piece);
              strLen += piece.length;
            }
            if (j - i > room && strLen === HEAP_STRING_CHARS) {
              strBuf.push('…');
              strLen++;
            }
            i = j - 1;
          } else {
            let j = i;
            while (j < n) {
              const d = chunk.charCodeAt(j);
              if (d === 34 || d === 92) break;
              j++;
            }
            i = j - 1;
          }
          break;
        case 'skip':
          if (inStr) {
            if (esc) esc = false;
            else if (c === 92) esc = true;
            else if (c === 34) {
              inStr = false;
              if (depth === 0) state = 'key';
            }
          } else if (c === 34) inStr = true;
          else if (c === 123 || c === 91) depth++;
          else if (c === 125 || c === 93) {
            depth--;
            if (depth === 0) state = 'key';
          }
          break;
        case 'scalar':
          if (c === 44) state = 'key';
          else if (c === 125) state = 'done';
          break;
        case 'done':
          return;
      }
    }
  }

  function className(type: number, name: number, str: Map<number, string>): string {
    if (type === typeObject || type === typeNative) return str.get(name) ?? '(unknown)';
    if (type === typeHidden) return '(system)';
    if (type === typeCode) return '(compiled code)';
    return `(${nodeTypes[type] ?? 'unknown'})`;
  }

  /** Graph analysis on the stored arrays; returns the strings it will print. */
  function analyze(): { wanted: Set<number>; finish: (s: Map<number, string>) => HeapSummary } {
    const wanted = new Set<number>();
    const N = storeGraph ? Math.min(declaredNodes, Math.floor(nodeVals / nfc)) : 0;
    const topClasses = [...classAgg.entries()]
      .sort((a, b) => b[1].self - a[1].self)
      .slice(0, HEAP_TOP_CONSTRUCTORS);
    for (const [k] of topClasses) if (k >= 64) wanted.add(k - 64);
    // A comparison matches constructors by name across snapshots: all of them.
    if (basisOn) for (const k of classAgg.keys()) if (k >= 64) wanted.add(k - 64);
    const detachedTypes = [...detachedAgg.entries()];
    const native = detachedTypes.filter(([k]) => k >= 0);
    const detachedRows = (native.length ? native : detachedTypes)
      .map(([k, count]) => ({ nameIdx: k >= 0 ? k : -1 - k, count }))
      .sort((a, b) => b.count - a.count);
    detachedCount = detachedRows.reduce((s, r) => s + r.count, 0);
    for (const r of detachedRows.slice(0, HEAP_DETACHED_TYPES)) wanted.add(r.nameIdx);
    for (const nm of nativeNames) wanted.add(nm);

    if (!storeGraph || N === 0) {
      const note =
        declaredNodes > maxNodes || declaredEdges > maxEdges
          ? `the snapshot has ${declaredNodes} nodes and ${declaredEdges} edges, over the ${maxNodes} / ${maxEdges} limit for computing retained sizes`
          : 'the snapshot has no node graph to analyse';
      return {
        wanted,
        finish: (str) => ({
          totalBytes,
          nodes: nodeCount,
          edges: declaredEdges || Math.floor(edgeVals / Math.max(1, efc)),
          retained: 'none',
          retainedNote: note,
          constructors: topClasses.map(([k, v]) => ({
            name: className(k >= 64 ? typeObject : k, k >= 64 ? k - 64 : 0, str),
            count: v.count,
            selfBytes: v.self,
          })),
          constructorCount: classAgg.size,
          largest: [],
          unreachable: 0,
          detached: {
            count: detachedCount,
            byType: detachedRows
              .slice(0, HEAP_DETACHED_TYPES)
              .map((r) => ({ type: detachedLabel(str.get(r.nameIdx)), count: r.count })),
            samples: [],
          },
        }),
      };
    }

    const E = Math.floor(Math.min(edgeVals, edgesArr.length) / efc);
    const nodeType = (o: number) => nodesArr[o * nfc + iType];
    const nodeName = (o: number) => nodesArr[o * nfc + iName];
    const nodeSelf = (o: number) => selfSizes[o];
    // First edge (ordinal) of each node.
    const firstEdge = new Uint32Array(N + 1);
    for (let o = 0; o < N; o++) firstEdge[o + 1] = firstEdge[o] + nodesArr[o * nfc + iEdgeCount];
    const ROOT = 0;
    const essential = (from: number, eo: number) => {
      const t = edgesArr[eo * efc + eType];
      if (t === edgeWeak) return false;
      if (t === edgeShortcut) return from === ROOT;
      return true;
    };
    const toOf = (eo: number) => Math.floor(edgesArr[eo * efc + eTo] / nfc);

    // DFS preorder from the root (iterative) for Lengauer-Tarjan, numbering 1..n.
    const dfnum = new Uint32Array(N); // 0 = not reached
    const vertex = new Uint32Array(N + 1);
    const parent = new Uint32Array(N + 1);
    let n = 0;
    {
      const stackNode = new Uint32Array(N);
      const stackEdge = new Uint32Array(N);
      let sp = 0;
      dfnum[ROOT] = ++n;
      vertex[n] = ROOT;
      stackNode[sp] = ROOT;
      stackEdge[sp] = firstEdge[ROOT];
      sp++;
      while (sp > 0) {
        const v = stackNode[sp - 1];
        const eo = stackEdge[sp - 1];
        if (eo >= firstEdge[v + 1] || eo >= E) {
          sp--;
          continue;
        }
        stackEdge[sp - 1] = eo + 1;
        if (!essential(v, eo)) continue;
        const w = toOf(eo);
        if (w >= N || dfnum[w] !== 0) continue;
        dfnum[w] = ++n;
        vertex[n] = w;
        parent[n] = dfnum[v];
        stackNode[sp] = w;
        stackEdge[sp] = firstEdge[w];
        sp++;
      }
    }
    // Predecessors (in dfnum space) of reached nodes over essential edges.
    const predCount = new Uint32Array(n + 2);
    for (let v = 0; v < N; v++) {
      if (!dfnum[v]) continue;
      for (let eo = firstEdge[v]; eo < firstEdge[v + 1] && eo < E; eo++) {
        if (!essential(v, eo)) continue;
        const w = toOf(eo);
        if (w < N && dfnum[w]) predCount[dfnum[w] + 1]++;
      }
    }
    for (let i = 1; i < n + 2; i++) predCount[i] += predCount[i - 1];
    const preds = new Uint32Array(predCount[n + 1]);
    const fill = predCount.slice();
    for (let v = 0; v < N; v++) {
      if (!dfnum[v]) continue;
      for (let eo = firstEdge[v]; eo < firstEdge[v + 1] && eo < E; eo++) {
        if (!essential(v, eo)) continue;
        const w = toOf(eo);
        if (w < N && dfnum[w]) preds[fill[dfnum[w]]++] = dfnum[v];
      }
    }
    // Lengauer-Tarjan (simple version with path compression), dfnum space.
    const semi = new Uint32Array(n + 1);
    const label = new Uint32Array(n + 1);
    const ancestor = new Uint32Array(n + 1);
    const idom = new Uint32Array(n + 1);
    const bucketHead = new Uint32Array(n + 1);
    const bucketNext = new Uint32Array(n + 1);
    for (let i = 1; i <= n; i++) {
      semi[i] = i;
      label[i] = i;
    }
    const compressStack: number[] = [];
    const evalNode = (v: number): number => {
      if (ancestor[v] === 0) return v;
      let x = v;
      while (ancestor[ancestor[x]] !== 0) {
        compressStack.push(x);
        x = ancestor[x];
      }
      while (compressStack.length) {
        const y = compressStack.pop()!;
        const a = ancestor[y];
        if (semi[label[a]] < semi[label[y]]) label[y] = label[a];
        ancestor[y] = ancestor[a];
      }
      return label[v];
    };
    for (let w = n; w >= 2; w--) {
      for (let p = predCount[w]; p < predCount[w + 1]; p++) {
        const u = evalNode(preds[p]);
        if (semi[u] < semi[w]) semi[w] = semi[u];
      }
      const s = semi[w];
      bucketNext[w] = bucketHead[s];
      bucketHead[s] = w;
      const pw = parent[w];
      ancestor[w] = pw;
      let v = bucketHead[pw];
      bucketHead[pw] = 0;
      while (v !== 0) {
        const next = bucketNext[v];
        const u = evalNode(v);
        idom[v] = semi[u] < semi[v] ? u : pw;
        v = next;
      }
    }
    for (let w = 2; w <= n; w++) {
      if (idom[w] !== semi[w]) idom[w] = idom[idom[w]];
    }
    idom[1] = 0;
    // Retained sizes: children before parents (reverse preorder).
    const retained = new Float64Array(n + 1);
    for (let w = n; w >= 1; w--) {
      retained[w] += nodeSelf(vertex[w]);
      if (w > 1) retained[idom[w]] += retained[w];
    }
    const unreachable = N - n;

    // Shortest retainer paths: BFS from the root over essential edges.
    const bfsParent = new Int32Array(N).fill(-1);
    const bfsEdge = new Uint32Array(N);
    {
      const queue = new Uint32Array(N);
      let head = 0;
      let tail = 0;
      queue[tail++] = ROOT;
      bfsParent[ROOT] = ROOT;
      while (head < tail) {
        const v = queue[head++];
        for (let eo = firstEdge[v]; eo < firstEdge[v + 1] && eo < E; eo++) {
          if (!essential(v, eo)) continue;
          const w = toOf(eo);
          if (w >= N || bfsParent[w] !== -1) continue;
          bfsParent[w] = v;
          bfsEdge[w] = eo;
          queue[tail++] = w;
        }
      }
    }
    const pathOf = (o: number): Array<{ node: number; edge: number }> => {
      const hops: Array<{ node: number; edge: number }> = [];
      let x = o;
      while (x !== ROOT && bfsParent[x] !== -1 && hops.length < 64) {
        hops.push({ node: x, edge: bfsEdge[x] });
        x = bfsParent[x];
      }
      hops.reverse();
      // Synthetic roots ("(GC roots)", "(Document DOM trees)") are dropped from the front.
      while (hops.length > 1 && nodeType(hops[0].node) === typeSynthetic) hops.shift();
      return hops.slice(-HEAP_PATH_MAX_HOPS);
    };
    const wantPath = (hops: Array<{ node: number; edge: number }>) => {
      for (const h of hops) {
        wanted.add(nodeName(h.node));
        const t = edgesArr[h.edge * efc + eType];
        if (t !== edgeElement && t !== edgeHidden) wanted.add(edgesArr[h.edge * efc + eName]);
      }
    };

    // Largest objects by retained size, skipping the system's own nodes.
    const skipTypes = new Set([typeSynthetic, typeHidden, typeCode]);
    const heapTop: Array<{ w: number; r: number }> = [];
    for (let w = 2; w <= n; w++) {
      const o = vertex[w];
      if (skipTypes.has(nodeType(o))) continue;
      const r = retained[w];
      if (heapTop.length < HEAP_TOP_OBJECTS) {
        heapTop.push({ w, r });
        heapTop.sort((a, b) => b.r - a.r);
      } else if (r > heapTop[heapTop.length - 1].r) {
        heapTop[heapTop.length - 1] = { w, r };
        heapTop.sort((a, b) => b.r - a.r);
      }
    }
    const largestPaths = heapTop.map((t) => {
      const o = vertex[t.w];
      wanted.add(nodeName(o));
      const hops = pathOf(o);
      wantPath(hops);
      return { o, r: t.r, hops };
    });

    // Detached DOM samples: for the most common types, one node each.
    const sampleTypes = new Set(detachedRows.slice(0, HEAP_DETACHED_SAMPLES).map((r) => r.nameIdx));
    const samples: Array<{ o: number; hops: Array<{ node: number; edge: number }> }> = [];
    if (iDetached >= 0 && sampleTypes.size) {
      const seen = new Set<number>();
      for (let o = 0; o < N && seen.size < sampleTypes.size; o++) {
        if (nodesArr[o * nfc + iDetached] !== 2) continue;
        const nm = nodeName(o);
        if (!sampleTypes.has(nm) || seen.has(nm)) continue;
        const t = nodeType(o);
        if (t !== typeNative && t !== typeObject) continue;
        seen.add(nm);
        const hops = pathOf(o);
        wantPath(hops);
        samples.push({ o, hops });
      }
    }

    return {
      wanted,
      finish: (str) => {
        const label = (o: number) => className(nodeType(o), nodeName(o), str);
        const pathText = (hops: Array<{ node: number; edge: number }>) => {
          if (!hops.length) return '(no path from a GC root)';
          const parts: string[] = [];
          for (let i = 0; i < hops.length; i++) {
            const h = hops[i];
            const next = hops[i + 1];
            let part = label(h.node);
            if (next) {
              const t = edgesArr[next.edge * efc + eType];
              const ni = edgesArr[next.edge * efc + eName];
              part += t === edgeElement || t === edgeHidden ? `[${ni}]` : `.${str.get(ni) ?? '?'}`;
            }
            parts.push(part);
          }
          return parts.join(' → ');
        };
        return {
          totalBytes,
          nodes: nodeCount,
          edges: E,
          retained: 'exact',
          constructors: topClasses.map(([k, v]) => ({
            name: className(k >= 64 ? typeObject : k, k >= 64 ? k - 64 : 0, str),
            count: v.count,
            selfBytes: v.self,
          })),
          constructorCount: classAgg.size,
          largest: largestPaths.map((p) => ({
            name: label(p.o),
            id: nodesArr[p.o * nfc + iId],
            selfBytes: nodeSelf(p.o),
            retainedBytes: p.r,
            path: pathText(p.hops),
          })),
          unreachable,
          detached: {
            count: detachedCount,
            byType: detachedRows
              .slice(0, HEAP_DETACHED_TYPES)
              .map((r) => ({ type: detachedLabel(str.get(r.nameIdx)), count: r.count })),
            samples: samples.map((s) => ({
              type: detachedLabel(str.get(nodeName(s.o))),
              id: nodesArr[s.o * nfc + iId],
              path: pathText(s.hops),
            })),
          },
        };
      },
    };
  }

  function end(): HeapSummary {
    if (!meta) throw new Error('Not a heap snapshot: no "snapshot" header.');
    // A snapshot cut short (a failed write, a stream that ended early) is not
    // summarized as if it were whole.
    if (state !== 'done') throw new Error('The heap snapshot is incomplete.');
    if (!analysis) analysis = analyze();
    const summary = analysis.finish(strings);
    // Older snapshots have no detachedness field; their DOM wrappers are named "Detached …".
    if (iDetached < 0) {
      const byType = new Map<string, number>();
      let count = 0;
      for (const [k, v] of classAgg) {
        if (k < 64) continue;
        const nm = strings.get(k - 64);
        if (nm && nm.startsWith('Detached ')) {
          count += v.count;
          const t = detachedLabel(nm);
          byType.set(t, (byType.get(t) ?? 0) + v.count);
        }
      }
      summary.detached = {
        count,
        byType: [...byType]
          .sort((a, b) => b[1] - a[1])
          .slice(0, HEAP_DETACHED_TYPES)
          .map(([type, c]) => ({ type, count: c })),
        samples: [],
      };
    }
    if (basisOn) basisOut = buildBasis();
    return summary;
  }

  function buildBasis(): HeapCompareBasis {
    const keyIdx = new Map<number, number>();
    const classes: HeapCompareBasis['classes'] = [];
    let namesBytes = 0;
    for (const [k, v] of classAgg) {
      keyIdx.set(k, classes.length);
      const name = className(k >= 64 ? typeObject : k, k >= 64 ? k - 64 : 0, strings);
      namesBytes += name.length * 2 + 48;
      classes.push({ name, count: v.count, selfBytes: v.self });
    }
    // Snapshots with no detachedness field mark detached DOM wrappers by name.
    const byName = iDetached < 0;
    const detachedClass = byName
      ? new Uint8Array(classes.length).map((_, i) =>
          classes[i].name.startsWith('Detached ') ? 1 : 0,
        )
      : null;
    let native = 0;
    let object = 0;
    if (byName) {
      classes.forEach((c, i) => {
        if (detachedClass![i]) native += c.count;
      });
    } else {
      for (const [dk, c] of detachedAgg) {
        if (dk >= 0) native += c;
        else object += c;
      }
    }
    let objects: HeapCompareBasis['objects'] = null;
    if (bCollect && bLen > 0) {
      const n = bLen;
      // Sort by id: the id and the entry's index packed into one exact double.
      const order = new Float64Array(n);
      for (let i = 0; i < n; i++) order[i] = bIds[i] * BASIS_INDEX_SPAN + i;
      order.sort();
      const ids = new Uint32Array(n);
      const cls = new Uint32Array(n);
      const sizes = new Float64Array(n);
      const flags = new Uint8Array(n);
      for (let j = 0; j < n; j++) {
        const id = Math.floor(order[j] / BASIS_INDEX_SPAN);
        const src = order[j] - id * BASIS_INDEX_SPAN;
        const c = keyIdx.get(bKeys[src]) ?? 0;
        ids[j] = id;
        cls[j] = c;
        sizes[j] = bSizes[src];
        flags[j] = detachedClass ? detachedClass[c] : bFlags[src];
      }
      objects = { ids, cls, sizes, detached: flags };
    }
    const note = objects ? undefined : (bNote ?? 'the snapshot has no objects');
    basisStop(bNote ?? '');
    return {
      totalBytes,
      nodes: nodeCount,
      classes,
      detached: { native, object },
      objects,
      ...(note ? { objectsNote: note } : {}),
      bytes: namesBytes + (objects ? objects.ids.length * HEAP_BASIS_BYTES_PER_OBJECT : 0),
    };
  }

  /** The compare basis, after `end()`; null unless `compareBasis` was asked for. */
  function basis(): HeapCompareBasis | null {
    return basisOut;
  }

  return { write, end, basis };
}

function detachedLabel(name: string | undefined): string {
  if (!name) return '(unknown)';
  return name.startsWith('Detached ') ? name.slice('Detached '.length) : name;
}

/** Summary of heap snapshot text given in chunks. */
export function summarizeHeapSnapshotText(
  chunks: Iterable<string>,
  opts?: Parameters<typeof createHeapSnapshotSummarizer>[0],
): HeapSummary {
  const s = createHeapSnapshotSummarizer(opts);
  for (const c of chunks) s.write(c);
  return s.end();
}

// ---------------------------------------------------------- heap comparison

/** One constructor in a comparison; added and freed are null in an aggregate comparison. */
export interface HeapCompareRow {
  name: string;
  added: number | null;
  freed: number | null;
  addedBytes: number | null;
  freedBytes: number | null;
  /** Change in the constructor's object count. */
  netObjects: number;
  /** Change in the constructor's shallow size, surviving objects that grew included. */
  netBytes: number;
}

export interface HeapComparison {
  /**
   * `objects`: by object id, so each object is new, freed or kept (DevTools'
   * Comparison view). `aggregate`: per-constructor totals only, net change.
   */
  mode: 'objects' | 'aggregate';
  /** Why the comparison is aggregate only. */
  modeNote?: string;
  before: { totalBytes: number; nodes: number; detached: number };
  after: { totalBytes: number; nodes: number; detached: number };
  totals: {
    added: number | null;
    addedBytes: number | null;
    freed: number | null;
    freedBytes: number | null;
    /** Change in heap size and object count between the snapshots. */
    netObjects: number;
    netBytes: number;
  };
  /** Constructors that grew, most net bytes first, cut at HEAP_COMPARE_TOP. */
  growers: HeapCompareRow[];
  growerCount: number;
  shrinkerCount: number;
  /** Detached DOM nodes in the later snapshot that were not detached (or did not exist) before; null in an aggregate comparison. */
  newDetached: { count: number; byType: Array<{ type: string; count: number }> } | null;
}

function detachedTotal(b: HeapCompareBasis): number {
  return b.detached.native || b.detached.object;
}

/**
 * Compare two snapshots of one page, `before` taken first. With object ids
 * on both sides and `identity` not false, objects are matched by id: an id
 * only in `after` was allocated, one only in `before` was freed. Otherwise
 * constructors are compared by their totals, which gives net change only.
 * Constructors are matched by name.
 */
export function compareHeapSnapshots(
  before: HeapCompareBasis,
  after: HeapCompareBasis,
  opts: { identity?: boolean; identityNote?: string } = {},
): HeapComparison {
  let mode: HeapComparison['mode'] = 'objects';
  let modeNote: string | undefined;
  if (opts.identity === false) {
    mode = 'aggregate';
    modeNote = opts.identityNote ?? 'objects cannot be matched between the two snapshots';
  } else if (!before.objects || !after.objects) {
    mode = 'aggregate';
    modeNote =
      (after.objects ? before.objectsNote : after.objectsNote) ?? 'object ids were not kept';
  }
  const rows = new Map<string, HeapCompareRow>();
  const row = (name: string): HeapCompareRow => {
    let r = rows.get(name);
    if (!r) {
      r =
        mode === 'objects'
          ? { name, added: 0, freed: 0, addedBytes: 0, freedBytes: 0, netObjects: 0, netBytes: 0 }
          : {
              name,
              added: null,
              freed: null,
              addedBytes: null,
              freedBytes: null,
              netObjects: 0,
              netBytes: 0,
            };
      rows.set(name, r);
    }
    return r;
  };
  let newDetached: HeapComparison['newDetached'] = null;
  const totals: HeapComparison['totals'] = {
    added: null,
    addedBytes: null,
    freed: null,
    freedBytes: null,
    netObjects: after.nodes - before.nodes,
    netBytes: after.totalBytes - before.totalBytes,
  };
  if (mode === 'objects') {
    const A = before.objects!;
    const B = after.objects!;
    // Detached native nodes when the later snapshot has any, else wrappers.
    const want = after.detached.native > 0 ? 1 : 2;
    const detachedByType = new Map<string, number>();
    let detachedCount = 0;
    const noteDetached = (cls: number) => {
      const t = detachedLabel(after.classes[cls]?.name);
      detachedByType.set(t, (detachedByType.get(t) ?? 0) + 1);
      detachedCount++;
    };
    let added = 0;
    let addedBytes = 0;
    let freed = 0;
    let freedBytes = 0;
    let i = 0;
    let j = 0;
    while (i < A.ids.length || j < B.ids.length) {
      if (j >= B.ids.length || (i < A.ids.length && A.ids[i] < B.ids[j])) {
        const r = row(before.classes[A.cls[i]]?.name ?? '(unknown)');
        r.freed!++;
        r.freedBytes! += A.sizes[i];
        freed++;
        freedBytes += A.sizes[i];
        i++;
      } else if (i >= A.ids.length || B.ids[j] < A.ids[i]) {
        const r = row(after.classes[B.cls[j]]?.name ?? '(unknown)');
        r.added!++;
        r.addedBytes! += B.sizes[j];
        added++;
        addedBytes += B.sizes[j];
        if (B.detached[j] === want) noteDetached(B.cls[j]);
        j++;
      } else {
        if (B.detached[j] === want && A.detached[i] !== want) noteDetached(B.cls[j]);
        i++;
        j++;
      }
    }
    Object.assign(totals, { added, addedBytes, freed, freedBytes });
    newDetached = {
      count: detachedCount,
      byType: [...detachedByType]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, HEAP_DETACHED_TYPES)
        .map(([type, count]) => ({ type, count })),
    };
  }
  // Net change comes from the constructor totals in both modes: an object
  // that survives can still grow (an array's backing store) or change class,
  // which allocated minus freed would miss.
  for (const c of before.classes) {
    const r = row(c.name);
    r.netObjects -= c.count;
    r.netBytes -= c.selfBytes;
  }
  for (const c of after.classes) {
    const r = row(c.name);
    r.netObjects += c.count;
    r.netBytes += c.selfBytes;
  }
  const all = [...rows.values()];
  const grew = (r: HeapCompareRow) => r.netBytes > 0 || (r.netBytes === 0 && r.netObjects > 0);
  const shrank = (r: HeapCompareRow) => r.netBytes < 0 || (r.netBytes === 0 && r.netObjects < 0);
  const growers = all
    .filter(grew)
    .sort(
      (a, b) =>
        b.netBytes - a.netBytes || b.netObjects - a.netObjects || (a.name < b.name ? -1 : 1),
    );
  return {
    mode,
    ...(modeNote ? { modeNote } : {}),
    before: { totalBytes: before.totalBytes, nodes: before.nodes, detached: detachedTotal(before) },
    after: { totalBytes: after.totalBytes, nodes: after.nodes, detached: detachedTotal(after) },
    totals,
    growers: growers.slice(0, HEAP_COMPARE_TOP),
    growerCount: growers.length,
    shrinkerCount: all.filter(shrank).length,
    newDetached,
  };
}

// ================================================================== coverage

export const COVERAGE_MAX_FILES = 40;

/** Profiler.takePreciseCoverage's ScriptCoverage, the parts read here. */
export interface JsScriptCoverage {
  scriptId?: string;
  url: string;
  functions: Array<{
    functionName?: string;
    isBlockCoverage?: boolean;
    ranges: Array<{ startOffset: number; endOffset: number; count: number }>;
  }>;
}

/** CSS.styleSheetAdded's header, the parts read here. */
export interface CssSheetHeader {
  styleSheetId: string;
  sourceURL: string;
  length?: number;
  isInline?: boolean;
}

/** CSS.stopRuleUsageTracking's RuleUsage. */
export interface CssRuleUsage {
  styleSheetId: string;
  startOffset: number;
  endOffset: number;
  used: boolean;
}

export interface CoverageFile {
  url: string;
  type: 'js' | 'css';
  /** Several scripts or sheets served under one URL (inline ones) are added up. */
  parts: number;
  totalBytes: number;
  unusedBytes: number;
}

export interface CoverageSummary {
  js: { totalBytes: number; unusedBytes: number; files: number };
  css: { totalBytes: number; unusedBytes: number; files: number };
  /** Most unused bytes first, cut at COVERAGE_MAX_FILES. */
  files: CoverageFile[];
  /** Scripts with no URL (eval, new Function) left out. */
  anonymousScripts: number;
}

/**
 * Bytes no executed block covers, for one script's block coverage. Ranges
 * nest; the innermost range's count applies. Bytes no range covers count as
 * used (the top-level function covers the whole script).
 */
export function jsScriptUnusedBytes(script: JsScriptCoverage): {
  total: number;
  unused: number;
} {
  type Pt = { offset: number; start: boolean; len: number; count: number };
  const points: Pt[] = [];
  let total = 0;
  for (const f of script.functions ?? []) {
    for (const r of f.ranges ?? []) {
      const s = Number(r.startOffset);
      const e = Number(r.endOffset);
      if (!(e > s)) continue;
      if (e > total) total = e;
      const len = e - s;
      points.push({ offset: s, start: true, len, count: Number(r.count) });
      points.push({ offset: e, start: false, len, count: Number(r.count) });
    }
  }
  points.sort((a, b) => {
    if (a.offset !== b.offset) return a.offset - b.offset;
    if (a.start !== b.start) return a.start ? 1 : -1; // ends first
    return a.start ? b.len - a.len : a.len - b.len; // outer starts first, inner ends first
  });
  const stack: number[] = [];
  let lastOffset = 0;
  let unused = 0;
  for (const p of points) {
    if (stack.length && p.offset > lastOffset && stack[stack.length - 1] === 0) {
      unused += p.offset - lastOffset;
    }
    lastOffset = p.offset;
    if (p.start) stack.push(p.count);
    else stack.pop();
  }
  return { total, unused };
}

/** Bytes of a sheet outside every used rule. */
export function cssSheetUnusedBytes(
  sheet: CssSheetHeader,
  usage: CssRuleUsage[],
): { total: number; unused: number } {
  const used = usage
    .filter((u) => u.used && u.endOffset > u.startOffset)
    .map((u) => [u.startOffset, u.endOffset] as [number, number])
    .sort((a, b) => a[0] - b[0]);
  let usedBytes = 0;
  let curS = -1;
  let curE = -1;
  let maxEnd = 0;
  for (const u of usage) if (u.endOffset > maxEnd) maxEnd = u.endOffset;
  for (const [s, e] of used) {
    if (s > curE) {
      if (curE > curS) usedBytes += curE - curS;
      curS = s;
      curE = e;
    } else if (e > curE) curE = e;
  }
  if (curE > curS) usedBytes += curE - curS;
  const total = Math.max(Number(sheet.length ?? 0) || 0, maxEnd);
  return { total, unused: Math.max(0, total - usedBytes) };
}

export function buildCoverageSummary(
  js: JsScriptCoverage[],
  css: { sheets: CssSheetHeader[]; usage: CssRuleUsage[] },
): CoverageSummary {
  const files = new Map<string, CoverageFile>();
  const add = (type: 'js' | 'css', url: string, total: number, unused: number) => {
    const k = `${type} ${url}`;
    const f = files.get(k);
    if (f) {
      f.parts++;
      f.totalBytes += total;
      f.unusedBytes += unused;
    } else files.set(k, { url, type, parts: 1, totalBytes: total, unusedBytes: unused });
  };
  let anonymousScripts = 0;
  for (const s of js) {
    if (!s.url) {
      anonymousScripts++;
      continue;
    }
    const { total, unused } = jsScriptUnusedBytes(s);
    if (total > 0) add('js', s.url, total, unused);
  }
  const bySheet = new Map<string, CssRuleUsage[]>();
  for (const u of css.usage) {
    const list = bySheet.get(u.styleSheetId) ?? [];
    list.push(u);
    bySheet.set(u.styleSheetId, list);
  }
  for (const sheet of css.sheets) {
    const { total, unused } = cssSheetUnusedBytes(sheet, bySheet.get(sheet.styleSheetId) ?? []);
    if (total > 0) add('css', sheet.sourceURL || '(constructed stylesheet)', total, unused);
  }
  const all = [...files.values()];
  const sum = (type: 'js' | 'css') => {
    const list = all.filter((f) => f.type === type);
    return {
      totalBytes: list.reduce((s, f) => s + f.totalBytes, 0),
      unusedBytes: list.reduce((s, f) => s + f.unusedBytes, 0),
      files: list.length,
    };
  };
  return {
    js: sum('js'),
    css: sum('css'),
    files: all
      .sort((a, b) => b.unusedBytes - a.unusedBytes || b.totalBytes - a.totalBytes)
      .slice(0, COVERAGE_MAX_FILES),
    anonymousScripts,
  };
}

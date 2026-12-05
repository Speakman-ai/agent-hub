/**
 * The `devtools` tool's measuring ops on the debug browser: a performance
 * trace, a heap snapshot, and JS and CSS coverage. Called by the inspector
 * (debug-browser-inspect.ts) with the recorder's own protocol client for the
 * tab; summaries are built by the pure code in shared/utils/devtoolsPerf.ts.
 *
 * Lifecycle rules:
 * - One trace at a time in the whole app (Chromium runs one tracing session
 *   per browser), one coverage run and one heap snapshot at a time. A second
 *   request gets a `busy` answer.
 * - A run is stopped and cleaned up when its tab closes, its window closes,
 *   DevTools or a pause displaces the recorder's client (any attach state
 *   but `recording`), its owner's turn ends (`endTurn`), or a timer fires.
 *   A page is never left tracing or collecting coverage.
 * - Domains a run needs (Page for load events, DOM / CSS / Profiler for
 *   coverage, HeapProfiler) are held: the inspector's page reads do not
 *   disable a held domain, and this module enables and disables through the
 *   tab's read queue so the two never interleave.
 * - Raw traces and snapshots stream to files on disk; the summary is built by
 *   reading the file back in chunks, so neither is held in memory whole.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import {
  DEVTOOLS_COVERAGE_DEFAULT_MS,
  DEVTOOLS_LOAD_TIMEOUT_MS,
  DEVTOOLS_SETTLE_DEFAULT_MS,
  DEVTOOLS_TRACE_DEFAULT_MS,
  type DevtoolsAction,
  type DevtoolsCaptureFile,
  type DevtoolsErrorCode,
  type DevtoolsHeapCompareResult,
  type DevtoolsPerfData,
  type DevtoolsRunConditions,
  webOriginOf,
} from '../shared/utils/devtoolsTool.js';
import {
  HEAP_BASIS_BYTES_PER_OBJECT,
  TRACE_CATEGORIES,
  buildCoverageSummary,
  compareHeapSnapshots,
  createHeapSnapshotSummarizer,
  createTraceEventParser,
  createTraceSummarizer,
  type CssRuleUsage,
  type CssSheetHeader,
  type HeapCompareBasis,
  type JsScriptCoverage,
  type TraceSummary,
} from '../shared/utils/devtoolsPerf.js';
import { captureSiteOf, type NetworkRecord } from '../shared/utils/devtoolsCapture.js';
import { isDomainHeld } from '../shared/utils/devtoolsControl.js';
import type { CaptureRecorder } from './debug-browser-capture.js';

export type PerfCapture = Pick<
  CaptureRecorder,
  'command' | 'watchProtocol' | 'onState' | 'attachState' | 'query' | 'childTargets'
> &
  // Navigations as the recorder logs them (from the page's own events, with
  // no protocol domain needed): a kept heap basis follows them between snapshots.
  Partial<Pick<CaptureRecorder, 'subscribe'>>;

export class PerfOpError extends Error {
  constructor(
    readonly code: DevtoolsErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** A capture file being written. */
export interface PerfFileSink {
  write(chunk: string): void;
  bytes(): number;
  /** Bytes accepted but not yet written to disk. */
  pending(): number;
  /** Resolves once the pending bytes have been handed to the disk. */
  drained(): Promise<void>;
  close(): Promise<DevtoolsCaptureFile>;
  abort(): Promise<void>;
}

export interface PerfFiles {
  create(kind: 'trace' | 'heap', label: string): PerfFileSink;
  /** Read a file back as text, chunk by chunk. */
  read(filePath: string, onChunk: (text: string) => void): Promise<void>;
  remove(filePath: string): Promise<void>;
}

export const PERF_LIMITS = {
  /** Waiting for Tracing.tracingComplete after Tracing.end. */
  stopTimeoutMs: 30_000,
  /** HeapProfiler.takeHeapSnapshot, chunks included. */
  heapTimeoutMs: 180_000,
  /** A snapshot file larger than this is abandoned. */
  heapMaxBytes: 1024 * 1024 * 1024,
  /** A trace file larger than this is abandoned. */
  traceMaxBytes: 512 * 1024 * 1024,
  /** A result a `start` run produced on its own is kept this long for `stop`. */
  resultTtlMs: 10 * 60_000,
  /** Capture files older than this are pruned from the capture dir. */
  fileTtlMs: 24 * 60 * 60_000,
  /** IO.read chunk size. */
  readChunkBytes: 1024 * 1024,
  /** A trace read waits for the disk once this much is pending. */
  traceWriteBacklogBytes: 8 * 1024 * 1024,
  /**
   * A heap snapshot cannot be paused (Chromium pushes the chunks): past this
   * much pending, the snapshot is abandoned rather than buffered in memory.
   */
  heapWriteBacklogBytes: 64 * 1024 * 1024,
  /** DOM nodes (LCP element, shift sources) described after a trace. */
  describeNodes: 8,
  /**
   * Memory all kept heap comparison summaries may hold together, across
   * sessions and tabs; the oldest are dropped past it.
   */
  heapKeptMaxBytes: 160 * 1024 * 1024,
};

/** Capture files under `dir`, named by kind, time and page host. */
export function nodePerfFiles(
  dir: string,
  now: () => number = Date.now,
  open: (filePath: string) => fs.WriteStream = (filePath) =>
    fs.createWriteStream(filePath, { flags: 'wx' }),
): PerfFiles {
  let sequence = 0;
  const prune = () => {
    fs.promises
      .readdir(dir)
      .then((names) =>
        Promise.all(
          names.map(async (n) => {
            const p = path.join(dir, n);
            const st = await fs.promises.stat(p).catch(() => null);
            if (st && now() - st.mtimeMs > PERF_LIMITS.fileTtlMs) {
              await fs.promises.unlink(p).catch(() => {});
            }
          }),
        ),
      )
      .catch(() => {});
  };
  return {
    create(kind, label) {
      fs.mkdirSync(dir, { recursive: true });
      prune();
      const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const safe = label.replace(/[^A-Za-z0-9.-]+/g, '-').slice(0, 60) || 'page';
      // Unique per capture and created exclusively: two captures in the same
      // second must never share (and truncate) one file.
      const unique = `${process.pid}-${++sequence}-${randomBytes(4).toString('hex')}`;
      const filename =
        kind === 'trace'
          ? `trace-${stamp}-${safe}-${unique}.json`
          : `heap-${stamp}-${safe}-${unique}.heapsnapshot`;
      const filePath = path.join(dir, filename);
      const stream = open(filePath);
      let written = 0;
      let failed: Error | null = null;
      stream.on('error', (err) => {
        failed = err;
      });
      return {
        write(chunk) {
          written += Buffer.byteLength(chunk, 'utf8');
          stream.write(chunk);
        },
        bytes: () => written,
        pending: () => stream.writableLength,
        drained: () =>
          stream.writableNeedDrain && !stream.destroyed
            ? new Promise<void>((resolve) => {
                const done = () => {
                  stream.off('drain', done);
                  stream.off('close', done);
                  stream.off('error', done);
                  resolve();
                };
                stream.on('drain', done);
                stream.on('close', done);
                stream.on('error', done);
              })
            : Promise.resolve(),
        close: () =>
          new Promise<DevtoolsCaptureFile>((resolve, reject) => {
            // The callback gets the error of a write that failed while
            // closing, before any 'error' event: a file that was not fully
            // written is removed and never reported as a capture.
            stream.end((err?: Error | null) => {
              const error = err ?? failed;
              if (error) {
                fs.promises
                  .unlink(filePath)
                  .catch(() => {})
                  .finally(() => reject(error));
                return;
              }
              resolve({
                path: filePath,
                bytes: written,
                filename,
                contentType: 'application/json',
              });
            });
          }),
        abort: async () => {
          stream.destroy();
          await fs.promises.unlink(filePath).catch(() => {});
        },
      };
    },
    async read(filePath, onChunk) {
      const stream = fs.createReadStream(filePath, {
        encoding: 'utf8',
        highWaterMark: 1024 * 1024,
      });
      for await (const chunk of stream) onChunk(chunk as string);
    },
    remove: (filePath) => fs.promises.unlink(filePath).catch(() => {}),
  };
}

export interface PerfDeps {
  files: PerfFiles;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  limits?: Partial<typeof PERF_LIMITS>;
  log?: (message: string) => void;
}

type CaptureAction = Extract<DevtoolsAction, { op: 'trace' | 'coverage' }>;
type HeapAction = Extract<DevtoolsAction, { op: 'heap' }>;

export interface PerfRequest {
  /** Who asked: the session (and its Hub). Runs and kept results belong to it. */
  owner: string;
  action: CaptureAction | HeapAction;
  tabId: number;
  /** The tab's URL now, for file names. */
  tabUrl: string;
  capture: PerfCapture;
  /** What the control ops have set on a tab; read once, when the recording stops. */
  conditions?: (tabId: number) => DevtoolsRunConditions;
  /** Run protocol steps between the tab's page reads, never during one. */
  queue: <T>(fn: () => Promise<T>) => Promise<T>;
}

interface Run {
  kind: 'trace' | 'coverage';
  owner: string;
  capture: PerfCapture;
  tabId: number;
  tabUrl: string;
  mode: 'reload' | 'navigate' | 'start';
  url: string | null;
  queue: PerfRequest['queue'];
  startedAt: number;
  /** Domains this run holds, in the order taken. */
  domains: string[];
  aborted: string | null;
  abortWaiters: Set<(reason: string) => void>;
  cleanups: Array<() => void>;
  timer: unknown;
  loadTimedOut: boolean;
  /** Tracing or coverage being started; cancel, stop and finish wait for it. */
  starting: Promise<void> | null;
  /** The one stop of this run (by `stop`, by its timer, or after a load); see beginFinish. */
  finishing: Promise<DevtoolsPerfData> | null;
  /** Its timer stopped it. */
  autoStopped: boolean;
  /**
   * Who the result belongs to. `kept` (the default): nobody asked yet, so a
   * result is kept for a later stop. `caller`: one stop claimed it and gets
   * it; a second stop is refused. `cancelled`: a cancel or the turn's end
   * revoked it, at any stage, and its capture file is deleted. Only
   * `deliver` and `revoke` change it.
   */
  resultOwner: 'kept' | 'caller' | 'cancelled';
  // trace
  complete: Promise<any> | null;
  /** Tracing.start succeeded: Tracing.end is ours to send. */
  tracing: boolean;
  /**
   * The one end of Chromium's tracing session, shared by a stop and a
   * cancel: Tracing.end is sent once, the completion awaited once, and the
   * stream it returns is closed once (closeStream), whoever got it.
   */
  ending: Promise<{ stream: string | null; dataLoss: boolean }> | null;
  completeOff: (() => void) | null;
  completeReject: ((err: Error) => void) | null;
  /** The completion wait timed out: a late completion only has its stream closed. */
  endAbandoned: boolean;
  streamClosed: boolean;
  // coverage
  sheets: Map<string, CssSheetHeader>;
  /**
   * Rule usage collected as the window goes (when a stylesheet is removed),
   * added to what CSS.stopRuleUsageTracking reports at the end.
   */
  cssUsage: CssRuleUsage[];
  /**
   * The recording's end and what the result reports about the window,
   * frozen when recording stops (freezeWindow): reading the trace back, a
   * slow disk and cleanup come after and must not stretch the window.
   */
  stoppedAt: number | null;
  conditionsOf: ((tabId: number) => DevtoolsRunConditions) | null;
  /** Throttling, emulation and interception on the tab when recording stopped. */
  conditions: DevtoolsRunConditions | null;
  windowRequests: { slowest: NetworkRecord[]; largest: NetworkRecord[]; total: number } | null;
  /** Its holds were released for good (see HoldOwner): nothing more is sent for it. */
  closed?: boolean;
  /** Scripts of the document a reload or navigation replaces: not the measured page. */
  staleScripts: Set<string>;
  /** The tab's main frame id: a trace holds every tab, and only this one is measured. */
  mainFrameId: string | null;
  /** Web origins of every document the tab loaded while recording (main frame and frames). */
  documents: Set<string>;
  /** False once more origins appeared than are tracked: the server then fails closed. */
  provenanceComplete: boolean;
}

/** Distinct document origins tracked per run; past this the list is incomplete. */
const MAX_TRACKED_ORIGINS = 2000;

/** What the runner answers: the data, and the tab and recorder it was recorded on. */
export interface PerfOutcome {
  data: DevtoolsPerfData;
  tabId: number;
  capture: PerfCapture;
}

const LOAD_EVENT = 'Page.loadEventFired';

/** One heap snapshot's protocol work, which the heap slot covers until it settles. */
interface HeapOp {
  /** The caller was answered (failure); nothing new is sent. */
  cancelled: boolean;
  /** Settles when everything sent for the snapshot has settled, domains released. */
  settled: Promise<void>;
}

/**
 * The latest heap snapshot of a tab this turn, kept to compare the next one
 * with: its compact summary (constructor totals and object ids), never the file.
 */
interface HeapKept {
  key: string;
  owner: string;
  tabId: number;
  capture: PerfCapture;
  /** The page's site when it was taken; another site drops it. */
  site: string;
  basis: HeapCompareBasis;
  index: number;
  takenAt: number;
  /** The tab loaded a document since (same site): objects no longer match by id. */
  reloaded: boolean;
  /** Recording paused or detached since, so a reload could have gone unseen. */
  gap: boolean;
  /** The result it came from, so discarding that result drops it too. */
  data: DevtoolsPerfData;
  offs: Array<() => void>;
  /**
   * Gives up the series' HeapProfiler hold. V8 forgets object ids when
   * HeapProfiler is disabled, so it stays enabled while a basis is kept.
   */
  release: () => void;
}

function formatMb(bytes: number): string {
  return `${Math.round(bytes / 1024 / 1024)} MB`;
}

/** What holds domains: a run, or a short-lived holder (a heap snapshot, a node lookup). */
type HoldOwner = Pick<Run, 'capture' | 'tabId' | 'domains'> & {
  aborted?: string | null;
  /** Its holds were released for good: it takes no new ones. */
  closed?: boolean;
};

export function createDebugBrowserPerf(deps: PerfDeps) {
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const limits = { ...PERF_LIMITS, ...(deps.limits ?? {}) };
  const log = deps.log ?? (() => {});
  const files = deps.files;

  let trace: Run | null = null;
  let coverage: Run | null = null;
  let heapOwner: string | null = null;
  /**
   * Every run whose stop is in progress, each tracked on its own: once a run
   * has left its slot another run of the same owner and kind can start and
   * stop too, and cancel or the turn's end must still reach both.
   */
  const pending = new Set<Run>();

  /** The owner's in-progress stops of `kind`, oldest first. */
  function pendingOf(owner: string, kind: Run['kind']): Run[] {
    return [...pending].filter((r) => r.owner === owner && r.kind === kind);
  }
  /** Results `start` runs produced on their own, by `${owner}|${kind}`. */
  const kept = new Map<
    string,
    { data: DevtoolsPerfData; timer: unknown; tabId: number; capture: PerfCapture }
  >();
  const holdCounts = new Map<object, Map<number, Map<string, number>>>();
  /** By `${owner}|${tabId}`. */
  const heapKept = new Map<string, HeapKept>();
  /**
   * Turns ended per owner. A heap op still taking or reading its snapshot
   * when its turn ends must not keep a basis afterwards: it checks that the
   * count did not move since it started.
   */
  const turnsEnded = new Map<string, number>();
  const turnOf = (owner: string) => turnsEnded.get(owner) ?? 0;
  /** Per `${owner}|${tabId}`: the read-and-keep step of the latest snapshot, in snapshot order. */
  const seriesOrder = new Map<string, Promise<void>>();

  // ------------------------------------------------- kept heap summaries

  function dropHeapKept(key: string) {
    const e = heapKept.get(key);
    if (!e) return;
    heapKept.delete(key);
    e.release();
    for (const off of e.offs.splice(0)) {
      try {
        off();
      } catch {
        // a recorder already disposed
      }
    }
  }

  /** Keep a snapshot's basis for the tab, watching for what makes it stale. */
  function keepHeap(e: Omit<HeapKept, 'offs' | 'reloaded' | 'gap'>) {
    dropHeapKept(e.key);
    // With no navigation feed a reload could go unseen: compare totals only.
    const entry: HeapKept = { ...e, reloaded: false, gap: !e.capture.subscribe, offs: [] };
    heapKept.set(e.key, entry);
    entry.offs.push(
      e.capture.onState(({ tabId, attach }) => {
        if (tabId !== e.tabId || heapKept.get(e.key) !== entry) return;
        // A closed tab, or every tab of a closed window.
        if (attach.state === 'closed') dropHeapKept(e.key);
        else if (attach.state !== 'recording') entry.gap = true;
      }),
      // Not Page.frameNavigated: Page is only enabled while a snapshot is
      // taken, so between snapshots its events do not arrive.
      e.capture.subscribe?.((ev) => {
        if (ev.tabId !== e.tabId || ev.buffer !== 'navigations') return;
        if (heapKept.get(e.key) !== entry) return;
        const rec = ev.record;
        if (rec.kind !== 'navigation' || rec.sameDocument) return;
        if (captureSiteOf(rec.url) !== entry.site) dropHeapKept(e.key);
        else entry.reloaded = true;
      }, 'human') ?? (() => {}),
    );
    // Oldest first, until all kept summaries fit.
    let total = [...heapKept.values()].reduce((n, k) => n + k.basis.bytes, 0);
    const byAge = [...heapKept.values()].sort((a, b) => a.takenAt - b.takenAt);
    // The new entry fits on its own (heapSeries checks), so evicting the
    // others is always enough, whatever order reads finished in.
    for (const old of byAge) {
      if (total <= limits.heapKeptMaxBytes) break;
      if (old === entry) continue;
      total -= old.basis.bytes;
      dropHeapKept(old.key);
    }
  }

  /**
   * Compare a new snapshot with the tab's kept one (when asked) and keep the
   * new one in its place.
   */
  function heapSeries(
    req: PerfRequest & { action: HeapAction },
    basis: HeapCompareBasis,
    data: DevtoolsPerfData,
    release: () => void,
    takenAt: number,
  ): {
    snapshot: NonNullable<Extract<DevtoolsPerfData, { op: 'heap' }>['snapshot']>;
    compare?: DevtoolsHeapCompareResult;
  } {
    const key = `${req.owner}|${req.tabId}`;
    const site = captureSiteOf(req.tabUrl);
    let prev = heapKept.get(key) ?? null;
    let dropped: string | null = null;
    if (prev && prev.capture !== req.capture) {
      dropHeapKept(key);
      prev = null;
    }
    if (prev && prev.site !== site) {
      // Missed by the navigation watch (recording was paused): same rule.
      dropHeapKept(key);
      prev = null;
      dropped = 'the previous snapshot was of another site, so it was dropped';
    }
    let compare: DevtoolsHeapCompareResult | undefined;
    if (req.action.compare === 'previous') {
      if (prev) {
        const identityNote = prev.reloaded
          ? 'the page reloaded or loaded another page of the site between the two snapshots, and objects do not survive that'
          : prev.gap
            ? 'recording paused or detached between the two snapshots, so a reload could have gone unseen'
            : undefined;
        compare = {
          state: 'done',
          previousIndex: prev.index,
          elapsedMs: Math.max(0, now() - prev.takenAt),
          comparison: compareHeapSnapshots(
            prev.basis,
            basis,
            identityNote ? { identity: false, identityNote } : {},
          ),
        };
      } else {
        compare = {
          state: 'none',
          reason: dropped ?? 'no earlier snapshot of this tab was taken this turn',
        };
      }
    }
    const index = (prev?.index ?? 0) + 1;
    // One basis must fit the limit on its own: ids go first, then the whole basis.
    const max = limits.heapKeptMaxBytes;
    let keep: HeapCompareBasis | null = basis;
    if (keep.bytes > max && keep.objects) {
      keep = {
        ...keep,
        objects: null,
        objectsNote: `its object ids do not fit the ${formatMb(max)} kept for comparisons`,
        bytes: keep.bytes - keep.objects.ids.length * HEAP_BASIS_BYTES_PER_OBJECT,
      };
    }
    if (keep.bytes > max) keep = null;
    if (!keep) {
      dropHeapKept(key);
      release();
      return {
        snapshot: {
          index,
          kept: false,
          keptNote: `it was not kept for a comparison: its constructor list alone is larger than the ${formatMb(max)} kept for comparisons`,
        },
        ...(compare ? { compare } : {}),
      };
    }
    keepHeap({
      key,
      owner: req.owner,
      tabId: req.tabId,
      capture: req.capture,
      site,
      basis: keep,
      index,
      takenAt,
      data,
      release,
    });
    return {
      snapshot: {
        index,
        kept: true,
        ...(keep.objectsNote
          ? { keptNote: `a comparison with it will show net change only: ${keep.objectsNote}` }
          : {}),
      },
      ...(compare ? { compare } : {}),
    };
  }

  // ------------------------------------------------------------ domain holds

  function holdMap(capture: object, tabId: number): Map<string, number> {
    let byTab = holdCounts.get(capture);
    if (!byTab) {
      byTab = new Map();
      holdCounts.set(capture, byTab);
    }
    let m = byTab.get(tabId);
    if (!m) {
      m = new Map();
      byTab.set(tabId, m);
    }
    return m;
  }

  /** A hold's key: the domain, on one protocol session (none: the page's own). */
  function holdKey(domain: string, sessionId?: string): string {
    return sessionId ? `${domain}@${sessionId}` : domain;
  }

  function parseHoldKey(key: string): { domain: string; sessionId?: string } {
    const at = key.indexOf('@');
    return at < 0 ? { domain: key } : { domain: key.slice(0, at), sessionId: key.slice(at + 1) };
  }

  /**
   * Whether a run holds `domain` on the tab (on `sessionId`, a child
   * target's session, when given), so a page read must leave it enabled.
   */
  function holds(capture: object, tabId: number, domain: string, sessionId?: string): boolean {
    return (holdCounts.get(capture)?.get(tabId)?.get(holdKey(domain, sessionId)) ?? 0) > 0;
  }

  function take(capture: object, tabId: number, domain: string) {
    const m = holdMap(capture, tabId);
    m.set(domain, (m.get(domain) ?? 0) + 1);
  }

  /** Drop a hold; true when nothing holds the domain any more. */
  function drop(capture: object, tabId: number, domain: string): boolean {
    const byTab = holdCounts.get(capture);
    const m = byTab?.get(tabId);
    if (!m) return true;
    const left = (m.get(domain) ?? 1) - 1;
    if (left > 0) {
      m.set(domain, left);
      return false;
    }
    m.delete(domain);
    if (!m.size) byTab!.delete(tabId);
    if (byTab && !byTab.size) holdCounts.delete(capture);
    return true;
  }

  /**
   * Enable and hold a domain for its owner. Refused once the owner was
   * cancelled: a step queued before the cancel must not take a hold after
   * the cancel's cleanup ran.
   */
  async function enableHeld(run: HoldOwner, domain: string, sessionId?: string): Promise<void> {
    if (run.aborted || run.closed) {
      throw new PerfOpError(
        'not_attached',
        `It stopped because ${run.aborted ?? 'it already finished'}; nothing was saved.`,
      );
    }
    const key = holdKey(domain, sessionId);
    take(run.capture, run.tabId, key);
    run.domains.push(key);
    await (sessionId
      ? run.capture.command(run.tabId, `${domain}.enable`, {}, sessionId)
      : run.capture.command(run.tabId, `${domain}.enable`, {}));
  }

  /** Release every held domain; disables what nobody else holds (client permitting). */
  async function releaseDomains(run: HoldOwner, clientAlive: boolean) {
    // Every release is final: a step queued earlier (a frame that attached
    // just before) must not take a hold after it and leave it behind.
    run.closed = true;
    const keys = run.domains.splice(0).reverse();
    for (const key of keys) {
      const { domain, sessionId } = parseHoldKey(key);
      // The agent's control ops keep Page on for dialogs: never turned off under them.
      const heldByControl = !sessionId && isDomainHeld(run.capture, run.tabId, domain);
      if (drop(run.capture, run.tabId, key) && clientAlive && !heldByControl) {
        await (
          sessionId
            ? run.capture.command(run.tabId, `${domain}.disable`, {}, sessionId)
            : run.capture.command(run.tabId, `${domain}.disable`, {})
        ).catch(() => {});
      }
    }
  }

  // ------------------------------------------------------------------ runs

  function busyMessage(kind: 'trace' | 'coverage', owner: string): string {
    const current = kind === 'trace' ? trace : coverage;
    const noun = kind === 'trace' ? 'trace' : 'coverage run';
    if (current?.aborted) {
      return `A ${noun} is still being stopped in this app. Try again in a moment.`;
    }
    if (current && current.owner === owner) {
      return `A ${noun} is already running in tab ${current.tabId} (started ${Math.round((now() - current.startedAt) / 1000)} s ago). Stop it with {"tool":"devtools","op":"${kind}","mode":"stop"} first.`;
    }
    return `Another session's ${noun} is running in this app, and only one can run at a time. Try again when it ends (it stops by itself within ${kind === 'trace' ? 60 : 120} s).`;
  }

  function claim(req: PerfRequest & { action: CaptureAction }): Run {
    const kind = req.action.op;
    if ((kind === 'trace' ? trace : coverage) !== null) {
      throw new PerfOpError('busy', busyMessage(kind, req.owner));
    }
    const mode = req.action.mode as Run['mode'];
    const run: Run = {
      kind,
      owner: req.owner,
      capture: req.capture,
      tabId: req.tabId,
      tabUrl: req.tabUrl,
      mode,
      url: mode === 'navigate' ? (req.action.url ?? null) : mode === 'reload' ? req.tabUrl : null,
      queue: req.queue,
      startedAt: now(),
      domains: [],
      aborted: null,
      abortWaiters: new Set(),
      cleanups: [],
      timer: null,
      loadTimedOut: false,
      starting: null,
      finishing: null,
      autoStopped: false,
      resultOwner: 'kept',
      complete: null,
      tracing: false,
      ending: null,
      completeOff: null,
      completeReject: null,
      endAbandoned: false,
      streamClosed: false,
      sheets: new Map(),
      cssUsage: [],
      stoppedAt: null,
      conditionsOf: req.conditions ?? null,
      conditions: null,
      windowRequests: null,
      staleScripts: new Set(),
      mainFrameId: null,
      documents: new Set(),
      provenanceComplete: true,
    };
    if (kind === 'trace') trace = run;
    else coverage = run;
    try {
      watchRun(run);
    } catch (err) {
      vacate(run);
      throw err;
    }
    return run;
  }

  /**
   * Record a document the tab shows. Never dropped: by Chromium's security
   * origin when known, else by its URL's origin, and as an opaque marker
   * (which a site policy refuses) when it has no web origin. Only
   * about:blank and about:srcdoc without a known origin are skipped: they
   * take their creator's origin, and the creator is recorded itself.
   */
  function noteDocument(run: Run, url: unknown, securityOrigin?: unknown) {
    const record = (site: string) => {
      if (run.documents.has(site)) return;
      if (run.documents.size >= MAX_TRACKED_ORIGINS) run.provenanceComplete = false;
      else run.documents.add(site);
    };
    if (typeof securityOrigin === 'string' && securityOrigin) {
      record(webOriginOf(securityOrigin) ?? opaqueMarker(url));
      return;
    }
    if (typeof url !== 'string' || !url) return;
    const web = webOriginOf(url);
    if (web) record(web);
    else if (!/^about:(blank|srcdoc)$/i.test(url.split(/[?#]/)[0])) record(opaqueMarker(url));
  }

  /**
   * Record every document already in the tab when recording starts: each
   * frame of the main tree and of every out-of-process frame's own tree, by
   * security origin, holding Page on those sessions. Called with the
   * watchers installed and Page held, so nothing created after it is missed.
   * A part that cannot be read makes provenance incomplete (fail closed).
   */
  async function seedDocuments(run: Run) {
    try {
      await inventorySession(run);
      for (const t of run.capture.childTargets(run.tabId)) {
        if (t.type !== 'iframe') continue;
        if (!t.sessionId) throw new Error('an out-of-process frame has no session');
        await inventorySession(run, t.sessionId);
      }
    } catch (err) {
      if (err instanceof PerfOpError) throw err;
      run.provenanceComplete = false;
    }
  }

  /**
   * The one way a protocol session's documents are learned, at startup and
   * for a frame target that attaches later: hold Page on it (so documents it
   * creates afterwards are reported), then read its frame tree and record
   * every frame by security origin, since Page.enable does not replay what
   * was already committed. Throws when the tree cannot be read; callers
   * mark provenance incomplete.
   */
  async function inventorySession(run: Run, sessionId?: string) {
    if (sessionId) await enableHeld(run, 'Page', sessionId);
    checkAborted(run);
    const r = await (sessionId
      ? run.capture.command(run.tabId, 'Page.getFrameTree', {}, sessionId)
      : run.capture.command(run.tabId, 'Page.getFrameTree', {}));
    if (!r?.frameTree?.frame) throw new Error('no frame tree');
    const queue = [r.frameTree];
    while (queue.length) {
      const n = queue.shift();
      if (!n?.frame) continue;
      noteDocument(run, n.frame.url, n.frame.securityOrigin);
      for (const c of Array.isArray(n.childFrames) ? n.childFrames : []) queue.push(c);
    }
  }

  /** The run's watchers: its documents, and the tab's attach state. */
  function watchRun(run: Run) {
    const req = { capture: run.capture };
    // Every document the page loads while recording, on any session (main
    // frame, in-process and out-of-process frames), seen live rather than
    // read back from bounded buffers: what the data can hold is judged by it.
    run.cleanups.push(
      req.capture.watchProtocol(run.tabId, (method, params) => {
        const add = (url: unknown, securityOrigin?: unknown) =>
          noteDocument(run, url, securityOrigin);
        if (method === 'Network.requestWillBeSent') {
          add(params?.documentURL);
          if (params?.type === 'Document') add(params?.request?.url);
        } else if (method === 'Page.frameNavigated') {
          add(params?.frame?.url, params?.frame?.securityOrigin);
        } else if (method === 'Page.navigatedWithinDocument') {
          add(params?.url);
        } else if (method === 'Target.attachedToTarget' || method === 'Target.targetInfoChanged') {
          add(params?.targetInfo?.url);
          // A frame in another renderer: learned the same way as at startup,
          // so a document it already committed (a sandboxed one, say) is
          // recorded by its real origin, not only by the target's URL.
          const sid = params?.sessionId;
          if (
            method === 'Target.attachedToTarget' &&
            params?.targetInfo?.type === 'iframe' &&
            typeof sid === 'string'
          ) {
            run
              .queue(() => inventorySession(run, sid))
              .catch(() => {
                if (!run.aborted && !run.closed) run.provenanceComplete = false;
              });
          }
        }
      }),
    );
    // Any attach state but recording means our client is gone (tab or window
    // closed, paused, DevTools took over): the run cannot continue.
    run.cleanups.push(
      req.capture.onState(({ tabId, attach }) => {
        if (tabId !== run.tabId || attach.state === 'recording') return;
        abort(
          run,
          attach.state === 'closed'
            ? 'the tab closed'
            : `the DevTools connection was ${attach.state}`,
        );
      }),
    );
  }

  /**
   * Free the run's slot. Only once nothing more will be sent for it on the
   * client: the slot is what keeps a new run from starting on top of a
   * cleanup still in flight. A client that is gone has nothing in flight.
   */
  function vacate(run: Run) {
    unwatch(run);
    if (run.kind === 'trace' && trace === run) trace = null;
    if (run.kind === 'coverage' && coverage === run) coverage = null;
  }

  /** Stop the run's timer and protocol watchers; it keeps its slot. */
  function unwatch(run: Run) {
    if (run.timer !== null) clearTimer(run.timer);
    run.timer = null;
    for (const c of run.cleanups.splice(0)) {
      try {
        c();
      } catch {
        // already gone
      }
    }
  }

  /** The client went away: nothing can be stopped on it, so only local state is cleared. */
  function abort(run: Run, reason: string) {
    if (run.aborted) return;
    run.aborted = reason;
    log(`[devtools-perf] ${run.kind} in tab ${run.tabId} aborted: ${reason}`);
    vacate(run);
    void releaseDomains(run, false);
    for (const w of run.abortWaiters) w(reason);
    run.abortWaiters.clear();
    run.completeReject?.(abortError(run));
  }

  function abortError(run: Run): PerfOpError {
    return new PerfOpError(
      'not_attached',
      `The ${run.kind === 'trace' ? 'trace' : 'coverage run'} stopped because ${run.aborted ?? 'it was cancelled'}; nothing was saved.`,
    );
  }

  function checkAborted(run: Run) {
    if (run.aborted) throw abortError(run);
  }

  /** Wait `ms`, cut short by an abort. */
  function sleep(run: Run, ms: number): Promise<void> {
    return new Promise((resolve, reject) => {
      if (run.aborted) {
        reject(abortError(run));
        return;
      }
      const onAbort = () => {
        clearTimer(t);
        reject(abortError(run));
      };
      const t = setTimer(() => {
        run.abortWaiters.delete(onAbort);
        resolve();
      }, ms);
      run.abortWaiters.add(onAbort);
    });
  }

  /** The next main-frame `method` event, or false after `ms`. */
  function nextEvent(run: Run, method: string, ms: number): Promise<boolean> {
    return new Promise((resolve, reject) => {
      let t: unknown = null;
      const finish = (ok: boolean) => {
        off();
        if (t !== null) clearTimer(t);
        run.abortWaiters.delete(onAbort);
        resolve(ok);
      };
      const onAbort = () => {
        off();
        if (t !== null) clearTimer(t);
        reject(abortError(run));
      };
      const off = run.capture.watchProtocol(run.tabId, (m, _p, sessionId) => {
        if (m === method && !sessionId) finish(true);
      });
      t = setTimer(() => finish(false), ms);
      run.abortWaiters.add(onAbort);
    });
  }

  function cmd(run: Run, method: string, params?: object): Promise<any> {
    checkAborted(run);
    return run.capture.command(run.tabId, method, params ?? {});
  }

  // ----------------------------------------------------------------- trace

  async function startTracing(run: Run) {
    const tree = await cmd(run, 'Page.getFrameTree', {});
    const frameId = tree?.frameTree?.frame?.id;
    if (typeof frameId !== 'string' || !frameId) {
      throw new PerfOpError(
        'failed',
        "The tab's main frame could not be identified, so it was not traced.",
      );
    }
    run.mainFrameId = frameId;
    // Listen before Tracing.start: the completion event must never be missed.
    // This watcher belongs to the tracing session, not to the run's other
    // watchers: a cancel that tears those down still needs the completion to
    // close the stream. Only a client that is gone rejects it.
    run.complete = new Promise((resolve, reject) => {
      const off = run.capture.watchProtocol(run.tabId, (m, p, sessionId) => {
        if (m !== 'Tracing.tracingComplete' || sessionId) return;
        off();
        if (run.endAbandoned) {
          if (typeof p?.stream === 'string') void closeStream(run, p.stream);
          return;
        }
        resolve(p);
      });
      run.completeOff = off;
      run.completeReject = (err) => {
        off();
        reject(err);
      };
    });
    run.complete.catch(() => {});
    try {
      await cmd(run, 'Tracing.start', {
        transferMode: 'ReturnAsStream',
        streamFormat: 'json',
        streamCompression: 'none',
        traceConfig: {
          recordMode: 'recordUntilFull',
          includedCategories: [...TRACE_CATEGORIES],
          excludedCategories: ['*'],
        },
      });
      run.tracing = true;
    } catch (err) {
      if (err instanceof PerfOpError) throw err;
      const message = (err as Error)?.message ?? String(err);
      if (/already|in progress/i.test(message)) {
        throw new PerfOpError(
          'busy',
          'Chromium is already tracing (the DevTools Performance panel may be recording), and only one trace can run at a time.',
        );
      }
      throw err;
    }
  }

  /**
   * End the tracing session once and get its stream: a stop and a cancel
   * share this, so Tracing.end is never sent twice and the stream of the
   * first end is never lost. Sent on the client directly (not `cmd`): a
   * cancelled run still has to end what it started.
   */
  function endTracingOnce(run: Run): Promise<{ stream: string | null; dataLoss: boolean }> {
    if (!run.ending) {
      run.ending = (async () => {
        await run.capture.command(run.tabId, 'Tracing.end', {});
        let timer: unknown = null;
        const done = await Promise.race([
          run.complete!,
          new Promise<null>((resolve) => {
            timer = setTimer(() => resolve(null), limits.stopTimeoutMs);
          }),
        ]).finally(() => {
          if (timer !== null) clearTimer(timer);
        });
        if (!done) {
          // A completion that comes later still gets its stream closed.
          run.endAbandoned = true;
          throw new PerfOpError('timeout', 'Chromium did not finish the trace in time.');
        }
        return {
          stream: typeof done.stream === 'string' ? done.stream : null,
          dataLoss: !!done.dataLossOccurred,
        };
      })();
      run.ending.catch(() => {});
    }
    return run.ending;
  }

  /** Close the trace stream once, whoever holds it. */
  async function closeStream(run: Run, handle: string) {
    if (run.streamClosed) return;
    run.streamClosed = true;
    await run.capture.command(run.tabId, 'IO.close', { handle }).catch(() => {});
  }

  async function finishTrace(run: Run): Promise<DevtoolsPerfData> {
    checkAborted(run);
    freezeWindow(run);
    const { stream, dataLoss } = await endTracingOnce(run);
    if (!stream) throw new PerfOpError('failed', 'Chromium returned the trace without a stream.');
    let sink: PerfFileSink | null = null;
    let file: DevtoolsCaptureFile;
    // Everything after the stream exists is inside this try: the stream is
    // closed however it ends, even when the capture file cannot be created.
    try {
      sink = files.create('trace', hostOf(run.url ?? run.tabUrl));
      const decoder = new StringDecoder('utf8');
      for (;;) {
        const r = await cmd(run, 'IO.read', { handle: stream, size: limits.readChunkBytes });
        const data = typeof r?.data === 'string' ? r.data : '';
        sink.write(r?.base64Encoded ? decoder.write(Buffer.from(data, 'base64')) : data);
        // The trace is pulled, so the next read waits for a slow disk.
        if (sink.pending() > limits.traceWriteBacklogBytes) await sink.drained();
        if (sink.bytes() > limits.traceMaxBytes) {
          throw new PerfOpError(
            'failed',
            `The trace is larger than ${Math.round(limits.traceMaxBytes / 1024 / 1024)} MB; trace a shorter window.`,
          );
        }
        if (r?.eof || !data) break;
      }
      sink.write(decoder.end());
      file = await sink.close();
    } catch (err) {
      await sink?.abort();
      throw err;
    } finally {
      await closeStream(run, stream);
    }
    const recordedMs = run.stoppedAt! - run.startedAt;
    const network = run.windowRequests!;
    // Release the client before the (slow) summary, so page reads go on.
    await run.queue(() => releaseDomains(run, true)).catch(() => {});
    vacate(run);
    let summary: TraceSummary;
    try {
      const summarizer = createTraceSummarizer({
        mainFrameId: run.mainFrameId ?? undefined,
        // An action window is measured whole; a reload or URL load as one load.
        window: run.mode === 'start' ? 'recording' : 'load',
      });
      const parser = createTraceEventParser((e) => summarizer.add(e));
      await files.read(file.path, (chunk) => parser.write(chunk));
      // A file cut short (a failed write, a stream that ended early) is not
      // a trace: it is never summarized as if it were whole.
      if (!parser.stats().complete) throw new Error('the trace file is incomplete');
      summary = summarizer.finish();
      const st = parser.stats();
      summary.notes.eventsSkipped = st.skipped + st.bad;
    } catch (err) {
      await files.remove(file.path);
      throw new PerfOpError(
        'failed',
        `The trace could not be read: ${(err as Error)?.message ?? err}`,
      );
    }
    await describeTraceNodes(run, summary);
    return {
      op: 'trace',
      state: 'done',
      mode: run.mode,
      url: run.url,
      ...(run.loadTimedOut ? { loadTimedOut: true } : {}),
      recordedMs,
      ...provenance(run),
      summary,
      dataLoss,
      requests: network,
      file,
    };
  }

  /** The tab the data was recorded on and every document origin seen meanwhile. */
  function provenance(run: Run) {
    // Frozen with the window: a reset between the stop and the result's
    // retrieval does not change what the measurement ran under.
    const conditions = run.conditions ? { conditions: run.conditions } : {};
    const documents = new Set(run.documents);
    const start = webOriginOf(run.tabUrl);
    if (start) documents.add(start);
    return {
      tabId: run.tabId,
      documents: [...documents],
      provenanceComplete: run.provenanceComplete,
      ...conditions,
    };
  }

  /**
   * The recording stops here: its end time and the requests made in it are
   * taken now, once, and every later step reports from them.
   */
  function freezeWindow(run: Run) {
    if (run.stoppedAt !== null) return;
    run.stoppedAt = now();
    run.windowRequests = requests(run);
    try {
      run.conditions = run.conditionsOf?.(run.tabId) ?? null;
    } catch {
      run.conditions = null;
    }
  }

  /** Slowest and largest requests of the recorded window, from the recorder's buffer. */
  function requests(run: Run): {
    slowest: NetworkRecord[];
    largest: NetworkRecord[];
    total: number;
  } {
    const q = run.capture.query(run.tabId, 'network', {}, 'agent');
    const recs = (q?.records ?? []).filter(
      (r): r is NetworkRecord =>
        r.kind === 'network' &&
        r.ts >= run.startedAt - 50 &&
        (run.stoppedAt === null || r.ts <= run.stoppedAt),
    );
    const slowest = recs
      .filter((r) => r.timing?.total != null)
      .sort((a, b) => (b.timing!.total ?? 0) - (a.timing!.total ?? 0))
      .slice(0, 5);
    const largest = recs
      .filter((r) => (r.encodedSize ?? 0) > 0)
      .sort((a, b) => (b.encodedSize ?? 0) - (a.encodedSize ?? 0))
      .slice(0, 5);
    return { slowest, largest, total: recs.length };
  }

  /** Name the LCP element and the nodes that shifted, while the page still has them. */
  async function describeTraceNodes(run: Run, summary: TraceSummary) {
    const wanted: Array<{ nodeId: number; set: (s: string) => void }> = [];
    if (summary.lcp?.nodeId != null) {
      const lcp = summary.lcp;
      wanted.push({ nodeId: lcp.nodeId!, set: (s) => (lcp.element = s) });
    }
    for (const shift of summary.cls.largest) {
      for (const n of shift.nodes) wanted.push({ nodeId: n.nodeId, set: (s) => (n.element = s) });
    }
    const list = wanted.slice(0, limits.describeNodes);
    if (!list.length) return;
    const holder = { capture: run.capture, tabId: run.tabId, domains: [] as string[] };
    await run
      .queue(async () => {
        try {
          await enableHeld(holder, 'DOM');
          for (const w of list) {
            try {
              const r = await run.capture.command(run.tabId, 'DOM.describeNode', {
                backendNodeId: w.nodeId,
              });
              const label = describeNode(r?.node);
              if (label) w.set(label);
            } catch {
              // the node is gone (navigated, removed)
            }
          }
        } finally {
          await releaseDomains(holder, true);
        }
      })
      .catch(() => {});
  }

  // -------------------------------------------------------------- coverage

  async function startCoverage(run: Run) {
    await run.queue(async () => {
      await enableHeld(run, 'Profiler');
      await cmd(run, 'Profiler.startPreciseCoverage', { callCount: false, detailed: true });
      run.cleanups.push(
        run.capture.watchProtocol(run.tabId, (m, p, sessionId) => {
          if (sessionId) return;
          const h = p?.header;
          if (m === 'CSS.styleSheetRemoved' && typeof p?.styleSheetId === 'string') {
            // A sheet the page removes during the window was measured: it
            // stays in the inventory, and the usage recorded so far is
            // collected now, before Chromium may forget it with the sheet.
            run
              .queue(async () => {
                if (run.aborted || run.closed) return;
                const delta = await run.capture.command(run.tabId, 'CSS.takeCoverageDelta', {});
                if (Array.isArray(delta?.coverage)) run.cssUsage.push(...delta.coverage);
              })
              .catch(() => {});
          } else if (m === 'CSS.styleSheetAdded' && typeof h?.styleSheetId === 'string') {
            run.sheets.set(h.styleSheetId, {
              styleSheetId: h.styleSheetId,
              sourceURL: String(h.sourceURL ?? ''),
              length: typeof h.length === 'number' ? h.length : undefined,
              isInline: !!h.isInline,
            });
          }
        }),
      );
      await enableHeld(run, 'DOM');
      await enableHeld(run, 'CSS');
      await cmd(run, 'CSS.startRuleUsageTracking', {});
    });
  }

  async function finishCoverage(run: Run): Promise<DevtoolsPerfData> {
    let js: JsScriptCoverage[] = [];
    let usage: CssRuleUsage[] = [];
    await run.queue(async () => {
      freezeWindow(run);
      const taken = await cmd(run, 'Profiler.takePreciseCoverage', {});
      js = (Array.isArray(taken?.result) ? (taken.result as JsScriptCoverage[]) : []).filter(
        (script) => !script.scriptId || !run.staleScripts.has(script.scriptId),
      );
      await cmd(run, 'Profiler.stopPreciseCoverage', {});
      const css = await cmd(run, 'CSS.stopRuleUsageTracking', {});
      usage = [...run.cssUsage, ...(Array.isArray(css?.ruleUsage) ? css.ruleUsage : [])];
      await releaseDomains(run, true);
    });
    const recordedMs = (run.stoppedAt ?? now()) - run.startedAt;
    vacate(run);
    return {
      op: 'coverage',
      state: 'done',
      mode: run.mode,
      url: run.url,
      ...(run.loadTimedOut ? { loadTimedOut: true } : {}),
      recordedMs,
      ...provenance(run),
      summary: buildCoverageSummary(js, { sheets: [...run.sheets.values()], usage }),
    };
  }

  // ---------------------------------------------------------- stop / clean

  /** Stop what a run started on a live client, discarding its data. */
  async function stopQuietly(run: Run) {
    unwatch(run);
    run.aborted = run.aborted ?? 'it was cancelled';
    try {
      await stopOnClient(run);
    } finally {
      vacate(run);
    }
  }

  /** The cleanup commands of stopQuietly, sent while the run still holds its slot. */
  async function stopOnClient(run: Run) {
    for (const w of run.abortWaiters) w(run.aborted ?? 'it was cancelled');
    run.abortWaiters.clear();
    // A start still in flight may yet succeed: wait for it, so whatever it
    // started is stopped here instead of running with no owner.
    if (run.starting) await run.starting.catch(() => {});
    const send = (m: string, p: object = {}) =>
      run.capture.command(run.tabId, m, p).catch(() => null);
    if (run.kind === 'trace' && run.tracing) {
      // A trace must be ended and its stream closed, or Chromium keeps
      // tracing. A stop already ending it shares the same end and stream.
      const done = await endTracingOnce(run).catch(() => null);
      if (done?.stream) await closeStream(run, done.stream);
    }
    await run
      .queue(async () => {
        if (run.kind === 'coverage') {
          await send('Profiler.stopPreciseCoverage');
          await send('CSS.stopRuleUsageTracking');
        }
        await releaseDomains(run, true);
      })
      .catch(() => releaseDomains(run, false));
  }

  /** Stop a run because of an error; its client may be alive or not. */
  async function failRun(run: Run) {
    // Once its slot is free another run may be tracing: never end that one.
    if (run.aborted || (run.kind === 'trace' ? trace : coverage) !== run) return;
    await stopQuietly(run);
  }

  function keep(run: Run, data: DevtoolsPerfData) {
    const k = `${run.owner}|${data.op}`;
    dropKept(k);
    const timer = setTimer(() => dropKept(k), limits.resultTtlMs);
    kept.set(k, { data, timer, tabId: run.tabId, capture: run.capture });
  }

  function dropKept(k: string, removeFile = true) {
    const entry = kept.get(k);
    if (!entry) return;
    kept.delete(k);
    clearTimer(entry.timer);
    const file = entry.data.op === 'trace' && entry.data.state === 'done' ? entry.data.file : null;
    if (file && removeFile) void files.remove(file.path);
  }

  // ------------------------------------------------------------------- ops

  /** Stop and discard the owner's run of `kind`, or a result it kept. */
  async function cancel(owner: string, kind: 'trace' | 'coverage'): Promise<DevtoolsPerfData> {
    const current = kind === 'trace' ? trace : coverage;
    const k = `${owner}|${kind}`;
    const stopping = pendingOf(owner, kind);
    const running = current && current.owner === owner ? current : null;
    const had = kept.has(k) || stopping.length > 0 || !!running;
    for (const run of stopping) revoke(run);
    if (running) {
      revoke(running);
      await stopQuietly(running);
    }
    dropKept(k);
    return { op: kind, state: 'cancelled', stopped: had };
  }

  async function runCapture(req: PerfRequest & { action: CaptureAction }): Promise<PerfOutcome> {
    const { action, owner } = req;
    const kind = action.op;
    const current = kind === 'trace' ? trace : coverage;
    // Results are bound to the tab and recorder they were recorded on (deliver).
    const here = (data: DevtoolsPerfData): PerfOutcome => ({
      data,
      tabId: req.tabId,
      capture: req.capture,
    });
    if (action.mode === 'cancel') return here(await cancel(owner, kind));
    if (action.mode === 'stop') {
      const k = `${owner}|${kind}`;
      // Running, or stopping by itself: either way this stop takes the result.
      // An in-progress stop nobody claimed yet comes first (oldest), then a
      // claimed one, which refuses this second stop.
      const stopping = pendingOf(owner, kind);
      const live =
        current && current.owner === owner
          ? current
          : (stopping.find((r) => r.resultOwner === 'kept') ?? stopping[0] ?? null);
      if (live) return deliver(live);
      const entry = kept.get(k);
      if (entry) {
        dropKept(k, false);
        return { data: entry.data, tabId: entry.tabId, capture: entry.capture };
      }
      throw new PerfOpError(
        'bad_request',
        `No ${kind === 'trace' ? 'trace' : 'coverage run'} is running for this session. Start one with {"tool":"devtools","op":"${kind}","mode":"start"}, or measure a reload with {"tool":"devtools","op":"${kind}"}.`,
      );
    }
    const run = claim(req);
    try {
      // The whole startup is one tracked unit, so a cancel at any point of it
      // waits for it and then cleans up whatever it took. Page is held for
      // every run (frame events are sent only to a client that enabled it),
      // and the documents already present are recorded before anything runs.
      run.starting = (async () => {
        await run.queue(async () => {
          await enableHeld(run, 'Page');
          await seedDocuments(run);
        });
        await (kind === 'trace' ? startTracing(run) : startCoverage(run));
      })();
      await run.starting;
      // Cancelled (or the turn ended) while starting: report that, not "started".
      checkAborted(run);
      if (run.mode === 'start') {
        const durationMs =
          action.durationMs ??
          (kind === 'trace' ? DEVTOOLS_TRACE_DEFAULT_MS : DEVTOOLS_COVERAGE_DEFAULT_MS);
        // A stop that came in while starting already owns the run: no timer.
        if (run.finishing) return here({ op: kind, state: 'started', stopsInMs: 0 });
        run.timer = setTimer(() => {
          run.timer = null;
          if (run.finishing || run.aborted) return;
          run.autoStopped = true;
          void beginFinish(run).catch(() => {});
        }, durationMs);
        return here({ op: kind, state: 'started', stopsInMs: durationMs });
      }
      const loaded = nextEvent(run, LOAD_EVENT, DEVTOOLS_LOAD_TIMEOUT_MS);
      // Awaited below; a failed navigation leaves it to reject unobserved.
      loaded.catch(() => {});
      if (kind === 'coverage') {
        // Measure the document the load brings, not the one it replaces:
        // its scripts and sheets are set aside before navigating.
        await run.queue(async () => {
          const before = await cmd(run, 'Profiler.takePreciseCoverage', {});
          for (const script of Array.isArray(before?.result) ? before.result : []) {
            if (typeof script?.scriptId === 'string') run.staleScripts.add(script.scriptId);
          }
          // The replaced document's sheets and usage are not the measured page's.
          run.sheets.clear();
          run.cssUsage = [];
        });
      }
      if (run.mode === 'reload') {
        await cmd(run, 'Page.reload', {});
      } else {
        const nav = await cmd(run, 'Page.navigate', { url: action.url });
        if (typeof nav?.errorText === 'string' && nav.errorText) {
          throw new PerfOpError('failed', `The navigation failed: ${nav.errorText}.`);
        }
      }
      run.loadTimedOut = !(await loaded);
      await sleep(run, action.settleMs ?? DEVTOOLS_SETTLE_DEFAULT_MS);
      return await deliver(run);
    } catch (err) {
      await failRun(run);
      if (run.aborted && !(err instanceof PerfOpError)) throw abortError(run);
      throw err;
    }
  }

  /**
   * Stop a run once, whoever asks first (a stop, its timer, the end of a
   * load). The result goes to whoever claimed it (`deliver`); unclaimed, it
   * is kept for a later stop, or deleted if the result was revoked meanwhile.
   */
  function beginFinish(run: Run): Promise<DevtoolsPerfData> {
    if (run.finishing) return run.finishing;
    run.finishing = (async () => {
      if (run.starting) await run.starting;
      return finish(run);
    })();
    pending.add(run);
    const settle = () => {
      pending.delete(run);
    };
    run.finishing.then(
      (data) => {
        settle();
        // A caller's result is the caller's to hand over (or drop, if revoked).
        if (run.resultOwner === 'caller') return;
        if (run.resultOwner === 'cancelled') void discard(data);
        else keep(run, { ...data, autoStopped: true } as DevtoolsPerfData);
      },
      (err) => {
        settle();
        if (run.resultOwner === 'kept')
          log(`[devtools-perf] auto-stop failed: ${(err as Error)?.message ?? err}`);
      },
    );
    return run.finishing;
  }

  /**
   * Claim a run's result for this caller and stop it. One claim per run: a
   * second stop is refused rather than handed the same capture file. A
   * result revoked while it was being built is deleted, never delivered.
   */
  async function deliver(run: Run): Promise<PerfOutcome> {
    const noun = run.kind === 'trace' ? 'trace' : 'coverage run';
    if (run.resultOwner === 'caller') {
      throw new PerfOpError(
        'busy',
        `Another stop is already collecting this ${noun}; its result goes to that request.`,
      );
    }
    if (run.resultOwner === 'cancelled') throw revokedError(run);
    run.resultOwner = 'caller';
    const data = await beginFinish(run);
    if (run.resultOwner !== 'caller') {
      await discard(data);
      throw revokedError(run);
    }
    return {
      data: run.autoStopped ? ({ ...data, autoStopped: true } as DevtoolsPerfData) : data,
      tabId: run.tabId,
      capture: run.capture,
    };
  }

  /** Take the result away from whoever holds it: kept, claimed or still being built. */
  function revoke(run: Run) {
    run.resultOwner = 'cancelled';
  }

  function revokedError(run: Run): PerfOpError {
    return new PerfOpError(
      'not_attached',
      `The ${run.kind === 'trace' ? 'trace' : 'coverage run'} was cancelled (or the turn ended) before its result was delivered; nothing was saved.`,
    );
  }

  async function finish(run: Run): Promise<DevtoolsPerfData> {
    try {
      return run.kind === 'trace' ? await finishTrace(run) : await finishCoverage(run);
    } catch (err) {
      await failRun(run);
      throw err;
    }
  }

  async function runHeap(req: PerfRequest & { action: HeapAction }): Promise<DevtoolsPerfData> {
    if (heapOwner !== null) {
      throw new PerfOpError(
        'busy',
        'A heap snapshot is already being taken in this app, and only one runs at a time. Try again when it finishes.',
      );
    }
    // The slot is taken and released in one place, and only once the
    // protocol work it covers has settled: an answer given early (a timeout,
    // a detach) must not let a new snapshot start, or this one's late chunks
    // and domain changes, run alongside it. On a client that goes away the
    // pending commands reject, so the work always settles.
    heapOwner = req.owner;
    const turn = turnOf(req.owner);
    const op: HeapOp = { cancelled: false, settled: Promise.resolve() };
    // Keeps HeapProfiler enabled after the snapshot, for the kept basis.
    const series: HoldOwner = { capture: req.capture, tabId: req.tabId, domains: [] };
    let released = false;
    const releaseSeries = () => {
      if (released) return;
      released = true;
      void req.queue(() => releaseDomains(series, true)).catch(() => releaseDomains(series, false));
    };
    let file: DevtoolsCaptureFile;
    try {
      file = await takeHeapSnapshot(req, op, series);
    } catch (err) {
      releaseSeries();
      void op.settled.then(() => {
        heapOwner = null;
      });
      throw err;
    }
    const takenAt = now();
    // Reading and keeping run in snapshot order per tab: the slot is let go
    // before the file is read, so a later snapshot could otherwise be kept
    // first and then replaced by this older one. Queued while the slot is
    // still held, so the order is the order the snapshots were taken in.
    const key = `${req.owner}|${req.tabId}`;
    const prior = seriesOrder.get(key) ?? Promise.resolve();
    let myTurnDone: () => void = () => {};
    const mine = new Promise<void>((r) => (myTurnDone = r));
    const tail = prior.then(() => mine);
    seriesOrder.set(key, tail);
    void tail.then(() => {
      if (seriesOrder.get(key) === tail) seriesOrder.delete(key);
    });
    await op.settled;
    heapOwner = null;
    await prior;
    try {
      const summarizer = createHeapSnapshotSummarizer({ compareBasis: true });
      await files.read(file.path, (chunk) => summarizer.write(chunk));
      const data: Extract<DevtoolsPerfData, { op: 'heap' }> = {
        op: 'heap',
        gc: req.action.gc,
        summary: summarizer.end(),
        file,
      };
      const basis = summarizer.basis();
      // Kept only for the turn that asked, on a tab still recording (a tab
      // that closed or detached meanwhile has no ids worth keeping).
      const current =
        turnOf(req.owner) === turn && req.capture.attachState(req.tabId)?.state === 'recording';
      if (basis && current) {
        Object.assign(data, heapSeries(req, basis, data, releaseSeries, takenAt));
      } else {
        releaseSeries();
        if (req.action.compare === 'previous') {
          data.compare = {
            state: 'none',
            reason: current
              ? 'the snapshot could not be summarized for a comparison'
              : 'the turn ended or the tab stopped recording while the snapshot was taken',
          };
        }
      }
      return data;
    } catch (err) {
      releaseSeries();
      await files.remove(file.path);
      throw new PerfOpError(
        'failed',
        `The heap snapshot could not be read: ${(err as Error)?.message ?? err}`,
      );
    } finally {
      myTurnDone();
    }
  }

  /**
   * Write a heap snapshot to a capture file; the caller holds the heap slot
   * until `op.settled`. The protocol work (garbage collection, then the
   * snapshot) is one tracked unit: once the caller has been answered it does
   * not send the snapshot command, and the domains are released only after
   * whatever it already sent has settled.
   */
  async function takeHeapSnapshot(
    req: PerfRequest & { action: HeapAction },
    op: HeapOp,
    series: HoldOwner,
  ): Promise<DevtoolsCaptureFile> {
    const holder = { capture: req.capture, tabId: req.tabId, domains: [] as string[] };
    let sink: PerfFileSink | null = null;
    let tooBig = false;
    let tooSlow = false;
    let failedReason: string | null = null;
    const offs: Array<() => void> = [];
    let rejectAbort: (reason: string) => void = () => {};
    const aborted = new Promise<never>((_, reject) => {
      rejectAbort = (reason) => reject(new PerfOpError('not_attached', reason));
    });
    aborted.catch(() => {});
    try {
      sink = files.create('heap', hostOf(req.tabUrl));
      const out = sink;
      offs.push(
        req.capture.onState(({ tabId, attach }) => {
          if (tabId !== req.tabId || attach.state === 'recording') return;
          failedReason = `the heap snapshot stopped because the DevTools connection was ${attach.state}; nothing was saved.`;
          rejectAbort(failedReason);
        }),
      );
      // The inspector discards the snapshot on any frame change, which it
      // learns from Page events: Page is enabled and held for the whole
      // snapshot so those events are sent. Out-of-process frames are other
      // renderers, outside this snapshot; their arrival and departure is
      // reported on this session as Target events.
      await req.queue(async () => {
        await enableHeld(holder, 'Page');
        await enableHeld(holder, 'HeapProfiler');
      });
      offs.push(
        req.capture.watchProtocol(req.tabId, (m, p, sessionId) => {
          if (sessionId || m !== 'HeapProfiler.addHeapSnapshotChunk' || tooBig || tooSlow) return;
          if (typeof p?.chunk !== 'string') return;
          // Chunks are pushed and cannot be paused: once the disk falls this
          // far behind, nothing more is buffered and the snapshot is dropped.
          if (out.pending() + p.chunk.length > limits.heapWriteBacklogBytes) {
            tooSlow = true;
            return;
          }
          out.write(p.chunk);
          if (out.bytes() > limits.heapMaxBytes) tooBig = true;
        }),
      );
      const protocol = (async () => {
        if (req.action.gc) await req.capture.command(req.tabId, 'HeapProfiler.collectGarbage', {});
        // Answered already (timeout, detach): no snapshot is started.
        if (op.cancelled) return;
        await req.capture.command(req.tabId, 'HeapProfiler.takeHeapSnapshot', {
          reportProgress: false,
          captureNumericValue: false,
        });
      })();
      op.settled = protocol.then(
        () => {},
        () => {},
      );
      let timer: unknown = null;
      await Promise.race([
        protocol,
        aborted,
        new Promise<never>((_, reject) => {
          timer = setTimer(
            () =>
              reject(
                new PerfOpError(
                  'timeout',
                  `The heap snapshot did not finish within ${Math.round(limits.heapTimeoutMs / 1000)} s.`,
                ),
              ),
            limits.heapTimeoutMs,
          );
        }),
      ]).finally(() => {
        if (timer !== null) clearTimer(timer);
      });
      for (const off of offs.splice(0)) off();
      if (tooBig) {
        throw new PerfOpError(
          'failed',
          `The heap snapshot is larger than ${Math.round(limits.heapMaxBytes / 1024 / 1024)} MB, so it was not kept.`,
        );
      }
      if (tooSlow) {
        throw new PerfOpError(
          'failed',
          'The disk could not keep up with the heap snapshot, so it was not kept. Try again when the computer is less busy.',
        );
      }
    } catch (err) {
      op.cancelled = true;
      for (const off of offs.splice(0)) off();
      await sink?.abort();
      // Domains go once the work already sent has settled, not before.
      const release = () =>
        req
          .queue(() => releaseDomains(holder, !failedReason))
          .catch(() => releaseDomains(holder, false));
      op.settled = op.settled.then(release, release);
      if (err instanceof PerfOpError) throw err;
      const message = (err as Error)?.message ?? String(err);
      throw new PerfOpError(
        /DevTools connection is (paused|detached|closed)/.test(message) ? 'not_attached' : 'failed',
        `The heap snapshot failed: ${message}`,
      );
    }
    // Taken before the snapshot's own holds go, so HeapProfiler is never
    // disabled between snapshots of a series.
    take(series.capture, series.tabId, 'HeapProfiler');
    series.domains.push('HeapProfiler');
    try {
      return await sink.close();
    } finally {
      await req
        .queue(() => releaseDomains(holder, true))
        .catch(() => releaseDomains(holder, false));
    }
  }

  async function discard(data: DevtoolsPerfData): Promise<void> {
    for (const e of [...heapKept.values()]) if (e.data === data) dropHeapKept(e.key);
    const file =
      data.op === 'heap'
        ? data.file
        : data.op === 'trace' && data.state === 'done'
          ? data.file
          : null;
    if (file) await files.remove(file.path);
  }

  return {
    holds,
    cancel,
    async run(req: PerfRequest): Promise<PerfOutcome> {
      if (req.action.op === 'heap') {
        const data = await runHeap(req as PerfRequest & { action: HeapAction });
        return { data, tabId: req.tabId, capture: req.capture };
      }
      return runCapture(req as PerfRequest & { action: CaptureAction });
    },
    /** The owner's turn ended: stop and discard its runs and kept results. */
    async endTurn(owner: string): Promise<void> {
      turnsEnded.set(owner, turnOf(owner) + 1);
      for (const run of pending) if (run.owner === owner) revoke(run);
      for (const run of [trace, coverage]) {
        if (run && run.owner === owner) {
          revoke(run);
          await stopQuietly(run);
        }
      }
      dropKept(`${owner}|trace`);
      dropKept(`${owner}|coverage`);
      for (const e of [...heapKept.values()]) if (e.owner === owner) dropHeapKept(e.key);
    },
    /** Delete the file a result names (the result was not delivered). */
    discard,
    /** What is running, for tests and diagnostics. */
    state: () => ({
      trace: trace ? { owner: trace.owner, tabId: trace.tabId } : null,
      coverage: coverage ? { owner: coverage.owner, tabId: coverage.tabId } : null,
      heap: heapOwner,
      kept: [...kept.keys()],
      heapKept: [...heapKept.values()].map((e) => ({
        owner: e.owner,
        tabId: e.tabId,
        index: e.index,
        reloaded: e.reloaded,
        gap: e.gap,
      })),
    }),
  };
}

export type DebugBrowserPerf = ReturnType<typeof createDebugBrowserPerf>;

/** The marker a document with no web origin is recorded as (e.g. `opaque:data`). */
export function opaqueMarker(url: unknown): string {
  const scheme = typeof url === 'string' ? /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1] : undefined;
  return `opaque:${(scheme ?? 'unknown').toLowerCase()}`;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host || 'page';
  } catch {
    return 'page';
  }
}

/** `div#banner.hero.wide` from a protocol Node. */
export function describeNode(node: any): string | null {
  if (!node || typeof node !== 'object') return null;
  const name = String(node.localName || node.nodeName || '').toLowerCase();
  if (!name) return null;
  const attrs: string[] = Array.isArray(node.attributes) ? node.attributes : [];
  let id = '';
  let cls = '';
  let src = '';
  for (let i = 0; i + 1 < attrs.length; i += 2) {
    if (attrs[i] === 'id') id = attrs[i + 1];
    if (attrs[i] === 'class') cls = attrs[i + 1];
    if (attrs[i] === 'src') src = attrs[i + 1];
  }
  const classes = cls
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 3)
    .map((c) => `.${c}`)
    .join('');
  const tail =
    src && name === 'img' ? ` src=${src.length > 80 ? `${src.slice(0, 80)}…` : src}` : '';
  return `${name}${id ? `#${id}` : ''}${classes}${tail}`.slice(0, 200);
}

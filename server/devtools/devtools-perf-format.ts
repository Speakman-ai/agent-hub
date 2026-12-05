/**
 * Observations for the `devtools` tool's trace, heap and coverage ops:
 * headline numbers first, capped lists, and one line on how to dig further.
 * Summaries come from shared/utils/devtoolsPerf.ts.
 */
import type { NetworkRecord } from '../../shared/utils/devtoolsCapture.js';
import type { DevtoolsPerfData, DevtoolsRunConditions } from '../../shared/utils/devtoolsTool.js';
import { emulationText, throttleText } from '../../shared/utils/devtoolsControl.js';
import type { TraceFunction } from '../../shared/utils/devtoolsPerf.js';

/** Files listed in a coverage observation. */
export const COVERAGE_SHOWN_FILES = 25;

function oneLine(s: string | null | undefined, max = 200): string {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

export function formatBytes(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '?';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function msText(n: number | null | undefined): string {
  return n === null || n === undefined ? 'n/a' : `${Math.round(n)} ms`;
}

function pct(part: number, whole: number): string {
  return whole > 0 ? `${Math.round((part / whole) * 100)}%` : '0%';
}

function fnText(f: TraceFunction): string {
  const where = f.url ? `${oneLine(f.url, 140)}:${f.line}:${f.column}` : 'native';
  return `${f.name} (${where}) ${f.selfMs} ms self`;
}

function requestLine(r: NetworkRecord): string {
  const status =
    r.state === 'failed' ? 'FAILED' : r.state === 'pending' ? 'PENDING' : String(r.status ?? '?');
  const total = r.timing?.total != null ? ` ${Math.round(r.timing.total)} ms` : '';
  const size = r.encodedSize ? ` ${formatBytes(r.encodedSize)}` : '';
  return `  #${r.id} ${r.method} ${status} ${r.resourceType}${total}${size}${r.fromCache ? ' (cache)' : ''} ${oneLine(r.url, 200)}`;
}

/**
 * What was set on the tab that changes the numbers: throttling, emulation
 * and interception from the control ops, as they were when recording stopped.
 */
export function conditionsText(c: DevtoolsRunConditions | undefined): string {
  if (!c) return 'Whether throttling or emulation was set on the tab is not known.';
  const parts: string[] = [];
  const thr = throttleText(c.throttle);
  const emu = emulationText(c.emulation);
  if (thr !== 'none') parts.push(`throttling ${thr}`);
  if (emu !== 'none') parts.push(`emulation ${emu}`);
  if (c.interceptRules) parts.push(`${c.interceptRules} interception rule(s)`);
  return parts.length
    ? `Active on the tab when recording stopped (they shape these numbers): ${parts.join('; ')}. {"op":"status"} shows them, {"op":"reset"} clears them.`
    : 'No throttling, emulation or interception was set on the tab.';
}

/** How a run was framed, for its first line. */
function framing(data: Extract<DevtoolsPerfData, { state: 'done' }>, noun: string): string {
  const secs = `${(data.recordedMs / 1000).toFixed(1)} s`;
  if (data.mode === 'start') {
    return `${noun} of an action window, recorded ${secs}${data.autoStopped ? ' (it stopped by itself at its duration)' : ''}.`;
  }
  return `${noun} of a page load of ${oneLine(data.url, 200) || 'the tab'} (${data.mode}), recorded ${secs}${data.loadTimedOut ? '; the load event did not fire within 30 s, so the recording stopped waiting for it' : ''}.`;
}

export interface PerfFormatOptions {
  /** Worktree path a served URL maps to, when it does. */
  localFileFor?: (url: string) => string | null;
}

/** The observation body for a measuring op, without the heading. */
export function formatPerfData(data: DevtoolsPerfData, opts: PerfFormatOptions = {}): string[] {
  if (data.op !== 'heap' && data.state === 'started') {
    const kind = data.op;
    return [
      `${kind === 'trace' ? 'Tracing' : 'Collecting coverage for'} the tab. Do the action now (or ask the human to), then stop with {"tool":"devtools","op":"${kind}","mode":"stop"}. It stops by itself after ${Math.round(data.stopsInMs / 1000)} s and is discarded when this turn ends.`,
    ];
  }
  if (data.op !== 'heap' && data.state === 'cancelled') {
    const noun = data.op === 'trace' ? 'trace' : 'coverage run';
    return [
      data.stopped
        ? `Stopped and discarded the ${noun}; nothing was saved.`
        : `No ${noun} was running.`,
    ];
  }
  if (data.op === 'trace' && data.state === 'done') return formatTrace(data);
  if (data.op === 'coverage' && data.state === 'done') return formatCoverage(data, opts);
  if (data.op === 'heap') return formatHeap(data);
  return [];
}

function formatTrace(data: Extract<DevtoolsPerfData, { op: 'trace'; state: 'done' }>): string[] {
  const s = data.summary;
  const from =
    s.origin === 'navigation'
      ? 'Times are ms from navigation start.'
      : s.navigation
        ? 'Event times are ms from the start of the recording; load timings are ms from the navigation start of the first load in it.'
        : 'Times are ms from the start of the recording.';
  const lines = [`${framing(data, 'Trace')} ${from} ${conditionsText(data.conditions)}`];
  const head = [
    `LCP ${msText(s.lcp?.ms)}`,
    `FCP ${msText(s.timings.fcp)}`,
    `CLS ${s.cls.score}`,
    `TBT ${msText(s.longTasks.tbtMs)} (${s.longTasks.tbtFrom === 'fcp' ? 'after FCP' : 'whole recording'})`,
    `${s.longTasks.count} long task(s)`,
  ];
  lines.push(`Headline: ${head.join(' · ')}`);
  if (s.navigation) {
    lines.push(
      `Load: TTFB ${msText(s.timings.ttfb)} · DOMContentLoaded ${msText(s.timings.domContentLoaded)} · load ${msText(s.timings.load)}${s.navigation && s.navigation.count > 1 ? ` · ${s.navigation.count} navigations, the first is measured` : ''}`,
    );
  }
  if (s.lcp) {
    const what = [s.lcp.type, s.lcp.element, s.lcp.url ? oneLine(s.lcp.url, 200) : null]
      .filter(Boolean)
      .join(' ');
    lines.push(
      `LCP element: ${what || 'unknown'}${s.lcp.nodeId !== null && !s.lcp.element ? ` (DOM node ${s.lcp.nodeId}, no longer in the page)` : ''}${s.lcp.size ? `, ${s.lcp.size} px²` : ''}`,
    );
  }
  if (s.cls.shifts) {
    lines.push(
      `Layout shifts: CLS ${s.cls.score} is the largest session window; ${s.cls.shifts} shift(s) in ${s.cls.windows} window(s), not counting shifts right after input. Largest:`,
    );
    for (const sh of s.cls.largest) {
      const nodes = sh.nodes
        .map((n) => {
          const name = n.element ?? `node ${n.nodeId}`;
          const move =
            n.from && n.to
              ? ` (${n.from[0]},${n.from[1]} ${n.from[2]}x${n.from[3]} → ${n.to[0]},${n.to[1]} ${n.to[2]}x${n.to[3]})`
              : '';
          return `${name}${move}`;
        })
        .join('; ');
      lines.push(`  ${sh.score} at ${msText(sh.atMs)}: ${nodes || 'source not reported'}`);
    }
  } else {
    lines.push('Layout shifts: none.');
  }
  if (s.longTasks.count) {
    lines.push(
      `Long tasks (over 50 ms): ${s.longTasks.count}, ${msText(s.longTasks.totalMs)} in total. Longest, with top functions by self time${s.notes.cpuSamples ? '' : ' (no CPU samples in the trace)'}:`,
    );
    for (const t of s.longTasks.top) {
      lines.push(
        `  ${msText(t.durMs)} at ${msText(t.atMs)}: ${t.functions.map(fnText).join(' · ') || 'no samples'}`,
      );
    }
  } else {
    lines.push('Long tasks (over 50 ms): none.');
  }
  const m = s.mainThread;
  lines.push(
    s.notes.mainThreadFound
      ? `Main thread self time (ms): scripting ${m.scripting} · rendering ${m.rendering} · painting ${m.painting} · loading ${m.loading} · other ${m.other} (total ${m.totalMs})`
      : "Main thread: the page's renderer thread was not found in the trace.",
  );
  lines.push(`Requests in the window: ${data.requests.total}.`);
  if (data.requests.slowest.length)
    lines.push('Slowest:', ...data.requests.slowest.map(requestLine));
  if (data.requests.largest.length)
    lines.push('Largest:', ...data.requests.largest.map(requestLine));
  const notes: string[] = [];
  if (data.dataLoss)
    notes.push(
      "Chromium's trace buffer filled, so the end of the trace is missing; trace a shorter window.",
    );
  if (s.notes.slicesDropped)
    notes.push(`${s.notes.slicesDropped} trace slices beyond the analysis cap were not counted.`);
  if (s.notes.eventsSkipped) notes.push(`${s.notes.eventsSkipped} trace events could not be read.`);
  for (const n of notes) lines.push(`Note: ${n}`);
  return lines;
}

/** Growers listed in a comparison observation. */
export const HEAP_COMPARE_SHOWN = 12;

function count(n: number): string {
  return n.toLocaleString('en-US');
}

function signedBytes(n: number): string {
  return `${n < 0 ? '-' : '+'}${formatBytes(Math.abs(n))}`;
}

function signedCount(n: number): string {
  return `${n < 0 ? '-' : '+'}${count(Math.abs(n))}`;
}

function secondsText(ms: number): string {
  const s = ms / 1000;
  return s < 60
    ? `${s.toFixed(s < 10 ? 1 : 0)} s`
    : `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`;
}

/** The comparison part of a heap observation: growers first. */
function formatHeapCompare(data: Extract<DevtoolsPerfData, { op: 'heap' }>): string[] {
  const cmp = data.compare;
  if (!cmp) return [];
  const index = data.snapshot?.index;
  if (cmp.state === 'none') {
    return [
      `Comparison: none yet, because ${cmp.reason}. ${
        data.snapshot?.kept
          ? `This snapshot${index ? ` (#${index})` : ''} is kept: act on the page, then run {"tool":"devtools","op":"heap","compare":"previous"} again to see what grew.`
          : `${notKeptText(data)} Run {"tool":"devtools","op":"heap"} again to take one that is.`
      }`,
    ];
  }
  const c = cmp.comparison;
  const apart = index ? index - cmp.previousIndex : 1;
  const lines = [
    `Comparison: snapshot #${index ?? '?'} against #${cmp.previousIndex} (${apart} snapshot${apart === 1 ? '' : 's'} apart, ${secondsText(cmp.elapsedMs)} between them)${c.mode === 'objects' ? ', objects matched by id' : `, constructor totals only (net change, not allocated and freed) because ${c.modeNote ?? 'objects could not be matched'}`}.${data.gc ? ' Garbage was collected before the snapshot, so growth is live memory.' : ' Garbage was not collected first, so growth may include garbage.'}`,
  ];
  const t = c.totals;
  lines.push(
    `Heap ${formatBytes(c.before.totalBytes)} → ${formatBytes(c.after.totalBytes)} (${signedBytes(t.netBytes)}, ${signedCount(t.netObjects)} objects)${t.added !== null ? `; ${count(t.added)} objects (${formatBytes(t.addedBytes)}) allocated, ${count(t.freed ?? 0)} (${formatBytes(t.freedBytes)}) freed` : ''}.`,
  );
  if (c.growers.length) {
    const shown = c.growers.slice(0, HEAP_COMPARE_SHOWN);
    lines.push(
      `Top growers (${shown.length} of ${c.growerCount} that grew, most net bytes first; ${c.shrinkerCount} shrank):`,
    );
    for (const g of shown) {
      const churn =
        g.added !== null
          ? ` (+${count(g.added)} new ${formatBytes(g.addedBytes)}, -${count(g.freed ?? 0)} freed ${formatBytes(g.freedBytes)})`
          : '';
      lines.push(
        `  ${oneLine(g.name, 80)}: ${signedCount(g.netObjects)} objects, ${signedBytes(g.netBytes)}${churn}`,
      );
    }
  } else {
    lines.push(`No constructor grew (${c.shrinkerCount} shrank).`);
  }
  if (c.newDetached) {
    lines.push(
      c.newDetached.count
        ? `New detached DOM nodes: ${count(c.newDetached.count)} (${c.newDetached.byType.map((x) => `${x.type} ${x.count}`).join(', ')}); ${count(c.after.detached)} detached in all.`
        : `New detached DOM nodes: none (${count(c.after.detached)} detached in all).`,
    );
  } else {
    lines.push(
      `Detached DOM nodes: ${count(c.before.detached)} → ${count(c.after.detached)} (${signedCount(c.after.detached - c.before.detached)}).`,
    );
  }
  lines.push(
    data.snapshot?.kept
      ? 'Next: repeat the same action on the page and compare again. A real leak grows on every repetition by about the same amount; growth that stops was a cache or a one-time setup.'
      : `${notKeptText(data)} To check that the growth is steady, take a new snapshot with {"tool":"devtools","op":"heap"}, repeat the action and compare with that one.`,
  );
  return lines;
}

/** Why no baseline was saved from this snapshot for the next comparison. */
function notKeptText(data: Extract<DevtoolsPerfData, { op: 'heap' }>): string {
  const why = data.snapshot?.keptNote;
  return why
    ? `This snapshot was not kept as a baseline either: ${why}.`
    : 'This snapshot was not kept as a baseline either, so the next comparison has nothing to compare with.';
}

function formatHeap(data: Extract<DevtoolsPerfData, { op: 'heap' }>): string[] {
  const s = data.summary;
  const compared = formatHeapCompare(data);
  if (compared.length) compared.push('', 'This snapshot:');
  const lines = [
    ...compared,
    `Heap: ${formatBytes(s.totalBytes)} in ${s.nodes.toLocaleString('en-US')} objects${data.gc ? ', after a garbage collection' : ' (no garbage collection first)'}. Retained sizes: ${s.retained === 'exact' ? 'exact, from the dominator tree' : `not computed (${s.retainedNote ?? 'unavailable'}); sizes below are shallow`}.`,
  ];
  if (s.detached.count) {
    lines.push(
      `Detached DOM nodes: ${s.detached.count} (${s.detached.byType.map((t) => `${t.type} ${t.count}`).join(', ')}). These are removed from the document but still held by script.`,
    );
    for (const sample of s.detached.samples) {
      lines.push(`  ${sample.type} @${sample.id} held by: ${oneLine(sample.path, 400)}`);
    }
  } else {
    lines.push('Detached DOM nodes: none.');
  }
  if (s.unreachable) {
    lines.push(
      `Unreachable objects (garbage not yet collected): ${s.unreachable.toLocaleString('en-US')}.`,
    );
  }
  if (s.largest.length) {
    lines.push('Largest objects by retained size:');
    for (const o of s.largest) {
      lines.push(
        `  ${oneLine(o.name, 80)} @${o.id}: retained ${formatBytes(o.retainedBytes)}, self ${formatBytes(o.selfBytes)} · ${oneLine(o.path, 300)}`,
      );
    }
  }
  lines.push(
    `By constructor (top ${s.constructors.length} of ${s.constructorCount}, by shallow size):`,
  );
  for (const c of s.constructors) {
    lines.push(
      `  ${oneLine(c.name, 80)} ×${c.count.toLocaleString('en-US')}: ${formatBytes(c.selfBytes)}`,
    );
  }
  if (data.snapshot?.keptNote && (data.snapshot.kept || !data.compare)) {
    lines.push(`Note: ${data.snapshot.keptNote}.`);
  }
  return lines;
}

function formatCoverage(
  data: Extract<DevtoolsPerfData, { op: 'coverage'; state: 'done' }>,
  opts: PerfFormatOptions,
): string[] {
  const s = data.summary;
  const total = s.js.totalBytes + s.css.totalBytes;
  const unused = s.js.unusedBytes + s.css.unusedBytes;
  const lines = [
    `${framing(data, 'Coverage')} ${conditionsText(data.conditions)}`,
    `Headline: ${formatBytes(total)} of JS and CSS, ${formatBytes(unused)} (${pct(unused, total)}) unused.`,
    `JS: ${formatBytes(s.js.totalBytes)} in ${s.js.files} file(s), ${formatBytes(s.js.unusedBytes)} unused (${pct(s.js.unusedBytes, s.js.totalBytes)}) · CSS: ${formatBytes(s.css.totalBytes)} in ${s.css.files} file(s), ${formatBytes(s.css.unusedBytes)} unused (${pct(s.css.unusedBytes, s.css.totalBytes)})`,
  ];
  const shown = s.files.slice(0, COVERAGE_SHOWN_FILES);
  const fileCount = s.js.files + s.css.files;
  if (shown.length) {
    lines.push(`Per file, most unused first (${shown.length} of ${fileCount}):`);
    for (const f of shown) {
      const local = opts.localFileFor?.(f.url);
      lines.push(
        `  ${f.type.toUpperCase()} ${formatBytes(f.unusedBytes)} unused of ${formatBytes(f.totalBytes)} (${pct(f.unusedBytes, f.totalBytes)})${f.parts > 1 ? ` in ${f.parts} parts` : ''} ${oneLine(f.url, 200)}${local ? ` → ${local}` : ''}`,
      );
    }
  } else {
    lines.push('No scripts or stylesheets were recorded.');
  }
  lines.push(
    "URLs are the files as served; a URL is mapped to a worktree path only when the dev server serves that file as is. Mapping bundled code back to its source files needs source maps and is not done here. Only the page's main frame is covered (not iframes or workers).",
  );
  if (data.mode === 'start') lines.push('Code that ran before the start was not counted as used.');
  if (s.anonymousScripts)
    lines.push(`${s.anonymousScripts} script(s) with no URL (eval, new Function) are left out.`);
  return lines;
}

/** One line on how to dig further, for the end of the observation. */
export function perfDigFurther(data: DevtoolsPerfData): string | null {
  if (data.op === 'trace' && data.state === 'done') {
    return 'Dig further: the trace file has the full timeline; {"tool":"devtools","op":"network_detail","id":<#id>} shows a request.';
  }
  if (data.op === 'heap') {
    if (data.compare) {
      return 'Dig further: the snapshot file shows every retainer; load it in DevTools Memory next to the earlier one to follow a grower to what holds it.';
    }
    return data.snapshot?.kept
      ? 'Dig further: the snapshot file shows every retainer; to find a leak, repeat the action a few times, then run {"tool":"devtools","op":"heap","compare":"previous"} to see what grew since this snapshot.'
      : 'Dig further: the snapshot file shows every retainer. It was not kept as a baseline, so a comparison needs a new snapshot first.';
  }
  if (data.op === 'coverage' && data.state === 'done') {
    return 'Dig further: {"tool":"devtools","op":"coverage","mode":"start"} measures one interaction instead of the load.';
  }
  return null;
}

/** A count summary for the audit log: never content. */
export function perfAuditDetail(data: DevtoolsPerfData): string {
  if (data.op === 'heap') {
    const c = data.compare;
    const cmp =
      c?.state === 'done'
        ? ` compare=${c.comparison.mode} vs=${c.previousIndex} netBytes=${c.comparison.totals.netBytes}`
        : c
          ? ' compare=none'
          : '';
    return `heap nodes=${data.summary.nodes} bytes=${data.summary.totalBytes}${cmp}`;
  }
  if (data.state === 'started') return `${data.op} started`;
  if (data.state === 'cancelled') return `${data.op} cancelled stopped=${data.stopped}`;
  if (data.op === 'trace') {
    return `trace ${data.mode} ms=${Math.round(data.recordedMs)} longTasks=${data.summary.longTasks.count}`;
  }
  return `coverage ${data.mode} files=${data.summary.files.length}`;
}

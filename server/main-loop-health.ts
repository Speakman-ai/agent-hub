/**
 * How long the Hub's main thread was blocked, and how many processes it
 * started, per minute. Each start blocks the thread, so the two belong together.
 */
import diagnosticsChannel from 'diagnostics_channel';
import { monitorEventLoopDelay, type IntervalHistogram } from 'perf_hooks';
import { gitExecStats } from './git-exec.js';
import { hubJobInterval } from './hub-jobs.js';

const WINDOW_MS = 60_000;
const RESOLUTION_MS = 20;
const STALL_WARN_MS = 1_000;

export interface MainLoopWindow {
  endedAt: string;
  p50Ms: number;
  p99Ms: number;
  maxMs: number;
  processesStarted: number;
}

let histogram: IntervalHistogram | null = null;
let timer: NodeJS.Timeout | null = null;
let started = 0;
let last: MainLoopWindow | null = null;
let worst: MainLoopWindow | null = null;

const onChildProcess = (): void => {
  started += 1;
};

const ms = (nanos: number): number =>
  Number.isFinite(nanos) ? Math.max(0, Math.round(nanos / 1e6 - RESOLUTION_MS)) : 0;

/** Closes the current minute. Exported for tests. */
export function closeMainLoopWindow(): void {
  if (!histogram) return;
  last = {
    endedAt: new Date().toISOString(),
    p50Ms: ms(histogram.percentile(50)),
    p99Ms: ms(histogram.percentile(99)),
    maxMs: ms(histogram.max),
    processesStarted: started,
  };
  if (!worst || last.maxMs > worst.maxMs) worst = last;
  histogram.reset();
  started = 0;
  if (last.maxMs >= STALL_WARN_MS) {
    console.warn(
      `[main-loop] blocked for up to ${last.maxMs} ms (p99 ${last.p99Ms} ms), ` +
        `${last.processesStarted} processes started in the last minute`,
    );
  }
}

export function startMainLoopHealth(): void {
  if (histogram) return;
  histogram = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
  histogram.enable();
  diagnosticsChannel.subscribe('child_process', onChildProcess);
  timer = hubJobInterval('main-loop-health', closeMainLoopWindow, WINDOW_MS);
  timer.unref();
}

export function stopMainLoopHealth(): void {
  histogram?.disable();
  histogram = null;
  diagnosticsChannel.unsubscribe('child_process', onChildProcess);
  if (timer) clearInterval(timer);
  timer = null;
  started = 0;
  last = null;
  worst = null;
}

export function mainLoopHealth() {
  return { lastMinute: last, worstMinute: worst, git: gitExecStats() };
}

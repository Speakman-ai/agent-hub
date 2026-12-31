/**
 * Records the browser of every QA run as video, with Playwright's own recorder
 * (`page.screencast`), and keeps the times of the agent's actions and verdicts.
 *
 * One place for all kinds of run: a QA run is recognised by the browser its
 * session launches or drives, and ends when `qa-status.ts` says so. Nothing
 * here is called by the code that decides a result, except `noteQaVerdict`,
 * which only stores a time.
 *
 * Main rule: recording never fails, delays or changes a QA result. Starting it
 * is not waited for. Closing the browser and stopping the environment wait for
 * the file to be complete and stored, for a few seconds at most. Every Playwright call and
 * every upload has a time limit, and what goes wrong is logged and stored as
 * the reason there is no video.
 *
 * How it records:
 * - A run can use two browsers, the public web one and the preview one. The one
 *   the agent drives is recorded, so there is one picture at a time.
 * - The recording is a list of parts. A new one starts when the page, its screen
 *   size or the browser changes, and every `partMs` or `partBytes`, which keeps files small and
 *   limits what a killed Hub loses.
 * - The encoder runs in a process of the Hub, not of the browser, and writes to
 *   a directory of ours (`setBrowserArtifactsDirResolver`), so what was recorded
 *   is still completed when the browser dies.
 * - Chromium sends a frame only when the page changes, and the encoder fills in
 *   the time since the last one when the next arrives. After a long pause that
 *   takes seconds, so a frame is asked for now and then while nothing happens.
 */
import { mkdirSync } from 'fs';
import { rm, stat } from 'fs/promises';
import path from 'path';
import {
  addBrowserCloseHook,
  addBrowserLaunchHook,
  addBrowserScreenChangingHook,
  getBrowserSession,
  setBrowserArtifactsDirResolver,
  subscribeBrowserSessionPageChanged,
  subscribeBrowserToolOpActivity,
  type BrowserSession,
} from './browser.js';
import {
  browserScreencastSurfaceOf,
  chatSessionIdOfBrowserRegistryId,
} from './browser-screencast-target.js';
import { getActivePage } from './browser-tools.js';
import type { DbHandle } from './db.js';
import {
  errorText,
  finishPartFile,
  losePart,
  qaVideoRunDir,
  readWebmDurationMs,
  settleRunVideo,
  sweepQaRunVideos,
  uploadPart,
  withTimeout,
  type QaVideoFileDeps,
} from './qa-run-video-files.js';
import {
  insertVideo,
  insertVideoPart,
  isActiveQaRun,
  listVideoParts,
  readVideoRow,
  refreshVideoState,
  updateVideo,
  updateVideoPart,
} from './qa-run-video-store.js';
import { parseQaRunVideoEvents, type QaRunVideoEvents } from './qa-run-video-timeline.js';
import { qaEnvironmentRunDb } from './qa-run-preview-target.js';
import type { QaRunVideoCaseRange } from '../shared/utils/qaRunVideo.js';
import { subscribeQaRunEnded } from './qa-status.js';

export const QA_VIDEO_LIMITS = {
  /** Widest picture. The height follows the page. */
  maxWidth: 1280,
  partMs: 10 * 60_000,
  partBytes: 40 * 1024 * 1024,
  /** Over the two limits above by this factor, a part ends during an action too. */
  hardFactor: 1.25,
  tickMs: 5_000,
  /** Ask for a frame when none came for this long. */
  quietMs: 8_000,
  startMs: 5_000,
  stopMs: 20_000,
  /** How long to look for a file whose browser is gone. */
  recoverMs: 60_000,
  /** How long closing the browser, or the environment, waits for the file. */
  closeMs: 4_000,
  /** Failed starts in a row before a page is left alone. */
  maxFailures: 3,
};
export type QaVideoLimits = typeof QA_VIDEO_LIMITS;

const SWEEP_INTERVAL_MS = 10 * 60_000;

export interface QaRunVideoDeps extends QaVideoFileDeps {
  limits?: Partial<QaVideoLimits>;
}

interface RecordablePage {
  screencast?: {
    start(opts: {
      path: string;
      size: { width: number; height: number };
      onFrame: () => void;
    }): Promise<unknown>;
    stop(): Promise<void>;
  };
  viewportSize?(): { width: number; height: number } | null;
  on?(event: string, listener: () => void): unknown;
  off?(event: string, listener: () => void): unknown;
}

interface FrameNudger {
  send(method: string, params: object): Promise<unknown>;
  detach?(): Promise<unknown>;
}

interface Part {
  idx: number;
  registryId: string;
  page: RecordablePage;
  begunAt: number;
  firstFrameAt: number | null;
  lastFrameAt: number;
  /** The encoder's file for this part, empty until it is known. */
  rawFile: string;
  fileName: string;
  started: Promise<void>;
  nudger: Promise<FrameNudger | null>;
  nudging: boolean;
  timer: ReturnType<typeof setInterval>;
  onGone: () => void;
  /** Set once it is being ended. Resolves when its file is complete or given up. */
  finishing: Promise<void> | null;
}

interface Recording {
  runId: string;
  planId: string;
  projectId: string;
  sessionId: string;
  org: DbHandle;
  dir: string;
  events: QaRunVideoEvents;
  /** Agent steps in flight. */
  busy: number;
  active: Part | null;
  nextIdx: number;
  /** Browsers launched for this run. */
  launches: number;
  /** The page that could not be recorded, and how often in a row. */
  failed: { page: RecordablePage; times: number } | null;
  /** The `qa_run_videos` row exists. */
  stored: boolean;
  ended: boolean;
  /** Files being completed and stored. */
  work: Set<Promise<unknown>>;
}

let deps: QaRunVideoDeps | null = null;
let limits: QaVideoLimits = QA_VIDEO_LIMITS;
/** By QA session. */
const recordings = new Map<string, Recording>();
/** A page can only be recorded again once its last recording has stopped. */
const stopping = new WeakMap<object, Promise<unknown>>();

const warn = (rec: Pick<Recording, 'runId'>, what: string, err: unknown) =>
  console.warn(`[qa-video] run=${rec.runId}: ${what}: ${errorText(err)}`);

/** Nothing here may reach the caller. */
function guarded(what: string, fn: () => void): void {
  try {
    fn();
  } catch (err) {
    console.warn(`[qa-video] ${what} failed: ${errorText(err)}`);
  }
}

/** The recording of the QA run that owns this browser, or null when none is going. */
function recordingFor(registryId: string): Recording | null {
  if (registryId.startsWith('design:')) return null;
  // The script browser is not one of the tools a verdict comes from.
  if (browserScreencastSurfaceOf(registryId) === 'script') return null;
  const sessionId = chatSessionIdOfBrowserRegistryId(registryId);
  const known = recordings.get(sessionId);
  if (known && !known.ended) return known;
  const org = known?.org ?? qaEnvironmentRunDb(sessionId);
  const run = org.stmts.getQaRunBySession.get(sessionId);
  if (!deps || !isActiveQaRun(run) || run.id === known?.runId) return null;
  const going = byRunId(run.id);
  if (going && !going.ended) return handOver(going, sessionId);
  const plan = org.stmts.getQaPlan.get(run.plan_id);
  if (!plan) return null;
  // Rows of an earlier process: its agent was woken again after a restart.
  const row = readVideoRow(org, run.id);
  const rec: Recording = {
    runId: run.id,
    planId: plan.id,
    projectId: plan.project_id,
    sessionId,
    org,
    dir: qaVideoRunDir(deps.config, run.id),
    events: row ? parseQaRunVideoEvents(row.events) : { actions: [], verdicts: [] },
    busy: 0,
    active: null,
    nextIdx: row ? (listVideoParts(org, run.id).at(-1)?.idx ?? -1) + 1 : 0,
    launches: 0,
    failed: null,
    stored: !!row,
    ended: false,
    work: new Set(),
  };
  recordings.set(sessionId, rec);
  return rec;
}

/** The run went on in another QA session, so its video goes on with that one's browser. */
function handOver(rec: Recording, sessionId: string): Recording {
  if (rec.active) void finishPart(rec, rec.active);
  const last = rec.events.actions.at(-1);
  if (last && last[1] === null) last[1] = Date.now();
  recordings.delete(rec.sessionId);
  rec.sessionId = sessionId;
  rec.busy = 0;
  recordings.set(sessionId, rec);
  return rec;
}

function saveEvents(rec: Recording): void {
  if (rec.stored) updateVideo(rec.org, rec.runId, { events: rec.events });
}

function track(rec: Recording, work: Promise<unknown>): void {
  const done = work.catch((err) => warn(rec, 'finishing a part', err));
  rec.work.add(done);
  void done.finally(() => rec.work.delete(done));
}

/** Even sizes, as the encoder needs, no wider than the limit. */
function pictureSize(page: RecordablePage): { width: number; height: number } {
  const { width, height } = page.viewportSize?.() ?? { width: 1280, height: 720 };
  const scale = Math.min(1, limits.maxWidth / width);
  const even = (n: number) => Math.max(2, Math.floor((n * scale) / 2) * 2);
  return { width: even(width), height: even(height) };
}

async function openNudger(session: BrowserSession): Promise<FrameNudger | null> {
  const context = session.context as
    | { newCDPSession?: (page: unknown) => Promise<FrameNudger> }
    | undefined;
  return (await context?.newCDPSession?.(session.page)) ?? null;
}

/**
 * The file Playwright's encoder is writing for this page's recording. Only the
 * client object knows its name, so this reads a private field. Without it the
 * part cannot be recovered when stopping fails, and nothing else changes.
 */
function encoderFileOf(page: RecordablePage, runDir: string): string {
  const { _artifact: artifact } = page.screencast as {
    _artifact?: { _initializer?: { absolutePath?: unknown } };
  };
  const file = artifact?._initializer?.absolutePath;
  // Elsewhere, Playwright deletes it with the browser.
  return typeof file === 'string' && file.startsWith(runDir + path.sep) ? file : '';
}

/** Record `session`'s page, unless it already is. Never waits. */
function record(rec: Recording, session: BrowserSession): void {
  if (rec.ended) return;
  const page = getActivePage(session) as unknown as RecordablePage;
  if (rec.active?.page === page) return;
  if (rec.failed?.page === page && rec.failed.times >= limits.maxFailures) return;
  const { screencast } = page;
  if (!screencast) return;
  if (rec.active) void finishPart(rec, rec.active);

  const now = Date.now();
  const size = pictureSize(page);
  const idx = rec.nextIdx++;
  const fileName = `part-${idx}.webm`;
  if (!rec.stored) {
    insertVideo(rec.org, {
      run_id: rec.runId,
      plan_id: rec.planId,
      project_id: rec.projectId,
      session_id: rec.sessionId,
      created_at: now,
    });
    rec.stored = true;
    saveEvents(rec);
  }
  insertVideoPart(rec.org, {
    run_id: rec.runId,
    idx,
    started_at: now,
    ...size,
    file_name: fileName,
  });

  const onFrame = () => {
    part.lastFrameAt = Date.now();
    part.firstFrameAt ??= part.lastFrameAt;
  };
  const start = () => screencast.start({ path: path.join(rec.dir, fileName), size, onFrame });
  const earlier = stopping.get(page);
  // Called at once when it can be, so it is under way before the step that
  // launched the browser goes on.
  const starting = earlier ? earlier.then(start) : (async () => start())();
  const part: Part = {
    idx,
    registryId: session.id,
    page,
    begunAt: now,
    firstFrameAt: null,
    lastFrameAt: now,
    rawFile: '',
    fileName,
    started: withTimeout(starting, limits.startMs, 'Starting the recording').then(() => {
      rec.failed = null;
      guarded('noting the encoder file', () => {
        part.rawFile = encoderFileOf(page, rec.dir);
        updateVideoPart(rec.org, rec.runId, idx, { raw_file: part.rawFile });
      });
    }),
    nudger: openNudger(session).catch(() => null),
    nudging: false,
    timer: setInterval(() => guarded('checking a part', () => tick(rec, part)), limits.tickMs),
    onGone: () => void finishPart(rec, part),
    finishing: null,
  };
  part.timer.unref?.();
  rec.active = part;
  page.on?.('close', part.onGone);
  page.on?.('crash', part.onGone);
  part.started.catch(() => {
    const times = rec.failed?.page === page ? rec.failed.times : 0;
    rec.failed = { page, times: times + 1 };
    void finishPart(rec, part);
    // It may still begin after we gave up.
    void starting
      .then(
        () => screencast.stop(),
        () => screencast.stop(),
      )
      .catch(() => {});
  });
  if (idx === 0) refreshVideoState(rec.org, rec.runId, deps?.broadcast, true);
}

function tick(rec: Recording, part: Part): void {
  if (part.finishing) return;
  const quiet = Date.now() - part.lastFrameAt;
  // During a step only when it is a long wait: it may be taking a screenshot.
  if (quiet > (rec.busy > 0 ? limits.quietMs * 3 : limits.quietMs)) void nudge(part);
  void splitIfLong(rec, part).catch((err) => warn(rec, 'splitting', err));
}

/** Any screenshot makes Chromium send the page's current picture to the recorder too. */
async function nudge(part: Part): Promise<void> {
  if (part.nudging) return;
  part.nudging = true;
  try {
    const cdp = await part.nudger;
    await cdp?.send('Page.captureScreenshot', { format: 'jpeg', quality: 1 });
  } catch {
    /* The page is navigating or gone. */
  } finally {
    part.nudging = false;
  }
}

const writtenBytes = (file: string) =>
  stat(file).then(
    ({ size }) => size,
    () => 0,
  );

async function splitIfLong(rec: Recording, part: Part): Promise<void> {
  const age = (Date.now() - part.begunAt) / limits.partMs;
  const full = (await writtenBytes(part.rawFile)) / limits.partBytes;
  const over = Math.max(age, full);
  if (over < 1 || (rec.busy > 0 && over < limits.hardFactor)) return;
  if (rec.active !== part) return;
  void finishPart(rec, part);
  const session = getBrowserSession(part.registryId);
  if (session) record(rec, session);
}

/** End a part. Resolves when its file is complete or given up; never rejects. */
function finishPart(rec: Recording, part: Part): Promise<void> {
  if (part.finishing) return part.finishing;
  if (rec.active === part) rec.active = null;
  clearInterval(part.timer);
  part.page.off?.('close', part.onGone);
  part.page.off?.('crash', part.onGone);
  const done = completePart(rec, part).catch((err) => {
    warn(rec, `part ${part.idx}`, err);
    guarded('giving up a part', () =>
      losePart(rec.org, rec.runId, part.idx, 'The recording could not be saved.'),
    );
  });
  part.finishing = done;
  track(
    rec,
    done.then(async () => {
      const row = listVideoParts(rec.org, rec.runId).find((p) => p.idx === part.idx);
      // The run can be deleted meanwhile; `endRecording` then removes the file.
      const wanted = !!rec.org.stmts.getQaRun.get(rec.runId);
      if (row?.status === 'saving' && wanted && deps) await uploadPart(rec.org, deps, row);
    }),
  );
  return done;
}

async function completePart(rec: Recording, part: Part): Promise<void> {
  const { config } = deps!;
  // Before anything is awaited: Playwright stops taking frames now, so the
  // picture ends here even when the page goes on.
  const stop = part.started.then(() => part.page.screencast!.stop());
  stopping.set(
    part.page,
    stop.catch(() => {}),
  );
  void part.nudger.then((cdp) => cdp?.detach?.()).catch(() => {});

  let problem: unknown = null;
  const stopped = await withTimeout(stop, limits.stopMs, 'Stopping the recording').then(
    () => true,
    (err: unknown) => {
      problem = err;
      return false;
    },
  );
  const row = {
    run_id: rec.runId,
    idx: part.idx,
    file_name: part.fileName,
  };
  const startedAt = part.firstFrameAt ?? part.begunAt;
  let kept =
    stopped &&
    (await finishPartFile(rec.org, config, row, path.join(rec.dir, part.fileName), startedAt));
  if (!kept && part.rawFile && (await waitUntilComplete(part.rawFile))) {
    kept = await finishPartFile(rec.org, config, row, part.rawFile, startedAt);
  }
  if (!kept) {
    warn(rec, `part ${part.idx} has no video`, problem ?? 'the file is not complete');
    losePart(rec.org, rec.runId, part.idx, lostReason(problem));
  }
  if (part.rawFile) await rm(part.rawFile, { force: true });
}

/** The encoder completes its file by itself when the browser is gone. */
async function waitUntilComplete(file: string): Promise<boolean> {
  const until = Date.now() + limits.recoverMs;
  for (;;) {
    if (await readWebmDurationMs(file)) return true;
    if (Date.now() >= until) return false;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

function lostReason(problem: unknown): string {
  const text = problem ? errorText(problem).split('\n')[0]!.trim() : '';
  return `The recording could not be made${text ? `: ${text}` : ''}.`.replace(/\.\.$/, '.');
}

function endRecording(rec: Recording): void {
  if (rec.ended) return;
  rec.ended = true;
  const now = Date.now();
  const last = rec.events.actions.at(-1);
  if (last && last[1] === null) last[1] = now;
  if (rec.active) void finishPart(rec, rec.active);
  if (!rec.stored) {
    forget(rec);
    return;
  }
  guarded('storing the times', () => saveEvents(rec));
  guarded('sending the state', () => refreshVideoState(rec.org, rec.runId, deps?.broadcast));
  void (async () => {
    while (rec.work.size > 0) await Promise.all(rec.work);
    if (deps) await settleRunVideo(rec.org, deps, rec.runId);
  })()
    .catch((err) => warn(rec, 'ending', err))
    .finally(() => forget(rec));
}

function forget(rec: Recording): void {
  if (recordings.get(rec.sessionId) === rec) recordings.delete(rec.sessionId);
}

const byRunId = (runId: string) => [...recordings.values()].find((r) => r.runId === runId);

/** The QA agent posted a verdict for a case of this run. Never throws. */
export function noteQaVerdict(
  runId: string,
  caseId: string,
  verdict?: QaRunVideoCaseRange['verdict'],
): void {
  guarded('storing a verdict time', () => {
    const rec = byRunId(runId);
    if (!rec || rec.ended) return;
    rec.events.verdicts.push({ caseId, at: Date.now(), verdict });
    saveEvents(rec);
  });
}

/**
 * Wait until the files of these QA runs are stored, a few seconds at most, so
 * that what they show can be taken away. Never rejects.
 */
export async function finishQaRunVideos(runIds: ReadonlyArray<string | null>): Promise<void> {
  try {
    const parts = runIds.flatMap((id) => {
      const rec = id ? byRunId(id) : undefined;
      if (rec?.active) void finishPart(rec, rec.active);
      return rec ? [...rec.work] : [];
    });
    if (parts.length === 0) return;
    await withTimeout(Promise.all(parts), limits.closeMs, 'Completing the video');
  } catch (err) {
    console.warn(`[qa-video] not waiting any longer: ${errorText(err)}`);
  }
}

let uninstall: Array<() => void> = [];

/** Record every QA run from now on. Idempotent. */
export function installQaRunVideo(options: QaRunVideoDeps): void {
  if (deps) return;
  deps = options;
  limits = { ...QA_VIDEO_LIMITS, ...options.limits };

  setBrowserArtifactsDirResolver((id) => {
    const rec = recordingFor(id);
    if (!rec) return undefined;
    const dir = path.join(rec.dir, `raw-${Date.now()}-${rec.launches++}`);
    mkdirSync(dir, { recursive: true });
    return dir;
  });
  const startOn = (session: BrowserSession | undefined) => {
    const rec = session && recordingFor(session.id);
    if (rec) record(rec, session);
  };
  uninstall = [
    () => setBrowserArtifactsDirResolver(null),
    addBrowserLaunchHook(async (session) => guarded('starting', () => startOn(session))),
    addBrowserCloseHook(async (session) => {
      const rec = recordings.get(chatSessionIdOfBrowserRegistryId(session.id));
      if (!rec) return;
      if (rec.active?.registryId === session.id) void finishPart(rec, rec.active);
      await withTimeout(Promise.all(rec.work), limits.closeMs, 'Completing the video');
    }),
    // The encoder fits other sizes into the part's own, with bars or cut off.
    addBrowserScreenChangingHook((id) =>
      guarded('ending a screen size', () => {
        const rec = recordings.get(chatSessionIdOfBrowserRegistryId(id));
        if (rec?.active?.registryId === id) void finishPart(rec, rec.active);
      }),
    ),
    subscribeBrowserSessionPageChanged((id) =>
      guarded('following a page', () => startOn(getBrowserSession(id))),
    ),
    subscribeBrowserToolOpActivity((ev) => {
      if (ev.viewer) return;
      guarded('storing an action time', () => {
        const rec = recordingFor(ev.id);
        if (!rec) return;
        if (ev.type === 'entered') {
          if (rec.busy++ === 0) rec.events.actions.push([Date.now(), null]);
          startOn(getBrowserSession(ev.id));
          return;
        }
        if (rec.busy === 0 || --rec.busy > 0) return;
        const last = rec.events.actions.at(-1);
        if (last && last[1] === null) last[1] = Date.now();
        saveEvents(rec);
      });
    }),
    subscribeQaRunEnded((runId) => {
      const rec = byRunId(runId);
      if (!rec) return;
      // After the transaction this is called in, which may roll back.
      queueMicrotask(() =>
        guarded('ending', () => {
          if (!isActiveQaRun(rec.org.stmts.getQaRun.get(runId))) endRecording(rec);
        }),
      );
    }),
  ];
}

/** Whether the recorder still holds this run's files; the sweep leaves those alone. */
export const isQaRunVideoLive = (runId: string) => !!byRunId(runId);

/** Sweep now, which also picks up what an earlier process left, and then regularly. */
export function startQaRunVideoSweeps(): void {
  if (!deps) return;
  const options = deps;
  const sweep = () => void sweepQaRunVideos(options, isQaRunVideoLive);
  sweep();
  const timer = setInterval(sweep, SWEEP_INTERVAL_MS);
  timer.unref?.();
  uninstall.push(() => clearInterval(timer));
}

/** Test only. Resolves once nothing of any recording is going on. */
export async function __waitForQaRunVideosForTests(): Promise<void> {
  do {
    await new Promise((resolve) => setTimeout(resolve, 5));
  } while ([...recordings.values()].some((r) => r.ended || r.work.size > 0));
}

/** Test only. */
export function __resetQaRunVideoForTests(): void {
  for (const undo of uninstall) undo();
  uninstall = [];
  for (const rec of recordings.values()) if (rec.active) clearInterval(rec.active.timer);
  recordings.clear();
  deps = null;
}

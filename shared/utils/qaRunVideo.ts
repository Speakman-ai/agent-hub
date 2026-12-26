/**
 * The recording of one QA run, as `GET /api/projects/:projectId/qa/runs/:runId/video`
 * returns it, and the event sent when its state changes. Web and mobile players
 * use exactly these shapes.
 *
 * A recording is one video made of one or more files (`parts`), in order and
 * without gaps between them. Every time in `cases` and `pauses` is an offset
 * into the whole video in milliseconds; a part covers
 * `startMs .. startMs + durationMs`.
 */

export const QA_RUN_VIDEO_STATES = ['recording', 'saving', 'ready', 'none', 'expired'] as const;
/**
 * - `recording`: the run is going.
 * - `saving`: the run ended and its files are still being stored.
 * - `ready`: `parts` can be played.
 * - `none`: there is no video; `reason` says why.
 * - `expired`: there was one, and it was deleted when it got too old.
 */
export type QaRunVideoState = (typeof QA_RUN_VIDEO_STATES)[number];

export interface QaRunVideoRange {
  startMs: number;
  endMs: number;
}

export interface QaRunVideoPart {
  index: number;
  startMs: number;
  durationMs: number;
  sizeBytes: number;
  width: number;
  height: number;
  contentType: string;
  /**
   * Path on the Hub, with a ticket when the caller is signed in, so it works
   * as the `src` of a video element. Supports byte ranges.
   */
  url: string;
}

export interface QaRunVideoCaseRange extends QaRunVideoRange {
  /** What QA posted at the end of it. Absent when that was not recorded. */
  verdict?: 'pass' | 'fail' | 'needs_change' | 'blocked';
}

export interface QaRunVideoCase {
  caseId: string;
  /** In time order. More than one when the case was judged again. */
  ranges: QaRunVideoCaseRange[];
}

export interface QaRunVideo {
  runId: string;
  state: QaRunVideoState;
  /**
   * A sentence for people. Set for a `ready` video that lacks a stretch, and for
   * `none`, unless the run is older than recording: then there is nothing to say.
   */
  reason: string | null;
  durationMs: number;
  sizeBytes: number;
  /** Empty unless `ready`, like `cases` and `pauses`. */
  parts: QaRunVideoPart[];
  cases: QaRunVideoCase[];
  /** Stretches in which the agent did nothing in the browser. */
  pauses: QaRunVideoRange[];
  /** When the part URLs stop working (epoch ms); read this endpoint again then. Null: never. */
  urlsExpireAt: number | null;
  /** When the video will be deleted (epoch ms). Null: it is kept, or there is none. */
  deletedAt: number | null;
}

/** `action` of the `qa_update` event sent when the state of a run's video changes. */
export const QA_RUN_VIDEO_EVENT_ACTION = 'video_updated';

export interface QaRunVideoEvent {
  type: 'qa_update';
  action: typeof QA_RUN_VIDEO_EVENT_ACTION;
  projectId: string;
  planId: string;
  runId: string;
  videoState: QaRunVideoState;
}

export function isQaRunVideoEvent(value: unknown, runId?: string): value is QaRunVideoEvent {
  const e = value as Partial<QaRunVideoEvent> | null;
  return (
    e?.type === 'qa_update' &&
    e.action === QA_RUN_VIDEO_EVENT_ACTION &&
    typeof e.runId === 'string' &&
    (runId === undefined || e.runId === runId)
  );
}

// --- Times -----------------------------------------------------------------

export interface QaVideoPosition {
  /** Position in `parts`, not the part's own `index`. */
  part: number;
  offsetMs: number;
}

/**
 * The file and the offset in it for a time in the whole video. Where two parts
 * meet belongs to the later one; past the end is the end of the last.
 */
export function locateQaVideoTime(
  parts: readonly Pick<QaRunVideoPart, 'startMs' | 'durationMs'>[],
  timeMs: number,
): QaVideoPosition | null {
  if (parts.length === 0) return null;
  let part = 0;
  while (part + 1 < parts.length && parts[part + 1]!.startMs <= timeMs) part++;
  const { startMs, durationMs } = parts[part]!;
  return { part, offsetMs: Math.min(Math.max(0, timeMs - startMs), durationMs) };
}

/** The time in the whole video of an offset in one file. */
export function qaVideoTimeAt(
  parts: readonly Pick<QaRunVideoPart, 'startMs' | 'durationMs'>[],
  { part, offsetMs }: QaVideoPosition,
): number {
  const p = parts[part];
  return p ? p.startMs + Math.min(Math.max(0, offsetMs), p.durationMs) : 0;
}

/** The pause at this time, together with the ones it runs into. Its end is not in it. */
export function qaVideoPauseAt(
  pauses: readonly QaRunVideoRange[],
  timeMs: number,
): QaRunVideoRange | null {
  let found: QaRunVideoRange | null = null;
  for (const p of [...pauses].sort((a, b) => a.startMs - b.startMs)) {
    if (found && p.startMs <= found.endMs) {
      found = { startMs: found.startMs, endMs: Math.max(found.endMs, p.endMs) };
    } else if (found && found.endMs > timeMs) {
      break;
    } else {
      found = { startMs: p.startMs, endMs: p.endMs };
    }
  }
  return found && found.startMs <= timeMs && timeMs < found.endMs ? found : null;
}

/** Where playback goes on when pauses are skipped: this time, or the end of the pause it is in. */
export function skipQaVideoPauses(pauses: readonly QaRunVideoRange[], timeMs: number): number {
  return qaVideoPauseAt(pauses, timeMs)?.endMs ?? timeMs;
}

/**
 * Where to jump for a case, or null when none of it was recorded.
 *
 * QA can judge a case more than once in a run. The result people see is the
 * last verdict, so an earlier, different one would show them something else than
 * what they clicked on. Posting the same verdict again only adds to it, for
 * instance a screenshot, and what led to it is in the first range that had it.
 */
export function qaVideoCaseStart(video: Pick<QaRunVideo, 'cases'>, caseId: string): number | null {
  const ranges = video.cases.find((c) => c.caseId === caseId)?.ranges ?? [];
  let at = ranges.length - 1;
  if (at < 0) return null;
  const { verdict } = ranges[at]!;
  while (verdict && at > 0 && ranges[at - 1]!.verdict === verdict) at--;
  return ranges[at]!.startMs;
}

/**
 * The case being tested at this time. Cases judged from the same actions share
 * their start: `preferred`, the one a person jumped to, wins among them.
 */
export function qaVideoCaseAt(
  video: Pick<QaRunVideo, 'cases'>,
  timeMs: number,
  preferred: string | null = null,
): string | null {
  const here = video.cases.filter((c) =>
    c.ranges.some((r) => r.startMs <= timeMs && timeMs < r.endMs),
  );
  return (here.find((c) => c.caseId === preferred) ?? here[0])?.caseId ?? null;
}

/** `1:05`, or `1:02:05` from an hour on. */
export function formatQaVideoTime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const two = (n: number) => String(n).padStart(2, '0');
  const [h, m] = [Math.floor(s / 3600), Math.floor(s / 60) % 60];
  return h > 0 ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
}

// --- What a person set, kept per person on their device ------------------------

/** How far one step on the timeline goes. */
export const QA_VIDEO_SEEK_STEP_MS = 5_000;
/** How long it says that a pause was skipped. */
export const QA_VIDEO_SKIPPED_NOTE_MS = 2_000;
/** The recorder writes VP8. */
export const QA_VIDEO_TYPE = 'video/webm; codecs="vp8"';

export const QA_RUN_VIDEO_SPEEDS = [1, 2, 4] as const;
export type QaRunVideoSpeed = (typeof QA_RUN_VIDEO_SPEEDS)[number];

export interface QaRunVideoPrefs {
  speed: QaRunVideoSpeed;
  skipPauses: boolean;
}

export const QA_RUN_VIDEO_PREFS_KEY = 'agenthub:qa-run-video';
export const QA_RUN_VIDEO_DEFAULT_PREFS: QaRunVideoPrefs = { speed: 1, skipPauses: true };

export function parseQaRunVideoPrefs(raw: string | null | undefined): QaRunVideoPrefs {
  try {
    const value = JSON.parse(raw ?? '') as Partial<QaRunVideoPrefs> | null;
    return {
      speed: QA_RUN_VIDEO_SPEEDS.find((s) => s === value?.speed) ?? 1,
      skipPauses: value?.skipPauses !== false,
    };
  } catch {
    return QA_RUN_VIDEO_DEFAULT_PREFS;
  }
}

// --- Which videos, and what to say about them ------------------------------------

/** A QA run whose video belongs to a result. */
export interface QaRunVideoTry {
  runId: string;
  /** Null when there is only one. */
  label: string | null;
}

/** The videos of a Finalize QA result, in order. */
export function qaRunVideoTries(
  result: { qaRunId?: string | null; recheckQaRunId?: string | null } | null | undefined,
): QaRunVideoTry[] {
  const first = result?.qaRunId;
  const second = result?.recheckQaRunId;
  if (!first) return second ? [{ runId: second, label: null }] : [];
  if (!second) return [{ runId: first, label: null }];
  return [
    { runId: first, label: QA_RUN_VIDEO_TEXT.firstTry },
    { runId: second, label: QA_RUN_VIDEO_TEXT.secondTry },
  ];
}

/** How a QA verdict looks beside the player. */
export const QA_VERDICT_TONE = {
  pass: 'ok',
  fail: 'bad',
  needs_change: 'bad',
  blocked: 'warn',
} as const;

/** A case beside the player. Its result is QA's, not something the video says. */
export interface QaRunVideoCaseItem {
  caseId: string;
  title: string;
  result: string;
  tone: 'ok' | 'bad' | 'warn' | 'active' | 'idle';
}

export interface QaRunVideoStatus {
  kind: 'watch' | 'busy' | 'missing';
  text: string;
  /** Why it is missing. */
  detail: string | null;
}

/**
 * What to show in place of, or on, the button. Null: nothing, because the run
 * is from before runs were recorded.
 */
export function qaRunVideoStatus(
  video: Pick<QaRunVideo, 'state' | 'reason'>,
  /** The result is in, so a recorder that has not noticed yet is about to save. */
  finished = true,
): QaRunVideoStatus | null {
  switch (video.state) {
    case 'ready':
      return { kind: 'watch', text: QA_RUN_VIDEO_TEXT.watch, detail: null };
    case 'recording':
      return {
        kind: 'busy',
        text: finished ? QA_RUN_VIDEO_TEXT.saving : QA_RUN_VIDEO_TEXT.recording,
        detail: null,
      };
    case 'saving':
      return { kind: 'busy', text: QA_RUN_VIDEO_TEXT.saving, detail: null };
    case 'expired':
      return {
        kind: 'missing',
        text: QA_RUN_VIDEO_TEXT.expired,
        detail: QA_RUN_VIDEO_TEXT.expiredWhy,
      };
    case 'none':
      return video.reason
        ? { kind: 'missing', text: QA_RUN_VIDEO_TEXT.none, detail: video.reason }
        : null;
  }
}

/**
 * What is known of a run's video. `missing`: there is no such run for this
 * person. `failed`: it could not be read.
 */
export type QaRunVideoEntry = { video: QaRunVideo } | { problem: 'missing' | 'failed' };

/** What an open player shows. */
export type QaRunVideoScreen =
  | { kind: 'play'; video: QaRunVideo }
  | { kind: 'busy' | 'failed' | 'message'; text: string };

export function qaRunVideoScreen(
  entry: QaRunVideoEntry | undefined,
  finished: boolean,
): QaRunVideoScreen {
  if (!entry) return { kind: 'busy', text: QA_RUN_VIDEO_TEXT.loading };
  if ('problem' in entry) {
    return entry.problem === 'failed'
      ? { kind: 'failed', text: QA_RUN_VIDEO_TEXT.loadFailed }
      : { kind: 'message', text: QA_RUN_VIDEO_TEXT.unavailable };
  }
  const { video } = entry;
  if (video.state === 'ready') return { kind: 'play', video };
  const status = qaRunVideoStatus(video, finished);
  if (status?.kind === 'busy') return { kind: 'busy', text: status.text };
  const text = [status?.text ?? QA_RUN_VIDEO_TEXT.none, status?.detail].filter(Boolean).join('. ');
  return { kind: 'message', text };
}

/** The tries whose video shows this case. */
export function qaRunVideoTriesOfCase(
  tries: readonly QaRunVideoTry[],
  entries: Readonly<Record<string, QaRunVideoEntry>>,
  caseId: string,
): QaRunVideoTry[] {
  return tries.filter(({ runId }) => {
    const entry = entries[runId];
    return !!entry && 'video' in entry && qaVideoCaseStart(entry.video, caseId) !== null;
  });
}

/** `Watch video, second try`: a text with the try it is about, when there are two. */
export const qaRunVideoTryText = (text: string, { label }: Pick<QaRunVideoTry, 'label'>): string =>
  label ? `${text}, ${label.toLowerCase()}` : text;

/** Whether the part URLs stop working within the next minute. */
export function qaRunVideoUrlsExpired(
  video: Pick<QaRunVideo, 'urlsExpireAt'>,
  now: number = Date.now(),
): boolean {
  return video.urlsExpireAt !== null && video.urlsExpireAt - now < 60_000;
}

/** File name for a downloaded part. */
export function qaRunVideoFileName(video: Pick<QaRunVideo, 'runId' | 'parts'>, i: number): string {
  const part = video.parts.length > 1 ? `-part-${i + 1}` : '';
  return `qa-run-${video.runId.slice(0, 8)}${part}.webm`;
}

/** A length of skipped time in words. */
export const qaVideoSkippedText = (ms: number): string => {
  const s = Math.max(1, Math.round(ms / 1000));
  return `Skipped ${s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`} without activity`;
};

/**
 * The page on the Hub that opens the player for a run, behind the sign-in. The
 * address is written into pull requests, so it has to stay valid.
 */
export function qaRunVideoPath(
  projectId: string,
  to: { planId: string; runId: string; caseId?: string | null },
): string {
  const query = [
    ['plan', to.planId],
    ['run', to.runId],
    ...(to.caseId ? [['case', to.caseId]] : []),
  ].map(([key, value]) => `${key}=${encodeURIComponent(value!)}`);
  return `/projects/${encodeURIComponent(projectId)}/qa?${query.join('&')}`;
}

/** The fixed words around a QA video. */
export const QA_RUN_VIDEO_TEXT = {
  title: 'Video',
  watch: 'Watch video',
  watchCase: 'Watch',
  firstTry: 'First try',
  secondTry: 'Second try',
  recording: 'Recording video',
  saving: 'Saving video',
  none: 'No video',
  expired: 'Video expired',
  expiredWhy: 'Videos are kept for a limited time, and this one was deleted.',
  unavailable: 'This video does not exist, or you do not have access to it.',
  loading: 'Loading the video',
  loadFailed: 'The video could not be loaded.',
  retry: 'Try again',
  unsupported: 'This browser cannot play WebM video. Download it and open it in another player.',
  unsupportedDevice:
    'This device cannot play WebM video. Download it and open it in another player.',
  cases: 'Cases',
  notRecorded: 'Not in the video',
  skipPauses: 'Skip pauses',
  skipPausesHint: 'Jump over stretches in which the QA agent did nothing in the browser',
  speed: 'Speed',
  timeline: 'Position in the video',
  play: 'Play',
  pause: 'Pause',
  close: 'Close video',
  download: 'Download',
  severalFiles: (n: number) => `This video is stored as ${n} files:`,
  file: (n: number) => `Part ${n}`,
} as const;

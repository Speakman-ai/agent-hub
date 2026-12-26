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

export interface QaRunVideoCase {
  caseId: string;
  /** In time order. More than one when the case was judged again. */
  ranges: QaRunVideoRange[];
}

export interface QaRunVideo {
  runId: string;
  state: QaRunVideoState;
  /** A sentence for people. Set for `none`, and for a `ready` video that lacks a stretch. */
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

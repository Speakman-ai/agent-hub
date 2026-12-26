/** Rows of a QA run's recording (qa-run-video-schema.ts), and what clients read. */
import { getDb, type DbHandle } from './db.js';
import {
  QA_RUN_VIDEO_EVENT_ACTION,
  qaRunVideoPath,
  type QaRunVideo,
  type QaRunVideoEvent,
  type QaRunVideoState,
} from '../shared/utils/qaRunVideo.js';
import type { QaRunVideoPartRow, QaRunVideoRow } from './qa-run-video-schema.js';
import {
  buildQaRunVideoTimeline,
  parseQaRunVideoEvents,
  type QaRunVideoEvents,
} from './qa-run-video-timeline.js';
import type { BroadcastFn, QaRunRow } from './types.js';

export const DAY_MS = 24 * 60 * 60 * 1000;

export const isActiveQaRun = (run: QaRunRow | undefined): run is QaRunRow =>
  run?.status === 'queued' || run?.status === 'running';

export function readVideoRow(org: DbHandle, runId: string): QaRunVideoRow | undefined {
  return org.db.prepare('SELECT * FROM qa_run_videos WHERE run_id = ?').get(runId) as
    | QaRunVideoRow
    | undefined;
}

export function listVideoParts(org: DbHandle, runId: string): QaRunVideoPartRow[] {
  return org.db
    .prepare('SELECT * FROM qa_run_video_parts WHERE run_id = ? ORDER BY idx')
    .all(runId) as QaRunVideoPartRow[];
}

export function insertVideo(
  org: DbHandle,
  row: Pick<QaRunVideoRow, 'run_id' | 'plan_id' | 'project_id' | 'session_id' | 'created_at'>,
): void {
  org.db
    .prepare(
      `INSERT INTO qa_run_videos (run_id, plan_id, project_id, session_id, created_at)
       VALUES (@run_id, @plan_id, @project_id, @session_id, @created_at)
       ON CONFLICT(run_id) DO NOTHING`,
    )
    .run(row);
}

export function insertVideoPart(
  org: DbHandle,
  row: Pick<QaRunVideoPartRow, 'run_id' | 'started_at' | 'width' | 'height' | 'file_name' | 'idx'>,
): void {
  org.db
    .prepare(
      `INSERT INTO qa_run_video_parts (run_id, idx, started_at, width, height, file_name)
       VALUES (@run_id, @idx, @started_at, @width, @height, @file_name)`,
    )
    .run(row);
}

export function updateVideoPart(
  org: DbHandle,
  runId: string,
  idx: number,
  patch: Partial<Omit<QaRunVideoPartRow, 'run_id' | 'idx'>>,
): void {
  const set = Object.keys(patch).map((k) => `${k} = @${k}`);
  org.db
    .prepare(
      `UPDATE qa_run_video_parts SET ${set.join(', ')} WHERE run_id = @run_id AND idx = @idx`,
    )
    .run({ ...patch, run_id: runId, idx });
}

export function updateVideo(
  org: DbHandle,
  runId: string,
  patch: Partial<Pick<QaRunVideoRow, 'state' | 'reason' | 'ended_at' | 'expired_at'>> & {
    events?: QaRunVideoEvents;
  },
): void {
  const { events, ...rest } = patch;
  const values = { ...rest, ...(events ? { events: JSON.stringify(events) } : {}) };
  const set = Object.keys(values).map((k) => `${k} = @${k}`);
  org.db
    .prepare(`UPDATE qa_run_videos SET ${set.join(', ')} WHERE run_id = @run_id`)
    .run({ ...values, run_id: runId });
}

function currentState(
  org: DbHandle,
  video: QaRunVideoRow,
  parts: readonly QaRunVideoPartRow[],
): QaRunVideoState {
  if (video.expired_at !== null) return 'expired';
  if (video.ended_at === null && isActiveQaRun(org.stmts.getQaRun.get(video.run_id))) {
    return 'recording';
  }
  if (parts.some((p) => p.status === 'recording' || p.status === 'saving')) return 'saving';
  return parts.some((p) => p.status === 'stored') ? 'ready' : 'none';
}

/** Store the state the rows add up to, and tell clients when it is a new one. */
export function refreshVideoState(
  org: DbHandle,
  runId: string,
  broadcast: BroadcastFn | undefined,
  /** Also when it is not new: the row was just created. */
  force = false,
): void {
  const video = readVideoRow(org, runId);
  if (!video) return;
  const state = currentState(org, video, listVideoParts(org, runId));
  if (state === video.state && !force) return;
  updateVideo(org, runId, { state });
  // Clients are in the active org, where another org's project can have this id.
  if (org.db !== getDb()) return;
  broadcast?.({
    type: 'qa_update',
    action: QA_RUN_VIDEO_EVENT_ACTION,
    projectId: video.project_id,
    planId: video.plan_id,
    runId,
    videoState: state,
  } satisfies QaRunVideoEvent);
}

/**
 * The address people can open to watch a run, for text outside the app. Null
 * when it has no video, now or soon.
 */
export function qaRunVideoLink(
  org: DbHandle,
  /** Public address of the Hub, or '' for text that is only read on it. */
  hubUrl: string,
  projectId: string,
  to: { planId: string; runId: string },
): string | null {
  const video = readVideoRow(org, to.runId);
  if (!video) return null;
  const state = currentState(org, video, listVideoParts(org, to.runId));
  if (state === 'none' || state === 'expired') return null;
  return `${hubUrl.replace(/\/+$/, '')}${qaRunVideoPath(projectId, to)}`;
}

export function viewQaRunVideo(
  org: DbHandle,
  run: QaRunRow,
  opts: {
    retentionDays: number;
    partUrl: (index: number) => string;
    urlsExpireAt: number | null;
  },
): QaRunVideo {
  const video = readVideoRow(org, run.id);
  const empty: QaRunVideo = {
    runId: run.id,
    state: 'none',
    reason: null,
    durationMs: 0,
    sizeBytes: 0,
    parts: [],
    cases: [],
    pauses: [],
    urlsExpireAt: null,
    deletedAt: null,
  };
  if (!video) {
    if (run.predates_video) return empty;
    const reason = isActiveQaRun(run)
      ? 'QA has not opened a browser yet.'
      : 'No browser was recorded in this QA run.';
    return { ...empty, reason };
  }
  const parts = listVideoParts(org, run.id);
  const state = currentState(org, video, parts);
  if (state === 'none') {
    return { ...empty, reason: video.reason ?? 'The recording could not be made.' };
  }
  if (state !== 'ready') return { ...empty, state };

  const stored = parts.filter((p) => p.status === 'stored');
  const timeline = buildQaRunVideoTimeline(
    stored.map((p) => ({ startedAt: p.started_at, durationMs: p.duration_ms })),
    parseQaRunVideoEvents(video.events),
  );
  let startMs = 0;
  return {
    ...empty,
    ...timeline,
    state,
    reason:
      stored.length < parts.length
        ? `Part of this run is missing from the video. ${video.reason ?? ''}`.trim()
        : null,
    sizeBytes: stored.reduce((sum, p) => sum + p.size, 0),
    parts: stored.map((p) => {
      const at = startMs;
      startMs += p.duration_ms;
      return {
        index: p.idx,
        startMs: at,
        durationMs: p.duration_ms,
        sizeBytes: p.size,
        width: p.width,
        height: p.height,
        contentType: 'video/webm',
        url: opts.partUrl(p.idx),
      };
    }),
    urlsExpireAt: opts.urlsExpireAt,
    deletedAt: opts.retentionDays > 0 ? video.created_at + opts.retentionDays * DAY_MS : null,
  };
}

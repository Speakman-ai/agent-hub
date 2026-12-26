/**
 * The files of QA run recordings: storing them, deleting them when they are too
 * old or their run is gone, and picking up what an earlier process left behind.
 *
 * Files being written are in `<dataDir>/qa-video-tmp/<runId>/`. A finished one
 * stays there until the artifact store has it, so a store that is down, or a
 * restart, only delays the upload.
 */
import { existsSync } from 'fs';
import { open, readdir, rename, rm, stat } from 'fs/promises';
import path from 'path';
import {
  buildArtifactKey,
  getArtifactStore,
  getArtifactStoreForLocation,
  type ArtifactLocation,
  type ArtifactStore,
} from './artifacts/artifact-store.js';
import type { DbHandle } from './db.js';
import { openOrgDatabases, type OrgDatabase } from './org-databases.js';
import type { QaRunVideoPartRow, QaRunVideoRow } from './qa-run-video-schema.js';
import {
  DAY_MS,
  isActiveQaRun,
  listVideoParts,
  readVideoRow,
  refreshVideoState,
  updateVideo,
  updateVideoPart,
} from './qa-run-video-store.js';
import type { AppConfig, BroadcastFn } from './types.js';

export type QaVideoConfig = Pick<
  AppConfig,
  'dataDir' | 'artifactsBucket' | 'artifactsBucketRegion' | 'qaVideoRetentionDays'
>;

export interface QaVideoFileDeps {
  config: QaVideoConfig;
  broadcast?: BroadcastFn;
  /** Replaced in tests. */
  store?: ArtifactStore;
  storeFor?: (location: ArtifactLocation) => ArtifactStore;
  uploadTimeoutMs?: number;
  uploadRetryMs?: readonly number[];
}

export const UPLOAD_TIMEOUT_MS = 5 * 60_000;
/** After these the sweep keeps trying, until the video would be deleted anyway. */
const UPLOAD_RETRY_MS = [5_000, 60_000];
const DELETE_TIMEOUT_MS = 30_000;
/** How long uploads may fail when videos are kept forever. Otherwise it is as long as they are kept. */
const UPLOAD_GIVE_UP_MS = 7 * DAY_MS;

export const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export const qaVideoTmpRoot = (config: Pick<AppConfig, 'dataDir'>) =>
  path.join(config.dataDir, 'qa-video-tmp');
export const qaVideoRunDir = (config: Pick<AppConfig, 'dataDir'>, runId: string) =>
  path.join(qaVideoTmpRoot(config), runId.replace(/[^A-Za-z0-9._-]/g, '_'));

/**
 * Length of a complete WebM file in ms. Null when the file is missing or still
 * being written: ffmpeg fills the duration in last.
 */
export async function readWebmDurationMs(file: string): Promise<number | null> {
  try {
    const handle = await open(file, 'r');
    try {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(4096), 0, 4096, 0);
      const head = buffer.subarray(0, bytesRead);
      // Element `Duration` with an 8-byte float, in the default 1 ms scale.
      const at = head.indexOf(Buffer.from([0x44, 0x89, 0x88]));
      if (at < 0 || at + 11 > head.length) return null;
      const ms = head.readDoubleBE(at + 3);
      return Number.isFinite(ms) && ms > 0 ? ms : null;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/** Record that a part's file is complete. False when `file` cannot be used. */
export async function finishPartFile(
  org: DbHandle,
  config: QaVideoConfig,
  part: Pick<QaRunVideoPartRow, 'run_id' | 'idx' | 'file_name'>,
  file: string,
  startedAt?: number,
): Promise<boolean> {
  const target = path.join(qaVideoRunDir(config, part.run_id), part.file_name);
  const duration = await readWebmDurationMs(file);
  if (!duration) return false;
  if (file !== target) await rename(file, target);
  const { size } = await stat(target);
  updateVideoPart(org, part.run_id, part.idx, {
    status: 'saving',
    duration_ms: Math.round(duration),
    size,
    ...(startedAt === undefined ? {} : { started_at: startedAt }),
  });
  return true;
}

export function losePart(org: DbHandle, runId: string, idx: number, reason: string): void {
  updateVideoPart(org, runId, idx, { status: 'lost' });
  updateVideo(org, runId, { reason });
}

const uploading = new Map<string, Promise<boolean>>();

async function uploadOnce(
  org: DbHandle,
  deps: QaVideoFileDeps,
  part: QaRunVideoPartRow,
): Promise<void> {
  const { config } = deps;
  const video = readVideoRow(org, part.run_id);
  if (!video) return;
  const file = path.join(qaVideoRunDir(config, part.run_id), part.file_name);
  const store = deps.store ?? getArtifactStore(config as AppConfig);
  // The same key each time, so an upload that finished late is not left behind.
  const key = buildArtifactKey(video.session_id, `qa-video-${part.run_id}-${part.idx}`);
  const s3 = store.kind === 's3';
  const location = {
    storage_kind: store.kind,
    storage_bucket: s3 ? config.artifactsBucket : null,
    storage_region: s3 ? config.artifactsBucketRegion : null,
  };
  const limit = deps.uploadTimeoutMs ?? UPLOAD_TIMEOUT_MS;
  const abort = new AbortController();
  try {
    await withTimeout(
      store.putFile(key, file, 'video/webm', { size: part.size, signal: abort.signal }),
      limit,
      'Storing the video',
    );
  } catch (err) {
    abort.abort();
    throw err;
  }
  updateVideoPart(org, part.run_id, part.idx, {
    status: 'stored',
    storage_key: key,
    ...location,
  });
  await rm(file, { force: true });
}

/**
 * Store a `saving` part. Tries a few times, then leaves it to the sweep.
 * Resolves with whether it is stored; never rejects.
 */
export function uploadPart(
  org: DbHandle,
  deps: QaVideoFileDeps,
  part: QaRunVideoPartRow,
  retries: readonly number[] = deps.uploadRetryMs ?? UPLOAD_RETRY_MS,
): Promise<boolean> {
  const id = `${part.run_id}/${part.idx}`;
  const running = uploading.get(id);
  if (running) return running;
  const work = (async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        await uploadOnce(org, deps, part);
        return true;
      } catch (err) {
        console.warn(`[qa-video] storing part ${id} failed: ${errorText(err)}`);
        const wait = retries[attempt];
        if (wait === undefined) return false;
        await new Promise((resolve) => setTimeout(resolve, wait).unref?.());
      }
    }
  })().finally(() => uploading.delete(id));
  uploading.set(id, work);
  return work;
}

async function deleteStoredFiles(
  org: DbHandle,
  deps: QaVideoFileDeps,
  runId: string,
): Promise<boolean> {
  let clean = true;
  for (const part of listVideoParts(org, runId)) {
    if (part.status === 'deleted' || part.status === 'lost') continue;
    try {
      if (part.status === 'stored') {
        const location = { ...part, storage_kind: part.storage_kind! };
        const store =
          deps.storeFor?.(location) ??
          getArtifactStoreForLocation(location, deps.config as AppConfig);
        await withTimeout(store.delete(part.storage_key!), DELETE_TIMEOUT_MS, 'Deleting the video');
      }
      updateVideoPart(org, runId, part.idx, { status: 'deleted' });
    } catch (err) {
      clean = false;
      console.warn(
        `[qa-video] deleting part ${runId}/${part.idx} failed, will retry: ${errorText(err)}`,
      );
    }
  }
  if (clean) await rm(qaVideoRunDir(deps.config, runId), { recursive: true, force: true });
  return clean;
}

/** Remove a video whose run was deleted: its files, then its rows. The sweep retries what fails. */
async function removeRunVideo(org: DbHandle, deps: QaVideoFileDeps, runId: string): Promise<void> {
  if (await deleteStoredFiles(org, deps, runId)) {
    org.db.prepare('DELETE FROM qa_run_videos WHERE run_id = ?').run(runId);
  }
}

/** Finish a recording nobody adds to any more: use what is on disk, store it, or give it up. */
export async function settleRunVideo(
  org: DbHandle,
  deps: QaVideoFileDeps,
  runId: string,
): Promise<void> {
  const { config } = deps;
  const video = readVideoRow(org, runId);
  if (!video) return;
  if (!org.stmts.getQaRun.get(runId)) return removeRunVideo(org, deps, runId);
  const days = config.qaVideoRetentionDays;
  const giveUpMs = days > 0 ? days * DAY_MS : UPLOAD_GIVE_UP_MS;
  for (const part of listVideoParts(org, runId)) {
    if (part.status !== 'recording' && part.status !== 'saving') continue;
    const target = path.join(qaVideoRunDir(config, runId), part.file_name);
    if (part.status === 'recording') {
      const file = (await readWebmDurationMs(target)) ? target : part.raw_file;
      if (!(await finishPartFile(org, config, part, file))) {
        losePart(org, runId, part.idx, 'Agent Hub stopped while it was being recorded.');
      }
    } else if (!existsSync(target)) {
      losePart(org, runId, part.idx, 'The recorded file is gone.');
    } else if (Date.now() - video.created_at > giveUpMs) {
      losePart(org, runId, part.idx, 'The recorded file could not be stored.');
    }
  }
  const saving = listVideoParts(org, runId).filter((p) => p.status === 'saving');
  for (const part of saving) await uploadPart(org, deps, part, []);
  if (video.ended_at === null) updateVideo(org, runId, { ended_at: Date.now() });
  refreshVideoState(org, runId, deps.broadcast);
  const open = listVideoParts(org, runId).some((p) => p.status === 'saving');
  if (!open) await rm(qaVideoRunDir(config, runId), { recursive: true, force: true });
}

async function sweepOrg(
  org: DbHandle,
  deps: QaVideoFileDeps,
  isLive: (runId: string) => boolean,
): Promise<void> {
  const { config, broadcast } = deps;
  const days = config.qaVideoRetentionDays;
  const videos = org.db
    .prepare(
      `SELECT v.*, r.id IS NULL AS orphan FROM qa_run_videos v LEFT JOIN qa_runs r ON r.id = v.run_id
        WHERE r.id IS NULL
           OR (v.expired_at IS NULL AND v.created_at < ?
               AND EXISTS (SELECT 1 FROM qa_run_video_parts p
                            WHERE p.run_id = v.run_id AND p.status = 'stored'))
           OR EXISTS (SELECT 1 FROM qa_run_video_parts p WHERE p.run_id = v.run_id
                       AND (p.status IN ('recording','saving')
                            OR (v.expired_at IS NOT NULL AND p.status = 'stored')))`,
    )
    .all(days > 0 ? Date.now() - days * DAY_MS : 0) as Array<QaRunVideoRow & { orphan: number }>;
  for (const video of videos) {
    const runId = video.run_id;
    if (isLive(runId)) continue;
    try {
      const tooOld =
        days > 0 &&
        video.created_at < Date.now() - days * DAY_MS &&
        listVideoParts(org, runId).some((p) => p.status === 'stored');
      if (video.orphan || video.expired_at !== null || tooOld) {
        if (!video.orphan && video.expired_at === null) {
          updateVideo(org, runId, { expired_at: Date.now() });
          refreshVideoState(org, runId, broadcast);
        }
        if (video.orphan) await removeRunVideo(org, deps, runId);
        else await deleteStoredFiles(org, deps, runId);
        continue;
      }
      // Its agent may be woken again, so another part can follow.
      if (isActiveQaRun(org.stmts.getQaRun.get(runId))) continue;
      await settleRunVideo(org, deps, runId);
    } catch (err) {
      console.error(`[qa-video] sweeping run ${runId} failed:`, err);
    }
  }
}

/** Directories of runs that no database has an unfinished recording for. */
async function sweepTmpDirs(
  orgs: OrgDatabase[],
  deps: QaVideoFileDeps,
  isLive: (runId: string) => boolean,
): Promise<void> {
  // One that cannot be read may be the one that needs the files.
  if (orgs.some((o) => o.error)) return;
  const root = qaVideoTmpRoot(deps.config);
  for (const runId of await readdir(root).catch(() => [] as string[])) {
    if (isLive(runId)) continue;
    const needed = orgs.some(
      ({ handle }) =>
        handle &&
        listVideoParts(handle, runId).some(
          (p) => p.status === 'recording' || p.status === 'saving',
        ),
    );
    if (!needed) await rm(path.join(root, runId), { recursive: true, force: true });
  }
}

let sweeping: Promise<void> | null = null;

/**
 * Delete videos that are too old or whose run is gone, store what is still
 * waiting, and remove files nobody needs. Every step is retried by the next
 * sweep. One sweep at a time. Never rejects.
 */
export function sweepQaRunVideos(
  deps: QaVideoFileDeps,
  isLive: (runId: string) => boolean = () => false,
  listOrgs: () => OrgDatabase[] = openOrgDatabases,
): Promise<void> {
  sweeping ??= (async () => {
    try {
      const orgs = listOrgs();
      for (const { handle } of orgs) if (handle) await sweepOrg(handle, deps, isLive);
      await sweepTmpDirs(orgs, deps, isLive);
    } catch (err) {
      console.error('[qa-video] sweep failed:', err);
    }
  })().finally(() => {
    sweeping = null;
  });
  return sweeping;
}

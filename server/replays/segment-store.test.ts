import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import os from 'os';
import path from 'path';
import { mkdirSync, rmSync, existsSync } from 'fs';
import Database from 'better-sqlite3';
import {
  buildSegmentKey,
  segmentTimeBounds,
  appendSegment,
  listSessionSegments,
  listViewSegments,
  readSegment,
  readSessionEvents,
  deleteSessionSegments,
  buildSessionSegmentManifest,
  SegmentNeedsSnapshotError,
  toRetainedSegmentKey,
  isRetainedSegmentKey,
  isSessionRetained,
  relocateSessionSegmentsForRetention,
  setSessionRetention,
  isRelocationPending,
  type SegmentStoreDeps,
} from './segment-store.js';
import { toSqliteUtc } from './replay-retention.js';
import { S3ArtifactStore } from '../artifacts/artifact-store-s3.js';
import {
  expireRumSession,
  expireOrphanSegment,
  sessionStillExpired,
} from './rum-segment-retention-sweeper.js';
import { storeReplay, readReplayEventsPage, type ReplayEvent } from './replay-store.js';
import { getRumSession } from './rum-session-store.js';
import { LocalArtifactStore, resetArtifactStoreCache } from '../artifacts/artifact-store.js';
import {
  initRumEventsDb,
  closeRumEventsDb,
  rumEventsCheckpointLabel,
  RUM_EVENTS_SCHEMA,
} from './rum-events-db.js';
import {
  __setWalPressureForTests,
  clearCheckpointRegistry,
  WalPressureError,
} from '../db-checkpoint.js';
import type { AppConfig, RumSegmentRow, Stmts } from '../types.js';

const SNAPSHOT: ReplayEvent = { type: 2, timestamp: 1000, data: { node: {} } };

function seg(...events: ReplayEvent[]): ReplayEvent[] {
  return events;
}

describe('buildSegmentKey', () => {
  it('lays segments out under rum/<project>/<yyyy>/<mm>/<dd>/<session>/<view>/<index>.json.gz', () => {
    // 2026-07-07T12:00:00Z
    const startTs = Date.UTC(2026, 6, 7, 12, 0, 0);
    const key = buildSegmentKey({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      viewId: 'view-1',
      indexInView: 3,
      startTs,
    });
    expect(key).toBe('rum/proj-1/2026/07/07/sess-1/view-1/3.json.gz');
  });

  it('partitions anonymous captures under _anon', () => {
    const key = buildSegmentKey({
      projectId: null,
      sessionId: 's',
      viewId: 'v',
      indexInView: 0,
      startTs: Date.UTC(2026, 0, 1),
    });
    expect(key).toBe('rum/_anon/2026/01/01/s/v/0.json.gz');
  });

  it('sanitizes path-traversal attempts in client-minted ids', () => {
    const key = buildSegmentKey({
      projectId: '../../etc',
      sessionId: 'a/b',
      viewId: 'c\\d',
      indexInView: 0,
      startTs: 0,
    });
    expect(key).not.toContain('..');
    expect(key).toBe('rum/____etc/1970/01/01/a_b/c_d/0.json.gz');
  });
});

describe('segmentTimeBounds', () => {
  it('returns min/max event timestamps', () => {
    expect(segmentTimeBounds(seg({ type: 3, timestamp: 500 }, SNAPSHOT))).toEqual({
      start: 500,
      end: 1000,
    });
  });

  it('returns 0/0 for an empty or timestamp-less segment', () => {
    expect(segmentTimeBounds([])).toEqual({ start: 0, end: 0 });
    expect(segmentTimeBounds([{ type: 3, timestamp: NaN as unknown as number }])).toEqual({
      start: 0,
      end: 0,
    });
  });
});

describe('segment-store (append-only backend)', () => {
  let dataDir: string;
  let deps: SegmentStoreDeps;

  function makeStmts(): Stmts {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE rum_segments (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        view_id TEXT NOT NULL,
        project_id TEXT,
        index_in_view INTEGER NOT NULL,
        has_full_snapshot INTEGER NOT NULL DEFAULT 0,
        start_ts INTEGER NOT NULL DEFAULT 0,
        end_ts INTEGER NOT NULL DEFAULT 0,
        event_count INTEGER NOT NULL DEFAULT 0,
        byte_size INTEGER NOT NULL DEFAULT 0,
        storage_kind TEXT NOT NULL,
        storage_key TEXT NOT NULL,
        storage_bucket TEXT,
        storage_region TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE UNIQUE INDEX idx_rum_segments_slot
        ON rum_segments(session_id, view_id, index_in_view);
      CREATE INDEX idx_rum_segments_session
        ON rum_segments(session_id, start_ts, index_in_view);

      CREATE TABLE session_replays (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        duration_ms INTEGER NOT NULL DEFAULT 0,
        event_count INTEGER NOT NULL DEFAULT 0,
        size INTEGER NOT NULL DEFAULT 0,
        uncompressed_size INTEGER NOT NULL DEFAULT 0,
        storage_kind TEXT NOT NULL,
        storage_key TEXT NOT NULL,
        storage_bucket TEXT,
        storage_region TEXT,
        storage_layout TEXT NOT NULL DEFAULT 'monolithic',
        support_ticket_id TEXT,
        card_id TEXT,
        meta TEXT
      );

      CREATE TABLE rum_sessions (
        session_id TEXT PRIMARY KEY,
        project_id TEXT,
        started_at INTEGER,
        ended_at INTEGER,
        time_spent INTEGER NOT NULL DEFAULT 0,
        view_count INTEGER NOT NULL DEFAULT 0,
        action_count INTEGER NOT NULL DEFAULT 0,
        error_count INTEGER NOT NULL DEFAULT 0,
        frustration_count INTEGER NOT NULL DEFAULT 0,
        usr_id TEXT,
        usr_email TEXT,
        usr_name TEXT,
        usr_attributes TEXT,
        device_type TEXT,
        browser TEXT,
        os TEXT,
        geo_country TEXT,
        first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX idx_rum_sessions_project
        ON rum_sessions(project_id, started_at DESC);
      CREATE INDEX idx_rum_sessions_usr_email
        ON rum_sessions(project_id, usr_email);
    `);
    return {
      insertRumSegment: db.prepare(
        `INSERT INTO rum_segments
           (id, session_id, view_id, project_id, index_in_view, has_full_snapshot,
            start_ts, end_ts, event_count, byte_size,
            storage_kind, storage_key, storage_bucket, storage_region)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      getRumSegment: db.prepare('SELECT * FROM rum_segments WHERE id = ?'),
      listRumSegmentsBySession: db.prepare(
        `SELECT * FROM rum_segments
          WHERE session_id = ?
          ORDER BY start_ts ASC, index_in_view ASC, id ASC`,
      ),
      listRumSegmentsByView: db.prepare(
        `SELECT * FROM rum_segments
          WHERE session_id = ? AND view_id = ?
          ORDER BY index_in_view ASC`,
      ),
      deleteRumSegment: db.prepare('DELETE FROM rum_segments WHERE id = ?'),
      deleteRumSegmentsBySession: db.prepare('DELETE FROM rum_segments WHERE session_id = ?'),
      // Reused by the back-compat monolithic test.
      insertSessionReplay: db.prepare(
        `INSERT INTO session_replays
           (id, project_id, duration_ms, event_count, size, uncompressed_size,
            storage_kind, storage_key, storage_bucket, storage_region,
            support_ticket_id, card_id, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      getSessionReplay: db.prepare('SELECT * FROM session_replays WHERE id = ?'),
      // rum_sessions — session-grain rollup row (rum-session-store.ts).
      insertRumSession: db.prepare(
        `INSERT INTO rum_sessions
           (session_id, project_id, started_at, ended_at, time_spent,
            view_count, action_count, error_count, frustration_count,
            usr_id, usr_email, usr_name, usr_attributes,
            device_type, browser, os, geo_country)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      getRumSession: db.prepare('SELECT * FROM rum_sessions WHERE session_id = ?'),
      updateRumSessionRollup: db.prepare(
        `UPDATE rum_sessions
            SET project_id = ?, started_at = ?, ended_at = ?, time_spent = ?,
                view_count = ?, action_count = ?, error_count = ?, frustration_count = ?,
                usr_id = ?, usr_email = ?, usr_name = ?, usr_attributes = ?,
                device_type = ?, browser = ?, os = ?, geo_country = ?,
                updated_at = datetime('now')
          WHERE session_id = ?`,
      ),
      listRumSessionsByProject: db.prepare(
        `SELECT * FROM rum_sessions
          WHERE project_id = ?
          ORDER BY started_at DESC, session_id DESC
          LIMIT ?`,
      ),
      deleteRumSession: db.prepare('DELETE FROM rum_sessions WHERE session_id = ?'),
    } as unknown as Stmts;
  }

  beforeEach(() => {
    dataDir = path.join(
      os.tmpdir(),
      `agent-hub-segment-store-${process.pid}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(dataDir, { recursive: true });
    resetArtifactStoreCache();
    vi.restoreAllMocks();
    deps = { stmts: makeStmts(), config: { dataDir } as unknown as AppConfig };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    try {
      if (existsSync(dataDir)) rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* noop */
    }
  });

  it('rejects ingest with WalPressureError while rum.db WAL is under pressure', async () => {
    // Register the real rum.db so appendSegment's gate can resolve its pressure.
    initRumEventsDb(dataDir);
    const label = rumEventsCheckpointLabel(dataDir);
    try {
      __setWalPressureForTests(label, true);
      await expect(
        appendSegment(deps, {
          sessionId: 's',
          viewId: 'v',
          indexInView: 0,
          projectId: 'p',
          events: seg(SNAPSHOT, { type: 3, timestamp: 1001 }),
        }),
      ).rejects.toBeInstanceOf(WalPressureError);

      // Released → ingest resumes.
      __setWalPressureForTests(label, false);
      const row = await appendSegment(deps, {
        sessionId: 's',
        viewId: 'v',
        indexInView: 0,
        projectId: 'p',
        events: seg(SNAPSHOT, { type: 3, timestamp: 1001 }),
      });
      expect(row.index_in_view).toBe(0);
    } finally {
      __setWalPressureForTests(label, false);
      closeRumEventsDb();
      clearCheckpointRegistry();
    }
  });

  it('appends N segments with exactly N PUTs and never re-gzips prior data', async () => {
    const putSpy = vi.spyOn(LocalArtifactStore.prototype, 'put');

    // A view: index 0 opens with a full snapshot, then 4 incremental segments.
    const N = 5;
    for (let i = 0; i < N; i++) {
      const events =
        i === 0
          ? seg(SNAPSHOT, { type: 3, timestamp: 1001 })
          : seg({ type: 3, timestamp: 1000 + i * 100 });
      const row = await appendSegment(deps, {
        sessionId: 'sess',
        viewId: 'view',
        indexInView: i,
        projectId: 'proj',
        events,
      });
      expect(row.index_in_view).toBe(i);
    }

    // O(1) append: one PUT per segment, no re-write of earlier segments.
    expect(putSpy).toHaveBeenCalledTimes(N);

    // Each stored object holds ONLY its own segment's events — proof that a
    // later append never re-gzipped the concatenation of prior segments.
    const segments = listSessionSegments(deps.stmts, 'sess');
    expect(segments).toHaveLength(N);
    for (let i = 0; i < N; i++) {
      const blob = await readSegment(deps, segments[i]!);
      const expected = i === 0 ? 2 : 1;
      expect(blob.events).toHaveLength(expected);
    }

    // Only index 0 carries the full snapshot.
    expect(segments[0]!.has_full_snapshot).toBe(1);
    expect(segments.slice(1).every((s) => s.has_full_snapshot === 0)).toBe(true);
  });

  it('orders the session manifest chronologically across views, sequentially within a view', async () => {
    // view-A (starts t=1000): two segments. view-B (starts t=5000): two segments.
    // Append them interleaved / out of order to prove ordering is by (start_ts,
    // index_in_view), not insertion order.
    await appendSegment(deps, {
      sessionId: 's',
      viewId: 'view-B',
      indexInView: 1,
      events: seg({ type: 3, timestamp: 5100 }),
    });
    await appendSegment(deps, {
      sessionId: 's',
      viewId: 'view-A',
      indexInView: 0,
      events: seg({ ...SNAPSHOT, timestamp: 1000 }),
    });
    await appendSegment(deps, {
      sessionId: 's',
      viewId: 'view-B',
      indexInView: 0,
      events: seg({ ...SNAPSHOT, timestamp: 5000 }),
    });
    await appendSegment(deps, {
      sessionId: 's',
      viewId: 'view-A',
      indexInView: 1,
      events: seg({ type: 3, timestamp: 1100 }),
    });

    const manifest = listSessionSegments(deps.stmts, 's');
    expect(manifest.map((m) => [m.view_id, m.index_in_view])).toEqual([
      ['view-A', 0],
      ['view-A', 1],
      ['view-B', 0],
      ['view-B', 1],
    ]);

    // Per-view manifest is by index within the view.
    const viewB = listViewSegments(deps.stmts, 's', 'view-B');
    expect(viewB.map((m) => m.index_in_view)).toEqual([0, 1]);

    // Flattened playback stream is the concatenation in manifest order.
    const { events, segmentCount } = await readSessionEvents(deps, 's');
    expect(segmentCount).toBe(4);
    expect(events.map((e) => e.timestamp)).toEqual([1000, 1100, 5000, 5100]);
  });

  it('defensively stable-sorts the merged timeline when view spans overlap', async () => {
    // view-A opens first (start 1000) but has a long trailing event (t=6000)
    // that overruns view-B's start (5000). Manifest order is by start_ts —
    // [view-A seg0, view-B seg0] — so a naive concat would yield a
    // non-monotonic 1000,6000,5000 stream. readSessionEvents must repair it.
    await appendSegment(deps, {
      sessionId: 'ov',
      viewId: 'view-A',
      indexInView: 0,
      events: seg({ ...SNAPSHOT, timestamp: 1000 }, { type: 3, timestamp: 6000 }),
    });
    await appendSegment(deps, {
      sessionId: 'ov',
      viewId: 'view-B',
      indexInView: 0,
      events: seg({ ...SNAPSHOT, timestamp: 5000 }),
    });

    const { events } = await readSessionEvents(deps, 'ov');
    // Non-decreasing after the defensive sort.
    expect(events.map((e) => e.timestamp)).toEqual([1000, 5000, 6000]);
  });

  it('rejects a view-opening segment (index 0) without a full snapshot', async () => {
    await expect(
      appendSegment(deps, {
        sessionId: 's',
        viewId: 'v',
        indexInView: 0,
        events: seg({ type: 3, timestamp: 10 }),
      }),
    ).rejects.toBeInstanceOf(SegmentNeedsSnapshotError);
    // Nothing persisted.
    expect(listSessionSegments(deps.stmts, 's')).toHaveLength(0);
  });

  it('refuses to clobber an already-written index slot (UNIQUE guard, no PUT)', async () => {
    await appendSegment(deps, {
      sessionId: 's',
      viewId: 'v',
      indexInView: 0,
      events: seg(SNAPSHOT),
    });
    const putSpy = vi.spyOn(LocalArtifactStore.prototype, 'put');
    // Same (session, view, index) → UNIQUE violation before any object write.
    await expect(
      appendSegment(deps, {
        sessionId: 's',
        viewId: 'v',
        indexInView: 0,
        events: seg({ ...SNAPSHOT, timestamp: 9999 }),
      }),
    ).rejects.toThrow();
    expect(putSpy).not.toHaveBeenCalled();
    expect(listSessionSegments(deps.stmts, 's')).toHaveLength(1);
  });

  it('rolls the manifest row back when the object PUT fails', async () => {
    vi.spyOn(LocalArtifactStore.prototype, 'put').mockRejectedValueOnce(new Error('put boom'));
    await expect(
      appendSegment(deps, {
        sessionId: 's',
        viewId: 'v',
        indexInView: 0,
        events: seg(SNAPSHOT),
      }),
    ).rejects.toThrow('put boom');
    // No manifest row left pointing at an object that was never written.
    expect(listSessionSegments(deps.stmts, 's')).toHaveLength(0);
  });

  it('deletes every object + manifest row for a session', async () => {
    await appendSegment(deps, {
      sessionId: 's',
      viewId: 'v',
      indexInView: 0,
      events: seg(SNAPSHOT),
    });
    const seg0 = listSessionSegments(deps.stmts, 's')[0]!;
    const blobPath = path.join(dataDir, 'artifacts', seg0.storage_key);
    expect(existsSync(blobPath)).toBe(true);

    await deleteSessionSegments(deps, 's');
    expect(existsSync(blobPath)).toBe(false);
    expect(listSessionSegments(deps.stmts, 's')).toHaveLength(0);
  });

  it('builds a session playback manifest ordered across views with per-view boundaries', async () => {
    // view-A (t=1000..1100): index 0 snapshot + index 1 incremental.
    // view-B (t=5000): index 0 snapshot only. Appended out of order to prove the
    // manifest is playback-ordered (by start_ts, then index_in_view), not
    // insertion-ordered.
    await appendSegment(deps, {
      sessionId: 's',
      viewId: 'view-B',
      indexInView: 0,
      projectId: 'proj',
      events: seg({ ...SNAPSHOT, timestamp: 5000 }, { type: 3, timestamp: 5200 }),
    });
    await appendSegment(deps, {
      sessionId: 's',
      viewId: 'view-A',
      indexInView: 1,
      projectId: 'proj',
      events: seg({ type: 3, timestamp: 1100 }),
    });
    await appendSegment(deps, {
      sessionId: 's',
      viewId: 'view-A',
      indexInView: 0,
      projectId: 'proj',
      events: seg({ ...SNAPSHOT, timestamp: 1000 }),
    });

    const manifest = buildSessionSegmentManifest('s', listSessionSegments(deps.stmts, 's'));
    expect(manifest.sessionId).toBe('s');
    expect(manifest.storageLayout).toBe('segmented');
    expect(manifest.projectId).toBe('proj');
    expect(manifest.segmentCount).toBe(3);
    // Span from earliest start (1000) to latest end (5200).
    expect(manifest.durationMs).toBe(4200);

    // Playback order: view-A[0], view-A[1], view-B[0].
    expect(manifest.segments.map((s) => [s.viewId, s.indexInView])).toEqual([
      ['view-A', 0],
      ['view-A', 1],
      ['view-B', 0],
    ]);

    // has_full_snapshot boundaries: only each view's opening (index 0) segment.
    expect(manifest.segments.map((s) => s.hasFullSnapshot)).toEqual([true, false, true]);

    // Each entry carries a per-segment events URL keyed by session + segment id.
    for (const s of manifest.segments) {
      expect(s.eventsUrl).toBe(`/api/replays/sessions/s/segments/${s.segmentId}/events`);
    }
  });

  it('returns a zeroed manifest for a session with no segments', () => {
    const manifest = buildSessionSegmentManifest(
      'missing',
      listSessionSegments(deps.stmts, 'missing'),
    );
    expect(manifest.segmentCount).toBe(0);
    expect(manifest.durationMs).toBe(0);
    expect(manifest.projectId).toBeNull();
    expect(manifest.segments).toEqual([]);
  });

  it('reads back a legacy monolithic row unchanged (storage_layout back-compat)', async () => {
    // A monolithic capture written by the existing store still round-trips: the
    // segmented backend is additive and does not disturb the legacy read path.
    const events = seg(SNAPSHOT, { type: 3, timestamp: 1500 });
    const row = await storeReplay(deps, { id: 'legacy', events, projectId: 'proj' });
    // The migration/default stamps 'monolithic'.
    expect(row.storage_layout).toBe('monolithic');

    const page = await readReplayEventsPage(deps, row);
    expect(page.total).toBe(2);
    expect(page.events[0]).toMatchObject({ type: 2, timestamp: 1000 });

    // And it does NOT appear in the segment manifest — different backend.
    expect(listSessionSegments(deps.stmts, 'legacy')).toHaveLength(0);
  });

  it('maintains the session-grain rollup row as segments ingest across views', async () => {
    // View 1: an opening snapshot segment plus one incremental segment, each
    // carrying client-sent action/error/frustration counts in meta.
    await appendSegment(deps, {
      sessionId: 'sess',
      viewId: 'view-1',
      indexInView: 0,
      projectId: 'proj',
      events: seg(SNAPSHOT, { type: 3, timestamp: 1200 }),
      meta: { actionCount: 2, errorCount: 1, frustrationCount: 0 },
    });
    await appendSegment(deps, {
      sessionId: 'sess',
      viewId: 'view-1',
      indexInView: 1,
      projectId: 'proj',
      events: seg({ type: 3, timestamp: 1600 }),
      meta: { actionCount: 1, errorCount: 0, frustrationCount: 2 },
    });
    // View 2: opens with its own snapshot (a second distinct view).
    await appendSegment(deps, {
      sessionId: 'sess',
      viewId: 'view-2',
      indexInView: 0,
      projectId: 'proj',
      events: seg({ type: 2, timestamp: 3000 }, { type: 3, timestamp: 3400 }),
      meta: { actionCount: 3, errorCount: 2, frustrationCount: 1 },
    });

    const row = getRumSession(deps.stmts, 'sess')!;
    expect(row.project_id).toBe('proj');
    expect(row.view_count).toBe(2); // two distinct views (two index-0 segments)
    expect(row.action_count).toBe(6); // 2 + 1 + 3
    expect(row.error_count).toBe(3); // 1 + 0 + 2
    expect(row.frustration_count).toBe(3); // 0 + 2 + 1
    // time_spent spans the first event (1000, the snapshot) to the last (3400).
    expect(row.started_at).toBe(1000);
    expect(row.ended_at).toBe(3400);
    expect(row.time_spent).toBe(2400);
  });

  it('rolls forward-only usr from segment meta onto the session row (last-seen wins)', async () => {
    // First view identifies a user via meta.usr.
    await appendSegment(deps, {
      sessionId: 'sess',
      viewId: 'view-1',
      indexInView: 0,
      projectId: 'proj',
      events: seg(SNAPSHOT, { type: 3, timestamp: 1200 }),
      meta: { usr: { id: 'u1', email: 'ada@x.io', name: 'Ada', plan: 'pro' } },
    });
    let row = getRumSession(deps.stmts, 'sess')!;
    expect(row.usr_id).toBe('u1');
    expect(row.usr_email).toBe('ada@x.io');
    expect(JSON.parse(row.usr_attributes!)).toEqual({ plan: 'pro' });

    // An anonymous later segment (no usr) keeps the identity.
    await appendSegment(deps, {
      sessionId: 'sess',
      viewId: 'view-1',
      indexInView: 1,
      projectId: 'proj',
      events: seg({ type: 3, timestamp: 1600 }),
    });
    row = getRumSession(deps.stmts, 'sess')!;
    expect(row.usr_email).toBe('ada@x.io');

    // A re-identify in a later view wins.
    await appendSegment(deps, {
      sessionId: 'sess',
      viewId: 'view-2',
      indexInView: 0,
      projectId: 'proj',
      events: seg({ type: 2, timestamp: 3000 }, { type: 3, timestamp: 3400 }),
      meta: { usr: { id: 'u2', email: 'grace@x.io' } },
    });
    row = getRumSession(deps.stmts, 'sess')!;
    expect(row.usr_id).toBe('u2');
    expect(row.usr_email).toBe('grace@x.io');
  });

  it('rolls request enrichment (device/browser/os/geo) onto the session row, first-non-null-wins', async () => {
    await appendSegment(deps, {
      sessionId: 'sess',
      viewId: 'view-1',
      indexInView: 0,
      projectId: 'proj',
      events: seg(SNAPSHOT, { type: 3, timestamp: 1200 }),
      enrichment: { deviceType: 'Desktop', browser: 'Chrome', os: 'macOS', geoCountry: 'US' },
    });
    let row = getRumSession(deps.stmts, 'sess')!;
    expect(row.device_type).toBe('Desktop');
    expect(row.browser).toBe('Chrome');
    expect(row.os).toBe('macOS');
    expect(row.geo_country).toBe('US');

    // A later segment with different/absent enrichment never overwrites the first.
    await appendSegment(deps, {
      sessionId: 'sess',
      viewId: 'view-1',
      indexInView: 1,
      projectId: 'proj',
      events: seg({ type: 3, timestamp: 1600 }),
      enrichment: { deviceType: 'Mobile', browser: 'Safari', os: 'iOS', geoCountry: 'DE' },
    });
    row = getRumSession(deps.stmts, 'sess')!;
    expect(row.device_type).toBe('Desktop');
    expect(row.geo_country).toBe('US');
  });

  it('deletes the session-grain rollup row when its segments are deleted', async () => {
    await appendSegment(deps, {
      sessionId: 'sess',
      viewId: 'view-1',
      indexInView: 0,
      projectId: 'proj',
      events: seg(SNAPSHOT, { type: 3, timestamp: 1200 }),
    });
    expect(getRumSession(deps.stmts, 'sess')).not.toBeNull();

    await deleteSessionSegments(deps, 'sess');
    expect(getRumSession(deps.stmts, 'sess')).toBeNull();
  });
});

describe('segment-store Keep (extended retention)', () => {
  let dataDir: string;
  let deps: SegmentStoreDeps;
  let db: Database.Database;

  beforeEach(() => {
    dataDir = path.join(os.tmpdir(), `agent-hub-seg-keep-${process.pid}-${Math.random()}`);
    mkdirSync(dataDir, { recursive: true });
    resetArtifactStoreCache();
    db = new Database(':memory:');
    db.exec(RUM_EVENTS_SCHEMA);
    const stmts = {
      insertRumSegment: db.prepare(
        `INSERT INTO rum_segments
           (id, session_id, view_id, project_id, index_in_view, has_full_snapshot,
            start_ts, end_ts, event_count, byte_size,
            storage_kind, storage_key, storage_bucket, storage_region)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      getRumSegment: db.prepare('SELECT * FROM rum_segments WHERE id = ?'),
      listRumSegmentsBySession: db.prepare(
        `SELECT * FROM rum_segments WHERE session_id = ?
          ORDER BY start_ts ASC, index_in_view ASC, id ASC`,
      ),
      deleteRumSegment: db.prepare('DELETE FROM rum_segments WHERE id = ?'),
      insertRumSession: db.prepare(
        `INSERT INTO rum_sessions
           (session_id, project_id, started_at, ended_at, time_spent,
            view_count, action_count, error_count, frustration_count,
            usr_id, usr_email, usr_name, usr_attributes,
            device_type, browser, os, geo_country)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      getRumSession: db.prepare('SELECT * FROM rum_sessions WHERE session_id = ?'),
      updateRumSessionRollup: db.prepare(
        `UPDATE rum_sessions
            SET project_id = ?, started_at = ?, ended_at = ?, time_spent = ?,
                view_count = ?, action_count = ?, error_count = ?, frustration_count = ?,
                usr_id = ?, usr_email = ?, usr_name = ?, usr_attributes = ?,
                device_type = ?, browser = ?, os = ?, geo_country = ?,
                updated_at = datetime('now')
          WHERE session_id = ?`,
      ),
      flagRumSessionRetention: db.prepare(
        `UPDATE rum_sessions SET retained_until = ?, retention_flagged_at = ? WHERE session_id = ?`,
      ),
      updateRumSegmentStorageKey: db.prepare(
        `UPDATE rum_segments SET storage_key = ? WHERE id = ?`,
      ),
      clearRumSessionRetention: db.prepare(
        `UPDATE rum_sessions SET retained_until = NULL, retention_flagged_at = NULL
          WHERE session_id = ?`,
      ),
      deleteExpiredRumSession: db.prepare(
        `DELETE FROM rum_sessions
          WHERE session_id = ? AND updated_at < ?
            AND (retained_until IS NULL OR retained_until <= ?)`,
      ),
    } as unknown as Stmts;
    deps = { stmts, config: { dataDir } as unknown as AppConfig };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function keep(sessionId: string, untilMs: number) {
    deps.stmts.flagRumSessionRetention.run(
      toSqliteUtc(untilMs),
      toSqliteUtc(Date.now()),
      sessionId,
    );
  }

  function seedS3Segment(id: string, sessionId: string, key: string, index = 0) {
    deps.stmts.insertRumSegment.run(
      id,
      sessionId,
      'v0',
      'proj',
      index,
      1,
      1000,
      1500,
      1,
      10,
      's3',
      key,
      'bucket',
      'us-east-1',
    );
  }

  it('maps rum/ keys to the kept prefix and leaves kept keys alone', () => {
    expect(toRetainedSegmentKey('rum/p/2026/01/01/s/v/0.json.gz')).toBe(
      'rum-retained/p/2026/01/01/s/v/0.json.gz',
    );
    expect(toRetainedSegmentKey('rum-retained/p/x.json.gz')).toBe('rum-retained/p/x.json.gz');
    expect(isRetainedSegmentKey('rum-retained/p/x.json.gz')).toBe(true);
    expect(isRetainedSegmentKey('rum/p/x.json.gz')).toBe(false);
  });

  it('isSessionRetained is true only while retained_until is in the future', () => {
    const now = Date.UTC(2026, 9, 2, 12);
    expect(isSessionRetained({ retained_until: toSqliteUtc(now + 1000) }, now)).toBe(true);
    expect(isSessionRetained({ retained_until: toSqliteUtc(now - 1000) }, now)).toBe(false);
    expect(isSessionRetained({ retained_until: null }, now)).toBe(false);
    expect(isSessionRetained(null, now)).toBe(false);
  });

  it('writes segments of a kept session under the kept prefix', async () => {
    const first = await appendSegment(deps, {
      sessionId: 's',
      viewId: 'v',
      indexInView: 0,
      projectId: 'proj',
      events: [SNAPSHOT],
    });
    expect(first.storage_key.startsWith('rum/')).toBe(true);

    keep('s', Date.now() + 60_000);
    const second = await appendSegment(deps, {
      sessionId: 's',
      viewId: 'v',
      indexInView: 1,
      projectId: 'proj',
      events: [{ type: 3, timestamp: 2000 }],
    });
    expect(second.storage_key.startsWith('rum-retained/proj/')).toBe(true);
    expect((await readSegment(deps, second)).events).toHaveLength(1);
  });

  it('moves S3 segments to the kept prefix and repoints the rows', async () => {
    seedS3Segment('a', 's', 'rum/proj/2026/01/01/s/v0/0.json.gz');
    seedS3Segment('b', 's', 'rum-retained/proj/2026/01/01/s/v0/1.json.gz', 1);
    const get = vi
      .spyOn(S3ArtifactStore.prototype, 'getBuffer')
      .mockResolvedValue(Buffer.from('bytes'));
    const put = vi.spyOn(S3ArtifactStore.prototype, 'put').mockResolvedValue(undefined);
    const del = vi.spyOn(S3ArtifactStore.prototype, 'delete').mockResolvedValue(undefined);

    const result = await relocateSessionSegmentsForRetention(deps, 's');

    expect(result).toEqual({ moved: 1, failed: 0 });
    expect(get).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledWith(
      'rum-retained/proj/2026/01/01/s/v0/0.json.gz',
      expect.any(Buffer),
      'application/gzip',
    );
    expect(del).toHaveBeenCalledWith('rum/proj/2026/01/01/s/v0/0.json.gz');
    expect((deps.stmts.getRumSegment.get('a') as RumSegmentRow).storage_key).toBe(
      'rum-retained/proj/2026/01/01/s/v0/0.json.gz',
    );
  });

  it('removes the kept copy when repointing the row fails, so nothing is left unreferenced', async () => {
    seedS3Segment('a', 's', 'rum/proj/2026/01/01/s/v0/0.json.gz');
    vi.spyOn(S3ArtifactStore.prototype, 'getBuffer').mockResolvedValue(Buffer.from('bytes'));
    const put = vi.spyOn(S3ArtifactStore.prototype, 'put').mockResolvedValue(undefined);
    const del = vi.spyOn(S3ArtifactStore.prototype, 'delete').mockResolvedValue(undefined);
    deps.stmts.updateRumSegmentStorageKey = {
      run: () => {
        throw new Error('SQLITE_FULL');
      },
    } as unknown as Stmts['updateRumSegmentStorageKey'];

    const result = await relocateSessionSegmentsForRetention(deps, 's', () => {});

    expect(result).toEqual({ moved: 0, failed: 1 });
    expect(put).toHaveBeenCalledWith(
      'rum-retained/proj/2026/01/01/s/v0/0.json.gz',
      expect.any(Buffer),
      'application/gzip',
    );
    // Only the orphaned kept copy is deleted; the original stays as the live object.
    expect(del).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledWith('rum-retained/proj/2026/01/01/s/v0/0.json.gz');
    expect((deps.stmts.getRumSegment.get('a') as RumSegmentRow).storage_key).toBe(
      'rum/proj/2026/01/01/s/v0/0.json.gz',
    );
  });

  it('leaves a segment at its old key when the copy fails, so a retry can move it', async () => {
    seedS3Segment('a', 's', 'rum/proj/2026/01/01/s/v0/0.json.gz');
    vi.spyOn(S3ArtifactStore.prototype, 'getBuffer').mockResolvedValue(Buffer.from('bytes'));
    vi.spyOn(S3ArtifactStore.prototype, 'put').mockRejectedValue(new Error('AccessDenied'));
    const del = vi.spyOn(S3ArtifactStore.prototype, 'delete').mockResolvedValue(undefined);

    const result = await relocateSessionSegmentsForRetention(deps, 's', () => {});

    expect(result).toEqual({ moved: 0, failed: 1 });
    expect(del).not.toHaveBeenCalled();
    expect((deps.stmts.getRumSegment.get('a') as RumSegmentRow).storage_key).toBe(
      'rum/proj/2026/01/01/s/v0/0.json.gz',
    );
  });

  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => (resolve = r));
    return { promise, resolve };
  }

  const KEEP = {
    retainedUntil: toSqliteUtc(Date.now() + 86_400_000),
    flaggedAt: toSqliteUtc(Date.now()),
  };

  it('a Keep that arrives while the sweeper is deleting bytes does not succeed over them', async () => {
    const row = await appendSegment(deps, {
      sessionId: 'sweep',
      viewId: 'v',
      indexInView: 0,
      projectId: 'proj',
      events: [SNAPSHOT],
    });
    db.prepare(`UPDATE rum_sessions SET updated_at = '2000-01-01 00:00:00'`).run();
    const gate = deferred();
    const realDelete = LocalArtifactStore.prototype.delete;
    const del = vi.spyOn(LocalArtifactStore.prototype, 'delete').mockImplementation(async function (
      this: LocalArtifactStore,
      key: string,
    ) {
      await gate.promise;
      return realDelete.call(this, key);
    });

    const expiring = expireRumSession(deps, 'sweep', '2001-01-01 00:00:00');
    await vi.waitFor(() => expect(del).toHaveBeenCalled());
    const keeping = setSessionRetention(deps, 'sweep', KEEP);
    gate.resolve();

    expect(await expiring).toEqual({ segmentsDeleted: 1, sessionDeleted: true });
    expect(await keeping).toEqual({ found: false, moved: 0, failed: 0 });
    expect(deps.stmts.getRumSession.get('sweep')).toBeUndefined();
    expect(deps.stmts.getRumSegment.get(row.id)).toBeUndefined();
  });

  it('a segment still uploading when Keep runs ends up under the kept prefix', async () => {
    deps.config = {
      dataDir,
      artifactsBucket: 'bucket',
      artifactsBucketRegion: 'us-east-1',
    } as unknown as AppConfig;
    deps.stmts.insertRumSession.run(
      'live',
      'proj',
      null,
      null,
      0,
      0,
      0,
      0,
      0,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    );
    // In-memory bucket: an object only exists once its upload finishes.
    const objects = new Map<string, Buffer>();
    const gate = deferred();
    let first = true;
    const put = vi
      .spyOn(S3ArtifactStore.prototype, 'put')
      .mockImplementation(async (key: string, body: Buffer) => {
        if (first) {
          first = false;
          await gate.promise;
        }
        objects.set(key, body);
      });
    vi.spyOn(S3ArtifactStore.prototype, 'getBuffer').mockImplementation(async (key: string) => {
      const body = objects.get(key);
      if (!body) throw new Error(`NoSuchKey: ${key}`);
      return body;
    });
    vi.spyOn(S3ArtifactStore.prototype, 'delete').mockImplementation(async (key: string) => {
      objects.delete(key);
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const appending = appendSegment(deps, {
      sessionId: 'live',
      viewId: 'v',
      indexInView: 0,
      projectId: 'proj',
      events: [SNAPSHOT],
    });
    await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    const keeping = setSessionRetention(deps, 'live', KEEP);
    gate.resolve();

    const appended = await appending;
    expect(await keeping).toEqual({ found: true, moved: 1, failed: 0 });
    const final = deps.stmts.getRumSegment.get(appended.id) as RumSegmentRow;
    expect(final.storage_key.startsWith('rum-retained/proj/')).toBe(true);
    expect([...objects.keys()]).toEqual([final.storage_key]);
  });

  it('a sweep queued behind an in-flight append re-checks expiry and deletes nothing', async () => {
    const old = await appendSegment(deps, {
      sessionId: 'revived',
      viewId: 'v',
      indexInView: 0,
      projectId: 'proj',
      events: [SNAPSHOT],
    });
    db.prepare(`UPDATE rum_sessions SET updated_at = '2000-01-01 00:00:00'`).run();
    const gate = deferred();
    const realPut = LocalArtifactStore.prototype.put;
    const put = vi.spyOn(LocalArtifactStore.prototype, 'put').mockImplementation(async function (
      this: LocalArtifactStore,
      key: string,
      body: Buffer,
      type: string,
    ) {
      await gate.promise;
      return realPut.call(this, key, body, type);
    });
    const del = vi.spyOn(LocalArtifactStore.prototype, 'delete');

    const appending = appendSegment(deps, {
      sessionId: 'revived',
      viewId: 'v',
      indexInView: 1,
      projectId: 'proj',
      events: [{ type: 3, timestamp: 2000 }],
    });
    await vi.waitFor(() => expect(put).toHaveBeenCalled());
    // The sweep picked this session while it looked expired, before the append landed.
    const expiring = expireRumSession(deps, 'revived', '2001-01-01 00:00:00');
    gate.resolve();

    const fresh = await appending;
    expect(await expiring).toEqual({ segmentsDeleted: 0, sessionDeleted: false });
    expect(del).not.toHaveBeenCalled();
    expect(deps.stmts.getRumSegment.get(old.id)).toBeTruthy();
    expect(deps.stmts.getRumSegment.get(fresh.id)).toBeTruthy();
    expect(deps.stmts.getRumSession.get('revived')).toBeTruthy();
  });

  it('sessionStillExpired requires the row, the cutoff, and no live Keep', () => {
    const now = Date.UTC(2026, 9, 2);
    const cutoff = '2026-09-01 00:00:00';
    const old = { updated_at: '2026-08-01 00:00:00', retained_until: null };
    expect(sessionStillExpired(old, cutoff, now)).toBe(true);
    expect(sessionStillExpired(undefined, cutoff, now)).toBe(false);
    expect(sessionStillExpired({ ...old, updated_at: '2026-09-15 00:00:00' }, cutoff, now)).toBe(
      false,
    );
    expect(
      sessionStillExpired({ ...old, retained_until: toSqliteUtc(now + 1000) }, cutoff, now),
    ).toBe(false);
  });

  it('leaves an orphan segment alone once its session row exists again', async () => {
    seedS3Segment('orph', 'back', 'rum/proj/2026/01/01/back/v0/0.json.gz');
    deps.stmts.insertRumSession.run(
      'back',
      'proj',
      null,
      null,
      0,
      0,
      0,
      0,
      0,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    );
    const del = vi.spyOn(S3ArtifactStore.prototype, 'delete').mockResolvedValue(undefined);
    const orphan = deps.stmts.getRumSegment.get('orph') as RumSegmentRow;

    expect(await expireOrphanSegment(deps, orphan, false)).toBe(false);
    expect(del).not.toHaveBeenCalled();
    expect(deps.stmts.getRumSegment.get('orph')).toBeTruthy();
  });

  it('flags relocation as pending while a kept session has S3 segments under rum/', () => {
    const now = Date.UTC(2026, 9, 2);
    const kept = { retained_until: toSqliteUtc(now + 1000) };
    const onRum = { storage_kind: 's3', storage_key: 'rum/p/x.json.gz' };
    const moved = { storage_kind: 's3', storage_key: 'rum-retained/p/x.json.gz' };
    const local = { storage_kind: 'local', storage_key: 'rum/p/y.json.gz' };
    expect(isRelocationPending(kept, [moved, onRum], now)).toBe(true);
    expect(isRelocationPending(kept, [moved, local], now)).toBe(false);
    expect(isRelocationPending({ retained_until: null }, [onRum], now)).toBe(false);
  });

  it('manifest reports the Keep state', () => {
    // Kept until a date, so the clock has to be before it.
    vi.useFakeTimers({ now: Date.UTC(2026, 9, 2), toFake: ['Date'] });
    onTestFinished(() => void vi.useRealTimers());
    const manifest = buildSessionSegmentManifest('s', [], {
      // Read against the real clock, so it must never pass.
      retained_until: '9999-01-01 00:00:00',
      retention_flagged_at: '2026-10-01 00:00:00',
    });
    expect(manifest.retainedUntil).toBe('9999-01-01 00:00:00');
    expect(manifest.retentionFlaggedAt).toBe('2026-10-01 00:00:00');
    expect(manifest.relocationPending).toBe(false);
    expect(buildSessionSegmentManifest('s', []).retainedUntil).toBeNull();
  });
});

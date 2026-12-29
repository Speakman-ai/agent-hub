/**
 * Periodic TTL garbage collection for the
 * SEGMENTED replay index rows (`rum_sessions` + `rum_segments`).
 *
 * The monolithic sweeper (`replay-retention-sweeper.ts`) reaps the
 * `session_replays` index. Segmented captures live in a different table set:
 * one `rum_segments` row per S3 object plus one `rum_sessions` rollup row per
 * client-minted session. Until now those rows were only ever deleted by an
 * explicit `deleteSessionSegments` on session delete — there was NO age-based
 * sweep. Once the S3-native lifecycle rule (T61) expires the `rum/` bytes, the
 * index rows point at objects that no longer exist and grow without bound. This
 * sweeper reconciles the index against that byte expiry.
 *
 * Byte ownership mirrors the monolithic sweeper and the locked retention
 * decision (S3-native lifecycle owns bytes; the app sweeper owns the index +
 * orphan reconciliation):
 *   - **S3 segment, lifecycle CONFIRMED provisioned** → drop ONLY the index rows;
 *     the object is left for the bucket lifecycle rule to expire. The sweeper
 *     issues no S3 delete, so it can't be the bottleneck at scale.
 *   - **S3 segment, provisioning UNCONFIRMED** → delete the object itself before
 *     the rows. Provisioning is best-effort (a missing IAM permission only logs),
 *     so in that failure mode lifecycle would NEVER expire the object; dropping
 *     the only pointer would strand an un-indexed, never-expiring orphan.
 *   - **Local segment** → delete the on-disk blob to reclaim disk (there is no
 *     lifecycle mechanism for on-disk files).
 *
 * Age basis: a session's `rum_sessions.updated_at` bumps on every segment
 * rollup, so it is the wall-clock of the session's NEWEST segment. Reaping a
 * session only once that instant is older than the retention cutoff guarantees
 * ALL its segment objects are already past their own expiry — we can never drop
 * an index row whose bytes still live. Byte-before-row ordering (and an
 * idempotent store.delete that tolerates an already-gone object) means a failed
 * delete leaves the rows for the next sweep instead of stranding bytes.
 *
 * Policy mirrors the monolithic sweeper: runs when the global window is on
 * (`replayRetentionDays > 0`) OR any project sets a per-tenant BASE override
 * (`getRetentionOverrides`). Each overriding tenant gets its own bounded pass at
 * its own tighter cutoff + `project_id` filter (batch-stall avoidance), then a
 * default pass at the global window. Bounded per sweep (`maxPerSweep`) so a large
 * backlog drains over several ticks, oldest-first so the longest-lived rows go first.
 */

import { getArtifactStoreForLocation } from '../artifacts/artifact-store.js';
import { listSessionSegments, isRetainedSegmentKey, isSessionRetained } from './segment-store.js';
import { toSqliteUtc } from './replay-retention.js';
import { withSessionLock } from './session-lock.js';
import { hubJobInterval } from '../hub-jobs.js';
import { RETENTION_SWEEP_INTERVAL_MS, DEFAULT_MAX_PER_SWEEP } from './replay-retention-sweeper.js';
import type { ProjectRetentionOverride } from './replay-config.js';
import type { AppConfig, RumSegmentRow, RumSessionRow, Stmts } from '../types.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface RumSegmentRetentionDeps {
  stmts: Stmts;
  config: AppConfig;
  /** Injectable clock for deterministic tests. Defaults to Date.now. */
  now?: () => number;
  /** Optional structured logger. Defaults to console.error. */
  log?: (msg: string) => void;
  /**
   * Whether the S3-native RUM lifecycle policy is CONFIRMED provisioned. Only
   * when this returns true does the sweeper trust the bucket lifecycle to expire
   * S3 segment objects and drop just the index rows; otherwise it deletes the
   * object itself so a provisioning gap can't orphan un-indexed bytes. Read fresh
   * each sweep. Defaults to "not provisioned" (the safe fallback).
   */
  isLifecycleProvisioned?: () => boolean;
  /**
   * Whether the PER-PROJECT `rum/<project>/` S3 lifecycle rule for a specific
   * tenant is CONFIRMED provisioned. A per-tenant pass may only delegate S3
   * segment byte expiry to lifecycle once THIS tenant's own (tighter) prefix rule
   * is confirmed installed; the global `rum/` rule expires at the looser global
   * window, so trusting it for a tighter-window tenant would keep bytes past the
   * tenant's contract (or forever, when the global window is off). Until
   * confirmed, the per-tenant pass deletes the segment objects itself (no orphans,
   * honors the tighter window). Read fresh each sweep. Defaults to "not
   * provisioned" (safe fallback).
   */
  isProjectLifecycleProvisioned?: (projectId: string) => boolean;
  /**
   * Projects whose effective BASE (hot/index) retention window differs from the
   * global default (see `collectRetentionOverrides`). Each gets its own bounded
   * pass at its own tighter cutoff and `project_id` filter, so a heavy tenant
   * can't stall another tenant's window. Read fresh each sweep so project edits
   * take effect without a restart. Unset / empty → the single global-window pass.
   */
  getRetentionOverrides?: () => ProjectRetentionOverride[];
}

export interface RumSegmentSweepResult {
  /** Whether retention ran (global `replayRetentionDays > 0` OR any per-project
   *  override is set). */
  enabled: boolean;
  /** The GLOBAL-window cutoff; rows older than this were eligible in the default
   *  pass. Null when the global window is off (only per-project passes ran). */
  cutoff: string | null;
  /** Number of `rum_sessions` rows reaped this sweep. */
  sessionsDeleted: number;
  /** Number of `rum_segments` rows reaped this sweep (session-keyed + orphan). */
  segmentsDeleted: number;
  /** Sessions/orphan-segments matched but whose deletion threw (left for next sweep). */
  failed: number;
}

/**
 * Reclaim one segment's bytes IF the app must own them. Branches EXPLICITLY on
 * the storage backend so byte ownership is never inferred from a fallthrough:
 *   - `local`  → always delete (no lifecycle mechanism for on-disk files).
 *   - `s3` + lifecycle CONFIRMED provisioned → return without deleting; the
 *     bucket lifecycle rule owns the bytes.
 *   - `s3` + provisioning UNCONFIRMED → delete the object ourselves (lifecycle
 *     may never run, so dropping the row would strand an orphan).
 *   - anything else (corrupt/unknown `storage_kind`) → THROW. We can't reason
 *     about who owns the bytes, so we must not let the caller drop the index row
 *     — the byte-before-row invariant. The caller counts it failed and leaves the
 *     rows for the next sweep.
 * Also throws on a delete failure so the caller can leave the rows for retry.
 */
async function reclaimSegmentBytes(
  config: AppConfig,
  seg: RumSegmentRow,
  lifecycleProvisioned: boolean,
): Promise<void> {
  if (seg.storage_kind === 'local') {
    await getArtifactStoreForLocation(seg, config).delete(seg.storage_key);
    return;
  }
  if (seg.storage_kind === 's3') {
    // Kept-prefix objects sit outside every lifecycle rule, so only the app
    // ever deletes them.
    if (lifecycleProvisioned && !isRetainedSegmentKey(seg.storage_key)) return;
    await getArtifactStoreForLocation(seg, config).delete(seg.storage_key);
    return;
  }
  throw new Error(`unknown storage_kind "${seg.storage_kind}" for segment ${seg.id}`);
}

/** Outcome of expiring one session: how many segment rows were dropped and
 *  whether the session-grain row itself was removed (false when a mid-sweep
 *  ingest refreshed it past the cutoff and it was intentionally kept). */
export interface ExpireRumSessionResult {
  segmentsDeleted: number;
  sessionDeleted: boolean;
}

/**
 * Expire one session's index against the retention `cutoff`: reclaim the bytes of
 * the segments observed NOW (gated on backend + lifecycle-provisioned), then drop
 * exactly those segment rows and — only if the session is still expired — the
 * `rum_sessions` rollup row. Bytes-before-rows so a delete failure leaves the
 * rows for the next sweep rather than stranding an object. Throws if any byte
 * delete fails.
 *
 * Concurrency: the sweep picks candidates OUTSIDE the session lock, so by the
 * time it holds the lock an append may have refreshed the session or a Keep may
 * have flagged it. Every decision is therefore re-made from a fresh read under
 * the lock (`sessionStillExpired`), and the reclaim + row deletes all happen
 * while holding it, so nothing that appends, keeps, or deletes this session can
 * interleave with the destructive work.
 */
export async function expireRumSession(
  deps: { stmts: Stmts; config: AppConfig },
  sessionId: string,
  cutoff: string,
  lifecycleProvisioned: boolean = false,
  nowMs: number = Date.now(),
): Promise<ExpireRumSessionResult> {
  return withSessionLock(sessionId, async () => {
    const session = deps.stmts.getRumSession.get(sessionId) as RumSessionRow | undefined;
    if (!sessionStillExpired(session, cutoff, nowMs)) {
      return { segmentsDeleted: 0, sessionDeleted: false };
    }
    const segments = listSessionSegments(deps.stmts, sessionId);
    for (const seg of segments) {
      await reclaimSegmentBytes(deps.config, seg, lifecycleProvisioned);
    }
    let segmentsDeleted = 0;
    for (const seg of segments) {
      segmentsDeleted += deps.stmts.deleteRumSegment.run(seg.id).changes as number;
    }
    const sessionDeleted =
      (deps.stmts.deleteExpiredRumSession.run(sessionId, cutoff, toSqliteUtc(nowMs))
        .changes as number) > 0;
    return { segmentsDeleted, sessionDeleted };
  });
}

/**
 * Whether a session row (freshly read under the session lock) is still eligible
 * to expire: it exists, its newest activity is older than `cutoff`, and no Keep
 * is in force. The candidate queries apply the same conditions, but they ran
 * before the lock was taken.
 */
export function sessionStillExpired(
  session: Pick<RumSessionRow, 'updated_at' | 'retained_until'> | null | undefined,
  cutoff: string,
  nowMs: number,
): boolean {
  if (!session) return false;
  if (!(session.updated_at < cutoff)) return false;
  return !isSessionRetained(session, nowMs);
}

/**
 * Expire one orphan segment (its session row was gone when the sweep picked it).
 * Re-checked under the session lock: if an append has since recreated the
 * session row, the segment belongs to a live session again and is left alone.
 * Returns whether the row was deleted. Throws if the byte delete fails.
 */
export async function expireOrphanSegment(
  deps: { stmts: Stmts; config: AppConfig },
  seg: RumSegmentRow,
  lifecycleProvisioned: boolean,
): Promise<boolean> {
  return withSessionLock(seg.session_id, async () => {
    if (deps.stmts.getRumSession.get(seg.session_id)) return false;
    const current = deps.stmts.getRumSegment.get(seg.id) as RumSegmentRow | undefined;
    if (!current) return false;
    await reclaimSegmentBytes(deps.config, current, lifecycleProvisioned);
    deps.stmts.deleteRumSegment.run(current.id);
    return true;
  });
}

/**
 * Run one index-only retention sweep over segmented captures. Reaps up to
 * `maxPerSweep` expired sessions (and their segments), then up to `maxPerSweep`
 * orphan segment rows whose session-grain row is already gone. Safe to call when
 * retention is disabled (returns immediately with `enabled: false`). A single
 * row's delete failure is counted and skipped so one bad object can't stall the
 * sweep.
 */
export async function runRumSegmentRetentionSweep(
  deps: RumSegmentRetentionDeps,
  maxPerSweep: number = DEFAULT_MAX_PER_SWEEP,
): Promise<RumSegmentSweepResult> {
  const { stmts, config } = deps;
  const log = deps.log ?? ((msg: string) => console.error(msg));
  const now = deps.now ?? Date.now;

  const globalDays = config.replayRetentionDays;
  const globalEnabled = Number.isFinite(globalDays) && globalDays > 0;
  const overrides = deps.getRetentionOverrides?.() ?? [];
  if (!globalEnabled && overrides.length === 0) {
    return { enabled: false, cutoff: null, sessionsDeleted: 0, segmentsDeleted: 0, failed: 0 };
  }

  const nowMs = now();
  const nowSqlite = toSqliteUtc(nowMs);
  const cap = Math.max(1, Math.trunc(maxPerSweep));

  let sessionsDeleted = 0;
  let segmentsDeleted = 0;
  let failed = 0;

  // `provisioned` is scoped PER PASS: the default pass trusts the global `rum/`
  // rule; a per-tenant pass trusts ONLY that tenant's own `rum/<project>/` rule.
  const reapSessions = async (
    rows: RumSessionRow[],
    cutoff: string,
    provisioned: boolean,
  ): Promise<void> => {
    for (const row of rows) {
      try {
        const outcome = await expireRumSession(
          { stmts, config },
          row.session_id,
          cutoff,
          provisioned,
          nowMs,
        );
        segmentsDeleted += outcome.segmentsDeleted;
        // A session refreshed by a mid-sweep ingest is intentionally kept; only
        // count rows we actually removed.
        if (outcome.sessionDeleted) sessionsDeleted += 1;
      } catch (err) {
        failed += 1;
        log(
          `[rum-retention] failed to expire session ${row.session_id}: ${(err as Error).message}`,
        );
      }
    }
  };

  const reapOrphans = async (orphans: RumSegmentRow[], provisioned: boolean): Promise<void> => {
    for (const seg of orphans) {
      try {
        if (await expireOrphanSegment({ stmts, config }, seg, provisioned)) segmentsDeleted += 1;
      } catch (err) {
        failed += 1;
        log(`[rum-retention] failed to expire orphan segment ${seg.id}: ${(err as Error).message}`);
      }
    }
  };

  // Per-tenant passes first: each override gets its own bounded budget at its own
  // tighter cutoff + project_id filter (batch-stall avoidance). Overrides only
  // tighten, so anything reaped here would also be eligible in the looser global
  // pass — reaping it here first keeps the global budget for default-window tenants.
  // A per-tenant pass delegates S3 bytes to lifecycle ONLY when this tenant's own
  // prefix rule is confirmed provisioned; otherwise the objects are deleted here
  // (the global rule would keep them past the tenant's tighter window / forever).
  for (const o of overrides) {
    const cutoff = toSqliteUtc(nowMs - o.retentionDays * MS_PER_DAY);
    const projectProvisioned = deps.isProjectLifecycleProvisioned?.(o.projectId) ?? false;
    await reapSessions(
      stmts.getExpiredRumSessionsByProject.all(
        cutoff,
        o.projectId,
        nowSqlite,
        cap,
      ) as RumSessionRow[],
      cutoff,
      projectProvisioned,
    );
    await reapOrphans(
      stmts.getExpiredOrphanRumSegmentsByProject.all(cutoff, o.projectId, cap) as RumSegmentRow[],
      projectProvisioned,
    );
  }

  // Default pass at the global window (skipped when the global window is off:
  // non-overridden tenants keep-forever).
  let globalCutoff: string | null = null;
  if (globalEnabled) {
    const globalProvisioned = deps.isLifecycleProvisioned?.() ?? false;
    globalCutoff = toSqliteUtc(nowMs - globalDays * MS_PER_DAY);
    await reapSessions(
      stmts.getExpiredRumSessions.all(globalCutoff, nowSqlite, cap) as RumSessionRow[],
      globalCutoff,
      globalProvisioned,
    );
    await reapOrphans(
      stmts.getExpiredOrphanRumSegments.all(globalCutoff, cap) as RumSegmentRow[],
      globalProvisioned,
    );
  }

  if (sessionsDeleted > 0 || segmentsDeleted > 0 || failed > 0) {
    const windowDesc = globalEnabled ? `${globalDays}d global` : 'per-tenant';
    log(
      `[rum-retention] swept ${sessionsDeleted} session(s) / ${segmentsDeleted} segment(s) ` +
        `(${windowDesc}${overrides.length ? ` + ${overrides.length} tenant override(s)` : ''})` +
        `${failed ? `, ${failed} failed` : ''}`,
    );
  }

  return { enabled: true, cutoff: globalCutoff, sessionsDeleted, segmentsDeleted, failed };
}

/**
 * Launch the periodic segmented-index sweeper. Mirrors
 * `startReplayRetentionSweeper`: first run scheduled one interval ahead, timer
 * `unref`'d so it never keeps the process alive, and the returned function clears
 * it. Returns a no-op stopper when retention is disabled.
 */
export function startRumSegmentRetentionSweeper(
  deps: RumSegmentRetentionDeps,
  intervalMs: number = RETENTION_SWEEP_INTERVAL_MS,
): () => void {
  const globalEnabled =
    Number.isFinite(deps.config.replayRetentionDays) && deps.config.replayRetentionDays > 0;
  // Start when a global window is set OR per-tenant overrides may exist (the dep
  // is wired) — a project can toggle an override at runtime, so with the dep
  // present we always run and let each sweep no-op when idle.
  if (!globalEnabled && !deps.getRetentionOverrides) {
    return () => {};
  }
  const sweep = () => {
    runRumSegmentRetentionSweep(deps).catch((err) => {
      const log = deps.log ?? ((msg: string) => console.error(msg));
      log(`[rum-retention] sweep failed: ${(err as Error).message}`);
    });
  };
  const timer = hubJobInterval('replay-retention', sweep, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  return () => clearInterval(timer);
}

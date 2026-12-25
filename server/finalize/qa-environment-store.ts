/**
 * Rows of `finalize_qa_environments`. Every state change is one conditional
 * UPDATE, so a runner answer that arrives after a stop cannot revive the row.
 */
import type Database from 'better-sqlite3';
import type { FinalizeQaEnvironmentSource } from '../../shared/utils/finalizeQa.js';
import type { EnvironmentUpstream } from '../preview/pr-environment-runner.js';
import { FINALIZE_SETTLED_STATUSES_SQL } from './terminal-statuses.js';

/**
 * `failed`: the app or its config did not come up; the agent can fix it.
 * `lost`: the infrastructure failed; never the agent's fault.
 * `stopped`: ended on request, by its owner going away, or at its deadline.
 */
export type QaEnvironmentStatus = 'pending' | 'starting' | 'ready' | 'failed' | 'lost' | 'stopped';

export type QaEnvironmentStopReason =
  | 'qa_finished'
  | 'cancelled'
  | 'boot_failed'
  | 'infrastructure_lost'
  | 'deadline'
  | 'run_ended'
  | 'run_missing'
  | 'session_archived'
  /** The process that ran its Finalize run is gone, and nothing resumes one. */
  | 'hub_restarted'
  /** A person stopped it from the running environments page. QA must not replace it. */
  | 'stopped_by_admin';

/**
 * What an environment is for, and so which table `runId` is in: a Finalize run,
 * or a readiness check (`qa_readiness_checks`).
 */
export type QaEnvironmentOwnerKind = 'finalize_run' | 'readiness_check';

/** Why an environment has no live owner any more. */
export type QaEnvironmentOwnerGone = Extract<
  QaEnvironmentStopReason,
  'run_ended' | 'run_missing' | 'session_archived'
>;

/** One port of a multi-port app, all on the environment's single origin. */
export interface QaEnvironmentPort {
  port: number;
  label: string;
  /** Path the port is served under. */
  path: string;
}

export interface QaEnvironment {
  id: string;
  ownerKind: QaEnvironmentOwnerKind;
  /** Id of the owner, by `ownerKind`. */
  runId: string;
  sessionId: string | null;
  projectId: string;
  orgId: string;
  headSha: string;
  attempt: number;
  source: FinalizeQaEnvironmentSource;
  runnerKind: 'local' | 'remote';
  runnerRef: string;
  status: QaEnvironmentStatus;
  /** What went wrong, for `failed` and `lost`. */
  detail: string | null;
  /** Kept for the record; use the service's `upstream` to connect. */
  upstream: EnvironmentUpstream | null;
  /** Primary first. Empty when the app has one port. */
  ports: QaEnvironmentPort[];
  stopReason: QaEnvironmentStopReason | null;
  /** Why it has not been launched yet, as a sentence. Null once it has a slot. */
  waitingReason: string | null;
  /** When it got its slot. Null while waiting, and for one that never launched. */
  launchedAt: number | null;
  /** Provisional until it is launched: waiting does not use up its time. */
  deadlineAt: number;
  cleanup: 'none' | 'pending' | 'done';
  cleanupAttempts: number;
  cleanupNextAt: number | null;
  cleanupError: string | null;
  /** When its teardown was first wanted. */
  cleanupSince: number | null;
  createdAt: number;
  readyAt: number | null;
  settledAt: number | null;
  cleanedUpAt: number | null;
}

export type NewQaEnvironment = Pick<
  QaEnvironment,
  | 'id'
  | 'runId'
  | 'sessionId'
  | 'projectId'
  | 'orgId'
  | 'headSha'
  | 'attempt'
  | 'source'
  | 'runnerKind'
  | 'runnerRef'
  | 'waitingReason'
  | 'deadlineAt'
  | 'createdAt'
> & {
  /** Defaults to `finalize_run`. */
  ownerKind?: QaEnvironmentOwnerKind;
  ports?: QaEnvironmentPort[];
  /** Set when the config already ruled the boot out: nothing will be started. */
  notStarted?: { status: 'failed' | 'lost'; detail: string };
};

const LOG_KEEP_CHARS = 256 * 1024;

const COLUMNS = `
  id, run_id AS runId, session_id AS sessionId, project_id AS projectId, org_id AS orgId,
  head_sha AS headSha, attempt, source, runner_kind AS runnerKind, runner_ref AS runnerRef,
  status, detail, upstream_host AS upstreamHost, upstream_port AS upstreamPort,
  stop_reason AS stopReason, deadline_at AS deadlineAt, cleanup,
  cleanup_attempts AS cleanupAttempts, cleanup_next_at AS cleanupNextAt,
  cleanup_error AS cleanupError, cleanup_since AS cleanupSince, created_at AS createdAt, ready_at AS readyAt,
  settled_at AS settledAt, ports AS portsJson, cleaned_up_at AS cleanedUpAt,
  waiting_reason AS waitingReason, launched_at AS launchedAt, owner_kind AS ownerKind`;

type Row = Omit<QaEnvironment, 'upstream' | 'ports'> & {
  portsJson: string | null;
  upstreamHost: string | null;
  upstreamPort: number | null;
};

function toEnvironment(row: Row): QaEnvironment {
  const { upstreamHost, upstreamPort, portsJson, ...rest } = row;
  return {
    ...rest,
    ports: portsJson ? (JSON.parse(portsJson) as QaEnvironmentPort[]) : [],
    upstream:
      upstreamHost !== null && upstreamPort !== null
        ? { host: upstreamHost, port: upstreamPort }
        : null,
  };
}

/** Only the end of a long log is kept, cut at a line start. */
function keepTail(log: string): string {
  if (log.length <= LOG_KEEP_CHARS) return log;
  const cut = log.slice(-LOG_KEEP_CHARS);
  return cut.slice(cut.indexOf('\n') + 1);
}

export type QaEnvironmentStore = ReturnType<typeof createQaEnvironmentStore>;

export function createQaEnvironmentStore(db: Database.Database) {
  const select = (where: string, ...params: unknown[]): QaEnvironment[] =>
    (
      db
        .prepare(
          `SELECT ${COLUMNS} FROM finalize_qa_environments WHERE ${where} ORDER BY created_at, id`,
        )
        .all(...params) as Row[]
    ).map(toEnvironment);

  return {
    get: (id: string): QaEnvironment | null => select('id = ?', id)[0] ?? null,
    find: (runId: string, headSha: string, attempt: number): QaEnvironment | null =>
      select('run_id = ? AND head_sha = ? AND attempt = ?', runId, headSha, attempt)[0] ?? null,
    listForRun: (runId: string) => select('run_id = ?', runId),
    listForSession: (sessionId: string) => select('session_id = ?', sessionId),
    /** Everything whose resources are not confirmed gone. */
    listOwed: () => select("cleanup != 'done'"),

    insert(env: NewQaEnvironment): void {
      const { notStarted, ports = [], ownerKind = 'finalize_run', ...rest } = env;
      db.prepare(
        `INSERT INTO finalize_qa_environments
           (id, run_id, session_id, project_id, org_id, head_sha, attempt, source, runner_kind,
            runner_ref, status, detail, stop_reason, deadline_at, cleanup, created_at,
            settled_at, cleaned_up_at, ports, waiting_reason, launched_at, owner_kind)
         VALUES
           (@id, @runId, @sessionId, @projectId, @orgId, @headSha, @attempt, @source, @runnerKind,
            @runnerRef, @status, @detail, @stopReason, @deadlineAt, @cleanup, @createdAt,
            @endedAt, @endedAt, @ports, @waitingReason, NULL, @ownerKind)`,
      ).run({
        ...rest,
        ownerKind,
        ports: ports.length ? JSON.stringify(ports) : null,
        status: notStarted?.status ?? 'pending',
        detail: notStarted?.detail ?? null,
        stopReason: notStarted
          ? notStarted.status === 'failed'
            ? 'boot_failed'
            : 'infrastructure_lost'
          : null,
        cleanup: notStarted ? 'done' : 'none',
        endedAt: notStarted ? env.createdAt : null,
      });
    },

    setWaiting(id: string, reason: string): void {
      db.prepare(
        `UPDATE finalize_qa_environments SET waiting_reason = ?
          WHERE id = ? AND waiting_reason IS NOT NULL AND cleanup = 'none'`,
      ).run(reason, id);
    },

    /** Take the slot. False when the environment ended while it waited. */
    markLaunched(id: string, now: number, deadlineAt: number): boolean {
      const res = db
        .prepare(
          `UPDATE finalize_qa_environments
              SET waiting_reason = NULL, launched_at = ?, deadline_at = ?
            WHERE id = ? AND waiting_reason IS NOT NULL AND cleanup = 'none'`,
        )
        .run(now, deadlineAt, id);
      return res.changes === 1;
    },

    /** End one that was never launched, so there is nothing to tear down. */
    endWaiting(args: {
      id: string;
      status: 'lost' | 'stopped';
      detail: string | null;
      reason: QaEnvironmentStopReason;
      now: number;
    }): boolean {
      const res = db
        .prepare(
          `UPDATE finalize_qa_environments
              SET status = @status, detail = @detail, stop_reason = @reason, settled_at = @now,
                  waiting_reason = NULL, cleanup = 'done', cleaned_up_at = @now
            WHERE id = @id AND waiting_reason IS NOT NULL AND cleanup = 'none'`,
        )
        .run(args);
      return res.changes === 1;
    },

    /**
     * Projects of the environments holding a slot, one entry each. One whose
     * teardown is not confirmed still counts, until `expiredBefore` passes its
     * deadline: by then its container has ended itself, and a runner that will
     * never answer again must not block the project for good.
     */
    listSlotHolders(expiredBefore: number): string[] {
      return (
        db
          .prepare(
            `SELECT project_id AS projectId FROM finalize_qa_environments
              WHERE cleanup != 'done' AND waiting_reason IS NULL AND deadline_at > ?`,
          )
          .all(expiredBefore) as Array<{ projectId: string }>
      ).map((r) => r.projectId);
    },

    markStarting(id: string): void {
      db.prepare(
        `UPDATE finalize_qa_environments SET status = 'starting'
          WHERE id = ? AND status = 'pending' AND cleanup = 'none'`,
      ).run(id);
    },

    markReady(id: string, upstream: EnvironmentUpstream, now: number): void {
      db.prepare(
        `UPDATE finalize_qa_environments
            SET status = 'ready', upstream_host = @host, upstream_port = @port,
                ready_at = @now, settled_at = @now
          WHERE id = @id AND status IN ('pending','starting') AND cleanup = 'none'`,
      ).run({ id, host: upstream.host, port: upstream.port, now });
    },

    /** End a live environment and owe its teardown. False when it had already ended. */
    end(args: {
      id: string;
      status: 'failed' | 'lost' | 'stopped';
      detail: string | null;
      reason: QaEnvironmentStopReason;
      now: number;
    }): boolean {
      const res = db
        .prepare(
          `UPDATE finalize_qa_environments
              SET status = @status, detail = @detail, stop_reason = @reason,
                  settled_at = COALESCE(settled_at, @now),
                  cleanup = 'pending', cleanup_next_at = @now, cleanup_since = @now
            WHERE id = @id AND cleanup = 'none'`,
        )
        .run(args);
      return res.changes === 1;
    },

    cleanupDone(id: string, now: number): void {
      db.prepare(
        `UPDATE finalize_qa_environments
            SET cleanup = 'done', cleaned_up_at = ?, cleanup_next_at = NULL, cleanup_error = NULL
          WHERE id = ? AND cleanup = 'pending'`,
      ).run(now, id);
    },

    cleanupRetry(id: string, error: string, nextAt: number): void {
      db.prepare(
        `UPDATE finalize_qa_environments
            SET cleanup_attempts = cleanup_attempts + 1, cleanup_error = ?, cleanup_next_at = ?
          WHERE id = ? AND cleanup = 'pending'`,
      ).run(error.slice(0, 2000), nextAt, id);
    },

    logCursor(id: string): number {
      const row = db
        .prepare('SELECT log_cursor AS c FROM finalize_qa_environments WHERE id = ?')
        .get(id) as { c: number } | undefined;
      return row?.c ?? -1;
    },

    readLog(id: string): string {
      const row = db.prepare('SELECT log FROM finalize_qa_environments WHERE id = ?').get(id) as
        | { log: string }
        | undefined;
      return row?.log ?? '';
    },

    /**
     * Append lines. With a cursor pair the write only lands if nobody else
     * consumed the same lines first (a waiter and the reconciler can overlap).
     */
    appendLog(id: string, lines: string[], cursor?: { from: number; to: number }): boolean {
      const added = lines.map((l) => `${l}\n`).join('');
      const log = keepTail(this.readLog(id) + added);
      const res = cursor
        ? db
            .prepare(
              `UPDATE finalize_qa_environments SET log = ?, log_cursor = ?
                WHERE id = ? AND log_cursor = ?`,
            )
            .run(log, cursor.to, id, cursor.from)
        : db.prepare('UPDATE finalize_qa_environments SET log = ? WHERE id = ?').run(log, id);
      return res.changes === 1;
    },

    /**
     * Whether the run or check (and its session) still wants an environment. A
     * parked `ready_to_push` run is past its QA stage, so it counts as ended.
     */
    ownerGone({
      ownerKind = 'finalize_run',
      runId,
      sessionId,
    }: Pick<NewQaEnvironment, 'ownerKind' | 'runId' | 'sessionId'>): QaEnvironmentOwnerGone | null {
      const run = db
        .prepare(
          ownerKind === 'readiness_check'
            ? `SELECT (status != 'running') AS ended FROM qa_readiness_checks WHERE id = ?`
            : `SELECT (ended_at IS NOT NULL OR status IN ${FINALIZE_SETTLED_STATUSES_SQL}) AS ended
                 FROM finalize_runs WHERE id = ?`,
        )
        .get(runId) as { ended: number } | undefined;
      if (!run) return 'run_missing';
      if (run.ended) return 'run_ended';
      if (sessionId) {
        const live = db
          .prepare('SELECT 1 FROM sessions WHERE id = ? AND deleted_at IS NULL')
          .get(sessionId);
        if (!live) return 'session_archived';
      }
      return null;
    },
  };
}

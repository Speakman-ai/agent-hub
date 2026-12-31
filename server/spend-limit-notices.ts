/**
 * Tells the person a self-running project runs as that one of its caps is 80%
 * used, and that it is reached: once each per window, also when the cap is
 * changed in between.
 *
 * Checked every minute against `spend_limit_notices`, so a restart repeats
 * nothing. Crossing a threshold stores the notice with its text. It is marked once
 * everyone addressed has it in their inbox or turned the inbox off for it; until
 * then each check sends it to whoever is missing, also after the window ended or
 * the cap was raised. Its random `source_key` is what
 * the inbox knows the notice by: all organizations share one inbox database, and
 * a project id can repeat across them or be used again after a deletion.
 *
 * A stop can also end because the cost turned out lower than estimated. Who was
 * told about the stop is told that too, once per window like the rest: reaching the
 * cap again in the same window stops work again and sends nothing more.
 *
 * Spend can cross a threshold after the last check of a window. So the first
 * check after a window ended, also when the Hub was down in between, looks at it
 * once more, against the cap the last check saw (`spend_limit_checks`): a cap
 * set or changed since did not apply then. Only the last ended day and month are
 * looked at, so nobody hears about one from long ago.
 *
 * A project without the option, or with it turned off, is never looked at.
 */
import { randomUUID } from 'crypto';
import { getDb } from './db.js';
import { listUserIdsBySourceKey } from './notifications-store.js';
import { automaticWorkOwner } from './project-autonomy.js';
import {
  describeLimitStop,
  describeLimitUse,
  endedProjectLimit,
  limitWindowName,
  projectLimitCleared,
  projectLimits,
  type ProjectLimitStatus,
} from './project-spend-limit.js';
import { SPEND_LIMIT_EVENT } from './spend-limit-event.js';
import type { Project } from './types.js';

export const SPEND_LIMIT_NOTICES_CRON = '* * * * *';
/** Percent of a cap at which its owner is warned. */
export const SPEND_WARNING_PERCENT = 80;

/** Stored in place of a percent for the notice that a stop ended. */
const CLEARED = 0;

/** Longer than any window, so a row outlives the window it is about. */
const KEEP_DAYS = 62;

export interface SpendLimitNoticeDeps {
  projects: () => readonly Project[];
  /** The notification fan-out. */
  notify: (event: Record<string, unknown>) => Promise<{ settled: string[] }>;
  /** Told instead of the owner on an install with no sign-in, where none is stored. */
  projectViewers: (projectId: string) => string[];
  now?: () => Date;
}

interface NoticeRow {
  source_key: string;
  title: string;
  body: string;
  /** JSON list of user ids. */
  settled_users: string;
}

function noticeText(
  project: Project,
  status: ProjectLimitStatus,
  percent: number,
): { title: string; body: string } {
  const cap = `${limitWindowName(status)} ${status.limit.replace(/_/g, ' ')} cap`;
  if (percent === 100) {
    return {
      title: `${project.name} reached its ${cap}`,
      body: `${describeLimitUse(status)} ${describeLimitStop(status)}`,
    };
  }
  return {
    title: `${project.name} has used ${SPEND_WARNING_PERCENT}% of its ${cap}`,
    body: `${describeLimitUse(status)} At the cap, automatic work stops until the window ends at ${status.resetsAt.slice(0, 16).replace('T', ' ')} UTC.`,
  };
}

function clearedNoticeText(
  project: Project,
  status: ProjectLimitStatus,
): { title: string; body: string } {
  const cap = `${limitWindowName(status)} ${status.limit.replace(/_/g, ' ')} cap`;
  const why = 'AWS billed less than was estimated when the cap was reached';
  if (status.reached) {
    return {
      title: `${project.name} reached its ${cap} again`,
      body: `${why}, so automatic work could start again. Since then the cap was reached once more: ${describeLimitUse(status)} ${describeLimitStop(status)}`,
    };
  }
  return {
    title: `${project.name} is below its ${cap} again`,
    body: `${why}. ${describeLimitUse(status)} Automatic work can start again. If the cap is reached once more before ${status.resetsAt.slice(0, 16).replace('T', ' ')} UTC, it stops without another notice.`,
  };
}

/** For a window that ended before anyone was told. Says nothing about the one running now. */
function endedNoticeText(
  project: Project,
  status: ProjectLimitStatus,
  percent: number,
): { title: string; body: string } {
  const cap = `${limitWindowName(status)} ${status.limit.replace(/_/g, ' ')} cap`;
  const when =
    status.window === 'day'
      ? `on ${status.windowStart.slice(0, 10)}`
      : `in ${status.windowStart.slice(0, 7)}`;
  const end = `${status.resetsAt.slice(0, 16).replace('T', ' ')} UTC`;
  const use = describeLimitUse(status, 'was');
  if (percent === 100) {
    return {
      title: `${project.name} reached its ${cap} ${when}`,
      body: `${use} That stopped automatic work until the ${status.window} ended at ${end}. The stop is over: the new ${status.window} counts from zero.`,
    };
  }
  return {
    title: `${project.name} used ${SPEND_WARNING_PERCENT}% of its ${cap} ${when}`,
    body: `${use} The ${status.window} ended at ${end}, and the new one counts from zero.`,
  };
}

/** Every threshold the spend has crossed: each is its own notice, also when one run crosses both. */
function crossedPercents(status: ProjectLimitStatus): number[] {
  if (status.capUsd === null) return [];
  if (status.reached) return [SPEND_WARNING_PERCENT, 100];
  return status.spentUsd * 100 >= status.capUsd * SPEND_WARNING_PERCENT
    ? [SPEND_WARNING_PERCENT]
    : [];
}

export function createSpendLimitNotices(deps: SpendLimitNoticeDeps): {
  check: () => Promise<void>;
} {
  function store(
    project: Project,
    status: ProjectLimitStatus,
    percent: number,
    { title, body }: { title: string; body: string },
  ): void {
    getDb()
      .prepare(
        `INSERT INTO spend_limit_notices
           (project_id, limit_name, window, window_start, percent, source_key, title, body)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      )
      .run(
        ...[project.id, status.limit, status.window, status.windowStart, percent],
        ...[`${SPEND_LIMIT_EVENT}:${randomUUID()}`, title, body],
      );
  }

  /** Store a notice, with its text as of now, for each threshold newly crossed in the window. */
  function claimWindow(
    project: Project,
    status: ProjectLimitStatus,
    text: typeof noticeText,
  ): void {
    for (const percent of crossedPercents(status)) {
      store(project, status, percent, text(project, status, percent));
    }
  }

  /**
   * Only after a notice that the cap was reached: without one there is nothing to take
   * back. Nor for a window that ended, which ended the stop anyway.
   */
  function claimCleared(project: Project, status: ProjectLimitStatus): void {
    if (!projectLimitCleared(project, status)) return;
    const told = getDb()
      .prepare(
        `SELECT 1 FROM spend_limit_notices
          WHERE project_id = ? AND limit_name = ? AND window = ? AND window_start = ? AND percent = 100`,
      )
      .get(project.id, status.limit, status.window, status.windowStart);
    if (told) store(project, status, CLEARED, clearedNoticeText(project, status));
  }

  function claim(project: Project, now: Date): void {
    const db = getDb();
    const lastCheck = db.prepare(
      `SELECT window_start, cap_usd FROM spend_limit_checks
        WHERE project_id = ? AND limit_name = ? AND window = ?`,
    );
    const saveCheck = db.prepare(
      `INSERT OR REPLACE INTO spend_limit_checks
         (project_id, limit_name, window, window_start, cap_usd) VALUES (?, ?, ?, ?, ?)`,
    );
    for (const status of projectLimits(project, now)) {
      const key = [project.id, status.limit, status.window];
      const last = lastCheck.get(...key) as
        | { window_start: string; cap_usd: number | null }
        | undefined;
      const rolledOver = last && last.window_start < status.windowStart;
      if (rolledOver && last.cap_usd !== null) {
        const ended = endedProjectLimit(project, status, last.cap_usd);
        if (ended?.windowStart === last.window_start) claimWindow(project, ended, endedNoticeText);
      }
      claimWindow(project, status, noticeText);
      claimCleared(project, status);
      // Last, so a check that failed above looks at the ended window again.
      if (last?.window_start !== status.windowStart || last.cap_usd !== status.capUsd) {
        saveCheck.run(...key, status.windowStart, status.capUsd);
      }
    }
  }

  async function deliver(project: Project, notice: NoticeRow, now: Date): Promise<void> {
    const db = getDb();
    const owner = automaticWorkOwner(project);
    const addressed = owner ? [owner] : deps.projectViewers(project.id);
    const settled = new Set([
      ...(JSON.parse(notice.settled_users) as string[]),
      // Also who got it before the Hub stopped without noting it here.
      ...listUserIdsBySourceKey(notice.source_key),
    ]);
    const waiting = addressed.filter((userId) => !settled.has(userId));
    if (waiting.length > 0) {
      const sent = await deps.notify({
        type: SPEND_LIMIT_EVENT,
        projectId: project.id,
        title: notice.title,
        message: notice.body,
        sourceKey: notice.source_key,
        notifyUserIds: waiting,
      });
      for (const userId of sent.settled) settled.add(userId);
    }
    const told = addressed.length > 0 && addressed.every((userId) => settled.has(userId));
    db.prepare(
      'UPDATE spend_limit_notices SET settled_users = ?, told_at = ? WHERE source_key = ?',
    ).run(JSON.stringify([...settled]), told ? now.toISOString() : null, notice.source_key);
  }

  async function checkOnce(): Promise<void> {
    const db = getDb();
    const now = deps.now?.() ?? new Date();
    db.prepare(
      'DELETE FROM spend_limit_notices WHERE window_start < ? AND told_at IS NOT NULL',
    ).run(new Date(now.getTime() - KEEP_DAYS * 86_400_000).toISOString());
    const warn = (project: Project, err: unknown) =>
      console.warn(
        `[spend-limit] ${project.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    const projects = deps.projects().filter((p) => p.autonomy?.enabled);
    // One turned off is not followed: once back on, its earlier windows do not count.
    db.prepare(
      `DELETE FROM spend_limit_checks
        WHERE project_id NOT IN (SELECT value FROM json_each(?))`,
    ).run(JSON.stringify(projects.map((p) => p.id)));
    // All stored before the first send, which waits.
    for (const project of projects) {
      try {
        claim(project, now);
      } catch (err) {
        warn(project, err);
      }
    }
    const undelivered = db.prepare(
      `SELECT source_key, title, body, settled_users FROM spend_limit_notices
        WHERE project_id = ? AND told_at IS NULL ORDER BY rowid`,
    );
    for (const project of projects) {
      for (const notice of undelivered.all(project.id) as NoticeRow[]) {
        // Another organization can be active after a send.
        if (getDb() !== db) return;
        // One that fails must not keep the others from going out.
        await deliver(project, notice, now).catch((err: unknown) => warn(project, err));
      }
    }
  }

  let running: Promise<void> | null = null;
  return {
    /** Joins a check that is still going. Never throws. */
    check() {
      running ??= checkOnce()
        .catch((err: unknown) =>
          console.warn(
            `[spend-limit] check failed: ${err instanceof Error ? err.message : String(err)}`,
          ),
        )
        .finally(() => {
          running = null;
        });
      return running;
    },
  };
}

export function deleteProjectSpendLimitNotices(projectId: string): void {
  for (const table of ['spend_limit_notices', 'spend_limit_checks']) {
    getDb().prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(projectId);
  }
}

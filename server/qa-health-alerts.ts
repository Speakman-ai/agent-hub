/**
 * Tells admins, once per problem, that Finalize QA has stopped testing a project.
 * In advisory mode changes go on without QA, so nobody would notice otherwise.
 *
 * Three problems, for projects with QA on:
 *   login       a test account the app refused (`refusedQaLogins`). All accounts
 *               found together are one notification, sent once the QA run that
 *               found them is over. It ends when each of them signs in again, is
 *               changed, or is removed.
 *   unverified  the last three Finalize QA runs verified nothing, for whatever
 *               reason. It ends with the next run that passes or fails.
 *   broken      an error inside Agent Hub ended a run. Every project's QA may stop
 *               working then, so the first run is enough. Each cause is one
 *               problem, and all end with the next run that passes or fails
 *               without one.
 *
 * Every minute this compares the stored state with `qa_health_alerts`, which has
 * one row per problem, so a restart neither repeats nor forgets one. The row is
 * written before anything is sent and marked once every admin has it in their
 * inbox or has turned the inbox off for it; until then each check sends it to the
 * admins still missing. When a problem is over the notification is rewritten and
 * marked read. The same problem coming back is a new one.
 *
 * Told are the admins who can view the project: the people who can edit its test
 * accounts. Projects are only loaded for the active organization, so others wait
 * until theirs is active.
 */
import { createHash } from 'crypto';
import { currentDbHandle, getDb } from './db.js';
import { FINALIZE_SETTLED_STATUSES_SQL } from './finalize/terminal-statuses.js';
import { listMembersForOrg } from './memberships-store.js';
import { listUserIdsBySourceKey, settleNotificationsBySourceKey } from './notifications-store.js';
import { getActiveOrgId } from './orgs.js';
import { loadQaProjectPasswords } from './qa-environments.js';
import { redactQaSecrets } from './qa-secret-redaction.js';
import { QA_HEALTH_EVENT } from './qa-health-event.js';
import { refusedQaLogins, type RefusedQaLogin } from './qa-logins.js';
import { hasAtLeastRole } from './roles.js';
import type { BroadcastFn, Project } from './types.js';
import {
  finalizeQaMode,
  isFinalizeQaHubFault,
  parseFinalizeQaOutcome,
  type FinalizeQaOutcome,
} from '../shared/utils/finalizeQa.js';

/** Runs every minute. */
export const QA_HEALTH_ALERTS_CRON = '* * * * *';
/** Finalize QA runs in a row that verified nothing. */
export const QA_UNVERIFIED_RUNS = 3;

const REASON_CHARS = 250;
const RUNS_READ = 500;
const KEEP_RESOLVED_MS = 90 * 24 * 60 * 60_000;

export interface QaHealthAlertDeps {
  projects: () => readonly Project[];
  /** The notification fan-out. Resolves to the users who need no other try. */
  notify: (event: Record<string, unknown>) => Promise<{ settled: string[] }>;
  projectViewers: (projectId: string) => string[];
  countUnread: (userId: string) => number;
  broadcast: BroadcastFn;
  now?: () => number;
  log?: (msg: string) => void;
}

type Problem = { key: string; project: Project } & (
  | { kind: 'login'; login: RefusedQaLogin }
  | { kind: 'unverified'; reason: string }
  | { kind: 'broken'; error: string }
);

interface AlertRow {
  key: string;
  source_key: string;
  notified_at: number | null;
  settled_users: string;
}

const clip = (text: string) => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > REASON_CHARS ? `${line.slice(0, REASON_CHARS)}…` : line;
};

/** Codes of a round that was cut short, which is not a result. */
const CUT_SHORT = new Set(['in_progress', 'round_ended', 'not_started']);

/**
 * The newest results that verified nothing, newest first, back to the last pass
 * or failure. With `faults` also failures during which QA itself broke, which do
 * not show that it works. Runs that were stopped, skipped, or had nothing to test count
 * neither way.
 */
function unverifiedRuns(projectId: string, faults = false): FinalizeQaOutcome[] {
  const rows = getDb()
    .prepare(
      `SELECT qa_outcome FROM finalize_runs
        WHERE project_id = ? AND qa_outcome IS NOT NULL
          AND status IN ${FINALIZE_SETTLED_STATUSES_SQL}
        ORDER BY started_at DESC, rowid DESC LIMIT ?`,
    )
    .iterate(projectId, RUNS_READ) as Iterable<{ qa_outcome: string }>;
  const found: FinalizeQaOutcome[] = [];
  for (const row of rows) {
    const o = parseFinalizeQaOutcome(row.qa_outcome);
    if (faults && o?.status === 'failed' && o.qaFault) {
      found.push(o);
      continue;
    }
    if (o?.status === 'passed' || o?.status === 'failed') break;
    if (o?.status === 'not_verified' && !CUT_SHORT.has(o.reasonCode ?? '')) found.push(o);
  }
  return found;
}

const NO_REASON = 'No reason was recorded.';

/** Why the newest run verified nothing, when it is the third in a row; else null. */
export function unverifiedInARow(projectId: string): string | null {
  const runs = unverifiedRuns(projectId);
  return runs.length < QA_UNVERIFIED_RUNS ? null : (runs[0]!.reason ?? NO_REASON);
}

/** The errors inside Agent Hub since QA last worked, one per cause, by a key for the cause. */
function hubFaults(runs: readonly FinalizeQaOutcome[]): Map<string, string> {
  const faults = new Map<string, string>();
  for (const run of runs) {
    if (!run.qaFault && !isFinalizeQaHubFault(run)) continue;
    const error = run.qaFault ?? run.reason ?? NO_REASON;
    // The same error names another run, port or file each time.
    const cause = error.replace(/\b(?=[\w-]*\d)[\w-]+\b/g, '#');
    const key = createHash('sha256').update(cause).digest('hex').slice(0, 16);
    if (!faults.has(key)) faults.set(key, error);
  }
  return faults;
}

const isRunOver = (runId: string | null): boolean => {
  if (!runId) return true;
  const row = getDb().prepare('SELECT status FROM qa_runs WHERE id = ?').get(runId) as
    | { status: string }
    | undefined;
  return row?.status !== 'queued' && row?.status !== 'running';
};

function problemsOf(project: Project): Problem[] {
  const reason = unverifiedInARow(project.id);
  const faults = hubFaults(unverifiedRuns(project.id, true));
  return [
    ...refusedQaLogins(project.id).map(
      (login): Problem => ({
        key: `login:${project.id}:${login.accountId}`,
        project,
        kind: 'login',
        login,
      }),
    ),
    ...(reason === null
      ? []
      : [{ key: `unverified:${project.id}`, project, kind: 'unverified', reason } as const]),
    ...[...faults].map(
      ([cause, error]): Problem => ({
        key: `broken:${project.id}:${cause}`,
        project,
        kind: 'broken',
        error,
      }),
    ),
  ];
}

/** What the refusal kept QA from, by the results of the run that found it. */
function effectOf(runId: string | null): string {
  const rows = runId
    ? (getDb()
        .prepare(
          `SELECT r.login_block FROM qa_results r JOIN qa_runs q ON q.id = r.run_id
             JOIN qa_plans p ON p.id = q.plan_id
            WHERE r.run_id = ? AND p.kind = 'finalize'`,
        )
        .all(runId) as Array<{ login_block: string | null }>)
    : [];
  if (rows.length === 0) return '';
  const lost = rows.filter((r) => r.login_block !== null).length;
  if (lost === 0) return 'The last change was tested with another account.';
  return lost === rows.length
    ? 'QA could not test the last change.'
    : `QA could not test ${lost} of ${rows.length} cases of the last change.`;
}

function describe(problems: readonly Problem[]): { title: string; body: string } {
  const [first] = problems;
  const { project } = first!;
  const redact = (text: string) => redactQaSecrets(text, loadQaProjectPasswords(project.id));
  if (first!.kind === 'unverified') {
    return {
      title: `QA has not tested the last ${QA_UNVERIFIED_RUNS} changes of ${project.name}`,
      body: `The last ${QA_UNVERIFIED_RUNS} Finalize QA runs ended without a result. The newest: ${clip(redact(first!.reason))}`,
    };
  }
  if (first!.kind === 'broken') {
    const errors = problems.flatMap((p) => (p.kind === 'broken' ? [clip(redact(p.error))] : []));
    return {
      title: `QA itself is broken for ${project.name}`,
      body: `An error inside Agent Hub stopped QA, so changes go untested until it is fixed. It is not about the changes. The error: ${errors.join(' Also: ')}`,
    };
  }
  const logins = problems.flatMap((p) => (p.kind === 'login' ? [p.login] : []));
  const names = logins.map((l) => `"${l.label}"`).join(', ');
  return {
    title: `QA could not sign in to ${project.name} as ${names}`,
    body: [
      clip(redact(logins[0]!.detail)),
      effectOf(logins[0]!.runId),
      `Correct or remove the test account${logins.length === 1 ? '' : 's'} in the project's Finalize settings.`,
    ]
      .filter(Boolean)
      .join(' '),
  };
}

const SETTLED = {
  title: 'QA is working again',
  body: 'The problem this was about is over: QA tested again, the test accounts were changed or signed in, or QA was turned off.',
};

export function createQaHealthAlerts(deps: QaHealthAlertDeps): { check: () => Promise<void> } {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.warn(`[qa-health] ${m}`));

  async function raise(alerts: readonly AlertRow[], problems: readonly Problem[]): Promise<void> {
    const { source_key: sourceKey } = alerts[0]!;
    const { project } = problems[0]!;
    const db = getDb();
    const viewers = new Set(deps.projectViewers(project.id));
    const admins = listMembersForOrg(getActiveOrgId())
      .filter((m) => hasAtLeastRole(m.role, 'Admin') && viewers.has(m.userId))
      .map((m) => m.userId);
    const settled = new Set([
      ...(JSON.parse(alerts[0]!.settled_users) as string[]),
      ...listUserIdsBySourceKey(sourceKey),
    ]);
    const save = () =>
      db
        .prepare('UPDATE qa_health_alerts SET settled_users = ? WHERE source_key = ?')
        .run(JSON.stringify([...settled]), sourceKey);
    // Throws when the database takes no writes. Sending then would repeat a push
    // on every check, as nothing could remember it.
    save();
    const notifyUserIds = admins.filter((id) => !settled.has(id));
    if (notifyUserIds.length > 0) {
      const { title, body } = describe(problems);
      const event = { type: QA_HEALTH_EVENT, projectId: project.id, title, message: body };
      const sent = await deps.notify({ ...event, sourceKey, notifyUserIds });
      for (const id of sent.settled) settled.add(id);
      save();
    }
    // The next check tries whoever is missing, or an admin once there is one.
    if (!admins.length || !admins.every((id) => settled.has(id))) return;
    db.prepare('UPDATE qa_health_alerts SET notified_at = ? WHERE source_key = ?').run(
      now(),
      sourceKey,
    );
  }

  function resolve(alert: AlertRow): void {
    const at = new Date(now());
    const db = getDb();
    db.prepare('UPDATE qa_health_alerts SET resolved_at = ? WHERE key = ?').run(
      at.getTime(),
      alert.key,
    );
    const others = db
      .prepare('SELECT 1 FROM qa_health_alerts WHERE source_key = ? AND resolved_at IS NULL')
      .get(alert.source_key);
    if (others) return;
    for (const { id, userId } of settleNotificationsBySourceKey(alert.source_key, SETTLED, at)) {
      deps.broadcast({
        type: 'notification_read',
        ownerUserId: userId,
        ids: [id],
        readAt: at.toISOString(),
        unreadCount: deps.countUnread(userId),
      });
    }
  }

  async function checkOnce(): Promise<void> {
    const org = currentDbHandle();
    const problems = new Map(
      deps
        .projects()
        .filter((p) => finalizeQaMode(p.finalizeQa) !== 'off')
        .flatMap(problemsOf)
        .map((p) => [p.key, p]),
    );
    const readOpen = () =>
      getDb()
        .prepare('SELECT * FROM qa_health_alerts WHERE resolved_at IS NULL')
        .all() as AlertRow[];
    for (const alert of readOpen()) if (!problems.has(alert.key)) resolve(alert);
    getDb()
      .prepare('DELETE FROM qa_health_alerts WHERE resolved_at < ?')
      .run(now() - KEEP_RESOLVED_MS);

    const open = new Set(readOpen().map((a) => a.key));
    const broken = new Set(
      [...problems.values()].filter((p) => p.kind === 'broken').map((p) => p.project.id),
    );
    const groups = new Map<string, Problem[]>();
    for (const p of problems.values()) {
      if (open.has(p.key)) continue;
      // Its run may find more, and what it could not test is known at its end.
      if (p.kind === 'login' && !isRunOver(p.login.runId)) continue;
      // Those runs are told about by their error, and this would say it again.
      if (p.kind === 'unverified' && broken.has(p.project.id)) continue;
      const group = `${p.kind}:${p.project.id}`;
      groups.set(group, [...(groups.get(group) ?? []), p]);
    }
    const insert = getDb().prepare(
      `INSERT OR REPLACE INTO qa_health_alerts (key, project_id, source_key, raised_at)
       VALUES (?, ?, ?, ?)`,
    );
    // All or none: what is found together is one notification.
    getDb().transaction(() => {
      for (const [group, found] of groups) {
        const at = now();
        const sourceKey = `qa_health:${group}:${at}`;
        for (const p of found) insert.run(p.key, p.project.id, sourceKey, at);
      }
    })();

    const bySource = new Map<string, AlertRow[]>();
    for (const alert of readOpen()) {
      if (alert.notified_at !== null) continue;
      bySource.set(alert.source_key, [...(bySource.get(alert.source_key) ?? []), alert]);
    }
    for (const [sourceKey, alerts] of bySource) {
      // Sending waits, and another organization can be active by then.
      if (getDb() !== org.db) return;
      try {
        await raise(
          alerts,
          alerts.map((a) => problems.get(a.key)!),
        );
      } catch (err) {
        log(`could not notify about ${sourceKey}: ${err instanceof Error ? err.message : err}`);
      }
    }
  }

  let running: Promise<void> | null = null;
  return {
    /** Joins a check that is still going. Never throws. */
    check() {
      running ??= checkOnce()
        .catch((err: unknown) =>
          log(`check failed: ${err instanceof Error ? err.message : String(err)}`),
        )
        .finally(() => {
          running = null;
        });
      return running;
    },
  };
}

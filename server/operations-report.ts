/**
 * The report a self-running project sends the person its automatic work reports to: what
 * shipped, what it cost, what broke and what waits for them.
 *
 * {@link createOperationsReports} looks at every project of every organization each
 * minute (`operations-reports` in `hub-jobs.ts`):
 *
 *   1. When a period is over, the report is made and stored. It covers everything since the
 *      report before it, so a Hub that was down sends one report, not one per missed period.
 *      The unique period end keeps a restart or a second look from making another.
 *   2. A model writes the summary, once (`operations-report-summary.ts`).
 *   3. The inbox item and the email go out, both to the page of that report. Whoever is the
 *      owner then gets it. While nobody can (the owner is gone), it waits for a new owner,
 *      until a newer report takes its place.
 *
 * What a report holds comes from the sections registered in
 * `operations-report-registry.ts`. It is sent whether or not the project is paused or at a
 * cap: that is when it matters most. A project without the option, or with it off, gets
 * none, and what passed while it was off is not made up for.
 */
import { isDeepStrictEqual } from 'util';
import { runInOrg } from './org-context.js';
import type { OrgDatabase } from './org-databases.js';
import { isEmailIdentifier } from './auth-validation.js';
import type { EmailMessage, EmailSendResult } from './email-sender.js';
import { listUserIdsBySourceKey } from './notifications-store.js';
import { buildReport } from './operations-report-content.js';
import { OPERATIONS_REPORT_EVENT } from './operations-report-event.js';
import {
  closeReports,
  getReport,
  insertReport,
  listReports,
  patchReport,
  readReportSettings,
  saveReportSettings,
  reportWire,
  type ReportRow,
} from './operations-report-store.js';
import {
  writeReportSummary,
  type ReportFact,
  type SummaryRunner,
} from './operations-report-summary.js';
import { autonomyOwnerProblem } from './project-autonomy-owner.js';
import { automaticWorkOwner } from './project-autonomy.js';
import { noteAutomaticWorkStops } from './project-stop-history.js';
import type { AppConfig, Project } from './types.js';
import { getUserById } from './users-store.js';
import {
  DEFAULT_REPORT_SCHEDULE,
  countText,
  lastReportBoundary,
  reportPeriod,
  reportRoute,
  reportSendTime,
  reportText,
  type OperationsReportWire,
} from '../shared/utils/operationsReport.js';

export const OPERATIONS_REPORTS_CRON = '* * * * *';

const DAY_MS = 86_400_000;
const EMAIL_TRIES = 3;
const EMAIL_RETRY_MS = 10 * 60_000;

export interface OperationsReportDeps {
  cfg: AppConfig;
  orgs: () => OrgDatabase[];
  /** The stored projects of any organization. */
  projectsIn: (orgId: string) => readonly Project[];
  /** The notification fan-out, for the organization the call is pinned to. */
  notify: (event: Record<string, unknown>) => Promise<{ settled: string[] }>;
  /** Told instead of the owner on an install with no sign-in, where none is stored. */
  projectViewers: (projectId: string) => string[];
  sendEmail: (message: EmailMessage) => Promise<EmailSendResult>;
  /** Where people reach this Hub, for the link in the email. */
  publicUrl: () => string | null;
  runModel?: SummaryRunner;
  now?: () => number;
}

const warn = (projectId: string, what: string, err: unknown): void =>
  console.error(`[operations-report] ${projectId}: ${what} failed:`, err);

/** Off: periods that end now are covered, so turning it on again sends none of them. */
function skipPeriods(project: Project, now: number): void {
  const settings = readReportSettings(project.id);
  if (!settings) return;
  const coveredTo = lastReportBoundary(settings.schedule, now);
  if (coveredTo > settings.coveredTo) saveReportSettings(project.id, { ...settings, coveredTo });
  closeReports(project.id, now);
}

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The email of a report. `base` is where people reach the Hub, or null. */
export function reportEmail(
  project: Pick<Project, 'name'>,
  report: OperationsReportWire,
  base: string | null,
): Pick<EmailMessage, 'subject' | 'text' | 'html'> {
  const url = base && `${base.replace(/\/+$/, '')}/${reportRoute(report.projectId, report.id)}`;
  const title = `${project.name}: ${reportPeriod(report)}`;
  const body = reportText(report);
  const link = url
    ? `Open the report: ${url}`
    : 'Open Reports in the pages of the project to see it in Agent Hub.';
  return {
    subject: `Operations report for ${title}`.replace(/[\r\n]+/g, ' '),
    text: [title, link, body].join('\n\n'),
    html: [
      `<h2>${escapeHtml(title)}</h2>`,
      url
        ? `<p><a href="${escapeHtml(url)}">Open the report</a></p>`
        : `<p>${escapeHtml(link)}</p>`,
      `<div style="white-space:pre-wrap;font-family:sans-serif">${escapeHtml(body)}</div>`,
    ].join('\n'),
  };
}

export function createOperationsReports(deps: OperationsReportDeps): { tick: () => Promise<void> } {
  const clock = deps.now ?? (() => Date.now());

  /**
   * The project as it is stored now, or null while it has no reports. People change it
   * while a look waits for a section, the model or the mail, and one of an organization
   * that is not active is a copy from its file. So nothing read before an await decides
   * what is done after it: ask this, and the store, again.
   */
  const reportedProject = (orgId: string, projectId: string): Project | null =>
    deps.projectsIn(orgId).find((p) => p.id === projectId && p.autonomy?.enabled) ?? null;

  /** Makes the report whose period is over, if there is one. */
  async function makeDueReport(orgId: string, projectId: string): Promise<void> {
    const project = reportedProject(orgId, projectId);
    if (!project) return;
    const now = clock();
    const settings = readReportSettings(projectId);
    if (!settings) {
      // First seen now: the first report begins with today.
      const today = Math.floor(now / DAY_MS) * DAY_MS;
      saveReportSettings(projectId, {
        ...{ schedule: DEFAULT_REPORT_SCHEDULE, coveredTo: today, changedAt: now },
      });
      return;
    }
    const { schedule, coveredTo: from, changedAt } = settings;
    const to = lastReportBoundary(schedule, now);
    if (to <= from || reportSendTime(schedule, to) <= changedAt) return;
    const built = await buildReport({ project, orgId, from, to, now });
    // With another schedule the next look works out anew whether a report is due.
    const same = isDeepStrictEqual(readReportSettings(projectId), settings);
    if (!same || !reportedProject(orgId, projectId)) return;
    insertReport({ projectId, from, to, now, ...built }, settings);
  }

  async function summarize(project: Project, row: ReportRow): Promise<void> {
    if (row.summary_state === 'writing') {
      patchReport(row.id, { summary_state: 'failed' });
      return;
    }
    if (row.summary_state !== 'pending') return;
    patchReport(row.id, { summary_state: 'writing' });
    const facts = JSON.parse(row.facts) as ReportFact[];
    const result = await writeReportSummary(project, facts, { cfg: deps.cfg, run: deps.runModel });
    patchReport(row.id, {
      summary_state: result.state,
      summary: result.state === 'written' ? result.summary : null,
    });
  }

  async function sendInboxItem(project: Project, row: ReportRow): Promise<void> {
    if (row.told_at !== null) return;
    const report = reportWire(row);
    const owner = automaticWorkOwner(project);
    const addressed = owner ? [owner] : deps.projectViewers(project.id);
    const sourceKey = `${OPERATIONS_REPORT_EVENT}:${row.id}`;
    const settled = new Set([
      ...(JSON.parse(row.settled_users) as string[]),
      ...listUserIdsBySourceKey(sourceKey),
    ]);
    const waiting = report.content.waiting.length;
    const missing = addressed.filter((userId) => !settled.has(userId));
    if (missing.length > 0) {
      const sent = await deps.notify({
        type: OPERATIONS_REPORT_EVENT,
        projectId: project.id,
        reportId: row.id,
        title: `${project.name}: report for ${reportPeriod(report)}`,
        message: `${waiting > 0 ? `${countText(waiting, 'thing')} waiting for you. ` : ''}${row.headline}`,
        sourceKey,
        notifyUserIds: missing,
      });
      for (const userId of sent.settled) settled.add(userId);
    }
    const told = addressed.length > 0 && addressed.every((userId) => settled.has(userId));
    patchReport(row.id, {
      settled_users: JSON.stringify([...settled]),
      // Never back to null: the report may have been closed while this was sent.
      ...(told && { told_at: clock() }),
    });
  }

  async function sendReportEmail(project: Project, row: ReportRow): Promise<void> {
    if (row.email_state === 'sending') {
      patchReport(row.id, { email_state: 'unknown' });
      return;
    }
    if (row.email_state !== 'pending' || row.email_retry_at > clock()) return;
    const to = getUserById(automaticWorkOwner(project) ?? '')?.username;
    if (!to || !isEmailIdentifier(to)) {
      patchReport(row.id, { email_state: 'no_address' });
      return;
    }
    const tries = row.email_tries + 1;
    patchReport(row.id, { email_state: 'sending', email_tries: tries });
    const message = { to, ...reportEmail(project, reportWire(row), deps.publicUrl()) };
    const { sent, reason } = await deps
      .sendEmail(message)
      .catch((): EmailSendResult => ({ sent: false, reason: 'send_failed' }));
    if (sent) patchReport(row.id, { email_state: 'sent' });
    else if (reason === 'smtp_not_configured') {
      patchReport(row.id, { email_state: 'not_configured' });
    } else if (
      tries >= EMAIL_TRIES ||
      // Closed while this was sent, so there is no other try.
      getReport(row.project_id, row.id)?.email_state !== 'sending'
    ) {
      patchReport(row.id, { email_state: 'failed' });
    } else {
      patchReport(row.id, {
        ...{ email_state: 'pending', email_retry_at: clock() + tries * EMAIL_RETRY_MS },
      });
    }
  }

  async function finish(orgId: string, projectId: string): Promise<void> {
    const [newest] = listReports(projectId, 1);
    if (!newest) return;
    closeReports(projectId, clock(), newest.id);
    const open =
      newest.told_at === null ||
      ['pending', 'sending'].includes(newest.email_state) ||
      ['pending', 'writing'].includes(newest.summary_state);
    if (!open) return;
    for (const step of [summarize, sendInboxItem, sendReportEmail]) {
      const project = reportedProject(orgId, projectId);
      const row = getReport(projectId, newest.id);
      if (!project || !row) return;
      if (step !== summarize && autonomyOwnerProblem(project, automaticWorkOwner(project))) return;
      await step(project, row).catch((err: unknown) => warn(projectId, step.name, err));
    }
  }

  async function lookAtOrg(orgId: string): Promise<void> {
    for (const { id } of deps.projectsIn(orgId).filter((p) => p.autonomy)) {
      try {
        await makeDueReport(orgId, id);
        await finish(orgId, id);
      } catch (err) {
        warn(id, 'the report', err);
      }
    }
  }

  const eachOrg = (work: (orgId: string) => void | Promise<void>): Array<void | Promise<void>> =>
    deps
      .orgs()
      .flatMap(({ orgId, handle }) =>
        handle ? [runInOrg({ orgId, handle }, () => work(orgId))] : [],
      );

  /** At once for all, so that a slow report delays nobody's history. */
  function note(orgId: string): void {
    for (const project of deps.projectsIn(orgId).filter((p) => p.autonomy)) {
      try {
        noteAutomaticWorkStops(project, clock());
        if (!project.autonomy!.enabled) skipPeriods(project, clock());
      } catch (err) {
        warn(project.id, 'the history', err);
      }
    }
  }

  let running: Promise<void> | null = null;
  return {
    /** Joins a look that is still going. Never throws. */
    tick() {
      try {
        void eachOrg(note);
        running ??= Promise.all(eachOrg(lookAtOrg))
          .then(() => {})
          .catch((err: unknown) => console.error('[operations-report] the look failed:', err))
          .finally(() => {
            running = null;
          });
      } catch (err) {
        console.error('[operations-report] the look failed:', err);
      }
      return running ?? Promise.resolve();
    },
  };
}

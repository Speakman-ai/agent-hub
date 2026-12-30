/**
 * The project "Night Kiosk", whose production signals show every state: cards
 * that wait for a person, one with a session, one seen several times, one that
 * came back after it was done, and one held back for each reason.
 *
 * Filed through `fileSignalCard`, its log issues from errors in the project's logs.
 * One of those issues spikes, and its card has no session. Two were dealt with
 * before most of their errors came: one was ignored before it had a card, the
 * other was resolved in the release that still has the error. Four more were
 * reported again with a total that is not new. Three were resolved with their
 * card done, and then had more errors that name the same commit in another way.
 *
 * Its sessions are created without starting an agent, and a second Hub starts
 * none by itself, so the held ones stay held.
 */
import { getStmts } from '../db.js';
import type { AssignCardDeps } from '../kanban-assign.js';
import { publishLogIssueActivity } from '../logs/log-issue-activity.js';
import { resolveLogIssueSignals, startLogIssueSignals } from '../logs/log-issue-signal.js';
import { markIssueSignal, setIssueStatus } from '../logs/log-issues-store.js';
import { normalizeAhBatch } from '../logs/log-ingest.js';
import { buildRedactionConfig } from '../logs/log-redaction.js';
import { createLogSource } from '../logs/log-sources-store.js';
import { insertLogRecords } from '../logs/logs-db.js';
import { saveProjects } from '../project-model.js';
import {
  fileSignalCard,
  resolveSignal,
  type SignalCardDeps,
  type SignalEvidence,
} from '../signals/signal-cards.js';
import { currentSignal, updateSignal } from '../signals/signal-store.js';
import {
  SIGNAL_LIMITS,
  SIGNAL_LOCAL_OWNER_ID,
  signalSettings,
  type SignalHeldReason,
  type SignalSource,
} from '../../shared/utils/signals.js';
import { seedFixtureInfraAlert } from './infra-alerts.js';
import type { HubRequest } from './seed.js';
import {
  seedFixtureInvestigatedTickets,
  seedFixtureTicketConvertedAgain,
} from './support-tickets.js';

export const SIGNALS_PROJECT_ID = 'night-kiosk';
const MINUTE = 60_000;

interface SeedSignal {
  source: SignalSource;
  id: string;
  title: string;
  evidence: SignalEvidence;
}

const signal = (
  source: SignalSource,
  id: string,
  title: string,
  whatHappened: string,
  more: Partial<SignalEvidence> = {},
): SeedSignal => ({ source, id, title, evidence: { whatHappened, ...more } });

/** Errors that reach the board as they do in production: written to the logs, then filed. */
interface SeedErrors {
  type: string;
  message: string;
  frame: string;
  release?: string;
  commit?: string;
}

const PAYMENT: SeedErrors = {
  type: 'TimeoutError',
  message: 'Payment provider timed out',
  frame: 'pay (src/checkout.ts:88)',
  release: '2.14.0',
};
/** Its card waits because the payment session is the one session allowed. */
const STOCK: SeedErrors = {
  type: 'TypeError',
  message: 'Stock is null',
  frame: 'list (src/stock.ts:12)',
  release: '2.14.0',
};
const MAIL: SeedErrors = {
  type: 'SmtpError',
  message: 'Mail server refused the receipt',
  frame: 'send (src/mail.ts:31)',
  release: '2.14.0',
};
const CACHE: SeedErrors = {
  type: 'CacheError',
  message: 'Price cache could not be rebuilt',
  frame: 'rebuild (src/prices.ts:54)',
  release: '2.14.0',
};
/** Ignored before cards were filed; its errors go on, enough of them for a spike. */
const IGNORED: SeedErrors = {
  type: 'AnalyticsError',
  message: 'Analytics beacon was blocked',
  frame: 'track (src/analytics.ts:9)',
  release: '2.14.0',
};
/** Resolved with a card; the same release then has many more of its errors. */
const RESOLVED: SeedErrors = {
  type: 'PrinterError',
  message: 'Receipt printer is offline',
  frame: 'print (src/printer.ts:47)',
  release: '2.14.0',
};
/** One error an hour for eight hours, then many at once. */
const SPIKING: SeedErrors = {
  type: 'SyncError',
  message: 'Inventory sync failed',
  frame: 'sync (src/inventory.ts:20)',
  release: '2.14.1',
};
/** Reported twice with 37 errors, as when a filing is tried again. */
const SAME_TOTAL: SeedErrors = {
  type: 'CardReaderError',
  message: 'Card reader did not answer',
  frame: 'read (src/card-reader.ts:63)',
  release: '2.14.0',
};
/** Reported with 37 errors, then late with the older totals 12 and 36. */
const OLDER_TOTALS: SeedErrors = {
  type: 'OrderError',
  message: 'Order was not accepted by the kitchen',
  frame: 'submit (src/orders.ts:140)',
  release: '2.14.0',
};
/** 37 errors on a card that is done, one more in the next release on a second card. */
const NEW_TOTAL_AFTER_DONE: SeedErrors = {
  type: 'CouponError',
  message: 'Coupon could not be checked',
  frame: 'check (src/coupons.ts:26)',
  release: '2.14.0',
};
/** One error, reported twice. */
const SEEN_ONCE: SeedErrors = {
  type: 'ScannerError',
  message: 'Barcode scanner was disconnected',
  frame: 'scan (src/scanner.ts:18)',
  release: '2.14.0',
};
/** Resolved with their card in Done; `later` is how the same commit is named afterwards. */
const SAME_COMMIT: Array<{ first: SeedErrors; later: Pick<SeedErrors, 'release' | 'commit'> }> = [
  {
    first: {
      type: 'DrawerError',
      message: 'Cash drawer did not open',
      frame: 'open (src/drawer.ts:33)',
      release: '2.14.0',
      commit: '3f9c1d27ab5e84606d1f0c92b7e3a8d54c6f1b20',
    },
    later: { commit: '3f9c1d27ab5e84606d1f0c92b7e3a8d54c6f1b20' },
  },
  {
    first: {
      type: 'LoyaltyError',
      message: 'Loyalty points were not added',
      frame: 'add (src/loyalty.ts:71)',
      release: '2.14.0',
      commit: '8b27e4f0c19d3a6575e0b4d8f2c6a91e3d7f5084',
    },
    later: { release: '2.15.0', commit: '8b27e4f0c19d3a6575e0b4d8f2c6a91e3d7f5084' },
  },
  {
    first: {
      type: 'LayoutError',
      message: 'Ticket layout could not be loaded',
      frame: 'load (src/layout.ts:15)',
      commit: 'd41a7c6e905b2f38c7d6e1a4b0f95328ec7a6d13',
    },
    later: { commit: 'd41a7c6' },
  },
];

const WAITING = signal(
  'bug_report',
  'kiosk-report-1',
  'The receipt shows the wrong time',
  'The time on my receipt is one hour early.',
  { environment: 'production', reproSteps: ['Buy anything', 'Open the receipt'] },
);

const REPEATED = signal(
  'bug_report',
  'kiosk-report-2',
  'The search finds nothing after midnight',
  'Search is empty at night. It works again in the morning.',
  { environment: 'production', release: '2.14.0' },
);

const CAME_BACK = signal(
  'bug_report',
  'kiosk-report-3',
  'The language falls back to English',
  'I chose German and the next page is in English again.',
);

const CANCELLED = signal(
  'bug_report',
  'kiosk-report-4',
  'The buttons are too green',
  'Please make the buttons less green.',
);

/** Alerts whose session waits, each for another reason. */
const HELD_SESSIONS: Array<SeedSignal & { reason: SignalHeldReason; detail?: string }> = [
  {
    ...signal(
      'infra_alert',
      'kiosk-cpu',
      'CPU above 90% for 10 minutes',
      'CPUUtilization was 94.2 on kiosk-web-1.',
      { environment: 'production' },
    ),
    reason: 'project_paused',
  },
  {
    ...signal('infra_alert', 'kiosk-disk', 'Disk almost full', 'Disk use was 91% on kiosk-db-1.', {
      environment: 'production',
    }),
    reason: 'automatic_work',
    detail: 'This project reached its daily model spend cap.',
  },
  {
    ...signal(
      'infra_alert',
      'kiosk-targets',
      'Unhealthy targets',
      '2 of 3 targets are unhealthy.',
      { environment: 'production' },
    ),
    reason: 'start_failed',
    detail: 'No Claude account is connected for the session owner.',
  },
];

/** Returns false when an earlier boot added the project. */
export async function seedFixtureSignals(opts: {
  request: HubRequest;
  cwd: string;
  deps: AssignCardDeps;
  projectId?: string;
}): Promise<boolean> {
  const { request, cwd, projectId = SIGNALS_PROJECT_ID } = opts;
  const call = async (method: 'GET' | 'POST', url: string, json?: unknown) => {
    const res = await request(method, url, json === undefined ? undefined : { json });
    if (res.status >= 300) {
      throw new Error(`Preview fixture: ${method} ${url} answered ${res.status}`);
    }
    return res.body as Record<string, unknown>;
  };
  const projects = (await call('GET', '/api/projects')) as unknown as Array<{ id: string }>;
  if (projects.some((p) => p.id === projectId)) return false;

  await call('POST', '/api/projects', {
    id: projectId,
    name: 'Night Kiosk',
    cwd,
    color: '#6366f1',
  });
  await call('POST', '/api/agents', {
    ...{ id: `${projectId}-dev`, projectId, name: 'Kiosk Dev', role: 'dev' },
    engine: 'claude-code',
  });
  const me = await request('GET', '/api/auth/me');
  const userId = (me.body as { user?: { id?: unknown } | null } | null)?.user?.id;
  const project = opts.deps.findProject(projectId);
  if (!project) throw new Error('Preview fixture: the project was not created');

  // The seed may hold only the global API key, and an agent's key cannot set this.
  const sessions = { fileCards: true, autoCreateSessions: true };
  const settings = {
    ...signalSettings(null),
    sources: {
      logIssues: { ...sessions, buildLevel: 'review' as const },
      bugReports: { fileCards: true, autoCreateSessions: false, buildLevel: 'manual' as const },
      infraAlerts: { ...sessions, buildLevel: 'push' as const },
    },
    sessionOwnerUserId: typeof userId === 'string' ? userId : SIGNAL_LOCAL_OWNER_ID,
    maxSessions: 1,
    // Everything here may be filed on one day. Back to the default at the end.
    cardsPerDay: SIGNAL_LIMITS.cardsPerDay.max,
  };
  project.signals = settings;
  saveProjects();

  await call('POST', `/api/projects/${projectId}/board/columns`, { name: 'Cancelled' });
  await call('POST', `/api/projects/${projectId}/board/epics`, { name: 'Kiosk problems' });
  const board = (await call('GET', `/api/projects/${projectId}/board`)) as unknown as {
    columns: Array<{ id: string; name: string }>;
  };
  const move = (cardId: string, column: string) =>
    getStmts().moveKanbanCard.run(board.columns.find((c) => c.name === column)!.id, 0, cardId);

  const signalDepsAt = (at: number): SignalCardDeps => ({
    ...opts.deps,
    handleChat: async () => {},
    mayRun: () => true,
    now: () => at,
  });

  const file = async ({ source, id, title, evidence }: SeedSignal, minutesAgo: number) => {
    const at = Date.now() - minutesAgo * MINUTE;
    const result = await fileSignalCard(signalDepsAt(at), {
      ...{ projectId, source, sourceId: id, title },
      evidence: { ...evidence, lastSeen: at },
    });
    return result.cardId!;
  };

  const source = createLogSource(
    { projectId, name: 'kiosk-web', serviceName: 'kiosk-web', environment: 'production' },
    Date.now(),
  );
  /** The error arrives that long ago. Returns the id of its issue. */
  const logErrors = async (errors: SeedErrors, count: number, minutesAgo: number) => {
    const at = Date.now() - minutesAgo * MINUTE;
    const { records } = normalizeAhBatch(
      {
        records: Array.from({ length: count }, () => ({
          timeUnixMillis: at,
          severityText: 'ERROR',
          body: errors.message,
          attributes: {
            'exception.type': errors.type,
            'exception.stacktrace': `${errors.type}: ${errors.message}\n    at ${errors.frame}`,
          },
          resource: {
            ...(errors.release && { 'service.version': errors.release }),
            ...(errors.commit && { 'git.commit.sha': errors.commit }),
          },
        })),
      },
      {
        ...{ projectId, sourceId: source.id, nowMs: at, redaction: buildRedactionConfig() },
        ...{ defaultServiceName: 'kiosk-web', defaultEnvironment: 'production' },
      },
    );
    const signals = startLogIssueSignals(signalDepsAt(at));
    const { issues } = insertLogRecords(records, at);
    publishLogIssueActivity(issues);
    signals.stop();
    await signals.settled();
    return issues[0]!.issueId;
  };
  /** Tries the issue again without a new error, as after a filing that failed half way. */
  const reportAgain = async (issueId: string, minutesAgo: number) => {
    markIssueSignal(issueId, { pending: true });
    const signals = startLogIssueSignals(signalDepsAt(Date.now() - minutesAgo * MINUTE));
    publishLogIssueActivity([{ projectId, issueId, signal: null }]);
    signals.stop();
    await signals.settled();
  };

  project.signals = signalSettings(null);
  let ignoredIssue = '';
  for (const hours of [5, 4, 3]) ignoredIssue = await logErrors(IGNORED, 1, hours * 60);
  setIssueStatus(projectId, ignoredIssue, 'ignored', null, Date.now() - 170 * MINUTE);

  project.signals = {
    ...settings,
    sources: {
      ...settings.sources,
      logIssues: { ...sessions, autoCreateSessions: false, buildLevel: 'review' },
    },
  };
  for (let hours = 8; hours > 0; hours--) await logErrors(SPIKING, 1, hours * 60);
  await logErrors(SPIKING, 25, 2);
  await logErrors(IGNORED, 25, 15);

  let resolvedIssue = '';
  for (const hours of [5, 4, 3]) resolvedIssue = await logErrors(RESOLVED, 1, hours * 60);
  const resolvedAt = Date.now() - 170 * MINUTE;
  const resolved = setIssueStatus(projectId, resolvedIssue, 'resolved', null, resolvedAt);
  resolveLogIssueSignals(signalDepsAt(resolvedAt), [resolved!]);
  await logErrors(RESOLVED, 25, 15);

  await reportAgain(await logErrors(SAME_TOTAL, 37, 240), 120);
  await reportAgain(await logErrors(SEEN_ONCE, 1, 240), 120);
  const olderTotals = signal(
    'log_issue',
    await logErrors(OLDER_TOTALS, 37, 240),
    OLDER_TOTALS.message,
    `${OLDER_TOTALS.type}: ${OLDER_TOTALS.message}`,
  );
  for (const [count, minutesAgo] of [
    [12, 170],
    [36, 100],
  ] as const) {
    const evidence = { ...olderTotals.evidence, count };
    await file({ ...olderTotals, evidence }, minutesAgo);
  }
  const doneIssue = await logErrors(NEW_TOTAL_AFTER_DONE, 37, 240);
  move(currentSignal(projectId, 'log_issue', doneIssue)!.card_id!, 'Done');
  setIssueStatus(projectId, doneIssue, 'resolved', null, Date.now() - 200 * MINUTE);
  await logErrors({ ...NEW_TOTAL_AFTER_DONE, release: '2.15.0' }, 1, 180);
  await reportAgain(doneIssue, 100);

  for (const { first, later } of SAME_COMMIT) {
    let issueId = '';
    for (const hours of [5, 4, 3]) issueId = await logErrors(first, 1, hours * 60);
    move(currentSignal(projectId, 'log_issue', issueId)!.card_id!, 'Done');
    setIssueStatus(projectId, issueId, 'resolved', null, Date.now() - 170 * MINUTE);
    const { type, message, frame } = first;
    await logErrors({ type, message, frame, ...later }, 25, 15);
  }
  project.signals = settings;

  await logErrors(PAYMENT, 37, 200);
  await file(WAITING, 190);
  for (const minutesAgo of [260, 180, 110, 45]) await file(REPEATED, minutesAgo);
  resolveSignal(
    { ...opts.deps, mayRun: () => true },
    { projectId, source: REPEATED.source, sourceId: REPEATED.id, note: 'The report was closed.' },
  );
  move(await file(CAME_BACK, 170), 'Done');
  await file(CAME_BACK, 30);
  move(await file(CANCELLED, 160), 'Cancelled');
  await file(CANCELLED, 20);
  await logErrors(STOCK, 4, 60);
  const mailIssue = await logErrors(MAIL, 2, 60);
  for (const held of HELD_SESSIONS) await file(held, 60);
  project.signals = {
    ...settings,
    sources: {
      ...settings.sources,
      infraAlerts: { ...settings.sources.infraAlerts, autoCreateSessions: false },
    },
  };
  await seedFixtureInvestigatedTickets(projectId, opts.deps);
  await seedFixtureTicketConvertedAgain(
    projectId,
    async (ticketId) => {
      const url = `/api/projects/${projectId}/support-tickets/${ticketId}/convert`;
      const { card } = (await call('POST', url, {})) as { card: { id: string } };
      return { cardId: card.id };
    },
    (cardId) => move(cardId, 'Done'),
  );
  await seedFixtureInfraAlert(projectId, { ...opts.deps, handleChat: async () => {} });
  project.signals = settings;
  for (const { source, id, reason, detail } of HELD_SESSIONS) {
    const row = currentSignal(projectId, source, id)!;
    updateSignal(row.id, { held_reason: reason, held_detail: detail ?? null });
  }
  updateSignal(currentSignal(projectId, 'log_issue', mailIssue)!.id, {
    held_reason: 'missing_owner',
  });
  project.signals = { ...settings, cardsPerDay: 1 };
  // At the time of the last card, so that it counts on the same UTC day.
  await logErrors(CACHE, 12, 30);
  project.signals = { ...settings, cardsPerDay: SIGNAL_LIMITS.cardsPerDay.default };
  saveProjects();
  return true;
}

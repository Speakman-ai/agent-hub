/**
 * The project "Night Kiosk", whose production signals show every state: cards
 * that wait for a person, one with a session, one seen several times, one that
 * came back after it was done, and one held back for each reason.
 *
 * Filed through `fileSignalCard`. Its sessions are created without starting an
 * agent, and a second Hub starts none by itself, so the held ones stay held.
 */
import { getStmts } from '../db.js';
import type { AssignCardDeps } from '../kanban-assign.js';
import { saveProjects } from '../project-model.js';
import {
  fileSignalCard,
  resolveSignal,
  type SignalCardDeps,
  type SignalEvidence,
} from '../signals/signal-cards.js';
import { currentSignal, updateSignal } from '../signals/signal-store.js';
import {
  SIGNAL_LOCAL_OWNER_ID,
  signalSettings,
  type SignalHeldReason,
  type SignalSource,
} from '../../shared/utils/signals.js';
import { seedFixtureInfraAlert } from './infra-alerts.js';
import type { HubRequest } from './seed.js';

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

const WITH_SESSION = signal(
  'log_issue',
  'kiosk-payment-timeout',
  'Payment provider timed out',
  'TimeoutError: no answer from the payment provider after 30000 ms\n    at pay (src/checkout.ts:88)',
  {
    environment: 'production',
    release: '2.14.0',
    count: 37,
    samples: ['POST /checkout/pay 504 30012ms', 'POST /checkout/pay 504 30007ms'],
    reproSteps: ['Put one item in the basket', 'Pay by card', 'Wait 30 seconds'],
    seedData: 'A basket with one item, and a payment provider that does not answer.',
  },
);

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

/** Cards whose session waits, each for another reason. */
const HELD_SESSIONS: Array<SeedSignal & { reason: SignalHeldReason; detail?: string }> = [
  {
    ...signal(
      'log_issue',
      'kiosk-stock-null',
      'Stock is null',
      'TypeError: stock is null\n    at list (src/stock.ts:12)',
    ),
    reason: 'session_limit',
  },
  {
    ...signal(
      'log_issue',
      'kiosk-mail-refused',
      'Mail server refused the receipt',
      'SMTP 550: mailbox unavailable',
    ),
    reason: 'missing_owner',
  },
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

const PAST_LIMIT = signal(
  'log_issue',
  'kiosk-cache-miss',
  'Cache rebuilt on every request',
  'Warning: the price cache was rebuilt 1200 times in 5 minutes.',
);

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
  };
  project.signals = settings;
  saveProjects();

  await call('POST', `/api/projects/${projectId}/board/columns`, { name: 'Cancelled' });
  const board = (await call('GET', `/api/projects/${projectId}/board`)) as unknown as {
    columns: Array<{ id: string; name: string }>;
  };
  const move = (cardId: string, column: string) =>
    getStmts().moveKanbanCard.run(board.columns.find((c) => c.name === column)!.id, 0, cardId);

  const file = async ({ source, id, title, evidence }: SeedSignal, minutesAgo: number) => {
    const at = Date.now() - minutesAgo * MINUTE;
    const deps: SignalCardDeps = {
      ...opts.deps,
      handleChat: async () => {},
      mayRun: () => true,
      now: () => at,
    };
    const result = await fileSignalCard(deps, {
      ...{ projectId, source, sourceId: id, title },
      evidence: { ...evidence, lastSeen: at },
    });
    return result.cardId!;
  };

  await file(WITH_SESSION, 200);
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
  for (const held of HELD_SESSIONS) await file(held, 60);
  project.signals = {
    ...settings,
    sources: {
      ...settings.sources,
      infraAlerts: { ...settings.sources.infraAlerts, autoCreateSessions: false },
    },
  };
  await seedFixtureInfraAlert(projectId, { ...opts.deps, handleChat: async () => {} });
  project.signals = settings;
  for (const { source, id, reason, detail } of HELD_SESSIONS) {
    const row = currentSignal(projectId, source, id)!;
    updateSignal(row.id, { held_reason: reason, held_detail: detail ?? null });
  }
  project.signals = { ...settings, cardsPerDay: 1 };
  // At the time of the last card, so that it counts on the same UTC day.
  await file(PAST_LIMIT, 30);
  project.signals = settings;
  saveProjects();
  return true;
}

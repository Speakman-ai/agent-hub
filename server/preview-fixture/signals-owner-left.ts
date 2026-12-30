/**
 * The project "Day Kiosk": the session owner of its production signals is no
 * longer a member, so its infra alerts have cards and no sessions. It has more
 * bug reports than the first page of the Signals list shows.
 */
import { randomUUID } from 'node:crypto';
import { isLocalBundledServer } from '../local-mode.js';
import { saveProjects } from '../project-model.js';
import { fileSignalCard, type SignalCardDeps } from '../signals/signal-cards.js';
import { createUser, getUserByUsername } from '../users-store.js';
import { signalSettings } from '../../shared/utils/signals.js';
import type { HubRequest } from './seed.js';

export const OWNER_LEFT_PROJECT_ID = 'day-kiosk';
const FORMER_OWNER = 'former-lead@example.com';
const REPORTS = 24;
const MINUTE = 60_000;

/** An account without a membership. A Hub without accounts has nobody to name. */
function formerOwnerId(): string {
  if (isLocalBundledServer()) return 'former-lead';
  const known = getUserByUsername(FORMER_OWNER);
  // Not a hash, so no password opens it.
  return (known ?? createUser({ username: FORMER_OWNER, passwordHash: randomUUID() })).id;
}

/** Returns false when an earlier boot added the project. */
export async function seedFixtureSignalsOwnerLeft(opts: {
  request: HubRequest;
  cwd: string;
  deps: SignalCardDeps;
  projectId?: string;
}): Promise<boolean> {
  const { request, cwd, projectId = OWNER_LEFT_PROJECT_ID } = opts;
  if (opts.deps.findProject(projectId)) return false;
  const res = await request('POST', '/api/projects', {
    json: { id: projectId, name: 'Day Kiosk', cwd, color: '#f59e0b' },
  });
  const project = opts.deps.findProject(projectId);
  if (res.status >= 300 || !project) {
    throw new Error(`Preview fixture: creating ${projectId} answered ${res.status}`);
  }

  const settings = signalSettings(null);
  settings.sources.bugReports.fileCards = true;
  settings.sources.infraAlerts = {
    fileCards: true,
    autoCreateSessions: true,
    buildLevel: 'review',
  };
  settings.sessionOwnerUserId = formerOwnerId();
  settings.cardsPerDay = 200;
  project.signals = settings;
  saveProjects();

  const file = (source: 'bug_report' | 'infra_alert', id: string, title: string, ago: number) => {
    const at = Date.now() - ago * MINUTE;
    return fileSignalCard(
      { ...opts.deps, mayRun: () => true, now: () => at },
      { projectId, source, sourceId: id, title, evidence: { whatHappened: title, lastSeen: at } },
    );
  };
  for (let n = REPORTS; n > 0; n--) {
    await file('bug_report', `day-report-${n}`, `Kiosk ${n} shows no opening hours`, n * 10);
  }
  await file('infra_alert', 'day-memory', 'Memory above 85%', 5);
  await file('infra_alert', 'day-queue', 'Order queue is not draining', 3);
  return true;
}

/**
 * What the Sources page shows, on projects of their own. Each has the same two days of a
 * made-up request log (`visit-log.ts`), counted by the edge's real counter:
 *
 *   - `SOURCES_PROJECT`: with an operations report whose week has both days;
 *   - `SOURCES_PRIVATE_PROJECT`: only its members can open it;
 *   - `SOURCES_PLANNED_PROJECT`: its product owner plans an epic after the boot, and gets
 *     the figures (`product-owner.ts`).
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { FEATURE_MAP_RELATIVE_PATH } from '../feature-map.js';
import { listReports, saveReportSettings } from '../operations-report-store.js';
import { getActiveOrgId } from '../orgs.js';
import { ensureAddressLabel } from '../preview/production-domains-store.js';
import { readSignUpPage } from '../project-acquisition.js';
import { getVisitApp, recordVisitBatch, saveSignUpPage } from '../project-acquisition-store.js';
import type { BroadcastFn, Project } from '../types.js';
import { createVisitCounter } from '../visit-counter/visit-counter.js';
import {
  DEFAULT_REPORT_SCHEDULE,
  lastReportBoundary,
} from '../../shared/utils/operationsReport.js';
import { reporterOf } from './operations-reports.js';
import { LOG_SIGN_UP, visitLog } from './visit-log.js';

export const SOURCES_PROJECT = 'self-running-sources';
export const SOURCES_PRIVATE_PROJECT = 'self-running-sources-private';
export const SOURCES_PLANNED_PROJECT = 'self-running-next-sources';

const DAY = 86_400_000;
const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Both are in the newest finished report week. */
export function sourceDays(now = Date.now()): { earlier: string; later: string } {
  const end = lastReportBoundary(DEFAULT_REPORT_SCHEDULE, now);
  return { earlier: utcDay(end - 4 * DAY), later: utcDay(end - 2 * DAY) };
}

/** Before the repository is hosted. */
export function commitSignUpPage(cwd: string): void {
  const file = path.join(cwd, FEATURE_MAP_RELATIVE_PATH);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    [
      'version: 1',
      'features:',
      '  - id: sign-up',
      '    name: Sign up',
      `    route: ${LOG_SIGN_UP}`,
      '    signUp: true',
      '    steps: [Open the page and enter an email address]',
      '    proof: [The start page greets the new user]',
      '',
    ].join('\n'),
  );
  const who = ['-c', 'user.name=Agent Hub Preview', '-c', 'user.email=preview@example.com'];
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git('add', FEATURE_MAP_RELATIVE_PATH);
  git(...who, 'commit', '-q', '-m', 'Say which page is the sign-up page');
}

/** Once. Nothing is counted in a preview itself: it has no edge. */
export async function seedVisitorSources(
  project: Project,
  broadcast: BroadcastFn,
  now = Date.now(),
): Promise<void> {
  const orgId = getActiveOrgId();
  const key = { orgId, projectId: project.id };
  if (!getVisitApp(key)?.countedUntil) {
    const page = await readSignUpPage(project);
    if (!page?.path) throw new Error(`Preview fixture: ${project.id} has no sign-up page`);
    saveSignUpPage(key, page);
    ensureAddressLabel(key, now);
    const counter = createVisitCounter();
    visitLog({ org: orgId, project: project.id }, sourceDays(now)).forEach(counter.line);
    recordVisitBatch({ id: randomUUID(), ...counter.take() }, now);
  }
  if (project.id !== SOURCES_PROJECT || listReports(project.id, 1).length > 0) return;
  const coveredTo = lastReportBoundary(DEFAULT_REPORT_SCHEDULE, now) - 7 * DAY;
  saveReportSettings(project.id, {
    ...{ schedule: DEFAULT_REPORT_SCHEDULE, coveredTo, changedAt: coveredTo },
  });
  await reporterOf(project.id, broadcast, { now: () => now }).tick();
  if (listReports(project.id, 1).length !== 1) {
    throw new Error(`Preview fixture: ${project.id} did not get its report`);
  }
}

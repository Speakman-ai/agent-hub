/**
 * What the Sources page shows, on projects of their own. Each has the same two days of a
 * made-up request log (`visit-log.ts`), counted by the edge's real counter:
 *
 *   - `SOURCES_PROJECT`: with an operations report whose week has both days;
 *   - `SOURCES_PRIVATE_PROJECT`: only its members can open it;
 *   - `SOURCES_PLANNED_PROJECT`: its product owner plans an epic after the boot, and gets
 *     the figures (`product-owner.ts`).
 *
 * `SIGN_UP_PROJECTS` have a few visits each, and goals that are measured by them: visits
 * from before the sign-up page was declared, visits none of which reached it, and visits
 * that are all older than the week the measures cover. Three more have visits from before
 * and after it was declared, an epic that was measured by sign-ups from before it, and an
 * operations report whose days are all from before it.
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
import { LOG_DOMAIN, LOG_SIGN_UP, logLine, visitLog } from './visit-log.js';

export const SOURCES_PROJECT = 'self-running-sources';
export const SOURCES_PRIVATE_PROJECT = 'self-running-sources-private';
export const SOURCES_PLANNED_PROJECT = 'self-running-next-sources';

export const SIGN_UP_PROJECTS = {
  unmeasured: 'self-running-sign-ups-unmeasured',
  none: 'self-running-sign-ups-none',
  quiet: 'self-running-sign-ups-quiet',
  partly: 'self-running-sign-ups-partly',
  judged: 'self-running-next-unmeasured',
  reported: 'self-running-sign-ups-reported',
} as const;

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

interface Visits {
  /** Days ago. */
  ago: number;
  from: string;
  count: number;
  /** How many reach the sign-up page. Null: it was not declared yet. */
  signUps: number | null;
}

/** Oldest day first: the counter never goes back to an earlier one. */
const SIGN_UP_VISITS: Record<string, readonly Visits[]> = {
  [SIGN_UP_PROJECTS.unmeasured]: [
    { ago: 2, from: 'news.example', count: 3, signUps: null },
    { ago: 1, from: 'news.example', count: 4, signUps: null },
  ],
  [SIGN_UP_PROJECTS.none]: [
    { ago: 2, from: 'news.example', count: 3, signUps: 0 },
    { ago: 1, from: 'news.example', count: 4, signUps: 0 },
  ],
  [SIGN_UP_PROJECTS.quiet]: [
    { ago: 14, from: 'news.example', count: 3, signUps: 0 },
    { ago: 12, from: 'news.example', count: 4, signUps: 0 },
  ],
  [SIGN_UP_PROJECTS.partly]: [
    { ago: 3, from: 'news.example', count: 3, signUps: null },
    { ago: 1, from: 'news.example', count: 4, signUps: 1 },
    { ago: 1, from: 'forum.example', count: 2, signUps: 1 },
  ],
  // The first is in the week before the epic in `product-owner.ts` started, the second in
  // the week of the value that was read after it shipped.
  [SIGN_UP_PROJECTS.judged]: [
    { ago: 18, from: 'news.example', count: 5, signUps: null },
    { ago: 8, from: 'news.example', count: 6, signUps: 2 },
  ],
};

function fewVisits(
  app: { org: string; project: string },
  visits: readonly Visits[],
  now: number,
): string[] {
  return visits.flatMap(({ ago, from, count, signUps }, n) => {
    const nine = Date.parse(`${utcDay(now - ago * DAY)}T09:00:00Z`) + n * 60 * 60_000;
    return Array.from({ length: count }, (_, i) => {
      const at = nine + i * 2 * 60_000;
      const who = {
        ip: `198.51.100.${n * 20 + i + 1}`,
        signUp: signUps === null ? '' : LOG_SIGN_UP,
      };
      const lines = [logLine(app, { ...who, at, referrer: `https://${from}/front` })];
      if (i < (signUps ?? 0)) {
        const referrer = `https://${LOG_DOMAIN}/`;
        lines.push(logLine(app, { ...who, at: at + 60_000, uri: LOG_SIGN_UP, referrer }));
      }
      return lines;
    }).flat();
  });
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
    const app = { org: orgId, project: project.id };
    const { earlier, later } = sourceDays(now);
    const daysAgo = (day: string) => (Date.parse(utcDay(now)) - Date.parse(day)) / DAY;
    const few =
      project.id === SIGN_UP_PROJECTS.reported
        ? [earlier, later].map((day, i) => ({
            ...{ ago: daysAgo(day), from: 'news.example', count: 3 + i, signUps: null },
          }))
        : SIGN_UP_VISITS[project.id];
    (few ? fewVisits(app, few, now) : visitLog(app, { earlier, later })).forEach(counter.line);
    recordVisitBatch({ id: randomUUID(), ...counter.take() }, now);
  }
  const reported: string[] = [SOURCES_PROJECT, SIGN_UP_PROJECTS.reported];
  if (!reported.includes(project.id) || listReports(project.id, 1).length > 0) return;
  const coveredTo = lastReportBoundary(DEFAULT_REPORT_SCHEDULE, now) - 7 * DAY;
  saveReportSettings(project.id, {
    ...{ schedule: DEFAULT_REPORT_SCHEDULE, coveredTo, changedAt: coveredTo },
  });
  await reporterOf(project.id, broadcast, { now: () => now }).tick();
  if (listReports(project.id, 1).length !== 1) {
    throw new Error(`Preview fixture: ${project.id} did not get its report`);
  }
}

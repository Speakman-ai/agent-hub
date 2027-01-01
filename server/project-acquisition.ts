/**
 * Where the visitors of a self-running project's app come from. The production edge
 * counts (`visit-counter/`) and reports the counts; `docs/deployment/visitor-sources.md`
 * says how, and what is never stored. For other modules:
 *   - {@link projectAcquisition}: visits and sign-ups by source over a range of UTC days,
 *     keyed by source, so that a campaign can be found again by its tag
 *   - {@link syncSignUpPages}: tells the edge which page of an app is its sign-up page
 */
import {
  FEATURE_MAP_MAX_BYTES,
  FEATURE_MAP_RELATIVE_PATH,
  parseFeatureMap,
} from './feature-map.js';
import { worktreeGitRunner } from './finalize/base-drift.js';
import { defaultBranchCommit } from './finalize/qa-setup.js';
import { runInOrg } from './org-context.js';
import type { OrgDatabase } from './org-databases.js';
import { getActiveOrgId } from './orgs.js';
import {
  deleteOldVisits,
  getVisitApp,
  landingCounts,
  saveSignUpPage,
  sourceCounts,
  type StoredSourceCount,
} from './project-acquisition-store.js';
import type { Project } from './types.js';
import type {
  ProjectAcquisitionWire,
  SourceFigures,
  SourceTotals,
} from '../shared/utils/projectAcquisition.js';

/** Every five minutes, which is how often the edge reports. */
export const VISITOR_SOURCES_CRON = '*/5 * * * *';
/**
 * A referrer or landing page with fewer visits than this on a day is not named: its one
 * visitor could be known by it. The app's own campaigns always are, since their links are
 * public by design and say nothing of who followed them.
 */
export const MIN_NAMED_VISITS = 2;

const NOT_LOOKED_UP = 'Agent Hub has not looked for the sign-up page yet.';

/** Sign-ups are unknown when they are for any of the rows: the known part alone is too low. */
const totalOf = (rows: readonly SourceTotals[]): SourceTotals => ({
  visits: rows.reduce((n, r) => n + r.visits, 0),
  signUps: rows.reduce<number | null>(
    (n, r) => (n === null || r.signUps === null ? null : n + r.signUps),
    0,
  ),
});

const keyOf = ({ kind, name }: Pick<StoredSourceCount, 'kind' | 'name'>): string =>
  name ? `${kind}:${name}` : kind;

/** One row per source, most visits first. */
function bySource(rows: ReadonlyArray<Omit<SourceFigures, 'key'>>): SourceFigures[] {
  const sources = new Map<string, SourceFigures>();
  for (const { kind, name, visits, signUps } of rows) {
    const key = keyOf({ kind, name });
    const known = sources.get(key);
    if (known) Object.assign(known, totalOf([known, { visits, signUps }]));
    else sources.set(key, { key, kind, name, visits, signUps });
  }
  return [...sources.values()].sort((a, b) => b.visits - a.visits || (a.key < b.key ? -1 : 1));
}

/** Null for a project created without the self-running option. */
export function projectAcquisition(
  project: Pick<Project, 'id' | 'autonomy'>,
  { from, to }: { from: string; to: string },
  orgId = getActiveOrgId(),
): ProjectAcquisitionWire | null {
  if (!project.autonomy) return null;
  const key = { orgId, projectId: project.id };
  const app = getVisitApp(key);
  const rows = sourceCounts(key, from, to).map((row) =>
    row.kind === 'referrer' && row.visits < MIN_NAMED_VISITS
      ? { ...row, kind: 'other' as const, name: '' }
      : row,
  );
  const pages = new Map<string, number>();
  for (const { page, visits } of landingCounts(key, from, to)) {
    const shown = visits < MIN_NAMED_VISITS ? '' : page;
    pages.set(shown, (pages.get(shown) ?? 0) + visits);
  }
  return {
    projectId: project.id,
    from,
    to,
    signUpPage: {
      path: app?.signUpPath ?? null,
      problem: app?.signUpPath ? null : (app?.signUpProblem ?? NOT_LOOKED_UP),
    },
    countedUntil: app?.countedUntil ? new Date(app.countedUntil).toISOString() : null,
    totals: rows.length > 0 || app?.signUpPath ? totalOf(rows) : { visits: 0, signUps: null },
    sources: bySource(rows),
    days: [...new Set(rows.map((r) => r.day))]
      .sort()
      .reverse()
      .map((day) => {
        const sources = bySource(rows.filter((r) => r.day === day));
        return { day, ...totalOf(sources), sources };
      }),
    landingPages: [...pages]
      .map(([page, visits]) => ({ page, visits }))
      .sort((a, b) => b.visits - a.visits || (a.page < b.page ? -1 : 1)),
  };
}

/** What the feature map says of the sign-up page. Null: it cannot be read now. */
export async function readSignUpPage(
  project: Project,
): Promise<{ path: string | null; problem: string | null } | null> {
  const none = (problem: string) => ({ path: null, problem });
  const commit = await defaultBranchCommit(project);
  if (!commit) return none('The project has no repository that Agent Hub can read.');
  const git = worktreeGitRunner(commit.repoPath);
  const listed = await git(['ls-tree', '-l', commit.headSha, '--', FEATURE_MAP_RELATIVE_PATH]);
  const [, sha, size] = /^100\d+ blob ([0-9a-f]+) +(\d+)\t/.exec(listed) ?? [];
  const undeclared = none(
    `No feature in ${FEATURE_MAP_RELATIVE_PATH} is marked with signUp: true.`,
  );
  if (!sha) return undeclared;
  if (Number(size) > FEATURE_MAP_MAX_BYTES) return null;
  const parsed = parseFeatureMap(await git(['cat-file', 'blob', sha]));
  if (!parsed.ok) return null;
  const route = parsed.map.features.find((f) => f.signUp)?.route;
  if (!route) return undeclared;
  // What follows a # never reaches a server, a parameter stands for many pages, and
  // without its query the route would be another page.
  return /^\/[A-Za-z0-9._~/-]{0,200}$/.test(route)
    ? { path: route, problem: null }
    : none(
        'The address of the sign-up page has a #, a ? or a parameter in it, so its visits cannot be told apart.',
      );
}

export interface SignUpPageDeps {
  orgs: () => OrgDatabase[];
  projectsIn: (orgId: string) => readonly Project[];
  read?: typeof readSignUpPage;
}

/**
 * Look up the sign-up page of every self-running project and delete counts that are too
 * old. A feature map that cannot be read now changes nothing. The edge gets a new page
 * with its next configuration.
 */
export async function syncSignUpPages(deps: SignUpPageDeps, now = Date.now()): Promise<void> {
  deleteOldVisits(now);
  for (const { orgId, handle } of deps.orgs()) {
    if (!handle) continue;
    await runInOrg({ orgId, handle }, async () => {
      for (const project of deps.projectsIn(orgId)) {
        if (!project.autonomy) continue;
        try {
          const page = await (deps.read ?? readSignUpPage)(project);
          if (page) saveSignUpPage({ orgId, projectId: project.id }, page);
        } catch (err) {
          console.error(`[visitor-sources] no sign-up page for ${project.id} now:`, err);
        }
      }
    });
  }
}

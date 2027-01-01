/**
 * Projects whose live site the outreach check looks at after a deploy by hand, each with one
 * site of its own (`outreach-site-check.ts`):
 *
 *   - `description`: its landing page has no description;
 *   - `complete`: everything is there, also an example page with the "Made with" link and a
 *     page to invite others, which its feature map names;
 *   - `walled`: its landing page asks for a sign-in;
 *   - `unlisted`: its sitemap does not list the landing page;
 *   - `blocked`: its robots file blocks the landing page;
 *   - `repaired`: its landing page has no description until its second deploy succeeded;
 *   - `robots_grows`: a short robots file blocks the landing page. From its second deploy on
 *     the file is longer than the check reads, and blocks Googlebot after that;
 *   - `robots_then_description`: the same, and from its second deploy on its landing page has
 *     no description;
 *   - `noindex_late`: like `robots_grows` with a `noindex` of the landing page;
 *   - `late_title`: the title and description come after what the check reads;
 *   - `long_robots`: the robots file blocks Googlebot after what the check reads;
 *   - `switching`: its landing page has no description, and its visitors are being moved to
 *     a newer version for good, so nothing may be recorded.
 *
 * None but the last was deployed yet. No site is asked: `security.ts` puts {@link outreachAnswer} before
 * its own stand-ins. The job belongs to the live Hub, so the preview runs it for these only.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { currentDbHandle, getDb } from '../db.js';
import { getDeploySettings, saveDeploySettings } from '../deploy/deploy-settings-store.js';
import {
  createDeployment,
  ensureDeploymentEnvironment,
  setEnvironmentCurrentRef,
  updateDeploymentStatus,
} from '../deploy/deployment-store.js';
import { getActiveOrgId } from '../orgs.js';
import { INVITE_FEATURE, MADE_WITH_FEATURE, MADE_WITH_PATH } from '../outreach-baseline.js';
import { createOutreachSiteChecks } from '../outreach-site-watch.js';
import { ensureAddressLabel } from '../preview/production-domains-store.js';
import {
  insertInstance,
  patchInstance,
  setCurrentInstanceId,
} from '../preview/production-environment-store.js';
import { insertRelease } from '../preview/production-release-store.js';
import { automaticWorkOwner } from '../project-autonomy.js';
import { findProject } from '../project-model.js';
import { LIVE_SITE_MAX_BODY, type SiteAnswer } from '../security-audit/live-site/transport.js';
import type { BroadcastFn } from '../types.js';

export type SeedOutreach =
  | 'description'
  | 'complete'
  | 'walled'
  | 'unlisted'
  | 'blocked'
  | 'repaired'
  | 'robots_grows'
  | 'robots_then_description'
  | 'noindex_late'
  | 'late_title'
  | 'long_robots'
  | 'switching';

export const OUTREACH_PROJECTS: Record<SeedOutreach, string> = {
  description: 'self-running-site-description',
  complete: 'self-running-site-complete',
  walled: 'self-running-site-walled',
  unlisted: 'self-running-site-unlisted',
  blocked: 'self-running-site-blocked',
  repaired: 'self-running-site-repaired',
  robots_grows: 'self-running-site-robots-grows',
  robots_then_description: 'self-running-site-robots-then-description',
  noindex_late: 'self-running-site-noindex-late',
  late_title: 'self-running-site-late-title',
  long_robots: 'self-running-site-long-robots',
  switching: 'self-running-site-switching',
};
const KINDS = Object.keys(OUTREACH_PROJECTS) as SeedOutreach[];
const EXAMPLE = '/lists/example';
const INVITE = '/invite';

const wasDeployedTwice = (kind: SeedOutreach): boolean =>
  (getDb()
    .prepare(
      `SELECT COUNT(*) FROM deployments
        WHERE project_id = ? AND environment = 'production' AND status = 'success'`,
    )
    .pluck()
    .get(OUTREACH_PROJECTS[kind]) as number) >= 2;

/** Whether this site has a description for its landing page now. */
function hasDescription(kind: SeedOutreach): boolean {
  if (kind === 'repaired') return wasDeployedTwice(kind);
  if (kind === 'robots_then_description') return !wasDeployedTwice(kind);
  return kind !== 'description' && kind !== 'switching';
}

const blocksAtFirst = (kind: SeedOutreach): boolean =>
  kind === 'robots_grows' || kind === 'robots_then_description';

/** More than the check reads of a file. */
const LONG = LIVE_SITE_MAX_BODY + 1024;
const LONG_SCRIPT = `<script>/*${'x'.repeat(LONG)}*/</script>`;

function robotsOf(kind: SeedOutreach, origin: string): string {
  const named = `Sitemap: ${origin}/sitemap.xml\n`;
  if (kind === 'long_robots' || (blocksAtFirst(kind) && wasDeployedTwice(kind))) {
    const comments = '# Every crawler is welcome here.\n'.repeat(LONG / 32);
    return `${named}${comments}User-agent: *\nAllow: /\n\nUser-agent: Googlebot\nDisallow: /\n`;
  }
  const blocked = kind === 'blocked' || blocksAtFirst(kind);
  return `User-agent: *\n${blocked ? 'Disallow: /' : 'Allow: /'}\n${named}`;
}

/** What else the head of the landing page has, before and after its title. */
function headOf(kind: SeedOutreach): { first: string; last: string } {
  const noindex = '<meta name="robots" content="noindex">';
  if (kind === 'late_title') return { first: LONG_SCRIPT, last: '' };
  if (kind !== 'noindex_late') return { first: '', last: '' };
  return { first: '', last: `${wasDeployedTwice(kind) ? LONG_SCRIPT : ''}${noindex}` };
}

const NO_HEAD = { first: '', last: '' };

/** What the site of one of these projects answers, or null for any other address. */
export function outreachAnswer(url: string): SiteAnswer | null {
  const { origin, hostname, pathname, protocol } = new URL(url);
  const kind = KINDS.find((k) => hostname.startsWith(`${OUTREACH_PROJECTS[k]}.`));
  if (!kind || protocol !== 'https:') return null;
  const answer = (type: string, body: string, status = 200): SiteAnswer => ({
    // The transport reads the start of a body only.
    ...{ status, cookies: [], body: body.slice(0, LIVE_SITE_MAX_BODY) },
    headers: { 'content-type': `${type}; charset=utf-8` },
  });
  const page = (title: string, body: string, description = '', { first, last } = NO_HEAD) =>
    answer(
      'text/html',
      `<!doctype html><html><head>${first}<title>${title}</title>${description && `<meta name="description" content="${description}">`}${last}</head><body>${body}</body></html>`,
    );
  switch (pathname) {
    case '/':
      if (kind === 'walled') {
        return page('Sign in', '<form><input name="email"><input type="password"></form>');
      }
      return page(
        'Shared lists for a street',
        '<h1>Lend and borrow on your street</h1><a href="/sign-up">Sign up</a>',
        hasDescription(kind) ? 'Neighbours list what they lend and find what they need.' : '',
        headOf(kind),
      );
    case '/robots.txt':
      return answer('text/plain', robotsOf(kind, origin));
    case '/sitemap.xml': {
      const listed = kind === 'unlisted' ? [EXAMPLE] : ['/', EXAMPLE];
      return answer(
        'application/xml',
        `<?xml version="1.0" encoding="UTF-8"?><urlset>${listed.map((p) => `<url><loc>${origin}${p}</loc></url>`).join('')}</urlset>`,
      );
    }
    case EXAMPLE:
      return page(
        'An example list',
        `<h1>Example</h1><a href="${MADE_WITH_PATH}">Made with Shared lists</a>`,
        'What a list of a street looks like.',
      );
    case INVITE:
      return answer('text/html', 'Sign in first', 401);
    default:
      return answer('text/html', 'Not found', 404);
  }
}

/** Before the repository is hosted. Only `complete` has the two items a map names. */
export function commitOutreachFeatures(cwd: string, kind: SeedOutreach): void {
  if (kind !== 'complete') return;
  const entry = (id: string, name: string, route: string, signIn: boolean) => [
    ...[`  - id: ${id}`, `    name: ${name}`, `    route: ${route}`],
    ...[`    requiresSignIn: ${signIn}`, `    steps: [Open ${route}]`, '    proof: [It is shown]'],
  ];
  mkdirSync(path.join(cwd, '.agent-hub'), { recursive: true });
  writeFileSync(
    path.join(cwd, '.agent-hub', 'features.yaml'),
    [
      ...['version: 1', 'features:'],
      ...entry(MADE_WITH_FEATURE, 'Made with link', EXAMPLE, false),
      ...entry(INVITE_FEATURE, 'Invite a neighbour', INVITE, true),
      '',
    ].join('\n'),
  );
  const who = ['-c', 'user.name=Agent Hub Preview', '-c', 'user.email=preview@example.com'];
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git('add', '.agent-hub/features.yaml');
  git(...who, 'commit', '-q', '-m', 'Name the example page and the invite page');
}

/** Its address, and a production environment the Owner can deploy to by hand. */
export function letOwnerDeploy(projectId: string): void {
  const project = findProject(projectId)!;
  if (getDeploySettings(project.id)) return;
  ensureAddressLabel({ orgId: getActiveOrgId(), projectId: project.id });
  saveDeploySettings(
    project,
    {
      production: {
        ...{ approval: false, 'runs-on': 'host' },
        steps: [{ name: 'Publish the site', run: 'echo published' }],
      },
    },
    null,
    automaticWorkOwner(project),
  );
}

export function seedOutreach(kind: SeedOutreach): void {
  const projectId = OUTREACH_PROJECTS[kind];
  if (getDeploySettings(projectId)) return;
  letOwnerDeploy(projectId);
  if (kind === 'switching') seedSwitch(projectId);
}

/**
 * The traffic switch of a hosted app halfway: visitors get the new version, and the
 * environment still names the one before. A preview moves no visitors, so it stays so.
 */
function seedSwitch(projectId: string, now = Date.now()): void {
  const orgId = getActiveOrgId();
  const version = (commitSha: string, status: 'success' | 'running', at: number) => {
    const { id } = createDeployment({
      ...{ projectId, environment: 'production', ref: commitSha, trigger: 'push' },
    });
    updateDeploymentStatus(id, status);
    const instance = `fixture-${projectId}-${status}`;
    insertInstance({
      ...{ id: instance, orgId, projectId, size: 'small', commitSha, imageId: instance },
      ...{ slot: status === 'success' ? 'live' : 'next', copyPlanOf: null, startedBy: null },
      now: at,
    });
    patchInstance(instance, { state: 'live', liveSince: at }, at);
    return { id, instance };
  };
  ensureDeploymentEnvironment(projectId, 'production');
  const before = version('a'.repeat(40), 'success', now - 60 * 60_000);
  setEnvironmentCurrentRef(projectId, 'production', 'a'.repeat(40), before.id);
  insertRelease({
    ...{ deploymentId: before.id, projectId, kind: 'deploy', watchedBy: 'host' },
    ...{ instanceId: before.instance, finished: true },
  });
  const next = version('b'.repeat(40), 'running', now);
  insertRelease({
    ...{ deploymentId: next.id, projectId, kind: 'deploy', watchedBy: 'host' },
    ...{ instanceId: next.instance, previousInstanceId: before.instance },
    ...{ fromRef: 'a'.repeat(40), beganAt: now, switchStartedAt: now },
  });
  setCurrentInstanceId(orgId, projectId, next.instance, now);
}

/** At every start of the preview. */
export function startOutreachChecks(broadcast: BroadcastFn): void {
  const checks = createOutreachSiteChecks({
    broadcast,
    orgs: () => [{ orgId: getActiveOrgId(), handle: currentDbHandle(), error: null }],
    projectsIn: () => KINDS.flatMap((kind) => findProject(OUTREACH_PROJECTS[kind]) ?? []),
  });
  setInterval(() => void checks.tick(), 10_000).unref();
}

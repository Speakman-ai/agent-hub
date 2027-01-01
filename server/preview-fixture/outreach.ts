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
 *   - `repaired`: its landing page has no description until its second deploy succeeded.
 *
 * None was deployed yet. No site is asked: `security.ts` puts {@link outreachAnswer} before
 * its own stand-ins. The job belongs to the live Hub, so the preview runs it for these only.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { currentDbHandle, getDb } from '../db.js';
import { getDeploySettings, saveDeploySettings } from '../deploy/deploy-settings-store.js';
import { getActiveOrgId } from '../orgs.js';
import { INVITE_FEATURE, MADE_WITH_FEATURE, MADE_WITH_PATH } from '../outreach-baseline.js';
import { createOutreachSiteChecks } from '../outreach-site-watch.js';
import { ensureAddressLabel } from '../preview/production-domains-store.js';
import { automaticWorkOwner } from '../project-autonomy.js';
import { findProject } from '../project-model.js';
import type { SiteAnswer } from '../security-audit/live-site/transport.js';
import type { BroadcastFn } from '../types.js';

export type SeedOutreach =
  | 'description'
  | 'complete'
  | 'walled'
  | 'unlisted'
  | 'blocked'
  | 'repaired';

export const OUTREACH_PROJECTS: Record<SeedOutreach, string> = {
  description: 'self-running-site-description',
  complete: 'self-running-site-complete',
  walled: 'self-running-site-walled',
  unlisted: 'self-running-site-unlisted',
  blocked: 'self-running-site-blocked',
  repaired: 'self-running-site-repaired',
};
const KINDS = Object.keys(OUTREACH_PROJECTS) as SeedOutreach[];
const EXAMPLE = '/lists/example';
const INVITE = '/invite';

/** Whether this site has a description for its landing page now. */
function hasDescription(kind: SeedOutreach): boolean {
  if (kind !== 'repaired') return kind !== 'description';
  const deploys = getDb()
    .prepare(
      `SELECT COUNT(*) FROM deployments
        WHERE project_id = ? AND environment = 'production' AND status = 'success'`,
    )
    .pluck()
    .get(OUTREACH_PROJECTS.repaired) as number;
  return deploys >= 2;
}

/** What the site of one of these projects answers, or null for any other address. */
export function outreachAnswer(url: string): SiteAnswer | null {
  const { origin, hostname, pathname, protocol } = new URL(url);
  const kind = KINDS.find((k) => hostname.startsWith(`${OUTREACH_PROJECTS[k]}.`));
  if (!kind || protocol !== 'https:') return null;
  const answer = (type: string, body: string, status = 200): SiteAnswer => ({
    ...{ status, cookies: [], body },
    headers: { 'content-type': `${type}; charset=utf-8` },
  });
  const page = (title: string, body: string, description = '') =>
    answer(
      'text/html',
      `<!doctype html><html><head><title>${title}</title>${description && `<meta name="description" content="${description}">`}</head><body>${body}</body></html>`,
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
      );
    case '/robots.txt':
      return answer(
        'text/plain',
        `User-agent: *\n${kind === 'blocked' ? 'Disallow: /' : 'Allow: /'}\nSitemap: ${origin}/sitemap.xml\n`,
      );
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
export function seedOutreach(kind: SeedOutreach): void {
  const project = findProject(OUTREACH_PROJECTS[kind])!;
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

/** At every start of the preview. */
export function startOutreachChecks(broadcast: BroadcastFn): void {
  const checks = createOutreachSiteChecks({
    broadcast,
    orgs: () => [{ orgId: getActiveOrgId(), handle: currentDbHandle(), error: null }],
    projectsIn: () => KINDS.flatMap((kind) => findProject(OUTREACH_PROJECTS[kind]) ?? []),
  });
  setInterval(() => void checks.tick(), 10_000).unref();
}

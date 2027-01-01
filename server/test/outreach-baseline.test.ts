/**
 * The outreach baseline of a self-running project after its deploys, over the real stores and
 * routes: what the check sees, the one card, the setup rows, the product owner and the
 * report. Every site is a stand-in and no agent runs.
 */
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import type supertest from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { currentDbHandle, getDb, getStmts } from '../db.js';
import {
  createDeployment,
  ensureDeploymentEnvironment,
  getDeployment,
  getDeploymentEnvironment,
  setEnvironmentCurrentRef,
  updateDeploymentStatus,
} from '../deploy/deployment-store.js';
import { patchHealthCheck, startHealthCheck } from '../deploy/deploy-health-store.js';
import { hubJobRefusal } from '../hub-jobs.js';
import { livePlanItems } from '../launch-plan-contract.js';
import { createLaunchRun, patchLaunchRun } from '../launch-run-store.js';
import { buildReport } from '../operations-report-content.js';
import { getActiveOrgId } from '../orgs.js';
import { MADE_WITH_PATH, UNDECIDED_DEPLOYS, outreachStanding } from '../outreach-baseline.js';
import { OUTREACH_CARD_SOURCE } from '../outreach-site-card.js';
import {
  OUTREACH_MAX_REQUESTS,
  checkOutreachSite,
  robotsBlocks,
  type OutreachSiteTarget,
} from '../outreach-site-check.js';
import {
  OUTREACH_ITEM_IDS,
  SITE_CHECK_CODES,
  decidedFaults,
  readSiteCheck,
  type SiteCheckCode,
  type SiteCheckResult,
} from '../outreach-site-store.js';
import {
  insertInstance,
  patchInstance,
  setCurrentInstanceId,
} from '../preview/production-environment-store.js';
import { insertRelease, patchRelease } from '../preview/production-release-store.js';
import {
  OUTREACH_QUICK_RETRIES,
  OUTREACH_RETRY_MS,
  createOutreachSiteChecks,
  featuresOf,
} from '../outreach-site-watch.js';
import {
  OUTREACH_PROJECTS,
  commitOutreachFeatures,
  outreachAnswer,
  seedOutreach,
  type SeedOutreach,
} from '../preview-fixture/outreach.js';
import { createCheckout } from '../preview-fixture/bulk/create-hub.js';
import { cardsNobodyWorksOn } from '../product-inputs/signals.js';
import { gatherProductInputs } from '../product-owner-inputs.js';
import { buildProductPlanPrompt, productPlanProblems } from '../product-owner-plan.js';
import { findProject } from '../project-model.js';
import { deleteProjectScopedRows } from '../project-owner-cascade.js';
import { readSetupStatus, type SetupStatusDeps } from '../project-setup-status.js';
import {
  LIVE_SITE_MAX_BODY,
  setLiveSiteTransport,
  type SiteAnswer,
} from '../security-audit/live-site/transport.js';
import { listFindingWork } from '../security-findings.js';
import { epicHasToBring } from '../setup-status-registry.js';
import type { KanbanCardRow, Project } from '../types.js';
import { PAUSED, autonomy } from './autonomy.js';
import { createAgent, createProject, getRequest } from './helpers.js';

const SITE = 'https://shop.apps.example.com';
const html = (body: string, over: Partial<SiteAnswer> = {}): SiteAnswer => ({
  ...{ status: 200, cookies: [], body, headers: { 'content-type': 'text/html' } },
  ...over,
});
const text = (body: string): SiteAnswer =>
  html(body, { headers: { 'content-type': 'text/plain' } });
const LANDING =
  '<html><head><title>Shop: lend on your street</title><meta name="description" content="Lend > buy"></head><body>Hi</body></html>';
const GOOD: Record<string, SiteAnswer> = {
  '/': html(LANDING),
  '/robots.txt': text(`User-agent: *\nAllow: /\nSitemap: ${SITE}/sitemap.xml`),
  '/sitemap.xml': text(`<urlset><url><loc>${SITE}/</loc></url></urlset>`),
  '/p/example': html(`<a href="${MADE_WITH_PATH}">Made with Shop</a>`),
  '/invite': html('', { status: 302, headers: { location: '/sign-in' } }),
  '/sign-in': html('<title>Sign in</title>'),
};
const FEATURES = [
  { id: 'made-with-link', route: '/p/example' },
  { id: 'invite', route: '/invite' },
];

/** What the transport gives of a body, and some of a script that fills it. */
const cut = (body: string): string => body.slice(0, LIVE_SITE_MAX_BODY);
const LONG_SCRIPT = `<script>${'x'.repeat(LIVE_SITE_MAX_BODY)}</script>`;
const LONG_COMMENT = '# Welcome, crawler.\n'.repeat(LIVE_SITE_MAX_BODY / 16);
const NO_ANSWER = html('', { status: 0 });

function site(over: Record<string, SiteAnswer> = {}) {
  const asked: string[] = [];
  const pages = { ...GOOD, ...over };
  return {
    asked,
    get: async (url: string) => {
      asked.push(url);
      const answer = pages[new URL(url).pathname] ?? html('Gone', { status: 404 });
      if (answer === NO_ANSWER) throw new Error('The operation was aborted due to timeout');
      return answer;
    },
  };
}
const look = (over: Record<string, SiteAnswer> = {}, target: Partial<OutreachSiteTarget> = {}) =>
  checkOutreachSite(
    { ...{ origin: SITE, leftOut: new Set(), features: FEATURES }, ...target },
    { transport: site(over), pauseMs: 0 },
  );
const codes = async (...args: Parameters<typeof look>) =>
  decidedFaults(await look(...args)).map((f) => f.code);
/** The checks that could not decide, with their reasons. */
const open = (result: SiteCheckResult): Partial<Record<SiteCheckCode, string>> =>
  Object.fromEntries(
    SITE_CHECK_CODES.flatMap((code) => {
      const verdict = result[code];
      return verdict.is === 'undecided' ? [[code, verdict.reason]] : [];
    }),
  );

describe('the check of a site', () => {
  it('finds nothing wrong where everything is there', async () => {
    for (const verdict of Object.values(await look())) expect(verdict).toEqual({ is: 'ok' });
  });

  it.each<[string, Record<string, SiteAnswer>, string[]]>([
    ['no landing page', { '/': html('', { status: 404 }) }, ['landing-missing']],
    ['a refused one', { '/': html('', { status: 401 }) }, ['landing-needs-sign-in']],
    [
      'one that leads to the sign-in',
      { '/': html('', { status: 302, headers: { location: '/sign-in' } }) },
      ['landing-needs-sign-in'],
    ],
    [
      'one that is only a sign-in form',
      { '/': html('<title>Shop</title><form><input type="password"></form>') },
      ['landing-needs-sign-in'],
    ],
    [
      'one that leads to another site',
      { '/': html('', { status: 302, headers: { location: 'https://evil.example.org/' } }) },
      ['landing-missing'],
    ],
    [
      'no title',
      { '/': html(LANDING.replace(/<title>.*<\/title>/, '<svg><title>Logo</title></svg>')) },
      ['title-missing'],
    ],
    [
      'an empty description, and one in a comment',
      { '/': html('<title>A</title><meta content="" name=description><!--' + LANDING + '-->') },
      ['description-missing'],
    ],
    [
      'noindex on the page',
      { '/': html(LANDING.replace('<head>', '<head><meta name="robots" content="noindex">')) },
      ['landing-noindex'],
    ],
    [
      'noindex as a header',
      { '/': html(LANDING, { headers: { 'content-type': 'text/html', 'x-robots-tag': 'none' } }) },
      ['landing-noindex'],
    ],
    ['no robots file', { '/robots.txt': html('', { status: 404 }) }, ['robots-missing']],
    ['the app instead of one', { '/robots.txt': html('<!doctype html><p>') }, ['robots-missing']],
    [
      'robots that block everything',
      { '/robots.txt': text('User-agent: *\nDisallow: /') },
      ['robots-blocks-landing'],
    ],
    ['no sitemap', { '/sitemap.xml': html('<!doctype html>') }, ['sitemap-missing']],
    [
      'a sitemap without the page',
      { '/sitemap.xml': text(`<urlset><url><loc>${SITE}/about</loc></url></urlset>`) },
      ['sitemap-without-landing'],
    ],
    ['an example page without the link', { '/p/example': html('Hi') }, ['made-with-link-missing']],
    [
      'an example page that only mentions the tag',
      { '/p/example': html('<p>utm_campaign=made-with</p><a href="/">Home</a>') },
      ['made-with-link-missing'],
    ],
    [
      'an example page that links to another site or page with it',
      {
        '/p/example': html(
          `<a href="https://other.example.org${MADE_WITH_PATH}">A</a><a href="/about?utm_campaign=made-with">B</a>`,
        ),
      },
      ['made-with-link-missing'],
    ],
    [
      'an example page behind a sign-in',
      { '/p/example': html('', { status: 403 }) },
      ['made-with-page-closed'],
    ],
    ['no invite page', { '/invite': html('', { status: 404 }) }, ['invite-page-missing']],
  ])('names %s, and only that', async (_what, pages, expected) => {
    expect(await codes(pages)).toEqual(expected);
  });

  it('says that the whole site is blocked only when it is', async () => {
    const robots = async (rules: string) =>
      decidedFaults(await look({ '/robots.txt': text(`User-agent: *\n${rules}`) }))[0]!.text;
    expect(await robots('Disallow: /')).toContain('the whole site');
    expect(await robots('Disallow: /$')).toBe(
      'robots.txt blocks the landing page for search engines.',
    );
  });

  it('takes a landing page with a sign-up form, and one behind a redirect of the site', async () => {
    const body = `${LANDING}${'Lend what you have. '.repeat(20)}<input type="password">`;
    expect(await codes({ '/': html(body) })).toEqual([]);
    const moved = {
      '/': html('', { status: 307, headers: { location: '/en' } }),
      '/en': html(LANDING),
    };
    expect(await codes(moved)).toEqual([]);
    const listed = text(`<urlset><url><loc>${SITE}/en</loc></url></urlset>`);
    expect(await codes({ ...moved, '/sitemap.xml': listed })).toEqual([]);
  });

  it('follows a sitemap index, and asks no other host', async () => {
    const s = site({
      '/robots.txt': text(
        `User-agent: *\nDisallow:\nSitemap: http://169.254.169.254/x\nSitemap: ${SITE}/index.xml`,
      ),
      '/index.xml': text(
        `<sitemapindex><sitemap><loc>https://other.example.org/a.xml</loc></sitemap><sitemap><loc>${SITE}/a.xml</loc></sitemap></sitemapindex>`,
      ),
      '/a.xml': text(`<urlset><url><loc>${SITE}/</loc></url></urlset>`),
    });
    const target = { origin: SITE, leftOut: new Set<never>(), features: FEATURES };
    expect(decidedFaults(await checkOutreachSite(target, { transport: s, pauseMs: 0 }))).toEqual(
      [],
    );
    expect(s.asked.every((url) => url.startsWith(`${SITE}/`))).toBe(true);
    expect(s.asked.length).toBeLessThanOrEqual(OUTREACH_MAX_REQUESTS);
  });

  // What the start of a file shows is there. What it does not show may come later.
  it.each<[string, Record<string, SiteAnswer>, SiteCheckCode[], SiteCheckCode[]]>([
    [
      'a landing page whose head comes too late',
      { '/': html(cut(LONG_SCRIPT + LANDING)) },
      [],
      ['landing-needs-sign-in', 'title-missing', 'description-missing', 'landing-noindex'],
    ],
    [
      'a landing page with its title in the start',
      { '/': html(cut(`<title>Shop</title><p>${'Lend it. '.repeat(30)}</p>${LONG_SCRIPT}`)) },
      [],
      ['description-missing', 'landing-noindex'],
    ],
    [
      'a landing page with noindex in the start',
      { '/': html(cut(`<title>Shop</title><meta name=robots content=noindex>${LONG_SCRIPT}`)) },
      ['landing-noindex'],
      ['landing-needs-sign-in', 'description-missing'],
    ],
    [
      'noindex as a header of a long page',
      {
        '/': html(cut(LANDING + LONG_SCRIPT), {
          headers: { 'content-type': 'text/html', 'x-robots-tag': 'noindex' },
        }),
      },
      ['landing-noindex'],
      ['landing-needs-sign-in'],
    ],
    [
      'a long page that starts as a sign-in page',
      { '/': html(cut(`<title>Sign in</title>${LONG_SCRIPT}`)) },
      ['landing-needs-sign-in'],
      ['title-missing', 'description-missing', 'landing-noindex'],
    ],
    [
      'a robots file with rules that come too late',
      { '/robots.txt': text(cut(`${LONG_COMMENT}User-agent: Googlebot\nDisallow: /`)) },
      [],
      ['robots-blocks-landing'],
    ],
    [
      'a robots file that blocks in its start',
      { '/robots.txt': text(cut(`User-agent: *\nDisallow: /\n${LONG_COMMENT}`)) },
      ['robots-blocks-landing'],
      [],
    ],
    [
      'a robots file cut in the middle of a rule',
      {
        '/robots.txt': text(
          `User-agent: *\n${LONG_COMMENT.slice(0, LIVE_SITE_MAX_BODY - 27)}\nDisallow: /`,
        ),
      },
      [],
      ['robots-blocks-landing'],
    ],
    [
      'a robots file cut before it may name the sitemap',
      { '/robots.txt': text(cut(LONG_COMMENT)), '/sitemap.xml': html('', { status: 404 }) },
      [],
      ['robots-blocks-landing', 'sitemap-missing', 'sitemap-without-landing'],
    ],
    [
      'a sitemap that does not list the page in its start',
      { '/sitemap.xml': text(cut(`<urlset>${`<url><loc>${SITE}/a</loc></url>`.repeat(5000)}`)) },
      [],
      ['sitemap-without-landing'],
    ],
    [
      'a sitemap that lists the page in its start',
      {
        '/sitemap.xml': text(
          cut(`<urlset><loc>${SITE}/</loc>${`<loc>${SITE}/a</loc>`.repeat(5000)}`),
        ),
      },
      [],
      [],
    ],
    [
      'an example page with no link in its start',
      { '/p/example': html(cut(`<title>A</title>${'x'.repeat(LIVE_SITE_MAX_BODY)}`)) },
      [],
      ['made-with-link-missing'],
    ],
    [
      'an example page with the link in its start',
      { '/p/example': html(cut(`<a href="${MADE_WITH_PATH}">Made</a>${LONG_SCRIPT}`)) },
      [],
      [],
    ],
  ])('judges %s by what its start can show', async (_what, pages, faults, undecided) => {
    const result = await look(pages);
    expect(decidedFaults(result).map((f) => f.code)).toEqual(faults);
    expect(Object.keys(open(result))).toEqual(undecided);
  });

  it('names the length as the reason, and nothing as missing', async () => {
    const reasons = open(await look({ '/': html(cut(LONG_SCRIPT + LANDING)) }));
    expect(reasons['title-missing']).toBe(
      'the landing page is too long to read to its end: only its first 128 KiB were read.',
    );
  });

  const loop = (path: string) => html('', { status: 302, headers: { location: path } });
  const ROBOTS = ['robots-missing', 'robots-blocks-landing'] as const;
  it.each<[string, Record<string, SiteAnswer>, SiteCheckCode[]]>([
    ['a robots file that times out', { '/robots.txt': NO_ANSWER }, [...ROBOTS]],
    ['a robots file with a 503', { '/robots.txt': html('', { status: 503 }) }, [...ROBOTS]],
    ['robots that redirect for ever', { '/robots.txt': loop('/robots.txt') }, [...ROBOTS]],
    ['robots on another site', { '/robots.txt': loop('https://cdn.example.org/r') }, [...ROBOTS]],
    [
      'a landing page that redirects for ever',
      { '/': loop('/') },
      [
        ...(['landing-needs-sign-in', 'landing-missing', 'title-missing'] as const),
        ...(['description-missing', 'landing-noindex', 'robots-blocks-landing'] as const),
      ],
    ],
    [
      'a landing page of no kind',
      { '/': html(LANDING, { headers: {} }) },
      [
        ...(['landing-needs-sign-in', 'landing-missing', 'title-missing'] as const),
        ...(['description-missing', 'landing-noindex', 'robots-blocks-landing'] as const),
      ],
    ],
    [
      'a sitemap with a 429',
      { '/sitemap.xml': html('', { status: 429 }) },
      ['sitemap-missing', 'sitemap-without-landing'],
    ],
    [
      'a sitemap in a form it does not read',
      { '/sitemap.xml': text(`${SITE}/`) },
      ['sitemap-missing', 'sitemap-without-landing'],
    ],
    [
      'an index with a part that does not answer',
      {
        '/sitemap.xml': text(`<sitemapindex><loc>${SITE}/a.xml</loc></sitemapindex>`),
        '/a.xml': NO_ANSWER,
      },
      ['sitemap-without-landing'],
    ],
    [
      'an index with a part on another site',
      { '/sitemap.xml': text('<sitemapindex><loc>https://cdn.example.org/a</loc></sitemapindex>') },
      ['sitemap-without-landing'],
    ],
    [
      'an example page that times out',
      { '/p/example': NO_ANSWER },
      ['made-with-page-closed', 'made-with-link-missing'],
    ],
    [
      'an example page that is data',
      { '/p/example': html('{}', { headers: { 'content-type': 'application/json' } }) },
      ['made-with-link-missing'],
    ],
    [
      'an invite page with a 500',
      { '/invite': html('', { status: 500 }) },
      ['invite-page-missing'],
    ],
    [
      'an invite page with a 400',
      { '/invite': html('', { status: 400 }) },
      ['invite-page-missing'],
    ],
  ])('does not decide on %s', async (_what, pages, undecided) => {
    const result = await look(pages);
    expect(decidedFaults(result)).toEqual([]);
    expect(Object.keys(open(result))).toEqual(undecided);
  });

  it.each<[string, SiteAnswer, string]>([
    ['data', html('{}', { headers: { 'content-type': 'application/json' } }), 'landing-missing'],
    [
      'redirects that end at a sign-in',
      html('', { status: 302, headers: { location: '/login/a' } }),
      'landing-needs-sign-in',
    ],
  ])('decides on a landing page that is %s', async (_what, answer, code) => {
    const next = (path: string) => html('', { status: 302, headers: { location: path } });
    const more = { '/login/a': next('/login/b'), '/login/b': next('/login/a') };
    expect(await codes({ '/': answer, ...more })).toEqual([code]);
  });

  it('reads a sitemap that names the site with http, and finds the page missing there', async () => {
    const plain = SITE.replace('https', 'http');
    const robots = text(`User-agent: *\nAllow: /\nSitemap: ${plain}/sitemap.xml`);
    const listed = text(`<urlset><loc>${plain}/</loc></urlset>`);
    expect(await codes({ '/robots.txt': robots, '/sitemap.xml': listed })).toEqual([
      'sitemap-without-landing',
    ]);
  });

  it('takes a link in full, with more parameters', async () => {
    const href = `${SITE}/?a=1&amp;utm_campaign=made-with`;
    expect(await codes({ '/p/example': html(`<a class='x' href='${href}'>Made</a>`) })).toEqual([]);
  });

  it('says nothing of a landing page whose address it did not reach', async () => {
    const to = (path: string) => html('', { status: 302, headers: { location: path } });
    const result = await look({
      ...{ '/': to('/en'), '/en': to('/en/'), '/en/': to('/en/home') },
      '/sitemap.xml': text(`<urlset><loc>${SITE}/en/home</loc></urlset>`),
      '/p/example': html('<a href="/en/home?utm_campaign=made-with">Made</a>'),
    });
    expect(decidedFaults(result)).toEqual([]);
    expect(open(result)).toMatchObject({
      'sitemap-without-landing': 'the address of the landing page is not known.',
      'made-with-link-missing': 'the address of the landing page is not known.',
    });
  });

  it('takes rules for previews or other crawlers for no noindex', async () => {
    const rule = (content: string) =>
      html(LANDING.replace('<head>', `<head><meta name="robots" content="${content}">`));
    const header = (value: string) =>
      html(LANDING, { headers: { 'content-type': 'text/html', 'x-robots-tag': value } });
    expect(await codes({ '/': rule('index, follow, max-image-preview:none') })).toEqual([]);
    expect(await codes({ '/': header('otherbot: noindex') })).toEqual([]);
    expect(await codes({ '/': header('googlebot: noindex, nofollow') })).toEqual([
      'landing-noindex',
    ]);
  });

  it('reads addresses in CDATA, and no page cut at the limit as a robots file', async () => {
    const listed = `<urlset><loc><![CDATA[${SITE}/]]></loc></urlset>`;
    expect(await codes({ '/sitemap.xml': text(listed) })).toEqual([]);
    const page = html(cut(`<!-- 1 --><!doctype html>${LONG_SCRIPT}`));
    expect((await look({ '/robots.txt': page }))['robots-missing'].is).toBe('undecided');
  });

  it('looks for nothing the plan left out, and says that it did not look', async () => {
    const nothing = { '/': html('', { status: 404 }), '/sitemap.xml': html('', { status: 404 }) };
    const all = await look(nothing, { leftOut: new Set(OUTREACH_ITEM_IDS), features: null });
    expect(Object.values(all).every((v) => v.is === 'undecided' && v.leftOut)).toBe(true);
    const noLanding = await codes(nothing, { leftOut: new Set(['landing_page'] as const) });
    expect(noLanding).toEqual(['sitemap-missing']);
  });

  it('tells an item the app does not claim from one that is broken', async () => {
    expect(
      decidedFaults(await look({}, { features: [] })).map((f) => [f.item, f.notClaimed]),
    ).toEqual([
      ['made_with_link', true],
      ['invite_flow', true],
    ]);
    expect(open(await look({}, { features: null }))).toHaveProperty('invite-page-missing');
  });

  it.each([NO_ANSWER, html('', { status: 503 })])(
    'decides nothing while the site is down, and does not go on asking',
    async (answer) => {
      const s = site({ '/': answer });
      const target = { origin: SITE, leftOut: new Set<never>(), features: FEATURES };
      const result = await checkOutreachSite(target, { transport: s, pauseMs: 0 });
      expect(Object.values(result).every((v) => v.is === 'undecided' && v.retry)).toBe(true);
      expect(s.asked).toHaveLength(1);
    },
  );
});

describe('robots.txt', () => {
  it.each<[string, string, boolean]>([
    ['User-agent: *\nDisallow: /\nAllow: /$', '/', false],
    ['User-agent: *\nDisallow: /\nAllow: /', '/', false],
    ['User-agent: *\nDisallow: /a*b$', '/axxb', true],
    ['User-agent: *\nDisallow: /a*b$', '/axxbc', false],
    ['User-agent: *\nDisallow:', '/', false],
    ['User-agent: *\nDisallow: / # all', '/', true],
    // A group of its own replaces the general one, also split in two.
    ['User-agent: *\nDisallow: /\n\nUser-agent: Googlebot\nAllow: /', '/', false],
    ['User-agent: GPTBot\nDisallow: /', '/', false],
    ['User-agent: GPTBot\nUser-agent: Googlebot\nDisallow: /', '/', true],
    ['', '/', false],
  ])('%j and %s: %s', (robots, at, blocked) => {
    expect(robotsBlocks(robots, at, 'googlebot')).toBe(blocked);
  });
});

// A project and its deploys

let request: supertest.Agent;
let project: Project;
let now: number;
let pages: Record<string, SiteAnswer>;
let asked: string[];
let features: OutreachSiteTarget['features'];
let restore: () => void;
const broadcast = vi.fn();
let job: ReturnType<typeof createOutreachSiteChecks>;
const deps = () =>
  ({
    isSessionBusy: () => false,
    stmts: getStmts(),
    broadcast,
    findProject,
  }) as unknown as SetupStatusDeps;

beforeAll(async () => {
  request = await getRequest();
}, 60_000);
beforeEach(async () => {
  const { id } = await createProject({ name: 'Shop' });
  await createAgent({ projectId: id as string, role: 'dev' } as never);
  project = findProject(id as string)!;
  project.autonomy = autonomy();
  now = Date.now();
  pages = {};
  features = FEATURES;
  broadcast.mockClear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const transport = {
    get: async (url: string) => {
      const s = site(pages);
      asked.push(url);
      return s.get(url);
    },
    certificate: async () => ({ validTo: now, problem: null }),
  };
  asked = [];
  restore = setLiveSiteTransport(transport);
  job = createOutreachSiteChecks({
    ...{ broadcast, now: () => now, pauseMs: 0 },
    orgs: () => [{ orgId: getActiveOrgId(), handle: currentDbHandle(), error: null }],
    projectsIn: () => [project],
    origins: () => [SITE],
    features: async () => features,
  });
});
afterEach(() => {
  restore();
  vi.restoreAllMocks();
});

function deploy(state: 'verified' | 'checking' | 'unhealthy' = 'verified'): string {
  const made = createDeployment({
    ...{ projectId: project.id, environment: 'production', ref: 'abc', trigger: 'push' },
  });
  updateDeploymentStatus(made.id, 'success', {});
  startHealthCheck({
    ...{ deployment: made, from: null, rangeLinks: null, deployLog: '', now },
    health: { url: `${SITE}/up`, status: 200, startTimeoutSeconds: 30, windowSeconds: 30 },
  });
  if (state !== 'checking') patchHealthCheck(made.id, { state, finished: 1 });
  ensureDeploymentEnvironment(project.id, 'production');
  setEnvironmentCurrentRef(project.id, 'production', 'abc', made.id);
  return made.id;
}
const deployAndLook = async (): Promise<string> => {
  const id = deploy();
  await job.tick();
  return id;
};
const cards = (): KanbanCardRow[] =>
  getDb()
    .prepare(
      `SELECT c.* FROM kanban_cards c JOIN kanban_boards b ON b.id = c.board_id
        WHERE b.project_id = ? AND c.source_type = ? ORDER BY c.rowid`,
    )
    .all(project.id, OUTREACH_CARD_SOURCE) as KanbanCardRow[];
const columnOf = (card: KanbanCardRow): string =>
  (getStmts().getKanbanColumn.get(card.column_id) as { name: string }).name;
const moveTo = (card: KanbanCardRow, name: string): void => {
  const column = getDb()
    .prepare('SELECT id FROM kanban_columns WHERE board_id = ? AND name = ?')
    .pluck()
    .get(card.board_id, name) as string;
  getStmts().moveKanbanCard.run(column, 0, card.id);
};
const states = () =>
  Object.fromEntries(outreachStanding(getDb(), project.id).map((s) => [s.id, s.state]));
const NO_DESCRIPTION = { '/': html(LANDING.replace(/<meta[^]*?">/, '')) };
const ALL_READY = Object.fromEntries(OUTREACH_ITEM_IDS.map((id) => [id, 'ready']));

describe('after a production deploy', () => {
  it('looks once, and only at a deploy that proved healthy', async () => {
    await job.tick();
    deploy('checking');
    await job.tick();
    deploy('unhealthy');
    await job.tick();
    expect(asked).toEqual([]);
    await deployAndLook();
    const first = asked.length;
    expect(first).toBeGreaterThan(0);
    await job.tick();
    expect(asked).toHaveLength(first);
    expect(states()).toEqual(ALL_READY);
    expect(cards()).toEqual([]);
  });

  it('files one card that names what is missing, however many deploys follow', async () => {
    pages = NO_DESCRIPTION;
    const id = await deployAndLook();
    await deployAndLook();
    await deployAndLook();
    const [card, ...more] = cards();
    expect(more).toEqual([]);
    expect(columnOf(card!)).toBe('To Do');
    expect(card!.description).toContain('The landing page has no description.');
    expect(card!.description).toContain('setup:page_descriptions');
    expect(card!.description).not.toMatch(/title\.|sitemap|robots|sign-in/);
    expect(JSON.parse(card!.source_meta!)).toMatchObject({ deploymentId: id });
    expect(getStmts().getKanbanCardComments.all(card!.id)).toEqual([]);
    // The deploy stands, nothing is paused, and it is no security finding.
    const live = getDeploymentEnvironment(project.id, 'production')!.current_deployment_id;
    expect(readSiteCheck(getDb(), project.id)!.deploymentId).toBe(live);
    const rollbacks = getDb()
      .prepare(
        `SELECT COUNT(*) FROM deployments WHERE project_id = ? AND "trigger" LIKE '%rollback'`,
      )
      .pluck()
      .get(project.id);
    expect(rollbacks).toBe(0);
    expect(project.autonomy!.paused).toBe(false);
    expect(listFindingWork(project.id)).toEqual([]);
  });

  it('closes the card once nothing is missing, and leaves one in work to its merge', async () => {
    pages = NO_DESCRIPTION;
    await deployAndLook();
    pages = {};
    await deployAndLook();
    expect(columnOf(cards()[0]!)).toBe('Done');
    pages = NO_DESCRIPTION;
    await deployAndLook();
    const second = cards()[1]!;
    getDb()
      .prepare('UPDATE kanban_cards SET session_id = ? WHERE id = ?')
      .run(randomUUID(), second.id);
    pages = {};
    await deployAndLook();
    expect(columnOf(cards()[1]!)).toBe('To Do');
  });

  it('files no second card when a fault comes back while the first is worked on', async () => {
    pages = NO_DESCRIPTION;
    await deployAndLook();
    const { id } = cards()[0]!;
    moveTo(cards()[0]!, 'In Progress');
    pages = {};
    await deployAndLook();
    await deployAndLook();
    expect(getStmts().getKanbanCardComments.all(id)).toHaveLength(1);
    pages = NO_DESCRIPTION;
    await deployAndLook();
    expect(cards().map((c) => c.id)).toEqual([id]);
    expect(columnOf(cards()[0]!)).toBe('In Progress');
    expect(getStmts().getKanbanCardComments.all(id)).toHaveLength(2);
  });

  it('keeps the card open until a check could look again', async () => {
    pages = { '/p/example': html('Hi') };
    await deployAndLook();
    pages = {};
    const open = () => cards().map(columnOf);
    // Unreadable twice, and then without the entry: none of it shows that the link is there.
    for (const map of [null, null, [FEATURES[1]!]]) {
      features = map;
      await deployAndLook();
      expect(open()).toEqual(['To Do']);
      expect(states().made_with_link).toBe('failing');
    }
    features = FEATURES;
    await deployAndLook();
    expect(open()).toEqual(['Done']);
    expect(states()).toEqual(ALL_READY);
  });

  it('keeps a missing description open while the landing page cannot be read', async () => {
    pages = NO_DESCRIPTION;
    await deployAndLook();
    pages = { '/': html('', { status: 401 }) };
    await deployAndLook();
    expect(cards()).toHaveLength(1);
    expect(cards()[0]!.description).toMatch(/without sign-in[^]*no description/);
    pages = {};
    await deployAndLook();
    expect(columnOf(cards()[0]!)).toBe('Done');
  });

  it('brings an open card up to date when something else is wrong', async () => {
    pages = NO_DESCRIPTION;
    await deployAndLook();
    pages = { '/sitemap.xml': html('', { status: 404 }) };
    await deployAndLook();
    const [card, ...more] = cards();
    expect(more).toEqual([]);
    expect(card!.description).toContain('There is no sitemap');
    expect(card!.description).not.toContain('no description');
    getDb().prepare(`UPDATE kanban_cards SET description = 'Mine' WHERE id = ?`).run(card!.id);
    pages = NO_DESCRIPTION;
    await deployAndLook();
    expect(cards()[0]!.description).toBe('Mine');
    expect(getStmts().getKanbanCardComments.all(card!.id)).toHaveLength(2);
  });

  it('files a new one when a merged change did not repair it, and none a person refused', async () => {
    pages = NO_DESCRIPTION;
    await deployAndLook();
    moveTo(cards()[0]!, 'Done');
    // The live version is older than the merge.
    const finished = (at: string) =>
      getDb()
        .prepare('UPDATE kanban_cards SET completed_at = datetime(?) WHERE id = ?')
        .run(at, cards()[0]!.id);
    finished('2099-01-01');
    await deployAndLook();
    expect(cards()).toHaveLength(1);
    finished('2020-01-01');
    await deployAndLook();
    expect(cards()).toHaveLength(2);
    expect(cards()[1]!.description).toContain(`#${cards()[0]!.short_id}`);
    getDb().prepare('DELETE FROM kanban_cards WHERE id = ?').run(cards()[1]!.id);
    await deployAndLook();
    expect(cards()).toHaveLength(1);
  });

  it('files none for what is left of a card a person cancelled', async () => {
    const noHead = { '/': html('<p>Hi</p>') };
    pages = noHead;
    await deployAndLook();
    getDb().prepare('DELETE FROM kanban_cards WHERE id = ?').run(cards()[0]!.id);
    pages = NO_DESCRIPTION;
    await deployAndLook();
    expect(cards()).toEqual([]);
    pages = { ...NO_DESCRIPTION, ...BLOCKED };
    await deployAndLook();
    expect(cards()).toHaveLength(1);
  });

  it.each(['cancelled', 'deleted'])(
    'files no second card after one was %s while an older fault is undecided',
    async (how) => {
      pages = BLOCKED;
      await deployAndLook();
      moveTo(cards()[0]!, 'Done');
      getDb()
        .prepare(`UPDATE kanban_cards SET completed_at = datetime('2020-01-01') WHERE id = ?`)
        .run(cards()[0]!.id);
      pages = { '/robots.txt': NO_ANSWER, ...NO_DESCRIPTION };
      await deployAndLook();
      const second = cards()[1]!;
      expect(second.description).not.toContain('robots.txt blocks');
      if (how === 'deleted') {
        getDb().prepare('DELETE FROM kanban_cards WHERE id = ?').run(second.id);
      } else {
        getDb()
          .prepare(
            `INSERT INTO kanban_columns (id, board_id, name, position) VALUES (?, ?, 'Cancelled', 99)`,
          )
          .run(randomUUID(), second.board_id);
        moveTo(second, 'Cancelled');
      }
      const left = cards().length;
      await deployAndLook();
      await deployAndLook();
      expect(cards()).toHaveLength(left);
      // The older fault is seen again, which that card never named.
      pages = { ...BLOCKED, ...NO_DESCRIPTION };
      await deployAndLook();
      expect(cards()).toHaveLength(left + 1);
    },
  );

  it('files none for an item the app does not claim, which is missing all the same', async () => {
    features = [];
    await deployAndLook();
    expect(cards()).toEqual([]);
    expect(states()).toEqual({ ...ALL_READY, made_with_link: 'missing', invite_flow: 'missing' });
  });

  it('tries a site that is down again later, and says so meanwhile', async () => {
    pages = { '/': html('', { status: 503 }) };
    await deployAndLook();
    pages = {};
    await job.tick();
    expect(asked).toHaveLength(1);
    expect(new Set(Object.values(states()))).toEqual(new Set(['unknown']));
    expect(cards()).toEqual([]);
    now += OUTREACH_RETRY_MS;
    await job.tick();
    expect(states()).toEqual(ALL_READY);
    const done = asked.length;
    now += OUTREACH_RETRY_MS;
    await job.tick();
    expect(asked).toHaveLength(done);
  });

  const BLOCKED = { '/robots.txt': text('User-agent: Googlebot\nDisallow: /') };
  const NOINDEX = '<meta name="robots" content="noindex">';
  it.each<[string, Record<string, SiteAnswer>, Record<string, SiteAnswer>]>([
    [
      'a robots file cut before its block',
      BLOCKED,
      { '/robots.txt': text(cut(`${LONG_COMMENT}User-agent: Googlebot\nDisallow: /`)) },
    ],
    [
      'a landing page cut before its noindex',
      { '/': html(LANDING.replace('</head>', `${NOINDEX}</head>`)) },
      { '/': html(cut(LANDING.replace('</head>', `${LONG_SCRIPT}${NOINDEX}</head>`))) },
    ],
    ['a robots file that times out', BLOCKED, { '/robots.txt': NO_ANSWER }],
    ['a site with a 500', BLOCKED, { '/': html('', { status: 500 }) }],
  ])('leaves the card open after %s, until a later check decides', async (_what, bad, unclear) => {
    pages = bad;
    await deployAndLook();
    const [card] = cards();
    const row = () => outreachStanding(getDb(), project.id).find((s) => s.id === 'sitemap_robots')!;
    const { reason } = row();
    pages = unclear;
    await deployAndLook();
    expect(cards()).toEqual([card]);
    expect(getStmts().getKanbanCardComments.all(card!.id)).toEqual([]);
    expect(row()).toMatchObject({ state: 'failing', seenMissing: true });
    expect(row().reason).toContain(`${reason} The last check could not look at all of it: `);
    pages = {};
    await deployAndLook();
    expect(cards().map(columnOf)).toEqual(['Done']);
    expect(row().state).toBe('ready');
  });

  it('files no card for a fault it could not look at again', async () => {
    const unclear = { '/robots.txt': NO_ANSWER };
    pages = BLOCKED;
    await deployAndLook();
    // Merged, deployed, and the check of that version does not see the file.
    moveTo(cards()[0]!, 'Done');
    getDb()
      .prepare(`UPDATE kanban_cards SET completed_at = datetime('2020-01-01') WHERE id = ?`)
      .run(cards()[0]!.id);
    pages = unclear;
    await deployAndLook();
    expect(cards()).toHaveLength(1);
    // Something else is wrong: the new card names that alone.
    pages = { ...unclear, ...NO_DESCRIPTION };
    await deployAndLook();
    expect(cards()).toHaveLength(2);
    expect(cards()[1]!.description).toContain('no description');
    expect(cards()[1]!.description).not.toContain('robots.txt blocks');
    pages = BLOCKED;
    await deployAndLook();
    expect(cards()).toHaveLength(2);
    expect(cards()[1]!.description).toContain('robots.txt blocks');
  });

  it('goes on while the project is paused, and stops while the option is off', async () => {
    project.autonomy = PAUSED;
    await deployAndLook();
    const checked = readSiteCheck(getDb(), project.id)!.deploymentId;
    project.autonomy = autonomy({ enabled: false });
    await deployAndLook();
    expect(readSiteCheck(getDb(), project.id)!.deploymentId).toBe(checked);
  });

  it('is forgotten with the project, and is not run by a second Hub', async () => {
    await deployAndLook();
    deleteProjectScopedRows(getStmts(), project);
    expect(readSiteCheck(getDb(), project.id)).toBeNull();
    const second = { secondary: 'this is a preview', copiedData: () => false };
    expect(hubJobRefusal('outreach-site-checks', second)).toContain('asks public apps');
  });
});

describe('while visitors are moved to another version', () => {
  const instanceFor = (commitSha: string): string => {
    const id = randomUUID();
    insertInstance({
      ...{ id, orgId: getActiveOrgId(), projectId: project.id, slot: id, size: 'small' },
      ...{ commitSha, imageId: id, copyPlanOf: null, startedBy: null, now },
    });
    patchInstance(id, { state: 'live', liveSince: now, hostInstanceId: 'i-1' });
    return id;
  };
  const sendTo = (id: string) => setCurrentInstanceId(getActiveOrgId(), project.id, id);
  const release = (deploymentId: string, instanceId: string, finished: boolean) =>
    insertRelease({
      ...{ deploymentId, projectId: project.id, kind: 'deploy', watchedBy: 'host' },
      ...{ instanceId, finished },
    });
  /** A hosted app on its verified version, and the next one built beside it. */
  function hosted() {
    const first = instanceFor('abc');
    release(deploy(), first, true);
    sendTo(first);
    const next = createDeployment({
      ...{ projectId: project.id, environment: 'production', ref: 'def', trigger: 'push' },
    });
    const second = instanceFor('def');
    release(next.id, second, false);
    return { first, second, next: next.id };
  }
  /** Something that happens while the third address is asked. */
  const during = (happens: () => void, answer?: () => Promise<SiteAnswer>) => {
    let asks = 0;
    restore();
    restore = setLiveSiteTransport({
      get: async (url) => {
        asked.push(url);
        asks += 1;
        if (asks === 3) {
          happens();
          if (answer) return answer();
        }
        return site(pages).get(url);
      },
      certificate: async () => ({ validTo: now, problem: null }),
    });
  };
  const record = () => readSiteCheck(getDb(), project.id);

  it('checks the live version while the next one is only built', async () => {
    hosted();
    await job.tick();
    expect(states()).toEqual(ALL_READY);
  });

  it('asks nothing while the environment still names the version before', async () => {
    pages = NO_DESCRIPTION;
    const { first, second, next } = hosted();
    patchRelease(next, { switchStartedAt: now });
    await job.tick();
    sendTo(second);
    await job.tick();
    expect(asked).toEqual([]);
    expect(record()).toBeNull();
    expect(cards()).toEqual([]);
    // Switched back: the edge is asked until it confirms, and then the version is checked.
    sendTo(first);
    await job.tick();
    expect(asked).toEqual([]);
    patchRelease(next, { undoneAt: now });
    await job.tick();
    expect(record()).not.toBeNull();
    expect(cards()).toHaveLength(1);
  });

  it.each<[string, (s: ReturnType<typeof hosted>) => void]>([
    ['the instance changes before the environment', ({ second }) => sendTo(second)],
    ['a switch begins', ({ next }) => patchRelease(next, { switchStartedAt: now })],
    ['the app goes to another host', ({ first }) => patchInstance(first, { state: 'starting' })],
    ['another deployment is verified', () => void deploy()],
  ])('throws a look away when %s', async (_what, happens) => {
    pages = NO_DESCRIPTION;
    const s = hosted();
    during(() => happens(s));
    await job.tick();
    expect(asked).toHaveLength(3);
    expect(record()).toBeNull();
    expect(cards()).toEqual([]);
  });

  it('looks again after a person started the same version anew, and at no other', async () => {
    pages = { '/': NO_ANSWER };
    hosted();
    await job.tick();
    pages = {};
    now += OUTREACH_RETRY_MS;
    sendTo(instanceFor('other'));
    await job.tick();
    expect(asked).toHaveLength(1);
    sendTo(instanceFor('abc'));
    await job.tick();
    expect(states()).toEqual(ALL_READY);
  });

  it('closes no card with the answers of two versions', async () => {
    pages = NO_DESCRIPTION;
    await deployAndLook();
    pages = {};
    const { first, second } = hosted();
    const before = record();
    // The address fails because of the switch, which says nothing of the site.
    during(
      () => sendTo(second),
      () => Promise.reject(new Error('reset')),
    );
    await job.tick();
    expect(record()).toEqual(before);
    expect(cards().map(columnOf)).toEqual(['To Do']);
    sendTo(first);
    await job.tick();
    expect(cards().map(columnOf)).toEqual(['Done']);
  });

  it('looks again at once a few times only', async () => {
    const { first } = hosted();
    let moves = 0;
    restore();
    restore = setLiveSiteTransport({
      get: async (url) => {
        asked.push(url);
        patchInstance(first, { hostInstanceId: `i-${(moves += 1)}-new` });
        return site().get(url);
      },
      certificate: async () => ({ validTo: now, problem: null }),
    });
    for (let i = 0; i < OUTREACH_QUICK_RETRIES + 3; i++) await job.tick();
    expect(asked).toHaveLength(OUTREACH_QUICK_RETRIES);
    now += OUTREACH_RETRY_MS;
    await job.tick();
    expect(asked).toHaveLength(OUTREACH_QUICK_RETRIES + 1);
    expect(record()).toBeNull();
  });
});

describe('who reads it', () => {
  const rows = async () =>
    (await readSetupStatus(deps(), project, { fresh: true }))!.filter((r) =>
      (OUTREACH_ITEM_IDS as readonly string[]).includes(r.id),
    );

  it('the setup status has a row for each item, with the reason', async () => {
    const before = await rows();
    expect(before.map((r) => r.id)).toEqual([...OUTREACH_ITEM_IDS]);
    for (const row of before) {
      expect(row).toMatchObject({ state: 'missing', start: null });
      expect(row.reason).toContain('Not seen yet');
      // Nobody has looked, so nothing says that an epic is needed.
      expect(epicHasToBring(row.id, project, currentDbHandle())).toBe(false);
    }
    pages = { ...NO_DESCRIPTION, '/robots.txt': text('User-agent: *\nDisallow: /') };
    await deployAndLook();
    expect(Object.fromEntries((await rows()).map((r) => [r.id, r.state]))).toEqual({
      ...ALL_READY,
      ...{ page_descriptions: 'missing', sitemap_robots: 'failing' },
    });
    expect(epicHasToBring('page_descriptions', project, currentDbHandle())).toBe(true);
  });

  it('everybody reads what could not be decided as unknown', async () => {
    pages = { '/': html(cut(LONG_SCRIPT + LANDING)) };
    await deployAndLook();
    const row = async () => (await rows()).find((r) => r.id === 'page_descriptions')!;
    expect(await row()).toMatchObject({ state: 'unknown', start: null });
    expect((await row()).reason).toMatch(/could not tell: the landing page is too long/);
    expect((await row()).reason).not.toMatch(/has no|by hand/);
    expect(epicHasToBring('page_descriptions', project, currentDbHandle())).toBe(false);
    expect(cards()).toEqual([]);

    const inputs = await gatherProductInputs({ project, now, deps: deps() });
    const textOf = (key: string) => inputs.find((i) => i.key === key)!.text;
    expect(textOf('outreach')).toContain('`page_descriptions` is unknown');
    expect(textOf('outreach')).toContain('Plan no ticket to build it');
    expect(textOf('setup')).not.toContain('page_descriptions');
    const ctx = { project, description: 'D', publicUrl: SITE };
    const keep = livePlanItems(ctx).find((i) => i.id === 'page_descriptions')!;
    expect(keep.text(ctx)).not.toContain('lacks');

    const { content } = await buildReport({
      ...{ project, orgId: getActiveOrgId(), from: now - 1000, to: now, now },
    });
    const section = content.sections.find((s) => s.key === 'outreach')!;
    expect(section.figures.map((f) => [f.key, f.value])).toEqual([
      ['present', 2],
      ['missing', 0],
      ['unknown', 3],
    ]);
    const list = section.lists.find((l) => l.title.startsWith('Unknown'))!;
    expect(list.items.map((i) => i.title)).toContain('Page titles and descriptions');
  });

  it('asks for a person once an item stays unknown over several deploys', async () => {
    pages = { '/robots.txt': NO_ANSWER };
    const reason = () =>
      outreachStanding(getDb(), project.id).find((s) => s.id === 'sitemap_robots')!.reason;
    for (let i = 1; i < UNDECIDED_DEPLOYS; i++) await deployAndLook();
    // The same version asked again is no further deploy.
    now += OUTREACH_RETRY_MS;
    await job.tick();
    expect(reason()).not.toContain('by hand');
    await deployAndLook();
    expect(reason()).toContain(`after the last ${UNDECIDED_DEPLOYS} deploys`);
    pages = {};
    await deployAndLook();
    pages = { '/robots.txt': NO_ANSWER };
    await deployAndLook();
    expect(reason()).not.toContain('by hand');
  });

  it('the product owner has to plan what is missing, before features and after incidents', async () => {
    pages = NO_DESCRIPTION;
    await deployAndLook();
    const [card] = cards();
    expect(cardsNobodyWorksOn(project.id)).toEqual([]);
    const ctx = { project, description: 'D', publicUrl: SITE };
    const keep = (id: string) =>
      livePlanItems(ctx)
        .find((i) => i.id === id)!
        .text(ctx);
    expect(keep('page_descriptions')).toContain('The live app lacks this');
    expect(keep('landing_page')).not.toContain('lacks');
    const inputs = await gatherProductInputs({ project, now, deps: deps() });
    const order = inputs.map((i) => i.key);
    expect(order.indexOf('outreach')).toBeGreaterThan(order.indexOf('security_findings'));
    expect(inputs.find((i) => i.key === 'outreach')!.text).toContain(`card \`${card!.id}\``);

    const required = {
      signals: [],
      setup: [{ id: 'page_descriptions', label: 'Page titles and descriptions' }],
    };
    const prompt = buildProductPlanPrompt({
      ...{ ...ctx, inputs, mustNot: null, reviews: [], required, maxTickets: 5 },
      ...{ epicId: null, lastProblem: null },
    });
    expect(prompt).toContain('names `setup:page_descriptions`');

    const { board } = (await request.get(`/api/projects/${project.id}/board`).expect(200)).body;
    const base = `/api/projects/${project.id}/board`;
    const epicId = (await request.post(`${base}/epics`).send({ name: 'E' }).expect(200)).body.id;
    expect(board.id).toBeTruthy();
    const problems = (leftOut: Array<{ id: string; reason: string }> = []) =>
      productPlanProblems({
        ...{ projectId: project.id, epicId, required, leftOut, maxTickets: 5 },
      }).join('\n');
    const silent = 'no ticket of the epic names setup:page_descriptions';
    expect(problems()).toContain(silent);
    expect(problems([{ id: 'page_descriptions', reason: 'Later.' }])).not.toContain(silent);
    const describeEpic = (text: string) =>
      getDb().prepare('UPDATE kanban_epics SET description = ? WHERE id = ?').run(text, epicId);
    describeEpic('- skip:page_descriptions: This app has no page that anybody can open.');
    expect(problems()).not.toContain(silent);
    describeEpic('');
    getDb().prepare('UPDATE kanban_cards SET epic_id = ? WHERE id = ?').run(epicId, card!.id);
    expect(problems()).not.toContain(silent);
  });

  it('a later ticket takes back that an item was left out', async () => {
    const base = `/api/projects/${project.id}/board`;
    const { columns } = (await request.get(base).expect(200)).body;
    const description = '- skip:invite_flow: One person uses this app alone, for a diary.';
    const { body: epic } = await request
      .post(`${base}/epics`)
      .send({ name: 'First', description })
      .expect(200);
    createLaunchRun(project, { description: 'A diary', createdBy: null, now });
    patchLaunchRun(project.id, { epic_id: epic.id });
    features = [FEATURES[0]!];
    await deployAndLook();
    expect(states()).toEqual({ ...ALL_READY, invite_flow: 'not_needed' });
    await request
      .post(`${base}/cards`)
      .send({
        ...{ title: 'Invite', columnId: columns[0].id, epicId: epic.id },
        description: 'setup:invite_flow',
      })
      .expect((r) => expect(r.status).toBeLessThan(300));
    // The check before did not look for it, so nothing says that it is there.
    const row = () => outreachStanding(getDb(), project.id).find((r) => r.id === 'invite_flow')!;
    expect(row()).toMatchObject({ state: 'unknown', seenMissing: false });
    await deployAndLook();
    expect(row()).toMatchObject({ state: 'missing', seenMissing: true });
    features = FEATURES;
    await deployAndLook();
    expect(row().state).toBe('ready');
  });

  it('the report lists what is there and what is missing', async () => {
    const report = async () =>
      (
        await buildReport({
          ...{ project, orgId: getActiveOrgId(), from: now - 1000, to: now, now },
        })
      ).content.sections.find((s) => s.key === 'outreach');
    expect(await report()).toBeUndefined();
    pages = NO_DESCRIPTION;
    await deployAndLook();
    const section = (await report())!;
    expect(section.figures.map((f) => [f.key, f.value])).toEqual([
      ['present', 4],
      ['missing', 1],
      ['unknown', 0],
    ]);
    expect(section.lists[0]!.items[0]).toMatchObject({ title: 'Page titles and descriptions' });
  });
});

it('a project created without the option is never looked at', async () => {
  delete project.autonomy;
  pages = NO_DESCRIPTION;
  await deployAndLook();
  expect(asked).toEqual([]);
  expect(readSiteCheck(getDb(), project.id)).toBeNull();
  expect(cards()).toEqual([]);
  await request.get(`/api/projects/${project.id}/setup-status`).expect(404);
});

it('reads the feature map of the live version, not of a newer merge', async () => {
  const cwd = path.join(mkdtempSync(path.join(tmpdir(), 'ah-outreach-')), 'app');
  createCheckout(cwd, 'App');
  const live = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
  commitOutreachFeatures(cwd, 'complete');
  const at = (ref: string) => featuresOf({ ...project, cwd } as Project, ref);
  expect(await at('HEAD')).toHaveLength(2);
  expect(await at(live)).toEqual([]);
  await expect(at('0'.repeat(40))).rejects.toThrow();

  const read = vi.fn(async () => FEATURES);
  const id = deploy();
  await createOutreachSiteChecks({
    ...{ broadcast, pauseMs: 0, origins: () => [SITE], features: read },
    orgs: () => [{ orgId: getActiveOrgId(), handle: currentDbHandle(), error: null }],
    projectsIn: () => [project],
  }).tick();
  expect(read).toHaveBeenCalledWith(project, getDeployment(id)!.ref);
});

describe('the test data', () => {
  it.each<[SeedOutreach, string[]]>([
    ['complete', []],
    ['description', ['description-missing']],
    ['walled', ['landing-needs-sign-in']],
    ['unlisted', ['sitemap-without-landing']],
    ['blocked', ['robots-blocks-landing']],
    ['robots_grows', ['robots-blocks-landing']],
    ['noindex_late', ['landing-noindex']],
    ['late_title', []],
    ['long_robots', []],
    ['switching', ['description-missing']],
  ])('has the site "%s"', async (kind, expected) => {
    const origin = `https://${OUTREACH_PROJECTS[kind]}.example-apps.com`;
    const cwd = path.join(mkdtempSync(path.join(tmpdir(), 'ah-outreach-')), 'app');
    createCheckout(cwd, 'App');
    commitOutreachFeatures(cwd, kind);
    const map = await featuresOf({ ...project, cwd } as Project, 'HEAD');
    const result = await checkOutreachSite(
      { origin, leftOut: new Set(), features: map },
      { transport: { get: async (url) => outreachAnswer(url)! }, pauseMs: 0 },
    );
    const faults = decidedFaults(result);
    expect(faults.filter((f) => !f.notClaimed).map((f) => f.code)).toEqual(expected);
    expect(faults.some((f) => f.notClaimed)).toBe(kind !== 'complete');
  });

  const seeded = async (kind: SeedOutreach) => {
    const id = OUTREACH_PROJECTS[kind];
    await createProject({ id, name: id });
    project = findProject(id)!;
    project.autonomy = autonomy();
    restore();
    restore = setLiveSiteTransport({
      get: async (url) => outreachAnswer(url)!,
      certificate: async () => ({ validTo: now, problem: null }),
    });
    job = createOutreachSiteChecks({
      ...{ broadcast, now: () => now, pauseMs: 0, features: async () => [] },
      orgs: () => [{ orgId: getActiveOrgId(), handle: currentDbHandle(), error: null }],
      projectsIn: () => [project],
      origins: () => [`https://${id}.example-apps.com`],
    });
  };

  it.each<SeedOutreach>(['robots_grows', 'noindex_late'])(
    'keeps the card of "%s" open after its second deploy',
    async (kind) => {
      await seeded(kind);
      await deployAndLook();
      await deployAndLook();
      expect(cards().map(columnOf)).toEqual(['To Do']);
      const row = outreachStanding(getDb(), project.id).find((s) => s.id === 'sitemap_robots')!;
      expect(row.state).toBe('failing');
      expect(row.reason).toContain('could not look at all of it');
    },
  );

  it('has a switch that does not end, during which nothing is recorded', async () => {
    await seeded('switching');
    seedOutreach('switching');
    seedOutreach('switching');
    await job.tick();
    expect(readSiteCheck(getDb(), project.id)).toBeNull();
    expect(cards()).toEqual([]);
  });
});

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
import { MADE_WITH_PATH, outreachStanding } from '../outreach-baseline.js';
import { OUTREACH_CARD_SOURCE } from '../outreach-site-card.js';
import {
  OUTREACH_MAX_REQUESTS,
  checkOutreachSite,
  robotsBlocks,
  type OutreachSiteTarget,
} from '../outreach-site-check.js';
import { OUTREACH_ITEM_IDS, readSiteCheck } from '../outreach-site-store.js';
import { OUTREACH_RETRY_MS, createOutreachSiteChecks, featuresOf } from '../outreach-site-watch.js';
import {
  OUTREACH_PROJECTS,
  commitOutreachFeatures,
  outreachAnswer,
  type SeedOutreach,
} from '../preview-fixture/outreach.js';
import { createCheckout } from '../preview-fixture/bulk/create-hub.js';
import { cardsNobodyWorksOn } from '../product-inputs/signals.js';
import { gatherProductInputs } from '../product-owner-inputs.js';
import { buildProductPlanPrompt, productPlanProblems } from '../product-owner-plan.js';
import { findProject } from '../project-model.js';
import { deleteProjectScopedRows } from '../project-owner-cascade.js';
import { readSetupStatus, type SetupStatusDeps } from '../project-setup-status.js';
import { setLiveSiteTransport, type SiteAnswer } from '../security-audit/live-site/transport.js';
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

function site(over: Record<string, SiteAnswer> = {}) {
  const asked: string[] = [];
  const pages = { ...GOOD, ...over };
  return {
    asked,
    get: async (url: string) => {
      asked.push(url);
      return pages[new URL(url).pathname] ?? html('Gone', { status: 404 });
    },
  };
}
const look = (over: Record<string, SiteAnswer> = {}, target: Partial<OutreachSiteTarget> = {}) =>
  checkOutreachSite(
    { ...{ origin: SITE, leftOut: new Set(), features: FEATURES }, ...target },
    { transport: site(over), pauseMs: 0 },
  );
const codes = async (...args: Parameters<typeof look>) =>
  (await look(...args)).faults.map((f) => f.code);

describe('the check of a site', () => {
  it('finds nothing wrong where everything is there', async () => {
    expect(await look()).toEqual({ faults: [], unknown: {} });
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
      (await look({ '/robots.txt': text(`User-agent: *\n${rules}`) })).faults[0]!.text;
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
    expect((await checkOutreachSite(target, { transport: s, pauseMs: 0 })).faults).toEqual([]);
    expect(s.asked.every((url) => url.startsWith(`${SITE}/`))).toBe(true);
    expect(s.asked.length).toBeLessThanOrEqual(OUTREACH_MAX_REQUESTS);
  });

  it('calls a sitemap it cannot read to its end undecided', async () => {
    const long = `<urlset>${`<url><loc>${SITE}/a</loc></url>`.repeat(5000)}`.slice(0, 128 * 1024);
    const { faults, unknown } = await look({ '/sitemap.xml': text(long) });
    expect(faults).toEqual([]);
    expect(unknown.sitemap_robots!.reason).toContain('too long');
  });

  it('calls an example page it cannot read to its end undecided', async () => {
    const whole = `${'x'.repeat(200 * 1024)}<a href="${MADE_WITH_PATH}">Made with Shop</a>`;
    const { faults, unknown } = await look({ '/p/example': html(whole.slice(0, 128 * 1024)) });
    expect(faults).toEqual([]);
    expect(unknown.made_with_link).toMatchObject({ codes: ['made-with-link-missing'] });
  });

  it('takes a link in full, with more parameters', async () => {
    const href = `${SITE}/?a=1&amp;utm_campaign=made-with`;
    expect(await codes({ '/p/example': html(`<a class='x' href='${href}'>Made</a>`) })).toEqual([]);
  });

  it('looks for nothing the plan left out, and says that it did not look', async () => {
    const nothing = { '/': html('', { status: 404 }), '/sitemap.xml': html('', { status: 404 }) };
    const all = await look(nothing, { leftOut: new Set(OUTREACH_ITEM_IDS), features: null });
    expect(all.faults).toEqual([]);
    expect(Object.keys(all.unknown).sort()).toEqual([...OUTREACH_ITEM_IDS].sort());
    const noLanding = await codes(nothing, { leftOut: new Set(['landing_page'] as const) });
    expect(noLanding).toEqual(['sitemap-missing']);
  });

  it('tells an item the app does not claim from one that is broken', async () => {
    const { faults } = await look({}, { features: [] });
    expect(faults.map((f) => [f.item, f.notClaimed])).toEqual([
      ['made_with_link', true],
      ['invite_flow', true],
    ]);
    expect((await look({}, { features: null })).unknown).toHaveProperty('invite_flow');
  });

  it('decides nothing while the site is down', async () => {
    await expect(look({ '/': html('', { status: 503 }) })).rejects.toThrow('503');
    await expect(look({ '/robots.txt': html('', { status: 500 }) })).rejects.toThrow('500');
  });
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

  it('files none for an item the app does not claim, which is missing all the same', async () => {
    features = [];
    await deployAndLook();
    expect(cards()).toEqual([]);
    expect(states()).toEqual({ ...ALL_READY, made_with_link: 'missing', invite_flow: 'missing' });
  });

  it('tries a site that is down again later', async () => {
    pages = { '/': html('', { status: 503 }) };
    await deployAndLook();
    pages = {};
    await job.tick();
    expect(readSiteCheck(getDb(), project.id)).toBeNull();
    now += OUTREACH_RETRY_MS;
    await job.tick();
    expect(states()).toEqual(ALL_READY);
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
    expect(row()).toMatchObject({ state: 'missing', seenMissing: false });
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
  ])('has the site "%s"', async (kind, expected) => {
    const origin = `https://${OUTREACH_PROJECTS[kind]}.example-apps.com`;
    const cwd = path.join(mkdtempSync(path.join(tmpdir(), 'ah-outreach-')), 'app');
    createCheckout(cwd, 'App');
    commitOutreachFeatures(cwd, kind);
    const map = await featuresOf({ ...project, cwd } as Project, 'HEAD');
    const { faults } = await checkOutreachSite(
      { origin, leftOut: new Set(), features: map },
      { transport: { get: async (url) => outreachAnswer(url)! }, pauseMs: 0 },
    );
    expect(faults.filter((f) => !f.notClaimed).map((f) => f.code)).toEqual(expected);
    expect(faults.some((f) => f.notClaimed)).toBe(kind !== 'complete');
  });
});

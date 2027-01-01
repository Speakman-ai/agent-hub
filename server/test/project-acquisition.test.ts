/**
 * Where visitors come from, from the edge's report to everything that shows it, through
 * the real app. The counts are of the fixture log, counted by the real counter.
 */
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import type supertest from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiKey } from '../api-keys-store.js';
import config from '../config.js';
import { currentDbHandle } from '../db.js';
import { goalMeasureSource } from '../goal-measure-registry.js';
import { createMembership } from '../memberships-store.js';
import { buildReport } from '../operations-report-content.js';
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import { VISITOR_TRACES, visitLog } from '../preview-fixture/visit-log.js';
import { ensureAddressLabel } from '../preview/production-domains-store.js';
import { gatherProductInputs } from '../product-owner-inputs.js';
import '../project-goals.js';
import { projectAcquisition, readSignUpPage, syncSignUpPages } from '../project-acquisition.js';
import {
  VISIT_RETENTION_DAYS,
  deleteOldVisits,
  forgetProjectVisits,
  getVisitApp,
  recordVisitBatch,
  saveSignUpPage,
} from '../project-acquisition-store.js';
import { addProjectMember } from '../project-members-store.js';
import { findProject } from '../project-model.js';
import type { Project } from '../types.js';
import { createUser } from '../users-store.js';
import { createVisitCounter } from '../visit-counter/visit-counter.js';
import type { VisitBatch } from '../visit-counter/visit-wire.js';
import type { ProjectAcquisitionWire } from '../../shared/utils/projectAcquisition.js';
import { autonomy } from './autonomy.js';
import { createProject, getRequest } from './helpers.js';
import { EDGE_ENV } from './production-edge.js';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-28T10:00:00Z');
const DAYS = { earlier: '2026-12-22', later: '2026-12-24' };
const WEEK = { from: '2026-12-21', to: '2026-12-27' };

let request: supertest.Agent;
let project: Project;
const key = () => ({ orgId: getActiveOrgId(), projectId: project.id });

async function newProject(selfRunning: boolean): Promise<Project> {
  const { id } = await createProject({ name: 'Shop' });
  const made = findProject(id as string)!;
  if (selfRunning) {
    made.autonomy = autonomy({});
    ensureAddressLabel({ orgId: getActiveOrgId(), projectId: made.id });
  }
  return made;
}

beforeAll(async () => {
  request = await getRequest();
}, 60_000);
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  project = await newProject(true);
});
afterEach(() => {
  config.apiKey = null;
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

/** The batch the edge would send of the fixture log. */
function batch(of = project, lines?: string[]): VisitBatch {
  const app = { org: getActiveOrgId(), project: of.id };
  const counter = createVisitCounter();
  for (const line of lines ?? visitLog(app, DAYS)) counter.line(line);
  return { id: randomUUID(), ...counter.take() };
}
const counted = () => {
  saveSignUpPage(key(), { path: '/sign-up', problem: null });
  recordVisitBatch(batch(), NOW);
};
const url = (id = project.id, query = `?from=${WEEK.from}&to=${WEEK.to}`) =>
  `/api/projects/${id}/acquisition${query}`;
const read = async (): Promise<ProjectAcquisitionWire> =>
  (await request.get(url()).expect(200)).body;
const short = (sources: ProjectAcquisitionWire['sources']) =>
  sources.map((s) => [s.key, s.visits, s.signUps]);

const LATER = [
  ['referrer:forum.example', 5, 1],
  ['campaign:spring-launch', 4, 1],
  ['referrer:news.example', 4, 2],
  ['referrer:search.example', 2, 0],
];

describe('the route', () => {
  it('has visits and sign-ups per source, for the period and per day', async () => {
    counted();
    const body = await read();
    expect(body).toMatchObject({
      ...WEEK,
      signUpPage: { path: '/sign-up', problem: null },
      countedUntil: new Date(NOW).toISOString(),
      totals: { visits: 18, signUps: 4 },
      landingPages: [
        { page: '/', visits: 16 },
        // Each day had one visit that began on /prices.
        { page: '', visits: 2 },
      ],
    });
    expect(short(body.sources)).toEqual([
      ['referrer:news.example', 7, 2],
      ['referrer:forum.example', 5, 1],
      ['campaign:spring-launch', 4, 1],
      ['referrer:search.example', 2, 0],
    ]);
    expect(body.days.map((d) => [d.day, d.visits, d.signUps, short(d.sources)])).toEqual([
      [DAYS.later, 15, 4, LATER],
      [DAYS.earlier, 3, 0, [['referrer:news.example', 3, 0]]],
    ]);
    const { body: one } = await request
      .get(url(project.id, `?from=${DAYS.later}&to=${DAYS.later}`))
      .expect(200);
    expect(short(one.sources)).toEqual(LATER);
  });

  it('covers the last 30 days unless asked, and refuses what is no period', async () => {
    const { body } = await request.get(url(project.id, '')).expect(200);
    expect([body.from, body.to, body.countedUntil]).toEqual(['2026-11-29', '2026-12-28', null]);
    for (const query of ['?from=x', '?from=2026-12-02&to=2026-12-01', '?from=2020-01-01']) {
      await request.get(url(project.id, query)).expect(400);
    }
  });

  it('is there only for a project created with the self-running option', async () => {
    const plain = await newProject(false);
    await request.get(url(plain.id)).expect(404);
    await request.get(url('no-such-project')).expect(404);
    // Nothing is counted for it either, whatever arrives.
    recordVisitBatch(batch(plain), NOW);
    expect(projectAcquisition(plain, WEEK)).toBeNull();
    expect(projectAcquisition({ id: plain.id, autonomy: autonomy({}) }, WEEK)!.totals.visits).toBe(
      0,
    );
    const ctx = { project: plain, now: NOW, deps: {} as never };
    const input = (await gatherProductInputs(ctx)).find((i) => i.key === 'visitor_sources')!;
    expect(input).toMatchObject({ text: '', unreadable: false });
  });

  it('answers members of the project and nobody else', async () => {
    counted();
    const person = (): string => {
      const { id } = createUser({ username: `${randomUUID()}@example.com`, passwordHash: 'h' });
      createMembership(id, getActiveOrgId(), 'User');
      return id;
    };
    const [member, stranger] = [person(), person()];
    addProjectMember(project.id, member, null);
    config.apiKey = 'acquisition-secret';
    const as = (id: string) =>
      request.get(url()).set('x-api-key', createApiKey(id, randomUUID()).token);
    expect((await as(member).expect(200)).body.totals.visits).toBe(18);
    const refused = await as(stranger).expect(404);
    expect(JSON.stringify(refused.body)).not.toContain('example');
    await request.get(url()).expect(401);
  });
});

describe('what the edge reports', () => {
  const edge = (body: unknown, token = EDGE_ENV.AGENT_HUB_PRODUCTION_EDGE_TOKEN) =>
    request
      .post('/api/production-edge/visits')
      .set('Authorization', `Bearer ${token}`)
      .send(body as object);
  const edgeOn = () => {
    for (const [name, value] of Object.entries(EDGE_ENV)) vi.stubEnv(name, value);
  };

  it('needs the token of the edge, and a Hub that has one', async () => {
    await edge(batch()).expect(404);
    edgeOn();
    await edge(batch(), 'wrong').expect(401);
    expect(projectAcquisition(project, WEEK)!.totals.visits).toBe(0);
  });

  it('counts once however often it is sent, also after an outage', async () => {
    edgeOn();
    const first = batch();
    await edge(first).expect(204);
    // The answer got lost, and the Hub was away for a while.
    await edge(first).expect(204);
    await edge(first).expect(204);
    expect((await read()).totals).toEqual({ visits: 18, signUps: 4 });
    // What was counted meanwhile comes in one batch, for the days it happened on.
    const app = { org: getActiveOrgId(), project: project.id };
    const outage = visitLog(app, { earlier: '2026-12-25', later: '2026-12-26' });
    await edge(batch(project, outage)).expect(204);
    const { days } = await read();
    expect(days.map((d) => [d.day, d.visits])).toEqual([
      ['2026-12-26', 15],
      ['2026-12-25', 3],
      [DAYS.later, 15],
      [DAYS.earlier, 3],
    ]);
    expect(short(days[0]!.sources)).toEqual(LATER);
  });

  it('cannot hold an address, a parameter or anything beside counts', async () => {
    edgeOn();
    const good = batch();
    const with_ = (over: object) => ({ ...good, sources: [{ ...good.sources[0]!, ...over }] });
    for (const bad of [
      with_({ name: 'dana@visitor.example' }),
      with_({ name: '/reset?token=1' }),
      with_({ day: 'yesterday' }),
      with_({ visits: -1 }),
      { ...good, landings: [{ ...good.landings[0]!, page: '/reset/abc123' }] },
      { ...good, id: 'x' },
    ]) {
      await edge(bad).expect(400);
    }
    // A field nobody knows is dropped.
    await edge(with_({ ip: '203.0.113.77' })).expect(204);
    await edge(batch()).expect(204);
    const db = getOrgsDb();
    const tables = ['visit_counts', 'visit_landings', 'visit_batches', 'visit_apps'];
    const stored = tables.map((t) => JSON.stringify(db.prepare(`SELECT * FROM ${t}`).all()));
    for (const trace of [...VISITOR_TRACES, '198.51.100.', 'Mozilla', 'email', 'uid', '/t/812']) {
      expect(stored.join('\n')).not.toContain(trace);
      expect(JSON.stringify(await read())).not.toContain(trace);
    }
    const columns = tables.flatMap((t) =>
      (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map((c) => c.name),
    );
    expect([...new Set(columns)].sort()).toEqual([
      ...['counted_until', 'day', 'id', 'kind', 'name', 'org_id', 'page', 'project_id'],
      ...['received_at', 'sign_up_path', 'sign_up_problem', 'sign_ups', 'visits'],
    ]);
  });

  it('is dropped for unknown apps and for days that cannot be', () => {
    const row = batch().sources[0]!;
    recordVisitBatch(
      {
        ...{ id: randomUUID(), landings: [] },
        sources: [
          { ...row, project: 'nobody' },
          { ...row, org: 'elsewhere' },
          { ...row, day: '2027-01-15' },
          { ...row, day: '2020-01-01' },
        ],
      },
      NOW,
    );
    const rows = getOrgsDb().prepare('SELECT * FROM visit_counts WHERE project_id IN (?, ?)');
    expect(rows.all('nobody', project.id)).toEqual([]);
  });
});

describe('what is shown', () => {
  const row = (over: Partial<VisitBatch['sources'][number]>) => ({
    ...{ org: getActiveOrgId(), project: project.id, day: DAYS.later },
    ...{ kind: 'referrer' as const, name: 'blog.example', visits: 1, signUps: 0 },
    ...over,
  });
  const store = (...sources: VisitBatch['sources']) =>
    recordVisitBatch({ id: randomUUID(), sources, landings: [] }, NOW);

  it('does not name a site with a single visit on a day, but does name a campaign', () => {
    store(
      row({ signUps: 1 }),
      row({ name: 'diary.example' }),
      row({ name: 'news.example', visits: 2 }),
      row({ name: 'news.example', day: DAYS.earlier }),
      row({ kind: 'campaign', name: 'made-with' }),
    );
    const { days, totals } = projectAcquisition(project, WEEK)!;
    expect(days.map((d) => short(d.sources))).toEqual([
      [
        ['other', 2, 1],
        ['referrer:news.example', 2, 0],
        ['campaign:made-with', 1, 0],
      ],
      [['other', 1, 0]],
    ]);
    expect(totals).toEqual({ visits: 6, signUps: 1 });
  });

  it('says that sign-ups are unknown, and why', () => {
    store(row({ visits: 3, signUps: null }));
    const shown = projectAcquisition(project, WEEK)!;
    expect(shown.totals).toEqual({ visits: 3, signUps: null });
    expect(shown.signUpPage.problem).toBeTruthy();
    // Declared since.
    store(row({ visits: 1, signUps: 1 }));
    expect(projectAcquisition(project, WEEK)!.totals).toEqual({ visits: 4, signUps: 1 });
  });

  it('goes with the project, and after its time', () => {
    counted();
    deleteOldVisits(NOW + VISIT_RETENTION_DAYS * DAY - 5 * DAY);
    expect(projectAcquisition(project, WEEK)!.days.map((d) => d.day)).toEqual([DAYS.later]);
    forgetProjectVisits(key());
    expect(projectAcquisition(project, WEEK)).toMatchObject({ days: [], countedUntil: null });
  });
});

describe('the others that read it', () => {
  const ctx = () => ({ project, now: NOW, deps: {} as never });
  const input = async () =>
    (await gatherProductInputs(ctx())).find((i) => i.key === 'visitor_sources')!;
  const report = async (from = WEEK.from) =>
    (
      await buildReport({
        ...{ project, orgId: getActiveOrgId(), now: NOW },
        ...{ from: Date.parse(from), to: Date.parse('2026-12-28') },
      })
    ).content.sections.find((s) => s.key === 'visitor_sources');

  it('the product owner gets the same figures', async () => {
    expect((await input()).text).toContain('No visit was counted yet');
    counted();
    const { text, unreadable } = await input();
    expect(unreadable).toBe(false);
    expect(text).toContain('- all sources: 18 visits, 4 sign-ups (22%)');
    expect(text).toContain('- `news.example`: 7 visits, 2 sign-ups (29%)');
    expect(text).toContain('- `forum.example`: 5 visits, 1 sign-up (20%)');
    expect(text).toContain('- `search.example`: 2 visits, 0 sign-ups (0%)');
    expect(text).toContain('- campaign `spring-launch`: 4 visits, 1 sign-up (25%)');
  });

  it('the operations report has them for its period', async () => {
    expect(await report()).toBeUndefined();
    counted();
    const section = (await report())!;
    expect(section.unavailable).toBeNull();
    expect(section.figures.map((f) => [f.key, Math.round(f.value)])).toEqual([
      ['visits', 18],
      ['sign_ups', 4],
      ['conversion', 22],
    ]);
    expect(section.lists[0]!.items).toEqual([
      { title: 'news.example', detail: '7 visits, 2 sign-ups, conversion 29%' },
      { title: 'forum.example', detail: '5 visits, 1 sign-up, conversion 20%' },
      { title: 'spring-launch', detail: '4 visits, 1 sign-up, conversion 25%' },
      { title: 'search.example', detail: '2 visits, 0 sign-ups, conversion 0%' },
    ]);
    // The end of a period is not in it.
    expect((await report('2026-12-27'))!.figures[0]!.value).toBe(0);
  });

  it('goals can be measured by them', async () => {
    const value = (name: string) =>
      goalMeasureSource(name)!.read({
        ...{ project, org: currentDbHandle(), orgId: getActiveOrgId(), now: NOW },
        measure: { id: 'm', name: 'M', source: name } as never,
      });
    expect(value('visits')).toHaveProperty('unreadable');
    counted();
    expect(value('visits')).toEqual({ value: 18 });
    expect(value('sign_ups')).toEqual({ value: 4 });
    expect(value('sign_up_conversion')).toEqual({ value: (4 / 18) * 100 });
    saveSignUpPage(key(), { path: null, problem: 'Nothing declared.' });
    expect(value('sign_ups')).toEqual({ unreadable: 'Nothing declared.' });
  });
});

describe('the sign-up page', () => {
  const declare = (feature: string) => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'sign-up-'));
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
        ...{ cwd, stdio: 'pipe' },
      });
    git('init', '-q', '-b', 'main');
    mkdirSync(path.join(cwd, '.agent-hub'));
    writeFileSync(
      path.join(cwd, '.agent-hub/features.yaml'),
      `version: 1\nfeatures:\n  - id: join\n    name: Join\n    steps: [Open it]\n    proof: [It is there]\n${feature}`,
    );
    git('add', '.');
    git('commit', '-q', '-m', 'Map');
    project.cwd = cwd;
  };

  it('is read from the committed feature map', async () => {
    declare('    route: /join\n    signUp: true\n');
    expect(await readSignUpPage(project)).toEqual({ path: '/join', problem: null });
    declare('    route: /join\n');
    expect(await readSignUpPage(project)).toMatchObject({
      path: null,
      problem: expect.stringContaining('signUp: true'),
    });
    declare('    route: /#/join\n    signUp: true\n');
    expect(await readSignUpPage(project)).toMatchObject({
      path: null,
      problem: expect.stringContaining('#'),
    });
    declare('    route: /?page=sign-up\n    signUp: true\n');
    expect(await readSignUpPage(project)).toMatchObject({
      path: null,
      problem: expect.stringContaining('?'),
    });
    declare('    route: [\n');
    expect(await readSignUpPage(project)).toBeNull();
  });

  it('is kept while the map cannot be read, and only for self-running projects', async () => {
    const plain = await newProject(false);
    const orgs = () => [{ orgId: getActiveOrgId(), handle: currentDbHandle(), error: null }];
    const sync = (readPage: () => Promise<{ path: string; problem: null } | null>) =>
      syncSignUpPages({ orgs, projectsIn: () => [project, plain], read: readPage });
    await sync(async () => ({ path: '/join', problem: null }));
    await sync(async () => null);
    await sync(() => Promise.reject(new Error('locked')));
    expect(getVisitApp(key())?.signUpPath).toBe('/join');
    expect(getVisitApp({ orgId: getActiveOrgId(), projectId: plain.id })).toBeNull();
  });
});

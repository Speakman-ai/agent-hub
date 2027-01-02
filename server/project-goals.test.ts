/**
 * The goals of a self-running project over HTTP, against real repositories and the
 * stores the measures are read from. No engine and no network.
 */
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import express from 'express';
import supertestOf from 'supertest';
import type supertest from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { getDb, initDb } from './db.js';
import { tryAutoMergeArmedNativePr } from './native-pr/auto-merge-armed.js';
import { mergePullRequest, type LandCheck } from './native-pr/merge.js';
import { revertPullRequest } from './native-pr/revert.js';
import {
  goalMeasureSource,
  goalMeasureSources,
  registerGoalMeasureSource,
} from './goal-measure-registry.js';
import { createCheckout } from './preview-fixture/bulk/create-hub.js';
import {
  SEEDED_MEASURES,
  commitGoals,
  seedGoalMeasures,
  type SeedGoals,
} from './preview-fixture/project-goals.js';
import { noteAppState } from './preview/production-health-history.js';
import {
  getInstance,
  insertInstance,
  patchInstance,
  setCurrentInstanceId,
} from './preview/production-environment-store.js';
import { getActiveOrgId } from './orgs.js';
import { gatherProductInputs } from './product-owner-inputs.js';
import {
  goalMeasureAt,
  goalMeasureHistory,
  readProjectGoals,
  recordGoalMeasures,
} from './project-goals.js';
import { goalsGithubMerge, goalsRefuseAutomatedMerge } from './project-goals-merge.js';
import { GOAL_HISTORY_DAYS, personSavedGoals, recordGoalValue } from './project-goals-store.js';
import { parseGoalsFile } from './project-goals-file.js';
import createProjectGoalsRoutes from './routes/project-goals.js';
import {
  setProvisioningExecutorFactory,
  resetProvisioningExecutorFactory,
} from './routes/provisioning.js';
import { createTemplateExecutor } from './provisioning/template-executor.js';
import { autonomy } from './test/autonomy.js';
import { getRequest } from './test/helpers.js';
import type { Project, RouteDeps, SessionRow } from './types.js';
import {
  PROJECT_GOALS_FILE,
  type GoalMeasure,
  type ProjectGoalsWire,
} from '../shared/utils/projectGoals.js';

/** Called before each git command, so a test can act while a save or a merge waits for one. */
let onGit: ((args: readonly string[]) => void) | null = null;
vi.mock('./git-exec.js', async (importActual) => {
  const actual = await importActual<typeof import('./git-exec.js')>();
  return {
    ...actual,
    execGit: async (...call: Parameters<typeof actual.execGit>) => {
      onGit?.(call[0]);
      return actual.execGit(...call);
    },
  };
});

let request: supertest.Agent;
let deps: RouteDeps;
const removers: Array<() => void> = [];

beforeAll(async () => {
  request = await getRequest();
  deps = (await import('./index.js')).routeDeps as RouteDeps;
}, 60_000);
afterEach(() => {
  for (const remove of removers.splice(0)) remove();
  resetProvisioningExecutorFactory();
  onGit = null;
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

async function make(
  kind: SeedGoals | null = 'readable',
  over: Partial<Project> = {},
): Promise<Project> {
  const id = `goals-${randomUUID().slice(0, 8)}`;
  const cwd = path.join(mkdtempSync(path.join(realpathSync(tmpdir()), 'ah-goals-')), 'shop');
  createCheckout(cwd, 'Shop');
  if (kind) commitGoals(cwd, kind);
  await request
    .post('/api/projects')
    .send({ id, name: 'Shop', cwd, commands: { install: 'true' } })
    .expect(201);
  await request
    .post('/api/agents')
    .send({ id: `${id}-dev`, projectId: id, name: 'Dev', engine: 'claude-code', role: 'dev' })
    .expect(201);
  const project = deps.findProject(id)!;
  Object.assign(project, { autonomy: autonomy({ level: 'supervised', ownerUserId: null }) }, over);
  return project;
}

const urlOf = (project: Project) => `/api/projects/${project.id}/goals`;
const goalsOf = async (project: Project): Promise<ProjectGoalsWire> =>
  (await request.get(urlOf(project)).expect(200)).body;
const measure = (source: string, over: Partial<GoalMeasure> = {}): GoalMeasure => ({
  ...{ id: 'm', name: 'M', source, unit: null },
  ...over,
});
const values = (wire: { measures: ProjectGoalsWire['measures'] }) =>
  Object.fromEntries(wire.measures.map((m) => [m.id, m.value ?? m.reason]));

/** Edit through the route: `change` gets the goals the edit starts from. */
async function edit(project: Project, addition: string) {
  const wire = await goalsOf(project);
  const { version, goals } = wire.pending?.document ?? wire.document!;
  return request
    .put(urlOf(project))
    .send({ version, goals: { ...goals!, must: `${goals!.must}\n${addition}` } });
}

/** Another organization, active from when `switchTo` is called to the end of the test. */
function otherOrg() {
  const home = path.dirname(getDb().name);
  const dir = mkdtempSync(path.join(realpathSync(tmpdir()), 'ah-goals-org-'));
  const back = () => initDb(home);
  removers.push(back);
  return { switchTo: () => initDb(dir), back, isActive: () => path.dirname(getDb().name) === dir };
}
const count = (table: string, project: Project): number =>
  getDb()
    .prepare(`SELECT COUNT(*) FROM ${table} WHERE project_id = ?`)
    .pluck()
    .get(project.id) as number;

describe('a project created without the option', () => {
  it('has no goals, also when its repository has the file', async () => {
    const project = await make('readable', { autonomy: undefined });
    seedGoalMeasures(project.id);
    await request.get(urlOf(project)).expect(404);
    await request.put(urlOf(project)).send({ version: null, content: 'x' }).expect(404);
    await request
      .put(`${urlOf(project)}/measures/traders/value`)
      .send({ value: 1 })
      .expect(404);
    expect(await readProjectGoals(project)).toBeNull();
    expect(goalMeasureAt(project, measure('replay_sessions'), new Date())).toBeNull();
    expect(goalMeasureHistory(project, measure('replay_sessions'), '2000', '3000')).toEqual([]);
    await request.get('/api/projects/nope/goals').expect(404);
  });
});

describe('GET goals', () => {
  it('returns the parsed file and what each source holds, with the read time', async () => {
    const project = await make();
    seedGoalMeasures(project.id);
    const before = new Date().toISOString();
    const wire = await goalsOf(project);
    expect(wire.canEdit).toBe(true);
    expect(wire.document).toMatchObject({ parseError: null, raw: null });
    expect(wire.document!.goals!.mustNot).toMatch(/^A till/);
    expect(values(wire)).toEqual({
      ...SEEDED_MEASURES,
      traders: 'Nobody has entered a number yet.',
    });
    for (const m of wire.measures.filter((one) => !one.entered)) {
      expect(m.readAt! >= before).toBe(true);
    }
    expect(wire.sources.map((s) => s.key)).toEqual([
      ...[
        'replay_sessions',
        'visits',
        'sign_ups',
        'sign_up_conversion',
        'revenue',
        'monthly_recurring_revenue',
        'paying_customers',
        'log_error_rate',
        'support_tickets',
        'deploy_health',
      ],
      ...['rollbacks', 'uptime', 'restarts', 'entered_number'],
    ]);
  });

  it('reports a malformed file, a missing one and a missing repository', async () => {
    const malformed = await goalsOf(await make('malformed'));
    expect(malformed.document).toMatchObject({ goals: null, parseError: expect.any(String) });
    expect(malformed.document!.raw).toContain('never closed');
    expect(malformed.measures).toEqual([]);
    expect((await goalsOf(await make(null))).document).toEqual({
      ...{ version: null, goals: null, parseError: null, raw: null },
    });
    expect((await goalsOf(await make(null, { cwd: '/nowhere' }))).document).toBeNull();
  });

  it('says why a source has nothing to read', async () => {
    const project = await make();
    expect(values(await goalsOf(project))).toMatchObject({
      visits: 'Recording of whole visits is off for this project, and none has arrived.',
      errors: 'No log line arrived in the last 24 hours.',
      support: 0,
      deploys: 'Nothing was deployed to production yet.',
    });
  });
});

describe('the registry of sources', () => {
  const add = (key: string, read: () => number | Promise<number>) => {
    removers.push(
      registerGoalMeasureSource({
        ...{ key, label: `Label of ${key}`, description: 'D.', unit: 'usd', order: 500 },
        read: async () => ({ value: await read() }),
      }),
    );
  };

  it('refuses a taken or malformed key, and lists by order', () => {
    expect(() => add('uptime', () => 1)).toThrow(/registered already/);
    expect(() => add('Up-Time', () => 1)).toThrow(/snake_case/);
    add('donations', () => 1);
    expect(
      goalMeasureSources()
        .map((s) => s.key)
        .slice(-2),
    ).toEqual(['donations', 'entered_number']);
  });

  it('reads a source another module added, and holds no answer back for one that fails', async () => {
    const project = await make(null);
    add('donations', () => 12.3456);
    add('broken', () => {
      throw new Error('secret detail');
    });
    add('odd', () => NaN);
    mkdirSync(path.join(project.cwd!, '.agent-hub'), { recursive: true });
    const lines = ['donations', 'broken', 'odd', 'gone'].map(
      (k) => `  - {name: ${k}, source: ${k}}`,
    );
    writeFileSync(
      path.join(project.cwd!, PROJECT_GOALS_FILE),
      `---\naudience: a\nmust: b\nmeasures:\n${lines.join('\n')}\n---\n`,
    );
    git(project.cwd!, 'add', '-A');
    git(project.cwd!, 'commit', '-q', '-m', 'goals');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const wire = await goalsOf(project);
    vi.restoreAllMocks();
    expect(values(wire)).toEqual({
      ...{ donations: 12.35, gone: 'Agent Hub has no source called gone.' },
      ...{
        broken: 'Agent Hub could not read this now.',
        odd: 'Agent Hub could not read this now.',
      },
    });
    expect(wire.measures[0]).toMatchObject({ sourceLabel: 'Label of donations', valueUnit: 'usd' });
    expect(wire.measures[3]).toMatchObject({ sourceLabel: null });
  });

  it('reads uptime and restarts of the production app', async () => {
    const project = await make();
    const read = (key: string) => {
      const source = goalMeasureSources().find((s) => s.key === key)!;
      const ctx = { project, orgId: getActiveOrgId(), measure: measure(key), now: Date.now() };
      return source.read(ctx as never);
    };
    expect(read('uptime')).toHaveProperty('unreadable');
    expect(read('restarts')).toHaveProperty('unreadable');
    const id = randomUUID();
    insertInstance({
      ...{ id, orgId: getActiveOrgId(), projectId: project.id, slot: 'live', size: 'small' },
      ...{ commitSha: 'abcdef0123', imageId: 'x', copyPlanOf: null, startedBy: null, now: 1 },
    });
    setCurrentInstanceId(getActiveOrgId(), project.id, id);
    const now = Date.now();
    patchInstance(id, { state: 'live' });
    for (const ago of [3, 2, 1]) noteAppState(getInstance(id)!, now - ago * 60_000);
    patchInstance(id, { state: 'unhealthy' });
    noteAppState(getInstance(id)!, now);
    expect(read('uptime')).toEqual({ value: 75 });
    expect(read('restarts')).toEqual({ value: 0 });
  });
});

describe('a number a person enters', () => {
  it('is the current value at once, with the time and who entered it', async () => {
    const project = await make();
    const url = `${urlOf(project)}/measures/traders/value`;
    const of = (wire: ProjectGoalsWire) => wire.measures.find((m) => m.id === 'traders')!;
    const first = of((await request.put(url).send({ value: 37 }).expect(200)).body);
    expect(first).toMatchObject({ value: 37, valueUnit: 'traders', entered: true });
    await request.put(url).send({ value: 42 }).expect(200);
    const second = of(await goalsOf(project));
    expect(second.value).toBe(42);
    expect(second.readAt! >= first.readAt!).toBe(true);

    await request.put(url).send({ value: '7' }).expect(400);
    await request.put(url).set('X-Agent-Hub-Session-Id', 's').send({ value: 7 }).expect(403);
    await request
      .put(`${urlOf(project)}/measures/visits/value`)
      .send({ value: 7 })
      .expect(409);
    await request
      .put(`${urlOf(project)}/measures/nope/value`)
      .send({ value: 7 })
      .expect(404);
    expect(of(await goalsOf(project)).value).toBe(42);
  });
});

describe('the history of a measure', () => {
  it('keeps the last value of a day, for a year and a bit', async () => {
    const project = await make();
    const visits = measure('replay_sessions');
    const write = (value: number, at: string) =>
      recordGoalValue(getDb(), project.id, 'replay_sessions', value, new Date(at));
    write(1, '2026-01-01T10:00:00Z');
    write(2, '2026-03-01T10:00:00Z');
    write(3, '2026-03-01T20:00:00Z');
    write(4, '2026-03-02T10:00:00Z');
    const history = () => goalMeasureHistory(project, visits, '2026-01-01', '2028-01-01');
    expect(history().map((v) => v.value)).toEqual([1, 3, 4]);
    expect(goalMeasureAt(project, visits, new Date('2026-03-02T00:00:00Z'))!.value).toBe(3);
    expect(goalMeasureAt(project, visits, new Date('2025-03-02T00:00:00Z'))).toBeNull();
    const later = Date.parse('2026-01-02T10:00:00Z') + GOAL_HISTORY_DAYS * 86_400_000;
    write(5, new Date(later).toISOString());
    expect(history().map((v) => v.value)).toEqual([3, 4, 5]);
  });

  it('has a gap where the source could not be read, and no older value for it', async () => {
    const project = await make();
    const source = goalMeasureSource('support_tickets')!;
    const original = source.read;
    const readAs = async (read: typeof source.read) => {
      source.read = read;
      await recordGoalMeasures([project]);
    };
    const now = () => goalMeasureAt(project, measure('support_tickets'), new Date());
    recordGoalValue(getDb(), project.id, 'support_tickets', 8, new Date(Date.now() - 86_400_000));
    try {
      await readAs(() => {
        throw new Error('locked');
      });
      expect(now()).toMatchObject({
        value: null,
        unreadable: 'Agent Hub could not read this now.',
      });
      await readAs(() => ({ value: 3 }));
      expect(now()).toMatchObject({ value: 3, unreadable: null });
      // A failure does not undo what was read that day, a source that has nothing does.
      await readAs(() => {
        throw new Error('locked');
      });
      expect(now()).toMatchObject({ value: 3 });
      await readAs(() => ({ unreadable: 'Nothing was measured.' }));
      expect(now()).toMatchObject({ value: null, unreadable: 'Nothing was measured.' });
    } finally {
      source.read = original;
    }
    const history = goalMeasureHistory(project, measure('support_tickets'), '2000', '3000');
    expect(history.map((r) => r.value)).toEqual([8, null]);
  });

  it('leaves out of a plan what is of another Stripe account', async () => {
    const project = await make();
    const source = goalMeasureSource('support_tickets')!;
    const original = source.read;
    const day = (ago: number) => new Date(Date.now() - ago * 86_400_000);
    const write = (value: number, ago: number, basis: string | null) =>
      recordGoalValue(getDb(), project.id, 'support_tickets', value, day(ago), null, basis);
    write(701, 21, null);
    write(702, 14, 'acct_a:1');
    for (let ago = 7; ago > 0; ago--) write(703, ago, 'acct_b:2');
    const planned = async () =>
      (await gatherProductInputs({ project, now: Date.now(), deps: {} as never })).find(
        (i) => i.key === 'goals',
      )!.text;
    try {
      source.read = () => ({ value: 704, basis: 'acct_b:2' });
      const text = await planned();
      for (const shown of ['703', '704', 'Earlier values are left out']) {
        expect(text).toContain(shown);
      }
      for (const other of ['701', '702']) expect(text).not.toContain(other);
      source.read = () => ({ unreadable: 'Stripe was not read yet.', basis: 'acct_a:3' });
      expect(await planned()).not.toMatch(/70[1-4]/);
    } finally {
      source.read = original;
    }
  });

  it('is written by the job, but not for a project with the option off', async () => {
    const [on, off] = [await make(), await make()];
    off.autonomy = autonomy({ enabled: false });
    await recordGoalMeasures([on, off]);
    const now = new Date();
    expect(goalMeasureAt(on, measure('support_tickets'), now)).toMatchObject({ value: 0 });
    expect(goalMeasureAt(off, measure('support_tickets'), now)).toBeNull();
  });

  it('ends with the project', async () => {
    const project = await make();
    await goalsOf(project);
    const count = () =>
      getDb()
        .prepare('SELECT COUNT(*) FROM goal_measure_values WHERE project_id = ?')
        .pluck()
        .get(project.id);
    expect(count()).toBe(1);
    await request.delete(`/api/projects/${project.id}`).expect(204);
    expect(count()).toBe(0);
  });
});

describe('editing the goals', () => {
  const committed = (session: SessionRow, rev = 'HEAD') =>
    git(session.worktree_path!, 'show', `${rev}:${PROJECT_GOALS_FILE}`);
  const refused = async (project: Project, body: object, status: number, code: string) => {
    const res = await request.put(urlOf(project)).send(body).expect(status);
    expect(res.body.code).toBe(code);
  };

  it('commits the change in a session, continues it there, and changes nothing until it is merged', async () => {
    const project = await make();
    const { version, goals } = (await goalsOf(project)).document!;
    const res = await edit(project, 'Must work offline on a phone');
    expect(res.status).toBe(201);
    const session = deps.stmts.getSession.get(res.body.session.id) as SessionRow;
    const parsed = parseGoalsFile(committed(session)).goals!;
    expect(parsed).toEqual({ ...goals, must: `${goals!.must}\nMust work offline on a phone` });
    expect(git(session.worktree_path!, 'status', '--porcelain')).toBe('');
    expect(git(session.worktree_path!, 'diff', '--name-only', 'HEAD~1')).toBe(PROJECT_GOALS_FILE);

    const wire = await goalsOf(project);
    expect(wire.document!.version).toBe(version);
    expect(wire.pending).toMatchObject({ sessionId: session.id, open: true });
    expect(wire.pending!.document.goals).toEqual(parsed);

    // From the version on the default branch it would drop the first edit.
    await refused(project, { version, goals }, 409, 'goals_changed');
    const again = await edit(project, 'Must print');
    expect(again.body.session.id).toBe(session.id);
    expect(committed(session)).toContain('Must work offline on a phone');
    expect(committed(session)).toContain('Must print');

    git(project.cwd!, 'fetch', '-q', session.worktree_path!, 'HEAD');
    git(project.cwd!, 'merge', '-q', '--ff-only', 'FETCH_HEAD');
    const merged = (await readProjectGoals(project, { fresh: true }))!;
    expect(merged.document!.goals!.must).toContain('Must print');
    expect((await goalsOf(project)).pending).toBeNull();
  });

  it('takes one of two saves that overlap, with and without an edit under way', async () => {
    const project = await make();
    const sessions = () =>
      getDb()
        .prepare('SELECT COUNT(*) FROM sessions WHERE agent_id = ? AND deleted_at IS NULL')
        .pluck()
        .get(`${project.id}-dev`);
    for (const round of ['first', 'second']) {
      const wire = await goalsOf(project);
      const { version, goals } = wire.pending?.document ?? wire.document!;
      const texts = [`${round} from one tab`, `${round} from another tab`];
      const answers = await Promise.all(
        texts.map((must) =>
          request.put(urlOf(project)).send({ version, goals: { ...goals!, must } }),
        ),
      );
      expect(answers.map((a) => a.status).sort()).toEqual([201, 409]);
      expect(answers.find((a) => a.status === 409)!.body.code).toBe('goals_changed');
      const won = answers.findIndex((a) => a.status === 201);
      const { session } = answers[won]!.body;
      expect(parseGoalsFile(committed(session)).goals!.must).toBe(texts[won]);
      expect(git(session.worktree_path!, 'status', '--porcelain')).toBe('');
      expect(sessions()).toBe(1);
    }
  });

  it('stays in its organization when another becomes active while the session is set up', async () => {
    const project = await make();
    const other = otherOrg();
    const provision = deps.provisionSessionWorkspace!;
    const spy = vi.spyOn(deps, 'provisionSessionWorkspace').mockImplementation(async (id) => {
      const worktree = await provision(id);
      other.switchTo();
      return worktree;
    });
    removers.push(() => spy.mockRestore());
    expect((await edit(project, 'Must print')).status).toBe(201);
    expect(other.isActive()).toBe(true);
    expect(count('project_goal_edits', project)).toBe(0);
    other.back();
    expect(count('project_goal_edits', project)).toBe(1);
    expect((await goalsOf(project)).pending).toMatchObject({ open: true });
  });

  it('stays in its organization when another becomes active while the commit is pending', async () => {
    const project = await make();
    const other = otherOrg();
    onGit = (args) => {
      if (args[0] === 'commit') other.switchTo();
    };
    // The first makes a session, the second goes on in it.
    for (const text of ['Must print', 'Must work offline']) {
      const res = await edit(project, text);
      expect(res.status).toBe(201);
      const { session } = res.body as { session: SessionRow };
      expect(other.isActive()).toBe(true);
      expect(count('project_goal_edits', project)).toBe(0);
      expect(getDb().prepare('SELECT COUNT(*) FROM sessions').pluck().get()).toBe(0);
      const blob = git(session.worktree_path!, 'rev-parse', `HEAD:${PROJECT_GOALS_FILE}`);
      expect(personSavedGoals(getDb(), project.id, blob, [session.id])).toBe(false);
      // The project with this id there has no pending edit.
      expect((await goalsOf(project)).pending).toBeNull();
      other.back();
      expect(personSavedGoals(getDb(), project.id, blob, [session.id])).toBe(true);
      expect((await goalsOf(project)).pending).toMatchObject({ sessionId: session.id });
    }
    expect(count('project_goal_edits', project)).toBe(2);
  });

  it('takes back its session in its organization when the commit fails after a switch', async () => {
    const project = await make();
    const other = otherOrg();
    const wire = await goalsOf(project);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    removers.push(() => error.mockRestore());
    onGit = (args) => {
      if (args[0] !== 'commit') return;
      other.switchTo();
      throw new Error('disk full');
    };
    await edit(project, 'Must print').then((res) => expect(res.status).toBe(500));
    expect(other.isActive()).toBe(true);
    expect(count('project_goal_edits', project)).toBe(0);
    other.back();
    onGit = null;
    expect(count('project_goal_edits', project)).toBe(0);
    const left = getDb()
      .prepare('SELECT deleted_at IS NOT NULL FROM sessions WHERE agent_id = ?')
      .pluck()
      .all(`${project.id}-dev`);
    expect(left).toEqual([1]);
    expect((await goalsOf(project)).pending).toBeNull();
    // Nothing is left that would refuse the same edit.
    expect(wire.document!.version).toBe((await goalsOf(project)).document!.version);
    expect((await edit(project, 'Must print')).status).toBe(201);
  });

  it('repairs a malformed file, and takes no other', async () => {
    const project = await make('malformed');
    const { version, raw } = (await goalsOf(project)).document!;
    await refused(project, { version, content: raw }, 400, 'goals_invalid');
    const content = raw!.replace('must: [', 'must: ');
    const { session } = (await request.put(urlOf(project)).send({ version, content }).expect(201))
      .body;
    expect(parseGoalsFile(committed(session)).goals!.must).toBe('Print the baking list');
  });

  it('refuses what does not fit, an older version, no change and no agent', async () => {
    const project = await make();
    const { version, goals } = (await goalsOf(project)).document!;
    const six = Array.from({ length: 6 }, (_, i) => measure('uptime', { id: `m${i}` }));
    await refused(project, { version, goals: { ...goals, measures: six } }, 400, 'goals_invalid');
    await refused(project, { version, goals: { ...goals, must: '' } }, 400, 'goals_invalid');
    await refused(project, { version }, 400, 'goals_invalid');
    await refused(project, { version: null, goals: { ...goals, must: 'x' } }, 409, 'goals_changed');
    await refused(project, { version, goals }, 400, 'nothing_changed');
    project.agents = [];
    await refused(project, { version, goals: { ...goals, must: 'x' } }, 409, 'no_agent');
  });

  it('is for an Admin or Owner as a person; a User reads the same', async () => {
    const project = await make();
    const as = (authRole: string) => {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        Object.assign(req, { authRole });
        next();
      });
      app.use(createProjectGoalsRoutes(deps));
      return supertestOf(app);
    };
    const [admin, user] = [
      (await as('Admin').get(urlOf(project))).body,
      (await as('User').get(urlOf(project))).body,
    ];
    expect(admin.canEdit).toBe(true);
    expect(user).toEqual({ ...admin, canEdit: false });
    const body = { version: admin.document.version, content: 'x' };
    const byUser = await as('User').put(urlOf(project)).send(body);
    expect([byUser.status, byUser.body.code]).toEqual([403, 'goals_require_admin']);
    const byAgent = await as('Owner')
      .put(urlOf(project))
      .set('X-Agent-Hub-Session-Id', 's')
      .send(body);
    expect([byAgent.status, byAgent.body.code]).toEqual([403, 'goals_require_person']);
  });
});

describe('an automated merge', () => {
  /** What automation is told when it wants to merge what is in the checkout now. */
  function refusal(
    project: Project,
    checkout: string,
    sessions: string[] = [],
    base = 'main',
    db = getDb(),
  ): Promise<string | null> {
    const stmts = {
      listFinalizeRunsByPushedHeadSha: { all: () => sessions.map((id) => ({ session_id: id })) },
    };
    return goalsRefuseAutomatedMerge(db, stmts as never, project, {
      repoPath: checkout,
      baseSha: git(checkout, 'rev-parse', base),
      headSha: git(checkout, 'rev-parse', 'HEAD'),
    });
  }
  const commitChange = (cwd: string, file: string, text: string) => {
    execFileSync('sh', ['-c', 'printf %s "$1" >> "$2"', 'sh', text, file], { cwd });
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-q', '-m', 'change');
  };

  it("holds an agent's change of the goals only on a supervised project", async () => {
    const project = await make();
    const cwd = project.cwd!;
    git(cwd, 'branch', '-M', 'main');
    git(cwd, 'checkout', '-q', '-b', 'work');
    commitChange(cwd, 'other.txt', 'x');
    expect(await refusal(project, cwd)).toBeNull();
    commitChange(cwd, PROJECT_GOALS_FILE, 'Agents know best.\n');
    expect(await refusal(project, cwd)).toMatch(/changes the project goals.*a person merges/);
    for (const other of [
      autonomy({ level: 'self_running' }),
      autonomy({ level: 'supervised', enabled: false }),
      undefined,
    ]) {
      expect(await refusal({ ...project, autonomy: other } as Project, cwd)).toBeNull();
    }
    // A base that moved on is no change of this branch.
    git(cwd, 'checkout', '-q', '-b', 'late', 'main');
    git(cwd, 'checkout', '-q', 'main');
    git(cwd, 'merge', '-q', '--ff-only', 'work');
    git(cwd, 'checkout', '-q', 'late');
    commitChange(cwd, 'late.txt', 'x');
    expect(await refusal(project, cwd)).toBeNull();
    git(cwd, 'rm', '-q', PROJECT_GOALS_FILE);
    git(cwd, 'commit', '-q', '-m', 'drop');
    expect(await refusal(project, cwd)).toMatch(/changes the project goals/);
  });

  it('is judged against the branch it goes into, not the default one', async () => {
    const project = await make();
    const cwd = project.cwd!;
    git(cwd, 'branch', '-M', 'main');
    git(cwd, 'checkout', '-q', '-b', 'release');
    commitChange(cwd, PROJECT_GOALS_FILE, 'Only on release.\n');
    git(cwd, 'checkout', '-q', '-b', 'feature');
    git(cwd, 'checkout', '-q', 'main', '--', PROJECT_GOALS_FILE);
    git(cwd, 'commit', '-q', '-m', 'back to what main has');
    expect(await refusal(project, cwd, [], 'main')).toBeNull();
    expect(await refusal(project, cwd, [], 'release')).toMatch(/changes the project goals/);

    // The merge itself hands over the commits of the branch it merges into.
    const land = (branch: string) =>
      mergePullRequest({
        ...{ repoPath: cwd, baseBranch: branch, headBranch: 'feature', prNumber: null },
        ...{ prTitle: 't', prBody: '', method: 'squash', actor: 'auto', deleteHeadBranch: false },
        checkLand: (commits) =>
          goalsRefuseAutomatedMerge(
            getDb(),
            { listFinalizeRunsByPushedHeadSha: { all: () => [] } } as never,
            project,
            commits,
          ),
      });
    const before = git(cwd, 'rev-parse', 'release');
    expect(await land('release')).toMatchObject({ ok: false, reason: 'refused' });
    expect(git(cwd, 'rev-parse', 'release')).toBe(before);
  });

  it('lands the file a person saved, and not what an agent made of it after', async () => {
    const project = await make();
    git(project.cwd!, 'branch', '-M', 'main');
    const { session } = (await edit(project, 'Must print')).body as { session: SessionRow };
    const worktree = session.worktree_path!;
    if (!git(worktree, 'branch', '--list', 'main')) git(worktree, 'branch', 'main', 'HEAD~1');
    expect(await refusal(project, worktree, [session.id])).toBeNull();
    // The same text from another session is not what the person saved there.
    expect(await refusal(project, worktree, ['another'])).not.toBeNull();
    commitChange(worktree, PROJECT_GOALS_FILE, 'And more.\n');
    expect(await refusal(project, worktree, [session.id])).not.toBeNull();
  });

  it('takes the word of its own organization, whichever is active when it lands', async () => {
    const project = await make();
    git(project.cwd!, 'branch', '-M', 'main');
    const { session } = (await edit(project, 'Must print')).body as { session: SessionRow };
    const worktree = session.worktree_path!;
    if (!git(worktree, 'branch', '--list', 'main')) git(worktree, 'branch', 'main', 'HEAD~1');
    const own = getDb();
    const other = otherOrg();
    other.switchTo();
    expect(await refusal(project, worktree, [session.id], 'main', own)).toBeNull();
    expect(await refusal(project, worktree, [session.id])).toMatch(/a person merges/);
  });

  it('that began before a switch is judged in its organization', async () => {
    const project = await make();
    git(project.cwd!, 'branch', '-M', 'main');
    const { session } = (await edit(project, 'Must print')).body as { session: SessionRow };
    const worktree = session.worktree_path!;
    if (!git(worktree, 'branch', '--list', 'main')) git(worktree, 'branch', 'main', 'HEAD~1');
    const other = otherOrg();
    let told: string | null | undefined;
    const merged = await tryAutoMergeArmedNativePr(
      {
        stmts: {
          getPullRequestByNumber: { get: () => ({ status: 'open', auto_merge: 1 }) },
          listFinalizeRunsByPushedHeadSha: { all: () => [{ session_id: session.id }] },
        },
        nativePr: {
          merge: async (args: { landCheck: LandCheck }) => {
            other.switchTo();
            told = await args.landCheck({
              repoPath: worktree,
              baseSha: git(worktree, 'rev-parse', 'main'),
              headSha: git(worktree, 'rev-parse', 'HEAD'),
            });
            return { ok: true };
          },
        },
      } as never,
      { project, number: 1 },
    );
    expect(merged).toEqual({ merged: true });
    expect(told).toBeNull();
  });

  it('has its counterpart in Revert: an agent cannot take back a change of the goals', async () => {
    const project = await make('readable', { gitHost: 'agenthub' });
    const cwd = project.cwd!;
    git(cwd, 'branch', '-M', 'main');
    commitChange(cwd, PROJECT_GOALS_FILE, 'A person merged this.\n');
    const mergedSha = git(cwd, 'rev-parse', 'main');
    // The real revert, on the checkout in place of a hosted repository.
    const spy = vi.spyOn(deps.nativePr!, 'revert').mockImplementation(async (args) => {
      const result = await revertPullRequest({
        ...{ repoPath: cwd, baseBranch: 'main', mergedSha, prNumber: 1, actor: 'a' },
        checkLand: args.landCheck,
      });
      return result.ok
        ? { ok: true, revertSha: result.revertSha }
        : { ok: false, status: 409, error: result.detail };
    });
    removers.push(() => spy.mockRestore());
    const url = `/api/projects/${project.id}/pulls/1/revert`;
    const refused = await request.post(url).set('X-Agent-Hub-Session-Id', 's').expect(409);
    expect(refused.body.error).toMatch(/changes the project goals/);
    expect(git(cwd, 'rev-parse', 'main')).toBe(mergedSha);
    await request.post(url).expect(200);
    expect(git(cwd, 'show', `main:${PROJECT_GOALS_FILE}`)).not.toContain('A person merged');
  });

  it('of a GitHub pull request is judged by its commits and pinned to the head', async () => {
    const project = await make();
    const saved = (await edit(project, 'Must print')).body.session as SessionRow;
    const blob = git(saved.worktree_path!, 'rev-parse', `HEAD:${PROJECT_GOALS_FILE}`);
    const runs = [{ session_id: saved.id }];
    const stmts = { listFinalizeRunsByPushedHeadSha: { all: () => runs } } as never;
    const ask = (files: object[] | undefined, projects = [project], db = getDb()) =>
      goalsGithubMerge(db, stmts, projects, { repo: 'o/r', number: '4' }, (async (url: string) => {
        if (url === '/repos/o/r/pulls/4')
          return { head: { sha: 'h1' }, base: { ref: 'release/2' } };
        // Into the branch it targets, whatever the default branch is.
        expect(url).toBe('/repos/o/r/compare/release%2F2...h1');
        return { files };
      }) as never);
    const other = { filename: 'a.ts', sha: 'x', status: 'modified' };
    const goals = { filename: PROJECT_GOALS_FILE, sha: blob, status: 'modified' };
    const held = expect.stringMatching(/a person merges/);
    const unknown = expect.stringMatching(/could not tell/);

    expect(await ask([other])).toEqual({ refusal: null, headSha: 'h1' });
    expect(await ask([other, goals])).toEqual({ refusal: null, headSha: 'h1' });
    expect(await ask([{ ...goals, sha: 'agent' }])).toMatchObject({ refusal: held });
    expect(await ask([{ ...goals, status: 'removed' }])).toMatchObject({ refusal: held });
    const moved = { ...goals, filename: 'old.md', previous_filename: PROJECT_GOALS_FILE };
    expect(await ask([moved])).toMatchObject({ refusal: held });
    expect(await ask(Array(300).fill(other))).toMatchObject({ refusal: unknown });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await ask(undefined)).toEqual({ refusal: unknown, headSha: null });
    vi.restoreAllMocks();
    const free = { ...project, autonomy: autonomy({ level: 'self_running' }) } as Project;
    expect(await ask([{ ...goals, sha: 'agent' }], [free])).toBeNull();
  });

  it('is held when the commit cannot be read', async () => {
    const project = await make();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stmts = { listFinalizeRunsByPushedHeadSha: { all: () => [] } } as never;
    const land = { repoPath: project.cwd!, baseSha: 'e'.repeat(40), headSha: 'f'.repeat(40) };
    expect(await goalsRefuseAutomatedMerge(getDb(), stmts, project, land)).toMatch(
      /could not tell/,
    );
    warn.mockRestore();
  });
});

describe('New Project', () => {
  const description = 'Allotment swaps for neighbours. It must not become a shop.';
  async function provision(body: object): Promise<string> {
    setProvisioningExecutorFactory((routeDeps) =>
      createTemplateExecutor({
        resolveWorkspace: (id) => path.join(routeDeps.getProjectDataDir(id!), 'workspace'),
      }),
    );
    const res = await request
      .post('/api/projects/provision')
      .send({ description, name: `Goals ${randomUUID().slice(0, 6)}`, appType: 'cli', ...body })
      .expect(201);
    const workspace = path.join(deps.getProjectDataDir(res.body.projectId), 'workspace');
    await vi.waitFor(() => git(workspace, 'rev-parse', '--verify', 'HEAD'), { timeout: 20_000 });
    return workspace;
  }

  it('commits goals made of the description in the first commit', async () => {
    const workspace = await provision({
      autonomy: { level: 'supervised', modelSpend: { dailyUsd: 20 } },
    });
    expect(git(workspace, 'rev-list', '--count', 'HEAD')).toBe('1');
    const text = git(workspace, 'show', `HEAD:${PROJECT_GOALS_FILE}`);
    expect(parseGoalsFile(text).goals).toMatchObject({
      audience: 'Allotment swaps for neighbours.',
      must: `${description}\n\nKind of product: CLI tool.`,
      mustNot: 'It must not become a shop.',
    });
    expect(readFileSync(path.join(workspace, PROJECT_GOALS_FILE), 'utf8')).toContain(description);
  }, 30_000);

  it('writes none for a project without the option', async () => {
    const workspace = await provision({});
    expect(existsSync(path.join(workspace, '.agent-hub', 'ci.yaml'))).toBe(true);
    expect(existsSync(path.join(workspace, PROJECT_GOALS_FILE))).toBe(false);
  }, 30_000);
});

import { describe, it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';
import {
  compareSkillEvalRuns,
  ensureSkillEvalRunsSchema,
  getPreviousSkillEvalRun,
  getSkillEvalRun,
  hashSkillInjection,
  listSkillEvalRuns,
  recordSkillEvalRun,
  resolveSkillEvalHistoryLimit,
  runAndRecordSkillEvals,
  EVAL_OUTPUT_EXCERPT_MAX,
} from './skill-eval-history.js';
import { buildCandidateSkillInjection, type OneShotRunner } from './skill-eval-runner.js';
import { buildSkillInjection, type LoadedSkillBody } from './skill-invoke.js';
import type { SkillEval } from './skill-evals.js';

const INJECTION = '## Loaded Skill: tester\nAlways answer with "npx vitest".';

function freshDb(): Database.Database {
  const db = new Database(':memory:');
  ensureSkillEvalRunsSchema(db);
  return db;
}

const EVALS: SkillEval[] = [
  { id: 'a', prompt: 'how to test?', assertions: [{ type: 'contains', value: 'npx vitest' }] },
  { id: 'b', prompt: 'how to lint?', assertions: [{ type: 'contains', value: 'eslint' }] },
];

/** Fake runner: answers come from a map keyed by `with:<prompt>` / `base:<prompt>`. */
function fakeRunner(answers: Record<string, string>): OneShotRunner {
  return async ({ prompt, systemPrompt }) => {
    const key = `${systemPrompt ? 'with' : 'base'}:${prompt}`;
    if (!(key in answers)) throw new Error(`spawn failed for ${key}`);
    return answers[key];
  };
}

let clock = 1_700_000_000_000;
const tick = () => (clock += 1000);

async function record(
  db: Database.Database,
  answers: Record<string, string>,
  opts: {
    evals?: SkillEval[];
    injection?: string;
    kind?: 'run' | 'candidate';
    candidateFor?: string;
    limit?: number;
  } = {},
) {
  const result = await runAndRecordSkillEvals({
    projectId: 'proj',
    skillId: 'tester',
    skillInjection: opts.injection ?? INJECTION,
    evals: opts.evals ?? EVALS,
    runner: fakeRunner(answers),
    getDb: () => db,
    triggeredBy: 'user-1',
    engine: 'claude-code',
    model: 'sonnet',
    kind: opts.kind,
    candidateFor: opts.candidateFor,
    historyLimit: opts.limit,
    now: tick,
  });
  expect(result.runId).toBeTruthy();
  return getSkillEvalRun(db, 'proj', 'tester', result.runId as string)!;
}

describe('skill eval history store', () => {
  it('stores skill id, content hash, per-case per-assertion results and a timestamp', async () => {
    const db = freshDb();
    const run = await record(db, {
      'with:how to test?': 'run npx vitest',
      'base:how to test?': 'run npm test',
      'with:how to lint?': 'nothing useful',
      'base:how to lint?': 'nothing useful',
    });

    expect(run.skillId).toBe('tester');
    expect(run.skillHash).toBe(hashSkillInjection(INJECTION));
    expect(run.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(run.triggeredBy).toBe('user-1');
    expect(run.total).toBe(2);
    expect(run.withSkillPassed).toBe(1);
    expect(run.baselinePassed).toBe(0);
    const a = run.cases.find((c) => c.evalId === 'a')!;
    expect(a.withSkill.passed).toBe(true);
    expect(a.baseline.passed).toBe(false);
    expect(a.withSkill.assertions).toEqual([
      { type: 'contains', value: 'npx vitest', passed: true },
    ]);
    expect(a.baseline.assertions[0].passed).toBe(false);
  });

  it('redacts and caps stored output instead of keeping the full reply', async () => {
    const db = freshDb();
    const secret = 'sk-ant-api03-' + 'A'.repeat(90);
    const long = `npx vitest token=${secret} ` + 'x'.repeat(5000);
    const run = await record(db, {
      'with:how to test?': long,
      'base:how to test?': 'no',
      'with:how to lint?': 'no',
      'base:how to lint?': 'no',
    });
    const a = run.cases.find((c) => c.evalId === 'a')!;
    expect(a.withSkill.excerpt.length).toBeLessThanOrEqual(EVAL_OUTPUT_EXCERPT_MAX + 1);
    expect(a.withSkill.excerpt).not.toContain(secret);
    const raw = db.prepare('SELECT results_json FROM skill_eval_runs').get() as {
      results_json: string;
    };
    expect(raw.results_json).not.toContain(secret);
    expect(raw.results_json).not.toContain('x'.repeat(1000));
  });

  it('records a spawn error per variant without failing the run', async () => {
    const db = freshDb();
    const run = await record(db, { 'base:how to test?': 'no', 'with:how to lint?': 'eslint' });
    const a = run.cases.find((c) => c.evalId === 'a')!;
    expect(a.withSkill.passed).toBe(false);
    expect(a.withSkill.error).toContain('spawn failed');
  });

  it('lists newest first with pagination and keeps only the last N runs per skill', async () => {
    const db = freshDb();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await record(db, {}, { limit: 3 })).id);

    const page = listSkillEvalRuns(db, { projectId: 'proj', skillId: 'tester', limit: 2 });
    expect(page.total).toBe(3);
    expect(page.runs.map((r) => r.id)).toEqual([ids[4], ids[3]]);
    const next = listSkillEvalRuns(db, {
      projectId: 'proj',
      skillId: 'tester',
      limit: 2,
      offset: 2,
    });
    expect(next.runs.map((r) => r.id)).toEqual([ids[2]]);
    expect(getSkillEvalRun(db, 'proj', 'tester', ids[0])).toBeNull();
  });

  it('keeps candidate runs apart from normal history', async () => {
    const db = freshDb();
    const normal = await record(db, {});
    const candidate = await record(
      db,
      {},
      { kind: 'candidate', candidateFor: 'pending-1', injection: INJECTION + '\n- lesson' },
    );
    const later = await record(db, {});

    const history = listSkillEvalRuns(db, { projectId: 'proj', skillId: 'tester' });
    expect(history.runs.map((r) => r.id)).toEqual([later.id, normal.id]);
    expect(candidate.kind).toBe('candidate');
    expect(candidate.candidateFor).toBe('pending-1');
    // A candidate is never the "previous run" of a normal run...
    expect(getPreviousSkillEvalRun(db, later)?.id).toBe(normal.id);
    // ...and is judged against the latest normal run before it.
    expect(getPreviousSkillEvalRun(db, candidate)?.id).toBe(normal.id);
    const candidates = listSkillEvalRuns(db, {
      projectId: 'proj',
      skillId: 'tester',
      kind: 'candidate',
      candidateFor: 'pending-1',
    });
    expect(candidates.runs.map((r) => r.id)).toEqual([candidate.id]);
  });

  it('refuses a candidate run with no pending item', () => {
    const db = freshDb();
    expect(() =>
      recordSkillEvalRun(db, {
        projectId: 'proj',
        skillId: 'tester',
        skillInjection: INJECTION,
        evals: [],
        kind: 'candidate',
        summary: {
          skillId: 'tester',
          total: 0,
          graded: 0,
          withSkillPassed: 0,
          baselinePassed: 0,
          improvedCount: 0,
          results: [],
          markdown: '',
        },
      }),
    ).toThrow(/pending item/);
  });

  it('still returns the summary when storing fails', async () => {
    const log = vi.fn();
    const result = await runAndRecordSkillEvals({
      projectId: 'proj',
      skillId: 'tester',
      skillInjection: INJECTION,
      evals: EVALS,
      runner: fakeRunner({}),
      getDb: () => {
        throw new Error('db down');
      },
      log,
    });
    expect(result.runId).toBeNull();
    expect(result.total).toBe(2);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('resolves the retention limit from config values', () => {
    expect(resolveSkillEvalHistoryLimit(undefined)).toBe(50);
    expect(resolveSkillEvalHistoryLimit('10')).toBe(10);
    expect(resolveSkillEvalHistoryLimit(0)).toBe(50);
    expect(resolveSkillEvalHistoryLimit(99999)).toBe(1000);
  });
});

describe('compareSkillEvalRuns', () => {
  it('marks newly passing, newly failing, unchanged, added and removed by eval id', async () => {
    const db = freshDb();
    const before = await record(
      db,
      {
        'with:how to test?': 'npm test',
        'base:how to test?': 'npm test',
        'with:how to lint?': 'eslint',
        'base:how to lint?': 'eslint',
        'with:old?': 'ok',
        'base:old?': 'ok',
        'with:same?': 'yes',
        'base:same?': 'no',
      },
      {
        evals: [
          ...EVALS,
          { id: 'old', prompt: 'old?', assertions: [{ type: 'contains', value: 'ok' }] },
          { id: 'same', prompt: 'same?', assertions: [{ type: 'contains', value: 'yes' }] },
        ],
      },
    );
    // Reordered suite: 'old' removed, 'new' added, 'b' edited.
    const after = await record(
      db,
      {
        'with:new?': 'ok',
        'base:new?': 'ok',
        'with:same?': 'yes',
        'base:same?': 'no',
        'with:how to lint, please?': 'prettier',
        'base:how to lint, please?': 'prettier',
        'with:how to test?': 'npx vitest',
        'base:how to test?': 'npm test',
      },
      {
        injection: INJECTION + '\n## Learned Lessons\n- prefer npx vitest',
        evals: [
          { id: 'new', prompt: 'new?', assertions: [{ type: 'contains', value: 'ok' }] },
          { id: 'same', prompt: 'same?', assertions: [{ type: 'contains', value: 'yes' }] },
          {
            id: 'b',
            prompt: 'how to lint, please?',
            assertions: [{ type: 'contains', value: 'eslint' }],
          },
          EVALS[0],
        ],
      },
    );

    const cmp = compareSkillEvalRuns(before, after);
    const byId = Object.fromEntries(cmp.cases.map((c) => [c.evalId, c]));
    expect(byId.a.change).toBe('newly_passing');
    expect(byId.a.definitionChanged).toBe(false);
    expect(byId.b.change).toBe('newly_failing');
    expect(byId.b.definitionChanged).toBe(true);
    expect(byId.same.change).toBe('unchanged');
    expect(byId.new.change).toBe('added');
    expect(byId.new.previous).toBeNull();
    expect(byId.old.change).toBe('removed');
    expect(byId.old.current).toBeNull();
    expect(cmp.counts).toEqual({
      newly_passing: 1,
      newly_failing: 1,
      unchanged: 1,
      added: 1,
      removed: 1,
      ungraded: 0,
    });
    expect(cmp.skillChanged).toBe(true);
    expect(cmp.evalsChanged).toBe(true);
    expect(cmp.previous.graded).toBe(4);
    expect(cmp.current.withSkillPassed).toBe(3);
  });

  it('reports no skill or eval change for identical inputs, and ungraded for subjective cases', async () => {
    const db = freshDb();
    const evals: SkillEval[] = [EVALS[0], { id: 'free', prompt: 'describe it' }];
    const answers = {
      'with:how to test?': 'npx vitest',
      'base:how to test?': 'npm test',
      'with:describe it': 'a',
      'base:describe it': 'b',
    };
    const one = await record(db, answers, { evals });
    const two = await record(db, answers, { evals });
    const cmp = compareSkillEvalRuns(one, two);
    expect(cmp.skillChanged).toBe(false);
    expect(cmp.evalsChanged).toBe(false);
    expect(cmp.cases.find((c) => c.evalId === 'free')?.change).toBe('ungraded');
    expect(cmp.counts.unchanged).toBe(1);
  });
});

describe('buildCandidateSkillInjection', () => {
  it('builds the injection for supplied SKILL.md text, so its hash tracks the text', () => {
    const loaded: LoadedSkillBody = {
      source: 'project',
      skillDir: '/skills/tester',
      skillMd: 'Use npx vitest.',
      references: [],
      scriptListing: [],
    };
    const saved = buildSkillInjection(loaded);
    const candidate = buildCandidateSkillInjection(loaded, 'Use npx vitest.\n- lesson');
    expect(candidate).toContain('- lesson');
    expect(buildCandidateSkillInjection(loaded, loaded.skillMd)).toBe(saved);
    expect(hashSkillInjection(candidate)).not.toBe(hashSkillInjection(saved));
  });
});

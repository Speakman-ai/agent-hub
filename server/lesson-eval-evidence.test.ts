import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dirs = vi.hoisted(() => ({ global: '/tmp/lesson-eval-global' }));
vi.mock('./global-skills-dir.js', () => ({ resolveGlobalSkillsDir: () => dirs.global }));

import {
  buildLessonCandidate,
  pendingSkillImprovementStorePath,
  readSkillImprovements,
  reviewSkillImprovement,
  setSkillImprovementEvalEvidence,
  type SkillImprovementRecord,
} from './skill-improvement.js';
import {
  computeLessonEvalEvidence,
  isLessonEvalRunning,
  lessonEvalStatus,
  startLessonEval,
  type LessonEvalEngine,
} from './lesson-eval-evidence.js';
import { ensureSkillEvalRunsSchema, listSkillEvalRuns } from './skill-eval-history.js';
import { LESSON_EVAL_REQUESTS_SCHEMA } from './skill-eval-history-schema.js';
import type { OneShotRunner } from './skill-eval-runner.js';
import type { SkillEval } from './skill-evals.js';

const SKILL = 'tester';
const LESSON = 'Always mention eslint when asked about linting.';
const IMPROVEMENT_ID = '11111111-1111-4111-8111-111111111111';

const EVALS: SkillEval[] = [
  { id: 'kept', prompt: 'how to test?', assertions: [{ type: 'contains', value: 'vitest' }] },
  { id: 'helped', prompt: 'how to lint?', assertions: [{ type: 'contains', value: 'eslint' }] },
  { id: 'broke', prompt: 'how to format?', assertions: [{ type: 'contains', value: 'prettier' }] },
];

/**
 * Answers depend only on whether the injected skill carries the lesson: with
 * it, "helped" starts passing and "broke" stops passing.
 */
const lessonAwareRunner: OneShotRunner = async ({ prompt, systemPrompt }) => {
  const hasLesson = Boolean(systemPrompt?.includes(LESSON));
  if (prompt === 'how to test?') return 'run vitest';
  if (prompt === 'how to lint?') return hasLesson ? 'run eslint' : 'no idea';
  if (prompt === 'how to format?') return hasLesson ? 'no idea' : 'run prettier';
  return '';
};

let root: string;
let skillsDir: string;
let skillDir: string;
let db: Database.Database;

function writePending(overrides: Partial<SkillImprovementRecord> = {}): SkillImprovementRecord {
  const record: SkillImprovementRecord = {
    id: IMPROVEMENT_ID,
    skillId: SKILL,
    source: 'project',
    entry: LESSON,
    status: 'pending',
    createdAt: '2026-12-01T00:00:00.000Z',
    sessionId: 'sess-1',
    agentId: 'agent-1',
    origin: 'agent',
    ...overrides,
  };
  const store = pendingSkillImprovementStorePath(skillDir);
  mkdirSync(path.dirname(store), { recursive: true });
  writeFileSync(store, `${JSON.stringify(record)}\n`);
  return record;
}

function writeEvals(evals: SkillEval[]): void {
  mkdirSync(path.join(skillDir, 'evals'), { recursive: true });
  writeFileSync(path.join(skillDir, 'evals', 'evals.json'), JSON.stringify({ evals }));
}

function pending(): SkillImprovementRecord {
  return readSkillImprovements(pendingSkillImprovementStorePath(skillDir))[0]!;
}

const target = () => ({
  projectId: 'proj',
  skillId: SKILL,
  improvementId: IMPROVEMENT_ID,
  paths: { skillsDir },
  mergeIntoLessonId: null,
});

function fakeEngine(runner: OneShotRunner = lessonAwareRunner): LessonEvalEngine {
  return { engine: 'claude-code', model: 'sonnet', runner };
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'lesson-eval-'));
  skillsDir = path.join(root, 'skills');
  dirs.global = path.join(root, 'global');
  skillDir = path.join(skillsDir, SKILL);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(path.join(skillDir, 'SKILL.md'), '# Tester\n\nAnswer tooling questions.\n');
  db = new Database(':memory:');
  ensureSkillEvalRunsSchema(db);
  db.exec(LESSON_EVAL_REQUESTS_SCHEMA);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('buildLessonCandidate', () => {
  it('renders the lesson into Learned Lessons on a copy, writing nothing', () => {
    writePending();
    const before = readFileSync(path.join(skillDir, 'SKILL.md'), 'utf-8');
    const res = buildLessonCandidate({
      skillId: SKILL,
      improvementId: IMPROVEMENT_ID,
      paths: { skillsDir },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.currentSkillMd).not.toContain(LESSON);
    expect(res.candidateSkillMd).toContain('## Learned Lessons');
    expect(res.candidateSkillMd).toContain(LESSON);
    expect(readFileSync(path.join(skillDir, 'SKILL.md'), 'utf-8')).toBe(before);
    expect(pending().status).toBe('pending');
  });

  it('builds the merged text when a merge target is picked, and rejects an unknown one', () => {
    writePending();
    writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '# Tester\n\n## Learned Lessons\n- [lesson-aaaaaaaa] 2026-11-01: Mention a linter.\n',
    );
    const merged = buildLessonCandidate({
      skillId: SKILL,
      improvementId: IMPROVEMENT_ID,
      paths: { skillsDir },
      mergeIntoLessonId: 'lesson-aaaaaaaa',
    });
    expect(merged.ok).toBe(true);
    if (merged.ok) {
      expect(merged.currentSkillMd).toContain('Mention a linter.');
      expect(merged.candidateSkillMd).toContain(`[lesson-aaaaaaaa] 2026-11-01: ${LESSON}`);
      expect(merged.candidateSkillMd).not.toContain('Mention a linter.');
    }
    const bad = buildLessonCandidate({
      skillId: SKILL,
      improvementId: IMPROVEMENT_ID,
      paths: { skillsDir },
      mergeIntoLessonId: 'lesson-bbbbbbbb',
    });
    expect(bad).toMatchObject({ ok: false, code: 'merge_target_invalid' });
  });
});

describe('computeLessonEvalEvidence', () => {
  it('compares the skill with and without the lesson and lists regressions first', async () => {
    writePending();
    writeEvals(EVALS);
    const evidence = await computeLessonEvalEvidence({
      ...target(),
      runner: lessonAwareRunner,
      getDb: () => db,
      engine: 'claude-code',
      model: 'sonnet',
      triggeredBy: 'user-1',
    });

    expect(evidence.status).toBe('complete');
    expect(evidence.withoutLessonPassed).toBe(2);
    expect(evidence.withLessonPassed).toBe(2);
    expect(evidence.graded).toBe(3);
    expect(evidence.regressions).toEqual(['broke']);
    expect(evidence.newlyPassing).toEqual(['helped']);
    expect(evidence.cases?.[0]).toEqual({
      evalId: 'broke',
      without: 'pass',
      with: 'fail',
      regression: true,
    });
    expect(evidence.cases?.map((c) => c.evalId)).toEqual(['broke', 'kept', 'helped']);

    // Both runs stored as candidates of this pending item, out of the normal history.
    const candidates = listSkillEvalRuns(db, {
      projectId: 'proj',
      skillId: SKILL,
      kind: 'candidate',
      candidateFor: IMPROVEMENT_ID,
    });
    expect(candidates.total).toBe(2);
    expect(candidates.runs.map((r) => r.id).sort()).toEqual(
      [evidence.withRunId, evidence.withoutRunId].sort(),
    );
    expect(listSkillEvalRuns(db, { projectId: 'proj', skillId: SKILL }).total).toBe(0);
  });

  it('fails the run when every with-lesson call errored, even if the baselines replied', async () => {
    writePending();
    writeEvals(EVALS);
    const evidence = await computeLessonEvalEvidence({
      ...target(),
      runner: async (input) => {
        if (input.systemPrompt?.includes(LESSON)) throw new Error('Timed out after 3 minutes');
        return lessonAwareRunner(input);
      },
      getDb: () => db,
      engine: 'claude-code',
      model: null,
      triggeredBy: null,
    });
    expect(evidence.status).toBe('failed');
    expect(evidence.error).toBe('Timed out after 3 minutes');
    expect(evidence.regressions).toBeUndefined();
  });

  it('counts a case whose call errored as did-not-run, never as a regression', async () => {
    writePending();
    writeEvals(EVALS);
    const evidence = await computeLessonEvalEvidence({
      ...target(),
      runner: async (input) => {
        if (input.prompt === 'how to test?' && input.systemPrompt?.includes(LESSON)) {
          throw new Error('Timed out after 3 minutes');
        }
        return lessonAwareRunner(input);
      },
      getDb: () => db,
      engine: 'claude-code',
      model: null,
      triggeredBy: null,
    });
    expect(evidence.status).toBe('complete');
    expect(evidence.notRun).toEqual(['kept']);
    expect(evidence.regressions).toEqual(['broke']);
    expect(evidence.graded).toBe(2);
    expect(evidence.withLessonPassed).toBe(1);
    expect(evidence.withoutLessonPassed).toBe(1);
    expect(evidence.cases?.find((c) => c.evalId === 'kept')).toEqual({
      evalId: 'kept',
      without: 'pass',
      with: null,
      regression: false,
    });
  });

  it('reports a run where every spawn failed as could-not-run, redacted and capped', async () => {
    writePending();
    writeEvals(EVALS);
    const evidence = await computeLessonEvalEvidence({
      ...target(),
      runner: async () => {
        throw new Error(`not logged in ${'x'.repeat(1000)}`);
      },
      getDb: () => db,
      engine: 'claude-code',
      model: null,
      triggeredBy: null,
    });
    expect(evidence.status).toBe('failed');
    expect(evidence.error).toMatch(/^not logged in/);
    expect(evidence.error!.length).toBeLessThanOrEqual(401);
  });
});

describe('startLessonEval', () => {
  const deps = (overrides: Partial<Parameters<typeof startLessonEval>[1]> = {}) => ({
    getDb: () => db,
    dailyCap: 5,
    prepareEngine: async () => fakeEngine(),
    ...overrides,
  });

  it('stores the evidence on the pending item without changing its status', async () => {
    writePending();
    writeEvals(EVALS);
    const onSettled = vi.fn();
    const skillBefore = readFileSync(path.join(skillDir, 'SKILL.md'), 'utf-8');
    const res = await startLessonEval({ ...target(), triggeredBy: 'u' }, deps({ onSettled }));
    expect(res.status).toBe('started');
    if (res.status !== 'started') return;
    await res.done;

    const rec = pending();
    expect(rec.status).toBe('pending');
    expect(rec.reviewedAt).toBeUndefined();
    expect(rec.lessonId).toBeUndefined();
    expect(rec.evidence?.evals?.regressions).toEqual(['broke']);
    expect(readFileSync(path.join(skillDir, 'SKILL.md'), 'utf-8')).toBe(skillBefore);
    expect(onSettled).toHaveBeenCalledWith({ stored: true, error: null });
    expect(isLessonEvalRunning('proj', SKILL, IMPROVEMENT_ID)).toBe(false);
  });

  it('keeps reflector evidence beside the eval evidence', async () => {
    writePending({
      origin: 'reflector',
      evidence: {
        triggerKind: 'qa_finding',
        triggerRef: 'qa-1',
        summary: 's',
        fixRoundCount: null,
        injectedLessonIds: [],
        traceExcerpt: 't',
        traceExcerptFound: true,
        enforceable: false,
        checkSuggestion: null,
        reflectorRunId: 'r1',
      },
    });
    writeEvals(EVALS);
    const res = await startLessonEval({ ...target(), triggeredBy: 'u' }, deps());
    if (res.status === 'started') await res.done;
    expect(pending().evidence).toMatchObject({
      triggerKind: 'qa_finding',
      evals: { status: 'complete' },
    });
  });

  it('shows no evidence for a skill without evals, and starts nothing', async () => {
    writePending();
    const prepareEngine = vi.fn(async () => fakeEngine());
    const res = await startLessonEval({ ...target(), triggeredBy: 'u' }, deps({ prepareEngine }));
    expect(res).toMatchObject({ status: 'setup_error', code: 'no_evals' });
    expect(prepareEngine).not.toHaveBeenCalled();
    expect(
      lessonEvalStatus({
        projectId: 'proj',
        skillId: SKILL,
        skillPath: skillDir,
        isFlat: false,
        record: pending(),
      }),
    ).toMatchObject({ hasEvals: false, running: false, stale: null, staleReasons: [] });
    expect(pending().status).toBe('pending');
  });

  it('records why it could not run and does not count against the cap', async () => {
    writePending();
    writeEvals(EVALS);
    const res = await startLessonEval(
      { ...target(), triggeredBy: 'u' },
      deps({
        dailyCap: 1,
        prepareEngine: async () => {
          throw new Error('No AI account is connected');
        },
      }),
    );
    expect(res.status).toBe('failed');
    expect(pending().evidence?.evals).toMatchObject({
      status: 'failed',
      error: 'No AI account is connected',
    });
    expect(pending().status).toBe('pending');
    // Cap of 1 still has its slot.
    const again = await startLessonEval({ ...target(), triggeredBy: 'u' }, deps({ dailyCap: 1 }));
    expect(again.status).toBe('started');
    if (again.status === 'started') await again.done;
  });

  const ledger = () => db.prepare('SELECT status, counted FROM lesson_eval_requests').all();

  it('refunds the cap only when no process ever started', async () => {
    writePending();
    writeEvals(EVALS);
    const neverStarted = fakeEngine(async () => {
      throw Object.assign(new Error('spawn claude ENOENT'), {
        code: 'ENOENT',
        syscall: 'spawn claude',
      });
    });
    const first = await startLessonEval(
      { ...target(), triggeredBy: 'u' },
      deps({ dailyCap: 1, prepareEngine: async () => neverStarted }),
    );
    if (first.status === 'started') await first.done;
    expect(pending().evidence?.evals).toMatchObject({ status: 'failed' });
    expect(ledger()).toEqual([{ status: 'failed', counted: 0 }]);

    // After the CLI recovers, the one-run cap still allows a retry.
    const retry = await startLessonEval({ ...target(), triggeredBy: 'u' }, deps({ dailyCap: 1 }));
    expect(retry.status).toBe('started');
    if (retry.status === 'started') await retry.done;
    expect(pending().evidence?.evals?.status).toBe('complete');
  });

  it('charges the cap when processes ran and failed (exit or timeout)', async () => {
    writePending();
    writeEvals(EVALS);
    const exited = fakeEngine(async () => {
      throw new Error('claude: not authenticated');
    });
    const first = await startLessonEval(
      { ...target(), triggeredBy: 'u' },
      deps({ dailyCap: 1, prepareEngine: async () => exited }),
    );
    if (first.status === 'started') await first.done;
    expect(pending().evidence?.evals).toMatchObject({
      status: 'failed',
      error: 'claude: not authenticated',
    });
    expect(ledger()).toEqual([{ status: 'failed', counted: 1 }]);
    const again = await startLessonEval({ ...target(), triggeredBy: 'u' }, deps({ dailyCap: 1 }));
    expect(again).toEqual({ status: 'cap_reached', cap: 1 });
  });

  it('charges the cap when one skill text got replies and the other failed entirely', async () => {
    writePending();
    writeEvals(EVALS);
    // Only the current skill's with-skill calls reply; the with-lesson text
    // and every baseline call time out, so the with-lesson run fails whole.
    const partial = fakeEngine(async (input) => {
      if (input.systemPrompt && !input.systemPrompt.includes(LESSON)) {
        return lessonAwareRunner(input);
      }
      throw new Error('Timed out after 3 minutes');
    });
    const res = await startLessonEval(
      { ...target(), triggeredBy: 'u' },
      deps({ dailyCap: 1, prepareEngine: async () => partial }),
    );
    if (res.status === 'started') await res.done;
    expect(pending().evidence?.evals).toMatchObject({
      status: 'failed',
      error: 'Timed out after 3 minutes',
    });
    expect(ledger()).toEqual([{ status: 'failed', counted: 1 }]);
    const again = await startLessonEval({ ...target(), triggeredBy: 'u' }, deps({ dailyCap: 1 }));
    expect(again.status).toBe('cap_reached');
  });

  it('ends the run visibly when the evidence cannot be stored', async () => {
    writePending();
    writeEvals(EVALS);
    const storePath = pendingSkillImprovementStorePath(skillDir);
    const onSettled = vi.fn();
    const slowRunner: OneShotRunner = async (input) => {
      chmodSync(storePath, 0o444);
      return lessonAwareRunner(input);
    };
    const res = await startLessonEval(
      { ...target(), triggeredBy: 'u' },
      deps({ onSettled, prepareEngine: async () => fakeEngine(slowRunner), log: () => {} }),
    );
    if (res.status === 'started') await res.done;
    chmodSync(storePath, 0o644);

    expect(onSettled).toHaveBeenCalledTimes(1);
    const outcome = onSettled.mock.calls[0]![0];
    expect(outcome.stored).toBe(false);
    expect(outcome.error).toMatch(/^Could not save the eval evidence:/);
    expect(pending().evidence).toBeUndefined();
    const status = lessonEvalStatus({
      projectId: 'proj',
      skillId: SKILL,
      skillPath: skillDir,
      isFlat: false,
      record: pending(),
    });
    expect(status.running).toBe(false);
    expect(status.lastRunError).toBe(outcome.error);
    expect(status.lastRunEndedAt).not.toBeNull();
  });

  it('treats a second click while running as a no-op, and enforces the daily cap', async () => {
    writePending();
    writeEvals(EVALS);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slowRunner: OneShotRunner = async (input) => {
      await gate;
      return lessonAwareRunner(input);
    };
    const prepareEngine = vi.fn(async () => fakeEngine(slowRunner));
    const first = await startLessonEval({ ...target(), triggeredBy: 'u' }, deps({ prepareEngine }));
    expect(first.status).toBe('started');
    expect(isLessonEvalRunning('proj', SKILL, IMPROVEMENT_ID)).toBe(true);
    const second = await startLessonEval(
      { ...target(), triggeredBy: 'u' },
      deps({ prepareEngine }),
    );
    expect(second.status).toBe('already_running');
    expect(prepareEngine).toHaveBeenCalledTimes(1);
    release();
    if (first.status === 'started') await first.done;

    const capped = await startLessonEval({ ...target(), triggeredBy: 'u' }, deps({ dailyCap: 1 }));
    expect(capped).toEqual({ status: 'cap_reached', cap: 1 });
  });

  it('marks evidence stale when the skill, lesson or evals change', async () => {
    writePending();
    writeEvals(EVALS);
    const res = await startLessonEval({ ...target(), triggeredBy: 'u' }, deps());
    if (res.status === 'started') await res.done;
    const status = () =>
      lessonEvalStatus({
        projectId: 'proj',
        skillId: SKILL,
        skillPath: skillDir,
        isFlat: false,
        record: pending(),
      });
    expect(status()).toMatchObject({ hasEvals: true, stale: false, staleReasons: [] });

    writeFileSync(path.join(skillDir, 'SKILL.md'), '# Tester\n\nChanged.\n');
    writeEvals(EVALS.slice(0, 2));
    expect(status().staleReasons).toEqual(['skill_changed', 'evals_changed']);
    const edited = { ...pending(), entry: 'Different text.' };
    expect(
      lessonEvalStatus({
        projectId: 'proj',
        skillId: SKILL,
        skillPath: skillDir,
        isFlat: false,
        record: edited,
      }).staleReasons,
    ).toContain('lesson_changed');
  });
});

describe('approval stays a human action', () => {
  it('evidence writes never move a record, and skip one already reviewed', () => {
    writePending();
    const reviewed = reviewSkillImprovement({
      skillId: SKILL,
      improvementId: IMPROVEMENT_ID,
      action: 'reject',
      paths: { skillsDir },
    });
    expect(reviewed.ok).toBe(true);
    const storePath = pendingSkillImprovementStorePath(skillDir);
    const before = readFileSync(storePath, 'utf-8');
    const res = setSkillImprovementEvalEvidence({
      skillId: SKILL,
      improvementId: IMPROVEMENT_ID,
      paths: { skillsDir },
      evals: {
        status: 'complete',
        computedAt: 'x',
        skillHash: 'x',
        lessonHash: 'x',
        evalsHash: 'x',
        mergeIntoLessonId: null,
        engine: null,
        model: null,
        triggeredBy: null,
      },
    });
    expect(res).toMatchObject({ ok: false, code: 'already_reviewed' });
    expect(readFileSync(storePath, 'utf-8')).toBe(before);
  });

  it('all evals passing with the lesson still leaves it pending', async () => {
    writePending();
    writeEvals([EVALS[1]!]);
    const res = await startLessonEval(
      { ...target(), triggeredBy: 'u' },
      { getDb: () => db, dailyCap: 5, prepareEngine: async () => fakeEngine() },
    );
    if (res.status === 'started') await res.done;
    expect(pending().evidence?.evals).toMatchObject({ withLessonPassed: 1, regressions: [] });
    expect(pending().status).toBe('pending');
    expect(readFileSync(path.join(skillDir, 'SKILL.md'), 'utf-8')).not.toContain(LESSON);
  });
});

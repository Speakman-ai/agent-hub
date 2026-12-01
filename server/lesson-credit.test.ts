import { beforeAll, describe, expect, it } from 'vitest';
import path from 'path';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { initDb, getDb, getStmts } from './db.js';
import {
  creditSessionOutcome,
  creditVerdictForOutcome,
  getSessionInjectedEntries,
  lessonReviewFlag,
  makeOutcomeCreditor,
  recordInjectedSkillLessons,
  resolveLessonReviewPolicy,
  type CreditOutcomeInput,
} from './lesson-credit.js';
import { listSkillLessons } from './skill-improvement.js';
import { memoryStorePath, readMemoryStore, recordInjectedMemoryEntries } from './memory-entries.js';
import { recordRunCompleted } from './finalize/metrics.js';
import { loadSkillByName } from './skill-invoke.js';
import type { Stmts } from './types.js';

const base: CreditOutcomeInput = {
  finalStatus: 'pushed',
  failureReason: null,
  fixRoundCount: 0,
  repeatedReviewFinding: false,
};

describe('creditVerdictForOutcome', () => {
  it.each([
    [{}, 'helpful', 'passed_first_try'],
    [{ finalStatus: 'ready_to_push' }, 'helpful', 'passed_first_try'],
    [{ fixRoundCount: 2 }, null, 'no_signal'],
    [{ fixRoundCount: null }, null, 'no_signal'],
    [{ finalStatus: 'failed', failureReason: 'fix_no_progress' }, 'harmful', 'fix_no_progress'],
    [{ fixRoundCount: 2, repeatedReviewFinding: true }, 'harmful', 'repeated_review_finding'],
    [
      { finalStatus: 'disputed', repeatedReviewFinding: true },
      'harmful',
      'repeated_review_finding',
    ],
    [{ finalStatus: 'failed', failureReason: 'checks_failed' }, null, 'no_signal'],
    [{ finalStatus: 'timed_out' }, null, 'no_signal'],
    [{ finalStatus: 'running' }, null, 'not_settled'],
    [{ finalStatus: null }, null, 'not_settled'],
  ] as const)('%j -> %s', (patch, verdict, reason) => {
    expect(creditVerdictForOutcome({ ...base, ...patch })).toEqual({ verdict, reason });
  });

  it('never counts infra failures or cancellations, even with a harmful signal', () => {
    for (const finalStatus of ['infra_error', 'cancelled']) {
      expect(
        creditVerdictForOutcome({
          finalStatus,
          failureReason: 'fix_no_progress',
          fixRoundCount: 3,
          repeatedReviewFinding: true,
        }),
      ).toEqual({ verdict: null, reason: 'infra_or_cancelled' });
    }
  });
});

describe('lessonReviewFlag', () => {
  const policy = { minSamples: 5, harmfulShare: 2 / 3 };
  it('never flags below the minimum sample size', () => {
    expect(lessonReviewFlag({ helpful: 0, harmful: 2 }, policy).flagged).toBe(false);
    expect(lessonReviewFlag({ helpful: 0, harmful: 4 }, policy).flagged).toBe(false);
  });
  it('needs a clear harmful majority', () => {
    expect(lessonReviewFlag({ helpful: 2, harmful: 3 }, policy).flagged).toBe(false);
    expect(lessonReviewFlag({ helpful: 1, harmful: 4 }, policy)).toEqual({
      flagged: true,
      samples: 5,
      minSamples: 5,
    });
  });
  it('reads overrides from the environment and ignores bad values', () => {
    expect(
      resolveLessonReviewPolicy({
        AGENT_HUB_LESSON_REVIEW_MIN_SAMPLES: '10',
        AGENT_HUB_LESSON_REVIEW_HARMFUL_SHARE: '0.8',
      }),
    ).toEqual({ minSamples: 10, harmfulShare: 0.8 });
    expect(
      resolveLessonReviewPolicy({
        AGENT_HUB_LESSON_REVIEW_MIN_SAMPLES: '-1',
        AGENT_HUB_LESSON_REVIEW_HARMFUL_SHARE: '0.3',
      }),
    ).toEqual({ minSamples: 5, harmfulShare: 2 / 3 });
  });
});

describe('creditSessionOutcome', () => {
  let stmts: Stmts;
  let root: string;
  let n = 0;

  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), 'lesson-credit-'));
    initDb(root);
    stmts = getStmts() as Stmts;
  });

  /** A skill with two lessons (one retired) and a workspace with two memory entries. */
  function fixture() {
    n += 1;
    const sessionId = `sess-${n}`;
    getDb()
      .prepare('INSERT INTO sessions (id, agent_id, name) VALUES (?, ?, ?)')
      .run(sessionId, 'agent-1', 'credit test');
    const skillDir = path.join(root, `skills-${n}`, 'deploy');
    mkdirSync(path.join(skillDir, '.agenthub'), { recursive: true });
    writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '# Deploy\n\n## Learned Lessons\n- [lesson-aaaaaaa1] Run migrations first.\n- [lesson-bbbbbbb2] Tag the release.\n',
    );
    const lessonStore = (status: string) => ({
      id: '',
      text: '',
      status,
      origin: 'approved',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      sessionId: null,
      agentId: null,
      improvementId: null,
      helpful: 0,
      harmful: 0,
      history: [],
    });
    writeFileSync(
      path.join(skillDir, '.agenthub', 'skill-lessons.json'),
      JSON.stringify({
        skillId: 'deploy',
        entries: [
          { ...lessonStore('active'), id: 'lesson-aaaaaaa1', text: 'Run migrations first.' },
          { ...lessonStore('active'), id: 'lesson-bbbbbbb2', text: 'Tag the release.' },
        ],
      }),
    );
    expect(
      recordInjectedSkillLessons(stmts, {
        sessionId,
        skillId: 'deploy',
        skillDir,
        isFlat: false,
        source: 'project',
      }),
    ).toEqual(['lesson-aaaaaaa1', 'lesson-bbbbbbb2']);

    const workspace = path.join(root, `ws-${n}`);
    mkdirSync(workspace, { recursive: true });
    writeFileSync(
      path.join(workspace, 'MEMORY.md'),
      '# Memory\n\n- [mem-11111111] Port is 3051.\n- [mem-22222222] Use tsx.\n',
    );
    recordInjectedMemoryEntries(workspace, sessionId, ['mem-11111111']);
    return { sessionId, skillDir, workspace };
  }

  function run(
    sessionId: string,
    status: string,
    failureReason: string | null = null,
    findings: Array<{ round: number; stillRaised: number | null }> = [],
  ): string {
    const runId = `run-${n}-${Math.random().toString(16).slice(2)}`;
    getDb()
      .prepare(
        `INSERT INTO finalize_runs (id, card_id, session_id, project_id, branch, head_sha,
           idempotency_key, status, trigger_source, triggered_by_user_id, author_name,
           author_email, started_at, failure_reason)
         VALUES (?, 'card', ?, 'proj', 'b', 'sha', ?, ?, 'ui_button', 'u', 'A', 'a@x', 1, ?)`,
      )
      .run(runId, sessionId, `idem-${runId}`, status, failureReason);
    for (const [i, f] of findings.entries()) {
      getDb()
        .prepare(
          `INSERT INTO finalize_review_findings (id, round_id, run_id, project_id, round,
             file_path, category, fingerprint, body, still_raised, created_at)
           VALUES (?, 'round', ?, 'proj', ?, 'a.ts', 'bug', 'fp', 'body', ?, 1)`,
        )
        .run(`${runId}-f${i}`, runId, f.round, f.stillRaised);
    }
    return runId;
  }

  const counters = (skillDir: string) =>
    Object.fromEntries(
      listSkillLessons(skillDir, false, 'deploy').map((l) => [l.id, [l.helpful, l.harmful]]),
    );
  const memCounters = (workspace: string) =>
    Object.fromEntries(
      readMemoryStore(memoryStorePath(workspace)).entries.map((e) => [
        e.id,
        [e.helpful, e.harmful],
      ]),
    );

  it('exposes the ids injected into a session', () => {
    const { sessionId, skillDir, workspace } = fixture();
    expect(getSessionInjectedEntries(stmts, sessionId, workspace)).toEqual({
      lessons: [
        { skillId: 'deploy', lessonId: 'lesson-aaaaaaa1', skillDir, isFlat: false },
        { skillId: 'deploy', lessonId: 'lesson-bbbbbbb2', skillDir, isFlat: false },
      ],
      memoryIds: ['mem-11111111'],
    });
  });

  it('loading a skill records the lessons active at load time', () => {
    const { skillDir } = fixture();
    const sessionId = `sess-load-${n}`;
    getDb()
      .prepare('INSERT INTO sessions (id, agent_id, name) VALUES (?, ?, ?)')
      .run(sessionId, 'agent-1', 'load test');
    loadSkillByName({
      name: 'deploy',
      paths: { skillsDir: path.dirname(skillDir) },
      sessionId,
      stmts,
      broadcast: () => {},
    });
    expect(
      getSessionInjectedEntries(stmts, sessionId, null).lessons.map((l) => l.lessonId),
    ).toEqual(['lesson-aaaaaaa1', 'lesson-bbbbbbb2']);
  });

  it('credits helpful once for a run that passed first try, even when retried', () => {
    const { sessionId, skillDir, workspace } = fixture();
    const runId = run(sessionId, 'pushed');
    const first = creditSessionOutcome(stmts, {
      runId,
      fixRoundCount: 0,
      memoryWorkspace: workspace,
    });
    expect(first.decision.verdict).toBe('helpful');
    expect(first.lessons).toEqual(['lesson-aaaaaaa1', 'lesson-bbbbbbb2']);
    expect(first.memory).toEqual(['mem-11111111']);

    // Retry of the same session: a second passing run credits nothing again.
    const retry = run(sessionId, 'pushed');
    const second = creditSessionOutcome(stmts, {
      runId: retry,
      fixRoundCount: 0,
      memoryWorkspace: workspace,
    });
    expect(second.lessons).toEqual([]);
    expect(second.memory).toEqual([]);

    expect(counters(skillDir)).toEqual({
      'lesson-aaaaaaa1': [1, 0],
      'lesson-bbbbbbb2': [1, 0],
    });
    expect(memCounters(workspace)['mem-11111111']).toEqual([1, 0]);
    expect(memCounters(workspace)['mem-22222222']).toEqual([0, 0]);
  });

  it('credits harmful for a failing run and skips retired lessons', () => {
    const { sessionId, skillDir, workspace } = fixture();
    // Removing a bullet by hand retires that lesson; once retired it is not credited.
    writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '# Deploy\n\n## Learned Lessons\n- [lesson-aaaaaaa1] Run migrations first.\n',
    );
    const runId = run(sessionId, 'failed', null, [
      { round: 1, stillRaised: 1 },
      { round: 2, stillRaised: null },
    ]);
    const res = creditSessionOutcome(stmts, {
      runId,
      fixRoundCount: 2,
      memoryWorkspace: workspace,
    });
    expect(res.decision).toEqual({ verdict: 'harmful', reason: 'repeated_review_finding' });
    expect(res.lessons).toEqual(['lesson-aaaaaaa1']);
    expect(counters(skillDir)).toEqual({
      'lesson-aaaaaaa1': [0, 1],
      'lesson-bbbbbbb2': [0, 0],
    });
    expect(memCounters(workspace)['mem-11111111']).toEqual([0, 1]);
  });

  it('an infra error credits nothing, so the retried run still can', () => {
    const { sessionId, skillDir, workspace } = fixture();
    const infra = run(sessionId, 'infra_error', 'spot_reclaimed');
    expect(
      creditSessionOutcome(stmts, { runId: infra, fixRoundCount: 0, memoryWorkspace: workspace })
        .lessons,
    ).toEqual([]);
    const retry = run(sessionId, 'failed', 'fix_no_progress');
    creditSessionOutcome(stmts, { runId: retry, fixRoundCount: 3, memoryWorkspace: workspace });
    expect(counters(skillDir)['lesson-aaaaaaa1']).toEqual([0, 1]);
  });

  it('a failed counter write stays pending and a later pass applies it exactly once', () => {
    const { sessionId, skillDir, workspace } = fixture();
    const storeFile = path.join(skillDir, '.agenthub', 'skill-lessons.json');
    const good = readFileSync(storeFile, 'utf-8');
    writeFileSync(storeFile, '{not json');
    const logs: string[] = [];
    const first = creditSessionOutcome(stmts, {
      runId: run(sessionId, 'pushed'),
      fixRoundCount: 0,
      memoryWorkspace: workspace,
      log: (m) => logs.push(m),
    });
    expect(first.decision.verdict).toBe('helpful');
    expect(first.lessons).toEqual([]);
    expect(logs.join('\n')).toContain('left pending');
    // Memory was a separate write and landed.
    expect(memCounters(workspace)['mem-11111111']).toEqual([1, 0]);

    // The store is readable again; an infra-error retry has no verdict of its
    // own but still applies the pending claims.
    writeFileSync(storeFile, good);
    const retry = creditSessionOutcome(stmts, {
      runId: run(sessionId, 'infra_error', 'spot_reclaimed'),
      fixRoundCount: 0,
      memoryWorkspace: workspace,
    });
    expect(retry.lessons).toEqual(['lesson-aaaaaaa1', 'lesson-bbbbbbb2']);
    creditSessionOutcome(stmts, {
      runId: run(sessionId, 'pushed'),
      fixRoundCount: 0,
      memoryWorkspace: workspace,
    });
    expect(counters(skillDir)).toEqual({
      'lesson-aaaaaaa1': [1, 0],
      'lesson-bbbbbbb2': [1, 0],
    });
    expect(memCounters(workspace)['mem-11111111']).toEqual([1, 0]);
    expect(stmts.listPendingLessonCredits.all(sessionId)).toEqual([]);
  });

  it('re-applying a claim whose write landed but whose mark failed does not count twice', () => {
    const { sessionId, skillDir, workspace } = fixture();
    const noMark = {
      ...stmts,
      markLessonCreditApplied: {
        run: () => {
          throw new Error('db busy');
        },
      },
    } as unknown as Stmts;
    creditSessionOutcome(noMark, {
      runId: run(sessionId, 'failed', 'fix_no_progress'),
      fixRoundCount: 2,
      memoryWorkspace: workspace,
      log: () => {},
    });
    expect(counters(skillDir)['lesson-aaaaaaa1']).toEqual([0, 1]);
    expect(stmts.listPendingLessonCredits.all(sessionId)).toHaveLength(3);

    const retry = creditSessionOutcome(stmts, {
      runId: run(sessionId, 'infra_error'),
      fixRoundCount: 0,
      memoryWorkspace: workspace,
    });
    expect(retry.lessons).toEqual([]);
    expect(retry.memory).toEqual([]);
    expect(counters(skillDir)['lesson-aaaaaaa1']).toEqual([0, 1]);
    expect(memCounters(workspace)['mem-11111111']).toEqual([0, 1]);
    expect(stmts.listPendingLessonCredits.all(sessionId)).toEqual([]);
  });

  it('keeps dedup for an unapplied claim however many sessions credit the entry later', () => {
    const { sessionId, skillDir, workspace } = fixture();
    const noMark = {
      ...stmts,
      markLessonCreditApplied: {
        run: () => {
          throw new Error('db busy');
        },
      },
    } as unknown as Stmts;
    creditSessionOutcome(noMark, {
      runId: run(sessionId, 'pushed'),
      fixRoundCount: 0,
      memoryWorkspace: workspace,
      log: () => {},
    });
    expect(counters(skillDir)['lesson-aaaaaaa1']).toEqual([1, 0]);

    // No count cap exists: pruning keys on applied state, so a short run proves it.
    const others = 25;
    for (let i = 0; i < others; i += 1) {
      const other = `${sessionId}-other-${i}`;
      getDb()
        .prepare('INSERT INTO sessions (id, agent_id, name) VALUES (?, ?, ?)')
        .run(other, 'agent-1', 'other');
      recordInjectedSkillLessons(stmts, {
        sessionId: other,
        skillId: 'deploy',
        skillDir,
        isFlat: false,
        source: 'project',
      });
      recordInjectedMemoryEntries(workspace, other, ['mem-11111111']);
      creditSessionOutcome(stmts, {
        runId: run(other, 'pushed'),
        fixRoundCount: 0,
        memoryWorkspace: workspace,
      });
    }
    expect(counters(skillDir)['lesson-aaaaaaa1']).toEqual([1 + others, 0]);
    // Only the unapplied session is remembered; applied ones are pruned.
    const lesson = listSkillLessons(skillDir, false, 'deploy').find(
      (l) => l.id === 'lesson-aaaaaaa1',
    );
    expect(lesson?.creditedSessions?.length).toBeLessThanOrEqual(2);
    expect(lesson?.creditedSessions).toContain(sessionId);

    const retry = creditSessionOutcome(stmts, {
      runId: run(sessionId, 'infra_error'),
      fixRoundCount: 0,
      memoryWorkspace: workspace,
    });
    expect(retry.lessons).toEqual([]);
    expect(retry.memory).toEqual([]);
    expect(counters(skillDir)['lesson-aaaaaaa1']).toEqual([1 + others, 0]);
    expect(memCounters(workspace)['mem-11111111']).toEqual([1 + others, 0]);
    expect(stmts.listPendingLessonCredits.all(sessionId)).toEqual([]);
  });

  it('recordRunCompleted credits beside the outcome write and survives a crediting failure', () => {
    const { sessionId, skillDir, workspace } = fixture();
    const runId = run(sessionId, 'pushed');
    recordRunCompleted(
      { stmts, now: () => 1, log: () => {}, creditOutcome: makeOutcomeCreditor(stmts) },
      {
        projectId: 'proj',
        runId,
        triggerSource: 'ui_button',
        fixRoundCount: 0,
        memoryWorkspace: workspace,
      },
    );
    expect(counters(skillDir)['lesson-aaaaaaa1']).toEqual([1, 0]);

    const logs: string[] = [];
    const broken = {
      ...stmts,
      listSessionInjectedLessons: {
        all: () => {
          throw new Error('boom');
        },
      },
    } as unknown as Stmts;
    expect(() =>
      recordRunCompleted(
        {
          stmts: broken,
          now: () => 1,
          log: (m) => logs.push(m),
          creditOutcome: makeOutcomeCreditor(broken),
        },
        { projectId: 'proj', runId, triggerSource: 'ui_button', fixRoundCount: 0 },
      ),
    ).not.toThrow();
    expect(logs.join('\n')).toContain('lesson credit failed');
  });
});

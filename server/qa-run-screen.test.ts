import './test/setup.js';
import { beforeAll, describe, expect, it } from 'vitest';
import { getDb, getStmts } from './db.js';
import { qaRunScreen } from './qa-run-screen.js';
import { createRunningQaRun, openVideoTestDb } from './qa-run-video.testkit.js';
import {
  cancelQaRun,
  completeQaRunIfCovered,
  markQaRunRunning,
  recordQaResult,
  startQaRun,
} from './qa-status.js';

beforeAll(() => void openVideoTestDb());

const pass = (runId: string, caseId: string) => recordQaResult(runId, caseId, { verdict: 'pass' });

describe('qaRunScreen', () => {
  it('follows the case being tested and ends with the run', () => {
    const run = createRunningQaRun({ screens: ['desktop', 'tablet', 'phone'] });
    expect(qaRunScreen(run.sessionId)).toBeNull();
    pass(run.runId, run.cases[0]!);
    expect(qaRunScreen(run.sessionId)).toMatchObject({
      name: 'tablet',
      width: 744,
      height: 1133,
      deviceScaleFactor: 2,
    });
    pass(run.runId, run.cases[1]!);
    expect(qaRunScreen(run.sessionId)).toMatchObject({ name: 'phone' });
    pass(run.runId, run.cases[2]!);
    completeQaRunIfCovered(run.runId);
    expect(qaRunScreen(run.sessionId)).toBeNull();
  });

  it('gives a second attempt the size of its case', () => {
    const run = createRunningQaRun({ screens: ['desktop', 'tablet', 'desktop'] });
    pass(run.runId, run.cases[0]!);
    recordQaResult(run.runId, run.cases[1]!, { verdict: 'fail' });
    pass(run.runId, run.cases[2]!);
    completeQaRunIfCovered(run.runId);
    const again = startQaRun(run.planId, { scope: 'failed_only' }).run.id;
    const s = getStmts();
    s.createSession.run('again', 'proj-qa', 'QA', 'claude-code', 'sonnet', 0, 0, 1);
    s.setQaRunSession.run('again', again);
    markQaRunRunning(again);
    expect(qaRunScreen('again')).toMatchObject({ name: 'tablet' });
  });

  it('is the default for other sessions, ended runs and sizes it does not know', () => {
    expect(qaRunScreen('no-such-session')).toBeNull();
    const run = createRunningQaRun({ screens: ['tablet'] });
    getDb().prepare("UPDATE qa_cases SET screen_size = 'watch' WHERE id = ?").run(run.cases[0]);
    expect(qaRunScreen(run.sessionId)).toBeNull();
    const other = createRunningQaRun({ screens: ['tablet'] });
    cancelQaRun(other.runId);
    expect(qaRunScreen(other.sessionId)).toBeNull();
  });
});

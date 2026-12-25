import { randomUUID } from 'crypto';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, initDb } from './db.js';
import {
  QA_READINESS_MAX_TRIES,
  QA_READINESS_MAX_UNFINISHED,
  reportsEndedReadinessCheck,
  waitForReadiness,
  wakeReadinessWaiters,
  type QaReadinessWakeDeps,
} from './qa-readiness-wake.js';
import type { QaReadinessCheckRow } from './qa-readiness-schema.js';

let clock = 1_000;
function check(over: Partial<QaReadinessCheckRow> = {}): string {
  const id = randomUUID();
  const status = over.status ?? 'finished';
  const row = {
    id,
    project_id: 'p',
    session_id: 's1',
    head_sha: 'abcdef1234567890',
    status,
    level: status === 'finished' ? 'testable' : null,
    checks: '[]',
    error_code: null,
    error: null,
    created_at: ++clock,
    finished_at: status === 'running' ? null : clock,
    ...over,
  };
  const keys = Object.keys(row);
  getDb()
    .prepare(
      `INSERT INTO qa_readiness_checks (${keys.join(', ')}) VALUES (${keys.map((k) => `@${k}`).join(', ')})`,
    )
    .run(row);
  return id;
}
const notReady = {
  level: 'app_runs',
  checks: JSON.stringify([
    { id: 'data', status: 'failed', detail: 'Orders is empty.', nextStep: 'Seed orders.' },
  ]),
} as const;

const dispatchChat = vi.fn();
let busy: boolean;
let asking: boolean;
let finalizing: boolean;
let session: { agent_id: string; deleted_at: string | null } | undefined;
const deps = {
  getSession: () => session,
  isSessionBusy: () => busy,
  isAwaitingUser: () => asking,
  isSessionFinalizing: () => finalizing,
  dispatchChat,
} as unknown as QaReadinessWakeDeps;
const wake = () => wakeReadinessWaiters(deps);
/** What the agent is told when this check ends. */
function told(id: string): string {
  dispatchChat.mockClear();
  waitForReadiness('s1', id);
  wake();
  expect(dispatchChat).toHaveBeenCalledTimes(1);
  return dispatchChat.mock.calls[0]![0].content;
}

beforeAll(() => void initDb(mkdtempSync(path.join(tmpdir(), 'ah-ready-wake-'))));
beforeEach(() => {
  getDb().exec('DELETE FROM qa_readiness_checks; DELETE FROM qa_readiness_waiters');
  dispatchChat.mockReset();
  busy = asking = finalizing = false;
  session = { agent_id: 'dev', deleted_at: null };
});

describe('wakeReadinessWaiters', () => {
  it('starts one turn when the check ends, and none before', () => {
    const id = check({ status: 'running' });
    waitForReadiness('s1', id);
    wake();
    expect(dispatchChat).not.toHaveBeenCalled();
    getDb()
      .prepare(
        `UPDATE qa_readiness_checks SET status = 'finished', level = 'testable', finished_at = 1`,
      )
      .run();
    wake();
    wake();
    expect(dispatchChat).toHaveBeenCalledTimes(1);
    expect(dispatchChat).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: 'dev', sessionId: 's1', _backgroundShellWake: true }),
    );
  });

  it('holds back while the session works or asks its person something', () => {
    waitForReadiness('s1', check());
    busy = true;
    wake();
    busy = false;
    asking = true;
    wake();
    expect(dispatchChat).not.toHaveBeenCalled();
    asking = false;
    wake();
    expect(dispatchChat).toHaveBeenCalledTimes(1);
  });

  it('forgets a session that is gone or being finalized', () => {
    for (const gone of [
      () => (session = undefined),
      () => (session = { agent_id: 'dev', deleted_at: 'x' }),
      () => (finalizing = true),
    ]) {
      waitForReadiness('s1', check());
      gone();
      wake();
      finalizing = false;
      session = { agent_id: 'dev', deleted_at: null };
      wake();
    }
    expect(dispatchChat).not.toHaveBeenCalled();
  });

  it('says what failed, and tells the agent to stop after enough tries', () => {
    const first = told(check(notReady));
    expect(first).toContain('Main screens show data: failed. Orders is empty. Next step: Seed');
    expect(first).toContain('Fix what failed, commit, and check again.');
    for (let i = 2; i < QA_READINESS_MAX_TRIES; i++) check(notReady);
    expect(told(check(notReady))).toContain('Do not start another one');
    expect(told(check())).toContain('can be tested at this commit');
  });

  it('does not blame the project for the machines, and gives up on them too', () => {
    const lost = { status: 'could_not_check', error_code: 'lost', error: 'No machine.' } as const;
    expect(told(check(lost))).toMatch(/No machine\.[^]*Change nothing/);
    check();
    for (let i = 1; i < QA_READINESS_MAX_UNFINISHED; i++) {
      expect(told(check(lost))).toContain('Change nothing');
    }
    expect(told(check(lost))).toContain('Do not start another one');
    expect(told(check({ ...lost, error_code: 'setup_incomplete' }))).toContain('4 times');
  });

  it('says when the check was cancelled or of another commit', () => {
    expect(told(check({ status: 'cancelled' }))).toContain('A person cancelled it');
    expect(told(check({ session_id: null }))).toContain('was of another commit');
  });
});

it('reacts to the broadcasts of ended checks only', () => {
  const event = { type: 'qa_update', action: 'readiness_updated' };
  expect(reportsEndedReadinessCheck({ ...event, check: { status: 'finished' } })).toBe(true);
  expect(reportsEndedReadinessCheck({ ...event, check: { status: 'running' } })).toBe(false);
  expect(reportsEndedReadinessCheck({ type: 'qa_update', action: 'plan_updated' })).toBe(false);
});

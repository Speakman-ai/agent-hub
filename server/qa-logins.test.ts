/** A sign-in report while the active organization changes. The rules are in finalize/qa-phase.test.ts. */
import './test/setup.js';
import { randomUUID } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { currentDbHandle, getStmts, initDb, withDbHandle, type DbHandle } from './db.js';
import { createQaEnvironment } from './qa-environments.js';
import { refusedQaLogins, reportQaSignIn } from './qa-logins.js';
import { __setSecretCryptoKeyFilePathForTests } from './secret-crypto.js';

const wait = vi.hoisted(() => ({ during: () => {} }));
vi.mock('./qa-run-preview-target.js', () => ({
  resolveSessionPreviewTarget: () => ({ runtime: {}, ownerSessionId: 's' }),
}));
vi.mock('./preview/preview-react.js', () => ({
  previewBrowserSessionId: (id: string) => `preview:${id}`,
  resolvePreviewDriveOrigin: () => ({ ok: true, origin: 'http://10.0.0.4:32111' }),
}));
vi.mock('./qa-sign-in-diagnosis.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./qa-sign-in-diagnosis.js')>()),
  collectSignInEvidence: async () => {
    await Promise.resolve();
    wait.during();
    return { droppedCookies: [], refused: [], redirectedTo: [], consoleErrors: [], lastId: 7 };
  },
}));

const PASSWORD = 'hunter2-secret';
const dirs: string[] = [];
const dataDir = () => {
  dirs.push(mkdtempSync(path.join(tmpdir(), 'ah-qa-logins-')));
  return dirs.at(-1)!;
};
let org: DbHandle;
let accountId: string;
let runId: string;

beforeEach(() => {
  const dir = dataDir();
  __setSecretCryptoKeyFilePathForTests(path.join(dir, 'key'));
  initDb(dir);
  org = currentDbHandle();
  const env = createQaEnvironment('shop', {
    name: 'Finalize QA',
    purpose: 'finalize',
    accounts: [{ label: 'Admin', username: 'admin', password: PASSWORD }],
  });
  accountId = env.accounts[0]!.id;
  const s = getStmts();
  const planId = randomUUID();
  runId = randomUUID();
  s.insertQaPlan.run(planId, 'shop', 'P', '', '', null, null, null, 0, 5, null);
  s.insertQaRun.run(runId, planId, 1, 'full', 1, null, '[]');
  s.createSession.run('s', 'qa', 'QA', 'claude-code', 'sonnet', 0, 0, 1);
  s.setQaRunSession.run('s', runId);
  s.setQaRunFinalizeEnvironment.run('env', 'a'.repeat(40), runId);
});
afterEach(() => {
  wait.during = () => {};
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('a report during which the active organization changes', () => {
  const other = () => {
    const dir = dataDir();
    wait.during = () => initDb(dir);
  };
  const report = (result: 'refused' | 'broken', message: string) =>
    reportQaSignIn(getStmts().getQaRun.get(runId)!, { accountId, result, message });
  const signIns = (at: DbHandle) =>
    at.db.prepare('SELECT run_id, result, seen_id FROM qa_sign_ins').all();

  it('is stored where the run is, with that organization’s passwords removed', async () => {
    other();
    const recorded = await report('refused', `User not found (${PASSWORD})`);
    expect(currentDbHandle().db).not.toBe(org.db);
    expect(recorded).toMatchObject({ account: 'Admin', result: 'refused' });
    expect(recorded.detail).toContain('User not found');
    expect(recorded.detail).not.toContain(PASSWORD);
    expect(signIns(org)).toEqual([{ run_id: runId, result: 'refused', seen_id: 7 }]);
    expect(withDbHandle(org, () => refusedQaLogins('shop'))).toMatchObject([{ label: 'Admin' }]);
    expect(signIns(currentDbHandle())).toEqual([]);
  });

  it('keeps the first try of a broken login there too', async () => {
    other();
    await expect(report('broken', 'A blank page')).rejects.toMatchObject({ code: 'login_retry' });
    expect(signIns(org)).toEqual([{ run_id: runId, result: 'retry', seen_id: 7 }]);
  });
});

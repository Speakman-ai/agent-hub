/** A sign-in report while something else changes. The rules are in finalize/qa-phase.test.ts. */
import './test/setup.js';
import { randomUUID } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { currentDbHandle, getStmts, initDb, withDbHandle, type DbHandle } from './db.js';
import {
  createQaEnvironment,
  finalizeQaCredentials,
  qaPasswordPlaceholder,
  qaStepGuard,
  updateQaEnvironment,
} from './qa-environments.js';
import {
  noteAccountLogin,
  qaLoginWorkedBefore,
  refusedQaLogins,
  reportQaSignIn,
} from './qa-logins.js';
import { noteTypedText, startQaRunCredentials } from './qa-run-credentials.js';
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
let environmentId: string;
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
  environmentId = env.id;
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

describe('an account that is edited around its sign-in', () => {
  const edit = (patch: object = { password: 'repaired-secret' }) =>
    updateQaEnvironment('shop', environmentId, {
      accounts: [{ id: accountId, label: 'Admin', username: 'admin', ...patch }],
    });
  /** What the host does when the agent types the account's password. */
  const type = () => {
    const guard = qaStepGuard({
      sessionMode: 'qa',
      projectId: 'shop',
      op: 'type',
      text: qaPasswordPlaceholder(accountId),
      environmentRun: true,
    });
    if (!guard.ok) throw new Error(guard.error);
    noteTypedText('s', guard.text ?? '', guard.typed);
  };
  const report = (result: 'signed_in' | 'refused') =>
    reportQaSignIn(getStmts().getQaRun.get(runId)!, {
      accountId,
      result,
      ...(result === 'refused' ? { message: 'User not found' } : {}),
    });
  const inRun = () => org.db.prepare('SELECT result FROM qa_sign_ins').all();
  const known = (refused: string | null) =>
    noteAccountLogin(
      'shop',
      { accountId, refused, credentials: finalizeQaCredentials('shop').get(accountId)! },
      { runId: null, at: 1 },
    );

  beforeEach(() => startQaRunCredentials(runId, 'shop'));

  it('is not blamed for a refusal of its old login, which stays in the run', async () => {
    type();
    wait.during = () => edit();
    await report('refused');
    expect(refusedQaLogins('shop')).toEqual([]);
    expect(inRun()).toEqual([{ result: 'refused' }]);
  });

  it('keeps the refusal of its new login when the old one worked', async () => {
    type();
    wait.during = () => {
      edit();
      known('It said no.');
    };
    await report('signed_in');
    expect(refusedQaLogins('shop')).toMatchObject([{ detail: 'It said no.' }]);
    expect(inRun()).toEqual([{ result: 'signed_in' }]);
    // The login itself did work.
    expect(qaLoginWorkedBefore('shop')).toBe(true);
  });

  it('is judged by what was typed, not by what is saved when the report comes', async () => {
    type();
    edit();
    await report('refused');
    expect(refusedQaLogins('shop')).toEqual([]);
    type();
    await report('refused');
    expect(refusedQaLogins('shop')).toHaveLength(1);
  });

  it('is not judged by a new username the agent did not type', async () => {
    edit({ username: 'boss' });
    type();
    await report('refused');
    expect(refusedQaLogins('shop')).toEqual([]);
  });

  it('is judged as usual when only its notes changed', async () => {
    type();
    wait.during = () => edit({ notes: 'The boss' });
    await report('refused');
    expect(refusedQaLogins('shop')).toHaveLength(1);
  });
});

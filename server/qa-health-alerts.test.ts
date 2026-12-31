/**
 * Notifications about QA that stopped working, on real databases and the real
 * fan-out and inbox. Only the clock and the rows of earlier runs are set by hand.
 */
import './test/setup.js';
import { randomUUID } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, getStmts, initDb } from './db.js';
import { createMembership } from './memberships-store.js';
import { handleBroadcastForNotifications, type FanoutDeps } from './notification-fanout.js';
import { countUnreadNotifications, listNotifications } from './notifications-store.js';
import { getActiveOrgId, getOrgsDb, initOrgsDb, setOrgsDbPathForTests } from './orgs.js';
import {
  createQaEnvironment,
  deleteQaEnvironment,
  updateQaEnvironment,
  finalizeQaCredentials,
} from './qa-environments.js';
import { createQaHealthAlerts } from './qa-health-alerts.js';
import { noteAccountLogin } from './qa-logins.js';
import type { Role } from './roles.js';
import { __setSecretCryptoKeyFilePathForTests } from './secret-crypto.js';
import type { Project } from './types.js';
import type { FinalizeQaOutcome } from '../shared/utils/finalizeQa.js';

const PASSWORD = 'hunter2-secret';
let dir: string;
let project: Project;
let clock: number;
let viewers: string[];
let fanout: FanoutDeps;
let envId: string;
let ids: Record<string, string>;
const broadcast = vi.fn();

function user(id: string, role: Role) {
  getOrgsDb()
    .prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)')
    .run(id, id, 'x');
  createMembership(id, getActiveOrgId(), role);
}

/** A new Hub process each time, so nothing is remembered in memory. */
const check = () => {
  clock += 60_000;
  return createQaHealthAlerts({
    projects: () => [project],
    notify: (event) =>
      handleBroadcastForNotifications(event, {
        broadcast,
        listProjectUserIds: () => viewers,
        ...fanout,
      }),
    projectViewers: () => viewers,
    countUnread: countUnreadNotifications,
    broadcast,
    // Every reading is later than the one before, as on a real clock.
    now: () => ++clock,
    log: (m) => {
      throw new Error(m);
    },
  }).check();
};
const inbox = (id: string) => listNotifications(id).items;
const saved = (label: string) => finalizeQaCredentials('shop').get(ids[label]!)!;
const refuse = (label: string, runId: string | null = null) =>
  noteAccountLogin(
    'shop',
    {
      accountId: ids[label]!,
      refused: `It said: "user not found" ${PASSWORD}`,
      credentials: saved(label),
    },
    { runId, at: clock },
  );
const signIn = (label: string) =>
  noteAccountLogin(
    'shop',
    { accountId: ids[label]!, refused: null, credentials: saved(label) },
    { runId: null, at: clock },
  );

/** A QA run of Finalize, with one result per entry: blocked by the login, or passed. */
function qaRun(status: string, results: Array<'login' | 'pass'>): string {
  const s = getStmts();
  const planId = randomUUID();
  const runId = randomUUID();
  s.insertQaPlan.run(planId, 'shop', 'finalize', 'P', '', null, null);
  s.insertQaRun.run(runId, planId, 1, 'full', 1, null, '[]');
  getDb().prepare('UPDATE qa_runs SET status = ? WHERE id = ?').run(status, runId);
  results.forEach((r, i) => {
    const caseId = randomUUID();
    s.insertQaCase.run(caseId, planId, i, `Case ${i}`, '', '');
    const verdict = r === 'pass' ? 'pass' : 'blocked';
    s.upsertQaResult.run(randomUUID(), runId, caseId, verdict, '', '', '[]', null);
    if (r === 'login') {
      getDb().prepare(`UPDATE qa_results SET login_block = '{}' WHERE case_id = ?`).run(caseId);
    }
  });
  return runId;
}

let started = 0;
function finalizeRun(over: Partial<FinalizeQaOutcome>, status = 'pushed') {
  const outcome = {
    mode: 'advisory',
    headSha: 'a',
    status: 'not_verified',
    reasonCode: 'timeout',
    reason: 'QA did not finish within 30 minutes.',
    ...over,
  };
  getDb()
    .prepare(
      `INSERT INTO finalize_runs (id, card_id, project_id, branch, head_sha, idempotency_key, status,
         trigger_source, triggered_by_user_id, author_name, author_email, started_at, qa_outcome)
       VALUES (?, 'c', 'shop', 'b', 'a', ?, ?, 'ui_button', 'u', 'n', 'e', ?, ?)`,
    )
    .run(randomUUID(), randomUUID(), status, ++started, JSON.stringify(outcome));
}

beforeEach(() => {
  vi.clearAllMocks();
  dir = mkdtempSync(path.join(tmpdir(), 'ah-qa-health-'));
  __setSecretCryptoKeyFilePathForTests(path.join(dir, 'key'));
  setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
  initOrgsDb();
  initDb(dir);
  user('owner', 'Owner');
  user('admin', 'Admin');
  user('outsider', 'Admin');
  user('member', 'User');
  viewers = ['owner', 'admin', 'member'];
  fanout = {};
  clock = 1_800_000_000_000;
  project = { id: 'shop', name: 'Shop', finalizeQa: { mode: 'advisory' } } as Project;
  const env = createQaEnvironment('shop', {
    name: 'Finalize QA',
    purpose: 'finalize',
    accounts: ['Admin', 'Clerk'].map((label) => ({ label, username: label, password: PASSWORD })),
  });
  envId = env.id;
  ids = Object.fromEntries(env.accounts.map((a) => [a.label, a.id]));
});
afterEach(() => {
  setOrgsDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

describe('a refused login', () => {
  it('goes once to the admins who can edit the accounts, over many runs and restarts', async () => {
    refuse('Admin', qaRun('failed', ['login', 'login']));
    await check();
    await check();
    refuse('Admin', qaRun('failed', ['login', 'login']));
    await check();

    expect(inbox('owner')).toHaveLength(1);
    expect(inbox('admin')).toHaveLength(1);
    expect(inbox('member')).toEqual([]);
    expect(inbox('outsider')).toEqual([]);
    const [n] = inbox('admin');
    expect(n).toMatchObject({
      category: 'qa_attention',
      projectId: 'shop',
      readAt: null,
      title: 'QA could not sign in to Shop as "Admin"',
      data: { type: 'qa_health', page: 'finalize_settings', projectId: 'shop' },
    });
    expect(n!.body).toContain('It said: "user not found"');
    expect(n!.body).toContain('QA could not test the last change.');
    expect(n!.body).not.toContain(PASSWORD);
  });

  it('waits for the run that found it, and names every account it found', async () => {
    const run = qaRun('running', ['login', 'pass']);
    refuse('Admin', run);
    await check();
    expect(inbox('admin')).toEqual([]);
    refuse('Clerk', run);
    getDb().prepare(`UPDATE qa_runs SET status = 'failed' WHERE id = ?`).run(run);
    await check();
    expect(inbox('admin').map((n) => n.title)).toEqual([
      'QA could not sign in to Shop as "Admin", "Clerk"',
    ]);
    expect(inbox('admin')[0]!.body).toContain('QA could not test 1 of 2 cases');
  });

  it('says so when the change was tested with another account', async () => {
    refuse('Admin', qaRun('passed', ['pass', 'pass']));
    await check();
    expect(inbox('admin')[0]!.body).toContain('tested with another account');
  });

  it.each([
    ['signs in', () => signIn('Admin')],
    [
      'gets another username',
      () =>
        updateQaEnvironment('shop', envId, {
          accounts: [
            { id: ids.Admin, label: 'Admin', username: 'boss' },
            { id: ids.Clerk, label: 'Clerk', username: 'Clerk' },
          ],
        }),
    ],
    [
      'is removed',
      () =>
        updateQaEnvironment('shop', envId, {
          accounts: [{ id: ids.Clerk, label: 'Clerk', username: 'Clerk' }],
        }),
    ],
    ['goes with all others', () => deleteQaEnvironment('shop', envId)],
    ['belongs to a project that turned QA off', () => (project.finalizeQa = { mode: 'off' })],
  ])('settles when the account %s', async (_what, repair) => {
    refuse('Admin');
    await check();
    repair();
    await check();
    expect(inbox('admin')).toHaveLength(1);
    expect(inbox('admin')[0]).toMatchObject({
      title: 'QA is working again',
      readAt: expect.any(String),
    });
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'notification_read', ownerUserId: 'admin', unreadCount: 0 }),
    );
  });

  it('settles one notification about two accounts when both work, and is new when it returns', async () => {
    refuse('Admin');
    refuse('Clerk');
    await check();
    signIn('Clerk');
    await check();
    expect(inbox('admin')[0]!.readAt).toBeNull();
    signIn('Admin');
    await check();
    expect(inbox('admin')[0]!.readAt).not.toBeNull();
    refuse('Admin');
    await check();
    expect(inbox('admin').filter((n) => n.readAt === null)).toHaveLength(1);
  });

  it('is sent again only to the admin it did not reach', async () => {
    const real = (await import('./notifications-store.js')).insertNotification;
    fanout = {
      insert: (input) => {
        if (input.userId === 'admin') throw new Error('locked');
        return real(input);
      },
      log: () => {},
    };
    refuse('Admin');
    await check();
    expect([inbox('owner').length, inbox('admin').length]).toEqual([1, 0]);
    fanout = {};
    await check();
    expect([inbox('owner').length, inbox('admin').length]).toEqual([1, 1]);
  });

  it('stays quiet with QA off', async () => {
    project.finalizeQa = { mode: 'off' };
    refuse('Admin');
    await check();
    expect(inbox('admin')).toEqual([]);
  });
});

describe('runs that verify nothing', () => {
  it('are told after the third in a row, once, and settle with the next result', async () => {
    finalizeRun({});
    finalizeRun({});
    await check();
    expect(inbox('admin')).toEqual([]);
    finalizeRun({ reasonCode: 'environment_lost', reason: 'The QA environment was lost 2 times.' });
    await check();
    finalizeRun({ reason: 'Again.' });
    await check();
    expect(inbox('admin')).toHaveLength(1);
    expect(inbox('admin')[0]).toMatchObject({
      title: 'QA has not tested the last 3 changes of Shop',
      readAt: null,
    });
    expect(inbox('admin')[0]!.body).toContain('lost 2 times');

    finalizeRun({ status: 'failed', reasonCode: 'cases_failed', reason: 'Broken.' });
    await check();
    expect(inbox('admin')[0]!.readAt).not.toBeNull();
  });

  it('do not count runs that were stopped, skipped, still going or had nothing to test', async () => {
    finalizeRun({});
    finalizeRun({ reasonCode: 'round_ended' });
    finalizeRun({ status: 'skipped', reasonCode: 'review_only_run' });
    finalizeRun({ status: 'nothing_to_test' });
    finalizeRun({});
    finalizeRun({}, 'running');
    await check();
    expect(inbox('admin')).toEqual([]);
    finalizeRun({});
    await check();
    expect(inbox('admin')).toHaveLength(1);
  });

  it('stay quiet with QA off, and with a pass among them', async () => {
    finalizeRun({});
    finalizeRun({ status: 'passed', reasonCode: null, reason: null });
    finalizeRun({});
    finalizeRun({});
    await check();
    finalizeRun({});
    project.finalizeQa = { mode: 'off' };
    await check();
    expect(inbox('admin')).toEqual([]);
  });
});

describe('an error inside the Hub', () => {
  const fault = (reason: string, reasonCode = 'error') => finalizeRun({ reasonCode, reason });
  const pass = () => finalizeRun({ status: 'passed', reasonCode: null, reason: null });
  const MISSING = 'table qa_run_credentials has no column named given';

  it('is told after the first run, by name, and not again for the third', async () => {
    fault(`${MISSING} ${PASSWORD}`);
    await check();
    for (let i = 0; i < 3; i++) {
      fault(`${MISSING} ${PASSWORD}`);
      await check();
    }
    expect(inbox('admin')).toHaveLength(1);
    const [n] = inbox('admin');
    expect(n).toMatchObject({ title: 'QA itself is broken for Shop', readAt: null });
    expect(n!.body).toContain(MISSING);
    expect(n!.body).toContain('not about the changes');
    expect(n!.body).not.toContain(PASSWORD);

    pass();
    await check();
    expect(inbox('admin')).toHaveLength(1);
    expect(inbox('admin')[0]).toMatchObject({
      title: 'QA is working again',
      readAt: expect.any(String),
    });
  });

  it('is told once per cause, whatever run or file it names, until QA works', async () => {
    fault('Session 3f2a81bc-0000-4000-8000-000000000001 not found');
    await check();
    fault('Session 77aa81bc-0000-4000-8000-000000000002 not found');
    await check();
    expect(inbox('admin')).toHaveLength(1);
    fault('disk I/O error', 'drafting_unexpected');
    await check();
    // Something else going wrong is no sign that the first is over.
    finalizeRun({});
    await check();
    expect(inbox('admin').map((n) => [n.title, n.readAt])).toEqual([
      ['QA itself is broken for Shop', null],
      ['QA itself is broken for Shop', null],
    ]);
    pass();
    await check();
    expect(inbox('admin').every((n) => n.readAt !== null)).toBe(true);
    fault('disk I/O error');
    await check();
    expect(inbox('admin').filter((n) => n.readAt === null)).toHaveLength(1);
  });

  it('is told when the engine of the QA agent keeps failing', async () => {
    fault('The AI engine of the QA agent failed 3 times in a row.', 'qa_agent_failed');
    await check();
    expect(inbox('admin')).toMatchObject([{ title: 'QA itself is broken for Shop' }]);
  });

  it('is told when QA broke after it had confirmed a failure, which does not end it', async () => {
    const mixed = () =>
      finalizeRun({ status: 'failed', reasonCode: 'cases_failed', reason: 'x', qaFault: 'boom' });
    mixed();
    await check();
    mixed();
    await check();
    expect(inbox('admin')).toMatchObject([
      {
        title: 'QA itself is broken for Shop',
        body: expect.stringContaining('boom'),
        readAt: null,
      },
    ]);
    finalizeRun({ status: 'failed', reasonCode: 'cases_failed', reason: 'x' });
    await check();
    expect(inbox('admin')).toMatchObject([{ readAt: expect.any(String) }]);
  });

  it('leaves an open notice about three untested changes as it is', async () => {
    for (let i = 0; i < 3; i++) finalizeRun({});
    await check();
    fault(MISSING);
    await check();
    expect(inbox('admin').filter((n) => n.readAt === null)).toHaveLength(2);
  });
});

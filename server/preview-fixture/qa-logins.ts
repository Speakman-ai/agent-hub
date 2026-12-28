/**
 * A project with Finalize QA on whose test account "Clerk" is refused:
 *
 *   - test accounts "Admin" (signs in), "Clerk" (does not) and "Cashier", whose
 *     username was corrected during the round below;
 *   - a finished readiness check, testable, that lists Clerk as something to fix;
 *   - in the session "Keep card order after a drag", a later QA round in which
 *     Clerk was refused again, so that two of its three cases were not tested. It
 *     also has a refusal of Cashier's old username, and nothing tried the new one.
 *
 * The Hub's own alert check then notifies the Admins within a minute, and the
 * readiness result is out of date. Nothing is started: the results go through
 * the functions a real run and a real check use, and only the clock is set back.
 *
 * Does nothing when the project has Finalize QA accounts already.
 */
import { randomUUID } from 'crypto';
import { currentDbHandle } from '../db.js';
import {
  defaultBranchCommit,
  qaSetupFingerprint,
  readFinalizeQaSetup,
} from '../finalize/qa-setup.js';
import {
  createQaEnvironment,
  finalizeQaCredentials,
  listFinalizeQaAccounts,
  updateQaEnvironment,
} from '../qa-environments.js';
import { noteAccountLogin, reportQaSignIn } from '../qa-logins.js';
import { startQaRunCredentials } from '../qa-run-credentials.js';
import { judgeReadiness, readinessLevel } from '../qa-readiness-judge.js';
import {
  completeQaRunIfCovered,
  markQaRunRunning,
  recordQaResult,
  startQaRun,
} from '../qa-status.js';
import type { Project, SessionRow } from '../types.js';
import {
  finishFixtureRound,
  insertFixtureEnvironment,
  insertFixturePlan,
  insertFixtureRun,
  MINUTE,
} from './qa-rows.js';
import { fixtureAgentId, type HubRequest } from './seed.js';

const SESSION_NAME = 'Keep card order after a drag';
const HEAD_SHA = 'c1e4'.repeat(10);
const REFUSAL = 'User not found';
/** Minutes before now: the check is older than the round that finds Clerk refused. */
const CHECK_ENDED = 180;
const ROUND_ENDED = 45;

const CASES = [
  {
    title: 'Drop a card between two others',
    steps: '1. Open `/board`\n2. Drag "Fix login" between two cards\n3. Reload the page',
    expected: '"Fix login" is still between the two cards.',
    covers: 'Cards keep their place after a refresh',
  },
  {
    title: 'A clerk keeps the card order',
    steps: '1. Sign in as Clerk\n2. Open `/board`\n3. Drag a card to second place and reload',
    expected: 'The card is still second.',
    covers: 'The order is the same for every role',
  },
  {
    title: 'A clerk cannot move a card to Done',
    steps: '1. Sign in as Clerk\n2. Open `/board`\n3. Drag a card to Done',
    expected: 'The card goes back, with a message about the missing permission.',
    covers: 'Permissions stay as they were',
  },
];

export async function seedFixtureQaLogins(opts: {
  request: HubRequest;
  projectId: string;
  findProject: (id: string) => Project | null | undefined;
}): Promise<boolean> {
  const { request, projectId } = opts;
  const org = currentDbHandle();
  if (listFinalizeQaAccounts(projectId).length > 0) return false;
  const base = `/api/projects/${encodeURIComponent(projectId)}`;
  const send = async (method: 'POST' | 'PUT' | 'PATCH', path: string, json: unknown) => {
    const res = await request(method, path, { json });
    if (res.status !== 200) {
      throw new Error(
        `Preview fixture: ${method} ${path} failed with ${res.status}: ${JSON.stringify(res.body)}`,
      );
    }
  };
  const session = org.db
    .prepare('SELECT * FROM sessions WHERE agent_id = ? AND name = ?')
    .get(fixtureAgentId(projectId, 'dev'), SESSION_NAME) as SessionRow | undefined;
  if (!session) throw new Error(`Preview fixture: no session "${SESSION_NAME}"`);

  // What Finalize QA needs from a project: an agent, a browser and an app to start.
  await send('POST', `${base}/qa/agent`, {});
  await send('PATCH', base, {
    browserToolsDefaultEnabled: true,
    prEnv: { enabled: false, devServer: { startCommand: 'npm run dev' } },
  });
  const environment = createQaEnvironment(projectId, {
    name: 'Finalize QA',
    purpose: 'finalize',
    // Nothing signs in with these. Random, because known passwords are cut out of
    // every text about a run.
    accounts: ['Admin', 'Clerk', 'Cashier'].map((label) => ({
      label,
      username: `${label.toLowerCase()}@shop.example`,
      password: randomUUID(),
    })),
  });
  type Account = (typeof environment.accounts)[0];
  const [admin, clerk, cashier] = environment.accounts as [Account, Account, Account];
  const setCashierUsername = (username: string) =>
    updateQaEnvironment(projectId, environment.id, {
      accounts: [admin, clerk, { ...cashier, username }],
    });

  const now = Date.now();
  await seedReadinessCheck(now - CHECK_ENDED * MINUTE);
  // Allowed because the check found the project testable.
  await send('PATCH', base, { finalizeQa: { mode: 'advisory' } });
  await seedRound(now - ROUND_ENDED * MINUTE);
  return true;

  async function seedReadinessCheck(endedAt: number): Promise<void> {
    const project = opts.findProject(projectId);
    if (!project) throw new Error(`Preview fixture: no project ${projectId}`);
    const commit = await defaultBranchCommit(project);
    const reading = await readFinalizeQaSetup(project, commit, org);
    const screen = (name: string, route: string) => ({ name, route, loaded: true, hasData: true });
    const verdict = judgeReadiness({
      seedSteps: [],
      needsSeedCommand: false,
      accounts: { main: admin, others: [clerk] },
      signIn: { login: 'signed_in', account: admin.id },
      others: { accounts: [{ id: clerk.id, result: 'refused', message: REFUSAL }] },
      screens: { screens: [screen('Board', '/board'), screen('Wiki', '/wiki')] },
      evidence: null,
      screensEvidence: null,
    });
    if (verdict.kind !== 'judged') throw new Error('Preview fixture: no readiness result');
    org.db
      .prepare(
        `INSERT INTO qa_readiness_checks
           (id, project_id, branch, head_sha, status, step, level, checks, screens, fingerprint,
            created_at, finished_at)
         VALUES (?, ?, ?, ?, 'finished', 'test', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        projectId,
        commit?.branch ?? null,
        commit?.headSha ?? HEAD_SHA,
        readinessLevel(verdict.checks, false),
        JSON.stringify(verdict.checks),
        JSON.stringify(verdict.screens),
        await qaSetupFingerprint(project, reading, commit, org),
        endedAt - 6 * MINUTE,
        endedAt,
      );
    noteAccountLogin(
      projectId,
      {
        accountId: admin.id,
        refused: null,
        credentials: finalizeQaCredentials(projectId).get(admin.id)!,
      },
      { runId: null, at: endedAt },
    );
  }

  async function seedRound(endedAt: number): Promise<void> {
    const { stmts: s } = org;
    const owner = session!.owner_user_id ?? null;
    const finalizeRun = insertFixtureRun({
      projectId,
      sessionId: session!.id,
      ownerId: owner,
      headSha: HEAD_SHA,
      branch: 'fix/card-order',
      startedAt: endedAt - 20 * MINUTE,
      endedAt,
    });
    const environmentId = insertFixtureEnvironment(finalizeRun, {
      attempt: 1,
      bootedAt: endedAt - 14 * MINUTE,
      endedAt,
    });
    const plan = insertFixturePlan(finalizeRun, {
      title: 'Card order, before push',
      goal: 'A card stays where it was dropped.',
      cases: CASES,
    });
    const { id: planId, cases } = plan;

    const { run } = startQaRun(planId, { startedBy: owner });
    s.setQaRunFinalizeEnvironment.run(environmentId, HEAD_SHA, run.id);
    // The run starts with the old username, which is corrected before its report.
    // It ends up as the check above saw it, so only Clerk makes that out of date.
    setCashierUsername('cashier.old@shop.example');
    startQaRunCredentials(run.id, projectId);
    setCashierUsername(cashier.username);
    markQaRunRunning(run.id);
    const at = () => endedAt;
    const reported = s.getQaRun.get(run.id)!;
    await reportQaSignIn(reported, { accountId: admin.id, result: 'signed_in' }, at);
    await reportQaSignIn(
      reported,
      { accountId: clerk.id, result: 'refused', message: REFUSAL },
      at,
    );
    await reportQaSignIn(
      reported,
      { accountId: cashier.id, result: 'refused', message: REFUSAL },
      at,
    );
    recordQaResult(run.id, cases[0]!.id, {
      verdict: 'pass',
      actual: 'The card is still between the two others after a reload.',
    });
    for (const c of cases.slice(1)) {
      recordQaResult(run.id, c.id, {
        verdict: 'blocked',
        blockedReason: 'login_refused',
        accountId: clerk.id,
        actual: `The login page stayed open and said "${REFUSAL}". Admin has another role, so it cannot stand in.`,
      });
    }
    completeQaRunIfCovered(run.id);

    finishFixtureRound(finalizeRun, {
      plan,
      environmentId,
      qaRunIds: [run.id],
      round: 1,
      fixRounds: 0,
      endedAt,
      followUp: { kind: 'exhausted' },
      inTimeline: true,
    });
  }
}

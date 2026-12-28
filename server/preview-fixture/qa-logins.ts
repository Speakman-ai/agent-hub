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
import {
  finalizeQaRoundText,
  type FinalizeQaProgress,
} from '../../shared/utils/finalizeQaProgress.js';
import type { FinalizeQaOutcome } from '../../shared/utils/finalizeQa.js';
import { currentDbHandle } from '../db.js';
import { createQaEnvironmentStore } from '../finalize/qa-environment-store.js';
import { writeFinalizeQaOutcome } from '../finalize/qa-outcome.js';
import { loadFinalizeQaProgress } from '../finalize/qa-progress.js';
import {
  defaultBranchCommit,
  qaSetupFingerprint,
  readFinalizeQaSetup,
} from '../finalize/qa-setup.js';
import { judgeQaCase, judgeQaRound } from '../finalize/qa-verdict-policy.js';
import { getActiveOrgId } from '../orgs.js';
import {
  createQaEnvironment,
  finalizeQaCredentials,
  listFinalizeQaAccounts,
  updateQaEnvironment,
} from '../qa-environments.js';
import { noteAccountLogin, qaLoginBlock, reportQaSignIn } from '../qa-logins.js';
import { startQaRunCredentials } from '../qa-run-credentials.js';
import { judgeReadiness, readinessLevel } from '../qa-readiness-judge.js';
import {
  addQaCase,
  approveQaPlan,
  completeQaRunIfCovered,
  markQaRunRunning,
  recordQaResult,
  startQaRun,
} from '../qa-status.js';
import type { FinalizeRunRow, Project, SessionRow } from '../types.js';
import { fixtureAgentId, type HubRequest } from './seed.js';

const SESSION_NAME = 'Keep card order after a drag';
const HEAD_SHA = 'c1e4'.repeat(10);
const REFUSAL = 'User not found';
const MINUTE = 60_000;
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
    const { db, stmts: s } = org;
    const runId = randomUUID();
    const card = db
      .prepare('SELECT id FROM kanban_cards WHERE session_id = ? LIMIT 1')
      .get(session!.id) as { id: string } | undefined;
    // Ended by a person after QA: a pushed or parked run would lock the session
    // or be picked up by automation.
    s.insertFinalizeRun.run(
      ...[runId, card?.id ?? '', session!.id, projectId, 'fix/card-order', HEAD_SHA, runId],
      ...['cancelled', 'qa', 'ui_button', null, session!.owner_user_id ?? '', 'Agent Hub Dev'],
      ...['dev@agent-hub.invalid', null, endedAt - 20 * MINUTE, 'full'],
    );
    db.prepare('UPDATE finalize_runs SET ended_at = ?, failure_reason = ? WHERE id = ?').run(
      endedAt,
      'Stopped by a person.',
      runId,
    );

    const environments = createQaEnvironmentStore(db);
    const environmentId = randomUUID();
    const bootedAt = endedAt - 14 * MINUTE;
    environments.insert({
      id: environmentId,
      runId,
      sessionId: session!.id,
      projectId,
      orgId: getActiveOrgId(),
      headSha: HEAD_SHA,
      attempt: 1,
      source: 'dev_server',
      runnerKind: 'local',
      runnerRef: `fixture-${environmentId}`,
      waitingReason: null,
      deadlineAt: endedAt,
      createdAt: bootedAt,
    });
    db.prepare('UPDATE finalize_qa_environments SET launched_at = ? WHERE id = ?').run(
      bootedAt,
      environmentId,
    );
    environments.markReady(environmentId, { host: '127.0.0.1', port: 9 }, bootedAt + 2 * MINUTE);
    environments.end({
      id: environmentId,
      status: 'stopped',
      detail: null,
      reason: 'qa_finished',
      now: endedAt,
    });
    // There never was a container, so there is nothing to remove.
    environments.cleanupDone(environmentId, endedAt);

    const planId = randomUUID();
    const owner = session!.owner_user_id ?? null;
    s.insertQaPlan.run(
      ...[planId, projectId, 'Card order, before push', 'A card stays where it was dropped.'],
      ...['', null, null, null, 0, 5, owner],
    );
    const cases = CASES.map(({ covers, ...input }) => {
      const added = addQaCase(planId, input);
      db.prepare('UPDATE qa_cases SET covers = ? WHERE id = ?').run(covers, added.id);
      return added;
    });
    approveQaPlan(planId, null, { byServer: true });
    db.prepare(`UPDATE qa_plans SET kind = 'finalize' WHERE id = ?`).run(planId);
    db.prepare(
      `INSERT INTO finalize_qa_plans
         (family_run_id, project_id, session_id, status, source, plan_id, head_sha)
       VALUES (?, ?, ?, 'plan', 'agent', ?, ?)`,
    ).run(runId, projectId, session!.id, planId, HEAD_SHA);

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

    const results = new Map(s.listQaResultsByRun.all(run.id).map((r) => [r.case_id, r]));
    const judged = cases.map((c, i) => {
      const r = results.get(c.id)!;
      const attempt = {
        qaRunId: run.id,
        verdict: r.verdict,
        actual: r.actual,
        missingData: null,
        login: qaLoginBlock(r),
      };
      return judgeQaCase(
        { caseId: c.id, number: i + 1, title: c.title, attempts: [attempt] },
        HEAD_SHA,
      );
    });
    const outcome: FinalizeQaOutcome = {
      ...judgeQaRound(judged),
      mode: 'advisory',
      headSha: HEAD_SHA,
      testedHeadSha: HEAD_SHA,
      testedBaseSha: null,
      planId,
      qaRunId: run.id,
      recheckQaRunId: null,
      environmentId,
      cases: judged.map(
        ({ actual: _actual, missingData: _missing, login: _login, ...stored }) => stored,
      ),
      round: 1,
      fixRounds: 0,
      recordedAt: endedAt,
    };
    writeFinalizeQaOutcome(db, runId, outcome);
    const stored = loadFinalizeQaProgress(org, s.getFinalizeRun.get(runId) as FinalizeRunRow);
    if (!stored) throw new Error('Preview fixture: the QA round has no progress');
    const progress: FinalizeQaProgress = { ...stored, followUp: { kind: 'exhausted' } };
    s.addMessageWithCreatedAt.run(
      ...[randomUUID(), session!.id, 'system', finalizeQaRoundText(progress), null, null, null],
      JSON.stringify({ kind: 'finalize_qa_round', runId, round: 1, progress }),
      ...[null, null, null, new Date(endedAt).toISOString().replace('T', ' ').slice(0, 19)],
    );
  }
}

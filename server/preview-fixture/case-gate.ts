/**
 * The project "Corner Shop", where sessions stop for their acceptance cases
 * before they build. It has a session that waits for approval on a card, and one
 * whose drafting failed. It is apart from the main sample so that chats there
 * start at once.
 *
 * Turning the setting off in a project releases every session held in it, so the
 * project "Receipt Desk" has a session of its own that waits after a failed draft.
 *
 * Each project also has a session that is done, whose Finalize QA round ran cases
 * approved before the build and one added from the diff: by a person in Corner
 * Shop, automatically in Receipt Desk. They are on the QA page of the project.
 * Corner Shop has one more, where an approved case failed twice and went back to
 * the session as a fix round, and one that has two runs: the second, automatic one
 * kept the pass of the first after a rebase.
 *
 * In a session preview the stand-in CLI answers a request for cases, so a new
 * session shows the whole way; see `fake-agent-cli.sh` for the words that make
 * it find nothing to test or fail.
 */
import { randomUUID } from 'crypto';
import {
  abandonAcceptanceCaseDraft,
  approveAcceptanceCases,
  acceptanceCaseTargetForSession,
  beginAcceptanceCaseDraft,
  submitAcceptanceCaseDraft,
} from '../card-acceptance-cases.js';
import { currentDbHandle, getStmts } from '../db.js';
import { loadFinalizeQaReport } from '../finalize/qa-fix-findings.js';
import { composeQaFixBody } from '../finalize/qa-fix-message.js';
import {
  completeQaRunIfCovered,
  markQaRunRunning,
  qaRunCaseIds,
  recordQaResult,
  startQaRun,
  type QaPlanApprover,
} from '../qa-status.js';
import { reviewSessionCaseHold } from '../session-case-approval.js';
import {
  holdSessionForCases,
  markSessionCaseGatePassed,
  updateSessionCaseGate,
} from '../session-case-holds.js';
import type { FinalizeRunRow, QaRunScope, SessionRow } from '../types.js';
import {
  finishFixtureRound,
  insertFixtureChecks,
  insertFixtureEnvironment,
  insertFixturePlan,
  insertFixtureRun,
  keepFixtureRound,
  MINUTE,
  sqlTime,
  type FixtureCase,
} from './qa-rows.js';
import type { HubRequest } from './seed.js';

export const CASE_GATE_PROJECT_ID = 'corner-shop';
export const RECEIPT_DESK_PROJECT_ID = 'receipt-desk';
export const CASE_GATE_WAITING_SESSION = 'Show the opening hours';
export const CASE_GATE_FAILED_SESSION = 'Print a receipt';
export const CASE_GATE_TESTED_SESSION = 'Show the delivery fee';
export const CASE_GATE_FIX_ROUND_SESSION = 'Choose a pickup time';
export const CASE_GATE_KEPT_PASS_SESSION = 'Show the minimum order';
export const CASE_GATE_AUTO_TESTED_SESSION = 'Show the total on the receipt';
export const CASE_GATE_FREE_CARD = 'Add a contact page';

interface HeldSession {
  name: string;
  request: string;
  failed?: boolean;
}

/** A session that built against approved cases, and what Finalize QA ran for it. */
interface TestedSession {
  name: string;
  request: string;
  approvedBy: QaPlanApprover['by'];
  approved: FixtureCase[];
  added: FixtureCase[];
  /** What QA saw where the first approved case failed. Without it every case passed. */
  failure?: string;
  /** An automatic run after a rebase kept the pass. */
  reused?: boolean;
}

interface GateProject {
  id: string;
  name: string;
  /** Before "Dev" and "QA" in the names of its agents. */
  team: string;
  color: string;
  freeCard?: { title: string; description: string };
  sessions: HeldSession[];
  tested: TestedSession[];
}

const FAILED: HeldSession = {
  name: CASE_GATE_FAILED_SESSION,
  request: 'Let the cashier print a receipt.',
  failed: true,
};

const cornerShop = (id: string): GateProject => ({
  id,
  name: 'Corner Shop',
  team: 'Shop',
  color: '#f97316',
  freeCard: {
    title: CASE_GATE_FREE_CARD,
    description: 'The shop has a page with its address and phone.',
  },
  sessions: [
    { name: CASE_GATE_WAITING_SESSION, request: 'Show the opening hours on the start page.' },
    FAILED,
  ],
  tested: [
    {
      name: CASE_GATE_TESTED_SESSION,
      request: 'Show the delivery fee before the customer pays.',
      approvedBy: 'user',
      approved: [
        {
          title: 'The basket shows the delivery fee',
          steps: '1. Open /shop/basket\n2. Look above the total',
          expected: 'A line "Delivery" shows the fee, and the total includes it.',
          covers: 'Delivery fee in the basket',
        },
        {
          title: 'Delivery is free from 50 euros',
          steps: '1. Open /shop\n2. Add items for 50 euros\n3. Open /shop/basket',
          expected: 'The line "Delivery" reads "Free".',
          covers: 'Free delivery',
        },
      ],
      added: [
        {
          title: 'The order mail names the delivery fee',
          steps: '1. Pay for a basket under 50 euros\n2. Open /shop/orders and the newest order',
          expected: 'The order lists the delivery fee as its own line.',
          covers: 'Changed order summary in src/order.ts',
        },
      ],
    },
    {
      name: CASE_GATE_FIX_ROUND_SESSION,
      request: 'Let the customer choose a pickup time.',
      approvedBy: 'user',
      approved: [
        {
          title: 'The chosen pickup time is on the order',
          steps:
            '1. Open /shop/basket\n2. Choose "Pickup" and 15:30\n3. Order, then open the order',
          expected: 'The order reads "Pickup at 15:30".',
          covers: 'Pickup time on the order',
        },
      ],
      added: [
        {
          title: 'Delivery asks for no pickup time',
          steps: '1. Open /shop/basket\n2. Choose "Delivery"',
          expected: 'No pickup time is asked for.',
          covers: 'Changed form in src/basket.ts',
        },
      ],
      failure: 'The order reads "Pickup" without a time, also after a reload.',
    },
    {
      name: CASE_GATE_KEPT_PASS_SESSION,
      request: 'Say in the basket how much is missing to the minimum order.',
      approvedBy: 'user',
      approved: [
        {
          title: 'The basket says what is missing to the minimum order',
          steps: '1. Open /shop\n2. Add one item for 5 euros\n3. Open /shop/basket',
          expected: 'The basket reads "5 euros to the minimum order of 10 euros".',
          covers: 'Minimum order in the basket',
        },
      ],
      added: [
        {
          title: 'An empty basket names no minimum order',
          steps: '1. Open /shop/basket without items',
          expected: 'The basket reads "Your basket is empty" and nothing else.',
          covers: 'Changed empty basket in src/basket.ts',
        },
      ],
      reused: true,
    },
  ],
});

const receiptDesk = (id: string): GateProject => ({
  id,
  name: 'Receipt Desk',
  team: 'Desk',
  color: '#14b8a6',
  sessions: [FAILED],
  tested: [
    {
      name: CASE_GATE_AUTO_TESTED_SESSION,
      request: 'Show the total at the bottom of the receipt.',
      approvedBy: 'auto',
      approved: [
        {
          title: 'The receipt ends with the total',
          steps: '1. Open /desk/receipts\n2. Open the newest receipt',
          expected: 'The last line reads "Total" with the sum of the items.',
          covers: 'Total on the receipt',
        },
      ],
      added: [
        {
          title: 'An empty receipt has no total',
          steps: '1. Open /desk/receipts/new',
          expected: 'There is no line "Total" yet.',
          covers: 'Empty receipt in src/receipt.ts',
        },
      ],
    },
  ],
});

/** Returns false when an earlier boot added both projects. */
export async function seedFixtureCaseGate(opts: {
  request: HubRequest;
  cwd: string;
  projectId?: string;
}): Promise<boolean> {
  const { projectId = CASE_GATE_PROJECT_ID } = opts;
  const deskId = opts.projectId ? `${opts.projectId}-desk` : RECEIPT_DESK_PROJECT_ID;
  const shop = await seedGateProject(opts, cornerShop(projectId));
  const desk = await seedGateProject(opts, receiptDesk(deskId));
  return shop || desk;
}

/** Returns false when an earlier boot added the project. */
async function seedGateProject(
  { request, cwd }: { request: HubRequest; cwd: string },
  seed: GateProject,
): Promise<boolean> {
  const projectId = seed.id;
  const call = async (method: 'GET' | 'POST', url: string, json?: unknown) => {
    const res = await request(method, url, json === undefined ? undefined : { json });
    if (res.status >= 300) {
      throw new Error(`Preview fixture: ${method} ${url} answered ${res.status}`);
    }
    return res.body as Record<string, unknown>;
  };
  const projects = (await call('GET', '/api/projects')) as unknown as Array<{ id: string }>;
  if (projects.some((p) => p.id === projectId)) return false;

  await call('POST', '/api/projects', {
    id: projectId,
    name: seed.name,
    cwd,
    color: seed.color,
  });
  const agentId = `${projectId}-dev`;
  await call('POST', '/api/agents', {
    ...{ id: agentId, projectId, name: `${seed.team} Dev`, role: 'dev', engine: 'claude-code' },
  });
  await call('POST', '/api/agents', {
    ...{
      id: `${projectId}-qa`,
      projectId,
      name: `${seed.team} QA`,
      role: 'qa',
      engine: 'claude-code',
    },
  }).catch(() => {
    // Every new project gets a QA agent by itself.
  });
  // The seed may hold only the global API key, and an agent's key cannot set this.
  const { findProject, saveProjects } = await import('../project-model.js');
  const project = findProject(projectId);
  if (!project) throw new Error('Preview fixture: the project was not created');
  project.acceptanceCases = 'on';
  project.acceptanceCasesApproval = 'person';
  saveProjects();

  const board = (await call('GET', `/api/projects/${projectId}/board`)) as unknown as {
    columns: Array<{ id: string; name: string }>;
  };
  const column = (name: string) => board.columns.find((c) => c.name === name)!.id;
  const stmts = getStmts();
  const card = (title: string, description: string, columnName: string, session_id?: string) =>
    call('POST', `/api/projects/${projectId}/board/cards`, {
      ...{ title, description, column_id: column(columnName), session_id },
    });
  if (seed.freeCard) await card(seed.freeCard.title, seed.freeCard.description, 'To Do');

  for (const { name, request: text, failed } of seed.sessions) {
    const { id } = (await call('POST', `/api/agents/${agentId}/sessions`, { name })) as {
      id: string;
    };
    if (!failed) await card(name, text, 'In Progress', id);
    const messageId = randomUUID();
    stmts.addMessage.run(
      ...[messageId, id, 'user', text, null, null],
      ...[null, null, null, null, null],
    );
    stmts.enqueueMessage.run(messageId, id, agentId, text, null, 0, 0);

    const target = acceptanceCaseTargetForSession(id, projectId);
    const claim = beginAcceptanceCaseDraft({}, target, { sessionId: randomUUID() });
    if (!failed) {
      submitAcceptanceCaseDraft({}, claim, {
        cases: [
          {
            title: 'The start page shows the opening hours',
            steps: 'Open /shop.\nLook under the shop name.',
            expected: 'The opening hours of today are shown.',
            covers: 'Opening hours on the start page',
          },
        ],
      });
    } else {
      abandonAcceptanceCaseDraft({}, claim, 'The QA agent did not finish drafting in time.');
    }
    holdSessionForCases(id, messageId, {});
    if (failed) updateSessionCaseGate(id, { failures: 1 });
    await reviewSessionCaseHold(id);
  }

  for (const tested of seed.tested) {
    const { id } = (await call('POST', `/api/agents/${agentId}/sessions`, {
      name: tested.name,
    })) as { id: string };
    await card(tested.name, tested.request, 'In Progress', id);
    seedTestedSession(projectId, id, tested);
  }
  return true;
}

/** The approved list of the session, and one finished round. */
function seedTestedSession(projectId: string, sessionId: string, tested: TestedSession): void {
  const stmts = getStmts();
  const endedAt = Date.now() - 30 * MINUTE;
  const say = (role: string, text: string, at: number, metadata: string | null = null) =>
    stmts.addMessageWithCreatedAt.run(
      ...([randomUUID(), sessionId, role, text, null, null, null, metadata] as const),
      ...([null, null, null, sqlTime(at)] as const),
    );
  say('user', tested.request, endedAt - 50 * MINUTE);
  say('assistant', 'Done. I checked the change against each approved case.', endedAt - 25 * MINUTE);
  markSessionCaseGatePassed(sessionId);

  const ownerId = (stmts.getSession.get(sessionId) as SessionRow).owner_user_id ?? null;
  const approver: QaPlanApprover =
    tested.approvedBy === 'auto' ? { by: 'auto' } : { by: 'user', userId: ownerId };
  const target = acceptanceCaseTargetForSession(sessionId, projectId);
  const claim = beginAcceptanceCaseDraft({}, target, { sessionId: randomUUID() });
  submitAcceptanceCaseDraft({}, claim, { cases: tested.approved });
  approveAcceptanceCases({}, target, { approver });

  const run = insertFixtureRun({
    ...{ projectId, sessionId, ownerId, headSha: 'ca5e'.repeat(10) },
    ...{ branch: tested.name.toLowerCase().replaceAll(' ', '-') },
    ...{ startedAt: endedAt - 20 * MINUTE, endedAt },
  });
  const plan = insertFixturePlan(run, {
    ...{ title: tested.name, goal: '', approvedBy: approver },
    cases: [
      ...tested.approved.map((c) => ({ ...c, origin: 'approved' as const })),
      ...tested.added,
    ],
  });
  insertFixtureChecks(run, 1, endedAt - 3 * MINUTE);
  const environmentId = insertFixtureEnvironment(run, {
    ...{ attempt: 1, bootedAt: endedAt - 8 * MINUTE, endedAt },
  });
  const { failure } = tested;
  const failing = failure ? plan.cases[0]!.id : null;
  const test = (scope: QaRunScope): string => {
    const { run: qaRun } = startQaRun(plan.id, { scope, startedBy: ownerId });
    stmts.setQaRunFinalizeEnvironment.run(environmentId, run.headSha, qaRun.id);
    markQaRunRunning(qaRun.id);
    for (const id of qaRunCaseIds(qaRun)) {
      recordQaResult(
        qaRun.id,
        id,
        failure && id === failing
          ? { verdict: 'fail', actual: failure }
          : { verdict: 'pass', actual: 'As expected.' },
      );
    }
    completeQaRunIfCovered(qaRun.id);
    return qaRun.id;
  };
  const qaRunIds = failing ? [test('full'), test('failed_only')] : [test('full')];
  const fix = { fixRound: 1, maxFixRounds: 3 };
  const outcome = finishFixtureRound(run, {
    ...{ plan, environmentId, qaRunIds, round: 1, fixRounds: 0, endedAt },
    ...{ followUp: failing ? { kind: 'fix', ...fix } : { kind: 'none' }, inTimeline: true },
  });
  if (tested.reused) {
    const rebased = insertFixtureRun({
      ...{ projectId, sessionId, ownerId, headSha: '5eba'.repeat(10), automated: true },
      branch: tested.name.toLowerCase().replaceAll(' ', '-'),
      ...{ startedAt: endedAt + 10 * MINUTE, endedAt: endedAt + 15 * MINUTE },
    });
    keepFixtureRound(
      rebased,
      {
        ...outcome,
        reasonCode: 'kept_after_rebase',
        reason: `Kept from ${run.headSha.slice(0, 12)}: the branch's own changes are the same, and the base moved only on other files.`,
        headSha: rebased.headSha,
        recordedAt: endedAt + 15 * MINUTE,
      },
      { kind: 'none' },
      true,
    );
  }
  if (!failing) return;
  // The message the session gets, as `dispatchFixMessage` stores it.
  const report = loadFinalizeQaReport(
    currentDbHandle(),
    stmts.getFinalizeRun.get(run.id) as FinalizeRunRow,
  );
  const dispatchedAt = endedAt + 1_000;
  say(
    'system',
    composeQaFixBody({ report, ...fix, testData: null }),
    dispatchedAt,
    JSON.stringify({
      ...{ kind: 'finalize_fix_dispatch', runId: run.id, projectId, triggerSource: 'ui_button' },
      ...{ qaRunId: report.qaRunId, qaFixRound: fix.fixRound, dispatchedAt },
    }),
  );
}

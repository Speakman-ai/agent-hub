/**
 * The project "Corner Shop", where sessions stop for their acceptance cases
 * before they build. It has a session that waits for approval on a card, and one
 * whose drafting failed. It is apart from the main sample so that chats there
 * start at once.
 *
 * Turning the setting off in a project releases every session held in it, so the
 * project "Receipt Desk" has a session of its own that waits after a failed draft.
 *
 * In a session preview the stand-in CLI answers a request for cases, so a new
 * session shows the whole way; see `fake-agent-cli.sh` for the words that make
 * it find nothing to test or fail.
 */
import { randomUUID } from 'crypto';
import {
  abandonAcceptanceCaseDraft,
  acceptanceCaseTargetForSession,
  beginAcceptanceCaseDraft,
  submitAcceptanceCaseDraft,
} from '../card-acceptance-cases.js';
import { getStmts } from '../db.js';
import { reviewSessionCaseHold } from '../session-case-approval.js';
import { holdSessionForCases, updateSessionCaseGate } from '../session-case-holds.js';
import type { HubRequest } from './seed.js';

export const CASE_GATE_PROJECT_ID = 'corner-shop';
export const RECEIPT_DESK_PROJECT_ID = 'receipt-desk';
export const CASE_GATE_WAITING_SESSION = 'Show the opening hours';
export const CASE_GATE_FAILED_SESSION = 'Print a receipt';
export const CASE_GATE_FREE_CARD = 'Add a contact page';

interface HeldSession {
  name: string;
  request: string;
  failed?: boolean;
}

interface GateProject {
  id: string;
  name: string;
  /** Before "Dev" and "QA" in the names of its agents. */
  team: string;
  color: string;
  freeCard?: { title: string; description: string };
  sessions: HeldSession[];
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
});

const receiptDesk = (id: string): GateProject => ({
  id,
  name: 'Receipt Desk',
  team: 'Desk',
  color: '#14b8a6',
  sessions: [FAILED],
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
  return true;
}

/**
 * What the end of a chat turn does to an unattended setup and to the planning of a launch: a turn that waits for a
 * person ends the run, a turn with a setup record ends it before Finalize can
 * start, and neither starts another turn. The CLI is a shell script that replays
 * canned stream lines, never a real engine.
 */
import './test/setup.js';
import { randomUUID } from 'crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ActiveChatProcess } from './active-chat-process.js';
import createChatHandler, { type ChatHandlerDeps } from './chat.js';
import { getDb, getStmts, initDb } from './db.js';
import {
  createLaunchRun,
  deleteLaunchRun,
  getLaunchStep,
  patchLaunchStep,
} from './launch-run-store.js';
import type { PlanStepData } from './launch-run-plan.js';
import { initOrgsDb } from './orgs.js';
import { resolveSessionCliSpawnEnv } from './per-user-cli-spawn.js';
import { getOrCreateBoard } from './routes/board.js';
import { autonomy } from './test/autonomy.js';
import type { Agent, EnrichedAgent, Project } from './types.js';
import {
  __resetUnattendedSetups,
  initUnattendedSetups,
  type UnattendedSetupDeps,
} from './unattended-setup.js';
import type { SetupRecordRow } from './unattended-setup-schema.js';

vi.mock('./per-user-cli-spawn.js', () => ({
  EngineAuthRequiredError: class EngineAuthRequiredError extends Error {},
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));

const prefix = `chat-us-${randomUUID().slice(0, 8)}`;
const agentId = `${prefix}-agent`;
const projectId = `${prefix}-project`;
const agent = { id: agentId, name: 'Dev', engine: 'claude-code' } as Agent;
let root: string;
let project: Project;

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'chat-us-'));
  project = {
    id: projectId,
    name: 'P',
    cwd: root,
    ahw: root,
    mode: 'dev',
    agents: [agent],
  } as never;
  initUnattendedSetups({
    findProject: () => project,
    saveProjects: vi.fn(),
    broadcast: vi.fn(),
  } as unknown as UnattendedSetupDeps);
});
afterAll(() => {
  __resetUnattendedSetups();
  rmSync(root, { recursive: true, force: true });
});

const row = (sessionId: string) =>
  getDb().prepare('SELECT * FROM setup_records WHERE session_id = ?').get(sessionId) as
    | SetupRecordRow
    | undefined;

/** The session plans the epic of a launch, and its epic is ready to be started. */
function startPlanning(sessionId: string): void {
  const s = getStmts();
  deleteLaunchRun(projectId);
  createLaunchRun({ ...project, autonomy: autonomy() }, { description: 'D', createdBy: null });
  patchLaunchStep(projectId, 'plan', { session_id: sessionId });
  s.updateSessionMode.run('scoping', sessionId);
  const { board, columns } = getOrCreateBoard(s, projectId);
  const [epicId, phaseId] = [randomUUID(), randomUUID()];
  s.createKanbanEpic.run(epicId, board.id, 'E', 'D', '#000000', 0, null);
  s.createKanbanPhase.run(phaseId, epicId, board.id, 'P', null, 0);
  getDb()
    .prepare(
      `INSERT INTO kanban_cards (id, column_id, board_id, title, epic_id, phase_id)
       VALUES (?, ?, ?, 'T', ?, ?)`,
    )
    .run(randomUUID(), columns[0]!.id, board.id, epicId, phaseId);
  s.updateSessionLinkedEpic.run(epicId, sessionId);
}
const planEnd = () => JSON.parse(getLaunchStep(projectId, 'plan').data) as PlanStepData;

/** One turn whose agent says `text`. Returns what is left behind. */
async function turn(
  text: string,
  opts: {
    unattended: boolean;
    watched?: boolean;
    finalizing?: boolean;
    besideSetup?: boolean;
    launch?: boolean;
    /** Runs while the turn prepares. */
    during?: () => void;
    project?: Project;
  },
) {
  const sessionId = `${prefix}-${randomUUID().slice(0, 8)}`;
  getStmts().createSession.run(sessionId, agentId, '[QA Setup] P', 'claude-code', 'auto', 1, 0, 1);
  if (opts.unattended || opts.besideSetup) {
    getDb()
      .prepare(
        `INSERT OR REPLACE INTO setup_records
           (project_id, kind, session_id, agent_id, status, started_at, accepted_at)
         VALUES (?, 'qa', ?, ?, ?, ?, ?)`,
      )
      .run(
        projectId,
        opts.unattended ? sessionId : `${sessionId}-setup`,
        agentId,
        opts.finalizing ? 'finalizing' : 'running',
        Date.now(),
        opts.finalizing ? Date.now() : null,
      );
  }
  if (opts.launch) startPlanning(sessionId);
  const spawns = path.join(root, `${sessionId}.spawns`);
  const lines = path.join(root, `${sessionId}.jsonl`);
  const bin = path.join(root, `${sessionId}.sh`);
  writeFileSync(spawns, '');
  writeFileSync(
    lines,
    `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } })}\n`,
  );
  writeFileSync(
    bin,
    `#!/bin/sh\necho x >> "${spawns}"\n[ "$(wc -l < "${spawns}")" -gt 1 ] || cat "${lines}"\ncat >/dev/null 2>&1\nexit 0\n`,
  );
  chmodSync(bin, 0o755);

  const activeProcesses = new Map<string, ActiveChatProcess>();
  let atFinalizeStart: string | undefined;
  const autoCommitAndPR = vi.fn(async () => {
    atFinalizeStart ??= row(sessionId)?.status;
  });
  const { handleChat } = createChatHandler({
    broadcast: () => {},
    createCursorChat: undefined,
    findAgent: (id: string) =>
      id === agentId ? { project: opts.project ?? project, agent } : null,
    getEnrichedAgent: () =>
      ({ ...agent, projectId, cwd: root, ahw: root, workspace: root }) as EnrichedAgent,
    activeProcesses,
    autonomousProjects: new Set(),
    getClaudeBin: () => bin,
    getCursorBin: () => bin,
    getGeminiBin: () => bin,
    getCodexBin: () => bin,
    getGrokBin: () => bin,
    uploadsDir: root,
    resolveSlashSkill: vi.fn(),
    ensureWorktree: vi.fn(async () => {
      opts.during?.();
      return root;
    }),
    drainQueue: vi.fn(),
    autoCommitAndPR,
    tryAutonomousDispatch: vi.fn(),
    listWatchedBackgroundShells: () =>
      opts.watched
        ? [{ id: 's', label: 'tests', command: 'npm test', status: 'running', exit_code: null }]
        : [],
  } as unknown as ChatHandlerDeps);
  await handleChat(null, {
    type: 'chat',
    agentId,
    sessionId,
    content: 'Go.',
    // What Finalize sends for a fix turn.
    ...(opts.finalizing ? { _skipUserMessagePersist: true, _finalizeInternal: true } : {}),
  });
  await vi.waitFor(() => expect(autoCommitAndPR).toHaveBeenCalled(), { timeout: 10_000 });
  // A further turn would be dispatched after the process map empties.
  await new Promise((resolve) => setTimeout(resolve, 250));
  await vi.waitFor(() => expect(activeProcesses.size).toBe(0), { timeout: 10_000 });
  const messages = getStmts().getMessages.all(sessionId) as Array<{
    role: string;
    content: string;
  }>;
  return {
    record: row(sessionId),
    atFinalizeStart,
    spawns: readFileSync(spawns, 'utf8').trim().split('\n').length,
    reply: messages.find((m) => m.role === 'assistant')?.content ?? '',
  };
}

const fence = (tag: string, value: object) => `\`\`\`${tag}\n${JSON.stringify(value)}\n\`\`\``;
const react = (action: object) =>
  `<agenthub:react>${JSON.stringify({ actions: [action] })}</agenthub:react>`;
const ASK = fence('agenthub:ask', {
  question: 'Turn QA on?',
  header: 'QA',
  options: [
    { label: 'Yes', description: 'On' },
    { label: 'No', description: 'Off' },
  ],
});
const RECORD = `<agenthub:setup-record>${JSON.stringify({
  kind: 'qa',
  outcome: 'stopped',
  reason: 'not_applicable',
  detail: 'It is a library.',
})}</agenthub:setup-record>`;

const WAITS_FOR_A_PERSON: Array<[string, string, string]> = [
  ['an ask picker', `Before I go on:\n${ASK}`, 'Turn QA on?'],
  [
    'a credential card',
    fence('agenthub:credential-request', {
      requestId: 'x',
      service: 'X',
      purpose: 'Sign in',
      fields: [{ key: 'password', label: 'Password', type: 'password' }],
    }),
    'A credential card.',
  ],
  [
    'an approval request',
    react({ tool: 'approval', op: 'request', action: 'delete', target: 'https://x.example.com' }),
    'approval request (https://x.example.com)',
  ],
  [
    'a sign-in request',
    react({ tool: 'browser', op: 'request_login', domain: 'x.example.com', reason: 'Sign in' }),
    'browser request_login (Sign in)',
  ],
  [
    'a poller card',
    fence('agenthub:poller', { pollerId: 'p', task: 't', intervalMinutes: 5 }),
    'A poller card.',
  ],
];

describe('the end of a turn of an unattended setup', () => {
  it.each(WAITS_FOR_A_PERSON)(
    'with %s ends the run and starts no other turn',
    async (_name, text, detail) => {
      const { record, spawns } = await turn(text, { unattended: true });
      expect(record).toMatchObject({ status: 'stopped', reason: 'asked_a_question', detail });
      expect(spawns).toBe(1);
    },
  );

  it.each(WAITS_FOR_A_PERSON)(
    'does the same in a fix turn of Finalize with %s',
    async (_name, text, detail) => {
      const { record, spawns, atFinalizeStart } = await turn(text, {
        unattended: true,
        finalizing: true,
      });
      expect(record).toMatchObject({ status: 'stopped', reason: 'asked_a_question', detail });
      expect(atFinalizeStart).toBe('stopped');
      expect(spawns).toBe(1);
    },
  );

  it('leaves a fix turn that asks nothing to Finalize', async () => {
    const { record } = await turn('Fixed the test.', { unattended: true, finalizing: true });
    expect(record).toMatchObject({ status: 'finalizing', reason: null });
  });

  it("lets a person's own session ask during its Finalize, beside an open setup", async () => {
    const { record, reply } = await turn(`Tell me:\n${ASK}`, {
      unattended: false,
      finalizing: true,
      besideSetup: true,
    });
    expect(record).toBeUndefined();
    expect(reply).toContain('Tell me:');
    expect(
      getDb().prepare('SELECT status FROM setup_records WHERE project_id = ?').get(projectId),
    ).toEqual({ status: 'finalizing' });
  });

  it('with a record ends the run before Finalize can start, and shows no block', async () => {
    const text = `No pages here.\n\n${react({ tool: 'features', op: 'list' })}\n${RECORD}`;
    const { record, atFinalizeStart, spawns, reply } = await turn(text, { unattended: true });
    expect(record).toMatchObject({ status: 'stopped', reason: 'not_applicable' });
    expect(atFinalizeStart).toBe('stopped');
    expect(spawns).toBe(1);
    expect(reply).toBe('No pages here.');
  });

  it('without a record ends it too, unless a background command will resume it', async () => {
    expect((await turn('All done!', { unattended: true })).record).toMatchObject({
      reason: 'no_record',
      detail: 'The last message ended: All done!',
    });
    const waiting = await turn('Tests are running.', { unattended: true, watched: true });
    expect(waiting.record).toMatchObject({ status: 'running' });
  });

  it('does nothing in a guided setup', async () => {
    const { record, reply } = await turn(`Tell me:\n${ASK}`, { unattended: false });
    expect(record).toBeUndefined();
    expect(reply).toContain('Tell me:');
  });
});

describe('a turn during which another organization becomes active', () => {
  const selfRunning = () => ({ ...project, autonomy: autonomy({ ownerUserId: null }) });
  /** `during` makes another organization active, until `run` is over. */
  async function switched(run: (during: () => void) => Promise<void>): Promise<void> {
    initOrgsDb();
    const home = path.dirname(getDb().name);
    try {
      await run(() => initDb(mkdtempSync(path.join(root, 'org-'))));
    } finally {
      initDb(home);
    }
  }

  it('still ends its setup, with the limited key, and is booked where it began', async () => {
    let id = '';
    vi.mocked(resolveSessionCliSpawnEnv).mockClear();
    await switched(async (during) => {
      const { record } = await turn(`Before I go on:\n${ASK}`, {
        ...{ unattended: true, project: selfRunning() },
        during: () => {
          id = (
            getDb()
              .prepare(`SELECT session_id AS id FROM setup_records WHERE project_id = ?`)
              .get(projectId) as { id: string }
          ).id;
          during();
        },
      });
      // Nothing of it in the organization that is active now.
      expect(record).toBeUndefined();
      expect(getDb().prepare('SELECT 1 FROM model_spend_turns').all()).toEqual([]);
    });
    expect(row(id)).toMatchObject({ status: 'stopped', reason: 'asked_a_question' });
    expect(
      getDb().prepare('SELECT 1 FROM model_spend_turns WHERE session_id = ?').all(id),
    ).toHaveLength(1);
    expect(resolveSessionCliSpawnEnv).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: id, userScopedApiKey: true }),
    );
  });

  it('still ends the planning of its launch', async () => {
    await switched(async (during) => {
      await turn(`Before I go on:\n${ASK}`, {
        ...{ unattended: false, launch: true, project: selfRunning(), during },
      });
    });
    expect(planEnd().ended!.asked).toContain('Turn QA on?');
  });
});

describe('the turn that plans the epic of a launch', () => {
  it('ends the planning, and gets no picker that asks a person to start the epic', async () => {
    const { reply, spawns } = await turn('The plan is complete.', {
      ...{ unattended: false, launch: true },
    });
    expect(reply).toBe('The plan is complete.');
    expect(spawns).toBe(1);
    expect(planEnd().ended).toMatchObject({ asked: null, error: null });
  });

  it('is one that asked, when it waits for a person', async () => {
    const { spawns } = await turn(`Before I go on:\n${ASK}`, { unattended: false, launch: true });
    expect(spawns).toBe(1);
    expect(planEnd().ended!.asked).toContain('Turn QA on?');
  });
});

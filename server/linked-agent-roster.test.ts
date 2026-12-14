import './test/setup.js';
import { randomUUID } from 'node:crypto';
import { getDb, getStmts } from './db.js';
import { pickReviewerAgentId } from './finalize/in-session-reviewer.js';
import {
  agentHasSessionReferences,
  planLinkedRoster,
  repointLocalSessions,
  resetLinkedRosterForTest,
  syncLinkedRoster,
  unlinkedRoster,
  type LinkedRosterDeps,
} from './linked-agent-roster.js';
import { findAgent, getProjects } from './project-model.js';
import { createRunnerSessionRow, ensureLinkTransferSchema } from './project-link-transfer.js';
import { localLinkBusySessions } from './remote-project-link.js';
import { listSessionFolders } from './session-folders-store.js';
import type { Agent, Project } from './types.js';

const hub = [
  { id: 'acme-hub-dev', name: 'Acme Dev', role: 'dev', engine: 'cursor-agent' },
  { id: 'acme-qa', name: 'acme QA', role: 'qa', engine: 'claude-code' },
  {
    id: 'acme-reviewer',
    name: 'Reviewer',
    role: 'reviewer',
    engine: 'claude-code',
    projectId: 'acme',
    cwd: '/srv/hub/acme',
    lastActivity: '2026-12-14',
    heartbeat: { enabled: true },
  },
  { id: '__hub_assistant__', name: 'Server Agent', role: 'hub-assistant', engine: 'claude-code' },
];

function localAgents(): Agent[] {
  return [
    { id: 'acme-dev', name: 'acme Dev', role: 'dev', engine: 'claude-code' },
    { id: 'acme-qa', name: 'acme QA', role: 'qa', engine: 'claude-code' },
    { id: 'my-helper', name: 'Helper', role: 'sub', engine: 'claude-code', model: 'opus' },
  ];
}

describe('planLinkedRoster', () => {
  const byId = (agents: Agent[], id: string) => agents.find((a) => a.id === id);

  it('copies the Hub agents, Reviewer included, without list or Hub-only fields', () => {
    const plan = planLinkedRoster(localAgents(), hub);
    expect(byId(plan.agents, 'acme-reviewer')).toEqual({
      id: 'acme-reviewer',
      name: 'Reviewer',
      role: 'reviewer',
      engine: 'claude-code',
      hubMirror: true,
    });
    expect(plan.agents.some((a) => a.id === '__hub_assistant__')).toBe(false);
    expect(pickReviewerAgentId({ agents: plan.agents } as Project)).toBe('acme-reviewer');
  });

  it('replaces a same-id agent, folds a seeded-role one, and drops the rest, inactive', () => {
    const plan = planLinkedRoster(localAgents(), hub);
    expect(plan.agents.filter((a) => a.id === 'acme-qa')).toEqual([
      expect.objectContaining({ hubMirror: true }),
    ]);
    // Out of use: still in the roster, inactive, so their sessions resolve.
    expect(byId(plan.agents, 'acme-dev')).toMatchObject({
      foldedInto: 'acme-hub-dev',
      active: false,
      activeBeforeLink: true,
    });
    expect(byId(plan.agents, 'my-helper')).toMatchObject({
      droppedOnLink: true,
      active: false,
      model: 'opus',
    });
    expect(plan.repoint).toEqual([{ from: 'acme-dev', to: 'acme-hub-dev' }]);
    // Every active agent is a Hub agent.
    expect(plan.agents.filter((a) => a.active !== false).every((a) => a.hubMirror)).toBe(true);
  });

  it('does not fold when the role is ambiguous', () => {
    const twoDevs = [...hub, { id: 'other-dev', name: 'Other', role: 'dev', engine: 'x' }];
    const plan = planLinkedRoster(localAgents(), twoDevs);
    expect(plan.repoint).toEqual([]);
    expect(byId(plan.agents, 'acme-dev')).toMatchObject({ droppedOnLink: true, active: false });
  });

  it('does not fold a second local agent into a Hub agent a same-id one already took', () => {
    const local: Agent[] = [
      { id: 'dev-a', name: 'A', role: 'dev', engine: 'claude-code' },
      { id: 'dev-b', name: 'B', role: 'dev', engine: 'claude-code' },
    ];
    const plan = planLinkedRoster(local, [{ id: 'dev-a', name: 'A', role: 'dev' }]);
    expect(plan.repoint).toEqual([]);
    expect(byId(plan.agents, 'dev-b')).toMatchObject({ droppedOnLink: true, active: false });
  });

  it('never folds agents of a generic role', () => {
    const plan = planLinkedRoster(
      [{ id: 'local-sub', name: 'L', role: 'sub', engine: 'claude-code' }],
      [{ id: 'hub-sub', name: 'H', role: 'sub' }],
    );
    expect(plan.repoint).toEqual([]);
    expect(byId(plan.agents, 'local-sub')).toMatchObject({ droppedOnLink: true });
  });

  it('is stable once synced', () => {
    const first = planLinkedRoster(localAgents(), hub);
    expect(planLinkedRoster(first.agents, hub).changed).toBe(false);
  });

  it('keeps a removed Hub agent inactive while sessions name it, and out of new reviews', () => {
    const first = planLinkedRoster([], hub);
    const without = hub.filter((a) => a.id !== 'acme-reviewer');
    const sessions = (id: string) => id === 'acme-reviewer';
    const kept = planLinkedRoster(first.agents, without, { hasSessions: sessions });
    expect(byId(kept.agents, 'acme-reviewer')).toMatchObject({
      hubRemoved: true,
      active: false,
    });
    expect(byId(kept.agents, 'acme-reviewer')?.hubMirror).toBeUndefined();
    expect(pickReviewerAgentId({ agents: kept.agents } as Project)).toBeNull();
    // Without sessions it goes.
    expect(byId(planLinkedRoster(first.agents, without).agents, 'acme-reviewer')).toBeUndefined();
    // Back on the Hub: the Hub's copy again.
    const back = planLinkedRoster(kept.agents, hub, { hasSessions: sessions });
    expect(byId(back.agents, 'acme-reviewer')).toMatchObject({ hubMirror: true });
    expect(pickReviewerAgentId({ agents: back.agents } as Project)).toBe('acme-reviewer');
  });

  it('never offers a folded reviewer for new reviews', () => {
    const plan = planLinkedRoster(
      [{ id: 'old-reviewer', name: 'R', role: 'reviewer', engine: 'claude-code' }],
      [{ id: 'hub-reviewer', name: 'Hub R', role: 'reviewer', engine: 'claude-code' }],
    );
    expect(byId(plan.agents, 'old-reviewer')).toMatchObject({ foldedInto: 'hub-reviewer' });
    expect(pickReviewerAgentId({ agents: plan.agents } as Project)).toBe('hub-reviewer');
  });

  it('leaves out a Hub agent whose id another local project uses', () => {
    const plan = planLinkedRoster([], hub, { takenElsewhere: (id) => id === 'acme-qa' });
    expect(plan.agents.map((a) => a.id)).toEqual(['acme-hub-dev', 'acme-reviewer']);
  });

  it('restores dropped agents as they were on unlink; folded and removed stay inactive', () => {
    const local = [...localAgents(), { id: 'idle', name: 'Idle', engine: 'x', active: false }];
    const plan = planLinkedRoster(local, hub);
    const unlinked = unlinkedRoster(plan.agents);
    const marks = ['hubMirror', 'droppedOnLink', 'foldedInto', 'hubRemoved', 'activeBeforeLink'];
    expect(unlinked.some((a) => marks.some((m) => m in a))).toBe(false);
    expect(byId(unlinked, 'my-helper')).toEqual(localAgents()[2]);
    expect(byId(unlinked, 'idle')).toMatchObject({ active: false });
    expect(byId(unlinked, 'acme-dev')).toMatchObject({ active: false });
    expect(byId(unlinked, 'acme-hub-dev')).toMatchObject({ role: 'dev' });
  });
});

describe('syncLinkedRoster', () => {
  beforeEach(() => resetLinkedRosterForTest());

  function deps(over: Partial<LinkedRosterDeps> = {}): LinkedRosterDeps {
    return {
      takenElsewhere: () => false,
      hasSessions: () => false,
      linkIsCurrent: () => true,
      saveProjects: vi.fn(),
      repoint: vi.fn(),
      ...over,
    };
  }

  it('applies a snapshot and moves the folded agent sessions', () => {
    const project = { id: 'acme', agents: localAgents() } as unknown as Project;
    const d = deps();
    expect(syncLinkedRoster(project, 'k', hub, 1, d)).not.toBeNull();
    expect(project.agents.filter((a) => a.active !== false).map((a) => a.id)).toEqual([
      'acme-hub-dev',
      'acme-qa',
      'acme-reviewer',
    ]);
    expect(d.saveProjects).toHaveBeenCalledTimes(1);
    expect(d.repoint).toHaveBeenCalledWith('acme-dev', 'acme-hub-dev');
  });

  it('changes nothing when the project was unlinked while the list was in flight', () => {
    const project = { id: 'acme', agents: localAgents() } as unknown as Project;
    const before = structuredClone(project);
    const d = deps({ linkIsCurrent: () => false });
    expect(syncLinkedRoster(project, 'k', hub, 1, d)).toBeNull();
    expect(project).toEqual(before);
    expect(d.saveProjects).not.toHaveBeenCalled();
    expect(d.repoint).not.toHaveBeenCalled();
  });

  it('does not apply a snapshot older than one already applied', () => {
    const project = { id: 'acme', agents: [] } as unknown as Project;
    const d = deps();
    syncLinkedRoster(project, 'k', hub, 200, d);
    const late = hub.filter((a) => a.id !== 'acme-qa');
    expect(syncLinkedRoster(project, 'k', late, 100, d)).toBeNull();
    expect(project.agents.some((a) => a.id === 'acme-qa')).toBe(true);
  });
});

describe('agents out of use stay in the roster', () => {
  it('resolve through findAgent and count in the unlink busy check', () => {
    const db = getDb();
    ensureLinkTransferSchema(db);
    const dropped = `dropped-${randomUUID().slice(0, 6)}`;
    const project = {
      id: `busy-${randomUUID().slice(0, 8)}`,
      name: 'Busy',
      cwd: '/tmp',
      agents: [
        { id: dropped, name: 'Dropped', engine: 'claude-code', active: false, droppedOnLink: true },
      ],
    } as unknown as Project;
    const sessionId = randomUUID();
    getStmts().createSession.run(sessionId, dropped, 'S', 'claude-code', 'auto', 0, 0, 1);
    db.prepare(
      `INSERT INTO active_tasks (session_id, message_id, agent_id, prompt, engine, status)
       VALUES (?, 'm', ?, 'p', 'claude-code', 'running')`,
    ).run(sessionId, dropped);
    getProjects().push(project);
    try {
      expect(findAgent(dropped)).toMatchObject({ project: { id: project.id } });
      expect(localLinkBusySessions(project, db)).toEqual([sessionId]);
    } finally {
      getProjects().splice(getProjects().indexOf(project), 1);
      db.prepare('DELETE FROM active_tasks WHERE session_id = ?').run(sessionId);
    }
  });
});

describe('repointLocalSessions', () => {
  it('moves local sessions and leaves runner rows alone', () => {
    const db = getDb();
    ensureLinkTransferSchema(db);
    const from = `old-${randomUUID().slice(0, 8)}`;
    const to = `new-${randomUUID().slice(0, 8)}`;
    const mine = randomUUID();
    const runner = randomUUID();
    getStmts().createSession.run(mine, from, 'S', 'claude-code', 'auto', 0, 0, 1);
    createRunnerSessionRow(
      'p',
      runner,
      () => getStmts().createSession.run(runner, from, 'S', 'claude-code', 'auto', 0, 0, 1),
      db,
    );
    expect(repointLocalSessions(db, from, to)).toBe(1);
    const agentOf = (id: string) =>
      (db.prepare('SELECT agent_id FROM sessions WHERE id = ?').get(id) as { agent_id: string })
        .agent_id;
    expect(agentOf(mine)).toBe(to);
    expect(agentOf(runner)).toBe(from);
  });
});

describe('advisor-only agents removed on the Hub', () => {
  it('keeps an agent a session names only as an advisor', () => {
    const db = getDb();
    const owner = `owner-${randomUUID().slice(0, 6)}`;
    const advisor = `advisor-${randomUUID().slice(0, 6)}`;
    const sessionId = randomUUID();
    getStmts().createSession.run(sessionId, owner, 'S', 'claude-code', 'auto', 0, 0, 1);
    db.prepare('INSERT INTO session_agents (session_id, agent_id, position) VALUES (?, ?, 1)').run(
      sessionId,
      advisor,
    );
    expect(agentHasSessionReferences(db, advisor)).toBe(true);
    expect(agentHasSessionReferences(db, `none-${randomUUID().slice(0, 6)}`)).toBe(false);

    const hubAgents = [
      { id: owner, name: 'Owner', role: 'dev' },
      { id: advisor, name: 'Advisor', role: 'sub' },
    ];
    const first = planLinkedRoster([], hubAgents);
    const removed = planLinkedRoster(first.agents, [hubAgents[0]], {
      hasSessions: (id) => agentHasSessionReferences(db, id),
    });
    expect(removed.agents).toEqual([
      expect.objectContaining({ id: owner, hubMirror: true }),
      expect.objectContaining({ id: advisor, hubRemoved: true, active: false }),
    ]);
  });
});

describe('folding moves advisor references', () => {
  it('renames every participant instance, keeping ids and overrides, and skips runner rows', () => {
    const db = getDb();
    ensureLinkTransferSchema(db);
    const from = `old-${randomUUID().slice(0, 6)}`;
    const to = `hub-${randomUUID().slice(0, 6)}`;
    const other = `other-${randomUUID().slice(0, 6)}`;
    const advised = randomUUID();
    const runner = randomUUID();
    const converging = randomUUID();
    for (const id of [advised, converging]) {
      getStmts().createSession.run(id, other, 'S', 'claude-code', 'auto', 0, 0, 1);
    }
    createRunnerSessionRow(
      'p',
      runner,
      () => getStmts().createSession.run(runner, other, 'S', 'claude-code', 'auto', 0, 0, 1),
      db,
    );
    const addAdvisor = (sessionId: string, agentId: string, rowId: string, engine: string) =>
      db
        .prepare(
          `INSERT INTO session_agents (id, session_id, agent_id, model, engine, position)
           VALUES (?, ?, ?, 'opus', ?, 1)`,
        )
        .run(rowId, sessionId, agentId, engine);
    addAdvisor(advised, from, 'p-advised', 'codex-cli');
    addAdvisor(runner, from, 'p-runner', 'codex-cli');
    // Two distinct participants that converge on the same agent.
    addAdvisor(converging, from, 'p-cross-check', 'codex-cli');
    addAdvisor(converging, to, 'p-hub', 'claude-code');
    db.prepare(
      `INSERT INTO message_queue (id, session_id, agent_id, content, position) VALUES (?, ?, ?, 'next', 0)`,
    ).run(`q-${randomUUID().slice(0, 6)}`, advised, from);

    // Advisor only: the folded agent owns none of these sessions.
    expect(repointLocalSessions(db, from, to)).toBe(0);
    const rows = (sessionId: string) =>
      db
        .prepare(
          'SELECT id, agent_id, model, engine FROM session_agents WHERE session_id = ? ORDER BY id',
        )
        .all(sessionId);
    expect(rows(advised)).toEqual([
      { id: 'p-advised', agent_id: to, model: 'opus', engine: 'codex-cli' },
    ]);
    expect(rows(runner)).toEqual([
      { id: 'p-runner', agent_id: from, model: 'opus', engine: 'codex-cli' },
    ]);
    expect(rows(converging)).toEqual([
      { id: 'p-cross-check', agent_id: to, model: 'opus', engine: 'codex-cli' },
      { id: 'p-hub', agent_id: to, model: 'opus', engine: 'claude-code' },
    ]);
    // A queued turn runs on the Hub agent too.
    expect(
      db.prepare('SELECT agent_id FROM message_queue WHERE session_id = ?').get(advised),
    ).toEqual({ agent_id: to });
  });
});

describe('folding moves session folders', () => {
  it('moves whole folders, and splits one that keeps an archived session', () => {
    const db = getDb();
    ensureLinkTransferSchema(db);
    const from = `old-${randomUUID().slice(0, 6)}`;
    const to = `hub-${randomUUID().slice(0, 6)}`;
    const user = 'user-1';
    const moved = randomUUID();
    const alsoMoved = randomUUID();
    const archived = randomUUID();
    for (const id of [moved, alsoMoved, archived]) {
      getStmts().createSession.run(id, from, 'S', 'claude-code', 'auto', 0, 0, 1);
    }
    db.prepare(
      'INSERT INTO project_link_archived_sessions (session_id, project_id) VALUES (?, ?)',
    ).run(archived, 'p');
    const folder = (id: string, name: string) =>
      db
        .prepare(
          'INSERT INTO session_folders (id, user_id, agent_id, name, position) VALUES (?, ?, ?, ?, 0)',
        )
        .run(id, user, from, name);
    const assign = (sessionId: string, folderId: string) =>
      db
        .prepare(
          'INSERT INTO session_folder_assignments (user_id, session_id, folder_id) VALUES (?, ?, ?)',
        )
        .run(user, sessionId, folderId);
    const whole = `f-whole-${randomUUID().slice(0, 6)}`;
    const split = `f-split-${randomUUID().slice(0, 6)}`;
    const empty = `f-empty-${randomUUID().slice(0, 6)}`;
    folder(whole, 'Whole');
    folder(split, 'Split');
    folder(empty, 'Empty');
    assign(moved, whole);
    assign(alsoMoved, split);
    assign(archived, split);

    expect(repointLocalSessions(db, from, to)).toBe(2);

    const toListing = listSessionFolders(user, to, db);
    const fromListing = listSessionFolders(user, from, db);
    expect(toListing.folders.map((f) => f.name).sort()).toEqual(['Empty', 'Split', 'Whole']);
    expect(fromListing.folders.map((f) => f.name)).toEqual(['Split']);
    // Every moved session stays filed, under the Hub agent.
    expect(toListing.assignments[moved]).toBe(whole);
    const splitCopy = toListing.folders.find((f) => f.name === 'Split')!.id;
    expect(splitCopy).not.toBe(split);
    expect(toListing.assignments[alsoMoved]).toBe(splitCopy);
    // The archived session keeps its folder with the folded agent.
    expect(fromListing.assignments[archived]).toBe(split);
    expect(toListing.folders.some((f) => f.id === empty)).toBe(true);
  });
});

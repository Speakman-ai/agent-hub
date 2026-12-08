import express, { type Express } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeKanbanTitle } from '../kanban-title.js';
import { v4 as uuidv4 } from 'uuid';
import type Database from 'better-sqlite3';
import type { Project } from '../types.js';
import type { Role } from '../roles.js';
import { EventEmitter } from 'node:events';
import createProjectTransferRoutes, {
  defaultFindUserMachine,
  waitForDrainOrClose,
  type ProjectTransferRouteDeps,
} from './project-transfer.js';
import { desktopRunnerTarget, desktopTurnDecision } from '../desktop-runner/session-runner.js';
import {
  ProjectBundleImporter,
  TransferError,
  exportProjectBundle,
  insertValues,
  ndjsonLines,
  type TransferHeader,
  type TransferRowLine,
} from '../project-transfer.js';

let db: Database.Database;
const projects: Project[] = [];
const KNOWN_USERS = new Set(['alice', 'admin-1']);

beforeAll(async () => {
  db = (await import('../db.js')).getDb();
});

/** Agent ids are `<project id>-<role>` so no two projects share an agent. */
function makeProject(agents: Array<{ name: string; role: string }>): Project {
  const id = `pt-${uuidv4().slice(0, 8)}`;
  const project = {
    id,
    name: 'PT',
    agents: agents.map((a) => ({ ...a, id: `${id}-${a.role}` })),
  } as unknown as Project;
  projects.push(project);
  return project;
}

function app(
  role: Role = 'Admin',
  userId: string | null = 'admin-1',
  maxLineBytes?: number,
  findUserMachine?: ProjectTransferRouteDeps['findUserMachine'],
): Express {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    Object.assign(req, { authRole: role, authUserId: userId });
    next();
  });
  a.use(
    createProjectTransferRoutes({
      findProject: (id) => projects.find((p) => p.id === id) ?? null,
      broadcast: () => {},
      db: () => db,
      userExists: (id) => KNOWN_USERS.has(id),
      maxLineBytes,
      findUserMachine,
    }),
  );
  return a;
}

function board(projectId: string): { boardId: string; columns: Record<string, string> } {
  const boardId = uuidv4();
  db.prepare(
    "INSERT INTO kanban_boards (id, project_id, name, card_prefix) VALUES (?, ?, 'Board', 'PT')",
  ).run(boardId, projectId);
  const columns: Record<string, string> = {};
  ['To Do', 'In Progress', 'Done'].forEach((name, i) => {
    columns[name] = uuidv4();
    db.prepare(
      'INSERT INTO kanban_columns (id, board_id, name, position, color) VALUES (?, ?, ?, ?, ?)',
    ).run(columns[name], boardId, name, i, '#111111');
  });
  return { boardId, columns };
}

/** A project with one of everything the bundle carries, cross-linked. */
function seedSource(): Project {
  const project = makeProject([
    { name: 'Dev', role: 'dev' },
    { name: 'QA', role: 'qa' },
  ]);
  const { boardId, columns } = board(project.id);
  const qaColumn = uuidv4();
  db.prepare(
    "INSERT INTO kanban_columns (id, board_id, name, position, color) VALUES (?, ?, 'QA check', 3, '#222222')",
  ).run(qaColumn, boardId);
  // Columns reordered after creation, so position order differs from insertion
  // order, each with its own creation time.
  db.prepare(
    `UPDATE kanban_columns
        SET position = CASE name WHEN 'QA check' THEN 0 WHEN 'Done' THEN 1
                                 WHEN 'To Do' THEN 2 ELSE 3 END,
            created_at = CASE name WHEN 'QA check' THEN '2025-12-04 09:00:00'
                                   WHEN 'Done' THEN '2025-12-03 09:00:00'
                                   WHEN 'To Do' THEN '2025-12-01 09:00:00'
                                   ELSE '2025-12-02 09:00:00' END
      WHERE board_id = ?`,
  ).run(boardId);

  const sessionId = uuidv4();
  const childId = uuidv4();
  const epicId = uuidv4();
  const phaseId = uuidv4();
  const cardA = uuidv4();
  const cardB = uuidv4();
  const cardC = uuidv4();

  db.prepare(
    `INSERT INTO kanban_epics (id, board_id, name, description, state, color, autonomous, position,
       manager_session_id, autonomous_enabled_by, run_target_machine_id, created_at, updated_at)
     VALUES (?, ?, 'Epic one', 'spec', 'in_progress', '#333333', 1, 0, ?, 'ghost', 'mac-1',
       '2026-01-01 10:00:00', '2026-01-02 10:00:00')`,
  ).run(epicId, boardId, sessionId);
  db.prepare(
    `INSERT INTO kanban_phases (id, epic_id, board_id, name, position, autonomous, autonomous_running,
       created_at, updated_at)
     VALUES (?, ?, ?, 'Phase 1', 0, 1, 1, '2026-01-01 10:00:00', '2026-01-01 10:00:00')`,
  ).run(phaseId, epicId, boardId);
  const card = db.prepare(
    `INSERT INTO kanban_cards (id, column_id, board_id, title, description, priority, labels,
       session_id, created_by, position, epic_id, phase_id, completed_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'high', ?, ?, ?, ?, ?, ?, ?, '2026-01-03 10:00:00', '2026-01-04 10:00:00')`,
  );
  card.run(
    cardA,
    columns['In Progress'],
    boardId,
    'Card A',
    'desc A',
    '["ui"]',
    sessionId,
    'alice',
    0,
    epicId,
    phaseId,
    null,
  );
  card.run(
    cardB,
    columns.Done,
    boardId,
    'Card B',
    null,
    null,
    null,
    'ghost',
    0,
    epicId,
    null,
    '2026-01-05 10:00:00',
  );
  card.run(
    cardC,
    qaColumn,
    boardId,
    'Card C',
    null,
    null,
    'no-such-session',
    null,
    1,
    null,
    null,
    null,
  );
  db.prepare(
    `INSERT INTO kanban_epic_spec_items (id, epic_id, board_id, phase_id, tag, title, decision, status,
       position, spike_card_id, resolved_session_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'shape', 'Shape', 'Option A', 'chosen', 0, ?, ?, '2026-01-01 11:00:00', '2026-01-01 11:00:00')`,
  ).run(uuidv4(), epicId, boardId, phaseId, cardB, sessionId);
  // Assignees name agents by display name; a name that is no agent is free text.
  const assign = db.prepare('UPDATE kanban_cards SET assignee = ? WHERE id = ?');
  assign.run('Dev', cardA);
  assign.run('QA', cardB);
  assign.run('Someone outside', cardC);
  db.prepare(
    "INSERT INTO kanban_card_comments (id, card_id, author, content, created_at) VALUES (?, ?, 'Alice', 'looks good', '2026-01-06 10:00:00')",
  ).run(uuidv4(), cardA);
  db.prepare(
    "INSERT INTO kanban_card_comments (id, card_id, author, content, created_at) VALUES (?, ?, 'Dev', 'shipped', '2026-01-06 12:00:00')",
  ).run(uuidv4(), cardA);
  db.prepare(
    "INSERT INTO kanban_card_blockers (id, card_id, blocked_by_card_id, created_at) VALUES (?, ?, ?, '2026-01-06 11:00:00')",
  ).run(uuidv4(), cardA, cardB);

  db.prepare(
    `INSERT INTO wiki_pages (id, project_id, title, slug, content, category, updated_by, created_at, updated_at)
     VALUES (?, ?, 'Guide', 'guide', 'how it works', 'architecture', 'Dev', '2026-01-07 10:00:00', '2026-01-07 12:00:00')`,
  ).run(uuidv4(), project.id);

  const session = db.prepare(
    `INSERT INTO sessions (id, agent_id, name, created_at, updated_at, engine, model, owner_user_id,
       worktree_path, engine_session_id, worker_card_id, linked_epic_id, sidebar_parent_id)
     VALUES (?, ?, ?, ?, ?, 'claude', 'opus', ?, '/tmp/wt', 'cli-123', ?, ?, ?)`,
  );
  session.run(
    sessionId,
    `${project.id}-dev`,
    'Main session',
    '2026-01-08 10:00:00',
    '2026-01-08 11:00:00',
    'alice',
    cardA,
    epicId,
    null,
  );
  session.run(
    childId,
    `${project.id}-qa`,
    'Child session',
    '2026-01-08 12:00:00',
    '2026-01-08 12:30:00',
    'ghost',
    null,
    null,
    sessionId,
  );
  db.prepare(
    "INSERT INTO session_agents (id, session_id, agent_id, position, added_at) VALUES (?, ?, ?, 0, '2026-01-08 10:00:00')",
  ).run(uuidv4(), sessionId, `${project.id}-qa`);
  const msg = db.prepare(
    'INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  const firstMessage = uuidv4();
  msg.run(firstMessage, sessionId, 'user', 'hello', '2026-01-08 10:00:01');
  msg.run(uuidv4(), sessionId, 'assistant', 'hi there', '2026-01-08 10:00:02');
  msg.run(uuidv4(), childId, 'user', 'child says', '2026-01-08 12:00:01');
  // A multi-agent turn: the roster agent answers under its own name and color.
  db.prepare(
    `INSERT INTO messages (id, session_id, role, content, created_at, agent_id, agent_name, agent_color)
     VALUES (?, ?, 'assistant', 'qa here', '2026-01-08 10:00:03', ?, 'QA', '#qa0000')`,
  ).run(uuidv4(), sessionId, `${project.id}-qa`);
  db.prepare(
    "INSERT INTO session_events (parent_kind, parent_id, seq, event_type, payload, timestamp) VALUES ('message', ?, 0, 'tool_use', '{\"tool\":\"Bash\"}', 1700000000000)",
  ).run(firstMessage);
  return project;
}

/** The project's content with ids replaced by the names they point at. */
function snapshot(project: Project) {
  const projectId = project.id;
  const agents: Record<string, string> = Object.fromEntries(
    (project.agents ?? []).map((a) => [a.id, (a as { role?: string }).role ?? a.id]),
  );
  // An agent display name reads as its role, so source and target compare equal.
  const agentName = (v: unknown) => {
    const a = (project.agents ?? []).find((x) => x.name === v);
    return a ? `agent:${(a as { role?: string }).role}` : v;
  };
  const boardRow = db
    .prepare('SELECT id FROM kanban_boards WHERE project_id = ?')
    .get(projectId) as {
    id: string;
  };
  const all = (sql: string, ...p: unknown[]) =>
    db.prepare(sql).all(...p) as Array<Record<string, unknown>>;
  const name = (table: string, col: string, id: unknown) =>
    id == null
      ? null
      : ((db.prepare(`SELECT ${col} AS v FROM ${table} WHERE id = ?`).get(id) as { v: unknown })
          ?.v ?? 'DANGLING');
  const cards = all(
    'SELECT * FROM kanban_cards WHERE board_id = ? ORDER BY title',
    boardRow.id,
  ).map((c) => ({
    title: c.title,
    assignee: agentName(c.assignee),
    description: c.description,
    priority: c.priority,
    labels: c.labels,
    column: name('kanban_columns', 'name', c.column_id),
    epic: name('kanban_epics', 'name', c.epic_id),
    phase: name('kanban_phases', 'name', c.phase_id),
    session: name('sessions', 'name', c.session_id),
    created_by: c.created_by,
    completed_at: c.completed_at,
    created_at: c.created_at,
    updated_at: c.updated_at,
    comments: all(
      'SELECT author, content, created_at FROM kanban_card_comments WHERE card_id = ? ORDER BY created_at',
      c.id,
    ).map((m) => ({ ...m, author: agentName(m.author) })),
    blockedBy: all(
      'SELECT blocked_by_card_id AS b FROM kanban_card_blockers WHERE card_id = ?',
      c.id,
    ).map((b) => name('kanban_cards', 'title', b.b)),
  }));
  const epics = all('SELECT * FROM kanban_epics WHERE board_id = ?', boardRow.id).map((e) => ({
    name: e.name,
    description: e.description,
    state: e.state,
    autonomous_enabled_by: e.autonomous_enabled_by,
    manager: name('sessions', 'name', e.manager_session_id),
    created_at: e.created_at,
    phases: all('SELECT name, created_at FROM kanban_phases WHERE epic_id = ?', e.id),
    specs: all('SELECT * FROM kanban_epic_spec_items WHERE epic_id = ?', e.id).map((s) => ({
      title: s.title,
      decision: s.decision,
      status: s.status,
      phase: name('kanban_phases', 'name', s.phase_id),
      spike: name('kanban_cards', 'title', s.spike_card_id),
      resolved: name('sessions', 'name', s.resolved_session_id),
    })),
  }));
  const columns = all(
    'SELECT name, position, color, created_at FROM kanban_columns WHERE board_id = ? ORDER BY position',
    boardRow.id,
  );
  const wiki = all(
    'SELECT title, slug, content, category, updated_by, created_at, updated_at FROM wiki_pages WHERE project_id = ?',
    projectId,
  ).map((w) => ({ ...w, updated_by: agentName(w.updated_by) }));
  const agentIds = Object.keys(agents);
  const sessions = all(
    `SELECT * FROM sessions WHERE agent_id IN (${agentIds.map(() => '?').join(',')}) ORDER BY name`,
    ...agentIds,
  ).map((s) => ({
    name: s.name,
    agent: agents[s.agent_id as string],
    owner: s.owner_user_id,
    created_at: s.created_at,
    updated_at: s.updated_at,
    workerCard: name('kanban_cards', 'title', s.worker_card_id),
    epic: name('kanban_epics', 'name', s.linked_epic_id),
    parent: name('sessions', 'name', s.sidebar_parent_id),
    roster: all('SELECT agent_id FROM session_agents WHERE session_id = ?', s.id).map(
      (r) => agents[r.agent_id as string],
    ),
    messages: all(
      'SELECT id, role, content, created_at, agent_id, agent_name FROM messages WHERE session_id = ? ORDER BY rowid',
      s.id,
    ).map((m) => ({
      role: m.role,
      author: m.agent_id == null ? null : agents[m.agent_id as string],
      authorName: agentName(m.agent_name),
      content: m.content,
      created_at: m.created_at,
      events: all(
        "SELECT seq, event_type, payload, timestamp FROM session_events WHERE parent_kind = 'message' AND parent_id = ?",
        m.id,
      ),
    })),
  }));
  return { columns, cards, epics, wiki, sessions };
}

async function exportBundle(project: Project, query = '', a = app()): Promise<string> {
  const res = await request(a)
    .get(`/api/projects/${project.id}/transfer/export${query}`)
    .buffer(true)
    .parse((r, cb) => {
      let data = '';
      r.setEncoding('utf8');
      r.on('data', (c: string) => (data += c));
      r.on('end', () => cb(null, data));
    })
    .expect(200);
  expect(res.headers['content-type']).toContain('application/x-ndjson');
  return res.body as string;
}

function importBundle(project: Project, body: string, a = app()) {
  return request(a)
    .post(`/api/projects/${project.id}/transfer/import`)
    .set('Content-Type', 'application/x-ndjson')
    .send(body);
}

function emptyTarget(): Project {
  return makeProject([
    { name: 'Tester', role: 'qa' },
    { name: 'Builder', role: 'dev' },
  ]);
}

describe('project transfer', () => {
  it('round-trips a project into an empty one with equal content', async () => {
    const source = seedSource();
    const bundle = await exportBundle(source);
    const lines = bundle
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(lines[0]).toMatchObject({ type: 'header', version: 1, sourceProjectId: source.id });
    expect(lines.at(-1)).toMatchObject({ type: 'end', lines: lines.length - 1 });

    const target = emptyTarget();
    const res = await importBundle(target, bundle).expect(200);
    expect(res.body.status).toBe('completed');
    expect(res.body.inserted).toMatchObject({ card: 3, session: 2, message: 4, message_event: 1 });

    const before = snapshot(source);
    const after = snapshot(target);
    // The source's Dev and QA are the target's Builder and Tester (matched by
    // role): assignees and message authors follow; free text stays.
    const assignees = Object.fromEntries(
      (
        db
          .prepare(
            'SELECT title, assignee FROM kanban_cards WHERE board_id = (SELECT id FROM kanban_boards WHERE project_id = ?)',
          )
          .all(target.id) as Array<{ title: string; assignee: string | null }>
      ).map((c) => [c.title, c.assignee]),
    );
    expect(assignees).toEqual({
      'Card A': 'Builder',
      'Card B': 'Tester',
      'Card C': 'Someone outside',
    });
    // Agent-written comments and wiki edits follow the agent too.
    expect(
      db
        .prepare(
          "SELECT author FROM kanban_card_comments WHERE content = 'shipped' AND card_id IN (SELECT id FROM kanban_cards WHERE board_id = (SELECT id FROM kanban_boards WHERE project_id = ?))",
        )
        .get(target.id),
    ).toEqual({ author: 'Builder' });
    expect(
      db.prepare('SELECT updated_by FROM wiki_pages WHERE project_id = ?').get(target.id),
    ).toEqual({ updated_by: 'Builder' });
    expect(
      db
        .prepare(
          "SELECT agent_id, agent_name FROM messages WHERE content = 'qa here' AND agent_id = ?",
        )
        .get(`${target.id}-qa`),
    ).toEqual({ agent_id: `${target.id}-qa`, agent_name: 'Tester' });
    // Authorship naming a user unknown here falls to the importing user.
    const expected = JSON.parse(JSON.stringify(before).replaceAll('"ghost"', '"admin-1"'));
    // A reference to a session outside the bundle is dropped, not kept dangling.
    expect(before.cards.find((c) => c.title === 'Card C')?.session).toBe('DANGLING');
    expected.cards.find((c: { title: string }) => c.title === 'Card C').session = null;
    expect(after).toEqual(expected);

    // No id from the source survives on the target.
    const sourceIds = lines.flatMap((l) => (l.row?.id ? [l.row.id] : []));
    const targetBoard = db
      .prepare('SELECT id FROM kanban_boards WHERE project_id = ?')
      .get(target.id) as { id: string };
    const targetCardIds = (
      db.prepare('SELECT id FROM kanban_cards WHERE board_id = ?').all(targetBoard.id) as Array<{
        id: string;
      }>
    ).map((r) => r.id);
    expect(targetCardIds.some((id) => sourceIds.includes(id))).toBe(false);

    // Machine-local state and autonomous dispatch do not travel.
    const session = db
      .prepare("SELECT * FROM sessions WHERE agent_id = ? AND name = 'Main session'")
      .get(`${target.id}-dev`) as Record<string, unknown>;
    expect(session.worktree_path).toBeNull();
    expect(session.engine_session_id).toBeNull();
    const epic = db
      .prepare('SELECT * FROM kanban_epics WHERE board_id = ?')
      .get(targetBoard.id) as Record<string, unknown>;
    expect(epic.autonomous).toBe(0);
    expect(epic.run_target_machine_id).toBeNull();
    // Imported wiki pages are searchable.
    const fts = db
      .prepare('SELECT slug FROM wiki_pages_fts WHERE wiki_pages_fts MATCH ? AND project_id = ?')
      .all('works', target.id);
    expect(fts).toEqual([{ slug: 'guide' }]);
  });

  it('treats a second import of the same bundle as a no-op', async () => {
    const source = seedSource();
    const bundle = await exportBundle(source);
    const target = emptyTarget();
    await importBundle(target, bundle).expect(200);
    const first = snapshot(target);
    const again = await importBundle(target, bundle).expect(200);
    expect(again.body).toMatchObject({ status: 'already_imported', inserted: {} });
    expect(snapshot(target)).toEqual(first);
  });

  it('pins the bundle id on export so a re-export stays idempotent', async () => {
    const source = seedSource();
    const target = emptyTarget();
    const bundleId = uuidv4();
    await importBundle(target, await exportBundle(source, `?bundleId=${bundleId}`)).expect(200);
    const res = await importBundle(target, await exportBundle(source, `?bundleId=${bundleId}`));
    expect(res.body.status).toBe('already_imported');
  });

  it('appends into a project that has data without changing it', async () => {
    const source = seedSource();
    const bundle = await exportBundle(source);
    const target = emptyTarget();
    const { boardId, columns } = board(target.id);
    const existingCard = uuidv4();
    db.prepare(
      "INSERT INTO kanban_cards (id, column_id, board_id, title, position) VALUES (?, ?, ?, 'Existing', 0)",
    ).run(existingCard, columns['In Progress'], boardId);
    db.prepare(
      "INSERT INTO wiki_pages (id, project_id, title, slug, content, category, updated_by) VALUES (?, ?, 'Mine', 'guide', 'mine', 'general', 'me')",
    ).run(uuidv4(), target.id);
    const cardBefore = db.prepare('SELECT * FROM kanban_cards WHERE id = ?').get(existingCard);

    await importBundle(target, bundle).expect(200);

    expect(db.prepare('SELECT * FROM kanban_cards WHERE id = ?').get(existingCard)).toEqual(
      cardBefore,
    );
    const imported = db
      .prepare(
        "SELECT position, column_id FROM kanban_cards WHERE board_id = ? AND title = 'Card A'",
      )
      .get(boardId) as { position: number; column_id: string };
    expect(imported.column_id).toBe(columns['In Progress']);
    expect(imported.position).toBeGreaterThan(0);
    const pages = db
      .prepare('SELECT slug, content FROM wiki_pages WHERE project_id = ? ORDER BY slug')
      .all(target.id);
    expect(pages).toEqual([
      { slug: 'guide', content: 'mine' },
      { slug: 'guide-imported', content: 'how it works' },
    ]);
    // Columns match by name; only the missing one is added.
    const names = (
      db
        .prepare('SELECT name FROM kanban_columns WHERE board_id = ? ORDER BY position')
        .all(boardId) as Array<{
        name: string;
      }>
    ).map((c) => c.name);
    // Existing columns keep their places; the new one comes after them.
    expect(names).toEqual(['To Do', 'In Progress', 'Done', 'QA check']);
  });

  it('attributes rows to the importing user when the original author is unknown', async () => {
    const source = seedSource();
    const target = emptyTarget();
    await importBundle(target, await exportBundle(source)).expect(200);
    const owners = db
      .prepare('SELECT name, owner_user_id FROM sessions WHERE agent_id IN (?, ?) ORDER BY name')
      .all(`${target.id}-dev`, `${target.id}-qa`);
    expect(owners).toContainEqual({ name: 'Child session', owner_user_id: 'admin-1' });
    expect(owners).toContainEqual({ name: 'Main session', owner_user_id: 'alice' });
  });

  it('refuses callers below Admin', async () => {
    const source = seedSource();
    await request(app('User')).get(`/api/projects/${source.id}/transfer/export`).expect(403);
    await importBundle(emptyTarget(), '{}', app('User')).expect(403);
  });

  it('completes a bundle sent in slices and resumes without duplicating', async () => {
    const source = seedSource();
    const lines = (await exportBundle(source)).trim().split('\n');
    const target = emptyTarget();
    const header = lines[0];
    const rows = lines.slice(1, -1);
    const half = Math.floor(rows.length / 2);

    const first = await importBundle(target, [header, ...rows.slice(0, half)].join('\n')).expect(
      202,
    );
    expect(first.body).toMatchObject({ status: 'in_progress', received: half });
    // Nothing reaches the project before the whole bundle has arrived.
    expect(db.prepare('SELECT 1 FROM kanban_boards WHERE project_id = ?').get(target.id)).toBe(
      undefined,
    );
    // The second slice overlaps the first; overlapping rows are staged once.
    const second = await importBundle(target, [header, ...rows, lines.at(-1)].join('\n')).expect(
      200,
    );
    expect(second.body.status).toBe('completed');
    const inserted = Object.values(second.body.inserted as Record<string, number>).reduce(
      (a, b) => a + b,
      0,
    );
    // Every row lands once; columns already on a fresh board count as matched.
    expect(inserted + (second.body.skipped.column ?? 0)).toBe(rows.length);
    expect(snapshot(target).cards).toHaveLength(3);
  });

  it('leaves nothing of a chunk that fails', async () => {
    const target = emptyTarget();
    const header = JSON.stringify({
      type: 'header',
      format: 'agent-hub-project-transfer',
      version: 1,
      bundleId: uuidv4(),
      sourceProjectId: 'x',
      exportedAt: new Date().toISOString(),
      agents: [],
      counts: {},
    });
    const card = JSON.stringify({
      n: 1,
      type: 'card',
      column: 'To Do',
      row: { id: 'c1', title: 'Lonely' },
    });
    // The comment names a card that is not in the bundle: the FK refuses it.
    const comment = JSON.stringify({
      n: 2,
      type: 'card_comment',
      row: { id: 'm1', card_id: 'missing', author: 'a', content: 'x' },
    });
    const end = JSON.stringify({ type: 'end', bundleId: JSON.parse(header).bundleId, lines: 3 });
    const res = await importBundle(target, [header, card, comment, end].join('\n')).expect(400);
    expect(res.body.position).toBe(2);
    const boardRow = db
      .prepare('SELECT id FROM kanban_boards WHERE project_id = ?')
      .get(target.id) as { id: string };
    expect(
      db.prepare('SELECT COUNT(*) AS n FROM kanban_cards WHERE board_id = ?').get(boardRow.id),
    ).toEqual({ n: 0 });
  });

  it('rejects a body that is not NDJSON', async () => {
    const target = emptyTarget();
    await request(app())
      .post(`/api/projects/${target.id}/transfer/import`)
      .send({ hello: 'world' })
      .expect(415);
  });

  it('stays in progress while a slice is missing, even after the end line', async () => {
    const source = seedSource();
    const lines = (await exportBundle(source)).trim().split('\n');
    const [header, end] = [lines[0], lines.at(-1)!];
    const rows = lines.slice(1, -1);
    const half = Math.floor(rows.length / 2);
    const target = emptyTarget();

    // The end line alone completes nothing and names every row as missing.
    const endOnly = await importBundle(target, [header, end].join('\n')).expect(202);
    expect(endOnly.body).toMatchObject({ status: 'in_progress', missing: [[1, rows.length]] });

    // First half plus the end line: the second half is still missing.
    const first = await importBundle(
      target,
      [header, ...rows.slice(0, half), end].join('\n'),
    ).expect(202);
    expect(first.body.missing).toEqual([[half + 1, rows.length]]);

    // The missing half completes the import without resending the end line.
    const second = await importBundle(target, [header, ...rows.slice(half)].join('\n')).expect(200);
    expect(second.body.status).toBe('completed');
    const whole = emptyTarget();
    await importBundle(whole, lines.join('\n')).expect(200);
    expect(snapshot(target)).toEqual(snapshot(whole));

    // Completed now, so a resend writes nothing.
    const again = await importBundle(target, lines.join('\n')).expect(200);
    expect(again.body.status).toBe('already_imported');
  });

  it('accepts slices in any order, children before their parents', async () => {
    const source = seedSource();
    const lines = (await exportBundle(source)).trim().split('\n');
    const [header, end] = [lines[0], lines.at(-1)!];
    const rows = lines.slice(1, -1);
    // Messages, events and blockers first; their sessions, cards and epics last.
    const reversed = [...rows].reverse();
    const target = emptyTarget();
    const half = Math.floor(rows.length / 2);
    await importBundle(target, [header, ...reversed.slice(0, half)].join('\n')).expect(202);
    const done = await importBundle(target, [header, ...reversed.slice(half), end].join('\n'));
    expect(done.status).toBe(200);
    expect(done.body.status).toBe('completed');

    const whole = emptyTarget();
    await importBundle(whole, lines.join('\n')).expect(200);
    expect(snapshot(target)).toEqual(snapshot(whole));
  });

  it('restarts from a re-export under the same bundle id when the source changed', async () => {
    const source = seedSource();
    const bundleId = uuidv4();
    const firstExport = (await exportBundle(source, `?bundleId=${bundleId}`)).trim().split('\n');
    const target = emptyTarget();
    const rows = firstExport.slice(1, -1);
    await importBundle(
      target,
      [firstExport[0], ...rows.slice(0, Math.floor(rows.length / 2))].join('\n'),
    ).expect(202);

    // The source loses a card and renames another between the two exports.
    const sourceBoard = db
      .prepare('SELECT id FROM kanban_boards WHERE project_id = ?')
      .get(source.id) as { id: string };
    db.prepare("DELETE FROM kanban_cards WHERE board_id = ? AND title = 'Card C'").run(
      sourceBoard.id,
    );
    db.prepare(
      "UPDATE kanban_cards SET title = 'Card A renamed' WHERE board_id = ? AND title = 'Card A'",
    ).run(sourceBoard.id);
    const secondExport = await exportBundle(source, `?bundleId=${bundleId}`);
    const res = await importBundle(target, secondExport).expect(200);
    expect(res.body.status).toBe('completed');

    // The target holds exactly the second export: no stale or duplicate rows.
    const titles = snapshot(target).cards.map((c) => c.title);
    expect(titles).toEqual(['Card A renamed', 'Card B']);
    const whole = emptyTarget();
    await importBundle(whole, secondExport).expect(200);
    expect(snapshot(target)).toEqual(snapshot(whole));
  });

  it('refuses a position resent with different content under the same export', async () => {
    const source = seedSource();
    const lines = (await exportBundle(source)).trim().split('\n');
    const target = emptyTarget();
    await importBundle(target, [lines[0], lines[1]].join('\n')).expect(202);
    const changed = JSON.parse(lines[1]);
    changed.row.name = 'Changed';
    const res = await importBundle(target, [lines[0], JSON.stringify(changed)].join('\n'));
    expect(res.status).toBe(409);
  });

  it('refuses a re-export once the import has started applying', async () => {
    const target = emptyTarget();
    const bundleId = uuidv4();
    const header = (exportedAt: string) =>
      JSON.stringify({
        type: 'header',
        format: 'agent-hub-project-transfer',
        version: 1,
        bundleId,
        sourceProjectId: 'x',
        exportedAt,
        agents: [],
        counts: {},
      });
    // A row that fails to apply leaves the import in its applying state.
    const bad = JSON.stringify({
      n: 1,
      type: 'card_comment',
      row: { id: 'm1', card_id: 'missing', author: 'a', content: 'x' },
    });
    const end = JSON.stringify({ type: 'end', bundleId, lines: 2 });
    await importBundle(target, [header('2026-01-01T00:00:00Z'), bad, end].join('\n')).expect(400);
    const res = await importBundle(target, [header('2026-02-01T00:00:00Z'), end].join('\n'));
    expect(res.status).toBe(409);
  });

  it('exports one snapshot even when rows change while it streams', async () => {
    const source = seedSource();
    const gen = exportProjectBundle({ db, project: source, pageSize: 1 });
    const lines = [JSON.stringify(gen.next().value)];
    // Mid-export, a card that a blocker points at is deleted.
    const sourceBoard = db
      .prepare('SELECT id FROM kanban_boards WHERE project_id = ?')
      .get(source.id) as { id: string };
    db.prepare(
      "DELETE FROM kanban_card_blockers WHERE blocked_by_card_id IN (SELECT id FROM kanban_cards WHERE board_id = ? AND title = 'Card B')",
    ).run(sourceBoard.id);
    db.prepare('UPDATE kanban_epic_spec_items SET spike_card_id = NULL WHERE board_id = ?').run(
      sourceBoard.id,
    );
    db.prepare("DELETE FROM kanban_cards WHERE board_id = ? AND title = 'Card B'").run(
      sourceBoard.id,
    );
    for (const line of gen) lines.push(JSON.stringify(line));

    const target = emptyTarget();
    await importBundle(target, lines.join('\n')).expect(200);
    const cardB = snapshot(target).cards.find((c) => c.title === 'Card B');
    expect(cardB).toBeDefined();
    expect(snapshot(target).cards.find((c) => c.title === 'Card A')?.blockedBy).toEqual(['Card B']);
  });

  it('refuses a request overtaken by a newer export of the same bundle id', () => {
    const source = seedSource();
    const bundleId = uuidv4();
    const linesOf = (exportedAt: string) => [
      ...exportProjectBundle({ db, project: source, bundleId, now: () => new Date(exportedAt) }),
    ];
    const a = linesOf('2026-03-01T00:00:00Z');
    const b = linesOf('2026-03-02T00:00:00Z');
    const rowsOf = (lines: ReturnType<typeof linesOf>) =>
      lines.slice(1, -1).map((line, i) => ({ line: line as TransferRowLine, lineNo: i + 2 }));
    const target = emptyTarget();
    const ctx = { db, project: target, importingUserId: 'admin-1', userExists: () => true };

    // Request A starts on export A, then pauses; request B starts export B.
    const reqA = new ProjectBundleImporter(ctx);
    reqA.begin(a[0] as TransferHeader);
    const reqB = new ProjectBundleImporter(ctx);
    reqB.begin(b[0] as TransferHeader);
    const half = Math.floor(rowsOf(b).length / 2);
    reqB.stage(rowsOf(b).slice(0, half));

    // A resumes: its rows and end line are refused, not mixed into B.
    const refused = (fn: () => void) => {
      try {
        fn();
      } catch (err) {
        return err instanceof TransferError ? err.status : -1;
      }
      return 0;
    };
    expect(refused(() => reqA.stage(rowsOf(a).slice(half)))).toBe(409);
    expect(refused(() => reqA.recordEnd((a.at(-1) as { lines: number }).lines, 99))).toBe(409);
    expect(reqB.progress()).toMatchObject({ received: half, expectedRows: null });

    // An older export arriving later cannot take the bundle back either.
    const late = new ProjectBundleImporter(ctx);
    expect(refused(() => late.begin(a[0] as TransferHeader))).toBe(409);
  });

  it('refuses sessions for a target without agents whatever the header counts say', async () => {
    const source = seedSource();
    const lines = (await exportBundle(source)).trim().split('\n');
    for (const counts of [{}, { session: 0 }]) {
      const header = JSON.stringify({ ...JSON.parse(lines[0]), bundleId: uuidv4(), counts });
      const rows = lines.slice(1, -1);
      const end = JSON.stringify({
        ...JSON.parse(lines.at(-1)!),
        bundleId: JSON.parse(header).bundleId,
      });
      const agentless = makeProject([]);
      const res = await importBundle(agentless, [header, ...rows, end].join('\n'));
      expect(res.status).toBe(409);
      // Nothing was applied: no board, and no session under any agent id.
      expect(
        db.prepare('SELECT 1 FROM kanban_boards WHERE project_id = ?').get(agentless.id),
      ).toBeUndefined();
      const sourceSessions = db
        .prepare('SELECT COUNT(*) AS c FROM sessions WHERE agent_id IN (?, ?)')
        .get(`${source.id}-dev`, `${source.id}-qa`) as { c: number };
      expect(sourceSessions.c).toBe(2);
    }
  });

  it('refuses an end line that disagrees with the rows received', async () => {
    const source = seedSource();
    const lines = (await exportBundle(source)).trim().split('\n');
    const end = JSON.parse(lines.at(-1)!);
    const short = JSON.stringify({ ...end, lines: 2 });
    const res = await importBundle(emptyTarget(), [...lines.slice(0, -1), short].join('\n'));
    expect(res.status).toBe(400);
  });

  it('refuses an unterminated line past the byte limit before it ends', async () => {
    const target = emptyTarget();
    const res = await request(app('Admin', 'admin-1', 1024))
      .post(`/api/projects/${target.id}/transfer/import`)
      .set('Content-Type', 'application/x-ndjson')
      .send('x'.repeat(5000));
    expect(res.status).toBe(413);
  });

  it('counts the byte limit in UTF-8 bytes, not characters', async () => {
    const target = emptyTarget();
    // 600 characters, 1200 bytes.
    const res = await request(app('Admin', 'admin-1', 1024))
      .post(`/api/projects/${target.id}/transfer/import`)
      .set('Content-Type', 'application/x-ndjson')
      .send(`${'é'.repeat(600)}\n`);
    expect(res.status).toBe(413);
  });
});

describe('ndjsonLines', () => {
  async function collect(chunks: Array<Buffer | string>, max = 1024): Promise<string[]> {
    const out: string[] = [];
    async function* src() {
      for (const c of chunks) yield c;
    }
    for await (const l of ndjsonLines(src(), max)) out.push(l);
    return out;
  }

  it('joins lines split across chunks, including a split multibyte character', async () => {
    const bytes = Buffer.from('{"a":"é"}\n{"b":2}\n{"c":3}', 'utf8');
    const cut = bytes.indexOf(0xa9); // second byte of é
    expect(await collect([bytes.subarray(0, cut), bytes.subarray(cut)])).toEqual([
      '{"a":"é"}',
      '{"b":2}',
      '{"c":3}',
    ]);
  });

  it('throws once the pending line passes the limit', async () => {
    await expect(collect(['a'.repeat(10), 'b'.repeat(10)], 15)).rejects.toMatchObject({
      status: 413,
    });
    await expect(collect([`${'a'.repeat(15)}\n${'b'.repeat(15)}`], 15)).resolves.toHaveLength(2);
  });
});

describe('waitForDrainOrClose', () => {
  it('leaves no listeners behind across many drain cycles', async () => {
    const stream = new EventEmitter();
    for (let i = 0; i < 50; i++) {
      const wait = waitForDrainOrClose(stream);
      stream.emit('drain');
      await wait;
    }
    const closing = waitForDrainOrClose(stream);
    stream.emit('close');
    await closing;
    expect(stream.listenerCount('drain')).toBe(0);
    expect(stream.listenerCount('close')).toBe(0);
  });
});

describe('project transfer from a desktop machine', () => {
  // admin-1's machine; any other id is someone else's or unknown here.
  const machines: ProjectTransferRouteDeps['findUserMachine'] = (_db, userId, machineId) =>
    userId === 'admin-1' && machineId === 'mac-own'
      ? { machineId, machineName: 'Studio Mac' }
      : null;
  const desktopApp = (userId: string | null = 'admin-1') =>
    app('Admin', userId, undefined, machines);

  function sessionsOf(target: Project) {
    return db
      .prepare(
        `SELECT name, owner_user_id, runner_kind, runner_machine_id, runner_machine_name
           FROM sessions WHERE agent_id IN (?, ?) ORDER BY name`,
      )
      .all(`${target.id}-dev`, `${target.id}-qa`) as Array<Record<string, string | null>>;
  }

  it("lists uploaded sessions under Local for the caller's own machine", async () => {
    const target = emptyTarget();
    const res = await request(desktopApp())
      .post(
        `/api/projects/${target.id}/transfer/import?runnerMachineId=mac-own&runnerMachineName=ignored`,
      )
      .set('Content-Type', 'application/x-ndjson')
      .send(await exportBundle(seedSource()))
      .expect(200);
    expect(res.body.status).toBe('completed');
    const all = sessionsOf(target);
    // The QA agent's session cannot run on a machine and stays Cloud.
    expect(all.find((r) => r.name === 'Child session')).toMatchObject({ runner_kind: null });
    const rows = all.filter((r) => r.name !== 'Child session');
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      // The Hub's own name for the machine wins over the one sent; every
      // session belongs to the uploader so their runner may take its turns.
      expect(row).toMatchObject({
        owner_user_id: 'admin-1',
        runner_kind: 'desktop',
        runner_machine_id: 'mac-own',
        runner_machine_name: 'Studio Mac',
      });
    }

    // The owner's next message runs on that machine.
    const target0 = desktopRunnerTarget(rows[0] as never)!;
    expect(target0).toEqual({ kind: 'desktop', machineId: 'mac-own', machineName: 'Studio Mac' });
    expect(
      desktopTurnDecision(
        target0,
        rows[0].owner_user_id,
        { senderUserId: 'admin-1', fromServer: false, fromQueue: false },
        { online: true, automatedTurnsAllowed: true },
      ),
    ).toEqual({ action: 'allow' });
  });

  it('imports as before without the machine field', async () => {
    const target = emptyTarget();
    await importBundle(target, await exportBundle(seedSource()), desktopApp()).expect(200);
    const rows = sessionsOf(target);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.runner_kind).toBeNull();
      expect(row.runner_machine_id).toBeNull();
    }
    expect(rows).toContainEqual(
      expect.objectContaining({ name: 'Main session', owner_user_id: 'alice' }),
    );
  });

  it("refuses another user's machine, or a caller with no user, before staging anything", async () => {
    const bundle = await exportBundle(seedSource());
    for (const [a, machine] of [
      [desktopApp(), 'mac-someone-else'],
      [desktopApp(null), 'mac-own'],
    ] as const) {
      const target = emptyTarget();
      const res = await request(a)
        .post(`/api/projects/${target.id}/transfer/import?runnerMachineId=${machine}`)
        .set('Content-Type', 'application/x-ndjson')
        .send(bundle)
        .expect(409);
      expect(res.body.error).toMatch(/not.*one of your desktop machines/);
      expect(sessionsOf(target)).toEqual([]);
      expect(
        db
          .prepare('SELECT COUNT(*) AS n FROM project_transfer_imports WHERE project_id = ?')
          .get(target.id),
      ).toEqual({ n: 0 });
    }
  });

  it('refuses a malformed machine id', async () => {
    const target = emptyTarget();
    await request(desktopApp())
      .post(
        `/api/projects/${target.id}/transfer/import?runnerMachineId=${encodeURIComponent('a b/c')}`,
      )
      .set('Content-Type', 'application/x-ndjson')
      .send(await exportBundle(seedSource()))
      .expect(400);
  });

  it('knows a machine the user already ran sessions on while it is offline', () => {
    const agent = `pt-seen-${uuidv4().slice(0, 8)}-dev`;
    db.prepare(
      `INSERT INTO sessions (id, agent_id, name, engine, model, owner_user_id, runner_kind,
         runner_machine_id, runner_machine_name)
       VALUES (?, ?, 'Seen', 'claude', 'opus', 'seen-user', 'desktop', 'mac-seen', 'Laptop')`,
    ).run(uuidv4(), agent);
    expect(defaultFindUserMachine(db, 'seen-user', 'mac-seen')).toEqual({
      machineId: 'mac-seen',
      machineName: 'Laptop',
    });
    expect(defaultFindUserMachine(db, 'other-user', 'mac-seen')).toBeNull();
    expect(defaultFindUserMachine(db, 'seen-user', 'mac-unknown')).toBeNull();
  });

  it("withholds another person's desktop machine from the downloaded bundle", async () => {
    const project = seedSource();
    const main = db
      .prepare("SELECT id FROM sessions WHERE agent_id = ? AND name = 'Main session'")
      .get(`${project.id}-dev`) as { id: string };
    // Alice's session runs on her Mac, and says so in its transcript and events.
    db.prepare(
      `UPDATE sessions SET runner_kind = 'desktop', runner_machine_id = 'pt-mac-1',
         runner_machine_name = 'Alice Private Mac' WHERE id = ?`,
    ).run(main.id);
    const messageId = uuidv4();
    db.prepare(
      'INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(messageId, main.id, 'assistant', 'Built on Alice Private Mac.', '2026-01-08 10:30:00');
    db.prepare(
      "INSERT INTO session_events (parent_kind, parent_id, seq, event_type, payload, timestamp) VALUES ('message', ?, 0, 'assistant_text', ?, 1700000000000)",
    ).run(
      messageId,
      JSON.stringify({
        type: 'assistant_text',
        text: 'Built on Alice Private Mac.',
        partial: false,
      }),
    );

    // The same name split across stored partial events.
    const splitId = uuidv4();
    db.prepare(
      'INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(splitId, main.id, 'assistant', 'Done.', '2026-01-08 10:31:00');
    ['Now on Alice Pri', 'vate Mac it'].forEach((piece, i) => {
      db.prepare(
        "INSERT INTO session_events (parent_kind, parent_id, seq, event_type, payload, timestamp) VALUES ('message', ?, ?, 'assistant_text', ?, 1700000000000)",
      ).run(splitId, i, JSON.stringify({ type: 'assistant_text', text: piece, partial: true }));
    });

    // An Admin who is not Alice downloads it.
    const theirs = await exportBundle(project, '', app('Admin', 'admin-1'));
    expect(theirs).not.toMatch(/Alice Private Mac|pt-mac-1|Alice Pri|vate Mac/);
    expect(theirs).toContain("another person's computer");
    // Alice's own download keeps her machine.
    const own = await exportBundle(project, '', app('Admin', 'alice'));
    expect(own).toContain('Alice Private Mac');
  });
});

describe('project transfer into a schema that drifted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'transfer-drift-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** A file copy of the test database, opened on its own. */
  function copyOfDb(): Database.Database {
    const file = join(dir, `${uuidv4()}.db`);
    db.exec(`VACUUM INTO '${file}'`);
    const copy = new (db.constructor as typeof Database)(file);
    copy.function('kanban_title_norm', { deterministic: true }, (v: unknown) =>
      normalizeKanbanTitle(v),
    );
    return copy;
  }

  /**
   * A copy of the test database whose `messages` table also has a NOT NULL
   * column without a default, as a table created by an older build keeps
   * after the column left the current schema.
   */
  function driftedCopy(): Database.Database {
    const copy = copyOfDb();
    copy.pragma('foreign_keys = OFF');
    const { sql } = copy
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'messages'")
      .get() as { sql: string };
    copy.exec('DROP TABLE messages');
    copy.exec(sql.replace('(', '(legacy_channel TEXT NOT NULL, legacy_rank INTEGER NOT NULL, '));
    copy.pragma('foreign_keys = ON');
    return copy;
  }

  function appOn(handle: Database.Database): Express {
    const a = express();
    a.use((req, _res, next) => {
      Object.assign(req, { authRole: 'Admin', authUserId: 'admin-1' });
      next();
    });
    a.use(
      createProjectTransferRoutes({
        findProject: (id) => projects.find((p) => p.id === id) ?? null,
        broadcast: () => {},
        db: () => handle,
        userExists: (id) => KNOWN_USERS.has(id),
      }),
    );
    return a;
  }

  it('fills a legacy NOT NULL column the bundle does not carry', async () => {
    const source = seedSource();
    const bundle = await exportBundle(source);
    const target = emptyTarget();
    const copy = driftedCopy();
    try {
      const res = await importBundle(target, bundle, appOn(copy)).expect(200);
      expect(res.body.status).toBe('completed');
      expect(res.body.inserted).toMatchObject({ message: 4 });
      const rows = copy
        .prepare(
          `SELECT DISTINCT legacy_channel, legacy_rank FROM messages WHERE session_id IN (
             SELECT id FROM sessions WHERE agent_id IN (?, ?))`,
        )
        .all(...target.agents.map((a) => a.id));
      expect(rows).toEqual([{ legacy_channel: '', legacy_rank: 0 }]);
    } finally {
      copy.close();
    }
  });

  it('answers a server-side failure with its cause instead of a bare 500', async () => {
    const source = seedSource();
    const bundle = await exportBundle(source);
    const copy = copyOfDb();
    copy.exec('DROP TABLE project_transfer_import_lines');
    try {
      const res = await importBundle(emptyTarget(), bundle, appOn(copy)).expect(500);
      expect(res.body).toEqual({
        error: expect.stringMatching(
          /^Import failed: SQLITE_ERROR: no such table: project_transfer_import_lines/,
        ),
        code: 'import_failed',
      });
    } finally {
      copy.close();
    }
  });
});

describe('insertValues', () => {
  const col = (name: string, type: string, notnull = 0, dflt: string | null = null, pk = 0) =>
    [name, { name, type, notnull, dflt_value: dflt, pk }] as const;

  it('drops unknown keys, keeps defaults, and fills NOT NULL columns without one', () => {
    const cols = new Map([
      col('id', 'TEXT', 1, null, 1),
      col('n', 'INTEGER', 0, null, 0),
      col('state', 'TEXT', 1, "'open'"),
      col('legacy', 'TEXT', 1),
      col('weight', 'REAL', 1),
      col('meta', 'TEXT'),
    ]);
    expect(
      insertValues(cols, { id: 'a', n: null, state: null, extra: 'x', meta: { a: true } }),
    ).toEqual({
      keys: ['id', 'n', 'legacy', 'weight', 'meta'],
      values: ['a', null, '', 0, '{"a":true}'],
    });
  });

  it('leaves an INTEGER PRIMARY KEY to fill itself', () => {
    const cols = new Map([col('id', 'INTEGER', 1, null, 1), col('v', 'BOOLEAN', 1)]);
    expect(insertValues(cols, { v: true })).toEqual({ keys: ['v'], values: [1] });
  });
});

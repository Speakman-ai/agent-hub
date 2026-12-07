/** Durable local ownership barrier and the exact export used for link retries.
 * Rows remain in place as a read-only archive; no second project is created.
 */
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type Database from 'better-sqlite3';
import { getDb } from './db.js';
import { exportProjectBundle, TRANSFER_CONTENT_TYPE } from './project-transfer.js';
import { remoteHubFetch } from './remote-hubs.js';
import type { Project, ProjectRemoteLink } from './types.js';
import type { LinkCheck } from './remote-project-link.js';

export interface LinkTransferState {
  bundleId: string;
  phase: 'waiting' | 'uploading' | 'failed' | 'imported' | 'archived';
  remoteLink: ProjectRemoteLink;
  check: LinkCheck;
  error: string | null;
}

const initialized = new WeakSet<Database.Database>();
function initialize(db: Database.Database) {
  if (initialized.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_link_transfers (
      project_id TEXT PRIMARY KEY, state TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS project_link_transfer_agents (
      agent_id TEXT PRIMARY KEY, project_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS project_link_transfer_lines (
      project_id TEXT NOT NULL, n INTEGER NOT NULL, line TEXT NOT NULL,
      PRIMARY KEY(project_id, n)
    );
  `);
  // Database barriers cover background dispatch, in-flight HTTP writes and
  // direct store callers too, including after a restart. OLD and NEW protect
  // both moving a row out of an archive and moving one into it.
  const sessionProject = (id: string) =>
    `SELECT a.project_id FROM sessions s JOIN project_link_transfer_agents a ON a.agent_id = s.agent_id WHERE s.id = ${id}`;
  const boardProject = (id: string) => `SELECT project_id FROM kanban_boards WHERE id = ${id}`;
  const cardProject = (id: string) =>
    `SELECT b.project_id FROM kanban_cards c JOIN kanban_boards b ON b.id = c.board_id WHERE c.id = ${id}`;
  const ownership: Record<string, (r: string) => string> = {
    kanban_boards: (r) => `SELECT ${r}.project_id`,
    wiki_pages: (r) => `SELECT ${r}.project_id`,
    sessions: (r) =>
      `SELECT project_id FROM project_link_transfer_agents WHERE agent_id = ${r}.agent_id`,
    messages: (r) => sessionProject(`${r}.session_id`),
    session_agents: (r) => sessionProject(`${r}.session_id`),
    session_events: (r) =>
      `SELECT a.project_id FROM messages m JOIN sessions s ON s.id = m.session_id JOIN project_link_transfer_agents a ON a.agent_id = s.agent_id WHERE m.id = ${r}.parent_id AND ${r}.parent_kind = 'message'`,
    kanban_card_comments: (r) => cardProject(`${r}.card_id`),
    kanban_card_blockers: (r) =>
      `${cardProject(`${r}.card_id`)} UNION ${cardProject(`${r}.blocked_by_card_id`)}`,
  };
  for (const table of [
    'kanban_columns',
    'kanban_cards',
    'kanban_epics',
    'kanban_phases',
    'kanban_epic_spec_items',
  ]) {
    ownership[table] = (r) => boardProject(`${r}.board_id`);
  }
  for (const [table, projectSql] of Object.entries(ownership)) {
    for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
      const refs = op === 'UPDATE' ? ['OLD', 'NEW'] : [op === 'INSERT' ? 'NEW' : 'OLD'];
      const condition = refs
        .map(
          (r) =>
            `EXISTS (SELECT 1 FROM project_link_transfers WHERE project_id IN (${projectSql(r)}) AND json_extract(state, '$.phase') <> 'waiting')`,
        )
        .join(' OR ');
      const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
      const changed =
        op === 'UPDATE'
          ? columns.map(({ name }) => `OLD."${name}" IS NOT NEW."${name}"`).join(' OR ')
          : '1';
      db.exec(`CREATE TRIGGER IF NOT EXISTS link_archive_${table}_${op}
        BEFORE ${op} ON ${table} WHEN (${condition}) AND (${changed})
        BEGIN SELECT RAISE(ABORT, 'Local project data is read-only during Hub transfer or in its archive'); END;`);
    }
  }
  initialized.add(db);
}

export function getLinkTransfer(projectId: string, db = getDb()): LinkTransferState | null {
  initialize(db);
  const row = db
    .prepare('SELECT state FROM project_link_transfers WHERE project_id = ?')
    .get(projectId) as { state: string } | undefined;
  return row ? JSON.parse(row.state) : null;
}

export function saveLinkTransfer(projectId: string, state: LinkTransferState, db = getDb()): void {
  initialize(db);
  db.prepare(
    'INSERT INTO project_link_transfers(project_id, state) VALUES (?, ?) ON CONFLICT(project_id) DO UPDATE SET state = excluded.state',
  ).run(projectId, JSON.stringify(state));
}

/** A live admission can retain the same interaction across turns and retry delays.
 * The capability stays in host closures, never on a client-supplied chat message.
 */
export type LocalProjectTurn = (() => void) & {
  readonly projectId: string;
  retain(): LocalProjectTurn | null;
};

/** Counts preparation, running exit handlers and scheduled continuations. */
const preparing = new Map<string, number>();
function retainLocalProjectTurn(projectId: string): LocalProjectTurn {
  preparing.set(projectId, (preparing.get(projectId) ?? 0) + 1);
  let live = true;
  const release = () => {
    if (!live) return;
    live = false;
    const n = (preparing.get(projectId) ?? 1) - 1;
    if (n) preparing.set(projectId, n);
    else preparing.delete(projectId);
  };
  return Object.assign(release, {
    projectId,
    retain: () => {
      if (!live) return null;
      const state = getLinkTransfer(projectId);
      if (state && state.phase !== 'waiting') return null;
      return retainLocalProjectTurn(projectId);
    },
  });
}

/** Only fresh interactions use this gate; waiting admits no new work. */
export function beginLocalProjectTurn(projectId: string): LocalProjectTurn | null {
  if (getLinkTransfer(projectId)) return null;
  return retainLocalProjectTurn(projectId);
}
export function projectHasPreparingTurn(projectId: string): boolean {
  return !!preparing.get(projectId);
}

export function startLinkTransfer(
  project: Project,
  remoteLink: ProjectRemoteLink,
  check: LinkCheck,
  db = getDb(),
): LinkTransferState {
  const state: LinkTransferState = {
    bundleId: randomUUID(),
    phase: 'waiting',
    remoteLink,
    check,
    error: null,
  };
  saveLinkTransfer(project.id, state, db);
  return state;
}

/** Synchronous idle-check callers can freeze and snapshot without yielding. */
export function snapshotLinkTransfer(
  project: Project,
  state: LinkTransferState,
  db = getDb(),
): void {
  db.transaction(() => {
    for (const agent of project.agents ?? []) {
      db.prepare(
        'INSERT INTO project_link_transfer_agents(agent_id, project_id) VALUES (?, ?) ON CONFLICT(agent_id) DO UPDATE SET project_id = excluded.project_id',
      ).run(agent.id, project.id);
    }
    const insert = db.prepare(
      'INSERT INTO project_link_transfer_lines(project_id, n, line) VALUES (?, ?, ?)',
    );
    let n = 0;
    for (const line of exportProjectBundle({ db, project, bundleId: state.bundleId })) {
      insert.run(project.id, n++, `${JSON.stringify(line)}\n`);
    }
    state.phase = 'uploading';
    saveLinkTransfer(project.id, state, db);
  })();
}

export async function uploadLinkTransfer(
  projectId: string,
  state: LinkTransferState,
  db = getDb(),
): Promise<void> {
  state.phase = 'uploading';
  state.error = null;
  saveLinkTransfer(projectId, state, db);
  const lines = db.prepare(
    'SELECT n, line FROM project_link_transfer_lines WHERE project_id = ? AND n > ? ORDER BY n LIMIT 32',
  );
  function* body() {
    let after = -1;
    for (;;) {
      const page = lines.all(projectId, after) as { n: number; line: string }[];
      if (!page.length) return;
      for (const row of page) {
        after = row.n;
        yield row.line;
      }
    }
  }
  const stream = Readable.from(body());
  try {
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      headers: { 'Content-Type': TRANSFER_CONTENT_TYPE },
      body: stream as unknown as BodyInit,
      duplex: 'half',
      signal: AbortSignal.timeout(120_000),
    };
    const response = await remoteHubFetch(
      state.remoteLink.hubUrl,
      `/api/projects/${encodeURIComponent(state.remoteLink.projectId)}/transfer/import`,
      init,
    );
    const result = (await response.json()) as { bundleId?: string; status?: string };
    if (
      !response.ok ||
      result.bundleId !== state.bundleId ||
      !['completed', 'already_imported'].includes(result.status ?? '')
    ) {
      throw new Error(
        `Hub import was not confirmed (HTTP ${response.status}). Retry to resume the saved upload.`,
      );
    }
    state.phase = 'imported';
    saveLinkTransfer(projectId, state, db);
  } catch (err) {
    state.phase = 'failed';
    state.error = err instanceof Error ? err.message : 'Upload failed';
    saveLinkTransfer(projectId, state, db);
    throw err;
  } finally {
    stream.destroy();
  }
}

/** Mounted after the gateway: only requests still targeting local data reach it. */
export function createLinkTransferBarrier(deps: {
  findProject: (id: string) => Project | null;
  findAgent: (id: string) => { project: Project } | null;
}) {
  return (
    req: import('express').Request,
    res: import('express').Response,
    next: import('express').NextFunction,
  ) => {
    const parts = req.path.split('/').filter(Boolean);
    if (parts[0] !== 'api') return next();
    if (parts[1] === 'local') {
      if (parts[2] === 'projects' && parts[4] === 'remote-link') return next();
      parts.splice(1, 1);
    }
    const db = getDb();
    let projectId: string | undefined;
    const id = parts[2] ? decodeURIComponent(parts[2]) : undefined;
    if (parts[1] === 'projects') projectId = id;
    if (parts[1] === 'agents' && id) projectId = deps.findAgent(id)?.project.id;
    if ((parts[1] === 'sessions' || parts[1] === 'messages') && id) {
      const sql =
        parts[1] === 'sessions'
          ? 'SELECT agent_id FROM sessions WHERE id = ?'
          : 'SELECT s.agent_id FROM sessions s JOIN messages m ON m.session_id = s.id WHERE m.id = ?';
      const row = db.prepare(sql).get(id) as { agent_id: string } | undefined;
      if (row) projectId = deps.findAgent(row.agent_id)?.project.id;
    }
    projectId ??= typeof req.body?.projectId === 'string' ? req.body.projectId : undefined;
    if (!projectId && typeof req.body?.agentId === 'string')
      projectId = deps.findAgent(req.body.agentId)?.project.id;
    if (!projectId || !deps.findProject(projectId)) return next();
    const state = getLinkTransfer(projectId, db);
    if (!state) return next();
    if (
      state.phase === 'archived' &&
      parts[1] === 'projects' &&
      parts.length === 3 &&
      ['PUT', 'PATCH'].includes(req.method) &&
      req.body &&
      Object.keys(req.body).every((key) =>
        ['cwd', 'workInPlace', 'askBeforeCommands'].includes(key),
      )
    )
      return next();
    const read = req.method === 'GET' || req.method === 'HEAD';
    if (read) return next();
    // Existing turns and shells must remain stoppable while waiting for idle.
    // Starting shells or sending them input still counts as new local work.
    const stopsTurn = parts.length === 4 && ['stop', 'cancel'].includes(parts[3]);
    const stopsShell =
      parts.length === 6 &&
      parts[3] === 'background-shells' &&
      (parts[5] === 'stop' || (parts[4] === 'watch' && parts[5] === 'cancel'));
    if (
      state.phase === 'waiting' &&
      req.method === 'POST' &&
      parts[1] === 'sessions' &&
      (stopsTurn || stopsShell)
    )
      return next();
    return res.status(409).json({
      code: 'project_transfer_locked',
      error:
        'Local project data is read-only while linking or archived on this computer. Resume linking in project settings.',
      bundleId: state.bundleId,
    });
  };
}

/** Durable local ownership barrier and the exact export used for link retries.
 * Rows remain in place as a read-only archive; no second project is created.
 */
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type Database from 'better-sqlite3';
import { getDb } from './db.js';
import { LOCAL_PROJECT_SUBPATHS } from '../shared/utils/settingsScopes.js';
import {
  exportProjectBundle,
  importProjectBundle,
  ndjsonLines,
  ProjectBundleImporter,
  TRANSFER_CONTENT_TYPE,
  TransferError,
  TransferHeaderSchema,
  type TransferHeader,
} from './project-transfer.js';
import { getRunnerMachine, remoteHubFetch } from './remote-hubs.js';
import type { Project, ProjectRemoteLink } from './types.js';
import type { LinkCheck } from './remote-project-link.js';

export interface LinkTransferState {
  bundleId: string;
  /** `restoring`: unlink replaced the local rows and is importing the Hub's copy. */
  phase: 'waiting' | 'uploading' | 'failed' | 'imported' | 'archived' | 'restoring';
  remoteLink: ProjectRemoteLink;
  /** Null for a restore of a project that was added from a Hub, never uploaded. */
  check: LinkCheck | null;
  error: string | null;
  /** Set once unlink starts restoring: the downloaded bundle being applied locally. */
  unlink?: { bundleId: string; header: TransferHeader };
}

/** Phases in which the barrier triggers let rows of the project change. */
const WRITABLE_PHASES = "('waiting', 'restoring')";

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
    CREATE TABLE IF NOT EXISTS project_link_runner_sessions (
      session_id TEXT PRIMARY KEY, project_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS project_link_transfer_lines (
      project_id TEXT NOT NULL, n INTEGER NOT NULL, line TEXT NOT NULL,
      PRIMARY KEY(project_id, n)
    );
    CREATE TABLE IF NOT EXISTS project_link_archived_sessions (
      session_id TEXT PRIMARY KEY, project_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS project_link_archive_enumerated (
      project_id TEXT PRIMARY KEY
    );
  `);
  db.transaction(() => {
    backfillArchivedSessions(db);
    createArchiveTriggers(db);
  })();
  initialized.add(db);
}

/**
 * Enumerates the archive of projects that took their snapshot before archived
 * sessions were recorded by id: every session of the project's transfer agents
 * that is not a runner row is pre-link history. Runs once per project; later
 * sessions on those agents are local work, not archive.
 */
function backfillArchivedSessions(db: Database.Database): void {
  const projects = db
    .prepare(
      `SELECT project_id FROM project_link_transfers
        WHERE json_extract(state, '$.phase') NOT IN ${WRITABLE_PHASES}
          AND project_id NOT IN (SELECT project_id FROM project_link_archive_enumerated)`,
    )
    .all() as { project_id: string }[];
  for (const { project_id } of projects) {
    db.prepare(
      `INSERT OR IGNORE INTO project_link_archived_sessions(session_id, project_id)
         SELECT s.id, a.project_id FROM sessions s
           JOIN project_link_transfer_agents a ON a.agent_id = s.agent_id
          WHERE a.project_id = ?
            AND s.id NOT IN (SELECT session_id FROM project_link_runner_sessions)`,
    ).run(project_id);
    db.prepare('INSERT INTO project_link_archive_enumerated(project_id) VALUES (?)').run(
      project_id,
    );
  }
}

function createArchiveTriggers(db: Database.Database): void {
  // Database barriers cover background dispatch, in-flight HTTP writes and
  // direct store callers too, including after a restart. OLD and NEW protect
  // both moving a row out of an archive and moving one into it.
  // Sessions are archive only when enumerated at snapshot time, so runner rows
  // and local sessions started after linking stay writable.
  const archivedProject = (id: string) =>
    `SELECT project_id FROM project_link_archived_sessions WHERE session_id = ${id}`;
  const boardProject = (id: string) => `SELECT project_id FROM kanban_boards WHERE id = ${id}`;
  const cardProject = (id: string) =>
    `SELECT b.project_id FROM kanban_cards c JOIN kanban_boards b ON b.id = c.board_id WHERE c.id = ${id}`;
  const ownership: Record<string, (r: string) => string> = {
    kanban_boards: (r) => `SELECT ${r}.project_id`,
    wiki_pages: (r) => `SELECT ${r}.project_id`,
    sessions: (r) => archivedProject(`${r}.id`),
    messages: (r) => archivedProject(`${r}.session_id`),
    session_agents: (r) => archivedProject(`${r}.session_id`),
    session_events: (r) =>
      `SELECT a.project_id FROM messages m JOIN project_link_archived_sessions a ON a.session_id = m.session_id WHERE m.id = ${r}.parent_id AND ${r}.parent_kind = 'message'`,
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
            `EXISTS (SELECT 1 FROM project_link_transfers WHERE project_id IN (${projectSql(r)}) AND json_extract(state, '$.phase') NOT IN ${WRITABLE_PHASES})`,
        )
        .join(' OR ');
      const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
      const changed =
        op === 'UPDATE'
          ? columns.map(({ name }) => `OLD."${name}" IS NOT NEW."${name}"`).join(' OR ')
          : '1';
      // Recreated on every start so a database from an older build gets the
      // current phase list.
      db.exec(`DROP TRIGGER IF EXISTS link_archive_${table}_${op}`);
      db.exec(`CREATE TRIGGER link_archive_${table}_${op}
        BEFORE ${op} ON ${table} WHEN (${condition}) AND (${changed})
        BEGIN SELECT RAISE(ABORT, 'Local project data is read-only during Hub transfer or in its archive'); END;`);
    }
  }
  createRunnerMarkerGuard(db);
  db.exec(`DROP TRIGGER IF EXISTS link_runner_sessions_UPDATE`);
  db.exec(`CREATE TRIGGER link_runner_sessions_UPDATE
    BEFORE UPDATE ON project_link_runner_sessions
    BEGIN SELECT RAISE(ABORT, 'Desktop runner markers are not edited'); END;`);
  // A marker left behind by a deleted row would exempt a later row reusing its id.
  db.exec(`DROP TRIGGER IF EXISTS link_runner_sessions_cleanup`);
  db.exec(`CREATE TRIGGER link_runner_sessions_cleanup AFTER DELETE ON sessions
    BEGIN DELETE FROM project_link_runner_sessions WHERE session_id = OLD.id; END;`);
  // Archived rows are deleted only while restoring; a later row reusing the id is not archive.
  db.exec(`DROP TRIGGER IF EXISTS link_archived_sessions_cleanup`);
  db.exec(`CREATE TRIGGER link_archived_sessions_cleanup AFTER DELETE ON sessions
    BEGIN DELETE FROM project_link_archived_sessions WHERE session_id = OLD.id; END;`);
}

/** Creates the link tables and runs the one-time archive enumeration. Called at startup. */
export function ensureLinkTransferSchema(db = getDb()): void {
  initialize(db);
}

export function isArchivedSession(sessionId: string, db = getDb()): boolean {
  initialize(db);
  return !!db
    .prepare('SELECT 1 FROM project_link_archived_sessions WHERE session_id = ?')
    .get(sessionId);
}

/** Session ids kept on this computer as the project's read-only pre-link archive. */
export function archivedSessionIds(projectId: string, db = getDb()): string[] {
  initialize(db);
  return (
    db
      .prepare('SELECT session_id FROM project_link_archived_sessions WHERE project_id = ?')
      .all(projectId) as { session_id: string }[]
  ).map((r) => r.session_id);
}

/**
 * A marker may only be created with its session row: marking an existing row
 * would turn archived history writable. `adoptLegacyRunnerSessions` is the one
 * exception.
 */
function createRunnerMarkerGuard(db: Database.Database): void {
  db.exec(`DROP TRIGGER IF EXISTS link_runner_sessions_INSERT`);
  db.exec(`CREATE TRIGGER link_runner_sessions_INSERT
    BEFORE INSERT ON project_link_runner_sessions
    WHEN EXISTS (SELECT 1 FROM sessions WHERE id = NEW.session_id)
    BEGIN SELECT RAISE(ABORT, 'Only a new session row can be a desktop runner row'); END;`);
}

/**
 * Marks existing rows the desktop runner created for Hub sessions before
 * runner rows carried a marker, so migrating a link made before uploads
 * existed does not upload them and they keep running. Allowed only while the
 * project has no transfer state: once one exists, its unmarked rows are
 * archive and stay read-only. Ids without a row of the project are skipped.
 */
export function adoptLegacyRunnerSessions(
  project: Pick<Project, 'id' | 'agents'>,
  sessionIds: readonly string[],
  db = getDb(),
): number {
  initialize(db);
  const agents = JSON.stringify((project.agents ?? []).map((a) => a.id));
  let adopted = 0;
  db.transaction(() => {
    if (getLinkTransfer(project.id, db))
      throw new Error('Runner rows can only be adopted before the project transfers.');
    const owned = db.prepare(
      'SELECT 1 FROM sessions WHERE id = ? AND agent_id IN (SELECT value FROM json_each(?))',
    );
    const insert = db.prepare(
      'INSERT OR IGNORE INTO project_link_runner_sessions(session_id, project_id) VALUES (?, ?)',
    );
    db.exec('DROP TRIGGER IF EXISTS link_runner_sessions_INSERT');
    for (const id of sessionIds) {
      if (owned.get(id, agents)) adopted += insert.run(id, project.id).changes;
    }
    createRunnerMarkerGuard(db);
  })();
  return adopted;
}

/** Session ids of the project's desktop runner rows. */
export function runnerSessionIds(projectId: string, db = getDb()): string[] {
  initialize(db);
  return (
    db
      .prepare('SELECT session_id FROM project_link_runner_sessions WHERE project_id = ?')
      .all(projectId) as { session_id: string }[]
  ).map((r) => r.session_id);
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

/**
 * Creates the local row the desktop runner runs a Hub session in, marked as
 * runner execution state so an uploaded project's archive barrier lets it
 * start and run turns while the archived history stays read-only.
 */
export function createRunnerSessionRow(
  projectId: string,
  sessionId: string,
  insert: () => void,
  db = getDb(),
): void {
  initialize(db);
  db.transaction(() => {
    db.prepare(
      'INSERT INTO project_link_runner_sessions(session_id, project_id) VALUES (?, ?)',
    ).run(sessionId, projectId);
    insert();
  })();
}

/**
 * A session this computer owns in a linked project: neither the pre-link
 * archive nor a runner row of a Hub session. A session id with no row yet
 * counts, since the first turn of a new session may create it.
 */
function isLocalSession(sessionId: string, db = getDb()): boolean {
  initialize(db);
  return (
    !isArchivedSession(sessionId, db) &&
    !db.prepare('SELECT 1 FROM project_link_runner_sessions WHERE session_id = ?').get(sessionId)
  );
}

export function isRunnerSession(projectId: string, sessionId: string, db = getDb()): boolean {
  initialize(db);
  return !!db
    .prepare('SELECT 1 FROM project_link_runner_sessions WHERE session_id = ? AND project_id = ?')
    .get(sessionId, projectId);
}

const runnerRowStmts = new WeakMap<Database.Database, Database.Statement>();

/**
 * Whether this local row is the copy the desktop runner runs a Hub session's
 * turns in, in any project. The session itself lives on the Hub.
 */
export function isRunnerSessionRow(sessionId: string, db = getDb()): boolean {
  // Called for every live event in the desktop app, so the statement is reused.
  let stmt = runnerRowStmts.get(db);
  if (!stmt) {
    initialize(db);
    stmt = db.prepare('SELECT 1 FROM project_link_runner_sessions WHERE session_id = ?');
    runnerRowStmts.set(db, stmt);
  }
  return !!stmt.get(sessionId);
}

/** The linked local project a desktop runner row runs for, or null when it is not one. */
export function runnerSessionProjectId(sessionId: string, db = getDb()): string | null {
  initialize(db);
  const row = db
    .prepare('SELECT project_id FROM project_link_runner_sessions WHERE session_id = ?')
    .get(sessionId) as { project_id: string } | undefined;
  return row?.project_id ?? null;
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
// The same admissions per session, so a session's Finalize move can tell
// that a turn was admitted and has not ended, before its process exists.
const preparingSessions = new Map<string, number>();

/** Whether a turn admitted in this session (preparing, running or continuing) has not ended. */
export function sessionHasAdmittedTurn(sessionId: string): boolean {
  return !!preparingSessions.get(sessionId);
}

/** Identifies a turn the desktop runner is running for a Hub session. */
export interface LocalTurnOrigin {
  sessionId: string;
  /** The runner holds the Hub's prompt for this session (set per turn, cleared when it settles). */
  hubRunnerTurn: boolean;
}

/**
 * Phases in which a desktop runner turn in a runner row may start. The upload
 * is the snapshot stored before these phases, and runner rows are neither in
 * it nor under the archive barrier, so a failed or unconfirmed upload does
 * not hold up Hub sessions this computer runs. A new turn still waits out an
 * upload in flight; one already running continues through it.
 */
const RUNNER_TURN_PHASES: ReadonlySet<LinkTransferState['phase']> = new Set([
  'failed',
  'imported',
  'archived',
]);

/** Phases in which REST writes to a runner row pass the barrier. */
const RUNNER_REQUEST_PHASES: ReadonlySet<LinkTransferState['phase']> = new Set([
  ...RUNNER_TURN_PHASES,
  'uploading',
]);

/**
 * Whether a turn may run with this transfer state. Without a state every turn
 * may; once the snapshot is taken only runner turns in runner rows may, and,
 * after the link is archived, turns in local sessions outside the archive.
 */
function admits(projectId: string, origin: LocalTurnOrigin | null, fresh: boolean): boolean {
  const state = getLinkTransfer(projectId);
  if (!state) return true;
  if (!fresh && state.phase === 'waiting') return true;
  if (
    state.phase === 'archived' &&
    origin &&
    !origin.hubRunnerTurn &&
    isLocalSession(origin.sessionId)
  )
    return true;
  const runnerPhase =
    RUNNER_TURN_PHASES.has(state.phase) || (!fresh && state.phase === 'uploading');
  return runnerPhase && !!origin?.hubRunnerTurn && isRunnerSession(projectId, origin.sessionId);
}

/**
 * Why a turn of this project was refused, for the person who sent it. Names
 * the saved upload error while the move to the Hub is failing.
 */
export function localProjectTurnRefusal(projectId: string): string {
  const state = getLinkTransfer(projectId);
  if (state?.phase === 'failed' || (state?.phase === 'uploading' && state.error)) {
    const cause = state.error ? ` Last error: ${state.error}` : '';
    return `Local work in this session is paused: moving this project's data to its Hub failed, and this session's history is part of that upload. The desktop app retries every few minutes.${cause}`;
  }
  if (state?.phase === 'archived')
    return 'This session is part of the read-only archive kept on this computer after the project moved to its Hub. Continue it on the Hub.';
  return 'Local work is paused while this project transfers to its Hub, or belongs to its read-only archive.';
}

function retainLocalProjectTurn(
  projectId: string,
  origin: LocalTurnOrigin | null,
): LocalProjectTurn {
  preparing.set(projectId, (preparing.get(projectId) ?? 0) + 1);
  const sessionId = origin?.sessionId ?? null;
  if (sessionId) preparingSessions.set(sessionId, (preparingSessions.get(sessionId) ?? 0) + 1);
  let live = true;
  const release = () => {
    if (!live) return;
    live = false;
    const n = (preparing.get(projectId) ?? 1) - 1;
    if (n) preparing.set(projectId, n);
    else preparing.delete(projectId);
    if (sessionId) {
      const m = (preparingSessions.get(sessionId) ?? 1) - 1;
      if (m) preparingSessions.set(sessionId, m);
      else preparingSessions.delete(sessionId);
    }
  };
  return Object.assign(release, {
    projectId,
    retain: () => {
      if (!live) return null;
      if (!admits(projectId, origin, false)) return null;
      return retainLocalProjectTurn(projectId, origin);
    },
  });
}

/**
 * Only fresh interactions use this gate; waiting admits no new work. An
 * archived (uploaded) project admits only desktop runner turns in runner rows.
 */
export function beginLocalProjectTurn(
  projectId: string,
  origin: LocalTurnOrigin | null = null,
): LocalProjectTurn | null {
  if (!admits(projectId, origin, true)) return null;
  return retainLocalProjectTurn(projectId, origin);
}
/** Projects whose unlink is running in this process. */
const unlinking = new Set<string>();
export function markProjectUnlinking(projectId: string): () => void {
  unlinking.add(projectId);
  return () => unlinking.delete(projectId);
}

/**
 * Why the desktop runner may not start work for this project now, or null.
 * Unlinking replaces the project's session rows, so no runner turn, terminal
 * or review may begin from the moment unlink starts until it ends, and none
 * after a restart while a restore is still pending.
 */
export function runnerAdmissionClosed(projectId: string): string | null {
  if (unlinking.has(projectId) || getLinkTransfer(projectId)?.phase === 'restoring')
    return 'This project is being unlinked from its Hub on this computer. Try again on the Hub.';
  return null;
}

let runnerBusySessions: () => string[] = () => [];
/** The desktop runner's sessions with a turn preparing or running, from accept to end. */
export function setRunnerBusySessions(fn: () => string[]): void {
  runnerBusySessions = fn;
}
export function runnerBusySessionIds(): string[] {
  return runnerBusySessions();
}

export function projectHasPreparingTurn(projectId: string): boolean {
  return !!preparing.get(projectId);
}

export function startLinkTransfer(
  project: Project,
  remoteLink: ProjectRemoteLink,
  check: LinkCheck | null,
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
    // Runner rows are Hub sessions already: uploading them would copy them.
    const excludeSessionIds = runnerSessionIds(project.id, db);
    // The exported sessions become the read-only archive, enumerated by id so
    // sessions started on these agents after linking stay local and writable.
    const agentIds = JSON.stringify((project.agents ?? []).map((a) => a.id));
    db.prepare(
      `INSERT OR IGNORE INTO project_link_archived_sessions(session_id, project_id)
         SELECT id, ? FROM sessions
          WHERE agent_id IN (SELECT value FROM json_each(?))
            AND id NOT IN (SELECT value FROM json_each(?))`,
    ).run(project.id, agentIds, JSON.stringify(excludeSessionIds));
    db.prepare('INSERT OR IGNORE INTO project_link_archive_enumerated(project_id) VALUES (?)').run(
      project.id,
    );
    for (const line of exportProjectBundle({
      db,
      project,
      bundleId: state.bundleId,
      excludeSessionIds,
    })) {
      insert.run(project.id, n++, `${JSON.stringify(line)}\n`);
    }
    state.phase = 'uploading';
    saveLinkTransfer(project.id, state, db);
  })();
}

/**
 * Names this computer's runner so the Hub lists the uploaded sessions under
 * Local for it. A Hub that predates the parameter ignores it.
 */
export function transferImportQuery(
  machine: { machineId: string; machineName: string } | null,
): string {
  if (!machine) return '';
  const params = new URLSearchParams({ runnerMachineId: machine.machineId });
  if (machine.machineName) params.set('runnerMachineName', machine.machineName);
  return `?${params.toString()}`;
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
  let stream: Readable | null = null;
  try {
    const query = transferImportQuery(await getRunnerMachine(state.remoteLink.hubUrl));
    stream = Readable.from(body());
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      headers: { 'Content-Type': TRANSFER_CONTENT_TYPE },
      body: stream as unknown as BodyInit,
      duplex: 'half',
      signal: AbortSignal.timeout(120_000),
    };
    const response = await remoteHubFetch(
      state.remoteLink.hubUrl,
      `/api/projects/${encodeURIComponent(state.remoteLink.projectId)}/transfer/import${query}`,
      init,
    );
    const result = (await response.json().catch(() => ({}))) as {
      bundleId?: string;
      status?: string;
      error?: unknown;
    };
    if (
      !response.ok ||
      result.bundleId !== state.bundleId ||
      !['completed', 'already_imported'].includes(result.status ?? '')
    ) {
      const reason = typeof result.error === 'string' ? ` ${result.error}` : '';
      throw new Error(
        `Hub import was not confirmed (HTTP ${response.status}).${reason} Retry to resume the saved upload.`,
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
    stream?.destroy();
  }
}

/** Agent-level creates allowed in an archived project: new local sessions and their folders. */
const AGENT_SESSION_CREATES = new Set(['sessions', 'session-folders']);

/** Mounted after the gateway: only requests still targeting local data reach it. */
const PERSONAL_PROJECT_PATHS = new Set(['project-groups']);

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
    // A group label is the caller's own switcher layout, not project data: it
    // is neither in the transfer bundle nor under the archive triggers.
    if (parts[1] === 'me' && PERSONAL_PROJECT_PATHS.has(parts[2])) return next();
    if (parts[1] === 'local') {
      if (parts[2] === 'projects' && parts[4] === 'remote-link') return next();
      parts.splice(1, 1);
    }
    const db = getDb();
    let projectId: string | undefined;
    const id = parts[2] ? decodeURIComponent(parts[2]) : undefined;
    /** The existing session a sessions or messages path writes to. */
    let sessionId: string | undefined;
    if (parts[1] === 'projects') projectId = id;
    if (parts[1] === 'agents' && id) projectId = deps.findAgent(id)?.project.id;
    if ((parts[1] === 'sessions' || parts[1] === 'messages') && id) {
      const sql =
        parts[1] === 'sessions'
          ? 'SELECT id, agent_id FROM sessions WHERE id = ?'
          : 'SELECT s.id, s.agent_id FROM sessions s JOIN messages m ON m.session_id = s.id WHERE m.id = ?';
      const row = db.prepare(sql).get(id) as { id: string; agent_id: string } | undefined;
      if (row) {
        projectId = deps.findAgent(row.agent_id)?.project.id;
        sessionId = row.id;
      }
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
        ['cwd', 'workInPlace', 'askBeforeCommands', 'syncDefaultBranch'].includes(key),
      )
    )
      return next();
    if (
      state.phase === 'archived' &&
      parts[1] === 'projects' &&
      parts.length === 4 &&
      LOCAL_PROJECT_SUBPATHS.has(parts[3])
    )
      return next();
    const read = req.method === 'GET' || req.method === 'HEAD';
    if (read) return next();
    // A runner row is a Hub session this computer runs: it is neither in the
    // upload nor under the archive triggers, so its own writes (background
    // shells, pollers, artifacts) go through whenever its turns may run.
    if (
      parts[1] === 'sessions' &&
      id &&
      RUNNER_REQUEST_PHASES.has(state.phase) &&
      !unlinking.has(projectId) &&
      isRunnerSession(projectId, id, db)
    )
      return next();
    // After the link is archived the project's local agents start and run
    // sessions that live only here; only the enumerated pre-link archive is
    // read-only. Board, wiki and settings writes stay refused.
    if (state.phase === 'archived') {
      // Archiving a session of the pre-link archive drops this computer's copy
      // from the archive; the Hub keeps the uploaded copy, and unlink restores
      // from there. The archive protects the row until the route soft deletes
      // it, in the same transaction, so a failed or abandoned archive leaves
      // it protected.
      if (
        req.method === 'DELETE' &&
        parts[1] === 'sessions' &&
        parts.length === 3 &&
        sessionId &&
        isArchivedSession(sessionId, db)
      ) {
        const id = sessionId;
        res.locals[ARCHIVED_SESSION_SOFT_DELETE] = (softDelete: () => void) =>
          db.transaction(() => {
            db.prepare('DELETE FROM project_link_archived_sessions WHERE session_id = ?').run(id);
            softDelete();
          })();
        return next();
      }
      const createsOnAgent =
        parts[1] === 'agents' &&
        parts.length === 4 &&
        req.method === 'POST' &&
        AGENT_SESSION_CREATES.has(parts[3]);
      if (createsOnAgent) return next();
      // A Session forward card pressed in a Local session starts a new local
      // session the same way (the gateway sends one pressed in a Hub session to
      // the Hub). The route refuses the one dispatch that writes the board: an
      // epic card's worker.
      const dispatchesSession =
        parts[1] === 'projects' &&
        parts.length === 5 &&
        parts[3] === 'sessions' &&
        parts[4] === 'dispatch' &&
        req.method === 'POST';
      if (dispatchesSession) return next();
      if (sessionId && isLocalSession(sessionId, db)) return next();
    }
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
        state.phase === 'archived'
          ? 'This project moved to its Hub. Its board, wiki, settings and the sessions from before the move are a read-only archive on this computer; edit them on the Hub.'
          : 'Local project data is read-only while this project moves to its Hub. Resume linking in project settings.',
      bundleId: state.bundleId,
    });
  };
}

/**
 * `res.locals` key the barrier sets on the archive request of a pre-link
 * archive session: a wrapper that runs the route's soft delete together with
 * releasing the row from the archive.
 */
export const ARCHIVED_SESSION_SOFT_DELETE = 'archivedSessionSoftDelete';

export type ArchivedSessionSoftDelete = (softDelete: () => void) => void;

// ── unlink: download the Hub's copy and restore local ownership ───────────

export interface RestoreContext {
  db: Database.Database;
  project: Project;
  /** Stands in for authors the bundle names that are unknown on this computer. */
  importingUserId: string | null;
  userExists: (userId: string) => boolean;
}

function importerFor(ctx: RestoreContext): ProjectBundleImporter {
  return new ProjectBundleImporter({
    db: ctx.db,
    project: ctx.project,
    importingUserId: ctx.importingUserId,
    userExists: ctx.userExists,
  });
}

/**
 * Streams the Hub project's export into this computer's import staging. Writes
 * no project row: the bundle is applied only by `restoreDownloadedBundle`.
 * Resolves with the header once every row and the end line arrived.
 */
export async function stageHubDownload(
  ctx: RestoreContext,
  remoteLink: ProjectRemoteLink,
  bundleId: string,
): Promise<TransferHeader> {
  const response = await remoteHubFetch(
    remoteLink.hubUrl,
    `/api/projects/${encodeURIComponent(remoteLink.projectId)}/transfer/export?bundleId=${encodeURIComponent(bundleId)}`,
    { method: 'GET', signal: AbortSignal.timeout(300_000) },
  );
  if (!response.ok || !response.body) {
    response.body?.cancel().catch(() => {});
    throw new Error(`The Hub did not send its export (HTTP ${response.status}).`);
  }
  // The end line is held back so the shared importer validates and stages
  // every row without applying any: local rows change only in beginRestore.
  let header: TransferHeader | null = null;
  let end: { lines: number; lineNo: number } | null = null;
  let lineNo = 0;
  async function* rows() {
    const source = response.body as unknown as AsyncIterable<Buffer>;
    for await (const raw of ndjsonLines(source, 64 * 1024 * 1024)) {
      lineNo++;
      if (!header) {
        const h = TransferHeaderSchema.safeParse(JSON.parse(raw));
        if (!h.success || h.data.bundleId !== bundleId)
          throw new TransferError('The Hub export did not start with this download’s header.', 502);
        header = h.data as TransferHeader;
      } else if (raw.includes('"end"')) {
        const parsed = JSON.parse(raw) as { type?: string; lines?: number };
        if (parsed.type === 'end') {
          end = { lines: Number(parsed.lines), lineNo };
          continue;
        }
      }
      yield raw;
    }
  }
  const staged = await importProjectBundle(ctx, rows());
  if (!header || staged.status !== 'in_progress') {
    throw new Error('The Hub export could not be staged on this computer.');
  }
  if (!end) throw new Error('The Hub export was cut short. Retry the unlink.');
  const finalHeader: TransferHeader = header;
  const ended: { lines: number; lineNo: number } = end;
  const importer = importerFor(ctx);
  importer.begin(finalHeader);
  importer.recordEnd(ended.lines, ended.lineNo);
  const progress = importer.progress();
  if (progress.missing == null || progress.missing.length)
    throw new Error('The Hub export was cut short. Retry the unlink.');
  return finalHeader;
}

/** Drops a download that never reached the restore step. */
export function discardHubDownload(projectId: string, bundleId: string, db = getDb()): void {
  db.prepare(
    'DELETE FROM project_transfer_import_lines WHERE project_id = ? AND bundle_id = ?',
  ).run(projectId, bundleId);
  db.prepare(
    "DELETE FROM project_transfer_imports WHERE project_id = ? AND bundle_id = ? AND status = 'receiving'",
  ).run(projectId, bundleId);
}

/** Agents whose sessions are this project's rows, including ones recorded at link time. */
function projectAgentIds(project: Project, db: Database.Database): string[] {
  const ids = new Set((project.agents ?? []).map((a) => a.id));
  const mapped = db
    .prepare('SELECT agent_id FROM project_link_transfer_agents WHERE project_id = ?')
    .all(project.id) as { agent_id: string }[];
  for (const row of mapped) ids.add(row.agent_id);
  return [...ids];
}

/**
 * Atomically switches the project to `restoring` and removes the local rows
 * the Hub has a copy of: the read-only archive from linking, and the rows the
 * desktop runner kept for Hub sessions. The Hub's copy replaces them, so
 * nothing exists twice. Local sessions started after linking are kept.
 * `stillIdle` runs inside the transaction; returning false aborts it.
 */
export function beginRestore(
  ctx: RestoreContext,
  remoteLink: ProjectRemoteLink,
  unlink: { bundleId: string; header: TransferHeader },
  stillIdle: () => boolean,
): LinkTransferState | null {
  const { db, project } = ctx;
  initialize(db);
  return db.transaction(() => {
    if (!stillIdle()) return null;
    const existing = getLinkTransfer(project.id, db);
    const state: LinkTransferState = existing
      ? { ...existing, phase: 'restoring', error: null, unlink }
      : {
          bundleId: unlink.bundleId,
          phase: 'restoring',
          remoteLink,
          check: null,
          error: null,
          unlink,
        };
    saveLinkTransfer(project.id, state, db);
    // Replaced: the archive, runner rows, and any row of the project's agents
    // that is a session of the download (a runner row from before markers).
    // Local sessions started after linking are on no Hub, so they stay.
    const replaced = `SELECT session_id FROM project_link_archived_sessions WHERE project_id = :project
      UNION SELECT session_id FROM project_link_runner_sessions WHERE project_id = :project
      UNION SELECT s.id FROM sessions s
        JOIN project_transfer_import_lines l
          ON l.project_id = :project AND l.bundle_id = :bundle
         AND json_extract(l.line, '$.type') = 'session'
         AND json_extract(l.line, '$.row.id') = s.id
       WHERE s.agent_id IN (SELECT value FROM json_each(:agents))`;
    const params = {
      project: project.id,
      bundle: unlink.bundleId,
      agents: JSON.stringify(projectAgentIds(project, db)),
    };
    db.prepare(
      `DELETE FROM session_events WHERE parent_kind = 'message' AND parent_id IN (
         SELECT id FROM messages WHERE session_id IN (${replaced}))`,
    ).run(params);
    db.prepare(`DELETE FROM sessions WHERE id IN (${replaced})`).run(params);
    db.prepare('DELETE FROM project_link_runner_sessions WHERE project_id = ?').run(project.id);
    db.prepare('DELETE FROM kanban_boards WHERE project_id = ?').run(project.id);
    db.prepare('DELETE FROM wiki_pages WHERE project_id = ?').run(project.id);
    db.prepare('DELETE FROM wiki_embeddings WHERE project_id = ?').run(project.id);
    return state;
  })();
}

/**
 * Applies the staged download, resuming after the last applied chunk on a
 * retry. Returns once the bundle is completely in the local project.
 */
export async function restoreDownloadedBundle(
  ctx: RestoreContext,
  state: LinkTransferState,
): Promise<void> {
  if (!state.unlink) throw new Error('No download to restore.');
  const importer = importerFor(ctx);
  if (!importer.begin(state.unlink.header)) return;
  // apply() returns false when another request is applying the same bundle.
  await importer.apply(500);
  const done = ctx.db
    .prepare('SELECT status FROM project_transfer_imports WHERE project_id = ? AND bundle_id = ?')
    .get(ctx.project.id, state.unlink.bundleId) as { status: string } | undefined;
  if (done?.status !== 'completed') throw new Error('The download is still being applied.');
}

/** Releases every barrier of the project once local ownership is saved. */
export function clearLinkTransfer(projectId: string, db = getDb()): void {
  initialize(db);
  db.transaction(() => {
    db.prepare('DELETE FROM project_link_transfer_lines WHERE project_id = ?').run(projectId);
    db.prepare('DELETE FROM project_link_transfer_agents WHERE project_id = ?').run(projectId);
    db.prepare('DELETE FROM project_link_runner_sessions WHERE project_id = ?').run(projectId);
    db.prepare('DELETE FROM project_link_archived_sessions WHERE project_id = ?').run(projectId);
    db.prepare('DELETE FROM project_link_archive_enumerated WHERE project_id = ?').run(projectId);
    db.prepare('DELETE FROM project_link_transfers WHERE project_id = ?').run(projectId);
  })();
}

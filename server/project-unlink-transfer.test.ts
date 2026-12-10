import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { getDb, getStmts } from './db.js';
import {
  linkLocalProject,
  localLinkBusySessions,
  unlinkLocalProject,
  unlinkWithDownload,
} from './remote-project-link.js';
import Database from 'better-sqlite3';
import { initDb } from './db.js';
import {
  beginLocalProjectTurn,
  beginRestore,
  clearLinkTransfer,
  createRunnerSessionRow,
  getLinkTransfer,
  runnerAdmissionClosed,
  setRunnerBusySessions,
} from './project-link-transfer.js';
import {
  clearDesktopRunnerSystemPrompt,
  desktopRunnerSystemPromptFor,
  setDesktopRunnerSystemPrompt,
} from './desktop-runner/turn-context.js';
import {
  createLocalRunnerHost,
  DESKTOP_RUNNER_IPC_IN,
  type HostOutboundMessage,
  type HostProject,
  type HostSessionRow,
  type LocalRunnerHostDeps,
} from './desktop-runner/local-host.js';
import { exportProjectBundle, importProjectBundle } from './project-transfer.js';
import { setRemoteHubBridge, type RemoteHubBridge } from './remote-hubs.js';
import type { Project } from './types.js';

let project: Project;
let target: Project;
let dir: string;
let bridge: RemoteHubBridge;
let mode: string | undefined;
let sessionId: string;
let cardId: string;
let wikiId: string;
const saveProjects = vi.fn();
const uploads: string[] = [];
let upload: (body: string) => Promise<Response>;
const db = getDb();
const hub = { id: 'hub', url: 'https://hub.test', status: 'ok' };
const input = () => ({ project, hubId: hub.id, remoteProjectId: target.id });
const link = () => linkLocalProject({ saveProjects }, input());
let busy: string[] = [];
const exports: string[] = [];
let exportResponse: (url: URL) => Response;
const unlink = () =>
  unlinkWithDownload(
    { saveProjects, busySessionIds: () => busy },
    { project, importingUserId: null, userExists: () => false },
  );

function hubExport(url: URL): Response {
  const bundleId = url.searchParams.get('bundleId') ?? undefined;
  const body = [...exportProjectBundle({ db, project: target, bundleId })]
    .map((line) => `${JSON.stringify(line)}\n`)
    .join('');
  return new Response(body, { headers: { 'Content-Type': 'application/x-ndjson' } });
}

const count = (sql: string, ...args: unknown[]) =>
  (db.prepare(sql).get(...args) as { n: number }).n;

async function importOnHub(body: string) {
  async function* lines() {
    yield* body.trim().split('\n');
  }
  const result = await importProjectBundle(
    { db, project: target, importingUserId: null, userExists: () => false },
    lines(),
  );
  return Response.json(result);
}

beforeEach(() => {
  mode = process.env.AGENT_HUB_MODE;
  process.env.AGENT_HUB_MODE = 'local';
  dir = mkdtempSync(`${tmpdir()}/project-upload-`);
  const id = `local-${randomUUID()}`;
  project = {
    id,
    name: 'Local',
    cwd: dir,
    ahw: dir,
    workInPlace: true,
    agents: [{ id: `${id}-dev`, name: 'Dev', role: 'dev' }],
  } as unknown as Project;
  target = {
    id: `remote-${randomUUID()}`,
    name: 'Hub',
    agents: [{ id: `${id}-hub-dev`, name: 'Dev', role: 'dev' }],
  } as unknown as Project;
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', `${hub.url}/git/${target.id}.git`], { cwd: dir });
  bridge = setRemoteHubBridge({
    available: () => true,
    request: (async (op: string) =>
      op === 'list' ? [hub] : { key: 'test-key', hubId: hub.id }) as RemoteHubBridge['request'],
  });
  uploads.length = 0;
  exports.length = 0;
  busy = [];
  upload = importOnHub;
  exportResponse = hubExport;
  saveProjects.mockReset();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/api/projects'))
        return Response.json([{ id: target.id, name: target.name }]);
      if (url.endsWith('/git-host')) return Response.json({ enabled: true, repoExists: true });
      if (url.includes('/transfer/export')) {
        expect(url).toContain(`/api/projects/${target.id}/transfer/export`);
        exports.push(url);
        return exportResponse(new URL(url));
      }
      if (url.endsWith('/transfer/import')) {
        let body = '';
        for await (const chunk of init.body as unknown as AsyncIterable<string>) body += chunk;
        uploads.push(body);
        return upload(body);
      }
      return new Response('', { status: 404 });
    }),
  );
  sessionId = randomUUID();
  cardId = randomUUID();
  wikiId = randomUUID();
  const board = randomUUID(),
    column = randomUUID(),
    epic = randomUUID();
  db.prepare(
    "INSERT INTO kanban_boards(id, project_id, name, card_prefix) VALUES (?, ?, 'Board', 'LT')",
  ).run(board, id);
  db.prepare(
    "INSERT INTO kanban_columns(id, board_id, name, position, color) VALUES (?, ?, 'To Do', 0, '#fff')",
  ).run(column, board);
  db.prepare(
    "INSERT INTO kanban_epics(id, board_id, name, description, state, color, position) VALUES (?, ?, 'Epic', '', 'not_started', '#fff', 0)",
  ).run(epic, board);
  db.prepare(
    "INSERT INTO kanban_cards(id, board_id, column_id, title, description, priority, position, epic_id) VALUES (?, ?, ?, 'Card', 'original', 'medium', 0, ?)",
  ).run(cardId, board, column, epic);
  db.prepare(
    "INSERT INTO wiki_pages(id, project_id, slug, title, content, category) VALUES (?, ?, 'page', 'Page', 'original', 'general')",
  ).run(wikiId, id);
  getStmts().createSession.run(
    sessionId,
    project.agents[0].id,
    'Session',
    'claude-code',
    'auto',
    0,
    0,
    1,
  );
  db.prepare(
    "INSERT INTO messages(id, session_id, role, content) VALUES (?, ?, 'user', 'original')",
  ).run(randomUUID(), sessionId);
});

afterEach(() => {
  setRunnerBusySessions(() => []);
  setRemoteHubBridge(bridge);
  vi.unstubAllGlobals();
  if (mode === undefined) delete process.env.AGENT_HUB_MODE;
  else process.env.AGENT_HUB_MODE = mode;
  rmSync(dir, { recursive: true, force: true });
});

const localAgent = () => project.agents[0].id;
const hubCounts = () => ({
  wiki: count('SELECT COUNT(*) n FROM wiki_pages WHERE project_id = ?', target.id),
  cards: count(
    'SELECT COUNT(*) n FROM kanban_cards c JOIN kanban_boards b ON b.id = c.board_id WHERE b.project_id = ?',
    target.id,
  ),
  sessions: count('SELECT COUNT(*) n FROM sessions WHERE agent_id = ?', target.agents[0].id),
});

/** Work done on the Hub after linking, which the download must bring back. */
function changeOnHub() {
  db.prepare(
    "INSERT INTO wiki_pages(id, project_id, slug, title, content, category) VALUES (?, ?, 'hub-page', 'Hub page', 'written on the Hub', 'general')",
  ).run(randomUUID(), target.id);
  db.prepare(
    "UPDATE kanban_cards SET description = 'edited on the Hub' WHERE board_id IN (SELECT id FROM kanban_boards WHERE project_id = ?)",
  ).run(target.id);
}

describe('unlink with download', () => {
  it('downloads the Hub copy, replaces the archive without duplicates and returns local ownership', async () => {
    await link();
    changeOnHub();
    const before = hubCounts();
    saveProjects.mockClear();

    await unlink();

    expect(project.remoteLink).toBeUndefined();
    expect(project.cwd).toBe(dir);
    expect(saveProjects).toHaveBeenCalledTimes(1);
    expect(getLinkTransfer(project.id)).toBeNull();
    expect(exports).toHaveLength(1);
    // The archived originals are gone; the Hub's current copy replaced them once.
    expect(count('SELECT COUNT(*) n FROM wiki_pages WHERE id = ?', wikiId)).toBe(0);
    expect(count('SELECT COUNT(*) n FROM sessions WHERE id = ?', sessionId)).toBe(0);
    expect(
      db
        .prepare('SELECT slug, content FROM wiki_pages WHERE project_id = ? ORDER BY slug')
        .all(project.id),
    ).toEqual([
      { slug: 'hub-page', content: 'written on the Hub' },
      { slug: 'page', content: 'original' },
    ]);
    expect(
      db
        .prepare(
          'SELECT c.description FROM kanban_cards c JOIN kanban_boards b ON b.id = c.board_id WHERE b.project_id = ?',
        )
        .all(project.id),
    ).toEqual([{ description: 'edited on the Hub' }]);
    expect(count('SELECT COUNT(*) n FROM sessions WHERE agent_id = ?', localAgent())).toBe(1);
    expect(
      count(
        'SELECT COUNT(*) n FROM messages m JOIN sessions s ON s.id = m.session_id WHERE s.agent_id = ?',
        localAgent(),
      ),
    ).toBe(1);
    // The Hub keeps everything.
    expect(hubCounts()).toEqual(before);
    // Local writes and turns work again; downloaded history is not running work.
    expect(localLinkBusySessions(project)).toEqual([]);
    const turn = beginLocalProjectTurn(project.id);
    expect(turn).not.toBeNull();
    turn!();
    db.prepare("UPDATE wiki_pages SET content = 'local again' WHERE project_id = ?").run(
      project.id,
    );
  });

  it('leaves the project linked with its archive intact when the Hub export fails', async () => {
    await link();
    const remoteLink = project.remoteLink;
    saveProjects.mockClear();
    exportResponse = () => Response.json({ error: 'boom' }, { status: 500 });
    await expect(unlink()).rejects.toMatchObject({ code: 'download_failed' });

    const cut = (url: URL) => {
      const lines = hubExport(url);
      return lines.text().then((t) => new Response(t.split('\n').slice(0, -2).join('\n')));
    };
    exportResponse = cut as unknown as (url: URL) => Response;
    await expect(unlink()).rejects.toMatchObject({ code: 'download_failed' });

    expect(project.remoteLink).toEqual(remoteLink);
    expect(saveProjects).not.toHaveBeenCalled();
    expect(getLinkTransfer(project.id)?.phase).toBe('archived');
    expect(count('SELECT COUNT(*) n FROM wiki_pages WHERE id = ?', wikiId)).toBe(1);
    expect(beginLocalProjectTurn(project.id)).toBeNull();
    expect(
      count(
        'SELECT COUNT(*) n FROM project_transfer_import_lines WHERE project_id = ?',
        project.id,
      ),
    ).toBe(0);

    exportResponse = hubExport;
    await unlink();
    expect(project.remoteLink).toBeUndefined();
    expect(count('SELECT COUNT(*) n FROM wiki_pages WHERE project_id = ?', project.id)).toBe(1);
  });

  it('resumes the saved download after a failure once local rows were replaced, without duplicating', async () => {
    await link();
    changeOnHub();
    saveProjects.mockReset();
    saveProjects.mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    await expect(unlink()).rejects.toThrow('disk full');
    expect(project.remoteLink).toMatchObject({ gateway: true });
    expect(getLinkTransfer(project.id)).toMatchObject({ phase: 'restoring', error: 'disk full' });
    // Still linked: local work stays paused while restoring.
    expect(beginLocalProjectTurn(project.id)).toBeNull();
    await expect(link()).rejects.toMatchObject({ code: 'unlink_in_progress' });

    await unlink();
    expect(exports).toHaveLength(1);
    expect(project.remoteLink).toBeUndefined();
    expect(getLinkTransfer(project.id)).toBeNull();
    expect(count('SELECT COUNT(*) n FROM wiki_pages WHERE project_id = ?', project.id)).toBe(2);
    expect(count('SELECT COUNT(*) n FROM sessions WHERE agent_id = ?', localAgent())).toBe(1);
  });

  it('finishes cleanup when the project was saved unlinked before the transfer state was cleared', async () => {
    await link();
    saveProjects.mockReset();
    saveProjects.mockImplementationOnce(() => {
      throw new Error('crash');
    });
    await expect(unlink()).rejects.toThrow('crash');
    // As if the process died right after writing projects.json.
    delete project.remoteLink;
    await unlink();
    expect(getLinkTransfer(project.id)).toBeNull();
    expect(exports).toHaveLength(1);
  });

  it('waits for a session mid-turn on this computer and leaves Hub sessions untouched', async () => {
    await link();
    const before = hubCounts();
    busy = ['runner-session'];
    await expect(unlink()).rejects.toMatchObject({
      code: 'sessions_running',
      details: { busySessionIds: ['runner-session'] },
    });
    expect(exports).toHaveLength(0);
    expect(project.remoteLink).toMatchObject({ gateway: true });
    expect(getLinkTransfer(project.id)?.phase).toBe('archived');
    expect(hubCounts()).toEqual(before);
    busy = [];
    await unlink();
    expect(project.remoteLink).toBeUndefined();
  });

  it('unlinks a project added from a Hub, replacing runner rows for Hub sessions with the download', async () => {
    // Make the Hub hold data without this project ever uploading.
    await link();
    const remoteLink = { ...project.remoteLink! };
    delete remoteLink.archiveBundleId;
    await unlink();
    project.remoteLink = remoteLink;
    db.prepare('DELETE FROM wiki_pages WHERE project_id = ?').run(project.id);
    db.prepare('DELETE FROM kanban_boards WHERE project_id = ?').run(project.id);
    db.prepare('DELETE FROM sessions WHERE agent_id = ?').run(localAgent());
    // A desktop-runner row for a Hub session, under the local agent.
    const runnerRow = randomUUID();
    createRunnerSessionRow(project.id, runnerRow, () =>
      getStmts().createSession.run(
        runnerRow,
        localAgent(),
        'Cloud session',
        'claude-code',
        'auto',
        0,
        0,
        1,
      ),
    );
    expect(getLinkTransfer(project.id)).toBeNull();

    expect(() => unlinkLocalProject({ saveProjects }, project)).toThrow(
      expect.objectContaining({ code: 'download_required' }),
    );
    await unlink();

    expect(project.remoteLink).toBeUndefined();
    expect(count('SELECT COUNT(*) n FROM sessions WHERE id = ?', runnerRow)).toBe(0);
    expect(count('SELECT COUNT(*) n FROM sessions WHERE agent_id = ?', localAgent())).toBe(1);
    const restored = db
      .prepare('SELECT state, runner_kind, worktree_path FROM sessions WHERE agent_id = ?')
      .get(localAgent());
    expect(restored).toEqual({ state: null, runner_kind: null, worktree_path: null });
    expect(count('SELECT COUNT(*) n FROM wiki_pages WHERE project_id = ?', project.id)).toBe(1);
  });

  it('refuses while linking is unfinished', async () => {
    await expect(unlink()).rejects.toMatchObject({ code: 'not_linked' });
    const turn = beginLocalProjectTurn(project.id)!;
    await expect(link()).rejects.toMatchObject({ code: 'sessions_running' });
    await expect(unlink()).rejects.toMatchObject({ code: 'link_in_progress' });
    turn();
  });
});

/** The project as if added From a Hub: gateway link, no transfer state, Hub holds data. */
async function addedFromHub() {
  await link();
  const remoteLink = { ...project.remoteLink! };
  delete remoteLink.archiveBundleId;
  await unlink();
  project.remoteLink = remoteLink;
  db.prepare('DELETE FROM wiki_pages WHERE project_id = ?').run(project.id);
  db.prepare('DELETE FROM kanban_boards WHERE project_id = ?').run(project.id);
  db.prepare('DELETE FROM sessions WHERE agent_id = ?').run(localAgent());
}

/** A real runner host over this database, with an engine check the test releases. */
function runnerHost() {
  const sent: HostOutboundMessage[] = [];
  let releaseCheck: () => void = () => {};
  const checking = new Promise<void>((resolve) => (releaseCheck = resolve));
  const refused: string[] = [];
  // Stands in for chat.ts: the same admission gate, then the user message write.
  const handleChat = vi.fn(async ({ sessionId }: { sessionId: string }) => {
    const admission = beginLocalProjectTurn(project.id, {
      sessionId,
      hubRunnerTurn: desktopRunnerSystemPromptFor(sessionId) !== undefined,
    });
    if (!admission) {
      refused.push(sessionId);
      return;
    }
    try {
      // A ReAct continuation keeps the interaction admitted.
      const continuation = admission.retain();
      if (!continuation) throw new Error('continuation refused');
      continuation();
      db.prepare(
        "INSERT INTO messages(id, session_id, role, content) VALUES (?, ?, 'user', 'work')",
      ).run(randomUUID(), sessionId);
    } finally {
      admission();
    }
  });
  const deps = {
    getProjects: () => [project as unknown as HostProject],
    runnerAdmissionClosed,
    getSession: (id: string) => getStmts().getSession.get(id) as HostSessionRow | undefined,
    createSession: ({
      id,
      agentId,
      name,
      engine,
      model,
    }: Parameters<LocalRunnerHostDeps['createSession']>[0]) => {
      // The same wiring as server/index.ts.
      createRunnerSessionRow(project.id, id, () =>
        getStmts().createSession.run(id, agentId, name, engine, model, 0, 0, 1),
      );
    },
    setSessionEngine: () => {},
    setEngineSessionId: () => {},
    isKnownEngine: () => true,
    defaultModel: () => 'auto',
    handleChat,
    handleCancel: vi.fn(),
    isSessionBusy: () => false,
    addBroadcastTap: () => () => {},
    setSystemPrompt: setDesktopRunnerSystemPrompt,
    clearSystemPrompt: clearDesktopRunnerSystemPrompt,
    ptyHost: { attach: vi.fn(), get: vi.fn() },
    send: (msg: unknown) => sent.push(msg as HostOutboundMessage),
    enginePreflight: {
      check: async () => {
        await checking;
        return { ok: true };
      },
      invalidate: () => {},
      usable: async (e: readonly string[]) => [...e],
    },
    idlePollMs: 1,
    idleChecks: 2,
    logger: { warn: () => {} },
  } as unknown as LocalRunnerHostDeps;
  const host = createLocalRunnerHost(deps);
  setRunnerBusySessions(host.busySessionIds);
  const turn = (turnId: string, sessionId: string) =>
    host.handleMessage({
      type: DESKTOP_RUNNER_IPC_IN,
      hubUrl: hub.url,
      hubId: hub.id,
      frame: {
        type: 'turn',
        turnId,
        sessionId,
        remoteProjectId: target.id,
        agentId: 'hub-dev',
        agentRole: 'dev',
        engine: 'claude-code',
        model: 'auto',
        message: 'work',
        systemPrompt: 'HUB',
      },
    });
  return { sent, handleChat, refused, turn, releaseCheck };
}

const unlinkForReal = () =>
  unlinkWithDownload({ saveProjects }, { project, importingUserId: null, userExists: () => false });

describe('unlink and the desktop runner', () => {
  it('waits for a runner turn that was accepted but has not reached handleChat yet', async () => {
    await addedFromHub();
    exports.length = 0;
    const runner = runnerHost();
    const sessionIdOnHub = randomUUID();
    runner.turn('t1', sessionIdOnHub);
    // Paused in the engine check: no chat activity exists yet.
    await vi.waitFor(() => expect(getStmts().getSession.get(sessionIdOnHub)).toBeTruthy());
    expect(runner.handleChat).not.toHaveBeenCalled();

    await expect(unlinkForReal()).rejects.toMatchObject({
      code: 'sessions_running',
      details: { busySessionIds: [sessionIdOnHub] },
    });
    expect(exports).toHaveLength(0);
    expect(project.remoteLink).toMatchObject({ gateway: true });
    expect(getStmts().getSession.get(sessionIdOnHub)).toBeTruthy();
    // The refused unlink reopened runner admission.
    expect(runnerAdmissionClosed(project.id)).toBeNull();

    runner.releaseCheck();
    await vi.waitFor(() =>
      expect(runner.sent.some((m) => ['turn-done', 'turn-error'].includes(m.frame.type))).toBe(
        true,
      ),
    );
    await unlinkForReal();
    expect(project.remoteLink).toBeUndefined();
    expect(getStmts().getSession.get(sessionIdOnHub)).toBeUndefined();
  });

  it('refuses a runner frame that arrives while the unlink downloads and restores', async () => {
    await addedFromHub();
    exports.length = 0;
    const runner = runnerHost();
    runner.releaseCheck();
    let sendExport: () => void = () => {};
    const exporting = new Promise<void>((resolve) => (sendExport = resolve));
    exportResponse = ((url: URL) => exporting.then(() => hubExport(url))) as unknown as (
      url: URL,
    ) => Response;

    const unlinking = unlinkForReal();
    await vi.waitFor(() => expect(exports).toHaveLength(1));
    const late = randomUUID();
    runner.turn('late', late);
    await vi.waitFor(() =>
      expect(runner.sent.find((m) => m.frame.type === 'turn-error')?.frame).toMatchObject({
        code: 'busy',
        message: expect.stringContaining('being unlinked'),
      }),
    );
    expect(getStmts().getSession.get(late)).toBeUndefined();
    expect(runner.handleChat).not.toHaveBeenCalled();

    sendExport();
    await unlinking;
    expect(project.remoteLink).toBeUndefined();
    expect(runnerAdmissionClosed(project.id)).toBeNull();
  });

  it('keeps runner admission closed across a restart while a restore is pending', async () => {
    await link();
    saveProjects.mockReset();
    saveProjects.mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    await expect(unlink()).rejects.toThrow('disk full');
    expect(getLinkTransfer(project.id)?.phase).toBe('restoring');
    expect(runnerAdmissionClosed(project.id)).toMatch(/being unlinked/);
    await unlink();
    expect(runnerAdmissionClosed(project.id)).toBeNull();
  });
});

describe('the desktop runner in a project linked by upload', () => {
  const messages = (id: string) =>
    count('SELECT COUNT(*) n FROM messages WHERE session_id = ?', id);
  async function runTurn(runner: ReturnType<typeof runnerHost>, turnId: string, id: string) {
    await runner.turn(turnId, id);
    await vi.waitFor(() =>
      expect(
        runner.sent.some(
          (m) =>
            ['turn-done', 'turn-error'].includes(m.frame.type) &&
            'turnId' in m.frame &&
            m.frame.turnId === turnId,
        ),
      ).toBe(true),
    );
  }

  it('starts a Local session and runs its turns while the archive stays read-only', async () => {
    await link();
    expect(getLinkTransfer(project.id)?.phase).toBe('archived');
    const runner = runnerHost();
    runner.releaseCheck();
    const hubSession = randomUUID();

    await runTurn(runner, 't1', hubSession);
    await runTurn(runner, 't2', hubSession);

    expect(runner.sent.filter((m) => m.frame.type === 'turn-error')).toEqual([]);
    expect(runner.refused).toEqual([]);
    expect(getStmts().getSession.get(hubSession)).toMatchObject({ agent_id: localAgent() });
    expect(messages(hubSession)).toBe(2);
    db.prepare("UPDATE sessions SET name = 'Renamed on the Hub' WHERE id = ?").run(hubSession);

    // The pre-link history is untouched and still refuses every write.
    expect(messages(sessionId)).toBe(1);
    expect(() =>
      db
        .prepare(
          "INSERT INTO messages(id, session_id, role, content) VALUES (?, ?, 'user', 'late')",
        )
        .run(randomUUID(), sessionId),
    ).toThrow(/read-only/);
    expect(() => db.prepare("UPDATE sessions SET name = 'x' WHERE id = ?").run(sessionId)).toThrow(
      /read-only/,
    );
    expect(() => db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId)).toThrow(
      /read-only/,
    );
    // An archived row cannot be turned into a runner row.
    expect(() => createRunnerSessionRow(project.id, sessionId, () => {})).toThrow(
      /new session row/,
    );
    // A turn with no session behind it stays refused.
    expect(beginLocalProjectTurn(project.id)).toBeNull();
    expect(beginLocalProjectTurn(project.id, { sessionId, hubRunnerTurn: true })).toBeNull();
    // A runner row is only run by the runner: a local chat without the Hub's prompt is refused.
    expect(
      beginLocalProjectTurn(project.id, { sessionId: hubSession, hubRunnerTurn: false }),
    ).toBeNull();
  });

  it('refuses a turn on an archived session id sent by the Hub', async () => {
    await link();
    const runner = runnerHost();
    runner.releaseCheck();
    await runTurn(runner, 'old', sessionId);
    expect(runner.refused).toEqual([sessionId]);
    expect(messages(sessionId)).toBe(1);
  });

  it('unlink replaces runner rows with the downloaded copy', async () => {
    await link();
    const runner = runnerHost();
    runner.releaseCheck();
    const hubSession = randomUUID();
    await runTurn(runner, 't1', hubSession);
    expect(messages(hubSession)).toBe(1);

    await unlink();

    expect(project.remoteLink).toBeUndefined();
    expect(getStmts().getSession.get(hubSession)).toBeUndefined();
    expect(
      count('SELECT COUNT(*) n FROM project_link_runner_sessions WHERE project_id = ?', project.id),
    ).toBe(0);
    // Only the downloaded copy of the Hub's sessions remains, and it is ordinary local history.
    expect(count('SELECT COUNT(*) n FROM sessions WHERE agent_id = ?', localAgent())).toBe(1);
    const restored = (
      db.prepare('SELECT id FROM sessions WHERE agent_id = ?').get(localAgent()) as { id: string }
    ).id;
    db.prepare("UPDATE sessions SET name = 'local again' WHERE id = ?").run(restored);
  });

  it('restore replaces an unmarked row that is a session of the download and keeps the rest', () => {
    const legacyRunner = randomUUID();
    getStmts().createSession.run(
      legacyRunner,
      localAgent(),
      'Cloud',
      'claude-code',
      'auto',
      0,
      0,
      1,
    );
    const bundleId = `unlink-${randomUUID()}`;
    db.prepare(
      "INSERT INTO project_transfer_import_lines(project_id, bundle_id, export_run, n, line) VALUES (?, ?, 'run', 1, ?)",
    ).run(
      project.id,
      bundleId,
      JSON.stringify({ n: 1, type: 'session', row: { id: legacyRunner } }),
    );
    const state = beginRestore(
      { db, project, importingUserId: null, userExists: () => false },
      { hubId: hub.id, hubUrl: hub.url, projectId: target.id } as never,
      { bundleId, header: {} as never },
      () => true,
    );
    expect(state?.phase).toBe('restoring');
    expect(getStmts().getSession.get(legacyRunner)).toBeUndefined();
    expect(getStmts().getSession.get(sessionId)).toBeDefined();
    db.prepare('DELETE FROM project_transfer_import_lines WHERE bundle_id = ?').run(bundleId);
    clearLinkTransfer(project.id);
  });

  it('unlink keeps local sessions started after linking', async () => {
    await link();
    const local = randomUUID();
    getStmts().createSession.run(local, localAgent(), 'Local', 'claude-code', 'auto', 0, 0, 1);
    db.prepare(
      "INSERT INTO messages(id, session_id, role, content) VALUES (?, ?, 'user', 'kept')",
    ).run(randomUUID(), local);

    await unlink();

    expect(project.remoteLink).toBeUndefined();
    expect(getStmts().getSession.get(local)).toMatchObject({ agent_id: localAgent() });
    expect(messages(local)).toBe(1);
    // The archive was replaced by the Hub's copy; the local session sits beside it.
    expect(count('SELECT COUNT(*) n FROM sessions WHERE id = ?', sessionId)).toBe(0);
    expect(count('SELECT COUNT(*) n FROM sessions WHERE agent_id = ?', localAgent())).toBe(2);
    db.prepare("UPDATE sessions SET name = 'still local' WHERE id = ?").run(local);
  });

  it('runs Local sessions for a project archived by an older build after a restart', async () => {
    await link();
    const restartDir = mkdtempSync(`${tmpdir()}/link-runner-restart-`);
    const originalDir = process.env.AGENT_HUB_DATA_DIR!;
    try {
      await db.backup(`${restartDir}/agent-hub.db`);
      // As written by a build without runner markers.
      const old = new Database(`${restartDir}/agent-hub.db`);
      const triggers = old
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' AND (sql LIKE '%project_link_runner_sessions%' OR sql LIKE '%project_link_archived_sessions%')",
        )
        .all() as { name: string }[];
      for (const { name } of triggers) old.exec(`DROP TRIGGER "${name}"`);
      old.exec('DROP TABLE project_link_runner_sessions');
      old.exec('DROP TABLE project_link_archived_sessions');
      old.exec('DROP TABLE project_link_archive_enumerated');
      old.close();
      initDb(restartDir);
      const restarted = getDb();
      expect(getLinkTransfer(project.id, restarted)?.phase).toBe('archived');
      const hubSession = randomUUID();
      createRunnerSessionRow(
        project.id,
        hubSession,
        () =>
          getStmts().createSession.run(
            hubSession,
            localAgent(),
            'Cloud session',
            'claude-code',
            'auto',
            0,
            0,
            1,
          ),
        restarted,
      );
      restarted
        .prepare("INSERT INTO messages(id, session_id, role, content) VALUES (?, ?, 'user', 'x')")
        .run(randomUUID(), hubSession);
      expect(() =>
        restarted.prepare("UPDATE sessions SET name = 'x' WHERE id = ?").run(sessionId),
      ).toThrow(/read-only/);
      // The pre-link history was enumerated at startup; new local sessions are not archive.
      const local = randomUUID();
      getStmts().createSession.run(local, localAgent(), 'Local', 'claude-code', 'auto', 0, 0, 1);
      restarted.prepare("UPDATE sessions SET name = 'y' WHERE id = ?").run(local);
    } finally {
      initDb(originalDir);
      rmSync(restartDir, { recursive: true, force: true });
    }
  });
});

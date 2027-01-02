import { seedFixtureBrowserDialogs } from './browser-dialogs.js';
import { BROWSER_DIALOG_SESSIONS } from './browser-dialog-page.js';
import { resolvePreviewReactRuntime } from '../preview/preview-react.js';
import type supertest from 'supertest';
import { getRequest } from '../test/helpers.js';
import { getDb } from '../db.js';
import { TRANSFER_CONTENT_TYPE, type TransferRowLine } from '../project-transfer.js';
import { PREVIEW_FIXTURE } from './fixture.js';
import { buildFixtureBundle, fixtureAgentId, seedPreviewFixture, type HubRequest } from './seed.js';

const TABLES: Record<string, string> = {
  epic: 'kanban_epics',
  card: 'kanban_cards',
  card_comment: 'kanban_card_comments',
  card_blocker: 'kanban_card_blockers',
  wiki_page: 'wiki_pages',
  session: 'sessions',
  message: 'messages',
  message_event: 'session_events',
  column: 'kanban_columns',
};

let request: supertest.Agent;

function hubRequest(): HubRequest {
  return async (method, path, body) => {
    let req = request[method.toLowerCase() as 'get' | 'post' | 'put' | 'patch'](path);
    if (body && 'json' in body) req = req.send(body.json as object);
    else if (body) req = req.set('content-type', TRANSFER_CONTENT_TYPE).send(body.ndjson);
    const res = await req;
    return { status: res.status, body: res.body };
  };
}

beforeAll(async () => {
  request = await getRequest();
}, 60_000);

describe('preview fixture', () => {
  it('names only columns the live tables have', () => {
    // The importer drops columns a table lacks, so a renamed column would
    // silently empty fixture data instead of failing.
    const db = getDb();
    const lines = buildFixtureBundle(PREVIEW_FIXTURE, 'drift', {}, new Date());
    const missing: string[] = [];
    for (const line of lines) {
      if (!('n' in line)) continue;
      const row = line as TransferRowLine;
      const table = TABLES[row.type];
      expect(table, `no table mapped for ${row.type}`).toBeTruthy();
      const cols = new Set(
        (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
          (c) => c.name,
        ),
      );
      for (const key of Object.keys(row.row)) {
        if (!cols.has(key)) missing.push(`${table}.${key}`);
      }
    }
    expect([...new Set(missing)]).toEqual([]);
  });

  it('loads the project, agents, board, wiki and sessions, and a second run changes nothing', async () => {
    const projectId = `preview-fixture-${Date.now()}`;
    const first = await seedPreviewFixture({ request: hubRequest(), cwd: '/tmp', projectId });
    expect(first).toMatchObject({ projectId, createdProject: true, importStatus: 'completed' });
    expect(first.createdAgents).toEqual(
      PREVIEW_FIXTURE.agents.map((a) => fixtureAgentId(projectId, a.key)),
    );

    const board = await request.get(`/api/projects/${projectId}/board`).expect(200);
    const cards = (board.body.cards ?? []) as Array<{ title: string; session_id: string | null }>;
    expect(cards.map((c) => c.title).sort()).toEqual(
      PREVIEW_FIXTURE.cards.map((c) => c.title).sort(),
    );
    expect(board.body.epics?.map((e: { name: string }) => e.name)).toEqual(
      PREVIEW_FIXTURE.epics.map((e) => e.name),
    );

    const wiki = await request.get(`/api/projects/${projectId}/wiki`).expect(200);
    const slugs = (wiki.body as Array<{ slug: string }>).map((p) => p.slug).sort();
    expect(slugs).toEqual(PREVIEW_FIXTURE.wiki.map((p) => p.slug).sort());

    const devId = fixtureAgentId(projectId, 'dev');
    const sessions = await request.get(`/api/agents/${devId}/sessions`).expect(200);
    const list = (Array.isArray(sessions.body) ? sessions.body : sessions.body.sessions) as Array<{
      id: string;
      name: string;
    }>;
    const boardFix = list.find((s) => s.name === 'Keep card order after a drag');
    expect(boardFix).toBeTruthy();
    expect(cards.find((c) => c.title.startsWith('Seed the preview'))?.session_id).toBe(
      boardFix!.id,
    );

    const messages = await request.get(`/api/sessions/${boardFix!.id}/messages`).expect(200);
    const rows = (Array.isArray(messages.body) ? messages.body : messages.body.messages) as Array<{
      role: string;
      content: string;
    }>;
    const fixtureMessages = PREVIEW_FIXTURE.sessions.find((s) => s.key === 'board-fix')!.messages;
    expect(rows.map((m) => m.role)).toEqual(fixtureMessages.map((m) => m.role));

    const again = await seedPreviewFixture({ request: hubRequest(), cwd: '/tmp', projectId });
    expect(again).toMatchObject({
      createdProject: false,
      createdAgents: [],
      importStatus: 'already_imported',
    });
    const boardAfter = await request.get(`/api/projects/${projectId}/board`).expect(200);
    expect(boardAfter.body.cards).toHaveLength(PREVIEW_FIXTURE.cards.length);
  });
});

it('makes the native dialog samples ready without provisioning a session worktree', async () => {
  await seedPreviewFixture({ request: hubRequest(), cwd: '/tmp' });
  const close = await seedFixtureBrowserDialogs('agent-hub');
  try {
    const rows = BROWSER_DIALOG_SESSIONS.map(
      (name) =>
        getDb()
          .prepare('SELECT id, use_worktree FROM sessions WHERE agent_id = ? AND name = ?')
          .get(fixtureAgentId('agent-hub', 'dev'), name) as {
          id: string;
          use_worktree: number;
        },
    );
    expect(rows.map((row) => row.use_worktree)).toEqual([0, 0]);
    const runtime = resolvePreviewReactRuntime(rows[0].id, []);
    expect(runtime?.getActiveBySessionId(rows[0].id)?.status).toBe('ready');
    const origin = runtime!.serverReachableUrlForPort(0);
    const response = await fetch(origin);
    expect(await response.text()).toContain("window.confirm('Run the guarded action?')");
    expect(runtime?.getActiveBySessionId(rows[1].id)).toBeNull();
  } finally {
    await close();
  }
});

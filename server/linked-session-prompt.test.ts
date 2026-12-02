/**
 * A session of a local project linked to a remote Hub gets its board context
 * (its card and the epic's spec decisions) and the wiki listing from the remote
 * project, and those land in the built system prompt.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';

const tmpBase = path.join(os.tmpdir(), `linked-session-prompt-${process.pid}`);

vi.mock('./db.js', () => ({
  db: {},
  stmts: { getAgentSkillOverrides: { all: () => [] } },
  getDb: () => {
    throw new Error('the test database is injected');
  },
}));
vi.mock('./wiki.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./wiki.js')>()),
  getWikiContext: () => '## Project Wiki (local)',
}));
vi.mock('./routes/skills.js', () => ({
  collectSkillsFromDir: () => [],
  DEFAULT_SKILLS_DIR: '/tmp/no-skills',
}));
vi.mock('./config.js', () => ({
  default: { defaultModel: 'claude-sonnet-4-20250514' },
  defaultModelForEngine: () => 'claude-sonnet-4-20250514',
  buildSpawnEnv: () => ({}),
}));
vi.mock('./project-paths.js', () => ({
  resolveProjectPaths: () => ({ skillsDir: path.join(tmpBase, 'skills'), contextFiles: {} }),
  contextFilePath: () => null,
}));
vi.mock('./project-model.js', () => ({
  allAgents: () => [],
  findProject: () => null,
  getProjects: () => [],
}));

import { buildEnrichedPrompt } from './chat.js';
import { setRemoteHubBridge, type RemoteHubBridge } from './remote-hubs.js';
import {
  clearRemoteBoardContextCache,
  listRemoteCardsForSession,
  loadRemoteBoardContext,
  mergeRemoteBoardContext,
  currentClaimSeq,
  recordRemoteCard,
  setRemoteCardLinkDb,
} from './remote-board-link.js';
import {
  clearRemoteWikiCache,
  configureRemoteWikiProjectResolver,
  refreshRemoteWikiContext,
} from './remote-wiki-context.js';
import type { Project } from './types.js';

const HUB = 'https://hub.example.com';
const TARGET = { hubUrl: HUB, projectId: 'acme' };
const fetchMock = vi.fn();
let prevBridge: RemoteHubBridge;
let prevMode: string | undefined;
let db: Database.Database;
let project: Project;

const agent = {
  id: 'dev',
  name: 'Dev',
  engine: 'claude-code',
  systemPrompt: 'You are Dev.',
  role: 'dev',
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function remoteHub(url: string) {
  if (url === `${HUB}/api/projects/acme/board/cards`) {
    return json([
      { id: 'other', epic_id: null, pr_url: null },
      { id: 'card-1', epic_id: 'epic-1', pr_url: 'https://hub.example.com/acme/pulls/7' },
    ]);
  }
  if (url === `${HUB}/api/projects/acme/board?limit=1`) {
    return json({
      specItems: [
        {
          epic_id: 'epic-1',
          tag: 'shape',
          title: 'Local first',
          status: 'chosen',
          decision: 'Run on the laptop.',
          position: 0,
        },
        {
          epic_id: 'epic-2',
          tag: 'other',
          title: 'Not ours',
          status: 'chosen',
          decision: 'Ignore me.',
          position: 0,
        },
      ],
    });
  }
  if (url === `${HUB}/api/projects/acme/wiki`) {
    return json([{ title: 'Remote Page', category: 'general', updated_at: '2026-11-30' }]);
  }
  return json({ error: 'not found' }, 404);
}

async function buildFor(sessionId: string) {
  await refreshRemoteWikiContext(project);
  const board = mergeRemoteBoardContext(
    { card: null, epicSpecContext: null },
    await loadRemoteBoardContext(project, sessionId),
  );
  return buildEnrichedPrompt(project as never, agent as never, {
    isFirstMessage: true,
    sessionId,
    sessionHasLinkedCard: board.hasLinkedCard,
    epicSpecContext: board.epicSpecContext,
  });
}

beforeEach(() => {
  mkdirSync(tmpBase, { recursive: true });
  prevMode = process.env.AGENT_HUB_MODE;
  process.env.AGENT_HUB_MODE = 'local';
  project = {
    id: 'local-acme',
    name: 'acme',
    cwd: tmpBase,
    ahw: tmpBase,
    workInPlace: true,
    agents: [],
    remoteLink: {
      hubId: 'h1',
      hubUrl: HUB,
      projectId: 'acme',
      projectName: 'Acme',
      gitRemoteName: 'agenthub',
      linkedAt: '2026-12-01T00:00:00.000Z',
    },
  } as unknown as Project;
  configureRemoteWikiProjectResolver((id) => (id === project.id ? project : null));
  clearRemoteWikiCache();
  clearRemoteBoardContextCache();
  db = new Database(':memory:');
  setRemoteCardLinkDb(db);
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => remoteHub(url));
  vi.stubGlobal('fetch', fetchMock);
  prevBridge = setRemoteHubBridge({
    available: () => true,
    request: (async (op: string) => {
      if (op === 'getKey') return { url: HUB, hubId: 'h1', key: 'ahub_k' };
      return {};
    }) as RemoteHubBridge['request'],
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  setRemoteHubBridge(prevBridge);
  setRemoteCardLinkDb(null);
  configureRemoteWikiProjectResolver(() => null);
  db.close();
  rmSync(tmpBase, { recursive: true, force: true });
  if (prevMode === undefined) delete process.env.AGENT_HUB_MODE;
  else process.env.AGENT_HUB_MODE = prevMode;
});

describe('prompt for a session of a linked local project', () => {
  it('includes the remote card, its epic decisions and the remote wiki', async () => {
    await recordRemoteCard(
      'local-s1',
      { hubUrl: HUB, projectId: 'acme' },
      'card-1',
      await currentClaimSeq(),
    );
    const board = await loadRemoteBoardContext(project, 'local-s1');
    expect(board?.card?.pr_url).toBe('https://hub.example.com/acme/pulls/7');

    const prompt = await buildFor('local-s1');
    expect(prompt).toContain('**This session is already linked to a kanban card**');
    expect(prompt).toContain('### shape: Local first\nRun on the laptop.');
    expect(prompt).not.toContain('Not ours');
    expect(prompt).toContain('**Remote Page**');
    expect(prompt).not.toContain('## Project Wiki (local)');
  });

  it('makes no board request and shows no linked card before the session records one', async () => {
    const prompt = await buildFor('local-s2');
    expect(fetchMock.mock.calls.map(([u]) => u)).toEqual([`${HUB}/api/projects/acme/wiki`]);
    expect(prompt).not.toContain('**This session is already linked to a kanban card**');
    expect(prompt).not.toContain('## Epic spec decisions');
  });

  it('shows one-line notes when the remote Hub is unreachable', async () => {
    await recordRemoteCard(
      'local-s1',
      { hubUrl: HUB, projectId: 'acme' },
      'card-1',
      await currentClaimSeq(),
    );
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const prompt = await buildFor('local-s1');
    expect(prompt).toContain(
      "## Epic spec decisions\nThe remote Hub (hub.example.com) could not be reached, so this session's card and its epic decisions are left out this turn.",
    );
    expect(prompt).toContain(
      "The remote Hub (hub.example.com) that holds this project's wiki could not be reached",
    );
    // The card is on record, so the session still counts as linked.
    expect(prompt).toContain('**This session is already linked to a kanban card**');
  });

  it('says signed out when the remote key is gone', async () => {
    await recordRemoteCard('local-s1', TARGET, 'card-1', await currentClaimSeq());
    fetchMock.mockImplementation(async () => json({ error: 'unauthorized' }, 401));
    const board = await loadRemoteBoardContext(project, 'local-s1');
    expect(board).toEqual({
      card: null,
      hasRecordedCard: true,
      epicSpecContext:
        "## Epic spec decisions\nThis app is signed out of the remote Hub (hub.example.com), so this session's card and its epic decisions are left out this turn.",
    });
  });

  it('picks the most recently linked card, then the newest created', async () => {
    for (const id of ['a', 'b', 'c']) {
      await recordRemoteCard('local-s1', TARGET, id, await currentClaimSeq());
    }
    const setClaimed = (id: string, at: string) =>
      db.prepare(`UPDATE remote_card_claims SET claimed_at = ? WHERE card_id = ?`).run(at, id);
    setClaimed('a', '2026-12-01T10:00:00.000');
    setClaimed('b', '2026-12-01T09:00:00.000');
    setClaimed('c', '2026-12-01T10:00:00.000');
    fetchMock.mockImplementation(async (url: string) =>
      url === `${HUB}/api/projects/acme/board/cards`
        ? json([
            { id: 'a', epic_id: null, created_at: '2026-11-01 00:00:00' },
            { id: 'b', epic_id: null, created_at: '2026-11-30 00:00:00' },
            { id: 'c', epic_id: null, created_at: '2026-11-02 00:00:00' },
          ])
        : remoteHub(url),
    );
    expect((await loadRemoteBoardContext(project, 'local-s1'))?.card?.id).toBe('c');
  });

  it('does not cache a read that a concurrent claim made stale', async () => {
    await recordRemoteCard('local-s1', TARGET, 'other', await currentClaimSeq());
    let claimDuringRead = true;
    fetchMock.mockImplementation(async (url: string) => {
      if (url === `${HUB}/api/projects/acme/board/cards` && claimDuringRead) {
        claimDuringRead = false;
        await recordRemoteCard('local-s1', TARGET, 'card-1', await currentClaimSeq());
        db.prepare(`UPDATE remote_card_claims SET claimed_at = ? WHERE card_id = 'card-1'`).run(
          '2099-01-01T00:00:00.000',
        );
      }
      return remoteHub(url);
    });
    expect((await loadRemoteBoardContext(project, 'local-s1'))?.card?.id).toBe('other');
    const board = await loadRemoteBoardContext(project, 'local-s1');
    expect(board?.card?.id).toBe('card-1');
    expect(board?.card?.pr_url).toBe('https://hub.example.com/acme/pulls/7');
    expect(board?.epicSpecContext).toContain('### shape: Local first');
  });

  it('does not serve a cached read once a claim lands after its remote calls', async () => {
    await recordRemoteCard('local-s1', TARGET, 'card-1', await currentClaimSeq());
    let claimDuringSpecRead = true;
    fetchMock.mockImplementation(async (url: string) => {
      const res = remoteHub(url);
      if (url === `${HUB}/api/projects/acme/board?limit=1` && claimDuringSpecRead) {
        claimDuringSpecRead = false;
        await recordRemoteCard('local-s1', TARGET, 'other', await currentClaimSeq());
        db.prepare(`UPDATE remote_card_claims SET claimed_at = ? WHERE card_id = 'other'`).run(
          '2099-01-01T00:00:00.000',
        );
      }
      return res;
    });
    expect((await loadRemoteBoardContext(project, 'local-s1'))?.card?.id).toBe('card-1');
    const board = await loadRemoteBoardContext(project, 'local-s1');
    expect(board?.card?.id).toBe('other');
    expect(board?.epicSpecContext).toBeNull();
  });

  it("does not serve one remote target's cached card after the project relinks", async () => {
    await recordRemoteCard('local-s1', TARGET, 'card-1', await currentClaimSeq());
    await recordRemoteCard(
      'local-s1',
      { hubUrl: HUB, projectId: 'beta' },
      'beta-card',
      await currentClaimSeq(),
    );
    fetchMock.mockImplementation(async (url: string) =>
      url === `${HUB}/api/projects/beta/board/cards`
        ? json([{ id: 'beta-card', epic_id: null, pr_url: 'https://hub.example.com/beta/pulls/2' }])
        : remoteHub(url),
    );
    expect((await loadRemoteBoardContext(project, 'local-s1'))?.card?.id).toBe('card-1');
    project.remoteLink = { ...project.remoteLink!, projectId: 'beta', projectName: 'Beta' };
    const board = await loadRemoteBoardContext(project, 'local-s1');
    expect(board?.card?.id).toBe('beta-card');
    expect(board?.card?.pr_url).toBe('https://hub.example.com/beta/pulls/2');
    expect(board?.epicSpecContext).toBeNull();
  });

  it('caches within the TTL and reloads when the session links another card', async () => {
    await recordRemoteCard('local-s1', TARGET, 'other', await currentClaimSeq());
    const boardCalls = () =>
      fetchMock.mock.calls.filter(([u]) => u === `${HUB}/api/projects/acme/board/cards`).length;
    expect((await loadRemoteBoardContext(project, 'local-s1'))?.card?.id).toBe('other');
    await loadRemoteBoardContext(project, 'local-s1');
    expect(boardCalls()).toBe(1);

    await recordRemoteCard('local-s1', TARGET, 'card-1', await currentClaimSeq());
    db.prepare(`UPDATE remote_card_claims SET claimed_at = ? WHERE card_id = 'card-1'`).run(
      '2099-01-01T00:00:00.000',
    );
    const board = await loadRemoteBoardContext(project, 'local-s1');
    expect(boardCalls()).toBe(2);
    expect(board?.card?.id).toBe('card-1');
  });

  it('drops a card the remote deleted or gave to a remote session and uses the next one', async () => {
    const target = { hubUrl: HUB, projectId: 'acme' };
    await recordRemoteCard('local-s1', target, 'gone', await currentClaimSeq());
    await recordRemoteCard('local-s1', target, 'taken', await currentClaimSeq());
    await recordRemoteCard('local-s1', target, 'card-1', await currentClaimSeq());
    fetchMock.mockImplementation(async (url: string) =>
      url === `${HUB}/api/projects/acme/board/cards`
        ? json([
            { id: 'taken', epic_id: null, session_id: 'remote-9' },
            { id: 'card-1', epic_id: 'epic-1', session_id: null },
          ])
        : remoteHub(url),
    );
    const board = await loadRemoteBoardContext(project, 'local-s1');
    expect(board?.card?.id).toBe('card-1');
    expect((await listRemoteCardsForSession('local-s1')).map((c) => c.cardId)).toEqual(['card-1']);
  });

  it('is null for an unlinked project so the local board is used', async () => {
    delete project.remoteLink;
    expect(await loadRemoteBoardContext(project, 'local-s1')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('leaves the prompt of an unlinked session byte-identical', async () => {
    delete project.remoteLink;
    await recordRemoteCard('local-s1', TARGET, 'card-1', await currentClaimSeq());
    const localCard = { id: 'local-card', epic_id: 'e', pr_url: null } as never;
    const local = { card: localCard, epicSpecContext: '## Epic spec decisions\nLocal.' };
    const merged = mergeRemoteBoardContext(
      local,
      await loadRemoteBoardContext(project, 'local-s1'),
    );
    const opts = { isFirstMessage: true, sessionId: 'local-s1' };
    const before = buildEnrichedPrompt(project as never, agent as never, {
      ...opts,
      sessionHasLinkedCard: true,
      epicSpecContext: local.epicSpecContext,
    });
    const after = buildEnrichedPrompt(project as never, agent as never, {
      ...opts,
      sessionHasLinkedCard: merged.hasLinkedCard,
      epicSpecContext: merged.epicSpecContext,
    });
    expect(after).toBe(before);
    expect(merged.card).toBe(localCard);
  });
});

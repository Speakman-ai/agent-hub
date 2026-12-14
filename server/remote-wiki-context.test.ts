import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const searchWikiMock = vi.hoisted(() => vi.fn());
vi.mock('./wiki-embeddings.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./wiki-embeddings.js')>()),
  searchWiki: searchWikiMock,
}));

import { setRemoteHubBridge, type RemoteHubBridge } from './remote-hubs.js';
import {
  clearRemoteWikiCache,
  configureRemoteWikiProjectResolver,
  refreshRemoteWikiContext,
  remoteWikiContextFor,
} from './remote-wiki-context.js';
import {
  retrieveWikiRows,
  runWikiHybridRagForAssistantRequest,
  runWikiHybridRagForUserTurn,
} from './wiki-rag.js';
import type { Project } from './types.js';

const HUB = 'https://hub.example.com';
const fetchMock = vi.fn();
let prevBridge: RemoteHubBridge;
let prevMode: string | undefined;
let linked: Project;
let local: Project;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const row = {
  id: 'p1',
  project_id: 'acme',
  title: 'Deploying the Hub',
  slug: 'deploying-the-hub',
  category: 'architecture',
  updated_by: 'docs',
  created_at: '2026-11-01',
  updated_at: '2026-11-02',
  score: 1,
  snippet: 'How deploys work',
};

beforeEach(() => {
  prevMode = process.env.AGENT_HUB_MODE;
  process.env.AGENT_HUB_MODE = 'local';
  linked = {
    id: 'local-acme',
    name: 'acme',
    cwd: '/tmp/acme',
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
  local = {
    id: 'plain',
    name: 'plain',
    cwd: '/tmp/p',
    workInPlace: true,
    agents: [],
  } as unknown as Project;
  configureRemoteWikiProjectResolver((id) =>
    id === linked.id ? linked : id === local.id ? local : null,
  );
  clearRemoteWikiCache();
  searchWikiMock.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  prevBridge = setRemoteHubBridge({
    available: () => true,
    request: (async (op: string) => {
      if (op === 'getKey') return { url: HUB, hubId: 'h1', key: 'ahub_k' };
      if (op === 'markSignedOut') return {};
      throw new Error(`unexpected op ${op}`);
    }) as RemoteHubBridge['request'],
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  setRemoteHubBridge(prevBridge);
  configureRemoteWikiProjectResolver(() => null);
  if (prevMode === undefined) delete process.env.AGENT_HUB_MODE;
  else process.env.AGENT_HUB_MODE = prevMode;
});

describe('prompt wiki listing for a linked project', () => {
  it('is null for an unlinked project so the local wiki is used', () => {
    expect(remoteWikiContextFor('plain')).toBeNull();
    expect(remoteWikiContextFor('unknown')).toBeNull();
  });

  it('lists the remote project pages and caches them', async () => {
    fetchMock.mockResolvedValue(
      json([{ title: 'Remote Page', category: 'general', updated_at: '2026-11-30' }]),
    );
    await refreshRemoteWikiContext(linked);
    const text = remoteWikiContextFor('local-acme');
    expect(text).toContain('## Project Wiki (1 pages)');
    expect(text).toContain('**Remote Page**');
    expect(fetchMock.mock.calls[0][0]).toBe(`${HUB}/api/projects/acme/wiki`);

    await refreshRemoteWikiContext(linked);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refetches once the cache is stale', async () => {
    fetchMock.mockImplementation(async () => json([]));
    let t = 1_000;
    await refreshRemoteWikiContext(linked, () => t);
    t += 61_000;
    await refreshRemoteWikiContext(linked, () => t);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('replaces the section with a one-line note when the remote is unreachable', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    await refreshRemoteWikiContext(linked);
    expect(remoteWikiContextFor('local-acme')).toBe(
      "## Project Wiki\nThe remote Hub (hub.example.com) that holds this project's wiki could not be reached, so the page list is left out this turn.",
    );
  });

  it('omits the section before the first fetch lands', () => {
    fetchMock.mockReturnValue(new Promise(() => {}));
    expect(remoteWikiContextFor('local-acme')).toBe('');
  });
});

describe('wiki retrieval for a linked project', () => {
  it('searches the remote wiki instead of the local one', async () => {
    fetchMock.mockResolvedValue(json({ mode: 'hybrid', results: [row] }));
    const rows = await retrieveWikiRows('local-acme', 'deploy');
    expect(rows).toEqual([row]);
    expect(searchWikiMock).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls[0][0]).toBe(
      `${HUB}/api/projects/acme/wiki/search?q=deploy&mode=hybrid&limit=6`,
    );
  });

  it.each([
    ['uses worktrees', { workInPlace: false }],
    ['is a workflow project', { mode: 'workflow' }],
  ])('searches the remote wiki when the linked project %s', async (_label, patch) => {
    Object.assign(linked, patch);
    fetchMock.mockImplementation(async (url: string) =>
      url.includes('/wiki/search')
        ? json({ mode: 'hybrid', results: [row] })
        : json([{ title: 'Remote Page', category: 'general', updated_at: '2026-11-30' }]),
    );
    expect(await retrieveWikiRows('local-acme', 'deploy')).toEqual([row]);
    expect(searchWikiMock).not.toHaveBeenCalled();
    await refreshRemoteWikiContext(linked);
    expect(remoteWikiContextFor('local-acme')).toContain('**Remote Page**');
  });

  it('searches the local wiki for an unlinked project', async () => {
    searchWikiMock.mockResolvedValue([row]);
    expect(await retrieveWikiRows('plain', 'deploy')).toEqual([row]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('adds a one-line note on the user turn when the remote is unreachable', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const r = await runWikiHybridRagForUserTurn('local-acme', 'how do deploys work here?', {
      wikiHybridRagUsedCount: 0,
      slashSkillActive: false,
    });
    expect(r.promptSuffix).toBe(
      '\n\n## Retrieved Wiki Context\nWiki search skipped: remote Hub unreachable: hub.example.com.',
    );
    expect(r.shouldIncrementWikiHybridRagUsage).toBe(false);
    expect(r.indicator).toBeNull();
  });

  it('reports the unreachable remote to the wiki ReAct action', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const r = await runWikiHybridRagForAssistantRequest(
      'local-acme',
      '<agenthub:wiki>{"query":"deploy"}</agenthub:wiki>',
      { wikiHybridRagUsedCount: 0 },
    );
    expect(r.errorSuffix).toBe('## Wiki Load Error\nremote Hub unreachable: hub.example.com');
  });
});

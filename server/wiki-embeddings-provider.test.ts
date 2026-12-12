import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import config from './config.js';
import { getStmts } from './db.js';
import {
  DEFAULT_MODEL,
  LOCAL_CHUNK_CHARS,
  activeModelTag,
  embedPage,
  embeddingStatus,
  reembedStaleWikiPages,
  searchWiki,
  setEmbedClient,
  syncEmbeddingsToActiveModel,
  whenEmbedsIdle,
  type EmbedClient,
} from './wiki-embeddings.js';
import { indexProjectCode, searchCode } from './code-embeddings.js';
import { LOCAL_MODEL_TAG } from './local-embeddings.js';
import { deletePage, syncWikiPageFts } from './wiki.js';

type MutableConfig = { geminiApiKey: string | null; embeddingProvider: string };
const cfg = config as unknown as MutableConfig;

// Deterministic fake: one dimension per keyword, so cosine ranks by overlap.
const KEYWORDS = ['deploy', 'kanban', 'wiki', 'search'];
function fakeClient(dims: number, calls: string[][] = []): EmbedClient {
  return {
    async embedTexts(texts) {
      calls.push(texts);
      return texts.map((t) => {
        const v = new Array(dims).fill(0.001);
        KEYWORDS.forEach((k, i) => {
          if (t.toLowerCase().includes(k)) v[i] = 1;
        });
        return { values: v };
      });
    },
  };
}

function modelsFor(pageId: string): string[] {
  const rows = getStmts().getWikiEmbeddingsByPage.all(pageId) as { model: string }[];
  return [...new Set(rows.map((r) => r.model))];
}

describe('embedding provider integration', () => {
  const projectId = `emb-prov-${randomUUID()}`;
  const pages: { id: string; title: string; content: string; slug: string }[] = [];
  let prevKey: string | undefined;
  let prevCfg: MutableConfig;

  beforeEach(() => {
    prevKey = process.env.GEMINI_API_KEY;
    prevCfg = { geminiApiKey: cfg.geminiApiKey, embeddingProvider: cfg.embeddingProvider };
    delete process.env.GEMINI_API_KEY;
    cfg.geminiApiKey = null;
    cfg.embeddingProvider = 'auto';
    const s = getStmts();
    pages.length = 0;
    for (const [title, content] of [
      ['Deploy runbook', 'How to deploy the server.'],
      ['Kanban rules', 'Cards move across the kanban board.'],
    ]) {
      const id = randomUUID();
      const slug = `p-${id}`;
      s.createWikiPage.run(id, projectId, title, slug, content, 'general', 'test');
      syncWikiPageFts(id, title, content, slug, projectId);
      pages.push({ id, title, content, slug });
    }
  });

  afterEach(async () => {
    await whenEmbedsIdle();
    setEmbedClient(null);
    for (const p of pages) {
      getStmts().deleteWikiEmbeddingsByPage.run(p.id);
      deletePage(projectId, p.slug);
    }
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
    cfg.geminiApiKey = prevCfg.geminiApiKey;
    cfg.embeddingProvider = prevCfg.embeddingProvider;
  });

  it('uses the local model with no Gemini key and tags rows with it', async () => {
    setEmbedClient(fakeClient(384));
    expect(embeddingStatus()).toMatchObject({
      geminiConfigured: false,
      embeddingProvider: 'local',
      semanticAvailable: true,
    });
    const r = await embedPage(projectId, pages[0]!);
    expect(r.error).toBeUndefined();
    expect(modelsFor(pages[0]!.id)).toEqual([LOCAL_MODEL_TAG]);

    const hits = await searchWiki(projectId, 'deploy steps', { mode: 'semantic', limit: 5 });
    expect(hits[0]?.id).toBe(pages[0]!.id);
  });

  it('chunks for the local model input limit', async () => {
    const calls: string[][] = [];
    setEmbedClient(fakeClient(384, calls));
    const long = Array.from({ length: 30 }, (_, i) => `Paragraph ${i} ${'x'.repeat(300)}`).join(
      '\n\n',
    );
    await embedPage(projectId, { id: pages[0]!.id, title: 'Long', content: long });
    const texts = calls.flat();
    expect(texts.length).toBeGreaterThan(1);
    for (const t of texts) expect(t.length).toBeLessThanOrEqual(LOCAL_CHUNK_CHARS);
  });

  it('re-embeds pages from the previous model in the background after a switch', async () => {
    // Start on Gemini.
    process.env.GEMINI_API_KEY = 'test-key';
    setEmbedClient(fakeClient(8));
    expect(activeModelTag()).toBe(DEFAULT_MODEL);
    for (const p of pages) await embedPage(projectId, p);
    expect(pages.map((p) => modelsFor(p.id))).toEqual([[DEFAULT_MODEL], [DEFAULT_MODEL]]);
    expect(reembedStaleWikiPages()).toBe(0);

    // Key removed: the active model becomes local, every page is stale.
    delete process.env.GEMINI_API_KEY;
    setEmbedClient(fakeClient(384));
    expect(activeModelTag()).toBe(LOCAL_MODEL_TAG);

    // Before the re-embed, semantic search ignores the Gemini rows.
    expect(await searchWiki(projectId, 'deploy', { mode: 'semantic' })).toEqual([]);
    // Hybrid still answers from FTS.
    const hybrid = await searchWiki(projectId, 'deploy', { mode: 'hybrid' });
    expect(hybrid.map((h) => h.id)).toContain(pages[0]!.id);

    expect(syncEmbeddingsToActiveModel()).toBeGreaterThanOrEqual(pages.length);
    await whenEmbedsIdle();
    expect(pages.map((p) => modelsFor(p.id))).toEqual([[LOCAL_MODEL_TAG], [LOCAL_MODEL_TAG]]);
    // Same model again: nothing to do.
    expect(syncEmbeddingsToActiveModel()).toBe(0);

    const hits = await searchWiki(projectId, 'kanban', { mode: 'semantic', limit: 5 });
    expect(hits[0]?.id).toBe(pages[1]!.id);
  });

  it('falls back to FTS when embeddings are off', async () => {
    cfg.embeddingProvider = 'off';
    const calls: string[][] = [];
    setEmbedClient(fakeClient(384, calls));
    expect(embeddingStatus()).toMatchObject({ embeddingProvider: 'off', semanticAvailable: false });

    const r = await embedPage(projectId, pages[0]!);
    expect(r.skipped).toBe(true);
    expect(reembedStaleWikiPages()).toBe(0);

    const hybrid = await searchWiki(projectId, 'deploy', { mode: 'hybrid' });
    expect(hybrid.map((h) => h.id)).toContain(pages[0]!.id);
    expect(await searchWiki(projectId, 'deploy', { mode: 'semantic' })).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('falls back to FTS when the local model cannot load', async () => {
    // No injected client: the default local runner fails (offline in prod,
    // forbidden in tests), and search still answers from FTS.
    const r = await embedPage(projectId, pages[1]!);
    expect(r.skipped).toBe(true);
    expect(modelsFor(pages[1]!.id)).toEqual([]);
    const hybrid = await searchWiki(projectId, 'kanban', { mode: 'hybrid' });
    expect(hybrid.map((h) => h.id)).toContain(pages[1]!.id);
    expect(embeddingStatus().semanticAvailable).toBe(false);
  });
});

describe('code index after a provider switch', () => {
  const projectId = `emb-code-${randomUUID()}`;
  let root: string;
  let prevKey: string | undefined;
  let prevCfg: MutableConfig;

  beforeEach(() => {
    prevKey = process.env.GEMINI_API_KEY;
    prevCfg = { geminiApiKey: cfg.geminiApiKey, embeddingProvider: cfg.embeddingProvider };
    cfg.geminiApiKey = null;
    cfg.embeddingProvider = 'auto';
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'emb-code-'));
    fs.writeFileSync(path.join(root, 'deploy.ts'), 'export const deploy = () => "deploy";\n');
    fs.writeFileSync(path.join(root, 'wiki.ts'), 'export const wiki = () => "wiki search";\n');
  });

  afterEach(() => {
    setEmbedClient(null);
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
    cfg.geminiApiKey = prevCfg.geminiApiKey;
    cfg.embeddingProvider = prevCfg.embeddingProvider;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('re-embeds unchanged files that were embedded by another model', async () => {
    process.env.GEMINI_API_KEY = 'test-key';
    setEmbedClient(fakeClient(8));
    const first = await indexProjectCode(projectId, root);
    expect(first).toMatchObject({ indexed: 2, embeddingProvider: 'gemini' });
    const again = await indexProjectCode(projectId, root);
    expect(again.indexed).toBe(0);

    delete process.env.GEMINI_API_KEY;
    setEmbedClient(fakeClient(384));
    const switched = await indexProjectCode(projectId, root);
    expect(switched).toMatchObject({ indexed: 2, embeddingProvider: 'local' });

    const hits = await searchCode(projectId, 'wiki search', { mode: 'semantic', limit: 5 });
    expect(hits[0]?.filePath).toBe('wiki.ts');
  });
});

describe('provider switch while an embed is awaiting', () => {
  const projectId = `emb-switch-${randomUUID()}`;
  let prevKey: string | undefined;
  let prevCfg: MutableConfig;
  const realFetch = globalThis.fetch;
  let fetchCalls = 0;

  // Gemini fetch mock that switches the provider to local during its first
  // call, as if the setting changed mid-run. A run that re-resolves the
  // provider per call would send the rest to the local model.
  function installSwitchingGeminiFetch(): void {
    fetchCalls = 0;
    globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
      fetchCalls++;
      if (fetchCalls === 1) cfg.embeddingProvider = 'local';
      const n = (JSON.parse(init?.body ?? '{}') as { requests: unknown[] }).requests.length;
      return new Response(
        JSON.stringify({ embeddings: Array.from({ length: n }, () => ({ values: [1, 0, 0] })) }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
  }

  beforeEach(() => {
    prevKey = process.env.GEMINI_API_KEY;
    prevCfg = { geminiApiKey: cfg.geminiApiKey, embeddingProvider: cfg.embeddingProvider };
    process.env.GEMINI_API_KEY = 'test-key';
    cfg.geminiApiKey = null;
    cfg.embeddingProvider = 'auto';
    setEmbedClient(null); // the default, provider-dispatching client
    installSwitchingGeminiFetch();
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
    cfg.geminiApiKey = prevCfg.geminiApiKey;
    cfg.embeddingProvider = prevCfg.embeddingProvider;
  });

  it('finishes a multi-batch page with the provider it started on', async () => {
    const id = randomUUID();
    const slug = `p-${id}`;
    const content = Array.from({ length: 105 }, (_, i) => `P${i} ${'y'.repeat(2000)}`).join('\n\n');
    getStmts().createWikiPage.run(id, projectId, 'Big', slug, content, 'general', 'test');
    try {
      const r = await embedPage(projectId, { id, title: 'Big', content });
      expect(fetchCalls).toBe(2); // both batches went to Gemini, none to local
      // Local is active by the time it finishes: the Gemini vectors are
      // discarded instead of stored where search no longer reads, and the
      // page is queued for the local model.
      expect(r.skipped).toBe(true);
      expect(r.error).toMatch(/model changed/);
      await whenEmbedsIdle();
      expect(modelsFor(id)).not.toContain(DEFAULT_MODEL);
    } finally {
      getStmts().deleteWikiEmbeddingsByPage.run(id);
      deletePage(projectId, slug);
    }
  });

  it('indexes every file of a run with the provider it started on', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'emb-switch-'));
    fs.writeFileSync(path.join(root, 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(root, 'b.ts'), 'export const b = 2;\n');
    try {
      const r = await indexProjectCode(projectId, root);
      expect(fetchCalls).toBe(2);
      expect(r).toMatchObject({ indexed: 2, embeddingProvider: 'gemini', errors: [] });
      const rows = getStmts().getCodeEmbeddingsByProject.all(projectId, DEFAULT_MODEL) as unknown[];
      expect(rows.length).toBe(r.chunks);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('switching back to a model while an embed is in flight', () => {
  const projectId = `emb-back-${randomUUID()}`;
  let prevKey: string | undefined;
  let prevCfg: MutableConfig;

  beforeEach(() => {
    prevKey = process.env.GEMINI_API_KEY;
    prevCfg = { geminiApiKey: cfg.geminiApiKey, embeddingProvider: cfg.embeddingProvider };
    delete process.env.GEMINI_API_KEY;
    cfg.geminiApiKey = null;
    cfg.embeddingProvider = 'auto';
  });

  afterEach(async () => {
    await whenEmbedsIdle();
    setEmbedClient(null);
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
    cfg.geminiApiKey = prevCfg.geminiApiKey;
    cfg.embeddingProvider = prevCfg.embeddingProvider;
  });

  it('local -> Gemini -> local keeps the page on local vectors', async () => {
    const id = randomUUID();
    const slug = `p-${id}`;
    const page = { id, title: 'Deploy', content: 'How to deploy.' };
    getStmts().createWikiPage.run(id, projectId, page.title, slug, page.content, 'general', 'test');

    // Deferred first call stands in for a slow Gemini request.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const fake = fakeClient(384);
    setEmbedClient({
      async embedTexts(texts, taskType) {
        calls++;
        if (calls === 2) await gate;
        return fake.embedTexts(texts, taskType);
      },
    });
    try {
      // 1. Local.
      await embedPage(projectId, page);
      expect(modelsFor(id)).toEqual([LOCAL_MODEL_TAG]);

      // 2. Key added: a Gemini embed starts and waits on its request.
      process.env.GEMINI_API_KEY = 'test-key';
      const inFlight = embedPage(projectId, page);
      await new Promise((r) => setImmediate(r));
      expect(calls).toBe(2);

      // 3. Key removed before the request returns: local is active again.
      delete process.env.GEMINI_API_KEY;
      release();
      const r = await inFlight;
      expect(r.skipped).toBe(true);
      await whenEmbedsIdle();

      // The late Gemini vectors were discarded; the page is on local vectors.
      expect(modelsFor(id)).toEqual([LOCAL_MODEL_TAG]);
      const hits = await searchWiki(projectId, 'deploy', { mode: 'semantic', limit: 5 });
      expect(hits[0]?.id).toBe(id);
    } finally {
      getStmts().deleteWikiEmbeddingsByPage.run(id);
      deletePage(projectId, slug);
    }
  });
});

describe('pages edited while embeddings were unavailable', () => {
  const projectId = `emb-dirty-${randomUUID()}`;
  let prevKey: string | undefined;
  let prevCfg: MutableConfig;

  beforeEach(() => {
    prevKey = process.env.GEMINI_API_KEY;
    prevCfg = { geminiApiKey: cfg.geminiApiKey, embeddingProvider: cfg.embeddingProvider };
    delete process.env.GEMINI_API_KEY;
    cfg.geminiApiKey = null;
    cfg.embeddingProvider = 'auto';
  });

  afterEach(async () => {
    await whenEmbedsIdle();
    setEmbedClient(null);
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
    cfg.geminiApiKey = prevCfg.geminiApiKey;
    cfg.embeddingProvider = prevCfg.embeddingProvider;
  });

  it('re-embeds an already-embedded page edited while embeddings were off', async () => {
    const id = randomUUID();
    const slug = `p-${id}`;
    const s = getStmts();
    s.createWikiPage.run(id, projectId, 'Runbook', slug, 'How to deploy.', 'general', 'test');
    const chunkTexts = () =>
      (s.getWikiEmbeddingsByPage.all(id) as { chunk_text: string }[]).map((r) => r.chunk_text);
    try {
      setEmbedClient(fakeClient(384));
      await embedPage(projectId, { id, title: 'Runbook', content: 'How to deploy.' });
      expect(chunkTexts().join(' ')).toContain('deploy');
      // Freshly embedded: nothing to do.
      expect(reembedStaleWikiPages()).toBe(0);

      // Off: the edit's embed is skipped and the old rows stay.
      cfg.embeddingProvider = 'off';
      s.updateWikiPage.run('Runbook', 'Kanban board rules.', 'general', 'test', projectId, slug);
      const skipped = await embedPage(projectId, {
        id,
        title: 'Runbook',
        content: 'Kanban board rules.',
      });
      expect(skipped.skipped).toBe(true);
      expect(chunkTexts().join(' ')).toContain('deploy');

      // Local again: the sweep picks up the edited page even though it has rows.
      cfg.embeddingProvider = 'auto';
      expect(reembedStaleWikiPages()).toBe(1);
      await whenEmbedsIdle();
      expect(chunkTexts().join(' ')).toContain('Kanban');
      expect(chunkTexts().join(' ')).not.toContain('deploy');
      expect(reembedStaleWikiPages()).toBe(0);
    } finally {
      s.deleteWikiEmbeddingsByPage.run(id);
      deletePage(projectId, slug);
    }
  });
});

describe('an edit that overlaps an in-flight embed, then a failure', () => {
  const projectId = `emb-overlap-${randomUUID()}`;
  let prevKey: string | undefined;
  let prevCfg: MutableConfig;

  beforeEach(() => {
    prevKey = process.env.GEMINI_API_KEY;
    prevCfg = { geminiApiKey: cfg.geminiApiKey, embeddingProvider: cfg.embeddingProvider };
    delete process.env.GEMINI_API_KEY;
    cfg.geminiApiKey = null;
    cfg.embeddingProvider = 'auto';
  });

  afterEach(async () => {
    await whenEmbedsIdle();
    setEmbedClient(null);
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
    cfg.geminiApiKey = prevCfg.geminiApiKey;
    cfg.embeddingProvider = prevCfg.embeddingProvider;
  });

  it('never stores the older text, and recovery embeds the latest', async () => {
    const id = randomUUID();
    const slug = `p-${id}`;
    const s = getStmts();
    const text = () =>
      (s.getWikiEmbeddingsByPage.all(id) as { chunk_text: string }[])
        .map((r) => r.chunk_text)
        .join(' ');
    s.createWikiPage.run(id, projectId, 'Notes', slug, 'alpha version', 'general', 'test');
    const fake = fakeClient(384);
    let mode: 'ok' | 'gate' | 'fail' = 'ok';
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    setEmbedClient({
      async embedTexts(texts, taskType) {
        if (mode === 'fail') throw new Error('embedder down');
        if (mode === 'gate') await gate;
        return fake.embedTexts(texts, taskType);
      },
    });
    try {
      await embedPage(projectId, { id, title: 'Notes', content: 'alpha version' });
      expect(text()).toContain('alpha');

      // Edit to "beta"; its embed starts and waits on inference.
      s.updateWikiPage.run('Notes', 'beta version', 'general', 'test', projectId, slug);
      mode = 'gate';
      const inFlight = embedPage(projectId, { id, title: 'Notes', content: 'beta version' });
      await new Promise((r) => setImmediate(r));

      // Edited again to "gamma" while "beta" is in flight, then the embedder fails.
      s.updateWikiPage.run('Notes', 'gamma version', 'general', 'test', projectId, slug);
      mode = 'fail';
      release();
      const r = await inFlight;
      expect(r.error).toMatch(/page changed while embedding/);
      await whenEmbedsIdle(); // the requeued gamma embed fails
      expect(text()).toContain('alpha'); // beta was never written
      expect(text()).not.toContain('beta');

      // Still stale by content, however much later the rows were written.
      expect(reembedStaleWikiPages()).toBe(1);
      await whenEmbedsIdle();

      // Embedder back: the sweep embeds the latest text.
      mode = 'ok';
      expect(syncEmbeddingsToActiveModel({ force: true })).toBe(1);
      await whenEmbedsIdle();
      expect(text()).toContain('gamma');
      expect(reembedStaleWikiPages()).toBe(0);
    } finally {
      s.deleteWikiEmbeddingsByPage.run(id);
      deletePage(projectId, slug);
    }
  });
});

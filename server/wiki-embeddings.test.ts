import { describe, it, expect, afterEach, afterAll, vi } from 'vitest';
import { randomUUID } from 'crypto';
import {
  chunkMarkdown,
  cosineSimilarity,
  normalizeScores,
  rankHybrid,
  encodeEmbedding,
  decodeEmbedding,
  defaultEmbedClient,
  DEFAULT_MODEL,
  searchWiki,
  type FtsHit,
  type SemanticHit,
} from './wiki-embeddings.js';
import { getStmts } from './db.js';
import type { WikiPageRow } from './types.js';

function mkPage(id: string, title = 'T', slug = 's'): WikiPageRow {
  return {
    id,
    project_id: 'proj',
    title,
    slug,
    content: '',
    category: 'general',
    updated_by: 'u',
    created_at: 'now',
    updated_at: 'now',
    version: 1,
  };
}

describe('chunkMarkdown', () => {
  it('returns no chunks for empty input', () => {
    expect(chunkMarkdown('')).toEqual([]);
    expect(chunkMarkdown('   \n\n  ')).toEqual([]);
  });

  it('returns a single chunk for short content', () => {
    const chunks = chunkMarkdown('# Hello\n\nShort body.');
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.idx).toBe(0);
    expect(chunks[0]!.text).toContain('Hello');
  });

  it('splits on paragraph boundaries when exceeding maxChars', () => {
    // Build 5 paragraphs of 400 chars each; maxChars=1000 should produce ~3 chunks.
    const para = (n: number) => `P${n} ` + 'x'.repeat(396);
    const doc = [0, 1, 2, 3, 4].map(para).join('\n\n');
    const chunks = chunkMarkdown(doc, 1000, 100);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.length).toBeLessThanOrEqual(5);
    // Each chunk should contain at least one paragraph marker.
    for (const c of chunks) {
      expect(c.text.length).toBeLessThanOrEqual(1200); // maxChars + overlap slack
    }
  });

  it('hard-slices a single paragraph larger than maxChars', () => {
    const mega = 'y'.repeat(5000);
    const chunks = chunkMarkdown(mega, 1000, 100);
    expect(chunks.length).toBeGreaterThan(1);
    // Total coverage should cover the full input (with overlap → more than 5000).
    const total = chunks.reduce((acc, c) => acc + c.text.length, 0);
    expect(total).toBeGreaterThanOrEqual(5000);
  });

  it('includes overlap between chunks for continuity', () => {
    const para = 'Z'.repeat(500);
    const doc = Array.from({ length: 6 }, () => para).join('\n\n');
    const chunks = chunkMarkdown(doc, 1000, 200);
    // We can't assert exact positions, but sibling chunks should share some tail/head text.
    if (chunks.length >= 2) {
      const tail = chunks[0]!.text.slice(-50);
      const head = chunks[1]!.text.slice(0, 250);
      expect(head).toContain(tail.slice(0, 10));
    }
  });
});

describe('cosineSimilarity', () => {
  it('returns 1 for identical vectors', () => {
    expect(cosineSimilarity([1, 2, 3], [1, 2, 3])).toBeCloseTo(1, 5);
  });

  it('returns 0 for orthogonal vectors', () => {
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0, 5);
  });

  it('returns -1 for opposite vectors', () => {
    expect(cosineSimilarity([1, 2], [-1, -2])).toBeCloseTo(-1, 5);
  });

  it('handles zero vectors without NaN', () => {
    expect(cosineSimilarity([0, 0], [1, 2])).toBe(0);
  });

  it('handles mismatched lengths', () => {
    expect(cosineSimilarity([1, 2], [1, 2, 3])).toBe(0);
  });
});

describe('encodeEmbedding / decodeEmbedding', () => {
  it('round-trips through BLOB', () => {
    const values = [0.1, -0.2, 0.3, 1.5, -1.5];
    const buf = encodeEmbedding(values);
    const out = decodeEmbedding(buf);
    expect(out.length).toBe(values.length);
    for (let i = 0; i < values.length; i++) {
      expect(out[i]).toBeCloseTo(values[i]!, 5);
    }
  });
});

describe('normalizeScores', () => {
  it('maps to [0, 1]', () => {
    expect(normalizeScores([1, 2, 3, 4, 5])).toEqual([0, 0.25, 0.5, 0.75, 1]);
  });

  it('returns all 1s when scores are equal (avoids div-by-zero)', () => {
    expect(normalizeScores([3, 3, 3])).toEqual([1, 1, 1]);
  });

  it('handles empty input', () => {
    expect(normalizeScores([])).toEqual([]);
  });
});

describe('rankHybrid', () => {
  const pageA = mkPage('a', 'Alpha', 'alpha');
  const pageB = mkPage('b', 'Beta', 'beta');
  const pageC = mkPage('c', 'Gamma', 'gamma');
  const lookup = new Map([
    ['a', pageA],
    ['b', pageB],
    ['c', pageC],
  ]);

  it('blends FTS and semantic scores 50/50 by default', () => {
    // pageA is top FTS, pageC is top semantic — a page that wins both should beat either.
    // Give pageB a strong position in both streams.
    const fts: FtsHit[] = [
      { pageId: 'a', page: pageA, bm25Rank: -5 },
      { pageId: 'b', page: pageB, bm25Rank: -4 },
      { pageId: 'c', page: pageC, bm25Rank: -1 },
    ];
    const semantic: SemanticHit[] = [
      { pageId: 'c', chunkIdx: 0, chunkText: 'c-chunk', score: 0.9 },
      { pageId: 'b', chunkIdx: 0, chunkText: 'b-chunk', score: 0.8 },
      { pageId: 'a', chunkIdx: 0, chunkText: 'a-chunk', score: 0.2 },
    ];

    const ranked = rankHybrid(fts, semantic, lookup);
    expect(ranked[0]!.page.id).toBe('b');
    const ids = ranked.map((r) => r.page.id);
    expect(ids).toContain('a');
    expect(ids).toContain('c');
  });

  it('honors custom weights — 100% FTS ignores semantic scores', () => {
    const fts: FtsHit[] = [
      { pageId: 'a', page: pageA, bm25Rank: -5 },
      { pageId: 'b', page: pageB, bm25Rank: -1 },
    ];
    const semantic: SemanticHit[] = [
      { pageId: 'b', chunkIdx: 0, chunkText: 'b', score: 0.99 },
      { pageId: 'a', chunkIdx: 0, chunkText: 'a', score: 0.1 },
    ];
    const ranked = rankHybrid(fts, semantic, lookup, { ftsWeight: 1, semanticWeight: 0 });
    expect(ranked[0]!.page.id).toBe('a'); // FTS says a is better
  });

  it('handles pages present in only one stream', () => {
    const fts: FtsHit[] = [{ pageId: 'a', page: pageA, bm25Rank: -3 }];
    const semantic: SemanticHit[] = [{ pageId: 'b', chunkIdx: 0, chunkText: 'b', score: 0.7 }];
    const ranked = rankHybrid(fts, semantic, lookup);
    const ids = ranked.map((r) => r.page.id);
    expect(ids).toEqual(expect.arrayContaining(['a', 'b']));
    // Each should have a 0 on the missing side.
    const a = ranked.find((r) => r.page.id === 'a')!;
    const b = ranked.find((r) => r.page.id === 'b')!;
    expect(a.semanticScore).toBe(0);
    expect(b.ftsScore).toBe(0);
  });

  it('respects the limit', () => {
    const fts: FtsHit[] = Array.from({ length: 10 }, (_, i) => ({
      pageId: String(i),
      page: mkPage(String(i)),
      bm25Rank: -i,
    }));
    const semantic: SemanticHit[] = [];
    const lookup2 = new Map(fts.map((h) => [h.pageId, h.page]));
    const ranked = rankHybrid(fts, semantic, lookup2, { limit: 3 });
    expect(ranked).toHaveLength(3);
  });

  it('keeps best-scoring chunk per page for semanticScore', () => {
    const fts: FtsHit[] = [];
    const semantic: SemanticHit[] = [
      { pageId: 'a', chunkIdx: 0, chunkText: 'low', score: 0.1 },
      { pageId: 'a', chunkIdx: 1, chunkText: 'high', score: 0.9 },
    ];
    const ranked = rankHybrid(fts, semantic, lookup);
    expect(ranked[0]!.matchedChunk).toBe('high');
  });

  it('exposes rawSemanticScore as the raw cosine (pre-normalization), unlike semanticScore', () => {
    // Two pages with distinct raw cosines. semanticScore is min-max normalized
    // (top → 1, bottom → 0); rawSemanticScore must preserve the true cosine so a
    // fixed relevance floor can be applied.
    const fts: FtsHit[] = [];
    const semantic: SemanticHit[] = [
      { pageId: 'a', chunkIdx: 0, chunkText: 'a', score: 0.82 },
      { pageId: 'b', chunkIdx: 0, chunkText: 'b', score: 0.44 },
    ];
    const ranked = rankHybrid(fts, semantic, lookup);
    const a = ranked.find((r) => r.page.id === 'a')!;
    const b = ranked.find((r) => r.page.id === 'b')!;
    expect(a.rawSemanticScore).toBeCloseTo(0.82, 5);
    expect(b.rawSemanticScore).toBeCloseTo(0.44, 5);
    // Normalized scores are stretched to [0, 1] and differ from the raw cosine.
    expect(a.semanticScore).toBeCloseTo(1, 5);
    expect(b.semanticScore).toBeCloseTo(0, 5);
  });

  it('leaves rawSemanticScore undefined for FTS-only pages', () => {
    const fts: FtsHit[] = [{ pageId: 'a', page: pageA, bm25Rank: -3 }];
    const ranked = rankHybrid(fts, [], lookup);
    expect(ranked[0]!.rawSemanticScore).toBeUndefined();
  });
});

describe('DEFAULT_MODEL', () => {
  it('points at the supported gemini-embedding-001 model (text-embedding-004 was shut down 2026-01-14)', () => {
    // Guard against accidentally regressing to the deprecated model.
    // GEMINI_EMBED_MODEL env override could change this — only assert in the
    // common case where it is unset.
    if (!process.env.GEMINI_EMBED_MODEL) {
      expect(DEFAULT_MODEL).toBe('gemini-embedding-001');
    }
    expect(DEFAULT_MODEL).not.toBe('text-embedding-004');
  });
});

describe('defaultEmbedClient', () => {
  const origFetch = globalThis.fetch;
  const origKey = process.env.GEMINI_API_KEY;

  afterEach(() => {
    globalThis.fetch = origFetch;
    if (origKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = origKey;
  });

  it('targets the configured model on v1beta with batchEmbedContents', async () => {
    process.env.GEMINI_API_KEY = 'test-key';
    const calls: { url: string; init: RequestInit }[] = [];
    globalThis.fetch = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ embeddings: [{ values: [0.1, 0.2, 0.3] }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const out = await defaultEmbedClient.embedTexts(['hello'], 'RETRIEVAL_QUERY');
    expect(out).toEqual([{ values: [0.1, 0.2, 0.3] }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(DEFAULT_MODEL)}:batchEmbedContents`,
    );
    // We don't assert the exact key value because config.geminiApiKey may
    // override the env var — only that an API key header is being sent.
    expect((calls[0]!.init.headers as Record<string, string>)['x-goog-api-key']).toBeTruthy();
    const body = JSON.parse(calls[0]!.init.body as string);
    expect(body.requests).toHaveLength(1);
    expect(body.requests[0].model).toBe(`models/${DEFAULT_MODEL}`);
    expect(body.requests[0].taskType).toBe('RETRIEVAL_QUERY');
    expect(body.requests[0].content.parts[0].text).toBe('hello');
  });

  it('pins the exact request body shape for gemini-embedding-001', async () => {
    // Regression guard from PR #698 — text-embedding-004 was silently dropped
    // from v1beta and embedPage / query embed both started 404ing because
    // nothing pinned the precise body shape Gemini's batchEmbedContents
    // accepts. If Gemini changes the contract again, this should fail loudly.
    process.env.GEMINI_API_KEY = 'test-key';
    const calls: { url: string; init: RequestInit }[] = [];
    globalThis.fetch = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ embeddings: [{ values: [0.1, 0.2] }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    await defaultEmbedClient.embedTexts(['hello'], 'RETRIEVAL_DOCUMENT');

    expect(calls).toHaveLength(1);
    const { url, init } = calls[0]!;

    expect(url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:batchEmbedContents',
    );
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(typeof headers['x-goog-api-key']).toBe('string');
    expect(headers['x-goog-api-key']!.length).toBeGreaterThan(0);
    expect(headers['Content-Type']).toBe('application/json');

    const body = JSON.parse(init.body as string);
    expect(body.requests).toHaveLength(1);
    expect(body.requests[0]).toEqual({
      model: 'models/gemini-embedding-001',
      content: { parts: [{ text: 'hello' }] },
      taskType: 'RETRIEVAL_DOCUMENT',
    });
  });

  it('honors the GEMINI_EMBED_MODEL override at module load time', async () => {
    // The env var is read at module-load (DEFAULT_MODEL is a const). We
    // can still verify the override path works by re-importing the module
    // fresh with the env var set.
    const origModel = process.env.GEMINI_EMBED_MODEL;
    process.env.GEMINI_API_KEY = 'test-key';
    process.env.GEMINI_EMBED_MODEL = 'custom-embed-model';
    try {
      vi.resetModules();
      const fresh = await import('./wiki-embeddings.js');
      const calls: { url: string; init: RequestInit }[] = [];
      globalThis.fetch = vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ embeddings: [{ values: [0.1] }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch;

      await fresh.defaultEmbedClient.embedTexts(['hi'], 'RETRIEVAL_QUERY');

      const { url, init } = calls[0]!;
      expect(url).toContain('/models/custom-embed-model:batchEmbedContents');
      const body = JSON.parse(init.body as string);
      expect(body.requests[0].model).toBe('models/custom-embed-model');
      expect(body.requests[0].taskType).toBe('RETRIEVAL_QUERY');
    } finally {
      if (origModel === undefined) delete process.env.GEMINI_EMBED_MODEL;
      else process.env.GEMINI_EMBED_MODEL = origModel;
      vi.resetModules();
    }
  });

  it('throws an informative error when Gemini returns 404 for an unknown model', async () => {
    process.env.GEMINI_API_KEY = 'test-key';
    globalThis.fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          error: {
            code: 404,
            message: 'models/text-embedding-004 is not found for API version v1beta',
            status: 'NOT_FOUND',
          },
        }),
        { status: 404, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    await expect(defaultEmbedClient.embedTexts(['hi'])).rejects.toThrow(
      /Gemini embed failed \(404\)/,
    );
  });

  it('returns [] without calling fetch for an empty input list', async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const out = await defaultEmbedClient.embedTexts([]);
    expect(out).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('searchWiki semantic skips stale-model rows in SQL', () => {
  const projectId = `wiki-model-filter-${randomUUID().slice(0, 8)}`;
  const livePageId = randomUUID();
  const stalePageId = randomUUID();
  const origKey = process.env.GEMINI_API_KEY;

  afterAll(() => {
    if (origKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = origKey;
    const s = getStmts();
    s.deleteWikiEmbeddingsByPage.run(livePageId);
    s.deleteWikiEmbeddingsByPage.run(stalePageId);
    s.deleteWikiPage.run(projectId, 'live-page');
    s.deleteWikiPage.run(projectId, 'stale-page');
  });

  it('does not return a perfect-match row stored under a retired embedding model', async () => {
    process.env.GEMINI_API_KEY = 'test-key';
    const s = getStmts();
    s.createWikiPage.run(
      livePageId,
      projectId,
      'Live page',
      'live-page',
      'current model chunk',
      'general',
      'test',
    );
    s.createWikiPage.run(
      stalePageId,
      projectId,
      'Stale page',
      'stale-page',
      'retired model chunk',
      'general',
      'test',
    );

    // Query + stale row share [1, 0, 0] (cosine = 1). The live row is a weaker
    // match. If stale-model rows still reach the JS cosine loop they win.
    const queryVec = [1, 0, 0];
    s.upsertWikiEmbedding.run(
      livePageId,
      projectId,
      0,
      'current model chunk',
      encodeEmbedding([0.2, 0.8, 0]),
      DEFAULT_MODEL,
      null,
    );
    s.upsertWikiEmbedding.run(
      stalePageId,
      projectId,
      0,
      'retired model chunk',
      encodeEmbedding(queryVec),
      'text-embedding-004',
      null,
    );

    const results = await searchWiki(projectId, 'anything', {
      mode: 'semantic',
      limit: 5,
      client: {
        async embedTexts() {
          return [{ values: queryVec }];
        },
      },
    });

    expect(results.map((r) => r.id)).toEqual([livePageId]);
    expect(results.some((r) => r.id === stalePageId)).toBe(false);
  });
});

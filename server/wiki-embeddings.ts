/**
 * Wiki semantic search — embedding pipeline + hybrid ranker.
 *
 * - Chunker splits markdown into overlapping ~char-sized chunks (char count is a
 *   close-enough proxy for tokens at our scale; ~4 chars per token).
 * - Two embedding providers (`embedding-provider.ts`): Gemini's
 *   `gemini-embedding-001` REST endpoint (or `GEMINI_EMBED_MODEL`) when a key
 *   is configured, otherwise the bundled local model (`local-embeddings.ts`).
 *   Each stored row is tagged with the model that produced it, and search only
 *   reads rows of the active model. Swappable via `setEmbedClient` so tests
 *   don't hit the network.
 *   NOTE: the legacy `text-embedding-004` model was shut down on 2026-01-14
 *   (https://ai.google.dev/gemini-api/docs/deprecations) and started
 *   returning 404 NOT_FOUND on `v1beta`. `gemini-embedding-001` is the
 *   current text-only embedding model on `v1beta:batchEmbedContents`. The
 *   embedding spaces are not compatible across model families — any rows
 *   persisted under the old model name are stale (different dim) and are
 *   excluded in SQL (`WHERE model = ?`) so they are never loaded or decoded
 *   on the retrieval hot path. Operators should re-run the backfill endpoint
 *   after deploying.
 * - `rankHybrid` blends normalized FTS5 BM25 with cosine similarity (50/50 by
 *   default). Input is a list of FTS hits + a list of embedding rows for the
 *   project; output is a sorted list of (page, score, chunk) triples.
 *
 * BLOB format: raw Float32Array bytes (embedding.length * 4 bytes). Little-endian
 * by host convention — we always encode/decode with the same helper so it
 * doesn't matter as long as the db isn't moved to a different-endian machine,
 * which is not a realistic concern.
 */
import crypto from 'crypto';
import { db, stmts } from './db.js';
import type Database from 'better-sqlite3';
import type { Stmts, WikiPageRow } from './types.js';
import config from './config.js';
import { resolveEmbeddingProvider, type EmbeddingProvider } from './embedding-provider.js';
import {
  LOCAL_MODEL_TAG,
  LocalEmbeddingsUnavailableError,
  createLocalEmbedClient,
  createWorkerRunner,
  localModelCacheDir,
} from './local-embeddings.js';

// Types

export interface EmbeddingVector {
  values: number[];
}

export interface EmbedClient {
  embedTexts(texts: string[], taskType?: EmbedTaskType): Promise<EmbeddingVector[]>;
}

export type EmbedTaskType = 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY' | 'SEMANTIC_SIMILARITY';

export interface Chunk {
  idx: number;
  text: string;
}

export interface EmbeddingRow {
  page_id: string;
  chunk_idx: number;
  chunk_text: string;
  embedding: Buffer;
  model: string;
}

export interface SearchResultRow {
  id: string;
  project_id: string;
  title: string;
  slug: string;
  category: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
  score: number;
  ftsScore?: number;
  semanticScore?: number;
  /**
   * Raw cosine similarity of the best-matching chunk, in `[-1, 1]`, BEFORE the
   * min-max normalization that `semanticScore` carries. This is an absolute
   * measure of semantic relevance suitable for a fixed threshold (a relevance
   * floor); `semanticScore`/`score` are normalized per-result-set and so cannot
   * be compared against a constant. Undefined when the page had no semantic hit
   * (FTS-only) or on the FTS fallback path.
   */
  rawSemanticScore?: number;
  matchedChunk?: string;
  snippet?: string;
}

export type SearchMode = 'hybrid' | 'semantic' | 'fts';

// Chunker

const DEFAULT_CHUNK_CHARS = 3000; // ~750 tokens
const DEFAULT_OVERLAP_CHARS = 400; // ~100 tokens
// The local model reads at most 512 tokens per input; larger chunks would be
// truncated, so it gets ~450-token chunks.
export const LOCAL_CHUNK_CHARS = 1800;
export const LOCAL_OVERLAP_CHARS = 300;

/**
 * Split a markdown blob into overlapping chunks. Prefers paragraph boundaries
 * when the running buffer exceeds `maxChars`; falls back to hard-slicing if a
 * single paragraph is larger than the target. `overlap` chars of the tail are
 * carried into the next chunk so retrieval at the seam isn't penalized.
 */
export function chunkMarkdown(
  content: string,
  maxChars: number = DEFAULT_CHUNK_CHARS,
  overlap: number = DEFAULT_OVERLAP_CHARS,
): Chunk[] {
  const normalized = (content || '').trim();
  if (!normalized) return [];

  const chunks: Chunk[] = [];
  let buffer = '';
  const paragraphs = normalized.split(/\n{2,}/);

  const flush = (): void => {
    const text = buffer.trim();
    if (!text) return;
    chunks.push({ idx: chunks.length, text });
    // Seed the next buffer with the tail overlap so continuity is preserved.
    buffer = overlap > 0 && text.length > overlap ? text.slice(-overlap) + '\n\n' : '';
  };

  for (const para of paragraphs) {
    // If the paragraph alone exceeds maxChars, flush what we have and hard-slice.
    if (para.length > maxChars) {
      if (buffer.trim()) flush();
      let offset = 0;
      while (offset < para.length) {
        const slice = para.slice(offset, offset + maxChars);
        chunks.push({ idx: chunks.length, text: slice.trim() });
        offset += maxChars - overlap;
        if (maxChars - overlap <= 0) break; // safety
      }
      continue;
    }

    if (buffer.length + para.length + 2 > maxChars) {
      flush();
    }
    buffer += (buffer ? '\n\n' : '') + para;
  }
  if (buffer.trim()) flush();

  return chunks;
}

// BLOB encoding

export function encodeEmbedding(values: number[]): Buffer {
  const arr = new Float32Array(values);
  return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
}

export function decodeEmbedding(blob: Buffer): Float32Array {
  // Buffer may be a view into a larger ArrayBuffer — copy to be safe.
  const ab = blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength);
  return new Float32Array(ab);
}

// Cosine similarity

export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

// Gemini REST client

// Gemini's `text-embedding-004` was deprecated and shut down on 2026-01-14
// (https://ai.google.dev/gemini-api/docs/deprecations). Default to its
// recommended replacement, `gemini-embedding-001`, which uses the same
// `embedContent` / `batchEmbedContents` shape on the `v1beta` endpoint but
// returns vectors of a different dimensionality, so existing stored
// embeddings under the old model name are NOT compatible and should be
// re-generated via the backfill endpoint. `GEMINI_EMBED_MODEL` env override
// is preserved for staging/testing alternative models.
const EMBED_REQUEST_TIMEOUT_MS = 60_000;

export const DEFAULT_MODEL = process.env.GEMINI_EMBED_MODEL || 'gemini-embedding-001';

class MissingGeminiKeyError extends Error {
  constructor() {
    super(
      'GEMINI_API_KEY is not set and config.geminiApiKey is empty — wiki embeddings require a Gemini API key.',
    );
    this.name = 'MissingGeminiKeyError';
  }
}

function resolveApiKey(): string {
  const key =
    (config as { geminiApiKey?: string | null }).geminiApiKey || process.env.GEMINI_API_KEY || '';
  if (!key) throw new MissingGeminiKeyError();
  return key;
}

/**
 * Gemini client. Uses `batchEmbedContents` to embed up to ~100 texts per
 * request. Throws `MissingGeminiKeyError` without an API key.
 */
export const geminiEmbedClient: EmbedClient = {
  async embedTexts(texts: string[], taskType: EmbedTaskType = 'RETRIEVAL_DOCUMENT') {
    if (texts.length === 0) return [];
    const apiKey = resolveApiKey();
    const model = DEFAULT_MODEL;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:batchEmbedContents`;

    const body = {
      requests: texts.map((text) => ({
        model: `models/${model}`,
        content: { parts: [{ text }] },
        taskType,
      })),
    };

    const res = await fetch(url, {
      // A hung call would pin one of the few embed slots indefinitely.
      signal: AbortSignal.timeout(EMBED_REQUEST_TIMEOUT_MS),
      method: 'POST',
      headers: {
        'x-goog-api-key': apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Gemini embed failed (${res.status}): ${text.slice(0, 500)}`);
    }

    const parsed = (await res.json()) as {
      embeddings?: { values?: number[]; value?: number[] }[];
    };
    const embs = parsed.embeddings ?? [];
    return embs.map((e) => ({ values: e.values ?? e.value ?? [] }));
  },
};

export const localEmbedClient = createLocalEmbedClient({
  createRunner: () => createWorkerRunner(localModelCacheDir(config.dataDir)),
});

/** Embedding model tag of a provider, as stored in the `model` column. */
export function modelTagFor(provider: EmbeddingProvider): string | null {
  if (provider === 'gemini') return DEFAULT_MODEL;
  if (provider === 'local') return LOCAL_MODEL_TAG;
  return null;
}

/** Model whose rows search reads and new embeds write; null when embeddings are off. */
export function activeModelTag(): string | null {
  return modelTagFor(resolveEmbeddingProvider());
}

const offEmbedClient: EmbedClient = {
  embedTexts: () => Promise.reject(new Error('Embeddings are turned off (embeddingProvider: off)')),
};

/** The client that produces vectors for `modelTagFor(provider)`. */
export function clientForProvider(provider: EmbeddingProvider): EmbedClient {
  if (provider === 'gemini') return geminiEmbedClient;
  if (provider === 'local') return localEmbedClient;
  return offEmbedClient;
}

/** Dispatches to the active provider's client, re-resolved on every call. */
export const defaultEmbedClient: EmbedClient = {
  embedTexts(texts, taskType) {
    return clientForProvider(resolveEmbeddingProvider()).embedTexts(texts, taskType);
  },
};

let activeEmbedClient: EmbedClient = defaultEmbedClient;

export function setEmbedClient(client: EmbedClient | null): void {
  activeEmbedClient = client ?? defaultEmbedClient;
}

export function getEmbedClient(): EmbedClient {
  return activeEmbedClient;
}

/** True when the host has a Gemini API key, whichever provider is active. */
export function isGeminiConfigured(): boolean {
  try {
    resolveApiKey();
    return true;
  } catch {
    return false;
  }
}

/**
 * True when semantic search can run now: a provider is active and, for the
 * local model, no recent load failure is inside its retry window.
 */
export function isSemanticSearchAvailable(): boolean {
  return availableFor(resolveEmbeddingProvider(), activeEmbedClient);
}

function availableFor(provider: EmbeddingProvider, client: EmbedClient): boolean {
  if (provider === 'off') return false;
  // The retry window belongs to the bundled client; an injected one is trusted.
  if (provider === 'local' && client === defaultEmbedClient) return localEmbedClient.isUsable();
  return true;
}

export interface PinnedEmbedder {
  provider: EmbeddingProvider;
  /** Tag written with, and read back by, this embedder's vectors. */
  model: string;
  client: EmbedClient;
}

/**
 * Resolve the provider once for a whole operation (one page, one index run,
 * one search) and bind its client to its model tag. Calls that awaited across
 * a provider switch would otherwise embed with the new provider and store or
 * compare under the old tag. An injected client (tests) is used as is.
 * Returns null when embeddings are off or unavailable.
 */
export function pinEmbedder(client: EmbedClient = activeEmbedClient): PinnedEmbedder | null {
  const provider = resolveEmbeddingProvider();
  const model = modelTagFor(provider);
  if (!model || !availableFor(provider, client)) return null;
  return {
    provider,
    model,
    client: client === defaultEmbedClient ? clientForProvider(provider) : client,
  };
}

export interface EmbeddingStatus {
  /** Host has a Gemini key (kept for older clients; not the same as semantic search being on). */
  geminiConfigured: boolean;
  embeddingProvider: EmbeddingProvider;
  /** Semantic and hybrid modes will embed the query; false means FTS fallback. */
  semanticAvailable: boolean;
}

export function embeddingStatus(): EmbeddingStatus {
  return {
    geminiConfigured: isGeminiConfigured(),
    embeddingProvider: resolveEmbeddingProvider(),
    semanticAvailable: isSemanticSearchAvailable(),
  };
}

/** Chunk sizes that fit the active provider's input limit. */
export function chunkSizesFor(provider: EmbeddingProvider): { maxChars: number; overlap: number } {
  return provider === 'local'
    ? { maxChars: LOCAL_CHUNK_CHARS, overlap: LOCAL_OVERLAP_CHARS }
    : { maxChars: DEFAULT_CHUNK_CHARS, overlap: DEFAULT_OVERLAP_CHARS };
}

// Embed pipeline

export const EMBED_BATCH_SIZE = 100;

export interface EmbedPageResult {
  pageId: string;
  chunks: number;
  skipped?: boolean;
  error?: string;
}

/** The text a page's vectors are built from; the title carries meaning for search. */
export function pageEmbedText(page: { title: string; content: string | null }): string {
  return `# ${page.title}\n\n${page.content || ''}`.trim();
}

/** Stored with each row as `source_hash`: identifies exactly what was embedded. */
export function sourceHashOf(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex');
}

/**
 * Embed a single page: chunk, embed with the active provider, persist vectors
 * tagged with its model. Idempotent: always replaces the page's rows.
 * Non-throwing on failure; callers (wiki create/update hooks) should never
 * have saves blocked by embedding errors. Returns `skipped=true` when
 * embeddings are off or the local model is unavailable.
 */
export async function embedPage(
  projectId: string,
  page: { id: string; title: string; content: string },
  client: EmbedClient = activeEmbedClient,
): Promise<EmbedPageResult> {
  const s = stmts as Stmts;

  const pinned = pinEmbedder(client);
  const { maxChars, overlap } = chunkSizesFor(pinned?.provider ?? resolveEmbeddingProvider());

  const fullText = pageEmbedText(page);
  const sourceHash = sourceHashOf(fullText);
  const chunks = chunkMarkdown(fullText, maxChars, overlap);

  if (chunks.length === 0) {
    s.deleteWikiEmbeddingsByPage.run(page.id);
    return { pageId: page.id, chunks: 0 };
  }

  if (!pinned) {
    return { pageId: page.id, chunks: 0, skipped: true, error: 'embeddings unavailable' };
  }
  const { model } = pinned;

  try {
    // batchEmbedContents caps requests per call; long uploaded documents
    // easily exceed that, so embed in fixed-size batches.
    const vectors: EmbeddingVector[] = [];
    for (let i = 0; i < chunks.length; i += EMBED_BATCH_SIZE) {
      const batch = chunks.slice(i, i + EMBED_BATCH_SIZE).map((c) => c.text);
      vectors.push(...(await pinned.client.embedTexts(batch, 'RETRIEVAL_DOCUMENT')));
    }
    if (vectors.length !== chunks.length) {
      throw new Error(`Embedder returned ${vectors.length} embeddings for ${chunks.length} chunks`);
    }

    // Write only if these vectors still describe the page as search will read
    // it: the active model is the one that produced them and the stored page
    // still has the text that was embedded. The check and the write share one
    // synchronous transaction, so nothing can change in between. A stale
    // result is dropped and the page queued again (an edit already queued
    // itself; the queue coalesces), so rows never claim text they weren't
    // built from.
    const write = (db as Database.Database).transaction((): string | null => {
      const active = activeModelTag();
      if (active !== model) return `embedding model changed from ${model} to ${active ?? 'off'}`;
      const current = s.getWikiPageById.get(page.id) as WikiPageRow | undefined;
      if (!current) return 'page no longer exists';
      if (sourceHashOf(pageEmbedText(current)) !== sourceHash)
        return 'page changed while embedding';
      s.deleteWikiEmbeddingsByPage.run(page.id);
      chunks.forEach((c, i) => {
        s.upsertWikiEmbedding.run(
          page.id,
          projectId,
          c.idx,
          c.text,
          encodeEmbedding(vectors[i]!.values),
          model,
          sourceHash,
        );
      });
      return null;
    });
    const stale = write();
    if (stale) {
      if (stale !== 'page no longer exists' && activeModelTag()) {
        scheduleEmbedPage(projectId, { id: page.id });
      }
      return { pageId: page.id, chunks: 0, skipped: true, error: `${stale}; discarded` };
    }

    return { pageId: page.id, chunks: chunks.length };
  } catch (err) {
    const message = (err as Error).message;
    // The local client already logged its failure once; don't repeat it per page.
    if (err instanceof LocalEmbeddingsUnavailableError) {
      return { pageId: page.id, chunks: 0, skipped: true, error: message };
    }
    console.warn('[wiki-embeddings] embedPage failed for', page.id, message);
    return { pageId: page.id, chunks: 0, error: message };
  }
}

/** Background embeds allowed at once. */
export const MAX_CONCURRENT_EMBEDS = 2;

// Pending work is keyed by page id and holds no page text: the text is read
// from the database when the embed runs. Memory stays O(distinct pages) no
// matter how fast pages are written, repeated saves of one page coalesce into
// one embed of its latest text, and a page that no longer exists (deleted, or
// its save rolled back) is simply skipped.
const pendingEmbeds = new Map<string, string>(); // pageId -> projectId
const runningEmbeds = new Set<string>();
let embedsIdle: Promise<void> = Promise.resolve();
let resolveIdle: (() => void) | null = null;

function pumpEmbeds(): void {
  for (const [pageId, projectId] of pendingEmbeds) {
    if (runningEmbeds.size >= MAX_CONCURRENT_EMBEDS) return;
    // A page already embedding waits; its newer text runs after.
    if (runningEmbeds.has(pageId)) continue;
    pendingEmbeds.delete(pageId);
    runningEmbeds.add(pageId);
    void (async () => {
      try {
        const page = (stmts as Stmts).getWikiPageById.get(pageId) as WikiPageRow | undefined;
        if (page) await embedPage(projectId, page);
      } catch (e) {
        console.warn('[wiki-embeddings] background embed error:', (e as Error).message);
      } finally {
        runningEmbeds.delete(pageId);
        if (pendingEmbeds.size === 0 && runningEmbeds.size === 0) {
          resolveIdle?.();
          resolveIdle = null;
        }
        pumpEmbeds();
      }
    })();
  }
}

/**
 * Queue a background (re-)embed after a wiki save. Never blocks the save and
 * never throws; the backfill endpoint exists for manual re-runs.
 */
export function scheduleEmbedPage(projectId: string, page: { id: string }): void {
  if (pendingEmbeds.size === 0 && runningEmbeds.size === 0) {
    embedsIdle = new Promise((r) => (resolveIdle = r));
  }
  pendingEmbeds.set(page.id, projectId);
  // Next tick, so a surrounding transaction commits (or rolls back) first.
  setImmediate(pumpEmbeds);
}

export function embedQueueStats(): { pending: number; running: number } {
  return { pending: pendingEmbeds.size, running: runningEmbeds.size };
}

/** Resolves once no embeds are pending or running (tests). */
export function whenEmbedsIdle(): Promise<void> {
  return pendingEmbeds.size === 0 && runningEmbeds.size === 0 ? Promise.resolve() : embedsIdle;
}

export function deletePageEmbeddings(pageId: string): void {
  (stmts as Stmts).deleteWikiEmbeddingsByPage.run(pageId);
}

// Model-switch re-embed

/**
 * Queue a background embed for every page whose vectors under the active model
 * are missing or were built from other text than the page holds now: pages
 * never embedded, pages embedded by another provider or model, and pages
 * edited while embeddings were off, unavailable or failing. Freshness is the
 * stored `source_hash` against the hash of the page's current text, not a
 * timestamp. Uses the save-time queue, so it shares its concurrency cap. FTS
 * search is unaffected throughout. Returns the number queued.
 */
export function reembedStaleWikiPages(): number {
  const model = activeModelTag();
  if (!model || !isSemanticSearchAvailable()) return 0;
  const database = db as Database.Database;
  // A page's rows are always written together (one transaction, one model,
  // one hash), so chunk 0 speaks for the page.
  const stored = new Map(
    (
      database
        .prepare(
          'SELECT page_id, source_hash FROM wiki_embeddings WHERE model = ? AND chunk_idx = 0',
        )
        .all(model) as { page_id: string; source_hash: string | null }[]
    ).map((r) => [r.page_id, r.source_hash]),
  );
  const pages = database.prepare('SELECT id, project_id, title, content FROM wiki_pages').all() as {
    id: string;
    project_id: string;
    title: string;
    content: string | null;
  }[];
  let queued = 0;
  for (const p of pages) {
    if (stored.get(p.id) === sourceHashOf(pageEmbedText(p))) continue;
    scheduleEmbedPage(p.project_id, { id: p.id });
    queued++;
  }
  if (queued > 0) {
    console.log(`[wiki-embeddings] queued ${queued} page(s) for ${model} embeddings`);
  }
  return queued;
}

let lastSweptModel: string | null = null;
let maintenanceStarted = false;

/**
 * Run the stale-page sweep when the active model differs from the last swept
 * one. Called at startup, after the Gemini key or provider setting changes,
 * and when the local model loads after a failure.
 */
export function syncEmbeddingsToActiveModel(opts: { force?: boolean } = {}): number {
  const model = activeModelTag();
  if (!model) {
    lastSweptModel = null;
    return 0;
  }
  if (!opts.force && model === lastSweptModel) return 0;
  const queued = reembedStaleWikiPages();
  if (isSemanticSearchAvailable()) lastSweptModel = model;
  return queued;
}

/** Start-up hook: one delayed sweep, plus a forced one whenever the local model recovers. */
export function startEmbeddingMaintenance(delayMs = 30_000): void {
  if (maintenanceStarted) return;
  maintenanceStarted = true;
  localEmbedClient.onReady(() => {
    setImmediate(() => syncEmbeddingsToActiveModel({ force: true }));
  });
  const t = setTimeout(() => syncEmbeddingsToActiveModel(), delayMs);
  t.unref();
}

// Hybrid ranker

/**
 * Normalize a list of scores to [0, 1] using min-max. Returns an identity map
 * when all scores are equal (avoids divide-by-zero).
 */
export function normalizeScores(scores: number[]): number[] {
  if (scores.length === 0) return [];
  let min = Infinity;
  let max = -Infinity;
  for (const s of scores) {
    if (s < min) min = s;
    if (s > max) max = s;
  }
  const range = max - min;
  if (range === 0) return scores.map(() => 1);
  return scores.map((s) => (s - min) / range);
}

export interface FtsHit {
  pageId: string;
  page: WikiPageRow;
  bm25Rank: number; // FTS5 `rank` — lower = better, typically negative
  snippet?: string;
}

export interface SemanticHit {
  pageId: string;
  chunkIdx: number;
  chunkText: string;
  score: number; // cosine similarity, [-1, 1]
}

export interface RankedResult {
  page: WikiPageRow;
  score: number;
  ftsScore: number;
  semanticScore: number;
  /** Raw cosine similarity (pre-normalization) of the best chunk; see `SearchResultRow.rawSemanticScore`. */
  rawSemanticScore?: number;
  matchedChunk?: string;
  snippet?: string;
}

/**
 * Blend FTS hits + semantic hits into a single ranked list. Weight defaults to
 * 50/50. FTS ranks are inverted (lower is better) and both streams are
 * min-max normalized before the weighted sum. Pages missing from one stream
 * get a 0 contribution from that side.
 */
export function rankHybrid(
  fts: FtsHit[],
  semantic: SemanticHit[],
  pageLookup: Map<string, WikiPageRow>,
  opts: { ftsWeight?: number; semanticWeight?: number; limit?: number } = {},
): RankedResult[] {
  const ftsWeight = opts.ftsWeight ?? 0.5;
  const semanticWeight = opts.semanticWeight ?? 0.5;
  const limit = opts.limit ?? 10;

  // Per-page best semantic score + the matching chunk text.
  const bestSemanticByPage = new Map<string, SemanticHit>();
  for (const s of semantic) {
    const prev = bestSemanticByPage.get(s.pageId);
    if (!prev || s.score > prev.score) bestSemanticByPage.set(s.pageId, s);
  }

  // FTS score = -rank (so higher is better). Then normalize across hits.
  const ftsPages = fts.map((h) => h.pageId);
  const ftsNorm = normalizeScores(fts.map((h) => -h.bm25Rank));
  const ftsScoreByPage = new Map<string, { score: number; snippet?: string }>();
  ftsPages.forEach((id, i) =>
    ftsScoreByPage.set(id, { score: ftsNorm[i]!, snippet: fts[i]!.snippet }),
  );

  const semPages = [...bestSemanticByPage.keys()];
  const semNorm = normalizeScores(semPages.map((id) => bestSemanticByPage.get(id)!.score));
  const semScoreByPage = new Map<string, number>();
  semPages.forEach((id, i) => semScoreByPage.set(id, semNorm[i]!));

  const allPageIds = new Set<string>([...ftsPages, ...semPages]);
  const results: RankedResult[] = [];

  for (const pageId of allPageIds) {
    const page = pageLookup.get(pageId);
    if (!page) continue;
    const ftsS = ftsScoreByPage.get(pageId)?.score ?? 0;
    const semS = semScoreByPage.get(pageId) ?? 0;
    const blended = ftsS * ftsWeight + semS * semanticWeight;
    results.push({
      page,
      score: blended,
      ftsScore: ftsS,
      semanticScore: semS,
      rawSemanticScore: bestSemanticByPage.get(pageId)?.score,
      matchedChunk: bestSemanticByPage.get(pageId)?.chunkText,
      snippet: ftsScoreByPage.get(pageId)?.snippet,
    });
  }

  results.sort((a, b) => b.score - a.score);
  return results.slice(0, limit);
}

// Search drivers

function runFts(projectId: string, query: string, limit: number): FtsHit[] {
  try {
    const rows = (db as Database.Database)
      .prepare(
        `
        SELECT wp.id, wp.project_id, wp.title, wp.slug, wp.content, wp.category,
               wp.updated_by, wp.created_at, wp.updated_at,
               snippet(wiki_pages_fts, 1, '<mark>', '</mark>', '...', 40) as snippet,
               rank
        FROM wiki_pages_fts fts
        JOIN wiki_pages wp ON wp.rowid = fts.rowid
        WHERE wiki_pages_fts MATCH ? AND wp.project_id = ?
        ORDER BY rank
        LIMIT ?
      `,
      )
      .all(query, projectId, limit) as (WikiPageRow & {
      snippet: string;
      rank: number;
    })[];
    return rows.map((r) => ({
      pageId: r.id,
      page: r,
      bm25Rank: r.rank,
      snippet: r.snippet,
    }));
  } catch {
    return [];
  }
}

function runSemantic(
  projectId: string,
  queryVector: number[],
  limit: number,
  model: string,
): SemanticHit[] {
  const s = stmts as Stmts;
  // Filter to the active embedding model in SQL. Embedding spaces across
  // models (Gemini vs the local model, or two Gemini models) are incompatible
  // and have different dimensionalities, so mismatched rows are dead weight
  // until the re-embed rewrites them. Excluding them in the query means we
  // never load or decode their BLOBs on the retrieval hot path.
  const rows = s.getWikiEmbeddingsByProject.all(projectId, model) as EmbeddingRow[];
  if (rows.length === 0) return [];
  const q = new Float32Array(queryVector);
  const scored = rows.map((r) => {
    const vec = decodeEmbedding(r.embedding);
    return {
      pageId: r.page_id,
      chunkIdx: r.chunk_idx,
      chunkText: r.chunk_text,
      score: cosineSimilarity(q, vec),
    };
  });
  scored.sort((a, b) => b.score - a.score);
  // Over-fetch so rankHybrid still has good coverage per page after dedup.
  return scored.slice(0, Math.max(limit * 5, 25));
}

function getPageLookup(pageIds: string[]): Map<string, WikiPageRow> {
  if (pageIds.length === 0) return new Map();
  const placeholders = pageIds.map(() => '?').join(',');
  const rows = (db as Database.Database)
    .prepare(`SELECT * FROM wiki_pages WHERE id IN (${placeholders})`)
    .all(...pageIds) as WikiPageRow[];
  return new Map(rows.map((r) => [r.id, r]));
}

export async function searchWiki(
  projectId: string,
  query: string,
  opts: {
    mode?: SearchMode;
    limit?: number;
    client?: EmbedClient;
    ftsWeight?: number;
    semanticWeight?: number;
  } = {},
): Promise<SearchResultRow[]> {
  const mode: SearchMode = opts.mode ?? 'hybrid';
  const limit = opts.limit ?? 10;
  const client = opts.client ?? activeEmbedClient;

  if (!query || !query.trim()) return [];

  // FTS-only path preserves legacy semantics for skill callers.
  if (mode === 'fts') {
    const fts = runFts(projectId, query, limit);
    return fts.map((h) => ({
      id: h.page.id,
      project_id: h.page.project_id,
      title: h.page.title,
      slug: h.page.slug,
      category: h.page.category,
      updated_by: h.page.updated_by,
      created_at: h.page.created_at,
      updated_at: h.page.updated_at,
      score: -h.bm25Rank,
      ftsScore: -h.bm25Rank,
      snippet: h.snippet,
    }));
  }

  // Both semantic and hybrid require a query embedding. With embeddings off or
  // unavailable, fall back to FTS so the endpoint still returns something.
  let queryVector: number[] | null = null;
  const pinned = pinEmbedder(client);
  if (pinned) {
    try {
      const [vec] = await pinned.client.embedTexts([query], 'RETRIEVAL_QUERY');
      queryVector = vec?.values ?? null;
    } catch (err) {
      if (!(err instanceof LocalEmbeddingsUnavailableError)) {
        console.warn('[wiki-embeddings] query embed failed:', (err as Error).message);
      }
    }
  }

  if (!queryVector || !pinned) {
    // Degrade gracefully — semantic mode with no embeddings returns nothing;
    // hybrid falls back to FTS.
    if (mode === 'semantic') return [];
    const fts = runFts(projectId, query, limit);
    return fts.map((h) => ({
      id: h.page.id,
      project_id: h.page.project_id,
      title: h.page.title,
      slug: h.page.slug,
      category: h.page.category,
      updated_by: h.page.updated_by,
      created_at: h.page.created_at,
      updated_at: h.page.updated_at,
      score: -h.bm25Rank,
      ftsScore: -h.bm25Rank,
      snippet: h.snippet,
    }));
  }

  const semantic = runSemantic(projectId, queryVector, limit, pinned.model);

  if (mode === 'semantic') {
    const pageIds = [...new Set(semantic.map((s) => s.pageId))].slice(0, limit);
    const lookup = getPageLookup(pageIds);
    const bestByPage = new Map<string, SemanticHit>();
    for (const h of semantic) {
      const prev = bestByPage.get(h.pageId);
      if (!prev || h.score > prev.score) bestByPage.set(h.pageId, h);
    }
    return pageIds
      .map((id) => {
        const page = lookup.get(id);
        const hit = bestByPage.get(id);
        if (!page || !hit) return null;
        return {
          id: page.id,
          project_id: page.project_id,
          title: page.title,
          slug: page.slug,
          category: page.category,
          updated_by: page.updated_by,
          created_at: page.created_at,
          updated_at: page.updated_at,
          score: hit.score,
          semanticScore: hit.score,
          rawSemanticScore: hit.score,
          matchedChunk: hit.chunkText,
        } as SearchResultRow;
      })
      .filter((r): r is SearchResultRow => r !== null)
      .slice(0, limit);
  }

  // Hybrid
  const fts = runFts(projectId, query, Math.max(limit, 20));
  const allIds = new Set<string>([...fts.map((h) => h.pageId), ...semantic.map((h) => h.pageId)]);
  const lookup = getPageLookup([...allIds]);
  const ranked = rankHybrid(fts, semantic, lookup, {
    ftsWeight: opts.ftsWeight,
    semanticWeight: opts.semanticWeight,
    limit,
  });
  return ranked.map((r) => ({
    id: r.page.id,
    project_id: r.page.project_id,
    title: r.page.title,
    slug: r.page.slug,
    category: r.page.category,
    updated_by: r.page.updated_by,
    created_at: r.page.created_at,
    updated_at: r.page.updated_at,
    score: r.score,
    ftsScore: r.ftsScore,
    semanticScore: r.semanticScore,
    rawSemanticScore: r.rawSemanticScore,
    matchedChunk: r.matchedChunk,
    snippet: r.snippet,
  }));
}

// Backfill

export interface BackfillResult {
  projectId: string;
  total: number;
  embedded: number;
  skipped: number;
  errors: { pageId: string; error: string }[];
}

/**
 * Re-embed every page in a project with the active provider. Idempotent; safe
 * to run repeatedly. Serial to respect Gemini RPM and to keep the local model
 * to one page at a time.
 */
export async function backfillProject(
  projectId: string,
  client: EmbedClient = activeEmbedClient,
): Promise<BackfillResult> {
  const s = stmts as Stmts;
  const pages = s.getWikiPages.all(projectId) as WikiPageRow[];
  const result: BackfillResult = {
    projectId,
    total: pages.length,
    embedded: 0,
    skipped: 0,
    errors: [],
  };

  for (const page of pages) {
    // getWikiPages omits content — fetch the full row.
    const full = s.getWikiPageById.get(page.id) as WikiPageRow | undefined;
    if (!full) continue;
    const r = await embedPage(projectId, full, client);
    if (r.error) {
      if (r.skipped) {
        result.skipped++;
      } else {
        result.errors.push({ pageId: page.id, error: r.error });
      }
    } else {
      result.embedded++;
    }
  }

  return result;
}

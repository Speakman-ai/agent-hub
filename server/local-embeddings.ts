/**
 * Local embedding client: BAAI bge-small-en-v1.5 through Transformers.js
 * (ONNX Runtime via onnxruntime-node), so wiki and code semantic search work
 * without a Gemini key.
 *
 * - Model: `Xenova/bge-small-en-v1.5`, the ONNX export of BAAI/bge-small-en-v1.5.
 *   384-dim output, 512-token input limit (longer inputs are truncated by the
 *   tokenizer). The int8 file (`model_quantized.onnx`, ~34 MB) is used.
 * - Pooling: CLS + L2 normalize. The Xenova card's snippet uses mean pooling,
 *   but the model's sentence-transformers config (`1_Pooling/config.json`) sets
 *   `pooling_mode_cls_token: true`, and BAAI's own example takes the CLS token.
 * - Queries get BAAI's retrieval instruction prefix; passages get none. The
 *   card recommends this for short queries against long passages.
 * - The model downloads on first use into `<dataDir>/models`, never at install
 *   time. Inference runs in a worker thread (`local-embeddings-worker-source.ts`).
 * - A load or inference failure is logged once, then the client reports itself
 *   unusable for `retryAfterMs` so callers fall back to keyword search instead
 *   of paying for a failed download on every request. The first success after
 *   that fires `onReady` listeners, which re-run the stale-page sweep.
 *
 * The `LocalEmbedRunner` seam lets tests replace the worker with a fake; tests
 * must never load the real pipeline or download a model.
 */
import path from 'path';
import { createRequire } from 'module';
import { Worker } from 'worker_threads';
import { LOCAL_EMBED_WORKER_SOURCE } from './local-embeddings-worker-source.js';
import type { EmbedClient, EmbedTaskType, EmbeddingVector } from './wiki-embeddings.js';

export const LOCAL_MODEL_ID = 'Xenova/bge-small-en-v1.5';
export const LOCAL_MODEL_DIMS = 384;
/** Stored in the `model` column of embedding rows produced by this client. */
export const LOCAL_MODEL_TAG = `local:${LOCAL_MODEL_ID}`;
export const LOCAL_QUERY_INSTRUCTION = 'Represent this sentence for searching relevant passages: ';

const LOCAL_DTYPE = 'q8';
const LOCAL_POOLING = 'cls';
const WORKER_BATCH_SIZE = 16;
/** Waiting allowance, which covers the model download on a cold start. */
const FIRST_CALL_TIMEOUT_MS = 10 * 60_000;
const CALL_TIMEOUT_MS = 2 * 60_000;
export const LOCAL_RETRY_AFTER_MS = 10 * 60_000;

export class LocalEmbeddingsUnavailableError extends Error {
  constructor(reason: string) {
    super(`Local embedding model unavailable: ${reason}`);
    this.name = 'LocalEmbeddingsUnavailableError';
  }
}

/** Runs the model. One runner holds one loaded model; `dispose` frees it. */
export interface LocalEmbedRunner {
  embed(texts: string[]): Promise<number[][]>;
  dispose(): void;
}

export interface LocalEmbedClient extends EmbedClient {
  /** False while a recent failure is inside its retry window. */
  isUsable(): boolean;
  /** Called after the first success, and after the first success following a failure. */
  onReady(listener: () => void): () => void;
  /** Drop the loaded model (tests, shutdown). */
  dispose(): void;
}

export interface LocalEmbedClientOptions {
  createRunner: () => LocalEmbedRunner;
  retryAfterMs?: number;
  now?: () => number;
  log?: (message: string) => void;
}

export function createLocalEmbedClient(opts: LocalEmbedClientOptions): LocalEmbedClient {
  const retryAfterMs = opts.retryAfterMs ?? LOCAL_RETRY_AFTER_MS;
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((m: string) => console.warn(m));
  const listeners = new Set<() => void>();
  let runner: LocalEmbedRunner | null = null;
  let failedAt: number | null = null;
  let lastError = '';
  let ready = false;

  const inRetryWindow = (): boolean => failedAt !== null && now() - failedAt < retryAfterMs;

  return {
    isUsable() {
      return !inRetryWindow();
    },

    onReady(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    dispose() {
      runner?.dispose();
      runner = null;
      ready = false;
    },

    async embedTexts(texts: string[], taskType: EmbedTaskType = 'RETRIEVAL_DOCUMENT') {
      if (texts.length === 0) return [];
      if (inRetryWindow()) throw new LocalEmbeddingsUnavailableError(lastError);
      const input =
        taskType === 'RETRIEVAL_QUERY' ? texts.map((t) => LOCAL_QUERY_INSTRUCTION + t) : texts;
      let rows: number[][];
      try {
        // Inside the try: a factory that throws (module resolution, Worker
        // construction) gets the same log-once and retry window as a load error.
        runner ??= opts.createRunner();
        rows = await runner.embed(input);
        if (rows.length !== input.length) {
          throw new Error(`model returned ${rows.length} vectors for ${input.length} texts`);
        }
      } catch (err) {
        const message = (err as Error).message || String(err);
        runner?.dispose();
        runner = null;
        ready = false;
        if (failedAt === null) {
          log(
            `[local-embeddings] ${LOCAL_MODEL_ID} unavailable, semantic search falls back to keyword search: ${message}`,
          );
        }
        failedAt = now();
        lastError = message;
        throw new LocalEmbeddingsUnavailableError(message);
      }
      const recovered = failedAt !== null;
      failedAt = null;
      if (!ready) {
        ready = true;
        if (recovered) log(`[local-embeddings] ${LOCAL_MODEL_ID} loaded`);
        for (const l of listeners) {
          try {
            l();
          } catch {
            /* a listener must not fail the embed */
          }
        }
      }
      return rows.map((values): EmbeddingVector => ({ values }));
    },
  };
}

/** Worker-backed runner. The worker is unref'd so an idle model never holds the process open. */
export function createWorkerRunner(cacheDir: string): LocalEmbedRunner {
  const require = createRequire(import.meta.url);
  const worker = new Worker(LOCAL_EMBED_WORKER_SOURCE, {
    eval: true,
    workerData: {
      transformersPath: require.resolve('@huggingface/transformers'),
      cacheDir,
      modelId: LOCAL_MODEL_ID,
      dtype: LOCAL_DTYPE,
      pooling: LOCAL_POOLING,
      batchSize: WORKER_BATCH_SIZE,
    },
  });
  return attachWorkerRunner(worker);
}

/**
 * Wire the runner protocol to a worker, then unref it. The order matters:
 * adding a 'message' listener refs the worker's port again, so an unref done
 * first would let an idle model hold the process open.
 */
export function attachWorkerRunner(
  worker: EmbedWorkerPort & { unref(): void; terminate(): unknown },
): LocalEmbedRunner {
  const runner = createPortRunner(worker, () => void worker.terminate());
  worker.unref();
  return runner;
}

/** The slice of `Worker` the runner protocol uses; tests pass a fake. */
export interface EmbedWorkerPort {
  postMessage(msg: unknown): void;
  on(event: 'message', listener: (msg: unknown) => void): unknown;
  on(event: 'error', listener: (err: unknown) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
}

export interface RunnerTimeouts {
  /** Allowance while a request waits: the model download plus requests queued ahead. */
  waitMs: number;
  /** Allowance once the worker starts running the request. */
  runMs: number;
}

/**
 * Request/response protocol over an embed worker. Every request gets the long
 * `waitMs` allowance until the worker reports `started` for it (sent after the
 * model has loaded, when the request leaves the worker's queue), and only then
 * the shorter `runMs` inference deadline. So two requests that arrive during a
 * cold start both get the download allowance.
 */
export function createPortRunner(
  port: EmbedWorkerPort,
  terminate: () => void,
  timeouts: RunnerTimeouts = { waitMs: FIRST_CALL_TIMEOUT_MS, runMs: CALL_TIMEOUT_MS },
): LocalEmbedRunner {
  let nextId = 1;
  let dead: Error | null = null;
  const pending = new Map<
    number,
    { resolve: (v: number[][]) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();

  const arm = (id: number, ms: number): NodeJS.Timeout => {
    const timer = setTimeout(() => {
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      p.reject(new Error(`embedding timed out after ${Math.round(ms / 1000)}s`));
    }, ms);
    timer.unref?.();
    return timer;
  };

  const failAll = (err: Error): void => {
    dead ??= err;
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      p.reject(err);
      pending.delete(id);
    }
  };

  port.on('message', (raw: unknown) => {
    const msg = raw as
      | { type?: string; id?: number; vectors?: number[][]; error?: string }
      | undefined;
    if (!msg || typeof msg.id !== 'number') return;
    const p = pending.get(msg.id);
    if (!p) return;
    if (msg.type === 'started') {
      clearTimeout(p.timer);
      p.timer = arm(msg.id, timeouts.runMs);
      return;
    }
    if (msg.type !== 'result') return;
    pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error !== undefined) p.reject(new Error(msg.error));
    else p.resolve(msg.vectors ?? []);
  });
  port.on('error', (err: unknown) => failAll(err instanceof Error ? err : new Error(String(err))));
  port.on('exit', (code: number) => failAll(new Error(`embedding worker exited (${code})`)));

  return {
    embed(texts) {
      if (dead) return Promise.reject(dead);
      const id = nextId++;
      return new Promise<number[][]>((resolve, reject) => {
        pending.set(id, { resolve, reject, timer: arm(id, timeouts.waitMs) });
        port.postMessage({ type: 'embed', id, texts });
      });
    },
    dispose() {
      failAll(new Error('embedding worker disposed'));
      terminate();
    },
  };
}

export function localModelCacheDir(dataDir: string): string {
  return path.join(dataDir, 'models');
}

/**
 * Local-embedding worker body, run via `new Worker(src, { eval: true })` so
 * there is no separate file for tsx / vitest / a packaged install to resolve
 * (same pattern as `db-checkpoint-worker-source.ts`). Authored as CommonJS:
 * `require` is available in the worker-eval context, `import` is not.
 *
 * Inference runs here so tokenization and ONNX runs never block the server's
 * event loop. `@huggingface/transformers` is required by ABSOLUTE path (passed
 * in `workerData`), because a bare `require` in an eval worker resolves against
 * the process CWD.
 *
 * The model loads on the first request: Transformers.js downloads it from the
 * Hugging Face Hub into `workerData.cacheDir` once and reads it from there
 * afterwards. A load failure rejects that request and every later one; the
 * parent terminates the worker and starts a fresh one after its retry delay.
 *
 * Requests are served one at a time so a long backfill batch and a query never
 * run two inference sessions side by side.
 *
 * Protocol (parent → worker): { type: 'embed', id, texts }
 * Protocol (worker → parent): { type: 'started', id } once the model is loaded and the
 *   request leaves the queue, then { type: 'result', id, vectors } | { type: 'result', id, error }
 */
export const LOCAL_EMBED_WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads');

let extractor = null;
function loadExtractor() {
  if (!extractor) {
    extractor = (async () => {
      const t = require(workerData.transformersPath);
      t.env.cacheDir = workerData.cacheDir;
      return t.pipeline('feature-extraction', workerData.modelId, { dtype: workerData.dtype });
    })();
  }
  return extractor;
}

async function embed(texts) {
  const ex = await loadExtractor();
  const out = [];
  for (let i = 0; i < texts.length; i += workerData.batchSize) {
    const tensor = await ex(texts.slice(i, i + workerData.batchSize), {
      pooling: workerData.pooling,
      normalize: true,
    });
    for (const row of tensor.tolist()) out.push(row);
  }
  return out;
}

let queue = Promise.resolve();
parentPort.on('message', (msg) => {
  if (!msg || msg.type !== 'embed') return;
  queue = queue.then(async () => {
    try {
      // Load first, so the parent's inference deadline starts only after the download.
      await loadExtractor();
      parentPort.postMessage({ type: 'started', id: msg.id });
      const vectors = await embed(msg.texts);
      parentPort.postMessage({ type: 'result', id: msg.id, vectors });
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      parentPort.postMessage({ type: 'result', id: msg.id, error: message });
    }
  });
});
`;

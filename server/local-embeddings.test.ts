import { EventEmitter } from 'events';
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  createLocalEmbedClient,
  createPortRunner,
  attachWorkerRunner,
  createWorkerRunner,
  LOCAL_QUERY_INSTRUCTION,
  LocalEmbeddingsUnavailableError,
  type LocalEmbedRunner,
  type EmbedWorkerPort,
} from './local-embeddings.js';

function fakeRunner(impl: (texts: string[]) => Promise<number[][]>): LocalEmbedRunner & {
  calls: string[][];
  disposed: number;
} {
  const r = {
    calls: [] as string[][],
    disposed: 0,
    embed: async (texts: string[]) => {
      r.calls.push(texts);
      return impl(texts);
    },
    dispose: () => {
      r.disposed++;
    },
  };
  return r;
}

const vec = (texts: string[]) => Promise.resolve(texts.map(() => new Array(384).fill(0.1)));

describe('createLocalEmbedClient', () => {
  it('returns one 384-dim vector per text and prefixes queries only', async () => {
    const runner = fakeRunner(vec);
    const client = createLocalEmbedClient({ createRunner: () => runner });

    const docs = await client.embedTexts(['a', 'b'], 'RETRIEVAL_DOCUMENT');
    expect(docs).toHaveLength(2);
    expect(docs[0]!.values).toHaveLength(384);
    expect(runner.calls[0]).toEqual(['a', 'b']);

    await client.embedTexts(['find a'], 'RETRIEVAL_QUERY');
    expect(runner.calls[1]).toEqual([LOCAL_QUERY_INSTRUCTION + 'find a']);
  });

  it('loads the runner lazily', async () => {
    const createRunner = vi.fn(() => fakeRunner(vec));
    const client = createLocalEmbedClient({ createRunner });
    expect(createRunner).not.toHaveBeenCalled();
    await client.embedTexts([]);
    expect(createRunner).not.toHaveBeenCalled();
    await client.embedTexts(['x']);
    await client.embedTexts(['y']);
    expect(createRunner).toHaveBeenCalledTimes(1);
  });

  it('logs a failure once, then refuses fast until the retry window passes', async () => {
    let t = 1_000;
    const log = vi.fn();
    let fail = true;
    const runners: ReturnType<typeof fakeRunner>[] = [];
    const client = createLocalEmbedClient({
      createRunner: () => {
        const r = fakeRunner((texts) =>
          fail ? Promise.reject(new Error('fetch failed: offline')) : vec(texts),
        );
        runners.push(r);
        return r;
      },
      retryAfterMs: 60_000,
      now: () => t,
      log,
    });
    const ready = vi.fn();
    client.onReady(ready);

    await expect(client.embedTexts(['x'])).rejects.toBeInstanceOf(LocalEmbeddingsUnavailableError);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain('falls back to keyword search');
    expect(runners[0]!.disposed).toBe(1);
    expect(client.isUsable()).toBe(false);

    // Inside the window: no new runner, no new log.
    await expect(client.embedTexts(['x'])).rejects.toBeInstanceOf(LocalEmbeddingsUnavailableError);
    expect(runners).toHaveLength(1);
    expect(log).toHaveBeenCalledTimes(1);

    // Window over, still offline: retried, but not logged again.
    t += 60_001;
    expect(client.isUsable()).toBe(true);
    await expect(client.embedTexts(['x'])).rejects.toBeInstanceOf(LocalEmbeddingsUnavailableError);
    expect(runners).toHaveLength(2);
    expect(log).toHaveBeenCalledTimes(1);
    expect(ready).not.toHaveBeenCalled();

    // Back online: recovers and tells listeners.
    t += 60_001;
    fail = false;
    await expect(client.embedTexts(['x'])).resolves.toHaveLength(1);
    expect(ready).toHaveBeenCalledTimes(1);
    expect(client.isUsable()).toBe(true);
    await client.embedTexts(['y']);
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it('applies the retry window when the runner factory throws', async () => {
    const log = vi.fn();
    const createRunner = vi.fn((): LocalEmbedRunner => {
      throw new Error("Cannot find module '@huggingface/transformers'");
    });
    const client = createLocalEmbedClient({ createRunner, log, retryAfterMs: 60_000 });
    await expect(client.embedTexts(['x'])).rejects.toBeInstanceOf(LocalEmbeddingsUnavailableError);
    await expect(client.embedTexts(['x'])).rejects.toBeInstanceOf(LocalEmbeddingsUnavailableError);
    expect(createRunner).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(client.isUsable()).toBe(false);
  });

  it('treats a vector-count mismatch as a failure', async () => {
    const client = createLocalEmbedClient({
      createRunner: () => fakeRunner(() => Promise.resolve([[1]])),
      log: () => {},
    });
    await expect(client.embedTexts(['a', 'b'])).rejects.toBeInstanceOf(
      LocalEmbeddingsUnavailableError,
    );
  });
});

describe('test guard', () => {
  it('never lets a test load the real model', async () => {
    const runner = createWorkerRunner('/nonexistent');
    await expect(runner.embed(['x'])).rejects.toThrow(/forbidden in tests/);
    runner.dispose();
  });
});

describe('createPortRunner timeouts', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function fakePort() {
    const ee = new EventEmitter();
    const posted: { id: number }[] = [];
    const port = {
      postMessage: (m: unknown) => {
        posted.push(m as { id: number });
      },
      on: (ev: string, l: (...a: never[]) => void) => ee.on(ev, l as (...a: unknown[]) => void),
    } as EmbedWorkerPort;
    const reply = (msg: unknown) => ee.emit('message', msg);
    return { port, posted, reply };
  }

  it('gives every request waiting on a cold start the download allowance', async () => {
    vi.useFakeTimers();
    const { port, posted, reply } = fakePort();
    const runner = createPortRunner(port, () => {}, { waitMs: 600_000, runMs: 60_000 });
    const first = runner.embed(['a']);
    const second = runner.embed(['b']);
    const settled = { first: false, second: false };
    first.then(
      () => (settled.first = true),
      () => (settled.first = true),
    );
    second.then(
      () => (settled.second = true),
      () => (settled.second = true),
    );

    // Five minutes of download: past runMs, inside waitMs. Nobody times out.
    await vi.advanceTimersByTimeAsync(300_000);
    expect(settled).toEqual({ first: false, second: false });

    // Model loaded; the worker starts the first request, the second still queues.
    reply({ type: 'started', id: posted[0]!.id });
    reply({ type: 'result', id: posted[0]!.id, vectors: [[1]] });
    await expect(first).resolves.toEqual([[1]]);

    reply({ type: 'started', id: posted[1]!.id });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(settled.second).toBe(false);
    reply({ type: 'result', id: posted[1]!.id, vectors: [[2]] });
    await expect(second).resolves.toEqual([[2]]);
  });

  it('applies the inference deadline once the request has started', async () => {
    vi.useFakeTimers();
    const { port, posted, reply } = fakePort();
    const runner = createPortRunner(port, () => {}, { waitMs: 600_000, runMs: 60_000 });
    const p = runner.embed(['a']);
    const caught = p.catch((e: Error) => e);
    reply({ type: 'started', id: posted[0]!.id });
    await vi.advanceTimersByTimeAsync(60_001);
    expect(((await caught) as Error).message).toMatch(/timed out after 60s/);
  });

  it('times out a request that never starts after the wait allowance', async () => {
    vi.useFakeTimers();
    const { port } = fakePort();
    const runner = createPortRunner(port, () => {}, { waitMs: 600_000, runMs: 60_000 });
    const caught = runner.embed(['a']).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(600_001);
    expect(((await caught) as Error).message).toMatch(/timed out after 600s/);
  });
});

describe('attachWorkerRunner', () => {
  it('unrefs the worker after its listeners are attached', () => {
    const order: string[] = [];
    const worker = {
      postMessage: () => {},
      on: (ev: string) => {
        order.push(`on:${ev}`);
        return worker;
      },
      unref: () => order.push('unref'),
      terminate: () => order.push('terminate'),
    };
    const runner = attachWorkerRunner(
      worker as unknown as Parameters<typeof attachWorkerRunner>[0],
    );
    expect(order[order.length - 1]).toBe('unref');
    expect(order).toContain('on:message');
    runner.dispose();
    expect(order).toContain('terminate');
  });

  it('a real worker with the runner attached does not keep the event loop alive', async () => {
    const { Worker } = await import('worker_threads');
    const w = new Worker("require('node:worker_threads').parentPort.on('message', () => {});", {
      eval: true,
    });
    const runner = attachWorkerRunner(w);
    const active = () => process.getActiveResourcesInfo().filter((r) => r === 'MessagePort');
    expect(active()).toEqual([]);
    runner.dispose();
  });
});

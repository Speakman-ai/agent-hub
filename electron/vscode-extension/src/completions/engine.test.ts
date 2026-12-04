import type { AiRequest, AiStreamResult } from '../../../code-mode-ai-protocol.js';
import {
  typedMatchesStream,
  createCompletionEngine,
  DEFAULT_GRACE_MS,
  RATE_LIMIT_PAUSE_MS,
  SETUP_PAUSE_MS,
  type CancelToken,
  type CompletionInput,
  type EngineState,
} from './engine.js';
import { buildCompletionPrompt } from './prompt.js';

/** A cancellation token like VS Code's. */
function tokenSource() {
  const listeners: Array<() => unknown> = [];
  const token: CancelToken & { isCancellationRequested: boolean } = {
    isCancellationRequested: false,
    onCancellationRequested(listener) {
      listeners.push(listener);
      return {
        dispose: () => {
          const i = listeners.indexOf(listener);
          if (i >= 0) listeners.splice(i, 1);
        },
      };
    },
  };
  return {
    token,
    cancel() {
      if (token.isCancellationRequested) return;
      token.isCancellationRequested = true;
      for (const l of [...listeners]) l();
    },
  };
}

interface Call {
  request: AiRequest;
  signal: AbortSignal;
  delta(text: string): void;
  finish(result?: Partial<AiStreamResult>): void;
}

const OK_DONE = {
  ok: true,
  finishReason: 'stop',
  usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: null },
  provider: 'openai',
  model: 'm',
} as const;

function harness(debounceMs = 100) {
  const calls: Call[] = [];
  const states: EngineState[] = [];
  let clock = 0;
  const engine = createCompletionEngine({
    debounceMs: () => debounceMs,
    now: () => clock,
    onState: (s) => states.push(s),
    stream: (request, { signal, onDelta }) =>
      new Promise<AiStreamResult>((resolve) => {
        let text = '';
        const call: Call = {
          request,
          signal,
          delta(t) {
            text += t;
            onDelta(t);
          },
          finish(result) {
            resolve({ ...OK_DONE, text, ...result } as AiStreamResult);
          },
        };
        signal.addEventListener('abort', () =>
          resolve({ ok: false, error: { kind: 'cancelled', message: 'Cancelled.' }, text }),
        );
        calls.push(call);
      }),
  });
  return {
    engine,
    calls,
    states,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

function input(before: string, after = '\n', over: Partial<CompletionInput> = {}): CompletionInput {
  const base = { docKey: 'file:///w/a.ts', before, after, mode: 'line' as const, maxLines: 8 };
  return {
    ...base,
    build: () =>
      buildCompletionPrompt({
        ...base,
        languageId: 'typescript',
        relativePath: 'a.ts',
        neighbors: [],
      }),
    ...over,
  };
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('debounce and cancellation', () => {
  it('waits for the debounce before sending', async () => {
    const h = harness(100);
    const t = tokenSource();
    const result = h.engine.complete(input('const a = '), t.token);
    await vi.advanceTimersByTimeAsync(99);
    expect(h.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(h.calls).toHaveLength(1);
    h.calls[0].delta('1;');
    h.calls[0].finish();
    expect(await result).toBe('1;');
  });

  it('sends nothing when typing cancels during the debounce', async () => {
    const h = harness(100);
    const t = tokenSource();
    const result = h.engine.complete(input('const a = '), t.token);
    await vi.advanceTimersByTimeAsync(50);
    t.cancel();
    expect(await result).toBeNull();
    await vi.advanceTimersByTimeAsync(500);
    expect(h.calls).toHaveLength(0);
    expect(h.engine.sentCount()).toBe(0);
  });

  it('sends nothing when reset during the debounce', async () => {
    const h = harness(100);
    const result = h.engine.complete(input('const a = '), tokenSource().token);
    await vi.advanceTimersByTimeAsync(50);
    h.engine.reset();
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toBeNull();
    expect(h.calls).toHaveLength(0);
  });

  it('sends nothing when completions are turned off during the debounce', async () => {
    const h = harness(100);
    let on = true;
    const result = h.engine.complete(
      input('const a = ', '\n', { allowed: () => on }),
      tokenSource().token,
    );
    await vi.advanceTimersByTimeAsync(50);
    on = false;
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toBeNull();
    expect(h.calls).toHaveLength(0);
  });

  it('does not cache an early answer when reset before the stream settles', async () => {
    let finishFirst!: (r: AiStreamResult) => void;
    const streams: AiRequest[] = [];
    const engine = createCompletionEngine({
      debounceMs: () => 0,
      stream: (request, { onDelta }) => {
        streams.push(request);
        if (streams.length > 1) return Promise.resolve({ ...OK_DONE, text: 'fresh;' });
        // Streams a full line (the engine aborts and keeps it), but the
        // stream promise settles only later.
        onDelta('stale();\nmore');
        return new Promise<AiStreamResult>((resolve) => (finishFirst = resolve));
      },
    });
    const first = engine.complete(input('const a = '), tokenSource().token);
    await settle();
    expect(streams).toHaveLength(1);
    engine.reset();
    finishFirst({ ok: false, error: { kind: 'cancelled', message: 'Cancelled.' }, text: '' });
    expect(await first).toBeNull();
    expect(await engine.complete(input('const a = '), tokenSource().token)).toBe('fresh;');
    expect(await engine.complete(input('const a = sta'), tokenSource().token)).not.toBe('le();');
    expect(streams.length).toBeGreaterThanOrEqual(2);
  });

  it('drops an answer that arrives after a reset', async () => {
    const h = harness(0);
    const result = h.engine.complete(input('const a = '), tokenSource().token);
    await settle();
    h.engine.reset();
    h.calls[0].delta('1;');
    h.calls[0].finish();
    expect(await result).toBeNull();
  });

  it('aborts a request whose caller was cancelled once the grace runs out', async () => {
    const h = harness(0);
    const t = tokenSource();
    const result = h.engine.complete(input('const a = '), t.token);
    await settle();
    expect(h.calls).toHaveLength(1);
    t.cancel();
    expect(await result).toBeNull();
    expect(h.calls[0].signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(DEFAULT_GRACE_MS);
    expect(h.calls[0].signal.aborted).toBe(true);
  });

  it('supersedes the running request when the cursor moves elsewhere', async () => {
    const h = harness(0);
    const first = tokenSource();
    void h.engine.complete(input('const a = '), first.token);
    await settle();
    first.cancel();
    const second = tokenSource();
    const result = h.engine.complete(
      input('let b = ', '\n', { docKey: 'file:///w/b.ts' }),
      second.token,
    );
    await settle();
    expect(h.calls[0].signal.aborted).toBe(true);
    expect(h.calls).toHaveLength(2);
    h.calls[1].delta('2;');
    h.calls[1].finish();
    expect(await result).toBe('2;');
  });

  it('stops reading once a full line has streamed', async () => {
    const h = harness(0);
    const result = h.engine.complete(input('const a = '), tokenSource().token);
    await settle();
    h.calls[0].delta('foo(');
    expect(h.calls[0].signal.aborted).toBe(false);
    h.calls[0].delta('1);\nmore code');
    expect(h.calls[0].signal.aborted).toBe(true);
    expect(await result).toBe('foo(1);');
  });
});

describe('cache and reuse', () => {
  it('answers a position it already asked about without a new request', async () => {
    const h = harness(0);
    const first = h.engine.complete(input('const a = '), tokenSource().token);
    await settle();
    h.calls[0].delta('compute();');
    h.calls[0].finish();
    expect(await first).toBe('compute();');
    // Backspace and retype: the same position again.
    expect(await h.engine.complete(input('const a = '), tokenSource().token)).toBe('compute();');
    expect(h.calls).toHaveLength(1);
  });

  it('reuses a request in flight when the typed text matches its start', async () => {
    const h = harness(0);
    const first = tokenSource();
    void h.engine.complete(input('const a = '), first.token);
    await settle();
    first.cancel();
    const second = h.engine.complete(input('const a = com'), tokenSource().token);
    await settle();
    h.calls[0].delta('compute();');
    h.calls[0].finish();
    expect(await second).toBe('pute();');
    expect(h.calls).toHaveLength(1);
  });

  it('does not wait on a request whose streamed text the typing already contradicts', async () => {
    const h = harness(0);
    const first = tokenSource();
    void h.engine.complete(input('const a = '), first.token);
    await settle();
    h.calls[0].delta('compute');
    first.cancel();
    const second = h.engine.complete(input('const a = xyz'), tokenSource().token);
    await settle();
    expect(h.calls).toHaveLength(2);
    expect(h.calls[0].signal.aborted).toBe(true);
    h.calls[1].delta(' + 1;');
    h.calls[1].finish();
    expect(await second).toBe(' + 1;');
  });

  it('stops waiting when the stream diverges from the typing mid-flight', async () => {
    const h = harness(0);
    const first = tokenSource();
    void h.engine.complete(input('const a = '), first.token);
    await settle();
    first.cancel();
    const second = h.engine.complete(input('const a = co'), tokenSource().token);
    await settle();
    expect(h.calls).toHaveLength(1);
    h.calls[0].delta('fetch(');
    await settle();
    expect(h.calls).toHaveLength(2);
    expect(h.calls[0].signal.aborted).toBe(true);
    h.calls[1].delta('unt;');
    h.calls[1].finish();
    expect(await second).toBe('unt;');
  });

  it('reuses a finished answer while the user types through it', async () => {
    const h = harness(0);
    const first = h.engine.complete(input('const a = '), tokenSource().token);
    await settle();
    h.calls[0].delta('compute();');
    h.calls[0].finish();
    await first;
    expect(await h.engine.complete(input('const a = comp'), tokenSource().token)).toBe('ute();');
    expect(h.calls).toHaveLength(1);
  });

  it('asks again when the typed text does not match', async () => {
    const h = harness(0);
    const first = h.engine.complete(input('const a = '), tokenSource().token);
    await settle();
    h.calls[0].delta('compute();');
    h.calls[0].finish();
    await first;
    const next = h.engine.complete(input('const a = x'), tokenSource().token);
    await settle();
    expect(h.calls).toHaveLength(2);
    h.calls[1].delta(' + 1;');
    h.calls[1].finish();
    expect(await next).toBe(' + 1;');
  });

  it('does not reuse across documents or a changed suffix', async () => {
    const h = harness(0);
    const first = h.engine.complete(input('const a = '), tokenSource().token);
    await settle();
    h.calls[0].delta('compute();');
    h.calls[0].finish();
    await first;
    void h.engine.complete(input('const a = '), tokenSource().token);
    void h.engine.complete(input('const a = ', ';\n'), tokenSource().token);
    void h.engine.complete(
      input('const a = ', '\n', { docKey: 'file:///w/c.ts' }),
      tokenSource().token,
    );
    await settle();
    expect(h.calls).toHaveLength(3);
  });
});

describe('errors and backoff', () => {
  it('pauses requests during a rate limit, then resumes', async () => {
    const h = harness(0);
    const first = h.engine.complete(input('a'), tokenSource().token);
    await settle();
    h.calls[0].finish({
      ok: false,
      error: { kind: 'rate_limited', message: 'Slow down.', retryAfterSeconds: 10 },
    } as Partial<AiStreamResult>);
    expect(await first).toBeNull();
    expect(h.engine.state()).toMatchObject({
      error: { kind: 'rate_limited' },
      pausedUntil: 10_000,
    });

    expect(await h.engine.complete(input('ab'), tokenSource().token)).toBeNull();
    expect(h.calls).toHaveLength(1);

    h.advance(10_000);
    const later = h.engine.complete(input('abc'), tokenSource().token);
    await settle();
    expect(h.calls).toHaveLength(2);
    h.calls[1].delta('d');
    h.calls[1].finish();
    expect(await later).toBe('d');
    expect(h.engine.state()).toMatchObject({ error: null, pausedUntil: null });
  });

  it('uses a default pause when the provider names no wait', async () => {
    const h = harness(0);
    const first = h.engine.complete(input('a'), tokenSource().token);
    await settle();
    h.calls[0].finish({
      ok: false,
      error: { kind: 'rate_limited', message: 'Slow down.' },
    } as Partial<AiStreamResult>);
    await first;
    expect(h.engine.state().pausedUntil).toBe(RATE_LIMIT_PAUSE_MS);
  });

  it('pauses after a setup error until the window is focused again', async () => {
    const h = harness(0);
    const first = h.engine.complete(input('a'), tokenSource().token);
    await settle();
    h.calls[0].finish({
      ok: false,
      error: { kind: 'no_provider', message: 'No provider is set for completions.' },
    } as Partial<AiStreamResult>);
    await first;
    expect(h.engine.state()).toMatchObject({
      error: { kind: 'no_provider' },
      pausedUntil: SETUP_PAUSE_MS,
    });
    expect(await h.engine.complete(input('ab'), tokenSource().token)).toBeNull();
    expect(h.calls).toHaveLength(1);
    h.engine.resume();
    void h.engine.complete(input('abc'), tokenSource().token);
    await settle();
    expect(h.calls).toHaveLength(2);
  });

  it('keeps a cancelled request quiet', async () => {
    const h = harness(0);
    const t = tokenSource();
    void h.engine.complete(input('a'), t.token);
    await settle();
    h.engine.reset();
    await settle();
    expect(h.engine.state().error).toBeNull();
  });

  it('reports busy while a request runs', async () => {
    const h = harness(0);
    const result = h.engine.complete(input('a'), tokenSource().token);
    await settle();
    expect(h.engine.state().busy).toBe(true);
    h.calls[0].delta('b');
    h.calls[0].finish();
    await result;
    expect(h.engine.state().busy).toBe(false);
    expect(h.states.some((s) => s.busy)).toBe(true);
  });
});

describe('typedMatchesStream', () => {
  it('matches typing against the streamed answer, skipping a fence and an echoed line', () => {
    expect(typedMatchesStream('x = ', 'compute', 'comp')).toBe(true);
    expect(typedMatchesStream('x = ', 'co', 'comp')).toBe(true);
    expect(typedMatchesStream('x = ', 'compute', 'xyz')).toBe(false);
    expect(typedMatchesStream('x = ', '```ts', 'xyz')).toBe(true);
    expect(typedMatchesStream('x = ', '```ts\ncompute', 'comp')).toBe(true);
    expect(typedMatchesStream('x = ', 'x = compute', 'comp')).toBe(true);
    expect(typedMatchesStream('x = ', 'x', 'q')).toBe(true);
    expect(typedMatchesStream('x = ', '', 'q')).toBe(true);
  });
});

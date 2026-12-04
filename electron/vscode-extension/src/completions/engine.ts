/**
 * Runs Tab completion requests: waits out a short debounce, sends one
 * request at a time through the model gateway, stops reading as soon as a
 * useful completion has streamed, and keeps recent answers in memory so
 * backspacing and retyping, or typing the start of a suggestion, does not
 * ask again. Nothing is logged or written anywhere.
 *
 * A request whose caller was cancelled (the user typed on) keeps running for
 * a moment, so the next call can reuse it when the typed text matches its
 * start; otherwise the next request or the grace timer aborts it.
 */
import type { AiError, AiRequest, AiStreamResult } from '../../../code-mode-ai-protocol.js';
import { cleanCompletion, streamComplete } from './postprocess.js';
import type { BuiltPrompt, CompletionMode } from './prompt.js';

export interface CancelToken {
  readonly isCancellationRequested: boolean;
  onCancellationRequested(listener: () => unknown): { dispose(): unknown };
}

export type StreamFn = (
  request: AiRequest,
  opts: { signal: AbortSignal; onDelta: (text: string) => void },
) => Promise<AiStreamResult>;

export interface CompletionInput {
  /** The document (URI string); answers are never shared across documents. */
  docKey: string;
  before: string;
  after: string;
  mode: CompletionMode;
  maxLines: number;
  /** Read again after the debounce; false drops the request (completions were turned off). */
  allowed?: () => boolean;
  /** Builds the request; only called when one is sent. */
  build(): BuiltPrompt;
}

export interface EngineState {
  /** A request is waiting on the model. */
  busy: boolean;
  /** The last request's failure; cleared by the next success. */
  error: AiError | null;
  /** Requests are paused until this time (rate limit, or no usable provider). */
  pausedUntil: number | null;
}

export interface EngineOptions {
  stream: StreamFn;
  debounceMs: () => number;
  onState?: (state: EngineState) => void;
  now?: () => number;
  cacheSize?: number;
  /** How long a request outlives its cancelled caller, waiting to be reused. */
  graceMs?: number;
}

export const DEFAULT_CACHE_SIZE = 50;
export const DEFAULT_GRACE_MS = 300;
/** Pause after a rate limit that named no wait. */
export const RATE_LIMIT_PAUSE_MS = 30_000;
/** Pause after an error the user has to fix in Settings; focusing the window resumes. */
export const SETUP_PAUSE_MS = 60_000;

/** Errors that need the user to change something in Settings, AI providers. */
export const SETUP_ERRORS = new Set<AiError['kind']>(['no_provider', 'bad_key', 'no_access']);

const KEY_BEFORE = 1_000;
const KEY_AFTER = 300;

function cacheKey(docKey: string, before: string, after: string): string {
  return `${docKey}\u0000${before.slice(-KEY_BEFORE)}\u0000${after.slice(0, KEY_AFTER)}`;
}

interface Flight {
  docKey: string;
  before: string;
  after: string;
  controller: AbortController;
  result: Promise<string | null>;
  waiters: number;
  graceTimer: ReturnType<typeof setTimeout> | null;
  /** The answer as streamed so far. */
  raw: string;
  /** Called after each streamed piece. */
  onDelta: Set<() => void>;
}

/**
 * Whether the user's typing since `before` can still be the start of the
 * answer streamed so far. A wrapping fence line and an echoed current line
 * are skipped; while either is still arriving the answer counts as matching.
 */
export function typedMatchesStream(before: string, raw: string, typed: string): boolean {
  if (!typed) return true;
  let text = raw;
  if (/^\s*(`{3,}|~{3,})/.test(text)) {
    const nl = text.indexOf('\n');
    if (nl < 0) return true;
    text = text.slice(nl + 1);
  }
  const linePrefix = before.slice(before.lastIndexOf('\n') + 1);
  if (linePrefix.trim()) {
    if (linePrefix.startsWith(text)) return true;
    if (text.startsWith(linePrefix)) text = text.slice(linePrefix.length);
  }
  return text.startsWith(typed) || typed.startsWith(text);
}

function sleep(ms: number, token: CancelToken): Promise<boolean> {
  if (token.isCancellationRequested) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const sub = token.onCancellationRequested(() => {
      clearTimeout(timer);
      sub.dispose();
      resolve(false);
    });
    const timer = setTimeout(() => {
      sub.dispose();
      resolve(!token.isCancellationRequested);
    }, ms);
  });
}

/** Resolves with `promise`, or null as soon as `token` is cancelled. */
function untilCancelled<T>(promise: Promise<T>, token: CancelToken): Promise<T | null> {
  if (token.isCancellationRequested) return Promise.resolve(null);
  return new Promise((resolve) => {
    const sub = token.onCancellationRequested(() => {
      sub.dispose();
      resolve(null);
    });
    promise.then(
      (value) => {
        sub.dispose();
        resolve(value);
      },
      () => {
        sub.dispose();
        resolve(null);
      },
    );
  });
}

export function createCompletionEngine(opts: EngineOptions) {
  const now = opts.now ?? (() => Date.now());
  const cacheSize = opts.cacheSize ?? DEFAULT_CACHE_SIZE;
  const graceMs = opts.graceMs ?? DEFAULT_GRACE_MS;
  const cache = new Map<string, string | null>();
  let flight: Flight | null = null;
  /** The last answer, for typing through it after it arrived. */
  let lastDone: { docKey: string; before: string; after: string; value: string } | null = null;
  let state: EngineState = { busy: false, error: null, pausedUntil: null };
  let sent = 0;
  /** Bumped by reset and dispose: calls started before it must not send or answer. */
  let generation = 0;

  function setState(next: Partial<EngineState>): void {
    state = { ...state, ...next };
    opts.onState?.(state);
  }

  function remember(key: string, value: string | null): void {
    cache.delete(key);
    cache.set(key, value);
    while (cache.size > cacheSize) cache.delete(cache.keys().next().value as string);
  }

  function abortFlight(f: Flight | null): void {
    if (!f) return;
    if (f.graceTimer) clearTimeout(f.graceTimer);
    f.graceTimer = null;
    f.controller.abort();
    if (flight === f) flight = null;
  }

  /** Count `token` as waiting on `f`; when every waiter is gone, abort after the grace. */
  function attach(f: Flight, token: CancelToken): void {
    f.waiters++;
    if (f.graceTimer) {
      clearTimeout(f.graceTimer);
      f.graceTimer = null;
    }
    const sub = token.onCancellationRequested(() => {
      sub.dispose();
      f.waiters--;
      if (f.waiters > 0 || flight !== f) return;
      f.graceTimer = setTimeout(() => abortFlight(f), graceMs);
    });
    void f.result.finally(() => sub.dispose());
  }

  function failed(error: AiError): void {
    if (error.kind === 'cancelled') return;
    let pausedUntil: number | null = null;
    if (error.kind === 'rate_limited') {
      pausedUntil =
        now() +
        (error.retryAfterSeconds !== undefined
          ? error.retryAfterSeconds * 1000
          : RATE_LIMIT_PAUSE_MS);
    } else if (SETUP_ERRORS.has(error.kind)) {
      pausedUntil = now() + SETUP_PAUSE_MS;
    }
    setState({ error, pausedUntil });
  }

  function start(input: CompletionInput): Flight {
    abortFlight(flight);
    const built = input.build();
    const controller = new AbortController();
    let raw = '';
    let early: string | null | undefined;
    const gen = generation;
    const run = async (): Promise<string | null> => {
      sent++;
      setState({ busy: true });
      const result = await opts.stream(built.request, {
        signal: controller.signal,
        onDelta: (text) => {
          raw += text;
          f.raw = raw;
          for (const listener of [...f.onDelta]) listener();
          if (early === undefined && streamComplete(raw, input.mode, input.maxLines)) {
            early = cleanCompletion({
              raw,
              prefix: built.prefix,
              suffix: built.suffix,
              mode: input.mode,
              maxLines: input.maxLines,
            });
            // Enough to show: stop paying for the rest.
            controller.abort();
          }
        },
      });
      if (flight === f) flight = null;
      if (f.graceTimer) clearTimeout(f.graceTimer);
      setState({ busy: flight !== null });
      // Reset or disposed while streaming: the answer was built from old
      // settings, so it must not reach the error state, the cache or lastDone.
      if (gen !== generation) return null;
      let value: string | null;
      if (early !== undefined) value = early;
      else if (result.ok) {
        value = cleanCompletion({
          raw: result.text,
          prefix: built.prefix,
          suffix: built.suffix,
          mode: input.mode,
          maxLines: input.maxLines,
        });
      } else {
        failed(result.error);
        return null;
      }
      if (state.error || state.pausedUntil) setState({ error: null, pausedUntil: null });
      remember(cacheKey(input.docKey, input.before, input.after), value);
      if (value)
        lastDone = { docKey: input.docKey, before: input.before, after: input.after, value };
      return value;
    };
    const f: Flight = {
      docKey: input.docKey,
      before: input.before,
      after: input.after,
      controller,
      result: Promise.resolve().then(run),
      waiters: 0,
      graceTimer: null,
      raw: '',
      onDelta: new Set(),
    };
    flight = f;
    return f;
  }

  /** The rest of `value` (answered at `from`) after the user typed its start. */
  function typedThrough(
    from: { docKey: string; before: string; after: string },
    input: CompletionInput,
  ): string | undefined {
    if (from.docKey !== input.docKey || from.after !== input.after) return undefined;
    if (!input.before.startsWith(from.before)) return undefined;
    const typed = input.before.slice(from.before.length);
    return typed.includes('\n') ? undefined : typed;
  }

  function rest(value: string | null, typed: string): string | null {
    if (!value || !value.startsWith(typed) || value.length <= typed.length) return null;
    return value.slice(typed.length);
  }

  /** What an earlier answer says for this position, if the user typed its start. */
  async function reuse(input: CompletionInput, token: CancelToken): Promise<string | null> {
    const f = flight;
    if (f) {
      const typed = typedThrough(f, input);
      if (typed === undefined || !typedMatchesStream(f.before, f.raw, typed)) return null;
      attach(f, token);
      // Stop waiting as soon as the stream shows the typing went another way;
      // the next request then supersedes this one.
      let onDelta: () => void = () => {};
      const diverged = new Promise<null>((resolve) => {
        onDelta = () => {
          if (!typedMatchesStream(f.before, f.raw, typed)) resolve(null);
        };
        f.onDelta.add(onDelta);
      });
      try {
        return rest(await untilCancelled(Promise.race([f.result, diverged]), token), typed);
      } finally {
        f.onDelta.delete(onDelta);
      }
    }
    if (lastDone) {
      const typed = typedThrough(lastDone, input);
      if (typed) return rest(lastDone.value, typed);
    }
    return null;
  }

  async function complete(input: CompletionInput, token: CancelToken): Promise<string | null> {
    const gen = generation;
    const current = () => gen === generation;
    const key = cacheKey(input.docKey, input.before, input.after);
    if (cache.has(key)) {
      const hit = cache.get(key) ?? null;
      remember(key, hit);
      return hit;
    }
    const reused = await reuse(input, token);
    if (!current()) return null;
    if (reused !== null) {
      remember(key, reused);
      return reused;
    }
    if (token.isCancellationRequested) return null;
    if (state.pausedUntil !== null) {
      if (now() < state.pausedUntil) return null;
      setState({ pausedUntil: null });
    }
    if (!(await sleep(opts.debounceMs(), token))) return null;
    // Turned off or reset during the debounce.
    if (!current() || input.allowed?.() === false) return null;
    const f = start(input);
    attach(f, token);
    const value = await untilCancelled(f.result, token);
    return current() ? value : null;
  }

  return {
    complete,
    state: () => state,
    /** Lift a pause, e.g. when the user comes back from Settings. */
    resume(): void {
      if (state.pausedUntil !== null && state.error && SETUP_ERRORS.has(state.error.kind)) {
        setState({ pausedUntil: null });
      }
    },
    /** Forget a set-up error (no provider, bad key): the provider settings changed. */
    clearSetupError(): void {
      if (state.error && SETUP_ERRORS.has(state.error.kind)) {
        setState({ error: null, pausedUntil: null });
      }
    },
    /** Stop the running request and forget every answer. */
    reset(): void {
      generation++;
      abortFlight(flight);
      cache.clear();
      lastDone = null;
      setState({ busy: false });
    },
    /** Requests sent so far, for tests. */
    sentCount: () => sent,
    dispose(): void {
      generation++;
      abortFlight(flight);
      cache.clear();
    },
  };
}

export type CompletionEngine = ReturnType<typeof createCompletionEngine>;

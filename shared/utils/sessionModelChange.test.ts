import { describe, expect, it, vi } from 'vitest';
import { createSessionModelPicker } from './sessionModelChange';

interface Call {
  kind: 'model' | 'engine';
  value: string;
  ok: () => void;
  fail: (message?: string) => void;
}

/** Model the engine route's reset of a model the new engine cannot run. */
const ENGINE_DEFAULTS: Record<string, string> = {
  'claude-code': 'claude-opus-5-5',
  'codex-cli': 'gpt-6-astra',
  'grok-cli': 'grok-4.7',
};

/** Picker refs and session rows; every save waits until the test answers it. */
function harness(sessionId: string | null) {
  const activeSessionIdRef = { current: sessionId };
  const sessionModelRef = { current: 'claude-opus-5-5' };
  const sessionEngineRef = { current: 'claude-code' };
  const rows = new Map<string, { model: string; engine: string }>([
    ['A', { model: 'claude-opus-5-5', engine: 'claude-code' }],
    ['B', { model: 'claude-sonnet-5-5', engine: 'claude-code' }],
  ]);
  const calls: Call[] = [];
  const notify = vi.fn();
  const hold = <T>(kind: Call['kind'], value: string, result: T) =>
    new Promise<T>((res, rej) => {
      calls.push({
        kind,
        value,
        ok: () => res(result),
        fail: (message = `refused ${value}`) => rej(new Error(message)),
      });
    });
  const selection = createSessionModelPicker({
    activeSessionIdRef,
    sessionModelRef,
    sessionEngineRef,
    setSessionModel: () => {},
    setSessionEngine: () => {},
    saveModel: (sid, m) => hold('model', m, { id: sid, model: m }),
    saveEngine: (sid, e) => hold('engine', e, { id: sid, engine: e, model: ENGINE_DEFAULTS[e] }),
    applySaved: (saved) => {
      const row = rows.get(saved.id)!;
      if (saved.model !== undefined) row.model = saved.model;
      if (saved.engine !== undefined) row.engine = saved.engine;
    },
    notify,
  });
  /** Answer the only request in flight (the queue sends one at a time). */
  const answer = async (value: string, ok = true, message?: string) => {
    await flush();
    const open = calls.filter((c) => !(c as { done?: boolean }).done);
    expect(open.map((c) => c.value)).toEqual([value]);
    (open[0] as { done?: boolean }).done = true;
    if (ok) open[0].ok();
    else open[0].fail(message);
    await flush();
  };
  const picker = () => ({ model: sessionModelRef.current, engine: sessionEngineRef.current });
  return { ...selection, activeSessionIdRef, sessionModelRef, calls, notify, rows, answer, picker };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('session selection', () => {
  it('a refused pick moves the picker back and says why', async () => {
    const h = harness('A');
    const p = h.changeModel('claude-fable-5-2');
    expect(h.picker().model).toBe('claude-fable-5-2');
    await h.answer('claude-fable-5-2', false, 'Claude Code 2.1.281 can’t run it');
    await p;
    expect(h.picker().model).toBe('claude-opus-5-5');
    expect(h.notify).toHaveBeenCalledWith(expect.stringContaining('2.1.281'));
  });

  it('sends one request at a time, in order', async () => {
    const h = harness('A');
    void h.changeModel('claude-haiku-5-5');
    await flush();
    void h.changeEngine('codex-cli', 'gpt-6-astra');
    await flush();
    expect(h.calls.map((c) => c.value)).toEqual(['claude-haiku-5-5']);
  });

  it('a refusal after an earlier pick saved falls back to that save, not the start', async () => {
    // Opus -> Haiku (saves) -> Fable (refused).
    const h = harness('A');
    const haiku = h.changeModel('claude-haiku-5-5');
    const fable = h.changeModel('claude-fable-5-2');
    // Haiku was replaced before it was sent: only Fable goes out.
    await h.answer('claude-fable-5-2', false);
    await Promise.all([haiku, fable]);
    expect(h.picker().model).toBe('claude-opus-5-5');

    const haiku2 = h.changeModel('claude-haiku-5-5');
    await flush();
    const fable2 = h.changeModel('claude-fable-5-2');
    await h.answer('claude-haiku-5-5');
    await h.answer('claude-fable-5-2', false);
    await Promise.all([haiku2, fable2]);
    expect(h.picker().model).toBe('claude-haiku-5-5');
    expect(h.rows.get('A')!.model).toBe('claude-haiku-5-5');
    expect(h.notify).toHaveBeenCalledTimes(2);
  });

  it('skips picks a newer pick replaced before they were sent', async () => {
    const h = harness('A');
    const a = h.changeModel('claude-fable-5-2');
    await flush();
    const b = h.changeModel('claude-haiku-5-5');
    const c = h.changeModel('claude-sonnet-5-5');
    await h.answer('claude-fable-5-2');
    await h.answer('claude-sonnet-5-5');
    await Promise.all([a, b, c]);
    expect(h.calls.map((x) => x.value)).toEqual(['claude-fable-5-2', 'claude-sonnet-5-5']);
    expect(h.picker().model).toBe('claude-sonnet-5-5');
    expect(h.rows.get('A')!.model).toBe('claude-sonnet-5-5');
  });

  it('a refusal after switching sessions leaves the new session’s picker alone', async () => {
    const h = harness('A');
    const p = h.changeModel('claude-fable-5-2');
    await flush();
    h.activeSessionIdRef.current = 'B';
    h.sessionModelRef.current = 'claude-sonnet-5-5';
    await h.answer('claude-fable-5-2', false);
    await p;
    expect(h.picker().model).toBe('claude-sonnet-5-5');
    expect(h.rows.get('A')!.model).toBe('claude-opus-5-5');
    expect(h.notify).toHaveBeenCalledTimes(1);
  });

  it('an old pick that saves before the engine change ends on the engine’s model', async () => {
    const h = harness('A');
    const fable = h.changeModel('claude-fable-5-2');
    await flush();
    const engine = h.changeEngine('codex-cli', 'gpt-6-astra');
    await h.answer('claude-fable-5-2');
    await h.answer('codex-cli');
    await h.answer('gpt-6-astra');
    await Promise.all([fable, engine]);
    expect(h.rows.get('A')).toEqual({ model: 'gpt-6-astra', engine: 'codex-cli' });
    expect(h.picker()).toEqual({ model: 'gpt-6-astra', engine: 'codex-cli' });
  });

  it('a pick refused during an engine change keeps the confirmed engine and its model', async () => {
    // Claude -> Codex, then Sol is picked before the engine answer arrives.
    const h = harness('A');
    const engine = h.changeEngine('codex-cli', 'gpt-6-astra');
    await flush();
    const sol = h.changeModel('gpt-6-sol');
    await h.answer('codex-cli');
    // The default-model save is skipped: Sol replaced it.
    await h.answer('gpt-6-sol', false);
    await Promise.all([engine, sol]);
    expect(h.rows.get('A')).toEqual({ model: 'gpt-6-astra', engine: 'codex-cli' });
    expect(h.picker()).toEqual({ model: 'gpt-6-astra', engine: 'codex-cli' });
    expect(h.notify).toHaveBeenCalledTimes(1);
  });

  it('a failed engine change moves the picker back to the confirmed engine', async () => {
    const h = harness('A');
    const engine = h.changeEngine('codex-cli', 'gpt-6-astra');
    expect(h.picker()).toEqual({ model: 'gpt-6-astra', engine: 'codex-cli' });
    await h.answer('codex-cli', false);
    await engine;
    expect(h.picker()).toEqual({ model: 'claude-opus-5-5', engine: 'claude-code' });
    expect(h.notify).toHaveBeenCalledTimes(1);
  });

  it('two engine changes end on the second', async () => {
    const h = harness('A');
    const first = h.changeEngine('codex-cli', 'gpt-6-astra');
    const second = h.changeEngine('grok-cli', 'grok-4.7');
    await h.answer('codex-cli');
    await h.answer('grok-cli');
    await h.answer('grok-4.7');
    await Promise.all([first, second]);
    expect(h.rows.get('A')).toEqual({ model: 'grok-4.7', engine: 'grok-cli' });
    expect(h.picker()).toEqual({ model: 'grok-4.7', engine: 'grok-cli' });
  });

  it('only updates the picker when no session is open', async () => {
    const h = harness(null);
    await h.changeModel('claude-fable-5-2');
    expect(h.calls).toHaveLength(0);
    expect(h.picker().model).toBe('claude-fable-5-2');
  });

  it.each([
    ['superseded', { model: 'claude-haiku-5-5', engine: 'claude-code' }],
    ['engine_changed', { model: 'gpt-6-astra', engine: 'codex-cli' }],
  ])(
    'a refusal (%s) after another client changed the session shows that change',
    async (_code, external) => {
      const h = harness('A');
      h.observeSessions([{ id: 'A', model: 'claude-opus-5-5', engine: 'claude-code' }]);
      const fable = h.changeModel('claude-fable-5-2');
      await flush();
      // Another client's change arrives as a session update while Fable waits.
      h.observeSessions([{ id: 'A', ...external }]);
      await h.answer('claude-fable-5-2', false);
      await fable;
      expect(h.picker()).toEqual(external);
    },
  );

  it('a render still showing older rows does not undo a newer answer', async () => {
    const h = harness('A');
    const initial = [{ id: 'A', model: 'claude-opus-5-5', engine: 'claude-code' }];
    h.observeSessions(initial);
    const haiku = h.changeModel('claude-haiku-5-5');
    await h.answer('claude-haiku-5-5');
    await haiku;
    h.observeSessions(initial);
    const fable = h.changeModel('claude-fable-5-2');
    await h.answer('claude-fable-5-2', false);
    await fable;
    expect(h.picker().model).toBe('claude-haiku-5-5');
  });
});

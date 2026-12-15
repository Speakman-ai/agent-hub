import { describe, expect, it, vi } from 'vitest';
import { createSessionModelPicker } from '@shared/utils/sessionModelChange';

// The selection handlers as this app's session context builds them: refs for
// the live session id and picker values, a session list, and the API calls.
function wire(activeSessionId: string) {
  const open: Array<{ value: string; ok: () => void; fail: () => void }> = [];
  const activeSessionIdRef = { current: activeSessionId as string | null };
  const sessionModelRef = { current: 'claude-opus-5-5' };
  const sessionEngineRef = { current: 'claude-code' };
  let sessions = [
    { id: 'A', engine: 'claude-code', model: 'claude-opus-5-5' },
    { id: 'B', engine: 'claude-code', model: 'claude-sonnet-5-5' },
  ];
  const notify = vi.fn();
  const hold = <T>(value: string, result: T) =>
    new Promise<T>((res, rej) =>
      open.push({ value, ok: () => res(result), fail: () => rej(new Error(`refused ${value}`)) }),
    );
  const selection = createSessionModelPicker({
    activeSessionIdRef,
    sessionModelRef,
    sessionEngineRef,
    setSessionModel: () => {},
    setSessionEngine: () => {},
    saveModel: (sid, model) => hold(model, { id: sid, model }),
    saveEngine: (sid, engine) =>
      hold(engine, { id: sid, engine, model: engine === 'codex-cli' ? 'gpt-6-astra' : null }),
    applySaved: (saved) => {
      sessions = sessions.map((s) =>
        s.id === saved.id
          ? {
              ...s,
              ...(saved.model !== undefined ? { model: saved.model } : {}),
              ...(saved.engine !== undefined ? { engine: saved.engine } : {}),
            }
          : s,
      );
    },
    notify,
  });
  const answer = async (value: string, ok = true) => {
    await flush();
    const i = open.findIndex((c) => c.value === value);
    expect(i).toBe(0);
    const [call] = open.splice(i, 1);
    if (ok) call.ok();
    else call.fail();
    await flush();
  };
  return {
    ...selection,
    activeSessionIdRef,
    sessionModelRef,
    sessionEngineRef,
    notify,
    answer,
    row: () => sessions[0],
    sessionsList: () => sessions,
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('session model picker', () => {
  it('a refusal after switching sessions leaves the new session’s picker alone', async () => {
    const w = wire('A');
    const pending = w.changeModel('claude-fable-5-2');
    await flush();
    w.activeSessionIdRef.current = 'B';
    w.sessionModelRef.current = 'claude-sonnet-5-5';
    await w.answer('claude-fable-5-2', false);
    await pending;
    expect(w.sessionModelRef.current).toBe('claude-sonnet-5-5');
    expect(w.notify).toHaveBeenCalledTimes(1);
  });

  it('a refused pick after a saved pick falls back to the saved one', async () => {
    const w = wire('A');
    const haiku = w.changeModel('claude-haiku-5-5');
    await flush();
    const fable = w.changeModel('claude-fable-5-2');
    await w.answer('claude-haiku-5-5');
    await w.answer('claude-fable-5-2', false);
    await Promise.all([haiku, fable]);
    expect(w.sessionModelRef.current).toBe('claude-haiku-5-5');
    expect(w.row().model).toBe('claude-haiku-5-5');
  });

  it('a pick refused during an engine change keeps the confirmed engine', async () => {
    const w = wire('A');
    const engine = w.changeEngine('codex-cli', 'gpt-6-astra');
    await flush();
    const sol = w.changeModel('gpt-6-sol');
    await w.answer('codex-cli');
    await w.answer('gpt-6-sol', false);
    await Promise.all([engine, sol]);
    expect(w.row()).toMatchObject({ engine: 'codex-cli', model: 'gpt-6-astra' });
    expect(w.sessionEngineRef.current).toBe('codex-cli');
    expect(w.sessionModelRef.current).toBe('gpt-6-astra');
  });

  it('an old pick that saves before an engine change ends on the engine’s model', async () => {
    const w = wire('A');
    const fable = w.changeModel('claude-fable-5-2');
    await flush();
    const engine = w.changeEngine('codex-cli', 'gpt-6-astra');
    await w.answer('claude-fable-5-2');
    await w.answer('codex-cli');
    await w.answer('gpt-6-astra');
    await Promise.all([fable, engine]);
    expect(w.row()).toMatchObject({ engine: 'codex-cli', model: 'gpt-6-astra' });
    expect(w.sessionModelRef.current).toBe('gpt-6-astra');
  });

  it('a refused pick shows another client’s change that arrived meanwhile', async () => {
    const w = wire('A');
    w.observeSessions(w.sessionsList());
    const fable = w.changeModel('claude-fable-5-2');
    await flush();
    w.observeSessions([{ id: 'A', engine: 'codex-cli', model: 'gpt-6-astra' }]);
    await w.answer('claude-fable-5-2', false);
    await fable;
    expect(w.sessionEngineRef.current).toBe('codex-cli');
    expect(w.sessionModelRef.current).toBe('gpt-6-astra');
  });
});

import { describe, expect, it } from 'vitest';
import { useEffect, useRef, useState } from 'react';
import { act, render } from '@testing-library/react';
import { createUseSessionPickerSync } from '@shared/hooks/useSessionPickerSync';
import { createSessionModelPicker } from '@shared/utils/sessionModelChange';

const useSessionPickerSync = createUseSessionPickerSync({ useEffect, useRef });

type Row = { id: string; engine: string; model: string };
interface Pending {
  value: string;
  ok: () => void;
}

/** The app's picker wiring: state, the selection queue and the row-to-picker sync. */
function mountPicker() {
  const open: Pending[] = [];
  const view: {
    engine?: string;
    model?: string;
    rows?: Row[];
    selection?: ReturnType<typeof createSessionModelPicker>;
    open?: (id: string) => void;
  } = {};
  const hold = <T,>(value: string, result: T) =>
    new Promise<T>((resolve) => open.push({ value, ok: () => resolve(result) }));
  const defaults: Record<string, string> = { 'codex-cli': 'gpt-6-astra', 'grok-cli': 'grok-4.7' };

  function Picker() {
    const [sessions, setSessions] = useState<Row[]>([
      { id: 'A', engine: 'claude-code', model: 'claude-opus-5-5' },
      { id: 'B', engine: 'codex-cli', model: 'gpt-6-astra' },
    ]);
    const [sessionEngine, setSessionEngine] = useState('claude-code');
    const [sessionModel, setSessionModel] = useState('claude-opus-5-5');
    const [activeSessionId, setActiveSessionId] = useState('A');
    const activeSessionIdRef = useRef<string | null>(activeSessionId);
    activeSessionIdRef.current = activeSessionId;
    const sessionModelRef = useRef(sessionModel);
    sessionModelRef.current = sessionModel;
    const sessionEngineRef = useRef(sessionEngine);
    sessionEngineRef.current = sessionEngine;
    const [selection] = useState(() =>
      createSessionModelPicker({
        activeSessionIdRef,
        sessionModelRef,
        sessionEngineRef,
        setSessionModel,
        setSessionEngine,
        saveModel: (sid, model) => hold(model, { id: sid, model }),
        saveEngine: (sid, engine) => hold(engine, { id: sid, engine, model: defaults[engine] }),
        applySaved: (saved) =>
          setSessions((prev) =>
            prev.map((s) =>
              s.id === saved.id
                ? {
                    ...s,
                    ...(saved.model !== undefined ? { model: saved.model } : {}),
                    ...(saved.engine !== undefined ? { engine: saved.engine } : {}),
                  }
                : s,
            ),
          ),
        notify: () => {},
      }),
    );
    useEffect(() => {
      selection.observeSessions(sessions);
    }, [sessions, selection]);
    useSessionPickerSync({
      activeSessionId,
      sessions,
      pendingChoice: selection.pendingChoice,
      setSessionEngine,
      setSessionModel,
    });
    Object.assign(view, {
      engine: sessionEngine,
      model: sessionModel,
      rows: sessions,
      selection,
      open: setActiveSessionId,
    });
    return null;
  }

  render(<Picker />);
  const answer = async (value: string) => {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(open[0]?.value).toBe(value);
    const call = open.shift()!;
    await act(async () => {
      call.ok();
      await new Promise((r) => setTimeout(r, 0));
    });
  };
  return { view, answer };
}

describe('session picker sync with a pending selection (mounted)', () => {
  it('keeps the newest engine choice on screen while an earlier one answers', async () => {
    const { view, answer } = mountPicker();
    let codex!: Promise<void>;
    let grok!: Promise<void>;
    await act(async () => {
      codex = view.selection!.changeEngine('codex-cli', 'gpt-6-astra');
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
      grok = view.selection!.changeEngine('grok-cli', 'grok-4.7');
    });
    expect(view.engine).toBe('grok-cli');

    // Codex answers while Grok waits: the picker must not show Codex.
    await answer('codex-cli');
    expect(view.engine).toBe('grok-cli');
    expect(view.model).toBe('grok-4.7');

    await answer('grok-cli');
    await answer('grok-4.7');
    await act(async () => {
      await Promise.all([codex, grok]);
    });
    expect(view.engine).toBe('grok-cli');
    expect(view.model).toBe('grok-4.7');
    expect(view.rows![0]).toMatchObject({ engine: 'grok-cli', model: 'grok-4.7' });
  });

  it('follows the row again once nothing is pending', async () => {
    const { view, answer } = mountPicker();
    let pick!: Promise<void>;
    await act(async () => {
      pick = view.selection!.changeModel('claude-haiku-5-5');
    });
    await answer('claude-haiku-5-5');
    await act(async () => {
      await pick;
    });
    expect(view.model).toBe('claude-haiku-5-5');
    expect(view.rows![0].model).toBe('claude-haiku-5-5');
  });

  it('shows a pending choice again after switching away and back (A, B, A)', async () => {
    const { view, answer } = mountPicker();
    let fable!: Promise<void>;
    await act(async () => {
      fable = view.selection!.changeModel('claude-fable-5-2');
    });
    // Open B (another engine) while A's save is unanswered.
    await act(async () => view.open!('B'));
    expect(view.engine).toBe('codex-cli');
    expect(view.model).toBe('gpt-6-astra');
    // Back to A: its pending choice, not B's values.
    await act(async () => view.open!('A'));
    expect(view.engine).toBe('claude-code');
    expect(view.model).toBe('claude-fable-5-2');

    await answer('claude-fable-5-2');
    await act(async () => {
      await fable;
    });
    expect(view.model).toBe('claude-fable-5-2');
    expect(view.rows![0]).toMatchObject({ engine: 'claude-code', model: 'claude-fable-5-2' });
    expect(view.rows![1]).toMatchObject({ engine: 'codex-cli', model: 'gpt-6-astra' });
  });

  it('shows a pending engine change again after switching away and back', async () => {
    const { view, answer } = mountPicker();
    let grok!: Promise<void>;
    await act(async () => {
      grok = view.selection!.changeEngine('grok-cli', 'grok-4.7');
    });
    await act(async () => view.open!('B'));
    expect(view.engine).toBe('codex-cli');
    await act(async () => view.open!('A'));
    expect(view.engine).toBe('grok-cli');
    expect(view.model).toBe('grok-4.7');
    await answer('grok-cli');
    await answer('grok-4.7');
    await act(async () => {
      await grok;
    });
    expect(view.rows![0]).toMatchObject({ engine: 'grok-cli', model: 'grok-4.7' });
  });
});

import { expect, it } from 'vitest';
process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const { default: TestRenderer } = await import('react-test-renderer');
const { createUseSessionPickerSync } = await import('@shared/hooks/useSessionPickerSync');
const { createSessionModelPicker } = await import('@shared/utils/sessionModelChange');
const useSessionPickerSync = createUseSessionPickerSync(React);

type Row = { id: string; engine: string; model: string };
const open: Array<{ value: string; ok: () => void }> = [];
const hold = <T,>(value: string, result: T) =>
  new Promise<T>((resolve) => open.push({ value, ok: () => resolve(result) }));
const defaults: Record<string, string> = { 'codex-cli': 'gpt-6-astra', 'grok-cli': 'grok-4.7' };
const view: {
  engine?: string;
  model?: string;
  rows?: Row[];
  selection?: ReturnType<typeof createSessionModelPicker>;
  open?: (id: string) => void;
} = {};

// The app context's picker wiring: state, the selection queue and the row sync.
function Picker() {
  const [sessions, setSessions] = React.useState<Row[]>([
    { id: 'A', engine: 'claude-code', model: 'claude-opus-5-5' },
    { id: 'B', engine: 'codex-cli', model: 'gpt-6-astra' },
  ]);
  const [sessionEngine, setSessionEngine] = React.useState('claude-code');
  const [sessionModel, setSessionModel] = React.useState('claude-opus-5-5');
  const [activeSessionId, setActiveSessionId] = React.useState('A');
  const activeSessionIdRef = React.useRef<string | null>(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const sessionModelRef = React.useRef(sessionModel);
  sessionModelRef.current = sessionModel;
  const sessionEngineRef = React.useRef(sessionEngine);
  sessionEngineRef.current = sessionEngine;
  const [selection] = React.useState(() =>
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
  React.useEffect(() => {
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

const tick = () =>
  TestRenderer.act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
const answer = async (value: string) => {
  await tick();
  expect(open[0]?.value).toBe(value);
  const call = open.shift()!;
  await TestRenderer.act(async () => {
    call.ok();
    await new Promise((r) => setTimeout(r, 0));
  });
};

it('keeps the newest engine choice on screen while an earlier one answers', async () => {
  let renderer!: ReturnType<typeof TestRenderer.create>;
  await TestRenderer.act(async () => {
    renderer = TestRenderer.create(<Picker />);
  });
  let codex!: Promise<void>;
  let grok!: Promise<void>;
  await TestRenderer.act(async () => {
    codex = view.selection!.changeEngine('codex-cli', 'gpt-6-astra');
  });
  await TestRenderer.act(async () => {
    await new Promise((r) => setTimeout(r, 0));
    grok = view.selection!.changeEngine('grok-cli', 'grok-4.7');
  });
  await answer('codex-cli');
  expect(view.engine).toBe('grok-cli');
  expect(view.model).toBe('grok-4.7');
  await answer('grok-cli');
  await answer('grok-4.7');
  await TestRenderer.act(async () => {
    await Promise.all([codex, grok]);
  });
  expect(view.engine).toBe('grok-cli');
  expect(view.rows![0]).toMatchObject({ engine: 'grok-cli', model: 'grok-4.7' });
  await TestRenderer.act(async () => renderer.unmount());
});

it('shows a pending choice again after switching away and back (A, B, A)', async () => {
  let renderer!: ReturnType<typeof TestRenderer.create>;
  await TestRenderer.act(async () => {
    renderer = TestRenderer.create(<Picker />);
  });
  let fable!: Promise<void>;
  await TestRenderer.act(async () => {
    fable = view.selection!.changeModel('claude-fable-5-2');
  });
  await TestRenderer.act(async () => view.open!('B'));
  expect(view.engine).toBe('codex-cli');
  expect(view.model).toBe('gpt-6-astra');
  await TestRenderer.act(async () => view.open!('A'));
  expect(view.engine).toBe('claude-code');
  expect(view.model).toBe('claude-fable-5-2');
  await answer('claude-fable-5-2');
  await TestRenderer.act(async () => {
    await fable;
  });
  expect(view.rows![0]).toMatchObject({ engine: 'claude-code', model: 'claude-fable-5-2' });
  expect(view.rows![1]).toMatchObject({ engine: 'codex-cli', model: 'gpt-6-astra' });
  await TestRenderer.act(async () => renderer.unmount());
});

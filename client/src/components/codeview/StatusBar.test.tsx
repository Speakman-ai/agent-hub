vi.mock('../../hooks/useOnDemandReview', () => ({ useOnDemandReview: mocks.review }));
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import StatusBar, { type StatusBarProps } from './StatusBar';
import type { CodeViewApi, CodeViewSessionRef } from './codeViewModel';
import type { CodeEditorState } from '@shared/codeViewFiles';
const mocks = vi.hoisted(() => ({ git: vi.fn(), ship: vi.fn(), review: vi.fn() }));
vi.mock('../../utils/api', () => ({ api: { getSessionWorktreeChanges: mocks.git } }));
vi.mock('../../hooks/useFinalizeRun', () => ({
  useFinalizeRun: mocks.ship,
  describeRunPhase: (status: string) => status,
}));
vi.mock('../finalize/ChecksPanel', () => ({
  default: ({ sessionId }: { sessionId: string }) => <div>Checks and review for {sessionId}</div>,
}));
const ref = { hubUrl: 'https://hub.test', projectId: 'p', sessionId: 's1' };
const state: CodeEditorState = {
  path: 'a.ts',
  dirty: true,
  line: 14,
  column: 7,
  language: 'typescript',
  problems: 2,
  focused: true,
  selectionSize: 6,
  indentation: { insertSpaces: true, tabSize: 2 },
  tabCompletion: { enabled: true, text: 'Tab', tooltip: 'On' },
};
function setup() {
  let editor: (event: CodeViewSessionRef & { state: CodeEditorState }) => void = () => {};
  let focus: (event: {
    sessionId: string;
    hubUrl: string;
    pane: 'editor' | 'panel' | 'browser' | null;
  }) => void = () => {};
  const off = vi.fn();
  const files = vi.fn(async () => ({ ok: true as const, state }));
  const automation = vi.fn(async () => ({
    ok: true as const,
    state: null as { source: string; stopping: boolean } | null,
  }));
  const api = {
    files,
    automation,
    onEditorState: (cb: typeof editor) => {
      editor = cb;
      return off;
    },
    onPaneFocus: (cb: typeof focus) => {
      focus = cb;
      return off;
    },
  } as unknown as CodeViewApi;
  const props: StatusBarProps = {
    desktop: true,
    api,
    sessionRef: ref,
    session: { id: 's1', worktree_branch: 'feature/a', card_id: 'card1' },
    codeActive: true,
    engine: 'codex-cli',
    onOpenCard: vi.fn(),
    onError: vi.fn(),
    finalizeAction: <button>Start Finalize</button>,
  };
  return {
    props,
    files,
    automation,
    off,
    editor: (next = state, target = ref) => act(() => editor({ ...target, state: next })),
    focus: (pane: 'editor' | 'panel' | 'browser' | null, target = ref) =>
      act(() => focus({ ...target, pane })),
  };
}
beforeEach(() => {
  mocks.review.mockReturnValue({ review: null });
  mocks.git.mockResolvedValue({ branch: 'feature/a', commitsAhead: 3 });
  mocks.ship.mockReturnValue({ run: { phase_detail: null }, status: 'reviewing', phase: 'review' });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
it.each(['Chat', 'Board', 'Wiki'])('shows Hub items without mounting Files in %s', async () => {
  const t = setup();
  render(<StatusBar {...t.props} codeActive={false} />);
  await screen.findByText('↑3');
  expect(screen.getByLabelText('Session status')).toHaveStyle({ height: '24px' });
  expect(screen.getByText('Codex · Build')).toBeInTheDocument();
  expect(screen.getByText('Finalize: reviewing')).toBeInTheDocument();
  expect(screen.queryByTestId('editor-status')).not.toBeInTheDocument();
  expect(t.files).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Card card1'));
  expect(t.props.onOpenCard).toHaveBeenCalledWith('card1');
  fireEvent.click(screen.getByRole('button', { name: 'Ship details' }));
  expect(screen.getByRole('dialog', { name: 'Ship details' })).toHaveAttribute(
    'data-workbench-overlay',
  );
  expect(screen.getByText('Checks and review for s1')).toBeInTheDocument();
  expect(screen.getByText('Start Finalize')).toBeInTheDocument();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});
it('adds no layout or subscriptions in a browser', () => {
  const t = setup();
  const { container } = render(<StatusBar {...t.props} desktop={false} />);
  expect(container).toBeEmptyDOMElement();
  expect(t.files).not.toHaveBeenCalled();
  expect(mocks.git).not.toHaveBeenCalled();
});
it('shows all Code items and routes each click through the scoped allowlist', async () => {
  const t = setup();
  render(<StatusBar {...t.props} />);
  await screen.findByText('Ln 14, Col 7 (6 selected)');
  for (const [title, action] of [
    ['Change language mode', 'language'],
    ['Change indentation', 'indentation'],
    ['Open Problems', 'problems'],
  ]) {
    fireEvent.click(screen.getByTitle(title));
    expect(t.files).toHaveBeenCalledWith({ ...ref, op: 'statusAction', action });
  }
  fireEvent.click(screen.getByLabelText('Toggle Tab completion'));
  expect(t.files).toHaveBeenCalledWith({ ...ref, op: 'statusAction', action: 'toggleTab' });
  fireEvent.click(screen.getByLabelText('Tab completion options'));
  expect(t.files).toHaveBeenCalledWith({ ...ref, op: 'statusAction', action: 'tabOptions' });
  t.editor({ ...state, line: 20, tabCompletion: { enabled: false, text: 'Tab', tooltip: 'Off' } });
  expect(screen.getByText('Ln 20, Col 7 (6 selected)')).toBeInTheDocument();
  expect(screen.getByText('Tab: off')).toBeInTheDocument();
});
it('clears editor items for chat, browser, terminal and unfocused windows without changing the active path', async () => {
  const t = setup();
  render(<StatusBar {...t.props} />);
  await screen.findByTestId('editor-status');
  t.focus('panel');
  await waitFor(() => expect(screen.queryByTestId('editor-status')).not.toBeInTheDocument());
  t.editor(state); // An idle extension heartbeat must not override native pane ownership.
  await waitFor(() => expect(screen.queryByTestId('editor-status')).not.toBeInTheDocument());
  t.focus('editor');
  expect(screen.getByTestId('editor-status')).toBeInTheDocument();
  t.focus('browser');
  await waitFor(() => expect(screen.queryByTestId('editor-status')).not.toBeInTheDocument());
  t.focus('editor');
  t.editor({ ...state, focused: false });
  await waitFor(() => expect(screen.queryByTestId('editor-status')).not.toBeInTheDocument());
  expect(state.path).toBe('a.ts');
});
it('ignores foreign identity events, stale snapshots and replies after switching sessions', async () => {
  const t = setup();
  let resolve!: (reply: { ok: true; state: CodeEditorState }) => void;
  t.files.mockImplementationOnce(
    () =>
      new Promise((r) => {
        resolve = r;
      }),
  );
  const view = render(<StatusBar {...t.props} />);
  t.editor({ ...state, line: 99 });
  await act(async () => resolve({ ok: true, state }));
  expect(screen.getByText('Ln 99, Col 7 (6 selected)')).toBeInTheDocument();
  for (const other of [
    { ...ref, sessionId: 's2' },
    { ...ref, projectId: 'other' },
    { ...ref, hubUrl: 'https://other.test' },
  ])
    t.editor(state, other);
  t.focus('panel', { ...ref, hubUrl: 'https://other.test' });
  t.focus('panel', { ...ref, projectId: 'other' });
  expect(screen.getByText('Ln 99, Col 7 (6 selected)')).toBeInTheDocument();
  let gitResolve!: (value: unknown) => void;
  mocks.git.mockImplementationOnce(
    () =>
      new Promise((r) => {
        gitResolve = r;
      }),
  );
  view.rerender(
    <StatusBar
      {...t.props}
      sessionRef={{ ...ref, sessionId: 's2' }}
      session={{ id: 's2' }}
      codeActive={false}
    />,
  );
  expect(screen.queryByTestId('editor-status')).not.toBeInTheDocument();
  expect(t.off).toHaveBeenCalledTimes(2);
  view.rerender(
    <StatusBar
      {...t.props}
      sessionRef={{ ...ref, sessionId: 's3' }}
      session={{ id: 's3' }}
      codeActive={false}
    />,
  );
  await act(async () => gitResolve({ branch: 'wrong', commitsAhead: 99 }));
  expect(screen.queryByText('⎇ wrong')).not.toBeInTheDocument();
});
it('shows machine automation outside Code and preserves Stop', async () => {
  const t = setup();
  t.automation.mockResolvedValue({ ok: true, state: { source: 'Poller', stopping: false } });
  render(<StatusBar {...t.props} codeActive={false} />);
  fireEvent.click(await screen.findByText('Poller running on this machine'));
  await waitFor(() => expect(t.automation).toHaveBeenCalledWith({ ...ref, stop: true }));
});
it('reports editor action failures', async () => {
  const t = setup();
  render(<StatusBar {...t.props} />);
  await screen.findByTestId('editor-status');
  t.files.mockResolvedValueOnce({ ok: false, error: 'Disconnected' } as never);
  fireEvent.click(screen.getByTitle('Open Problems'));
  await waitFor(() => expect(t.props.onError).toHaveBeenCalledWith('Disconnected'));
});

it('shows on-demand review progress and keeps cancellation in ship details', async () => {
  const cancel = vi.fn(async () => {});
  mocks.review.mockReturnValue({
    review: { id: 'r1', sessionId: 's1', status: 'running', startedAt: 1, findings: [] },
    running: true,
    cancel,
  });
  const t = setup();
  render(<StatusBar {...t.props} codeActive={false} />);
  expect(screen.getByRole('button', { name: 'Ship details' })).toHaveTextContent('Review running');
  fireEvent.click(screen.getByRole('button', { name: 'Ship details' }));
  fireEvent.click(screen.getByText('Cancel review'));
  expect(cancel).toHaveBeenCalled();
});
it('finishes a status click when native focus moves to the page before pointer-up', async () => {
  const t = setup();
  render(<StatusBar {...t.props} />);
  await screen.findByTestId('editor-status');
  fireEvent.pointerDown(screen.getByTitle('Change language mode'));
  t.focus('panel');
  fireEvent.pointerUp(screen.getByTitle('Change language mode'));
  fireEvent.click(screen.getByTitle('Change language mode'));
  expect(t.files).toHaveBeenCalledWith({ ...ref, op: 'statusAction', action: 'language' });
  await waitFor(() => expect(screen.queryByTestId('editor-status')).not.toBeInTheDocument());
});

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useCodeView, type UseCodeViewParams } from './useCodeView';
import type { CodeViewApi, CodeViewState } from './codeViewModel';

vi.mock('../../utils/codeMode', () => ({ codeModeAvailable: () => true }));
vi.mock('../LocalSessionAction', () => ({ currentHubUrl: () => 'https://hub.test' }));
afterEach(cleanup);

const ref = { hubUrl: 'https://hub.test', projectId: 'p', sessionId: 's1' };
const empty: CodeViewState = { shown: null, visible: false, loaded: [] };
const loaded: CodeViewState = {
  ...empty,
  loaded: [{ ...ref, status: { state: 'ready' } }],
};
function setup(initial = empty) {
  let listener: (state: CodeViewState) => void = () => {};
  const off = vi.fn();
  const api = {
    getState: vi.fn(async () => initial),
    onState: vi.fn((cb) => {
      listener = cb;
      return off;
    }),
    searchRefs: vi.fn(async () => ({ items: [], active: null, symbols: false })),
    activeEditorRef: vi.fn(async () => ({ items: [], active: null, symbols: false })),
  } as unknown as CodeViewApi;
  const params: UseCodeViewParams = {
    api,
    enabled: true,
    session: { id: 's1' },
    projectId: 'p',
    onSessionPage: true,
    hubUrl: ref.hubUrl,
    insertIntoComposer: () => true,
    sendToAgent: vi.fn(),
    notify: vi.fn(),
    openView: vi.fn(),
    openLog: vi.fn(),
  };
  return { api, params, off, emit: (state: CodeViewState) => act(() => listener(state)) };
}

describe('Code view composer search availability', () => {
  it('tracks load and close events and stays available when switching to Chat', async () => {
    const t = setup();
    const { result, unmount } = renderHook(() => useCodeView(t.params));
    expect(result.current.refSearchApi).toBeNull();
    await act(async () => {});
    t.emit(loaded);
    expect(result.current.refSearchApi).not.toBeNull();
    act(() => result.current.setView('code'));
    expect(result.current.refSearchApi).not.toBeNull();
    act(() => result.current.setView('chat'));
    await result.current.refSearchApi!.searchRefs({ query: 'view' });
    expect(t.api.searchRefs).toHaveBeenCalledWith({ ...ref, query: 'view' });
    t.emit(empty);
    expect(result.current.refSearchApi).toBeNull();
    unmount();
    expect(t.off).toHaveBeenCalled();
  });

  it('reads already loaded editors and follows the selected session and Hub', async () => {
    const t = setup(loaded);
    const { result, rerender } = renderHook((params) => useCodeView(params), {
      initialProps: t.params,
    });
    await waitFor(() => expect(result.current.refSearchApi).not.toBeNull());
    rerender({ ...t.params, session: { id: 's2' } });
    expect(result.current.refSearchApi).toBeNull();
    rerender({ ...t.params, hubUrl: 'https://other.test' });
    expect(result.current.refSearchApi).toBeNull();
    rerender({ ...t.params, enabled: false });
    expect(result.current.refSearchApi).toBeNull();
    rerender({ ...t.params, hubUrl: 'https://hub.test/' });
    expect(result.current.refSearchApi).not.toBeNull();
  });

  it.each(['searchRefs', 'activeEditorRef'] as const)(
    'keeps older apps without %s unchanged',
    async (method) => {
      const t = setup(loaded);
      delete t.api[method];
      const { result } = renderHook(() => useCodeView(t.params));
      await act(async () => {});
      expect(result.current.refSearchApi).toBeNull();
    },
  );
});

it('does not overwrite a newer close event with an initial state response', async () => {
  const t = setup();
  let finish!: (state: CodeViewState) => void;
  t.api.getState = vi.fn(
    () =>
      new Promise<CodeViewState>((resolve) => {
        finish = resolve;
      }),
  );
  const { result } = renderHook(() => useCodeView(t.params));
  t.emit(empty);
  await act(async () => finish(loaded));
  expect(result.current.refSearchApi).toBeNull();
});

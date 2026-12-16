import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useCodeView, type UseCodeViewParams } from './useCodeView';
import type { CodeViewApi, CodeViewState } from './codeViewModel';

vi.mock('../../utils/codeMode', () => ({
  codeModeAvailable: () => true,
}));
vi.mock('../../utils/currentHubUrl', () => ({ currentHubUrl: () => 'https://hub.test' }));
afterEach(() => {
  cleanup();
  localStorage.clear();
});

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

describe('machine-local session view restoration', () => {
  it.each(['chat', 'code', 'board', 'wiki'] as const)(
    'restores %s after a restart',
    async (view) => {
      const t = setup();
      const first = renderHook(() => useCodeView(t.params));
      act(() => first.result.current.setView(view));
      first.unmount();
      t.params.openView = vi.fn();
      const second = renderHook(() => useCodeView(t.params));
      await act(async () => {});
      if (view === 'board' || view === 'wiki') {
        expect(t.params.openView).toHaveBeenCalledWith(
          view === 'board'
            ? { view: 'kanban:p' }
            : { view: 'wiki', wikiProjectId: 'p', wikiSlug: null },
        );
      } else expect(second.result.current.view).toBe(view);
    },
  );

  it('isolates the same session id by Hub and project and ignores background row updates', async () => {
    const t = setup();
    const h = renderHook((params) => useCodeView(params), { initialProps: t.params });
    act(() => h.result.current.setView('code'));
    h.rerender({ ...t.params, session: { id: 's1', worktree_path: '/now-ready' } });
    expect(h.result.current.view).toBe('code');
    h.rerender({ ...t.params, hubUrl: 'https://elsewhere.test' });
    expect(h.result.current.view).toBe('chat');
    h.rerender({ ...t.params, projectId: 'other' });
    expect(h.result.current.view).toBe('chat');
    h.rerender(t.params);
    expect(h.result.current.view).toBe('code');
    await act(async () => {});
  });
});

it.each(['board', 'wiki'] as const)(
  'restores ownership on the saved %s route after session data loads',
  async (view) => {
    const t = setup();
    const first = renderHook(() => useCodeView(t.params));
    act(() => first.result.current.setView(view));
    first.unmount();
    const route = {
      ...t.params,
      onSessionPage: false,
      currentView: view === 'board' ? 'kanban:p' : 'wiki',
      wikiProjectId: 'p',
    };
    const second = renderHook((params) => useCodeView(params), {
      initialProps: { ...route, session: null } as UseCodeViewParams,
    });
    second.rerender(route);
    await act(async () => {});
    expect(second.result.current.sessionViewActive).toBe(true);
    expect(second.result.current.view).toBe(view);
    second.rerender({ ...route, currentView: 'settings' });
    second.unmount();
    const independent = renderHook(() => useCodeView(route));
    await act(async () => {});
    expect(independent.result.current.sessionViewActive).toBe(false);
  },
);

describe('Code view Browser tab addresses', () => {
  it('opens an address only while the Code view is on screen with a ready editor', async () => {
    const t = setup({ ...empty, loaded: [{ ...ref, status: { state: 'starting' } }] });
    const openUrl = vi.fn(async () => ({ ok: true as const }));
    (t.api as { openUrl?: unknown }).openUrl = openUrl;
    const { result } = renderHook(() => useCodeView(t.params));
    await act(async () => {});
    expect(result.current.openUrl).toBeNull();
    act(() => result.current.setView('code'));
    expect(result.current.openUrl).toBeNull();
    t.emit(loaded);
    expect(result.current.openUrl).not.toBeNull();
    await result.current.openUrl!('http://localhost:4200/', { focus: false });
    expect(openUrl).toHaveBeenCalledWith({ ...ref, url: 'http://localhost:4200/', focus: false });
    act(() => result.current.setView('chat'));
    expect(result.current.openUrl).toBeNull();
  });
});

describe('Actions > Changes', () => {
  it("switches to Code and reveals the editor's Agent changes view once it is ready", async () => {
    const t = setup({ ...empty, loaded: [{ ...ref, status: { state: 'starting' } }] });
    const showChanges = vi.fn(async () => ({ ok: true as const }));
    (t.api as { showChanges?: unknown }).showChanges = showChanges;
    const { result } = renderHook(() => useCodeView(t.params));
    await act(async () => {});
    let opened = false;
    act(() => {
      opened = result.current.openChanges();
    });
    expect(opened).toBe(true);
    expect(result.current.view).toBe('code');
    expect(showChanges).not.toHaveBeenCalled();
    t.emit(loaded);
    expect(showChanges).toHaveBeenCalledTimes(1);
    expect(showChanges).toHaveBeenCalledWith(ref);
    t.emit({ ...loaded });
    expect(showChanges).toHaveBeenCalledTimes(1);
  });

  it('drops the request when the person leaves Code before the editor is up', async () => {
    const t = setup({ ...empty, loaded: [{ ...ref, status: { state: 'starting' } }] });
    const showChanges = vi.fn(async () => ({ ok: true as const }));
    (t.api as { showChanges?: unknown }).showChanges = showChanges;
    const { result } = renderHook(() => useCodeView(t.params));
    await act(async () => {});
    act(() => {
      result.current.openChanges();
    });
    act(() => result.current.setView('chat'));
    t.emit(loaded);
    act(() => result.current.setView('code'));
    expect(showChanges).not.toHaveBeenCalled();
  });

  it('opens the diff-first Code view where the editor cannot host the session', () => {
    const t = setup();
    const { result } = renderHook(() => useCodeView({ ...t.params, api: null }));
    let opened = false;
    act(() => {
      opened = result.current.openChanges();
    });
    expect(opened).toBe(true);
    expect(result.current.changesOnScreen).toBe(true);
  });

  it('reports false for a desktop editor without the call, so the side pane opens instead', async () => {
    const t = setup(loaded);
    const { result } = renderHook(() => useCodeView(t.params));
    await act(async () => {});
    expect(result.current.codeKind).toBe('editor');
    let opened = true;
    act(() => {
      opened = result.current.openChanges();
    });
    expect(opened).toBe(false);
    expect(result.current.view).toBe('chat');
  });

  it('reports false when Code is not available, so the side pane opens instead', () => {
    const t = setup();
    const { result } = renderHook(() => useCodeView({ ...t.params, enabled: false }));
    expect(result.current.openChanges()).toBe(false);
  });
});

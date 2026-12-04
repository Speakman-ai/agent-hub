import { describe, expect, it, vi, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { retryUntilReady, useCodeModePanelBridge } from './useCodeModePanelBridge';
import type { CodeModePanelApi, EditorSelectionForComposer } from '../utils/fileRef';

afterEach(() => vi.useRealTimers());

function fakeApi(result: { ok: true } | { ok: false; error: string } = { ok: true }) {
  let listener: ((s: EditorSelectionForComposer) => void) | null = null;
  const api: CodeModePanelApi = {
    openFile: vi.fn(async () => result),
    onInsertIntoComposer: vi.fn((cb) => {
      listener = cb;
      return () => {
        listener = null;
      };
    }),
  };
  return { api, emit: (s: EditorSelectionForComposer) => listener?.(s), live: () => !!listener };
}

const SELECTION = {
  path: 'src/a.ts',
  startLine: 2,
  endLine: 3,
  languageId: 'typescript',
  text: 'a\nb',
};

describe('retryUntilReady', () => {
  it('retries until the attempt succeeds', () => {
    vi.useFakeTimers();
    let n = 0;
    retryUntilReady(() => ++n === 3, { delayMs: 10 });
    expect(n).toBe(1);
    vi.advanceTimersByTime(20);
    expect(n).toBe(3);
    vi.advanceTimersByTime(100);
    expect(n).toBe(3);
  });

  it('gives up after the attempts run out', () => {
    vi.useFakeTimers();
    const onGiveUp = vi.fn();
    retryUntilReady(() => false, { attempts: 3, delayMs: 10, onGiveUp });
    vi.advanceTimersByTime(100);
    expect(onGiveUp).toHaveBeenCalledTimes(1);
  });
});

describe('useCodeModePanelBridge', () => {
  it('has no openFile and subscribes to nothing without the desktop API', () => {
    const { result } = renderHook(() =>
      useCodeModePanelBridge({
        api: null,
        showChat: vi.fn(),
        insertIntoComposer: vi.fn(),
        notify: vi.fn(),
      }),
    );
    expect(result.current.openFile).toBeNull();
  });

  it('shows Chat and inserts the formatted selection once the composer is there', () => {
    vi.useFakeTimers();
    const { api, emit } = fakeApi();
    const showChat = vi.fn();
    let mounted = false;
    const inserted: string[] = [];
    renderHook(() =>
      useCodeModePanelBridge({
        api,
        showChat,
        insertIntoComposer: (text) => {
          if (!mounted) return false;
          inserted.push(text);
          return true;
        },
        notify: vi.fn(),
      }),
    );
    act(() => emit(SELECTION));
    expect(showChat).toHaveBeenCalledTimes(1);
    expect(inserted).toEqual([]);
    mounted = true;
    act(() => {
      vi.advanceTimersByTime(60);
    });
    expect(inserted).toEqual(['`src/a.ts` lines 2-3:\n```typescript\na\nb\n```\n']);
  });

  it('unsubscribes on unmount', () => {
    const { api, live } = fakeApi();
    const { unmount } = renderHook(() =>
      useCodeModePanelBridge({
        api,
        showChat: vi.fn(),
        insertIntoComposer: () => true,
        notify: vi.fn(),
      }),
    );
    expect(live()).toBe(true);
    unmount();
    expect(live()).toBe(false);
  });

  it("opens a file through the API and shows main's refusal", async () => {
    const { api } = fakeApi({ ok: false, error: "../x.ts is outside this session's worktree." });
    const notify = vi.fn();
    const { result } = renderHook(() =>
      useCodeModePanelBridge({ api, showChat: vi.fn(), insertIntoComposer: () => true, notify }),
    );
    await act(async () => {
      result.current.openFile!({ path: '../x.ts', line: 2 });
    });
    expect(api.openFile).toHaveBeenCalledWith({ path: '../x.ts', line: 2 });
    expect(notify).toHaveBeenCalledWith("../x.ts is outside this session's worktree.");
  });
});

describe('useCodeModePanelBridge send to agent', () => {
  it('sends a prompt marked send to the agent instead of inserting it', () => {
    let listener: ((s: unknown) => void) | null = null;
    const api = {
      openFile: vi.fn(async () => ({ ok: true as const })),
      onInsertIntoComposer: vi.fn((cb: (s: unknown) => void) => {
        listener = cb;
        return () => {
          listener = null;
        };
      }),
    } as unknown as CodeModePanelApi;
    const insertIntoComposer = vi.fn(() => true);
    const sendToAgent = vi.fn();
    renderHook(() =>
      useCodeModePanelBridge({
        api,
        showChat: vi.fn(),
        insertIntoComposer,
        sendToAgent,
        notify: vi.fn(),
      }),
    );
    act(() => listener?.({ prompt: 'Fix this finding', send: true }));
    expect(sendToAgent).toHaveBeenCalledWith('Fix this finding\n');
    expect(insertIntoComposer).not.toHaveBeenCalled();

    act(() => listener?.({ prompt: 'Look at this' }));
    expect(insertIntoComposer).toHaveBeenCalledWith('Look at this\n');
  });
});

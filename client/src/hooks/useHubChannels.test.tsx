import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

const { listHubChannels, markHubChannelRead, createHubChannel, archiveHubChannel } = vi.hoisted(
  () => ({
    listHubChannels: vi.fn(),
    markHubChannelRead: vi.fn(),
    createHubChannel: vi.fn(),
    archiveHubChannel: vi.fn(),
  }),
);
vi.mock('../utils/api', () => ({
  api: { listHubChannels, markHubChannelRead, createHubChannel, archiveHubChannel },
}));

import { useHubChannels } from './useHubChannels';

function ch(id: string, sessionId: string, isMain = false) {
  return {
    id,
    sessionId,
    name: id,
    focus: null,
    isMain,
    createdAt: '2026-12-01T00:00:00Z',
    lastMessageAt: '2026-12-01T00:00:00Z',
    unreadCount: 0,
    needsInput: false,
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('useHubChannels', () => {
  beforeEach(() => {
    listHubChannels.mockReset();
    markHubChannelRead.mockReset().mockResolvedValue({});
    createHubChannel.mockReset();
    archiveHubChannel.mockReset().mockResolvedValue(undefined);
    localStorage.clear();
  });

  it('shows nothing from Hub A after switching to Hub B, even when B fails to answer', async () => {
    listHubChannels.mockResolvedValueOnce({ channels: [ch('main-a', 'sess-a', true)] });
    const { result, rerender } = renderHook(({ scope }) => useHubChannels(true, scope), {
      initialProps: { scope: 'hub-a' },
    });
    await waitFor(() => expect(result.current.active?.sessionId).toBe('sess-a'));

    listHubChannels.mockRejectedValueOnce(new Error('offline'));
    rerender({ scope: 'hub-b' });
    expect(result.current.channels).toEqual([]);
    expect(result.current.active).toBeNull();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.active).toBeNull();
  });

  it('drops a late answer from the previous Hub', async () => {
    const late = deferred<any>();
    listHubChannels.mockReturnValueOnce(late.promise);
    const { result, rerender } = renderHook(({ scope }) => useHubChannels(true, scope), {
      initialProps: { scope: 'hub-a' },
    });
    listHubChannels.mockResolvedValueOnce({ channels: [ch('main-b', 'sess-b', true)] });
    rerender({ scope: 'hub-b' });
    await waitFor(() => expect(result.current.active?.sessionId).toBe('sess-b'));

    await act(async () => {
      late.resolve({ channels: [ch('main-a', 'sess-a', true)] });
    });
    expect(result.current.active?.sessionId).toBe('sess-b');
    expect(result.current.scope).toBe('hub-b');
  });

  it('ignores a rebind recorded for another Hub', async () => {
    listHubChannels.mockResolvedValue({ channels: [ch('main-b', 'sess-b', true)] });
    const { result } = renderHook(() => useHubChannels(true, 'hub-b'));
    await waitFor(() => expect(result.current.active?.sessionId).toBe('sess-b'));
    act(() => result.current.rebindSession('hub-a', 'sess-b', 'sess-x'));
    expect(result.current.active?.sessionId).toBe('sess-b');
    act(() => result.current.rebindSession('hub-b', 'sess-b', 'sess-new'));
    expect(result.current.active?.sessionId).toBe('sess-new');
  });

  async function mounted(initial: any[]) {
    listHubChannels.mockResolvedValueOnce({ channels: initial });
    const hook = renderHook(() => useHubChannels(true, 'hub-a', 'sess-main'));
    await waitFor(() => expect(hook.result.current.loaded).toBe(true));
    return hook;
  }

  it('drops a list answer requested before Clear, so Everything keeps its new session', async () => {
    const { result } = await mounted([ch('main', 'sess-old', true)]);
    const stale = deferred<any>();
    listHubChannels.mockReturnValueOnce(stale.promise);
    act(() => {
      void result.current.refresh();
    });
    act(() => result.current.invalidate());
    act(() => result.current.rebindSession('hub-a', 'sess-old', 'sess-new'));
    listHubChannels.mockResolvedValue({ channels: [ch('main', 'sess-new', true)] });
    await act(async () => {
      stale.resolve({ channels: [ch('main', 'sess-old', true)] });
    });
    expect(result.current.active?.sessionId).toBe('sess-new');
  });

  it('keeps a created channel when an older list answer arrives', async () => {
    const { result } = await mounted([ch('main', 'sess-main', true)]);
    const stale = deferred<any>();
    listHubChannels.mockReturnValueOnce(stale.promise);
    act(() => {
      void result.current.refresh();
    });
    createHubChannel.mockResolvedValue({ channel: ch('ideas', 'sess-ideas') });
    await act(async () => {
      await result.current.create({ name: 'ideas', focus: null });
    });
    await act(async () => {
      stale.resolve({ channels: [ch('main', 'sess-main', true)] });
    });
    expect(result.current.channels.map((c) => c.id)).toContain('ideas');
  });

  it('does not bring back an archived channel from an older list answer', async () => {
    const { result } = await mounted([ch('main', 'sess-main', true), ch('old', 'sess-old')]);
    const stale = deferred<any>();
    listHubChannels.mockReturnValueOnce(stale.promise);
    act(() => {
      void result.current.refresh();
    });
    await act(async () => {
      await result.current.archive('old');
    });
    await act(async () => {
      stale.resolve({ channels: [ch('main', 'sess-main', true), ch('old', 'sess-old')] });
    });
    expect(result.current.channels.map((c) => c.id)).toEqual(['main']);
  });

  it('applies overlapping list answers in request order', async () => {
    const { result } = await mounted([ch('main', 'sess-main', true)]);
    const first = deferred<any>();
    const second = deferred<any>();
    listHubChannels.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    act(() => {
      void result.current.refresh();
      void result.current.refresh();
    });
    await act(async () => {
      second.resolve({ channels: [ch('main', 'sess-main', true), ch('new', 'sess-new')] });
    });
    await act(async () => {
      first.resolve({ channels: [ch('main', 'sess-main', true)] });
    });
    expect(result.current.channels.map((c) => c.id)).toEqual(['main', 'new']);
  });

  function setVisibility(state: 'visible' | 'hidden') {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    document.dispatchEvent(new Event('visibilitychange'));
  }

  it('leaves a message unread while the tab is hidden and marks it read once shown', async () => {
    try {
      const { result } = await mounted([ch('main', 'sess-main', true)]);
      act(() => setVisibility('hidden'));
      listHubChannels.mockResolvedValueOnce({
        channels: [{ ...ch('main', 'sess-main', true), unreadCount: 2 }],
      });
      await act(async () => {
        await result.current.refresh();
      });
      expect(result.current.active?.unreadCount).toBe(2);
      expect(markHubChannelRead).not.toHaveBeenCalled();

      listHubChannels.mockResolvedValueOnce({
        channels: [{ ...ch('main', 'sess-main', true), unreadCount: 2 }],
      });
      act(() => setVisibility('visible'));
      await waitFor(() => expect(markHubChannelRead).toHaveBeenCalledWith('main'));
      expect(result.current.active?.unreadCount).toBe(0);
    } finally {
      setVisibility('visible');
    }
  });

  it('acknowledges a read only once the channel transcript is shown', async () => {
    listHubChannels.mockResolvedValue({
      channels: [ch('main', 'sess-main', true), { ...ch('ideas', 'sess-ideas'), unreadCount: 3 }],
    });
    const { result, rerender } = renderHook(
      ({ shown }: { shown: string | null }) => useHubChannels(true, 'hub-a', shown),
      { initialProps: { shown: 'sess-main' as string | null } },
    );
    await waitFor(() => expect(result.current.loaded).toBe(true));

    // Selecting does not acknowledge; the transcript is still loading.
    act(() => result.current.select('ideas'));
    rerender({ shown: null });
    expect(markHubChannelRead).not.toHaveBeenCalled();
    expect(result.current.active?.unreadCount).toBe(3);

    // A transcript shown for another session does not count either.
    rerender({ shown: 'sess-main' });
    expect(markHubChannelRead).not.toHaveBeenCalled();

    rerender({ shown: 'sess-ideas' });
    await waitFor(() => expect(markHubChannelRead).toHaveBeenCalledWith('ideas'));
    expect(result.current.active?.unreadCount).toBe(0);
  });
});

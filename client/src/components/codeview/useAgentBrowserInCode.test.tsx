import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RETRY_MS, useAgentBrowserInCode } from './useAgentBrowserInCode';

type Props = Parameters<typeof useAgentBrowserInCode>[0];

function setup(initial: Partial<Props> = {}) {
  const show = vi.fn(async () => ({ ok: true }) as const);
  const props: Props = { show, sessionId: 's-1', running: true, ...initial };
  const hook = renderHook((p: Props) => useAgentBrowserInCode(p), { initialProps: props });
  return { show, props, hook };
}

describe('useAgentBrowserInCode', () => {
  it('asks for the live view on each use by the agent', () => {
    const { show, hook } = setup();
    expect(show).not.toHaveBeenCalled();
    act(() => hook.result.current('s-1'));
    act(() => hook.result.current('s-1'));
    expect(show.mock.calls).toEqual([[{ auto: true }], [{ auto: true }]]);
  });

  it('waits for the editor and keeps a sign-in request that later activity follows', () => {
    const { show, props, hook } = setup({ show: null });
    act(() => hook.result.current('s-1', { force: true }));
    act(() => hook.result.current('s-1'));
    hook.rerender({ ...props, show });
    expect(show.mock.calls).toEqual([[{ auto: false }]]);
  });

  describe('while the editor is up but not connected yet', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    const connectable = () => {
      const state = { connected: false };
      const show = vi.fn(async (_opts?: { auto?: boolean }) =>
        state.connected
          ? ({ ok: true } as const)
          : ({ ok: false, error: 'The editor is not connected to Agent Hub.' } as const),
      );
      return { state, show };
    };
    const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

    it('keeps a sign-in request and opens it once connected, without more activity', async () => {
      const { state, show } = connectable();
      const { hook } = setup({ show });
      act(() => hook.result.current('s-1', { force: true }));
      await wait(RETRY_MS * 10);
      const refused = show.mock.calls.length;
      expect(refused).toBeGreaterThan(1);
      state.connected = true;
      await wait(RETRY_MS);
      expect(show).toHaveBeenCalledTimes(refused + 1);
      expect(show).toHaveBeenLastCalledWith({ auto: false });
      await wait(RETRY_MS * 10);
      expect(show).toHaveBeenCalledTimes(refused + 1);
    });

    it('stops trying when the turn ends', async () => {
      const { show } = connectable();
      const { props, hook } = setup({ show });
      act(() => hook.result.current('s-1'));
      await wait(RETRY_MS * 10);
      hook.rerender({ ...props, running: false });
      const tried = show.mock.calls.length;
      await wait(RETRY_MS * 10);
      expect(show).toHaveBeenCalledTimes(tried);
    });
  });

  it('ignores other sessions', () => {
    const { show, hook } = setup();
    act(() => hook.result.current('s-2'));
    expect(show).not.toHaveBeenCalled();
  });

  it('shows a use happening now even when the running state lags', () => {
    const { show, hook } = setup({ running: false });
    act(() => hook.result.current('s-1'));
    expect(show).toHaveBeenCalledTimes(1);
  });

  it('drops a use from a turn that ended before the editor came up', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const { show, props, hook } = setup({ show: null });
      act(() => hook.result.current('s-1'));
      now.mockReturnValue(2_000);
      hook.rerender({ ...props, running: false });
      now.mockReturnValue(60_000);
      hook.rerender({ ...props, running: true });
      hook.rerender({ ...props, running: true, show });
      expect(show).not.toHaveBeenCalled();
      act(() => hook.result.current('s-1'));
      expect(show).toHaveBeenCalledTimes(1);
    } finally {
      now.mockRestore();
    }
  });
});

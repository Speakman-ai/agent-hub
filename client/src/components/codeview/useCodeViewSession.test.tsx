import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useCodeViewSession } from './useCodeViewSession';
import type { CodeViewApi } from './codeViewModel';

afterEach(cleanup);
const session = { hubUrl: 'https://hub.test', projectId: 'p', sessionId: 's' };
function setup() {
  let finish!: (result: { ok: false; error: string }) => void;
  const api = {
    getState: vi.fn(async () => null),
    onState: () => () => {},
    show: vi.fn(
      () =>
        new Promise((r) => {
          finish = r;
        }),
    ),
  } as unknown as CodeViewApi;
  const params = { api, session, active: true, onFailure: vi.fn() };
  return { params, fail: () => finish({ ok: false, error: 'Checksum mismatch' }) };
}
it('reports a startup failure to the Chat fallback', async () => {
  const t = setup();
  const h = renderHook(() => useCodeViewSession(t.params));
  await act(async () => t.fail());
  expect(h.result.current.error).toBe('Checksum mismatch');
  expect(t.params.onFailure).toHaveBeenCalledWith('Checksum mismatch');
});
it.each(['session', 'view', 'unmount'] as const)(
  'ignores a late failure after leaving the %s',
  async (change) => {
    const t = setup();
    const h = renderHook((p) => useCodeViewSession(p), { initialProps: t.params });
    const failOld = t.fail;
    if (change === 'unmount') h.unmount();
    else
      h.rerender({
        ...t.params,
        active: false,
        session: change === 'session' ? { ...session, sessionId: 's2' } : session,
      });
    await act(async () => failOld());
    expect(t.params.onFailure).not.toHaveBeenCalled();
  },
);

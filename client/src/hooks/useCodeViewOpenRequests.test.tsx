import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useCodeViewOpenRequests } from './useCodeViewOpenRequests';

vi.mock('../components/LocalSessionAction', () => ({ currentHubUrl: () => 'https://hub.test' }));
const target = { hubUrl: 'https://hub.test', projectId: 'p', sessionId: 's' };
const session = { id: 's', project_id: 'p', agent_id: 'a' };
const original = window.electronAPI;
afterEach(() => {
  cleanup();
  window.electronAPI = original;
});

function setup() {
  let request!: (ref: typeof target) => void;
  const off = vi.fn();
  window.electronAPI = {
    onOpenCodeViewRequest: (cb) => {
      request = cb;
      return off;
    },
  };
  const params = {
    enabled: true,
    navigationKey: 's0:chat',
    navigationVersion: () => 0,
    getSession: vi.fn(async () => session),
    open: vi.fn(),
    onError: vi.fn(),
  };
  return { params, off, request: (ref = target) => request(ref) };
}

it('selects the requested session through the shared controller', async () => {
  const t = setup();
  renderHook(() => useCodeViewOpenRequests(t.params));
  await act(async () => t.request());
  expect(t.params.open).toHaveBeenCalledWith(session, 'p');
});

it.each(['selection', 'view', 'unmount', 'newer request'] as const)(
  'drops an unfinished open after %s',
  async (change) => {
    const t = setup();
    let resolve!: (row: typeof session) => void;
    t.params.getSession.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const h = renderHook((p) => useCodeViewOpenRequests(p), { initialProps: t.params });
    act(() => t.request());
    if (change === 'unmount') h.unmount();
    else if (change === 'newer request') {
      await act(async () => t.request());
      t.params.open.mockClear();
    } else h.rerender({ ...t.params, navigationKey: change === 'view' ? 's0:board' : 's2:chat' });
    await act(async () => resolve(session));
    expect(t.params.open).not.toHaveBeenCalled();
  },
);

it('ignores another Hub and never subscribes in an unsupported page', async () => {
  const t = setup();
  const h = renderHook((p) => useCodeViewOpenRequests(p), { initialProps: t.params });
  await act(async () => t.request({ ...target, hubUrl: 'https://other.test' }));
  expect(t.params.getSession).not.toHaveBeenCalled();
  h.rerender({ ...t.params, enabled: false });
  expect(t.off).toHaveBeenCalledOnce();
});

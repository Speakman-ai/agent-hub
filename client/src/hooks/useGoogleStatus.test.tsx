import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

vi.mock('../utils/api', () => ({
  api: { getGoogleStatus: vi.fn() },
}));

import { useGoogleStatus } from './useGoogleStatus';
import { api } from '../utils/api';

const mockApi = api as unknown as { getGoogleStatus: ReturnType<typeof vi.fn> };

beforeEach(() => {
  mockApi.getGoogleStatus.mockReset();
});

describe('useGoogleStatus', () => {
  it('exposes the connected status once it loads', async () => {
    mockApi.getGoogleStatus.mockResolvedValueOnce({ connected: true, grantedScopes: [] });

    const { result } = renderHook(() => useGoogleStatus());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.status).toEqual({ connected: true, grantedScopes: [] });
  });

  it('falls back to a disconnected status when the request fails', async () => {
    // Best-effort: a failed status fetch must hide the surface, not throw.
    mockApi.getGoogleStatus.mockRejectedValueOnce(new Error('boom'));

    const { result } = renderHook(() => useGoogleStatus());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.status).toEqual({ connected: false });
  });

  it("refetches for another Hub and ignores the earlier Hub's late answer", async () => {
    let resolveLocal!: (v: unknown) => void;
    mockApi.getGoogleStatus
      .mockReturnValueOnce(new Promise((r) => (resolveLocal = r)))
      .mockResolvedValueOnce({ connected: true, grantedScopes: ['gmail'] });

    const { result, rerender } = renderHook(({ scope }) => useGoogleStatus(0, scope), {
      initialProps: { scope: 'local' },
    });
    rerender({ scope: 'https://hub-b.example.com' });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.status).toEqual({ connected: true, grantedScopes: ['gmail'] });

    resolveLocal({ connected: false });
    await new Promise((r) => setTimeout(r, 0));
    expect(result.current.status).toEqual({ connected: true, grantedScopes: ['gmail'] });
    expect(mockApi.getGoogleStatus).toHaveBeenCalledTimes(2);
  });
});

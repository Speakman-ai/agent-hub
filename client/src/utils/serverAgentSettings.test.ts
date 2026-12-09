import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

vi.mock('./api', () => ({
  api: { getServerAgentSettings: vi.fn(), putServerAgentSettings: vi.fn() },
}));
vi.mock('./auth', () => ({ getAuthRecord: () => null }));
vi.mock('./connection', () => ({ getServerBase: () => 'http://127.0.0.1:3051' }));

import { api } from './api';
import { setGatewayProjectHint } from './gatewayProject';
import { resetServerAgentSettingsForTests, useServerAgentSettings } from './serverAgentSettings';

const mockApi = api as unknown as {
  getServerAgentSettings: ReturnType<typeof vi.fn>;
};

afterEach(() => {
  setGatewayProjectHint(null);
  resetServerAgentSettingsForTests();
  mockApi.getServerAgentSettings.mockReset();
});

describe('Server Agent settings across Hubs', () => {
  it("loads the other Hub's settings on a switch instead of serving the cached ones", async () => {
    const onA = { name: 'Agent A', instructions: 'A rules', skills: [] };
    const onB = { name: 'Agent B', instructions: 'B rules', skills: [] };
    mockApi.getServerAgentSettings.mockResolvedValueOnce(onA).mockResolvedValueOnce(onB);
    setGatewayProjectHint('proj-a', 'https://a.example.com');
    const { result } = renderHook(() => useServerAgentSettings());
    await waitFor(() => expect(result.current?.instructions).toBe('A rules'));

    act(() => setGatewayProjectHint('proj-b', 'https://b.example.com'));
    // Hub A's settings are not served for Hub B while B's load is in flight.
    expect(result.current?.instructions).not.toBe('A rules');
    await waitFor(() => expect(result.current?.instructions).toBe('B rules'));
    expect(mockApi.getServerAgentSettings).toHaveBeenCalledTimes(2);
  });
});

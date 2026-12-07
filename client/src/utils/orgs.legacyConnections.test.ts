import { beforeEach, describe, expect, it, vi } from 'vitest';

// Exercise the actual saved-connection helpers, not a mocked switchOrg.
describe('Saved server connections', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
    delete window.electronAPI;
  });

  it('switches and refreshes an existing bookmark, then signs out without losing connections', async () => {
    const servers = [
      {
        id: 'old-a',
        name: 'Alpha',
        mode: 'remote',
        remote_url: 'https://a.test',
        api_key: 'a-key',
      },
      { id: 'old-b', name: 'Beta', mode: 'remote', remote_url: 'https://b.test', api_key: 'b-key' },
    ];
    localStorage.setItem('agent-hub-remote-orgs', JSON.stringify(servers));
    localStorage.setItem('agent-hub-active-org', 'old-a');
    localStorage.setItem(
      'agent-hub-connection',
      JSON.stringify({ mode: 'remote', remoteUrl: 'https://a.test', apiKey: 'a-key' }),
    );
    // Electron uses this bridge to load the selected origin; browser reloads
    // remount the same application and re-read the same persisted keys.
    const navigateToOrg = vi.fn();
    window.electronAPI = { navigateToOrg } as any;
    const orgs = await import('./orgs');
    await orgs.fetchOrgs();
    const connection = await import('./connection');
    await orgs.switchOrg('old-b');
    connection.reloadForOrgSwitch();
    expect(navigateToOrg).toHaveBeenCalledOnce();
    expect(localStorage.getItem('agent-hub-active-org')).toBe('old-b');
    expect(connection.getApiBase()).toBe('https://b.test/api');
    expect(connection.getAuthHeaders()).toEqual({ 'X-API-Key': 'b-key' });
    expect(orgs.getActiveOrgApiId()).toBe('active');

    vi.resetModules();
    const refreshed = await import('./orgs');
    expect(await refreshed.fetchOrgs()).toEqual({ orgs: servers, activeOrgId: 'old-b' });
    const auth = await import('./auth');
    auth.setToken({ token: 'b-jwt', user: { id: 'b-user' } });
    await auth.logout();
    expect(auth.getToken()).toBeNull();
    expect(refreshed.getActiveOrg()?.id).toBe('old-b');
    expect(JSON.parse(localStorage.getItem('agent-hub-remote-orgs')!)).toEqual(servers);
    delete window.electronAPI;
  });
});

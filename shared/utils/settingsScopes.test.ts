import { describe, expect, it, vi } from 'vitest';
import {
  ACCOUNT_CONNECTIONS_VIEW,
  resolveSettingsLocation,
  resolveSettingsView,
  saveProjectSettings,
  SETTINGS_TAB_SCOPES,
  settingsTabScope,
} from './settingsScopes.js';

describe('settings ownership', () => {
  it('sends project fields to settings and only checkout fields to the local row', async () => {
    const save = vi.fn().mockResolvedValue({ ok: true });
    await saveProjectSettings(
      'local-project',
      { cwd: '/mac/repo', name: 'New name', prEnv: { enabled: true } },
      save,
    );
    expect(save.mock.calls).toEqual([
      ['/projects/local-project/settings', { name: 'New name', prEnv: { enabled: true } }],
      ['/projects/local-project', { cwd: '/mac/repo' }],
    ]);
  });
  it('returns the saved Hub settings with the newly saved local folder for a combined edit', async () => {
    const save = vi
      .fn()
      .mockResolvedValueOnce({ id: 'p', name: 'New', cwd: '/old' })
      .mockResolvedValueOnce({ id: 'p', name: 'Old local label', cwd: '/new' });
    expect(await saveProjectSettings('p', { name: 'New', cwd: '/new' }, save)).toEqual({
      id: 'p',
      name: 'New',
      cwd: '/new',
    });
  });
  it('never writes the local copy when the Hub settings save fails', async () => {
    const save = vi.fn().mockRejectedValue(new Error('Hub offline'));
    await expect(saveProjectSettings('p', { name: 'New', cwd: '/mac' }, save)).rejects.toThrow(
      'Hub offline',
    );
    expect(save).toHaveBeenCalledTimes(1);
  });
  it('keeps local connection updates and desktop engine logins on the computer', async () => {
    const save = vi.fn().mockResolvedValue({ ok: true });
    await saveProjectSettings('p', { remoteLink: null }, save);
    expect(save).toHaveBeenCalledWith('/projects/p', { remoteLink: null });
    expect(settingsTabScope('account', true)).toBe('computer');
    expect(settingsTabScope('remote-hubs')).toBe('computer');
    expect(settingsTabScope('organization')).toBe('hub');
  });
});

describe('connections live on Account', () => {
  it('has no Connections tab', () => {
    expect(Object.keys(SETTINGS_TAB_SCOPES)).not.toContain('connections');
  });
  it('keeps Account under This computer on desktop and Project elsewhere', () => {
    expect(settingsTabScope('account', true)).toBe('computer');
    expect(settingsTabScope('account')).toBe('project');
  });
  it('regression: old Connections links land on Account > Connections', () => {
    expect(resolveSettingsLocation('connections')).toEqual({
      tab: 'account',
      section: 'connections',
    });
    expect(resolveSettingsView('settings:connections')).toBe(ACCOUNT_CONNECTIONS_VIEW);
    expect(ACCOUNT_CONNECTIONS_VIEW).toBe('settings:account:connections');
  });
  it('leaves other settings and non-settings views alone', () => {
    expect(resolveSettingsView('settings:account')).toBe('settings:account');
    expect(resolveSettingsView('settings:account:connections')).toBe(
      'settings:account:connections',
    );
    expect(resolveSettingsView('settings')).toBe('settings');
    expect(resolveSettingsView('kanban:p')).toBe('kanban:p');
    expect(resolveSettingsLocation(null)).toBeNull();
    expect(resolveSettingsLocation('toString')).toEqual({ tab: 'toString', section: null });
  });
});

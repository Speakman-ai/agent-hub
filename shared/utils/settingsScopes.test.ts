import { describe, expect, it, vi } from 'vitest';
import { saveProjectSettings, settingsTabScope } from './settingsScopes.js';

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

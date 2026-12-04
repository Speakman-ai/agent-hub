import { describe, it, expect, vi } from 'vitest';
import path from 'path';
import {
  defaultUnpackedDir,
  launchArgs,
  packagedExecutable,
  ptyCheckScript,
  smokeEnv,
  sqliteCheckScript,
  unpackedResources,
  waitForHealth,
} from './packaged-smoke.mjs';

describe('packaged smoke test helpers', () => {
  it('finds the executable electron-builder writes on each platform', () => {
    expect(packagedExecutable('/r/win-unpacked', 'win32')).toBe(
      path.join('/r/win-unpacked', 'Agent Hub.exe'),
    );
    expect(packagedExecutable('/r/linux-unpacked', 'linux')).toBe(
      path.join('/r/linux-unpacked', 'agent-hub'),
    );
    expect(defaultUnpackedDir('linux').endsWith(path.join('release', 'linux-unpacked'))).toBe(true);
    expect(defaultUnpackedDir('win32').endsWith(path.join('release', 'win-unpacked'))).toBe(true);
    expect(() => defaultUnpackedDir('darwin')).toThrow();
  });

  it('runs a real command through the packaged node-pty', () => {
    const unpacked = unpackedResources('/r/linux-unpacked');
    const unix = ptyCheckScript(unpacked, 'linux');
    expect(unix).toContain(
      JSON.stringify(path.join(unpacked, 'server', 'node_modules', 'node-pty')),
    );
    expect(unix).toContain('"/bin/sh"');
    expect(unix).toContain('agent-hub-pty-ok');
    expect(ptyCheckScript(unpacked, 'win32')).toContain('"cmd.exe"');
    // The script must parse as JavaScript.
    expect(() => new Function(unix)).not.toThrow();
  });

  it('loads the root better-sqlite3, the copy rebuilt for Electron', () => {
    const script = sqliteCheckScript('/u');
    expect(script).toContain(JSON.stringify(path.join('/u', 'node_modules', 'better-sqlite3')));
    expect(() => new Function(script)).not.toThrow();
  });

  it('isolates the launched app from a real profile and turns updates off', () => {
    const base = { PATH: '/bin', ELECTRON_RUN_AS_NODE: '1' };
    expect(smokeEnv(base, { platform: 'linux', profileDir: '/tmp/p', port: 4100 })).toEqual({
      PATH: '/bin',
      AGENT_HUB_PORT: '4100',
      AGENT_HUB_DISABLE_AUTO_UPDATE: '1',
      XDG_CONFIG_HOME: '/tmp/p',
    });
    expect(smokeEnv(base, { platform: 'win32', profileDir: 'C:\\p', port: 4100 }).APPDATA).toBe(
      'C:\\p',
    );
  });

  it('runs without the Chromium sandbox only on CI Linux', () => {
    expect(launchArgs('linux')).toEqual(['--no-sandbox']);
    expect(launchArgs('win32')).toEqual([]);
  });

  it('waits for the health endpoint', async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockResolvedValueOnce({ status: 503 })
      .mockResolvedValueOnce({ status: 200 });
    await waitForHealth('http://127.0.0.1:1/api/health', {
      timeoutMs: 5_000,
      intervalMs: 1,
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('stops waiting when the app exits', async () => {
    await expect(
      waitForHealth('http://127.0.0.1:1/api/health', {
        timeoutMs: 5_000,
        intervalMs: 1,
        fetchImpl: vi.fn(),
        exited: () => true,
      }),
    ).rejects.toThrow(/exited/);
  });
});

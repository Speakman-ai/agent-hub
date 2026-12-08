import { describe, expect, it, vi } from 'vitest';
import type { BackgroundShellRow } from '../background-shells/background-shell-runtime.js';
import { backgroundShellDevServerHost } from './dev-server-host.js';

describe('backgroundShellDevServerHost', () => {
  it('starts an unwatched, labelled shell and maps its row', async () => {
    let finalize: ((row: BackgroundShellRow) => void) | null = null;
    const row = { id: 'sh1', status: 'running', exit_code: null } as BackgroundShellRow;
    const runtime = {
      start: vi.fn(() => row),
      stop: vi.fn(async () => ({ ...row, status: 'stopped' }) as BackgroundShellRow),
      getById: vi.fn(() => row),
      getLogTail: vi.fn(() => ['ready']),
      subscribeFinalize: vi.fn((l: (r: BackgroundShellRow) => void) => {
        finalize = l;
        return () => {};
      }),
    };
    const host = backgroundShellDevServerHost(runtime, 'preview');
    expect(host.start({ sessionId: 's1', projectId: 'p', command: 'npm run dev', cwd: '/w' })).toBe(
      'sh1',
    );
    expect(runtime.start).toHaveBeenCalledWith({
      sessionId: 's1',
      projectId: 'p',
      command: 'npm run dev',
      cwd: '/w',
      label: 'preview',
      watch: false,
      service: true,
    });
    expect(host.status('sh1')).toEqual({ running: true, status: 'running', exitCode: null });
    expect(host.logTail('sh1', 50)).toEqual(['ready']);
    await host.stop('sh1');
    expect(runtime.stop).toHaveBeenCalledWith('sh1');
    const ended = vi.fn();
    host.onEnded(ended);
    finalize!({ ...row, status: 'exited' });
    expect(ended).toHaveBeenCalledWith('sh1');
  });
});

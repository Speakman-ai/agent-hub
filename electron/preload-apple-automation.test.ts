import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { APPLE_AUTOMATION_CHANNELS } from './apple-automation.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.join(here, 'preload.cjs'), 'utf8');

function run(openGate: string | null, platform = 'darwin') {
  let api: Record<string, any> = {};
  const invoke = vi.fn(async () => ({ ok: true }));
  const electron = {
    contextBridge: {
      exposeInMainWorld: (_k: string, v: Record<string, unknown>) => {
        api = v;
      },
    },
    ipcRenderer: {
      invoke,
      on: vi.fn(),
      send: vi.fn(),
      removeListener: vi.fn(),
      sendSync: (channel: string) => (channel === openGate ? true : null),
    },
  };
  new Function('require', 'process', src)(() => electron, { platform });
  return { api, invoke };
}

describe('preload Apple automation API', () => {
  it('is exposed to the local UI on macOS and calls only its channels', async () => {
    const { api, invoke } = run('code-mode:local-ui');
    await api.appleAutomation.status();
    await api.appleAutomation.check('notes');
    expect(invoke.mock.calls).toEqual([
      [APPLE_AUTOMATION_CHANNELS.status],
      [APPLE_AUTOMATION_CHANNELS.check, { app: 'notes' }],
    ]);
  });

  it('is absent off macOS and on remote Hub pages', () => {
    expect(run('code-mode:local-ui', 'win32').api.appleAutomation).toBeUndefined();
    expect(run('local-session:allowed').api.appleAutomation).toBeUndefined();
  });
});

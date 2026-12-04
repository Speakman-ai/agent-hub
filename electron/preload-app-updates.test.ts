import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.join(here, 'preload.cjs'), 'utf8');

function run(openGate: string | null) {
  let api: Record<string, any> = {};
  const invoke = vi.fn(async () => ({}));
  const on = vi.fn();
  const electron = {
    contextBridge: {
      exposeInMainWorld: (_k: string, v: Record<string, unknown>) => {
        api = v;
      },
    },
    ipcRenderer: {
      invoke,
      on,
      send: vi.fn(),
      removeListener: vi.fn(),
      sendSync: (channel: string) => (channel === openGate ? true : null),
    },
  };
  new Function('require', 'process', src)(() => electron, { platform: 'darwin' });
  return { api, invoke, on };
}

describe('preload app updates API', () => {
  it('lets every desktop page read the state and run a check', async () => {
    const { api, invoke, on } = run(null);
    await api.appUpdates.get();
    await api.appUpdates.check();
    const off = api.appUpdates.onChange(() => {});
    expect(invoke.mock.calls.map((c) => (c as unknown[])[0])).toEqual([
      'app-updates:get',
      'app-updates:check',
    ]);
    expect(on).toHaveBeenCalledWith('app-updates:changed', expect.any(Function));
    expect(typeof off).toBe('function');
  });

  it('offers the setting and restart only to the app own pages', async () => {
    expect(run(null).api.appUpdateControls).toBeUndefined();
    expect(run('local-session:allowed').api.appUpdateControls).toBeUndefined();
    expect(run('code-mode:panel-allowed').api.appUpdateControls).toBeUndefined();
    const { api, invoke } = run('code-mode:local-ui');
    await api.appUpdateControls.setAutomatic(false);
    await api.appUpdateControls.restart();
    await api.appUpdateControls.cancelWait();
    expect(invoke.mock.calls.map((c) => (c as unknown[])[0])).toEqual([
      'app-updates:set-automatic',
      'app-updates:restart',
      'app-updates:cancel-wait',
    ]);
  });
});

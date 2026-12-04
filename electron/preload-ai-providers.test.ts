import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { AI_PROVIDER_CHANNELS } from './ai-provider-ipc.js';
import { DESKTOP_SETUP_CHANNELS } from './desktop-setup-channels.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.join(here, 'preload.cjs'), 'utf8');

function run(openGate: string | null) {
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
  new Function('require', 'process', src)(() => electron, { platform: 'darwin' });
  return { api, invoke };
}

describe('preload AI providers API', () => {
  it('is exposed to the local UI and calls only the AI provider channels', async () => {
    const { api, invoke } = run('code-mode:local-ui');
    const ai = api.aiProviders;
    await ai.list();
    await ai.save({ provider: 'openai', key: 'k' });
    await ai.remove('openai');
    await ai.test({ provider: 'openai' });
    await ai.models('openai');
    await ai.setModels({ provider: 'openai', completion: 'm' });
    await ai.setDefaults({ completion: 'openai' });
    await ai.usage();
    await ai.resetUsage('openai');
    const channels = invoke.mock.calls.map((c) => (c as unknown[])[0]);
    expect(new Set(channels)).toEqual(new Set(Object.values(AI_PROVIDER_CHANNELS)));
  });

  it('is absent on remote Hub pages and Code mode panels', () => {
    expect(run('local-session:allowed').api.aiProviders).toBeUndefined();
    expect(run('code-mode:panel-allowed').api.aiProviders).toBeUndefined();
    expect(run(null).api.aiProviders).toBeUndefined();
  });
});

describe('preload first-run setup API', () => {
  it('is exposed to the local UI only, on the setup channels', async () => {
    const { api, invoke } = run('code-mode:local-ui');
    await api.desktopSetup.claimImportOffer();
    await api.desktopSetup.openImport();
    const channels = invoke.mock.calls.map((c) => (c as unknown[])[0]);
    expect(channels).toEqual(Object.values(DESKTOP_SETUP_CHANNELS));
    expect(run('local-session:allowed').api.desktopSetup).toBeUndefined();
    expect(run('code-mode:panel-allowed').api.desktopSetup).toBeUndefined();
  });
});

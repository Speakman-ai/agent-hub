import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  CODE_SERVER_ASSETS,
  codeModeSupport,
  codeServerArch,
  codeServerTarget,
} from './code-server-release.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const preload = readFileSync(path.join(here, 'preload.cjs'), 'utf8');

describe('Code mode per platform', () => {
  it('runs on every platform and arch the release workflow ships', () => {
    // macOS arm64 + x64 DMGs, Windows x64 NSIS, Linux x64 AppImage and deb.
    for (const [platform, arch] of [
      ['darwin', 'arm64'],
      ['darwin', 'x64'],
      ['win32', 'x64'],
      ['linux', 'x64'],
    ]) {
      expect(codeModeSupport(platform, arch), `${platform} ${arch}`).toEqual({ supported: true });
    }
  });

  it('pins the Windows editor as a Windows build, which carries its own node.exe', () => {
    expect(CODE_SERVER_ASSETS['win32-x64'].name).toMatch(/-windows-amd64\.tar\.gz$/);
    expect(CODE_SERVER_ASSETS['linux-x64'].name).toMatch(/-linux-amd64\.tar\.gz$/);
  });

  it('hides Code mode with a reason where no editor build exists', () => {
    const result = codeModeSupport('linux', 'arm');
    expect(result.supported).toBe(false);
    expect(result).toMatchObject({ reason: expect.stringMatching(/not available on linux arm/) });
    expect(codeModeSupport('win32', 'arm64').supported).toBe(false);
  });

  it('runs the x64 editor on Windows on Arm, where the x64 app runs under emulation', () => {
    const arch = codeServerArch('win32', 'x64', true);
    expect(arch).toBe('x64');
    expect(codeServerTarget('win32', arch)).toBe('win32-x64');
  });

  it('prefers the native arm64 editor on Apple Silicon under Rosetta', () => {
    expect(codeServerArch('darwin', 'x64', true)).toBe('arm64');
    expect(codeServerArch('darwin', 'x64', false)).toBe('x64');
    expect(codeServerArch('linux', 'x64', undefined)).toBe('x64');
  });
});

function loadPreload(answers: Record<string, unknown>) {
  let api: Record<string, any> = {};
  const electron = {
    contextBridge: {
      exposeInMainWorld: (_k: string, v: Record<string, unknown>) => {
        api = v;
      },
    },
    ipcRenderer: {
      invoke: vi.fn(async () => ({})),
      on: vi.fn(),
      send: vi.fn(),
      removeListener: vi.fn(),
      sendSync: (channel: string) => (channel in answers ? answers[channel] : null),
    },
  };
  new Function('require', 'process', preload)(() => electron, { platform: 'linux' });
  return api;
}

describe('preload hides Code mode where the editor cannot run', () => {
  it('identifies this machine on the trusted local UI only', () => {
    const answers = { 'local-session:machine-id': 'this-mac' };
    const local = loadPreload({ ...answers, 'code-mode:local-ui': true });
    expect(local.desktopRunnerMachineId).toBe('this-mac');
    expect(local.prepareLocalSession).toBeUndefined();
    expect(loadPreload(answers).desktopRunnerMachineId).toBeUndefined();
  });

  it('never exposes the remote Hub page bridge, which only the retired remote mode used', () => {
    const page = loadPreload({ 'local-session:allowed': true, 'local-session:machine-id': 'm' });
    expect(page.prepareLocalSession).toBeUndefined();
    expect(page.localSessionStatus).toBeUndefined();
    expect(page.openCodeMode).toBeUndefined();
    expect(page.getConnectionConfig).toBeUndefined();
    expect(page.navigateToOrg).toBeUndefined();
    expect(page.openLocalFolder).toBeUndefined();
  });

  it('offers openCodeMode to the local UI when supported', () => {
    expect(typeof loadPreload({ 'code-mode:local-ui': true }).openCodeMode).toBe('function');
  });

  it('leaves openCodeMode out when main says the editor cannot run', () => {
    const local = loadPreload({ 'code-mode:local-ui': true, 'code-mode:supported': false });
    expect(local.openCodeMode).toBeUndefined();
    // Everything else on the local UI stays.
    expect(local.codeModeLocalUi).toBe(true);
  });

  it('hands the local UI the start project from the remote-mode migration', () => {
    const local = loadPreload({
      'code-mode:local-ui': true,
      'remote-mode-migration:peek-startup-project': 'web',
    });
    expect(local.peekStartupProjectId()).toBe('web');
    expect(local.peekStartupProjectId()).toBe('web');
    expect(typeof local.acknowledgeStartupProjectId).toBe('function');
    expect(typeof local.onStartupProjectReady).toBe('function');
  });
});

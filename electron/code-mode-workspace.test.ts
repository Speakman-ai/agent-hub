import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'fs';
import os from 'os';
import path from 'path';
import { codeModeWorkspaceUrl, createCodeModeWorkspaces } from './code-mode-workspace.js';

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'ah-cm-ws-'));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe('Code mode workspace files', () => {
  it('writes the folder and the bridge settings, one private file per window', async () => {
    const workspaces = createCodeModeWorkspaces(path.join(tmp, 'windows'));
    const settings = { 'agentHub.bridge.token': 'tok-1', 'agentHub.bridge.sessionId': 's-1' };
    const a = await workspaces.write({ key: 'hub\ns-1', folder: '/home/me/app', settings });
    const b = await workspaces.write({
      key: 'hub\ns-2',
      folder: '/home/me/app',
      settings: { ...settings, 'agentHub.bridge.token': 'tok-2' },
    });
    expect(a).not.toBe(b);
    expect(JSON.parse(readFileSync(a, 'utf8'))).toEqual({
      folders: [{ path: '/home/me/app' }],
      settings,
    });
    if (process.platform !== 'win32') expect(statSync(a).mode & 0o777).toBe(0o600);
    await workspaces.remove(a);
    expect(existsSync(a)).toBe(false);
    expect(existsSync(b)).toBe(true);
    await workspaces.remove(a);
  });

  it('gives a reopened window of the same session its own file', async () => {
    const workspaces = createCodeModeWorkspaces(path.join(tmp, 'windows'));
    const input = { key: 'hub\ns-1', folder: '/home/me/app', settings: { k: 'v' } };
    const [first, second] = await Promise.all([workspaces.write(input), workspaces.write(input)]);
    expect(first).not.toBe(second);
    await workspaces.remove(first);
    expect(existsSync(second)).toBe(true);
    await workspaces.clear();
    expect(existsSync(second)).toBe(false);
  });

  it('builds the editor URL for a workspace file', () => {
    expect(codeModeWorkspaceUrl('http://127.0.0.1:4000', '/d/w 1.code-workspace')).toBe(
      'http://127.0.0.1:4000/?workspace=%2Fd%2Fw%201.code-workspace',
    );
  });
});

import { describe, expect, it } from 'vitest';
import {
  devServerCommandDialogOptions,
  parseDevServerCommandConfirm,
} from './dev-server-command-dialog.js';
import { RemoteHubError } from './remote-hub-service.js';
import { DEV_SERVER_SHELL_COMMAND_MAX_CHARS } from '../shared/utils/desktopRunnerProtocol.js';

describe('dev server command dialog', () => {
  it("shows the Hub, project and full command, with Don't run as the default", () => {
    const opts = devServerCommandDialogOptions(
      parseDevServerCommandConfirm({
        hubUrl: 'https://hub.example.com/',
        projectId: 'web',
        command: "export PORT='3000'; npm run dev",
        droppedEnv: ['NODE_OPTIONS'],
      }),
    );
    expect(opts.message).toBe('Run this dev server command from hub.example.com?');
    expect(opts.detail).toContain("export PORT='3000'; npm run dev");
    expect(opts.detail).toContain('web');
    expect(opts.detail).toContain('NODE_OPTIONS');
    expect(opts.buttons[opts.defaultId]).toBe("Don't run");
    expect(opts.cancelId).toBe(opts.defaultId);
  });

  it('names the folder the command runs in', () => {
    const base = { hubUrl: 'https://h', projectId: 'p', command: 'npm run dev', droppedEnv: [] };
    expect(devServerCommandDialogOptions(parseDevServerCommandConfirm(base)).detail).toContain(
      'in your linked folder',
    );
    expect(
      devServerCommandDialogOptions(parseDevServerCommandConfirm({ ...base, cwd: 'packages/api' }))
        .detail,
    ).toContain('packages/api in your linked folder');
  });

  it('accepts any command a valid spec can produce, and nothing longer', () => {
    const base = { hubUrl: 'https://h', projectId: 'p', droppedEnv: [] };
    const longest = 'x'.repeat(DEV_SERVER_SHELL_COMMAND_MAX_CHARS);
    expect(parseDevServerCommandConfirm({ ...base, command: longest }).command).toBe(longest);
    // Five full env values already passed the old fixed limit.
    const fiveValues = `${"export A='".concat('v'.repeat(4096), "'; ").repeat(5)}npm run dev`;
    expect(parseDevServerCommandConfirm({ ...base, command: fiveValues }).command).toBe(fiveValues);
    expect(() => parseDevServerCommandConfirm({ ...base, command: `${longest}x` })).toThrow(
      RemoteHubError,
    );
  });

  it('refuses a request without a command', () => {
    expect(() => parseDevServerCommandConfirm({ hubUrl: 'https://h', projectId: 'p' })).toThrow(
      RemoteHubError,
    );
  });
});

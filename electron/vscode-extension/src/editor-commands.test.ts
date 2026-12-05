import { describe, expect, it, vi } from 'vitest';
import { runEditorCommand, type EditorCommandsDeps } from './editor-commands.js';

function deps(tabs: boolean, over: Partial<EditorCommandsDeps> = {}) {
  return {
    executeCommand: vi.fn(async () => undefined),
    hasOpenTabs: () => tabs,
    send: vi.fn(async () => ({ ok: true as const })),
    ...over,
  };
}

describe('editor commands routed from the desktop app', () => {
  it('Close Editor closes the active tab while tabs are open', async () => {
    const d = deps(true);
    expect(await runEditorCommand('agentHub.closeEditorOrWindow', d)).toBe(true);
    expect(d.executeCommand).toHaveBeenCalledWith('workbench.action.closeActiveEditor');
    expect(d.send).not.toHaveBeenCalled();
  });

  it('Close Editor with no tab open asks the app to close the window', async () => {
    const d = deps(false);
    expect(await runEditorCommand('agentHub.closeEditorOrWindow', d)).toBe(true);
    expect(d.send).toHaveBeenCalledWith({ type: 'closeWindow' });
    expect(d.executeCommand).not.toHaveBeenCalled();
  });

  it('runs an allowlisted command as is', async () => {
    const d = deps(true);
    expect(await runEditorCommand('workbench.action.showCommands', d)).toBe(true);
    expect(d.executeCommand).toHaveBeenCalledWith('workbench.action.showCommands');
  });

  it('refuses a command not on the allowlist', async () => {
    const d = deps(true);
    expect(await runEditorCommand('workbench.action.terminal.sendSequence', d)).toBe(false);
    expect(d.executeCommand).not.toHaveBeenCalled();
  });

  it('reports a command that failed', async () => {
    const d = deps(true, { executeCommand: vi.fn(async () => Promise.reject(new Error('x'))) });
    expect(await runEditorCommand('workbench.action.quickOpen', d)).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import { editorSidebarFor, editorSidebarWorkspaceSettings } from './code-mode-editor-sidebar.js';

describe('editor sidebar per Code mode window', () => {
  it("gives a local session the editor's own sidebar and a Hub session the Agent Hub panel", () => {
    expect(editorSidebarFor('local')).toBe('editor');
    expect(editorSidebarFor('remote')).toBe('hub');
  });

  it('writes the activity bar back into a local window through its workspace settings only', () => {
    expect(editorSidebarWorkspaceSettings('local')).toEqual({
      'workbench.activityBar.location': 'default',
      'agentHub.editorSidebar': 'editor',
    });
    expect(editorSidebarWorkspaceSettings('remote')).toEqual({});
  });
});

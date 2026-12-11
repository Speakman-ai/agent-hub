/**
 * Which sidebar a Code mode window shows, decided per window by the session's
 * Hub and written into its workspace file (code-mode-workspace.ts), which
 * beats the machine defaults of code-server-defaults.ts.
 *
 * A session of the desktop app's local server shows the editor's own activity
 * bar and side bar: the Explorer, Search, Source Control and Extensions as the
 * editor draws them, with the Agent Hub page keeping its sessions list. A Hub
 * session keeps the Agent Hub Files and Changes panel and the hidden activity
 * bar, since that panel is where its changes are reviewed.
 */
import type { CodeModeHub } from './code-mode-bridge.js';
import { EDITOR_SIDEBAR_SETTING, type EditorSidebar } from './code-mode-editor-protocol.js';

export function editorSidebarFor(hub: CodeModeHub): EditorSidebar {
  return hub === 'local' ? 'editor' : 'hub';
}

/** Workspace settings for the window; empty when the Agent Hub panel stays. */
export function editorSidebarWorkspaceSettings(hub: CodeModeHub): Record<string, string> {
  if (editorSidebarFor(hub) !== 'editor') return {};
  return {
    // Beats the hidden machine default (code-server-defaults.ts) for this window only.
    'workbench.activityBar.location': 'default',
    [EDITOR_SIDEBAR_SETTING]: 'editor',
  };
}

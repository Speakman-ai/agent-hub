/**
 * Shows the editor's own side bar once in a window whose workspace asks for it
 * (`agentHub.editorSidebar: editor`, a local session). The ah3 build starts
 * every workspace with the side bar hidden, so the first open reveals the
 * Explorer; after that the editor remembers what the person did with it.
 */
import { EDITOR_SIDEBAR_SETTING } from '../../code-mode-editor-protocol.js';

export const EDITOR_SIDEBAR_REVEALED_KEY = 'agentHub.editorSidebarRevealed';
export const REVEAL_EXPLORER_COMMAND = 'workbench.view.explorer';

export interface RevealEditorSidebarDeps {
  /** Reads a workspace setting. */
  setting: (key: string) => unknown;
  /** The window's workspace state. */
  seen: { get(key: string): unknown; update(key: string, value: unknown): Thenable<void> };
  executeCommand: (command: string) => Thenable<unknown>;
}

/** True when the Explorer was revealed by this call. */
export async function revealEditorSidebar(deps: RevealEditorSidebarDeps): Promise<boolean> {
  if (deps.setting(EDITOR_SIDEBAR_SETTING) !== 'editor') return false;
  if (deps.seen.get(EDITOR_SIDEBAR_REVEALED_KEY) === true) return false;
  await deps.executeCommand(REVEAL_EXPLORER_COMMAND);
  await deps.seen.update(EDITOR_SIDEBAR_REVEALED_KEY, true);
  return true;
}

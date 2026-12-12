/**
 * Shows the editor's own side bar once in a window whose workspace asks for it
 * (`agentHub.editorSidebar: editor`, a local session). The ah3 build starts
 * every workspace with the side bar hidden, so the first open shows the Agent
 * Hub container on its Session view (what the session has committed, which
 * Source Control does not show). The mark is kept in the workspace state, so
 * after that the editor restores whichever view the person last picked.
 */
import { EDITOR_SIDEBAR_SETTING } from '../../code-mode-editor-protocol.js';

export const EDITOR_SIDEBAR_REVEALED_KEY = 'agentHub.editorSidebarRevealed';

export interface RevealEditorSidebarDeps {
  /** Reads a workspace setting. */
  setting: (key: string) => unknown;
  /** The window's workspace state. */
  seen: { get(key: string): unknown; update(key: string, value: unknown): Thenable<void> };
  /** Shows the Session view without taking keyboard focus from the chat composer. */
  revealSessionView: () => Promise<void>;
}

/** True when the Session view was shown by this call. */
export async function revealEditorSidebar(deps: RevealEditorSidebarDeps): Promise<boolean> {
  if (deps.setting(EDITOR_SIDEBAR_SETTING) !== 'editor') return false;
  if (deps.seen.get(EDITOR_SIDEBAR_REVEALED_KEY) === true) return false;
  // Marked first: a second activation while the reveal waits must not show it again.
  await deps.seen.update(EDITOR_SIDEBAR_REVEALED_KEY, true);
  await deps.revealSessionView();
  return true;
}

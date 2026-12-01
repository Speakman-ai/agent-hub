/**
 * Right-hand session slot exclusivity.
 *
 * Changes, Artifacts, the full-size Terminal, and Preview share one slot
 * and must never render as siblings. A *ready* preview is the exception
 * that keeps the iframe: a Terminal request then selects the footer tab
 * instead of mounting SessionTerminalPane next to SessionPreviewPane.
 */

export type SessionPreviewFooterTab = 'boot' | 'terminal';

export interface SessionRightPaneRequests {
  previewEligible: boolean;
  /** Latest `agenthub_preview` event kind, or null when none. */
  previewKind: string | null | undefined;
  terminalRequested: boolean;
  /**
   * Terminal shown because nothing has been chosen for this session yet (see
   * {@link resolveTerminalDefaultOpen}). Unlike an explicit request it yields
   * the slot to Changes, Artifacts and the Agent browser.
   */
  terminalDefaultOpen?: boolean;
  diffRequested: boolean;
  artifactsRequested: boolean;
  /** Live Agent browser (public-web screencast) pane requested. */
  browserRequested?: boolean;
}

export interface SessionRightPaneFlags {
  previewReady: boolean;
  showSessionPreviewPane: boolean;
  showSessionTerminalPane: boolean;
  showSessionDiffPane: boolean;
  showSessionArtifactsPane: boolean;
  showSessionBrowserPane: boolean;
  /** Terminal is on, as the full-size pane or as the preview footer tab. */
  terminalOpen: boolean;
  footerTab: SessionPreviewFooterTab;
}

export function resolveSessionRightPaneFlags({
  previewEligible,
  previewKind,
  terminalRequested: terminalExplicit,
  terminalDefaultOpen = false,
  diffRequested,
  artifactsRequested,
  browserRequested = false,
}: SessionRightPaneRequests): SessionRightPaneFlags {
  const terminalRequested =
    terminalExplicit ||
    (terminalDefaultOpen && !diffRequested && !artifactsRequested && !browserRequested);
  // Footer tabs only exist once the iframe is up. While starting/failed/
  // unavailable (or closed), a requested terminal still takes the full slot.
  const previewReady = previewEligible && previewKind === 'preview';
  const showSessionTerminalPane = terminalRequested && !previewReady;
  const showSessionDiffPane = !showSessionTerminalPane && diffRequested;
  // Changes wins if somehow both Changes and Artifacts are flagged.
  const showSessionArtifactsPane =
    !showSessionDiffPane && !showSessionTerminalPane && artifactsRequested;
  // The Agent browser pane is a distinct surface from the preview (public web
  // vs. the origin-pinned dev app) and takes the slot ahead of it, so a human
  // who opens it while a preview is up sees the agent's browser; closing it
  // returns the preview. Explicit Changes / Artifacts / Terminal still win.
  const showSessionBrowserPane =
    !showSessionDiffPane &&
    !showSessionArtifactsPane &&
    !showSessionTerminalPane &&
    browserRequested;
  // Restore `!showSessionTerminalPane`: when preview is ready that flag is
  // already false, so the iframe+footer path is unchanged. When preview is
  // starting/failed/unavailable and Terminal is requested, preview yields.
  const showSessionPreviewPane =
    !showSessionDiffPane &&
    !showSessionArtifactsPane &&
    !showSessionTerminalPane &&
    !showSessionBrowserPane &&
    previewEligible;

  return {
    previewReady,
    showSessionPreviewPane,
    showSessionTerminalPane,
    showSessionDiffPane,
    showSessionArtifactsPane,
    showSessionBrowserPane,
    terminalOpen: terminalRequested,
    footerTab: terminalRequested ? 'terminal' : 'boot',
  };
}

/**
 * Whether the terminal opens on its own when a session loads. A choice the
 * user made for this session (toolbar toggle, closing the pane, picking a
 * preview footer tab) always wins. Without one, a session that edits the
 * project folder in place opens it, since that folder is what the user works
 * in; every other session starts closed.
 */
export function resolveTerminalDefaultOpen({
  worksInPlace,
  savedChoice,
}: {
  worksInPlace: boolean;
  savedChoice: boolean | null;
}): boolean {
  return savedChoice ?? worksInPlace;
}

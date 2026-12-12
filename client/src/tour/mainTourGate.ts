const SETUP_VIEWS = new Set([
  'desktop-setup',
  'new-project-wizard',
  'new-project-adaptive',
  'import-project-wizard',
]);

/**
 * Whether the main app shell is on screen with nothing in front of it, so the
 * main tour may start. It waits for loading, for first-run setup (the desktop
 * Set Up Agent Hub screen, the owner sign-up and the project wizards) and for
 * the Add project dialog to close, and stays out of Code mode and the simple
 * chat view.
 */
export function mainTourReady(s: {
  initializing: boolean;
  projectDataReady: boolean;
  showSetup: boolean;
  currentView: string;
  shellMode: string;
  codeOnScreen: boolean;
  addProjectOpen: boolean;
}): boolean {
  return (
    !s.initializing &&
    s.projectDataReady &&
    !s.showSetup &&
    !SETUP_VIEWS.has(s.currentView) &&
    s.shellMode === 'hub' &&
    !s.codeOnScreen &&
    !s.addProjectOpen
  );
}

/**
 * Where the main tour may run once a project is selected: that project's chat
 * view, the one screen that shows the session picker, the composer and (with
 * a session open) the automation select its project steps point at. Board,
 * Settings and the Hub pages wait. A session from another project or the
 * Server Agent's session does not count.
 */
export function onProjectChatView(s: {
  currentView: string;
  projectId: string | null;
  activeSessionId: string | null;
  sessionProjectId: string | null;
  hubSessionActive: boolean;
}): boolean {
  return (
    s.currentView === 'chat' &&
    !!s.projectId &&
    !s.hubSessionActive &&
    (!s.activeSessionId || s.sessionProjectId === s.projectId)
  );
}

/**
 * The main tour's start gate: the shell is ready, and with a project selected
 * the user is on its chat view. With no project, part A runs anywhere.
 */
export function mainTourCanStart(
  shell: Parameters<typeof mainTourReady>[0],
  chat: Parameters<typeof onProjectChatView>[0],
): boolean {
  return mainTourReady(shell) && (!chat.projectId || onProjectChatView(chat));
}

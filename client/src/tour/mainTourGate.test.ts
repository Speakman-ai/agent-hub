import { describe, expect, it } from 'vitest';
import { mainTourCanStart, mainTourReady } from './mainTourGate';

const ready = {
  initializing: false,
  projectDataReady: true,
  showSetup: false,
  currentView: 'chat',
  shellMode: 'hub',
  codeOnScreen: false,
  addProjectOpen: false,
};

describe('mainTourReady', () => {
  it('is ready on the loaded main shell', () => {
    expect(mainTourReady(ready)).toBe(true);
  });

  it('waits for the desktop Set Up Agent Hub screen to close', () => {
    expect(mainTourReady({ ...ready, currentView: 'desktop-setup' })).toBe(false);
  });

  it.each([
    ['still loading', { initializing: true }],
    ['projects not loaded', { projectDataReady: false }],
    ['owner sign-up open', { showSetup: true }],
    ['project wizard open', { currentView: 'new-project-adaptive' }],
    ['add project dialog open', { addProjectOpen: true }],
    ['in Code mode', { codeOnScreen: true }],
    ['in the simple chat view', { shellMode: 'simple' }],
  ])('waits while %s', (_label, patch) => {
    expect(mainTourReady({ ...ready, ...patch })).toBe(false);
  });
});

describe('mainTourCanStart', () => {
  const chat = {
    currentView: 'chat',
    projectId: 'p1',
    activeSessionId: 's1',
    sessionProjectId: 'p1',
    hubSessionActive: false,
  };

  it('starts on a project chat view, with or without a session open', () => {
    expect(mainTourCanStart(ready, chat)).toBe(true);
    expect(
      mainTourCanStart(ready, { ...chat, activeSessionId: null, sessionProjectId: null }),
    ).toBe(true);
  });

  it('starts anywhere when there is no project', () => {
    expect(
      mainTourCanStart(
        { ...ready, currentView: 'hub' },
        { ...chat, currentView: 'hub', projectId: null },
      ),
    ).toBe(true);
  });

  it.each([
    ['the board is open', { currentView: 'kanban:p1' }],
    ['settings are open', { currentView: 'settings' }],
    ['the open session belongs to another project', { sessionProjectId: 'p2' }],
    ['the Server Agent session is open', { hubSessionActive: true }],
  ])('waits while a project is selected and %s', (_label, patch) => {
    expect(mainTourCanStart(ready, { ...chat, ...patch })).toBe(false);
  });

  it('waits for the shell first', () => {
    expect(mainTourCanStart({ ...ready, currentView: 'desktop-setup' }, chat)).toBe(false);
  });
});

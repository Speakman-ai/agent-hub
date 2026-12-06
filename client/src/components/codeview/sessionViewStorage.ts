import type { SessionView } from './sessionViews';

/** Local to this browser profile/machine, never sent to the Hub. */
export function sessionViewKey(hubUrl: string, projectId: string, sessionId: string): string {
  let hub = hubUrl;
  try {
    hub = new URL(hubUrl).origin;
  } catch {
    // Keep invalid/test origins isolated too.
  }
  return `agentHub.sessionView:${JSON.stringify([hub, projectId, sessionId])}`;
}

export function readSessionView(key: string): SessionView {
  try {
    const value = localStorage.getItem(key);
    if (value === 'code' || value === 'board' || value === 'wiki') return value;
  } catch {
    // Storage can be unavailable; the controller still remembers this run.
  }
  return 'chat';
}

export function writeSessionView(key: string, view: SessionView): void {
  try {
    localStorage.setItem(key, view);
  } catch {
    // The in-memory choice remains usable if storage is full.
  }
}

export type SessionPageOwner = { key: string; view: 'board' | 'wiki' };

/** Restores the session title bar when restarting on its Board/Wiki route. */
export function readSessionPageOwner(hubUrl: string): SessionPageOwner | null {
  try {
    const value = JSON.parse(localStorage.getItem(sessionViewKey(hubUrl, '', 'owner')) ?? 'null');
    return value &&
      typeof value.key === 'string' &&
      (value.view === 'board' || value.view === 'wiki')
      ? value
      : null;
  } catch {
    return null;
  }
}

export function writeSessionPageOwner(hubUrl: string, owner: SessionPageOwner | null): void {
  try {
    localStorage.setItem(sessionViewKey(hubUrl, '', 'owner'), JSON.stringify(owner));
  } catch {
    // Navigation still works without persistent storage.
  }
}

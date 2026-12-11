import { afterEach, describe, expect, it } from 'vitest';
import {
  codePickView,
  isBoardRoute,
  isCodePickRoute,
  projectViewForRoute,
  repositoryLandingRoute,
  sessionCodeViewChoice,
} from './sessionViews';

const original = window.electronAPI;
afterEach(() => {
  window.electronAPI = original;
});

describe('projectViewForRoute', () => {
  const route = (currentView: string, hasSession = true, sessionView: any = 'chat') =>
    projectViewForRoute({ currentView, projectId: 'p', hasSession, sessionView });

  it('marks Chat or Code on the session page by the session view', () => {
    expect(route('chat')).toBe('chat');
    expect(route('chat', true, 'code')).toBe('code');
    expect(route('chat', false, 'code')).toBe('chat');
  });

  it('marks Code on the pick-a-session page of the project', () => {
    expect(route(codePickView('p'), false)).toBe('code');
    expect(route(codePickView('other'), false)).toBeNull();
  });

  it('marks Board on the kanban of the project', () => {
    expect(route('kanban:p')).toBe('board');
    expect(route('kanban:other')).toBeNull();
  });

  it('marks Repository on its Code, Pull requests and Deployments tabs', () => {
    const scoped = (currentView: string, ids: Record<string, string>) =>
      projectViewForRoute({
        currentView,
        projectId: 'p',
        hasSession: false,
        sessionView: 'chat',
        scopedProjectIds: ids,
      });
    expect(route('repo:p')).toBe('repo');
    expect(route('repo:other')).toBeNull();
    expect(scoped('pulls', { pulls: 'p' })).toBe('repo');
    expect(scoped('deployments', { deployments: 'p' })).toBe('repo');
    expect(scoped('deployments', { deployments: 'other' })).toBeNull();
  });

  it('marks nothing on the Epics pages, which left the bar for the sidebar', () => {
    expect(route('epics:p')).toBeNull();
    expect(route('epic:p:e1')).toBeNull();
  });

  it('marks none of the three on a More page', () => {
    for (const view of ['wiki', 'qa:p', 'settings', 'pulls', 'hub']) expect(route(view)).toBeNull();
  });
});

describe('repositoryLandingRoute', () => {
  it("opens the project's first Repository tab", () => {
    expect(repositoryLandingRoute({ gitHost: 'agenthub' }, 'p')).toEqual({
      view: 'repo:p',
      scoped: false,
    });
    expect(repositoryLandingRoute({ githubRepo: 'o/r' }, 'p')).toEqual({
      view: 'pulls',
      scoped: true,
    });
    expect(repositoryLandingRoute({}, 'p')).toEqual({ view: 'deployments', scoped: true });
    expect(repositoryLandingRoute({ mode: 'workflow' }, 'p')).toBeNull();
  });
});

describe('route helpers', () => {
  it('builds and recognises the pick route', () => {
    expect(codePickView('p')).toBe('code:p');
    expect(isCodePickRoute('code:p')).toBe(true);
    expect(isCodePickRoute('chat')).toBe(false);
  });

  it('needs a project for Board', () => {
    expect(isBoardRoute('kanban:p', null)).toBe(false);
  });
});

describe('sessionCodeViewChoice', () => {
  it('uses the editor when this window hosts the session', () => {
    expect(sessionCodeViewChoice({ id: 's' }, true)).toEqual({
      codeOffered: true,
      codeDisabledReason: null,
      codeKind: 'editor',
    });
  });

  it('shows the changes of any other session in the browser', () => {
    window.electronAPI = undefined;
    expect(sessionCodeViewChoice({ id: 's', runner_kind: null }, false).codeKind).toBe('changes');
  });

  it('shows the diff viewer for a session that runs on another machine', () => {
    window.electronAPI = {
      openCodeMode: async () => ({ ok: true }),
      codeModeLocalUi: false,
    } as unknown as typeof window.electronAPI;
    expect(
      sessionCodeViewChoice(
        { id: 's', runner_kind: 'desktop', runner_machine_id: 'other-mac' },
        false,
      ),
    ).toEqual({ codeOffered: true, codeDisabledReason: null, codeKind: 'changes' });
  });

  it('offers nothing without a session', () => {
    expect(sessionCodeViewChoice(null, false).codeOffered).toBe(false);
  });
});

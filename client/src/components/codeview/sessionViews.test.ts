import { afterEach, describe, expect, it } from 'vitest';
import {
  codePickView,
  isBoardRoute,
  isCodePickRoute,
  projectViewForRoute,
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

  it("marks Epics on the project's epic list and on each epic", () => {
    expect(route('epics:p')).toBe('epics');
    expect(route('epic:p:e1')).toBe('epics');
    expect(route('epics:other')).toBeNull();
    expect(route('epic:other:e1')).toBeNull();
  });

  it('marks none of the three on a More page', () => {
    for (const view of ['wiki', 'qa:p', 'settings', 'pulls', 'hub']) expect(route(view)).toBeNull();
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

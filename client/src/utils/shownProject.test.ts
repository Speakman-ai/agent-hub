import { describe, expect, it } from 'vitest';
import { resolveShownProjectId, type ShownProjectInput } from './shownProject';

const projects = [
  { id: 'a', agents: [{ id: 'dev-a' }] },
  { id: 'b', agents: [{ id: 'dev-b' }] },
];
const base: ShownProjectInput = {
  currentView: 'chat',
  projects,
  settingsProjectId: null,
  routedProjectId: null,
  workflowProjectId: null,
  routeProjectId: null,
  activeAgentId: 'dev-a',
  lastShownProjectId: null,
};

describe('resolveShownProjectId', () => {
  it("keeps the board the person picked when a Hub page opens, not the active agent's project", () => {
    // A session in project A is active; the person switches the board to B.
    const onBoardB = resolveShownProjectId({
      ...base,
      currentView: 'kanban:b',
      routedProjectId: 'b',
    });
    expect(onBoardB).toBe('b');
    // Then opens Hub chat or the Server Agent, with the agent of A still active.
    for (const view of ['hub', 'gmail', 'calendar', 'todos', 'dashboard']) {
      expect(
        resolveShownProjectId({ ...base, currentView: view, lastShownProjectId: onBoardB }),
        view,
      ).toBe('b');
    }
  });

  it('keeps the last shown project when the active agent belongs to no project', () => {
    expect(
      resolveShownProjectId({ ...base, activeAgentId: 'server-agent', lastShownProjectId: 'b' }),
    ).toBe('b');
  });

  it("follows the active agent's project outside Hub pages", () => {
    expect(resolveShownProjectId({ ...base, lastShownProjectId: 'b' })).toBe('a');
  });

  it('falls back to the first project when nothing names one', () => {
    expect(resolveShownProjectId({ ...base, currentView: 'hub', activeAgentId: null })).toBe('a');
    expect(resolveShownProjectId({ ...base, currentView: 'hub', lastShownProjectId: 'gone' })).toBe(
      'a',
    );
  });

  it('prefers the settings project on settings views and routed projects everywhere', () => {
    expect(
      resolveShownProjectId({ ...base, currentView: 'settings:general', settingsProjectId: 'b' }),
    ).toBe('b');
    expect(resolveShownProjectId({ ...base, routeProjectId: 'b' })).toBe('b');
  });
});

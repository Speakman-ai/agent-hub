import { describe, expect, it, vi } from 'vitest';
import { activateProjectChat, mergeProjectSessions, openProjectSession } from './projectViewNav';

function app(overrides: any = {}) {
  return {
    agents: [
      { id: 'a1', projectId: 'pA' },
      { id: 'b0', projectId: 'pB', active: false },
      { id: 'b1', projectId: 'pB' },
      { id: 'b2', projectId: 'pB' },
    ],
    activeAgentId: 'a1',
    activeAgent: { id: 'a1', projectId: 'pA' },
    setActiveAgentId: vi.fn(),
    setActiveSessionId: vi.fn(),
    handleOpenHandoffSession: vi.fn(),
    ...overrides,
  };
}

describe('activateProjectChat', () => {
  it("switches to the displayed project's first active agent", () => {
    const a = app();
    activateProjectChat(a, 'pB');
    expect(a.setActiveAgentId).toHaveBeenCalledWith('b1');
  });

  it('keeps the active agent when it belongs to the project', () => {
    const a = app();
    expect(activateProjectChat(a, 'pA')).toBe(true);
    expect(a.setActiveAgentId).not.toHaveBeenCalled();
  });

  it('reports a project with no active agent and changes nothing', () => {
    const a = app({ agents: [{ id: 'c0', projectId: 'pC', active: false }] });
    expect(activateProjectChat(a, 'pC')).toBe(false);
    expect(a.setActiveAgentId).not.toHaveBeenCalled();
  });
});

describe('openProjectSession', () => {
  it('selects the owning agent with a session of another agent', () => {
    const a = app();
    openProjectSession(a, { id: 's9', agent_id: 'b2' });
    expect(a.handleOpenHandoffSession).toHaveBeenCalledWith('b2', 's9');
    expect(a.setActiveSessionId).not.toHaveBeenCalled();
  });

  it("selects the active agent's session in place", () => {
    const a = app();
    openProjectSession(a, { id: 's1', agent_id: 'a1' });
    expect(a.setActiveSessionId).toHaveBeenCalledWith('s1');
  });
});

describe('mergeProjectSessions', () => {
  it('lists every agent, newest first, tagging the owning agent', () => {
    expect(
      mergeProjectSessions({
        b1: [{ id: 'old', updated_at: '2026-01-01' }],
        b2: [
          { id: 'new', updated_at: '2026-02-01' },
          { id: 'old', updated_at: '2026-01-01' },
        ],
      }).map((r) => [r.id, r.agent_id]),
    ).toEqual([
      ['new', 'b2'],
      ['old', 'b1'],
    ]);
  });
});

import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import EpicPlanningToggle from './EpicPlanningToggle';

vi.mock('../utils/api', () => ({ api: { setEpicSessionPlanning: vi.fn() } }));

const session = {
  id: 's1',
  session_mode: 'scoping',
  epic_planning: 1,
  linked_epic_id: 'epic-1',
};

describe('EpicPlanningToggle', () => {
  it('shows the toggle on a project that runs orchestrated epics', () => {
    render(
      <EpicPlanningToggle session={session} projectId="p1" orchestratedEpics onError={() => {}} />,
    );
    expect(screen.getByTestId('epic-planning-toggle').getAttribute('aria-checked')).toBe('true');
  });

  it('hides the toggle where the epic cannot be run from this chat', () => {
    render(
      <EpicPlanningToggle
        session={session}
        projectId="p1"
        orchestratedEpics={false}
        onError={() => {}}
      />,
    );
    expect(screen.queryByTestId('epic-planning-toggle')).toBeNull();
  });

  it('hides the toggle after the chat leaves Epic mode', () => {
    render(
      <EpicPlanningToggle
        session={{ ...session, session_mode: 'chat' }}
        projectId="p1"
        orchestratedEpics
        onError={() => {}}
      />,
    );
    expect(screen.queryByTestId('epic-planning-toggle')).toBeNull();
  });
});

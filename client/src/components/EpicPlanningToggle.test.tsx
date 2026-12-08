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
  it('shows the toggle in an Epic mode session', () => {
    render(<EpicPlanningToggle session={session} projectId="p1" onError={() => {}} />);
    expect(screen.getByTestId('epic-planning-toggle').getAttribute('aria-checked')).toBe('true');
  });

  it('hides the toggle after the chat leaves Epic mode', () => {
    render(
      <EpicPlanningToggle
        session={{ ...session, session_mode: 'chat' }}
        projectId="p1"
        onError={() => {}}
      />,
    );
    expect(screen.queryByTestId('epic-planning-toggle')).toBeNull();
  });

  it('renders as a full-width row in the session Actions menu', () => {
    render(
      <EpicPlanningToggle session={session} projectId="p1" onError={() => {}} variant="menu" />,
    );
    const toggle = screen.getByTestId('epic-planning-toggle');
    expect(toggle.className).toContain('w-full');
    expect(toggle.className).not.toContain('rounded-lg border');
  });
});

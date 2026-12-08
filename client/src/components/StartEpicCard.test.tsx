import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import StartEpicCard from './StartEpicCard';
import { api } from '../utils/api';
import { SESSION_UPDATED_WINDOW_EVENT } from '../utils/sessionUpdatedEvent';

vi.mock('../utils/api', () => ({
  api: { getSession: vi.fn(), startSessionEpic: vi.fn() },
}));

const ask = {
  askId: 'start-epic',
  questions: [
    {
      question: 'Start the epic?',
      header: 'Start epic',
      multiSelect: false,
      options: [
        { label: 'Start the epic', description: '' },
        { label: 'Keep planning', description: '' },
      ],
    },
  ],
};

const planning = { id: 's1', session_mode: 'scoping', epic_planning: 1, linked_epic_id: 'e1' };

describe('StartEpicCard', () => {
  beforeEach(() => {
    vi.mocked(api.getSession)
      .mockReset()
      .mockResolvedValue(planning as any);
    vi.mocked(api.startSessionEpic).mockReset();
  });

  it('starts the epic through the server instead of sending a chat answer', async () => {
    vi.mocked(api.startSessionEpic).mockResolvedValue({
      session: { ...planning, epic_planning: 0 } as any,
      planning: false,
    });
    const onSubmit = vi.fn();
    render(<StartEpicCard sessionId="s1" ask={ask} onSubmit={onSubmit} />);

    fireEvent.click(screen.getByTestId('start-epic-button'));

    await waitFor(() => expect(screen.getByText('Epic running')).toBeTruthy());
    expect(api.startSessionEpic).toHaveBeenCalledWith('s1');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('shows why the epic did not start', async () => {
    vi.mocked(api.startSessionEpic).mockRejectedValue(new Error('Add a phase before starting'));
    render(<StartEpicCard sessionId="s1" ask={ask} onSubmit={vi.fn()} />);

    fireEvent.click(screen.getByTestId('start-epic-button'));

    expect((await screen.findByRole('alert')).textContent).toContain('Add a phase');
    expect(screen.getByTestId('start-epic-button')).toBeTruthy();
  });

  it('sends Keep planning as a normal picker answer', () => {
    const onSubmit = vi.fn();
    render(<StartEpicCard sessionId="s1" ask={ask} onSubmit={onSubmit} />);

    fireEvent.click(screen.getByTestId('keep-planning-button'));

    expect(onSubmit.mock.calls[0][0]).toContain('"Start the epic?": "Keep planning"');
  });

  it('shows the running state once planning is already off', async () => {
    vi.mocked(api.getSession).mockResolvedValue({ ...planning, epic_planning: 0 } as any);
    render(<StartEpicCard sessionId="s1" ask={ask} submitted />);

    await waitFor(() => expect(screen.getByText('Epic running')).toBeTruthy());
    expect(screen.queryByTestId('start-epic-button')).toBeNull();
  });

  it('follows starts and pauses made outside the card', async () => {
    render(<StartEpicCard sessionId="s1" ask={ask} onSubmit={vi.fn()} />);
    await waitFor(() => expect(api.getSession).toHaveBeenCalled());
    const update = (session: object) =>
      act(() => {
        window.dispatchEvent(
          new CustomEvent(SESSION_UPDATED_WINDOW_EVENT, {
            detail: { type: 'session-updated', session },
          }),
        );
      });

    update({ ...planning, epic_planning: 0 });
    expect(screen.getByText('Epic running')).toBeTruthy();

    update({ id: 'other', epic_planning: 1 });
    expect(screen.getByText('Epic running')).toBeTruthy();

    update({ ...planning, epic_planning: 1 });
    expect(screen.getByTestId('start-epic-button')).toBeTruthy();
  });

  it('ignores a session load that finishes after the epic started', async () => {
    let resolveGet!: (row: unknown) => void;
    vi.mocked(api.getSession).mockReturnValue(
      new Promise((resolve) => {
        resolveGet = resolve;
      }) as any,
    );
    vi.mocked(api.startSessionEpic).mockResolvedValue({
      session: { ...planning, epic_planning: 0 } as any,
      planning: false,
    });
    render(<StartEpicCard sessionId="s1" ask={ask} onSubmit={vi.fn()} />);

    fireEvent.click(screen.getByTestId('start-epic-button'));
    await waitFor(() => expect(screen.getByText('Epic running')).toBeTruthy());
    await act(async () => {
      resolveGet(planning);
    });

    expect(screen.getByText('Epic running')).toBeTruthy();
  });
});

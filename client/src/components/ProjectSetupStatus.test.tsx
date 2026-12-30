import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SETUP_STATUS_EXAMPLE_ROWS,
  setupStatusExample,
} from '../../../shared/utils/setupStatus.testkit';

const api = vi.hoisted(() => ({ getProjectSetupStatus: vi.fn(), startProjectSetup: vi.fn() }));
vi.mock('../utils/api', () => ({ api }));

import ProjectSetupStatus from './ProjectSetupStatus';

const project = { id: 'p1', autonomy: { enabled: true } };
const session = { id: 's1', agent_id: 'dev' };
const opened = vi.fn();
const byId = (id: string) => screen.getByTestId(id);

beforeEach(() => {
  vi.resetAllMocks();
  api.getProjectSetupStatus.mockResolvedValue(setupStatusExample());
  api.startProjectSetup.mockResolvedValue({ session });
});

async function shown() {
  render(<ProjectSetupStatus project={project} revision={1} onSessionStarted={opened} />);
  await screen.findByTestId('project-setup-status');
}

describe('ProjectSetupStatus', () => {
  it('shows and loads nothing for a project created without the option', async () => {
    const { container } = render(<ProjectSetupStatus project={{ id: 'plain' }} revision={1} />);
    await act(async () => {});
    expect(container.innerHTML).toBe('');
    expect(api.getProjectSetupStatus).not.toHaveBeenCalled();
  });

  it('shows every row the server returns, in its order', async () => {
    await shown();
    expect(screen.getAllByRole('listitem').map((li) => li.dataset.testid)).toEqual(
      SETUP_STATUS_EXAMPLE_ROWS.map(([id]) => `setup-item-${id}`),
    );
    for (const [id, state, texts] of SETUP_STATUS_EXAMPLE_ROWS) {
      expect(byId(`setup-state-${id}`)).toHaveTextContent(state);
      for (const text of [`Label of ${id}`, `Reason of ${id}.`, ...texts]) {
        expect(byId(`setup-item-${id}`)).toHaveTextContent(text);
      }
    }
    expect(screen.getAllByRole('button').map((b) => b.dataset.testid)).toEqual([
      'setup-start-finalize_checks',
      'setup-start-unattended-finalize_checks',
      'setup-start-logs',
    ]);
  });

  it('shows a change on the server within 15 seconds, without an event', async () => {
    vi.useFakeTimers();
    try {
      render(<ProjectSetupStatus project={project} revision={1} />);
      await act(async () => {});
      const next = setupStatusExample();
      next.items[4]!.state = 'missing';
      api.getProjectSetupStatus.mockResolvedValue(next);
      expect(byId('setup-state-added_later')).toHaveTextContent('Ready');
      await act(async () => void (await vi.advanceTimersByTimeAsync(15_000)));
      expect(byId('setup-state-added_later')).toHaveTextContent('Missing');
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts the guided session, or the unattended one when chosen, and opens it', async () => {
    await shown();
    fireEvent.click(byId('setup-start-finalize_checks'));
    await waitFor(() => expect(opened).toHaveBeenCalledWith(session));
    expect(api.startProjectSetup).toHaveBeenLastCalledWith('p1', 'finalize/setup-wizard', false);
    fireEvent.click(byId('setup-start-unattended-finalize_checks'));
    await waitFor(() => expect(opened).toHaveBeenCalledTimes(2));
    expect(api.startProjectSetup).toHaveBeenLastCalledWith('p1', 'finalize/setup-wizard', true);
  });

  it('shows why a start was refused, and opens nothing', async () => {
    api.startProjectSetup.mockRejectedValue(new Error('Automatic work is paused.'));
    await shown();
    fireEvent.click(byId('setup-start-unattended-finalize_checks'));
    expect(await screen.findByTestId('setup-problem')).toHaveTextContent(
      'Not started: Automatic work is paused.',
    );
    expect(opened).not.toHaveBeenCalled();
  });

  it('disables the buttons with a reason for someone below Admin', async () => {
    api.getProjectSetupStatus.mockResolvedValue({ ...setupStatusExample(), canStart: false });
    await shown();
    expect(byId('setup-read-only')).toHaveTextContent('Only an Admin or Owner');
    for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled();
  });
});

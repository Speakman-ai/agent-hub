import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GOALS_EXAMPLE_TEXTS,
  goalsExample,
  malformedGoalsExample,
} from '../../../shared/utils/projectGoals.testkit';

const api = vi.hoisted(() => ({
  getProjectGoals: vi.fn(),
  saveProjectGoals: vi.fn(),
  enterGoalValue: vi.fn(),
}));
vi.mock('../utils/api', () => ({ api }));

import ProjectGoalsSection from './ProjectGoalsSection';

const project = { id: 'p1', autonomy: { enabled: true } };
const session = { id: 's1', agent_id: 'dev' };
const opened = vi.fn();
const byId = (id: string) => screen.getByTestId(id);

beforeEach(() => {
  vi.resetAllMocks();
  api.getProjectGoals.mockResolvedValue(goalsExample());
  api.saveProjectGoals.mockResolvedValue({ session });
  api.enterGoalValue.mockResolvedValue({});
});

async function shown() {
  render(<ProjectGoalsSection project={project} revision={1} onSessionStarted={opened} />);
  await screen.findByTestId('project-goals');
}

describe('ProjectGoalsSection', () => {
  it('shows and loads nothing for a project created without the option', async () => {
    const { container } = render(<ProjectGoalsSection project={{ id: 'plain' }} revision={1} />);
    await act(async () => {});
    expect(container.innerHTML).toBe('');
    expect(api.getProjectGoals).not.toHaveBeenCalled();
  });

  it('shows every part, and each measure with its source, value and read time', async () => {
    await shown();
    for (const [id, texts] of GOALS_EXAMPLE_TEXTS) {
      for (const text of texts) expect(byId(id)).toHaveTextContent(text);
    }
  });

  it('shows why a file could not be parsed, and repairs its text', async () => {
    api.getProjectGoals.mockResolvedValue(malformedGoalsExample());
    await shown();
    expect(byId('goals-parse-error')).toHaveTextContent(
      'The goals file could not be parsed: must is missing',
    );
    fireEvent.click(screen.getByText('Repair the file'));
    fireEvent.change(byId('goals-input-file'), { target: { value: 'repaired' } });
    fireEvent.click(byId('goals-save'));
    await waitFor(() => expect(opened).toHaveBeenCalledWith(session));
    expect(api.saveProjectGoals).toHaveBeenCalledWith('p1', { version: 'v2', content: 'repaired' });
  });

  it('saves an edit with a new measure, and opens its session', async () => {
    await shown();
    fireEvent.click(byId('goals-edit'));
    fireEvent.change(byId('goals-input-must'), { target: { value: 'Work offline.' } });
    fireEvent.click(byId('goals-add-measure'));
    expect(screen.queryByTestId('goals-add-measure')).toBeNull();
    const added = within(byId('goals-measure-input-4'));
    fireEvent.change(added.getByLabelText('Name'), { target: { value: 'Paying traders' } });
    fireEvent.change(added.getByLabelText('Read from'), { target: { value: 'entered_number' } });
    fireEvent.change(added.getByLabelText('What the number counts'), {
      target: { value: 'people' },
    });
    fireEvent.click(screen.getByLabelText('Remove Name of visits'));
    fireEvent.click(byId('goals-save'));
    await waitFor(() => expect(opened).toHaveBeenCalledWith(session));
    const { goals } = goalsExample().document!;
    expect(api.saveProjectGoals).toHaveBeenCalledWith('p1', {
      version: 'v1',
      goals: {
        ...goals,
        must: 'Work offline.',
        measures: [
          ...goals!.measures.slice(1),
          {
            ...{ id: 'paying_traders', name: 'Paying traders' },
            ...{ source: 'entered_number', unit: 'people' },
          },
        ],
      },
    });
    expect(screen.queryByTestId('goals-form')).toBeNull();
  });

  it('keeps what was typed when saving is refused', async () => {
    api.saveProjectGoals.mockRejectedValue(new Error('The goals were changed.'));
    await shown();
    fireEvent.click(byId('goals-edit'));
    fireEvent.change(byId('goals-input-must'), { target: { value: 'Work offline.' } });
    fireEvent.click(byId('goals-save'));
    expect(await screen.findByTestId('goals-problem')).toHaveTextContent('The goals were changed.');
    expect(byId('goals-input-must')).toHaveValue('Work offline.');
    expect(opened).not.toHaveBeenCalled();
  });

  it('continues an edit that is not merged, and waits for one in Finalize', async () => {
    const wire = goalsExample();
    const document = { ...wire.document!, version: 'v9' };
    document.goals = { ...document.goals!, must: 'From the session.' };
    const pending = { sessionId: 's9', agentId: 'dev', open: true, document };
    api.getProjectGoals.mockResolvedValue({ ...wire, pending });
    await shown();
    expect(byId('goals-must')).toHaveTextContent('List the orders.');
    fireEvent.click(screen.getByText('Open the session'));
    expect(opened).toHaveBeenCalledWith({ id: 's9', agent_id: 'dev' });
    fireEvent.click(byId('goals-edit'));
    expect(byId('goals-input-must')).toHaveValue('From the session.');
    fireEvent.click(screen.getByText('Cancel'));

    api.getProjectGoals.mockResolvedValue({ ...wire, pending: { ...pending, open: false } });
    fireEvent.change(byId('goal-number-traders'), { target: { value: '1' } });
    fireEvent.click(byId('goal-enter-traders'));
    await waitFor(() => expect(byId('goals-pending')).toHaveTextContent('through Finalize'));
    expect(screen.queryByTestId('goals-edit')).toBeNull();
  });

  it('saves a typed number, and nothing that is not one', async () => {
    await shown();
    fireEvent.change(byId('goal-number-traders'), { target: { value: 'many' } });
    fireEvent.click(byId('goal-enter-traders'));
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a number');
    expect(api.enterGoalValue).not.toHaveBeenCalled();
    fireEvent.change(byId('goal-number-traders'), { target: { value: '1,042' } });
    fireEvent.click(byId('goal-enter-traders'));
    await waitFor(() => expect(byId('goal-number-traders')).toHaveValue(''));
    expect(api.enterGoalValue).toHaveBeenCalledWith('p1', 'traders', 1042);
    expect(api.getProjectGoals).toHaveBeenCalledTimes(2);
  });

  it('shows a User the same without anything to change', async () => {
    api.getProjectGoals.mockResolvedValue(goalsExample({ canEdit: false }));
    await shown();
    expect(byId('goals-read-only')).toHaveTextContent('Only an Admin or Owner');
    expect(byId('goal-value-traders')).toHaveTextContent('37 traders');
    expect(screen.queryAllByRole('button')).toEqual([]);
    expect(screen.queryAllByRole('textbox')).toEqual([]);
  });
});

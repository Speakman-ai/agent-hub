import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import EpicTargetBranchSection, { epicCardsInFlight } from './EpicTargetBranchSection';

const getProjectBranches = vi.fn();
const updateEpic = vi.fn();
const createProjectBranch = vi.fn();
vi.mock('../utils/api', () => ({
  api: {
    getProjectBranches: (...args: any[]) => getProjectBranches(...args),
    updateEpic: (...args: any[]) => updateEpic(...args),
    createProjectBranch: (...args: any[]) => createProjectBranch(...args),
  },
}));

const branches = {
  branches: [
    { name: 'main', isDefault: true },
    { name: 'feature/epic', isDefault: false },
    { name: 'release', isDefault: false },
  ],
};
const columns = [
  { id: 'todo', name: 'To Do' },
  { id: 'prog', name: 'In Progress' },
  { id: 'done', name: 'Done' },
];

describe('EpicTargetBranchSection', () => {
  beforeEach(() => {
    getProjectBranches.mockReset().mockResolvedValue(branches);
    updateEpic.mockReset();
    createProjectBranch.mockReset();
  });

  it('defaults to the project default branch', async () => {
    render(<EpicTargetBranchSection projectId="p" epic={{ id: 'e1', pr_base_branch: null }} />);
    const select = (await screen.findByTestId('epic-target-branch-select')) as HTMLSelectElement;
    await screen.findByRole('option', { name: 'main (default)' });
    expect(select.value).toBe('');
    expect(screen.getByRole('option', { name: 'feature/epic' })).toBeInTheDocument();
    expect(getProjectBranches).toHaveBeenCalledWith('p');
  });

  it('saves the picked branch on the epic and reports the change', async () => {
    const onChanged = vi.fn();
    updateEpic.mockResolvedValue({ id: 'e1', pr_base_branch: 'feature/epic' });
    render(
      <EpicTargetBranchSection
        projectId="p"
        epic={{ id: 'e1', pr_base_branch: null }}
        onChanged={onChanged}
      />,
    );
    await screen.findByRole('option', { name: 'feature/epic' });
    fireEvent.change(screen.getByTestId('epic-target-branch-select'), {
      target: { value: 'feature/epic' },
    });
    await waitFor(() =>
      expect(updateEpic).toHaveBeenCalledWith('p', 'e1', { prBaseBranch: 'feature/epic' }),
    );
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('re-enables the picker after a save even if the refreshed epic never arrives', async () => {
    updateEpic.mockResolvedValue({ id: 'e1', pr_base_branch: 'release' });
    render(<EpicTargetBranchSection projectId="p" epic={{ id: 'e1', pr_base_branch: null }} />);
    await screen.findByRole('option', { name: 'release' });
    const select = screen.getByTestId('epic-target-branch-select') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'release' } });
    await waitFor(() => expect(select.disabled).toBe(false));
    expect(select.value).toBe('release');
  });

  it('clears the target when the default branch is picked', async () => {
    updateEpic.mockResolvedValue({ id: 'e1', pr_base_branch: null });
    render(
      <EpicTargetBranchSection projectId="p" epic={{ id: 'e1', pr_base_branch: 'release' }} />,
    );
    await screen.findByRole('option', { name: 'main (default)' });
    fireEvent.change(screen.getByTestId('epic-target-branch-select'), { target: { value: '' } });
    await waitFor(() => expect(updateEpic).toHaveBeenCalledWith('p', 'e1', { prBaseBranch: null }));
  });

  it('follows an edit made on the Epic page', async () => {
    const { rerender } = render(
      <EpicTargetBranchSection projectId="p" epic={{ id: 'e1', pr_base_branch: null }} />,
    );
    await screen.findByRole('option', { name: 'release' });
    rerender(
      <EpicTargetBranchSection projectId="p" epic={{ id: 'e1', pr_base_branch: 'release' }} />,
    );
    expect((screen.getByTestId('epic-target-branch-select') as HTMLSelectElement).value).toBe(
      'release',
    );
  });

  it('keeps a stored branch the list does not have', async () => {
    render(
      <EpicTargetBranchSection projectId="p" epic={{ id: 'e1', pr_base_branch: 'gone/branch' }} />,
    );
    await screen.findByRole('option', { name: 'main (default)' });
    expect((screen.getByTestId('epic-target-branch-select') as HTMLSelectElement).value).toBe(
      'gone/branch',
    );
  });

  it('warns that running sessions keep their base while cards are in flight', async () => {
    const cards = [
      { id: 'c1', epic_id: 'e1', session_id: 's1', column_id: 'prog' },
      { id: 'c2', epic_id: 'e1', session_id: null, column_id: 'todo' },
    ];
    render(
      <EpicTargetBranchSection
        projectId="p"
        epic={{ id: 'e1', pr_base_branch: null }}
        cards={cards}
        columns={columns}
      />,
    );
    expect(await screen.findByTestId('epic-target-branch-in-flight')).toHaveTextContent(
      'running sessions keep their current base',
    );
  });

  it('shows the save error and returns to the stored value', async () => {
    updateEpic.mockRejectedValue(new Error('nope'));
    render(<EpicTargetBranchSection projectId="p" epic={{ id: 'e1', pr_base_branch: null }} />);
    await screen.findByRole('option', { name: 'release' });
    fireEvent.change(screen.getByTestId('epic-target-branch-select'), {
      target: { value: 'release' },
    });
    expect(await screen.findByText('nope')).toBeInTheDocument();
    expect((screen.getByTestId('epic-target-branch-select') as HTMLSelectElement).value).toBe('');
  });

  const submitNewBranch = async (name: string) => {
    await screen.findByRole('option', { name: 'main (default)' });
    fireEvent.click(screen.getByRole('button', { name: 'Create branch' }));
    fireEvent.change(screen.getByLabelText('New branch name'), { target: { value: name } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
  };

  it('creates a branch and makes it the epic target', async () => {
    createProjectBranch.mockResolvedValue({ name: 'feature/new', from: 'main' });
    updateEpic.mockResolvedValue({ id: 'e1', pr_base_branch: 'feature/new' });
    render(<EpicTargetBranchSection projectId="p" epic={{ id: 'e1', pr_base_branch: null }} />);
    await submitNewBranch(' feature/new ');
    await waitFor(() =>
      expect(updateEpic).toHaveBeenCalledWith('p', 'e1', { prBaseBranch: 'feature/new' }),
    );
    expect(createProjectBranch).toHaveBeenCalledWith('p', 'feature/new');
    await waitFor(() => expect(screen.queryByLabelText('New branch name')).toBeNull());
    expect((screen.getByTestId('epic-target-branch-select') as HTMLSelectElement).value).toBe(
      'feature/new',
    );
  });

  it('keeps the typed name and the target when the branch cannot be created', async () => {
    createProjectBranch.mockRejectedValue(new Error('Branch "release" already exists.'));
    render(<EpicTargetBranchSection projectId="p" epic={{ id: 'e1', pr_base_branch: null }} />);
    await submitNewBranch('release');
    expect(await screen.findByText('Branch "release" already exists.')).toBeInTheDocument();
    expect(screen.getByLabelText('New branch name')).toHaveValue('release');
    expect(updateEpic).not.toHaveBeenCalled();
  });

  it('does not retarget another epic opened while the branch was being created', async () => {
    let finish!: (v: unknown) => void;
    createProjectBranch.mockReturnValue(new Promise((r) => (finish = r)));
    const { rerender } = render(
      <EpicTargetBranchSection projectId="p" epic={{ id: 'e1', pr_base_branch: null }} />,
    );
    await submitNewBranch('feature/new');
    rerender(<EpicTargetBranchSection projectId="p" epic={{ id: 'e2', pr_base_branch: null }} />);
    finish({ name: 'feature/new', from: 'main' });
    await screen.findByRole('option', { name: 'feature/new' });
    expect(updateEpic).not.toHaveBeenCalled();
  });
});

describe('epicCardsInFlight', () => {
  it('counts only this epic In Progress cards with a session', () => {
    const cards = [
      { epic_id: 'e1', session_id: 's1', column_id: 'prog' },
      { epic_id: 'e1', session_id: 's2', column_id: 'done' },
      { epic_id: 'e2', session_id: 's3', column_id: 'prog' },
      { epic_id: 'e1', session_id: null, column_id: 'prog' },
    ];
    expect(epicCardsInFlight('e1', cards, columns)).toBe(1);
  });
});

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import ProjectSyncDefaultBranchToggle from './ProjectSyncDefaultBranchToggle';
import { api } from '../utils/api';
import { isLocalBundledDeployment } from '../utils/auth';

(vi as any).mock('../utils/api.js', () => ({
  api: {
    updateProject: vi.fn(),
    getDefaultBranchSync: vi.fn(),
    syncDefaultBranchNow: vi.fn(),
  },
}));

(vi as any).mock('../utils/auth.js', () => ({
  isLocalBundledDeployment: vi.fn(() => false),
}));

const project = { id: 'app', cwd: '/Users/me/app' };
const dirty = {
  status: 'dirty',
  message: 'main is checked out with uncommitted changes, so it was not updated.',
  checkedAt: new Date().toISOString(),
};

beforeEach(() => {
  vi.clearAllMocks();
  (isLocalBundledDeployment as any).mockReturnValue(true);
  (api.updateProject as any).mockResolvedValue({});
  (api.getDefaultBranchSync as any).mockResolvedValue({
    enabled: true,
    available: true,
    last: dirty,
  });
  (api.syncDefaultBranchNow as any).mockResolvedValue({
    status: 'updated',
    message: 'Fast-forwarded main to origin (abcdef12).',
    checkedAt: new Date().toISOString(),
  });
});

describe('ProjectSyncDefaultBranchToggle', () => {
  it('renders nothing on a hosted Hub', () => {
    (isLocalBundledDeployment as any).mockReturnValue(false);
    const { container } = render(<ProjectSyncDefaultBranchToggle project={project} />);
    expect(container.innerHTML).toBe('');
  });

  it('turning it on saves the setting and syncs right away', async () => {
    const onProjectsChange = vi.fn();
    render(
      <ProjectSyncDefaultBranchToggle project={project} onProjectsChange={onProjectsChange} />,
    );
    fireEvent.click(screen.getByTestId('project-sync-default-branch-app'));
    await waitFor(() => expect(api.syncDefaultBranchNow).toHaveBeenCalledWith('app'));
    expect(api.updateProject).toHaveBeenCalledWith('app', { syncDefaultBranch: true });
    expect(onProjectsChange).toHaveBeenCalled();
  });

  it('shows the last result when on', async () => {
    render(<ProjectSyncDefaultBranchToggle project={{ ...project, syncDefaultBranch: true }} />);
    const status = await screen.findByTestId('project-sync-default-branch-status-app');
    expect(status.textContent).toContain('uncommitted changes');
    fireEvent.click(screen.getByTestId('project-sync-default-branch-now-app'));
    await waitFor(() =>
      expect(screen.getByTestId('project-sync-default-branch-status-app').textContent).toContain(
        'Fast-forwarded',
      ),
    );
  });

  it('picks up a background sync result after the first render', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      (api.getDefaultBranchSync as any).mockResolvedValueOnce({
        enabled: true,
        available: true,
        last: null,
      });
      render(<ProjectSyncDefaultBranchToggle project={{ ...project, syncDefaultBranch: true }} />);
      await waitFor(() => expect(api.getDefaultBranchSync).toHaveBeenCalledTimes(1));
      expect(screen.queryByTestId('project-sync-default-branch-status-app')).toBeNull();
      await vi.advanceTimersByTimeAsync(30_000);
      const status = await screen.findByTestId('project-sync-default-branch-status-app');
      expect(status.textContent).toContain('uncommitted changes');
    } finally {
      vi.useRealTimers();
    }
  });
});

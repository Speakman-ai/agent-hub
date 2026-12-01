import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import ProjectSetupFollowups from './ProjectSetupFollowups';
import { api } from '../utils/api';
import { isLocalBundledDeployment } from '../utils/auth';

(vi as any).mock('../utils/api.js', () => ({
  api: { updateProject: vi.fn(), saveContext: vi.fn() },
}));

(vi as any).mock('../utils/auth.js', () => ({
  isLocalBundledDeployment: vi.fn(() => false),
}));

(vi as any).mock('../utils/connection.js', () => ({
  getApiBase: () => '/api',
  getAuthHeaders: () => ({}),
}));

const project = {
  id: 'notes',
  cwd: '/Users/me/notes',
  workInPlace: true,
  agents: [{ id: 'notes-dev', role: 'dev' }],
};

const fetchMock = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  (isLocalBundledDeployment as any).mockReturnValue(true);
  (api.updateProject as any).mockResolvedValue({});
  (api.saveContext as any).mockResolvedValue({ ok: true });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ProjectSetupFollowups', () => {
  it('renders nothing on a hosted Hub or for a worktree project', () => {
    (isLocalBundledDeployment as any).mockReturnValue(false);
    const hosted = render(<ProjectSetupFollowups project={project} />);
    expect(hosted.container.innerHTML).toBe('');
    hosted.unmount();
    (isLocalBundledDeployment as any).mockReturnValue(true);
    const worktree = render(<ProjectSetupFollowups project={{ ...project, workInPlace: false }} />);
    expect(worktree.container.innerHTML).toBe('');
  });

  it('Connect GitHub links the repo detected in the folder', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ hasRemote: true, owner: 'acme', repo: 'notes' })),
    );
    const onProjectsChange = vi.fn();
    render(<ProjectSetupFollowups project={project} onProjectsChange={onProjectsChange} />);
    fireEvent.click(screen.getByTestId('project-connect-github-notes'));
    await waitFor(() =>
      expect(api.updateProject).toHaveBeenCalledWith('notes', {
        githubRepo: 'acme/notes',
        repoUrl: 'https://github.com/acme/notes.git',
      }),
    );
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/\/github\/detect-repo$/);
    expect(onProjectsChange).toHaveBeenCalled();
  });

  it('Analyze project applies commands and context files from the analysis', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ analyzeId: 'a1' })));
    render(<ProjectSetupFollowups project={project} />);
    fireEvent.click(screen.getByTestId('project-analyze-notes'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ cwd: '/Users/me/notes' });
    await act(async () => {
      await Promise.resolve();
      window.dispatchEvent(
        new CustomEvent('analyze-ws', {
          detail: {
            type: 'analyze-complete',
            analyzeId: 'a1',
            result: { commands: { test: 'npm test' }, contextFiles: { 'AGENTS.md': '# hi' } },
          },
        }),
      );
    });
    await waitFor(() =>
      expect(api.saveContext).toHaveBeenCalledWith('notes-dev', 'AGENTS.md', '# hi'),
    );
    expect(api.updateProject).toHaveBeenCalledWith('notes', { commands: { test: 'npm test' } });
  });
});

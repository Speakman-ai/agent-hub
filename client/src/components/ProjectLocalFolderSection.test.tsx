import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

(vi as any).mock('../utils/api', () => ({
  api: {
    createLinkedProject: vi.fn(),
    detachProjectFolder: vi.fn(),
  },
}));
(vi as any).mock('../utils/auth', () => ({ isLocalBundledDeployment: () => true }));

import { api } from '../utils/api';
import ProjectLocalFolderSection from './ProjectLocalFolderSection';

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

function hubProject(cwd = '') {
  return {
    id: 'acme',
    name: 'Acme',
    cwd,
    remoteLink: {
      hubId: 'h1',
      hubUrl: 'https://hub.example.com',
      projectId: 'acme',
      projectName: 'Acme',
      gitRemoteName: '',
      linkedAt: '',
      gateway: true,
    },
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocked.createLinkedProject.mockResolvedValue({ project: { id: 'acme' }, created: false });
  mocked.detachProjectFolder.mockResolvedValue({ project: { id: 'acme', cwd: '' } });
});
afterEach(() => cleanup());

describe('ProjectLocalFolderSection', () => {
  it('is hidden for a project that is not on a Hub', () => {
    render(<ProjectLocalFolderSection project={{ id: 'x', cwd: '/code/x' }} />);
    expect(screen.queryByTestId('project-local-folder-x')).toBeNull();
  });

  it('links an existing checkout to a Hub project with no folder', async () => {
    const onProjectsChange = vi.fn();
    const selectDirectory = vi.fn().mockResolvedValue('/code/acme');
    render(
      <ProjectLocalFolderSection
        project={hubProject()}
        onProjectsChange={onProjectsChange}
        electronAPI={{ selectDirectory } as any}
      />,
    );
    expect(screen.getByTestId('project-local-folder-none')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('project-local-folder-pick'));
    await waitFor(() => expect(onProjectsChange).toHaveBeenCalled());
    expect(mocked.createLinkedProject).toHaveBeenCalledWith({
      hubId: 'h1',
      remoteProjectId: 'acme',
      folder: '/code/acme',
    });
  });

  it('clones and links the clone', async () => {
    const cloneHubProject = vi.fn().mockResolvedValue({ ok: true, path: '/code/acme' });
    render(
      <ProjectLocalFolderSection
        project={hubProject()}
        electronAPI={{ cloneHubProject, selectDirectory: vi.fn() } as any}
      />,
    );
    fireEvent.click(screen.getByTestId('project-local-folder-clone'));
    await waitFor(() => expect(mocked.createLinkedProject).toHaveBeenCalled());
    expect(cloneHubProject).toHaveBeenCalledWith({
      hubId: 'h1',
      remoteProjectId: 'acme',
      projectName: 'Acme',
    });
  });

  it('offers to add the git remote when the checkout has none', async () => {
    mocked.createLinkedProject.mockRejectedValueOnce(
      Object.assign(new Error('no remote'), {
        code: 'git_remote_missing',
        body: {
          check: {
            suggestedRemoteName: 'agenthub',
            expectedUrl: 'https://hub.example.com/git/acme.git',
            message: 'No remote points at the Hub.',
          },
        },
      }),
    );
    const selectDirectory = vi.fn().mockResolvedValue('/code/acme');
    render(
      <ProjectLocalFolderSection project={hubProject()} electronAPI={{ selectDirectory } as any} />,
    );
    fireEvent.click(screen.getByTestId('project-local-folder-pick'));
    fireEvent.click(await screen.findByTestId('project-local-folder-add-remote'));
    await waitFor(() =>
      expect(mocked.createLinkedProject).toHaveBeenLastCalledWith({
        hubId: 'h1',
        remoteProjectId: 'acme',
        folder: '/code/acme',
        gitRemote: { action: 'add', name: 'agenthub' },
      }),
    );
  });

  it('removes the folder after confirming', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const onProjectsChange = vi.fn();
    render(
      <ProjectLocalFolderSection
        project={hubProject('/code/acme')}
        onProjectsChange={onProjectsChange}
      />,
    );
    expect(screen.getByTestId('project-local-folder-path')).toHaveTextContent('/code/acme');
    fireEvent.click(screen.getByTestId('project-local-folder-detach'));
    await waitFor(() => expect(onProjectsChange).toHaveBeenCalled());
    expect(mocked.detachProjectFolder).toHaveBeenCalledWith('acme');
  });
});

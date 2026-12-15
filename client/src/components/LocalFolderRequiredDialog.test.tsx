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
import LocalFolderRequiredDialog from './LocalFolderRequiredDialog';

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

const project = {
  id: 'acme',
  name: 'Acme',
  cwd: '',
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

beforeEach(() => {
  vi.resetAllMocks();
  mocked.createLinkedProject.mockResolvedValue({ project: { id: 'acme' }, created: false });
});
afterEach(() => cleanup());

describe('LocalFolderRequiredDialog', () => {
  it('says the project has no folder and offers link or clone', () => {
    render(
      <LocalFolderRequiredDialog
        project={project}
        onLinked={vi.fn()}
        onClose={vi.fn()}
        electronAPI={{ selectDirectory: vi.fn(), cloneHubProject: vi.fn() } as any}
      />,
    );
    expect(screen.getByRole('dialog')).toHaveTextContent('Acme has no folder on this computer');
    expect(screen.getByTestId('project-local-folder-pick')).toBeEnabled();
    expect(screen.getByTestId('project-local-folder-clone')).toBeEnabled();
  });

  it('reports linked after picking an existing checkout', async () => {
    const onLinked = vi.fn();
    render(
      <LocalFolderRequiredDialog
        project={project}
        onLinked={onLinked}
        onClose={vi.fn()}
        electronAPI={{ selectDirectory: vi.fn().mockResolvedValue('/code/acme') } as any}
      />,
    );
    fireEvent.click(screen.getByTestId('project-local-folder-pick'));
    await waitFor(() => expect(onLinked).toHaveBeenCalledTimes(1));
  });

  it('reports linked after a clone', async () => {
    const onLinked = vi.fn();
    const cloneHubProject = vi.fn().mockResolvedValue({ ok: true, path: '/code/acme' });
    render(
      <LocalFolderRequiredDialog
        project={project}
        onLinked={onLinked}
        onClose={vi.fn()}
        electronAPI={{ cloneHubProject } as any}
      />,
    );
    fireEvent.click(screen.getByTestId('project-local-folder-clone'));
    await waitFor(() => expect(onLinked).toHaveBeenCalledTimes(1));
    expect(mocked.createLinkedProject).toHaveBeenCalledWith(
      expect.objectContaining({ folder: '/code/acme' }),
    );
  });

  it('cancel closes without linking', () => {
    const onLinked = vi.fn();
    const onClose = vi.fn();
    render(<LocalFolderRequiredDialog project={project} onLinked={onLinked} onClose={onClose} />);
    fireEvent.click(screen.getByTestId('local-folder-required-cancel'));
    expect(onClose).toHaveBeenCalled();
    expect(onLinked).not.toHaveBeenCalled();
  });

  it('does not start the session when cancelled while a clone is still running', async () => {
    const onLinked = vi.fn();
    const onFolderLinked = vi.fn();
    const onClose = vi.fn();
    let finishClone!: (r: { ok: true; path: string }) => void;
    const cloneHubProject = vi.fn(() => new Promise((resolve) => (finishClone = resolve)));
    const { unmount } = render(
      <LocalFolderRequiredDialog
        project={project}
        onLinked={onLinked}
        onFolderLinked={onFolderLinked}
        onClose={onClose}
        electronAPI={{ cloneHubProject } as any}
      />,
    );
    fireEvent.click(screen.getByTestId('project-local-folder-clone'));
    fireEvent.click(screen.getByTestId('local-folder-required-cancel'));
    expect(onClose).toHaveBeenCalled();
    unmount();
    finishClone({ ok: true, path: '/code/acme' });
    await waitFor(() => expect(mocked.createLinkedProject).toHaveBeenCalled());
    await waitFor(() => expect(onFolderLinked).toHaveBeenCalledTimes(1));
    expect(onLinked).not.toHaveBeenCalled();
  });
});

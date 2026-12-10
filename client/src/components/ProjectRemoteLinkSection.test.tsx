import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import ProjectRemoteLinkSection from './ProjectRemoteLinkSection';
import RemoteLinkBadge from './RemoteLinkBadge';
import { api } from '../utils/api';
import { isLocalBundledDeployment } from '../utils/auth';

(vi as any).mock('../utils/api.js', () => ({
  api: {
    listRemoteHubs: vi.fn(),
    listRemoteHubProjects: vi.fn(),
    checkProjectRemoteLink: vi.fn(),
    linkProjectRemote: vi.fn(),
    getProjectLinkTransfer: vi.fn(),
    unlinkProjectRemote: vi.fn(),
    unlinkProjectRemoteWithDownload: vi.fn(),
  },
}));

(vi as any).mock('../utils/auth.js', () => ({
  isLocalBundledDeployment: vi.fn(() => true),
}));

const hub = { id: 'h1', url: 'https://hub.example.com', status: 'ok' };
const project = { id: 'notes', name: 'notes', cwd: '/Users/me/notes', workInPlace: true };
const link = {
  hubId: 'h1',
  hubUrl: 'https://hub.example.com',
  projectId: 'acme',
  projectName: 'Acme',
  gitRemoteName: 'agenthub',
  linkedAt: '2026-12-01T00:00:00.000Z',
};
const missingCheck = {
  verdict: 'missing',
  hubId: 'h1',
  hubUrl: 'https://hub.example.com',
  remoteProject: { id: 'acme', name: 'Acme' },
  expectedUrl: 'https://hub.example.com/git/acme.git',
  matchedRemote: null,
  remotes: [{ name: 'origin', url: 'https://github.com/me/notes.git' }],
  suggestedRemoteName: 'agenthub',
  message: 'No remote in this folder points at https://hub.example.com/git/acme.git.',
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getProjectLinkTransfer).mockResolvedValue({ transfer: null });
  (isLocalBundledDeployment as any).mockReturnValue(true);
  (api.listRemoteHubs as any).mockResolvedValue({
    available: true,
    hubs: [hub],
    reuseCandidates: [],
  });
  (api.listRemoteHubProjects as any).mockResolvedValue({
    projects: [{ id: 'acme', name: 'Acme' }],
  });
  (api.checkProjectRemoteLink as any).mockResolvedValue(missingCheck);
  (api.linkProjectRemote as any).mockResolvedValue({ remoteLink: link, check: missingCheck });
  (api.unlinkProjectRemote as any).mockResolvedValue({ ok: true });
  (api.unlinkProjectRemoteWithDownload as any).mockResolvedValue({ ok: true });
});

describe('ProjectRemoteLinkSection', () => {
  it('renders nothing for a project that does not work in place', () => {
    const { container } = render(
      <ProjectRemoteLinkSection project={{ ...project, workInPlace: false }} />,
    );
    expect(container.innerHTML).toBe('');
    expect(api.listRemoteHubs).not.toHaveBeenCalled();
  });

  it('points to Remote Hubs settings when no Hub is signed in', async () => {
    (api.listRemoteHubs as any).mockResolvedValue({
      available: true,
      hubs: [],
      reuseCandidates: [],
    });
    const onView = vi.fn();
    window.addEventListener('agenthub:open-view', onView);
    render(<ProjectRemoteLinkSection project={project} />);
    fireEvent.click(await screen.findByText('Add one in Remote Hubs settings'));
    expect((onView.mock.calls[0][0] as CustomEvent).detail).toEqual({
      view: 'settings:remote-hubs',
    });
    window.removeEventListener('agenthub:open-view', onView);
  });

  it('checks the remotes and adds the missing remote when linking', async () => {
    const onProjectsChange = vi.fn();
    render(<ProjectRemoteLinkSection project={project} onProjectsChange={onProjectsChange} />);
    const select = await screen.findByTestId('project-remote-link-project');
    await waitFor(() => expect(screen.getByText('Acme')).toBeTruthy());
    fireEvent.change(select, { target: { value: 'acme' } });
    await waitFor(() =>
      expect(api.checkProjectRemoteLink).toHaveBeenCalledWith('notes', 'h1', 'acme'),
    );
    fireEvent.click(await screen.findByTestId('project-remote-link-add'));
    await waitFor(() =>
      expect(api.linkProjectRemote).toHaveBeenCalledWith('notes', {
        hubId: 'h1',
        remoteProjectId: 'acme',
        gitRemote: { action: 'add', name: 'agenthub' },
      }),
    );
    expect(onProjectsChange).toHaveBeenCalled();
  });

  it('offers a GitHub remote in the default transport and links with the chosen one', async () => {
    const githubCheck = {
      ...missingCheck,
      remotes: [{ name: 'origin', url: 'git@github.com:me/notes.git' }],
      source: 'github',
      githubRepo: 'acme/web',
      expectedUrl: 'git@github.com:acme/web.git',
      github: {
        transport: 'ssh',
        urls: {
          https: 'https://github.com/acme/web.git',
          ssh: 'git@github.com:acme/web.git',
        },
      },
      message: 'Acme lives on GitHub (acme/web). No remote in this folder points at it.',
    };
    (api.checkProjectRemoteLink as any).mockResolvedValue(githubCheck);
    render(<ProjectRemoteLinkSection project={project} />);
    const select = await screen.findByTestId('project-remote-link-project');
    await waitFor(() => expect(screen.getByText('Acme')).toBeTruthy());
    fireEvent.change(select, { target: { value: 'acme' } });
    const transport = (await screen.findByTestId(
      'project-remote-link-transport',
    )) as HTMLSelectElement;
    expect(transport.value).toBe('ssh');
    expect(screen.getByTestId('project-remote-link-url').textContent).toBe(
      'git@github.com:acme/web.git',
    );
    fireEvent.change(transport, { target: { value: 'https' } });
    expect(screen.getByTestId('project-remote-link-url').textContent).toBe(
      'https://github.com/acme/web.git',
    );
    fireEvent.click(screen.getByTestId('project-remote-link-add'));
    await waitFor(() =>
      expect(api.linkProjectRemote).toHaveBeenCalledWith('notes', {
        hubId: 'h1',
        remoteProjectId: 'acme',
        transport: 'https',
        gitRemote: { action: 'add', name: 'agenthub' },
      }),
    );
  });

  it('shows the GitHub repo of a GitHub link in settings', async () => {
    render(
      <ProjectRemoteLinkSection
        project={{ ...project, remoteLink: { ...link, source: 'github', githubRepo: 'acme/web' } }}
      />,
    );
    expect((await screen.findByTestId('project-remote-link-github')).textContent).toBe(
      'GitHub: acme/web',
    );
  });

  it('drops a slow check for an earlier selection and links the shown one', async () => {
    (api.listRemoteHubProjects as any).mockResolvedValue({
      projects: [
        { id: 'acme', name: 'Acme' },
        { id: 'beta', name: 'Beta' },
      ],
    });
    let resolveAcme: (v: unknown) => void = () => {};
    const betaCheck = {
      ...missingCheck,
      remoteProject: { id: 'beta', name: 'Beta' },
      expectedUrl: 'https://hub.example.com/git/beta.git',
      message: 'No remote in this folder points at https://hub.example.com/git/beta.git.',
    };
    (api.checkProjectRemoteLink as any).mockImplementation((_p: string, _h: string, pid: string) =>
      pid === 'acme' ? new Promise((r) => (resolveAcme = r)) : Promise.resolve(betaCheck),
    );
    render(<ProjectRemoteLinkSection project={project} />);
    const select = await screen.findByTestId('project-remote-link-project');
    await waitFor(() => expect(screen.getByText('Beta')).toBeTruthy());
    fireEvent.change(select, { target: { value: 'acme' } });
    fireEvent.change(select, { target: { value: 'beta' } });
    await screen.findByText(betaCheck.message);
    resolveAcme(missingCheck);
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByTestId('project-remote-link-check').textContent).toContain('beta.git');
    expect(screen.queryByText(missingCheck.message)).toBeNull();
    fireEvent.click(screen.getByTestId('project-remote-link-add'));
    await waitFor(() =>
      expect(api.linkProjectRemote).toHaveBeenCalledWith('notes', {
        hubId: 'h1',
        remoteProjectId: 'beta',
        gitRemote: { action: 'add', name: 'agenthub' },
      }),
    );
  });

  it('locks selection and submits while a link request is pending', async () => {
    (api.listRemoteHubProjects as any).mockResolvedValue({
      projects: [
        { id: 'acme', name: 'Acme' },
        { id: 'beta', name: 'Beta' },
      ],
    });
    let resolveLink: (v: unknown) => void = () => {};
    (api.linkProjectRemote as any).mockImplementation(() => new Promise((r) => (resolveLink = r)));
    render(<ProjectRemoteLinkSection project={project} />);
    const select = (await screen.findByTestId('project-remote-link-project')) as HTMLSelectElement;
    await waitFor(() => expect(screen.getByText('Beta')).toBeTruthy());
    fireEvent.change(select, { target: { value: 'acme' } });
    const add = (await screen.findByTestId('project-remote-link-add')) as HTMLButtonElement;
    fireEvent.click(add);
    fireEvent.click(add);
    expect(await screen.findByTestId('project-link-progress')).toBeTruthy();
    expect(screen.queryByTestId('project-remote-link-project')).toBeNull();
    expect(screen.queryByTestId('project-remote-link-submit')).toBeNull();
    expect(api.linkProjectRemote).toHaveBeenCalledTimes(1);
    resolveLink({ remoteLink: link, check: missingCheck });
    await waitFor(() => expect(screen.queryByTestId('project-link-progress')).toBeNull());
  });

  it('restores a failed upload after reopening and retries its saved target', async () => {
    const transfer = {
      bundleId: 'saved-bundle',
      phase: 'failed' as const,
      remoteLink: link,
      check: missingCheck,
      error: 'Response lost',
    };
    vi.mocked(api.getProjectLinkTransfer).mockResolvedValue({ transfer } as any);
    render(<ProjectRemoteLinkSection project={project} />);
    expect(await screen.findByText(/Local data is untouched and read-only/)).toBeTruthy();
    fireEvent.click(screen.getByText('Retry upload'));
    await waitFor(() =>
      expect(api.linkProjectRemote).toHaveBeenCalledWith(
        project.id,
        expect.objectContaining({ hubId: 'h1', remoteProjectId: 'acme' }),
      ),
    );
  });

  it('retries the migration of an older link, which has no folder check, to its saved target', async () => {
    const transfer = {
      bundleId: 'migration-bundle',
      phase: 'failed' as const,
      remoteLink: { ...link, gateway: true },
      check: null,
      error: 'Hub import was not confirmed',
    };
    vi.mocked(api.getProjectLinkTransfer).mockResolvedValue({ transfer } as any);
    render(<ProjectRemoteLinkSection project={{ ...project, remoteLink: link } as any} />);
    fireEvent.click(await screen.findByText('Retry upload'));
    await waitFor(() =>
      expect(api.linkProjectRemote).toHaveBeenCalledWith(project.id, {
        hubId: 'h1',
        remoteProjectId: 'acme',
        gitRemote: undefined,
      }),
    );
  });

  it('explains the idle wait and automatically resumes the saved link', async () => {
    const transfer = {
      bundleId: 'waiting',
      phase: 'waiting' as const,
      remoteLink: link,
      check: missingCheck,
      error: null,
    };
    vi.mocked(api.getProjectLinkTransfer).mockResolvedValue({ transfer } as any);
    vi.mocked(api.linkProjectRemote).mockImplementation(() => new Promise(() => {}));
    render(<ProjectRemoteLinkSection project={project} />);
    expect(await screen.findByText(/Waiting for local sessions to finish/)).toBeTruthy();
    await waitFor(() =>
      expect(api.linkProjectRemote).toHaveBeenCalledWith(project.id, {
        hubId: 'h1',
        remoteProjectId: 'acme',
      }),
    );
  });

  it('resets controls on project switch and does not let an old automatic retry unlock the new project', async () => {
    const transfer = {
      bundleId: 'waiting',
      phase: 'waiting',
      remoteLink: link,
      check: missingCheck,
      error: null,
    };
    vi.mocked(api.getProjectLinkTransfer).mockImplementation(
      async (id) => ({ transfer: id === project.id ? transfer : null }) as any,
    );
    let resolveOld!: (value: any) => void;
    let resolveNew!: (value: any) => void;
    vi.mocked(api.linkProjectRemote).mockImplementation(
      (id) =>
        new Promise((resolve) => {
          if (id === project.id) resolveOld = resolve;
          else resolveNew = resolve;
        }),
    );
    const { rerender } = render(<ProjectRemoteLinkSection project={project} />);
    await waitFor(() => expect(api.linkProjectRemote).toHaveBeenCalledTimes(1));
    rerender(<ProjectRemoteLinkSection project={{ ...project, id: 'other' }} />);
    const select = await screen.findByTestId('project-remote-link-project');
    await waitFor(() => expect(screen.getByText('Acme')).toBeTruthy());
    fireEvent.change(select, { target: { value: 'acme' } });
    fireEvent.click(await screen.findByTestId('project-remote-link-add'));
    await waitFor(() => expect(api.linkProjectRemote).toHaveBeenCalledTimes(2));
    await act(async () => resolveOld({ remoteLink: link, check: missingCheck }));
    expect(screen.getByTestId('project-link-progress')).toBeTruthy();
    expect(screen.queryByTestId('project-remote-link-project')).toBeNull();
    await act(async () => resolveNew({ remoteLink: link, check: missingCheck }));
    expect(await screen.findByTestId('project-remote-link-project')).toBeTruthy();
  });

  it('releases an automatic retry when its polling effect was replaced on the same project', async () => {
    const transfer = {
      bundleId: 'waiting',
      phase: 'waiting',
      remoteLink: link,
      check: missingCheck,
      error: null,
    };
    vi.mocked(api.getProjectLinkTransfer).mockResolvedValue({ transfer } as any);
    let finish!: (value: any) => void;
    vi.mocked(api.linkProjectRemote).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { rerender } = render(
      <ProjectRemoteLinkSection project={project} onProjectsChange={() => {}} />,
    );
    await waitFor(() => expect(api.linkProjectRemote).toHaveBeenCalledTimes(1));
    vi.mocked(api.getProjectLinkTransfer).mockResolvedValue({ transfer: null });
    rerender(<ProjectRemoteLinkSection project={project} onProjectsChange={() => {}} />);
    await act(async () => finish({ remoteLink: link, check: missingCheck }));
    expect(await screen.findByTestId('project-remote-link-project')).toBeTruthy();
    expect(screen.queryByTestId('project-link-progress')).toBeNull();
  });

  it('unlinks after a confirm that says the remote stays', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<ProjectRemoteLinkSection project={{ ...project, remoteLink: link }} />);
    expect((await screen.findByTestId('project-remote-link-summary')).textContent).toContain(
      'Linked to Acme on hub.example.com',
    );
    fireEvent.click(screen.getByTestId('project-remote-unlink'));
    expect(confirm.mock.calls[0][0]).toContain('git remote "agenthub" stays');
    await waitFor(() => expect(api.unlinkProjectRemote).toHaveBeenCalledWith('notes'));
    expect(api.unlinkProjectRemoteWithDownload).not.toHaveBeenCalled();
    confirm.mockRestore();
  });

  it('confirms what is downloaded and that Hub sessions stay on the Hub before unlinking', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const onProjectsChange = vi.fn();
    render(
      <ProjectRemoteLinkSection
        project={{ ...project, remoteLink: { ...link, gateway: true } }}
        onProjectsChange={onProjectsChange}
      />,
    );
    fireEvent.click(await screen.findByTestId('project-remote-unlink'));
    const text = confirm.mock.calls[0][0] as string;
    expect(text).toContain('board, epics, wiki pages and session history');
    expect(text).toContain('The Hub keeps all its data');
    expect(text).toContain('Sessions are not moved or stopped');
    expect(text).toContain('Local sessions this computer runs for the Hub');
    await waitFor(() => expect(api.unlinkProjectRemoteWithDownload).toHaveBeenCalledWith('notes'));
    expect(api.unlinkProjectRemote).not.toHaveBeenCalled();
    await waitFor(() => expect(onProjectsChange).toHaveBeenCalled());
    confirm.mockRestore();
  });

  it('does nothing when the unlink confirm is cancelled', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(
      <ProjectRemoteLinkSection project={{ ...project, remoteLink: { ...link, gateway: true } }} />,
    );
    fireEvent.click(await screen.findByTestId('project-remote-unlink'));
    expect(api.unlinkProjectRemoteWithDownload).not.toHaveBeenCalled();
    confirm.mockRestore();
  });

  it('shows a failed unlink as still linked and retries without asking again', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const gatewayLink = { ...link, gateway: true };
    (api.unlinkProjectRemoteWithDownload as any).mockRejectedValueOnce(
      new Error('Could not download the Hub project'),
    );
    const restoring = {
      bundleId: 'b1',
      phase: 'restoring',
      remoteLink: gatewayLink,
      check: null,
      error: 'disk full',
    };
    render(<ProjectRemoteLinkSection project={{ ...project, remoteLink: gatewayLink }} />);
    vi.mocked(api.getProjectLinkTransfer).mockResolvedValue({ transfer: restoring as any });
    fireEvent.click(await screen.findByTestId('project-remote-unlink'));
    expect(await screen.findByTestId('project-unlink-retry')).toBeTruthy();
    expect(screen.getByTestId('project-unlink-progress').textContent).toContain('still linked');
    fireEvent.click(screen.getByTestId('project-unlink-retry'));
    await waitFor(() => expect(api.unlinkProjectRemoteWithDownload).toHaveBeenCalledTimes(2));
    expect(confirm).toHaveBeenCalledTimes(1);
    confirm.mockRestore();
  });
});

describe('RemoteLinkBadge', () => {
  it('shows the linked project and Hub', async () => {
    render(<RemoteLinkBadge link={link} />);
    const badge = await screen.findByTestId('topbar-remote-link');
    expect(badge.textContent).toBe('LocalLinked to Acme on hub.example.com');
    expect(screen.getByTestId('topbar-local-badge').textContent).toBe('Local');
  });

  it('shows the GitHub repo in the header for a GitHub link only', async () => {
    render(<RemoteLinkBadge link={{ ...link, source: 'github', githubRepo: 'acme/web' }} />);
    expect((await screen.findByTestId('topbar-remote-link-github')).textContent).toBe(
      'GitHub: acme/web',
    );
  });

  it('shows a signed-out state', async () => {
    (api.listRemoteHubs as any).mockResolvedValue({
      available: true,
      hubs: [{ ...hub, status: 'signed_out' }],
      reuseCandidates: [],
    });
    render(<RemoteLinkBadge link={link} />);
    await waitFor(() =>
      expect(screen.getByTestId('topbar-remote-link').textContent).toBe(
        'LocalSigned out of hub.example.com',
      ),
    );
  });

  it('marks only local sessions as Local in a gateway project', async () => {
    const { unmount } = render(<RemoteLinkBadge link={{ ...link, gateway: true }} />);
    expect((await screen.findByTestId('topbar-remote-link')).textContent).toBe(
      'Linked to Acme on hub.example.com',
    );
    expect(screen.queryByTestId('topbar-local-badge')).toBeNull();
    unmount();
    render(<RemoteLinkBadge link={{ ...link, gateway: true }} localSession />);
    expect((await screen.findByTestId('topbar-local-badge')).textContent).toBe('Local');
    const title = screen.getByTestId('topbar-remote-link').getAttribute('title') ?? '';
    expect(title).toContain('stays on this computer until you Finalize it');
    expect(title).toContain('web and mobile cannot see it');
    expect(title).toContain('only after Finalize moves it to the Hub');
  });

  it('renders nothing without a link', () => {
    const { container } = render(<RemoteLinkBadge link={null} />);
    expect(container.innerHTML).toBe('');
  });
});

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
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
    unlinkProjectRemote: vi.fn(),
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
    await waitFor(() => expect(select.disabled).toBe(true));
    expect((screen.getByTestId('project-remote-link-hub') as HTMLSelectElement).disabled).toBe(
      true,
    );
    expect(add.disabled).toBe(true);
    // A selection change cannot start a check that would release the lock.
    fireEvent.change(select, { target: { value: 'beta' } });
    expect(api.checkProjectRemoteLink).toHaveBeenCalledTimes(1);
    expect(add.disabled).toBe(true);
    expect(api.linkProjectRemote).toHaveBeenCalledTimes(1);
    resolveLink({ remoteLink: link, check: missingCheck });
    await waitFor(() => expect(select.disabled).toBe(false));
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

  it('renders nothing without a link', () => {
    const { container } = render(<RemoteLinkBadge link={null} />);
    expect(container.innerHTML).toBe('');
  });
});

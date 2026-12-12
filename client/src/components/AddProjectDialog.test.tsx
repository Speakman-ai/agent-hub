import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

(vi as any).mock('../utils/api', () => ({
  api: {
    listRemoteHubs: vi.fn(),
    addRemoteHub: vi.fn(),
    listRemoteHubProjects: vi.fn(),
    createLinkedProject: vi.fn(),
  },
}));

import { api } from '../utils/api';
import AddProjectDialog, { addProjectDialogChoices } from './AddProjectDialog';

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

const HUB = {
  id: 'h1',
  url: 'https://hub.example.com',
  label: 'hub.example.com',
  keyId: 'k1',
  keyPrefix: 'ahub_abc',
  mintedByUs: true,
  user: { id: 'u1', email: 'dev@example.com', username: null },
  addedAt: '',
  lastVerifiedAt: null,
  status: 'ok',
  statusMessage: null,
};

function renderDialog(projects: any[] = [], electronAPI: any = {}) {
  const onAdded = vi.fn();
  const onClose = vi.fn();
  render(
    <AddProjectDialog
      projects={projects}
      fromHubAvailable
      onAdded={onAdded}
      onClose={onClose}
      onOpenFolder={vi.fn()}
      electronAPI={electronAPI}
    />,
  );
  return { onAdded, onClose };
}

async function enterHub(url: string) {
  fireEvent.click(screen.getByTestId('add-project-from-hub'));
  fireEvent.change(screen.getByTestId('add-project-hub-url'), { target: { value: url } });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocked.listRemoteHubs.mockResolvedValue({ available: true, hubs: [HUB], reuseCandidates: [] });
  mocked.listRemoteHubProjects.mockResolvedValue({
    projects: [
      { id: 'acme', name: 'Acme' },
      { id: 'beta', name: 'Beta' },
    ],
  });
  mocked.createLinkedProject.mockResolvedValue({
    project: { id: 'beta', name: 'Beta' },
    created: true,
  });
});
afterEach(() => cleanup());

describe('AddProjectDialog', () => {
  it('skips sign-in for a server with a saved sign-in and says so', async () => {
    renderDialog([{ id: 'acme', remoteLink: { hubId: 'h1', hubUrl: HUB.url, projectId: 'acme' } }]);
    await waitFor(() => expect(mocked.listRemoteHubs).toHaveBeenCalled());
    await enterHub('hub.example.com');
    expect(await screen.findByTestId('add-project-signed-in')).toHaveTextContent(
      'Already signed in as dev@example.com',
    );
    fireEvent.click(screen.getByTestId('add-project-hub-continue'));
    expect(await screen.findByTestId('add-project-hub-project-beta')).toBeEnabled();
    expect(screen.queryByTestId('add-project-api-key')).toBeNull();
    expect(mocked.addRemoteHub).not.toHaveBeenCalled();
    expect(mocked.listRemoteHubProjects).toHaveBeenCalledWith('h1');
    // Added earlier from the same Hub: shown, not pickable.
    const acme = screen.getByTestId('add-project-hub-project-acme');
    expect(acme).toBeDisabled();
    expect(acme).toHaveTextContent('Added');
  });

  it('adds the picked project with no folder', async () => {
    const { onAdded, onClose } = renderDialog();
    await waitFor(() => expect(mocked.listRemoteHubs).toHaveBeenCalled());
    await enterHub('https://hub.example.com');
    fireEvent.click(screen.getByTestId('add-project-hub-continue'));
    fireEvent.click(await screen.findByTestId('add-project-hub-project-beta'));
    fireEvent.click(screen.getByTestId('add-project-submit'));
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith('beta'));
    expect(mocked.createLinkedProject).toHaveBeenCalledWith({
      hubId: 'h1',
      remoteProjectId: 'beta',
      folder: null,
    });
    expect(onClose).toHaveBeenCalled();
  });

  it('asks to sign in for a new server, then lists its projects', async () => {
    mocked.listRemoteHubs.mockResolvedValue({ available: true, hubs: [], reuseCandidates: [] });
    mocked.addRemoteHub.mockResolvedValue({ hub: HUB, replacedKeyRevoke: { status: 'skipped' } });
    renderDialog();
    await waitFor(() => expect(mocked.listRemoteHubs).toHaveBeenCalled());
    await enterHub('https://hub.example.com');
    expect(screen.queryByTestId('add-project-signed-in')).toBeNull();
    fireEvent.click(screen.getByTestId('add-project-hub-continue'));
    fireEvent.click(screen.getByTestId('add-project-use-api-key'));
    fireEvent.change(screen.getByTestId('add-project-api-key'), { target: { value: 'ahub_x' } });
    fireEvent.click(screen.getByTestId('add-project-sign-in'));
    expect(await screen.findByTestId('add-project-hub-project-acme')).toBeInTheDocument();
    expect(mocked.addRemoteHub).toHaveBeenCalledWith({
      source: 'manual',
      url: 'https://hub.example.com',
      apiKey: 'ahub_x',
    });
  });

  it("signs in through the Hub's page, lists the projects and defaults to No folder", async () => {
    mocked.listRemoteHubs.mockResolvedValue({ available: true, hubs: [], reuseCandidates: [] });
    mocked.addRemoteHub.mockResolvedValue({ hub: HUB, replacedKeyRevoke: { status: 'skipped' } });
    renderDialog();
    await waitFor(() => expect(mocked.listRemoteHubs).toHaveBeenCalled());
    await enterHub('hub.example.com');
    fireEvent.click(screen.getByTestId('add-project-hub-continue'));
    // The API key is a fallback behind a link.
    expect(screen.queryByTestId('add-project-api-key')).toBeNull();
    fireEvent.click(screen.getByTestId('add-project-sign-in-hub'));
    expect(await screen.findByTestId('add-project-hub-project-acme')).toBeInTheDocument();
    expect(mocked.addRemoteHub).toHaveBeenCalledWith({
      source: 'login',
      url: 'https://hub.example.com',
    });
    fireEvent.click(screen.getByTestId('add-project-hub-project-beta'));
    expect(screen.getByRole('radio', { name: /No folder/ })).toBeChecked();
  });

  it('stays on the sign-in step quietly when the sign-in window is closed', async () => {
    mocked.listRemoteHubs.mockResolvedValue({ available: true, hubs: [], reuseCandidates: [] });
    mocked.addRemoteHub.mockRejectedValue(
      Object.assign(new Error('The sign-in window was closed.'), { code: 'cancelled' }),
    );
    renderDialog();
    await waitFor(() => expect(mocked.listRemoteHubs).toHaveBeenCalled());
    await enterHub('https://hub.example.com');
    fireEvent.click(screen.getByTestId('add-project-hub-continue'));
    fireEvent.click(screen.getByTestId('add-project-sign-in-hub'));
    await waitFor(() => expect(screen.getByTestId('add-project-sign-in-hub')).toBeEnabled());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(mocked.listRemoteHubProjects).not.toHaveBeenCalled();
  });

  it('offers to add the git remote when the checkout has none', async () => {
    const err = Object.assign(new Error('no remote'), {
      code: 'git_remote_missing',
      body: {
        check: {
          suggestedRemoteName: 'agenthub',
          expectedUrl: 'https://hub.example.com/git/beta.git',
          message: 'No remote in this folder points at it.',
        },
      },
    });
    mocked.createLinkedProject.mockRejectedValueOnce(err);
    const { onAdded } = renderDialog([], { selectDirectory: vi.fn(async () => '/work/beta') });
    await waitFor(() => expect(mocked.listRemoteHubs).toHaveBeenCalled());
    await enterHub('https://hub.example.com');
    fireEvent.click(screen.getByTestId('add-project-hub-continue'));
    fireEvent.click(await screen.findByTestId('add-project-hub-project-beta'));
    fireEvent.click(screen.getByLabelText(/Use an existing checkout/));
    fireEvent.click(screen.getByText('Choose folder'));
    await screen.findByText('/work/beta');
    fireEvent.click(screen.getByTestId('add-project-submit'));
    expect(await screen.findByTestId('add-project-remote-missing')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Add remote and project'));
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith('beta'));
    expect(mocked.createLinkedProject).toHaveBeenLastCalledWith({
      hubId: 'h1',
      remoteProjectId: 'beta',
      folder: '/work/beta',
      gitRemote: { action: 'add', name: 'agenthub' },
    });
  });

  describe('while a clone is running', () => {
    function deferredClone() {
      let resolve!: (v: { ok: true; path: string }) => void;
      const cloneHubProject = vi.fn(
        () => new Promise<{ ok: true; path: string }>((r) => (resolve = r)),
      );
      return { cloneHubProject, finish: () => resolve({ ok: true, path: '/work/beta' }) };
    }

    async function startClone(electronAPI: any) {
      const handles = renderDialog([], electronAPI);
      await waitFor(() => expect(mocked.listRemoteHubs).toHaveBeenCalled());
      await enterHub('https://hub.example.com');
      fireEvent.click(screen.getByTestId('add-project-hub-continue'));
      fireEvent.click(await screen.findByTestId('add-project-hub-project-beta'));
      fireEvent.click(screen.getByLabelText(/Clone into a folder/));
      fireEvent.click(screen.getByTestId('add-project-submit'));
      await waitFor(() => expect(electronAPI.cloneHubProject).toHaveBeenCalled());
      return handles;
    }

    it('locks the folder choice and Back until it ends', async () => {
      const clone = deferredClone();
      await startClone({ cloneHubProject: clone.cloneHubProject });
      expect(screen.getByLabelText(/No folder/)).toBeDisabled();
      expect(screen.getByLabelText('Back')).toBeDisabled();
      clone.finish();
      await waitFor(() =>
        expect(mocked.createLinkedProject).toHaveBeenCalledWith({
          hubId: 'h1',
          remoteProjectId: 'beta',
          folder: '/work/beta',
        }),
      );
    });

    it('adds nothing when the dialog is closed before the clone ends', async () => {
      const clone = deferredClone();
      const { onAdded, onClose } = await startClone({ cloneHubProject: clone.cloneHubProject });
      fireEvent.click(screen.getByLabelText('Close'));
      expect(onClose).toHaveBeenCalledTimes(1);
      cleanup();
      clone.finish();
      await new Promise((r) => setTimeout(r, 0));
      expect(mocked.createLinkedProject).not.toHaveBeenCalled();
      expect(onAdded).not.toHaveBeenCalled();
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it('ignores a slow project list from a Hub the user switched away from', async () => {
    const HUB_B = { ...HUB, id: 'h2', url: 'https://other.example.com' };
    mocked.listRemoteHubs.mockResolvedValue({
      available: true,
      hubs: [HUB, HUB_B],
      reuseCandidates: [],
    });
    const pending: Record<string, (v: unknown) => void> = {};
    mocked.listRemoteHubProjects.mockImplementation(
      (id: string) => new Promise((r) => (pending[id] = r)),
    );
    const { onAdded } = renderDialog();
    await waitFor(() => expect(mocked.listRemoteHubs).toHaveBeenCalled());
    await enterHub('https://hub.example.com');
    fireEvent.click(screen.getByTestId('add-project-hub-continue'));
    await waitFor(() => expect(pending.h1).toBeDefined());
    expect(screen.getByLabelText('Back')).toBeDisabled();
    fireEvent.change(screen.getByTestId('add-project-hub-url'), {
      target: { value: 'https://other.example.com' },
    });
    fireEvent.click(screen.getByTestId('add-project-hub-continue'));
    await waitFor(() => expect(pending.h2).toBeDefined());
    pending.h2({ projects: [{ id: 'gamma', name: 'Gamma' }] });
    expect(await screen.findByTestId('add-project-hub-project-gamma')).toBeInTheDocument();
    // Hub A answers late: its projects must not replace Hub B's.
    pending.h1({ projects: [{ id: 'acme', name: 'Acme' }] });
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByTestId('add-project-hub-project-acme')).toBeNull();
    fireEvent.click(screen.getByTestId('add-project-hub-project-gamma'));
    fireEvent.click(screen.getByTestId('add-project-submit'));
    await waitFor(() => expect(onAdded).toHaveBeenCalled());
    expect(mocked.createLinkedProject).toHaveBeenCalledWith({
      hubId: 'h2',
      remoteProjectId: 'gamma',
      folder: null,
    });
  });

  it('ignores a folder picked after the folder choice changed', async () => {
    let resolvePick!: (v: string) => void;
    const selectDirectory = vi.fn(() => new Promise<string>((r) => (resolvePick = r)));
    renderDialog([], { selectDirectory });
    await waitFor(() => expect(mocked.listRemoteHubs).toHaveBeenCalled());
    await enterHub('https://hub.example.com');
    fireEvent.click(screen.getByTestId('add-project-hub-continue'));
    fireEvent.click(await screen.findByTestId('add-project-hub-project-beta'));
    fireEvent.click(screen.getByLabelText(/Use an existing checkout/));
    fireEvent.click(screen.getByText('Choose folder'));
    await waitFor(() => expect(selectDirectory).toHaveBeenCalled());
    expect(screen.getByLabelText(/No folder/)).toBeDisabled();
    fireEvent.click(screen.getByLabelText('Close'));
    cleanup();
    resolvePick('/work/beta');
    await new Promise((r) => setTimeout(r, 0));
    expect(mocked.createLinkedProject).not.toHaveBeenCalled();
  });

  it('asks to sign in again when the saved key is rejected, then lists the projects', async () => {
    mocked.listRemoteHubProjects.mockRejectedValueOnce(
      Object.assign(new Error('rejected'), { code: 'signed_out' }),
    );
    mocked.addRemoteHub.mockResolvedValue({
      hub: { ...HUB, id: 'h1-new' },
      replacedKeyRevoke: { status: 'skipped' },
    });
    renderDialog();
    await waitFor(() => expect(mocked.listRemoteHubs).toHaveBeenCalled());
    await enterHub('https://hub.example.com');
    expect(await screen.findByTestId('add-project-signed-in')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('add-project-hub-continue'));
    // The cached "signed in" is gone and the sign-in controls are back.
    expect(await screen.findByTestId('add-project-sign-in-hub')).toBeInTheDocument();
    expect(screen.queryByTestId('add-project-signed-in')).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('no longer works');
    fireEvent.click(screen.getByTestId('add-project-use-api-key'));
    fireEvent.change(screen.getByTestId('add-project-api-key'), { target: { value: 'ahub_new' } });
    fireEvent.click(screen.getByTestId('add-project-sign-in'));
    expect(await screen.findByTestId('add-project-hub-project-beta')).toBeInTheDocument();
    expect(mocked.addRemoteHub).toHaveBeenCalledWith({
      source: 'manual',
      url: 'https://hub.example.com',
      apiKey: 'ahub_new',
    });
    expect(mocked.listRemoteHubProjects).toHaveBeenLastCalledWith('h1-new');
    fireEvent.click(screen.getByTestId('add-project-hub-project-beta'));
    fireEvent.click(screen.getByTestId('add-project-submit'));
    await waitFor(() =>
      expect(mocked.createLinkedProject).toHaveBeenCalledWith({
        hubId: 'h1-new',
        remoteProjectId: 'beta',
        folder: null,
      }),
    );
  });

  it('asks to sign in again when the key is rejected while adding', async () => {
    mocked.createLinkedProject.mockRejectedValueOnce(
      Object.assign(new Error('rejected'), { code: 'signed_out' }),
    );
    const { onAdded } = renderDialog();
    await waitFor(() => expect(mocked.listRemoteHubs).toHaveBeenCalled());
    await enterHub('https://hub.example.com');
    fireEvent.click(screen.getByTestId('add-project-hub-continue'));
    fireEvent.click(await screen.findByTestId('add-project-hub-project-beta'));
    fireEvent.click(screen.getByTestId('add-project-submit'));
    expect(await screen.findByTestId('add-project-sign-in-hub')).toBeInTheDocument();
    expect(screen.getByTestId('add-project-hub-url')).toHaveValue('https://hub.example.com');
    expect(onAdded).not.toHaveBeenCalled();
  });
});

describe('AddProjectDialog opened for a Hub', () => {
  function renderForHub(url: string) {
    render(
      <AddProjectDialog
        projects={[]}
        fromHubAvailable
        initialHubUrl={url}
        onAdded={vi.fn()}
        onClose={vi.fn()}
        electronAPI={{}}
      />,
    );
  }

  it('lists the projects of a Hub with a working sign-in straight away', async () => {
    renderForHub(HUB.url);
    expect(await screen.findByTestId('add-project-hub-project-beta')).toBeEnabled();
    expect(mocked.listRemoteHubProjects).toHaveBeenCalledWith('h1');
    expect(mocked.addRemoteHub).not.toHaveBeenCalled();
  });

  it('starts on the Hub step with the URL filled in when it needs a sign-in', async () => {
    mocked.listRemoteHubs.mockResolvedValue({
      available: true,
      hubs: [{ ...HUB, status: 'signed_out' }],
      reuseCandidates: [],
    });
    renderForHub(HUB.url);
    expect(screen.getByTestId('add-project-hub-url')).toHaveValue(HUB.url);
    await waitFor(() => expect(mocked.listRemoteHubs).toHaveBeenCalled());
    expect(mocked.listRemoteHubProjects).not.toHaveBeenCalled();
  });
});

describe('Add project choices per app', () => {
  const handlers = () => ({
    openFolder: vi.fn(),
    newProject: vi.fn(),
    importProject: vi.fn(),
  });

  it('offers New project and Import on the web and runs them', () => {
    const h = handlers();
    const onClose = vi.fn();
    render(
      <AddProjectDialog
        projects={[]}
        onAdded={vi.fn()}
        onClose={onClose}
        {...addProjectDialogChoices({ desktop: false, ...h })}
      />,
    );
    expect(screen.queryByTestId('add-project-open-folder')).toBeNull();
    expect(screen.queryByTestId('add-project-from-hub')).toBeNull();
    fireEvent.click(screen.getByTestId('add-project-new'));
    expect(h.newProject).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
    cleanup();
    render(
      <AddProjectDialog
        projects={[]}
        onAdded={vi.fn()}
        onClose={vi.fn()}
        {...addProjectDialogChoices({ desktop: false, ...h })}
      />,
    );
    fireEvent.click(screen.getByTestId('add-project-import'));
    expect(h.importProject).toHaveBeenCalledOnce();
  });

  it('offers New project, Open a folder and From a Hub in the desktop app', () => {
    mocked.listRemoteHubs.mockResolvedValue({ hubs: [], reuseCandidates: [] });
    const h = handlers();
    render(
      <AddProjectDialog
        projects={[]}
        onAdded={vi.fn()}
        onClose={vi.fn()}
        {...addProjectDialogChoices({ desktop: true, ...h })}
      />,
    );
    expect(screen.getByTestId('add-project-from-hub')).toBeInTheDocument();
    expect(screen.queryByTestId('add-project-import')).toBeNull();
    fireEvent.click(screen.getByTestId('add-project-open-folder'));
    expect(h.openFolder).toHaveBeenCalledOnce();
    cleanup();
    const onClose = vi.fn();
    render(
      <AddProjectDialog
        projects={[]}
        onAdded={vi.fn()}
        onClose={onClose}
        {...addProjectDialogChoices({ desktop: true, ...h })}
      />,
    );
    fireEvent.click(screen.getByTestId('add-project-new'));
    expect(h.newProject).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });
});

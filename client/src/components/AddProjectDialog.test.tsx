import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

(vi as any).mock('../utils/api', () => ({
  api: {
    listRemoteHubs: vi.fn(),
    addRemoteHub: vi.fn(),
    syncRemoteHubProjects: vi.fn(),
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

function synced(hubId: string, added: string[] = ['acme', 'beta']) {
  return { hubId, added, renamed: [], removed: [], skipped: [] };
}

function renderDialog() {
  const onHubAdded = vi.fn();
  const onClose = vi.fn();
  render(
    <AddProjectDialog
      fromHubAvailable
      onHubAdded={onHubAdded}
      onClose={onClose}
      onOpenFolder={vi.fn()}
    />,
  );
  return { onHubAdded, onClose };
}

async function enterHub(url: string) {
  fireEvent.click(screen.getByTestId('add-project-from-hub'));
  fireEvent.change(screen.getByTestId('add-project-hub-url'), { target: { value: url } });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocked.listRemoteHubs.mockResolvedValue({ available: true, hubs: [HUB], reuseCandidates: [] });
  mocked.syncRemoteHubProjects.mockImplementation(async (id: string) => synced(id));
});
afterEach(() => cleanup());

describe('AddProjectDialog', () => {
  it('loads every project of a Hub with a saved sign-in, then closes', async () => {
    const { onHubAdded, onClose } = renderDialog();
    await waitFor(() => expect(mocked.listRemoteHubs).toHaveBeenCalled());
    await enterHub('hub.example.com');
    expect(await screen.findByTestId('add-project-signed-in')).toHaveTextContent(
      'Already signed in as dev@example.com',
    );
    expect(screen.getByTestId('add-project-hub-continue')).toHaveTextContent('Load projects');
    fireEvent.click(screen.getByTestId('add-project-hub-continue'));
    await waitFor(() =>
      expect(onHubAdded).toHaveBeenCalledWith({
        hubId: 'h1',
        hubUrl: HUB.url,
        added: ['acme', 'beta'],
      }),
    );
    expect(mocked.syncRemoteHubProjects).toHaveBeenCalledWith('h1');
    expect(mocked.addRemoteHub).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it('asks to sign in for a new server, then loads its projects', async () => {
    mocked.listRemoteHubs.mockResolvedValue({ available: true, hubs: [], reuseCandidates: [] });
    mocked.addRemoteHub.mockResolvedValue({ hub: HUB, replacedKeyRevoke: { status: 'skipped' } });
    const { onHubAdded } = renderDialog();
    await waitFor(() => expect(mocked.listRemoteHubs).toHaveBeenCalled());
    await enterHub('https://hub.example.com');
    expect(screen.queryByTestId('add-project-signed-in')).toBeNull();
    fireEvent.click(screen.getByTestId('add-project-hub-continue'));
    fireEvent.click(screen.getByTestId('add-project-use-api-key'));
    fireEvent.change(screen.getByTestId('add-project-api-key'), { target: { value: 'ahub_x' } });
    fireEvent.click(screen.getByTestId('add-project-sign-in'));
    await waitFor(() => expect(onHubAdded).toHaveBeenCalled());
    expect(mocked.addRemoteHub).toHaveBeenCalledWith({
      source: 'manual',
      url: 'https://hub.example.com',
      apiKey: 'ahub_x',
    });
    expect(mocked.syncRemoteHubProjects).toHaveBeenCalledWith('h1');
  });

  it('reports what the sign-in imported without syncing a second time', async () => {
    mocked.listRemoteHubs.mockResolvedValue({ available: true, hubs: [], reuseCandidates: [] });
    mocked.addRemoteHub.mockResolvedValue({
      hub: HUB,
      replacedKeyRevoke: { status: 'skipped' },
      sync: synced('h1', ['acme', 'beta', 'gamma']),
    });
    const { onHubAdded } = renderDialog();
    await waitFor(() => expect(mocked.listRemoteHubs).toHaveBeenCalled());
    await enterHub('https://hub.example.com');
    fireEvent.click(screen.getByTestId('add-project-hub-continue'));
    fireEvent.click(screen.getByTestId('add-project-sign-in-hub'));
    await waitFor(() =>
      expect(onHubAdded).toHaveBeenCalledWith({
        hubId: 'h1',
        hubUrl: HUB.url,
        added: ['acme', 'beta', 'gamma'],
      }),
    );
    expect(mocked.syncRemoteHubProjects).not.toHaveBeenCalled();
  });

  it("signs in through the Hub's page and loads the projects", async () => {
    mocked.listRemoteHubs.mockResolvedValue({ available: true, hubs: [], reuseCandidates: [] });
    mocked.addRemoteHub.mockResolvedValue({ hub: HUB, replacedKeyRevoke: { status: 'skipped' } });
    const { onHubAdded } = renderDialog();
    await waitFor(() => expect(mocked.listRemoteHubs).toHaveBeenCalled());
    await enterHub('hub.example.com');
    fireEvent.click(screen.getByTestId('add-project-hub-continue'));
    // The API key is a fallback behind a link.
    expect(screen.queryByTestId('add-project-api-key')).toBeNull();
    fireEvent.click(screen.getByTestId('add-project-sign-in-hub'));
    await waitFor(() => expect(onHubAdded).toHaveBeenCalled());
    expect(mocked.addRemoteHub).toHaveBeenCalledWith({
      source: 'login',
      url: 'https://hub.example.com',
    });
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
    expect(mocked.syncRemoteHubProjects).not.toHaveBeenCalled();
  });

  it('shows a sync error and stays open', async () => {
    mocked.syncRemoteHubProjects.mockRejectedValue(new Error('The Hub answered HTTP 500.'));
    const { onHubAdded, onClose } = renderDialog();
    await waitFor(() => expect(mocked.listRemoteHubs).toHaveBeenCalled());
    await enterHub('https://hub.example.com');
    fireEvent.click(screen.getByTestId('add-project-hub-continue'));
    expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 500');
    expect(onHubAdded).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('asks to sign in again when the saved key is rejected, then loads the projects', async () => {
    mocked.syncRemoteHubProjects.mockRejectedValueOnce(
      Object.assign(new Error('rejected'), { code: 'signed_out' }),
    );
    mocked.addRemoteHub.mockResolvedValue({
      hub: { ...HUB, id: 'h1-new' },
      replacedKeyRevoke: { status: 'skipped' },
    });
    const { onHubAdded } = renderDialog();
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
    await waitFor(() => expect(onHubAdded).toHaveBeenCalled());
    expect(mocked.syncRemoteHubProjects).toHaveBeenLastCalledWith('h1-new');
  });

  it('does not report a Hub the person switched away from while it loaded', async () => {
    const HUB_B = { ...HUB, id: 'h2', url: 'https://other.example.com' };
    mocked.listRemoteHubs.mockResolvedValue({
      available: true,
      hubs: [HUB, HUB_B],
      reuseCandidates: [],
    });
    const pending: Record<string, (v: unknown) => void> = {};
    mocked.syncRemoteHubProjects.mockImplementation(
      (id: string) => new Promise((r) => (pending[id] = r)),
    );
    const { onClose } = renderDialog();
    await waitFor(() => expect(mocked.listRemoteHubs).toHaveBeenCalled());
    await enterHub('https://hub.example.com');
    fireEvent.click(screen.getByTestId('add-project-hub-continue'));
    await waitFor(() => expect(pending.h1).toBeDefined());
    fireEvent.change(screen.getByTestId('add-project-hub-url'), {
      target: { value: 'https://other.example.com' },
    });
    // Hub A finishes after the URL changed: the dialog stays on Hub B.
    pending.h1(synced('h1'));
    await new Promise((r) => setTimeout(r, 0));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('add-project-hub-url')).toHaveValue('https://other.example.com');
  });
});

describe('AddProjectDialog opened for a Hub', () => {
  function renderForHub(url: string) {
    const onHubAdded = vi.fn();
    render(
      <AddProjectDialog
        fromHubAvailable
        initialHubUrl={url}
        onHubAdded={onHubAdded}
        onClose={vi.fn()}
      />,
    );
    return onHubAdded;
  }

  it('loads the projects of a Hub with a working sign-in straight away', async () => {
    const onHubAdded = renderForHub(HUB.url);
    await waitFor(() => expect(onHubAdded).toHaveBeenCalled());
    expect(mocked.syncRemoteHubProjects).toHaveBeenCalledWith('h1');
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
    expect(mocked.syncRemoteHubProjects).not.toHaveBeenCalled();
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
        onHubAdded={vi.fn()}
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
        onHubAdded={vi.fn()}
        onClose={vi.fn()}
        {...addProjectDialogChoices({ desktop: false, ...h })}
      />,
    );
    fireEvent.click(screen.getByTestId('add-project-import'));
    expect(h.importProject).toHaveBeenCalledOnce();
  });

  it('offers New project, Open a folder and Add a Hub in the desktop app', () => {
    mocked.listRemoteHubs.mockResolvedValue({ hubs: [], reuseCandidates: [] });
    const h = handlers();
    render(
      <AddProjectDialog
        onHubAdded={vi.fn()}
        onClose={vi.fn()}
        {...addProjectDialogChoices({ desktop: true, ...h })}
      />,
    );
    expect(screen.getByTestId('add-project-from-hub')).toHaveTextContent('Add a Hub');
    expect(screen.queryByTestId('add-project-import')).toBeNull();
    fireEvent.click(screen.getByTestId('add-project-open-folder'));
    expect(h.openFolder).toHaveBeenCalledOnce();
  });
});

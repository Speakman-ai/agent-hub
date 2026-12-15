import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import ProjectSwitcher from './ProjectSwitcher';
import { api, type RemoteHubWire } from '../utils/api';
import {
  applyHubGatewayStatus,
  noteRemoteHubsUpdated,
  resetHubGatewayStatusesForTest,
} from '../utils/hubGatewayStatus';
import { cancelHubSignIn, hubSignInEntries, resetHubSignInsForTest } from '../utils/hubSignIn';
import {
  noteProjectChoice,
  projectChoiceEpoch,
  readPendingHubProject,
  writePendingHubProject,
} from '../utils/startupHubProject';

const projects = [
  { id: 'local', name: 'Local App' },
  {
    id: 'linked',
    name: 'Linked App',
    remoteLink: { gateway: true, hubUrl: 'https://hub.example.com' },
  },
  { id: 'loose', name: 'Loose Ends' },
];

let groups = {
  labels: ['Client'],
  projects: { local: 'Client', linked: 'Client' } as Record<string, string>,
};

beforeEach(() => {
  groups = { labels: ['Client'], projects: { local: 'Client', linked: 'Client' } };
  resetHubGatewayStatusesForTest();
  resetHubSignInsForTest();
  vi.spyOn(api, 'getMyProjectGroups').mockImplementation(async () => groups);
  vi.spyOn(api, 'listHubGatewayProjects').mockResolvedValue({ projects: [] });
  vi.spyOn(api, 'listRemoteHubs').mockResolvedValue({
    available: true,
    hubs: [],
    reuseCandidates: [],
  });
  vi.spyOn(api, 'putMyProjectGroups').mockImplementation(async (body: any) => {
    if ('projectId' in body) {
      const next = { ...groups.projects };
      if (body.label) next[body.projectId] = body.label;
      else delete next[body.projectId];
      const used = new Set(Object.values(next));
      groups = {
        labels: [...groups.labels, ...[...used].filter((l) => !groups.labels.includes(l))].filter(
          (l) => used.has(l),
        ),
        projects: next,
      };
    } else {
      groups = { ...groups, labels: body.labels };
    }
    return groups;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function open(props: Partial<Parameters<typeof ProjectSwitcher>[0]> = {}) {
  const onSelect = vi.fn();
  render(
    <ProjectSwitcher
      projects={projects}
      activeProjectId="local"
      onSelect={onSelect}
      desktopLocal={false}
      currentHost="hub.acme.io"
      {...props}
    />,
  );
  fireEvent.click(screen.getByTestId('project-switcher'));
  return { onSelect };
}

describe('ProjectSwitcher', () => {
  it('groups projects by label with Ungrouped last', async () => {
    open();
    const client = await screen.findByTestId('project-switcher-group-Client');
    expect(within(client).getByText('Local App')).toBeInTheDocument();
    expect(within(client).getByText('Linked App')).toBeInTheDocument();
    const ungrouped = screen.getByTestId('project-switcher-group-ungrouped');
    expect(within(ungrouped).getByText('Ungrouped')).toBeInTheDocument();
    expect(within(ungrouped).getByText('Loose Ends')).toBeInTheDocument();
    expect(
      client.compareDocumentPosition(ungrouped) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('filters by search and switches to the chosen project', async () => {
    const { onSelect } = open();
    await screen.findByTestId('project-switcher-group-Client');
    fireEvent.change(screen.getByTestId('project-switcher-search'), { target: { value: 'loose' } });
    expect(screen.queryByTestId('project-switcher-row-local')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('project-switcher-option-loose'));
    expect(onSelect).toHaveBeenCalledWith('loose');
    expect(screen.queryByTestId('project-switcher-menu')).not.toBeInTheDocument();
  });

  it('shows empty and no-match states', async () => {
    const view = render(
      <ProjectSwitcher projects={[]} activeProjectId={null} onSelect={vi.fn()} desktopLocal />,
    );
    fireEvent.click(screen.getByTestId('project-switcher'));
    expect(screen.getByTestId('project-switcher-empty')).toHaveTextContent('No projects yet.');
    view.unmount();
    open();
    fireEvent.change(screen.getByTestId('project-switcher-search'), { target: { value: 'zzz' } });
    expect(screen.getByTestId('project-switcher-no-match')).toBeInTheDocument();
  });

  it('moves a project within its group from the row menu', async () => {
    const onReorder = vi.fn();
    open({ onReorder });
    await screen.findByTestId('project-switcher-group-Client');
    fireEvent.click(screen.getByTestId('project-switcher-row-menu-local'));
    expect(screen.queryByTestId('project-switcher-move-up')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('project-switcher-move-down'));
    expect(onReorder).toHaveBeenCalledWith(['linked', 'local', 'loose']);
    // Loose Ends is alone in Ungrouped, so it has nowhere to move.
    fireEvent.click(screen.getByTestId('project-switcher-row-menu-loose'));
    expect(screen.queryByTestId('project-switcher-move-up')).not.toBeInTheDocument();
    expect(screen.queryByTestId('project-switcher-move-down')).not.toBeInTheDocument();
  });

  it('sets, renames and clears a group from the row menu', async () => {
    open();
    await screen.findByTestId('project-switcher-group-Client');

    fireEvent.click(screen.getByTestId('project-switcher-row-menu-loose'));
    fireEvent.click(screen.getByTestId('project-switcher-set-group'));
    fireEvent.change(screen.getByTestId('project-switcher-group-input'), {
      target: { value: 'Side' },
    });
    fireEvent.click(screen.getByTestId('project-switcher-group-save'));
    expect(await screen.findByTestId('project-switcher-group-Side')).toHaveTextContent(
      'Loose Ends',
    );
    expect(api.putMyProjectGroups).toHaveBeenCalledWith({ projectId: 'loose', label: 'Side' });

    fireEvent.click(screen.getByTestId('project-switcher-row-menu-local'));
    fireEvent.click(screen.getByTestId('project-switcher-rename-group'));
    fireEvent.change(screen.getByTestId('project-switcher-group-input'), {
      target: { value: 'Clients' },
    });
    fireEvent.click(screen.getByTestId('project-switcher-group-save'));
    const renamed = await screen.findByTestId('project-switcher-group-Clients');
    expect(within(renamed).getByText('Local App')).toBeInTheDocument();
    expect(within(renamed).getByText('Linked App')).toBeInTheDocument();
    expect(screen.queryByTestId('project-switcher-group-Client')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('project-switcher-row-menu-loose'));
    fireEvent.click(screen.getByTestId('project-switcher-clear-group'));
    await waitFor(() =>
      expect(screen.queryByTestId('project-switcher-group-Side')).not.toBeInTheDocument(),
    );
    expect(
      within(screen.getByTestId('project-switcher-group-ungrouped')).getByText('Loose Ends'),
    ).toBeInTheDocument();
  });

  it('applies a removal made during a rename after it, so the project stays ungrouped', async () => {
    const realPut = (api.putMyProjectGroups as any).getMockImplementation();
    const held: Array<() => void> = [];
    vi.mocked(api.putMyProjectGroups).mockImplementation(
      (body: any) =>
        new Promise((resolve) => {
          held.push(() => resolve(realPut(body)));
        }),
    );
    const release = async () => {
      while (held.length) {
        await act(async () => {
          held.shift()!();
          await new Promise((r) => setTimeout(r, 0));
        });
      }
    };
    open();
    await screen.findByTestId('project-switcher-group-Client');

    fireEvent.click(screen.getByTestId('project-switcher-row-menu-local'));
    fireEvent.click(screen.getByTestId('project-switcher-rename-group'));
    fireEvent.change(screen.getByTestId('project-switcher-group-input'), {
      target: { value: 'Clients' },
    });
    fireEvent.click(screen.getByTestId('project-switcher-group-save'));
    fireEvent.click(screen.getByTestId('project-switcher-row-menu-linked'));
    fireEvent.click(screen.getByTestId('project-switcher-clear-group'));

    await release();
    await release();
    await waitFor(() =>
      expect(screen.getByTestId('project-switcher-group-Clients')).toBeInTheDocument(),
    );
    const clients = screen.getByTestId('project-switcher-group-Clients');
    expect(within(clients).getByText('Local App')).toBeInTheDocument();
    expect(within(clients).queryByText('Linked App')).not.toBeInTheDocument();
    expect(
      within(screen.getByTestId('project-switcher-group-ungrouped')).getByText('Linked App'),
    ).toBeInTheDocument();
    expect(vi.mocked(api.putMyProjectGroups).mock.calls.at(-1)?.[0]).toEqual({
      projectId: 'linked',
      label: null,
    });
  });

  it('shows the part of a rename that landed when a later request fails', async () => {
    const realPut = (api.putMyProjectGroups as any).getMockImplementation();
    vi.mocked(api.putMyProjectGroups).mockImplementation(async (body: any) => {
      if ('projectId' in body && body.projectId === 'linked') throw new Error('Save failed');
      return realPut(body);
    });
    open();
    await screen.findByTestId('project-switcher-group-Client');
    fireEvent.click(screen.getByTestId('project-switcher-row-menu-local'));
    fireEvent.click(screen.getByTestId('project-switcher-rename-group'));
    fireEvent.change(screen.getByTestId('project-switcher-group-input'), {
      target: { value: 'Clients' },
    });
    fireEvent.click(screen.getByTestId('project-switcher-group-save'));

    const renamed = await screen.findByTestId('project-switcher-group-Clients');
    expect(within(renamed).getByText('Local App')).toBeInTheDocument();
    expect(
      within(screen.getByTestId('project-switcher-group-Client')).getByText('Linked App'),
    ).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Save failed');
  });

  it('opens Add project from the bottom of the list', () => {
    const onAddProject = vi.fn();
    open({ onAddProject });
    fireEvent.click(screen.getByTestId('project-switcher-add'));
    expect(onAddProject).toHaveBeenCalledOnce();
  });

  it('labels every project with the Hub host on the web', async () => {
    open({ desktopLocal: false, currentHost: 'hub.acme.io' });
    await screen.findByTestId('project-switcher-group-Client');
    expect(screen.getByTestId('project-switcher-place-local')).toHaveTextContent('hub.acme.io');
    expect(screen.getByTestId('project-switcher-place-linked')).toHaveTextContent('hub.acme.io');
    expect(api.listHubGatewayProjects).not.toHaveBeenCalled();
    expect(api.listRemoteHubs).not.toHaveBeenCalled();
    expect(screen.queryByTestId('project-switcher-section-local')).not.toBeInTheDocument();
  });
});

const HUB = 'https://hub.acme-corp.dev';
const OTHER = 'https://other-hub.io';

function hubWire(id: string, url: string, status: RemoteHubWire['status']): RemoteHubWire {
  return {
    id,
    url,
    label: '',
    keyId: null,
    keyPrefix: '',
    mintedByUs: true,
    user: null,
    addedAt: '2026-12-01T00:00:00Z',
    lastVerifiedAt: null,
    status,
    statusMessage: null,
  };
}

const desktopProjects = [
  { id: 'my-scripts', name: 'my-scripts' },
  { id: 'site-redo', name: 'site-redo' },
  { id: 'agent-hub', name: 'agent-hub', remoteLink: { gateway: true, hubId: 'h1', hubUrl: HUB } },
  { id: 'billing', name: 'billing', remoteLink: { gateway: true, hubId: 'h1', hubUrl: HUB } },
  { id: 'infra', name: 'infra', remoteLink: { gateway: true, hubId: 'h2', hubUrl: OTHER } },
];

describe('ProjectSwitcher in the desktop app', () => {
  let savedHubs: RemoteHubWire[];

  beforeEach(() => {
    groups = { labels: [], projects: {} };
    savedHubs = [
      hubWire('h1', HUB, 'ok'),
      hubWire('h2', OTHER, 'signed_out'),
      hubWire('h3', 'https://empty.io', 'ok'),
    ];
    vi.mocked(api.listRemoteHubs).mockImplementation(async () => ({
      available: true,
      hubs: savedHubs,
      reuseCandidates: [],
    }));
  });

  function openDesktop(props: Partial<Parameters<typeof ProjectSwitcher>[0]> = {}) {
    return open({ projects: desktopProjects, desktopLocal: true, ...props });
  }

  it('lists Local first, then each Hub with its sign-in state', async () => {
    openDesktop();
    const signedOut = await screen.findByTestId(`project-switcher-hub-sign-in-${OTHER}`);
    const sections = screen
      .getAllByTestId(/^project-switcher-section-/)
      .filter((el) => !el.dataset.testid?.includes('header'))
      .map((el) => el.dataset.testid);
    expect(sections).toEqual([
      'project-switcher-section-local',
      `project-switcher-section-${HUB}`,
      `project-switcher-section-${OTHER}`,
      'project-switcher-section-https://empty.io',
    ]);
    const local = screen.getByTestId('project-switcher-section-local');
    expect(within(local).getByText('Local')).toBeInTheDocument();
    expect(within(local).getByText('my-scripts')).toBeInTheDocument();
    expect(within(local).getByText('site-redo')).toBeInTheDocument();

    const hub = screen.getByTestId(`project-switcher-section-${HUB}`);
    expect(within(hub).getByText('hub.acme-corp.dev')).toBeInTheDocument();
    expect(screen.getByTestId(`project-switcher-hub-status-${HUB}`)).toHaveTextContent('Signed in');
    expect(within(hub).getByText('billing')).toBeInTheDocument();
    expect(screen.queryByTestId('project-switcher-marker-billing')).not.toBeInTheDocument();

    // Signed-out Hub: Sign in on the header, its project still listed and marked.
    expect(signedOut).toHaveTextContent('Sign in');
    expect(screen.getByTestId('project-switcher-row-infra')).toHaveAttribute(
      'data-unavailable',
      'signed_out',
    );
    expect(screen.getByTestId('project-switcher-marker-infra')).toHaveTextContent('Needs login');
  });

  it('signs in from the Hub header and clears the needs-login marker', async () => {
    let finish: (value: { hub: RemoteHubWire; replacedKeyRevoke: any }) => void = () => {};
    vi.spyOn(api, 'addRemoteHub').mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    openDesktop();
    fireEvent.click(await screen.findByTestId(`project-switcher-hub-sign-in-${OTHER}`));
    expect(api.addRemoteHub).toHaveBeenCalledWith({ source: 'login', url: OTHER });
    expect(screen.getByTestId(`project-switcher-hub-sign-in-${OTHER}`)).toHaveTextContent(
      'Signing in',
    );

    savedHubs = savedHubs.map((h) => (h.id === 'h2' ? { ...h, status: 'ok' } : h));
    await act(async () => {
      finish({ hub: savedHubs[1], replacedKeyRevoke: null });
    });
    await waitFor(() =>
      expect(screen.getByTestId(`project-switcher-hub-status-${OTHER}`)).toHaveTextContent(
        'Signed in',
      ),
    );
    expect(screen.queryByTestId('project-switcher-marker-infra')).not.toBeInTheDocument();
    expect(screen.getByTestId('project-switcher-row-infra')).not.toHaveAttribute(
      'data-unavailable',
    );
  });

  it('keeps the saved label and shows the new sign-in even when the refresh fails', async () => {
    savedHubs = savedHubs.map((h) => (h.id === 'h2' ? { ...h, label: 'Infra Hub' } : h));
    const fresh = { ...hubWire('h2-new', OTHER, 'ok'), label: 'Infra Hub' };
    vi.spyOn(api, 'addRemoteHub').mockResolvedValue({ hub: fresh, replacedKeyRevoke: null as any });
    openDesktop();
    fireEvent.click(await screen.findByTestId(`project-switcher-hub-sign-in-${OTHER}`));
    expect(api.addRemoteHub).toHaveBeenCalledWith({
      source: 'login',
      url: OTHER,
      label: 'Infra Hub',
    });
    vi.mocked(api.listRemoteHubs).mockRejectedValue(new Error('offline'));
    await waitFor(() =>
      expect(screen.getByTestId(`project-switcher-hub-status-${OTHER}`)).toHaveTextContent(
        'Signed in',
      ),
    );
    expect(screen.queryByTestId('project-switcher-marker-infra')).not.toBeInTheDocument();
    const section = screen.getByTestId(`project-switcher-section-${OTHER}`);
    expect(within(section).getByText('Infra Hub')).toBeInTheDocument();
    // The replaced record keeps its place, ahead of the empty Hub.
    expect(
      section.compareDocumentPosition(
        screen.getByTestId('project-switcher-section-https://empty.io'),
      ) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('signs in before opening a project of a signed-out Hub', async () => {
    let finish: (value: { hub: RemoteHubWire; replacedKeyRevoke: any }) => void = () => {};
    vi.spyOn(api, 'addRemoteHub').mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    writePendingHubProject('billing');
    const epoch = projectChoiceEpoch();
    const { onSelect } = openDesktop();
    fireEvent.click(await screen.findByTestId('project-switcher-marker-infra'));
    expect(api.addRemoteHub).toHaveBeenCalledWith({ source: 'login', url: OTHER });
    // Picking it is already a choice: the launch's pending project and any
    // queued open are void while the login runs.
    expect(readPendingHubProject()).toBeNull();
    expect(projectChoiceEpoch()).toBeGreaterThan(epoch);
    expect(hubSignInEntries()).toMatchObject([{ key: OTHER, prompt: true, phase: 'signing_in' }]);
    expect(onSelect).not.toHaveBeenCalled();

    savedHubs = savedHubs.map((h) => (h.id === 'h2' ? { ...h, status: 'ok' } : h));
    await act(async () => {
      finish({ hub: savedHubs[1], replacedKeyRevoke: null });
    });
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith('infra', { afterSignIn: true }));
  });

  it('does not open the project after its login when another project opened meanwhile', async () => {
    let finish: (value: { hub: RemoteHubWire; replacedKeyRevoke: any }) => void = () => {};
    vi.spyOn(api, 'addRemoteHub').mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { onSelect } = openDesktop();
    fireEvent.click(await screen.findByTestId('project-switcher-marker-infra'));
    // A notification opens another project while the login window is open.
    act(() => noteProjectChoice());
    savedHubs = savedHubs.map((h) => (h.id === 'h2' ? { ...h, status: 'ok' } : h));
    await act(async () => {
      finish({ hub: savedHubs[1], replacedKeyRevoke: null });
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('keeps the current project when the sign-in is cancelled', async () => {
    vi.spyOn(api, 'addRemoteHub').mockImplementation(() => new Promise(() => {}));
    const { onSelect } = openDesktop();
    fireEvent.click(await screen.findByTestId('project-switcher-marker-infra'));
    await act(async () => {
      cancelHubSignIn(OTHER);
    });
    expect(hubSignInEntries()).toEqual([]);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('picks up a sign-in change the server announces', async () => {
    openDesktop();
    await screen.findByTestId('project-switcher-marker-infra');
    savedHubs = savedHubs.map((h) => (h.id === 'h2' ? { ...h, status: 'ok' } : h));
    act(() => noteRemoteHubsUpdated());
    await waitFor(() =>
      expect(screen.queryByTestId('project-switcher-marker-infra')).not.toBeInTheDocument(),
    );
  });

  it('marks projects of an offline Hub', async () => {
    openDesktop();
    await screen.findByTestId(`project-switcher-hub-status-${HUB}`);
    act(() => {
      applyHubGatewayStatus('agent-hub', 'offline');
      applyHubGatewayStatus('billing', 'offline');
    });
    await waitFor(() =>
      expect(screen.getByTestId(`project-switcher-hub-status-${HUB}`)).toHaveTextContent('Offline'),
    );
    expect(screen.getByTestId('project-switcher-marker-billing')).toHaveTextContent('Offline');
    expect(screen.getByTestId('project-switcher-row-agent-hub')).toHaveAttribute(
      'data-unavailable',
      'offline',
    );
  });

  it('offers Load projects from this Hub on a signed-in Hub with no projects', async () => {
    const onAddFromHub = vi.fn();
    openDesktop({ onAddFromHub });
    fireEvent.click(await screen.findByTestId('project-switcher-hub-add-https://empty.io'));
    expect(onAddFromHub).toHaveBeenCalledWith('https://empty.io');
    expect(screen.queryByTestId('project-switcher-menu')).not.toBeInTheDocument();
  });

  it('searches across sections', async () => {
    openDesktop();
    await screen.findByTestId('project-switcher-marker-infra');
    fireEvent.change(screen.getByTestId('project-switcher-search'), { target: { value: 'in' } });
    expect(screen.queryByTestId('project-switcher-section-local')).not.toBeInTheDocument();
    expect(screen.queryByTestId(`project-switcher-section-${HUB}`)).toBeInTheDocument();
    expect(screen.getByText('billing')).toBeInTheDocument();
    expect(screen.queryByText('agent-hub')).not.toBeInTheDocument();
    expect(screen.getByText('infra')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('project-switcher-search'), { target: { value: 'zzz' } });
    expect(screen.getByTestId('project-switcher-no-match')).toBeInTheDocument();
  });

  it('moves a project only within its section', async () => {
    const onReorder = vi.fn();
    openDesktop({ onReorder });
    await screen.findByTestId(`project-switcher-hub-status-${HUB}`);
    // site-redo is last in Local; agent-hub, the next project overall, is on a Hub.
    fireEvent.click(screen.getByTestId('project-switcher-row-menu-site-redo'));
    expect(screen.queryByTestId('project-switcher-move-down')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('project-switcher-move-up'));
    expect(onReorder).toHaveBeenCalledWith([
      'site-redo',
      'my-scripts',
      'agent-hub',
      'billing',
      'infra',
    ]);
  });
});

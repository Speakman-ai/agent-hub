import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import ProjectSwitcher from './ProjectSwitcher';
import { api } from '../utils/api';
import { applyHubGatewayStatus, resetHubGatewayStatusesForTest } from '../utils/hubGatewayStatus';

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
  vi.spyOn(api, 'getMyProjectGroups').mockImplementation(async () => groups);
  vi.spyOn(api, 'listHubGatewayProjects').mockResolvedValue({ projects: [] });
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
      desktopLocal
      currentHost="localhost:3051"
      {...props}
    />,
  );
  fireEvent.click(screen.getByTestId('project-switcher'));
  return { onSelect };
}

describe('ProjectSwitcher', () => {
  it('groups local and Hub projects by label with Ungrouped last', async () => {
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
    expect(screen.getByTestId('project-switcher-place-local')).toHaveTextContent('This computer');
    expect(screen.getByTestId('project-switcher-place-linked')).toHaveTextContent(
      'hub.example.com',
    );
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

  it('greys offline and signed-out Hub projects and offers Sign in again', async () => {
    const onSignInAgain = vi.fn();
    open({ onSignInAgain });
    await screen.findByTestId('project-switcher-group-Client');
    applyHubGatewayStatus('linked', 'offline');
    await waitFor(() =>
      expect(screen.getByTestId('project-switcher-row-linked')).toHaveAttribute(
        'data-unavailable',
        'offline',
      ),
    );
    expect(screen.getByTestId('project-switcher-place-linked')).toHaveTextContent(
      'hub.example.com is offline',
    );
    expect(screen.getByTestId('project-switcher-sign-in-linked')).toHaveTextContent(
      'Sign in again',
    );

    applyHubGatewayStatus('linked', 'signed_out');
    await waitFor(() =>
      expect(screen.getByTestId('project-switcher-row-linked')).toHaveAttribute(
        'data-unavailable',
        'signed_out',
      ),
    );
    fireEvent.click(screen.getByTestId('project-switcher-sign-in-linked'));
    expect(onSignInAgain).toHaveBeenCalledWith(expect.objectContaining({ id: 'linked' }));
    expect(screen.queryByTestId('project-switcher-row-local')).not.toBeInTheDocument();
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
  });
});

import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { projectDestinationGroups } from '@shared/utils/projectDestinations';
import SidebarProjectPages, { type SidebarProjectPagesModel } from './SidebarProjectPages';

const project = {
  id: 'p1',
  gitHost: 'agenthub',
  githubRepo: 'acme/alpha',
  awsEnabled: true,
  infraEnabled: true,
  agents: [{ role: 'lead' }, { role: 'reviewer' }],
};

function pages(overrides: Partial<SidebarProjectPagesModel> = {}): SidebarProjectPagesModel {
  return {
    projectId: 'p1',
    groups: projectDestinationGroups(project, project.agents, { omit: ['board', 'epics'] }),
    isActive: () => false,
    badge: (entry) => (entry.key === 'pulls' ? { count: 3, tone: 'blue' } : null),
    onOpen: vi.fn(),
    ...overrides,
  };
}

const expandAll = () => {
  for (const key of ['git', 'planning', 'support', 'ai', 'settings']) {
    const toggle = screen.getByTestId(`sidebar-nav-group-${key}`);
    if (toggle.getAttribute('aria-expanded') === 'false') fireEvent.click(toggle);
  }
};

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

describe('SidebarProjectPages', () => {
  it('lists every project page outside the view switch, grouped', () => {
    render(<SidebarProjectPages pages={pages()} />);
    expandAll();
    const labels = screen
      .getAllByTestId(/^sidebar-page-/)
      .map((item) => item.firstChild?.textContent);
    expect(labels).toEqual([
      'Repository',
      'Pulls',
      'Deployments',
      'QA',
      'Stats',
      'Notes',
      'Customer Issues',
      'Logs',
      'Signals',
      'RUM',
      'Replays',
      'AWS',
      'Infrastructure',
      'Security',
      'Reviewer',
      'Agents',
      'Background Agents',
      'Skills',
      'Wiki',
      'Project Configuration',
      'Finalize CI',
      'Previews',
    ]);
    expect(within(screen.getByTestId('sidebar-page-pulls')).getByText('3')).toBeInTheDocument();
  });

  it('opens a page and marks the open one, keeping its group expanded', () => {
    const onOpen = vi.fn();
    render(
      <SidebarProjectPages pages={pages({ onOpen, isActive: (entry) => entry.key === 'wiki' })} />,
    );
    expect(screen.getByTestId('sidebar-nav-group-ai')).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('sidebar-page-wiki')).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByTestId('sidebar-page-qa')).toBeNull();
    fireEvent.click(screen.getByTestId('sidebar-nav-group-planning'));
    fireEvent.click(screen.getByTestId('sidebar-page-qa'));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ key: 'qa' }));
  });

  it('remembers which groups were opened', () => {
    const first = render(<SidebarProjectPages pages={pages()} />);
    fireEvent.click(screen.getByTestId('sidebar-nav-group-planning'));
    first.unmount();
    render(<SidebarProjectPages pages={pages()} />);
    expect(screen.getByTestId('sidebar-nav-group-planning')).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(screen.getByTestId('sidebar-page-notes')).toBeInTheDocument();
  });

  it('shows pages with a badge above the groups until their group is expanded', () => {
    render(<SidebarProjectPages pages={pages()} />);
    const pinned = screen.getByTestId('sidebar-pinned-pages');
    expect(within(pinned).getByTestId('sidebar-page-pulls')).toHaveTextContent('3');
    expect(screen.getByTestId('sidebar-nav-group-git')).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(screen.getByTestId('sidebar-nav-group-git'));
    expect(screen.queryByTestId('sidebar-pinned-pages')).toBeNull();
    expect(screen.getAllByTestId('sidebar-page-pulls')).toHaveLength(1);
    expect(
      within(screen.getByRole('group', { name: 'Git' })).getByTestId('sidebar-page-pulls'),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('sidebar-nav-group-git'));
    expect(
      within(screen.getByTestId('sidebar-pinned-pages')).getByTestId('sidebar-page-pulls'),
    ).toBeInTheDocument();
  });

  it('does not pin pages whose badge count is zero', () => {
    render(<SidebarProjectPages pages={pages({ badge: () => ({ count: 0, tone: 'red' }) })} />);
    expect(screen.queryByTestId('sidebar-pinned-pages')).toBeNull();
  });
});

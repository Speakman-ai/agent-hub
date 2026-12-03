import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import HubPanelShell, { HubPanelFrame } from './HubPanelShell';
import { panelTabForView, panelViewForTab, type PanelTab } from '../utils/navigation';

afterEach(cleanup);

const ORIGIN = 'https://hub.test';

function renderShell(children: React.ReactNode = null) {
  const onSelectTab = vi.fn();
  const onOpenLink = vi.fn();
  render(
    <HubPanelShell
      projectId="p"
      sessionName="Fix login"
      activeTab="chat"
      onSelectTab={onSelectTab}
      onOpenLink={onOpenLink}
      origin={ORIGIN}
    >
      {children}
    </HubPanelShell>,
  );
  return { onSelectTab, onOpenLink };
}

/** Drives the shell the way App does: the tab picks the view, the view picks the tab. */
function StatefulPanel() {
  const [view, setView] = useState('chat');
  return (
    <HubPanelShell
      projectId="p"
      sessionName="Fix login"
      activeTab={panelTabForView(view)}
      onSelectTab={(tab: PanelTab) => setView(panelViewForTab(tab, 'p', 'e1'))}
      onOpenLink={(target) => setView(panelViewForTab(target.tab, target.projectId, 'e1'))}
      origin={ORIGIN}
    >
      <div data-testid="view">{view}</div>
      <a href="/projects/p/board?card=c1">card link</a>
    </HubPanelShell>
  );
}

describe('HubPanelShell', () => {
  it('shows the session name and four tabs with Chat selected', () => {
    renderShell();
    expect(screen.getByTestId('hub-panel-session-name').textContent).toBe('Fix login');
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual(['Chat', 'Board', 'Epic', 'Wiki']);
    expect(screen.getByTestId('hub-panel-tab-chat').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('hub-panel-tab-board').getAttribute('aria-selected')).toBe('false');
  });

  it('reports tab clicks', () => {
    const { onSelectTab } = renderShell();
    fireEvent.click(screen.getByTestId('hub-panel-tab-board'));
    fireEvent.click(screen.getByTestId('hub-panel-tab-wiki'));
    expect(onSelectTab.mock.calls.map((c) => c[0])).toEqual(['board', 'wiki']);
  });

  it('switches views as tabs are clicked', () => {
    render(<StatefulPanel />);
    fireEvent.click(screen.getByTestId('hub-panel-tab-epic'));
    expect(screen.getByTestId('view').textContent).toBe('epic:p:e1');
    expect(screen.getByTestId('hub-panel-tab-epic').getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByTestId('hub-panel-tab-chat'));
    expect(screen.getByTestId('view').textContent).toBe('chat');
  });

  it('keeps card, epic and wiki links in the panel', () => {
    const { onOpenLink } = renderShell(
      <div>
        <a href="https://hub.test/projects/p/board?card=c1" target="_blank" rel="noreferrer">
          card
        </a>
        <a href="/#/epic%3Ap%3Ae1">
          <span>epic</span>
        </a>
        <a href="/projects/p/wiki/setup">wiki</a>
      </div>,
    );
    const card = fireEvent.click(screen.getByText('card'));
    fireEvent.click(screen.getByText('epic'));
    fireEvent.click(screen.getByText('wiki'));
    // fireEvent returns false when the default (opening the link) was prevented.
    expect(card).toBe(false);
    expect(onOpenLink.mock.calls.map((c) => c[0])).toEqual([
      { tab: 'board', projectId: 'p', cardId: 'c1' },
      { tab: 'epic', projectId: 'p', epicId: 'e1' },
      { tab: 'wiki', projectId: 'p', slug: 'setup' },
    ]);
  });

  it('moves to the Board tab when a card link is clicked', () => {
    render(<StatefulPanel />);
    fireEvent.click(screen.getByText('card link'));
    expect(screen.getByTestId('view').textContent).toBe('kanban:p');
    expect(screen.getByTestId('hub-panel-tab-board').getAttribute('aria-selected')).toBe('true');
  });

  it('lets external links and modified clicks through', () => {
    const { onOpenLink } = renderShell(
      <div>
        <a href="https://github.com/a/b/pull/1">pr</a>
        <a href="/projects/p/board?card=c1">card</a>
      </div>,
    );
    expect(fireEvent.click(screen.getByText('pr'))).toBe(true);
    expect(fireEvent.click(screen.getByText('card'), { metaKey: true })).toBe(true);
    expect(onOpenLink).not.toHaveBeenCalled();
  });
});

describe('HubPanelFrame', () => {
  it('renders the plain column without a panel', () => {
    render(
      <HubPanelFrame panel={null}>
        <div data-testid="content" />
      </HubPanelFrame>,
    );
    expect(screen.getByTestId('content')).toBeTruthy();
    expect(screen.queryByTestId('hub-panel')).toBeNull();
  });
});

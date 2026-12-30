import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import EpicScopeHeader from './EpicScopeHeader';
import { ActiveTaskSessionsProvider } from '../ActiveTaskSessionsContext';

const epic = { id: 'e1', name: 'Checkout', manager_session_id: 's1', manager_agent_id: 'lead' };

describe('EpicScopeHeader manager link', () => {
  it('opens the epic manager thread', () => {
    const onOpenManager = vi.fn();
    render(
      <EpicScopeHeader
        epic={epic}
        phases={[]}
        tickets={[]}
        columns={[]}
        onOpenManager={onOpenManager}
      />,
    );
    fireEvent.click(screen.getByTestId('epic-open-manager'));
    expect(onOpenManager).toHaveBeenCalledTimes(1);
  });

  it('shows no link before the epic has a manager', () => {
    render(
      <EpicScopeHeader
        epic={{ id: 'e1', name: 'Checkout' }}
        phases={[]}
        tickets={[]}
        columns={[]}
      />,
    );
    expect(screen.queryByTestId('epic-open-manager')).toBeNull();
  });
});

describe('EpicScopeHeader Planning pause', () => {
  it('offers Pause (Planning) while the manager is orchestrating', () => {
    const onPausePlanning = vi.fn();
    render(
      <EpicScopeHeader
        epic={{ ...epic, manager_state: 'orchestrating' }}
        phases={[]}
        tickets={[]}
        columns={[]}
        onPausePlanning={onPausePlanning}
      />,
    );
    fireEvent.click(screen.getByTestId('epic-pause-planning'));
    expect(onPausePlanning).toHaveBeenCalledTimes(1);
  });

  it('hides it when the epic is already planning or has no manager', () => {
    for (const state of ['planning', 'none']) {
      const { unmount } = render(
        <EpicScopeHeader
          epic={{ ...epic, manager_state: state }}
          phases={[]}
          tickets={[]}
          columns={[]}
          onPausePlanning={vi.fn()}
        />,
      );
      expect(screen.queryByTestId('epic-pause-planning')).toBeNull();
      unmount();
    }
  });
});

describe('EpicScopeHeader working spinner', () => {
  const tickets = [{ id: 'c1', epic_id: 'e1', session_id: 'w1' }];

  it('spins while a ticket session in the epic is running', () => {
    render(
      <ActiveTaskSessionsProvider value={{ w1: { messageId: 'm' } }}>
        <EpicScopeHeader
          epic={{ id: 'e1', name: 'Checkout' }}
          phases={[]}
          tickets={tickets}
          columns={[]}
        />
      </ActiveTaskSessionsProvider>,
    );
    expect(screen.getByTestId('epic-working-e1')).toBeTruthy();
  });

  it('shows nothing when no session in the epic is running', () => {
    render(
      <ActiveTaskSessionsProvider value={{ other: {} }}>
        <EpicScopeHeader
          epic={{ id: 'e1', name: 'Checkout' }}
          phases={[]}
          tickets={tickets}
          columns={[]}
        />
      </ActiveTaskSessionsProvider>,
    );
    expect(screen.queryByTestId('epic-working-e1')).toBeNull();
  });
});

describe('EpicScopeHeader machine target', () => {
  it('says where workers run and why dispatch waits', () => {
    render(
      <EpicScopeHeader
        epic={{
          id: 'e1',
          name: 'Checkout',
          run_target_machine_id: 'mac-1',
          run_target_machine_name: 'Ana Mac',
          run_target_wait: 'Waiting for Ana Mac: it is offline.',
        }}
        phases={[]}
        tickets={[]}
        columns={[]}
      />,
    );
    expect(screen.getByTestId('epic-runs-on')).toHaveTextContent('Workers run on Ana Mac');
    expect(screen.getByTestId('epic-dispatch-waiting')).toHaveTextContent(
      'Waiting for Ana Mac: it is offline.',
    );
  });
});

describe('EpicScopeHeader starter', () => {
  const show = (over: object) =>
    render(<EpicScopeHeader epic={{ ...epic, ...over }} phases={[]} tickets={[]} columns={[]} />);

  it('names the agent that started the epic', () => {
    show({ started_by: { agent: { id: 'a', name: 'Dev' }, person: null } });
    expect(screen.getByTestId('epic-started-by').textContent).toBe('Started by Dev (agent)');
  });

  it('shows nothing when the server names nobody', () => {
    show({});
    expect(screen.queryByTestId('epic-started-by')).toBeNull();
  });
});

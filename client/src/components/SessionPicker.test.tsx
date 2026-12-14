import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SessionPickList, sortSessionsForPicker } from './SessionPicker';
import { isLocalLinkedSession } from '../utils/sessionDerivedState';

describe('SessionPickList local badge', () => {
  it('marks local sessions and leaves Hub sessions unmarked', () => {
    render(
      <SessionPickList
        activeSessionId={null}
        onSelect={vi.fn()}
        sessions={[
          { id: 'loc', name: 'On this computer', agentName: 'website Dev', local: true },
          { id: 'hub', name: 'On the Hub', agentName: 'Website Dev' },
        ]}
      />,
    );
    expect(screen.getByTestId('session-pick-local-loc')).toHaveTextContent('Local');
    expect(screen.queryByTestId('session-pick-local-hub')).toBeNull();
  });

  it('shows one Local badge for a local session that also names a runner', () => {
    render(
      <SessionPickList
        activeSessionId={null}
        onSelect={vi.fn()}
        sessions={[{ id: 'loc', name: 'Both', runner_kind: 'desktop', local: true }]}
      />,
    );
    expect(screen.getAllByText('Local')).toHaveLength(1);
  });

  it('uses the sidebar rule for which rows are local', () => {
    const project = {
      remoteLink: { gateway: true },
      agents: [{ id: 'dev', local: true }, { id: 'hub~h~dev' }],
    };
    expect(isLocalLinkedSession({ agent_id: 'dev' }, project, true)).toBe(true);
    expect(isLocalLinkedSession({ agent_id: 'hub~h~dev' }, project, true)).toBe(false);
    expect(isLocalLinkedSession({ agent_id: 'dev' }, project, false)).toBe(false);
  });
});

describe('sortSessionsForPicker runner copies', () => {
  const copy = {
    id: 'c1',
    name: 'Cloud session',
    agent_id: 'agent-hub-dev',
    hub_runner_session: true,
  };
  const hubRow = {
    id: 'c1',
    name: 'Fix the wiki lookup',
    agent_id: 'hub~0123456789ab~agent-hub-dev',
    hub_runner_session: true,
  };
  const localRow = { id: 'l1', name: 'Local work', agent_id: 'agent-hub-dev' };

  it("drops this computer's runner copy and keeps the Hub row's real name", () => {
    const rows = sortSessionsForPicker([copy, localRow, hubRow]);
    expect(rows.map((r) => r.name).sort()).toEqual(['Fix the wiki lookup', 'Local work']);
  });

  it('drops a runner copy whose Hub row is not loaded', () => {
    expect(sortSessionsForPicker([copy, localRow]).map((r) => r.id)).toEqual(['l1']);
  });

  it('keeps the runner copy when it is the session in view', () => {
    expect(
      sortSessionsForPicker([copy, localRow], 'c1')
        .map((r) => r.id)
        .sort(),
    ).toEqual(['c1', 'l1']);
  });

  it('does not list Cloud session rows in the pick list', () => {
    render(
      <SessionPickList sessions={[copy, localRow]} activeSessionId={null} onSelect={vi.fn()} />,
    );
    expect(screen.queryByText('Cloud session')).not.toBeInTheDocument();
    expect(screen.getByText('Local work')).toBeInTheDocument();
  });
});

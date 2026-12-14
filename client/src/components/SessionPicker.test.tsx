import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SessionPickList } from './SessionPicker';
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

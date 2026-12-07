import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import CodePickSession from './CodePickSession';

const base = { projectName: 'Website', sessions: [], onSelect: vi.fn() };

describe('CodePickSession loading', () => {
  it('waits for the project agents on a cold load, then loads once', () => {
    const onLoadSessions = vi.fn();
    const view = render(
      <CodePickSession projectId="p1" agentIds={[]} {...base} onLoadSessions={onLoadSessions} />,
    );
    expect(onLoadSessions).not.toHaveBeenCalled();
    view.rerender(
      <CodePickSession
        projectId="p1"
        agentIds={['a1']}
        {...base}
        onLoadSessions={onLoadSessions}
      />,
    );
    expect(onLoadSessions).toHaveBeenCalledTimes(1);
    view.rerender(
      <CodePickSession
        projectId="p1"
        agentIds={['a1']}
        {...base}
        onLoadSessions={onLoadSessions}
      />,
    );
    expect(onLoadSessions).toHaveBeenCalledTimes(1);
  });

  it('loads again for another project with the same name, and when an agent is added', () => {
    const onLoadSessions = vi.fn();
    const view = render(
      <CodePickSession
        projectId="p1"
        agentIds={['a1']}
        {...base}
        onLoadSessions={onLoadSessions}
      />,
    );
    view.rerender(
      <CodePickSession
        projectId="p2"
        agentIds={['b1']}
        {...base}
        onLoadSessions={onLoadSessions}
      />,
    );
    view.rerender(
      <CodePickSession
        projectId="p2"
        agentIds={['b1', 'b2']}
        {...base}
        onLoadSessions={onLoadSessions}
      />,
    );
    expect(onLoadSessions).toHaveBeenCalledTimes(3);
    expect(screen.getByText(/in Website/)).toBeInTheDocument();
  });

  it("lists the project's sessions and picks one", () => {
    const onSelect = vi.fn();
    render(
      <CodePickSession
        projectId="p1"
        agentIds={['a1']}
        sessions={[{ id: 's1', name: 'Fix login', agent_id: 'a1' }]}
        onSelect={onSelect}
      />,
    );
    screen.getByTestId('session-pick-s1').click();
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 's1' }));
  });
});

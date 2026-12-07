import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from './api';
import { projectIdForAgent, setGatewayProjectHint } from './gatewayProject';

/**
 * The desktop Hub gateway routes session, agent and message ids by the
 * project the UI shows; check that real API client calls carry it.
 */
describe('api client project header', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response('[]', { status: 200 }));
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    setGatewayProjectHint(null);
  });

  function headersOf(call: number): Headers {
    const init = fetchSpy.mock.calls[call][1] as RequestInit;
    return new Headers(init.headers);
  }

  it('sends the current project on session and agent calls', async () => {
    setGatewayProjectHint('local-a');
    await api.get('/sessions/s1/messages');
    await api.post('/agents/dev/sessions', {});
    await api.del('/sessions/s1');
    expect(headersOf(0).get('X-Agent-Hub-Project')).toBe('local-a');
    expect(headersOf(1).get('X-Agent-Hub-Project')).toBe('local-a');
    expect(headersOf(2).get('X-Agent-Hub-Project')).toBe('local-a');
  });

  it('leaves project-scoped calls alone', async () => {
    setGatewayProjectHint('local-a');
    await api.get('/projects/local-a/board');
    expect(headersOf(0).get('X-Agent-Hub-Project')).toBeNull();
  });

  it('opens and starts sessions for alike-named agents of two Hubs in their own projects', async () => {
    // The project list as the desktop server serves it for two linked projects.
    const projects = [
      { id: 'local-a', agents: [{ id: 'hub~aaaaaaaaaaaa~dev' }] },
      { id: 'local-b', agents: [{ id: 'hub~bbbbbbbbbbbb~dev' }] },
    ];
    for (const [agentId, projectId] of [
      ['hub~bbbbbbbbbbbb~dev', 'local-b'],
      ['hub~aaaaaaaaaaaa~dev', 'local-a'],
    ]) {
      setGatewayProjectHint(projectIdForAgent(projects, agentId));
      await api.post(`/agents/${agentId}/sessions`, {});
      const call = fetchSpy.mock.calls.at(-1)!;
      expect(String(call[0])).toContain(`/agents/${agentId}/sessions`);
      expect(new Headers((call[1] as RequestInit).headers).get('X-Agent-Hub-Project')).toBe(
        projectId,
      );
    }
  });
});

import { afterEach, describe, expect, it } from 'vitest';
import { gatewayProjectHeaders, setGatewayProjectHint } from './gatewayProject';

describe('gatewayProjectHeaders', () => {
  afterEach(() => setGatewayProjectHint(null));

  it('names the current project on session, agent and message calls only', () => {
    setGatewayProjectHint('local-a');
    expect(gatewayProjectHeaders('/sessions/s1/messages')).toEqual({
      'X-Agent-Hub-Project': 'local-a',
    });
    expect(gatewayProjectHeaders('/agents/dev/sessions')).toEqual({
      'X-Agent-Hub-Project': 'local-a',
    });
    expect(gatewayProjectHeaders('http://127.0.0.1:3051/api/messages/m1/events')).toEqual({
      'X-Agent-Hub-Project': 'local-a',
    });
    expect(gatewayProjectHeaders('/projects/local-a/board')).toEqual({});
    expect(gatewayProjectHeaders('/agents')).toEqual({});
    expect(gatewayProjectHeaders('/projects/p/sessions/x')).toEqual({});
  });

  it('sends nothing without a current project', () => {
    expect(gatewayProjectHeaders('/api/sessions/s1')).toEqual({});
  });
});

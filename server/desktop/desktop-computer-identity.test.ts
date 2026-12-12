import { describe, expect, it } from 'vitest';
import { resolveDesktopComputerIdentity } from './desktop-computer-identity.js';

describe('resolveDesktopComputerIdentity', () => {
  it('keeps the (user, agent, project) identity of regular projects', () => {
    expect(
      resolveDesktopComputerIdentity({
        ownerUserId: 'u1',
        agentId: 'dev',
        project: { id: 'agent-hub' },
        serverId: 'default',
      }),
    ).toEqual({ ok: true, key: { userId: 'u1', agentId: 'dev', projectId: 'agent-hub' } });
  });

  it('refuses sessions with no owner or project', () => {
    for (const input of [
      { ownerUserId: null, agentId: 'dev', project: { id: 'p' } },
      { ownerUserId: 'u1', agentId: 'dev', project: null },
    ])
      expect(resolveDesktopComputerIdentity({ ...input, serverId: 'default' }).ok).toBe(false);
  });
});

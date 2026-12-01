import { describe, expect, it } from 'vitest';
import { HostSessionEnv } from './host-session-env.js';
import { createSessionEnv } from './select-session-env.js';

describe('createSessionEnv', () => {
  it('always builds a host env', () => {
    const env = createSessionEnv({
      sessionId: 'sess-42',
      worktreePath: '/wt/sess-42',
      hostDeps: { isDirectory: async () => true, baseEnv: {} },
    });
    expect(env).toBeInstanceOf(HostSessionEnv);
    expect(env.kind).toBe('host');
    expect(env.sessionId).toBe('sess-42');
  });
});

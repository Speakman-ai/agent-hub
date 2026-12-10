import { afterEach, describe, expect, it } from 'vitest';
import type { HubToRunnerFrame } from '../../shared/utils/desktopRunnerProtocol.js';
import {
  DesktopRunnerRegistry,
  holdDesktopSession,
  releaseDesktopSessionHold,
} from './registry.js';

afterEach(() => releaseDesktopSessionHold('s1'));

function connect() {
  const registry = new DesktopRunnerRegistry();
  const sent: HubToRunnerFrame[] = [];
  registry.register(
    {
      userId: 'u',
      machineId: 'm',
      machineName: 'Laptop',
      appVersion: '1',
      folders: [{ remoteProjectId: 'p', folderName: 'app' }],
      capabilities: ['preview', 'session-handoff', 'session-adopt'],
    },
    { send: (f) => (sent.push(f), true), close: () => {} },
  );
  return { registry, sent };
}

const ptyOpen = {
  type: 'pty-open',
  sessionId: 's1',
  remoteProjectId: 'p',
  cols: 80,
  rows: 24,
} as const;

describe('session holds at the runner transport', () => {
  it('stops every frame that could touch a held session folder, and lets teardown through', () => {
    const { registry, sent } = connect();
    holdDesktopSession('s1');

    expect(registry.sendPty('u', 'm', ptyOpen)).toBe(false);
    expect(registry.sendPty('u', 'm', { type: 'pty-data', sessionId: 's1', data: 'bHM=' })).toBe(
      false,
    );
    expect(
      registry.sendPreview('u', 'm', {
        type: 'preview-start',
        sessionId: 's1',
        remoteProjectId: 'p',
      } as never),
    ).toBe('offline');
    expect(registry.sendPty('u', 'm', { type: 'pty-close', sessionId: 's1' })).toBe(true);
    // Another session is not affected.
    expect(registry.sendPty('u', 'm', { ...ptyOpen, sessionId: 's2' })).toBe(true);
    expect(sent.map((f) => f.type)).toEqual(['pty-close', 'pty-open']);

    releaseDesktopSessionHold('s1');
    expect(registry.sendPty('u', 'm', ptyOpen)).toBe(true);
  });

  it("lets the move's own frames through", async () => {
    const { registry, sent } = connect();
    holdDesktopSession('s1');
    void registry.requestPush(
      'u',
      'm',
      { sessionId: 's1', remoteProjectId: 'p', target: 'hub', protectedBranches: ['main'] },
      50,
    );
    void registry.requestAdopt(
      'u',
      'm',
      {
        sessionId: 's1',
        remoteProjectId: 'p',
        fetch: { target: 'hub', branch: 'b', headSha: 'a'.repeat(40) },
      },
      50,
    );
    expect(sent.map((f) => f.type)).toEqual(['push-branch', 'adopt-branch']);
  });
});

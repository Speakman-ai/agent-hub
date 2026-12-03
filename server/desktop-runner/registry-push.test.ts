import { describe, expect, it } from 'vitest';
import type { HubToRunnerFrame } from '../../shared/utils/desktopRunnerProtocol.js';
import { DesktopRunnerRegistry } from './registry.js';

const SHA = 'c'.repeat(40);

function connect(
  registry: DesktopRunnerRegistry,
  capabilities: Array<'session-handoff'> = ['session-handoff'],
) {
  const sent: HubToRunnerFrame[] = [];
  const reg = registry.register(
    {
      userId: 'u1',
      machineId: 'm1',
      machineName: 'Laptop',
      appVersion: '1',
      folders: [{ remoteProjectId: 'p1', folderName: 'app' }],
      capabilities,
    },
    {
      send: (f) => {
        sent.push(f);
        return true;
      },
      close: () => {},
    },
  );
  return { reg, sent };
}

const req = {
  sessionId: 's1',
  remoteProjectId: 'p1',
  target: 'hub' as const,
  protectedBranches: ['main'],
};

describe('requestPush', () => {
  it('resolves with the pushed branch, ignoring answers for another session', async () => {
    const registry = new DesktopRunnerRegistry();
    const { reg, sent } = connect(registry);
    const pending = registry.requestPush('u1', 'm1', req);
    const frame = sent[0] as Extract<HubToRunnerFrame, { type: 'push-branch' }>;
    expect(frame).toMatchObject({ type: 'push-branch', ...req });
    reg.handleFrame({
      type: 'push-result',
      requestId: frame.requestId,
      sessionId: 'other',
      ok: true,
      branch: 'x',
      headSha: SHA,
    });
    reg.handleFrame({
      type: 'push-result',
      requestId: frame.requestId,
      sessionId: 's1',
      ok: true,
      branch: 'feat/x',
      headSha: SHA,
    });
    await expect(pending).resolves.toEqual({ ok: true, branch: 'feat/x', headSha: SHA });
  });

  it('answers offline, too old and unlinked without sending anything', async () => {
    const registry = new DesktopRunnerRegistry();
    await expect(registry.requestPush('u1', 'm1', req)).resolves.toMatchObject({
      ok: false,
      code: 'offline',
    });
    const { sent } = connect(registry, []);
    await expect(registry.requestPush('u1', 'm1', req)).resolves.toMatchObject({
      ok: false,
      code: 'unsupported',
    });
    connect(registry);
    await expect(
      registry.requestPush('u1', 'm1', { ...req, remoteProjectId: 'p2' }),
    ).resolves.toMatchObject({ ok: false, code: 'not_linked' });
    expect(sent).toEqual([]);
  });

  it('fails a pending push when the machine disconnects or never answers', async () => {
    const registry = new DesktopRunnerRegistry();
    const { reg } = connect(registry);
    const pending = registry.requestPush('u1', 'm1', req);
    reg.unregister();
    await expect(pending).resolves.toMatchObject({ ok: false, code: 'disconnected' });

    connect(registry);
    await expect(registry.requestPush('u1', 'm1', req, 10)).resolves.toMatchObject({
      ok: false,
      code: 'timeout',
    });
  });
});

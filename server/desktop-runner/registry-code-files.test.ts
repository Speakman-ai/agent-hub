import { describe, expect, it } from 'vitest';
import { DesktopRunnerRegistry } from './registry.js';
import {
  parseHubToRunnerFrame,
  parseRunnerToHubFrame,
  type DesktopRunnerCapability,
  type HubToRunnerFrame,
} from '../../shared/utils/desktopRunnerProtocol.js';

function connect(capabilities: DesktopRunnerCapability[]) {
  const registry = new DesktopRunnerRegistry();
  const frames: HubToRunnerFrame[] = [];
  const handle = registry.register(
    {
      userId: 'u1',
      machineId: 'm1',
      machineName: 'Laptop',
      appVersion: '1.0.0',
      folders: [{ remoteProjectId: 'p1', folderName: 'repo' }],
      capabilities,
    },
    {
      send: (frame) => {
        frames.push(frame);
        return true;
      },
      close: () => {},
    },
  );
  return { registry, frames, handle };
}

const write = {
  sessionId: 's1',
  remoteProjectId: 'p1',
  op: 'write' as const,
  path: 'src/a.ts',
  content: 'x\n',
  version: 'sha256:abc',
  baseBranch: 'main',
};

describe('requestCodeFiles', () => {
  it('sends the op to the machine and resolves with its status and body', async () => {
    const { registry, frames, handle } = connect(['code-files']);
    const pending = registry.requestCodeFiles('u1', 'm1', write);
    const sent = frames[0] as Extract<HubToRunnerFrame, { type: 'code-files' }>;
    expect(sent).toMatchObject({ type: 'code-files', op: 'write', path: 'src/a.ts' });
    // The frame survives the runner's parser as sent.
    expect(parseHubToRunnerFrame(JSON.stringify(sent))).toEqual({ ok: true, frame: sent });

    const reply = parseRunnerToHubFrame({
      type: 'code-files-result',
      requestId: sent.requestId,
      sessionId: 's1',
      status: 409,
      body: { error: 'stale_version', currentVersion: 'sha256:def' },
    });
    if (!reply.ok) throw new Error(reply.error);
    handle.handleFrame(reply.frame);
    await expect(pending).resolves.toEqual({
      status: 409,
      body: { error: 'stale_version', currentVersion: 'sha256:def' },
    });
  });

  it('carries a committed-only changes request through the runner parser', () => {
    const { registry, frames } = connect(['code-files']);
    void registry.requestCodeFiles('u1', 'm1', {
      sessionId: 's1',
      remoteProjectId: 'p1',
      op: 'changes',
      committed: true,
    });
    const sent = frames[0] as Extract<HubToRunnerFrame, { type: 'code-files' }>;
    expect(sent).toMatchObject({ op: 'changes', committed: true });
    expect(parseHubToRunnerFrame(JSON.stringify(sent))).toEqual({ ok: true, frame: sent });
  });

  it('answers 503 without asking an app too old to serve files', async () => {
    const { registry, frames } = connect(['review-turn']);
    const outcome = await registry.requestCodeFiles('u1', 'm1', write);
    expect(outcome).toMatchObject({ status: 503, body: { error: 'machine_unsupported' } });
    expect(frames).toEqual([]);
  });

  it('answers 503 for a machine that is not connected', async () => {
    const registry = new DesktopRunnerRegistry();
    const outcome = await registry.requestCodeFiles('u1', 'm1', write);
    expect(outcome).toMatchObject({ status: 503, body: { error: 'machine_offline' } });
  });

  it('answers 503 when the machine disconnects or stays silent', async () => {
    const { registry, handle } = connect(['code-files']);
    const pending = registry.requestCodeFiles('u1', 'm1', write);
    handle.unregister();
    await expect(pending).resolves.toMatchObject({
      status: 503,
      body: { error: 'machine_disconnected' },
    });
    const second = connect(['code-files']);
    await expect(second.registry.requestCodeFiles('u1', 'm1', write, 5)).resolves.toMatchObject({
      status: 503,
      body: { error: 'machine_timeout' },
    });
  });

  it('refuses a reply body that is not an object', () => {
    const parsed = parseRunnerToHubFrame({
      type: 'code-files-result',
      requestId: 'r1',
      sessionId: 's1',
      status: 200,
      body: 'nope',
    });
    expect(parsed.ok).toBe(false);
  });
});

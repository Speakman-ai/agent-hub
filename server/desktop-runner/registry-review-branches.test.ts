import { describe, expect, it } from 'vitest';
import { DesktopRunnerRegistry } from './registry.js';
import type {
  DesktopRunnerCapability,
  HubToRunnerFrame,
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

const req = { sessionId: 's1', remoteProjectId: 'p1' };

describe('requestReviewBranches', () => {
  it('answers unsupported for an app too old to list branches, without asking it', async () => {
    const { registry, frames } = connect(['review-turn', 'review-working-tree']);
    expect(registry.canListReviewBranches('u1', 'm1')).toBe(false);
    const outcome = await registry.requestReviewBranches('u1', 'm1', req);
    expect(outcome).toMatchObject({ ok: false, code: 'unsupported' });
    expect(outcome.ok ? '' : outcome.message).toMatch(
      /too old to list branches or review against a chosen one/,
    );
    expect(frames).toEqual([]);
  });

  it('asks the machine and resolves with its branches', async () => {
    const { registry, frames, handle } = connect(['review-turn', 'review-branches']);
    const pending = registry.requestReviewBranches('u1', 'm1', { ...req, query: ' rel ' });
    const sent = frames[0] as Extract<HubToRunnerFrame, { type: 'review-branches' }>;
    expect(sent).toMatchObject({ type: 'review-branches', sessionId: 's1', query: 'rel' });
    handle.handleFrame({
      type: 'review-branches-result',
      requestId: sent.requestId,
      sessionId: 's1',
      ok: true,
      branches: [{ name: 'release/2.3', local: false, remote: true, committedAt: 5 }],
    });
    await expect(pending).resolves.toEqual({
      ok: true,
      branches: [{ name: 'release/2.3', local: false, remote: true, committedAt: 5 }],
    });
  });

  it('fails when the machine disconnects before answering', async () => {
    const { registry, handle } = connect(['review-branches']);
    const pending = registry.requestReviewBranches('u1', 'm1', req);
    handle.unregister();
    const outcome = await pending;
    expect(outcome.ok).toBe(false);
  });

  it('passes strictBase on a review diff only when set', () => {
    const { registry, frames } = connect(['review-turn', 'review-working-tree', 'review-branches']);
    void registry.requestReviewDiff(
      'u1',
      'm1',
      { ...req, baseBranch: 'release/2.3', scope: 'working_tree', strictBase: true },
      50,
    );
    void registry.requestReviewDiff('u1', 'm1', { ...req, baseBranch: 'main' }, 50);
    expect(frames[0]).toMatchObject({ baseBranch: 'release/2.3', strictBase: true });
    expect(frames[1]).not.toHaveProperty('strictBase');
  });
});

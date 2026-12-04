import { describe, expect, it } from 'vitest';
import { DesktopRunnerRegistry } from './registry.js';
import type {
  DesktopRunnerCapability,
  HubToRunnerFrame,
} from '../../shared/utils/desktopRunnerProtocol.js';

function connect(capabilities: DesktopRunnerCapability[]) {
  const registry = new DesktopRunnerRegistry();
  const frames: HubToRunnerFrame[] = [];
  registry.register(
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
  return { registry, frames };
}

const req = { sessionId: 's1', remoteProjectId: 'p1', baseBranch: 'main' };

describe('requestReviewDiff working-tree scope', () => {
  it('refuses an app that cannot read uncommitted changes, without asking it', async () => {
    const { registry, frames } = connect(['review-turn']);
    const outcome = await registry.requestReviewDiff('u1', 'm1', { ...req, scope: 'working_tree' });
    expect(outcome).toMatchObject({ ok: false, code: 'unsupported' });
    expect(frames).toEqual([]);
  });

  it('sends the scope to an app that has the capability', async () => {
    const { registry, frames } = connect(['review-turn', 'review-working-tree']);
    void registry.requestReviewDiff('u1', 'm1', { ...req, scope: 'working_tree' }, 50);
    expect(frames[0]).toMatchObject({ type: 'review-diff', scope: 'working_tree' });
  });

  it('leaves the committed-branch request unchanged', async () => {
    const { registry, frames } = connect(['review-turn']);
    void registry.requestReviewDiff('u1', 'm1', req, 50);
    expect(frames[0]).not.toHaveProperty('scope');
  });
});

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  destroyDesktopComputers,
  registerDesktopRuntime,
  resetDesktopRuntimesForTests,
} from './desktop-runtime-registry.js';

const KEY = { userId: 'u1', agentId: 'a1', projectId: 'p1' };

describe('destroyDesktopComputers', () => {
  beforeEach(() => resetDesktopRuntimesForTests());

  it('is a no-op when no backend is registered', async () => {
    await expect(destroyDesktopComputers(KEY)).resolves.toBeUndefined();
  });

  it('destroys through the registered container backend', async () => {
    const destroy = vi.fn(async () => undefined);
    registerDesktopRuntime({ kind: 'container', destroy } as never);
    await destroyDesktopComputers(KEY);
    expect(destroy).toHaveBeenCalledWith(KEY);
  });

  it('reports a backend that fails to delete', async () => {
    registerDesktopRuntime({
      kind: 'container',
      destroy: async () => {
        throw new Error('volume busy');
      },
    } as never);
    await expect(destroyDesktopComputers(KEY)).rejects.toThrow(/container: volume busy/);
  });
});

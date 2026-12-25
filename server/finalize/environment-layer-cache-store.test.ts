import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createEnvironmentLayerCacheStore,
  layerCacheObjectKey,
  type LayerCacheObjects,
} from './environment-layer-cache-store.js';

const objects = (over: Partial<LayerCacheObjects> = {}): LayerCacheObjects => ({
  exists: async () => true,
  presignGet: async (key) => `get:${key}`,
  presignReplace: async (key) => `put:${key}`,
  ...over,
});

afterEach(() => vi.restoreAllMocks());

describe('environment layer cache store', () => {
  it('keeps one archive per org and project, out of reach of ci.yaml cache keys', async () => {
    const store = createEnvironmentLayerCacheStore(() => objects());
    const key = 'finalize-cache/o1/p1/~environment/layers.tar';
    expect(await store.open('o1', 'p1')).toEqual({ restoreUrl: `get:${key}` });
    expect(await store.saveUrl('o1', 'p1')).toBe(`put:${key}`);
    const keys = [
      ['o1', 'p1'],
      ['o1', 'p2'],
      ['o2', 'p1'],
    ].map(([org, project]) => layerCacheObjectKey(org, project));
    expect(new Set(keys).size).toBe(3);
  });

  it('is on without an archive, so the first environment can save one', async () => {
    const store = createEnvironmentLayerCacheStore(() => objects({ exists: async () => false }));
    expect(await store.open('o', 'p')).toEqual({ restoreUrl: null });
  });

  it.each([
    ['there is no bucket', () => null],
    ['the lookup fails', () => objects({ exists: () => Promise.reject(new Error('403')) })],
    ['the lookup hangs', () => objects({ exists: () => new Promise(() => {}) })],
  ])('is off when %s', async (_what, resolve) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await createEnvironmentLayerCacheStore(resolve, 5).open('o', 'p')).toBeUndefined();
  });

  it('answers without an upload URL when signing fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = createEnvironmentLayerCacheStore(() =>
      objects({ presignReplace: () => Promise.reject(new Error('no credentials')) }),
    );
    expect(await store.saveUrl('o', 'p')).toBeNull();
  });
});

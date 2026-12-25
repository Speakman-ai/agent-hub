/**
 * Hub side of the environment layer cache (environment-layer-cache.ts): where a
 * project's archive is, and presigned URLs to it. Runners never hold AWS
 * credentials.
 *
 * It lives in the ci.yaml cache bucket under the project's own prefix. The `~`
 * is not allowed in a cache key, so no `restore-keys` prefix can match it. The
 * bucket's lifecycle rule removes an archive nobody has replaced in a week.
 */
import { cacheObjectPrefix } from './ci-cache.js';
import { S3CacheStore, resolveCacheStore } from './ci-cache-s3.js';
import type { EnvironmentLayerCacheSpec } from './environment-layer-cache.js';

export type LayerCacheObjects = Pick<S3CacheStore, 'exists' | 'presignGet' | 'presignReplace'>;

export interface EnvironmentLayerCacheStore {
  /** For a new environment. Undefined without storage, or when it does not answer. */
  open(orgId: string, projectId: string): Promise<EnvironmentLayerCacheSpec | undefined>;
  /** Upload URL for the project's archive, null when there is none to be had. */
  saveUrl(orgId: string, projectId: string): Promise<string | null>;
}

const LOOKUP_TIMEOUT_MS = 10_000;

export function layerCacheObjectKey(orgId: string, projectId: string): string {
  return `${cacheObjectPrefix(orgId, projectId)}~environment/layers.tar`;
}

export function createEnvironmentLayerCacheStore(
  resolveObjects: () => LayerCacheObjects | null = resolveCacheStore,
  timeoutMs = LOOKUP_TIMEOUT_MS,
): EnvironmentLayerCacheStore {
  /** A cache problem must never hold up or fail an environment. */
  async function attempt<T>(
    what: string,
    work: (objects: LayerCacheObjects, signal: AbortSignal) => Promise<T>,
  ): Promise<T | null> {
    const ac = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      const objects = resolveObjects();
      if (!objects) return null;
      return await Promise.race([
        work(objects, ac.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('timed out')), timeoutMs);
        }),
      ]);
    } catch (err) {
      console.warn(
        `[layer-cache] ${what} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    } finally {
      clearTimeout(timer);
      ac.abort();
    }
  }

  return {
    async open(orgId, projectId) {
      const key = layerCacheObjectKey(orgId, projectId);
      const spec = await attempt('lookup', async (objects, signal) => ({
        restoreUrl: (await objects.exists(key, signal)) ? await objects.presignGet(key) : null,
      }));
      return spec ?? undefined;
    },
    saveUrl: (orgId, projectId) =>
      attempt('presigning an upload', (objects) =>
        objects.presignReplace(layerCacheObjectKey(orgId, projectId)),
      ),
  };
}

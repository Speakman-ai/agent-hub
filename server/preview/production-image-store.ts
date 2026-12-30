/**
 * Where the built images of production apps are kept: one archive per build, in the
 * Hub's artifacts bucket. A production host downloads it, so starting an app again
 * or moving it needs neither a build nor the host it ran on before. The caches of
 * the CI fleet would not do: they expire.
 */
import config from '../config.js';
import { S3ArtifactStore } from '../artifacts/artifact-store-s3.js';
import { S3CacheStore } from '../finalize/ci-cache-s3.js';

export interface ProductionImageStore {
  uploadUrl(key: string): Promise<string>;
  downloadUrl(key: string): Promise<string>;
  remove(key: string): Promise<void>;
}

const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, '-');

export function productionImageKey(orgId: string, projectId: string, imageId: string): string {
  return `production-apps/${safe(orgId)}/${safe(projectId)}/${safe(imageId)}.tar.gz`;
}

/** Null without a bucket: production hosts cannot reach the Hub's own disk. */
export function resolveProductionImageStore(): ProductionImageStore | null {
  const bucket = config.artifactsBucket;
  if (!bucket) return null;
  const region = config.artifactsBucketRegion ?? undefined;
  const links = new S3CacheStore({ bucket, ...(region ? { region } : {}) });
  return {
    uploadUrl: (key) => links.presignReplace(key),
    downloadUrl: (key) => links.presignGet(key),
    remove: (key) => new S3ArtifactStore({ bucket, ...(region ? { region } : {}) }).delete(key),
  };
}

export const DEFAULT_BUCKET: string;
export const DEFAULT_REGION: string;
export const UPDATE_FEED_PREFIX: string;
export const UPDATE_FEED_PLATFORMS: readonly string[];
export function resolveBucket(env?: NodeJS.ProcessEnv | Record<string, string | undefined>): string;
export function resolveRegion(env?: NodeJS.ProcessEnv | Record<string, string | undefined>): string;
export function releaseBucketBaseUrl(
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): string;
export function updateFeedUrl(env?: NodeJS.ProcessEnv | Record<string, string | undefined>): string;

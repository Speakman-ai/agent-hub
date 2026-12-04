/**
 * Where the desktop app finds updates, shared by the release script (which
 * publishes there) and the app (which reads from there).
 *
 * The feed is pinned at build time, never read from the Hub or a page, so
 * nothing the app talks to can point the updater somewhere else. A fork that
 * publishes to its own bucket builds with `AGENT_HUB_RELEASE_BUCKET` /
 * `AGENT_HUB_RELEASE_REGION`; release-mac.mjs writes the resulting URL into
 * the signed app's app-update.yml, which the app reads (it never resolves the
 * bucket from the environment it is launched in).
 */

/**
 * Feed URL in package.json for builds that are not made by the release
 * scripts (`npm run electron:build`). The release bucket name embeds the AWS
 * account id, which stays out of the repo, so there is no default bucket: the
 * release scripts write the real feed into app-update.yml from
 * `AGENT_HUB_RELEASE_BUCKET`. `.invalid` never resolves, and the app treats
 * this URL as having no feed.
 */
export const UNCONFIGURED_FEED_URL = 'https://release-bucket-not-configured.invalid/desktop/stable';
/** Default region when `AGENT_HUB_RELEASE_REGION` is unset. */
export const DEFAULT_REGION = 'us-east-2';

/**
 * Key prefix of the stable update channel. electron-updater's generic provider
 * reads `<feed>/latest-mac.yml` (`latest.yml` on Windows, `latest-linux.yml` on
 * Linux); the installers it names stay under the
 * per-version `v<version>/` prefix next to the installers.
 */
export const UPDATE_FEED_PREFIX = 'desktop/stable';

/**
 * Platforms with a published feed: latest-mac.yml, latest.yml (Windows) and
 * latest-linux.yml. Other platforms skip auto-update.
 */
export const UPDATE_FEED_PLATFORMS = ['darwin', 'win32', 'linux'];

/**
 * The S3 release bucket from `AGENT_HUB_RELEASE_BUCKET`. Throws when it is
 * unset: publishing to a guessed bucket would upload nowhere useful, or to a
 * bucket in another account.
 */
export function resolveBucket(env = process.env) {
  const raw =
    typeof env.AGENT_HUB_RELEASE_BUCKET === 'string' ? env.AGENT_HUB_RELEASE_BUCKET.trim() : '';
  if (!raw) {
    throw new Error(
      'AGENT_HUB_RELEASE_BUCKET is not set. Set it to the release bucket name (in CI, the AGENT_HUB_RELEASE_BUCKET GitHub Variable; see docs/deployment/OIDC-SETUP.md).',
    );
  }
  return raw;
}

/** Resolve the S3 release region from env, falling back to the reference region. */
export function resolveRegion(env = process.env) {
  const raw =
    typeof env.AGENT_HUB_RELEASE_REGION === 'string' ? env.AGENT_HUB_RELEASE_REGION.trim() : '';
  return raw || DEFAULT_REGION;
}

/** Public https base of the release bucket, no trailing slash. */
export function releaseBucketBaseUrl(env = process.env) {
  return `https://${resolveBucket(env)}.s3.${resolveRegion(env)}.amazonaws.com`;
}

/** The generic-provider feed URL the app checks, no trailing slash. */
export function updateFeedUrl(env = process.env) {
  return `${releaseBucketBaseUrl(env)}/${UPDATE_FEED_PREFIX}`;
}

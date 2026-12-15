export const AWS_PROFILE: string;
export const PRODUCT_NAME: string;
export function readVersion(pkgPath?: string): string;
export function readDarwinEsbuildDirVersion(root?: string): string | null;
export function readNativeDarwinEsbuildVersion(root?: string): string | null;
export function crossDarwinEsbuildPackageSpec(version: string): string;
export function dmgFilenames(productName: string, version: string): { arm64: string; x64: string };
export function s3Key(version: string, filename: string): string;
export function s3Uri(bucket: string, key: string): string;
export function resolveAwsProfile(env?: NodeJS.ProcessEnv): string | null;
export function awsCpArgs(
  source: string,
  destination: string,
  profile: string | null,
  extra?: string[],
): string[];
export type MacSigningMode = 'developer-id' | 'adhoc';
export function hasNotarizeCredentials(env?: NodeJS.ProcessEnv): boolean;
export function resolveMacSigningMode(env?: NodeJS.ProcessEnv): MacSigningMode;
export function electronBuilderArgs(signingMode?: MacSigningMode, feedUrl?: string): string[];
export const DEFAULT_REGION: string;
export const UPDATE_FEED_PREFIX: string;
export const MAC_FEED_FILE: string;
export const RELEASE_NOTE_MAX: number;
export const FEED_PREFLIGHT_KEY: string;
export function resolveBucket(env?: Record<string, string | undefined>): string;
export function resolveRegion(env?: Record<string, string | undefined>): string;
export function zipFilenames(productName: string, version: string): { arm64: string; x64: string };
export function releaseNoteSummary(markdown: string | null | undefined): string | null;
export function rewriteUpdateInfo(
  text: string,
  opts: { version: string; zips: string[]; note?: string | null },
): string;
export interface ReleaseUpload {
  file: string;
  key: string;
  args?: string[];
  feed?: true;
}
export function releaseUploadPlan(opts: {
  version: string;
  signingMode: MacSigningMode;
  productName?: string;
}): ReleaseUpload[];
export function publicObjectUrl(baseUrl: string, key: string): string;
export interface PublicHead {
  status: number;
  size: number | null;
}
export function publishRelease(deps: {
  plan: ReleaseUpload[];
  releaseDir: string;
  bucket: string;
  baseUrl: string;
  profile: string | null;
  upload: (args: string[]) => void;
  head: (url: string) => Promise<PublicHead>;
  sizeOf: (path: string) => number;
  exists?: (path: string) => boolean;
  log?: (line: string) => void;
}): Promise<void>;
export function preflightUpdateFeed(deps: {
  bucket: string;
  baseUrl: string;
  profile: string | null;
  probeFile: string;
  upload: (args: string[]) => void;
  head: (url: string) => Promise<PublicHead>;
}): Promise<void>;

export function installCrossPlatformKoffiForMac(
  root?: string,
  arch?: string,
  install?: (spec: string) => void,
): void;

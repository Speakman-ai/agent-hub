import type { ReleaseUpload } from './release-shared.mjs';

export const RELEASE_PLATFORMS: { windows: 'win32'; linux: 'linux' };
export type ReleasePlatform = keyof typeof RELEASE_PLATFORMS;
export const WINDOWS_FEED_FILE: string;
export const LINUX_FEED_FILE: string;
export function windowsInstallerName(productName: string, version: string): string;
export function linuxArtifactNames(
  productName: string,
  version: string,
): { appImage: string; deb: string };
export interface WindowsSigning {
  mode: 'certificate' | 'azure' | 'unsigned';
  azure?: { endpoint: string; account: string; profile: string; publisher: string };
}
export function resolveWindowsSigning(env?: Record<string, string | undefined>): WindowsSigning;
export function windowsPublishesFeed(signing: WindowsSigning): boolean;
export function windowsBuilderArgs(signing: WindowsSigning, feedUrl?: string): string[];
export function linuxBuilderArgs(feedUrl?: string): string[];
export function windowsUploadPlan(opts: {
  version: string;
  signed: boolean;
  productName?: string;
}): ReleaseUpload[];
export function linuxUploadPlan(opts: { version: string; productName?: string }): ReleaseUpload[];
export function rewriteWindowsFeed(
  text: string,
  opts: { version: string; note: string | null; productName?: string },
): string;
export function rewriteLinuxFeed(
  text: string,
  opts: { version: string; note: string | null; productName?: string },
): string;
export function parsePlatformArg(argv: string[], hostPlatform?: string): ReleasePlatform;
export function main(argv?: string[]): Promise<void>;

export const ROOT: string;
export const AWS_PROFILE: string;
export const PRODUCT_NAME: string;
export const RELEASE_NOTE_MAX: number;
export const FEED_PREFLIGHT_KEY: string;
export function readVersion(pkgPath?: string): string;
export function s3Key(version: string, filename: string): string;
export function s3Uri(bucket: string, key: string): string;
export function resolveAwsProfile(env?: NodeJS.ProcessEnv): string | null;
export function awsCpArgs(
  source: string,
  destination: string,
  profile: string | null,
  extra?: string[],
): string[];
export function envSet(env: Record<string, string | undefined>, key: string): boolean;
export function resolveCommand(
  cmd: string,
  args: string[],
  platform?: string,
  execPath?: string,
): { file: string; args: string[] };
export function run(
  cmd: string,
  args: string[],
  opts?: { cwd?: string; env?: NodeJS.ProcessEnv },
): void;
export function releaseNoteSummary(markdown: string | null | undefined): string | null;
export function rewriteFeedInfo(
  text: string,
  opts: {
    feedFile: string;
    version: string;
    installers: string[];
    extensions: string[];
    note?: string | null;
  },
): string;
export interface ReleaseUpload {
  file: string;
  key: string;
  args?: string[];
  feed?: true;
}
export function artifactPlanItems(version: string, files: string[]): ReleaseUpload[];
export function feedPlanItem(feedFile: string): ReleaseUpload;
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
export function headPublic(url: string): Promise<PublicHead>;
export function readNotesFile(env?: Record<string, string | undefined>): string | null;

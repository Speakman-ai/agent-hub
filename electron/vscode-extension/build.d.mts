export const VSIX_NAME: string;
export const BUNDLE_INFO_NAME: string;
export const MEDIA: string[];
export function themeFiles(pkg: Record<string, unknown>): string[];
export function walkthroughFiles(pkg: Record<string, unknown>): string[];
export function stampVersion(version: string, bundle: Buffer): string;
export function vsixManifest(pkg: Record<string, unknown>): string;
export function createZip(entries: Array<{ name: string; data: Buffer }>): Buffer;
export function buildExtension(opts?: {
  outDir?: string;
  log?: (message: string) => void;
}): Promise<{ id: string; version: string; vsix: string }>;

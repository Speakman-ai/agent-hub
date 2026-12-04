export const SPAWN_HELPER_MODE: number;
export function findNodePtyDirs(root: string): string[];
export function findSpawnHelpers(nodePtyDir: string): string[];
export function pruneForeignPrebuilds(nodePtyDir: string, platform: string): string[];
export function prepareNodePtyForPackaging(
  appOutDir: string,
  log?: (msg: string) => void,
  platform?: string | null,
): Promise<{ dirs: string[]; helpers: string[]; pruned: string[] }>;
export function afterPack(context: {
  appOutDir: string;
  electronPlatformName?: string;
}): Promise<void>;

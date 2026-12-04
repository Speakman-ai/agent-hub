export function defaultUnpackedDir(platform: string): string;
export function packagedExecutable(dir: string, platform: string): string;
export function unpackedResources(dir: string): string;
export function ptyCheckScript(unpacked: string, platform: string): string;
export function sqliteCheckScript(unpacked: string): string;
export function smokeEnv(
  base: Record<string, string | undefined>,
  opts: { platform: string; profileDir: string; port: number },
): Record<string, string | undefined>;
export function launchArgs(platform: string): string[];
export function waitForHealth(
  url: string,
  opts: {
    timeoutMs: number;
    intervalMs?: number;
    fetchImpl?: (url: string, init?: RequestInit) => Promise<{ status: number }>;
    exited?: () => boolean;
  },
): Promise<void>;
export function main(argv?: string[]): Promise<void>;

export const SECTION_START: string;
export const SECTION_END: string;
export function expectedInstallers(
  version: string,
  productName?: string,
): { label: string; file: string }[];
export function downloadsSection(opts: {
  version: string;
  baseUrl: string;
  installers: { label: string; file: string }[];
  present: Set<string>;
}): string;
export function mergeReleaseNotes(body: string | null | undefined, section: string): string;
export function main(
  argv?: string[],
  head?: (url: string) => Promise<{ status: number; size: number | null }>,
): Promise<void>;

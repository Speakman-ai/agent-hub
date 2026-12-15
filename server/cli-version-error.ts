/**
 * Recognizes an engine CLI's "this model needs a newer CLI" error. Pure and
 * dependency-free so the turn-error classifiers can import it.
 */

export interface CliVersionRequirement {
  installedVersion: string;
  requiredVersion: string;
}

const VERSION = String.raw`(\d+\.\d+\.\d+)`;
const CLI_VERSION_ERROR_RE = new RegExp(
  String.raw`\b${VERSION}\s+does not support this model[;,.]?\s*version\s+${VERSION}\s+or (?:newer|later|higher) is required`,
  'i',
);

/**
 * Parse the CLI's "<installed> does not support this model; version <required>
 * or newer is required" error. Returns null for any other text.
 */
export function parseCliVersionRequirement(
  text: string | null | undefined,
): CliVersionRequirement | null {
  if (typeof text !== 'string' || !text) return null;
  const m = CLI_VERSION_ERROR_RE.exec(text);
  if (!m) return null;
  return { installedVersion: m[1], requiredVersion: m[2] };
}

export function isCliVersionError(text: string | null | undefined): boolean {
  return parseCliVersionRequirement(text) !== null;
}

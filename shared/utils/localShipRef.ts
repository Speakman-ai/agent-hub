/**
 * The reference Finalize records in place of a PR URL when a desktop project
 * with no remote ships a branch into the project folder's own repo:
 * `local-branch:<base>...<head>`. It names two branches in that repo and has
 * no page to open.
 */
export const LOCAL_SHIP_URL_PREFIX = 'local-branch:';

export interface LocalShipRef {
  baseBranch: string;
  headBranch: string;
}

/** The reference a local ship records where a PR URL would go. */
export function localShipUrl(baseBranch: string, headBranch: string): string {
  return `${LOCAL_SHIP_URL_PREFIX}${baseBranch}...${headBranch}`;
}

/** Base and head of a local ship reference, or null for any other URL. */
export function parseLocalShipUrl(url: string | null | undefined): LocalShipRef | null {
  if (!url || !url.startsWith(LOCAL_SHIP_URL_PREFIX)) return null;
  const rest = url.slice(LOCAL_SHIP_URL_PREFIX.length);
  const i = rest.indexOf('...');
  if (i <= 0) return null;
  const baseBranch = rest.slice(0, i);
  const headBranch = rest.slice(i + 3);
  if (!headBranch) return null;
  return { baseBranch, headBranch };
}

/** `base <- head` for display, or null when the URL is not a local reference. */
export function formatLocalShipRef(url: string | null | undefined): string | null {
  const ref = parseLocalShipUrl(url);
  return ref ? `${ref.baseBranch} <- ${ref.headBranch}` : null;
}

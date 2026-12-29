/**
 * Whether the Hub accepts the key a reviewer turn is about to start with.
 * Without this check a refused key shows up only as HTTP 401 inside the
 * review, which then judges the change without the wiki or the board.
 */

export class ReviewerHubAccessError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`The reviewer could not read this project from Agent Hub: ${reason}`);
    this.name = 'ReviewerHubAccessError';
    this.reason = reason;
  }
}

export function isReviewerHubAccessError(err: unknown): err is ReviewerHubAccessError {
  return err instanceof ReviewerHubAccessError;
}

const CHECK_TIMEOUT_MS = 10_000;

/**
 * Read the wiki's category list the way the bundled scripts do. Throws
 * {@link ReviewerHubAccessError} when the Hub refuses the key. A Hub that does
 * not answer at that address says nothing about the key: it is logged and the
 * review goes on.
 */
export async function checkReviewerHubAccess(args: {
  hubUrl: string;
  projectId: string;
  apiKey: string | null | undefined;
  log?: (msg: string) => void;
}): Promise<void> {
  let status: number;
  try {
    const res = await fetch(
      `${args.hubUrl}/api/projects/${encodeURIComponent(args.projectId)}/wiki/categories`,
      {
        headers: args.apiKey ? { 'x-api-key': args.apiKey } : {},
        // The scripts' curl does not follow redirects either.
        redirect: 'manual',
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      },
    );
    status = res.status;
    await res.body?.cancel();
  } catch (err) {
    args.log?.(
      `[reviewer-hub-access] no answer from ${args.hubUrl}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return;
  }
  if (status === 401 || status === 403) {
    throw new ReviewerHubAccessError(
      args.apiKey
        ? `the Hub refused the reviewer's key (HTTP ${status})`
        : `the reviewer has no key for the Hub (HTTP ${status})`,
    );
  }
  if (status >= 400) args.log?.(`[reviewer-hub-access] HTTP ${status} from ${args.hubUrl}`);
}

/**
 * GitHub reads behind a session handoff on a GitHub-backed project: which
 * token can see the repo, its default branch, a branch's head, and how far a
 * commit is ahead of a base. The handoff route compares these the same way it
 * compares refs in a Hub-hosted bare repo.
 */

const GITHUB_API = 'https://api.github.com';
const REQUEST_TIMEOUT_MS = 15_000;

export type GithubHandoffErrorCode = 'github_no_access' | 'github_unavailable';

export class GithubHandoffError extends Error {
  constructor(
    readonly code: GithubHandoffErrorCode,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'GithubHandoffError';
  }
}

export interface GithubHandoffRepo {
  repo: string;
  defaultBranch: string;
  /** Head commit of `branch`, or null when GitHub has no such branch. */
  branchSha(branch: string): Promise<string | null>;
  /** Commits `sha` has that `base` does not. */
  aheadBy(base: string, sha: string): Promise<number>;
}

/** A ref as a URL path, keeping `/` between its segments. */
function refPath(ref: string): string {
  return ref.split('/').map(encodeURIComponent).join('/');
}

function isRateLimited(res: Response): boolean {
  return (
    res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0')
  );
}

/**
 * Open `repo` (`owner/repo`) with the first token GitHub accepts for it.
 * Tokens are tried in order; one that GitHub refuses or that cannot see the
 * repo moves on to the next. Throws `github_no_access` when none works and
 * `github_unavailable` when GitHub cannot be asked.
 */
export async function openGithubHandoffRepo(args: {
  repo: string;
  tokens: Array<() => Promise<string | null>>;
  fetchImpl?: typeof fetch;
}): Promise<GithubHandoffRepo> {
  const fetchImpl = args.fetchImpl ?? fetch;
  const [owner, name] = args.repo.split('/');
  const base = `${GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;

  const call = async (token: string, path: string): Promise<Response> => {
    try {
      return await fetchImpl(`${base}${path}`, {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'agent-hub',
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new GithubHandoffError(
        'github_unavailable',
        502,
        `Could not reach GitHub for ${args.repo}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };
  const unavailable = (res: Response, what: string) =>
    new GithubHandoffError(
      'github_unavailable',
      502,
      isRateLimited(res)
        ? `GitHub is rate limiting the Hub while reading ${what}. Retry in a few minutes.`
        : `GitHub answered HTTP ${res.status} while reading ${what}.`,
    );

  // Reading the repo proves only metadata access; a token without contents
  // access (a fine-grained token with Metadata read only) cannot read
  // branches. A candidate is taken once it reads the default branch. One that
  // reads the repo but gets a 404 for the default branch (no contents access,
  // or an empty repo) is kept as a fallback in case no other token does better.
  let token: string | null = null;
  let defaultBranch = '';
  let fallback: { token: string; defaultBranch: string } | null = null;
  for (const resolve of args.tokens) {
    const candidate = await resolve().catch(() => null);
    if (!candidate) continue;
    const res = await call(candidate, '');
    if (isRateLimited(res)) throw unavailable(res, args.repo);
    if (res.status === 401 || res.status === 403 || res.status === 404) continue;
    if (!res.ok) throw unavailable(res, args.repo);
    const body = (await res.json().catch(() => null)) as { default_branch?: unknown } | null;
    if (typeof body?.default_branch !== 'string' || !body.default_branch) {
      throw new GithubHandoffError(
        'github_unavailable',
        502,
        `GitHub did not report a default branch for ${args.repo}.`,
      );
    }
    const probe = await call(candidate, `/branches/${refPath(body.default_branch)}`);
    if (isRateLimited(probe)) throw unavailable(probe, args.repo);
    if (probe.status === 401 || probe.status === 403) continue;
    if (probe.status === 404) {
      fallback ??= { token: candidate, defaultBranch: body.default_branch };
      continue;
    }
    if (!probe.ok) throw unavailable(probe, `branch ${body.default_branch}`);
    token = candidate;
    defaultBranch = body.default_branch;
    break;
  }
  if (!token && fallback) {
    token = fallback.token;
    defaultBranch = fallback.defaultBranch;
  }
  if (!token) {
    throw new GithubHandoffError(
      'github_no_access',
      403,
      `The Hub has no GitHub access to ${args.repo}. Connect a GitHub account that can read it in Settings, then retry.`,
    );
  }
  const auth = token;

  return {
    repo: args.repo,
    defaultBranch,
    async branchSha(branch) {
      const res = await call(auth, `/branches/${refPath(branch)}`);
      if (res.status === 404) return null;
      if (!res.ok) throw unavailable(res, `branch ${branch}`);
      const body = (await res.json().catch(() => null)) as {
        name?: unknown;
        commit?: { sha?: unknown };
      } | null;
      // GitHub answers a renamed branch with its new name; that is not this branch.
      if (typeof body?.name === 'string' && body.name !== branch) return null;
      return typeof body?.commit?.sha === 'string' ? body.commit.sha : null;
    },
    async aheadBy(baseRef, sha) {
      const res = await call(auth, `/compare/${refPath(baseRef)}...${encodeURIComponent(sha)}`);
      if (!res.ok) throw unavailable(res, `${baseRef}...${sha.slice(0, 12)}`);
      const body = (await res.json().catch(() => null)) as { ahead_by?: unknown } | null;
      if (typeof body?.ahead_by !== 'number') {
        throw new GithubHandoffError(
          'github_unavailable',
          502,
          `GitHub did not report how far ${sha.slice(0, 12)} is ahead of ${baseRef}.`,
        );
      }
      return body.ahead_by;
    },
  };
}

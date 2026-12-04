/**
 * Follows one github.com PR's state for the Finalize ship state: the PR is
 * read by number (REST "Get a pull request"), so the answer never depends on
 * which page of a list it falls on.
 *
 * Checks run in the background, one in flight per PR, at most every
 * {@link GITHUB_PR_CHECK_MS} after an answer and {@link GITHUB_PR_RETRY_MS}
 * after a transient failure. A merge is recorded durably in
 * `github_pr_merges`; open and closed are kept in memory, so after a restart
 * the PR reads as still being checked until the next answer. A PR the Hub has
 * no way to read (no token, or GitHub refuses or cannot find it) is marked
 * unavailable, which the ship state reports as `unknown`.
 */
import { recordGithubPrMerge } from '../github-pr-merges.js';

export const GITHUB_PR_CHECK_MS = 2 * 60_000;
export const GITHUB_PR_RETRY_MS = 30_000;

export type GithubPrObservedState = 'open' | 'merged' | 'closed' | 'unavailable';

export interface GithubPrObservation {
  state: GithubPrObservedState;
  /** Unix millis of the merge or close; null otherwise. */
  at: number | null;
}

interface Watch {
  observation: GithubPrObservation | null;
  /** When the next check may start. */
  nextAt: number;
  inFlight: Promise<void> | null;
}

const watches = new Map<string, Watch>();
const watchKey = (projectId: string, prUrl: string) => `${projectId}\u0000${prUrl}`;

const GITHUB_PR_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:[/?#]|$)/;

export function parseGithubPrUrl(
  prUrl: string,
): { owner: string; repo: string; number: number } | null {
  const m = GITHUB_PR_URL.exec(prUrl);
  return m ? { owner: m[1], repo: m[2], number: Number.parseInt(m[3], 10) } : null;
}

/** The last answer for the PR; null while no check has answered yet. */
export function githubPrObservation(projectId: string, prUrl: string): GithubPrObservation | null {
  return watches.get(watchKey(projectId, prUrl))?.observation ?? null;
}

interface GithubPull {
  state?: string;
  merged?: boolean;
  merged_at?: string | null;
  closed_at?: string | null;
  number?: number;
  head?: { ref?: string };
}

function ms(iso: string | null | undefined): number | null {
  const n = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(n) ? n : null;
}

async function check(
  watch: Watch,
  args: {
    projectId: string;
    prUrl: string;
    resolveToken: (githubRepo: string) => Promise<string | null>;
    fetchImpl?: typeof fetch;
    now: number;
  },
): Promise<void> {
  const parsed = parseGithubPrUrl(args.prUrl);
  if (!parsed) {
    watch.observation = { state: 'unavailable', at: null };
    watch.nextAt = Infinity;
    return;
  }
  const repo = `${parsed.owner}/${parsed.repo}`;
  try {
    const token = await args.resolveToken(repo);
    if (!token) {
      watch.observation = { state: 'unavailable', at: null };
      watch.nextAt = args.now + GITHUB_PR_CHECK_MS;
      return;
    }
    const res = await (args.fetchImpl ?? fetch)(
      `https://api.github.com/repos/${repo}/pulls/${parsed.number}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      watch.observation = { state: 'unavailable', at: null };
      watch.nextAt = args.now + GITHUB_PR_CHECK_MS;
      return;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const pr = (await res.json()) as GithubPull;
    const mergedAt = ms(pr.merged_at);
    if (pr.merged || mergedAt !== null) {
      const at = mergedAt ?? args.now;
      recordGithubPrMerge({
        projectId: args.projectId,
        prUrl: args.prUrl,
        prNumber: parsed.number,
        headRef: pr.head?.ref ?? null,
        mergedAt: at,
      });
      watch.observation = { state: 'merged', at };
    } else if (pr.state === 'closed') {
      watch.observation = { state: 'closed', at: ms(pr.closed_at) };
    } else if (pr.state === 'open') {
      watch.observation = { state: 'open', at: null };
    } else {
      throw new Error(`unexpected PR state ${String(pr.state)}`);
    }
    watch.nextAt = args.now + GITHUB_PR_CHECK_MS;
  } catch (err) {
    // Transient: keep the last answer (or none, which reads as still checking).
    watch.nextAt = args.now + GITHUB_PR_RETRY_MS;
    console.warn(
      `[github-pr] state check failed for ${args.prUrl}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/**
 * Start a check of the PR's state unless one is running or the last one was
 * recent. Returns the running check (resolved at once when none started);
 * never rejects.
 */
export function startGithubPrCheck(args: {
  projectId: string;
  prUrl: string;
  resolveToken: (githubRepo: string) => Promise<string | null>;
  fetchImpl?: typeof fetch;
  now?: number;
}): Promise<void> {
  const key = watchKey(args.projectId, args.prUrl);
  let watch = watches.get(key);
  if (!watch) {
    watch = { observation: null, nextAt: 0, inFlight: null };
    watches.set(key, watch);
  }
  if (watch.inFlight) return watch.inFlight;
  const now = args.now ?? Date.now();
  if (now < watch.nextAt) return Promise.resolve();
  const w = watch;
  w.inFlight = check(w, { ...args, now }).finally(() => {
    w.inFlight = null;
  });
  return w.inFlight;
}

/** Test-only: forget every watch. */
export function __testResetGithubPrState(): void {
  watches.clear();
}

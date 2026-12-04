/**
 * The branches an on-demand review can compare against, read on the machine
 * that holds the code: local branches and every remote's remote-tracking
 * ones, one entry per short name. Only names and commit times leave this
 * module; no paths. Reads refs only, no fetch, so listing stays fast on any
 * repo; a branch on a remote that was never fetched can still be typed,
 * since the review asks each remote for its base before diffing.
 */
import { isReviewBranchName } from '../../shared/utils/reviewBranchName.js';
import type { ReviewBranchOption } from '../../shared/utils/onDemandReview.js';
import type { ReviewBranchRef } from '../../shared/utils/desktopRunnerProtocol.js';
import { defaultRunGit } from '../finalize/reviewer-dispatch.js';
import { listRemotes } from './working-tree-diff.js';

type RunGit = typeof defaultRunGit;

/** Most branches the machine reports, newest first. */
export const REVIEW_BRANCHES_MACHINE_MAX = 500;
/** Most branches the picker shows at once. */
export const REVIEW_BRANCHES_DEFAULT_LIMIT = 50;
export const REVIEW_BRANCHES_MAX_LIMIT = 200;

/**
 * Local and remote branches of `folder` (with the remotes that have each,
 * `origin` first), newest commit first, filtered by
 * a case-insensitive substring and capped at {@link REVIEW_BRANCHES_MACHINE_MAX}.
 */
export async function listReviewBranches(
  args: { folder: string; query?: string | null },
  runGit: RunGit = defaultRunGit,
): Promise<ReviewBranchRef[]> {
  const remotes = await listRemotes(args.folder, runGit);
  const out = (
    await runGit(
      [
        'for-each-ref',
        '--sort=-committerdate',
        '--format=%(refname)%09%(committerdate:unix)',
        'refs/heads',
        ...remotes.map((r) => `refs/remotes/${r}`),
      ],
      { cwd: args.folder, timeoutMs: 30_000 },
    )
  ).stdout;
  const byName = new Map<string, ReviewBranchRef>();
  const q = (args.query ?? '').trim().toLowerCase();
  for (const line of out.split('\n')) {
    const [ref, when] = line.split('\t');
    if (!ref) continue;
    let name: string;
    let remote: string | null = null;
    if (ref.startsWith('refs/heads/')) name = ref.slice('refs/heads/'.length);
    else {
      const owner = remotes.find((r) => ref.startsWith(`refs/remotes/${r}/`));
      if (!owner) continue;
      name = ref.slice(`refs/remotes/${owner}/`.length);
      remote = owner;
    }
    // <remote>/HEAD is a pointer, not a branch.
    if (remote && name === 'HEAD') continue;
    if (!isReviewBranchName(name)) continue;
    if (q && !name.toLowerCase().includes(q)) continue;
    const at = Number.parseInt(when ?? '', 10);
    const committedAt = Number.isFinite(at) ? at : null;
    const seen = byName.get(name);
    if (seen) {
      if (remote) {
        seen.remote = true;
        if (!seen.remotes!.includes(remote)) seen.remotes!.push(remote);
      } else seen.local = true;
      if (committedAt != null && (seen.committedAt ?? 0) < committedAt) {
        seen.committedAt = committedAt;
      }
      continue;
    }
    if (byName.size >= REVIEW_BRANCHES_MACHINE_MAX) continue;
    byName.set(name, {
      name,
      local: !remote,
      remote: !!remote,
      remotes: remote ? [remote] : [],
      committedAt,
    });
  }
  const order = (r: string) => remotes.indexOf(r);
  for (const b of byName.values()) b.remotes!.sort((a, c) => order(a) - order(c));
  return [...byName.values()];
}

/**
 * The picker's order: the remembered choice, then earlier choices (newest
 * first), then by newest commit. Every entry is marked; the default is marked
 * where it is, not moved. The remembered choice and the default are kept
 * even when the machine did not list them (a branch never fetched), so the
 * picker can always offer them.
 */
export function orderReviewBranches(
  refs: ReviewBranchRef[],
  opts: {
    defaultBranch: string | null;
    remembered: string | null;
    recent: string[];
    query?: string | null;
    limit?: number;
  },
): ReviewBranchOption[] {
  const q = (opts.query ?? '').trim().toLowerCase();
  const matches = (name: string) => !q || name.toLowerCase().includes(q);
  const byName = new Map(refs.map((r) => [r.name, r]));
  for (const extra of [opts.remembered, opts.defaultBranch]) {
    if (extra && !byName.has(extra) && matches(extra)) {
      byName.set(extra, {
        name: extra,
        local: false,
        remote: false,
        remotes: [],
        committedAt: null,
      });
    }
  }
  const recentRank = new Map<string, number>();
  opts.recent.forEach((name, i) => {
    if (!recentRank.has(name)) recentRank.set(name, i);
  });
  const rank = (name: string) =>
    name === opts.remembered ? -1 : (recentRank.get(name) ?? Number.POSITIVE_INFINITY);
  const limit = Math.max(
    1,
    Math.min(opts.limit ?? REVIEW_BRANCHES_DEFAULT_LIMIT, REVIEW_BRANCHES_MAX_LIMIT),
  );
  return [...byName.values()]
    .filter((r) => matches(r.name))
    .sort((a, b) => {
      const ra = rank(a.name);
      const rb = rank(b.name);
      if (ra !== rb) return ra - rb;
      return (b.committedAt ?? 0) - (a.committedAt ?? 0);
    })
    .slice(0, limit)
    .map((r) => ({
      name: r.name,
      local: r.local,
      remote: r.remote,
      remotes: r.remotes ?? [],
      isDefault: r.name === opts.defaultBranch,
      remembered: r.name === opts.remembered,
      recent: recentRank.has(r.name),
      committedAt: r.committedAt,
    }));
}

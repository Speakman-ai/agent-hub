/**
 * Branch-picker helpers shared by web and mobile. The server reports the
 * session worktree's branch status at `GET /api/sessions/:id/git-branch`.
 */

export interface SessionBranchStatus {
  branch: string | null;
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
  localBranches: string[];
}

export interface RemoteBranch {
  name: string;
  isDefault?: boolean;
}

/** `↑2 ↓1` against the upstream (or the default branch); null when there is nothing to show. */
export function syncLabel(status: Partial<SessionBranchStatus> | null | undefined): string | null {
  if (!status) return null;
  const parts: string[] = [];
  if (typeof status.ahead === 'number' && status.ahead > 0) parts.push(`↑${status.ahead}`);
  if (typeof status.behind === 'number' && status.behind > 0) parts.push(`↓${status.behind}`);
  return parts.length ? parts.join(' ') : null;
}

/**
 * Branches a provisioned session can switch to: local ones first (marked),
 * then origin's, never the current branch, the default or the target, since
 * Finalize never pushes those.
 */
export function switchableBranches({
  remote,
  local,
  current,
  target,
}: {
  remote: RemoteBranch[];
  local: string[];
  current: string | null;
  target: string | null;
}): Array<{ name: string; local: boolean }> {
  const defaults = new Set(remote.filter((b) => b.isDefault).map((b) => b.name));
  const skip = (name: string) => !name || name === current || name === target || defaults.has(name);
  const seen = new Set<string>();
  const out: Array<{ name: string; local: boolean }> = [];
  for (const name of local) {
    if (skip(name) || seen.has(name)) continue;
    seen.add(name);
    out.push({ name, local: true });
  }
  for (const b of remote) {
    if (skip(b.name) || seen.has(b.name)) continue;
    seen.add(b.name);
    out.push({ name: b.name, local: false });
  }
  return out;
}

export interface CheckoutDisplay {
  /** What the chip names: the checked-out branch, or "Detached HEAD". */
  label: string;
  /** The checked-out branch; null on a detached HEAD. */
  checkedOut: string | null;
  detached: boolean;
  /**
   * The branch Finalize ships when it differs from the checkout (the worktree
   * is on the base branch, a branch another session holds, a detached HEAD,
   * or a switch not yet followed at turn end); null when they agree.
   */
  shipping: string | null;
}

/**
 * The chip reflects the worktree's actual checkout from `git-branch`, and
 * names the followed branch separately when the two differ. Before the status
 * loads it falls back to the followed branch.
 */
export function describeCheckout(
  status: Partial<SessionBranchStatus> | null | undefined,
  followed: string | null,
): CheckoutDisplay {
  if (!status) {
    return { label: followed || 'Branch', checkedOut: followed, detached: false, shipping: null };
  }
  const checkedOut = status.branch ?? null;
  const shipping = followed && followed !== checkedOut ? followed : null;
  if (!checkedOut) return { label: 'Detached HEAD', checkedOut: null, detached: true, shipping };
  return { label: checkedOut, checkedOut, detached: false, shipping };
}

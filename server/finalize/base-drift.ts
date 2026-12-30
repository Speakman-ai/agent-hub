/**
 * Did the base branch move under a validated Finalize run,
 * in a way that invalidates the checks we already ran?
 *
 * Finalize rebases onto `origin/<base>` once at the top of its loop, then
 * runs the reviewer and the ci.yaml steps, then parks at `ready_to_push`
 * until a push happens (human click, or `push` / `merge` automation). The
 * §9 push gate re-reads local HEAD, so a commit landing on the *feature*
 * branch during that window is caught. Nothing watched the *base*: two
 * sessions on the same project could each rebase onto the same base tip,
 * both go green, and both merge — each validated against a base the other
 * then changed.
 *
 * That is not hypothetical. Two sessions on a Django project each added a
 * migration numbered off the same parent, minutes apart. Both branches were
 * individually green; together they left the migration graph with multiple
 * leaves, `migrate` refused to build it, and production ran new code against
 * an old schema for seven hours.
 *
 * ## What counts as a collision
 *
 * On an active repo the base moves constantly, and a run that re-validated on
 * every commit, or on every commit near its own files, would burn its budget
 * and might never converge. So a moved base is stale for a branch only when
 *
 *   - merging the two really conflicts (a trial merge, trial-merge.ts), or
 *   - both changed the same file or folder under one of the project's hazard
 *     paths, by default migrations. That is the failure above: branch A adds
 *     `jobs/migrations/0088_foo.py`, branch B `jobs/migrations/0088_bar.py`,
 *     git merges them without a word, and they are mutually incompatible.
 *
 * Changes that merge cleanly outside hazard paths can still break each other's
 * behavior. For those a project can name a few short jobs to run on the combined
 * code before the push (clean-merge.ts). The full CI run on the default branch
 * (`ciOnPush`, default-branch-health.ts) covers the rest, for projects that turn
 * it on.
 *
 * A trial merge git cannot answer counts as a collision when both sides
 * changed the same file, and as none otherwise.
 *
 * ## Fail open
 *
 * Every "we could not determine the base" path resolves to `clear`. A gate
 * that cannot read its own baseline must not red-light every push in the
 * install; the caller logs loudly instead. The cost of a false clear is the
 * status quo, the cost of a false refusal is a wedged Finalize.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import { additivePathsOf, loadBaseDriftRules } from './base-drift-rules.js';
import { matchesAnyGlob } from './flake-recovery.js';
import { trialMerge, type TrialMerge } from './trial-merge.js';

const execFileAsync = promisify(execFile);

/** Facts the decision needs, gathered from git by {@link collectBaseDriftFacts}. */
export interface BaseDriftFacts {
  /** The base sha this run rebased onto, as recorded at rebase time. */
  validatedBaseSha: string | null;
  /** `origin/<base>` right now. Null when it could not be resolved. */
  currentBaseSha: string | null;
  /** Paths changed on the base between the two shas above. */
  basePaths: string[];
  /** Paths this branch changes relative to {@link validatedBaseSha}. */
  branchPaths: string[];
}

/** What {@link evaluateBaseDrift} needs besides the facts once the base moved. */
export interface CollisionInputs {
  hazardPaths: readonly string[];
  /** Trial merge of the branch into the moved base; null when none was needed. */
  merge: TrialMerge | null;
}

/**
 * Why two changes collide: `hazard_path` ground both touch, a git `conflict`,
 * a conflict only in `registry` files the Hub merges by itself during the
 * rebase, one it resolves there by other `mechanical` means (whitespace, import
 * order, lockfiles), or the `same_file` on both sides when no trial merge could tell.
 */
export type CollisionCause = 'hazard_path' | 'conflict' | 'registry' | 'mechanical' | 'same_file';

export interface Collision {
  cause: CollisionCause;
  /** Files, and hazard directories with a trailing slash, sorted. */
  overlap: string[];
}

/** A base that advanced past the commit a run was validated on. */
export interface BaseMove {
  fromSha: string;
  toSha: string;
  basePaths: string[];
  branchPaths: string[];
}

export type BaseDriftOutcome =
  | {
      kind: 'clear';
      /**
       * `unknown_base` — no recorded baseline, or the current base could not
       * be resolved (fail-open).
       * `no_drift` — the base is exactly where we rebased onto.
       * `no_collision` — the base moved, and the branch still lands on it as is.
       */
      reason: 'unknown_base' | 'no_drift' | 'no_collision';
      detail: string;
      /** What the base gained; set for `no_collision`. */
      moved?: BaseMove;
    }
  | {
      kind: 'stale';
      cause: CollisionCause;
      /** Colliding files, and hazard directories (trailing slash), sorted. */
      overlap: string[];
      /** Paths changed on the base since the validated sha. */
      basePaths: string[];
      /** Paths this branch changes relative to the validated sha. */
      branchPaths: string[];
      detail: string;
    };

/** Directory a path lives in; `''` for a repository-root file. */
function parentDir(path: string): string {
  const i = path.lastIndexOf('/');
  return i === -1 ? '' : path.slice(0, i);
}

/**
 * Ground a change occupies, for collision purposes: the exact path, plus its
 * parent directory when that directory is not the repository root.
 */
function occupiedGround(paths: string[]): Set<string> {
  const ground = new Set<string>();
  for (const raw of paths) {
    const path = raw.trim();
    if (!path) continue;
    ground.add(path);
    const dir = parentDir(path);
    // Root ('') would match every root-level edit against every other one.
    if (dir) ground.add(`${dir}/`);
  }
  return ground;
}

/**
 * Ground both sides occupy: files (exact paths) and directories (trailing
 * slash), sorted. Empty when the two changes have nothing in common.
 */
export function overlappingGround(a: string[], b: string[]): string[] {
  const ground = occupiedGround(b);
  return [...occupiedGround(a)].filter((entry) => ground.has(entry)).sort();
}

/** {@link overlappingGround} that lies on a hazard path. */
export function sharedHazardGround(args: {
  basePaths: string[];
  branchPaths: string[];
  hazardPaths: readonly string[];
}): string[] {
  const hazards = [...args.hazardPaths];
  const touched = [...args.basePaths, ...args.branchPaths].filter((p) =>
    matchesAnyGlob(p, hazards),
  );
  const hazardGround = occupiedGround(touched);
  return overlappingGround(args.basePaths, args.branchPaths).filter((g) => hazardGround.has(g));
}

/** How two changes collide, or null when both can land as they are. */
export function findCollision(
  args: { basePaths: string[]; branchPaths: string[] } & CollisionInputs,
): Collision | null {
  const hazard = sharedHazardGround(args);
  if (hazard.length > 0) return { cause: 'hazard_path', overlap: hazard };
  const { merge } = args;
  if (merge?.kind === 'clean') return null;
  if (merge?.kind === 'additive') return { cause: 'registry', overlap: merge.files };
  if (merge?.kind === 'mechanical') return { cause: 'mechanical', overlap: merge.files };
  if (merge?.kind === 'conflict') return { cause: 'conflict', overlap: merge.files };
  const sameFiles = overlappingGround(args.basePaths, args.branchPaths).filter(
    (ground) => !ground.endsWith('/'),
  );
  return sameFiles.length > 0 ? { cause: 'same_file', overlap: sameFiles } : null;
}

const COLLISION_DETAIL: Record<CollisionCause, string> = {
  hazard_path: 'both changed a hazard path',
  conflict: 'the changes conflict',
  registry: 'both added entries to a registry file',
  mechanical: 'the changes conflict in a way the rebase resolves by itself',
  same_file: 'both changed the same file and no trial merge was possible',
};

/**
 * Decide whether the reviewer + step signals this run collected are still
 * trustworthy given where the base branch is now.
 *
 * All git I/O happens in {@link inspectBaseDrift}.
 */
export function evaluateBaseDrift(
  facts: BaseDriftFacts,
  inputs: CollisionInputs,
): BaseDriftOutcome {
  if (!facts.validatedBaseSha) {
    return {
      kind: 'clear',
      reason: 'unknown_base',
      detail: 'no recorded base sha for this run; base drift cannot be evaluated',
    };
  }
  if (!facts.currentBaseSha) {
    return {
      kind: 'clear',
      reason: 'unknown_base',
      detail: 'could not resolve the current base sha; base drift cannot be evaluated',
    };
  }
  if (facts.validatedBaseSha === facts.currentBaseSha) {
    return {
      kind: 'clear',
      reason: 'no_drift',
      detail: `base is still at ${facts.currentBaseSha}`,
    };
  }

  const collision = findCollision({ ...facts, ...inputs });
  const moved = `base moved ${facts.validatedBaseSha} → ${facts.currentBaseSha}`;
  if (!collision) {
    return {
      kind: 'clear',
      reason: 'no_collision',
      detail: `${moved}, and this branch still merges cleanly`,
      moved: {
        fromSha: facts.validatedBaseSha,
        toSha: facts.currentBaseSha,
        basePaths: facts.basePaths,
        branchPaths: facts.branchPaths,
      },
    };
  }

  const { cause, overlap } = collision;
  return {
    kind: 'stale',
    cause,
    overlap,
    basePaths: facts.basePaths,
    branchPaths: facts.branchPaths,
    detail:
      `${moved} and collides with this branch: ${COLLISION_DETAIL[cause]} ` +
      `(${overlap.slice(0, 5).join(', ')}${
        overlap.length > 5 ? `, +${overlap.length - 5} more` : ''
      }); review and step results are stale`,
  };
}

/** Runs one git command in the worktree and returns stdout. */
export type GitRunner = (args: string[]) => Promise<string>;

/** Production {@link GitRunner}: git in the session worktree. */
export function worktreeGitRunner(worktreePath: string, env?: NodeJS.ProcessEnv): GitRunner {
  return async (args) => {
    const { stdout } = await execFileAsync('git', args, {
      cwd: worktreePath,
      env,
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return stdout;
  };
}

/**
 * Collect + decide in one call. Returns `clear` without touching git when the
 * run has no recorded base sha (rows that predate the column, and every unit
 * test that builds a run row by hand).
 */
export async function inspectBaseDrift(args: {
  worktreePath: string;
  baseBranch: string;
  validatedBaseSha: string | null;
  headSha: string;
  hazardPaths: readonly string[];
  env?: NodeJS.ProcessEnv;
  git?: GitRunner;
  onWarn?: (message: string) => void;
}): Promise<BaseDriftOutcome> {
  const facts = await collectBaseDriftFacts({
    baseBranch: args.baseBranch,
    validatedBaseSha: args.validatedBaseSha,
    headSha: args.headSha,
    git: args.git ?? worktreeGitRunner(args.worktreePath, args.env),
    onWarn: args.onWarn,
  });
  const { hazardPaths } = args;
  const { validatedBaseSha, currentBaseSha } = facts;
  let merge: TrialMerge | null = null;
  if (
    validatedBaseSha &&
    currentBaseSha &&
    validatedBaseSha !== currentBaseSha &&
    sharedHazardGround({ ...facts, hazardPaths }).length === 0
  ) {
    merge = await trialMerge({
      repoPath: args.worktreePath,
      env: args.env,
      additivePaths: additivePathsOf(await loadBaseDriftRules(args.worktreePath, args.onWarn)),
      base: validatedBaseSha,
      ours: currentBaseSha,
      theirs: args.headSha,
    });
    if (merge.kind === 'unknown') {
      args.onWarn?.(`trial merge failed, comparing changed files instead: ${merge.detail}`);
    }
  }
  return evaluateBaseDrift(facts, { hazardPaths, merge });
}

/**
 * Resolve the base commit this run's validation actually sits on, for the
 * run to record as its drift baseline. Returns null (never throws) when it
 * cannot be determined — the drift check then fails open for this run.
 *
 * **Merge-base, not `rev-parse origin/<base>`.** Reading the base tip after
 * the rebase returns whatever the tip is *now*, which is not necessarily
 * what the rebase used: if the base advanced in between, the run would
 * record the newer sha, and a later drift check comparing against it would
 * report `no_drift` and wave through validation that ran on the older base.
 * That is the exact hole this module exists to close.
 *
 * `git merge-base <head> origin/<base>` has no such window. After a rebase
 * onto base tip B1, HEAD descends from B1; if the base has since moved to
 * B2 (B1 an ancestor), the merge base is still exactly B1 — the commit the
 * reviewer and steps were validated against. It is derived from the local
 * history, so it cannot be raced by a concurrent fetch.
 */
export async function resolveBaseSha(args: {
  worktreePath: string;
  baseBranch: string;
  /** HEAD as of the post-rebase snapshot. Defaults to `HEAD`. */
  headSha?: string;
  env?: NodeJS.ProcessEnv;
  git?: GitRunner;
  onWarn?: (message: string) => void;
}): Promise<string | null> {
  const git = args.git ?? worktreeGitRunner(args.worktreePath, args.env);
  const head = args.headSha || 'HEAD';
  const failures: string[] = [];
  try {
    const sha = (await git(['merge-base', head, `origin/${args.baseBranch}`])).trim();
    if (sha) return sha;
    failures.push('merge-base returned empty output');
  } catch (err) {
    failures.push(`merge-base failed: ${describeError(err)}`);
  }
  // Fallbacks for a worktree with no remote-tracking ref for the base (the
  // merge-base above cannot resolve there). These carry the race described
  // above, so they are last resort, not the default.
  for (const ref of [`origin/${args.baseBranch}`, 'FETCH_HEAD']) {
    try {
      const sha = (await git(['rev-parse', ref])).trim();
      if (sha) {
        args.onWarn?.(
          `merge-base unavailable (${failures.join('; ')}); fell back to the ${ref} tip, ` +
            'which can race a base that moved since the rebase',
        );
        return sha;
      }
      failures.push(`rev-parse ${ref} returned empty output`);
    } catch (err) {
      failures.push(`rev-parse ${ref} failed: ${describeError(err)}`);
    }
  }
  // Nothing resolved. The run records a null baseline and the drift check
  // will fail open, so this log line is the only evidence the gate was
  // inert for this run. Keep it loud.
  args.onWarn?.(
    `could not resolve a base sha for origin/${args.baseBranch}; base drift will NOT be ` +
      `evaluated for this run (${failures.join('; ')})`,
  );
  return null;
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Read the four facts from git. Never throws: any failure degrades to a
 * fail-open shape ({@link evaluateBaseDrift} then returns `unknown_base`).
 */
export async function collectBaseDriftFacts(args: {
  baseBranch: string;
  validatedBaseSha: string | null;
  headSha: string;
  git: GitRunner;
  onWarn?: (message: string) => void;
}): Promise<BaseDriftFacts> {
  const empty: BaseDriftFacts = {
    validatedBaseSha: args.validatedBaseSha ?? null,
    currentBaseSha: null,
    basePaths: [],
    branchPaths: [],
  };
  if (!args.validatedBaseSha) {
    // Fail open, but never silently: a run with no recorded baseline is one
    // the gate cannot judge, and that has to be visible in the logs rather
    // than looking like a clean pass.
    args.onWarn?.('no recorded base sha for this run; base drift was NOT evaluated for this push');
    return empty;
  }

  let currentBaseSha: string;
  try {
    // FETCH_HEAD rather than refs/remotes/origin/<base>: a session worktree's
    // remote-tracking refs are not guaranteed to be configured, but the ref
    // we just fetched always is.
    await args.git(['fetch', '--no-tags', 'origin', args.baseBranch]);
    currentBaseSha = (await args.git(['rev-parse', 'FETCH_HEAD'])).trim();
  } catch (err) {
    args.onWarn?.(
      `could not resolve origin/${args.baseBranch}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return empty;
  }
  if (!currentBaseSha) return empty;
  if (currentBaseSha === args.validatedBaseSha) {
    return { ...empty, currentBaseSha };
  }

  try {
    const basePaths = splitPaths(
      await args.git(['diff', '--name-only', args.validatedBaseSha, currentBaseSha]),
    );
    const branchPaths = splitPaths(
      await args.git(['diff', '--name-only', args.validatedBaseSha, args.headSha]),
    );
    return { validatedBaseSha: args.validatedBaseSha, currentBaseSha, basePaths, branchPaths };
  } catch (err) {
    args.onWarn?.(
      `could not diff against origin/${args.baseBranch}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return empty;
  }
}

/**
 * Files `headSha` changes relative to `baseSha`, a rename as both its paths;
 * null when git cannot say.
 */
export async function branchChangedPaths(args: {
  worktreePath: string;
  baseSha: string;
  headSha: string;
  env?: NodeJS.ProcessEnv;
}): Promise<string[] | null> {
  const git = worktreeGitRunner(args.worktreePath, args.env);
  try {
    const out = await git([
      'diff',
      '--name-only',
      '-z',
      '--no-renames',
      args.baseSha,
      args.headSha,
    ]);
    return out.split('\0').filter(Boolean);
  } catch {
    return null;
  }
}

function splitPaths(stdout: string): string[] {
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/** Stable error code surfaced to API callers and logs when a run goes stale. */
export const BASE_BRANCH_MOVED_ERROR = 'base_branch_moved';

/** Message for a human who clicked push and got refused. */
export const BASE_BRANCH_MOVED_MESSAGE =
  'Since checks ran, the base branch gained changes that collide with this branch. ' +
  'Click Finalize Code Changes again to rebase and re-run review and tests.';

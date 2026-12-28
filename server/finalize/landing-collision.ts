/**
 * Must one approved run wait for another to land first?
 *
 * Yes when their changes conflict in git or share hazard-path ground (the
 * collision rule of base-drift.ts). Sharing a folder or a file is not enough,
 * and neither is a conflict the Finalize rebase resolves by itself.
 */
import {
  findCollision,
  sharedHazardGround,
  type Collision,
  type CollisionCause,
} from './base-drift.js';
import { withTrialMerger, type TrialMerge } from './trial-merge.js';

/** What a run would land. */
export interface LandingChange {
  worktreePath: string;
  /** Base commit the change sits on. */
  baseSha: string;
  headSha: string;
  /** Files the change touches. */
  paths: string[];
}

export interface LandingCollisionRules {
  hazardPaths: string[];
  additivePaths: string[];
  env?: NodeJS.ProcessEnv;
  onWarn?: (message: string) => void;
}

/** Collisions that cost the later run a rebase, but never a turn of its session. */
const SELF_RESOLVED: ReadonlySet<CollisionCause> = new Set(['registry', 'mechanical']);

export async function landingsCollide(
  ahead: LandingChange,
  behind: LandingChange,
  rules: LandingCollisionRules,
): Promise<boolean> {
  const ground = {
    basePaths: ahead.paths,
    branchPaths: behind.paths,
    hazardPaths: rules.hazardPaths,
  };
  if (sharedHazardGround(ground).length > 0) return true;
  const merge = await mergePair(ahead, behind, rules);
  if (merge.kind === 'unknown') {
    rules.onWarn?.(`trial merge of two runs failed, comparing their files: ${merge.detail}`);
  }
  const collision: Collision | null = findCollision({ ...ground, merge });
  return collision !== null && !SELF_RESOLVED.has(collision.cause);
}

/**
 * The two runs may sit on different base commits. Merging them as they are
 * would blame the newer run for what the base branch changed in between, so
 * one run's own change is first moved onto the other's base.
 */
function mergePair(
  ahead: LandingChange,
  behind: LandingChange,
  rules: LandingCollisionRules,
): Promise<TrialMerge> {
  return withTrialMerger(
    {
      repoPath: behind.worktreePath,
      otherRepos: [ahead.worktreePath],
      additivePaths: rules.additivePaths,
      env: rules.env,
    },
    async (merge) => {
      if (ahead.baseSha === behind.baseSha) {
        return merge(ahead.baseSha, ahead.headSha, behind.headSha);
      }
      const behindMoved = await merge(behind.baseSha, ahead.baseSha, behind.headSha);
      if ('tree' in behindMoved) return merge(ahead.baseSha, ahead.headSha, behindMoved.tree);
      const aheadMoved = await merge(ahead.baseSha, behind.baseSha, ahead.headSha);
      if ('tree' in aheadMoved) return merge(behind.baseSha, aheadMoved.tree, behind.headSha);
      return {
        kind: 'unknown',
        detail:
          behindMoved.kind === 'unknown'
            ? behindMoved.detail
            : 'neither change applies to the base commit of the other',
      };
    },
  );
}

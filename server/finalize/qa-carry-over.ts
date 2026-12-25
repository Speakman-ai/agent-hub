/**
 * May a QA pass recorded on one commit count for another?
 *
 * Only when a rebase is all that lies between them: the branch's own diff is
 * byte-identical, and the base moved only on files the branch does not touch.
 * Anything git cannot answer means no, and QA runs again.
 */
import type { GitRunner } from './base-drift.js';
import { parseRawDiff } from './qa-plan-change.js';

export interface QaTestedCommit {
  /** Merge base of `headSha` with the target branch. */
  baseSha: string;
  headSha: string;
}

export async function qaPassStillCounts(
  git: GitRunner,
  tested: QaTestedCommit,
  now: QaTestedCommit,
): Promise<boolean> {
  if (tested.headSha === now.headSha) return true;
  // Raw output names the exact blobs and modes on both sides of every path.
  const branchDiff = ({ baseSha, headSha }: QaTestedCommit) =>
    git(['diff', '--raw', '-z', '--no-abbrev', '--no-renames', baseSha, headSha]);
  try {
    const before = await branchDiff(tested);
    if (!before || before !== (await branchDiff(now))) return false;
    const own = new Set(parseRawDiff(before).map((f) => f.path));
    const moved = await git([
      'diff',
      '--name-only',
      '-z',
      '--no-renames',
      tested.baseSha,
      now.baseSha,
    ]);
    return !moved.split('\0').some((path) => own.has(path));
  } catch {
    return false;
  }
}

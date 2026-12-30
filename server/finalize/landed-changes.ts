/**
 * Which change that just landed on the base branch does this branch clash with?
 *
 * Asked when a branch that had passed fails on the combined code. With one
 * landed change the answer is certain. With several, the failure output is
 * searched for names a change introduced: a list-against-rule test prints the
 * entry it trips over, and that entry is new with the change that added it.
 */
import { worktreeGitRunner, type GitRunner } from './base-drift.js';

export interface LandedChange {
  sha: string;
  subject: string;
  /** Names this change introduced that the failure output mentions. */
  mentioned: string[];
}

export interface LandedChanges {
  baseBranch: string;
  /** Newest first, at most {@link MAX_LANDED}. */
  changes: LandedChange[];
  /** Landed changes beyond the ones listed. */
  more: number;
}

export const MAX_LANDED = 20;
const MAX_MENTIONED = 3;
/** Names looked up in the old base, per change. */
const MAX_LOOKUPS = 25;

/** Identifiers, kebab-case ids and paths long enough to mean something. */
const NAME = /[A-Za-z_][\w./-]{4,}[\w]/g;

const namesIn = (text: string): Set<string> => new Set(text.match(NAME) ?? []);

/** Null when git cannot list what landed. */
export async function findLandedChanges(args: {
  worktreePath: string;
  baseBranch: string;
  /** Base commit the branch had passed on. */
  fromSha: string;
  /** Base commit the failing checks ran on. */
  toSha: string;
  failureOutput: string;
  env?: NodeJS.ProcessEnv;
  git?: GitRunner;
}): Promise<LandedChanges | null> {
  const { baseBranch, fromSha, toSha } = args;
  const git = args.git ?? worktreeGitRunner(args.worktreePath, args.env);
  let landed: { sha: string; subject: string }[];
  try {
    const log = await git(['log', '--first-parent', '--format=%H%x09%s', `${fromSha}..${toSha}`]);
    landed = log
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const tab = line.indexOf('\t');
        return { sha: line.slice(0, tab), subject: line.slice(tab + 1) };
      });
  } catch {
    return null;
  }
  if (landed.length === 0) return null;

  const inFailure = namesIn(args.failureOutput);
  const isNew = async (name: string): Promise<boolean> => {
    try {
      await git(['grep', '-q', '-F', '-e', name, fromSha]);
      return false;
    } catch (err) {
      // 1 is "no match"; anything else is no answer.
      return (err as { code?: unknown }).code === 1;
    }
  };
  const changes: LandedChange[] = [];
  for (const { sha, subject } of landed.slice(0, MAX_LANDED)) {
    const mentioned: string[] = [];
    try {
      const diff = await git(['diff', '-U0', '--no-ext-diff', `${sha}^1`, sha]);
      const added = diff.split('\n').filter((l) => l.startsWith('+'));
      const names = [...namesIn(added.join('\n'))].filter((name) => inFailure.has(name));
      for (const name of names.slice(0, MAX_LOOKUPS)) {
        if (mentioned.length === MAX_MENTIONED) break;
        if (await isNew(name)) mentioned.push(name);
      }
    } catch {
      // Listed without a match: the diff may be too large to read.
    }
    changes.push({ sha, subject, mentioned });
  }
  return { baseBranch, changes, more: Math.max(0, landed.length - MAX_LANDED) };
}

const label = (c: LandedChange): string => `"${c.subject}" (${c.sha.slice(0, 9)})`;

/** Opening of the fix message: what clashes with what. */
export function composeCleanMergeClash(landed: LandedChanges): string {
  const { baseBranch, changes, more } = landed;
  const intro =
    `This branch had passed review and all checks. Since then ${baseBranch} gained changes that ` +
    'merge with it without a git conflict, and the combined code fails the check below.';
  const outro =
    `The branch is already rebased onto the new ${baseBranch}. Make the two changes work ` +
    'together here; nothing has been pushed.';
  const named = changes.filter((c) => c.mentioned.length > 0);
  const culprits = changes.length + more === 1 ? changes : named;
  const list = (items: LandedChange[]): string[] =>
    items.map(
      (c) =>
        `- ${label(c)}` +
        (c.mentioned.length > 0 ? `: the failure names ${c.mentioned.join(', ')}` : ''),
    );
  if (culprits.length > 0) {
    return [
      intro,
      '',
      `It clashes with ${culprits.length === 1 ? 'this newly landed change' : 'these newly landed changes'}:`,
      ...list(culprits),
      '',
      outro,
    ].join('\n');
  }
  return [
    intro,
    '',
    'The output does not name which one. It clashes with one of these newly landed changes:',
    ...list(changes),
    ...(more > 0 ? [`- and ${more} older`] : []),
    '',
    outro,
  ].join('\n');
}

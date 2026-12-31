/**
 * Would two changes conflict in git? Answered by merging them for real with
 * `git merge-tree`, touching no branch, index or worktree.
 *
 * Session worktrees are separate shallow clones, so two of them share neither
 * an object store nor enough history for git to find a merge base ("refusing
 * to merge unrelated histories"), and fetching between shallow clones is
 * refused. So nothing is fetched and no history is read: the caller names the
 * merge base, the three trees are wrapped in throwaway commits that make it
 * the parent, and objects of every repo involved are read in place as
 * alternates of a scratch store, which is deleted afterwards.
 *
 * Only exit codes 0 (clean) and 1 (conflict) of merge-tree are answers. The
 * rest is `unknown`, for the caller to decide.
 */
import { mkdtemp, rm, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import { execGit } from '../git-exec.js';
import { mergeAdditive } from './additive-merge.js';
import { classifyFileResolution } from './trivial-conflict-resolver.js';

export type TrialMerge =
  | { kind: 'clean'; tree: string }
  /** Conflicts only in registry files the Hub merges by itself; `tree` has them merged. */
  | { kind: 'additive'; tree: string; files: string[] }
  /**
   * Conflicts the Finalize rebase resolves without the session, not all of
   * them in registries: whitespace, import order, lockfiles. In `tree` a
   * lockfile is only a stand-in, since the rebase regenerates it with npm.
   */
  | { kind: 'mechanical'; tree: string; files: string[] }
  | { kind: 'conflict'; files: string[] }
  | { kind: 'unknown'; detail: string };

/**
 * Merge `theirs` into `ours` as changes made since `base`. Each is a commit or
 * tree. A null base takes the merge base from history, which must be complete.
 */
export type TrialMerger = (
  base: string | null,
  ours: string,
  theirs: string,
) => Promise<TrialMerge>;

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Agent Hub',
  GIT_AUTHOR_EMAIL: 'trial-merge@agent-hub.local',
  GIT_COMMITTER_NAME: 'Agent Hub',
  GIT_COMMITTER_EMAIL: 'trial-merge@agent-hub.local',
};

export interface TrialMergeArgs {
  /** Repo git runs in; its attributes apply. */
  repoPath: string;
  /** Other repos the merged commits live in. */
  otherRepos?: string[];
  /** Paths to merge by keeping both sides' entries (additive-merge.ts). */
  additivePaths?: string[];
  env?: NodeJS.ProcessEnv;
}

/** Git in `repoPath` that also sees the trees the merges made; they are gone once `fn` returns. */
export type TrialGit = (gitArgs: string[]) => Promise<string>;

/** Run `fn` with a merger over the given repos. Never throws on its own account. */
export async function withTrialMerger<T>(
  args: TrialMergeArgs,
  fn: (merge: TrialMerger, git: TrialGit) => Promise<T>,
): Promise<T> {
  let scratch: string | null = null;
  try {
    let merge: TrialMerger;
    let git: TrialGit;
    try {
      scratch = await mkdtemp(path.join(os.tmpdir(), 'trial-merge-'));
      ({ merge, git } = await createMerger(args, scratch));
    } catch (err) {
      const detail = describe(err);
      merge = async () => ({ kind: 'unknown', detail });
      git = () => Promise.reject(err);
    }
    return await fn(merge, git);
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

/** One trial merge in one repo. */
export function trialMerge(
  args: TrialMergeArgs & { base: string | null; ours: string; theirs: string },
): Promise<TrialMerge> {
  return withTrialMerger(args, (merge) => merge(args.base, args.ours, args.theirs));
}

async function createMerger(
  args: TrialMergeArgs,
  scratch: string,
): Promise<{ merge: TrialMerger; git: TrialGit }> {
  const exec = async (
    gitArgs: string[],
    cwd: string,
    extraEnv: NodeJS.ProcessEnv = {},
  ): Promise<string> => {
    const { stdout } = await execGit(gitArgs, {
      cwd,
      env: { ...(args.env ?? process.env), ...extraEnv },
      timeout: 60_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    return stdout;
  };
  const stores: string[] = [];
  for (const repo of [args.repoPath, ...(args.otherRepos ?? [])]) {
    const found = await exec(
      ['rev-parse', '--path-format=absolute', '--git-path', 'objects'],
      repo,
    );
    stores.push(found.trim());
  }
  const objectEnv = {
    ...IDENTITY,
    GIT_OBJECT_DIRECTORY: scratch,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: stores.join(path.delimiter),
  };
  const git = (gitArgs: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<string> =>
    exec(gitArgs, args.repoPath, { ...objectEnv, ...extraEnv });
  const commitTree = async (rev: string, parent?: string): Promise<string> =>
    (
      await git([
        'commit-tree',
        `${rev}^{tree}`,
        ...(parent ? ['-p', parent] : []),
        '-m',
        'trial merge',
      ])
    ).trim();
  const additive = new Set(args.additivePaths ?? []);
  let files = 0;

  /** One conflicted file as the rebase would resolve it (rebase.ts); null when it would not. */
  const resolveFile = async (
    tree: string,
    file: string,
    sides: ConflictSide[],
  ): Promise<{ text: string; additive: boolean } | null> => {
    const blobs = new Map<string, string>();
    for (const side of sides) blobs.set(side.stage, await git(['cat-file', 'blob', side.oid]));
    const [base, ours, theirs] = ['1', '2', '3'].map((stage) => blobs.get(stage));
    if (ours === undefined || theirs === undefined) return null;
    if (additive.has(file) && base !== undefined) {
      const merged = await mergeAdditive({ path: file, base, ours, theirs });
      if (merged.ok) return { text: merged.text, additive: true };
    }
    // The merged tree holds the file with the conflict markers a rebase leaves.
    const marked = await git(['cat-file', 'blob', `${tree}:${file}`]);
    const resolution = classifyFileResolution(file, marked);
    if (resolution.kind === 'non-trivial') return null;
    if (resolution.kind === 'lockfile') return { text: ours, additive: false };
    return { text: resolution.resolvedText ?? marked, additive: false };
  };

  /** The merge with every conflict resolved; null when one needs the session. */
  const resolveConflicts = async (
    tree: string,
    conflicts: Map<string, ConflictSide[]>,
  ): Promise<{ tree: string; additive: boolean } | null> => {
    let allAdditive = true;
    const GIT_INDEX_FILE = path.join(scratch, `index-${++files}`);
    await git(['read-tree', tree], { GIT_INDEX_FILE });
    for (const [file, sides] of conflicts) {
      const mode = sides[0].mode;
      // The same kind of plain file on every side that has it.
      if (!mode.startsWith('100') || sides.some((s) => s.mode !== mode)) return null;
      const resolved = await resolveFile(tree, file, sides);
      if (!resolved) return null;
      allAdditive &&= resolved.additive;
      const body = path.join(scratch, `blob-${++files}`);
      await writeFile(body, resolved.text);
      const oid = (await git(['hash-object', '-w', '--no-filters', body])).trim();
      await git(['update-index', '--cacheinfo', `${mode},${oid},${file}`], { GIT_INDEX_FILE });
    }
    const merged = (await git(['write-tree'], { GIT_INDEX_FILE })).trim();
    return { tree: merged, additive: allAdditive };
  };

  const merge: TrialMerger = async (base, ours, theirs) => {
    try {
      let sides = [ours, theirs];
      if (base !== null) {
        const root = await commitTree(base);
        sides = await Promise.all(sides.map((side) => commitTree(side, root)));
      }
      let stdout: string;
      try {
        stdout = await git(['merge-tree', '--write-tree', '-z', '--no-messages', ...sides]);
        return { kind: 'clean', tree: stdout.split('\0')[0].trim() };
      } catch (err) {
        const failed = err as { code?: unknown; stdout?: unknown };
        if (failed.code !== 1 || typeof failed.stdout !== 'string') throw err;
        stdout = failed.stdout;
      }
      const { tree, conflicts } = parseConflicts(stdout);
      const paths = [...conflicts.keys()].sort();
      if (paths.length > 0) {
        const resolved = await resolveConflicts(tree, conflicts).catch(() => null);
        if (resolved) {
          const kind = resolved.additive ? 'additive' : 'mechanical';
          return { kind, tree: resolved.tree, files: paths };
        }
      }
      return { kind: 'conflict', files: paths };
    } catch (err) {
      return { kind: 'unknown', detail: describe(err) };
    }
  };
  return { merge, git: (gitArgs) => git(gitArgs) };
}

interface ConflictSide {
  mode: string;
  oid: string;
  stage: string;
}

/** `<tree>\0` then `<mode> <oid> <stage>\t<path>\0` per side of each conflict. */
function parseConflicts(stdout: string): {
  tree: string;
  conflicts: Map<string, ConflictSide[]>;
} {
  const [tree, ...entries] = stdout.split('\0');
  const conflicts = new Map<string, ConflictSide[]>();
  for (const entry of entries) {
    const match = /^(\d+) ([0-9a-f]+) ([123])\t([\s\S]+)$/.exec(entry);
    if (!match) continue;
    const [, mode, oid, stage, file] = match;
    conflicts.set(file, [...(conflicts.get(file) ?? []), { mode, oid, stage }]);
  }
  return { tree: tree.trim(), conflicts };
}

function describe(err: unknown): string {
  const stderr = (err as { stderr?: unknown })?.stderr;
  if (typeof stderr === 'string' && stderr.trim()) return stderr.trim();
  return err instanceof Error ? err.message : String(err);
}

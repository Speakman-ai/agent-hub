/**
 * Read-only git queries against a hosted bare repo for
 * native PRs: diff, changed files, commits, shortstat, mergeability.
 *
 * Everything here shells out to real `git` with `-C <bareRepo>`; no
 * worktree or checkout is ever needed. Mergeability uses
 * `git merge-tree --write-tree` (git ≥ 2.38) — asserted once via
 * {@link assertMergeTreeSupport}.
 */

import { execGit } from '../git-exec.js';
import { readBranchTips } from './ref-files.js';
import { createShaMemo } from './sha-memo.js';

const GIT_TIMEOUT_MS = 60_000;
/** Diff output cap — same ballpark as the GitHub API's diff truncation. */
const MAX_DIFF_BYTES = 16 * 1024 * 1024;

export async function git(repoPath: string, args: string[]): Promise<string> {
  const { stdout } = await execGit(['-C', repoPath, ...args], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: MAX_DIFF_BYTES,
  });
  return stdout;
}

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export const isFullSha = (rev: string): boolean => FULL_SHA.test(rev);

const outputMemo = createShaMemo<string>({
  sizeOf: (out) => out.length,
  maxSize: 32 * 1024 * 1024,
});

/**
 * {@link git} for a command whose output depends only on the commits `revs`,
 * all of which must appear in `args`. The output is remembered, so reads of a
 * PR that did not move start no process. Build every such read on this. A rev
 * that is not a full SHA can move, and is read each time.
 */
export function gitAtCommits(repoPath: string, revs: string[], args: string[]): Promise<string> {
  if (!revs.every(isFullSha)) return git(repoPath, args);
  return outputMemo.get([repoPath, ...args], () => git(repoPath, args));
}

/** Merge base of two commits. Throws when they share no history. */
export async function mergeBase(repoPath: string, a: string, b: string): Promise<string> {
  return (await gitAtCommits(repoPath, [a, b], ['merge-base', a, b])).trim();
}

/** Commits on `base` that `head` does not contain. */
export async function commitsBehind(
  repoPath: string,
  baseSha: string,
  headSha: string,
): Promise<number> {
  const args = ['rev-list', '--count', `${headSha}..${baseSha}`];
  const out = await gitAtCommits(repoPath, [baseSha, headSha], args);
  return Number.parseInt(out.trim(), 10) || 0;
}

let mergeTreeChecked = false;

/**
 * `git merge-tree --write-tree` shipped in git 2.38. Checked once per
 * process with a clear error so a misprovisioned host fails loudly at
 * the first merge instead of with a cryptic exit code.
 */
export async function assertMergeTreeSupport(): Promise<void> {
  if (mergeTreeChecked) return;
  const { stdout } = await execGit(['--version'], { timeout: 10_000 });
  const match = stdout.match(/git version (\d+)\.(\d+)/);
  if (!match) throw new Error(`could not parse git version from: ${stdout.trim()}`);
  const [major, minor] = [Number(match[1]), Number(match[2])];
  if (major < 2 || (major === 2 && minor < 38)) {
    throw new Error(
      `Agent Hub-hosted PR merges require git >= 2.38 (for merge-tree --write-tree); found ${stdout.trim()}`,
    );
  }
  mergeTreeChecked = true;
}

export async function revParse(repoPath: string, ref: string): Promise<string | null> {
  if (ref.startsWith('refs/heads/')) {
    const branch = ref.slice('refs/heads/'.length);
    const tips = await readBranchTips(repoPath, new Set([branch]));
    if (tips) return tips.get(branch) ?? null;
  }
  try {
    return (await git(repoPath, ['rev-parse', '--verify', `${ref}^{commit}`])).trim();
  } catch {
    return null;
  }
}

/** Tip commits of the named branches, read live. Missing branches are left out. */
export async function branchTips(
  repoPath: string,
  branches: Iterable<string>,
): Promise<Map<string, string>> {
  const wanted = new Set(branches);
  const tips = new Map<string, string>();
  if (wanted.size === 0) return tips;
  const fromFiles = await readBranchTips(repoPath, wanted);
  if (fromFiles) return fromFiles;
  const out = await git(repoPath, [
    'for-each-ref',
    '--format=%(objectname) %(refname)',
    ...[...wanted].map((branch) => `refs/heads/${branch}`),
  ]);
  for (const line of out.split('\n')) {
    const space = line.indexOf(' ');
    if (space < 0) continue;
    // A pattern also matches everything below it, like a folder.
    const branch = line.slice(space + 1).replace(/^refs\/heads\//, '');
    if (wanted.has(branch)) tips.set(branch, line.slice(0, space));
  }
  return tips;
}

/** Does `filePath` exist as a blob in the tree of `commitSha`? */
export async function blobExistsAtCommit(
  repoPath: string,
  commitSha: string,
  filePath: string,
): Promise<boolean> {
  try {
    await git(repoPath, ['cat-file', '-e', `${commitSha}:${filePath}`]);
    return true;
  } catch {
    return false;
  }
}

export interface MergeTreeResult {
  mergeable: boolean;
  /** Tree OID when mergeable. */
  treeOid: string | null;
  /** Conflict detail (file list) when not mergeable. */
  conflictDetail: string | null;
}

/**
 * Dry-run merge of `headSha` into `baseSha` without touching any
 * worktree. Exit 0 → clean (stdout line 1 = tree OID); exit 1 →
 * conflicts (stdout carries the conflicted-file sections).
 */
export async function mergeTree(
  repoPath: string,
  baseSha: string,
  headSha: string,
): Promise<MergeTreeResult> {
  await assertMergeTreeSupport();
  try {
    const stdout = await git(repoPath, [
      'merge-tree',
      '--write-tree',
      '--messages',
      baseSha,
      headSha,
    ]);
    const treeOid = stdout.split('\n', 1)[0]?.trim() || null;
    return { mergeable: true, treeOid, conflictDetail: null };
  } catch (err: unknown) {
    // Exit 1 = conflicts; anything else is a real failure.
    const e = err as { code?: number; stdout?: string; message?: string };
    if (e.code === 1) {
      const detail = (e.stdout ?? '').split('\n').slice(1).join('\n').trim();
      return { mergeable: false, treeOid: null, conflictDetail: detail || 'merge conflicts' };
    }
    throw err;
  }
}

const mergeableMemo = createShaMemo<boolean>();

/** Whether two commits merge cleanly, worked out once per pair. */
export function commitsMergeCleanly(
  repoPath: string,
  baseSha: string,
  headSha: string,
): Promise<boolean> {
  return mergeableMemo.get(
    [repoPath, baseSha, headSha],
    async () => (await mergeTree(repoPath, baseSha, headSha)).mergeable,
  );
}

/** Unified diff `base...head` (three-dot: changes introduced by head). */
export async function prDiff(repoPath: string, baseSha: string, headSha: string): Promise<string> {
  return gitAtCommits(repoPath, [baseSha, headSha], ['diff', `${baseSha}...${headSha}`]);
}

export interface PrFileEntry {
  filename: string;
  status: 'added' | 'removed' | 'modified' | 'renamed';
  additions: number;
  deletions: number;
  patch?: string;
}

/**
 * Changed files with per-file add/delete counts and patches — field names
 * deliberately match the GitHub `pulls/:n/files` shape consumed by the
 * existing client (`pr-read-fetch.ts` contract).
 */
export async function prFiles(
  repoPath: string,
  baseSha: string,
  headSha: string,
): Promise<PrFileEntry[]> {
  const range = `${baseSha}...${headSha}`;
  const read = (args: string[]) => gitAtCommits(repoPath, [baseSha, headSha], args);
  const [numstatOut, statusOut] = await Promise.all([
    read(['diff', '--numstat', range]),
    read(['diff', '--name-status', '-M', range]),
  ]);

  const statusByFile = new Map<string, PrFileEntry['status']>();
  for (const line of statusOut.split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    const code = parts[0]?.[0];
    if (code === 'R' && parts[2]) {
      statusByFile.set(parts[2], 'renamed');
    } else if (code === 'A' && parts[1]) {
      statusByFile.set(parts[1], 'added');
    } else if (code === 'D' && parts[1]) {
      statusByFile.set(parts[1], 'removed');
    } else if (parts[1]) {
      statusByFile.set(parts[1], 'modified');
    }
  }

  const entries: PrFileEntry[] = [];
  for (const line of numstatOut.split('\n')) {
    if (!line.trim()) continue;
    const [adds, dels, ...nameParts] = line.split('\t');
    let filename = nameParts.join('\t');
    // Rename numstat shape: `1\t2\told => new` or `{a => b}/c`. Use the
    // post-rename side so it matches the name-status map.
    const arrow = filename.lastIndexOf(' => ');
    if (arrow >= 0 && !filename.includes('{')) {
      filename = filename.slice(arrow + 4);
    }
    entries.push({
      filename,
      status: statusByFile.get(filename) ?? 'modified',
      additions: adds === '-' ? 0 : Number(adds),
      deletions: dels === '-' ? 0 : Number(dels),
    });
  }

  // Per-file patches (best-effort; binary files yield no patch).
  for (const entry of entries.slice(0, 100)) {
    try {
      const patch = await read(['diff', range, '--', entry.filename]);
      if (patch.trim()) entry.patch = patch;
    } catch {
      // skip patch for unreadable entries
    }
  }
  return entries;
}

export interface PrCommitEntry {
  sha: string;
  subject: string;
  author: string;
  date: string;
}

export async function prCommits(
  repoPath: string,
  baseSha: string,
  headSha: string,
): Promise<PrCommitEntry[]> {
  const out = await gitAtCommits(
    repoPath,
    [baseSha, headSha],
    ['log', '--format=%H%x1f%s%x1f%an%x1f%aI', `${baseSha}..${headSha}`],
  );
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sha, subject, author, date] = line.split('\x1f');
      return { sha, subject, author, date };
    });
}

export interface PrDiffStat {
  additions: number;
  deletions: number;
  changedFiles: number;
}

export async function prDiffStat(
  repoPath: string,
  baseSha: string,
  headSha: string,
): Promise<PrDiffStat> {
  const out = await gitAtCommits(
    repoPath,
    [baseSha, headSha],
    ['diff', '--shortstat', `${baseSha}...${headSha}`],
  );
  const files = out.match(/(\d+) files? changed/);
  const adds = out.match(/(\d+) insertions?\(\+\)/);
  const dels = out.match(/(\d+) deletions?\(-\)/);
  return {
    changedFiles: files ? Number(files[1]) : 0,
    additions: adds ? Number(adds[1]) : 0,
    deletions: dels ? Number(dels[1]) : 0,
  };
}

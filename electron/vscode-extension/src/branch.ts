/**
 * The worktree's current branch, read from its HEAD file. A session worktree
 * has a `.git` file pointing at the repo's worktree dir, so the HEAD lives
 * outside the workspace and a workspace file watcher would not see it.
 */
import fs from 'fs';
import path from 'path';

/** Branch name from HEAD contents; a short commit for a detached HEAD. */
export function parseHead(content: string): string | null {
  const text = content.trim();
  const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(text);
  if (ref) return ref[1];
  if (/^[0-9a-f]{40,64}$/i.test(text)) return text.slice(0, 7);
  return null;
}

export function gitHeadPath(folder: string): string | null {
  const dotGit = path.join(folder, '.git');
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dotGit);
  } catch {
    return null;
  }
  if (stat.isDirectory()) return path.join(dotGit, 'HEAD');
  try {
    const match = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
    return match ? path.join(path.resolve(folder, match[1].trim()), 'HEAD') : null;
  } catch {
    return null;
  }
}

export function readBranch(headPath: string | null): string | null {
  if (!headPath) return null;
  try {
    return parseHead(fs.readFileSync(headPath, 'utf8'));
  } catch {
    return null;
  }
}

export interface BranchWatch {
  current(): string | null;
  dispose(): void;
}

/** Calls `onChange` whenever the branch differs from the last one seen. Polls HEAD's stat. */
export function watchBranch(
  folder: string,
  onChange: (branch: string | null) => void,
  intervalMs = 2_000,
): BranchWatch {
  let headPath = gitHeadPath(folder);
  let branch = readBranch(headPath);
  let disposed = false;
  const listener = () => {
    const next = readBranch(headPath);
    if (next === branch) return;
    branch = next;
    onChange(branch);
  };
  const watch = (head: string) =>
    fs.watchFile(head, { interval: intervalMs, persistent: false }, listener);
  // A folder that is not a repository shows no branch until `git init` runs in it.
  let poll: ReturnType<typeof setInterval> | null = null;
  if (headPath) watch(headPath);
  else {
    poll = setInterval(() => {
      const found = gitHeadPath(folder);
      if (!found || disposed) return;
      clearInterval(poll!);
      poll = null;
      headPath = found;
      watch(found);
      listener();
    }, intervalMs);
    poll.unref?.();
  }
  return {
    current: () => branch,
    dispose: () => {
      disposed = true;
      if (poll) clearInterval(poll);
      if (headPath) fs.unwatchFile(headPath, listener);
    },
  };
}

/**
 * Whether git ignores a file, for the editor AI features: Tab completions
 * and inline edit never send an ignored file to a model, since ignored files
 * are where local secrets and private config usually live.
 *
 * Answers come from the built-in git extension's `checkIgnore`, which runs
 * `git check-ignore` and so follows nested .gitignore files, the
 * repository's info/exclude and the user's global excludes. Answers are
 * cached per file and lookups made in the same tick share one git process
 * per repository, so typing never starts one.
 *
 * Git reads more ignore sources than can be watched reliably (ancestor
 * .gitignore files outside the workspace, global excludes, config that
 * moves them), so a cached answer is only good for ANSWER_TTL_MS: whatever
 * git reads takes effect by then without any watcher. Watchers on the known
 * sources (.gitignore files in each repository, its exclude file, the global
 * excludes file and the config choosing it), renames and repositories
 * opening or closing drop the cache at once.
 *
 * A file only counts as not ignored when git says so. Files in no repository
 * the git extension has open, and every file when the extension is missing,
 * off or failing, are asked of git directly (`rev-parse --show-toplevel`,
 * then one `check-ignore` per repository); a file git confirms is in no
 * repository is not ignored. When git cannot answer, the file is blocked
 * (nothing is sent, `isBlocked` says so) and checked again after a short wait.
 */

/** How long an answer is trusted before git is asked again. */
export const ANSWER_TTL_MS = 30_000;

/** How long a file whose check failed stays blocked before git is asked again. */
export const FAILED_CHECK_RETRY_MS = 30_000;
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

export interface Disposable {
  dispose(): unknown;
}
type Event<T> = (listener: (value: T) => unknown) => Disposable;

/** The parts of the git extension's Repository this uses. */
export interface GitRepositoryLike {
  readonly rootUri: { fsPath: string };
  checkIgnore(paths: string[]): Promise<Set<string>>;
}

/** The parts of the git extension's API (version 1) this uses. */
export interface GitApiLike {
  readonly state: 'uninitialized' | 'initialized';
  readonly onDidChangeState: Event<'uninitialized' | 'initialized'>;
  readonly repositories: readonly GitRepositoryLike[];
  readonly onDidOpenRepository: Event<GitRepositoryLike>;
  readonly onDidCloseRepository: Event<GitRepositoryLike>;
}

/** Git run directly, without the git extension. */
export interface DirectGit {
  /**
   * The repository root holding `dir`; null only when git confirms `dir` is
   * in no repository. Rejects when git cannot answer.
   */
  rootFor(dir: string): Promise<string | null>;
  /** Which of `paths` (absolute, inside `root`) git ignores. Rejects when git fails. */
  checkIgnore(root: string, paths: string[]): Promise<Set<string>>;
}

export interface GitIgnoreCheck {
  /**
   * The cached answer under the current ignore rules, or undefined when it is
   * not known (never asked, or dropped by an invalidate). Callers re-read it
   * right before sending, since the rules can change after `check` answered.
   */
  peek(fsPath: string): boolean | undefined;
  /**
   * Whether git ignores the file. Never rejects: a failed check answers true
   * (blocked) without caching it, and is retried after FAILED_CHECK_RETRY_MS.
   */
  check(fsPath: string): Promise<boolean>;
  /** True while a file is blocked because git could not answer for it. */
  isBlocked(fsPath: string): boolean;
  /** Forget every answer (an ignore file changed, a file was renamed). */
  invalidate(): void;
  /** Called after answers change, so a status can be drawn again. */
  onDidChange(listener: () => void): Disposable;
  dispose(): void;
}

function isWithin(root: string, file: string, sep: string): boolean {
  const r = root.endsWith(sep) ? root : root + sep;
  return sep === '\\' ? file.toLowerCase().startsWith(r.toLowerCase()) : file.startsWith(r);
}

/**
 * Where git keeps a repository's data. In a linked worktree or a submodule
 * `.git` is a file pointing at the real git directory, and a worktree shares
 * the main repository's common directory (its config and info/exclude),
 * often outside the workspace. Null when the folder has no readable `.git`.
 */
export function gitDirsFor(root: string): { gitDir: string; commonDir: string } | null {
  const dotGit = path.join(root, '.git');
  let gitDir = dotGit;
  try {
    if (fs.statSync(dotGit).isFile()) {
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'));
      if (!m) return null;
      gitDir = path.resolve(root, m[1]);
    }
  } catch {
    return null;
  }
  let commonDir = gitDir;
  try {
    const rel = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
    if (rel) commonDir = path.resolve(gitDir, rel);
  } catch {
    // Not a linked worktree: the git directory is the common one.
  }
  return { gitDir, commonDir };
}

/** The info/exclude file git reads for a repository. */
export function excludeFileFor(root: string): string | null {
  const dirs = gitDirsFor(root);
  return dirs ? path.join(dirs.commonDir, 'info', 'exclude') : null;
}

export interface GitEnv {
  home: string;
  xdgConfigHome?: string;
}

function xdgGitDir(env: GitEnv): string {
  return path.join(env.xdgConfigHome || path.join(env.home, '.config'), 'git');
}

/** Git config files that can set core.excludesFile for a repository. */
export function gitConfigFilesFor(root: string, env: GitEnv): string[] {
  const files = [path.join(env.home, '.gitconfig'), path.join(xdgGitDir(env), 'config')];
  const dirs = gitDirsFor(root);
  if (dirs) {
    files.push(path.join(dirs.commonDir, 'config'));
    if (dirs.gitDir !== dirs.commonDir) files.push(path.join(dirs.gitDir, 'config.worktree'));
  }
  return files;
}

/** Runs git with `args` in `cwd` and resolves its stdout; rejects on a non-zero exit. */
export type RunGit = (args: string[], cwd: string) => Promise<string>;

/**
 * The global excludes file git reads for a repository: core.excludesFile
 * when set (from any config level), else git's default under the XDG
 * config directory.
 */
export async function globalExcludesFileFor(
  root: string,
  env: GitEnv,
  runGit: RunGit,
): Promise<string> {
  try {
    const value = (await runGit(['config', '--path', 'core.excludesFile'], root)).trim();
    if (value) return path.resolve(root, value);
  } catch {
    // Unset (git exits 1) or git missing: the default applies.
  }
  return path.join(xdgGitDir(env), 'ignore');
}

/** The innermost open repository holding the file, as the git extension picks one. */
export function repositoryFor(
  repositories: readonly GitRepositoryLike[],
  fsPath: string,
  sep: string = path.sep,
): GitRepositoryLike | null {
  let best: GitRepositoryLike | null = null;
  for (const repo of repositories) {
    const root = repo.rootUri.fsPath;
    if (!isWithin(root, fsPath, sep)) continue;
    if (!best || root.length > best.rootUri.fsPath.length) best = repo;
  }
  return best;
}

export function createGitIgnoreCheck(deps: {
  /** Resolves to null when the git extension is missing or turned off. */
  getApi: () => Promise<GitApiLike | null>;
  log?: (message: string) => void;
  sep?: string;
  /** Watch the ignore sources git reads for a repository, calling `onChange` when one changes. */
  watchRepository?: (root: string, onChange: () => void) => Disposable | null;
  now?: () => number;
  /** How long an answer is trusted; ANSWER_TTL_MS by default. */
  ttlMs?: number;
  /**
   * Asks git directly, for files no open repository of the git extension
   * holds. Without it such files are blocked rather than allowed.
   */
  direct?: DirectGit;
}): GitIgnoreCheck {
  const sep = deps.sep ?? path.sep;
  const now = deps.now ?? (() => Date.now());
  const ttlMs = deps.ttlMs ?? ANSWER_TTL_MS;
  const cache = new Map<string, { ignored: boolean; until: number }>();
  /** The answer still trusted for a file; an expired one is dropped. */
  function cached(fsPath: string): boolean | undefined {
    const entry = cache.get(fsPath);
    if (!entry) return undefined;
    if (now() < entry.until) return entry.ignored;
    cache.delete(fsPath);
    return undefined;
  }
  /** Files whose check failed: blocked until this time, then asked again. */
  const blockedUntil = new Map<string, number>();
  const inFlight = new Map<string, Promise<boolean>>();
  const watched = new Map<string, Disposable | null>();
  /** null: git failed, so there is no answer to act on. */
  let queue: Array<{ fsPath: string; resolve: (ignored: boolean | null) => void }> = [];
  let scheduled = false;
  /** Bumped by invalidate: answers from checks started before it are not cached. */
  let generation = 0;
  const listeners = new Set<() => void>();
  const subscriptions: Disposable[] = [];
  let apiPromise: Promise<GitApiLike | null> | null = null;
  let subscribed = false;
  /** Repository root per folder, from the direct git lookup. */
  const roots = new Map<string, { root: Promise<string | null>; until: number }>();
  let disposed = false;

  const changed = () => {
    for (const l of [...listeners]) l();
  };

  function api(): Promise<GitApiLike | null> {
    apiPromise ??= deps
      .getApi()
      .catch(() => null)
      .then((a) => {
        // Not available now: ask again on a later check rather than give up for good.
        if (!a) apiPromise = null;
        if (a && !subscribed) {
          subscribed = true;
          subscriptions.push(
            a.onDidOpenRepository((repo) => {
              watch(repo);
              invalidate();
            }),
            a.onDidCloseRepository((repo) => {
              const root = repo.rootUri.fsPath;
              watched.get(root)?.dispose();
              watched.delete(root);
              invalidate();
            }),
          );
        }
        return a;
      });
    return apiPromise;
  }

  function watch(repo: GitRepositoryLike): void {
    const root = repo.rootUri.fsPath;
    if (!deps.watchRepository || watched.has(root)) return;
    try {
      watched.set(
        root,
        deps.watchRepository(root, () => invalidate()),
      );
    } catch (err) {
      watched.set(root, null);
      deps.log?.(`Could not watch ${root}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Waits for the git extension to finish finding repositories. */
  function ready(a: GitApiLike): Promise<void> {
    if (a.state === 'initialized') return Promise.resolve();
    return new Promise((resolve) => {
      const sub = a.onDidChangeState((state) => {
        if (state !== 'initialized') return;
        sub.dispose();
        resolve();
      });
      subscriptions.push(sub);
    });
  }

  async function flush(): Promise<void> {
    scheduled = false;
    const batch = queue;
    queue = [];
    const answer = (fsPath: string, ignored: boolean | null) => {
      for (const q of batch) if (q.fsPath === fsPath) q.resolve(ignored);
    };
    const a = await api();
    const byRoot = new Map<string, string[]>();
    const add = (root: string, fsPath: string) => {
      const list = byRoot.get(root) ?? [];
      if (!list.includes(fsPath)) list.push(fsPath);
      byRoot.set(root, list);
    };
    const viaExtension = new Map<string, GitRepositoryLike>();
    const unmatched: string[] = [];
    if (a) {
      await ready(a);
      for (const repo of a.repositories) watch(repo);
    }
    for (const { fsPath } of batch) {
      const repo = a ? repositoryFor(a.repositories, fsPath, sep) : null;
      if (repo) {
        viaExtension.set(repo.rootUri.fsPath, repo);
        add(repo.rootUri.fsPath, fsPath);
      } else if (!unmatched.includes(fsPath)) unmatched.push(fsPath);
    }
    // Files no open repository holds: only git itself may say they are in none.
    await Promise.all(
      unmatched.map(async (fsPath) => {
        if (!deps.direct) return answer(fsPath, null);
        try {
          const root = await rootFor(path.dirname(fsPath));
          if (root === null) answer(fsPath, false);
          else add(root, fsPath);
        } catch (err) {
          deps.log?.(`git rev-parse failed: ${errorText(err)}`);
          answer(fsPath, null);
        }
      }),
    );
    await Promise.all(
      [...byRoot].map(async ([root, paths]) => {
        const repo = viaExtension.get(root);
        let ignored: Set<string>;
        try {
          if (repo) ignored = await repo.checkIgnore(paths);
          else ignored = await deps.direct!.checkIgnore(root, paths);
        } catch (err) {
          // A file in a submodule git has not opened, or a git failure: no answer to act on.
          deps.log?.(`git check-ignore failed: ${errorText(err)}`);
          for (const p of paths) answer(p, null);
          return;
        }
        for (const p of paths) answer(p, ignored.has(p));
      }),
    );
  }

  function rootFor(dir: string): Promise<string | null> {
    const entry = roots.get(dir);
    if (entry && now() < entry.until) return entry.root;
    const root = deps.direct!.rootFor(dir);
    roots.set(dir, { root, until: now() + ttlMs });
    // A failure is not remembered: the next check asks again.
    root.catch(() => {
      if (roots.get(dir)?.root === root) roots.delete(dir);
    });
    return root;
  }

  function check(fsPath: string): Promise<boolean> {
    if (disposed) return Promise.resolve(true);
    const known = cached(fsPath);
    if (known !== undefined) return Promise.resolve(known);
    const until = blockedUntil.get(fsPath);
    if (until !== undefined && now() < until) return Promise.resolve(true);
    const running = inFlight.get(fsPath);
    if (running) return running;
    const started = generation;
    const p = new Promise<boolean | null>((resolve) => {
      queue.push({ fsPath, resolve });
      if (!scheduled) {
        scheduled = true;
        queueMicrotask(() => {
          flush().catch(() => {
            for (const q of queue.splice(0)) q.resolve(null);
          });
        });
      }
    }).then((ignored): boolean | Promise<boolean> => {
      if (inFlight.get(fsPath) === p) inFlight.delete(fsPath);
      if (disposed) return true;
      // The ignore rules changed while git answered: the answer may be stale,
      // so it is never handed out; ask again under the current rules.
      if (generation !== started) return check(fsPath);
      if (ignored === null) {
        // Blocked, never cached as allowed; asked again after the wait.
        blockedUntil.set(fsPath, now() + FAILED_CHECK_RETRY_MS);
        changed();
        return true;
      }
      blockedUntil.delete(fsPath);
      cache.set(fsPath, { ignored, until: now() + ttlMs });
      changed();
      return ignored;
    });
    inFlight.set(fsPath, p);
    return p;
  }

  function invalidate(): void {
    generation++;
    cache.clear();
    roots.clear();
    blockedUntil.clear();
    inFlight.clear();
    changed();
  }

  return {
    peek: cached,
    isBlocked: (fsPath) => {
      const until = blockedUntil.get(fsPath);
      return until !== undefined && now() < until;
    },
    check,
    invalidate,
    onDidChange(listener) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    dispose() {
      disposed = true;
      generation++;
      listeners.clear();
      for (const s of subscriptions.splice(0)) s.dispose();
      for (const w of watched.values()) w?.dispose();
      watched.clear();
    },
  };
}

/** Resolves `promise`, or `fallback` once `ms` pass first. */
export function within<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export interface GitRun {
  /** Null when git could not be started (not installed, folder gone). */
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs git with `args` in `cwd`, writing `input` to its stdin. Never rejects. */
export type GitRunner = (args: string[], cwd: string, input?: string) => Promise<GitRun>;

export const spawnGit: GitRunner = (args, cwd, input) =>
  new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const done = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('git', args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      stderr = errorText(err);
      return done(null);
    }
    const timer = setTimeout(() => {
      child.kill();
      stderr += 'git timed out';
      done(null);
    }, 10_000);
    child.stdout?.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
    child.stderr?.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
    child.on('error', (err) => {
      stderr += errorText(err);
      done(null);
    });
    child.on('close', (code) => done(code));
    child.stdin?.on('error', () => {});
    child.stdin?.end(input ?? '');
  });

/** Ask git directly, as the git extension would. */
export function createDirectGit(run: GitRunner = spawnGit): DirectGit {
  return {
    async rootFor(dir) {
      // git cannot start in a folder that is not on disk yet; its nearest parent decides.
      let cwd = dir;
      while (!fs.existsSync(cwd) && path.dirname(cwd) !== cwd) cwd = path.dirname(cwd);
      const r = await run(['rev-parse', '--show-toplevel'], cwd);
      if (r.code === 0 && r.stdout.trim()) return path.resolve(r.stdout.trim());
      // Only git's own word that the folder is in no repository allows sending.
      if (r.code === 128 && /not a git repository/i.test(r.stderr)) return null;
      throw new Error(r.stderr.trim() || `git rev-parse exited with ${r.code}`);
    },
    async checkIgnore(root, paths) {
      // https://git-scm.com/docs/git-check-ignore: exit 0 some ignored, 1 none.
      const r = await run(['check-ignore', '-z', '--stdin'], root, paths.join('\0'));
      if (r.code === 1) return new Set();
      if (r.code !== 0) {
        throw new Error(r.stderr.trim() || `git check-ignore exited with ${r.code}`);
      }
      return new Set(r.stdout.split('\0').filter(Boolean));
    },
  };
}

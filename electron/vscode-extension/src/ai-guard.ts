/**
 * What editor AI (Tab completions and inline edit) may send, shared by both:
 * whether git ignores a file (with the `agentHub.ai.skipGitIgnored` setting),
 * and whether the desktop app has a provider set up for each purpose, so the
 * set-up state shows before the first request instead of after it fails.
 */
import os from 'os';
import path from 'path';
import * as vscode from 'vscode';
import type { AiProvidersReady } from '../../code-mode-editor-protocol.js';
import type { BridgeSend } from './bridge-client.js';
import {
  createDirectGit,
  createGitIgnoreCheck,
  spawnGit,
  type DirectGit,
  excludeFileFor,
  gitConfigFilesFor,
  gitDirsFor,
  globalExcludesFileFor,
  within,
  type GitEnv,
  type GitApiLike,
  type GitIgnoreCheck,
  type RunGit,
} from './git-ignore.js';

export const AI_SETTINGS = {
  section: 'agentHub.ai',
  skipGitIgnored: 'skipGitIgnored',
} as const;
export const SKIP_GIT_IGNORED_SETTING = `${AI_SETTINGS.section}.${AI_SETTINGS.skipGitIgnored}`;

/** How long a feature waits for an ignore answer before treating the file as ignored. */
export const IGNORE_CHECK_TIMEOUT_MS = 1_500;

export interface AiGuard {
  /** The setting is on (it is by default). */
  skipGitIgnored(): boolean;
  /**
   * Whether the rule keeps this document from editor AI. Resolves true when
   * the answer does not come in time: nothing is sent while it is unknown.
   */
  ignored(uri: vscode.Uri): Promise<boolean>;
  /** The cached answer for this document; undefined while unknown. */
  peekIgnored(uri: vscode.Uri): boolean | undefined;
  /** True while nothing is sent for this document because git could not answer. */
  blocked(uri: vscode.Uri): boolean;
  /**
   * True while a lookup for this document has run past the timeout without an
   * answer (git slow, or the git extension still starting): nothing is sent.
   */
  waiting(uri: vscode.Uri): boolean;
  /**
   * Whether this document may be sent right now, from the current answer
   * only: false while it is ignored or not known. Call it in the same tick
   * as the send, since an ignore file can change after `ignored` resolved.
   */
  allowedNow(uri: vscode.Uri): boolean;
  /** Null until main has answered. */
  providers(): AiProvidersReady | null;
  setProviders(state: AiProvidersReady): void;
  /** Ask main again (at start, after a reconnect). */
  refreshProviders(): Promise<void>;
  /** Called when an ignore answer, the setting or provider readiness changes. */
  onDidChange(listener: () => void): vscode.Disposable;
  /**
   * Called on every provider settings update from main, even when readiness
   * stays the same (a refused key replaced by a working one).
   */
  onDidChangeProviders(listener: () => void): vscode.Disposable;
}

interface GitExtensionLike {
  enabled: boolean;
  getAPI(version: 1): GitApiLike;
}

/** The built-in git extension's API, or null when it is missing or turned off. */
export async function builtInGitApi(): Promise<GitApiLike | null> {
  const ext = vscode.extensions?.getExtension<GitExtensionLike>('vscode.git');
  if (!ext) return null;
  const exports = ext.isActive ? ext.exports : await ext.activate();
  if (!exports?.enabled) return null;
  return exports.getAPI(1);
}

export function registerAiGuard(
  context: vscode.ExtensionContext,
  deps: {
    send: BridgeSend | null;
    getGitApi?: () => Promise<GitApiLike | null>;
    check?: GitIgnoreCheck;
    timeoutMs?: number;
    log?: (line: string) => void;
    /** Where git's user-level files are, and how to run git; real ones by default. */
    gitEnv?: GitEnv;
    runGit?: RunGit;
    /** Git asked directly when the git extension cannot answer; real git by default. */
    directGit?: DirectGit;
  },
): AiGuard {
  const gitEnv = deps.gitEnv ?? {
    home: os.homedir(),
    xdgConfigHome: process.env.XDG_CONFIG_HOME,
  };
  const runGit = deps.runGit ?? defaultRunGit;
  const check =
    deps.check ??
    createGitIgnoreCheck({
      getApi: deps.getGitApi ?? builtInGitApi,
      log: deps.log,
      watchRepository: (root, onChange) =>
        watchRepositoryIgnores(root, onChange, { env: gitEnv, runGit }),
      direct: deps.directGit ?? createDirectGit(),
    });
  const timeoutMs = deps.timeoutMs ?? IGNORE_CHECK_TIMEOUT_MS;
  const emitter = new vscode.EventEmitter<void>();
  const providersEmitter = new vscode.EventEmitter<void>();
  let providers: AiProvidersReady | null = null;
  const waitingOn = new Set<string>();

  const skipGitIgnored = () =>
    vscode.workspace.getConfiguration(AI_SETTINGS.section).get(AI_SETTINGS.skipGitIgnored) !==
    false;
  // Only saved files belong to a repository; an untitled buffer is never ignored.
  const applies = (uri: vscode.Uri) => skipGitIgnored() && uri.scheme === 'file';

  const guard: AiGuard = {
    skipGitIgnored,
    async ignored(uri) {
      if (!applies(uri)) return false;
      const fsPath = uri.fsPath;
      const lookup = check.check(fsPath);
      const answer = await within(
        lookup.then((ignored) => ({ ignored })),
        timeoutMs,
        null,
      );
      if (answer) return answer.ignored;
      // Too slow: nothing is sent, and the status says so until git answers.
      if (!waitingOn.has(fsPath)) {
        waitingOn.add(fsPath);
        emitter.fire();
        void lookup.then(() => {
          if (waitingOn.delete(fsPath)) emitter.fire();
        });
      }
      return true;
    },
    waiting(uri) {
      return applies(uri) && waitingOn.has(uri.fsPath);
    },
    peekIgnored(uri) {
      if (!applies(uri)) return false;
      const known = check.peek(uri.fsPath);
      if (known === undefined) void check.check(uri.fsPath);
      return known;
    },
    blocked(uri) {
      return applies(uri) && check.isBlocked(uri.fsPath);
    },
    allowedNow(uri) {
      return !applies(uri) || check.peek(uri.fsPath) === false;
    },
    providers: () => providers,
    setProviders(state) {
      providers = { ...state };
      providersEmitter.fire();
      emitter.fire();
    },
    async refreshProviders() {
      if (!deps.send) return;
      const reply = await deps.send({ type: 'aiProviders' }).catch(() => null);
      if (reply?.ok && reply.aiProviders) guard.setProviders(reply.aiProviders);
    },
    onDidChange: (listener) => emitter.event(listener),
    onDidChangeProviders: (listener) => providersEmitter.event(listener),
  };

  const gitignores = onAnyChange(vscode.workspace.createFileSystemWatcher('**/.gitignore'), () =>
    check.invalidate(),
  );

  context.subscriptions.push(
    gitignores,
    check.onDidChange(() => emitter.fire()),
    vscode.workspace.onDidRenameFiles(() => check.invalidate()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(SKIP_GIT_IGNORED_SETTING)) emitter.fire();
    }),
    emitter,
    providersEmitter,
    { dispose: () => check.dispose() },
  );
  return guard;
}

function onAnyChange(w: vscode.FileSystemWatcher, run: () => void): vscode.FileSystemWatcher {
  w.onDidCreate(run);
  w.onDidChange(run);
  w.onDidDelete(run);
  return w;
}

const defaultRunGit: RunGit = async (args, cwd) => {
  const r = await spawnGit(args, cwd);
  if (r.code !== 0) throw new Error(r.stderr.trim() || `git exited with ${r.code}`);
  return r.stdout;
};

function watchFile(file: string, run: () => void): vscode.FileSystemWatcher {
  const pattern = new vscode.RelativePattern(
    vscode.Uri.file(path.dirname(file)),
    path.basename(file),
  );
  return onAnyChange(vscode.workspace.createFileSystemWatcher(pattern), run);
}

/**
 * Watch the ignore sources git reads for a repository: every .gitignore
 * under its root (also above the workspace folder), its info/exclude (in a
 * linked worktree, the main repository's, often outside the workspace), the
 * global excludes file, and the config files that choose it. A config change
 * re-resolves which global file to watch. Runs git once per repository and
 * per config change, never per keystroke. These make changes apply at once;
 * the answer lifetime in git-ignore.ts covers any source not watched here.
 */
export function watchRepositoryIgnores(
  root: string,
  onChange: () => void,
  deps: { env: GitEnv; runGit: RunGit },
): vscode.Disposable | null {
  if (!gitDirsFor(root)) return null;
  const watchers: vscode.Disposable[] = [];
  let global: { file: string; watcher: vscode.Disposable } | null = null;
  let disposed = false;
  let seq = 0;

  async function resolveGlobal(): Promise<void> {
    const mine = ++seq;
    const file = await globalExcludesFileFor(root, deps.env, deps.runGit);
    if (disposed || mine !== seq || global?.file === file) return;
    const hadOne = global !== null;
    global?.watcher.dispose();
    global = { file, watcher: watchFile(file, onChange) };
    // A different file now applies; answers from the old one may be wrong.
    if (hadOne) onChange();
  }

  // Every .gitignore in the repository, including ones above the workspace
  // folder when the folder is a subfolder of the repository.
  watchers.push(
    onAnyChange(
      vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(vscode.Uri.file(root), '**/.gitignore'),
      ),
      onChange,
    ),
  );
  const exclude = excludeFileFor(root);
  if (exclude) watchers.push(watchFile(exclude, onChange));
  for (const config of gitConfigFilesFor(root, deps.env)) {
    watchers.push(
      watchFile(config, () => {
        onChange();
        void resolveGlobal();
      }),
    );
  }
  void resolveGlobal();
  return {
    dispose() {
      disposed = true;
      global?.watcher.dispose();
      for (const w of watchers) w.dispose();
    },
  };
}

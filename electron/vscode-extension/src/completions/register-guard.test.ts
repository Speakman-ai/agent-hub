import fs from 'fs';
import os from 'os';
import path from 'path';
import type * as vscode from 'vscode';
import {
  fireConfigurationChange,
  fireRename,
  fireWatchedFile,
  mockDocument,
  mockState,
  Position,
  resetVscodeMock,
  Selection,
  Uri,
} from '../../test/vscode-mock.js';
import type { AiRequest, AiStreamResult } from '../../../code-mode-ai-protocol.js';
import type { AiProvidersReady } from '../../../code-mode-editor-protocol.js';
import { registerAiGuard, SKIP_GIT_IGNORED_SETTING } from '../ai-guard.js';
import type { BridgeSend } from '../bridge-client.js';
import type { DirectGit, GitApiLike, GitEnv, GitRepositoryLike, RunGit } from '../git-ignore.js';
import type { StreamFn } from './engine.js';
import { COMPLETION_COMMANDS, registerCompletions } from './register.js';

const ROOT = '/work/session-1';

function okResult(text: string): AiStreamResult {
  return {
    ok: true,
    text,
    finishReason: 'stop',
    usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: null },
    provider: 'openai',
    model: 'm',
  };
}

interface Git {
  ignored: Set<string>;
  repositories: GitRepositoryLike[];
  calls: string[][];
  /** Set to hold every check until released. */
  hold: Promise<void> | null;
}

function gitApi(git: Git): GitApiLike {
  return {
    state: 'initialized',
    onDidChangeState: () => ({ dispose() {} }),
    onDidOpenRepository: () => ({ dispose() {} }),
    onDidCloseRepository: () => ({ dispose() {} }),
    get repositories() {
      return git.repositories;
    },
  };
}

function repo(git: Git, root: string): GitRepositoryLike {
  return {
    rootUri: { fsPath: root },
    checkIgnore: async (paths) => {
      git.calls.push(paths);
      // Git reads the rules when it starts, so a slow answer reflects the old ones.
      const answer = new Set(paths.filter((p) => git.ignored.has(p)));
      if (git.hold) await git.hold;
      return answer;
    },
  };
}

function setup(
  opts: {
    providers?: AiProvidersReady | null;
    timeoutMs?: number;
    git?: Partial<Git>;
    root?: string;
    /** The workspace folder, when it is below the repository root. */
    workspace?: string;
    answer?: AiStreamResult;
    gitEnv?: GitEnv;
    runGit?: RunGit;
    directGit?: DirectGit;
    /** The git extension's API as the test wants it to behave. */
    api?: (git: Git) => GitApiLike;
  } = {},
) {
  const root = opts.root ?? ROOT;
  mockState.workspaceFolders = [{ uri: { fsPath: opts.workspace ?? root } }];
  mockState.settings.set('agentHub.completions.debounceMs', 0);
  const git: Git = { ignored: new Set(), repositories: [], calls: [], hold: null, ...opts.git };
  if (!opts.git?.repositories) git.repositories.push(repo(git, root));
  const requests: AiRequest[] = [];
  const stream: StreamFn = vi.fn(async (request: AiRequest, o) => {
    requests.push(request);
    const answer = opts.answer ?? okResult('1 + 2;');
    if (answer.ok) o.onDelta(answer.text);
    return answer;
  });
  let providers: AiProvidersReady | null =
    opts.providers === undefined ? { completion: true, edit: true } : opts.providers;
  const send = vi.fn<BridgeSend>(async (msg) =>
    msg.type === 'aiProviders' && providers ? { ok: true, aiProviders: providers } : { ok: true },
  );
  const context = { subscriptions: [] as Array<{ dispose(): unknown }> };
  const guard = registerAiGuard(context as unknown as vscode.ExtensionContext, {
    send,
    getGitApi: async () => (opts.api ?? gitApi)(git),
    timeoutMs: opts.timeoutMs ?? 1_000,
    // Never the real home directory or a real git process in tests.
    gitEnv: opts.gitEnv ?? { home: '/nonexistent-home' },
    runGit: opts.runGit ?? (async () => Promise.reject(new Error('unset'))),
    directGit: opts.directGit ?? {
      // git run directly confirms anything outside the fake repositories is in none.
      rootFor: async () => null,
      checkIgnore: async () => new Set<string>(),
    },
  });
  registerCompletions(context as unknown as vscode.ExtensionContext, {
    send,
    stream,
    guard,
  });
  const provider = mockState.inlineProviders[0].provider as vscode.InlineCompletionItemProvider;
  const item = mockState.statusItems.find((i) => i.id === 'agentHub.completions')!;
  return {
    git,
    guard,
    provider,
    item,
    requests,
    send,
    setProviders: (next: AiProvidersReady | null) => (providers = next),
  };
}

type H = ReturnType<typeof setup>;

function doc(path: string, text: string) {
  return mockDocument(path, text);
}

function focus(d: ReturnType<typeof doc>, at: Position) {
  const editor = {
    document: d,
    selection: new Selection(at, at),
    selections: [new Selection(at, at)],
  };
  mockState.activeTextEditor = editor;
  for (const l of mockState.activeEditorListeners) l(editor);
}

async function provide(h: H, d: ReturnType<typeof doc>, at: Position) {
  return h.provider.provideInlineCompletionItems(
    d as unknown as vscode.TextDocument,
    at as unknown as vscode.Position,
    { triggerKind: 1, selectedCompletionInfo: undefined } as vscode.InlineCompletionContext,
    {
      isCancellationRequested: false,
      onCancellationRequested: () => ({ dispose() {} }),
    } as unknown as vscode.CancellationToken,
  ) as Promise<unknown[] | undefined>;
}

const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => resetVscodeMock());

describe('Tab completions and git-ignored files', () => {
  it('sends no request for a file git ignores, and says why in the status bar', async () => {
    const h = setup();
    const file = `${ROOT}/config/local.json`;
    h.git.ignored.add(file);
    const d = doc(file, '{ "token": ');
    focus(d, new Position(0, 11));
    expect(await provide(h, d, new Position(0, 11))).toBeUndefined();
    expect(h.requests).toHaveLength(0);
    await settle();
    expect(h.item.text).toBe('$(eye-closed) Tab');
    expect(h.item.tooltip).toContain('git ignores it');
    expect(h.item.command).toMatchObject({
      command: 'workbench.action.openSettings',
      arguments: [SKIP_GIT_IGNORED_SETTING],
    });
  });

  it('completes a file git does not ignore', async () => {
    const h = setup();
    const d = doc(`${ROOT}/src/a.ts`, 'const x = ');
    focus(d, new Position(0, 10));
    expect(await provide(h, d, new Position(0, 10))).toHaveLength(1);
    expect(h.requests).toHaveLength(1);
    await settle();
    expect(h.item.text).toBe('$(sparkle) Tab');
  });

  it('leaves an ignored open tab out of the context for another file', async () => {
    const h = setup();
    const secret = doc(`${ROOT}/scratch/dump.ts`, 'const prodPassword = "hunter2";');
    const util = doc(`${ROOT}/src/util.ts`, 'export function add() {}');
    h.git.ignored.add(secret.uri.fsPath);
    mockState.textDocuments.push(secret as never, util as never);
    focus(util, new Position(0, 0));
    focus(secret, new Position(0, 0));
    const d = doc(`${ROOT}/src/a.ts`, 'add(');
    mockState.textDocuments.push(d as never);
    focus(d, new Position(0, 4));
    await provide(h, d, new Position(0, 4));
    expect(h.requests).toHaveLength(1);
    const system = h.requests[0].system ?? '';
    expect(system).toContain('--- src/util.ts');
    expect(system).not.toContain('hunter2');
    // Lookups made together share one git call.
    expect(h.git.calls.some((c) => c.length > 1)).toBe(true);
  });

  it('uses the innermost repository, so a nested ignore file applies', async () => {
    const git: Partial<Git> = { repositories: [] };
    const h = setup({ git });
    h.git.repositories.push(repo(h.git, ROOT), repo(h.git, `${ROOT}/packages/inner`));
    const file = `${ROOT}/packages/inner/.local/settings.ts`;
    h.git.ignored.add(file);
    const d = doc(file, 'export const key = ');
    focus(d, new Position(0, 19));
    expect(await provide(h, d, new Position(0, 19))).toBeUndefined();
    expect(h.git.calls).toContainEqual([file]);
  });

  it('sends nothing while the answer is not known (fails closed)', async () => {
    let release!: () => void;
    const h = setup({ timeoutMs: 20 });
    h.git.hold = new Promise<void>((r) => (release = r));
    const d = doc(`${ROOT}/src/a.ts`, 'const x = ');
    focus(d, new Position(0, 10));
    expect(await provide(h, d, new Position(0, 10))).toBeUndefined();
    expect(h.requests).toHaveLength(0);
    // The status says why nothing is suggested, not "on".
    expect(h.item.text).toBe('$(eye-closed) Tab');
    expect(h.item.tooltip).toContain('waiting for git');
    expect(h.guard.waiting(d.uri as never)).toBe(true);

    // Once git answers, the explanation goes and completions work.
    release();
    await vi.waitFor(() => expect(h.item.text).toBe('$(sparkle) Tab'));
    expect(h.guard.waiting(d.uri as never)).toBe(false);
    expect(await provide(h, d, new Position(0, 10))).toHaveLength(1);
  });

  it('explains a git extension that never finishes starting', async () => {
    const h = setup({
      timeoutMs: 20,
      api: (git) => ({ ...gitApi(git), state: 'uninitialized' }),
    });
    const d = doc(`${ROOT}/src/a.ts`, 'const x = ');
    focus(d, new Position(0, 10));
    expect(await provide(h, d, new Position(0, 10))).toBeUndefined();
    expect(h.requests).toHaveLength(0);
    expect(h.item.text).toBe('$(eye-closed) Tab');
    expect(h.item.tooltip).toContain('waiting for git');
  });

  it('sends nothing when the file becomes ignored while git answers for it', async () => {
    let release!: () => void;
    const h = setup();
    const file = `${ROOT}/config/local.ts`;
    const d = doc(file, 'const token = ');
    focus(d, new Position(0, 14));
    await settle();
    // The status bar's own lookup has answered; a new lookup starts after this.
    fireWatchedFile('change', `${ROOT}/.gitignore`);
    h.git.hold = new Promise<void>((r) => (release = r));
    const pending = provide(h, d, new Position(0, 14));
    await vi.waitFor(() => expect(h.git.calls.length).toBeGreaterThan(1));
    // Git has answered "not ignored" from the old rules but not returned yet.
    h.git.ignored.add(file);
    fireWatchedFile('change', `${ROOT}/config/.gitignore`);
    h.git.hold = null;
    release();
    expect(await pending).toBeUndefined();
    expect(h.requests).toHaveLength(0);
  });

  it('drops a context tab that becomes ignored during the pause before sending', async () => {
    const h = setup();
    mockState.settings.set('agentHub.completions.debounceMs', 300);
    const other = doc(`${ROOT}/scratch/notes.ts`, 'const prodPassword = "hunter2";');
    const util = doc(`${ROOT}/src/util.ts`, 'export function add() {}');
    mockState.textDocuments.push(other as never, util as never);
    focus(util, new Position(0, 0));
    focus(other, new Position(0, 0));
    const d = doc(`${ROOT}/src/a.ts`, 'add(');
    mockState.textDocuments.push(d as never);
    focus(d, new Position(0, 4));
    const pending = provide(h, d, new Position(0, 4));
    // Both tabs are checked and allowed, then one is ignored before the request goes out.
    await vi.waitFor(() => expect(h.git.calls.flat()).toContain(other.uri.fsPath), {
      interval: 1,
    });
    await settle();
    expect(h.requests).toHaveLength(0);
    h.git.ignored.add(other.uri.fsPath);
    fireWatchedFile('change', `${ROOT}/.gitignore`);
    await pending;
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0].system).not.toContain('hunter2');
  });

  it('sends nothing when the git extension is unavailable and git cannot answer', async () => {
    const h = setup({
      git: { repositories: [] },
      directGit: {
        rootFor: async () => {
          throw new Error('spawn git ENOENT');
        },
        checkIgnore: async () => new Set<string>(),
      },
    });
    const other = doc(`${ROOT}/config/secrets.ts`, 'const prodPassword = "hunter2";');
    mockState.textDocuments.push(other as never);
    focus(other, new Position(0, 0));
    const d = doc(`${ROOT}/config/local.ts`, 'const token = ');
    mockState.textDocuments.push(d as never);
    focus(d, new Position(0, 14));
    expect(await provide(h, d, new Position(0, 14))).toBeUndefined();
    expect(h.requests).toHaveLength(0);
    await settle();
    expect(h.item.text).toBe('$(eye-closed) Tab');
    expect(h.item.tooltip).toContain('git could not say');
  });

  it('applies to neither file nor context when the setting is off', async () => {
    const h = setup();
    mockState.settings.set(SKIP_GIT_IGNORED_SETTING, false);
    fireConfigurationChange(SKIP_GIT_IGNORED_SETTING);
    const other = doc(`${ROOT}/scratch/notes.ts`, 'const ignoredContext = 1;');
    const file = `${ROOT}/scratch/local.ts`;
    h.git.ignored.add(file).add(other.uri.fsPath);
    mockState.textDocuments.push(other as never);
    focus(other, new Position(0, 0));
    const d = doc(file, 'const x = ');
    mockState.textDocuments.push(d as never);
    focus(d, new Position(0, 10));
    expect(await provide(h, d, new Position(0, 10))).toHaveLength(1);
    expect(h.requests[0].system).toContain('ignoredContext');
    expect(h.git.calls).toHaveLength(0);
  });

  it('leaves untitled buffers and files outside any repository alone', async () => {
    const h = setup();
    const untitled = {
      ...doc('Untitled-1', 'let a = '),
      uri: new Uri('untitled', 'Untitled-1', ''),
    };
    focus(untitled as never, new Position(0, 8));
    expect(await provide(h, untitled as never, new Position(0, 8))).toHaveLength(1);
    const outside = doc('/tmp/elsewhere/a.ts', 'let b = ');
    focus(outside, new Position(0, 8));
    expect(await provide(h, outside, new Position(0, 8))).toHaveLength(1);
    expect(h.git.calls).toHaveLength(0);
  });

  it('checks again after an ignore file changes or a file is renamed', async () => {
    const h = setup();
    const file = `${ROOT}/notes.md`;
    const d = doc(file, 'Some ');
    focus(d, new Position(0, 5));
    expect(await provide(h, d, new Position(0, 5))).toHaveLength(1);

    // Added to .gitignore while open: cached "not ignored" must not stick.
    h.git.ignored.add(file);
    expect(await provide(h, d, new Position(0, 5))).toHaveLength(1);
    fireWatchedFile('change', `${ROOT}/.gitignore`);
    expect(await provide(h, d, new Position(0, 5))).toBeUndefined();
    // The second answer came from the engine's cache; the third was never asked.
    expect(h.requests).toHaveLength(1);

    h.git.ignored.delete(file);
    fireWatchedFile('change', `${ROOT}/src/.gitignore`);
    expect(await provide(h, d, new Position(0, 5))).toHaveLength(1);

    h.git.ignored.add(file);
    fireRename(`${ROOT}/old.md`, file);
    expect(await provide(h, d, new Position(0, 5))).toBeUndefined();
  });

  describe('in a linked worktree', () => {
    let tmp: string;
    let main: string;
    let worktree: string;
    beforeAll(() => {
      tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ah-wt-')));
      main = path.join(tmp, 'main');
      worktree = path.join(tmp, 'session-1');
      // The layout `git worktree add` writes: the worktree's .git is a file
      // pointing at .git/worktrees/<name>, whose commondir leads back to the
      // main repository's git directory.
      const gitDir = path.join(main, '.git', 'worktrees', 'session-1');
      fs.mkdirSync(gitDir, { recursive: true });
      fs.mkdirSync(path.join(main, '.git', 'info'));
      fs.writeFileSync(path.join(main, '.git', 'info', 'exclude'), '');
      fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
      fs.mkdirSync(worktree);
      fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${gitDir}\n`);
    });
    afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

    it("checks again when the main repository's exclude file changes", async () => {
      const h = setup({ root: worktree });
      const file = path.join(worktree, 'dump.ts');
      const d = doc(file, 'const x = ');
      focus(d, new Position(0, 10));
      expect(await provide(h, d, new Position(0, 10))).toHaveLength(1);

      // The worktree's .git is a file; git reads the common directory's exclude.
      expect(fs.statSync(path.join(worktree, '.git')).isFile()).toBe(true);
      const exclude = path.join(main, '.git', 'info', 'exclude');
      h.git.ignored.add(file);
      fireWatchedFile('change', exclude);
      expect(await provide(h, d, new Position(0, 10))).toBeUndefined();
      expect(h.requests).toHaveLength(1);
    });
  });
});

describe('global excludes', () => {
  let tmp: string;
  let root: string;
  let home: string;
  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ah-global-')));
    root = path.join(tmp, 'repo');
    home = path.join(tmp, 'home');
    fs.mkdirSync(path.join(root, '.git'), { recursive: true });
    fs.mkdirSync(home);
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('checks again when a .gitignore above the workspace folder changes', async () => {
    const app = path.join(root, 'packages', 'app');
    fs.mkdirSync(app, { recursive: true });
    const h = setup({ root, workspace: app, gitEnv: { home } });
    const file = path.join(app, 'local.json');
    const d = doc(file, '{ "token": ');
    focus(d, new Position(0, 11));
    expect(await provide(h, d, new Position(0, 11))).toHaveLength(1);

    // packages/app/local.json is added to the repository root's .gitignore.
    h.git.ignored.add(file);
    fireWatchedFile('change', path.join(root, '.gitignore'));
    expect(await provide(h, d, new Position(0, 11))).toBeUndefined();
    expect(h.requests).toHaveLength(1);
  });

  it("checks again when git's default global excludes file changes", async () => {
    const h = setup({ root, gitEnv: { home } });
    const file = path.join(root, 'notes.local');
    const d = doc(file, 'const x = ');
    focus(d, new Position(0, 10));
    expect(await provide(h, d, new Position(0, 10))).toHaveLength(1);

    h.git.ignored.add(file);
    fireWatchedFile('change', path.join(home, '.config', 'git', 'ignore'));
    expect(await provide(h, d, new Position(0, 10))).toBeUndefined();
    expect(h.requests).toHaveLength(1);
  });

  it('follows core.excludesFile when a config change points it elsewhere', async () => {
    let excludesFile = '';
    const runGit = vi.fn<RunGit>(async (args, cwd) => {
      expect(args).toEqual(['config', '--path', 'core.excludesFile']);
      expect(cwd).toBe(root);
      if (!excludesFile) throw new Error('unset');
      return `${excludesFile}\n`;
    });
    const h = setup({ root, gitEnv: { home, xdgConfigHome: path.join(tmp, 'xdg') }, runGit });
    const file = path.join(root, 'dump.sql');
    const d = doc(file, 'select ');
    focus(d, new Position(0, 7));
    expect(await provide(h, d, new Position(0, 7))).toHaveLength(1);
    expect(mockState.watchers.map((w) => w.glob)).toContain(path.join(tmp, 'xdg', 'git', 'ignore'));

    // The user sets core.excludesFile in ~/.gitconfig to a file that ignores dump.sql.
    excludesFile = path.join(tmp, 'my-ignores');
    h.git.ignored.add(file);
    fireWatchedFile('change', path.join(home, '.gitconfig'));
    expect(await provide(h, d, new Position(0, 7))).toBeUndefined();
    await vi.waitFor(() => expect(mockState.watchers.map((w) => w.glob)).toContain(excludesFile));

    // Edits to the newly chosen file are followed too.
    h.git.ignored.delete(file);
    fireWatchedFile('change', path.join(root, '.git', 'config'));
    expect(await provide(h, d, new Position(0, 7))).toHaveLength(1);
    h.git.ignored.add(file);
    fireWatchedFile('change', excludesFile);
    expect(await provide(h, d, new Position(0, 7))).toBeUndefined();
  });
});

describe('Tab completions set-up state', () => {
  it('clears a refused-key state when the key is replaced and readiness stays the same', async () => {
    const h = setup({
      answer: {
        ok: false,
        error: { kind: 'bad_key', message: 'The key was refused.' },
        text: '',
      },
    });
    await h.guard.refreshProviders();
    const d = doc(`${ROOT}/src/a.ts`, 'const x = ');
    focus(d, new Position(0, 10));
    await provide(h, d, new Position(0, 10));
    expect(h.item.text).toBe('$(key) Tab: check key');

    // Main pushes on every save; a working key leaves readiness at true.
    h.guard.setProviders({ completion: true, edit: true });
    expect(h.item.text).toBe('$(sparkle) Tab');
  });

  it('reads "Tab: set up" at start when no provider is set up, and sends nothing', async () => {
    const h = setup({ providers: { completion: false, edit: false } });
    await h.guard.refreshProviders();
    expect(h.send).toHaveBeenCalledWith({ type: 'aiProviders' });
    expect(h.item.text).toBe('$(gear) Tab: set up');
    await mockState.commands.get(COMPLETION_COMMANDS.completionsOpenProviders)!();
    expect(h.send).toHaveBeenCalledWith({ type: 'openAiProviders' });

    const d = doc(`${ROOT}/src/a.ts`, 'const x = ');
    focus(d, new Position(0, 10));
    expect(await provide(h, d, new Position(0, 10))).toBeUndefined();
    expect(h.requests).toHaveLength(0);
    expect(h.item.text).toBe('$(gear) Tab: set up');
  });

  it('switches on when a key is added and back when it is removed, without a reload', async () => {
    const h = setup({ providers: { completion: false, edit: false } });
    await h.guard.refreshProviders();
    const d = doc(`${ROOT}/src/a.ts`, 'const x = ');
    focus(d, new Position(0, 10));
    expect(h.item.text).toBe('$(gear) Tab: set up');

    // Main pushes the change when the AI providers store is written.
    h.guard.setProviders({ completion: true, edit: true });
    await settle();
    expect(h.item.text).toBe('$(sparkle) Tab');
    expect(await provide(h, d, new Position(0, 10))).toHaveLength(1);

    h.guard.setProviders({ completion: false, edit: true });
    expect(h.item.text).toBe('$(gear) Tab: set up');
    expect(await provide(h, d, new Position(0, 10))).toBeUndefined();
    expect(h.requests).toHaveLength(1);
  });

  it('clears a no-provider error from a failed request once a key is added', async () => {
    const h = setup({ providers: null });
    const d = doc(`${ROOT}/src/a.ts`, 'const x = ');
    focus(d, new Position(0, 10));
    // Before main answers, behavior is as before: the request is tried.
    expect(h.guard.providers()).toBeNull();
    expect(await provide(h, d, new Position(0, 10))).toHaveLength(1);
    h.guard.setProviders({ completion: true, edit: true });
    expect(h.item.text).toBe('$(sparkle) Tab');
  });
});

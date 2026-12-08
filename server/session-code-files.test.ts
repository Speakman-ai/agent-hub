import { execFileSync } from 'node:child_process';
import {
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackgroundShellRuntime } from './background-shells/background-shell-runtime.js';
import { HostWorktreeIo } from './session-env/worktree-io.js';
import {
  folderHasActiveWriter,
  folderHasRunningShell,
  startWhenNoSaveReplacing,
  contentVersion,
  MAX_EDITABLE_FILE_BYTES,
  runCodeFilesOp,
  type CodeFilesTarget,
} from './session-code-files.js';

// Lets a test hold a save's rename open; every other rename passes through.
const renameGate = vi.hoisted(() => ({ hold: null as Promise<void> | null, reached: () => {} }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      if (renameGate.hold) {
        renameGate.reached();
        await renameGate.hold;
      }
      return actual.rename(from, to);
    },
  };
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

let root: string;
let repo: string;
let target: CodeFilesTarget;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'code-files-'));
  repo = path.join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 'T');
  mkdirSync(path.join(repo, 'src'));
  writeFileSync(path.join(repo, 'src/a.ts'), 'export const a = 1;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'base');
  git(repo, 'checkout', '-q', '-b', 'session');
  target = { io: new HostWorktreeIo(repo), mode: 'branch', baseBranch: 'main' };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('runCodeFilesOp read and write', () => {
  it('reads a file with a version of its bytes', async () => {
    const r = await runCodeFilesOp(target, { op: 'read', path: 'src/a.ts' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      path: 'src/a.ts',
      binary: false,
      tooLarge: false,
      content: 'export const a = 1;\n',
      version: contentVersion('export const a = 1;\n'),
    });
  });

  it('saves with the version it read, and the save shows up in the changes and diff', async () => {
    const read = await runCodeFilesOp(target, { op: 'read', path: 'src/a.ts' });
    const saved = await runCodeFilesOp(target, {
      op: 'write',
      path: 'src/a.ts',
      content: 'export const a = 2;\n',
      version: read.body.version as string,
    });
    expect(saved.status).toBe(200);
    expect(saved.body.version).toBe(contentVersion('export const a = 2;\n'));
    // On disk, where the agent's next turn reads it.
    expect(readFileSync(path.join(repo, 'src/a.ts'), 'utf8')).toBe('export const a = 2;\n');

    const changes = await runCodeFilesOp(target, { op: 'changes' });
    expect(changes.body.files).toEqual([
      expect.objectContaining({ path: 'src/a.ts', status: 'modified', additions: 1, deletions: 1 }),
    ]);
    const diff = await runCodeFilesOp(target, { op: 'diff', path: 'src/a.ts' });
    expect(diff.body.unifiedDiff).toContain('+export const a = 2;');
  });

  it('refuses a stale version after another write and leaves that write alone', async () => {
    const read = await runCodeFilesOp(target, { op: 'read', path: 'src/a.ts' });
    // The agent writes the file while the editor has it open.
    writeFileSync(path.join(repo, 'src/a.ts'), 'export const a = 42;\n');
    const saved = await runCodeFilesOp(target, {
      op: 'write',
      path: 'src/a.ts',
      content: 'export const a = 2;\n',
      version: read.body.version as string,
    });
    expect(saved.status).toBe(409);
    expect(saved.body).toMatchObject({
      error: 'stale_version',
      currentVersion: contentVersion('export const a = 42;\n'),
    });
    expect(readFileSync(path.join(repo, 'src/a.ts'), 'utf8')).toBe('export const a = 42;\n');
  });

  it('lets only one of two simultaneous saves of the same version win', async () => {
    const read = await runCodeFilesOp(target, { op: 'read', path: 'src/a.ts' });
    const save = (content: string) =>
      runCodeFilesOp(target, {
        op: 'write',
        path: 'src/a.ts',
        content,
        version: read.body.version as string,
      });
    const results = await Promise.all([save('first\n'), save('second\n')]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = results[0].status === 200 ? 'first\n' : 'second\n';
    expect(readFileSync(path.join(repo, 'src/a.ts'), 'utf8')).toBe(winner);
    const loser = results.find((r) => r.status === 409)!;
    expect(loser.body.currentVersion).toBe(contentVersion(winner));
    // No temp file is left beside the target.
    expect(readdirSync(path.join(repo, 'src'))).toEqual(['a.ts']);
  });

  it('refuses a save while the agent turn runs, including one that starts mid-save', async () => {
    const read = await runCodeFilesOp(target, { op: 'read', path: 'src/a.ts' });
    const save = (writerActive: () => boolean) =>
      runCodeFilesOp(
        { ...target, writerActive },
        {
          op: 'write',
          path: 'src/a.ts',
          content: 'mine\n',
          version: read.body.version as string,
        },
      );
    const running = await save(() => true);
    expect(running).toMatchObject({ status: 409, body: { error: 'agent_running' } });

    // The turn starts after the first check, while the save is in flight:
    // the check right before the rename still refuses it.
    let checks = 0;
    const midSave = await save(() => ++checks > 1);
    expect(midSave).toMatchObject({ status: 409, body: { error: 'agent_running' } });
    expect(checks).toBe(2);
    expect(readFileSync(path.join(repo, 'src/a.ts'), 'utf8')).toBe('export const a = 1;\n');
    expect(readdirSync(path.join(repo, 'src'))).toEqual(['a.ts']);
  });

  it('refuses a save while a background shell runs in the folder, and keeps what it wrote', async () => {
    // A real shell registry with a fake process: no child is ever spawned.
    const children: Array<EventEmitter & { exitCode: number | null }> = [];
    const runtime = new BackgroundShellRuntime({
      db: new Database(':memory:'),
      spawn: () => {
        const child = Object.assign(new EventEmitter(), {
          pid: 4000 + children.length,
          exitCode: null as number | null,
          signalCode: null,
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
        });
        children.push(child);
        return child as unknown as ChildProcess;
      },
      logSink: { open: () => ({ path: null, append: () => {} }), read: () => [] },
      probeGroupAlive: () => false,
      kill: () => {},
    });
    // The local preview's dev server is a service shell: saves do not wait for it.
    runtime.start({ sessionId: 's1', projectId: 'p1', command: 'vite', cwd: repo, service: true });
    const startShell = () =>
      runtime.start({ sessionId: 's1', projectId: 'p1', command: 'npm run watch', cwd: repo });
    const shellCheck = () =>
      folderHasRunningShell(repo, runtime.listRunningAgentShells())
        ? ('background_shell' as const)
        : null;
    const file = path.join(repo, 'src/a.ts');
    const save = (version: string, writerActive = shellCheck) =>
      runCodeFilesOp(
        { ...target, writerActive },
        { op: 'write', path: 'src/a.ts', content: 'mine\n', version },
      );
    const read = await runCodeFilesOp(target, { op: 'read', path: 'src/a.ts' });
    const version = read.body.version as string;

    // The shell starts after the first check and writes after the save's
    // last version check, right at the rename boundary.
    let checks = 0;
    const boundary = await save(version, () => {
      if (++checks === 2) {
        startShell();
        writeFileSync(file, 'from the shell\n');
      }
      return shellCheck();
    });
    expect(boundary).toMatchObject({ status: 409, body: { error: 'background_shell_running' } });
    expect(String(boundary.body.message)).toMatch(/Background shells panel/);
    expect(readFileSync(file, 'utf8')).toBe('from the shell\n');
    expect(readdirSync(path.join(repo, 'src'))).toEqual(['a.ts']);

    // Still running: refused up front, nothing written.
    const current = contentVersion('from the shell\n');
    expect(await save(current)).toMatchObject({
      status: 409,
      body: { error: 'background_shell_running' },
    });
    expect(readFileSync(file, 'utf8')).toBe('from the shell\n');

    // Once it exits the same save goes through.
    children[1].exitCode = 0;
    children[1].emit('exit', 0, null);
    await vi.waitFor(() => expect(runtime.listRunningAgentShells()).toEqual([]));
    expect(runtime.listRunning()).toHaveLength(1);
    expect((await save(current)).status).toBe(200);
    expect(readFileSync(file, 'utf8')).toBe('mine\n');
  });

  it('holds a shell start until a save already past its checks has renamed', async () => {
    const file = path.join(repo, 'src/a.ts');
    const read = await runCodeFilesOp(target, { op: 'read', path: 'src/a.ts' });
    let release!: () => void;
    const reached = new Promise<void>((resolve) => (renameGate.reached = resolve));
    renameGate.hold = new Promise<void>((resolve) => (release = resolve));
    let shellStarted = false;
    try {
      const saving = runCodeFilesOp(
        { ...target, writerActive: () => (shellStarted ? 'background_shell' : null) },
        { op: 'write', path: 'src/a.ts', content: 'mine\n', version: read.body.version as string },
      );
      // The save passed its final guard and its rename is pending.
      await reached;
      const starting = startWhenNoSaveReplacing(path.join(repo, 'src'), () => {
        shellStarted = true;
        writeFileSync(file, 'from the shell\n');
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(shellStarted).toBe(false);

      release();
      expect((await saving).status).toBe(200);
      await starting;
      expect(shellStarted).toBe(true);
      expect(readFileSync(file, 'utf8')).toBe('from the shell\n');
    } finally {
      renameGate.hold = null;
      release();
    }
    // A folder with no save in flight starts at once.
    let ran = false;
    await startWhenNoSaveReplacing(root + '-elsewhere', () => (ran = true));
    expect(ran).toBe(true);
  });

  it('refuses a save to a file deleted since it was read', async () => {
    const read = await runCodeFilesOp(target, { op: 'read', path: 'src/a.ts' });
    rmSync(path.join(repo, 'src/a.ts'));
    const saved = await runCodeFilesOp(target, {
      op: 'write',
      path: 'src/a.ts',
      content: 'x',
      version: read.body.version as string,
    });
    expect(saved.status).toBe(409);
    expect(saved.body.currentVersion).toBeNull();
  });

  it('answers binary and too large files with a placeholder, not content', async () => {
    writeFileSync(path.join(repo, 'logo.png'), Buffer.from([0x89, 0x50, 0x00, 0x01]));
    writeFileSync(path.join(repo, 'big.txt'), 'x'.repeat(MAX_EDITABLE_FILE_BYTES + 1));
    const bin = await runCodeFilesOp(target, { op: 'read', path: 'logo.png' });
    expect(bin.body).toMatchObject({ binary: true });
    expect(bin.body.content).toBeUndefined();
    const big = await runCodeFilesOp(target, { op: 'read', path: 'big.txt' });
    expect(big.body).toMatchObject({ tooLarge: true, version: null });
    expect(big.body.content).toBeUndefined();
    const tooBig = await runCodeFilesOp(target, {
      op: 'write',
      path: 'src/a.ts',
      content: 'x'.repeat(MAX_EDITABLE_FILE_BYTES + 1),
      version: 'sha256:any',
    });
    expect(tooBig.status).toBe(413);
  });

  it('offers only valid UTF-8 for editing, so a save cannot replace unreadable bytes', async () => {
    // Windows-1252 "café": 0xE9 is not UTF-8.
    const latin = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
    writeFileSync(path.join(repo, 'latin.txt'), latin);
    const r = await runCodeFilesOp(target, { op: 'read', path: 'latin.txt' });
    expect(r.body).toMatchObject({ unsupportedEncoding: true, binary: false });
    expect(r.body.content).toBeUndefined();

    // A UTF-8 file with a BOM round-trips byte for byte.
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('café\n')]);
    writeFileSync(path.join(repo, 'bom.txt'), bom);
    const read = await runCodeFilesOp(target, { op: 'read', path: 'bom.txt' });
    await runCodeFilesOp(target, {
      op: 'write',
      path: 'bom.txt',
      content: read.body.content as string,
      version: read.body.version as string,
    });
    expect(readFileSync(path.join(repo, 'bom.txt')).equals(bom)).toBe(true);
  });

  it('refuses git data, traversal and a symlink out of the folder', async () => {
    const outside = path.join(root, 'secret.txt');
    writeFileSync(outside, 'secret');
    symlinkSync(outside, path.join(repo, 'link.txt'));
    for (const p of ['.git/config', '../secret.txt', '/etc/passwd', 'link.txt']) {
      const r = await runCodeFilesOp(target, { op: 'read', path: p });
      expect(r.status, p).toBe(400);
    }
    const w = await runCodeFilesOp(target, {
      op: 'write',
      path: 'link.txt',
      content: 'pwned',
      version: contentVersion('secret'),
    });
    expect(w.status).toBe(400);
    expect(readFileSync(outside, 'utf8')).toBe('secret');
  });

  it('refuses git data reached through a folder alias, for read, list and write', async () => {
    symlinkSync(path.join(repo, '.git'), path.join(repo, 'metadata'));
    const config = path.join(repo, '.git/config');
    const before = readFileSync(config, 'utf8');
    expect((await runCodeFilesOp(target, { op: 'read', path: 'metadata/config' })).status).toBe(
      400,
    );
    expect((await runCodeFilesOp(target, { op: 'list', path: 'metadata' })).status).toBe(400);
    const w = await runCodeFilesOp(target, {
      op: 'write',
      path: 'metadata/config',
      content: '[core]\n',
      version: contentVersion(before),
    });
    expect(w.status).toBe(400);
    expect(readFileSync(config, 'utf8')).toBe(before);
  });

  it('saves through a link inside the folder to the file it points at, keeping the link', async () => {
    symlinkSync('src/a.ts', path.join(repo, 'alias.ts'));
    const read = await runCodeFilesOp(target, { op: 'read', path: 'alias.ts' });
    expect(read.body.content).toBe('export const a = 1;\n');
    const saved = await runCodeFilesOp(target, {
      op: 'write',
      path: 'alias.ts',
      content: 'export const a = 3;\n',
      version: read.body.version as string,
    });
    expect(saved.status).toBe(200);
    expect(lstatSync(path.join(repo, 'alias.ts')).isSymbolicLink()).toBe(true);
    expect(readFileSync(path.join(repo, 'src/a.ts'), 'utf8')).toBe('export const a = 3;\n');
  });

  it('lists a folder, folders first, without .git', async () => {
    writeFileSync(path.join(repo, 'README.md'), 'hi');
    const r = await runCodeFilesOp(target, { op: 'list' });
    expect(r.body.entries).toEqual([
      { name: 'src', path: 'src', directory: true },
      { name: 'README.md', path: 'README.md', directory: false },
    ]);
    const sub = await runCodeFilesOp(target, { op: 'list', path: 'src' });
    expect(sub.body.entries).toEqual([{ name: 'a.ts', path: 'src/a.ts', directory: false }]);
  });

  it('only diffs files that are part of the session changes', async () => {
    const r = await runCodeFilesOp(target, { op: 'diff', path: 'src/a.ts' });
    expect(r.status).toBe(404);
  });
});

describe('folderHasActiveWriter', () => {
  it('matches a running session in the same folder, through a symlinked path too', () => {
    const alias = path.join(root, 'alias');
    symlinkSync(repo, alias);
    expect(folderHasActiveWriter(repo, [null, alias])).toBe(true);
    expect(folderHasActiveWriter(repo, [path.join(repo, 'src'), root])).toBe(false);
    expect(folderHasActiveWriter(repo, [])).toBe(false);
  });
});

describe('folderHasRunningShell', () => {
  it('matches a running shell in the folder, inside it, or above it', () => {
    const alias = path.join(root, 'alias');
    symlinkSync(repo, alias);
    expect(folderHasRunningShell(repo, [{ cwd: alias, status: 'running' }])).toBe(true);
    expect(folderHasRunningShell(repo, [{ cwd: path.join(repo, 'src') }])).toBe(true);
    expect(folderHasRunningShell(path.join(repo, 'src'), [{ cwd: repo }])).toBe(true);
    expect(folderHasRunningShell(repo, [{ cwd: repo, status: 'exited' }])).toBe(false);
    expect(folderHasRunningShell(repo, [{ cwd: `${repo}-other` }, { cwd: null }])).toBe(false);
    expect(folderHasRunningShell(repo, [])).toBe(false);
  });
});

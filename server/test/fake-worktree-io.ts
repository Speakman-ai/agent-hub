/**
 * Test double for {@link SessionWorktreeIo}: scripted git/exec answers and an
 * in-memory file map, recording every call so tests can prove a surface reads
 * through the io rather than straight off `session.worktree_path`.
 */
import { Buffer } from 'buffer';
import { mkdir, writeFile, readFile } from 'fs/promises';
import path from 'path';
import type {
  SessionWorktreeIo,
  WorktreeDirEntry,
  WorktreeExecOpts,
  WorktreeExecResult,
  WorktreeGitOpts,
  WorktreeGitResult,
  WorktreeStat,
} from '../session-env/worktree-io.js';

export interface FakeWorktreeGitCall {
  args: string[];
  opts: WorktreeGitOpts;
}

export interface FakeWorktreeExecCall {
  command: string;
  opts: WorktreeExecOpts;
}

export interface FakeWorktreeIoOptions {
  /** Answer git commands. Defaults to a clean exit with no output. */
  git?: (args: string[]) => Partial<WorktreeGitResult>;
  /** Answer shell commands. Defaults to a clean exit with no output. */
  exec?: (command: string) => Partial<WorktreeExecResult>;
  /** Worktree-relative path → contents. */
  files?: Record<string, string>;
}

export class FakeWorktreeIo implements SessionWorktreeIo {
  /** Every git invocation, in order — assert on these to prove routing. */
  readonly gitCalls: FakeWorktreeGitCall[] = [];
  readonly execCalls: FakeWorktreeExecCall[] = [];
  /** Worktree-relative path → host destination, for every downloadFile. */
  readonly downloads: { relPath: string; destHostPath: string }[] = [];
  /** Host source → worktree-relative path, for every uploadFile. */
  readonly uploads: { relPath: string; srcHostPath: string }[] = [];

  readonly sharing = 'host-shared' as const;

  constructor(
    private readonly options: FakeWorktreeIoOptions = {},
    readonly hostPath: string = '/wt',
  ) {}

  async git(args: string[], opts: WorktreeGitOpts = {}): Promise<WorktreeGitResult> {
    this.gitCalls.push({ args, opts });
    const answer = this.options.git?.(args) ?? {};
    return { stdout: '', stderr: '', exitCode: 0, ...answer };
  }

  async exec(command: string, opts: WorktreeExecOpts = {}): Promise<WorktreeExecResult> {
    this.execCalls.push({ command, opts });
    const answer = this.options.exec?.(command) ?? {};
    return { stdout: '', stderr: '', exitCode: 0, ...answer };
  }

  async readFile(relPath: string): Promise<Buffer> {
    const contents = this.options.files?.[relPath];
    if (contents === undefined) {
      throw Object.assign(new Error(`ENOENT: ${relPath}`), { code: 'ENOENT' });
    }
    return Buffer.from(contents, 'utf8');
  }

  async downloadFile(relPath: string, destHostPath: string): Promise<void> {
    const contents = await this.readFile(relPath);
    this.downloads.push({ relPath, destHostPath });
    await mkdir(path.dirname(destHostPath), { recursive: true });
    await writeFile(destHostPath, contents);
  }

  async uploadFile(relPath: string, srcHostPath: string): Promise<void> {
    this.uploads.push({ relPath, srcHostPath });
    const contents = await readFile(srcHostPath);
    this.options.files ??= {};
    this.options.files[relPath] = contents.toString();
  }

  async writeFile(relPath: string, contents: Buffer | string): Promise<void> {
    this.options.files ??= {};
    this.options.files[relPath] = contents.toString();
  }

  async listDir(): Promise<WorktreeDirEntry[]> {
    return Object.keys(this.options.files ?? {}).map((name) => ({ name, kind: 'file' as const }));
  }

  async stat(relPath: string): Promise<WorktreeStat | null> {
    const contents = this.options.files?.[relPath];
    if (contents === undefined) return null;
    return { kind: 'file', size: Buffer.byteLength(contents), mtimeMs: 0 };
  }

  async exists(relPath: string): Promise<boolean> {
    return (await this.stat(relPath)) !== null;
  }
}

export function fakeHostSharedIo(options: FakeWorktreeIoOptions = {}): FakeWorktreeIo {
  return new FakeWorktreeIo(options);
}

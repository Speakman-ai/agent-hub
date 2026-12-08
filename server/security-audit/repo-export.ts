/**
 * Exports a Hub-hosted repo at one commit into a private temp dir for the
 * code scanners (gitleaks, Opengrep, Trivy). The tree is only read: nothing in
 * it is executed, no hooks or filters run (git archive streams blobs from the
 * bare repo), and the dir is removed on every path out, including errors.
 */

import { execFile, spawn } from 'child_process';
import { chmod, mkdtemp } from 'fs/promises';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import config from '../config.js';
import { gitHostRepoPath } from '../git-host/repo-store.js';
import { removeTree } from './remove-tree.js';

const execFileP = promisify(execFile);

export const DEFAULT_EXPORT_MAX_BYTES = 500 * 1024 * 1024;
const GIT_TIMEOUT_MS = 60_000;
const EXPORT_TIMEOUT_MS = 10 * 60 * 1000;
/** Headroom on the tar stream over the content cap: 512-byte headers and padding. */
const TAR_OVERHEAD_PER_ENTRY = 1536;

export class RepoExportError extends Error {
  constructor(
    message: string,
    readonly code: 'bad_ref' | 'too_large' | 'aborted' | 'failed',
  ) {
    super(message);
    this.name = 'RepoExportError';
  }
}

export interface RepoExport {
  dir: string;
  /** Full commit sha the ref resolved to. */
  commit: string;
  cleanup(): Promise<void>;
}

export interface RepoExportOptions {
  /** Total uncompressed size cap in bytes. Default 500 MiB. */
  maxBytes?: number;
  signal?: AbortSignal;
  /** Parent for the temp dir. Default `os.tmpdir()`. */
  tmpRoot?: string;
  /** Bare repo path override; defaults to the project's hosted repo. */
  repoPath?: string;
  dataDir?: string;
}

async function git(
  repoPath: string,
  args: string[],
  maxBuffer = 64 * 1024 * 1024,
): Promise<string> {
  const { stdout } = await execFileP('git', ['-C', repoPath, ...args], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer,
  });
  return stdout;
}

async function resolveCommit(repoPath: string, ref: string): Promise<string> {
  if (!ref || ref.startsWith('-') || /[\0\n]/.test(ref)) {
    throw new RepoExportError(`invalid ref ${JSON.stringify(ref)}`, 'bad_ref');
  }
  try {
    return (await git(repoPath, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).trim();
  } catch {
    throw new RepoExportError(`ref ${JSON.stringify(ref)} does not name a commit`, 'bad_ref');
  }
}

/** Sum of blob sizes in the commit's tree, and the entry count. */
async function treeSize(
  repoPath: string,
  commit: string,
): Promise<{ bytes: number; entries: number }> {
  const out = await git(repoPath, ['ls-tree', '-r', '-l', '-z', commit]);
  let bytes = 0;
  let entries = 0;
  for (const record of out.split('\0')) {
    if (!record) continue;
    entries += 1;
    // "<mode> <type> <object> <size>\t<path>"; submodule entries carry "-".
    const meta = record.slice(0, record.indexOf('\t'));
    const size = Number(meta.trim().split(/\s+/)[3]);
    if (Number.isFinite(size)) bytes += size;
  }
  return { bytes, entries };
}

/** `git archive <commit> | tar -x` into `dir`, killed once the stream passes `streamCap`. */
function extractArchive(
  repoPath: string,
  commit: string,
  emptyTree: string,
  dir: string,
  streamCap: number,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    // The scanned repo controls its own .gitattributes, and `export-ignore` /
    // `export-subst` there would hide files from the scan or rewrite them.
    // Git reads a bare repo's attributes from a tree: from HEAD by default
    // in recent versions (2.42+), from the working tree with
    // --worktree-attributes in older ones. Pointing the attribute source at
    // the empty tree (attr.tree and GIT_ATTR_SOURCE, which differ by version)
    // plus --worktree-attributes leaves no committed attributes in any of
    // them; the global attributes file is cut off too.
    const archiveEnv: NodeJS.ProcessEnv = { ...process.env, GIT_ATTR_SOURCE: emptyTree };
    const archive = spawn(
      'git',
      [
        '-C',
        repoPath,
        '-c',
        'core.attributesFile=/dev/null',
        '-c',
        `attr.tree=${emptyTree}`,
        'archive',
        '--worktree-attributes',
        '--format=tar',
        commit,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], env: archiveEnv },
    );
    const tar = spawn(
      'tar',
      ['-x', '-f', '-', '-C', dir, '--no-same-owner', '--no-same-permissions'],
      {
        stdio: ['pipe', 'ignore', 'pipe'],
      },
    );
    let failure: RepoExportError | null = null;
    let streamed = 0;
    let stderr = '';
    let pending = 2;

    const fail = (err: RepoExportError): void => {
      if (failure) return;
      failure = err;
      archive.kill('SIGKILL');
      tar.kill('SIGKILL');
    };
    const onAbort = (): void => fail(new RepoExportError('repo export aborted', 'aborted'));
    const timer = setTimeout(
      () => fail(new RepoExportError('repo export timed out', 'failed')),
      EXPORT_TIMEOUT_MS,
    );
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();

    const done = (): void => {
      pending -= 1;
      if (pending > 0) return;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (failure) reject(failure);
      else resolve();
    };
    const onExit = (label: string) => (code: number | null) => {
      if (code !== 0 && !failure) {
        fail(
          new RepoExportError(
            `${label} failed (code ${code}): ${stderr.trim().slice(-500)}`,
            'failed',
          ),
        );
      }
      done();
    };
    const onError = (label: string) => (err: Error) => {
      fail(new RepoExportError(`${label} could not start: ${err.message}`, 'failed'));
    };

    archive.stderr?.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
    tar.stderr?.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
    archive.stdout?.on('data', (chunk: Buffer) => {
      streamed += chunk.length;
      if (streamed > streamCap) {
        fail(new RepoExportError(`repo export exceeded the size cap`, 'too_large'));
        return;
      }
      if (!tar.stdin?.write(chunk)) archive.stdout?.pause();
    });
    tar.stdin?.on('drain', () => archive.stdout?.resume());
    tar.stdin?.on('error', () => {
      // EPIPE after tar is killed or exits early; its exit code reports why.
    });
    archive.stdout?.on('end', () => tar.stdin?.end());
    archive.on('error', onError('git archive'));
    tar.on('error', onError('tar'));
    archive.on('close', onExit('git archive'));
    tar.on('close', onExit('tar'));
  });
}

/**
 * Export `ref` of the project's hosted repo into a new 0700 temp dir. The
 * caller owns `cleanup()`; prefer {@link withRepoExport}, which always calls it.
 */
export async function exportRepoAtRef(
  projectId: string,
  ref: string,
  opts: RepoExportOptions = {},
): Promise<RepoExport> {
  const maxBytes = opts.maxBytes ?? DEFAULT_EXPORT_MAX_BYTES;
  const repoPath = opts.repoPath ?? gitHostRepoPath(projectId, opts.dataDir ?? config.dataDir);
  if (opts.signal?.aborted) throw new RepoExportError('repo export aborted', 'aborted');

  const commit = await resolveCommit(repoPath, ref);
  // Empty tree id in the repo's own object format (SHA-1 or SHA-256).
  const emptyTree = (await git(repoPath, ['hash-object', '-t', 'tree', '/dev/null'])).trim();
  const size = await treeSize(repoPath, commit);
  if (size.bytes > maxBytes) {
    throw new RepoExportError(
      `repo at ${commit.slice(0, 12)} is ${size.bytes} bytes, over the ${maxBytes} byte export cap`,
      'too_large',
    );
  }

  const dir = await mkdtemp(path.join(opts.tmpRoot ?? os.tmpdir(), 'agenthub-scan-'));
  const cleanup = async (): Promise<void> => {
    await removeTree(dir);
  };
  try {
    await chmod(dir, 0o700);
    const streamCap = maxBytes + size.entries * TAR_OVERHEAD_PER_ENTRY + 1024 * 1024;
    await extractArchive(repoPath, commit, emptyTree, dir, streamCap, opts.signal);
  } catch (err) {
    await cleanup();
    throw err;
  }
  return { dir, commit, cleanup };
}

/** Run `fn` against an export of `ref`; the export is removed however `fn` ends. */
export async function withRepoExport<T>(
  projectId: string,
  ref: string,
  fn: (exported: RepoExport) => Promise<T>,
  opts: RepoExportOptions = {},
): Promise<T> {
  const exported = await exportRepoAtRef(projectId, ref, opts);
  try {
    return await fn(exported);
  } finally {
    await exported.cleanup();
  }
}

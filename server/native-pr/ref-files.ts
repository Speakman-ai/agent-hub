/**
 * Reads branches of a bare repository from its files, without starting git.
 *
 * Git keeps a branch in `refs/heads/<name>`, or in `packed-refs` when that file
 * is missing, and replaces both files whole. They are read in the order git
 * reads them, so an answer is never older than the read. Null means the files
 * cannot answer (another ref format, a symbolic branch, not a bare repo) and
 * git has to be asked.
 */
import { readdir, readFile, stat } from 'fs/promises';
import path from 'path';

const SHA_LINE = /^([0-9a-f]{40}|[0-9a-f]{64})\s*$/;
const HEAD_BRANCH = /^ref: refs\/heads\/(\S+)\s*$/;

/** Branch HEAD points at. Null also for the placeholder a reftable repository has there. */
export async function readHeadBranch(repoPath: string): Promise<string | null> {
  try {
    const branch = HEAD_BRANCH.exec(await readFile(path.join(repoPath, 'HEAD'), 'utf8'))?.[1];
    return branch && branch !== '.invalid' ? branch : null;
  } catch {
    return null;
  }
}

export async function readBranchTips(
  repoPath: string,
  branches: ReadonlySet<string>,
): Promise<Map<string, string> | null> {
  if (![...branches].every(isPlainName)) return null;
  if ((await readHeadBranch(repoPath)) === null) return null;
  const tips = new Map<string, string>();
  const notLoose: string[] = [];
  try {
    await Promise.all(
      [...branches].map(async (branch) => {
        const text = await readIfFile(path.join(repoPath, 'refs', 'heads', ...branch.split('/')));
        if (text === null) {
          notLoose.push(branch);
          return;
        }
        const sha = SHA_LINE.exec(text)?.[1];
        if (!sha) throw new Error('not a plain ref');
        tips.set(branch, sha);
      }),
    );
    if (notLoose.length > 0) {
      const packed = await readPackedBranches(repoPath);
      for (const branch of notLoose) {
        const sha = packed.get(branch);
        if (sha) tips.set(branch, sha);
      }
    }
    return tips;
  } catch {
    return null;
  }
}

/** Tips of every branch, or null when the files cannot answer. */
export async function readAllBranchTips(repoPath: string): Promise<Map<string, string> | null> {
  if ((await readHeadBranch(repoPath)) === null) return null;
  const loose = new Map<string, string>();
  const readFolder = async (names: string[]): Promise<void> => {
    const entries = await readdir(path.join(repoPath, 'refs', 'heads', ...names), {
      withFileTypes: true,
    }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return [];
      throw err;
    });
    await Promise.all(
      entries.map(async (entry) => {
        const name = [...names, entry.name];
        if (entry.isDirectory()) return readFolder(name);
        if (entry.name.endsWith('.lock')) return;
        const text = await readIfFile(path.join(repoPath, 'refs', 'heads', ...name));
        // Packed since the folder was listed, so `packed-refs` has it.
        if (text === null) return;
        const sha = SHA_LINE.exec(text)?.[1];
        if (!sha) throw new Error('not a plain ref');
        loose.set(name.join('/'), sha);
      }),
    );
  };
  try {
    await readFolder([]);
    return new Map([...(await readPackedBranches(repoPath)), ...loose]);
  } catch {
    return null;
  }
}

const isPlainName = (branch: string): boolean =>
  !/[\\\0]/.test(branch) &&
  branch.split('/').every((part) => part !== '' && part !== '.' && part !== '..');

async function readIfFile(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (err) {
    // A folder stands for branches below that name.
    if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) {
      return null;
    }
    throw err;
  }
}

interface PackedBranches {
  version: string;
  branches: Map<string, string>;
}

const packedByRepo = new Map<string, PackedBranches>();

async function readPackedBranches(repoPath: string): Promise<Map<string, string>> {
  const file = path.join(repoPath, 'packed-refs');
  let version: string;
  try {
    const s = await stat(file, { bigint: true });
    version = [s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    packedByRepo.delete(repoPath);
    return new Map();
  }
  const known = packedByRepo.get(repoPath);
  if (known?.version === version) return known.branches;
  const branches = new Map<string, string>();
  for (const line of ((await readIfFile(file)) ?? '').split('\n')) {
    const match = /^([0-9a-f]{40,64}) refs\/heads\/(\S+)$/.exec(line);
    if (match) branches.set(match[2]!, match[1]!);
  }
  packedByRepo.set(repoPath, { version, branches });
  return branches;
}

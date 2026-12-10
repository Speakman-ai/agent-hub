/**
 * The branch each session moved to this machine on, kept on disk until the
 * session's worktree is created on it.
 *
 * A session moved from the Hub has its committed work only on that branch.
 * The first folder the machine makes for it (a turn, the terminal, Code mode,
 * the preview, a review) must open it, even after the app restarted, so the
 * branch is recorded when the Hub's `adopt-branch` arrives rather than read
 * from a turn frame.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface AdoptedBranchStore {
  get(sessionId: string): string | null;
  set(sessionId: string, branch: string): void;
  delete(sessionId: string): void;
}

/** A store in one JSON file (`{ [sessionId]: branch }`), written atomically. */
export function createAdoptedBranchStore(file: string): AdoptedBranchStore {
  const read = (): Record<string, string> => {
    if (!existsSync(file)) return {};
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      return Object.fromEntries(
        Object.entries(parsed as Record<string, unknown>).filter(
          (e): e is [string, string] => typeof e[1] === 'string' && !!e[1],
        ),
      );
    } catch {
      return {};
    }
  };
  const write = (data: Record<string, string>) => {
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    renameSync(tmp, file);
  };
  return {
    get: (sessionId) => read()[sessionId] ?? null,
    set: (sessionId, branch) => write({ ...read(), [sessionId]: branch }),
    delete: (sessionId) => {
      const data = read();
      if (!(sessionId in data)) return;
      delete data[sessionId];
      write(data);
    },
  };
}

/** In memory, for tests. */
export function memoryAdoptedBranchStore(): AdoptedBranchStore {
  const data = new Map<string, string>();
  return {
    get: (id) => data.get(id) ?? null,
    set: (id, branch) => void data.set(id, branch),
    delete: (id) => void data.delete(id),
  };
}

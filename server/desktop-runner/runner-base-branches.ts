/**
 * The PR target branch the Hub last named for each desktop-run session on
 * this computer. The local session row keeps no `pr_base_branch` (the Hub
 * owns it), so the local Changes pane reads its diff base from here. Kept in
 * a small JSON file in the data dir so a restart of the desktop app does not
 * fall back to the default branch for a session that targets another one.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface RunnerBaseBranchStore {
  get(sessionId: string): string | null;
  /** Null clears the entry: the session targets the default branch. */
  set(sessionId: string, baseBranch: string | null): void;
}

function load(filePath: string): Map<string, string> {
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return new Map();
    return new Map(
      Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === 'string' && !!e[1]),
    );
  } catch {
    return new Map();
  }
}

export function createRunnerBaseBranchStore(
  filePath: string,
  logger: { warn(msg: string): void } = console,
): RunnerBaseBranchStore {
  const branches = load(filePath);

  function save() {
    try {
      mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(branches)));
      renameSync(tmp, filePath);
    } catch (err) {
      // The in-memory value still serves this run.
      logger.warn(`[desktop-runner] could not save session target branches: ${String(err)}`);
    }
  }

  return {
    get: (sessionId) => branches.get(sessionId) ?? null,
    set(sessionId, baseBranch) {
      if ((branches.get(sessionId) ?? null) === (baseBranch || null)) return;
      if (baseBranch) branches.set(sessionId, baseBranch);
      else branches.delete(sessionId);
      save();
    },
  };
}

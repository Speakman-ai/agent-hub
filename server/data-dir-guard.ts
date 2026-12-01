import { realpathSync } from 'fs';
import path from 'path';

function resolveReal(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Throw unless `target` sits strictly inside `dataDir`. Guards every recursive
 * delete of a CLI cache so it can never reach the user's own home.
 */
export function assertInsideDataDir(target: string, dataDir: string): void {
  const root = resolveReal(dataDir);
  const resolved = path.resolve(resolveReal(path.dirname(target)), path.basename(target));
  const rel = path.relative(root, resolved);
  if (!dataDir.trim() || rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`refusing to delete ${target}: outside the Agent Hub data dir`);
  }
}

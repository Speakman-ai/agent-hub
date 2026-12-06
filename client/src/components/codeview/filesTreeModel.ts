import type { CodeFileEntry } from '@shared/codeViewFiles';
import type { CodeViewSessionRef } from './codeViewModel';
export const filesKey = (ref: CodeViewSessionRef) =>
  JSON.stringify([new URL(ref.hubUrl).origin, ref.projectId, ref.sessionId]);
export function ancestorFolders(file: string): string[] {
  const parts = file.split('/');
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
}
export function visibleFiles(
  children: ReadonlyMap<string, CodeFileEntry[]>,
  expanded: Set<string>,
  parent = '',
  depth = 1,
): Array<CodeFileEntry & { depth: number }> {
  return (children.get(parent) ?? []).flatMap((entry) => [
    { ...entry, depth },
    ...(entry.directory && expanded.has(entry.path)
      ? visibleFiles(children, expanded, entry.path, depth + 1)
      : []),
  ]);
}
export function readFilesSplit(): number {
  try {
    const n = Number(localStorage.getItem('code-view:sessions-files-split'));
    return Number.isFinite(n) && n >= 20 && n <= 80 ? n : 50;
  } catch {
    return 50;
  }
}
export function saveFilesSplit(value: number): number {
  const next = Math.max(20, Math.min(80, value));
  try {
    localStorage.setItem('code-view:sessions-files-split', String(next));
  } catch {
    /* storage can be disabled */
  }
  return next;
}

/** Git decoration is independent of existence (a live folder can be marked D). */
export function canRunFileAction(action: string, entry: CodeFileEntry | null): boolean {
  if (action === 'newFile' || action === 'newFolder')
    return !entry?.directory || entry.exists !== false;
  if (!entry) return false;
  return action === 'copyPath' || action === 'copyRelativePath' || entry.exists !== false;
}

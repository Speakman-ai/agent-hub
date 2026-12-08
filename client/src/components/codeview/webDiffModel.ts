/**
 * The browser Code view's plain logic: which URL a selection's diff comes
 * from, what the diff pane renders for an answer (a diff or a placeholder),
 * whether a selection can be edited, and how a save answer reads. No React.
 */
import { languageForPath } from '@shared/codeLanguage';
import type { ChangeSelection, ChangesSummary } from './changesTreeModel';

/** `/changes/diff` and `/changes/commits/:sha/diff` answers. */
export interface FileDiffBody {
  path: string;
  status?: string;
  binary: boolean;
  unifiedDiff: string;
  tooLarge: boolean;
}

/** `GET /file` answer. */
export interface FileReadBody {
  path: string;
  size: number;
  tooLarge: boolean;
  binary: boolean;
  unsupportedEncoding?: boolean;
  version: string | null;
  content?: string;
}

export function diffPathFor(sessionId: string, selection: ChangeSelection): string {
  const id = encodeURIComponent(sessionId);
  const qs = new URLSearchParams({ file: selection.path }).toString();
  return selection.kind === 'commit'
    ? `/sessions/${id}/changes/commits/${encodeURIComponent(selection.sha)}/diff?${qs}`
    : `/sessions/${id}/changes/diff?${qs}`;
}

export function filePathFor(sessionId: string, path: string): string {
  return `/sessions/${encodeURIComponent(sessionId)}/file?${new URLSearchParams({ path })}`;
}

export function folderPathFor(sessionId: string, path: string): string {
  const qs = path ? `?${new URLSearchParams({ path })}` : '';
  return `/sessions/${encodeURIComponent(sessionId)}/files${qs}`;
}

/** One side of a diff; `fileLang` is a highlight.js language, `plaintext` when unknown. */
export interface DiffSide {
  fileName: string;
  fileLang: string;
}

export type DiffRender =
  | {
      kind: 'diff';
      data: { oldFile: DiffSide; newFile: DiffSide; hunks: string[] };
    }
  | { kind: 'binary' }
  | { kind: 'tooLarge' }
  | { kind: 'empty' };

/** What the diff pane shows for one answer. Binary and oversized diffs never reach the renderer. */
export function diffRenderFor(selection: ChangeSelection, body: FileDiffBody): DiffRender {
  if (body.binary) return { kind: 'binary' };
  if (body.tooLarge) return { kind: 'tooLarge' };
  if (!body.unifiedDiff || !body.unifiedDiff.trim()) return { kind: 'empty' };
  return {
    kind: 'diff',
    data: {
      oldFile: {
        fileName: selection.oldPath ?? selection.path,
        fileLang: languageForPath(selection.oldPath ?? selection.path),
      },
      newFile: { fileName: selection.path, fileLang: languageForPath(selection.path) },
      hunks: [body.unifiedDiff],
    },
  };
}

/**
 * The answer a selection's diff was read at. A change's diff is read again on
 * every reload of the change list (`revision`): an edit can keep the head and
 * the line counts and still change the text. A commit's diff never changes.
 */
export function diffStamp(
  selection: ChangeSelection,
  summary: ChangesSummary | null,
  revision: number,
): string {
  if (selection.kind === 'commit') return `commit:${selection.sha}:${selection.path}`;
  return JSON.stringify([selection.path, summary?.baseSha ?? null, revision]);
}

/** Only the working copy of a file that still exists can be edited; commits are history. */
export function canEdit(selection: ChangeSelection | null): boolean {
  return !!selection && selection.kind === 'change' && selection.status !== 'deleted';
}

/** A textarea reads back `\n`; put back the file's own `\r\n` so a save does not rewrite every line. */
export function restoreLineEndings(text: string, original: string): string {
  if (!original.includes('\r\n')) return text;
  return text.replace(/\r?\n/g, '\r\n');
}

/** The editor's text for a file read, with `\r\n` shown as `\n`. */
export function editorText(content: string): string {
  return content.replace(/\r\n/g, '\n');
}

export type SaveOutcome =
  | { kind: 'saved'; version: string }
  | { kind: 'stale'; message: string; currentVersion: string | null }
  | { kind: 'error'; message: string };

export function saveOutcome(status: number, body: unknown): SaveOutcome {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const text = (key: string) => (typeof b[key] === 'string' ? (b[key] as string) : null);
  if (status === 200 && text('version')) return { kind: 'saved', version: text('version')! };
  if (status === 409 && b.error === 'stale_version') {
    return {
      kind: 'stale',
      message: text('message') ?? 'The file changed since you opened it.',
      currentVersion: text('currentVersion'),
    };
  }
  return { kind: 'error', message: text('message') ?? text('error') ?? `HTTP ${status}` };
}

/** The message for a failed read or list, the machine's reason included when it has one. */
export function failureMessage(status: number, body: unknown): string {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  if (typeof b.message === 'string' && b.message) return b.message;
  if (typeof b.error === 'string' && b.error) return b.error;
  return `HTTP ${status}`;
}

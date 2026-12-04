/** Turns the active editor selection into what "Send selection to Agent Hub" sends. */
import path from 'path';
import {
  EDITOR_BRIDGE_MAX_BODY_BYTES,
  isRelativeWorktreePath,
  messageBytes,
  type EditorSelection,
} from '../../code-mode-editor-protocol.js';

export interface SelectionInput {
  /** The worktree root the editor was opened on. */
  folder: string;
  /** Absolute path of the document. */
  filePath: string;
  languageId: string;
  text: string;
  /** 0-based, as VS Code reports them. */
  start: { line: number; character: number };
  end: { line: number; character: number };
}

export type SelectionResult = { ok: true; value: EditorSelection } | { ok: false; message: string };

/** Worktree-relative path with `/` separators, or null when the file is outside it. */
export function worktreeRelative(folder: string, filePath: string): string | null {
  const rel = path.relative(folder, filePath);
  if (!rel || path.isAbsolute(rel)) return null;
  const posix = rel.split(path.sep).join('/');
  return isRelativeWorktreePath(posix) ? posix : null;
}

/** 1-based inclusive lines of a 0-based VS Code selection. */
export function selectedLines(
  start: { line: number; character: number },
  end: { line: number; character: number },
): { startLine: number; endLine: number } {
  // A selection that ends at the start of a line covers only the lines above it.
  const endLine = end.line > start.line && end.character === 0 ? end.line - 1 : end.line;
  return { startLine: start.line + 1, endLine: endLine + 1 };
}

export function buildSelection(input: SelectionInput): SelectionResult {
  const rel = worktreeRelative(input.folder, input.filePath);
  if (!rel) {
    return { ok: false, message: 'Only files inside the session worktree can be sent.' };
  }
  const lines = selectedLines(input.start, input.end);
  const value: EditorSelection = {
    path: rel,
    ...lines,
    languageId: input.languageId,
    text: input.text,
  };
  const bytes = messageBytes({ type: 'sendSelection', selection: value });
  if (bytes > EDITOR_BRIDGE_MAX_BODY_BYTES) {
    const kb = (n: number) => Math.ceil(n / 1024);
    return {
      ok: false,
      message: `The selection is too large to send (${kb(bytes)} KB; the limit is ${kb(
        EDITOR_BRIDGE_MAX_BODY_BYTES,
      )} KB). Select less and try again.`,
    };
  }
  return { ok: true, value };
}

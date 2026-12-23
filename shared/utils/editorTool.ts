/**
 * The agent's `editor` ReAct tool: open a file of the session folder in the
 * Code view's embedded editor. Parsed by the server and again by Electron
 * main, which resolves the path and refuses anything outside the folder.
 */
export const EDITOR_MAX_PATH_LENGTH = 4096;

export interface EditorOpenAction {
  op: 'open';
  path: string;
  line?: number;
  column?: number;
}

export type ParsedEditorAction =
  | { ok: true; action: EditorOpenAction }
  | { ok: false; detail: string };

export function parseEditorAction(raw: Record<string, unknown>): ParsedEditorAction {
  if (raw.op !== 'open') return { ok: false, detail: 'editor action requires op "open"' };
  const path = typeof raw.path === 'string' ? raw.path.trim() : '';
  if (!path || path.length > EDITOR_MAX_PATH_LENGTH || path.includes('\0')) {
    return { ok: false, detail: 'editor open requires path, a file in the session folder' };
  }
  const action: EditorOpenAction = { op: 'open', path };
  for (const key of ['line', 'column'] as const) {
    const value = raw[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
      return { ok: false, detail: `editor open: ${key} must be a whole number from 1` };
    }
    action[key] = value;
  }
  return { ok: true, action };
}

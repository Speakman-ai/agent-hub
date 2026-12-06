import { createCodeViewFiles, type FilesShell } from './code-view-files.js';
import type { CodeViewSessionRef, CodeViewState } from './code-view-host.js';
import type {
  CodeEditorState,
  CodeFilesRequest,
  CodeFilesResult,
} from '../shared/codeViewFiles.js';
import type { EditorCommandId } from './code-mode-editor-protocol.js';

export const filesSessionKey = (ref: CodeViewSessionRef) =>
  JSON.stringify([new URL(ref.hubUrl).origin, ref.projectId, ref.sessionId]);
export function createFilesController(deps: {
  state(): CodeViewState;
  folder(sessionId: string): string | null;
  shell: FilesShell;
  send(channel: string, value: unknown): void;
  runCommand(
    sessionId: string,
    command: EditorCommandId,
  ): Promise<{ ok: true } | { ok: false; error: string }>;
}) {
  const trees = new Map<string, ReturnType<typeof createCodeViewFiles>>();
  const states = new Map<string, CodeEditorState>();
  function reconcile() {
    const current = deps.state();
    const loaded = new Set(current.loaded.map(filesSessionKey));
    const shown = current.shown ? filesSessionKey(current.shown) : null;
    for (const [key, tree] of trees) {
      if (!loaded.has(key) || shown !== key) {
        tree.dispose();
        trees.delete(key);
      }
    }
    for (const key of states.keys()) if (!loaded.has(key)) states.delete(key);
  }
  return {
    reconcile,
    editorState(ref: CodeViewSessionRef, state: CodeEditorState) {
      const key = filesSessionKey(ref);
      if (!deps.state().loaded.some((item) => filesSessionKey(item) === key)) return;
      if (JSON.stringify(states.get(key)) === JSON.stringify(state)) return;
      states.set(key, state);
      deps.send('code-view:editor-state', { ...ref, state });
    },
    async request(ref: CodeViewSessionRef, raw: unknown): Promise<CodeFilesResult> {
      reconcile();
      const key = filesSessionKey(ref);
      const current = deps.state();
      if (!current.loaded.some((item) => filesSessionKey(item) === key))
        return { ok: false, error: 'This session is not loaded here.' };
      if (!raw || typeof raw !== 'object') return { ok: false, error: 'Invalid file operation.' };
      const req = raw as CodeFilesRequest;
      if (req.op === 'state') return { ok: true, state: states.get(key) ?? null };
      if (req.op === 'unwatch') {
        trees.get(key)?.dispose();
        trees.delete(key);
        return { ok: true };
      }
      if (!current.shown || filesSessionKey(current.shown) !== key)
        return { ok: false, error: 'Select this session in Code view first.' };
      if (req.op === 'sidebar') {
        if (!['search', 'scm', 'extensions'].includes(req.view) || typeof req.visible !== 'boolean')
          return { ok: false, error: 'Unknown editor view.' };
        return deps.runCommand(
          ref.sessionId,
          req.visible ? `workbench.view.${req.view}` : 'workbench.action.closeSidebar',
        );
      }
      let tree = trees.get(key);
      if (!tree) {
        const folder = deps.folder(ref.sessionId);
        if (!folder) return { ok: false, error: 'The session folder is not on this machine.' };
        tree = createCodeViewFiles(folder, deps.shell, () => {
          const now = deps.state();
          if (now.shown && filesSessionKey(now.shown) === key)
            deps.send('code-view:files-changed', ref);
        });
        trees.set(key, tree);
      }
      return tree.request(req);
    },
    dispose() {
      for (const tree of trees.values()) tree.dispose();
      trees.clear();
      states.clear();
    },
  };
}

/**
 * Unsaved browser editor text, kept outside the editor so leaving Code (for
 * Chat, Board, another session or project) and coming back restores it.
 * One open file per session; held for the page's lifetime, and the page asks
 * before unloading while any draft is held.
 */
export interface WebCodeDraft {
  path: string;
  /** The file as read, and its version, when the edits started. */
  original: string;
  version: string;
  text: string;
}

const drafts = new Map<string, WebCodeDraft>();
const openFiles = new Map<string, string>();

function warnBeforeUnload(event: BeforeUnloadEvent) {
  event.preventDefault();
}
let guarding = false;

/** The unload warning lives as long as any draft does, not as long as an editor is mounted. */
function syncUnloadGuard() {
  if (typeof window === 'undefined') return;
  const want = drafts.size > 0;
  if (want === guarding) return;
  guarding = want;
  if (want) window.addEventListener('beforeunload', warnBeforeUnload);
  else window.removeEventListener('beforeunload', warnBeforeUnload);
}

export function readDraft(sessionId: string, path: string): WebCodeDraft | null {
  const draft = drafts.get(sessionId);
  return draft && draft.path === path ? draft : null;
}

export function writeDraft(sessionId: string, draft: WebCodeDraft): void {
  drafts.set(sessionId, draft);
  syncUnloadGuard();
}

export function clearDraft(sessionId: string, path: string): void {
  if (drafts.get(sessionId)?.path === path) drafts.delete(sessionId);
  syncUnloadGuard();
}

export function hasDrafts(): boolean {
  return drafts.size > 0;
}

/** The file the session's editor had open, so Code reopens it. */
export function openFileFor(sessionId: string): string | null {
  return openFiles.get(sessionId) ?? null;
}

export function setOpenFile(sessionId: string, path: string | null): void {
  if (path) openFiles.set(sessionId, path);
  else openFiles.delete(sessionId);
}

/** Test reset. */
export function resetDrafts(): void {
  drafts.clear();
  openFiles.clear();
  syncUnloadGuard();
}

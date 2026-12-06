/** Wire values shared by the desktop preload, Files rail and editor bridge. */
export interface CodeFileEntry {
  name: string;
  path: string;
  directory: boolean;
  /** False only for virtual entries representing deleted tracked paths. */
  exists: boolean;
  ignored: boolean;
  status: 'M' | 'A' | 'U' | 'D' | null;
}
export interface CodeEditorState {
  path: string | null;
  dirty: boolean;
  line: number;
  column: number;
  language: string;
  problems: number;
}
export type CodeFilesRequest =
  | { op: 'list'; path: string }
  | { op: 'watch' | 'unwatch' | 'state' }
  | { op: 'newFile' | 'newFolder' | 'reveal' | 'copyPath' | 'copyRelativePath'; path: string }
  | { op: 'rename'; path: string; destination: string }
  | { op: 'trash'; path: string; confirmed: boolean }
  | { op: 'sidebar'; view: 'search' | 'scm' | 'extensions'; visible: boolean };
export type CodeFilesResult =
  | { ok: true; entries?: CodeFileEntry[]; changes?: number; state?: CodeEditorState | null }
  | { ok: false; error: string };

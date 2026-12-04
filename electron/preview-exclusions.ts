/**
 * What local preview must never take for a session's app, sent from main to
 * the bundled local server (`DESKTOP_RUNNER_IPC_PREVIEW_EXCLUSIONS`).
 *
 * Main owns these processes: the Code mode editors it starts with the
 * worktree as their cwd, and its own process, which hosts the editor bridge
 * and every other loopback listener of the app. The server's port detection
 * matches by cwd and descent, so without this list it reports the editor and
 * the preview loads code-server's login page.
 */
import {
  DESKTOP_RUNNER_IPC_PREVIEW_EXCLUSIONS,
  type DesktopRunnerPreviewExclusions,
} from '../shared/utils/desktopRunnerProtocol.js';
import type { CodeServerProcess } from './code-server-runtime.js';

export interface PreviewExclusionsInput {
  editors: CodeServerProcess[];
  /** Electron main's pid. */
  mainPid: number;
  /** The bundled local server's HTTP port, once it listens. */
  serverPort: number | null;
  /** The editor's root dir (every code-server version and its extensions). */
  editorRootDir: string;
}

export function buildPreviewExclusionsMessage(
  input: PreviewExclusionsInput,
): DesktopRunnerPreviewExclusions & { type: typeof DESKTOP_RUNNER_IPC_PREVIEW_EXCLUSIONS } {
  return {
    type: DESKTOP_RUNNER_IPC_PREVIEW_EXCLUSIONS,
    editors: input.editors.map((e) => ({ pid: e.pid, port: e.port, folder: e.folder })),
    appPids: [input.mainPid],
    appPorts: input.serverPort ? [input.serverPort] : [],
    editorDirs: [input.editorRootDir],
  };
}

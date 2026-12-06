/**
 * One code-server workspace file per Code mode window.
 *
 * Windows on the same folder share one code-server, so nothing that belongs
 * to a single window may live in the server's env. Each window opens its own
 * `.code-workspace` file instead: the folder, plus workspace settings that
 * carry the window's editor bridge port, token and session id, and the
 * enforced editor settings from code-server-defaults.ts. Each browser
 * window gets its own extension host, which reads them from its workspace.
 * The files sit in a private directory under userData and are deleted when
 * the window closes. Every write gets a fresh name, so a window that closes
 * and reopens on the same session while a write is pending can never remove
 * or overwrite the new window's file.
 */
import { createHash, randomBytes } from 'crypto';
import { promises as fsp } from 'fs';
import path from 'path';
import { enforcedWorkspaceSettings } from './code-server-defaults.js';

/** Editor URL for a workspace file on a running code-server. */
export function codeModeWorkspaceUrl(origin: string, workspaceFile: string): string {
  // ah3's web WorkspaceProvider treats a leading slash as a remote path.
  // A bare C:\ path is instead parsed as a URI with scheme 'c'.
  let remotePath = workspaceFile;
  if (/^[a-z]:[\\/]|^\\\\/i.test(remotePath)) {
    remotePath = remotePath.replace(/\\/g, '/');
    if (/^[a-z]:\//i.test(remotePath)) remotePath = `/${remotePath}`;
  }
  return `${origin.replace(/\/+$/, '')}/?workspace=${encodeURIComponent(remotePath)}`;
}

/** The window's settings plus the enforced editor settings, which win. */
export function codeModeWorkspaceContent(folder: string, settings: Record<string, string>): string {
  const merged = { ...settings, ...enforcedWorkspaceSettings() };
  return `${JSON.stringify({ folders: [{ path: folder }], settings: merged }, null, 2)}\n`;
}

export function createCodeModeWorkspaces(dir: string) {
  // A write waits for a clear in progress, so it is never swept away by it.
  let clearing: Promise<void> = Promise.resolve();

  /** Write a new workspace file for one window; resolves with its path. */
  async function write(input: {
    key: string;
    folder: string;
    settings: Record<string, string>;
  }): Promise<string> {
    await clearing;
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const name = createHash('sha256').update(input.key).digest('hex').slice(0, 16);
    const file = path.join(dir, `${name}-${randomBytes(8).toString('hex')}.code-workspace`);
    const tmp = `${file}.tmp`;
    // The token is a secret for this user only.
    await fsp.writeFile(tmp, codeModeWorkspaceContent(input.folder, input.settings), {
      mode: 0o600,
    });
    await fsp.rename(tmp, file);
    return file;
  }

  async function remove(file: string): Promise<void> {
    await fsp.rm(file, { force: true });
  }

  /** Drop files left by windows of an earlier run (a crash skips their removal). */
  function clear(): Promise<void> {
    clearing = clearing.then(() => fsp.rm(dir, { recursive: true, force: true }));
    return clearing;
  }

  return { write, remove, clear };
}

export type CodeModeWorkspaces = ReturnType<typeof createCodeModeWorkspaces>;

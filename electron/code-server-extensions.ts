/**
 * Extensions for the Code mode profile: look ids up on Open VSX and install
 * them with the code-server CLI into the shared extensions dir.
 *
 * Extensions are always fetched from Open VSX (code-server's default
 * gallery), never copied from another editor's install: Microsoft
 * marketplace builds are licensed for Microsoft's VS Code only.
 */
import { execFile } from 'child_process';
import {
  codeServerEnv,
  codeServerInstallExtensionArgv,
  type CodeServerInstall,
  type CodeServerProfileFiles,
} from './code-server-runtime.js';
import type { ExtensionLookup } from './editor-import-plan.js';

export const OPEN_VSX_API = 'https://open-vsx.org/api';

/** `publisher.name` → `https://open-vsx.org/api/publisher/name`; null for a malformed id. */
export function openVsxExtensionUrl(id: string, base = OPEN_VSX_API): string | null {
  const dot = id.indexOf('.');
  if (dot <= 0 || dot === id.length - 1) return null;
  const namespace = id.slice(0, dot);
  const name = id.slice(dot + 1);
  return `${base}/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`;
}

/** One extension: found with its latest version, not published there, or the lookup failed. */
export async function lookupOpenVsx(
  id: string,
  fetchImpl: typeof fetch,
  timeoutMs = 10_000,
): Promise<ExtensionLookup> {
  const url = openVsxExtensionUrl(id);
  if (!url) return { status: 'not-found' };
  let res: Response;
  try {
    res = await fetchImpl(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return { status: 'error', error: err instanceof Error ? err.message : String(err) };
  }
  if (res.status === 404) return { status: 'not-found' };
  if (!res.ok) return { status: 'error', error: `HTTP ${res.status}` };
  let body: { version?: unknown; error?: unknown; downloadable?: unknown };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    return { status: 'error', error: 'unreadable response' };
  }
  if (body.error || body.downloadable === false) return { status: 'not-found' };
  return { status: 'found', version: typeof body.version === 'string' ? body.version : null };
}

/** Look up every id, a few at a time. */
export async function resolveOpenVsx(
  ids: string[],
  options: { fetch?: typeof fetch; concurrency?: number; timeoutMs?: number } = {},
): Promise<Map<string, ExtensionLookup>> {
  const fetchImpl = options.fetch ?? fetch;
  const concurrency = Math.max(1, options.concurrency ?? 6);
  const results = new Map<string, ExtensionLookup>();
  let next = 0;
  const worker = async () => {
    while (next < ids.length) {
      const id = ids[next++];
      results.set(id, await lookupOpenVsx(id, fetchImpl, options.timeoutMs));
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, worker));
  return results;
}

export type ExecFileLike = (
  file: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeout: number; windowsHide: boolean },
  callback: (err: Error | null, stdout: string, stderr: string) => void,
) => unknown;

/** What VS Code's CLI prints when an install fails, in case it still exits 0. */
const INSTALL_FAILED = /Failed Installing Extensions|Extension '[^']+' not found/i;

export interface ExtensionInstallerDeps {
  ensureCodeServer(): Promise<CodeServerInstall>;
  prepareProfile(): Promise<CodeServerProfileFiles>;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  execFile?: ExecFileLike;
  timeoutMs?: number;
}

/**
 * Installs one extension per CLI run, so one failure is reported against its
 * own id and the rest still install. The CLI gets the same scrubbed env as
 * the server: VSCODE_IPC_HOOK_CLI would otherwise hand the install to a
 * user's own editor.
 */
export function createExtensionInstaller(deps: ExtensionInstallerDeps) {
  const run = (deps.execFile ?? execFile) as ExecFileLike;
  const platform = deps.platform ?? process.platform;
  const baseEnv = deps.env ?? process.env;
  const timeout = deps.timeoutMs ?? 5 * 60_000;

  return async function installExtension(id: string): Promise<void> {
    const install = await deps.ensureCodeServer();
    const profile = await deps.prepareProfile();
    const env = codeServerEnv(baseEnv, '', { platform, dataDir: profile.dataDir });
    await new Promise<void>((resolve, reject) => {
      run(
        install.nodePath,
        codeServerInstallExtensionArgv({
          installDir: install.installDir,
          extension: id,
          extensionsDir: profile.extensionsDir,
          userDataDir: profile.userDataDir,
          configPath: profile.configPath,
        }),
        { env, timeout, windowsHide: true },
        (err, stdout, stderr) => {
          const output = `${stderr ?? ''}\n${stdout ?? ''}`;
          if (!err && !INSTALL_FAILED.test(output)) {
            resolve();
            return;
          }
          const detail = output
            .split('\n')
            .map((l) => l.trim())
            .filter(Boolean)
            .slice(-3)
            .join(' ');
          reject(new Error(detail || err?.message || 'install failed'));
        },
      );
    });
  };
}

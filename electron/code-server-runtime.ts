/**
 * Local code-server runtime for Code mode.
 *
 * Electron main downloads the pinned standalone release on first use, checks
 * its SHA-256, caches it under userData, and runs one server per worktree
 * folder (and owner, see StartCodeServerOptions.owner). Each server listens on 127.0.0.1 only, with a random secret that the
 * window hands to code-server as its session cookie, so the login page never
 * shows. Everything code-server writes (settings, extensions, its config file)
 * lives under our own root so it never touches a user's own install.
 *
 * code-server reads several env vars that override its flags (CODE_SERVER_HOST
 * and PORT beat --bind-addr; VSCODE_IPC_HOOK_CLI makes it open the folder in
 * another running instance and exit), so the child gets a scrubbed env.
 */
import { execFile, spawn, type ChildProcess } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import {
  createWriteStream,
  existsSync,
  promises as fsp,
  readFileSync,
  realpathSync,
  statSync,
} from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import type { ReadableStream as WebReadableStream } from 'stream/web';
import {
  CODE_SERVER_ASSETS,
  CODE_SERVER_VERSION,
  codeServerAssetUrl,
  codeServerTarget,
  EDITOR_NOT_CONFIGURED_REASON,
  type CodeServerAsset,
  type EditorDownloadBase,
} from './code-server-release.js';
import { EDITOR_BRIDGE_ENV_PREFIX, ENFORCED_SETTINGS_ENV } from './code-mode-editor-protocol.js';
import {
  codeServerDefaultArgv,
  machineSettingsPath,
  machineSettingsText,
  readManagedSettings,
  userSettingsPath,
} from './code-server-defaults.js';

export type CodeServerErrorCode =
  | 'unsupported-platform'
  | 'not-configured'
  | 'download'
  | 'checksum'
  | 'extract'
  | 'folder'
  | 'spawn'
  | 'exited'
  | 'timeout'
  | 'stopped'
  | 'env';

/** Every failure the window may show. `message` is written for the user. */
export class CodeServerError extends Error {
  readonly code: CodeServerErrorCode;
  constructor(code: CodeServerErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CodeServerError';
    this.code = code;
  }
}

export type CodeServerProgress =
  | { phase: 'download'; receivedBytes: number; totalBytes: number }
  | { phase: 'verify' }
  | { phase: 'extract' }
  | { phase: 'start' };

export type CodeServerProgressListener = (progress: CodeServerProgress) => void;

export interface CodeServerInstall {
  version: string;
  installDir: string;
  /** The bundled Node binary; code-server runs as `<node> <installDir> ...`. */
  nodePath: string;
}

export interface CodeServerInstance {
  /** Real path of the worktree folder; the key for one server. */
  folder: string;
  port: number;
  origin: string;
  /** Page to load in the editor view. */
  url: string;
  pid: number;
  /**
   * Set this cookie on `origin` in the view's session before loading `url`.
   * The name carries a per-server suffix because cookies ignore the port, so
   * two servers on 127.0.0.1 would otherwise overwrite each other's login.
   */
  cookie: { name: string; value: string };
}

export interface CodeServerRuntimeOptions {
  /** `<userData>/code-server`. */
  rootDir: string;
  platform?: NodeJS.Platform;
  /** Effective arch (arm64 on Apple Silicon even under Rosetta). */
  arch?: string;
  fetch?: typeof fetch;
  /**
   * Where the pinned build is downloaded from (resolveEditorDownloadBase).
   * Missing means not configured: an installed build still runs, a download
   * fails with `not-configured`.
   */
  downloadBase?: EditorDownloadBase;
  env?: NodeJS.ProcessEnv;
  /** Unix session sockets go here; userData paths can exceed the 104-byte socket limit. */
  socketDir?: string;
  healthTimeoutMs?: number;
  healthIntervalMs?: number;
  stopGraceMs?: number;
  /** How often a stop checks whether the process group is gone. */
  stopPollMs?: number;
  /** The bundled Agent Hub extension, built in to every profile before a server starts. */
  extension?: BundledExtension;
  log?: (message: string) => void;
  /** Called whenever `processes()` may have changed: a server spawned or its tree is gone. */
  onProcessesChange?: () => void;
}

/** One editor's process tree as local preview must see it. */
export interface CodeServerProcess {
  /** The wrapper's pid; the server, extension host and pty host descend from it. */
  pid: number;
  port: number;
  /** Real path of the folder it is open on. */
  folder: string;
}

export interface BundledExtension {
  /** `<publisher>.<name>`, lower case. */
  id: string;
  version: string;
  /** Read with Electron's fs, so it may sit inside the app's asar archive. */
  vsixPath: string;
}

export interface StartCodeServerOptions {
  folder: string;
  onProgress?: CodeServerProgressListener;
  /** Extra env for the server and its extension host; names must start with AGENT_HUB_CODE_MODE_. */
  env?: Record<string, string>;
  /**
   * Who the server belongs to. Starts with the same folder and owner share
   * one server; a different owner gets its own, so per-owner `env` (the
   * editor bridge token) never reaches another owner's editor.
   */
  owner?: string;
}

export interface CodeServerRuntime {
  ensureCodeServer(onProgress?: CodeServerProgressListener): Promise<CodeServerInstall>;
  startCodeServer(options: StartCodeServerOptions): Promise<CodeServerInstance>;
  stopCodeServer(folder: string, owner?: string): Promise<void>;
  /** Create the shared profile dirs and config every server and CLI run uses. */
  prepareProfile(): Promise<CodeServerProfileFiles>;
  /** Signals every server synchronously, then resolves once they have exited. */
  stopAll(): Promise<void>;
  /** Running servers, for tests and diagnostics. */
  list(): CodeServerInstance[];
  /**
   * Every editor whose process tree may still be running, from spawn (before
   * it is healthy) until the tree is gone, so the preview never takes it for
   * the session's app.
   */
  processes(): CodeServerProcess[];
  /** Where every editor version, its node and its extensions live. */
  rootDir: string;
}

const LOOPBACK = '127.0.0.1';
const MARKER = '.agent-hub-sha256';
/** Install dirs (and their staging dirs) this runtime or an earlier app version created. */
const VERSION_DIR_RE = /^\d+\.\d+\.\d+(?:-ah\d+)?(?:\.partial)?$/;

/**
 * Editor installs under rootDir other than `keep`: earlier pinned versions,
 * including Coder's stock build, and their staging dirs. The profile dirs
 * (user-data, extensions, data) never match.
 */
export async function staleInstallDirs(rootDir: string, keep: string): Promise<string[]> {
  let names: string[];
  try {
    names = await fsp.readdir(rootDir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of names.sort()) {
    if (name === keep || name === `${keep}.partial` || !VERSION_DIR_RE.test(name)) continue;
    try {
      if ((await fsp.lstat(path.join(rootDir, name))).isDirectory())
        out.push(path.join(rootDir, name));
    } catch {
      // Gone already.
    }
  }
  return out;
}
const OUTPUT_TAIL_BYTES = 4096;
const PROGRESS_STEP_BYTES = 1024 * 1024;

/** Env vars code-server or Node read that could move the bind address, auth, or target instance. */
const SCRUBBED_ENV = [
  'PASSWORD',
  'HASHED_PASSWORD',
  'PORT',
  'CODE_SERVER_HOST',
  'CODE_SERVER_CONFIG',
  'CODE_SERVER_COOKIE_SUFFIX',
  'CODE_SERVER_SESSION_SOCKET',
  'CODE_SERVER_PARENT_PID',
  'CODE_SERVER_IDLE_TIMEOUT_SECONDS',
  'VSCODE_IPC_HOOK_CLI',
  'VSCODE_OPTIONS',
  'VSCODE_PROXY_URI',
  'NODE_OPTIONS',
  'ELECTRON_RUN_AS_NODE',
];

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * The env var code-server's wrapper reads its data dir from (env-paths and
 * xdg-basedir in src/node/util.ts). The wrapper writes rotating logs to
 * <data>/coder-logs regardless of --user-data-dir, so without this it would
 * share log files with a user's own code-server install.
 */
export function codeServerDataEnvKey(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'LOCALAPPDATA' : 'XDG_DATA_HOME';
}

/** Carries the user's original values from the wrapper to the preload in its child. */
export const RESTORE_ENV_KEY = 'AGENT_HUB_CODE_SERVER_RESTORE_ENV';

/**
 * Preload passed to the wrapper with --require. cp.fork inherits execArgv, so
 * it also runs first in the server child the wrapper forks (marked by
 * CODE_SERVER_PARENT_PID). There it puts the user's own env back before
 * code-server loads, so terminals, tasks and extensions in the editor never
 * see the data-dir override. In the wrapper it does nothing.
 */
export const CODE_SERVER_PRELOAD_SOURCE = `'use strict';
// Written by Agent Hub on every Code mode start.
(function () {
  var raw = process.env.${RESTORE_ENV_KEY};
  if (!raw || !process.env.CODE_SERVER_PARENT_PID) return;
  delete process.env.${RESTORE_ENV_KEY};
  var saved = JSON.parse(raw);
  Object.keys(saved).forEach(function (key) {
    if (saved[key] === null) delete process.env[key];
    else process.env[key] = saved[key];
  });
})();
`;

/**
 * Env for a code-server child: the user's env minus SCRUBBED_ENV, our
 * password hash, the data-dir override, and `extra`. Extra names must carry
 * the Code mode prefix, so nothing passed this way can reach a scrubbed name.
 */
export function codeServerEnv(
  base: NodeJS.ProcessEnv,
  hashedPassword: string,
  isolate?: { platform: NodeJS.Platform; dataDir: string },
  extra?: Record<string, string>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of Object.keys(env)) {
    if (SCRUBBED_ENV.includes(key.toUpperCase()) || /^CS_DISABLE_/i.test(key)) delete env[key];
    // Only this window's values: a stale bridge token in the app's env must not leak through.
    if (key.toUpperCase().startsWith(EDITOR_BRIDGE_ENV_PREFIX)) delete env[key];
  }
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (!isCodeModeEnvName(key)) {
      throw new CodeServerError('env', `Refusing to pass ${key} to the code editor.`);
    }
    env[key] = value;
  }
  env.HASHED_PASSWORD = hashedPassword;
  if (isolate) {
    const dataKey = codeServerDataEnvKey(isolate.platform);
    env[RESTORE_ENV_KEY] = JSON.stringify({ [dataKey]: base[dataKey] ?? null });
    env[dataKey] = isolate.dataDir;
  }
  return env;
}

export function isCodeModeEnvName(key: string): boolean {
  return key.startsWith(EDITOR_BRIDGE_ENV_PREFIX) && /^[A-Z0-9_]+$/.test(key);
}

export interface CodeServerArgvInput {
  installDir: string;
  port: number;
  configPath: string;
  userDataDir: string;
  extensionsDir: string;
  sessionSocket: string;
  cookieSuffix: string;
  folder: string;
  /** Stock builtins plus the bundled Agent Hub extension; see prepareBuiltinExtensionsDir. */
  builtinExtensionsDir?: string | null;
}

/**
 * Arguments after the Node binary. Flags verified against code-server
 * v4.146.0 src/node/cli.ts; the Agent Hub defaults come from
 * code-server-defaults.ts.
 */
export function codeServerArgv(input: CodeServerArgvInput): string[] {
  return [
    input.installDir,
    '--bind-addr',
    `${LOOPBACK}:${input.port}`,
    '--auth',
    'password',
    '--config',
    input.configPath,
    '--disable-telemetry',
    '--disable-update-check',
    '--user-data-dir',
    input.userDataDir,
    '--extensions-dir',
    input.extensionsDir,
    '--session-socket',
    input.sessionSocket,
    '--cookie-suffix',
    input.cookieSuffix,
    '--ignore-last-opened',
    ...(input.builtinExtensionsDir ? ['--builtin-extensions-dir', input.builtinExtensionsDir] : []),
    ...codeServerDefaultArgv(),
    input.folder,
  ];
}

/** Matches code-server's getCookieSessionName. */
export function codeServerCookieName(suffix: string): string {
  return `code-server-session-${suffix.replace(/[^a-zA-Z0-9-]/g, '-')}`;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function execFileAsync(
  file: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; timeout?: number; signal?: AbortSignal } = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, ...opts }, (err, _stdout, stderr) => {
      if (err) {
        const detail = String(stderr ?? '').trim();
        reject(new Error(detail ? `${err.message}: ${detail}` : err.message));
      } else {
        resolve();
      }
    });
  });
}

/** Arguments after the Node binary for installing an extension into our extensions dir. */
export function codeServerInstallExtensionArgv(input: {
  installDir: string;
  /** A .vsix path, or a `publisher.name` id fetched from the gallery (Open VSX). */
  extension: string;
  extensionsDir: string;
  userDataDir: string;
  /** Our own config; without it code-server reads or creates ~/.config/code-server/config.yaml. */
  configPath: string;
}): string[] {
  return [
    input.installDir,
    '--config',
    input.configPath,
    '--extensions-dir',
    input.extensionsDir,
    '--user-data-dir',
    input.userDataDir,
    '--install-extension',
    input.extension,
    // Replaces an installed copy of another version without a prompt.
    '--force',
  ];
}

/**
 * The extension built by electron/vscode-extension/build.mjs, from the
 * bundle.json it writes next to the .vsix. Null when it was not built (a dev
 * run that skipped `npm run build:vscode-extension`), so Code mode still opens.
 */
export function readBundledExtension(distDir: string): BundledExtension | null {
  try {
    const info = JSON.parse(readFileSync(path.join(distDir, 'bundle.json'), 'utf8')) as {
      id?: unknown;
      version?: unknown;
      vsix?: unknown;
    };
    if (
      typeof info.id !== 'string' ||
      typeof info.version !== 'string' ||
      typeof info.vsix !== 'string' ||
      path.basename(info.vsix) !== info.vsix
    ) {
      return null;
    }
    const vsixPath = path.join(distDir, info.vsix);
    if (!existsSync(vsixPath)) return null;
    return { id: info.id.toLowerCase(), version: info.version, vsixPath };
  } catch {
    return null;
  }
}

/**
 * The folder (relative to the extensions dir) of an installed extension:
 * listed in the extensions.json VS Code keeps there, its folder present with
 * a matching manifest, and not queued for removal in `.obsolete`. Any version
 * when `version` is omitted. Null when there is none.
 */
export async function installedExtensionFolder(
  extensionsDir: string,
  id: string,
  version?: string,
): Promise<string | null> {
  let listed: unknown;
  try {
    listed = JSON.parse(await fsp.readFile(path.join(extensionsDir, 'extensions.json'), 'utf8'));
  } catch {
    return null;
  }
  if (!Array.isArray(listed)) return null;
  let obsolete: Record<string, unknown> = {};
  try {
    obsolete =
      (JSON.parse(await fsp.readFile(path.join(extensionsDir, '.obsolete'), 'utf8')) as Record<
        string,
        unknown
      >) ?? {};
  } catch {
    // No .obsolete file: nothing is queued for removal.
  }
  for (const raw of listed as unknown[]) {
    const e = raw as {
      identifier?: { id?: unknown };
      version?: unknown;
      relativeLocation?: unknown;
    };
    if (
      typeof e?.identifier?.id !== 'string' ||
      e.identifier.id.toLowerCase() !== id ||
      (version !== undefined && e.version !== version) ||
      typeof e.relativeLocation !== 'string' ||
      path.basename(e.relativeLocation) !== e.relativeLocation ||
      obsolete[e.relativeLocation]
    )
      continue;
    try {
      const manifest = JSON.parse(
        await fsp.readFile(path.join(extensionsDir, e.relativeLocation, 'package.json'), 'utf8'),
      ) as { version?: unknown };
      if (manifest.version === e.version) return e.relativeLocation;
    } catch {
      // Listed but gone: not installed.
    }
  }
  return null;
}

/** True when the extensions dir already has this exact version. */
export async function isBundledExtensionInstalled(
  extensionsDir: string,
  ext: Pick<BundledExtension, 'id' | 'version'>,
): Promise<boolean> {
  return (await installedExtensionFolder(extensionsDir, ext.id, ext.version)) !== null;
}

/** Version-keyed, so an app or editor update gets a fresh dir and a fresh builtin scan cache. */
export function builtinExtensionsDirName(ext: Pick<BundledExtension, 'id' | 'version'>): string {
  return `${CODE_SERVER_VERSION}-${ext.id}-${ext.version}`.replace(/[^\w.+-]/g, '_');
}

/**
 * Remove a dir that may hold links into the editor install. Links are
 * removed one by one first, so a recursive delete can never follow a link
 * (or a Windows junction) into the stock extensions it points at.
 */
export async function removeBuiltinExtensionsDir(dir: string): Promise<void> {
  let entries: import('fs').Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isSymbolicLink()) continue;
    const link = path.join(dir, entry.name);
    await fsp.unlink(link).catch(() => fsp.rmdir(link));
  }
  await fsp.rm(dir, { recursive: true, force: true });
}

/**
 * The dir passed as `--builtin-extensions-dir`: every entry of the editor's
 * own builtin extensions dir (directories linked, junctions on Windows, so
 * nothing large is copied; top-level files copied) plus the bundled Agent Hub
 * extension, extracted by `extract` into a staging dir.
 *
 * ah3 lists builtin extensions in every profile, including a profile created
 * empty mid-session, which a Default-profile install cannot reach. A profile
 * may disable a builtin extension but cannot uninstall it. See
 * docs/architecture/editor-layout.md.
 *
 * Built under a temporary name and renamed into place, so a dir that exists
 * is complete. Other versions' dirs are removed: servers from an earlier app
 * run are gone, and every server of this run uses this one.
 */
export async function prepareBuiltinExtensionsDir(input: {
  stockDir: string;
  parentDir: string;
  ext: Pick<BundledExtension, 'id' | 'version'>;
  platform: NodeJS.Platform;
  /** Extracts the extension under `stagingDir`; resolves to the extracted folder. */
  extract: (stagingDir: string) => Promise<string>;
}): Promise<string> {
  const name = builtinExtensionsDirName(input.ext);
  const target = path.join(input.parentDir, name);
  await fsp.mkdir(input.parentDir, { recursive: true });
  // The extension folder is moved in last and the dir is published by rename,
  // so a target holding it is complete.
  const complete = async () => {
    try {
      return (await fsp.readdir(target)).some((n) =>
        n.toLowerCase().startsWith(`${input.ext.id}-`),
      );
    } catch {
      return false;
    }
  };
  if (!(await complete())) {
    const temp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
    const staging = `${temp}-staging`;
    try {
      await fsp.mkdir(temp);
      for (const entry of await fsp.readdir(input.stockDir, { withFileTypes: true })) {
        const from = path.join(input.stockDir, entry.name);
        const to = path.join(temp, entry.name);
        if (entry.name.toLowerCase().startsWith(`${input.ext.id}-`)) continue;
        if (entry.isFile()) await fsp.copyFile(from, to);
        else if (statSync(from).isDirectory())
          await fsp.symlink(from, to, input.platform === 'win32' ? 'junction' : 'dir');
      }
      await fsp.mkdir(staging);
      const extracted = await input.extract(staging);
      await fsp.rename(extracted, path.join(temp, path.basename(extracted)));
      try {
        await fsp.rename(temp, target);
      } catch (err) {
        if (!(await complete())) {
          // A leftover incomplete target (an interrupted earlier build) is replaced.
          await removeBuiltinExtensionsDir(target);
          await fsp.rename(temp, target).catch(() => {
            throw err;
          });
        }
      }
    } finally {
      await removeBuiltinExtensionsDir(temp);
      await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }
  for (const other of await fsp.readdir(input.parentDir)) {
    if (other !== name)
      await removeBuiltinExtensionsDir(path.join(input.parentDir, other)).catch(() => {});
  }
  return target;
}

/**
 * Holds Electron's quit until every code-server has exited. `before-quit`
 * does not await its listeners, so the handler cancels the first quit, waits
 * for `stopAll` (SIGKILL escalation and Windows taskkill included), then quits
 * again. Returns true once the app may finish quitting.
 */
export function createCodeServerQuitGuard(options: {
  /** Run after quit confirmation, while the editors can still flush to their origin. */
  prepareLayouts?: () => Promise<void>;
  stopAll: () => Promise<void>;
  quit: () => void;
  /** Upper bound on the wait, so a wedged child can't block quitting forever. */
  maxWaitMs?: number;
}): (event: { preventDefault(): void }) => boolean {
  const maxWaitMs = options.maxWaitMs ?? 12_000;
  let state: 'idle' | 'stopping' | 'done' = 'idle';
  return (event) => {
    if (state === 'done') return true;
    event.preventDefault();
    if (state === 'stopping') return false;
    state = 'stopping';
    const stop = () => {
      let timer: NodeJS.Timeout | undefined;
      const cap = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, maxWaitMs);
      });
      void Promise.race([options.stopAll().catch(() => {}), cap]).then(() => {
        clearTimeout(timer);
        state = 'done';
        options.quit();
      });
    };
    if (options.prepareLayouts) {
      void options
        .prepareLayouts()
        .then(stop)
        .catch((err: unknown) => {
          state = 'idle';
          console.error('[code-server] quit layout preparation failed; retry quitting', err);
        });
    } else stop();
    return false;
  };
}

export function findFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, LOOPBACK, () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error('no port assigned'))));
    });
  });
}

interface Entry {
  /** The folder plus the owner, if any; the map key. */
  key: string;
  /** Real path of the worktree folder. */
  folder: string;
  promise: Promise<CodeServerInstance>;
  child: ChildProcess | null;
  /** Set right before spawn. */
  port: number | null;
  instance: CodeServerInstance | null;
  wrapperExited: boolean;
  /** Set by a stop; launch checks it before every step that could spawn. */
  stopping: boolean;
  /** Settles once the whole process tree is gone. */
  stopped: Promise<void> | null;
}

export interface CodeServerProfileFiles {
  userDataDir: string;
  extensionsDir: string;
  dataDir: string;
  configPath: string;
  preloadPath: string;
}

/**
 * Write a file another process may be reading: skip it when unchanged,
 * otherwise write a sibling temp file and rename it over the target.
 */
export async function publishFile(target: string, content: string): Promise<void> {
  try {
    if ((await fsp.readFile(target, 'utf8')) === content) return;
  } catch {
    // Missing: write it.
  }
  const temp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(temp, content);
    await fsp.rename(temp, target);
  } catch (err) {
    await fsp.rm(temp, { force: true }).catch(() => {});
    throw err;
  }
}

export function createCodeServerRuntime(options: CodeServerRuntimeOptions): CodeServerRuntime {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const fetchImpl = options.fetch ?? fetch;
  const downloadBase: EditorDownloadBase = options.downloadBase ?? {
    configured: false,
    reason: EDITOR_NOT_CONFIGURED_REASON,
  };
  const baseEnv = options.env ?? process.env;
  const socketDir = options.socketDir ?? os.tmpdir();
  const healthTimeoutMs = options.healthTimeoutMs ?? 60_000;
  const healthIntervalMs = options.healthIntervalMs ?? 250;
  const stopGraceMs = options.stopGraceMs ?? 5_000;
  const stopPollMs = options.stopPollMs ?? 100;
  const log = options.log ?? (() => {});
  const processesChanged = () => {
    try {
      options.onProcessesChange?.();
    } catch {
      // A listener error must not break a start or stop.
    }
  };
  const rootDir = options.rootDir;
  const installDir = path.join(rootDir, CODE_SERVER_VERSION);
  const nodePath = path.join(installDir, 'lib', platform === 'win32' ? 'node.exe' : 'node');

  /** Running or starting servers by folder, for reuse. */
  const entries = new Map<string, Entry>();
  /**
   * Every start from its first call until its process tree is gone, including
   * starts still resolving their folder. stopAll walks this set, so no start
   * can slip past a shutdown by not being keyed yet.
   */
  const live = new Set<Entry>();
  let ensuring: Promise<CodeServerInstall> | null = null;
  let preparing: Promise<CodeServerProfileFiles> | null = null;
  let builtinsReady: Promise<string | null> | null = null;
  let cleanedUp: Promise<void> | null = null;
  const ensureListeners = new Set<CodeServerProgressListener>();
  const shutdown = new AbortController();

  function emit(progress: CodeServerProgress): void {
    for (const listener of ensureListeners) {
      try {
        listener(progress);
      } catch {
        // A broken listener must not abort the download.
      }
    }
  }

  async function isInstalled(asset: CodeServerAsset): Promise<boolean> {
    try {
      const marker = await fsp.readFile(path.join(installDir, MARKER), 'utf8');
      return marker.trim() === asset.sha256 && existsSync(nodePath);
    } catch {
      return false;
    }
  }

  async function download(asset: CodeServerAsset, url: string, dest: string): Promise<string> {
    let res: Response;
    try {
      res = await fetchImpl(url, { redirect: 'follow', signal: shutdown.signal });
    } catch (err) {
      throw new CodeServerError(
        'download',
        `Could not download the code editor: ${errorText(err)}`,
        { cause: err },
      );
    }
    if (!res.ok || !res.body) {
      throw new CodeServerError(
        'download',
        `Could not download the code editor (HTTP ${res.status} from ${new URL(url).host}).`,
      );
    }
    const totalBytes = Number(res.headers.get('content-length')) || asset.size;
    const hash = createHash('sha256');
    let receivedBytes = 0;
    let lastEmitted = 0;
    emit({ phase: 'download', receivedBytes, totalBytes });
    const meter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        hash.update(chunk);
        receivedBytes += chunk.length;
        if (receivedBytes - lastEmitted >= PROGRESS_STEP_BYTES) {
          lastEmitted = receivedBytes;
          emit({ phase: 'download', receivedBytes, totalBytes });
        }
        cb(null, chunk);
      },
    });
    try {
      await pipeline(
        Readable.fromWeb(res.body as unknown as WebReadableStream<Uint8Array>),
        meter,
        createWriteStream(dest),
      );
    } catch (err) {
      throw new CodeServerError(
        'download',
        `The code editor download was interrupted: ${errorText(err)}`,
        { cause: err },
      );
    }
    emit({ phase: 'download', receivedBytes, totalBytes });
    return hash.digest('hex');
  }

  async function extract(archive: string, dest: string): Promise<void> {
    // On Windows use the bsdtar that ships with Windows 10+; a Git Bash GNU tar
    // earlier on PATH reads `C:\...` as a remote host.
    const tar =
      platform === 'win32'
        ? path.join(
            baseEnv.SystemRoot || baseEnv.SYSTEMROOT || 'C:\\Windows',
            'System32',
            'tar.exe',
          )
        : 'tar';
    try {
      await execFileAsync(tar, ['-xzf', archive, '-C', dest, '--strip-components=1']);
    } catch (err) {
      throw new CodeServerError('extract', `Could not unpack the code editor: ${errorText(err)}`, {
        cause: err,
      });
    }
    if (platform === 'darwin') {
      // Without this a quarantined node binary triggers a Gatekeeper prompt.
      try {
        await execFileAsync('xattr', ['-dr', 'com.apple.quarantine', dest]);
      } catch (err) {
        log(`code-server: clearing quarantine failed: ${errorText(err)}`);
      }
    }
  }

  async function install(asset: CodeServerAsset): Promise<CodeServerInstall> {
    const result = { version: CODE_SERVER_VERSION, installDir, nodePath };
    if (await isInstalled(asset)) return result;
    // There is no other source: an unconfigured build does not guess one.
    if (!downloadBase.configured) throw new CodeServerError('not-configured', downloadBase.reason);

    const downloadsDir = path.join(rootDir, 'downloads');
    const archive = path.join(downloadsDir, `${asset.name}.part`);
    const staging = `${installDir}.partial`;
    await fsp.mkdir(downloadsDir, { recursive: true });
    try {
      const digest = await download(
        asset,
        codeServerAssetUrl(downloadBase.baseUrl, asset),
        archive,
      );
      emit({ phase: 'verify' });
      if (digest !== asset.sha256) {
        throw new CodeServerError(
          'checksum',
          `The downloaded code editor failed its integrity check (expected SHA-256 ${asset.sha256}, got ${digest}). Nothing was installed.`,
        );
      }
      emit({ phase: 'extract' });
      await fsp.rm(staging, { recursive: true, force: true });
      await fsp.mkdir(staging, { recursive: true });
      await extract(archive, staging);
      await fsp.writeFile(path.join(staging, MARKER), `${asset.sha256}\n`);
      await fsp.rm(installDir, { recursive: true, force: true });
      await fsp.rename(staging, installDir);
      return result;
    } catch (err) {
      await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
      throw err;
    } finally {
      await fsp.rm(archive, { force: true }).catch(() => {});
    }
  }

  function ensureCodeServer(onProgress?: CodeServerProgressListener): Promise<CodeServerInstall> {
    const target = codeServerTarget(platform, arch);
    if (!target) {
      return Promise.reject(
        new CodeServerError(
          'unsupported-platform',
          `Code mode is not available on ${platform} ${arch}: the code editor has no build for it.`,
        ),
      );
    }
    if (onProgress) ensureListeners.add(onProgress);
    if (!ensuring) {
      ensuring = install(CODE_SERVER_ASSETS[target]).finally(() => {
        ensuring = null;
      });
    }
    const current = ensuring;
    return current.finally(() => {
      if (onProgress) ensureListeners.delete(onProgress);
    });
  }

  function signalTree(entry: Entry, signal: NodeJS.Signals): void {
    const pid = entry.child?.pid;
    if (pid == null) return;
    if (platform === 'win32') {
      // taskkill walks the tree from the wrapper, so it must run while the
      // wrapper is alive. /F kills the whole tree at once, so the wrapper
      // can't exit first and orphan the server child.
      if (entry.wrapperExited) return;
      execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
      return;
    }
    try {
      // The wrapper leads its own process group (spawned detached), so this
      // reaches the server and extension host processes even after the
      // wrapper itself has exited.
      process.kill(-pid, signal);
    } catch {
      // ESRCH: the group is already empty.
    }
  }

  /** True while any process of the server's tree is still running. */
  function treeAlive(entry: Entry): boolean {
    const pid = entry.child?.pid;
    if (pid == null) return false;
    if (platform === 'win32') return !entry.wrapperExited;
    try {
      process.kill(-pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'EPERM';
    }
  }

  async function waitTreeGone(entry: Entry, ms: number): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (treeAlive(entry)) {
      if (Date.now() >= deadline) return false;
      await sleep(stopPollMs);
    }
    return true;
  }

  function cancelled(entry: Entry): boolean {
    return entry.stopping || shutdown.signal.aborted;
  }

  /**
   * Await inside a start. A stop can land during any await, so every await in
   * the startup path goes through this and rechecks when it resumes; a step
   * never returns into a cancelled start.
   */
  async function step<T>(entry: Entry, pending: Promise<T>): Promise<T> {
    const value = await pending;
    throwIfCancelled(entry);
    return value;
  }

  function throwIfCancelled(entry: Entry): void {
    if (!cancelled(entry)) return;
    throw shutdown.signal.aborted && !entry.stopping
      ? new CodeServerError('stopped', 'Agent Hub is quitting.')
      : new CodeServerError('stopped', 'Code mode was closed before the editor started.');
  }

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function waitHealthy(
    entry: Entry,
    origin: string,
    output: () => string,
    exitState: { exited: boolean; code: number | null; signal: string | null },
  ): Promise<void> {
    const deadline = Date.now() + healthTimeoutMs;
    for (;;) {
      throwIfCancelled(entry);
      if (exitState.exited) {
        const tail = output().trim();
        throw new CodeServerError(
          'exited',
          `The code editor exited during startup (${exitState.signal ?? `code ${exitState.code}`}).${tail ? `\n${tail}` : ''}`,
        );
      }
      try {
        const res = await step(
          entry,
          fetchImpl(`${origin}/healthz`, { signal: AbortSignal.timeout(2_000) }),
        );
        if (res.ok) return;
      } catch (err) {
        if (err instanceof CodeServerError) throw err;
        // Not listening yet.
      }
      if (Date.now() >= deadline) {
        const tail = output().trim();
        throw new CodeServerError(
          'timeout',
          `The code editor did not start within ${Math.round(healthTimeoutMs / 1000)}s.${tail ? `\n${tail}` : ''}`,
        );
      }
      await step(entry, sleep(healthIntervalMs));
    }
  }

  /**
   * Dirs and files every server shares. Running servers and their forked
   * children read config.yaml and the preload, so they are written once per
   * runtime, before the first spawn, and published by atomic rename: a reader
   * sees the old file or the new one, never a truncated one.
   */
  function prepareShared(): Promise<CodeServerProfileFiles> {
    preparing ??= (async (): Promise<CodeServerProfileFiles> => {
      const files: CodeServerProfileFiles = {
        userDataDir: path.join(rootDir, 'user-data'),
        extensionsDir: path.join(rootDir, 'extensions'),
        dataDir: path.join(rootDir, 'data'),
        // Our own config, so ~/.config/code-server/config.yaml can't set the
        // bind address or auth, and code-server doesn't write a default one
        // with a generated password.
        configPath: path.join(rootDir, 'config.yaml'),
        // Written next to the install, not shipped: the bundled Node can't
        // read files inside the app's asar archive.
        preloadPath: path.join(rootDir, 'agent-hub-preload.cjs'),
      };
      await fsp.mkdir(files.userDataDir, { recursive: true });
      await fsp.mkdir(files.extensionsDir, { recursive: true });
      await fsp.mkdir(files.dataDir, { recursive: true });
      await publishFile(files.configPath, 'auth: password\n');
      await publishFile(files.preloadPath, CODE_SERVER_PRELOAD_SOURCE);
      return files;
    })().catch((err: unknown) => {
      preparing = null;
      throw err;
    });
    return preparing;
  }

  /**
   * Rewrite the machine settings layer from the user's current settings.json
   * on every start, so a value the user set since the last start wins and an
   * import or version bump can't leave the Agent Hub defaults out.
   */
  async function writeManagedSettings(userDataDir: string) {
    const managed = await readManagedSettings(userDataDir);
    if (managed.userSettingsText != null) {
      const userTarget = userSettingsPath(userDataDir);
      await fsp.mkdir(path.dirname(userTarget), { recursive: true });
      await publishFile(userTarget, managed.userSettingsText);
    }
    const target = machineSettingsPath(userDataDir);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await publishFile(target, machineSettingsText(managed.settings));
    return managed;
  }

  /** One code-server CLI run with the shared env and our own config. */
  function runCli(installed: CodeServerInstall, files: CodeServerProfileFiles, args: string[]) {
    return execFileAsync(installed.nodePath, args, {
      env: codeServerEnv(baseEnv, '', { platform, dataDir: files.dataDir }),
      timeout: 120_000,
      signal: shutdown.signal,
    });
  }

  async function prepareBuiltins(
    ext: BundledExtension,
    installed: CodeServerInstall,
    files: CodeServerProfileFiles,
  ): Promise<string> {
    const dir = await prepareBuiltinExtensionsDir({
      stockDir: path.join(installed.installDir, 'lib', 'vscode', 'extensions'),
      parentDir: path.join(rootDir, 'builtin-extensions'),
      ext,
      platform,
      extract: async (staging) => {
        // The CLI unpacks the .vsix the way the editor expects. Its own
        // extensions and user-data dirs are throwaway; the shared ones are
        // never touched. The bundled Node can't read inside app.asar, so it
        // gets a copy.
        const copy = path.join(staging, `agent-hub-extension-${ext.version}.vsix`);
        await fsp.writeFile(copy, await fsp.readFile(ext.vsixPath));
        const extensionsDir = path.join(staging, 'extensions');
        await runCli(
          installed,
          files,
          codeServerInstallExtensionArgv({
            installDir: installed.installDir,
            extension: copy,
            extensionsDir,
            userDataDir: path.join(staging, 'user-data'),
            configPath: files.configPath,
          }),
        );
        const folder = await installedExtensionFolder(extensionsDir, ext.id, ext.version);
        if (!folder) throw new Error(`the ${ext.version} package did not unpack`);
        return path.join(extensionsDir, folder);
      },
    });
    log(`code-server: the Agent Hub extension ${ext.version} is built in`);
    // Before builtins, the runtime installed it into the Default profile. That
    // copy would shadow a newer builtin only in Default, so it is removed.
    if (await installedExtensionFolder(files.extensionsDir, ext.id)) {
      try {
        await runCli(installed, files, [
          installed.installDir,
          '--config',
          files.configPath,
          '--extensions-dir',
          files.extensionsDir,
          '--user-data-dir',
          files.userDataDir,
          '--uninstall-extension',
          ext.id,
        ]);
        log('code-server: removed the Default-profile copy of the Agent Hub extension');
      } catch (err) {
        log(`code-server: removing the old Agent Hub extension copy failed: ${errorText(err)}`);
      }
    }
    return dir;
  }

  /**
   * Prepare the builtin extensions dir once per app run. A failure is logged
   * and the editor still opens without the extension; the next start tries
   * again.
   */
  function ensureBuiltins(
    installed: CodeServerInstall,
    files: CodeServerProfileFiles,
  ): Promise<string | null> {
    const ext = options.extension;
    if (!ext) return Promise.resolve(null);
    builtinsReady ??= prepareBuiltins(ext, installed, files).catch((err: unknown) => {
      builtinsReady = null;
      log(`code-server: installing the Agent Hub extension failed: ${errorText(err)}`);
      return null;
    });
    return builtinsReady;
  }

  async function launch(
    entry: Entry,
    onProgress?: CodeServerProgressListener,
    extraEnv?: Record<string, string>,
  ): Promise<CodeServerInstance> {
    throwIfCancelled(entry);
    const installed = await step(entry, ensureCodeServer(onProgress));
    onProgress?.({ phase: 'start' });

    const shared = await step(entry, prepareShared());
    const { userDataDir, extensionsDir, configPath, dataDir, preloadPath } = shared;
    // Before the port lookup: a first install takes a few seconds.
    const builtinExtensionsDir = await step(entry, ensureBuiltins(installed, shared));
    const managed = await step(entry, writeManagedSettings(userDataDir));
    const port = await step(entry, findFreeLoopbackPort());
    const id = randomBytes(8).toString('hex');
    const secret = randomBytes(32).toString('hex');
    const hashed = sha256Hex(secret);
    const env = codeServerEnv(
      baseEnv,
      hashed,
      { platform, dataDir },
      {
        ...extraEnv,
        ...(managed.overridden.length
          ? { [ENFORCED_SETTINGS_ENV]: managed.overridden.join(',') }
          : {}),
      },
    );
    const sessionSocket =
      platform === 'win32'
        ? `\\\\.\\pipe\\agent-hub-code-server-${id}`
        : path.join(socketDir, `ahcs-${id}.sock`);

    const argv = codeServerArgv({
      installDir: installed.installDir,
      port,
      configPath,
      userDataDir,
      extensionsDir,
      sessionSocket,
      cookieSuffix: id,
      folder: entry.folder,
      builtinExtensionsDir,
    });

    // Every await above went through step(), and nothing awaits between the
    // last one and spawn, so a stop can't land in between and miss the child.
    let child: ChildProcess;
    try {
      entry.port = port;
      child = spawn(installed.nodePath, ['--require', preloadPath, ...argv], {
        cwd: entry.folder,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: platform !== 'win32',
        windowsHide: true,
      });
    } catch (err) {
      throw new CodeServerError('spawn', `Could not start the code editor: ${errorText(err)}`, {
        cause: err,
      });
    }
    entry.child = child;
    if (child.pid != null) processesChanged();

    let tail = '';
    const capture = (chunk: Buffer | string) => {
      tail = (tail + String(chunk)).slice(-OUTPUT_TAIL_BYTES);
    };
    child.stdout?.on('data', capture);
    child.stderr?.on('data', capture);

    const exitState = { exited: false, code: null as number | null, signal: null as string | null };
    let spawnError: Error | null = null;
    child.once('error', (err) => {
      spawnError = err;
      exitState.exited = true;
      entry.wrapperExited = true;
    });
    child.once('exit', (code, signal) => {
      exitState.exited = true;
      exitState.code = code;
      exitState.signal = signal;
      entry.wrapperExited = true;
      if (entries.get(entry.key) === entry) entries.delete(entry.key);
      if (!sessionSocket.startsWith('\\\\'))
        void fsp.rm(sessionSocket, { force: true }).catch(() => {});
      // A crash after startup can leave the server child in the group.
      // During startup, launch's error path does this instead.
      if (entry.instance) void stopEntry(entry);
    });

    const origin = `http://${LOOPBACK}:${port}`;
    try {
      await step(
        entry,
        waitHealthy(entry, origin, () => tail, exitState),
      );
    } catch (err) {
      if (spawnError) {
        throw new CodeServerError(
          'spawn',
          `Could not start the code editor: ${errorText(spawnError)}`,
          { cause: spawnError },
        );
      }
      await stopEntry(entry);
      throw err;
    }

    const instance: CodeServerInstance = {
      folder: entry.folder,
      port,
      origin,
      url: `${origin}/`,
      pid: child.pid ?? 0,
      cookie: { name: codeServerCookieName(id), value: hashed },
    };
    entry.instance = instance;
    log(`code-server: ready for ${entry.folder} on ${origin} (pid ${instance.pid})`);
    removeStaleInstalls();
    return instance;
  }

  /**
   * Once per app run, after the pinned build has started: delete the installs
   * it replaced, so an upgrade from Coder's stock build or an earlier
   * revision frees their space. Never awaited by a start; a dir that cannot
   * be removed (Windows, a file in use) is retried on the next run.
   */
  function removeStaleInstalls(): void {
    cleanedUp ??= (async () => {
      for (const dir of await staleInstallDirs(rootDir, CODE_SERVER_VERSION)) {
        try {
          await fsp.rm(dir, { recursive: true, force: true });
          log(`code-server: removed the old editor install ${path.basename(dir)}`);
        } catch (err) {
          log(`code-server: could not remove ${dir}: ${errorText(err)}`);
        }
      }
    })();
  }

  /**
   * Synchronous on purpose: a start is registered under its key before its
   * first await, and a stop looks the key up the same way, so there is no
   * window where a stop can miss a start whose folder is still resolving.
   */
  function folderKey(folder: string): string {
    let real: string;
    try {
      real = realpathSync.native(folder);
    } catch (err) {
      throw new CodeServerError('folder', `The worktree folder ${folder} does not exist.`, {
        cause: err,
      });
    }
    if (!statSync(real).isDirectory()) {
      throw new CodeServerError('folder', `${folder} is not a folder.`);
    }
    return real;
  }

  function serverKey(folder: string, owner: string | undefined): string {
    return owner ? `${folder}\0${owner}` : folder;
  }

  // No await before the entry is registered (see folderKey).
  async function startCodeServer({
    folder,
    onProgress,
    env,
    owner,
  }: StartCodeServerOptions): Promise<CodeServerInstance> {
    const real = folderKey(folder);
    const entry: Entry = {
      key: serverKey(real, owner),
      folder: real,
      promise: Promise.resolve(null as unknown as CodeServerInstance),
      child: null,
      port: null,
      instance: null,
      wrapperExited: false,
      stopping: false,
      stopped: null,
    };
    throwIfCancelled(entry);
    const existing = entries.get(entry.key);
    if (existing && !existing.stopping) return existing.promise;
    live.add(entry);
    entries.set(entry.key, entry);
    entry.promise = launch(entry, onProgress, env).catch(async (err: unknown) => {
      await stopEntry(entry);
      throw err;
    });
    return entry.promise;
  }

  /**
   * Idempotent. Signals synchronously, then waits for the whole process group,
   * not just the wrapper: SIGTERM, then SIGKILL to whatever is left after the
   * grace period.
   */
  function stopEntry(entry: Entry): Promise<void> {
    if (entry.stopped) return entry.stopped;
    entry.stopping = true;
    if (entries.get(entry.key) === entry) entries.delete(entry.key);
    if (!treeAlive(entry)) {
      live.delete(entry);
      if (entry.child?.pid != null) processesChanged();
      entry.stopped = Promise.resolve();
      return entry.stopped;
    }
    signalTree(entry, 'SIGTERM');
    entry.stopped = (async () => {
      if (!(await waitTreeGone(entry, stopGraceMs))) {
        signalTree(entry, 'SIGKILL');
        await waitTreeGone(entry, stopGraceMs);
      }
      live.delete(entry);
      processesChanged();
    })();
    return entry.stopped;
  }

  async function stopCodeServer(folder: string, owner?: string): Promise<void> {
    let real: string;
    try {
      real = realpathSync.native(folder);
    } catch {
      real = path.resolve(folder);
    }
    const entry = entries.get(serverKey(real, owner));
    if (entry) await stopEntry(entry);
  }

  function stopAll(): Promise<void> {
    shutdown.abort();
    return Promise.all([...live].map((entry) => stopEntry(entry))).then(() => {});
  }

  function list(): CodeServerInstance[] {
    return [...entries.values()].flatMap((e) => (e.instance ? [e.instance] : []));
  }

  function processes(): CodeServerProcess[] {
    return [...live].flatMap((e) =>
      e.child?.pid != null && e.port != null
        ? [{ pid: e.child.pid, port: e.port, folder: e.folder }]
        : [],
    );
  }

  return {
    ensureCodeServer,
    startCodeServer,
    stopCodeServer,
    prepareProfile: prepareShared,
    stopAll,
    list,
    processes,
    rootDir,
  };
}

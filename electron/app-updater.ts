/**
 * Desktop auto-update: checks the pinned release feed on launch and every few
 * hours, downloads in the background with electron-updater, then asks to
 * restart. Help > Check for Updates and the desktop settings run a check on
 * demand.
 *
 * Electron and electron-updater stay behind small interfaces so the schedule,
 * skip rules and prompt decisions are plain logic the tests drive with fakes.
 * Background failures are one log line each and never a dialog; only a check
 * the person asked for reports its error.
 *
 * Security: the feed URL is fixed in code (update-feed.mjs), downgrades are
 * refused twice (electron-updater's `allowDowngrade` and our own version
 * check before anything is downloaded), and electron-updater's sha512 and
 * Squirrel.Mac's code-signature checks are left on.
 */
import fs from 'fs';
import path from 'path';

export type UpdateSkipReason =
  | 'development'
  | 'disabled-by-env'
  | 'no-feed'
  | 'no-feed-url'
  | 'unsigned'
  | 'adhoc'
  | 'not-developer-id'
  | 'not-in-applications'
  | 'windows-unsigned'
  | 'linux-package'
  | 'not-appimage';

/** Set to 1/true/yes/on to turn updates off entirely, e.g. for a managed install. */
export const UPDATE_DISABLE_ENV = 'AGENT_HUB_DISABLE_AUTO_UPDATE';

const SKIP_MESSAGES: Record<UpdateSkipReason, string> = {
  development: 'Updates are off in development builds.',
  'disabled-by-env': `Updates are turned off on this computer (${UPDATE_DISABLE_ENV}).`,
  'no-feed': 'Automatic updates are not available for this platform yet.',
  'no-feed-url':
    'This build has no update feed, so it cannot update itself. Install a release build.',
  unsigned: 'This build is not code signed, so it cannot update itself.',
  adhoc: 'This build is ad hoc signed, so it cannot update itself. Install a signed release.',
  'not-developer-id':
    'This build is not signed with a Developer ID, so it cannot update itself. Install a signed release.',
  'not-in-applications':
    'Move Agent Hub to the Applications folder to get updates. It cannot update itself from here.',
  'windows-unsigned':
    'This Windows build is not code signed, so it cannot update itself. Download and run the new installer to update.',
  'linux-package':
    'Installed from the .deb package, so it updates through your package manager. Download the new .deb and install it over this one (sudo apt install ./<file>.deb).',
  'not-appimage':
    'Only the AppImage updates itself. Run Agent Hub from its AppImage, or install the new .deb to update.',
};

export function updateSkipMessage(reason: UpdateSkipReason): string {
  return SKIP_MESSAGES[reason];
}

/**
 * How the running Linux app was installed. electron-updater replaces an
 * AppImage in place (it sets `APPIMAGE`); electron-builder writes
 * `resources/package-type` into deb, rpm and pacman packages.
 */
export type LinuxPackage = 'appimage' | 'deb' | 'rpm' | 'pacman' | 'other';

export function resolveLinuxPackage(
  env: Record<string, string | undefined>,
  readPackageType: () => string | null,
): LinuxPackage {
  if ((env.APPIMAGE ?? '').trim()) return 'appimage';
  let raw: string | null = null;
  try {
    raw = readPackageType();
  } catch {
    raw = null;
  }
  const type = (raw ?? '').trim();
  return type === 'deb' || type === 'rpm' || type === 'pacman' ? type : 'other';
}

/** How the running macOS app is signed, from `codesign -dv --verbose=2` output. */
export type MacSignature = 'developer-id' | 'adhoc' | 'unsigned' | 'other';

/**
 * Read `codesign -dv --verbose=2 <app>` (it writes to stderr). `exitOk` false
 * with "not signed at all" means unsigned; any other failure is `other`, which
 * also skips, since an app we cannot vouch for should not try to update.
 */
export function parseCodesignDetails(output: string, exitOk: boolean): MacSignature {
  if (/not signed at all/i.test(output)) return 'unsigned';
  if (!exitOk) return 'other';
  if (/^Signature=adhoc\s*$/m.test(output)) return 'adhoc';
  const developerId = /^Authority=Developer ID Application: .+$/m.test(output);
  const team = /^TeamIdentifier=(.+)$/m.exec(output)?.[1]?.trim();
  return developerId && team && team !== 'not set' ? 'developer-id' : 'other';
}

/** The `.app` bundle that holds the running executable (`.../X.app/Contents/MacOS/X`). */
export function macAppBundlePath(exePath: string): string | null {
  const bundle = path.resolve(exePath, '..', '..', '..');
  return bundle.endsWith('.app') ? bundle : null;
}

function envFlag(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test((value ?? '').trim());
}

export interface UpdateSkipInputs {
  isPackaged: boolean;
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  feedPlatforms: readonly string[];
  /** The packaged feed URL, or null when the build has none (see resolvePackagedFeedUrl). */
  feedUrl?: string | null;
  /** macOS only: how the running app is signed. */
  macSignature?: () => Promise<MacSignature>;
  /** macOS only: Squirrel.Mac cannot replace an app on a read-only volume or translocated path. */
  inApplicationsFolder?: () => boolean;
  /**
   * Windows only: the publisher names in the packaged app-update.yml, which
   * electron-builder writes only for a signed build. electron-updater checks
   * a downloaded installer's signature against them; with none it checks
   * nothing, so an unsigned build must not update.
   */
  windowsPublishers?: () => string[];
  /** Linux only: how the app was installed. */
  linuxPackage?: () => LinuxPackage;
}

/** Why this run must not auto-update, or null when it may. Cheapest checks first. */
export async function resolveUpdateSkip(i: UpdateSkipInputs): Promise<UpdateSkipReason | null> {
  if (!i.isPackaged) return 'development';
  if (envFlag(i.env[UPDATE_DISABLE_ENV])) return 'disabled-by-env';
  if (!i.feedPlatforms.includes(i.platform)) return 'no-feed';
  if (i.feedUrl === null) return 'no-feed-url';
  if (i.platform === 'darwin') {
    const signature = i.macSignature ? await i.macSignature() : 'other';
    if (signature === 'unsigned') return 'unsigned';
    if (signature === 'adhoc') return 'adhoc';
    if (signature !== 'developer-id') return 'not-developer-id';
    if (i.inApplicationsFolder && !i.inApplicationsFolder()) return 'not-in-applications';
  }
  if (i.platform === 'win32') {
    const publishers = i.windowsPublishers ? i.windowsPublishers() : [];
    if (publishers.length === 0) return 'windows-unsigned';
  }
  if (i.platform === 'linux') {
    const pkg = i.linuxPackage ? i.linuxPackage() : 'other';
    if (pkg === 'deb' || pkg === 'rpm' || pkg === 'pacman') return 'linux-package';
    if (pkg !== 'appimage') return 'not-appimage';
  }
  return null;
}

// ── Feed ────────────────────────────────────────────────────────────────────

/**
 * The feed URL a release was built with, from the `app-update.yml`
 * electron-builder writes into the app's resources (release-mac.mjs sets it
 * from the release bucket). It sits inside the signed bundle, so it cannot be
 * changed without breaking the signature, and it does not depend on the
 * environment the app is launched from. Null unless it is a generic https feed.
 */
export function feedUrlFromAppUpdateYml(text: string): string | null {
  const field = (key: string) =>
    new RegExp(`^${key}:\\s*['"]?([^'"\\s]+)['"]?\\s*$`, 'm').exec(text)?.[1] ?? null;
  if (field('provider') !== 'generic') return null;
  const raw = field('url');
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      return null;
    }
    return url.href.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/**
 * `publisherName` from app-update.yml: a single value or a YAML list. Empty
 * when the build was not signed.
 */
export function publishersFromAppUpdateYml(text: string): string[] {
  const clean = (v: string) =>
    v
      .trim()
      .replace(/^(['"])(.*)\1$/, '$2')
      .trim();
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => /^publisherName:/.test(l));
  if (at < 0) return [];
  const inline = clean(lines[at].slice('publisherName:'.length));
  if (inline.startsWith('[')) {
    return inline
      .replace(/^\[|\]$/g, '')
      .split(',')
      .map(clean)
      .filter(Boolean);
  }
  if (inline) return [inline];
  const out: string[] = [];
  for (const line of lines.slice(at + 1)) {
    const item = /^\s+-\s+(.*)$/.exec(line);
    if (!item) break;
    const value = clean(item[1]);
    if (value) out.push(value);
  }
  return out;
}

/** Publisher names of the packaged build; empty when unsigned or unreadable. */
export function readPackagedPublishers(
  resourcesPath: string,
  read: (file: string) => string = (file) => fs.readFileSync(file, 'utf8'),
): string[] {
  try {
    return publishersFromAppUpdateYml(read(path.join(resourcesPath, 'app-update.yml')));
  } catch {
    return [];
  }
}

/**
 * The packaged build's feed, or null when it has none: no app-update.yml, or
 * the placeholder URL a build gets when it was not made by the release scripts
 * (the launch environment is never consulted).
 */
export function resolvePackagedFeedUrl(
  resourcesPath: string,
  unconfiguredUrl: string,
  read: (file: string) => string = (file) => fs.readFileSync(file, 'utf8'),
): string | null {
  let url: string | null;
  try {
    url = feedUrlFromAppUpdateYml(read(path.join(resourcesPath, 'app-update.yml')));
  } catch {
    return null;
  }
  return url && url !== unconfiguredUrl.replace(/\/+$/, '') ? url : null;
}

// ── Schedule ────────────────────────────────────────────────────────────────

/** Let startup (local server, windows, Code mode) settle before the first check. */
export const FIRST_CHECK_DELAY_MS = 90_000;
const FIRST_CHECK_SPREAD_MS = 60_000;
export const CHECK_INTERVAL_MS = 4 * 60 * 60_000;
/** Plus or minus, so a fleet of laptops does not hit the bucket at the same minute. */
export const CHECK_JITTER_MS = 30 * 60_000;

/**
 * After a network failure (sleep and wake, a VPN switch, a dropped Wi-Fi), the
 * next tries come this soon instead of hours later. Past the last one the
 * normal schedule takes over.
 */
export const RETRY_DELAYS_MS = [2 * 60_000, 10 * 60_000, 30 * 60_000] as const;

const TRANSIENT_NETWORK_ERROR =
  /\bnet::ERR_(CONNECTION_(RESET|CLOSED|ABORTED|REFUSED|TIMED_OUT|FAILED)|NETWORK_(CHANGED|IO_SUSPENDED|ACCESS_DENIED)|INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|ADDRESS_UNREACHABLE|TIMED_OUT|EMPTY_RESPONSE|HTTP2_PROTOCOL_ERROR|QUIC_PROTOCOL_ERROR|PROXY_CONNECTION_FAILED|SOCKET_NOT_CONNECTED)\b|\b(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EPIPE)\b/;

/** A failure of the connection itself, which a later try may not hit, as opposed to an answer from the feed. */
export function isTransientNetworkError(message: string): boolean {
  return TRANSIENT_NETWORK_ERROR.test(message);
}

export function firstCheckDelayMs(random: () => number): number {
  return FIRST_CHECK_DELAY_MS + Math.floor(random() * FIRST_CHECK_SPREAD_MS);
}

export function nextCheckDelayMs(random: () => number): number {
  return CHECK_INTERVAL_MS + Math.round((random() * 2 - 1) * CHECK_JITTER_MS);
}

// ── Versions ────────────────────────────────────────────────────────────────

function parseVersion(v: string): { nums: number[]; pre: string } | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(v.trim());
  if (!m) return null;
  return { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ?? '' };
}

/** True only when `candidate` is a strictly newer semver than `current`. */
export function isNewerVersion(candidate: string, current: string): boolean {
  const a = parseVersion(candidate);
  const b = parseVersion(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a.nums[i] !== b.nums[i]) return a.nums[i] > b.nums[i];
  }
  if (a.pre === b.pre) return false;
  // A release is newer than its own prerelease; prereleases compare as text.
  if (!a.pre) return true;
  if (!b.pre) return false;
  return a.pre.localeCompare(b.pre, 'en', { numeric: true }) > 0;
}

const NOTE_MAX = 200;
const NOTE_ITEMS = 3;

/**
 * The feed's `releaseNotes` (a string or a list of notes) as up to three
 * plain lines joined by newlines, or null.
 */
export function updateNoteLines(notes: unknown): string | null {
  const raw = Array.isArray(notes)
    ? notes.map((n) => (n && typeof n === 'object' ? (n as { note?: unknown }).note : n))[0]
    : notes;
  if (typeof raw !== 'string') return null;
  const lines = raw
    .replace(/<\/(p|li|div)>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, ' ')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, NOTE_ITEMS)
    .map((l) => (l.length > NOTE_MAX ? `${l.slice(0, NOTE_MAX - 3).trimEnd()}...` : l));
  return lines.length ? lines.join('\n') : null;
}

// ── Prompt ──────────────────────────────────────────────────────────────────

/** After Later, the same version is offered again no sooner than this. */
export const REPROMPT_AFTER_MS = 24 * 60 * 60_000;

export interface LastPrompt {
  version: string;
  at: number;
}

/** Whether a downloaded update should be offered now. A check the person asked for always is. */
export function shouldPrompt(opts: {
  manual: boolean;
  version: string;
  lastPrompt: LastPrompt | null;
  now: number;
}): boolean {
  if (opts.manual) return true;
  if (!opts.lastPrompt || opts.lastPrompt.version !== opts.version) return true;
  return opts.now - opts.lastPrompt.at >= REPROMPT_AFTER_MS;
}

// ── Settings ────────────────────────────────────────────────────────────────

export interface UpdateSettings {
  /** Check on launch and every few hours. Off still allows a manual check. */
  automatic(): boolean;
  setAutomatic(on: boolean): void;
  lastPrompt(): LastPrompt | null;
  setLastPrompt(prompt: LastPrompt): void;
}

/** Settings in a small JSON file under the app's user data directory. */
export function createUpdateSettings(filePath: string, fsImpl: typeof fs = fs): UpdateSettings {
  let data: { automatic?: unknown; lastPrompt?: unknown } = {};
  try {
    data = JSON.parse(fsImpl.readFileSync(filePath, 'utf8')) ?? {};
  } catch {
    data = {};
  }
  const save = () => {
    try {
      fsImpl.mkdirSync(path.dirname(filePath), { recursive: true });
      fsImpl.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`);
    } catch {
      // The setting still holds for this run.
    }
  };
  return {
    automatic: () => data.automatic !== false,
    setAutomatic(on) {
      data = { ...data, automatic: on };
      save();
    },
    lastPrompt() {
      const p = data.lastPrompt as Partial<LastPrompt> | undefined;
      return p && typeof p.version === 'string' && typeof p.at === 'number'
        ? { version: p.version, at: p.at }
        : null;
    },
    setLastPrompt(prompt) {
      data = { ...data, lastPrompt: prompt };
      save();
    },
  };
}

// ── Updater ─────────────────────────────────────────────────────────────────

export type UpdateState =
  | { status: 'disabled'; reason: UpdateSkipReason; message: string }
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'up-to-date'; checkedAt: number }
  | { status: 'downloading'; version: string; percent: number | null }
  | {
      status: 'ready';
      version: string;
      note: string | null;
      /** Restart now was chosen; it happens when the turns running here finish. */
      waitingForTurns?: boolean;
    }
  | {
      status: 'error';
      message: string;
      at: number;
      /** Set when the download failed rather than the check. */
      during?: 'download';
      /** When the next try runs, set when a network failure gets an early retry. */
      retryAt?: number;
    };

export interface UpdateInfoLike {
  version: string;
  releaseNotes?: unknown;
}

/** The part of electron-updater's AppUpdater this module uses. */
export interface UpdaterLike {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  allowDowngrade: boolean;
  isUpdateSupported: (info: UpdateInfoLike) => boolean | Promise<boolean>;
  setFeedURL(options: { provider: 'generic'; url: string }): void;
  checkForUpdates(): Promise<unknown>;
  quitAndInstall(): void;
  on(event: string, listener: (...args: never[]) => void): unknown;
}

export interface AppUpdaterDeps {
  currentVersion: string;
  feedUrl: string;
  skip(): Promise<UpdateSkipReason | null>;
  /** Imported lazily so development runs never load electron-updater. */
  loadUpdater(): Promise<UpdaterLike>;
  settings: UpdateSettings;
  /** Ask to restart now; resolves with the choice. */
  prompt(info: { version: string; note: string | null }): Promise<'restart' | 'later'>;
  /** Restart to install, after the person agreed. Runs the unsaved-files and running-turns checks. */
  restart(): Promise<void>;
  onState?(state: UpdateState): void;
  /**
   * macOS: Electron's native autoUpdater (Squirrel.Mac). electron-updater
   * reports a download before Squirrel has fetched and checked it, and only
   * Squirrel's own `update-downloaded` means the update can install.
   */
  native?: {
    on(event: 'update-downloaded' | 'error', listener: (...args: never[]) => void): unknown;
  };
  /** How long Restart now waits for Squirrel to finish staging. */
  stagingTimeoutMs?: number;
  log(line: string): void;
  now?: () => number;
  random?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

function errorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  // electron-updater errors can carry a whole response body; one line is enough.
  return raw.split('\n')[0].slice(0, 300);
}

export function createAppUpdater(deps: AppUpdaterDeps) {
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  const setTimer =
    deps.setTimer ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    });
  const clearTimer =
    deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));

  let state: UpdateState = { status: 'idle' };
  let updater: UpdaterLike | null = null;
  let ready: Promise<boolean> | null = null;
  let timer: unknown = null;
  let checking: Promise<UpdateState> | null = null;
  let manualCheck = false;
  let promptOpen = false;
  let errorLogged = false;
  let disposed = false;
  // Network failures in a row since the last operation that finished.
  let networkFailures = 0;
  // When an early retry after a network failure is due. Every scheduler reads
  // it without consuming it, so callers finishing the same check agree; it is
  // cleared when a check starts or automatic updates go off.
  let retryAt: number | null = null;
  let checkInFlight = false;
  // What the updater is doing, tracked from its events rather than read off
  // `state`: on macOS the state is already `ready` while Squirrel still
  // fetches and stages the download, and an error reported twice sees `error`.
  let phase: 'check' | 'download' | null = null;
  // What the first report of the current failure decided; repeats reuse it.
  let failureDuring: 'download' | undefined;
  // Squirrel.Mac has the current download staged. Without a native updater
  // (platforms other than macOS) electron-updater's download is the install.
  let nativeStaged = !deps.native;
  const stagingWaiters = new Set<{ resolve(): void; reject(err: Error): void }>();

  /**
   * The current check or download really finished: no update, or the update
   * can install (on macOS only once Squirrel staged it, since
   * electron-updater reports the download before Squirrel fetches it). The
   * only place the phase ends well and the failure count resets; logError is
   * the only place they end badly.
   */
  function finished(): void {
    phase = null;
    networkFailures = 0;
  }

  deps.native?.on('update-downloaded', () => {
    nativeStaged = true;
    finished();
    for (const w of stagingWaiters) w.resolve();
    stagingWaiters.clear();
  });
  deps.native?.on('error', (err: unknown) => {
    const e = err instanceof Error ? err : new Error(String(err));
    for (const w of stagingWaiters) w.reject(e);
    stagingWaiters.clear();
  });

  function setState(next: UpdateState): void {
    state = next;
    deps.onState?.(next);
  }

  /** The delay before the next scheduled check: the pending retry if one is due, else the normal interval. */
  function nextDelay(): number {
    return retryAt === null ? nextCheckDelayMs(random) : Math.max(0, retryAt - now());
  }

  /** Drop a pending retry, and the card's "Trying again at" with it. */
  function cancelRetry(): void {
    retryAt = null;
    if (state.status === 'error' && state.retryAt !== undefined) {
      const next: UpdateState = { ...state };
      delete next.retryAt;
      setState(next);
    }
  }

  function logError(err: unknown, context: string): void {
    const message = errorText(err);
    // electron-updater both emits `error` and rejects for one failure: decide
    // the phase and the retry once, on the first report.
    const first = !errorLogged;
    if (first) {
      failureDuring = phase === 'download' ? 'download' : undefined;
      phase = null;
      retryAt = null;
      if (
        isTransientNetworkError(message) &&
        networkFailures < RETRY_DELAYS_MS.length &&
        !disposed &&
        deps.settings.automatic()
      ) {
        retryAt = now() + RETRY_DELAYS_MS[networkFailures++];
      }
    }
    setState({
      status: 'error',
      message,
      at: now(),
      ...(failureDuring ? { during: failureDuring } : {}),
      ...(retryAt === null ? {} : { retryAt }),
    });
    if (!first) return;
    errorLogged = true;
    deps.log(`[updater] ${context} failed: ${message}`);
    // A download fails after its check returned and the next check was
    // scheduled, so bring that one forward here.
    if (retryAt !== null && !checkInFlight) schedule(nextDelay());
  }

  async function offer(version: string, note: string | null, manual: boolean): Promise<void> {
    if (promptOpen) return;
    const lastPrompt = deps.settings.lastPrompt();
    if (!shouldPrompt({ manual, version, lastPrompt, now: now() })) return;
    promptOpen = true;
    try {
      deps.settings.setLastPrompt({ version, at: now() });
      const choice = await deps.prompt({ version, note });
      if (choice === 'restart') await deps.restart();
    } finally {
      promptOpen = false;
    }
  }

  function wire(u: UpdaterLike): void {
    u.autoDownload = true;
    // Later means the update installs on the next normal quit. The quit
    // guard in main asks first when a turn is running.
    u.autoInstallOnAppQuit = true;
    u.allowDowngrade = false;
    // Keep electron-updater's own check (minimumSystemVersion) and add ours.
    const builtIn = u.isUpdateSupported;
    u.isUpdateSupported = async (info) => {
      if (!isNewerVersion(info.version, deps.currentVersion)) {
        deps.log(
          `[updater] ignoring ${info.version}: not newer than the running ${deps.currentVersion}`,
        );
        return false;
      }
      return builtIn ? await builtIn.call(u, info) : true;
    };
    u.setFeedURL({ provider: 'generic', url: deps.feedUrl });
    u.on('checking-for-update', () => {
      if (state.status !== 'downloading' && state.status !== 'ready') {
        setState({ status: 'checking' });
      }
    });
    u.on('update-not-available', () => {
      finished();
      if (state.status !== 'ready') setState({ status: 'up-to-date', checkedAt: now() });
    });
    u.on('update-available', (info: UpdateInfoLike) => {
      if (state.status === 'ready' && state.version === info.version) return;
      phase = 'download';
      if (deps.native) nativeStaged = false;
      setState({ status: 'downloading', version: info.version, percent: null });
    });
    u.on('download-progress', (progress: { percent?: number }) => {
      if (state.status !== 'downloading') return;
      const percent =
        typeof progress?.percent === 'number' ? Math.max(0, Math.min(100, progress.percent)) : null;
      setState({ ...state, percent });
    });
    u.on('update-downloaded', (info: UpdateInfoLike) => {
      if (!isNewerVersion(info.version, deps.currentVersion)) {
        // isUpdateSupported should have stopped this; never stage a downgrade.
        u.autoInstallOnAppQuit = false;
        finished();
        deps.log(`[updater] refusing to install ${info.version} over ${deps.currentVersion}`);
        setState({ status: 'up-to-date', checkedAt: now() });
        return;
      }
      // On macOS Squirrel still has to fetch and stage it, and the native
      // update-downloaded finishes it.
      if (nativeStaged) finished();
      const wasReady = state.status === 'ready' && state.version === info.version;
      const note = updateNoteLines(info.releaseNotes);
      if (!wasReady) {
        deps.log(`[updater] ${info.version} downloaded, ready to install`);
        setState({ status: 'ready', version: info.version, note });
      }
      void offer(info.version, note, manualCheck);
    });
    u.on('error', (err: unknown) => logError(err, 'update'));
  }

  async function init(): Promise<boolean> {
    const reason = await deps.skip();
    if (reason) {
      deps.log(`[updater] skipped: ${reason}. ${updateSkipMessage(reason)}`);
      setState({ status: 'disabled', reason, message: updateSkipMessage(reason) });
      return false;
    }
    try {
      updater = await deps.loadUpdater();
    } catch (err) {
      logError(err, 'loading the updater');
      return false;
    }
    wire(updater);
    return true;
  }

  function ensureReady(): Promise<boolean> {
    ready ??= init();
    return ready;
  }

  function schedule(delayMs: number): void {
    if (timer !== null) clearTimer(timer);
    timer = null;
    if (disposed || !deps.settings.automatic()) return;
    timer = setTimer(() => {
      timer = null;
      void runCheck(false).finally(() => schedule(nextDelay()));
    }, delayMs);
  }

  async function runCheck(manual: boolean): Promise<UpdateState> {
    if (!(await ensureReady()) || !updater) return state;
    if (state.status === 'ready') {
      retryAt = null;
      // A background check reminds after Later, no sooner than REPROMPT_AFTER_MS.
      void offer(state.version, state.note, manual);
      return state;
    }
    if (state.status === 'downloading') {
      retryAt = null;
      return state;
    }
    if (checking) {
      if (manual) manualCheck = true;
      return checking;
    }
    manualCheck = manual;
    errorLogged = false;
    checkInFlight = true;
    retryAt = null;
    phase = 'check';
    const u = updater;
    checking = (async () => {
      setState({ status: 'checking' });
      try {
        const result = (await u.checkForUpdates()) as {
          downloadPromise?: Promise<unknown> | null;
        } | null;
        // Download failures also arrive as an `error` event, which logs them.
        result?.downloadPromise?.catch(() => {});
        // No update-available came, so the check is all there was.
        if (phase === 'check') finished();
        if (state.status === 'checking') setState({ status: 'up-to-date', checkedAt: now() });
      } catch (err) {
        logError(err, 'update check');
      }
      return state;
    })();
    try {
      return await checking;
    } finally {
      checking = null;
      checkInFlight = false;
    }
  }

  return {
    /** Decide whether this run updates, then schedule the first check. */
    async start(): Promise<void> {
      if (!(await ensureReady())) return;
      schedule(firstCheckDelayMs(random));
    },
    /** A check the person asked for. Resolves with up-to-date, downloading, ready, error or disabled. */
    async checkNow(): Promise<UpdateState> {
      const result = await runCheck(true);
      // A manual check restarts the clock for the next background one.
      if (deps.settings.automatic()) schedule(nextDelay());
      return result;
    },
    state: (): UpdateState => state,
    automatic: (): boolean => deps.settings.automatic(),
    setAutomatic(on: boolean): void {
      deps.settings.setAutomatic(on);
      if (!on) {
        if (timer !== null) clearTimer(timer);
        timer = null;
        cancelRetry();
        return;
      }
      void ensureReady().then((ok) => {
        if (ok && timer === null) schedule(nextCheckDelayMs(random));
      });
    },
    /** Restart now from the settings page. */
    async restartNow(): Promise<boolean> {
      if (state.status !== 'ready') return false;
      await deps.restart();
      return true;
    },
    /** Mark the ready update as waiting for turns to end (or not); main shows it in settings. */
    setWaitingForTurns(waiting: boolean): void {
      if (state.status !== 'ready') return;
      setState({ ...state, waitingForTurns: waiting || undefined });
    },
    /** True when an update is downloaded and would install on quit. */
    staged: (): boolean => state.status === 'ready',
    /**
     * Resolves once the update can install now (Squirrel staged it); rejects
     * on a native error or after the timeout. Main waits for this before it
     * stops anything for the restart.
     */
    waitUntilInstallable(): Promise<void> {
      if (state.status !== 'ready') return Promise.reject(new Error('No update is ready.'));
      if (nativeStaged) return Promise.resolve();
      const timeoutMs = deps.stagingTimeoutMs ?? 120_000;
      return new Promise<void>((resolve, reject) => {
        const waiter = {
          resolve: () => {
            clearTimer(handle);
            resolve();
          },
          reject: (err: Error) => {
            clearTimer(handle);
            reject(err);
          },
        };
        const handle = setTimer(() => {
          stagingWaiters.delete(waiter);
          reject(new Error('The update was not ready to install in time.'));
        }, timeoutMs);
        stagingWaiters.add(waiter);
      });
    },
    /** Quit and install. Main has already stopped what must stop cleanly. */
    install(): void {
      updater?.quitAndInstall();
    },
    dispose(): void {
      disposed = true;
      if (timer !== null) clearTimer(timer);
      timer = null;
    },
  };
}

export type AppUpdater = ReturnType<typeof createAppUpdater>;

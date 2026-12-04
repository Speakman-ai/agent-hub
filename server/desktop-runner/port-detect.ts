/**
 * Find the TCP ports a desktop-run session's app is listening on.
 *
 * Runs on the user's machine (the desktop app's bundled local server). A port
 * belongs to the session when the listening process works in the session's
 * linked folder (its cwd, or on Windows its executable, is under the folder),
 * or descends from a process the runner started for the session, such as the
 * dev server.
 *
 * Each platform reads listeners differently:
 * - Linux: `/proc/net/tcp{,6}` listen sockets, matched to processes through
 *   `/proc/<pid>/fd` socket inodes; cwd from `/proc/<pid>/cwd`.
 * - macOS: `lsof -nP -iTCP -sTCP:LISTEN -Fpn`, cwd from `lsof -d cwd`, parents
 *   from `ps -axo pid=,ppid=`.
 * - Windows: `netstat -ano`, with parents and executable paths from
 *   `Win32_Process`. Windows does not expose another process's cwd, so a
 *   process started from a terminal outside the runner matches only by path.
 *
 * Some listeners in the folder are not the session's app and are always
 * left out (see `DetectExclusions`): the Code mode editor, whose code-server
 * runs with the worktree as its cwd, and the desktop app's own processes.
 *
 * The parsers are pure so each platform's output is tested from fixtures.
 */
import path from 'node:path';

export interface Listener {
  pid: number;
  port: number;
}

export type DetectPlatform = 'linux' | 'darwin' | 'win32';

// ── Linux ───────────────────────────────────────────────────────────────────

const TCP_LISTEN = '0A';

/** Whether a `/proc/net/tcp{,6}` hex address is loopback or the wildcard (reachable as localhost). */
export function isLocalProcAddress(hex: string): boolean {
  const h = hex.toUpperCase();
  if (h.length === 8) {
    // IPv4 in host byte order (little-endian): 127.x.x.x ends in 7F.
    return h === '00000000' || h.endsWith('7F');
  }
  if (h.length === 32) {
    if (/^0+$/.test(h)) return true;
    if (h === '00000000000000000000000001000000') return true; // ::1
    // IPv4-mapped ::ffff:a.b.c.d
    if (h.startsWith('0000000000000000FFFF0000')) {
      return isLocalProcAddress(h.slice(24));
    }
  }
  return false;
}

/** Listening sockets in `/proc/net/tcp` or `/proc/net/tcp6`: port and socket inode. */
export function parseProcNetTcp(text: string): Array<{ port: number; inode: string }> {
  const out: Array<{ port: number; inode: string }> = [];
  for (const raw of text.split('\n').slice(1)) {
    const cols = raw.trim().split(/\s+/);
    if (cols.length < 10) continue;
    const [addr, portHex] = (cols[1] ?? '').split(':');
    if (cols[3] !== TCP_LISTEN || !addr || !portHex) continue;
    if (!isLocalProcAddress(addr)) continue;
    const port = Number.parseInt(portHex, 16);
    const inode = cols[9];
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !inode || inode === '0') continue;
    out.push({ port, inode });
  }
  return out;
}

/** The inode in a `/proc/<pid>/fd/<n>` link target like `socket:[12345]`, or null. */
export function socketInodeFromFdLink(target: string): string | null {
  const m = /^socket:\[(\d+)\]$/.exec(target);
  return m ? m[1] : null;
}

/** The parent pid from a `/proc/<pid>/stat` line. The command name may contain spaces and parens. */
export function parseProcStatPpid(stat: string): number | null {
  const end = stat.lastIndexOf(')');
  if (end < 0) return null;
  const fields = stat
    .slice(end + 1)
    .trim()
    .split(/\s+/);
  const ppid = Number(fields[1]);
  return Number.isInteger(ppid) && ppid >= 0 ? ppid : null;
}

/**
 * The start time (clock ticks since boot, field 22) from a `/proc/<pid>/stat`
 * line: with the pid, it identifies one process across pid reuse.
 */
export function parseProcStatStart(stat: string): string | null {
  const end = stat.lastIndexOf(')');
  if (end < 0) return null;
  const fields = stat
    .slice(end + 1)
    .trim()
    .split(/\s+/);
  const start = fields[19];
  return start && /^\d+$/.test(start) ? start : null;
}

// ── macOS ───────────────────────────────────────────────────────────────────

/** The port in an lsof `n` name: `127.0.0.1:3000`, `*:3000`, `[::1]:3000`. Null for remote-bound names. */
export function portFromLsofName(name: string): number | null {
  // A listen socket's name has no `->`; skip anything that does.
  if (name.includes('->')) return null;
  const m = /^(.*):(\d+)$/.exec(name);
  if (!m) return null;
  const host = m[1].replace(/^\[|\]$/g, '');
  const local =
    host === '*' ||
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '::1' ||
    host.startsWith('127.') ||
    host === '::ffff:127.0.0.1';
  if (!local) return null;
  const port = Number(m[2]);
  return port >= 1 && port <= 65535 ? port : null;
}

/** `lsof -nP -iTCP -sTCP:LISTEN -Fpn` output: one entry per listening (pid, port). */
export function parseLsofListeners(text: string): Listener[] {
  const out: Listener[] = [];
  let pid: number | null = null;
  for (const line of text.split('\n')) {
    const tag = line[0];
    const value = line.slice(1).trim();
    if (tag === 'p') {
      const n = Number(value);
      pid = Number.isInteger(n) && n > 0 ? n : null;
    } else if (tag === 'n' && pid !== null) {
      const port = portFromLsofName(value);
      if (port !== null) out.push({ pid, port });
    }
  }
  return dedupeListeners(out);
}

/** `lsof -a -p <pids> -d cwd -Fpn` output: pid to cwd. */
export function parseLsofCwd(text: string): Map<number, string> {
  const out = new Map<number, string>();
  let pid: number | null = null;
  for (const line of text.split('\n')) {
    const tag = line[0];
    const value = line.slice(1).replace(/\r$/, '');
    if (tag === 'p') {
      const n = Number(value);
      pid = Number.isInteger(n) && n > 0 ? n : null;
    } else if (tag === 'n' && pid !== null && value) {
      out.set(pid, value);
    }
  }
  return out;
}

/** `ps -axo pid=,ppid=` output: pid to parent pid. */
export function parsePsParents(text: string): Map<number, number> {
  return parsePsProcesses(text).parents;
}

/** `ps -axo pid=,ppid=,lstart=` output: parents and start times (identity). */
export function parsePsProcesses(text: string): {
  parents: Map<number, number>;
  starts: Map<number, string>;
} {
  const parents = new Map<number, number>();
  const starts = new Map<number, string>();
  for (const line of text.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)(?:\s+(\S.*?))?\s*$/.exec(line);
    if (!m) continue;
    parents.set(Number(m[1]), Number(m[2]));
    if (m[3]) starts.set(Number(m[1]), m[3].replace(/\s+/g, ' '));
  }
  return { parents, starts };
}

/** `ps -axo pid=,command=` output: pid to full command line. */
export function parsePsCommands(text: string): Map<number, string> {
  const out = new Map<number, string>();
  for (const line of text.split('\n')) {
    const m = /^\s*(\d+)\s+(\S.*?)\s*$/.exec(line);
    if (m) out.set(Number(m[1]), m[2]);
  }
  return out;
}

/** A `/proc/<pid>/cmdline` (NUL-separated argv) as one space-joined line. */
export function parseProcCmdline(raw: string): string {
  return raw.replace(/\0+$/, '').split('\0').join(' ');
}

// ── Windows ─────────────────────────────────────────────────────────────────

function windowsLocalPort(address: string): number | null {
  const m = /^(.*):(\d+)$/.exec(address);
  if (!m) return null;
  const host = m[1].replace(/^\[|\]$/g, '').replace(/%\d+$/, '');
  const local = host === '0.0.0.0' || host === '::' || host === '::1' || host.startsWith('127.');
  if (!local) return null;
  const port = Number(m[2]);
  return port >= 1 && port <= 65535 ? port : null;
}

/**
 * `netstat -ano` output: listening TCP sockets. The state column is
 * localized, so a socket counts as listening when its foreign port is 0.
 */
export function parseNetstatListeners(text: string): Listener[] {
  const out: Listener[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const cols = raw.trim().split(/\s+/);
    if (cols.length < 5 || cols[0].toUpperCase() !== 'TCP') continue;
    const foreign = cols[2];
    if (!/:0$/.test(foreign)) continue;
    const port = windowsLocalPort(cols[1]);
    const pid = Number(cols[cols.length - 1]);
    if (port === null || !Number.isInteger(pid) || pid <= 0) continue;
    out.push({ pid, port });
  }
  return dedupeListeners(out);
}

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

/**
 * `Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,ExecutablePath,
 * CreationDate,CommandLine | ConvertTo-Csv -NoTypeInformation` output.
 */
export function parseWin32ProcessCsv(text: string): {
  parents: Map<number, number>;
  exes: Map<number, string>;
  starts: Map<number, string>;
  cmdlines: Map<number, string>;
} {
  const parents = new Map<number, number>();
  const exes = new Map<number, string>();
  const starts = new Map<number, string>();
  const cmdlines = new Map<number, string>();
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  const header = lines.shift();
  if (!header) return { parents, exes, starts, cmdlines };
  const cols = parseCsvLine(header).map((c) => c.trim().toLowerCase());
  const iPid = cols.indexOf('processid');
  const iPpid = cols.indexOf('parentprocessid');
  const iExe = cols.indexOf('executablepath');
  const iStart = cols.indexOf('creationdate');
  const iCmd = cols.indexOf('commandline');
  if (iPid < 0) return { parents, exes, starts, cmdlines };
  for (const line of lines) {
    const row = parseCsvLine(line);
    const pid = Number(row[iPid]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const ppid = iPpid >= 0 ? Number(row[iPpid]) : NaN;
    if (Number.isInteger(ppid) && ppid >= 0) parents.set(pid, ppid);
    const exe = iExe >= 0 ? row[iExe] : '';
    if (exe) exes.set(pid, exe);
    const start = iStart >= 0 ? row[iStart] : '';
    if (start) starts.set(pid, start);
    const cmd = iCmd >= 0 ? row[iCmd] : '';
    if (cmd) cmdlines.set(pid, cmd);
  }
  return { parents, exes, starts, cmdlines };
}

// ── selection ───────────────────────────────────────────────────────────────

function dedupeListeners(list: Listener[]): Listener[] {
  const seen = new Set<string>();
  return list.filter((l) => {
    const k = `${l.pid}:${l.port}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Whether `child` is `folder` or inside it, using the platform's path rules. */
export function isPathUnder(child: string, folder: string, platform: DetectPlatform): boolean {
  if (!child || !folder) return false;
  const p = platform === 'win32' ? path.win32 : path.posix;
  const fold = (s: string) => (platform === 'linux' ? s : s.toLowerCase());
  const c = fold(p.normalize(child));
  const f = fold(p.normalize(folder)).replace(/[\\/]+$/, '');
  if (c === f) return true;
  return c.startsWith(f + p.sep);
}

export interface SessionProcessInfo {
  /** pid to working directory, where the platform exposes it. */
  cwds?: Map<number, string>;
  /** pid to executable path (Windows). */
  exes?: Map<number, string>;
  parents?: Map<number, number>;
  /** pid to a start-time token; with the pid it names one process across pid reuse. */
  starts?: Map<number, string>;
  /** pid to command line; read only when there is an editor to tell apart. */
  cmdlines?: Map<number, string>;
}

/**
 * Processes seen as the session's on an earlier poll, by pid and start token.
 * A pid only counts again while it still has the same start token, so a pid
 * the OS handed to an unrelated process never inherits the session.
 */
export type KnownProcesses = ReadonlyMap<number, string>;

/**
 * Pids that belong to the session: cwd or executable under the folder, a
 * process remembered from an earlier poll that is still the same process,
 * or a descendant of one of `rootPids` (live processes the session runs).
 */
export function sessionPidMatcher(
  folder: string,
  rootPids: ReadonlySet<number>,
  info: SessionProcessInfo,
  platform: DetectPlatform,
  known: KnownProcesses = new Map(),
): (pid: number) => boolean {
  const memo = new Map<number, boolean>();
  const sameProcess = (pid: number) => {
    const was = known.get(pid);
    return was !== undefined && info.starts?.get(pid) === was;
  };
  const direct = (pid: number) => {
    const cwd = info.cwds?.get(pid);
    if (cwd && isPathUnder(cwd, folder, platform)) return true;
    const exe = info.exes?.get(pid);
    if (exe && isPathUnder(exe, folder, platform)) return true;
    return sameProcess(pid);
  };
  return (pid: number) => {
    const cached = memo.get(pid);
    if (cached !== undefined) return cached;
    let result = direct(pid);
    if (!result && (rootPids.size > 0 || known.size > 0)) {
      let cur: number | undefined = pid;
      for (let depth = 0; cur !== undefined && depth < 64; depth += 1) {
        // A root is a live process the caller just sampled; an ancestor that
        // exited is only trusted through its remembered identity.
        if (rootPids.has(cur) || (cur !== pid && sameProcess(cur))) {
          result = true;
          break;
        }
        const next: number | undefined = info.parents?.get(cur);
        if (next === undefined || next === cur || next <= 1) break;
        cur = next;
      }
    }
    memo.set(pid, result);
    return result;
  };
}

/** Ports of `listeners` owned by matching pids, ascending and unique. */
export function selectSessionPorts(
  listeners: Listener[],
  matches: (pid: number) => boolean,
): number[] {
  const ports = new Set<number>();
  for (const l of listeners) if (matches(l.pid)) ports.add(l.port);
  return [...ports].sort((a, b) => a - b);
}

/**
 * Listeners that are never the session's app, even when they sit in its
 * folder. Electron main sends the editor and app parts over the fork IPC
 * channel; the local server adds its own pid.
 */
export interface DetectExclusions {
  /** Running Code mode editors: the code-server wrapper's pid and its listening port. */
  editors: ReadonlyArray<{ pid: number; port: number; folder?: string }>;
  /** Desktop app processes (Electron main). They and their helpers are app infrastructure. */
  appPids: ReadonlyArray<number>;
  /**
   * The bundled local server. It is excluded itself, but its descendants are
   * the session's terminals, agent CLIs and background shells.
   */
  hostPid?: number | null;
  /** Ports the desktop app listens on (the local server's HTTP port). */
  appPorts: ReadonlyArray<number>;
  /** Where the editor is installed (code-server, its bundled node and its extensions). */
  editorDirs: ReadonlyArray<string>;
}

export const NO_EXCLUSIONS: DetectExclusions = {
  editors: [],
  appPids: [],
  hostPid: null,
  appPorts: [],
  editorDirs: [],
};

/**
 * Whether exclusions need command lines: to find an editor's pty host, and
 * for the install-dir check, which must keep working after the last editor
 * closes (an orphaned language server outlives it).
 */
export function needsCommandLines(ex: DetectExclusions): boolean {
  return ex.editors.length > 0 || ex.editorDirs.length > 0;
}

/**
 * VS Code's server forks its terminal process with this argument; every
 * integrated terminal shell is a child of it.
 */
export function isPtyHostCommand(cmd: string | undefined): boolean {
  return !!cmd && /(^|\s)--type=ptyHost(\s|$)/.test(cmd);
}

/**
 * Whether a command line runs a program from under `dir` or passes it a path
 * under `dir` (a script or jar run by an outside interpreter, like
 * `/usr/bin/java -jar <dir>/extensions/x/server.jar`). A path counts only at
 * the start of an argument (after a space, quote or `=`).
 */
export function isCommandUnder(cmd: string, dir: string, platform: DetectPlatform): boolean {
  if (!cmd || !dir) return false;
  const p = platform === 'win32' ? path.win32 : path.posix;
  const fold = (v: string) => (platform === 'linux' ? v : v.toLowerCase());
  const c = fold(cmd.trim());
  const needle = fold(p.normalize(dir)).replace(/[\\/]+$/, '') + p.sep;
  for (let i = c.indexOf(needle); i >= 0; i = c.indexOf(needle, i + 1)) {
    if (i === 0 || /[\s"'=]/.test(c[i - 1])) return true;
  }
  return false;
}

/**
 * Pids whose listeners are the editor's or the desktop app's, never the
 * session's app.
 *
 * The Code mode editor is code-server 4.x started from Electron main with the
 * worktree as cwd. Its tree, from the pid main holds:
 *
 *   wrapper `<install>/lib/node <install> ...`
 *     server `<install>/lib/node <install>/out/node/entry` (owns the port)
 *       extension host `... bootstrap-fork --type=extensionHost`
 *         language servers and other extension processes
 *       file watcher `... --type=fileWatcher`
 *       pty host `... bootstrap-fork --type=ptyHost`
 *         integrated terminal shells, and whatever the user or agent runs there
 *
 * So walking up from a listener: reaching the pty host first means a program
 * run in an editor terminal (a real dev server, kept); reaching the editor's
 * pid first means editor infrastructure (excluded). The same holds for the
 * app: the local server's descendants are the session's processes, Electron
 * main's other descendants are app helpers. A program launched by a debugger
 * from the extension host counts as editor infrastructure.
 *
 * Second line, for trees whose parents are unreadable: a listener whose
 * executable or command line is under the editor's install dir is excluded,
 * unless the walk already proved it runs in a terminal.
 */
export function excludedPidMatcher(
  ex: DetectExclusions,
  info: SessionProcessInfo,
  platform: DetectPlatform,
): (pid: number) => boolean {
  const editorRoots = new Set(ex.editors.map((e) => e.pid).filter((pid) => pid > 1));
  const appRoots = new Set(ex.appPids.filter((pid) => pid > 1));
  const host = ex.hostPid && ex.hostPid > 1 ? ex.hostPid : null;
  const underEditorDir = (pid: number) => {
    const exe = info.exes?.get(pid);
    const cmd = info.cmdlines?.get(pid);
    return ex.editorDirs.some(
      (dir) =>
        (!!exe && isPathUnder(exe, dir, platform)) || (!!cmd && isCommandUnder(cmd, dir, platform)),
    );
  };
  const memo = new Map<number, boolean>();
  const classify = (pid: number): boolean => {
    if (pid === host || appRoots.has(pid) || editorRoots.has(pid)) return true;
    let cur: number | undefined = info.parents?.get(pid);
    for (let depth = 0; cur !== undefined && cur > 1 && depth < 64; depth += 1) {
      if (cur === host) return false;
      if (isPtyHostCommand(info.cmdlines?.get(cur))) return false;
      if (editorRoots.has(cur) || appRoots.has(cur)) return true;
      const next: number | undefined = info.parents?.get(cur);
      if (next === cur) break;
      cur = next;
    }
    return underEditorDir(pid);
  };
  return (pid: number) => {
    let v = memo.get(pid);
    if (v === undefined) {
      v = classify(pid);
      memo.set(pid, v);
    }
    return v;
  };
}

/** Descendants of `roots` (any depth) in a pid to parent map. */
function descendantsOf(roots: ReadonlySet<number>, parents: Map<number, number>): number[] {
  const out: number[] = [];
  for (const pid of parents.keys()) {
    let cur: number | undefined = parents.get(pid);
    for (let depth = 0; cur !== undefined && cur > 1 && depth < 64; depth += 1) {
      if (roots.has(cur)) {
        out.push(pid);
        break;
      }
      const next: number | undefined = parents.get(cur);
      if (next === cur) break;
      cur = next;
    }
  }
  return out;
}

/** Editors opened on the session folder (or inside it). */
function sessionEditors(
  ex: DetectExclusions,
  folder: string,
  platform: DetectPlatform,
): Set<number> {
  return new Set(
    ex.editors
      .filter((e) => !!e.folder && isPathUnder(e.folder, folder, platform))
      .map((e) => e.pid),
  );
}

/**
 * Pty hosts of the editors opened on the session folder. Everything run in
 * those editors' integrated terminals is the session's, like its own
 * terminal: they are extra session roots. Windows exposes no cwd, so without
 * this a dev server run there with a global node.exe would not match at all.
 */
export function editorTerminalRoots(
  ex: DetectExclusions,
  folder: string,
  parents: Map<number, number>,
  cmdlines: Map<number, string>,
  platform: DetectPlatform,
): number[] {
  const editors = sessionEditors(ex, folder, platform);
  if (editors.size === 0) return [];
  return descendantsOf(editors, parents).filter((pid) => isPtyHostCommand(cmdlines.get(pid)));
}

function withRoots(rootPids: ReadonlySet<number>, extra: number[]): ReadonlySet<number> {
  return extra.length ? new Set([...rootPids, ...extra]) : rootPids;
}

/** Ports never reported: every editor's port and the app's own ports. */
export function excludedPorts(ex: DetectExclusions): Set<number> {
  return new Set([...ex.editors.map((e) => e.port), ...ex.appPorts]);
}

export interface SessionDetection {
  ports: number[];
  /**
   * The matched listening processes with their start tokens. Pass back as
   * `known` on the next poll, so a server keeps belonging to the session
   * after the terminal or CLI that launched it exits.
   */
  owned: Map<number, string>;
  /** Each reported port's listening process and its start token, when known. */
  listeners: Array<{ pid: number; port: number; start: string | null }>;
}

function detection(
  listeners: Listener[],
  matches: (pid: number) => boolean,
  starts: Map<number, string>,
  excluded: (pid: number) => boolean,
  ex: DetectExclusions,
): SessionDetection {
  const owned = new Map<number, string>();
  const skipPorts = excludedPorts(ex);
  const mine = listeners.filter(
    (l) => !skipPorts.has(l.port) && matches(l.pid) && !excluded(l.pid),
  );
  for (const l of mine) {
    const start = starts.get(l.pid);
    if (start) owned.set(l.pid, start);
  }
  return {
    ports: selectSessionPorts(mine, () => true),
    owned,
    listeners: mine.map((l) => ({ pid: l.pid, port: l.port, start: starts.get(l.pid) ?? null })),
  };
}

// ── platform readers ────────────────────────────────────────────────────────

export interface PortDetectDeps {
  platform: DetectPlatform;
  /** Run a command and return stdout; reject on failure. */
  exec(cmd: string, args: string[]): Promise<string>;
  readFile(p: string): Promise<string>;
  readdir(p: string): Promise<string[]>;
  readlink(p: string): Promise<string>;
  /** Resolve symlinks in the folder path (e.g. macOS /tmp -> /private/tmp). */
  realpath(p: string): Promise<string>;
}

async function settle<T>(p: Promise<T>, fallback: T): Promise<T> {
  try {
    return await p;
  } catch {
    return fallback;
  }
}

function none(): SessionDetection {
  return { ports: [], owned: new Map(), listeners: [] };
}

/** Read `/proc/<pid>/cmdline` for each pid and its ancestors, once each. */
async function readLinuxCmdlines(
  deps: PortDetectDeps,
  pids: number[],
  parents: Map<number, number>,
): Promise<Map<number, string>> {
  const want = new Set<number>();
  for (const pid of pids) {
    let cur: number | undefined = pid;
    for (let depth = 0; cur !== undefined && cur > 1 && depth < 64; depth += 1) {
      if (want.has(cur)) break;
      want.add(cur);
      cur = parents.get(cur);
    }
  }
  const out = new Map<number, string>();
  await Promise.all(
    [...want].map(async (pid) => {
      const raw = await settle(deps.readFile(`/proc/${pid}/cmdline`), '');
      if (raw) out.set(pid, parseProcCmdline(raw));
    }),
  );
  return out;
}

async function detectLinux(
  deps: PortDetectDeps,
  folder: string,
  rootPids: ReadonlySet<number>,
  known: KnownProcesses,
  ex: DetectExclusions,
): Promise<SessionDetection> {
  const sockets = [
    ...parseProcNetTcp(await settle(deps.readFile('/proc/net/tcp'), '')),
    ...parseProcNetTcp(await settle(deps.readFile('/proc/net/tcp6'), '')),
  ];
  if (sockets.length === 0) return none();
  const portByInode = new Map(sockets.map((s) => [s.inode, s.port]));
  const pids = (await settle(deps.readdir('/proc'), [] as string[]))
    .filter((n) => /^\d+$/.test(n))
    .map(Number);
  const cwds = new Map<number, string>();
  const parents = new Map<number, number>();
  const starts = new Map<number, string>();
  await Promise.all(
    pids.map(async (pid) => {
      const cwd = await settle(deps.readlink(`/proc/${pid}/cwd`), '');
      if (cwd) cwds.set(pid, cwd);
      const stat = await settle(deps.readFile(`/proc/${pid}/stat`), '');
      const ppid = parseProcStatPpid(stat);
      if (ppid !== null) parents.set(pid, ppid);
      const start = parseProcStatStart(stat);
      if (start) starts.set(pid, start);
    }),
  );
  const editorTree = descendantsOf(sessionEditors(ex, folder, 'linux'), parents);
  const treeCmdlines = editorTree.length
    ? await readLinuxCmdlines(deps, editorTree, new Map())
    : new Map<number, string>();
  const roots = withRoots(
    rootPids,
    editorTerminalRoots(ex, folder, parents, treeCmdlines, 'linux'),
  );
  const matches = sessionPidMatcher(folder, roots, { cwds, parents, starts }, 'linux', known);
  const matched = pids.filter(matches);
  const cmdlines = needsCommandLines(ex)
    ? new Map([...treeCmdlines, ...(await readLinuxCmdlines(deps, matched, parents))])
    : new Map<number, string>();
  const excluded = excludedPidMatcher(ex, { parents, cmdlines }, 'linux');
  const listeners: Listener[] = [];
  // Only scan the fds of matching processes; reading every fd on the machine
  // each poll would be wasteful.
  for (const pid of matched.filter((p) => !excluded(p))) {
    const fds = await settle(deps.readdir(`/proc/${pid}/fd`), [] as string[]);
    for (const fd of fds) {
      const inode = socketInodeFromFdLink(await settle(deps.readlink(`/proc/${pid}/fd/${fd}`), ''));
      const port = inode ? portByInode.get(inode) : undefined;
      if (port !== undefined) listeners.push({ pid, port });
    }
  }
  return detection(listeners, () => true, starts, excluded, ex);
}

async function detectDarwin(
  deps: PortDetectDeps,
  folder: string,
  rootPids: ReadonlySet<number>,
  known: KnownProcesses,
  ex: DetectExclusions,
): Promise<SessionDetection> {
  // lsof exits 1 when nothing matches; treat that as no listeners.
  const listeners = parseLsofListeners(
    await settle(deps.exec('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn']), ''),
  );
  if (listeners.length === 0) return none();
  const pids = [...new Set(listeners.map((l) => l.pid))];
  const cwds = parseLsofCwd(
    await settle(deps.exec('lsof', ['-a', '-p', pids.join(','), '-d', 'cwd', '-Fpn']), ''),
  );
  const { parents, starts } = parsePsProcesses(
    await settle(deps.exec('ps', ['-axo', 'pid=,ppid=,lstart=']), ''),
  );
  const cmdlines = needsCommandLines(ex)
    ? parsePsCommands(await settle(deps.exec('ps', ['-axo', 'pid=,command=']), ''))
    : new Map<number, string>();
  return detection(
    listeners,
    sessionPidMatcher(
      folder,
      withRoots(rootPids, editorTerminalRoots(ex, folder, parents, cmdlines, 'darwin')),
      { cwds, parents, starts },
      'darwin',
      known,
    ),
    starts,
    excludedPidMatcher(ex, { parents, cmdlines }, 'darwin'),
    ex,
  );
}

const WIN32_PROCESS_QUERY =
  'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,ExecutablePath,CreationDate,CommandLine | ConvertTo-Csv -NoTypeInformation';

async function detectWin32(
  deps: PortDetectDeps,
  folder: string,
  rootPids: ReadonlySet<number>,
  known: KnownProcesses,
  ex: DetectExclusions,
): Promise<SessionDetection> {
  const listeners = parseNetstatListeners(await settle(deps.exec('netstat', ['-ano']), ''));
  if (listeners.length === 0) return none();
  const { parents, exes, starts, cmdlines } = parseWin32ProcessCsv(
    await settle(
      deps.exec('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        WIN32_PROCESS_QUERY,
      ]),
      '',
    ),
  );
  return detection(
    listeners,
    sessionPidMatcher(
      folder,
      withRoots(rootPids, editorTerminalRoots(ex, folder, parents, cmdlines, 'win32')),
      { exes, parents, starts },
      'win32',
      known,
    ),
    starts,
    excludedPidMatcher(ex, { exes, parents, cmdlines }, 'win32'),
    ex,
  );
}

/**
 * The session's listening ports, plus the identities of the processes that
 * own them. `rootPids` are live processes the session runs right now;
 * `known` is the previous poll's `owned`; `exclusions` are listeners that
 * are never the session's app. Never throws.
 */
export async function detectSession(
  deps: PortDetectDeps,
  folder: string,
  rootPids: ReadonlySet<number> = new Set(),
  known: KnownProcesses = new Map(),
  exclusions: DetectExclusions = NO_EXCLUSIONS,
): Promise<SessionDetection> {
  const real = await settle(deps.realpath(folder), folder);
  switch (deps.platform) {
    case 'linux':
      return detectLinux(deps, real, rootPids, known, exclusions);
    case 'darwin':
      return detectDarwin(deps, real, rootPids, known, exclusions);
    case 'win32':
      return detectWin32(deps, real, rootPids, known, exclusions);
    default:
      return none();
  }
}

/** Ports listening from the session's processes. Never throws. */
export async function detectSessionPorts(
  deps: PortDetectDeps,
  folder: string,
  rootPids: ReadonlySet<number> = new Set(),
  known: KnownProcesses = new Map(),
  exclusions: DetectExclusions = NO_EXCLUSIONS,
): Promise<number[]> {
  return (await detectSession(deps, folder, rootPids, known, exclusions)).ports;
}

export function detectPlatform(
  platform: NodeJS.Platform = process.platform,
): DetectPlatform | null {
  return platform === 'linux' || platform === 'darwin' || platform === 'win32' ? platform : null;
}

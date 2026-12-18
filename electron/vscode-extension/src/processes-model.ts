/**
 * Pure helpers for the Processes view: parse what `lsof`, `ps` and `docker ps`
 * print, decide which session folder a process or container belongs to, and
 * build the rows the view shows. No vscode import, so it runs in plain tests.
 */
import path from 'path';

export type ProcessScope = 'session' | 'sibling';

export interface ListeningEntry {
  /** The short name lsof reports (macOS truncates it). */
  command: string;
  ports: number[];
}

export interface PsEntry {
  ppid: number;
  commandLine: string;
}

export interface DockerContainer {
  id: string;
  name: string;
  image: string;
  status: string;
  ports: number[];
  project: string | null;
  workingDir: string | null;
}

export interface ProcessRow {
  kind: 'process';
  pid: number;
  name: string;
  commandLine: string;
  cwd: string;
  ports: number[];
  scope: ProcessScope;
  /** The session folder's name, for rows of other sessions. */
  folderName: string;
}

export interface ContainerRow {
  kind: 'container';
  container: DockerContainer;
  scope: ProcessScope;
  folderName: string;
}

export type ProcessesRow = ProcessRow | ContainerRow;

export interface ProcessGroup {
  scope: ProcessScope;
  label: string;
  rows: ProcessesRow[];
}

export interface ProcessesSnapshot {
  groups: ProcessGroup[];
  /** Why containers are not listed, or null when docker answered. */
  dockerUnavailable: string | null;
  /** Listing failed outright (lsof missing, for example). */
  error: string | null;
  unsupported: boolean;
}

export const GROUP_LABELS: Record<ProcessScope, string> = {
  session: 'This session',
  sibling: 'Other sessions of this project',
};

/** The port after the last ':' of an lsof name: `*:8000`, `127.0.0.1:4200`, `[::1]:5678`. */
export function portOf(name: string): number | null {
  const at = name.lastIndexOf(':');
  if (at < 0) return null;
  const port = Number(name.slice(at + 1));
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

/** `lsof -nP -iTCP -sTCP:LISTEN -F pcn`: one `p`, `c`, then `f`/`n` lines per process. */
export function parseLsofListen(out: string): Map<number, ListeningEntry> {
  const result = new Map<number, ListeningEntry>();
  let current: ListeningEntry | null = null;
  for (const line of out.split('\n')) {
    const field = line[0];
    const value = line.slice(1).trim();
    if (field === 'p') {
      const pid = Number(value);
      current = Number.isInteger(pid) ? (result.get(pid) ?? { command: '', ports: [] }) : null;
      if (current) result.set(pid, current);
    } else if (!current) {
      continue;
    } else if (field === 'c') {
      current.command = value;
    } else if (field === 'n') {
      const port = portOf(value);
      if (port !== null && !current.ports.includes(port)) current.ports.push(port);
    }
  }
  for (const entry of result.values()) entry.ports.sort((a, b) => a - b);
  return result;
}

/** `lsof -nP -a -d cwd -p <pids> -F pn`: pid to working directory. */
export function parseLsofCwd(out: string): Map<number, string> {
  const result = new Map<number, string>();
  let pid: number | null = null;
  for (const line of out.split('\n')) {
    if (line[0] === 'p') {
      const n = Number(line.slice(1));
      pid = Number.isInteger(n) ? n : null;
    } else if (line[0] === 'n' && pid !== null && !result.has(pid)) {
      result.set(pid, line.slice(1));
    }
  }
  return result;
}

/** `ps -o pid=,ppid=,command= -p <pids>`. */
export function parsePs(out: string): Map<number, PsEntry> {
  const result = new Map<number, PsEntry>();
  for (const line of out.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (match) {
      result.set(Number(match[1]), { ppid: Number(match[2]), commandLine: match[3].trim() });
    }
  }
  return result;
}

/** Host ports from docker's Ports column: `0.0.0.0:6379->6379/tcp, :::6379->6379/tcp`. */
export function parseDockerPorts(ports: string): number[] {
  const found = new Set<number>();
  for (const match of ports.matchAll(/:(\d+)(?:-(\d+))?->/g)) {
    const start = Number(match[1]);
    const end = match[2] ? Number(match[2]) : start;
    // A published range lists every port, but a huge one would flood the row.
    for (let p = start; p <= Math.min(end, start + 20); p++) found.add(p);
  }
  return [...found].sort((a, b) => a - b);
}

function label(labels: string, key: string): string | null {
  const escaped = key.replace(/\./g, '\\.');
  const match = new RegExp(`(?:^|,)${escaped}=([^,]*)`).exec(labels);
  return match ? match[1] : null;
}

/** One line of `docker ps --format '{{json .}}'`; null for anything else. */
export function parseDockerLine(line: string): DockerContainer | null {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  const str = (key: string) => (typeof raw[key] === 'string' ? (raw[key] as string) : '');
  const id = str('ID');
  if (!id) return null;
  const labels = str('Labels');
  return {
    id,
    name: str('Names'),
    image: str('Image'),
    status: str('Status'),
    ports: parseDockerPorts(str('Ports')),
    project: label(labels, 'com.docker.compose.project'),
    workingDir: label(labels, 'com.docker.compose.project.working_dir'),
  };
}

export function parseDockerPs(out: string): DockerContainer[] {
  return out
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map(parseDockerLine)
    .filter((c): c is DockerContainer => c !== null);
}

const trim = (p: string) => (p.length > 1 ? p.replace(/\/+$/, '') : p);
const inside = (child: string, parent: string) =>
  child === parent || child.startsWith(parent === '/' ? '/' : `${parent}/`);

/**
 * `session` when `target` is the worktree or inside it. `sibling` when the
 * worktree is a `session-*` folder and `target` is inside another
 * `session-*` folder of the same parent. Otherwise null.
 */
export function scopeOf(target: string, worktree: string): ProcessScope | null {
  const t = trim(target);
  const w = trim(worktree);
  if (!t || !w) return null;
  if (inside(t, w)) return 'session';
  if (!path.posix.basename(w).startsWith('session-')) return null;
  const parent = path.posix.dirname(w);
  if (!inside(t, parent) || t === parent) return null;
  const first = t.slice(parent.length).replace(/^\/+/, '').split('/')[0];
  return first.startsWith('session-') ? 'sibling' : null;
}

/** The session folder `target` sits in, for showing which other session a row is from. */
function sessionFolderName(target: string, worktree: string, scope: ProcessScope): string {
  if (scope === 'session') return path.posix.basename(trim(worktree));
  const parent = path.posix.dirname(trim(worktree));
  return trim(target).slice(parent.length).replace(/^\/+/, '').split('/')[0];
}

function scopeFor(
  target: string,
  worktrees: string[],
): { scope: ProcessScope; folderName: string } | null {
  let sibling: { scope: ProcessScope; folderName: string } | null = null;
  for (const w of worktrees) {
    const scope = scopeOf(target, w);
    if (scope === 'session') return { scope, folderName: sessionFolderName(target, w, scope) };
    if (scope === 'sibling' && !sibling) {
      sibling = { scope, folderName: sessionFolderName(target, w, scope) };
    }
  }
  return sibling;
}

export interface SnapshotInput {
  listening: Map<number, ListeningEntry>;
  cwds: Map<number, string>;
  ps: Map<number, PsEntry>;
  containers: DockerContainer[];
  /** The worktree path, plus its real path when that differs. */
  worktrees: string[];
  /** The extension host and its parent: never listed, never stopped. */
  excludePids: number[];
  dockerUnavailable?: string | null;
}

const EDITOR_COMMAND = /code-server/;

function firstPort(row: ProcessesRow): number {
  const ports = row.kind === 'process' ? row.ports : row.container.ports;
  return ports.length ? ports[0] : Number.MAX_SAFE_INTEGER;
}

function rowName(row: ProcessesRow): string {
  return row.kind === 'process' ? row.name : row.container.name;
}

/** The program name from a command line, falling back to lsof's short name. */
export function programName(commandLine: string, fallback: string): string {
  const first = commandLine.split(/\s+/)[0];
  return first ? path.posix.basename(first) : fallback;
}

export function buildSnapshot(input: SnapshotInput): ProcessesSnapshot {
  const rows: ProcessesRow[] = [];
  for (const [pid, entry] of input.listening) {
    if (input.excludePids.includes(pid)) continue;
    const cwd = input.cwds.get(pid);
    if (!cwd) continue;
    const where = scopeFor(cwd, input.worktrees);
    if (!where) continue;
    const ps = input.ps.get(pid);
    const commandLine = ps?.commandLine || entry.command;
    if (EDITOR_COMMAND.test(commandLine) || EDITOR_COMMAND.test(entry.command)) continue;
    rows.push({
      kind: 'process',
      pid,
      name: programName(commandLine, entry.command),
      commandLine,
      cwd,
      ports: entry.ports,
      ...where,
    });
  }
  for (const container of input.containers) {
    if (!container.workingDir) continue;
    const where = scopeFor(container.workingDir, input.worktrees);
    if (where) rows.push({ kind: 'container', container, ...where });
  }
  const order: ProcessScope[] = ['session', 'sibling'];
  const groups = order
    .map((scope) => ({
      scope,
      label: GROUP_LABELS[scope],
      rows: rows
        .filter((r) => r.scope === scope)
        .sort((a, b) => firstPort(a) - firstPort(b) || rowName(a).localeCompare(rowName(b))),
    }))
    .filter((g) => g.rows.length > 0);
  return {
    groups,
    dockerUnavailable: input.dockerUnavailable ?? null,
    error: null,
    unsupported: false,
  };
}

export function rowPorts(row: ProcessesRow): number[] {
  return row.kind === 'process' ? row.ports : row.container.ports;
}

export function rowLabel(row: ProcessesRow): string {
  const ports = rowPorts(row)
    .map((p) => `:${p}`)
    .join(' ');
  return ports ? `${ports} ${rowName(row)}` : rowName(row);
}

export function rowDescription(row: ProcessesRow): string {
  const text =
    row.kind === 'process'
      ? row.commandLine
      : [row.container.image, row.container.status].filter(Boolean).join(' · ');
  return row.scope === 'sibling' ? `${row.folderName} · ${text}` : text;
}

export function rowTooltip(row: ProcessesRow): string {
  if (row.kind === 'process') {
    return [`PID ${row.pid}`, `Folder: ${row.cwd}`, row.commandLine].join('\n');
  }
  const c = row.container;
  return [
    `Container ${c.name} (${c.id.slice(0, 12)})`,
    `Image: ${c.image}`,
    c.status && `Status: ${c.status}`,
    c.workingDir && `Compose folder: ${c.workingDir}`,
    c.ports.length ? `Ports: ${c.ports.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/** One line per row, for the confirmation before stopping several. */
export function describeRows(rows: ProcessesRow[]): string {
  return rows
    .map((r) =>
      r.kind === 'process' ? `${rowLabel(r)} (PID ${r.pid})` : `${rowLabel(r)} (container)`,
    )
    .join('\n');
}

export function allRows(snapshot: ProcessesSnapshot | null): ProcessesRow[] {
  return snapshot ? snapshot.groups.flatMap((g) => g.rows) : [];
}

/** The text above the tree; undefined when the rows speak for themselves. */
export function processesViewMessage(snapshot: ProcessesSnapshot | null): string | undefined {
  if (!snapshot) return 'Looking for running processes...';
  if (snapshot.unsupported) return 'Listing processes is not available on Windows yet.';
  const docker = snapshot.dockerUnavailable;
  if (snapshot.error) return docker ? `${snapshot.error} ${docker}` : snapshot.error;
  if (!snapshot.groups.length) {
    return docker
      ? `Nothing from this session is listening on a port. ${docker}`
      : 'Nothing from this session is listening on a port.';
  }
  return docker ?? undefined;
}

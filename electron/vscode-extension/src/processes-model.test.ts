import {
  buildSnapshot,
  parseDockerLine,
  parseDockerPorts,
  parseLsofCwd,
  parseLsofListen,
  parsePs,
  portOf,
  processesViewMessage,
  rowDescription,
  rowLabel,
  scopeOf,
  type DockerContainer,
} from './processes-model.js';
import { findDocker, probeProcesses, stopProcess, type Exec } from './processes-probe.js';

const ROOT = '/Users/ryan/.agent-hub/workspaces/acme';
const HERE = `${ROOT}/session-aaa`;
const OTHER = `${ROOT}/session-bbb`;

// macOS lsof: `f` lines come with each name; the command is truncated.
const LSOF_MAC = [
  'p92125',
  'cPython',
  'f5',
  'n*:8000',
  'f6',
  'n127.0.0.1:5678',
  'p4410',
  'cnode',
  'f22',
  'n127.0.0.1:4200',
  'f23',
  'n[::1]:4200',
  'p501',
  'cnode',
  'f30',
  'n127.0.0.1:13337',
  '',
].join('\n');

const LSOF_LINUX = ['p77', 'cpython3', 'f3', 'n[::]:8000', 'f4', 'n0.0.0.0:8000', ''].join('\n');

const LSOF_CWD = [
  'p92125',
  'fcwd',
  `n${OTHER}/backend`,
  'p4410',
  'fcwd',
  `n${HERE}/frontend`,
  'p501',
  'fcwd',
  `n${HERE}`,
  '',
].join('\n');

const PS = [
  '92125     1 /usr/local/bin/python3 manage.py runserver 0.0.0.0:8000',
  ' 4410  4400 node /usr/local/bin/ng serve',
  '  501   500 /Applications/Agent Hub.app/code-server/lib/node out/node/entry.js',
  '',
].join('\n');

const DOCKER_LINE = JSON.stringify({
  ID: 'f00dfacecafe0123456789',
  Names: 'acme-redis-1',
  Image: 'redis:7',
  Status: 'Up 2 hours',
  Ports: '0.0.0.0:6379->6379/tcp, :::6379->6379/tcp',
  Labels: `com.docker.compose.config-hash=abc,com.docker.compose.project=acme,com.docker.compose.project.working_dir=${HERE},com.docker.compose.service=redis`,
});

describe('parsers', () => {
  it('reads the port after the last colon of wildcard, IPv4 and IPv6 names', () => {
    expect(portOf('*:8000')).toBe(8000);
    expect(portOf('127.0.0.1:4200')).toBe(4200);
    expect(portOf('[::1]:5678')).toBe(5678);
    expect(portOf('[::]:8000')).toBe(8000);
    expect(portOf('nonsense')).toBeNull();
  });

  it('parses macOS lsof listeners per pid', () => {
    const m = parseLsofListen(LSOF_MAC);
    expect(m.get(92125)).toEqual({ command: 'Python', ports: [5678, 8000] });
    expect(m.get(4410)).toEqual({ command: 'node', ports: [4200] });
  });

  it('parses Linux lsof listeners and merges IPv4 and IPv6 on one port', () => {
    expect(parseLsofListen(LSOF_LINUX).get(77)).toEqual({ command: 'python3', ports: [8000] });
  });

  it('parses cwd and ps output', () => {
    expect(parseLsofCwd(LSOF_CWD).get(4410)).toBe(`${HERE}/frontend`);
    expect(parsePs(PS).get(92125)).toEqual({
      ppid: 1,
      commandLine: '/usr/local/bin/python3 manage.py runserver 0.0.0.0:8000',
    });
  });

  it('parses a docker ps JSON line with compose labels', () => {
    expect(parseDockerLine(DOCKER_LINE)).toEqual({
      id: 'f00dfacecafe0123456789',
      name: 'acme-redis-1',
      image: 'redis:7',
      status: 'Up 2 hours',
      ports: [6379],
      project: 'acme',
      workingDir: HERE,
    });
    expect(parseDockerLine('not json')).toBeNull();
    expect(parseDockerPorts('0.0.0.0:8000-8001->8000-8001/tcp, 5432/tcp')).toEqual([8000, 8001]);
  });
});

describe('scopeOf', () => {
  it('is session for the worktree and anything inside it', () => {
    expect(scopeOf(HERE, HERE)).toBe('session');
    expect(scopeOf(`${HERE}/server`, `${HERE}/`)).toBe('session');
  });
  it('is sibling inside another session-* folder of the same parent', () => {
    expect(scopeOf(`${OTHER}/backend`, HERE)).toBe('sibling');
  });
  it('is null for unrelated paths and look-alike prefixes', () => {
    expect(scopeOf('/Users/ryan/projects/acme', HERE)).toBeNull();
    expect(scopeOf(`${ROOT}/other`, HERE)).toBeNull();
    expect(scopeOf(ROOT, HERE)).toBeNull();
    expect(scopeOf(`${ROOT}/sessions-old/app`, HERE)).toBeNull();
    // A look-alike prefix is not this session.
    expect(scopeOf(`${HERE}-copy`, HERE)).not.toBe('session');
  });
  it('has no siblings when the worktree is not a session-* folder', () => {
    expect(scopeOf('/Users/ryan/code/session-x', '/Users/ryan/code/acme')).toBeNull();
    expect(scopeOf('/Users/ryan/code/acme/app', '/Users/ryan/code/acme')).toBe('session');
  });
});

describe('buildSnapshot', () => {
  const containers: DockerContainer[] = [parseDockerLine(DOCKER_LINE)!];
  const input = () => ({
    listening: parseLsofListen(LSOF_MAC),
    cwds: parseLsofCwd(LSOF_CWD),
    ps: parsePs(PS),
    containers,
    worktrees: [HERE],
    excludePids: [],
  });

  it('groups this session and other sessions, sorted by port, without code-server', () => {
    const snap = buildSnapshot(input());
    expect(snap.groups.map((g) => g.label)).toEqual([
      'This session',
      'Other sessions of this project',
    ]);
    expect(snap.groups[0].rows.map(rowLabel)).toEqual([':4200 node', ':6379 acme-redis-1']);
    const sibling = snap.groups[1].rows[0];
    expect(rowLabel(sibling)).toBe(':5678 :8000 python3');
    expect(rowDescription(sibling)).toBe(
      'session-bbb · /usr/local/bin/python3 manage.py runserver 0.0.0.0:8000',
    );
  });

  it('leaves out the extension host pids', () => {
    const snap = buildSnapshot({ ...input(), excludePids: [4410] });
    expect(snap.groups[0].rows.map(rowLabel)).toEqual([':6379 acme-redis-1']);
  });

  it('says when nothing is running', () => {
    const snap = buildSnapshot({ ...input(), listening: new Map(), containers: [] });
    expect(snap.groups).toEqual([]);
    expect(processesViewMessage(snap)).toBe('Nothing from this session is listening on a port.');
  });
});

describe('probeProcesses', () => {
  it('reports Windows as unsupported without running anything', async () => {
    const exec = vi.fn<Exec>();
    const snap = await probeProcesses({ folder: 'C:\\x', exec, platform: 'win32' });
    expect(snap.unsupported).toBe(true);
    expect(exec).not.toHaveBeenCalled();
  });

  it('treats lsof exit 1 as empty and reports docker that is not running', async () => {
    const exec = vi.fn<Exec>(async (file) =>
      file === 'lsof'
        ? { code: 1, stdout: '', stderr: '' }
        : { code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' },
    );
    const snap = await probeProcesses({
      folder: HERE,
      exec,
      platform: 'darwin',
      docker: '/usr/local/bin/docker',
      realpath: (p) => p,
    });
    expect(snap.groups).toEqual([]);
    expect(snap.dockerUnavailable).toBe('Docker is not running, so containers are not listed.');
  });

  it('feeds lsof, ps and docker output through to the snapshot', async () => {
    const exec = vi.fn<Exec>(async (file, args) => {
      if (file === 'lsof') {
        return { code: 0, stdout: args.includes('cwd') ? LSOF_CWD : LSOF_MAC, stderr: '' };
      }
      if (file === 'ps') return { code: 0, stdout: PS, stderr: '' };
      return { code: 0, stdout: `${DOCKER_LINE}\n`, stderr: '' };
    });
    const snap = await probeProcesses({
      folder: HERE,
      exec,
      platform: 'linux',
      docker: 'docker',
      realpath: (p) => p,
      excludePids: [],
    });
    expect(snap.groups[0].rows.map(rowLabel)).toEqual([':4200 node', ':6379 acme-redis-1']);
    expect(exec).toHaveBeenCalledWith('ps', ['-o', 'pid=,ppid=,command=', '-p', '92125,4410,501']);
  });

  it('skips containers when docker is missing', async () => {
    const exec = vi.fn<Exec>(async () => ({ code: 1, stdout: '', stderr: '' }));
    const snap = await probeProcesses({ folder: HERE, exec, platform: 'darwin', docker: null });
    expect(snap.dockerUnavailable).toMatch(/not installed/);
    expect(exec).toHaveBeenCalledTimes(1);
  });
});

describe('probeProcesses without lsof', () => {
  const noLsof = (dockerOut: { code: number; stdout: string }) =>
    vi.fn<Exec>(async (file) =>
      file === 'lsof'
        ? { code: null, stdout: '', stderr: '', missing: true }
        : { ...dockerOut, stderr: '' },
    );

  it('still lists and scopes compose containers', async () => {
    const snap = await probeProcesses({
      folder: HERE,
      exec: noLsof({ code: 0, stdout: `${DOCKER_LINE}\n` }),
      platform: 'darwin',
      docker: '/usr/local/bin/docker',
      realpath: (p) => p,
      excludePids: [],
    });
    expect(snap.groups[0].rows.map(rowLabel)).toEqual([':6379 acme-redis-1']);
    expect(snap.error).toBe('lsof is not installed, so ports cannot be listed.');
    expect(snap.dockerUnavailable).toBeNull();
    expect(processesViewMessage(snap)).toBe('lsof is not installed, so ports cannot be listed.');
  });

  it('keeps both messages when docker is missing too', async () => {
    const snap = await probeProcesses({
      folder: HERE,
      exec: noLsof({ code: 1, stdout: '' }),
      platform: 'darwin',
      docker: null,
      realpath: (p) => p,
    });
    expect(snap.groups).toEqual([]);
    expect(processesViewMessage(snap)).toBe(
      'lsof is not installed, so ports cannot be listed. Docker is not installed, so containers are not listed.',
    );
  });
});

describe('findDocker', () => {
  it('prefers PATH, then the Docker Desktop and Homebrew locations', () => {
    expect(findDocker('/a:/b', (f) => f === '/b/docker')).toBe('/b/docker');
    expect(findDocker('/a', (f) => f === '/opt/homebrew/bin/docker')).toBe(
      '/opt/homebrew/bin/docker',
    );
    expect(findDocker('', () => false)).toBeNull();
  });
});

describe('stopProcess', () => {
  const err = (code: string) => Object.assign(new Error(code), { code });
  const sleep = async () => {};

  it('returns stopped once SIGTERM ends the process', async () => {
    let alive = true;
    const kill = vi.fn((_pid: number, signal: NodeJS.Signals | 0) => {
      if (signal === 'SIGTERM') alive = false;
      else if (signal === 0 && !alive) throw err('ESRCH');
    });
    expect(await stopProcess(42, { kill, sleep })).toBe('stopped');
    expect(kill).not.toHaveBeenCalledWith(42, 'SIGKILL');
  });

  it('sends SIGKILL after the grace period', async () => {
    const kill = vi.fn();
    expect(await stopProcess(42, { kill, sleep, graceMs: 300 })).toBe('killed');
    expect(kill).toHaveBeenLastCalledWith(42, 'SIGKILL');
  });

  it('returns gone for a process that already exited', async () => {
    const kill = vi.fn(() => {
      throw err('ESRCH');
    });
    expect(await stopProcess(42, { kill, sleep })).toBe('gone');
  });
});

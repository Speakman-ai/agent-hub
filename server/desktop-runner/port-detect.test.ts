import { describe, expect, it } from 'vitest';
import {
  detectSession,
  detectSessionPorts,
  parseProcStatStart,
  parsePsProcesses,
  isLocalProcAddress,
  isPathUnder,
  parseLsofCwd,
  parseLsofListeners,
  parseNetstatListeners,
  parseProcNetTcp,
  parseProcStatPpid,
  parsePsParents,
  parseWin32ProcessCsv,
  sessionPidMatcher,
  socketInodeFromFdLink,
  type PortDetectDeps,
} from './port-detect.js';

const PROC_NET_TCP = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 41001 1 0000000000000000 100 0 0 10 0
   1: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 41002 1 0000000000000000 100 0 0 10 0
   2: 0F02000A:1F91 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 41003 1 0000000000000000 100 0 0 10 0
   3: 0100007F:0BB8 0100007F:D2F0 01 00000000:00000000 00:00000000 00000000  1000        0 41004 1 0000000000000000 20 4 30 10 -1
`;

const PROC_NET_TCP6 = `  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000001000000:1771 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 52001 1 0000000000000000 100 0 0 10 0
   1: 0000000000000000FFFF00000100007F:1772 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 52002 1 0000000000000000 100 0 0 10 0
`;

describe('linux /proc parsing', () => {
  it('reads listening loopback and wildcard sockets, skipping LAN binds and connections', () => {
    expect(parseProcNetTcp(PROC_NET_TCP)).toEqual([
      { port: 3000, inode: '41001' },
      { port: 8080, inode: '41002' },
    ]);
    expect(parseProcNetTcp(PROC_NET_TCP6)).toEqual([
      { port: 6001, inode: '52001' },
      { port: 6002, inode: '52002' },
    ]);
  });

  it('classifies proc addresses', () => {
    expect(isLocalProcAddress('0100007F')).toBe(true);
    expect(isLocalProcAddress('0F02000A')).toBe(false);
    expect(isLocalProcAddress('00000000000000000000000000000000')).toBe(true);
    expect(isLocalProcAddress('20010DB8000000000000000000000001')).toBe(false);
  });

  it('reads socket inodes and parent pids', () => {
    expect(socketInodeFromFdLink('socket:[41001]')).toBe('41001');
    expect(socketInodeFromFdLink('/dev/null')).toBeNull();
    expect(parseProcStatPpid('4242 (node (vite) x) S 4100 4242 4100 0 -1')).toBe(4100);
    expect(parseProcStatPpid('garbage')).toBeNull();
  });
});

describe('macOS lsof parsing', () => {
  it('reads listeners from -Fpn output', () => {
    const out = [
      'p501',
      'f23',
      'n127.0.0.1:5173',
      'f24',
      'n[::1]:5173',
      'p777',
      'f9',
      'n*:3000',
      'p888',
      'f4',
      'n10.0.0.5:9000',
      '',
    ].join('\n');
    expect(parseLsofListeners(out)).toEqual([
      { pid: 501, port: 5173 },
      { pid: 777, port: 3000 },
    ]);
  });

  it('reads cwds and parents', () => {
    expect(parseLsofCwd('p501\nfcwd\nn/Users/me/app\np777\nfcwd\nn/Users/me/other dir\n')).toEqual(
      new Map([
        [501, '/Users/me/app'],
        [777, '/Users/me/other dir'],
      ]),
    );
    expect(parsePsParents('  501   400\n  400     1\nbad line\n')).toEqual(
      new Map([
        [501, 400],
        [400, 1],
      ]),
    );
  });
});

describe('windows netstat parsing', () => {
  const NETSTAT = `
Active Connections

  Proto  Local Address          Foreign Address        State           PID
  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1000
  TCP    127.0.0.1:3000         0.0.0.0:0              LISTENING       4321
  TCP    127.0.0.1:3000         127.0.0.1:51000        ESTABLISHED     4321
  TCP    192.168.1.4:139        0.0.0.0:0              LISTENING       4
  TCP    [::]:5173              [::]:0                 ABH\u00d6REN         5555
  UDP    0.0.0.0:5353           *:*                                    2222
`;
  it('reads listeners regardless of the localized state column', () => {
    expect(parseNetstatListeners(NETSTAT)).toEqual([
      { pid: 1000, port: 135 },
      { pid: 4321, port: 3000 },
      { pid: 5555, port: 5173 },
    ]);
  });

  it('reads Win32_Process CSV', () => {
    const csv = [
      '"ProcessId","ParentProcessId","ExecutablePath"',
      '"4321","4000","C:\\Users\\me\\app\\node_modules\\.bin\\node.exe"',
      '"4000","1","C:\\Program Files\\nodejs\\node.exe"',
      '"5555","4000",""',
    ].join('\r\n');
    const { parents, exes } = parseWin32ProcessCsv(csv);
    expect(parents.get(4321)).toBe(4000);
    expect(parents.get(5555)).toBe(4000);
    expect(exes.get(4321)).toBe('C:\\Users\\me\\app\\node_modules\\.bin\\node.exe');
    expect(exes.has(5555)).toBe(false);
  });
});

describe('selection', () => {
  it('compares paths with platform rules', () => {
    expect(isPathUnder('/home/me/app/web', '/home/me/app', 'linux')).toBe(true);
    expect(isPathUnder('/home/me/app2', '/home/me/app', 'linux')).toBe(false);
    expect(isPathUnder('/Home/Me/App', '/home/me/app/', 'linux')).toBe(false);
    expect(isPathUnder('/Users/Me/App/web', '/Users/me/app', 'darwin')).toBe(true);
    expect(isPathUnder('c:\\users\\me\\app\\x.exe', 'C:\\Users\\me\\app', 'win32')).toBe(true);
  });

  it('matches by cwd, executable, or descent from a runner-started process', () => {
    const match = sessionPidMatcher(
      '/w/app',
      new Set([10]),
      {
        cwds: new Map([
          [1, '/w/app'],
          [2, '/elsewhere'],
          [12, '/elsewhere'],
        ]),
        parents: new Map([
          [12, 11],
          [11, 10],
          [2, 1],
        ]),
      },
      'linux',
    );
    expect(match(1)).toBe(true);
    expect(match(12)).toBe(true);
    expect(match(2)).toBe(false);
  });
});

function fakeDeps(
  over: Partial<PortDetectDeps> & Pick<PortDetectDeps, 'platform'>,
): PortDetectDeps {
  const fail = () => Promise.reject(new Error('ENOENT'));
  return {
    exec: fail,
    readFile: fail,
    readdir: fail,
    readlink: fail,
    realpath: (p) => Promise.resolve(p),
    ...over,
  };
}

describe('detectSessionPorts', () => {
  it('linux: maps socket inodes of processes in the folder to ports', async () => {
    const files: Record<string, string> = {
      '/proc/net/tcp': PROC_NET_TCP,
      '/proc/net/tcp6': PROC_NET_TCP6,
    };
    const links: Record<string, string> = {
      '/proc/100/cwd': '/w/app/web',
      '/proc/200/cwd': '/other',
      '/proc/100/fd/3': 'socket:[41001]',
      '/proc/100/fd/4': 'pipe:[1]',
      '/proc/200/fd/3': 'socket:[41002]',
    };
    const dirs: Record<string, string[]> = {
      '/proc': ['100', '200', 'self', 'net'],
      '/proc/100/fd': ['3', '4'],
      '/proc/200/fd': ['3'],
    };
    const deps = fakeDeps({
      platform: 'linux',
      readFile: async (p) => {
        if (p in files) return files[p];
        throw new Error('ENOENT');
      },
      readlink: async (p) => {
        if (p in links) return links[p];
        throw new Error('EACCES');
      },
      readdir: async (p) => {
        if (p in dirs) return dirs[p];
        throw new Error('EACCES');
      },
    });
    expect(await detectSessionPorts(deps, '/w/app')).toEqual([3000]);
  });

  it('darwin: uses lsof for listeners and cwds', async () => {
    const calls: string[][] = [];
    const deps = fakeDeps({
      platform: 'darwin',
      realpath: async () => '/private/tmp/app',
      exec: async (cmd, args) => {
        calls.push([cmd, ...args]);
        if (args.includes('-sTCP:LISTEN')) return 'p501\nf3\nn*:5173\np502\nf3\nn127.0.0.1:9999\n';
        if (args.includes('cwd')) return 'p501\nfcwd\nn/private/tmp/app\np502\nfcwd\nn/\n';
        throw new Error('unexpected');
      },
    });
    expect(await detectSessionPorts(deps, '/tmp/app')).toEqual([5173]);
    expect(calls[1]).toEqual(['lsof', '-a', '-p', '501,502', '-d', 'cwd', '-Fpn']);
  });

  it('win32: matches descendants of the dev server and executables in the folder', async () => {
    const deps = fakeDeps({
      platform: 'win32',
      exec: async (cmd) => {
        if (cmd === 'netstat')
          return '  TCP    127.0.0.1:3000   0.0.0.0:0   LISTENING   4321\n  TCP    0.0.0.0:135   0.0.0.0:0   LISTENING   1000\n  TCP    127.0.0.1:7000   0.0.0.0:0   LISTENING   6000\n';
        return '"ProcessId","ParentProcessId","ExecutablePath"\n"4321","4000","C:\\nodejs\\node.exe"\n"1000","4","C:\\Windows\\svchost.exe"\n"6000","1","C:\\w\\app\\server.exe"\n';
      },
    });
    expect(await detectSessionPorts(deps, 'C:\\w\\app', new Set([4000]))).toEqual([3000, 7000]);
  });

  it('returns nothing when the platform tools fail', async () => {
    expect(await detectSessionPorts(fakeDeps({ platform: 'darwin' }), '/x')).toEqual([]);
    expect(await detectSessionPorts(fakeDeps({ platform: 'linux' }), '/x')).toEqual([]);
  });

  it('win32: finds a server started from the session terminal with a global node.exe', async () => {
    const deps = fakeDeps({
      platform: 'win32',
      exec: async (cmd) => {
        if (cmd === 'netstat') return '  TCP    127.0.0.1:5173   0.0.0.0:0   LISTENING   7100\n';
        return [
          '"ProcessId","ParentProcessId","ExecutablePath"',
          '"7000","500","C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"',
          '"7050","7000","C:\\Windows\\System32\\cmd.exe"',
          '"7100","7050","C:\\Program Files\\nodejs\\node.exe"',
        ].join('\r\n');
      },
    });
    // Without the terminal's shell as a root nothing ties node.exe to the folder.
    expect(await detectSessionPorts(deps, 'C:\\w\\app')).toEqual([]);
    expect(await detectSessionPorts(deps, 'C:\\w\\app', new Set([7000]))).toEqual([5173]);
  });

  it('win32: finds a server the agent started after its CLI turn ended', async () => {
    // claude.exe (9000) ran `npm run dev` and has exited; Windows keeps 9000 as the parent id.
    const deps = fakeDeps({
      platform: 'win32',
      exec: async (cmd) => {
        if (cmd === 'netstat') return '  TCP    127.0.0.1:3000   0.0.0.0:0   LISTENING   9200\n';
        return [
          '"ProcessId","ParentProcessId","ExecutablePath"',
          '"9100","9000","C:\\Windows\\System32\\cmd.exe"',
          '"9200","9100","C:\\Program Files\\nodejs\\node.exe"',
        ].join('\r\n');
      },
    });
    expect(await detectSessionPorts(deps, 'C:\\w\\app', new Set([9000]))).toEqual([3000]);
  });

  it('win32: a remembered server counts only while it is the same process (pid reuse)', async () => {
    const csv = (start: string) =>
      [
        '"ProcessId","ParentProcessId","ExecutablePath","CreationDate"',
        `"9200","9100","C:\\Program Files\\nodejs\\node.exe","${start}"`,
      ].join('\r\n');
    let start = '20261202180000';
    const deps = fakeDeps({
      platform: 'win32',
      exec: async (cmd) =>
        cmd === 'netstat' ? '  TCP    127.0.0.1:3000   0.0.0.0:0   LISTENING   9200\n' : csv(start),
    });
    // Seen while its launcher (9100) was a live root: owned with its identity.
    const first = await detectSession(deps, 'C:\\w\\app', new Set([9100]));
    expect(first).toEqual({
      ports: [3000],
      owned: new Map([[9200, '20261202180000']]),
      listeners: [{ pid: 9200, port: 3000, start: '20261202180000' }],
    });
    // Launcher gone: the same process is still the session's.
    expect(await detectSessionPorts(deps, 'C:\\w\\app', new Set(), first.owned)).toEqual([3000]);
    // The OS reused pid 9200 for an unrelated process: not the session's.
    start = '20261202190000';
    expect(await detectSessionPorts(deps, 'C:\\w\\app', new Set(), first.owned)).toEqual([]);
    // And a dead launcher pid alone never adopts anything.
    expect(await detectSessionPorts(deps, 'C:\\w\\app', new Set())).toEqual([]);
  });

  it('linux: reads start times as process identity', () => {
    const stat =
      '4242 (node) S 4100 4242 4100 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 7 0 987654 1000 200';
    expect(parseProcStatStart(stat)).toBe('987654');
    expect(parsePsProcesses('  501   400 Mon Dec  2 18:00:00 2026\n')).toEqual({
      parents: new Map([[501, 400]]),
      starts: new Map([[501, 'Mon Dec 2 18:00:00 2026']]),
    });
  });
});

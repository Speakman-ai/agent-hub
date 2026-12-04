import { describe, expect, it } from 'vitest';
import {
  detectSession,
  detectSessionPorts,
  excludedPidMatcher,
  isCommandUnder,
  isPtyHostCommand,
  parseProcCmdline,
  parsePsCommands,
  parseWin32ProcessCsv,
  type DetectExclusions,
  type DetectPlatform,
  type PortDetectDeps,
} from './port-detect.js';
import {
  DESKTOP_RUNNER_IPC_PREVIEW_EXCLUSIONS,
  parsePreviewExclusionsMessage,
} from '../../shared/utils/desktopRunnerProtocol.js';

/**
 * One machine with a Code mode window open on the session folder, modelled
 * after code-server 4.146.0's real tree, rendered as each platform's tool
 * output.
 */
interface Proc {
  pid: number;
  ppid: number;
  cwd: string;
  exe: string;
  cmd: string;
  ports: number[];
}

interface Layout {
  folder: string;
  editorDir: string;
  sep: string;
}

const LAYOUTS: Record<DetectPlatform, Layout> = {
  linux: { folder: '/w/app', editorDir: '/home/me/.config/Agent Hub/code-server', sep: '/' },
  darwin: {
    folder: '/Users/me/app',
    editorDir: '/Users/me/Library/Application Support/Agent Hub/code-server',
    sep: '/',
  },
  win32: {
    folder: 'C:\\w\\app',
    editorDir: 'C:\\Users\\me\\AppData\\Roaming\\Agent Hub\\code-server',
    sep: '\\',
  },
};

const EDITOR_PORT = 60166;

function machine(platform: DetectPlatform): Proc[] {
  const { folder, editorDir, sep } = LAYOUTS[platform];
  const j = (...parts: string[]) => parts.join(sep);
  const version = j(editorDir, '4.146.0');
  const node = j(version, 'lib', platform === 'win32' ? 'node.exe' : 'node');
  const q = (p: string) => (platform === 'win32' ? `"${p}"` : p);
  const bootstrap = `${q(node)} ${q(j(version, 'lib', 'vscode', 'out', 'bootstrap-fork'))}`;
  const appExe = platform === 'win32' ? 'C:\\Program Files\\Agent Hub\\Agent Hub.exe' : '/opt/ah';
  const userNode = platform === 'win32' ? 'C:\\Program Files\\nodejs\\node.exe' : '/usr/bin/node';
  const shell = platform === 'win32' ? 'C:\\Windows\\System32\\cmd.exe' : '/bin/bash';
  const java = platform === 'win32' ? 'C:\\Program Files\\Java\\bin\\java.exe' : '/usr/bin/java';
  return [
    // Electron main, started from the folder (a dev build of the app in its own repo).
    { pid: 100, ppid: 1, cwd: folder, exe: appExe, cmd: q(appExe), ports: [4100] },
    // An Electron helper with a debugging port.
    {
      pid: 101,
      ppid: 100,
      cwd: folder,
      exe: appExe,
      cmd: `${q(appExe)} --type=gpu`,
      ports: [9222],
    },
    // The bundled local server.
    { pid: 110, ppid: 100, cwd: folder, exe: appExe, cmd: `${q(appExe)} index.ts`, ports: [3051] },
    // The session terminal and the dev server the user started there.
    { pid: 120, ppid: 110, cwd: folder, exe: shell, cmd: shell, ports: [] },
    { pid: 121, ppid: 120, cwd: folder, exe: userNode, cmd: 'node vite', ports: [5173] },
    // Code mode editor: wrapper, server, extension host, a language server, pty host.
    {
      pid: 200,
      ppid: 100,
      cwd: folder,
      exe: node,
      cmd: `${q(node)} ${q(version)} --bind-addr 127.0.0.1:${EDITOR_PORT}`,
      ports: [],
    },
    {
      pid: 201,
      ppid: 200,
      cwd: folder,
      exe: node,
      cmd: `${q(node)} ${q(j(version, 'out', 'node', 'entry'))}`,
      ports: [EDITOR_PORT],
    },
    {
      pid: 202,
      ppid: 201,
      cwd: folder,
      exe: node,
      cmd: `${bootstrap} --type=extensionHost --transformURIs`,
      ports: [],
    },
    {
      pid: 203,
      ppid: 202,
      cwd: folder,
      exe: '/usr/bin/java',
      cmd: '/usr/bin/java -jar lsp.jar --port 5005',
      ports: [5005],
    },
    { pid: 204, ppid: 201, cwd: folder, exe: node, cmd: `${bootstrap} --type=ptyHost`, ports: [] },
    // A dev server run from the editor's integrated terminal: the session's app.
    { pid: 205, ppid: 204, cwd: folder, exe: shell, cmd: shell, ports: [] },
    { pid: 206, ppid: 205, cwd: folder, exe: userNode, cmd: 'node server.js', ports: [3000] },
    // A language server orphaned by an editor crash: only its path gives it away.
    {
      pid: 300,
      ppid: 1,
      cwd: folder,
      exe: node,
      cmd: `${q(node)} ${q(j(editorDir, 'extensions', 'x', 'server.js'))}`,
      ports: [7777],
    },
    // Orphans run by interpreters outside the editor: only their script path gives them away.
    {
      pid: 301,
      ppid: 1,
      cwd: folder,
      exe: userNode,
      cmd: `${q(userNode)} ${q(j(editorDir, 'extensions', 'y', 'server.js'))} --stdio`,
      ports: [7778],
    },
    {
      pid: 302,
      ppid: 1,
      cwd: folder,
      exe: java,
      cmd: `${q(java)} -Xmx1G -jar ${q(j(editorDir, 'extensions', 'z', 'server.jar'))}`,
      ports: [7779],
    },
  ];
}

function exclusions(platform: DetectPlatform, editorFolder?: string): DetectExclusions {
  return {
    editors: [{ pid: 200, port: EDITOR_PORT, folder: editorFolder ?? LAYOUTS[platform].folder }],
    appPids: [100],
    hostPid: 110,
    appPorts: [3051],
    editorDirs: [LAYOUTS[platform].editorDir],
  };
}

const start = (pid: number) => String(1000 + pid);

function linuxDeps(procs: Proc[]): PortDetectDeps {
  const files: Record<string, string> = {};
  const links: Record<string, string> = {};
  const dirs: Record<string, string[]> = { '/proc': [...procs.map((p) => String(p.pid)), 'self'] };
  const header =
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
  const rows: string[] = [header];
  let inode = 50000;
  for (const p of procs) {
    files[`/proc/${p.pid}/stat`] =
      `${p.pid} (x) S ${p.ppid} ${p.pid} ${p.ppid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${start(p.pid)} 1 1`;
    files[`/proc/${p.pid}/cmdline`] = p.cmd.split(' ').join('\0') + '\0';
    links[`/proc/${p.pid}/cwd`] = p.cwd;
    dirs[`/proc/${p.pid}/fd`] = p.ports.map((_, i) => String(10 + i));
    p.ports.forEach((port, i) => {
      inode += 1;
      const hex = port.toString(16).toUpperCase().padStart(4, '0');
      rows.push(
        `   ${rows.length}: 0100007F:${hex} 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0 100 0 0 10 0`,
      );
      links[`/proc/${p.pid}/fd/${10 + i}`] = `socket:[${inode}]`;
    });
  }
  files['/proc/net/tcp'] = rows.join('\n') + '\n';
  return {
    platform: 'linux',
    exec: () => Promise.reject(new Error('no exec on linux')),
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
    realpath: async (p) => p,
  };
}

function darwinDeps(procs: Proc[], calls: string[][] = []): PortDetectDeps {
  return {
    platform: 'darwin',
    exec: async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === 'lsof' && args.includes('-sTCP:LISTEN')) {
        return procs
          .filter((p) => p.ports.length)
          .map((p) => [`p${p.pid}`, ...p.ports.map((port) => `f3\nn127.0.0.1:${port}`)].join('\n'))
          .join('\n');
      }
      if (cmd === 'lsof') return procs.map((p) => `p${p.pid}\nfcwd\nn${p.cwd}`).join('\n');
      if (cmd === 'ps' && args[1] === 'pid=,ppid=,lstart=') {
        return procs
          .map(
            (p) =>
              `${p.pid} ${p.ppid} Mon Dec  2 18:00:${String(p.pid % 60).padStart(2, '0')} 2026`,
          )
          .join('\n');
      }
      if (cmd === 'ps' && args[1] === 'pid=,command=') {
        return procs.map((p) => `  ${p.pid} ${p.cmd}`).join('\n');
      }
      throw new Error(`unexpected ${cmd}`);
    },
    readFile: () => Promise.reject(new Error('n/a')),
    readdir: () => Promise.reject(new Error('n/a')),
    readlink: () => Promise.reject(new Error('n/a')),
    realpath: async (p) => p,
  };
}

function win32Deps(procs: Proc[]): PortDetectDeps {
  const csvCell = (v: string) => `"${v.replace(/"/g, '""')}"`;
  return {
    platform: 'win32',
    exec: async (cmd) => {
      if (cmd === 'netstat') {
        return procs
          .flatMap((p) =>
            p.ports.map((port) => `  TCP    127.0.0.1:${port}   0.0.0.0:0   LISTENING   ${p.pid}`),
          )
          .join('\r\n');
      }
      return [
        '"ProcessId","ParentProcessId","ExecutablePath","CreationDate","CommandLine"',
        ...procs.map((p) =>
          [p.pid, p.ppid, p.exe, `2026120218${start(p.pid)}`, p.cmd]
            .map((v) => csvCell(String(v)))
            .join(','),
        ),
      ].join('\r\n');
    },
    readFile: () => Promise.reject(new Error('n/a')),
    readdir: () => Promise.reject(new Error('n/a')),
    readlink: () => Promise.reject(new Error('n/a')),
    realpath: async (p) => p,
  };
}

const ALL_PORTS = [3000, 3051, 4100, 5005, 5173, 7777, 7778, 7779, 9222, EDITOR_PORT];

describe('Code mode editor and app exclusion', () => {
  it('linux: reports only the terminal dev servers, not editor or app ports', async () => {
    const procs = machine('linux');
    const deps = linuxDeps(procs);
    // Without exclusions the editor and the app look like the session's app (the bug).
    expect(await detectSessionPorts(deps, '/w/app')).toEqual(ALL_PORTS);
    const found = await detectSession(deps, '/w/app', new Set(), new Map(), exclusions('linux'));
    expect(found.ports).toEqual([3000, 5173]);
    expect([...found.owned.keys()].sort()).toEqual([121, 206]);
    expect(found.listeners).toEqual([
      { pid: 121, port: 5173, start: start(121) },
      { pid: 206, port: 3000, start: start(206) },
    ]);
  });

  it('darwin: same tree from lsof and ps, command lines read only when exclusions need them', async () => {
    const procs = machine('darwin');
    const calls: string[][] = [];
    const deps = darwinDeps(procs, calls);
    const folder = LAYOUTS.darwin.folder;
    expect(await detectSessionPorts(deps, folder)).toEqual(ALL_PORTS);
    expect(calls.some((c) => c[2] === 'pid=,command=')).toBe(false);
    expect(
      await detectSessionPorts(deps, folder, new Set(), new Map(), exclusions('darwin')),
    ).toEqual([3000, 5173]);
    expect(calls.some((c) => c[2] === 'pid=,command=')).toBe(true);
  });

  it('win32: same tree from netstat and Win32_Process, with the runner roots only', async () => {
    const deps = win32Deps(machine('win32'));
    const folder = LAYOUTS.win32.folder;
    // Roots are what the runner really holds: the local server's session terminal.
    const roots = new Set([120]);
    expect(await detectSessionPorts(deps, folder, roots, new Map(), exclusions('win32'))).toEqual([
      3000, 5173,
    ]);
  });

  it('win32: a global node.exe run in the editor terminal is found with only real runner roots', async () => {
    const deps = win32Deps(machine('win32'));
    const folder = LAYOUTS.win32.folder;
    // The runner's live root is the session terminal (120); nothing remembered.
    const roots = new Set([120]);
    // Windows has no cwd, so without the editor's folder its terminal is unknown.
    expect(await detectSessionPorts(deps, folder, roots)).toEqual([5173]);
    expect(await detectSessionPorts(deps, folder, roots, new Map(), exclusions('win32'))).toEqual([
      3000, 5173,
    ]);
    // No runner roots at all: the editor terminal still counts.
    expect(
      await detectSessionPorts(deps, folder, new Set(), new Map(), exclusions('win32')),
    ).toEqual([3000]);
  });

  it('an editor open on another folder does not lend its terminals to this session', async () => {
    const deps = win32Deps(machine('win32'));
    expect(
      await detectSessionPorts(
        deps,
        LAYOUTS.win32.folder,
        new Set(),
        new Map(),
        exclusions('win32', 'C:\\w\\other'),
      ),
    ).toEqual([]);
  });

  it('linux and darwin: an editor terminal program outside the folder still counts', async () => {
    for (const platform of ['linux', 'darwin'] as const) {
      const procs = machine(platform).map((p) => (p.pid === 206 ? { ...p, cwd: '/tmp' } : p));
      const deps = platform === 'linux' ? linuxDeps(procs) : darwinDeps(procs);
      expect(
        await detectSessionPorts(
          deps,
          LAYOUTS[platform].folder,
          new Set(),
          new Map(),
          exclusions(platform),
        ),
      ).toEqual([3000, 5173]);
    }
  });

  it('linux and darwin: an orphaned editor-dir listener stays excluded after the last editor closes', async () => {
    for (const platform of ['linux', 'darwin'] as const) {
      const procs = machine(platform).filter((p) => p.pid < 200 || p.pid >= 300);
      const deps = platform === 'linux' ? linuxDeps(procs) : darwinDeps(procs);
      const noEditors = { ...exclusions(platform), editors: [] };
      expect(
        await detectSessionPorts(deps, LAYOUTS[platform].folder, new Set(), new Map(), noEditors),
      ).toEqual([5173]);
    }
  });

  it('win32: an orphaned editor-dir listener stays excluded with no editors', async () => {
    const procs = machine('win32').filter((p) => p.pid < 200 || p.pid >= 300);
    const noEditors = { ...exclusions('win32'), editors: [] };
    // 300 is remembered from an earlier poll (Windows has no cwd to match it by).
    const known = new Map([300, 301, 302].map((pid) => [pid, `2026120218${start(pid)}`]));
    expect(
      await detectSessionPorts(
        win32Deps(procs),
        LAYOUTS.win32.folder,
        new Set([120]),
        known,
        noEditors,
      ),
    ).toEqual([5173]);
  });

  it('leaves the no-app state when the editor is the only listener in the folder', async () => {
    const procs = machine('linux').filter((p) => p.pid >= 200 && p.pid !== 206 && p.pid < 300);
    const found = await detectSession(
      linuxDeps(procs),
      '/w/app',
      new Set(),
      new Map(),
      exclusions('linux'),
    );
    expect(found).toEqual({ ports: [], owned: new Map(), listeners: [] });
  });

  it('excludes an editor port by number even when its process tree is unreadable', async () => {
    // Parents and command lines unavailable; both listeners were remembered
    // from an earlier poll. Only the port identifies the editor.
    const deps = win32Deps([
      { pid: 201, ppid: 0, cwd: '', exe: '', cmd: '', ports: [EDITOR_PORT] },
      { pid: 206, ppid: 0, cwd: '', exe: '', cmd: '', ports: [3000] },
    ]);
    const known = new Map([201, 206].map((pid) => [pid, `2026120218${start(pid)}`]));
    expect(
      await detectSessionPorts(deps, LAYOUTS.win32.folder, new Set(), known, exclusions('win32')),
    ).toEqual([3000]);
  });

  it('a remembered editor process is still excluded (stale owned state)', async () => {
    const deps = linuxDeps(machine('linux'));
    const known = new Map([[201, start(201)]]);
    // Its port is dropped; the terminal dev server under it still counts.
    expect(
      await detectSessionPorts(deps, '/elsewhere', new Set(), known, exclusions('linux')),
    ).toEqual([3000]);
  });
});

describe('excludedPidMatcher', () => {
  const procs = machine('linux');
  const info = {
    parents: new Map(procs.map((p) => [p.pid, p.ppid])),
    cmdlines: new Map(procs.map((p) => [p.pid, p.cmd])),
  };
  const excluded = excludedPidMatcher(exclusions('linux'), info, 'linux');

  it('classifies each process of the tree', () => {
    const verdict = Object.fromEntries(procs.map((p) => [p.pid, excluded(p.pid)]));
    expect(verdict).toEqual({
      100: true, // Electron main (editor bridge)
      101: true, // Electron helper
      110: true, // local server
      120: false,
      121: false, // dev server in the session terminal
      200: true,
      201: true, // code-server
      202: true, // extension host
      203: true, // language server
      204: true, // pty host
      205: false,
      206: false, // dev server in the editor terminal
      300: true, // orphaned editor process, by path
      301: true, // orphan: outside node running a script in the editor dir
      302: true, // orphan: java -jar on a jar in the editor dir
    });
  });

  it('excludes nothing without exclusions', () => {
    const none = excludedPidMatcher(
      { editors: [], appPids: [], hostPid: null, appPorts: [], editorDirs: [] },
      info,
      'linux',
    );
    expect(procs.some((p) => none(p.pid))).toBe(false);
  });
});

describe('command line helpers', () => {
  it('recognizes the pty host', () => {
    expect(isPtyHostCommand('/x/node /x/bootstrap-fork --type=ptyHost --logsPath /l')).toBe(true);
    expect(isPtyHostCommand('/x/node /x/bootstrap-fork --type=extensionHost')).toBe(false);
    expect(isPtyHostCommand('node app.js --type=ptyHostile')).toBe(false);
    expect(isPtyHostCommand(undefined)).toBe(false);
  });

  it('matches commands under a dir with platform rules', () => {
    const mac = '/Users/me/Library/Application Support/Agent Hub/code-server';
    expect(isCommandUnder(`${mac}/4.146.0/lib/node x`, mac, 'darwin')).toBe(true);
    expect(isCommandUnder(`${mac}2/node`, mac, 'darwin')).toBe(false);
    expect(
      isCommandUnder(
        '"c:\\users\\me\\appdata\\roaming\\agent hub\\code-server\\4.146.0\\lib\\node.exe" x',
        'C:\\Users\\me\\AppData\\Roaming\\Agent Hub\\code-server',
        'win32',
      ),
    ).toBe(true);
    expect(isCommandUnder('/W/x', '/w', 'linux')).toBe(false);
    expect(isCommandUnder('/usr/bin/node /w/ext/server.js --stdio', '/w', 'linux')).toBe(true);
    expect(isCommandUnder('/usr/bin/java -jar "/w/ext/s.jar"', '/w', 'linux')).toBe(true);
    expect(isCommandUnder('node --require=/w/pre.js app.js', '/w', 'linux')).toBe(true);
    // Only at the start of an argument, never in the middle of another path.
    expect(isCommandUnder('node /home/w/app.js', '/w', 'linux')).toBe(false);
    expect(isCommandUnder('node /w2/app.js', '/w', 'linux')).toBe(false);
  });

  it('parses ps commands, proc cmdline and the Win32 CommandLine column', () => {
    expect(parsePsCommands('  12 /bin/zsh -l\n 345 node a b \n')).toEqual(
      new Map([
        [12, '/bin/zsh -l'],
        [345, 'node a b'],
      ]),
    );
    expect(parseProcCmdline('node\0--type=ptyHost\0')).toBe('node --type=ptyHost');
    const { cmdlines } = parseWin32ProcessCsv(
      '"ProcessId","ParentProcessId","CommandLine"\r\n"7","1","""C:\\a b\\node.exe"" --type=ptyHost"\r\n"8","1",""\r\n',
    );
    expect(cmdlines).toEqual(new Map([[7, '"C:\\a b\\node.exe" --type=ptyHost']]));
  });
});

describe('preview exclusions IPC message', () => {
  it('keeps valid entries and drops the rest', () => {
    expect(
      parsePreviewExclusionsMessage({
        type: DESKTOP_RUNNER_IPC_PREVIEW_EXCLUSIONS,
        editors: [
          { pid: 200, port: EDITOR_PORT, folder: '/w/app' },
          { pid: 201, port: 60167, folder: 5 },
          { pid: 1, port: 3 },
          { pid: 5, port: 70000 },
          null,
        ],
        appPids: [100, -1, 'x'],
        appPorts: [3051, 0],
        editorDirs: ['/data/code-server', 7, ''],
      }),
    ).toEqual({
      editors: [
        { pid: 200, port: EDITOR_PORT, folder: '/w/app' },
        { pid: 201, port: 60167 },
      ],
      appPids: [100],
      appPorts: [3051],
      editorDirs: ['/data/code-server'],
    });
    expect(parsePreviewExclusionsMessage({ type: 'other' })).toBeNull();
    expect(parsePreviewExclusionsMessage(null)).toBeNull();
  });
});

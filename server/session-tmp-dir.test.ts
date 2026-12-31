import './test/setup.js';
import { spawnSync } from 'child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import config, { buildSpawnEnv } from './config.js';
import { SessionEnvManager } from './session-env/session-env-manager.js';
import { removeLocalSessionFiles } from './desktop-runner/local-worktree.js';
import { buildBackgroundShellEnv } from './background-shells/background-shell-env.js';
import {
  applySessionTmpDir,
  removeSessionTmpDir,
  sessionTmpDir,
  sessionTmpRoot,
  sweepSessionTmpDirs,
} from './session-tmp-dir.js';
import type { SessionRow } from './types.js';

const ENGINES = [
  'claude-code',
  'cursor-agent',
  'codex-cli',
  'gemini-cli',
  'grok-cli',
  'muse-code',
] as const;

describe('session temp folders', () => {
  it.each(ENGINES)('gives two %s sessions different folders', (engine) => {
    const a = buildSpawnEnv(config, { sessionId: 'session-a', engine }).TMPDIR!;
    const b = buildSpawnEnv(config, { sessionId: 'session-b', engine }).TMPDIR!;
    expect(a).not.toBe(b);
    expect(a).toBe(sessionTmpDir('session-a', config.dataDir));
    expect(statSync(a).mode & 0o777).toBe(0o700);
  });

  it('keeps one session from overwriting the file of another', () => {
    const write = (sessionId: string) =>
      spawnSync('sh', ['-c', `echo ${sessionId} > "$TMPDIR/w.md"`], {
        env: buildSpawnEnv(config, { sessionId }),
      });
    const read = (sessionId: string) =>
      spawnSync('sh', ['-c', 'cat "$TMPDIR/w.md"'], {
        env: buildSpawnEnv(config, { sessionId }),
        encoding: 'utf8',
      }).stdout.trim();
    write('session-a');
    write('session-b');
    expect(read('session-a')).toBe('session-a');
  });

  it('leaves processes without a session on the shared one', () => {
    expect(buildSpawnEnv(config, {}).TMPDIR).toBe(process.env.TMPDIR);
  });

  it("gives a session's background and terminal shells its own folder", async () => {
    const want = sessionTmpDir('session-a', config.dataDir);
    const session = { id: 'session-a', owner_user_id: null, worktree_path: null } as SessionRow;
    expect(buildBackgroundShellEnv(session, null).TMPDIR).toBe(want);

    const cwd = mkdtempSync(path.join(os.tmpdir(), 'session-env-'));
    const manager = new SessionEnvManager({ resolveWorktree: () => cwd });
    const env = await manager.ensure('session-a');
    try {
      const proc = env.spawn('printf %s "$TMPDIR"');
      let out = '';
      proc.onStdout((chunk) => (out += chunk));
      await vi.waitFor(() => expect(out).toBe(want));
    } finally {
      await env.dispose();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  describe('with the data folder on another disk', () => {
    const separate = (dir: string) => (dir === '/data' ? 2 : 1);

    it('puts the folders in the data folder', () => {
      expect(sessionTmpRoot('/data', separate)).toBe('/data/session-tmp');
      expect(sessionTmpRoot('/data', () => 1)).not.toContain('/data/');
    });

    it.each([
      ['is long', 'd'.repeat(60)],
      ['needs quoting', 'My Hub'],
    ])('stores them there too when the path %s, and hands out a short one', async (_why, name) => {
      const base = mkdtempSync(path.join(os.tmpdir(), 'tmp-link-'));
      const dataDir = path.join(base, name);
      mkdirSync(dataDir);
      const other = (dir: string) => (dir === dataDir ? 2 : 1);
      const link = sessionTmpRoot(dataDir, other);
      try {
        for (const id of ['a', 'b']) {
          const env: NodeJS.ProcessEnv = {};
          applySessionTmpDir(env, id, dataDir, other);
          expect(env.TMPDIR).toBe(sessionTmpDir(id, dataDir, other));
          expect(path.basename(link)).toMatch(/^ah-\w{8}-data$/);
          writeFileSync(path.join(env.TMPDIR!, 'big'), 'x');
          const stored = path.join(dataDir, 'session-tmp', path.basename(env.TMPDIR!));
          expect(existsSync(path.join(stored, 'big'))).toBe(true);
          expect(statSync(stored).mode & 0o777).toBe(0o700);
        }
        await removeSessionTmpDir('a', dataDir);
        expect(existsSync(sessionTmpDir('a', dataDir, other))).toBe(false);
        expect(existsSync(sessionTmpDir('b', dataDir, other))).toBe(true);
      } finally {
        rmSync(link, { force: true });
        rmSync(base, { recursive: true, force: true });
      }
    });

    it('does not follow a link that leads elsewhere', () => {
      const base = mkdtempSync(path.join(os.tmpdir(), 'tmp-link-'));
      const dataDir = path.join(base, 'My Hub');
      mkdirSync(dataDir);
      mkdirSync(path.join(base, 'elsewhere'));
      const other = (dir: string) => (dir === dataDir ? 2 : 1);
      const link = sessionTmpRoot(dataDir, other);
      try {
        symlinkSync(path.join(base, 'elsewhere'), link);
        applySessionTmpDir({}, 'a', dataDir, other);
        expect(readlinkSync(link)).toBe(path.join(dataDir, 'session-tmp'));
        expect(readdirSync(path.join(base, 'elsewhere'))).toEqual([]);
      } finally {
        rmSync(link, { force: true });
        rmSync(base, { recursive: true, force: true });
      }
    });
  });

  it('removes and sweeps folders in both places', async () => {
    const dataDir = config.dataDir;
    const inData = path.join(
      dataDir,
      'session-tmp',
      path.basename(sessionTmpDir('moved', dataDir)),
    );
    mkdirSync(inData, { recursive: true });
    applySessionTmpDir({}, 'moved', dataDir);
    await removeSessionTmpDir('moved', dataDir);
    expect([existsSync(inData), existsSync(sessionTmpDir('moved', dataDir))]).toEqual([
      false,
      false,
    ]);
    mkdirSync(inData, { recursive: true });
    await sweepSessionTmpDirs(dataDir, () => [], Date.now() + 25 * 60 * 60 * 1000);
    expect(existsSync(inData)).toBe(false);
  });

  it('leaves room for a socket path', () => {
    const dir = sessionTmpDir('x'.repeat(200), '/some/data');
    expect(path.relative(path.dirname(sessionTmpRoot('/some/data')), dir).length).toBeLessThan(30);
  });

  it('keeps the shared folder when its own cannot be made', () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'tmp-blocked-'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    writeFileSync(sessionTmpRoot(dataDir), 'in the way');
    try {
      const env: NodeJS.ProcessEnv = { TMPDIR: '/shared' };
      applySessionTmpDir(env, 'session-a', dataDir);
      expect(env.TMPDIR).toBe('/shared');
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      rmSync(sessionTmpRoot(dataDir), { force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('removes one session and sweeps those that no longer exist', async () => {
    for (const id of ['keep', 'purged', 'gone']) {
      const env: NodeJS.ProcessEnv = {};
      applySessionTmpDir(env, id, config.dataDir);
      mkdirSync(path.join(env.TMPDIR!, 'sub'), { recursive: true });
    }
    const has = (id: string) => existsSync(sessionTmpDir(id, config.dataDir));
    await removeSessionTmpDir('purged', config.dataDir);
    await removeSessionTmpDir('never-ran', config.dataDir);
    expect([has('keep'), has('purged'), has('gone')]).toEqual([true, false, true]);
    await sweepSessionTmpDirs(config.dataDir, () => ['keep']);
    expect(has('gone')).toBe(true); // too recent
    const later = Date.now() + 25 * 60 * 60 * 1000;
    await sweepSessionTmpDirs(config.dataDir, () => ['keep'], later);
    expect([has('keep'), has('gone')]).toEqual([true, false]);
  });

  it('removes nothing when the sessions cannot be read', async () => {
    applySessionTmpDir({}, 'keep', config.dataDir);
    await expect(
      sweepSessionTmpDirs(config.dataDir, () => {
        throw new Error('database is locked');
      }),
    ).rejects.toThrow('locked');
    expect(existsSync(sessionTmpDir('keep', config.dataDir))).toBe(true);
  });

  it("goes with a desktop-run session's worktree", async () => {
    const sessionId = '0a1b2c3d-0000-4000-8000-000000000000';
    applySessionTmpDir({}, sessionId, config.dataDir);
    const result = await removeLocalSessionFiles(
      {
        rootDir: path.join(config.dataDir, 'runner-worktrees'),
        projectId: 'p',
        sessionId,
        worktreeName: 'session-0a1b2c3d',
      },
      config.dataDir,
    );
    expect(result.outcome).toBe('missing');
    expect(existsSync(sessionTmpDir(sessionId, config.dataDir))).toBe(false);
  });
});

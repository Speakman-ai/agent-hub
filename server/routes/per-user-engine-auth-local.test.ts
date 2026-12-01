import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { EventEmitter } from 'events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { RouteDeps } from '../types.js';
import type { AuthenticatedRequest } from '../auth.js';

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock('child_process', () => ({
  spawn: (...args: Parameters<typeof import('child_process').spawn>) =>
    spawnMock(...args) as ReturnType<typeof import('child_process').spawn>,
  execFile: vi.fn(),
}));

vi.mock('../process-groups.js', () => ({
  trackChild: vi.fn(),
  killProcessGroup: vi.fn((proc: { kill: () => void }) => proc.kill()),
}));

import createPerUserEngineAuthRoutes from './per-user-engine-auth.js';
import createPerUserMuseAuthRoutes from './per-user-muse-auth.js';
import { resetActiveCodexDeviceLoginsForTest } from '../per-user-codex-device-login.js';
import { perUserHomePath } from '../per-user-home.js';

function fakeProc(stdout: string[] = []): EventEmitter {
  const out = new EventEmitter();
  const err = new EventEmitter();
  const proc = Object.assign(new EventEmitter(), {
    stdin: { write: vi.fn(), on: vi.fn() },
    stdout: out,
    stderr: err,
    kill: vi.fn(),
  });
  queueMicrotask(() => {
    for (const c of stdout) out.emit('data', Buffer.from(c));
    proc.emit('close', 0);
  });
  return proc;
}

/** Every file under `dir`, relative, sorted: a snapshot to prove nothing was removed. */
function listTree(dir: string, prefix = ''): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const rel = join(prefix, e.name);
    out.push(rel);
    if (e.isDirectory()) out.push(...listTree(join(dir, e.name), rel));
  }
  return out.sort();
}

describe('My Auth engine routes on the local app', () => {
  let tmp: string;
  let realHome: string;
  let dataDir: string;
  let bins: Record<'claude' | 'cursor' | 'codex' | 'grok' | 'muse', string>;
  const prev = {
    mode: process.env.AGENT_HUB_MODE,
    home: process.env.HOME,
    claudeConfigDir: process.env.CLAUDE_CONFIG_DIR,
    codexHome: process.env.CODEX_HOME,
  };

  function app(mode: 'local' | 'hosted'): express.Express {
    if (mode === 'local') process.env.AGENT_HUB_MODE = 'local';
    else delete process.env.AGENT_HUB_MODE;
    const a = express();
    a.use(express.json());
    a.use((req: Request, _res: Response, next: NextFunction) => {
      (req as AuthenticatedRequest).authUserId = 'owner-1';
      next();
    });
    const deps = {
      config: {
        claudeBin: bins.claude,
        cursorBin: bins.cursor,
        codexBin: bins.codex,
        grokBin: bins.grok,
        museBin: bins.muse,
        dataDir,
        codexApiKey: null,
      },
      broadcast: vi.fn(),
      getClaudeBin: () => bins.claude,
      getCursorBin: () => bins.cursor,
      getCodexBin: () => bins.codex,
      getGrokBin: () => bins.grok,
      getMuseBin: () => bins.muse,
    } as unknown as RouteDeps;
    a.use(createPerUserEngineAuthRoutes(deps));
    a.use(createPerUserMuseAuthRoutes(deps));
    return a;
  }

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'local-cli-auth-'));
    realHome = join(tmp, 'home');
    dataDir = join(tmp, 'data');
    mkdirSync(realHome, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    process.env.HOME = realHome;
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CODEX_HOME;
    bins = {
      claude: join(tmp, 'claude'),
      cursor: join(tmp, 'cursor-agent'),
      codex: join(tmp, 'codex'),
      grok: join(tmp, 'grok'),
      muse: join(tmp, 'muse'),
    };
    for (const b of Object.values(bins)) writeFileSync(b, '');
    // The user's own CLI logins, as a terminal would have left them.
    for (const [dir, file, body] of [
      ['.claude', '.credentials.json', '{"claudeAiOauth":{"accessToken":"t"}}'],
      ['.cursor', 'cli-config.json', '{}'],
      ['.codex', 'auth.json', '{"OPENAI_API_KEY":null,"tokens":{"access_token":"x"}}'],
      ['.grok', 'auth.json', '{}'],
      ['.config/muse', 'auth.json', '{}'],
    ] as const) {
      mkdirSync(join(realHome, dir), { recursive: true });
      writeFileSync(join(realHome, dir, file), body);
    }
    spawnMock.mockReset();
    resetActiveCodexDeviceLoginsForTest();
  });

  afterEach(() => {
    for (const [key, value] of [
      ['AGENT_HUB_MODE', prev.mode],
      ['HOME', prev.home],
      ['CLAUDE_CONFIG_DIR', prev.claudeConfigDir],
      ['CODEX_HOME', prev.codexHome],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(tmp, { recursive: true, force: true });
  });

  const engines = ['claude', 'cursor', 'codex', 'grok', 'muse'] as const;

  it.each(engines)(
    'refuses %s sign-out without running logout or deleting anything',
    async (engine) => {
      const before = listTree(realHome);
      const res = await request(app('local'))
        .delete(`/api/auth/me/${engine}-auth/browser`)
        .expect(409);
      expect(res.body).toMatchObject({ ok: false, localCliLogin: true });
      expect(res.body.error).toMatch(/Sign out with the CLI/);
      expect(spawnMock).not.toHaveBeenCalled();
      expect(listTree(realHome)).toEqual(before);
    },
  );

  it.each(engines)('marks the %s status reply with localCliLogin', async (engine) => {
    spawnMock.mockImplementation(() => fakeProc(['{"isAuthenticated":true}']));
    const res = await request(app('local')).get(`/api/auth/me/${engine}-auth/browser`).expect(200);
    expect(res.body.localCliLogin).toBe(true);
  });

  it('reports a Keychain-backed Claude login (oauthAccount only) as signed in', async () => {
    rmSync(join(realHome, '.claude'), { recursive: true, force: true });
    writeFileSync(
      join(realHome, '.claude.json'),
      JSON.stringify({ oauthAccount: { accountUuid: 'acct-1', emailAddress: 'a@b.c' } }),
    );
    const res = await request(app('local')).get('/api/auth/me/claude-auth/browser').expect(200);
    expect(res.body.oauth.loggedIn).toBe(true);
    expect(res.body.uiStatus).toBe('authenticated');
  });

  it('runs the Codex device login against the user CODEX_HOME, not the data dir', async () => {
    spawnMock.mockImplementation(() =>
      fakeProc(['https://auth.openai.com/codex/device\n   UYG9-Q1Q9N\n']),
    );
    await request(app('local')).post('/api/auth/me/codex-auth/login').send({});
    expect(spawnMock).toHaveBeenCalled();
    const opts = spawnMock.mock.calls[0][2] as { env: NodeJS.ProcessEnv; cwd: string };
    expect(opts.env.CODEX_HOME).toBe(join(realHome, '.codex'));
    expect(opts.cwd).toBe(realHome);
    expect(existsSync(join(dataDir, 'per-user-cli-home'))).toBe(false);
  });

  it('runs the Claude sign-in under the real HOME and keeps the user CLAUDE_CONFIG_DIR', async () => {
    process.env.CLAUDE_CONFIG_DIR = join(realHome, 'claude-cfg');
    spawnMock.mockImplementation(() => fakeProc(['https://claude.ai/oauth/authorize?x=1\n']));
    await request(app('local')).post('/api/auth/me/claude-auth/browser/login').send({});
    const opts = spawnMock.mock.calls[0][2] as { env: NodeJS.ProcessEnv };
    expect(opts.env.HOME).toBe(realHome);
    expect(opts.env.CLAUDE_CONFIG_DIR).toBe(join(realHome, 'claude-cfg'));
  });

  it('hosted Hub: sign-out still clears the per-user cache and never touches the real home', async () => {
    const perUserCursor = join(perUserHomePath('owner-1', dataDir), '.cursor');
    mkdirSync(perUserCursor, { recursive: true });
    writeFileSync(join(perUserCursor, 'cli-config.json'), '{}');
    spawnMock.mockImplementation(() => fakeProc());
    const before = listTree(realHome);
    const res = await request(app('hosted')).delete('/api/auth/me/cursor-auth/browser').expect(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.localCliLogin).toBeUndefined();
    expect(existsSync(perUserCursor)).toBe(false);
    expect(listTree(realHome)).toEqual(before);
  });
});

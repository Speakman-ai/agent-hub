import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import config, { buildSpawnEnv } from './config.js';
import { perUserHomePath, clearPerUserCliCache } from './per-user-home.js';
import { clearPerUserCliHome } from './per-user-cli-home.js';
import { hostCliHomePath } from './host-cli-home.js';
import { assertInsideDataDir } from './data-dir-guard.js';
import { userClaudeSignedIn, userCliSignedIn, cliLoginHome } from './local-cli-home.js';
import { assertEngineCredsOrThrow, EngineAuthRequiredError } from './per-user-cli-spawn.js';
import { ensurePrivateAwsSsoCache } from './project-aws-spawn.js';
import { syncSkillsToClaude } from './routes/skills.js';

describe('CLI HOME on the local app vs a hosted Hub', () => {
  let tmp: string;
  let realHome: string;
  let dataDir: string;
  const saved: Record<string, string | undefined> = {};
  const KEYS = ['AGENT_HUB_MODE', 'HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME'] as const;

  beforeEach(() => {
    for (const k of KEYS) saved[k] = process.env[k];
    tmp = mkdtempSync(path.join(os.tmpdir(), 'local-cli-home-'));
    realHome = path.join(tmp, 'home');
    dataDir = path.join(tmp, 'data');
    mkdirSync(realHome, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    process.env.HOME = realHome;
    process.env.CLAUDE_CONFIG_DIR = path.join(realHome, 'my-claude');
    process.env.CODEX_HOME = path.join(realHome, 'my-codex');
  });

  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    rmSync(tmp, { recursive: true, force: true });
  });

  const local = () => {
    process.env.AGENT_HUB_MODE = 'local';
  };
  const hosted = () => {
    delete process.env.AGENT_HUB_MODE;
  };

  describe('buildSpawnEnv', () => {
    it('local: keeps the real HOME and the user CLAUDE_CONFIG_DIR / CODEX_HOME', () => {
      local();
      for (const userId of ['owner-1', undefined]) {
        const env = buildSpawnEnv({ ...config, dataDir }, { userId });
        expect(env.HOME).toBe(os.homedir());
        expect(env.HOME).toBe(realHome);
        expect(env.CLAUDE_CONFIG_DIR).toBe(path.join(realHome, 'my-claude'));
        expect(env.CODEX_HOME).toBe(path.join(realHome, 'my-codex'));
      }
      expect(existsSync(path.join(dataDir, 'per-user-creds'))).toBe(false);
      expect(existsSync(path.join(dataDir, 'host-creds'))).toBe(false);
    });

    it('hosted: owner spawns pin the per-user HOME and drop CLAUDE_CONFIG_DIR / CODEX_HOME', () => {
      hosted();
      const env = buildSpawnEnv({ ...config, dataDir }, { userId: 'owner-1' });
      expect(env.HOME).toBe(perUserHomePath('owner-1', dataDir));
      expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
      expect(env.CODEX_HOME).toBeUndefined();
    });

    it('hosted: ownerless spawns pin the host-creds HOME and drop CODEX_HOME', () => {
      hosted();
      const env = buildSpawnEnv({ ...config, dataDir });
      expect(env.HOME).toBe(hostCliHomePath(dataDir));
      expect(env.CODEX_HOME).toBeUndefined();
      expect(env.CLAUDE_CONFIG_DIR).toBe(path.join(realHome, 'my-claude'));
    });
  });

  describe('spawn credential gate', () => {
    it('local: does not block a spawn the Hub cannot see a login for', () => {
      local();
      expect(() => assertEngineCredsOrThrow('claude-code', null, dataDir)).not.toThrow();
      expect(() => assertEngineCredsOrThrow('cursor-agent', 'owner-1', dataDir)).not.toThrow();
    });

    it('hosted: still requires the acting user own credentials', () => {
      hosted();
      expect(() => assertEngineCredsOrThrow('claude-code', null, dataDir)).toThrow(
        EngineAuthRequiredError,
      );
    });
  });

  describe('login detection', () => {
    it('reads the Claude login from CLAUDE_CONFIG_DIR, including a Keychain-only oauthAccount', () => {
      const cfgDir = path.join(realHome, 'my-claude');
      mkdirSync(cfgDir, { recursive: true });
      expect(userClaudeSignedIn()).toBe(false);
      writeFileSync(
        path.join(cfgDir, '.claude.json'),
        JSON.stringify({ oauthAccount: { accountUuid: 'acct-1' } }),
      );
      expect(userClaudeSignedIn()).toBe(true);
    });

    it('reads ~/.claude.json when CLAUDE_CONFIG_DIR is unset', () => {
      delete process.env.CLAUDE_CONFIG_DIR;
      writeFileSync(path.join(realHome, '.claude.json'), JSON.stringify({ oauthAccount: {} }));
      expect(userClaudeSignedIn()).toBe(false);
      writeFileSync(
        path.join(realHome, '.claude.json'),
        JSON.stringify({ oauthAccount: { emailAddress: 'a@b.c' } }),
      );
      expect(userCliSignedIn('claude-code')).toBe(true);
    });

    it('cliLoginHome: real home locally, per-user tree hosted', () => {
      local();
      expect(cliLoginHome('owner-1', dataDir)).toBe(realHome);
      hosted();
      expect(cliLoginHome('owner-1', dataDir)).toBe(perUserHomePath('owner-1', dataDir));
    });
  });

  describe('nothing under the real home is deleted', () => {
    it('assertInsideDataDir refuses the real home, its children and the data dir itself', () => {
      expect(() => assertInsideDataDir(path.join(realHome, '.cursor'), dataDir)).toThrow();
      expect(() => assertInsideDataDir(realHome, dataDir)).toThrow();
      expect(() => assertInsideDataDir(dataDir, dataDir)).toThrow();
      expect(() => assertInsideDataDir(path.join(dataDir, '..', 'home'), dataDir)).toThrow();
      expect(() =>
        assertInsideDataDir(path.join(dataDir, 'per-user-creds', 'x'), dataDir),
      ).not.toThrow();
    });

    it('cache deletes refuse a data dir symlinked into the real home', () => {
      const linked = path.join(dataDir, 'per-user-creds');
      const victim = path.join(realHome, 'victim');
      mkdirSync(path.join(victim, 'owner-1', 'home', '.cursor'), { recursive: true });
      symlinkSync(victim, linked);
      expect(() => clearPerUserCliCache('owner-1', dataDir, '.cursor')).toThrow(/outside/);
      expect(existsSync(path.join(victim, 'owner-1', 'home', '.cursor'))).toBe(true);

      const cliRoot = path.join(dataDir, 'per-user-cli-home');
      mkdirSync(path.join(victim, 'cursor', 'owner-1'), { recursive: true });
      symlinkSync(victim, cliRoot);
      expect(() => clearPerUserCliHome('cursor', 'owner-1', dataDir)).toThrow(/outside/);
      expect(existsSync(path.join(victim, 'cursor', 'owner-1'))).toBe(true);
    });

    it('local: AWS SSO isolation never unlinks ~/.aws entries', () => {
      local();
      const aws = path.join(realHome, '.aws');
      const hostCache = path.join(hostCliHomePath(dataDir), '.aws', 'sso', 'cache');
      mkdirSync(hostCache, { recursive: true });
      mkdirSync(path.join(aws, 'sso'), { recursive: true });
      mkdirSync(path.join(aws, 'cli', 'cache'), { recursive: true });
      symlinkSync(hostCache, path.join(aws, 'sso', 'cache'));
      const result = ensurePrivateAwsSsoCache({ HOME: realHome }, 'owner-1', dataDir);
      expect(result).toEqual({ ok: true, detached: false });
      expect(lstatSync(path.join(aws, 'sso', 'cache')).isSymbolicLink()).toBe(true);
      expect(existsSync(path.join(aws, 'cli', 'cache'))).toBe(true);
    });

    it('local: the skills plugin sync writes nothing into ~/.claude', () => {
      local();
      delete process.env.CLAUDE_CONFIG_DIR;
      syncSkillsToClaude();
      expect(readdirSync(realHome)).toEqual([]);
    });
  });
});

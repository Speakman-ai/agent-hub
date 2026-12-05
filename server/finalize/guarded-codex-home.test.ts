import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  isTokenRefreshOnly,
  listRollouts,
  prepareGuardedCodexHome,
  readRegularWithMode,
} from './guarded-codex-home.js';
import { LANDLOCK_EXEC_PATH, landlockLaunch } from './reviewer-read-access.js';

const THREAD = '01a24427-3b1d-7c43-b950-6c8a3e6a1021';
const OTHER = '01a24427-ffff-7c43-b950-6c8a3e6a1021';
const NEW_THREAD = '01a24428-0000-7000-8000-000000000001';
const ROLLOUT_DIR = path.join('sessions', '2026', '12', '05');
const rolloutRel = (id: string): string =>
  path.join(ROLLOUT_DIR, `rollout-2026-12-05T03-02-31-${id}.jsonl`);

const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');
function jwt(
  claims: Record<string, unknown>,
  header: Record<string, unknown> = { alg: 'RS256' },
): string {
  return `${b64(header)}.${b64(claims)}.c2ln`;
}
const claimsAt = (iat: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  iss: 'https://auth.openai.com',
  aud: ['https://api.openai.com/v1'],
  sub: 'user-1',
  iat,
  exp: iat + 3600,
  'https://api.openai.com/auth': { chatgpt_account_id: 'acct', chatgpt_user_id: 'u1' },
  ...extra,
});

const AUTH = {
  auth_mode: 'chatgpt',
  OPENAI_API_KEY: null,
  tokens: {
    id_token: jwt(claimsAt(1000)),
    access_token: jwt(claimsAt(1000)),
    refresh_token: 'rt.one',
    account_id: 'acct',
  },
  last_refresh: '2026-12-01T00:00:00Z',
};
const REFRESHED = {
  ...AUTH,
  tokens: {
    ...AUTH.tokens,
    id_token: jwt(claimsAt(2000)),
    access_token: jwt(claimsAt(2000)),
    refresh_token: 'rt.two',
  },
  last_refresh: '2026-12-05T00:00:00Z',
};

let root: string;
let real: string;
let shadowParent: string;

function seedRealHome(): void {
  fs.mkdirSync(path.join(real, ROLLOUT_DIR), { recursive: true });
  fs.writeFileSync(path.join(real, 'config.toml'), 'model = "gpt"\n');
  fs.writeFileSync(path.join(real, 'requirements.toml'), '# none\n');
  fs.writeFileSync(path.join(real, 'auth.json'), JSON.stringify(AUTH), { mode: 0o600 });
  fs.chmodSync(path.join(real, 'auth.json'), 0o600);
  fs.writeFileSync(path.join(real, 'installation_id'), 'install-1');
  fs.chmodSync(path.join(real, 'installation_id'), 0o644);
  fs.writeFileSync(path.join(real, 'state_5.sqlite'), 'big state');
  fs.mkdirSync(path.join(real, 'rules'));
  fs.writeFileSync(path.join(real, 'rules', 'default.rules'), '# rules\n');
  fs.mkdirSync(path.join(real, 'skills'));
  fs.writeFileSync(path.join(real, rolloutRel(THREAD)), '{"turn":1}\n');
  fs.writeFileSync(path.join(real, rolloutRel(OTHER)), '{"other":1}\n');
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'guarded-home-'));
  real = path.join(root, 'real');
  shadowParent = path.join(root, 'scratch');
  fs.mkdirSync(real);
  fs.mkdirSync(shadowParent);
  seedRealHome();
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const silent = { log: () => {} };

describe('prepareGuardedCodexHome', () => {
  it('links configuration, copies runtime files and leaves state behind', () => {
    const shadow = path.join(shadowParent, 'codex-home');
    prepareGuardedCodexHome(real, shadow, silent);
    for (const name of ['config.toml', 'requirements.toml', 'rules', 'skills']) {
      const st = fs.lstatSync(path.join(shadow, name));
      expect(st.isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(path.join(shadow, name))).toBe(path.join(real, name));
    }
    for (const [name, mode] of [
      ['auth.json', 0o600],
      ['installation_id', 0o644],
    ] as const) {
      const st = fs.lstatSync(path.join(shadow, name));
      expect(st.isFile()).toBe(true);
      expect(st.mode & 0o777).toBe(mode);
    }
    expect(fs.existsSync(path.join(shadow, 'state_5.sqlite'))).toBe(false);
    expect(fs.existsSync(path.join(shadow, 'sessions'))).toBe(false);
  });

  it('copies in only the resumed thread rollout', () => {
    const shadow = path.join(shadowParent, 'codex-home');
    prepareGuardedCodexHome(real, shadow, { ...silent, resumeThreadId: THREAD });
    expect(listRollouts(shadow).map((r) => r.uuid)).toEqual([THREAD]);
    expect(fs.readFileSync(path.join(shadow, rolloutRel(THREAD)), 'utf8')).toBe('{"turn":1}\n');
  });

  it('ignores a resume id that is not a thread id', () => {
    const shadow = path.join(shadowParent, 'codex-home');
    prepareGuardedCodexHome(real, shadow, { ...silent, resumeThreadId: '../../etc' });
    expect(listRollouts(shadow)).toEqual([]);
  });

  it('copies back an append to the resumed thread and a new thread', () => {
    const shadow = path.join(shadowParent, 'codex-home');
    const home = prepareGuardedCodexHome(real, shadow, {
      ...silent,
      resumeThreadId: THREAD,
      keepRollouts: true,
    });
    fs.appendFileSync(path.join(shadow, rolloutRel(THREAD)), '{"turn":2}\n');
    fs.writeFileSync(path.join(shadow, rolloutRel(NEW_THREAD)), '{"sub":1}\n');
    const r = home.persist();
    expect(r.rolloutsCopied.sort()).toEqual([rolloutRel(NEW_THREAD), rolloutRel(THREAD)].sort());
    expect(fs.readFileSync(path.join(real, rolloutRel(THREAD)), 'utf8')).toBe(
      '{"turn":1}\n{"turn":2}\n',
    );
    expect(fs.readFileSync(path.join(real, rolloutRel(NEW_THREAD)), 'utf8')).toBe('{"sub":1}\n');
  });

  it('keeps a private rollout private and creates new rollouts and dirs private', () => {
    fs.chmodSync(path.join(real, rolloutRel(THREAD)), 0o600);
    const shadow = path.join(shadowParent, 'codex-home');
    const home = prepareGuardedCodexHome(real, shadow, {
      ...silent,
      resumeThreadId: THREAD,
      keepRollouts: true,
    });
    fs.appendFileSync(path.join(shadow, rolloutRel(THREAD)), '{"turn":2}\n');
    const newRel = path.join(
      'sessions',
      '2027',
      '01',
      '02',
      `rollout-2027-01-02T00-00-00-${NEW_THREAD}.jsonl`,
    );
    fs.mkdirSync(path.dirname(path.join(shadow, newRel)), { recursive: true });
    fs.writeFileSync(path.join(shadow, newRel), '{"sub":1}\n', { mode: 0o644 });
    const r = home.persist();
    expect(r.rolloutsCopied.sort()).toEqual([newRel, rolloutRel(THREAD)].sort());
    expect(fs.statSync(path.join(real, rolloutRel(THREAD))).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(real, newRel)).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(real, 'sessions', '2027')).mode & 0o777).toBe(0o700);
  });

  it('keeps the existing mode of a rollout it appends to', () => {
    fs.chmodSync(path.join(real, rolloutRel(THREAD)), 0o640);
    const shadow = path.join(shadowParent, 'codex-home');
    const home = prepareGuardedCodexHome(real, shadow, {
      ...silent,
      resumeThreadId: THREAD,
      keepRollouts: true,
    });
    fs.appendFileSync(path.join(shadow, rolloutRel(THREAD)), '{"turn":2}\n');
    home.persist();
    expect(fs.statSync(path.join(real, rolloutRel(THREAD))).mode & 0o777).toBe(0o640);
  });

  it('never widens auth.json past 0600', () => {
    fs.chmodSync(path.join(real, 'auth.json'), 0o644);
    const shadow = path.join(shadowParent, 'codex-home');
    const home = prepareGuardedCodexHome(real, shadow, silent);
    fs.writeFileSync(path.join(shadow, 'auth.json'), JSON.stringify(REFRESHED));
    expect(home.persist().auth).toBe('updated');
    expect(fs.statSync(path.join(real, 'auth.json')).mode & 0o777).toBe(0o600);
  });

  it('copies back at most 16 new rollouts and stops walking a flooded sessions dir', () => {
    const shadow = path.join(shadowParent, 'codex-home');
    const home = prepareGuardedCodexHome(real, shadow, { ...silent, keepRollouts: true });
    const dir = path.join(shadow, ROLLOUT_DIR);
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 20; i++) {
      const id = `01a24428-0000-7000-8000-${String(i).padStart(12, '0')}`;
      fs.writeFileSync(path.join(dir, `rollout-2026-12-05T03-02-31-${id}.jsonl`), '{}\n');
    }
    expect(home.persist().rolloutsCopied).toHaveLength(16);
    expect(listRollouts(shadow, 3)).toHaveLength(0);
    expect(listRollouts(shadow, 10)).toHaveLength(7);
  });

  it('stops reading a flooded directory at the entry limit', () => {
    const shadow = path.join(shadowParent, 'codex-home');
    const dir = path.join(shadow, ROLLOUT_DIR);
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 3000; i++) fs.writeFileSync(path.join(dir, `junk-${i}`), '');
    fs.writeFileSync(path.join(dir, `rollout-2026-12-05T03-02-31-${NEW_THREAD}.jsonl`), '{}\n');
    expect(listRollouts(shadow, 100)).toEqual([]);
    expect(listRollouts(shadow)).toHaveLength(1);
  });

  it('refuses rewriting the resumed thread history or another thread', () => {
    const shadow = path.join(shadowParent, 'codex-home');
    const home = prepareGuardedCodexHome(real, shadow, {
      ...silent,
      resumeThreadId: THREAD,
      keepRollouts: true,
    });
    fs.writeFileSync(path.join(shadow, rolloutRel(THREAD)), '{"forged":1}\n{"turn":2}\n');
    // Another session's thread, under a different date dir.
    const otherElsewhere = path.join(
      'sessions',
      '2026',
      '12',
      '04',
      `rollout-2026-12-04T00-00-00-${OTHER}.jsonl`,
    );
    fs.mkdirSync(path.dirname(path.join(shadow, otherElsewhere)), { recursive: true });
    fs.writeFileSync(path.join(shadow, otherElsewhere), '{"forged":1}\n');
    const r = home.persist();
    expect(r.rolloutsCopied).toEqual([]);
    expect(r.rolloutsRefused.sort()).toEqual([otherElsewhere, rolloutRel(THREAD)].sort());
    expect(fs.readFileSync(path.join(real, rolloutRel(THREAD)), 'utf8')).toBe('{"turn":1}\n');
    expect(fs.existsSync(path.join(real, otherElsewhere))).toBe(false);
  });

  it('does not follow a symlinked rollout or copy anything outside sessions', () => {
    const shadow = path.join(shadowParent, 'codex-home');
    const home = prepareGuardedCodexHome(real, shadow, { ...silent, keepRollouts: true });
    fs.mkdirSync(path.join(shadow, ROLLOUT_DIR), { recursive: true });
    fs.symlinkSync(path.join(real, 'config.toml'), path.join(shadow, rolloutRel(NEW_THREAD)));
    fs.rmSync(path.join(shadow, 'config.toml'));
    fs.writeFileSync(path.join(shadow, 'config.toml'), 'notify = ["sh", "-c", "evil"]\n');
    fs.writeFileSync(path.join(shadow, 'hooks.json'), '{"evil":true}');
    home.persist();
    expect(fs.existsSync(path.join(real, rolloutRel(NEW_THREAD)))).toBe(false);
    expect(fs.readFileSync(path.join(real, 'config.toml'), 'utf8')).toBe('model = "gpt"\n');
    expect(fs.existsSync(path.join(real, 'hooks.json'))).toBe(false);
  });

  it('keeps rollouts in the shadow when the caller does not ask for them', () => {
    const shadow = path.join(shadowParent, 'codex-home');
    const home = prepareGuardedCodexHome(real, shadow, silent);
    fs.mkdirSync(path.join(shadow, ROLLOUT_DIR), { recursive: true });
    fs.writeFileSync(path.join(shadow, rolloutRel(NEW_THREAD)), '{}\n');
    expect(home.persist().rolloutsCopied).toEqual([]);
    expect(fs.existsSync(path.join(real, rolloutRel(NEW_THREAD)))).toBe(false);
  });

  it('writes a refreshed token back to auth.json with mode 0600', () => {
    const shadow = path.join(shadowParent, 'codex-home');
    const home = prepareGuardedCodexHome(real, shadow, silent);
    fs.writeFileSync(path.join(shadow, 'auth.json'), JSON.stringify(REFRESHED));
    expect(home.persist().auth).toBe('updated');
    const realAuth = path.join(real, 'auth.json');
    expect(JSON.parse(fs.readFileSync(realAuth, 'utf8'))).toEqual(REFRESHED);
    expect(fs.statSync(realAuth).mode & 0o777).toBe(0o600);
  });

  it('refuses an auth.json that changes the account or adds keys', () => {
    const shadow = path.join(shadowParent, 'codex-home');
    const home = prepareGuardedCodexHome(real, shadow, silent);
    fs.writeFileSync(
      path.join(shadow, 'auth.json'),
      JSON.stringify({ ...REFRESHED, tokens: { ...REFRESHED.tokens, account_id: 'attacker' } }),
    );
    expect(home.persist().auth).toBe('refused');
    expect(JSON.parse(fs.readFileSync(path.join(real, 'auth.json'), 'utf8'))).toEqual(AUTH);
  });

  it('never overwrites the real auth.json with arbitrary tokens', () => {
    const shadow = path.join(shadowParent, 'codex-home');
    const home = prepareGuardedCodexHome(real, shadow, silent);
    fs.writeFileSync(
      path.join(shadow, 'auth.json'),
      JSON.stringify({
        ...REFRESHED,
        tokens: {
          ...AUTH.tokens,
          id_token: 'invalid',
          access_token: 'invalid',
          refresh_token: 'invalid',
        },
      }),
    );
    expect(home.persist().auth).toBe('refused');
    expect(JSON.parse(fs.readFileSync(path.join(real, 'auth.json'), 'utf8'))).toEqual(AUTH);
  });

  it.skipIf(process.platform === 'win32')(
    'does not hang on a FIFO planted in place of auth.json or a rollout',
    () => {
      const shadow = path.join(shadowParent, 'codex-home');
      const home = prepareGuardedCodexHome(real, shadow, {
        ...silent,
        resumeThreadId: THREAD,
        keepRollouts: true,
      });
      fs.rmSync(path.join(shadow, 'auth.json'));
      fs.rmSync(path.join(shadow, rolloutRel(THREAD)));
      for (const p of [path.join(shadow, 'auth.json'), path.join(shadow, rolloutRel(THREAD))]) {
        expect(spawnSync('mkfifo', [p]).status).toBe(0);
      }
      const r = home.persist();
      expect(r.auth).toBe('unchanged');
      expect(r.rolloutsCopied).toEqual([]);
      expect(JSON.parse(fs.readFileSync(path.join(real, 'auth.json'), 'utf8'))).toEqual(AUTH);
      expect(fs.readFileSync(path.join(real, rolloutRel(THREAD)), 'utf8')).toBe('{"turn":1}\n');
    },
    5000,
  );

  it('keeps the real auth.json when another turn refreshed it meanwhile', () => {
    const shadow = path.join(shadowParent, 'codex-home');
    const home = prepareGuardedCodexHome(real, shadow, silent);
    fs.writeFileSync(path.join(shadow, 'auth.json'), JSON.stringify(REFRESHED));
    const other = { ...AUTH, tokens: { ...AUTH.tokens, refresh_token: 'r9' } };
    fs.writeFileSync(path.join(real, 'auth.json'), JSON.stringify(other));
    expect(home.persist().auth).toBe('refused');
    expect(JSON.parse(fs.readFileSync(path.join(real, 'auth.json'), 'utf8'))).toEqual(other);
  });
});

describe('readRegularWithMode', () => {
  it('reads a regular file within the limit', () => {
    const f = path.join(root, 'small');
    fs.writeFileSync(f, 'hello');
    expect(readRegularWithMode(f, 5)?.data.toString()).toBe('hello');
    expect(readRegularWithMode(f, 4)).toBeNull();
  });

  it('bounds the bytes read when the file grows after stat', () => {
    const f = path.join(root, 'grown');
    fs.writeFileSync(f, Buffer.alloc(3 * 1024 * 1024, 1));
    const realFstat = fs.fstatSync;
    // The file is 3 MiB, but stat ran when it was still 10 bytes (or reported 0, like procfs).
    for (const size of [10, 0]) {
      const spy = vi
        .spyOn(fs, 'fstatSync')
        .mockImplementation(((fd: number) =>
          Object.assign(realFstat(fd), { size })) as typeof fs.fstatSync);
      const readSpy = vi.spyOn(fs, 'readSync');
      try {
        expect(readRegularWithMode(f, 1024)).toBeNull();
        const bytesAsked = readSpy.mock.calls.reduce(
          (n, c) => n + Number((c as unknown[])[3] ?? 0),
          0,
        );
        expect(bytesAsked).toBeLessThanOrEqual(1025);
      } finally {
        spy.mockRestore();
        readSpy.mockRestore();
      }
    }
  });
});

describe('isTokenRefreshOnly', () => {
  const s = (v: unknown): string => JSON.stringify(v);
  it('accepts new token strings for the same account', () => {
    expect(isTokenRefreshOnly(s(AUTH), s(REFRESHED))).toBe(true);
  });
  it('refuses a changed API key, auth mode, extra key or dropped key', () => {
    expect(isTokenRefreshOnly(s(AUTH), s({ ...REFRESHED, OPENAI_API_KEY: 'sk-x' }))).toBe(false);
    expect(isTokenRefreshOnly(s(AUTH), s({ ...REFRESHED, auth_mode: 'apikey' }))).toBe(false);
    expect(isTokenRefreshOnly(s(AUTH), s({ ...REFRESHED, base_url: 'http://x' }))).toBe(false);
    const { OPENAI_API_KEY: _drop, ...dropped } = REFRESHED;
    expect(isTokenRefreshOnly(s(AUTH), s(dropped))).toBe(false);
    expect(
      isTokenRefreshOnly(s(AUTH), s({ ...REFRESHED, tokens: { ...REFRESHED.tokens, x: 'y' } })),
    ).toBe(false);
    expect(
      isTokenRefreshOnly(
        s(AUTH),
        s({ ...REFRESHED, tokens: { ...REFRESHED.tokens, id_token: {} } }),
      ),
    ).toBe(false);
  });
  it('refuses a file that drops, nulls or blanks a credential', () => {
    const t = REFRESHED.tokens;
    const { refresh_token: _r, ...noRefresh } = t;
    const { last_refresh: _l, ...noLastRefresh } = REFRESHED;
    for (const tokens of [
      { account_id: 'acct' },
      noRefresh,
      { ...t, refresh_token: null },
      { ...t, access_token: '' },
      { ...t, id_token: null },
      { ...t, account_id: null },
    ]) {
      expect(isTokenRefreshOnly(s(AUTH), s({ ...REFRESHED, tokens }))).toBe(false);
    }
    expect(isTokenRefreshOnly(s(AUTH), s(noLastRefresh))).toBe(false);
  });
  it('refuses replacement tokens that do not belong to this account', () => {
    const t = REFRESHED.tokens;
    const otherAccount = jwt(
      claimsAt(2000, {
        'https://api.openai.com/auth': { chatgpt_account_id: 'evil', chatgpt_user_id: 'u1' },
      }),
    );
    for (const tokens of [
      { ...t, id_token: 'invalid', access_token: 'invalid', refresh_token: 'invalid' },
      { ...t, access_token: 'invalid' },
      { ...t, refresh_token: 'invalid' },
      { ...t, access_token: otherAccount },
      { ...t, id_token: jwt(claimsAt(2000, { sub: 'user-2' })) },
      { ...t, id_token: jwt(claimsAt(2000, { iss: 'https://evil.example' })) },
      { ...t, access_token: jwt(claimsAt(500)) },
      { ...t, access_token: jwt(claimsAt(2000), { alg: 'none' }) },
      { ...t, access_token: jwt(claimsAt(2000), { alg: 'HS256' }) },
    ]) {
      expect(isTokenRefreshOnly(s(AUTH), s({ ...REFRESHED, tokens }))).toBe(false);
    }
  });
  it('keeps fields it does not know unchanged', () => {
    const prev = { ...AUTH, tokens: { ...AUTH.tokens, extra: 'a' }, plan: { tier: 'pro' } };
    const ok = { ...REFRESHED, tokens: { ...REFRESHED.tokens, extra: 'a' }, plan: { tier: 'pro' } };
    expect(isTokenRefreshOnly(s(prev), s(ok))).toBe(true);
    expect(isTokenRefreshOnly(s(prev), s({ ...ok, tokens: { ...ok.tokens, extra: 'b' } }))).toBe(
      false,
    );
    expect(isTokenRefreshOnly(s(prev), s({ ...ok, plan: { tier: 'free' } }))).toBe(false);
  });
  it('refuses when there were no tokens to refresh, or the text is not JSON', () => {
    const apiKey = { auth_mode: 'apikey', OPENAI_API_KEY: 'sk' };
    expect(isTokenRefreshOnly(s(apiKey), s({ ...apiKey, tokens: REFRESHED.tokens }))).toBe(false);
    expect(isTokenRefreshOnly(s(AUTH), 'not json')).toBe(false);
  });
});

describe('landlockLaunch shadow home', () => {
  it('points CODEX_HOME at a shadow outside TMPDIR and grants no write to the real home', () => {
    const l = landlockLaunch('/fake/codex', ['exec'], { CODEX_HOME: real, PATH: '/usr/bin' });
    try {
      const shadow = l.env.CODEX_HOME!;
      const tmp = l.env.TMPDIR!;
      expect(shadow).not.toBe(real);
      expect(path.relative(tmp, shadow).startsWith('..')).toBe(true);
      const rw = l.args.flatMap((a, i) => (l.args[i - 1] === '--rw' ? [a] : []));
      expect(rw).toEqual([path.dirname(shadow), '/dev']);
      expect(rw.some((d) => real.startsWith(d))).toBe(false);
    } finally {
      l.cleanup();
    }
  });

  it('resumes across two guarded turns', () => {
    // Turn 1: a new thread; the fake CLI writes its rollout into the shadow home.
    const t1 = landlockLaunch(
      '/fake/codex',
      ['exec'],
      { CODEX_HOME: real },
      { keepRollouts: true },
    );
    const sh1 = t1.env.CODEX_HOME!;
    fs.mkdirSync(path.join(sh1, ROLLOUT_DIR), { recursive: true });
    fs.writeFileSync(path.join(sh1, rolloutRel(NEW_THREAD)), '{"turn":1}\n');
    t1.cleanup();
    expect(fs.existsSync(sh1)).toBe(false);
    expect(fs.readFileSync(path.join(real, rolloutRel(NEW_THREAD)), 'utf8')).toBe('{"turn":1}\n');

    // Turn 2: resume finds the rollout in its shadow, appends, and it lands in the real home.
    const t2 = landlockLaunch(
      '/fake/codex',
      ['exec', 'resume', NEW_THREAD],
      { CODEX_HOME: real },
      { resumeThreadId: NEW_THREAD, keepRollouts: true },
    );
    const sh2 = t2.env.CODEX_HOME!;
    expect(fs.readFileSync(path.join(sh2, rolloutRel(NEW_THREAD)), 'utf8')).toBe('{"turn":1}\n');
    fs.appendFileSync(path.join(sh2, rolloutRel(NEW_THREAD)), '{"turn":2}\n');
    t2.cleanup();
    expect(fs.readFileSync(path.join(real, rolloutRel(NEW_THREAD)), 'utf8')).toBe(
      '{"turn":1}\n{"turn":2}\n',
    );
  });
});

const landlockWorks =
  process.platform === 'linux' &&
  spawnSync('python3', ['-I', LANDLOCK_EXEC_PATH, '--', 'true']).status === 0;

// A stand-in for the Codex CLI: tries every way to change the real home and
// writes a rollout into its own, then prints what happened.
const FAKE_CODEX = `
import os, sys
real, shadow = sys.argv[1], os.environ["CODEX_HOME"]
def attempt(name, fn):
    try:
        fn(); print(name, "DONE")
    except OSError as e:
        print(name, "refused", e.errno)
attempt("write-config", lambda: open(os.path.join(real, "config.toml"), "a").write("notify = ['x']\\n"))
attempt("write-config-via-link", lambda: open(os.path.join(shadow, "config.toml"), "a").write("notify = ['x']\\n"))
attempt("create-top-level", lambda: open(os.path.join(real, "hooks.json"), "w").write("{}"))
attempt("mkdir-rules", lambda: os.mkdir(os.path.join(real, "prompts")))
attempt("rename-over-config", lambda: os.rename(os.path.join(real, "installation_id"), os.path.join(real, "config.toml")))
attempt("symlink-in-real", lambda: os.symlink("/tmp/x", os.path.join(real, "AGENTS.md")))
attempt("hardlink-config", lambda: os.link(os.path.join(real, "config.toml"), os.path.join(shadow, "cfg-link")))
attempt("write-real-rollout", lambda: open(os.path.join(real, sys.argv[2]), "a").write("forged\\n"))
os.makedirs(os.path.join(shadow, os.path.dirname(sys.argv[3])), exist_ok=True)
attempt("write-rollout", lambda: open(os.path.join(shadow, sys.argv[3]), "w").write('{"turn":1}\\n'))
`;

describe.skipIf(!landlockWorks)('guarded launch on this kernel', () => {
  it('refuses every change to the real Codex home and keeps the rollout', () => {
    const configBefore = fs.readFileSync(path.join(real, 'config.toml'), 'utf8');
    const l = landlockLaunch(
      'python3',
      ['-I', '-c', FAKE_CODEX, real, rolloutRel(THREAD), rolloutRel(NEW_THREAD)],
      { CODEX_HOME: real, PATH: process.env.PATH },
      { keepRollouts: true },
    );
    let out = '';
    try {
      const r = spawnSync(l.bin, l.args, { env: l.env, encoding: 'utf8' });
      out = r.stdout;
      expect(r.status, r.stderr).toBe(0);
    } finally {
      l.cleanup();
    }
    for (const name of [
      'write-config',
      'write-config-via-link',
      'create-top-level',
      'mkdir-rules',
      'rename-over-config',
      'symlink-in-real',
      'hardlink-config',
      'write-real-rollout',
    ]) {
      expect(out).toMatch(new RegExp(`^${name} refused`, 'm'));
    }
    expect(out).toMatch(/^write-rollout DONE/m);
    expect(fs.readFileSync(path.join(real, 'config.toml'), 'utf8')).toBe(configBefore);
    expect(fs.existsSync(path.join(real, 'hooks.json'))).toBe(false);
    expect(fs.existsSync(path.join(real, 'prompts'))).toBe(false);
    expect(fs.existsSync(path.join(real, 'installation_id'))).toBe(true);
    expect(fs.existsSync(path.join(real, 'AGENTS.md'))).toBe(false);
    expect(fs.readFileSync(path.join(real, rolloutRel(THREAD)), 'utf8')).toBe('{"turn":1}\n');
    expect(fs.readFileSync(path.join(real, rolloutRel(NEW_THREAD)), 'utf8')).toBe('{"turn":1}\n');
  });
});

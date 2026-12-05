import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  CODEX_CLIENT_ID,
  CODEX_REFRESH_TOKEN_URL,
  CodexTokenRefreshError,
  ensureFreshCodexAuth,
  jwtExpiryMs,
  needsRefresh,
  shadowAuthJson,
} from './codex-token-refresh.js';

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
const HOUR = 3600 * 1000;
const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');
const jwtExpiringIn = (ms: number, tag = 'a'): string =>
  `${b64({ alg: 'RS256' })}.${b64({ tag, exp: Math.floor((NOW + ms) / 1000) })}.c2ln`;

function login(accessExpiresInMs: number, refresh = 'rt.one'): Record<string, unknown> {
  return {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: jwtExpiringIn(accessExpiresInMs, 'id'),
      access_token: jwtExpiringIn(accessExpiresInMs),
      refresh_token: refresh,
      account_id: 'acct',
    },
    last_refresh: '2026-11-25T12:00:00Z',
  };
}

let home: string;
const authFile = (): string => path.join(home, 'auth.json');
const readReal = (): Record<string, any> => JSON.parse(fs.readFileSync(authFile(), 'utf8'));
const writeReal = (v: unknown): void =>
  fs.writeFileSync(authFile(), JSON.stringify(v), { mode: 0o600 });

const okResponse = (body: Record<string, unknown>): Response =>
  new Response(JSON.stringify(body), { status: 200 });
const deps = (fetchFn: unknown) => ({
  fetchFn: fetchFn as typeof fetch,
  now: () => NOW,
  log: () => {},
  adoptWaitMs: 0,
  sleep: async () => {},
});

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-refresh-'));
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe('ensureFreshCodexAuth', () => {
  it('leaves a token that outlives the margin alone', async () => {
    writeReal(login(5 * 24 * HOUR));
    const fetchFn = vi.fn();
    const text = await ensureFreshCodexAuth(home, deps(fetchFn));
    expect(fetchFn).not.toHaveBeenCalled();
    expect(JSON.parse(text!)).toEqual(readReal());
  });

  it('refreshes proactively near expiry, the way the CLI does, and writes 0600', async () => {
    writeReal(login(2 * HOUR));
    const newAccess = jwtExpiringIn(240 * HOUR, 'new');
    const fetchFn = vi
      .fn()
      .mockResolvedValue(okResponse({ access_token: newAccess, refresh_token: 'rt.two' }));
    const text = await ensureFreshCodexAuth(home, deps(fetchFn));
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe(CODEX_REFRESH_TOKEN_URL);
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(JSON.parse(init.body)).toEqual({
      client_id: CODEX_CLIENT_ID,
      grant_type: 'refresh_token',
      refresh_token: 'rt.one',
    });
    const real = readReal();
    expect(real.tokens.access_token).toBe(newAccess);
    expect(real.tokens.refresh_token).toBe('rt.two');
    // Fields the response left out are kept.
    expect(real.tokens.id_token).toBe((login(2 * HOUR).tokens as any).id_token);
    expect(real.tokens.account_id).toBe('acct');
    expect(real.last_refresh).toBe(new Date(NOW).toISOString());
    expect(JSON.parse(text!)).toEqual(real);
    expect(fs.statSync(authFile()).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(home)).toEqual(['auth.json']);
  });

  it('serializes refreshes per Codex home: two turns spend the token once', async () => {
    writeReal(login(-HOUR));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetchFn = vi.fn().mockImplementation(async () => {
      await gate;
      return okResponse({ access_token: jwtExpiringIn(240 * HOUR), refresh_token: 'rt.two' });
    });
    const a = ensureFreshCodexAuth(home, deps(fetchFn));
    const b = ensureFreshCodexAuth(home, deps(fetchFn));
    await new Promise((r) => setTimeout(r, 10));
    release();
    const [ta, tb] = await Promise.all([a, b]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(ta!).tokens.refresh_token).toBe('rt.two');
    expect(JSON.parse(tb!).tokens.refresh_token).toBe('rt.two');
  });

  it('adopts the tokens another process rotated when ours was already used', async () => {
    writeReal(login(-HOUR, 'rt.one'));
    const theirs = login(240 * HOUR, 'rt.theirs');
    const fetchFn = vi.fn().mockImplementation(async () => {
      // A normal turn's CLI refreshed with the same token a moment earlier.
      writeReal(theirs);
      return new Response('{"error":{"code":"refresh_token_reused"}}', { status: 401 });
    });
    const text = await ensureFreshCodexAuth(home, deps(fetchFn));
    expect(JSON.parse(text!)).toEqual(theirs);
    expect(readReal()).toEqual(theirs);
  });

  it('waits for a concurrent CLI refresh that persists after our request failed', async () => {
    writeReal(login(-HOUR, 'rt.one'));
    const theirs = login(240 * HOUR, 'rt.theirs');
    // Both processes sent rt.one; the CLI won, but saves its response only
    // after the Hub has already been told the token was used.
    const fetchFn = vi
      .fn()
      .mockResolvedValue(
        new Response('{"error":{"code":"refresh_token_reused"}}', { status: 401 }),
      );
    let polls = 0;
    const sleep = vi.fn(async () => {
      if (++polls === 3) writeReal(theirs);
    });
    const text = await ensureFreshCodexAuth(home, {
      ...deps(fetchFn),
      adoptWaitMs: 10_000,
      sleep,
    });
    expect(JSON.parse(text!)).toEqual(theirs);
    expect(polls).toBe(3);
  });

  it('gives up waiting and fails when no other process saves tokens', async () => {
    writeReal(login(-HOUR, 'rt.one'));
    const fetchFn = vi
      .fn()
      .mockResolvedValue(
        new Response('{"error":{"code":"refresh_token_reused"}}', { status: 401 }),
      );
    const sleep = vi.fn(async () => {});
    await expect(
      ensureFreshCodexAuth(home, { ...deps(fetchFn), adoptWaitMs: 1000, sleep }),
    ).rejects.toThrow(/sign in to Codex again/);
    expect(sleep).toHaveBeenCalledTimes(4);
  });

  it('keeps tokens another process wrote during a successful refresh', async () => {
    writeReal(login(-HOUR, 'rt.one'));
    const relogin = login(240 * HOUR, 'rt.relogin');
    const fetchFn = vi.fn().mockImplementation(async () => {
      writeReal(relogin);
      return okResponse({ access_token: jwtExpiringIn(240 * HOUR), refresh_token: 'rt.two' });
    });
    const text = await ensureFreshCodexAuth(home, deps(fetchFn));
    expect(JSON.parse(text!)).toEqual(relogin);
    expect(readReal()).toEqual(relogin);
  });

  it('fails cleanly with a sign-in message when the refresh token is revoked', async () => {
    const before = login(-HOUR);
    writeReal(before);
    const fetchFn = vi
      .fn()
      .mockResolvedValue(new Response('{"error":"invalid_grant"}', { status: 400 }));
    await expect(ensureFreshCodexAuth(home, deps(fetchFn))).rejects.toThrow(
      /sign in to Codex again/,
    );
    expect(readReal()).toEqual(before);
  });

  it('fails on a network error when the token is about to expire', async () => {
    writeReal(login(5 * 60 * 1000));
    const fetchFn = vi.fn().mockRejectedValue(new Error('ECONNRESET'));
    await expect(ensureFreshCodexAuth(home, deps(fetchFn))).rejects.toBeInstanceOf(
      CodexTokenRefreshError,
    );
  });

  it('launches with the current token when a refresh fails but it is still valid', async () => {
    const before = login(3 * HOUR);
    writeReal(before);
    const fetchFn = vi.fn().mockResolvedValue(new Response('busy', { status: 503 }));
    const text = await ensureFreshCodexAuth(home, deps(fetchFn));
    expect(JSON.parse(text!)).toEqual(before);
  });

  it('does not refresh a nine-day-old login whose token still has a day left', async () => {
    const old = { ...login(24 * HOUR), last_refresh: new Date(NOW - 9 * 24 * HOUR).toISOString() };
    writeReal(old);
    const fetchFn = vi.fn();
    const text = await ensureFreshCodexAuth(home, deps(fetchFn));
    expect(fetchFn).not.toHaveBeenCalled();
    // The shadow built from it does not look stale to an age-based CLI rule.
    const shadow = JSON.parse(shadowAuthJson(text!, NOW));
    expect(shadow.last_refresh).toBe(new Date(NOW).toISOString());
    expect(readReal().last_refresh).toBe(old.last_refresh);
  });

  it('uses the login age when the access token carries no exp', async () => {
    const noExp = `${b64({ alg: 'RS256' })}.${b64({ sub: 'x' })}.c2ln`;
    const withLastRefresh = (iso: string): Record<string, unknown> => ({
      ...login(0),
      tokens: { ...(login(0).tokens as object), access_token: noExp },
      last_refresh: iso,
    });
    writeReal(withLastRefresh(new Date(NOW - 2 * 24 * HOUR).toISOString()));
    const fetchFn = vi
      .fn()
      .mockResolvedValue(okResponse({ access_token: noExp, refresh_token: 'rt.two' }));
    await ensureFreshCodexAuth(home, deps(fetchFn));
    expect(fetchFn).not.toHaveBeenCalled();
    writeReal(withLastRefresh(new Date(NOW - 8 * 24 * HOUR + HOUR).toISOString()));
    await ensureFreshCodexAuth(home, deps(fetchFn));
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(readReal().tokens.refresh_token).toBe('rt.two');
  });

  it('passes API-key logins through without a refresh', async () => {
    const apiKey = { auth_mode: 'apikey', OPENAI_API_KEY: 'sk-test' };
    writeReal(apiKey);
    const fetchFn = vi.fn();
    expect(JSON.parse((await ensureFreshCodexAuth(home, deps(fetchFn)))!)).toEqual(apiKey);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')(
    'refuses a FIFO in place of auth.json without blocking',
    async () => {
      expect(spawnSync('mkfifo', [authFile()]).status).toBe(0);
      await expect(ensureFreshCodexAuth(home, deps(vi.fn()))).rejects.toThrow(/could not be read/);
    },
    5000,
  );

  it('returns null with no login and refuses an unreadable one', async () => {
    expect(await ensureFreshCodexAuth(home, deps(vi.fn()))).toBeNull();
    fs.writeFileSync(authFile(), '{"tokens": ');
    await expect(ensureFreshCodexAuth(home, deps(vi.fn()))).rejects.toThrow(/could not be read/);
  });
});

describe('shadowAuthJson', () => {
  it('empties the refresh token and keeps the rest', () => {
    const real = login(240 * HOUR);
    const shadow = JSON.parse(shadowAuthJson(JSON.stringify(real), NOW));
    expect(shadow.tokens.refresh_token).toBe('');
    expect(shadow.tokens.access_token).toBe((real.tokens as any).access_token);
    expect(shadow.last_refresh).toBe(new Date(NOW).toISOString());
    expect(JSON.stringify(shadow)).not.toContain('rt.one');
  });

  it('leaves an API-key login as it is', () => {
    const apiKey = { auth_mode: 'apikey', OPENAI_API_KEY: 'sk-test' };
    expect(JSON.parse(shadowAuthJson(JSON.stringify(apiKey)))).toEqual(apiKey);
  });
});

describe('needsRefresh', () => {
  it('follows exp when present and the login age otherwise', () => {
    const m = 6 * HOUR;
    expect(needsRefresh(NOW + 7 * HOUR, '2000-01-01T00:00:00Z', NOW, m)).toBe(false);
    expect(needsRefresh(NOW + 5 * HOUR, new Date(NOW).toISOString(), NOW, m)).toBe(true);
    expect(needsRefresh(null, new Date(NOW - 24 * HOUR).toISOString(), NOW, m)).toBe(false);
    expect(needsRefresh(null, new Date(NOW - 8 * 24 * HOUR).toISOString(), NOW, m)).toBe(true);
    expect(needsRefresh(null, undefined, NOW, m)).toBe(true);
  });
});

describe('jwtExpiryMs', () => {
  it('reads exp, and null for anything that is not a JWT with one', () => {
    expect(jwtExpiryMs(jwtExpiringIn(HOUR))).toBe(NOW + HOUR);
    expect(jwtExpiryMs('rt.one')).toBeNull();
    expect(jwtExpiryMs(`${b64({})}.${b64({ sub: 'x' })}.s`)).toBeNull();
  });
});

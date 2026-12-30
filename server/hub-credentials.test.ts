/**
 * The inventory of what the Hub accepts as proof of who is calling, held against the
 * source: a kind of token, a header or a secret setting that is added elsewhere and
 * missing here fails, instead of reaching an app through the production edge.
 */
import './test/setup.js';
import { readFileSync, readdirSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import config from './config.js';
import { signAgentToken } from './finalize/runner-auth.js';
import {
  HUB_COOKIE_PREFIXES,
  HUB_CREDENTIAL_SHAPES,
  HUB_HEADER_PREFIXES,
  HUB_SECRET_SETTINGS,
  configuredHubSecrets,
  hubSecretFingerprints,
} from './hub-credentials.js';
import { signJwt } from './jwt.js';
import { generatePairingToken, pairingCookie } from './local-network.js';
import { issuePreviewCookieToken, mintPreviewTicket, previewCookieName } from './preview-auth.js';
import { ACCESS_COOKIE, PASSWORD_COOKIE } from './preview/pr-environment-share.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const sources = ['server', 'shared'].flatMap((top) =>
  (readdirSync(path.join(ROOT, top), { recursive: true }) as string[])
    .filter(
      (f) =>
        /\.ts$/.test(f) &&
        !/(^|\/)(node_modules|test|tests|preview-fixture|default-skills)\/|\.(test|testkit|openapi)\.ts$/.test(
          f,
        ) &&
        f !== 'hub-credentials.ts',
    )
    .map((f) => ({ file: `${top}/${f}`, text: readFileSync(path.join(ROOT, top, f), 'utf8') })),
);
/** Each match of the first group, with the files it is in. */
function inSource(pattern: RegExp): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  for (const { file, text } of sources) {
    // Comments may name what no longer exists.
    for (const line of text.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))) {
      for (const m of line.matchAll(pattern)) {
        found.set(m[1]!, (found.get(m[1]!) ?? new Set()).add(file));
      }
    }
  }
  return found;
}

const isCredential = (value: string): boolean =>
  HUB_CREDENTIAL_SHAPES.some((shape) => new RegExp(`^(?:${shape})$`).test(value));

describe('the shapes', () => {
  it('cover every token prefix in the source', () => {
    const body = 'A'.repeat(43);
    // Constants for prefixes of tokens, keys and tickets, and every literal like `ahub_`.
    const named = inSource(
      /\b[A-Z_]*(?:TOKEN|KEY|TICKET|SHARE|MEMBER|UNLOCK|SECRET)[A-Z_]*PREFIX\s*(?::\s*string\s*)?=\s*['"`]([a-z]+_[a-z_]*)['"`]/g,
    );
    const literal = inSource(/['"`](ah[a-z]+_)(?:['"`]|\$\{)/g);
    // A service's own, for calls the Hub makes.
    named.delete('ops_');
    const prefixes = new Map([...named, ...literal]);
    expect([...prefixes.keys()]).toEqual(
      expect.arrayContaining(['ahub_', 'ahlog_', 'ahhealth_', 'ahpair_', 'rum_', 'ahs_', 'aht_']),
    );
    const missing = [...prefixes].filter(([prefix]) => !isCredential(prefix + body));
    expect(
      missing.map(([prefix, files]) => `${prefix} in ${[...files].join(', ')}`),
      'Add the shape of these to HUB_CREDENTIAL_SHAPES, or name them `ah..._`.',
    ).toEqual([]);
  });

  it('match what the Hub really makes', () => {
    vi.stubEnv('FINALIZE_RUNNER_TOKEN_SECRET', 'secret');
    const ctx = { userId: 'u', role: 'Owner' } as never;
    for (const token of [
      signJwt('admin', 'secret', { claims: { role: 'Owner', uid: 'u' } }),
      signAgentToken({ agentId: 'a', orgScope: 'shared' }),
      generatePairingToken(),
      mintPreviewTicket('s', ctx),
      issuePreviewCookieToken('s', ctx),
    ]) {
      expect(isCredential(token), token).toBe(true);
    }
    vi.unstubAllEnvs();
  });

  it("leave an app's own alone", () => {
    const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    for (const own of [
      `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ role: 'Owner', uid: 'u' })}.${'A'.repeat(43)}`,
      `${part({ agentId: 'x' })}.${'A'.repeat(20)}`,
      `sk_live_${'A'.repeat(40)}`,
      'ahoy_visitor',
      'mine',
    ]) {
      expect(isCredential(own), own).toBe(false);
    }
  });
});

describe('the names', () => {
  it('cover every header and cookie that is the Hub’s own', () => {
    const headers = [...inSource(/['"`](x-(?:agent-?hub)[a-z-]*)['"`]/gi).keys()];
    expect(headers.map((h) => h.toLowerCase())).toEqual(
      expect.arrayContaining(['x-agenthub-log-token', 'x-agent-hub-pairing', 'x-agenthub-secret']),
    );
    for (const header of headers) {
      expect(
        HUB_HEADER_PREFIXES.some((p) => header.toLowerCase().startsWith(p)),
        header,
      ).toBe(true);
    }
    const cookies = [
      ...[ACCESS_COOKIE, PASSWORD_COOKIE, previewCookieName('s')],
      pairingCookie('t', true).split('=')[0]!,
      ...inSource(/COOKIE(?:_NAME|_PREFIX)?\s*=\s*['"`]([a-z_]+)['"`]/g).keys(),
    ];
    for (const cookie of cookies) {
      expect(
        HUB_COOKIE_PREFIXES.some((p) => cookie.startsWith(p)),
        cookie,
      ).toBe(true);
    }
  });
});

describe('the configured secrets', () => {
  const before = config.apiKey;
  const setKey = (value: unknown) =>
    Object.defineProperty(config, 'apiKey', { value, writable: true, configurable: true });
  beforeEach(() => setKey(null));
  afterEach(() => setKey(before));

  it('cover every secret setting in the source', () => {
    const notPresented: Record<string, string> = {
      AGENT_HUB_BG_TOKEN: 'marks the processes of a background shell',
      FINALIZE_JOB_KEY: 'a name',
      FINALIZE_MATRIX_KEY: 'a name',
      FINALIZE_RUNNER_FLEET_TOKEN_FILE: 'a path',
    };
    const settings = inSource(
      /\b((?:AGENT_HUB|FINALIZE|AHLOG)_(?:[A-Z0-9]+_)*(?:TOKEN|KEY|SECRET|PASSWORD)S?(?:_FILE|_SECRET)?)\b/g,
    );
    expect(settings.size).toBeGreaterThan(8);
    const missing = [...settings].filter(
      ([name]) =>
        !(name in notPresented) && !(HUB_SECRET_SETTINGS as readonly string[]).includes(name),
    );
    expect(
      missing.map(([name, files]) => `${name} in ${[...files].join(', ')}`),
      'Add these to HUB_SECRET_SETTINGS, or say above why nobody presents them to the Hub.',
    ).toEqual([]);
  });

  it('are the values of all of them, the key in config.json included', () => {
    setKey('  my own key  ');
    expect(
      configuredHubSecrets({
        FINALIZE_RUNNER_FLEET_TOKEN: 'fleet',
        FINALIZE_RUNNER_ORG_FLEET_TOKENS: '{"org-1":"one","org-2":"two"}',
        AGENT_HUB_PRODUCTION_POOL_TOKEN: 'pool',
        AGENT_HUB_PRODUCTION_EDGE_TOKEN: 'edge',
        AGENT_HUB_API_KEY: 'my own key',
        AHLOG_TOKEN: '',
      }).sort(),
    ).toEqual(['edge', 'fleet', 'my own key', 'one', 'pool', 'two']);
  });

  it('are given on as fingerprints that depend on the salt and hold nothing of them', () => {
    const [mark] = hubSecretFingerprints('salt', ['my own key']);
    expect(mark).toMatch(/^[0-9a-f]{6}$/);
    expect(hubSecretFingerprints('salt', ['my own key'])).toEqual([mark]);
    expect(hubSecretFingerprints('other', ['my own key'])).not.toEqual([mark]);
  });
});

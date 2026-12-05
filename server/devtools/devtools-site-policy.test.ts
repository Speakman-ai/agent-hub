import '../test/setup.js';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let TMP_DIR = '';
vi.mock('../config.js', async (orig) => {
  const actual = (await orig()) as { default: Record<string, unknown> };
  return {
    ...actual,
    default: new Proxy(actual.default, {
      get(target, prop) {
        if (prop === 'dataDir') return TMP_DIR;
        return Reflect.get(target, prop);
      },
    }),
  };
});

const { initOrgsDb, setOrgsDbPathForTests } = await import('../orgs.js');
const { createUser } = await import('../users-store.js');
const { __resetSecretCryptoForTests } = await import('../secret-crypto.js');
const profiles = await import('../browser-profiles-store.js');
const rules = await import('../approvals-store.js');
const ap = await import('../approval-requests.js');
const policy = await import('../browser-domain-policy.js');
const sp = await import('./devtools-site-policy.js');
const { DEVTOOLS_ACTION_KINDS } = await import('../../shared/utils/devtoolsTool.js');

import type { DevtoolsActionKind } from '../../shared/utils/devtoolsTool.js';
import type { HubSitePolicyClient } from './devtools-site-policy.js';

let alice: string;
let profileId: string;

beforeEach(() => {
  TMP_DIR = mkdtempSync(path.join(tmpdir(), 'devtools-site-policy-'));
  __resetSecretCryptoForTests();
  setOrgsDbPathForTests(path.join(TMP_DIR, 'orgs.db'));
  initOrgsDb();
  alice = createUser({ username: 'alice', passwordHash: 'x' }).id;
  profileId = profiles.getOrCreateBrowserProfile({
    userId: alice,
    agentId: 'agent-a',
    projectId: 'proj-1',
  }).id;
  policy.setBrowserDomainPolicy(profileId, 'blocked.example.com', 'block');
  policy.setBrowserDomainPolicy(profileId, 'ask.example.com', 'ask');
  policy.setBrowserDomainPolicy(profileId, 'allowed.example.com', 'allow');
  policy.setBrowserDomainPolicy(profileId, 'remembered.example.com', 'ask');
  for (const kind of DEVTOOLS_ACTION_KINDS) {
    rules.saveApprovalRule({
      profileId,
      userId: alice,
      domain: 'remembered.example.com',
      action: `devtools_${kind}`,
    });
  }
});

afterEach(() => {
  ap.__resetApprovalWaitersForTests();
});

type Outcome = 'run' | 'refuse' | 'ask';

/**
 * Run one check through the local gate and report what happened: it ran, it
 * was refused outright, or it raised an approval (which the short timeout
 * then denies).
 */
async function outcome(kind: DevtoolsActionKind, url: string): Promise<Outcome> {
  let asked = false;
  const gate = policy.createBrowserDomainGate(
    { sessionId: 's-1', ownerUserId: alice, agentId: 'agent-a', projectId: 'proj-1' },
    { timeoutMs: 5, onPending: () => (asked = true) },
  );
  const verdict = await sp.localDevtoolsSitePolicy(gate).authorize({
    kind,
    action: `devtools_${kind}`,
    url,
    description: 'Do the thing',
  });
  if (asked) return 'ask';
  return verdict.proceed ? 'run' : 'refuse';
}

const SITES = {
  loopback: 'http://127.0.0.1:5173/',
  localhostName: 'http://app.localhost:3000/',
  blocked: 'https://blocked.example.com/',
  blockedSubdomain: 'https://api.blocked.example.com/',
  ask: 'https://ask.example.com/',
  allowed: 'https://allowed.example.com/',
  unlisted: 'https://unlisted.example.org/',
  remembered: 'https://remembered.example.com/',
  noSite: 'about:blank',
} as const;

const TABLE: Record<DevtoolsActionKind, Record<keyof typeof SITES, Outcome>> = {
  read: {
    loopback: 'run',
    localhostName: 'run',
    blocked: 'refuse',
    blockedSubdomain: 'refuse',
    ask: 'run',
    allowed: 'run',
    unlisted: 'run',
    remembered: 'run',
    noSite: 'refuse',
  },
  read_sensitive: {
    loopback: 'run',
    localhostName: 'run',
    blocked: 'refuse',
    blockedSubdomain: 'refuse',
    ask: 'ask',
    allowed: 'run',
    unlisted: 'run',
    remembered: 'run',
    noSite: 'refuse',
  },
  // Loading a URL meets block rules only, like the cloud browser's navigate.
  navigate: {
    loopback: 'run',
    localhostName: 'run',
    blocked: 'refuse',
    blockedSubdomain: 'refuse',
    ask: 'run',
    allowed: 'run',
    unlisted: 'run',
    remembered: 'run',
    noSite: 'refuse',
  },
  // Clicks and typing pause on an ask site, like the cloud browser's click and type.
  input: {
    loopback: 'run',
    localhostName: 'run',
    blocked: 'refuse',
    blockedSubdomain: 'refuse',
    ask: 'ask',
    allowed: 'run',
    unlisted: 'run',
    remembered: 'run',
    noSite: 'refuse',
  },
  // A stored secret typed by a flow run asks like evaluate, unless the site is allowed.
  secret: {
    loopback: 'run',
    localhostName: 'run',
    blocked: 'refuse',
    blockedSubdomain: 'refuse',
    ask: 'ask',
    allowed: 'run',
    unlisted: 'ask',
    remembered: 'run',
    noSite: 'refuse',
  },
  evaluate: {
    loopback: 'run',
    localhostName: 'run',
    blocked: 'refuse',
    blockedSubdomain: 'refuse',
    ask: 'ask',
    allowed: 'run',
    unlisted: 'ask',
    remembered: 'run',
    noSite: 'refuse',
  },
  write_storage: {
    loopback: 'run',
    localhostName: 'run',
    blocked: 'refuse',
    blockedSubdomain: 'refuse',
    ask: 'ask',
    allowed: 'run',
    unlisted: 'ask',
    remembered: 'run',
    noSite: 'refuse',
  },
  intercept: {
    loopback: 'run',
    localhostName: 'run',
    blocked: 'refuse',
    blockedSubdomain: 'refuse',
    ask: 'ask',
    allowed: 'run',
    unlisted: 'ask',
    remembered: 'run',
    noSite: 'refuse',
  },
  pause: {
    loopback: 'run',
    localhostName: 'run',
    blocked: 'refuse',
    blockedSubdomain: 'refuse',
    ask: 'ask',
    allowed: 'run',
    unlisted: 'ask',
    remembered: 'run',
    noSite: 'refuse',
  },
};

describe('devtools site decision table', () => {
  for (const kind of DEVTOOLS_ACTION_KINDS) {
    for (const [site, url] of Object.entries(SITES)) {
      const want = TABLE[kind][site as keyof typeof SITES];
      it(`${kind} on ${site}: ${want}`, async () => {
        expect(await outcome(kind, url)).toBe(want);
      });
    }
  }

  it('a require rule asks even for a sensitive read on an allowed site', async () => {
    rules.saveApprovalRule({
      profileId,
      userId: alice,
      domain: 'allowed.example.com',
      action: 'devtools_read_sensitive',
      effect: 'require',
    });
    expect(await outcome('read_sensitive', SITES.allowed)).toBe('ask');
  });

  it('Always allow on an unlisted site lets the next control op run without asking', async () => {
    let approvalId: string | null = null;
    const gate = policy.createBrowserDomainGate(
      { sessionId: 's-1', ownerUserId: alice, agentId: 'agent-a', projectId: 'proj-1' },
      { onPending: (a) => (approvalId = a.id) },
    );
    const local = sp.localDevtoolsSitePolicy(gate);
    const check = {
      kind: 'evaluate' as const,
      action: 'devtools_evaluate',
      url: SITES.unlisted,
      description: 'Evaluate a script',
    };
    const first = local.authorize(check);
    await vi.waitFor(() => expect(approvalId).not.toBeNull());
    expect(ap.answerApprovalRequest(approvalId!, 'always_allow', alice).ok).toBe(true);
    expect((await first).proceed).toBe(true);
    expect(await outcome('evaluate', SITES.unlisted)).toBe('run');
    // The rule is for that op only, and a block on the site still wins.
    expect(await outcome('intercept', SITES.unlisted)).toBe('ask');
    policy.setBrowserDomainPolicy(profileId, 'unlisted.example.org', 'block');
    expect(await outcome('evaluate', SITES.unlisted)).toBe('refuse');
  });

  it('a require rule beats an Always allow rule on an unlisted site', async () => {
    rules.saveApprovalRule({
      profileId,
      userId: alice,
      domain: 'unlisted.example.org',
      action: 'devtools_pause',
    });
    expect(await outcome('pause', SITES.unlisted)).toBe('run');
    rules.saveApprovalRule({
      profileId,
      userId: alice,
      domain: 'unlisted.example.org',
      action: 'devtools_pause',
      effect: 'require',
    });
    expect(await outcome('pause', SITES.unlisted)).toBe('ask');
  });

  it('control kinds are refused, not run, when there is no owner to ask', async () => {
    const local = sp.localDevtoolsSitePolicy(undefined);
    const check = { action: 'devtools_x', url: SITES.unlisted, description: 'x' };
    expect((await local.authorize({ ...check, kind: 'read_sensitive' })).proceed).toBe(true);
    expect(await local.authorize({ ...check, kind: 'evaluate' })).toMatchObject({
      proceed: false,
      hostDetail: 'no_approver',
    });
  });

  it('classifies origins by literal host, as the browser host policy does', () => {
    expect(sp.classifyDevtoolsOrigin('http://[::1]:8080/')).toBe('loopback');
    expect(sp.classifyDevtoolsOrigin('http://localhost/')).toBe('loopback');
    expect(sp.classifyDevtoolsOrigin('https://127.10.0.1/')).toBe('loopback');
    // A public name is a site even if it might resolve to loopback.
    expect(sp.classifyDevtoolsOrigin('http://localtest.me/')).toBe('site');
    expect(sp.classifyDevtoolsOrigin('data:text/html,hi')).toBe('no_site');
  });
});

describe('the Hub policy of a desktop-run session', () => {
  const read = (url: string) => ({
    kind: 'read_sensitive' as const,
    action: 'devtools_storage',
    url,
    description: 'Read storage',
  });
  const client = (over: Partial<HubSitePolicyClient> = {}): HubSitePolicyClient => ({
    supported: () => true,
    lookup: vi.fn(async () => ({
      ok: true as const,
      entries: [
        { domain: 'example.com', policy: 'block' as const },
        { domain: 'docs.example.com', policy: 'allow' as const },
      ],
    })),
    authorize: vi.fn(async () => ({
      ok: true as const,
      result: { proceed: true as const, host: null },
    })),
    ...over,
  });

  it('blocks by the most specific entry, as the Hub does', async () => {
    const snap = await sp.hubDevtoolsSitePolicy('s-1', client()).snapshot();
    expect(snap.blockedBy('https://shop.example.com/')).toBe('example.com');
    expect(snap.blockedBy('https://docs.example.com/')).toBeNull();
    expect(snap.blockedBy('https://other.org/')).toBeNull();
    expect(snap.unavailable).toBeUndefined();
  });

  it('fails closed when the Hub cannot be reached, keeping loopback open', async () => {
    const down = client({
      lookup: async () => ({ ok: false as const, error: 'the Hub did not answer in time' }),
      authorize: async () => ({ ok: false as const, error: 'the connection to the Hub ended' }),
    });
    const hub = sp.hubDevtoolsSitePolicy('s-1', down);
    const snap = await hub.snapshot();
    expect(snap.unavailable).toContain('could not be reached');
    expect(await hub.authorize(read('https://shop.example.org/'))).toMatchObject({
      proceed: false,
      hostDetail: 'hub_unreachable',
    });
    expect((await hub.authorize(read('http://localhost:5173/'))).proceed).toBe(true);
    // No line to any Hub at all reads the same way.
    const none = sp.hubDevtoolsSitePolicy('s-1', null);
    expect((await none.snapshot()).unavailable).toBe(sp.HUB_UNREACHABLE_REASON);
  });

  it('refuses with an update message when the Hub is too old, never asking it', async () => {
    const old = client({ supported: () => false });
    const hub = sp.hubDevtoolsSitePolicy('s-1', old);
    expect((await hub.snapshot()).unavailable).toBe(sp.HUB_TOO_OLD_REASON);
    const out = await hub.authorize(read('https://shop.example.org/'));
    expect(out).toMatchObject({ proceed: false, hostDetail: 'hub_too_old' });
    expect(!out.proceed && out.markdown).toContain('Update the Hub');
    expect(old.lookup).not.toHaveBeenCalled();
    expect(old.authorize).not.toHaveBeenCalled();
  });

  it('picks the Hub for a desktop-run session and the local gate otherwise', async () => {
    const hubClient = client();
    const localGate = vi.fn(() => undefined);
    const cloud = sp.devtoolsSitePolicyFor({
      sessionId: 's-1',
      cloudRun: true,
      hub: hubClient,
      localGate,
    });
    await cloud.authorize(read('https://shop.example.org/'));
    expect(hubClient.authorize).toHaveBeenCalled();
    expect(localGate).not.toHaveBeenCalled();
    sp.devtoolsSitePolicyFor({ sessionId: 's-1', cloudRun: false, hub: hubClient, localGate });
    expect(localGate).toHaveBeenCalledTimes(1);
  });
});

import '../test/setup.js';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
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
        if (prop === 'apiKey') return null;
        return Reflect.get(target, prop);
      },
    }),
  };
});

const { initOrgsDb, setOrgsDbPathForTests } = await import('../orgs.js');
const { createUser } = await import('../users-store.js');
const { __resetSecretCryptoForTests } = await import('../secret-crypto.js');
const profiles = await import('../browser-profiles-store.js');
const policy = await import('../browser-domain-policy.js');
const ap = await import('../approval-requests.js');
const store = await import('../approvals-store.js');
const { default: createApprovalsRoutes } = await import('../routes/approvals.js');
const { DesktopRunnerRegistry } = await import('./registry.js');
const { createDesktopSitePolicyHub } = await import('./hub-site-policy.js');
const { createLocalRunnerHost, DESKTOP_RUNNER_IPC_IN } = await import('./local-host.js');
const { clearDesktopRunnerSystemPrompt, setDesktopRunnerSystemPrompt } =
  await import('./turn-context.js');
const { runDevtoolsReActStep } = await import('../devtools/devtools-react.js');
const { hubDevtoolsSitePolicy } = await import('../devtools/devtools-site-policy.js');
const {
  DESKTOP_RUNNER_IPC_OUT,
  SITE_POLICY_MAX_ENTRIES,
  parseHubToRunnerFrame,
  parseRunnerToHubFrame,
} = await import('../../shared/utils/desktopRunnerProtocol.js');
const { parseDevtoolsAction } = await import('../../shared/utils/devtoolsTool.js');

import type { LocalRunnerHostDeps } from './local-host.js';
import type { DevtoolsSiteCheck, HubSitePolicyClient } from '../devtools/devtools-site-policy.js';
import type {
  DevtoolsAction,
  DevtoolsResult,
  DevtoolsTabInfo,
} from '../../shared/utils/devtoolsTool.js';
import type { RunnerToHubFrame } from '../../shared/utils/desktopRunnerProtocol.js';

const HUB = 'https://hub.example.com';
const MACHINE = 'mac-1';
const SESSION = 'cloud-s1';
const AGENT = 'cloud-proj-dev';
const SHOP = 'https://shop.example.com/cart';
const EVIL = 'https://evil.example.com/';
const LOCAL = 'http://localhost:5173/';

let alice: string;
let profileId: string;

beforeEach(() => {
  TMP_DIR = mkdtempSync(path.join(tmpdir(), 'site-policy-hub-'));
  __resetSecretCryptoForTests();
  setOrgsDbPathForTests(path.join(TMP_DIR, 'orgs.db'));
  initOrgsDb();
  alice = createUser({ username: 'alice', passwordHash: 'x' }).id;
  profileId = profiles.getOrCreateBrowserProfile({
    userId: alice,
    agentId: AGENT,
    projectId: 'cloud-proj',
  }).id;
  policy.setBrowserDomainPolicy(profileId, 'evil.example.com', 'block');
  policy.setBrowserDomainPolicy(profileId, 'shop.example.com', 'ask');
});

afterEach(() => {
  ap.__resetApprovalWaitersForTests();
  clearDesktopRunnerSystemPrompt(SESSION);
});

const action = (raw: Record<string, unknown>): DevtoolsAction => {
  const r = parseDevtoolsAction(raw);
  if (!r.ok) throw new Error(r.detail);
  return r.action;
};

function tab(url: string): DevtoolsTabInfo {
  return {
    id: 1,
    url,
    title: 'Page',
    active: true,
    loading: false,
    capture: { state: 'recording', since: 0 },
  };
}

/** A fake Electron debug browser with one tab on `url`. */
function fakeDrive(url: string) {
  const t = tab(url);
  return vi.fn(async (_s: string, a: { op: string }): Promise<DevtoolsResult> => {
    if (a.op === 'tabs') return { ok: true, tab: t, data: { op: 'tabs', tabs: [t] } };
    if (a.op === 'storage') {
      return {
        ok: true,
        tab: t,
        data: {
          op: 'storage',
          origin: new URL(url).origin,
          masked: true,
          cookies: [],
          local: [{ key: 'cart', value: 'three-items', chars: 11 }],
          indexeddb: [],
          totals: { cookies: 0, local: 1, indexeddb: 0 },
        },
      } as DevtoolsResult;
    }
    if (a.op === 'console') {
      return {
        ok: true,
        tab: t,
        data: { op: 'console', records: [], total: 0, dropped: 0, lastId: 0 },
      } as DevtoolsResult;
    }
    return { ok: false, op: a.op, code: 'failed', error: 'unused' } as DevtoolsResult;
  });
}

/**
 * The machine's local server and a Hub wired through a real registry. Frames
 * cross in both directions through the protocol parsers. `whileTurn` runs
 * inside the turn's chat, as a ReAct step of that turn would.
 */
function wire(opts: { hubAnswers?: boolean; timeoutMs?: number } = {}) {
  const registry = new DesktopRunnerRegistry();
  const events: Record<string, unknown>[] = [];
  const audit = vi.fn();
  const hub =
    opts.hubAnswers === false
      ? null
      : createDesktopSitePolicyHub({
          registry,
          getSession: (id) =>
            id === SESSION
              ? {
                  id,
                  agent_id: AGENT,
                  runner_kind: 'desktop',
                  runner_machine_id: MACHINE,
                  runner_machine_name: 'Ana Mac',
                  deleted_at: null,
                  name: 'Fix checkout',
                }
              : undefined,
          ownerOf: () => alice,
          agentOf: () => ({ name: 'Dev', projectId: 'cloud-proj' }),
          broadcast: (d) => events.push(d),
          audit,
          ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
          logger: { warn: () => {} },
        });
  const up: RunnerToHubFrame[] = [];
  const ref: { host?: ReturnType<typeof createLocalRunnerHost> } = {};
  let whileTurn: (client: HubSitePolicyClient) => Promise<void> = async () => {};
  const sessions = new Map<string, Record<string, unknown>>();
  const registration = registry.register(
    {
      userId: alice,
      machineId: MACHINE,
      machineName: 'Ana Mac',
      appVersion: '1.0.0',
      folders: [{ remoteProjectId: 'cloud-proj', folderName: 'app' }],
    },
    {
      send: (frame) => {
        const parsed = parseHubToRunnerFrame(JSON.stringify(frame));
        if (!parsed.ok) throw new Error(parsed.error);
        queueMicrotask(() =>
          ref.host!.handleMessage({
            type: DESKTOP_RUNNER_IPC_IN,
            hubUrl: HUB,
            hubId: 'h',
            frame: parsed.frame,
          }),
        );
        return true;
      },
      close: () => {},
    },
  );
  const deps = {
    getProjects: () => [
      {
        id: 'local-proj',
        cwd: TMP_DIR,
        agents: [{ id: 'local-proj-dev', role: 'dev', engine: 'claude-code' }],
        remoteLink: { hubId: 'h', hubUrl: HUB, projectId: 'cloud-proj' },
      },
    ],
    getSession: (id: string) => sessions.get(id),
    createSession: ({ id, agentId, engine, model }: Record<string, string>) => {
      sessions.set(id, { id, agent_id: agentId, engine, model });
    },
    setSessionEngine: () => {},
    setEngineSessionId: () => {},
    isKnownEngine: () => true,
    defaultModel: () => 'm',
    handleChat: vi.fn(async () => {
      await whileTurn(ref.host!.sitePolicy);
    }),
    handleCancel: vi.fn(),
    isSessionBusy: () => false,
    addBroadcastTap: () => () => {},
    setSystemPrompt: setDesktopRunnerSystemPrompt,
    clearSystemPrompt: clearDesktopRunnerSystemPrompt,
    ptyHost: { attach: vi.fn(), get: vi.fn() },
    send: (msg: { type: string; frame?: unknown }) => {
      if (msg.type !== DESKTOP_RUNNER_IPC_OUT) return;
      const parsed = parseRunnerToHubFrame(JSON.stringify(msg.frame));
      if (!parsed.ok) throw new Error(parsed.error);
      up.push(parsed.frame);
      registration.handleFrame(parsed.frame);
    },
    siteApprovalCancelPollMs: 5,
    idlePollMs: 1,
    idleChecks: 2,
    logger: { warn: () => {} },
  } as unknown as LocalRunnerHostDeps;
  const host = createLocalRunnerHost(deps);
  ref.host = host;

  /** Run `body` inside a turn of the session and wait for the turn to end. */
  async function inTurn<T>(body: (client: HubSitePolicyClient) => Promise<T>): Promise<T> {
    let settle!: (v: Promise<T>) => void;
    const result = new Promise<T>((resolve) => {
      settle = resolve;
    });
    whileTurn = async (client) => {
      const r = body(client);
      settle(r);
      await r.catch(() => {});
    };
    const turn = registry.sendTurn(alice, MACHINE, {
      sessionId: SESSION,
      remoteProjectId: 'cloud-proj',
      agentId: AGENT,
      agentRole: 'dev',
      engine: 'claude-code',
      model: null,
      message: 'look at the page',
      systemPrompt: 'PROMPT',
    });
    // A machine that disconnects mid-turn fails the turn; the body still answers.
    await turn.done.catch(() => {});
    return result;
  }

  async function devtools(url: string, raw: Record<string, unknown>, isCancelled?: () => boolean) {
    return inTurn((client) =>
      runDevtoolsReActStep(SESSION, action(raw), {
        context: { drive: fakeDrive(url) },
        sitePolicy: hubDevtoolsSitePolicy(SESSION, client, { isCancelled }),
        audit: vi.fn(),
      }),
    );
  }

  /** Resolves with the approval the Hub raised, once it is broadcast. */
  async function raised(): Promise<{
    id: string;
    action: string;
    target: string;
    details: string;
  }> {
    await vi.waitFor(() =>
      expect(events.some((e) => e.type === ap.APPROVAL_REQUESTED_EVENT)).toBe(true),
    );
    const ev = events.filter((e) => e.type === ap.APPROVAL_REQUESTED_EVENT).at(-1)!;
    return ev.approval as { id: string; action: string; target: string; details: string };
  }

  return { registry, registration, host, hub, events, audit, up, inTurn, devtools, raised };
}

describe('devtools site policy for a desktop-run session, from its Hub', () => {
  it('tells the machine on each turn that the Hub answers site policy requests', async () => {
    const t = wire();
    expect(await t.inTurn(async (client) => client.supported(SESSION))).toBe(true);
    const old = wire({ hubAnswers: false });
    expect(await old.inTurn(async (client) => client.supported(SESSION))).toBe(false);
  });

  it("refuses every op on a site the owner's Hub profile blocks", async () => {
    const t = wire();
    for (const op of ['console', 'dom', 'storage', 'screenshot', 'accessibility']) {
      const out = await t.devtools(EVIL, op === 'dom' ? { op, selector: 'body' } : { op });
      expect(out, op).toMatchObject({ hostExit: 1, hostDetail: 'blocked_domain' });
    }
    // Refused from the policy entries alone: nothing waited on a person.
    expect(t.events).toEqual([]);
    expect(t.up.filter((f) => f.type === 'site-policy').length).toBeGreaterThanOrEqual(5);
  });

  it('applies a block rule set on the Hub to the next op', async () => {
    const t = wire();
    expect((await t.devtools('https://news.example.org/', { op: 'console' })).hostExit).toBe(0);
    policy.setBrowserDomainPolicy(profileId, 'news.example.org', 'block');
    expect(await t.devtools('https://news.example.org/', { op: 'console' })).toMatchObject({
      hostExit: 1,
      hostDetail: 'blocked_domain',
    });
  });

  it('raises a storage read on an ask site on the Hub and reads once allowed', async () => {
    const t = wire();
    const pending = t.devtools(SHOP, { op: 'storage' });
    const approval = await t.raised();
    expect(approval).toMatchObject({ action: 'devtools_storage' });
    expect(approval.details).toContain('Read cookies and storage of https://shop.example.com');
    expect(ap.answerApprovalRequest(approval.id, 'allow_once', alice).ok).toBe(true);
    const out = await pending;
    expect(out.hostExit).toBe(0);
    expect(out.markdown).toContain('cart');
    expect(t.audit).toHaveBeenCalledWith(
      expect.objectContaining({ op: 'devtools:read_sensitive', ok: true, chatSessionId: SESSION }),
    );
  });

  it('refuses a storage read the person denies, and says so', async () => {
    const t = wire();
    const pending = t.devtools(SHOP, { op: 'storage' });
    const approval = await t.raised();
    ap.answerApprovalRequest(approval.id, 'deny', alice);
    const out = await pending;
    expect(out).toMatchObject({ hostExit: 1, hostDetail: 'approval_deny' });
    expect(out.markdown).toContain('the human denied it');
    expect(out.markdown).not.toContain('three-items');
    expect(out.haltRemaining).toBeTruthy();
    expect(t.audit).toHaveBeenCalledWith(
      expect.objectContaining({ ok: false, detail: 'desktop:approval_deny' }),
    );
  });

  it('refuses when nobody answers before the timeout', async () => {
    const t = wire({ timeoutMs: 30 });
    const out = await t.devtools(SHOP, { op: 'storage' });
    expect(out).toMatchObject({ hostExit: 1, hostDetail: 'approval_timeout' });
    expect(out.markdown).toContain('nobody answered');
  });

  it('remembers Always allow on the Hub: the next read does not ask', async () => {
    const t = wire();
    const first = t.devtools(SHOP, { op: 'storage' });
    ap.answerApprovalRequest((await t.raised()).id, 'always_allow', alice);
    expect((await first).hostExit).toBe(0);
    expect(
      store.findApprovalRule({ profileId, domain: 'shop.example.com', action: 'devtools_storage' }),
    ).toMatchObject({ effect: 'allow' });
    const before = t.events.length;
    const second = await t.devtools(SHOP, { op: 'storage' });
    expect(second.hostExit).toBe(0);
    expect(t.events.length).toBe(before);
  });

  it('closes the approval on the Hub when the turn stops on the machine', async () => {
    const t = wire();
    let stopped = false;
    const pending = t.devtools(SHOP, { op: 'storage' }, () => stopped);
    const approval = await t.raised();
    stopped = true;
    const out = await pending;
    expect(out).toMatchObject({ hostExit: 1, hostDetail: 'cancelled' });
    expect(t.up.some((f) => f.type === 'site-approval-cancel')).toBe(true);
    await vi.waitFor(() => expect(store.getApprovalRequest(approval.id)?.status).toBe('cancelled'));
  });

  it('closes the approval on the Hub when the machine disconnects', async () => {
    const t = wire();
    const check: DevtoolsSiteCheck = {
      kind: 'read_sensitive',
      action: 'devtools_storage',
      url: SHOP,
      description: 'Read storage',
    };
    const pending = t.inTurn(async (client) => {
      const answer = client.authorize(SESSION, check);
      const approval = await t.raised();
      t.registration.unregister();
      await vi.waitFor(() =>
        expect(store.getApprovalRequest(approval.id)?.status).toBe('cancelled'),
      );
      t.host.handleMessage({ type: 'agenthub:desktop-runner:hub-closed', hubUrl: HUB });
      return answer;
    });
    await expect(pending).resolves.toMatchObject({ ok: false });
  });

  it('refuses an agent that tries to answer the approval through the API', async () => {
    const t = wire();
    const pending = t.devtools(SHOP, { op: 'storage' });
    const approval = await t.raised();
    const app = express();
    app.use(express.json());
    app.use((req: Request, _res: Response, next: NextFunction) => {
      const r = req as unknown as Record<string, unknown>;
      r.authUserId = alice;
      r.authViaApiKey = true;
      next();
    });
    app.use(createApprovalsRoutes());
    await request(app)
      .post(`/api/me/approvals/${approval.id}/answer`)
      .send({ decision: 'allow_once' })
      .expect(403);
    expect(store.getApprovalRequest(approval.id)?.status).toBe('pending');
    ap.answerApprovalRequest(approval.id, 'deny', alice);
    expect((await pending).hostExit).toBe(1);
  });

  it('refuses reads off loopback when the Hub is too old to answer, and keeps loopback open', async () => {
    const t = wire({ hubAnswers: false });
    const shop = await t.devtools(SHOP, { op: 'console' });
    expect(shop).toMatchObject({ hostExit: 1, hostDetail: 'hub_policy_unavailable' });
    expect(shop.markdown).toContain('too old');
    expect(t.up.some((f) => f.type.startsWith('site-'))).toBe(false);
    expect((await t.devtools(LOCAL, { op: 'storage' })).hostExit).toBe(0);
  });

  it('refuses rather than sends a partial policy when the profile has too many rules', async () => {
    // Sorted by domain, the block rule on zzz.example.com would fall past any cutoff.
    for (let i = 0; i < SITE_POLICY_MAX_ENTRIES; i++) {
      policy.setBrowserDomainPolicy(profileId, `site${i}.example.net`, 'allow');
    }
    policy.setBrowserDomainPolicy(profileId, 'zzz.example.com', 'block');
    const t = wire();
    const out = await t.devtools('https://zzz.example.com/', { op: 'console' });
    expect(out).toMatchObject({ hostExit: 1, hostDetail: 'hub_policy_unavailable' });
    expect(out.markdown).toContain('more than the');
    // Loopback stays readable.
    expect((await t.devtools(LOCAL, { op: 'console' })).hostExit).toBe(0);
  });

  it('only answers for sessions that run on the asking machine for its user', async () => {
    const t = wire();
    const reply = await t.inTurn(async (client) =>
      client.authorize('someone-else', {
        kind: 'read_sensitive',
        action: 'devtools_storage',
        url: SHOP,
        description: 'Read storage',
      }),
    );
    expect(reply.ok).toBe(false);
  });
});

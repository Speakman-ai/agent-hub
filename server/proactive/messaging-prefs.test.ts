/**
 * "Don't message me about this again": scoped messaging preferences. A
 * scoped preference blocks one subject of a kind, a kind-wide one every
 * subject, old kind-only rows migrate as kind-wide, the hub prompt lists the
 * labels, and the assistant can save one from chat. No CLI: the model is an
 * injected classify stub.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';
import { tmpdir } from 'os';
import { mkdtempSync } from 'fs';
import path from 'path';
import type { AppConfig, RouteDeps, Stmts } from '../types.js';
import {
  DEFAULT_PROACTIVE_PREFS,
  normalizeProactivePrefs,
} from '../../shared/utils/serverAgentProactive.js';
import type { ProactiveFact } from './facts.js';

const { initOrgsDb, setOrgsDbPathForTests } = await import('../orgs.js');
const { createUser } = await import('../users-store.js');
const { initDb, getStmts, getDb } = await import('../db.js');
const check = await import('./check.js');
const store = await import('./offers-store.js');
const { subjectScopeOf } = await import('./subject-scope.js');
const prefsPrompt = await import('./messaging-prefs-prompt.js');
const { buildHubModePreamble } = await import('../hub-mode-prompt.js');
const { default: createRoutes } = await import('../routes/me-server-agent-offers.js');

let userId = '';
const NOW = new Date('2026-11-27T12:00:00Z');

function deployFact(env: string, run: string): ProactiveFact {
  return {
    id: `deploy_failed:${run}`,
    kind: 'deploy_failed',
    fingerprint: '',
    summary: `Deploy to ${env} in Shop failed`,
    detail: { environment: env, ref: 'abc', project: 'Shop' },
    target: { projectId: 'shop', deploymentId: run },
  };
}

function deps(facts: () => ProactiveFact[]) {
  const classify = vi.fn(async (_u: string, fs: ProactiveFact[]) =>
    fs.map((_, i) => ({
      fact: `f${i + 1}`,
      title: `Fix ${i + 1}`,
      reason: 'it broke',
      action: 'look',
      urgency: 'normal' as const,
    })),
  );
  return {
    classify,
    deps: {
      config: {} as AppConfig,
      stmts: getStmts() as Stmts,
      broadcast: vi.fn(),
      getProjects: () => [],
      collectors: { infra: () => facts() },
      classify,
      now: () => NOW,
    },
  };
}

const prefs = () =>
  normalizeProactivePrefs({
    ...DEFAULT_PROACTIVE_PREFS,
    enabled: true,
    maxOffersPerDay: 20,
    quietHours: { enabled: false, start: '22:00', end: '08:00' },
  });

function mount(authUserId: string) {
  const broadcast = vi.fn();
  const app: Express = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    Object.assign(req, { authUserId, authUser: 'x', authRole: 'User' });
    next();
  });
  app.use(
    createRoutes({
      stmts: getStmts(),
      config: { dataDir: tmpdir() } as unknown as AppConfig,
      broadcast,
      handleChat: vi.fn(async () => undefined),
      activeProcesses: new Map(),
      getProjects: () => [],
      findAgent: () => null,
    } as unknown as RouteDeps),
  );
  return { app, broadcast };
}

function insertDeploy(env: string, run: string) {
  const f = deployFact(env, run);
  return store.insertOffer({
    userId,
    dedupeKey: f.id,
    kind: f.kind,
    title: `Deploy to ${env} failed`,
    reason: 'red',
    action: 'look',
    urgency: 'normal',
    source: 'scheduled',
    target: f.target,
    fact: { summary: f.summary, detail: f.detail },
    // Real time: the routes expire overdue offers before acting.
    now: new Date(),
  });
}

beforeEach(() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'msg-prefs-'));
  initDb(dir);
  setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
  initOrgsDb();
  userId = createUser({
    username: `mp-${Math.random().toString(36).slice(2)}`,
    passwordHash: 'x',
  }).id;
});

describe('subject scope', () => {
  it('scopes a deploy failure to its project and environment, with a readable label', () => {
    expect(subjectScopeOf(deployFact('staging', 'r1'))).toEqual({
      scope: 'deploy:shop:staging',
      label: 'Deploy failures on staging in Shop',
    });
  });

  it('keeps two long environment names that share a prefix as different scopes', () => {
    const prefix = 'preview-'.repeat(10);
    const a = subjectScopeOf(deployFact(`${prefix}alpha`, 'r1'))!;
    const b = subjectScopeOf(deployFact(`${prefix}beta`, 'r2'))!;
    expect(a.scope).toBe(`deploy:shop:${prefix}alpha`);
    expect(a.scope).not.toBe(b.scope);
    // The label is still clipped for display.
    expect(a.label.length).toBeLessThan(100);
  });

  it('a scoped preference on one long environment does not block its look-alike', async () => {
    const prefix = 'preview-'.repeat(10);
    const scope = subjectScopeOf(deployFact(`${prefix}alpha`, 'r1'))!;
    store.addSuppression(userId, { kind: 'deploy_failed', scope: scope.scope }, NOW);
    const t = deps(() => [deployFact(`${prefix}alpha`, 'r1'), deployFact(`${prefix}beta`, 'r2')]);
    const res = await check.runProactiveCheck(userId, prefs(), t.deps, { source: 'scheduled' });
    expect(res.offers.map((o) => o.dedupeKey)).toEqual(['deploy_failed:r2']);
  });

  it('scopes email to the sender address, not the display name', () => {
    const scope = subjectScopeOf({
      kind: 'email_reply',
      target: { threadId: 't1', accountId: 'acc' },
      detail: { from: 'Ana "the boss" <Ana@Example.com>' },
      summary: '',
    });
    expect(scope).toEqual({
      scope: 'sender:ana@example.com',
      label: 'Emails from ana@example.com',
    });
  });
});

describe('scoped and kind-wide preferences in the check', () => {
  it('a scoped preference blocks only that subject', async () => {
    const t = deps(() => [deployFact('staging', 'r1'), deployFact('prod', 'r2')]);
    const first = await check.runProactiveCheck(userId, prefs(), t.deps, { source: 'scheduled' });
    expect(first.offers).toHaveLength(2);
    const staging = first.offers.find((o) => o.dedupeKey === 'deploy_failed:r1')!;

    const { suppression, retired } = store.addSuppression(
      userId,
      { kind: 'deploy_failed', scope: 'deploy:shop:staging', label: 'Deploy failures on staging' },
      NOW,
    );
    expect(suppression).toMatchObject({ kind: 'deploy_failed', scope: 'deploy:shop:staging' });
    expect(retired.map((o) => o.id)).toEqual([staging.id]);
    expect(store.listOffers(userId).map((o) => o.dedupeKey)).toEqual(['deploy_failed:r2']);

    // New runs: staging is never offered again, prod still is.
    const t2 = deps(() => [deployFact('staging', 'r3'), deployFact('prod', 'r4')]);
    const next = await check.runProactiveCheck(userId, prefs(), t2.deps, { source: 'scheduled' });
    expect(next.offers.map((o) => o.dedupeKey)).toEqual(['deploy_failed:r4']);
  });

  it('a kind-wide preference still blocks every subject', async () => {
    store.addSuppression(userId, { kind: 'deploy_failed', scope: null }, NOW);
    const t = deps(() => [deployFact('staging', 'r1'), deployFact('prod', 'r2')]);
    const res = await check.runProactiveCheck(userId, prefs(), t.deps, { source: 'scheduled' });
    expect(res.status).toBe('empty');
    expect(t.classify).not.toHaveBeenCalled();
  });

  it('an accept whose dispatch fails after a scoped preference retires it as suppressed', () => {
    const offer = insertDeploy('staging', 'r1');
    store.transitionOffer(userId, offer.id, 'accepted', NOW);
    store.addSuppression(userId, { kind: 'deploy_failed', scope: 'deploy:shop:staging' }, NOW);
    expect(store.reopenAcceptedOffer(userId, offer.id, NOW)?.status).toBe('suppressed');
    const other = insertDeploy('prod', 'r2');
    store.transitionOffer(userId, other.id, 'accepted', NOW);
    expect(store.reopenAcceptedOffer(userId, other.id, NOW)?.status).toBe('open');
  });
});

describe('migration of kind-only rows', () => {
  it('keeps old rules as kind-wide and backfills offer scopes', () => {
    const d = getDb();
    d.exec(`
      CREATE TABLE server_agent_offer_suppressions (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL,
        created_at TEXT NOT NULL, UNIQUE(user_id, kind)
      );
      CREATE TABLE server_agent_offers (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, dedupe_key TEXT NOT NULL, kind TEXT NOT NULL,
        area TEXT NOT NULL, title TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '',
        action TEXT NOT NULL DEFAULT '', urgency TEXT NOT NULL DEFAULT 'normal',
        status TEXT NOT NULL DEFAULT 'open', source TEXT NOT NULL DEFAULT 'scheduled',
        target_json TEXT NOT NULL DEFAULT '{}', fact_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, expires_at TEXT,
        snoozed_until TEXT, acted_at TEXT, action_session_id TEXT
      );
    `);
    d.prepare(
      `INSERT INTO server_agent_offer_suppressions (id, user_id, kind, created_at)
       VALUES ('old-1', ?, 'ci_failed', '2026-01-01T00:00:00Z')`,
    ).run(userId);
    d.prepare(
      `INSERT INTO server_agent_offers (id, user_id, dedupe_key, kind, area, title, target_json,
         fact_json, created_at, updated_at)
       VALUES ('o1', ?, 'deploy_failed:r1', 'deploy_failed', 'infra', 'Deploy', ?, ?, ?, ?)`,
    ).run(
      userId,
      JSON.stringify({ projectId: 'shop', deploymentId: 'r1' }),
      JSON.stringify({ detail: { environment: 'staging' } }),
      NOW.toISOString(),
      NOW.toISOString(),
    );

    expect(store.listSuppressions(userId)).toEqual([
      {
        id: 'old-1',
        kind: 'ci_failed',
        scope: null,
        label: 'Failed CI on your PRs',
        createdAt: '2026-01-01T00:00:00Z',
      },
    ]);
    // The old UNIQUE(user_id, kind) is gone: a scoped rule can sit beside it.
    store.addSuppression(userId, { kind: 'ci_failed', scope: 'project:shop' }, NOW);
    expect(store.listSuppressions(userId)).toHaveLength(2);
    const scope = d.prepare('SELECT subject_scope FROM server_agent_offers WHERE id = ?').get('o1');
    expect(scope).toEqual({ subject_scope: 'deploy:shop:staging' });
  });
});

describe('preferences in the hub prompt', () => {
  it('lists the saved labels in every channel preamble', () => {
    store.addSuppression(
      userId,
      { kind: 'deploy_failed', scope: 'deploy:shop:staging', label: 'Deploy failures on staging' },
      NOW,
    );
    store.addSuppression(userId, { kind: null, label: 'The quarterly report' }, NOW);
    const labels = prefsPrompt.messagingPreferenceLabels(userId);
    expect(labels).toEqual(['The quarterly report', 'Deploy failures on staging']);
    for (const channel of [null, { name: 'Ops', focus: 'deploys' }]) {
      const preamble = buildHubModePreamble({ messagingPreferences: labels, channel });
      expect(preamble).toContain('- Deploy failures on staging');
      expect(preamble).toContain('- The quarterly report');
      expect(preamble).toContain('/api/me/server-agent/suppressions');
    }
  });

  it('tells a resumed session once when the list changes', () => {
    const sid = 'hub-session-1';
    expect(
      prefsPrompt.messagingPrefsContextForTurn(sid, userId, { newEngineSession: false }),
    ).toEqual({ notice: '', digest: null });

    store.addSuppression(userId, { kind: null, label: 'Standups' }, NOW);
    const changed = prefsPrompt.messagingPrefsContextForTurn(sid, userId, {
      newEngineSession: false,
    });
    expect(changed.notice).toContain('- Standups');
    prefsPrompt.markMessagingPrefsSeen(sid, changed.digest!);
    expect(
      prefsPrompt.messagingPrefsContextForTurn(sid, userId, { newEngineSession: false }).notice,
    ).toBe('');

    // A new engine session reads the preamble: no notice, but the digest is recorded.
    const fresh = prefsPrompt.messagingPrefsContextForTurn('hub-session-2', userId, {
      newEngineSession: true,
    });
    expect(fresh.notice).toBe('');
    expect(fresh.digest).toBe(changed.digest);
  });
});

describe('routes', () => {
  it('"never" saves this subject with a label; "never_kind" keeps the kind-wide rule', async () => {
    const staging = insertDeploy('staging', 'r1');
    const prod = insertDeploy('prod', 'r2');
    const { app, broadcast } = mount(userId);
    const res = await request(app)
      .post(`/api/me/server-agent/offers/${staging.id}/act`)
      .send({ action: 'never' })
      .expect(200);
    expect(res.body.suppression).toMatchObject({
      kind: 'deploy_failed',
      scope: 'deploy:shop:staging',
      label: 'Deploy failures on staging in Shop',
    });
    expect(res.body.offer.status).toBe('suppressed');
    expect(res.body.retiredOfferIds).toEqual([staging.id]);
    expect(store.getOffer(userId, prod.id)?.status).toBe('open');
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({ offer: expect.objectContaining({ id: staging.id }) }),
    );

    const kindWide = await request(app)
      .post(`/api/me/server-agent/offers/${prod.id}/act`)
      .send({ action: 'never_kind' })
      .expect(200);
    expect(kindWide.body.suppression).toMatchObject({
      kind: 'deploy_failed',
      scope: null,
      label: 'Failed deploys',
    });

    const list = await request(app).get('/api/me/server-agent/suppressions').expect(200);
    expect(list.body.suppressions.map((s: { scope: string | null }) => s.scope)).toEqual([
      null,
      'deploy:shop:staging',
    ]);
    await request(app)
      .delete(`/api/me/server-agent/suppressions/${res.body.suppression.id}`)
      .expect(200);
    const after = await request(app).get('/api/me/server-agent/suppressions').expect(200);
    expect(after.body.suppressions).toHaveLength(1);
  });

  it('saves a preference from chat: free text, by offer, and rejects an empty body', async () => {
    const { app } = mount(userId);
    const free = await request(app)
      .post('/api/me/server-agent/suppressions')
      .send({ label: 'Anything about the Q3 offsite' })
      .expect(200);
    expect(free.body.suppression).toMatchObject({
      kind: null,
      scope: null,
      label: 'Anything about the Q3 offsite',
    });
    // Same text again returns the same preference.
    const again = await request(app)
      .post('/api/me/server-agent/suppressions')
      .send({ label: 'anything about the q3 offsite' })
      .expect(200);
    expect(again.body.suppression.id).toBe(free.body.suppression.id);

    const offer = insertDeploy('staging', 'r1');
    const byOffer = await request(app)
      .post('/api/me/server-agent/suppressions')
      .send({ offerId: offer.id, label: 'Staging deploys' })
      .expect(200);
    expect(byOffer.body).toMatchObject({
      suppression: {
        kind: 'deploy_failed',
        scope: 'deploy:shop:staging',
        label: 'Staging deploys',
      },
      retiredOfferIds: [offer.id],
    });

    await request(app).post('/api/me/server-agent/suppressions').send({}).expect(400);
    await request(app)
      .post('/api/me/server-agent/suppressions')
      .send({ offerId: 'nope' })
      .expect(404);
    expect(prefsPrompt.messagingPreferenceLabels(userId)).toEqual([
      'Staging deploys',
      'Anything about the Q3 offsite',
    ]);
  });
});

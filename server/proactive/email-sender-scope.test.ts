/**
 * Email preferences key on the sender address from the full From header,
 * collected before any display clipping. Two senders whose long display
 * names share a prefix stay separate, and one sender stays matched when its
 * display name changes. The Gmail and Google connection stores are mocked;
 * the model is an injected classify stub (no CLI).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { tmpdir } from 'os';
import { mkdtempSync } from 'fs';
import path from 'path';
import type { AppConfig, Stmts } from '../types.js';
import {
  DEFAULT_PROACTIVE_PREFS,
  normalizeProactivePrefs,
} from '../../shared/utils/serverAgentProactive.js';
import type { ProactiveFact } from './facts.js';

const threads = vi.hoisted(() => ({
  list: [] as Array<{ threadId: string; from: string; subject: string }>,
}));

vi.mock('../gmail-importance-store.js', async (orig) => ({
  ...(await orig<object>()),
  listImportantGmailThreads: () =>
    threads.list.map((t) => ({
      threadId: t.threadId,
      historyId: null,
      important: true,
      score: 95,
      reason: null,
      subject: t.subject,
      from: t.from,
      snippet: null,
      lastMessageAt: '2026-11-27T11:00:00Z',
      scannedAt: '2026-11-27T11:00:00Z',
    })),
}));

vi.mock('../google-connections-store.js', async (orig) => ({
  ...(await orig<object>()),
  listGoogleConnections: () => [{ accountId: 'acc', googleEmail: 'me@example.com' }],
}));

const { initOrgsDb, setOrgsDbPathForTests } = await import('../orgs.js');
const { createUser } = await import('../users-store.js');
const { initDb, getStmts } = await import('../db.js');
const check = await import('./check.js');
const store = await import('./offers-store.js');
const extra = await import('./facts-extra.js');
const { subjectScopeOf } = await import('./subject-scope.js');

const NOW = new Date('2026-11-27T12:00:00Z');
const LONG_NAME = 'Very Long Display Name From The Accounts Payable Department '.repeat(3);
const access = () => new Set(['acc']);
let userId = '';

function collect(): ProactiveFact[] {
  return extra.collectEmailFacts({ userId, now: NOW, access });
}

function deps() {
  return {
    config: {} as AppConfig,
    stmts: getStmts() as Stmts,
    broadcast: vi.fn(),
    getProjects: () => [],
    collectors: { google: () => collect() },
    classify: vi.fn(async (_u: string, fs: ProactiveFact[]) =>
      fs.map((_, i) => ({
        fact: `f${i + 1}`,
        title: `Reply ${i + 1}`,
        reason: 'asked',
        action: 'draft',
        urgency: 'normal' as const,
      })),
    ),
    googleAccess: access,
    now: () => NOW,
  };
}

const prefs = () =>
  normalizeProactivePrefs({
    ...DEFAULT_PROACTIVE_PREFS,
    enabled: true,
    maxOffersPerDay: 20,
    quietHours: { enabled: false, start: '22:00', end: '08:00' },
  });

beforeEach(() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'email-scope-'));
  initDb(dir);
  setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
  initOrgsDb();
  userId = createUser({
    username: `es-${Math.random().toString(36).slice(2)}`,
    passwordHash: 'x',
  }).id;
});

describe('email sender scope from the collector', () => {
  it('keeps two long-named senders apart and blocks only the suppressed one', async () => {
    threads.list = [
      { threadId: 't1', from: `${LONG_NAME} <alice@example.com>`, subject: 'Invoice' },
      { threadId: 't2', from: `${LONG_NAME} <bob@example.com>`, subject: 'Invoice' },
    ];
    const facts = collect();
    const scopes = facts.map((f) => subjectScopeOf(f)?.scope);
    expect(scopes).toEqual(['sender:alice@example.com', 'sender:bob@example.com']);

    store.addSuppression(userId, { kind: 'email_reply', scope: scopes[0]! }, NOW);
    const res = await check.runProactiveCheck(userId, prefs(), deps(), { source: 'scheduled' });
    expect(res.offers.map((o) => o.target.threadId)).toEqual(['t2']);
  });

  it('still blocks a suppressed sender whose display name changed', async () => {
    store.addSuppression(userId, { kind: 'email_reply', scope: 'sender:alice@example.com' }, NOW);
    threads.list = [
      { threadId: 't3', from: `${LONG_NAME} Renamed <Alice@Example.com>`, subject: 'Again' },
    ];
    const res = await check.runProactiveCheck(userId, prefs(), deps(), { source: 'scheduled' });
    expect(res.offers).toEqual([]);
  });
});

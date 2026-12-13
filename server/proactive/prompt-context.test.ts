/**
 * The hub assistant is shown the proactive messages posted in Everything
 * since its last turn, once each, with live item status. No CLI is spawned:
 * messages come from the real delivery path with stub offers.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { tmpdir } from 'os';
import { mkdtempSync } from 'fs';
import path from 'path';
import type { Stmts } from '../types.js';

const { initOrgsDb, setOrgsDbPathForTests } = await import('../orgs.js');
const { createUser } = await import('../users-store.js');
const { initDb, getStmts } = await import('../db.js');
const { getMainHubChannel } = await import('../hub-channels-store.js');
const store = await import('./offers-store.js');
const delivery = await import('./channel-delivery.js');
const ctx = await import('./prompt-context.js');

let userId = '';

function offer(key: string, title: string) {
  return store.insertOffer({
    userId,
    dedupeKey: `stale_card:${key}`,
    kind: 'stale_card',
    title,
    reason: `why ${key}`,
    action: `do ${key}`,
    urgency: 'normal',
    source: 'scheduled',
    target: { cardId: key },
    fact: {},
    now: new Date(),
  });
}

function post(...offers: ReturnType<typeof offer>[]) {
  return delivery.deliverProactiveOffers(
    userId,
    offers,
    { stmts: getStmts() as Stmts, broadcast: vi.fn() },
    { push: false, now: new Date() },
  )!;
}

beforeEach(() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'proactive-prompt-'));
  initDb(dir);
  setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
  initOrgsDb();
  userId = createUser({
    username: `pp-${Math.random().toString(36).slice(2)}`,
    passwordHash: 'x',
  }).id;
});

describe('proactive prompt context', () => {
  it('lists the posted items numbered in posting order with id, title, why and status', () => {
    const a = offer('a', 'Nudge card A');
    const b = offer('b', 'Nudge card B');
    const { sessionId } = post(a, b);

    const { notice, messageIds } = ctx.proactiveContextForTurn(sessionId, userId);
    expect(messageIds).toHaveLength(1);
    expect(notice).toContain(`1. Nudge card A (offer \`${a.id}\`, status: open)`);
    expect(notice).toContain(`2. Nudge card B (offer \`${b.id}\`, status: open)`);
    expect(notice).toContain('Why: why b');
    expect(notice).toContain('/api/me/server-agent/offers/<offerId>/act');
    expect(notice.indexOf('Nudge card A')).toBeLessThan(notice.indexOf('Nudge card B'));
  });

  it('reads the live offer status, not the copy on the message', () => {
    const a = offer('a', 'Nudge card A');
    const { sessionId } = post(a);
    store.transitionOffer(userId, a.id, 'accepted', new Date());
    expect(ctx.proactiveContextForTurn(sessionId, userId).notice).toContain('status: accepted');
  });

  it('does not repeat messages already shown, and picks up the next one', () => {
    const first = post(offer('a', 'Nudge card A'));
    const turn1 = ctx.proactiveContextForTurn(first.sessionId, userId);
    ctx.markProactiveMessagesSeen(first.sessionId, turn1.messageIds);

    expect(ctx.proactiveContextForTurn(first.sessionId, userId)).toEqual({
      notice: '',
      messageIds: [],
    });

    post(offer('b', 'Nudge card B'));
    const turn2 = ctx.proactiveContextForTurn(first.sessionId, userId);
    expect(turn2.notice).toContain('Nudge card B');
    expect(turn2.notice).not.toContain('Nudge card A');
    expect(turn2.notice).toContain('(most recent)');
  });

  it('ignores ordinary messages and other sessions', () => {
    const { sessionId } = post(offer('a', 'Nudge card A'));
    getStmts().addMessage.run(
      'plain-1',
      sessionId,
      'assistant',
      'hello',
      null,
      null,
      null,
      JSON.stringify({ kind: 'something_else' }),
      null,
      null,
      null,
    );
    const { messageIds } = ctx.proactiveContextForTurn(sessionId, userId);
    expect(messageIds).toHaveLength(1);
    expect(ctx.proactiveContextForTurn('other-session', userId).notice).toBe('');
    expect(getMainHubChannel(userId)!.session_id).toBe(sessionId);
  });

  it('lists every unseen message it marks seen, so none is dropped silently', () => {
    const count = 7;
    let sessionId = '';
    for (let i = 0; i < count; i++) sessionId = post(offer(`k${i}`, `Item ${i}`)).sessionId;
    const { notice, messageIds } = ctx.proactiveContextForTurn(sessionId, userId);
    expect(messageIds).toHaveLength(count);
    for (let i = 0; i < count; i++) expect(notice).toContain(`1. Item ${i} (offer`);
    expect(notice.match(/^Message posted /gm)).toHaveLength(count);
  });
});

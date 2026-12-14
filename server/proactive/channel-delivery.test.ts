/**
 * Proactive findings delivered as one assistant message in Everything: one
 * message per check, nothing for an empty / quiet / capped check, item state
 * kept in sync with the offer, and one push that deep-links to the channel.
 * The model is the injected `classify` stub: no CLI is spawned.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { tmpdir } from 'os';
import { mkdtempSync } from 'fs';
import path from 'path';
import type { AppConfig, MessageRow, Stmts } from '../types.js';
import {
  DEFAULT_PROACTIVE_PREFS,
  normalizeProactivePrefs,
  type ServerAgentProactivePrefs,
} from '../../shared/utils/serverAgentProactive.js';
import { parseProactiveMessageMetadata } from '../../shared/utils/proactiveChannelMessage.js';
import type { ProactiveFact } from './facts.js';

const { initOrgsDb, setOrgsDbPathForTests } = await import('../orgs.js');
const { createUser } = await import('../users-store.js');
const { initDb, getStmts, getDb } = await import('../db.js');
const { mutateUserPreferencesJson } = await import('../user-preferences-store.js');
const { getMainHubChannel } = await import('../hub-channels-store.js');
const { mapBroadcastToNotification } = await import('../notification-fanout.js');
const { shouldDeliverBroadcast } = await import('../broadcast-filter.js');
const check = await import('./check.js');
const store = await import('./offers-store.js');
const delivery = await import('./channel-delivery.js');

let userId = '';
const NOON = new Date('2026-11-27T12:00:00Z');

function fact(id: string): ProactiveFact {
  return {
    id: `finalize_failed:${id}`,
    kind: 'finalize_failed',
    fingerprint: '',
    summary: `Finalize failed on ${id}`,
    target: { sessionId: id },
  };
}

function prefs(over: Partial<ServerAgentProactivePrefs> = {}): ServerAgentProactivePrefs {
  return normalizeProactivePrefs({
    ...DEFAULT_PROACTIVE_PREFS,
    enabled: true,
    quietHours: { enabled: false, start: '22:00', end: '08:00' },
    ...over,
  });
}

function savePrefs(p: ServerAgentProactivePrefs): void {
  mutateUserPreferencesJson(userId, (cur) => ({
    ...cur,
    serverAgent: { ...(cur.serverAgent ?? {}), proactive: p },
  }));
}

function deps(facts: () => ProactiveFact[], now = NOON) {
  const broadcast = vi.fn();
  const classify = vi.fn(async (_u: string, fs: ProactiveFact[]) =>
    fs.map((_, i) => ({
      fact: `f${i + 1}`,
      title: `Fix ${fs[i].target.sessionId}`,
      reason: 'it broke',
      action: 'read the log and push a fix',
      urgency: 'normal' as const,
    })),
  );
  return {
    broadcast,
    classify,
    deps: {
      config: {} as AppConfig,
      stmts: getStmts() as Stmts,
      broadcast,
      getProjects: () => [],
      collectors: { dev: () => facts() },
      classify,
      now: () => now,
    },
  };
}

function everythingMessages(): MessageRow[] {
  const channel = getMainHubChannel(userId);
  if (!channel) return [];
  return getStmts().getMessages.all(channel.session_id) as MessageRow[];
}

function eventsOf(broadcast: ReturnType<typeof vi.fn>, type: string) {
  return broadcast.mock.calls
    .map((c) => c[0] as Record<string, unknown>)
    .filter((d) => d.type === type);
}

beforeEach(() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'proactive-channel-'));
  initDb(dir);
  setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
  initOrgsDb();
  userId = createUser({
    username: `pc-${Math.random().toString(36).slice(2)}`,
    passwordHash: 'x',
  }).id;
  savePrefs(prefs());
});

describe('proactive channel delivery', () => {
  it('posts one assistant message in Everything listing every offer of the check', async () => {
    const t = deps(() => [fact('a'), fact('b'), fact('c')]);
    const res = await check.runProactiveCheck(userId, prefs(), t.deps, { source: 'scheduled' });
    expect(res.offers).toHaveLength(3);

    const msgs = everythingMessages();
    expect(msgs).toHaveLength(1);
    const [msg] = msgs;
    expect(msg.role).toBe('assistant');
    expect(msg.content).toMatch(/^Good afternoon\. 3 things came up/);
    expect(msg.content).toContain('- **Fix a**');
    expect(msg.content).toContain('  Why: it broke');
    expect(msg.content).toContain('  If you start it: read the log and push a fix');

    const meta = parseProactiveMessageMetadata(msg.metadata)!;
    expect(meta.channelId).toBe(getMainHubChannel(userId)!.id);
    expect(meta.items.map((i) => i.offerId).sort()).toEqual(res.offers.map((o) => o.id).sort());
    expect(meta.items.every((i) => i.status === 'open')).toBe(true);
    for (const o of res.offers) expect(store.offerMessageId(userId, o.id)).toBe(msg.id);

    // The message travels only on the owner-only event, never as message_added.
    expect(eventsOf(t.broadcast, 'message_added')).toHaveLength(0);
    const posted = eventsOf(t.broadcast, 'server_agent_proactive_message');
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ action: 'created', push: true, ownerUserId: userId });
  });

  it('keeps one message when the facts span several model batches', async () => {
    savePrefs(prefs({ maxOffersPerDay: 20 }));
    const many = Array.from({ length: check.MAX_FACTS_PER_PROMPT + 2 }, (_, i) => fact(`m${i}`));
    const t = deps(() => many);
    t.classify.mockImplementation(async (_u: string, fs: ProactiveFact[]) => [
      {
        fact: 'f1',
        title: `Fix ${fs[0].target.sessionId}`,
        reason: '',
        action: '',
        urgency: 'normal',
      },
    ]);
    const res = await check.runProactiveCheck(userId, prefs({ maxOffersPerDay: 20 }), t.deps, {
      source: 'scheduled',
    });
    expect(t.classify).toHaveBeenCalledTimes(2);
    expect(res.offers).toHaveLength(2);
    expect(everythingMessages()).toHaveLength(1);
  });

  it('posts nothing for an empty check', async () => {
    const t = deps(() => []);
    expect(
      (await check.runProactiveCheck(userId, prefs(), t.deps, { source: 'scheduled' })).status,
    ).toBe('empty');
    expect(everythingMessages()).toHaveLength(0);
    expect(eventsOf(t.broadcast, 'server_agent_proactive_message')).toHaveLength(0);
  });

  it('posts nothing during quiet hours for non-urgent facts', async () => {
    const quiet = prefs({ quietHours: { enabled: true, start: '11:00', end: '13:00' } });
    savePrefs(quiet);
    const t = deps(() => [fact('a')]);
    const res = await check.runProactiveCheck(userId, quiet, t.deps, { source: 'scheduled' });
    expect(res.status).toBe('quiet');
    expect(everythingMessages()).toHaveLength(0);
  });

  it('lists only what the daily cap allows, and nothing once it is full', async () => {
    const capped = prefs({ maxOffersPerDay: 2 });
    savePrefs(capped);
    const t = deps(() => [fact('a'), fact('b'), fact('c')]);
    await check.runProactiveCheck(userId, capped, t.deps, { source: 'scheduled' });
    const [msg] = everythingMessages();
    expect(parseProactiveMessageMetadata(msg.metadata)!.items).toHaveLength(2);

    const again = await check.runProactiveCheck(userId, capped, t.deps, {
      source: 'scheduled',
      force: true,
    });
    expect(again.status).toBe('capped');
    expect(everythingMessages()).toHaveLength(1);
  });

  it('skips suppressed kinds before posting', async () => {
    store.addSuppression(userId, 'finalize_failed', NOON);
    const t = deps(() => [fact('a')]);
    await check.runProactiveCheck(userId, prefs(), t.deps, { source: 'scheduled' });
    expect(everythingMessages()).toHaveLength(0);
  });

  it('asks for no push when the user turned proactive push off', async () => {
    const silent = prefs({ push: false });
    savePrefs(silent);
    const t = deps(() => [fact('a')]);
    await check.runProactiveCheck(userId, silent, t.deps, { source: 'scheduled' });
    const [event] = eventsOf(t.broadcast, 'server_agent_proactive_message');
    expect(event.push).toBe(false);
    expect(mapBroadcastToNotification(event)).toBeNull();
  });

  it('copies offer changes into the message item and broadcasts them', async () => {
    const t = deps(() => [fact('a'), fact('b')]);
    const res = await check.runProactiveCheck(userId, prefs(), t.deps, { source: 'scheduled' });
    const target = res.offers[0];
    const snoozed = store.transitionOffer(userId, target.id, 'dismissed', NOON)!;
    t.broadcast.mockClear();
    check.broadcastOfferUpdate(t.broadcast, 'updated', snoozed);

    const meta = parseProactiveMessageMetadata(everythingMessages()[0].metadata)!;
    const item = meta.items.find((i) => i.offerId === target.id)!;
    expect(item.status).toBe('dismissed');
    expect(item.revision).toBe(snoozed.revision);
    expect(meta.items.find((i) => i.offerId !== target.id)!.status).toBe('open');

    const [update] = eventsOf(t.broadcast, 'server_agent_proactive_message');
    expect(update).toMatchObject({ action: 'updated', offerId: target.id, push: false });
    expect(mapBroadcastToNotification(update)).toBeNull();
  });

  it('links each item to the session it is about, with the owning agent', async () => {
    getDb()
      .prepare('INSERT INTO sessions (id, agent_id, name) VALUES (?, ?, ?)')
      .run('a', 'agent-x', 'A');
    const t = deps(() => [fact('a'), fact('gone')]);
    await check.runProactiveCheck(userId, prefs(), t.deps, { source: 'scheduled' });
    const meta = parseProactiveMessageMetadata(everythingMessages()[0].metadata)!;
    const bySession = Object.fromEntries(meta.items.map((i) => [i.sessionId, i.agentId]));
    expect(bySession).toEqual({ a: 'agent-x', gone: null });
  });

  it('shows an opened item as opened once the offer closes', async () => {
    const t = deps(() => [fact('a')]);
    const [offer] = (
      await check.runProactiveCheck(userId, prefs(), t.deps, { source: 'scheduled' })
    ).offers;
    const opened = store.transitionOffer(userId, offer.id, 'opened', NOON)!;
    check.broadcastOfferUpdate(t.broadcast, 'updated', opened);
    const meta = parseProactiveMessageMetadata(everythingMessages()[0].metadata)!;
    expect(meta.items[0]).toMatchObject({ status: 'opened', sessionId: 'a' });
  });

  it('never rolls an item back to an older revision', async () => {
    const t = deps(() => [fact('a')]);
    const [offer] = (
      await check.runProactiveCheck(userId, prefs(), t.deps, { source: 'scheduled' })
    ).offers;
    const newer = store.transitionOffer(userId, offer.id, 'dismissed', NOON)!;
    expect(delivery.syncOfferMessageItem(newer, t.broadcast)).toBe(true);
    expect(delivery.syncOfferMessageItem(offer, t.broadcast)).toBe(false);
    const meta = parseProactiveMessageMetadata(everythingMessages()[0].metadata)!;
    expect(meta.items[0].status).toBe('dismissed');
  });

  it('pushes once per message with a deep link to the Everything channel', async () => {
    const t = deps(() => [fact('a'), fact('b')]);
    const res = await check.runProactiveCheck(userId, prefs(), t.deps, { source: 'scheduled' });
    const offerEvents = eventsOf(t.broadcast, 'server_agent_offer_update');
    expect(offerEvents.map(mapBroadcastToNotification).filter(Boolean)).toHaveLength(0);

    const [event] = eventsOf(t.broadcast, 'server_agent_proactive_message');
    const channel = getMainHubChannel(userId)!;
    const n = mapBroadcastToNotification(event);
    expect(n).toMatchObject({
      category: 'server_agent_offer',
      title: '2 things came up for you',
      body: 'Fix a · Fix b',
      recipients: { kind: 'self', userId },
      data: {
        type: 'server_agent_offer',
        channelId: channel.id,
        sessionId: channel.session_id,
        messageId: everythingMessages()[0].id,
      },
    });
    expect(n!.data.offerIds).toEqual(res.offers.map((o) => o.id));
    expect(n!.sourceKey).toBe(`server_agent_offer_message:${everythingMessages()[0].id}`);
  });

  it('uses the single offer as the push title and reason as the body', () => {
    const n = mapBroadcastToNotification({
      type: 'server_agent_proactive_message',
      action: 'created',
      push: true,
      ownerUserId: 'u1',
      channelId: 'ch1',
      sessionId: 's1',
      messageId: 'm1',
      metadata: {
        kind: 'proactive_offers',
        channelId: 'ch1',
        items: [
          {
            offerId: 'o1',
            kind: 'finalize_failed',
            title: 'Fix Finalize',
            reason: 'lint failed',
            action: '',
            urgency: 'high',
            status: 'open',
            revision: 0,
            actionSessionId: null,
          },
        ],
      },
    });
    expect(n).toMatchObject({
      title: 'Fix Finalize',
      body: 'lint failed',
      data: { channelId: 'ch1', offerId: 'o1', messageId: 'm1' },
    });
  });

  it('lists a first-batch offer in its current state after the user acted on it mid-check', async () => {
    savePrefs(prefs({ maxOffersPerDay: 20 }));
    const many = Array.from({ length: check.MAX_FACTS_PER_PROMPT + 1 }, (_, i) => fact(`m${i}`));
    const t = deps(() => many);
    let calls = 0;
    t.classify.mockImplementation(async (_u: string, fs: ProactiveFact[]) => {
      calls += 1;
      if (calls === 2) {
        // The first batch's offer is already on the dashboard: Not now on it.
        const [first] = store.listOffers(userId);
        const snoozed = store.transitionOffer(userId, first.id, 'dismissed', NOON)!;
        check.broadcastOfferUpdate(t.broadcast, 'updated', snoozed);
      }
      return [
        {
          fact: 'f1',
          title: `Fix ${fs[0].target.sessionId}`,
          reason: '',
          action: '',
          urgency: 'normal',
        },
      ];
    });
    const res = await check.runProactiveCheck(userId, prefs({ maxOffersPerDay: 20 }), t.deps, {
      source: 'scheduled',
    });
    expect(res.offers).toHaveLength(2);
    const [msg] = everythingMessages();
    const items = parseProactiveMessageMetadata(msg.metadata)!.items;
    expect(items.map((i) => i.offerId)).toEqual([res.offers[1].id]);
    expect(items[0].status).toBe('open');
  });

  it('posts nothing and pushes nothing when the kind was suppressed mid-check', async () => {
    savePrefs(prefs({ maxOffersPerDay: 20 }));
    const many = Array.from({ length: check.MAX_FACTS_PER_PROMPT + 1 }, (_, i) => fact(`m${i}`));
    const t = deps(() => many);
    let calls = 0;
    t.classify.mockImplementation(async (_u: string, fs: ProactiveFact[]) => {
      calls += 1;
      if (calls === 2) store.addSuppression(userId, 'finalize_failed', NOON);
      return [
        {
          fact: 'f1',
          title: `Fix ${fs[0].target.sessionId}`,
          reason: '',
          action: '',
          urgency: 'normal',
        },
      ];
    });
    await check.runProactiveCheck(userId, prefs({ maxOffersPerDay: 20 }), t.deps, {
      source: 'scheduled',
    });
    expect(everythingMessages()).toHaveLength(0);
    expect(eventsOf(t.broadcast, 'server_agent_proactive_message')).toHaveLength(0);
  });

  it('delivers the message and its updates to the owner only', async () => {
    const t = deps(() => [fact('a')]);
    const [offer] = (
      await check.runProactiveCheck(userId, prefs(), t.deps, { source: 'scheduled' })
    ).offers;
    check.broadcastOfferUpdate(
      t.broadcast,
      'updated',
      store.transitionOffer(userId, offer.id, 'dismissed', NOON)!,
    );
    const sessionId = getMainHubChannel(userId)!.session_id;
    // Worst case for the fallback: the hub session resolves to a project every user can see.
    const filterDeps = {
      resolveProjectId: () => 'agent-hub',
      findProject: () => ({
        id: 'agent-hub',
        name: 'agent-hub',
        cwd: '/tmp',
        ahw: '/tmp',
        agents: [],
      }),
      getSessionOwner: (sid: string) => (sid === sessionId ? userId : null),
      isOrganizationChatSession: () => false,
    };
    const carrying = t.broadcast.mock.calls
      .map((c) => c[0] as Record<string, unknown>)
      .filter((d) => d.message || d.metadata);
    expect(carrying.map((d) => d.type)).toEqual([
      'server_agent_proactive_message',
      'server_agent_proactive_message',
    ]);
    for (const event of carrying) {
      expect(shouldDeliverBroadcast(event, { userId, role: 'User' }, filterDeps)).toBe(true);
      expect(
        shouldDeliverBroadcast(event, { userId: 'someone-else', role: 'Owner' }, filterDeps),
      ).toBe(false);
    }
  });

  it('holds earlier-batch offers when quiet hours start mid-check, then posts them after', async () => {
    const quiet = prefs({
      maxOffersPerDay: 20,
      quietHours: { enabled: true, start: '12:30', end: '08:00' },
    });
    savePrefs(quiet);
    let facts = Array.from({ length: check.MAX_FACTS_PER_PROMPT + 1 }, (_, i) => fact(`q${i}`));
    let clock = NOON;
    const t = deps(() => facts);
    t.deps.now = () => clock;
    let calls = 0;
    t.classify.mockImplementation(async (_u: string, fs: ProactiveFact[]) => {
      calls += 1;
      // The second model call finishes after quiet hours began.
      if (calls === 2) clock = new Date('2026-11-27T12:45:00Z');
      return [
        {
          fact: 'f1',
          title: `Fix ${fs[0].target.sessionId}`,
          reason: '',
          action: '',
          urgency: 'normal',
        },
      ];
    });
    const res = await check.runProactiveCheck(userId, quiet, t.deps, { source: 'scheduled' });
    expect(res.offers).toHaveLength(1);
    expect(everythingMessages()).toHaveLength(0);
    expect(eventsOf(t.broadcast, 'server_agent_proactive_message')).toHaveLength(0);
    expect(store.listChannelPendingOffers(userId).map((o) => o.id)).toEqual([res.offers[0].id]);

    // Still quiet: the tick posts nothing.
    facts = [];
    const listUsers = () => [{ userId, prefs: quiet }];
    clock = new Date('2026-11-27T23:00:00Z');
    await check.runProactiveTick(clock, t.deps, listUsers);
    expect(everythingMessages()).toHaveLength(0);

    // Quiet hours over: one message with the held offer, with a push.
    clock = new Date('2026-11-28T08:30:00Z');
    await check.runProactiveTick(clock, t.deps, listUsers);
    const msgs = everythingMessages();
    expect(msgs).toHaveLength(1);
    expect(parseProactiveMessageMetadata(msgs[0].metadata)!.items.map((i) => i.offerId)).toEqual([
      res.offers[0].id,
    ]);
    const [event] = eventsOf(t.broadcast, 'server_agent_proactive_message');
    expect(event.push).toBe(true);
    expect(store.listChannelPendingOffers(userId)).toHaveLength(0);
  });

  it('drops a held offer from the pending list once the user acted on it', async () => {
    const quiet = prefs({ quietHours: { enabled: true, start: '11:00', end: '13:00' } });
    savePrefs(quiet);
    const offer = store.insertOffer({
      userId,
      dedupeKey: 'finalize_failed:h1',
      kind: 'finalize_failed',
      title: 'Held',
      reason: '',
      action: '',
      urgency: 'normal',
      source: 'scheduled',
      target: {},
      fact: {},
      now: NOON,
    });
    store.setOffersChannelPending(userId, [offer.id], true);
    store.transitionOffer(userId, offer.id, 'dismissed', NOON);
    const t = deps(() => [], new Date('2026-11-27T14:00:00Z'));
    check.deliverPendingProactiveOffers(userId, quiet, t.deps);
    expect(everythingMessages()).toHaveLength(0);
    expect(store.listChannelPendingOffers(userId)).toHaveLength(0);
  });

  it('still posts urgent offers during quiet hours', async () => {
    const quiet = prefs({ quietHours: { enabled: true, start: '11:00', end: '13:00' } });
    savePrefs(quiet);
    const t = deps(() => [{ ...fact('u'), urgent: true }]);
    await check.runProactiveCheck(userId, quiet, t.deps, { source: 'scheduled' });
    expect(everythingMessages()).toHaveLength(1);
  });

  describe('settings changed while the check or a pending offer waited', () => {
    const many = () =>
      Array.from({ length: check.MAX_FACTS_PER_PROMPT + 1 }, (_, i) => fact(`s${i}`));
    const changes: Array<[string, Partial<ServerAgentProactivePrefs>]> = [
      ['proactive mode turned off', { enabled: false }],
      [
        'the dev area turned off',
        { areas: { dev: false, google: true, infra: true, todos: true } },
      ],
    ];

    for (const [label, change] of changes) {
      it(`posts nothing mid-check after ${label}`, async () => {
        const base = prefs({ maxOffersPerDay: 20 });
        savePrefs(base);
        const t = deps(many);
        let calls = 0;
        t.classify.mockImplementation(async (_u: string, fs: ProactiveFact[]) => {
          calls += 1;
          if (calls === 2) savePrefs(prefs({ maxOffersPerDay: 20, ...change }));
          return [
            {
              fact: 'f1',
              title: `Fix ${fs[0].target.sessionId}`,
              reason: '',
              action: '',
              urgency: 'normal',
            },
          ];
        });
        const res = await check.runProactiveCheck(userId, base, t.deps, { source: 'scheduled' });
        expect(res.offers).toHaveLength(1);
        expect(everythingMessages()).toHaveLength(0);
        expect(eventsOf(t.broadcast, 'server_agent_proactive_message')).toHaveLength(0);
        expect(store.listChannelPendingOffers(userId)).toHaveLength(0);
      });

      it(`drops a pending offer after ${label}`, async () => {
        const offer = store.insertOffer({
          userId,
          dedupeKey: 'finalize_failed:p1',
          kind: 'finalize_failed',
          title: 'Held',
          reason: '',
          action: '',
          urgency: 'normal',
          source: 'scheduled',
          target: {},
          fact: {},
          now: NOON,
        });
        store.setOffersChannelPending(userId, [offer.id], true);
        const changed = prefs(change);
        savePrefs(changed);
        const t = deps(() => []);
        check.deliverPendingProactiveOffers(userId, changed, t.deps);
        expect(everythingMessages()).toHaveLength(0);
        expect(store.listChannelPendingOffers(userId)).toHaveLength(0);
      });
    }

    it('drops a pending offer once the user can no longer see its project', () => {
      const offer = store.insertOffer({
        userId,
        dedupeKey: 'stale_card:v',
        kind: 'stale_card',
        title: 'Nudge v',
        reason: '',
        action: '',
        urgency: 'normal',
        source: 'scheduled',
        target: { projectId: 'p1', cardId: 'v' },
        fact: {},
        now: NOON,
      });
      store.setOffersChannelPending(userId, [offer.id], true);
      const t = deps(() => []);
      const project = { id: 'p1', name: 'p1', cwd: '/tmp/p1', ahw: '/tmp/p1', agents: [] };
      Object.assign(t.deps, {
        getProjects: () => [project],
        visibilityCaller: () => ({
          userId,
          role: 'User',
          localBypass: false,
          restrictedProjectIds: new Set(['p1']),
        }),
      });
      check.deliverPendingProactiveOffers(userId, prefs(), t.deps);
      expect(everythingMessages()).toHaveLength(0);
      expect(store.listChannelPendingOffers(userId)).toHaveLength(0);

      // Control: the same pending offer posts when the project is visible.
      store.setOffersChannelPending(userId, [offer.id], true);
      Object.assign(t.deps, {
        visibilityCaller: () => ({ userId, role: 'User', localBypass: false }),
      });
      check.deliverPendingProactiveOffers(userId, prefs(), t.deps);
      expect(everythingMessages()).toHaveLength(1);
    });
  });

  describe('recovery when the post did not happen', () => {
    it('posts offers left unposted by an interrupted check on the next tick, once', async () => {
      const t = deps(() => [fact('a'), fact('b')]);
      // A restart between insert and post: the check's delivery never runs.
      const res = await check.runProactiveCheck(
        userId,
        prefs(),
        { ...t.deps, deliver: vi.fn(() => null) },
        { source: 'scheduled' },
      );
      expect(res.offers).toHaveLength(2);
      expect(everythingMessages()).toHaveLength(0);
      expect(store.listChannelPendingOffers(userId)).toHaveLength(2);

      check.deliverPendingProactiveOffers(userId, prefs(), t.deps);
      const msgs = everythingMessages();
      expect(msgs).toHaveLength(1);
      expect(parseProactiveMessageMetadata(msgs[0].metadata)!.items).toHaveLength(2);
      expect(eventsOf(t.broadcast, 'server_agent_proactive_message')[0].push).toBe(true);

      check.deliverPendingProactiveOffers(userId, prefs(), t.deps);
      expect(everythingMessages()).toHaveLength(1);
    });

    it('keeps offers pending after a failed first post and leaves no partial message', async () => {
      const t = deps(() => [fact('a')]);
      const stmts = getStmts() as Stmts;
      const broken = {
        ...stmts,
        addMessage: {
          run: () => {
            throw new Error('disk full');
          },
        },
      } as unknown as Stmts;
      const res = await check.runProactiveCheck(
        userId,
        prefs(),
        { ...t.deps, stmts: broken },
        { source: 'scheduled' },
      );
      expect(res.offers).toHaveLength(1);
      expect(everythingMessages()).toHaveLength(0);
      expect(store.offerMessageId(userId, res.offers[0].id)).toBeNull();
      expect(store.listChannelPendingOffers(userId)).toHaveLength(1);

      check.deliverPendingProactiveOffers(userId, prefs(), t.deps);
      check.deliverPendingProactiveOffers(userId, prefs(), t.deps);
      expect(everythingMessages()).toHaveLength(1);
      expect(store.offerMessageId(userId, res.offers[0].id)).toBe(everythingMessages()[0].id);
    });

    it('leaves pending delivery to the check while one is running for the user', async () => {
      let release!: () => void;
      const t = deps(() => [fact('a')]);
      t.classify.mockImplementation(async () => {
        await new Promise<void>((r) => (release = r));
        return [{ fact: 'f1', title: 'Fix a', reason: '', action: '', urgency: 'normal' }];
      });
      const pending = store.insertOffer({
        userId,
        dedupeKey: 'finalize_failed:old',
        kind: 'finalize_failed',
        title: 'Old',
        reason: '',
        action: '',
        urgency: 'normal',
        source: 'scheduled',
        target: {},
        fact: {},
        now: NOON,
        channelPending: true,
      });
      const run = check.runProactiveCheck(userId, prefs(), t.deps, { source: 'scheduled' });
      await vi.waitFor(() => expect(t.classify).toHaveBeenCalled());
      check.deliverPendingProactiveOffers(userId, prefs(), t.deps);
      expect(everythingMessages()).toHaveLength(0);
      release();
      await run;
      const msgs = everythingMessages();
      expect(msgs).toHaveLength(1);
      const ids = parseProactiveMessageMetadata(msgs[0].metadata)!.items.map((i) => i.offerId);
      expect(ids).toContain(pending.id);
      expect(ids).toHaveLength(2);
    });
  });
});

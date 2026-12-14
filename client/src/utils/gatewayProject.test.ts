import { afterEach, describe, expect, it } from 'vitest';
import {
  activeProjectFrame,
  gatewayHubScope,
  gatewayProjectHeaders,
  hubScopedUserKey,
  valueForHubScope,
  updateForHubScope,
  applyIfHubScopeCurrent,
  onGatewayProjectHintChange,
  setGatewayProjectHint,
} from './gatewayProject';

describe('gatewayProjectHeaders', () => {
  afterEach(() => setGatewayProjectHint(null));

  it('names the current project on session, agent and message calls only', () => {
    setGatewayProjectHint('local-a');
    expect(gatewayProjectHeaders('/sessions/s1/messages')).toEqual({
      'X-Agent-Hub-Project': 'local-a',
    });
    expect(gatewayProjectHeaders('/agents/dev/sessions')).toEqual({
      'X-Agent-Hub-Project': 'local-a',
    });
    expect(gatewayProjectHeaders('http://127.0.0.1:3051/api/messages/m1/events')).toEqual({
      'X-Agent-Hub-Project': 'local-a',
    });
    expect(gatewayProjectHeaders('/projects/local-a/board')).toEqual({});
    expect(gatewayProjectHeaders('/agents')).toEqual({});
    expect(gatewayProjectHeaders('/projects/p/sessions/x')).toEqual({});
  });

  it('names the current project on PR actions keyed by URL', () => {
    setGatewayProjectHint('local-a');
    const named = { 'X-Agent-Hub-Project': 'local-a' };
    expect(gatewayProjectHeaders('/pr/merge')).toEqual(named);
    expect(gatewayProjectHeaders('/pr/status?prUrl=%2Fprojects%2Facme%2Fpulls%2F1')).toEqual(named);
    expect(gatewayProjectHeaders('http://127.0.0.1:3051/api/pr/close')).toEqual(named);
    expect(gatewayProjectHeaders('/projects/local-a/pr/merge')).toEqual({});
    expect(gatewayProjectHeaders('/projects/local-a/pulls/1')).toEqual({});
  });

  it('sends nothing without a current project', () => {
    expect(gatewayProjectHeaders('/api/sessions/s1')).toEqual({});
  });

  it('names the current project on Hub-level surfaces', () => {
    setGatewayProjectHint('local-a');
    const named = { 'X-Agent-Hub-Project': 'local-a' };
    for (const url of [
      '/me/reminders?status=all',
      '/me/reminders/r1',
      '/me/todos',
      '/me/server-agent/offers?status=open',
      '/me/hub-session',
      '/me/hub-model',
      '/me/notification-preferences',
      '/me/approvals',
      '/me/approval-rules',
      '/me/browser-profiles/p1/domain-policies/example.com',
      '/me/dashboard?scope=all',
      '/me/work',
      '/notifications/unread-count',
      '/google/gmail/threads',
      '/auth/google/status',
      '/chat/channels',
      'http://127.0.0.1:3051/api/google/chat/spaces/s/messages/m/attachments/a/content',
    ]) {
      expect(gatewayProjectHeaders(url), url).toEqual(named);
    }
    for (const url of [
      '/me/project-groups',
      '/me/rules?projectId=p',
      '/auth/google/callback',
      '/projects/p/chat-triggers',
    ]) {
      expect(gatewayProjectHeaders(url), url).toEqual({});
    }
  });
});

describe('active project tracking', () => {
  afterEach(() => setGatewayProjectHint(null));

  it('tells listeners when the shown project changes, once per change', () => {
    const seen: Array<string | null> = [];
    const off = onGatewayProjectHintChange((id) => seen.push(id));
    setGatewayProjectHint('a');
    setGatewayProjectHint('a');
    setGatewayProjectHint('b');
    setGatewayProjectHint(null);
    off();
    setGatewayProjectHint('c');
    expect(seen).toEqual(['a', 'b', null]);
  });

  it('builds the active_project frame for the current project', () => {
    setGatewayProjectHint('a');
    expect(JSON.parse(activeProjectFrame())).toEqual({ type: 'active_project', projectId: 'a' });
    expect(JSON.parse(activeProjectFrame(null))).toEqual({
      type: 'active_project',
      projectId: null,
    });
  });

  it("keys Hub-level pages by the project's Hub, or local", () => {
    expect(gatewayHubScope(null)).toBe('local');
    expect(
      gatewayHubScope({ remoteLink: { hubUrl: 'https://A.example.com/', gateway: false } }),
    ).toBe('local');
    expect(
      gatewayHubScope({ remoteLink: { hubUrl: 'https://A.example.com/', gateway: true } }),
    ).toBe('https://a.example.com');
  });
});

describe('hubScopedUserKey', () => {
  it('keeps the user id for the local server and gives each Hub its own key', () => {
    expect(hubScopedUserKey('u1', 'local')).toBe('u1');
    expect(hubScopedUserKey('u1', 'https://a.example.com')).toBe('u1@https://a.example.com');
    expect(hubScopedUserKey(null, 'local')).toBeNull();
  });
});

describe('valueForHubScope', () => {
  it('reads the Server Agent session as missing under another Hub until that Hub answers', () => {
    const fromA = { scope: 'https://a.example.com', value: 'session-on-a' };
    expect(valueForHubScope(fromA, 'https://a.example.com')).toBe('session-on-a');
    // Switched to Hub B; B's answer is still in flight.
    expect(valueForHubScope(fromA, 'https://b.example.com')).toBeNull();
    expect(valueForHubScope(fromA, 'local')).toBeNull();
    expect(valueForHubScope(null, 'local')).toBeNull();
  });
});

describe('hubScopedUserKey without a signed-in user', () => {
  it('gives each Hub its own key in desktop local mode, where there is no user id', () => {
    const a = hubScopedUserKey(null, 'https://a.example.com');
    const b = hubScopedUserKey(null, 'https://b.example.com');
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(a).not.toBe(b);
    expect(a).not.toBe(hubScopedUserKey(null, 'local'));
  });
});

describe('applyIfHubScopeCurrent', () => {
  function deferred<T>() {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it("drops Hub A's clear-chat answer that lands after switching to Hub B", async () => {
    let shown = 'https://a.example.com';
    const clearOnA = deferred<{ session: { id: string } }>();
    const applied: string[] = [];
    const pending = applyIfHubScopeCurrent(
      'https://a.example.com',
      () => shown,
      clearOnA.promise,
      (body) => applied.push(body.session.id),
    );
    // The person moves to Hub B, whose session loads first.
    shown = 'https://b.example.com';
    applied.push('session-on-b');
    clearOnA.resolve({ session: { id: 'fresh-on-a' } });
    expect(await pending).toBe(false);
    expect(applied).toEqual(['session-on-b']);
  });

  it('applies while the Hub is still shown, and drops a stale failure', async () => {
    const applied: number[] = [];
    expect(
      await applyIfHubScopeCurrent(
        'local',
        () => 'local',
        Promise.resolve(1),
        (v) => applied.push(v),
      ),
    ).toBe(true);
    expect(applied).toEqual([1]);

    let shown = 'local';
    const failing = deferred<number>();
    const stale = applyIfHubScopeCurrent(
      'local',
      () => shown,
      failing.promise,
      () => {},
    );
    shown = 'https://b.example.com';
    failing.reject(new Error('boom'));
    expect(await stale).toBe(false);

    await expect(
      applyIfHubScopeCurrent(
        'local',
        () => 'local',
        Promise.reject(new Error('boom')),
        () => {},
      ),
    ).rejects.toThrow('boom');
  });
});

describe('updateForHubScope', () => {
  const add = (bySpace: Record<string, number>, spaceId: string, count: number) => ({
    ...bySpace,
    [spaceId]: (bySpace[spaceId] ?? 0) + count,
  });

  it("starts a new Hub's announcements from empty instead of the earlier Hub's", () => {
    let entry = updateForHubScope(null, 'https://a.example.com', {}, (v) => add(v, 's1', 2));
    entry = updateForHubScope(entry, 'https://a.example.com', {}, (v) => add(v, 's1', 1));
    expect(valueForHubScope(entry, 'https://a.example.com')).toEqual({ s1: 3 });
    // Switched to Hub B with the Chat pane still closed.
    expect(valueForHubScope(entry, 'https://b.example.com')).toBeNull();
    entry = updateForHubScope(entry, 'https://b.example.com', {}, (v) => add(v, 's9', 1));
    expect(entry).toEqual({ scope: 'https://b.example.com', value: { s9: 1 } });
  });
});

describe('gatewayProjectHeaders on chat attachment uploads', () => {
  afterEach(() => setGatewayProjectHint(null));

  it('names the shown project on uploads for a named session only', () => {
    setGatewayProjectHint('local-a', 'https://a.example.com');
    const named = { 'X-Agent-Hub-Project': 'local-a' };
    expect(gatewayProjectHeaders('/upload?sessionId=s1')).toEqual(named);
    expect(gatewayProjectHeaders('http://127.0.0.1:3051/api/upload/file?sessionId=s1')).toEqual(
      named,
    );
    expect(gatewayProjectHeaders('/upload')).toEqual({});
    expect(gatewayProjectHeaders('/upload/file')).toEqual({});
  });
});

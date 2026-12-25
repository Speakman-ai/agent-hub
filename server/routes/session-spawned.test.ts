import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import supertest from 'supertest';

let ownsSession = true;
vi.mock('../session-ownership.js', () => ({
  userOwnsSession: () => ownsSession,
}));
vi.mock('../session-checkpoint-rewind.js', () => ({
  enrichSessionForClient: (row: { id: string; state?: string }) => ({
    ...row,
    state: row.state ?? 'waiting_for_user_input',
    last_turn_error: null,
  }),
}));

let channelId: string | null = null;
let relayedIds: string[] = [];
let others: Record<string, Record<string, unknown>> = {};
vi.mock('../hub-channels-store.js', () => ({
  getHubChannelBySession: () => (channelId ? { id: channelId } : null),
}));
vi.mock('../hub-relay-store.js', () => ({
  listChannelRelaySessionIds: () => relayedIds,
}));

/** Project ids the caller can no longer see. */
let hiddenProjects = new Set<string>();
vi.mock('../project-visibility.js', () => ({
  canViewProject: (project: { id: string }) => !hiddenProjects.has(project.id),
}));
vi.mock('../project-visibility-middleware.js', () => ({
  resolveVisibilityCaller: () => ({}),
}));

const { default: createSessionSpawnedRoutes } = await import('./session-spawned.js');

let parent: Record<string, unknown> | undefined;
let children: Record<string, unknown>[];
let archived: Record<string, unknown>[];

function app() {
  const deps = {
    stmts: {
      getSession: { get: (id: string) => others[id] ?? parent },
      getSpawnedSessions: { all: () => [...children] },
      getArchivedSpawnedSessions: { all: () => archived },
    },
    findAgent: (agentId: string) => ({
      project: { id: agentId === 'web-dev' ? 'web' : 'p1', mode: 'dev' },
      agent: { id: agentId },
    }),
  } as unknown as Parameters<typeof createSessionSpawnedRoutes>[0];
  const a = express();
  a.use(createSessionSpawnedRoutes(deps));
  return supertest(a);
}

beforeEach(() => {
  ownsSession = true;
  hiddenProjects = new Set();
  channelId = null;
  relayedIds = [];
  others = {};
  parent = {
    id: 'parent-1',
    name: 'Project chat',
    agent_id: 'agent-1',
    deleted_at: null,
  };
  children = [
    {
      id: 'child-1',
      name: 'Fix login',
      agent_id: 'agent-1',
      state: 'working',
      updated_at: '2026-11-12 12:00:00',
    },
  ];
  archived = [
    {
      id: 'child-old',
      name: 'Old attempt',
      agent_id: 'agent-1',
      deleted_at: '2026-11-12 11:00:00',
    },
  ];
});

describe('GET /api/sessions/:sessionId/spawned', () => {
  it('returns the parent and its worker sessions', async () => {
    const res = await app().get('/api/sessions/parent-1/spawned');
    expect(res.status).toBe(200);
    expect(res.body.parent).toEqual({
      id: 'parent-1',
      name: 'Project chat',
      agent_id: 'agent-1',
      up: null,
    });
    expect(res.body.sessions).toEqual([
      {
        id: 'child-1',
        name: 'Fix login',
        agent_id: 'agent-1',
        state: 'working',
        updated_at: '2026-11-12 12:00:00',
        finalize_status: null,
        finalize_phase: null,
        needs_input: null,
        needs_input_at: null,
        last_turn_error: null,
      },
    ]);
    expect(res.body.archived).toEqual([
      {
        id: 'child-old',
        name: 'Old attempt',
        agent_id: 'agent-1',
        deleted_at: '2026-11-12 11:00:00',
      },
    ]);
  });

  it('adds the project sessions that report to a hub channel, marked as relayed', async () => {
    channelId = 'chan-1';
    parent = { ...parent, owner_user_id: 'u1' };
    relayedIds = ['build-1', 'child-1', 'foreign', 'gone'];
    others = {
      'build-1': { id: 'build-1', name: 'Add a flag', agent_id: 'web-dev', owner_user_id: 'u1' },
      foreign: { id: 'foreign', name: 'Theirs', agent_id: 'web-dev', owner_user_id: 'u2' },
      gone: { id: 'gone', name: 'Gone', agent_id: 'web-dev', owner_user_id: 'u1', deleted_at: 'x' },
    };
    const res = await app().get('/api/sessions/parent-1/spawned');
    expect(res.status).toBe(200);
    // The worker is listed once and unmarked; the relayed build carries the channel.
    expect(res.body.sessions.map((s: { id: string }) => s.id)).toEqual(['child-1', 'build-1']);
    expect(res.body.sessions[0]).not.toHaveProperty('relay_parent_session_id');
    expect(res.body.sessions[1]).toMatchObject({
      id: 'build-1',
      agent_id: 'web-dev',
      relay_parent_session_id: 'parent-1',
    });
  });

  it('drops a relayed session once the caller loses access to its project', async () => {
    channelId = 'chan-1';
    parent = { ...parent, owner_user_id: 'u1' };
    relayedIds = ['build-1'];
    others = {
      'build-1': { id: 'build-1', name: 'Add a flag', agent_id: 'web-dev', owner_user_id: 'u1' },
    };
    const before = await app().get('/api/sessions/parent-1/spawned');
    expect(before.body.sessions.map((s: { id: string }) => s.id)).toEqual(['child-1', 'build-1']);

    hiddenProjects.add('web');
    const after = await app().get('/api/sessions/parent-1/spawned');
    expect(after.status).toBe(200);
    // The channel's own worker stays; the project session's name and state do not leak.
    expect(after.body.sessions.map((s: { id: string }) => s.id)).toEqual(['child-1']);
    expect(JSON.stringify(after.body)).not.toContain('Add a flag');
  });

  it('404s when the caller does not own the parent', async () => {
    ownsSession = false;
    const res = await app().get('/api/sessions/parent-1/spawned');
    expect(res.status).toBe(404);
  });
});

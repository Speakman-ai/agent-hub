/**
 * Move to Hub starts Finalize at the level the hand-off really sends, so the
 * route hands it an `authorizeLevel` check instead of judging a level itself
 * (an unconfirmed earlier move's level wins over the request and the session;
 * see local-session-handoff.test.ts). Requests go through the real auth
 * middleware in local mode, where an agent's key is the only agent signal.
 */
import '../test/setup.js';
import express from 'express';
import supertest from 'supertest';
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import createLocalSessionMoveRoutes from './local-session-move.js';
import { authMiddleware } from '../auth.js';
import { getRequest } from '../test/helpers.js';
import { createUser } from '../users-store.js';
import { createApiKey } from '../api-keys-store.js';
import { spawnCredsKeyName } from '../spawn-creds-mint.js';
import type {
  LocalHandoffDeps,
  LocalHandoffRequest,
  moveLocalSessionToHub,
} from '../desktop-runner/local-session-handoff.js';

let savedMode: string | undefined;
let spawnKey = '';

beforeAll(async () => {
  // Boots the app once so orgs.db (users, API keys) is initialized.
  await getRequest();
  savedMode = process.env.AGENT_HUB_MODE;
  process.env.AGENT_HUB_MODE = 'local';
  const user = createUser({ username: `move-owner-${Date.now()}`, passwordHash: 'h' });
  spawnKey = createApiKey(user.id, spawnCredsKeyName('agent-session'), 1).token;
});
afterAll(() => {
  if (savedMode === undefined) delete process.env.AGENT_HUB_MODE;
  else process.env.AGENT_HUB_MODE = savedMode;
});

/** The app, with a hand-off that asks the route's check the way the real one does. */
function app(level: 'manual' | 'review' | 'push' | 'merge') {
  const seen: Array<LocalHandoffRequest> = [];
  const move = vi.fn(async (_deps: LocalHandoffDeps, req: LocalHandoffRequest) => {
    seen.push(req);
    const refusal = req.authorizeLevel?.(level, false) ?? req.authorizeLevel?.(level, true);
    if (refusal) {
      return { ok: false as const, status: 403, error: 'approval_required' as const, ...refusal };
    }
    return { ok: true as const, sessionId: 's1', agentId: null, relinkFailed: [] };
  }) as unknown as typeof moveLocalSessionToHub;
  const a = express();
  a.use(express.json());
  a.use(authMiddleware);
  a.use(createLocalSessionMoveRoutes({} as LocalHandoffDeps, { move, localServer: () => true }));
  return { request: supertest(a), seen };
}

describe('POST /api/sessions/:id/move-to-hub approval gate', () => {
  it('refuses a spawn key, or any presented key, when the move would ship', async () => {
    for (const key of [spawnKey, 'ahub_not-a-real-key']) {
      for (const level of ['push', 'merge'] as const) {
        const { request } = app(level);
        const res = await request
          .post('/api/sessions/s1/move-to-hub')
          .set('x-api-key', key)
          .send({ machineId: 'm1' });
        expect(res.status, `${level}`).toBe(403);
        expect(res.body.error).toBe('approval_required');
        expect(res.body.action).toBe(`finalize_${level}`);
      }
    }
  });

  it('lets the window move at any level, and an agent at a level that does not ship', async () => {
    const window = app('merge');
    const res = await window.request
      .post('/api/sessions/s1/move-to-hub')
      .set('x-agent-hub-session-id', 'parent-session')
      .send({ machineId: 'm1', automation: 'merge' });
    expect(res.status).toBe(200);
    expect(window.seen[0]?.authorizeLevel).toBeTypeOf('function');

    const agent = app('review');
    expect(
      (
        await agent.request
          .post('/api/sessions/s1/move-to-hub')
          .set('x-api-key', spawnKey)
          .send({ machineId: 'm1' })
      ).status,
    ).toBe(200);
  });
});

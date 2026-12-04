import '../test/setup.js';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import createLocalRunningTurnsRoutes, {
  type LocalRunningTurnsDeps,
} from './local-running-turns.js';

function app(deps: LocalRunningTurnsDeps) {
  const a = express();
  a.use(createLocalRunningTurnsRoutes(deps));
  return a;
}

describe('GET /api/local/running-turns', () => {
  it('lists the sessions with a turn running, with their names', async () => {
    const res = await request(
      app({
        isLocal: () => true,
        runningSessionIds: () => new Set(['s2', 's1']),
        sessionName: (id) => (id === 's1' ? 'Fix login' : null),
      }),
    ).get('/api/local/running-turns');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      turns: [
        { sessionId: 's1', name: 'Fix login' },
        { sessionId: 's2', name: null },
      ],
    });
  });

  it('is refused outside the desktop app', async () => {
    const res = await request(
      app({ isLocal: () => false, runningSessionIds: () => [], sessionName: () => null }),
    ).get('/api/local/running-turns');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('requires_local_mode');
  });
});

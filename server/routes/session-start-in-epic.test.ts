/** POST .../board/cards/:cardId/start-in-epic: who may call it and what it asks the worker start for. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import type { RouteDeps } from '../types.js';
import { autonomy } from '../test/autonomy.js';
import { setEpicWorkerStarter } from '../epic-worker-dispatch.js';
import createSessionDispatchRoutes from './session-dispatch.js';

const start = vi.fn();
const URL = '/api/projects/web/board/cards/card-1/start-in-epic';
const asUser = { authUserId: 'user-1', authRole: 'Owner', authViaPersonLogin: true };

const EPIC_SESSION = {
  owner_user_id: 'user-1',
  session_mode: 'scoping',
  linked_epic_id: 'epic-1',
};
let sessions: Record<string, Record<string, unknown>> = {};
let managerId: string | null = null;
let latestPlanning: string | null = null;
let option: ReturnType<typeof autonomy> | undefined;

function mount(auth: Record<string, unknown>) {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    Object.assign(req, auth);
    next();
  });
  const row = (id: string | null) => (id && sessions[id] ? { id, ...sessions[id] } : undefined);
  app.use(
    createSessionDispatchRoutes({
      findProject: (id: string) =>
        id === 'web'
          ? { id: 'web', name: 'Web', cwd: '/tmp/web', agents: [], autonomy: option }
          : null,
      stmts: {
        getKanbanCard: { get: () => ({ id: 'card-1', epic_id: 'epic-1' }) },
        getKanbanEpic: { get: () => ({ id: 'epic-1', manager_session_id: managerId }) },
        getSession: { get: row },
        getLatestEpicPlanningSession: { get: () => row(latestPlanning) },
      },
    } as unknown as RouteDeps),
  );
  return app;
}

beforeEach(() => {
  sessions = { mgr: { ...EPIC_SESSION, epic_planning: 0 } };
  managerId = 'mgr';
  latestPlanning = null;
  option = undefined;
  start.mockReset().mockReturnValue({
    status: 'started',
    sessionId: 's-1',
    agentId: 'web-dev',
    name: 'Card',
    mode: 'push',
    turn: Promise.resolve(),
  });
  setEpicWorkerStarter(start);
});
afterEach(() => setEpicWorkerStarter(null));

describe('POST start-in-epic', () => {
  it("starts the card as the caller, under the caller's epic session", async () => {
    const res = await request(mount(asUser)).post(URL).send({}).expect(201);
    expect(res.body).toEqual({ sessionId: 's-1', agentId: 'web-dev', name: 'Card', mode: 'push' });
    expect(start).toHaveBeenCalledWith({
      projectId: 'web',
      cardId: 'card-1',
      ownerUserId: 'user-1',
      parentSessionId: 'mgr',
      startedByPerson: true,
    });
  });

  const parentFor = async (body: Record<string, unknown> = {}) => {
    await request(mount(asUser)).post(URL).send(body).expect(201);
    return start.mock.lastCall![0].parentSessionId;
  };

  it('keeps the session under the planning Epic mode session it was started from', async () => {
    managerId = null;
    sessions = { plan: { ...EPIC_SESSION, epic_planning: null } };
    expect(await parentFor({ fromSessionId: 'plan' })).toBe('plan');
    // From the epic page, the session planning the epic is found by the server.
    sessions.plan.epic_planning = 1;
    latestPlanning = 'plan';
    expect(await parentFor()).toBe('plan');
  });

  it('never uses a session the caller cannot see the new one under', async () => {
    managerId = null;
    for (const bad of [
      { owner_user_id: 'user-2' },
      { linked_epic_id: 'epic-2' },
      { deleted_at: '2026-12-27 10:00:00' },
      { session_mode: 'chat' },
      { spike_card_id: 'card-9' },
      { spawned_from_session_id: 'other' },
    ]) {
      sessions = { from: { ...EPIC_SESSION, ...bad } };
      expect(await parentFor({ fromSessionId: 'from' })).toBeNull();
    }
  });

  it('refuses agent credentials', async () => {
    for (const auth of [
      { authViaApiKey: true, authRole: 'Owner' },
      { ...asUser, authViaUserApiKey: true, authSpawnSessionId: 'sess' },
    ]) {
      const res = await request(mount(auth)).post(URL).send({}).expect(403);
      expect(res.body.code).toBe('person_required');
    }
    expect(start).not.toHaveBeenCalled();
  });

  describe("a call with the person's API key", () => {
    const byKey = { ...asUser, authViaPersonLogin: false, authViaUserApiKey: true };
    const on = autonomy({ ownerUserId: 'creator' });
    const startedFor = async (caller: string | null) => {
      const call = request(mount(byKey)).post(URL);
      if (caller) call.set('x-agent-hub-gateway-caller', caller);
      await call.send({}).expect(201);
      return start.mock.lastCall![0];
    };
    const asPerson = {
      ownerUserId: 'user-1',
      parentSessionId: 'mgr',
      startedByPerson: true,
    };

    it.each([
      ['the option absent', undefined],
      ['the option off', { ...on, enabled: false }],
    ])('starts as the person whoever the desktop app says asked, with %s', async (_name, value) => {
      option = value;
      for (const caller of ['agent', 'person', null]) {
        expect(await startedFor(caller)).toMatchObject(asPerson);
      }
    });

    it("counts as a person's on a self-running project only when the desktop app says so", async () => {
      option = on;
      sessions.mgr!.owner_user_id = 'creator';
      expect(await startedFor('person')).toMatchObject({ ...asPerson, parentSessionId: null });
      for (const caller of ['agent', null]) {
        expect(await startedFor(caller)).toMatchObject({
          ownerUserId: 'creator',
          parentSessionId: 'mgr',
          startedByPerson: false,
        });
      }
    });
  });

  it('passes a refusal through with its reason', async () => {
    start.mockReturnValue({ status: 'refused', code: 'ineligible', error: 'Blocked' });
    const res = await request(mount(asUser)).post(URL).send({}).expect(409);
    expect(res.body).toEqual({ error: 'Blocked', code: 'epic_card_ineligible' });
  });
});

/** The project setting `signals`: what is stored, refused, and who may change it. */
import '../test/setup.js';
import type supertest from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { Request } from 'express';
import { getStmts } from '../db.js';
import { createMembership, deleteMembership } from '../memberships-store.js';
import { listNotifications } from '../notifications-store.js';
import { getActiveOrgId } from '../orgs.js';
import { findProject } from '../project-model.js';
import { createProject, getRequest } from '../test/helpers.js';
import { createUser } from '../users-store.js';
import { signalSettings, type SignalOwnerList } from '../../shared/utils/signals.js';
import { resolveSignalsPatch } from './signal-settings.js';

let request: supertest.Agent;
let ownerId: string;
beforeAll(async () => {
  request = await getRequest();
  ownerId = createUser({
    username: `signal-owner-${Date.now()}@example.com`,
    passwordHash: 'h',
    createdAt: '2026-01-01T00:00:00Z',
  }).id;
  createMembership(ownerId, getActiveOrgId(), 'User');
}, 60_000);

async function setup() {
  const projectId = (await createProject()).id as string;
  const patch = (signals: unknown, headers: Record<string, string> = {}) =>
    request.patch(`/api/projects/${projectId}`).set(headers).send({ signals });
  const stored = () => signalSettings(findProject(projectId));
  return { projectId, patch, stored };
}
const notices = (projectId: string) =>
  listNotifications(ownerId, {})
    .items.filter((n) => n.projectId === projectId)
    .map((n) => n.title);
const ON = { fileCards: true, autoCreateSessions: true };

describe('PATCH /api/projects/:projectId signals', () => {
  it('is all off by default, merges, is served, and null clears it', async () => {
    const { projectId, patch, stored } = await setup();
    const off = { fileCards: false, autoCreateSessions: false, buildLevel: 'manual' };
    expect(stored()).toEqual({
      sources: { logIssues: off, bugReports: off, infraAlerts: off },
      sessionOwnerUserId: null,
      cardsPerDay: 20,
      maxSessions: 2,
      epicId: null,
    });
    await patch({ sources: { logIssues: { fileCards: true } }, cardsPerDay: 5 }).expect(200);
    await patch({ sources: { logIssues: { buildLevel: 'push' } } }).expect(200);
    const served = (await request.get(`/api/projects/${projectId}`).expect(200)).body as {
      signals: unknown;
    };
    expect(served.signals).toEqual({
      ...signalSettings(null),
      sources: {
        logIssues: { fileCards: true, autoCreateSessions: false, buildLevel: 'push' },
        bugReports: off,
        infraAlerts: off,
      },
      cardsPerDay: 5,
    });
    await patch(null).expect(200);
    expect(findProject(projectId)).not.toHaveProperty('signals');
  });

  it('needs cards and an owner for sessions', async () => {
    const { patch, stored } = await setup();
    const refusal = async (signals: unknown) => {
      const res = await patch(signals).expect(400);
      return (res.body as { code: string }).code;
    };
    expect(await refusal({ sources: { logIssues: { autoCreateSessions: true } } })).toBe(
      'signals_sessions_need_cards',
    );
    expect(await refusal({ sources: { logIssues: ON } })).toBe('signals_owner_required');
    expect(await refusal({ sources: { logIssues: ON }, sessionOwnerUserId: 'nobody' })).toBe(
      'signals_owner_not_member',
    );
    expect(stored()).toEqual(signalSettings(null));

    await patch({ sources: { logIssues: ON }, sessionOwnerUserId: ownerId }).expect(200);
    expect(await refusal({ sessionOwnerUserId: null })).toBe('signals_owner_required');
    await patch({ sources: { logIssues: { fileCards: false } } }).expect(200);
    expect(stored().sources.logIssues).toMatchObject({
      fileCards: false,
      autoCreateSessions: false,
    });
  });

  it('keeps other changes possible after the owner left', async () => {
    const { projectId, patch } = await setup();
    await patch({ sources: { logIssues: ON }, sessionOwnerUserId: ownerId }).expect(200);
    deleteMembership(ownerId, getActiveOrgId());
    await patch({ maxSessions: 4 }).expect(200);
    const res = await patch({ sources: { bugReports: ON } }).expect(400);
    expect((res.body as { code: string }).code).toBe('signals_owner_not_member');
    const owners = (await request.get(`/api/projects/${projectId}/signals/owners`).expect(200))
      .body as SignalOwnerList;
    expect(owners.current).toMatchObject({ userId: ownerId, available: false });
    expect(owners.owners.map((o) => o.userId)).not.toContain(ownerId);
    createMembership(ownerId, getActiveOrgId(), 'User');
  });

  it.each([
    [{ cardsPerDay: 0 }],
    [{ maxSessions: 1.5 }],
    [{ sources: { logIssues: { buildLevel: 'ship' } } }],
    [{ sources: { email: ON } }],
    [{ epicId: 'no-such-epic' }],
    ['on'],
  ])('refuses %j', async (signals) => {
    const { patch, stored } = await setup();
    await patch(signals).expect(400);
    expect(stored()).toEqual(signalSettings(null));
  });

  it('is only for people', async () => {
    const { projectId, patch } = await setup();
    for (const headers of [
      { 'X-Agent-Hub-Session-Id': 's1' },
      { 'x-agent-hub-gateway-caller': 'agent' },
    ] as Array<Record<string, string>>) {
      const res = await patch({ sources: { logIssues: { fileCards: true } } }, headers).expect(403);
      expect((res.body as { code: string }).code).toBe('person_only');
    }
    await request
      .patch(`/api/projects/${projectId}/settings`)
      .set('X-Agent-Hub-Session-Id', 's1')
      .send({ signals: null })
      .expect(403);
  });

  it('lets only an Admin or Owner choose the session owner', async () => {
    const { projectId } = await setup();
    const project = { ...findProject(projectId)! };
    const as = (authRole: string, raw: unknown) =>
      resolveSignalsPatch(
        { authRole, get: () => undefined } as unknown as Request,
        getStmts(),
        project,
        raw,
      );
    const refused = { ok: false, status: 403, body: { code: 'signals_owner_requires_admin' } };
    expect(as('User', { sessionOwnerUserId: ownerId })).toMatchObject(refused);
    expect(as('User', { sources: { logIssues: { fileCards: true } } }).ok).toBe(true);
    for (const role of ['Admin', 'Owner']) {
      expect(as(role, { sessionOwnerUserId: ownerId })).toMatchObject({
        ok: true,
        newOwnerUserId: ownerId,
      });
    }
    project.signals = { ...signalSettings(null), sessionOwnerUserId: ownerId };
    expect(as('User', { sessionOwnerUserId: ownerId, maxSessions: 3 })).toMatchObject({
      ok: true,
      newOwnerUserId: null,
    });
    expect(as('User', null)).toMatchObject(refused);
  });

  it('tells the person who is set as owner', async () => {
    const { projectId, patch } = await setup();
    await patch({ sessionOwnerUserId: ownerId }).expect(200);
    await vi.waitFor(() =>
      expect(notices(projectId)).toEqual([
        expect.stringContaining('You own the signal sessions of'),
      ]),
    );
    await patch({ maxSessions: 3 }).expect(200);
    expect(notices(projectId)).toHaveLength(1);
  });
});

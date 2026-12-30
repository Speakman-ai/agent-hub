/** The acceptance case settings of a project, and what each way of creating a session makes of them. */
import { readFileSync } from 'fs';
import path from 'path';
import { beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../per-user-cli-spawn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../per-user-cli-spawn.js')>();
  return { ...actual, assertEngineCredsOrThrow: vi.fn() };
});

import type supertest from 'supertest';
import { getStmts } from '../db.js';
import type { SessionRow } from '../types.js';
import { createAgent, createCard, createProject, getRequest } from './helpers.js';

let request: supertest.Agent;
beforeAll(async () => {
  request = await getRequest();
}, 60_000);

type Settings = { acceptanceCases?: string; acceptanceCasesApproval?: string; name?: string };

describe('PATCH /api/projects/:projectId acceptance cases', () => {
  it('is absent by default, is stored and served, and null clears it', async () => {
    const { id } = await createProject();
    const url = `/api/projects/${id}`;
    const read = async () => (await request.get(url).expect(200)).body as Settings;
    expect(await read()).not.toHaveProperty('acceptanceCases');
    expect(await read()).not.toHaveProperty('acceptanceCasesApproval');

    await request.patch(url).send({ acceptanceCases: 'on' }).expect(200);
    await request.patch(url).send({ acceptanceCasesApproval: 'auto' }).expect(200);
    expect(await read()).toMatchObject({ acceptanceCases: 'on', acceptanceCasesApproval: 'auto' });

    await request
      .patch(url)
      .send({ acceptanceCases: null, acceptanceCasesApproval: null })
      .expect(200);
    expect(await read()).not.toHaveProperty('acceptanceCases');
    expect(await read()).not.toHaveProperty('acceptanceCasesApproval');
  });

  it.each([
    [{ acceptanceCases: true }, /acceptanceCases must be "off", "on"/],
    [{ acceptanceCasesApproval: 'agent' }, /acceptanceCasesApproval must be "person", "auto"/],
  ])('refuses %j and changes nothing', async (body, error) => {
    const { id, name } = await createProject();
    const url = `/api/projects/${id}`;
    const res = await request
      .patch(url)
      .send({ name: 'renamed', ...body })
      .expect(400);
    expect((res.body as { error: string }).error).toMatch(error);
    expect(((await request.get(url).expect(200)).body as Settings).name).toBe(name);
  });

  it('is only for people', async () => {
    const { id } = await createProject();
    const res = await request
      .patch(`/api/projects/${id}`)
      .set('X-Agent-Hub-Session-Id', 'some-session')
      .send({ acceptanceCasesApproval: 'auto' })
      .expect(403);
    expect((res.body as { code: string }).code).toBe('person_only');
  });
});

describe('the approval of a new session', () => {
  const approval = (id: string) =>
    (getStmts().getSession.get(id) as SessionRow).acceptance_case_approval;

  it('is the project default for a chat, an assigned card and a forward, and stays', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const agentId = (await createAgent({ projectId })).id as string;
    const chat = async () =>
      (
        (await request.post(`/api/agents/${agentId}/sessions`).send({ name: 'Chat' })).body as {
          id: string;
        }
      ).id;
    const setDefault = (acceptanceCasesApproval: string) =>
      request.patch(`/api/projects/${projectId}`).send({ acceptanceCasesApproval }).expect(200);

    const before = await chat();
    await setDefault('auto');
    const after = await chat();
    const card = await createCard(projectId, { title: 'Build it' });
    const assigned = await request
      .post(`/api/projects/${projectId}/board/cards/${card.id}/assign`)
      .send({ agentId })
      .expect(200);
    const forwarded = await request
      .post(`/api/projects/${projectId}/sessions/dispatch`)
      .send({ agentId, prompt: 'Build it' });
    expect(forwarded.status).toBeLessThan(300);

    await setDefault('person');
    expect(approval(before)).toBe('person');
    expect(approval(after)).toBe('auto');
    expect(approval((assigned.body as { sessionId: string }).sessionId)).toBe('auto');
    expect(approval((forwarded.body as { sessionId: string }).sessionId)).toBe('auto');
  });

  it('is in the payloads that clients draw the toggle from', async () => {
    const projectId = (await createProject()).id as string;
    const agentId = (await createAgent({ projectId })).id as string;
    await request
      .patch(`/api/projects/${projectId}`)
      .send({ acceptanceCasesApproval: 'auto' })
      .expect(200);
    const url = `/api/agents/${agentId}/sessions`;
    const created = await request.post(url).send({ name: 'Chat' });
    expect(created.body).toMatchObject({ acceptance_case_approval: 'auto' });
    const { id } = created.body as { id: string };
    const read = await request.get(`/api/sessions/${id}`).expect(200);
    expect(read.body).toMatchObject({ acceptance_case_approval: 'auto' });
    const listed = await request.get(url).expect(200);
    expect(listed.body).toContainEqual(
      expect.objectContaining({ id, acceptance_case_approval: 'auto' }),
    );
  });

  it('cannot be missed by a new way of creating sessions: there is one INSERT', () => {
    const db = readFileSync(path.join(import.meta.dirname, '../db.ts'), 'utf8');
    expect(db.match(/INSERT INTO sessions \(/g)).toHaveLength(1);
    expect(db).toMatch(/INSERT INTO sessions \([^)]*acceptance_case_approval\)/);
  });
});

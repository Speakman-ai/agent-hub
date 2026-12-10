/**
 * New autonomous epics and phases dispatch DEFAULT_TICKETS_AT_ONCE (2) tickets
 * at a time. The create statements set the value explicitly (not just via the
 * column DEFAULT) so DBs whose tables carry an older column default agree.
 */
import type supertest from 'supertest';
import { getRequest, createProject } from './helpers.js';
import type { KanbanEpicRow, KanbanPhaseRow } from '../types.js';

let request: supertest.Agent;

beforeAll(async () => {
  request = await getRequest();
});

describe('autonomous default concurrency', () => {
  it('defaults a new epic to 2 tickets at once', async () => {
    const project = await createProject();
    const projectId = project.id as string;

    const epicRes = await request
      .post(`/api/projects/${projectId}/board/epics`)
      .send({ name: 'Default Concurrency Epic' })
      .expect(200);
    const epic = epicRes.body as KanbanEpicRow;

    expect(epic.autonomous_max_concurrent).toBe(2);
  });

  it('defaults a new phase to 2 tickets at once', async () => {
    const project = await createProject();
    const projectId = project.id as string;

    const epicRes = await request
      .post(`/api/projects/${projectId}/board/epics`)
      .send({ name: 'Phase Default Epic' })
      .expect(200);
    const epicId = (epicRes.body as KanbanEpicRow).id;

    const phaseRes = await request
      .post(`/api/projects/${projectId}/board/phases`)
      .send({ epicId, name: 'Build' })
      .expect(200);
    const phase = phaseRes.body as KanbanPhaseRow;

    expect(phase.autonomous_max_concurrent).toBe(2);
  });
});

import type supertest from 'supertest';
import { beforeAll, expect, it } from 'vitest';
import { listNotifications } from '../notifications-store.js';
import { getActiveOrgId } from '../orgs.js';
import { createMembership } from '../memberships-store.js';
import { createUser } from '../users-store.js';
import { listReports, reportWire } from '../operations-report-store.js';
import { findProject } from '../project-model.js';
import { autonomy } from '../test/autonomy.js';
import { createProject, getRequest } from '../test/helpers.js';
import {
  REPORTS_OFF_PROJECT,
  REPORTS_PROJECT,
  seedOperationsReports,
} from './operations-reports.js';
import type { Send } from './always-ask.js';

let request: supertest.Agent;
beforeAll(async () => {
  request = await getRequest();
}, 60_000);

it('makes the weeks the feature map names, once', async () => {
  const username = 'reports-fixture@example.com';
  const { id: ownerUserId } = createUser({ username, passwordHash: 'h' });
  createMembership(ownerUserId, getActiveOrgId(), 'Owner');
  await createProject({ id: REPORTS_PROJECT, name: 'Reports' });
  const project = findProject(REPORTS_PROJECT)!;
  project.autonomy = autonomy({ ownerUserId, totalSpend: { monthlyUsd: 500 } });
  const send: Send = async (method, url, json) => {
    const res = await request[method.toLowerCase() as 'get'](url).send(json as object);
    if (res.status >= 300) throw new Error(`${method} ${url}: ${res.status}`);
    return res.body;
  };
  const seed = (projectId: string) =>
    seedOperationsReports({ send, broadcast: () => {}, projectId });
  await seed(REPORTS_PROJECT);
  await seed(REPORTS_PROJECT);
  await seed(REPORTS_OFF_PROJECT);

  const [full, failed, empty, ...more] = listReports(REPORTS_PROJECT, 9).map(reportWire);
  expect(more).toEqual([]);
  const figure = (report: typeof full, key: string, name: string) =>
    report!.content.sections.find((s) => s.key === key)?.figures.find((f) => f.key === name)?.value;
  expect(full!.summary).toMatch(
    /3 cards and 1 epic.*Deploys in this period: 2.*This period cost \$/,
  );
  expect(figure(full, 'shipped', 'epics')).toBe(1);
  expect(figure(full, 'deploys', 'deploys')).toBe(2);
  expect(figure(full, 'deploys', 'rollbacks')).toBe(1);
  expect(figure(full, 'costs', 'hosting')).toBeGreaterThan(0);
  expect(figure(full, 'signals', 'opened')).toBe(2);
  expect(figure(full, 'signals', 'closed')).toBe(1);
  expect(figure(full, 'pauses', 'stops')).toBe(1);
  expect(figure(full, 'restore_drills', 'failed')).toBe(1);

  expect(failed).toMatchObject({ summary: null, summaryNote: expect.any(String) });
  expect(figure(failed, 'shipped', 'cards')).toBe(1);
  expect(figure(failed, 'deploys', 'deploys')).toBe(1);

  expect(figure(empty, 'shipped', 'cards')).toBe(0);
  expect(figure(empty, 'deploys', 'deploys')).toBe(0);
  const inbox = listNotifications(ownerUserId, {}).items;
  expect(inbox.filter((n) => n.category === 'operations_report')).toHaveLength(3);
  expect(listReports(REPORTS_OFF_PROJECT, 1)).toEqual([]);
  delete project.autonomy;
});

import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { beforeAll, expect, it } from 'vitest';
import { listReports, reportWire } from '../operations-report-store.js';
import { projectAcquisition } from '../project-acquisition.js';
import { findProject } from '../project-model.js';
import { autonomy } from '../test/autonomy.js';
import { createProject, getRequest } from '../test/helpers.js';
import { sourcePeriod } from '../../shared/utils/projectAcquisition.js';
import { goalMeasureSource } from '../goal-measure-registry.js';
import { currentDbHandle } from '../db.js';
import { getActiveOrgId } from '../orgs.js';
import '../project-goals.js';
import { createCheckout } from './bulk/create-hub.js';
import {
  SIGN_UP_PROJECTS,
  SOURCES_PROJECT,
  commitSignUpPage,
  seedVisitorSources,
  sourceDays,
} from './visitor-sources.js';

beforeAll(async () => {
  await getRequest();
}, 60_000);

it('shows the figures the feature map names, and a report with them, once', async () => {
  await createProject({ id: SOURCES_PROJECT, name: 'Sources' });
  const project = findProject(SOURCES_PROJECT)!;
  project.autonomy = autonomy({});
  project.cwd = path.join(mkdtempSync(path.join(tmpdir(), 'sources-')), 'shop');
  createCheckout(project.cwd, 'Shop');
  commitSignUpPage(project.cwd);
  await seedVisitorSources(project, () => {});
  await seedVisitorSources(project, () => {});

  const { earlier, later } = sourceDays();
  const { days, signUpPage } = projectAcquisition(project, sourcePeriod(30))!;
  expect(signUpPage.path).toBe('/sign-up');
  expect(days.map((d) => [d.day, d.visits, d.signUps])).toEqual([
    [later, 15, 4],
    [earlier, 3, 0],
  ]);
  const reports = listReports(SOURCES_PROJECT, 9).map(reportWire);
  expect(reports).toHaveLength(1);
  const section = reports[0]!.content.sections.find((s) => s.key === 'visitor_sources')!;
  expect(section.lists[0]!.items.map((i) => i.title)).toEqual([
    'news.example',
    'forum.example',
    'spring-launch',
    'search.example',
  ]);
});

it.each([
  ['unmeasured', { visits: 7, signUps: null }, 7, null],
  ['none', { visits: 7, signUps: 0 }, 7, 0],
  ['quiet', { visits: 0, signUps: 0 }, 0, 0],
] as const)('has a project whose sign-ups are %s', async (kind, totals, visits, signUps) => {
  const id = SIGN_UP_PROJECTS[kind];
  await createProject({ id, name: kind });
  const project = findProject(id)!;
  project.autonomy = autonomy({});
  project.cwd = path.join(mkdtempSync(path.join(tmpdir(), 'sign-ups-')), 'shop');
  createCheckout(project.cwd, 'Shop');
  commitSignUpPage(project.cwd);
  await seedVisitorSources(project, () => {});

  expect(projectAcquisition(project, sourcePeriod(7))!.totals).toEqual(totals);
  expect(projectAcquisition(project, sourcePeriod(30))!.totals.visits).toBe(7);
  const value = (source: string) =>
    goalMeasureSource(source)!.read({
      ...{ project, org: currentDbHandle(), orgId: getActiveOrgId(), now: Date.now() },
      measure: { id: 'm', name: 'M', source, unit: null },
    });
  expect(value('visits')).toEqual({ value: visits });
  expect(value('sign_ups')).toEqual(
    signUps === null ? { unreadable: expect.stringContaining('were not') } : { value: signUps },
  );
});

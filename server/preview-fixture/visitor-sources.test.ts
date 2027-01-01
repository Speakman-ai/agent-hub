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
import { createCheckout } from './bulk/create-hub.js';
import {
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

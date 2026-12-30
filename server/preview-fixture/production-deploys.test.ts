import '../test/setup.js';
import { beforeAll, expect, it } from 'vitest';
import { withDeploymentHealth } from '../deploy/deploy-health-store.js';
import { listDeployments } from '../deploy/deployment-store.js';
import { setProjects, getProjects } from '../project-model.js';
import { deployUnderWay } from '../preview/production-release.js';
import { autonomy } from '../test/autonomy.js';
import { getRequest } from '../test/helpers.js';
import type { Project } from '../types.js';
import {
  productionDeployNotes,
  productionDeployOutcome,
  productionDeployRange,
} from '../../shared/utils/productionDeploy.js';
import {
  DEPLOY_WAITS_PROJECT,
  PRODUCTION_DEPLOYS_PROJECT,
  seedProductionDeploys,
} from './production-deploys.js';

beforeAll(() => getRequest(), 60_000);

it('shows a deploy in each outcome a person can meet, once', () => {
  setProjects([
    ...getProjects(),
    {
      ...{ id: PRODUCTION_DEPLOYS_PROJECT, name: 'Paused', agents: [] },
      autonomy: autonomy({ paused: true }),
    } as unknown as Project,
  ]);
  const rows = () => listDeployments(PRODUCTION_DEPLOYS_PROJECT).map(withDeploymentHealth);
  seedProductionDeploys(PRODUCTION_DEPLOYS_PROJECT, 'f'.repeat(40));
  seedProductionDeploys(PRODUCTION_DEPLOYS_PROJECT, 'f'.repeat(40));
  seedProductionDeploys('self-running-active', 'f'.repeat(40));
  expect(rows().map((d) => productionDeployOutcome(d).label)).toEqual([
    'verified',
    'failed',
    'verified',
    'rolled back',
    'verified',
  ]);
  expect(productionDeployRange(rows()[0]!)).toBe('1a7c0de to fffffff, 5 commits');
  expect(productionDeployNotes(rows()[2]!)[0]).toContain('new database schema');
  expect(listDeployments('self-running-active')).toEqual([]);
});

it('shows one that waits for approval after a verified one, once', () => {
  setProjects([
    ...getProjects(),
    {
      ...{ id: DEPLOY_WAITS_PROJECT, name: 'Waits', agents: [] },
      autonomy: autonomy(),
    } as unknown as Project,
  ]);
  seedProductionDeploys(DEPLOY_WAITS_PROJECT, 'f'.repeat(40));
  seedProductionDeploys(DEPLOY_WAITS_PROJECT, 'f'.repeat(40));
  const rows = listDeployments(DEPLOY_WAITS_PROJECT).map(withDeploymentHealth);
  expect(rows.map((d) => productionDeployOutcome(d).label)).toEqual([
    'waits for approval',
    'verified',
  ]);
  expect(productionDeployRange(rows[0]!)).toBe('fffffff to 5add1e5, 2 commits');
  expect(deployUnderWay(DEPLOY_WAITS_PROJECT)).toBe(rows[0]!.id);
});

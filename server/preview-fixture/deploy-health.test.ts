import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeAll, expect, it } from 'vitest';
import { deploymentHealth, listOpenHealthChecks } from '../deploy/deploy-health-store.js';
import { listDeployments } from '../deploy/deployment-store.js';
import { getProjects } from '../project-model.js';
import { autonomy } from '../test/autonomy.js';
import { getRequest } from '../test/helpers.js';
import type { Project } from '../types.js';
import { createCheckout } from './bulk/create-hub.js';
import { seedDeployHealth } from './deploy-health.js';

beforeAll(async () => {
  await getRequest();
}, 60_000);

it('makes a verified, a rolled back and an unhealthy deployment, once', async () => {
  const cwd = path.join(mkdtempSync(path.join(os.tmpdir(), 'seed-health-')), 'shop');
  createCheckout(cwd, 'Shop');
  const project = {
    ...{ id: 'seed-health', name: 'Shop', cwd, agents: [] },
    autonomy: autonomy({ ownerUserId: null }),
  } as unknown as Project;
  getProjects().push(project);

  await seedDeployHealth(project.id, () => {});
  const shown = () =>
    listDeployments(project.id)
      .map((d) => `${d.environment} ${d.trigger} ${deploymentHealth(d.id)?.state}`)
      .reverse();
  const expected = [
    'production manual verified',
    'production manual rolled_back',
    'production auto_rollback verified',
    'staging manual unhealthy',
  ];
  expect(shown()).toEqual(expected);
  expect(project.autonomy).toMatchObject({ paused: true, pausedReason: 'deploy_unhealthy' });
  expect(listOpenHealthChecks().filter((c) => c.project_id === project.id)).toEqual([]);

  await seedDeployHealth(project.id, () => {});
  expect(shown()).toEqual(expected);
}, 60_000);

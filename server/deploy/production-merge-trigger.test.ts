/** The merge trigger a self-running project has from its creation, and no other project. */
import '../test/setup.js';
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import type supertest from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import config from '../config.js';
import { createLaunchRun, patchLaunchRun } from '../launch-run-store.js';
import { listLogSources } from '../logs/log-sources-store.js';
import { deleteProjectScopedRows } from '../project-owner-cascade.js';
import { wireProduction } from '../preview/production-wiring.js';
import { getRequest } from '../test/helpers.js';
import type { Project, RouteDeps } from '../types.js';
import { maybeRunDeployTriggers } from './deploy-trigger-hook.js';
import {
  createTrigger,
  deleteTrigger,
  listTriggersForProject,
  updateTrigger,
} from './deployment-trigger-store.js';
import { ensureMergeTrigger, ensureMergeTriggerFor } from './production-merge-trigger.js';

let request: supertest.Agent;
let deps: RouteDeps;
beforeAll(async () => {
  request = await getRequest();
  deps = (await import('../index.js')).routeDeps as RouteDeps;
}, 60_000);

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd });

function repository(branch = 'main'): string {
  const cwd = mkdtempSync(path.join(tmpdir(), 'ah-merge-trigger-'));
  git(cwd, 'init', '-q', '-b', branch);
  writeFileSync(path.join(cwd, 'a'), '');
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', 'a');
  return cwd;
}

async function create(over: object = {}): Promise<Project> {
  const id = `mt-${randomUUID().slice(0, 8)}`;
  await request
    .post('/api/projects')
    .send({ id, cwd: repository(), ...over })
    .expect(201);
  return deps.findProject(id)!;
}
const selfRunning = () => create({ autonomy: { level: 'supervised' } });
const triggers = (p: Project) =>
  listTriggersForProject(p.id).map((t) => [
    t.environment_name,
    t.event,
    t.branch_pattern,
    t.enabled,
  ]);
const OURS = ['production', 'merge', 'main', 1];

describe('creating a project', () => {
  it('with the option makes the trigger and the log source, once', async () => {
    const project = await selfRunning();
    await vi.waitFor(() => expect(triggers(project)).toEqual([OURS]));
    await wireProduction(project);
    expect(triggers(project)).toEqual([OURS]);
    expect(listLogSources(project.id).map((s) => [s.name, s.builtIn])).toEqual([
      ['Production app', true],
    ]);
  });

  it('without the option makes neither, now or at a merge', async () => {
    const project = await create();
    await wireProduction(project);
    await maybeRunDeployTriggers(project, 'merge', ['refs/heads/main'], {
      broadcast: vi.fn(),
      config,
      findProject: () => project,
    });
    expect(triggers(project)).toEqual([]);
    expect(listLogSources(project.id)).toEqual([]);
  });
});

describe('the trigger', () => {
  async function without(): Promise<Project> {
    const project = await create();
    project.autonomy = { enabled: true, level: 'self_running', ownerUserId: null } as never;
    return project;
  }

  it('is made at the first merge of a project older than it, which it then deploys', async () => {
    const project = await without();
    const prepareCheckout = vi.fn(async () => {
      throw new Error('read no further');
    });
    const merge = () =>
      maybeRunDeployTriggers(project, 'merge', ['refs/heads/main'], {
        ...{ broadcast: vi.fn(), config, findProject: () => project, prepareCheckout },
        log: () => {},
      });
    await merge();
    expect(triggers(project)).toEqual([OURS]);
    expect(prepareCheckout).toHaveBeenCalledTimes(1);
    await merge();
    expect(prepareCheckout).toHaveBeenCalledTimes(2);
    expect(triggers(project)).toEqual([OURS]);
  });

  it('deploys nothing that arrives while the project is paused', async () => {
    const project = await without();
    project.autonomy!.paused = true;
    const prepareCheckout = vi.fn();
    await maybeRunDeployTriggers(project, 'merge', ['refs/heads/main'], {
      ...{ broadcast: vi.fn(), config, findProject: () => project, prepareCheckout },
    });
    expect(prepareCheckout).not.toHaveBeenCalled();
  });

  it('is not there while the project is launched, and no part of the app is deployed', async () => {
    const project = await without();
    createLaunchRun(project, { description: 'An app', createdBy: null });
    await wireProduction(project);
    const prepareCheckout = vi.fn(async () => {
      throw new Error('read no further');
    });
    const merge = () =>
      maybeRunDeployTriggers(project, 'merge', ['refs/heads/main'], {
        ...{ broadcast: vi.fn(), config, findProject: () => project, prepareCheckout },
        log: () => {},
      });
    await merge();
    await merge();
    expect(triggers(project)).toEqual([]);
    expect(prepareCheckout).not.toHaveBeenCalled();
    // What the launch does once its own deploy is verified.
    ensureMergeTriggerFor(project, 'main');
    patchLaunchRun(project.id, { state: 'done' });
    await merge();
    expect(triggers(project)).toEqual([OURS]);
    expect(prepareCheckout).toHaveBeenCalledTimes(1);
  });

  it('stays deleted, off or changed when a person made it so', async () => {
    const project = await without();
    await ensureMergeTrigger(project);
    const [trigger] = listTriggersForProject(project.id);
    updateTrigger(project.id, trigger!.id, { enabled: false });
    await ensureMergeTrigger(project);
    expect(triggers(project)).toEqual([['production', 'merge', 'main', 0]]);
    updateTrigger(project.id, trigger!.id, { branchPattern: 'release/*' });
    git(project.cwd!, 'branch', '-m', 'main', 'master');
    await ensureMergeTrigger(project);
    expect(triggers(project)).toEqual([['production', 'merge', 'release/*', 0]]);
    deleteTrigger(project.id, trigger!.id);
    await ensureMergeTrigger(project);
    expect(triggers(project)).toEqual([]);
  });

  it('follows the default branch', async () => {
    const project = await without();
    await ensureMergeTrigger(project);
    git(project.cwd!, 'branch', '-m', 'main', 'master');
    await ensureMergeTrigger(project);
    expect(triggers(project)).toEqual([['production', 'merge', 'master', 1]]);
  });

  it('is not added beside one a person made', async () => {
    const project = await without();
    createTrigger({
      ...{ projectId: project.id, environmentName: 'production' },
      ...{ event: 'merge', branchPattern: '*' },
    });
    await ensureMergeTrigger(project);
    expect(triggers(project)).toEqual([['production', 'merge', '*', 1]]);
  });

  it('is left for later without a repository', async () => {
    const project = await without();
    project.cwd = '/nowhere';
    await ensureMergeTrigger(project);
    expect(triggers(project)).toEqual([]);
  });

  it('goes with the project, whose id an ordinary one can get', async () => {
    const project = await selfRunning();
    await vi.waitFor(() => expect(triggers(project)).toEqual([OURS]));
    deleteProjectScopedRows(deps.stmts, project);
    expect(triggers(project)).toEqual([]);
    expect(listLogSources(project.id)).toEqual([]);
  });
});

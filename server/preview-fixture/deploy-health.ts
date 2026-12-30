/**
 * Deploys with a health check on a self-running project: in production one that
 * was verified, one that was rolled back and the rollback itself, and in staging
 * a first one that is unhealthy with nothing to go back to, which paused the
 * project. The real orchestrator and watcher make them, with an app that answers
 * as told and a clock that does not wait.
 *
 * The addresses of production and staging never resolve, so a deploy made there
 * by hand fails its check within a minute wherever this runs. `demo` asks a real
 * public page, and is verified where the environment reaches the internet.
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import config from '../config.js';
import { loadDeployConfig } from '../deploy/deploy-config.js';
import { createDeployHealthWatch } from '../deploy/deploy-health-watch.js';
import { triggerDeployment } from '../deploy/deploy-orchestrator.js';
import { loadEffectiveDeployConfig, saveDeploySettings } from '../deploy/deploy-settings-store.js';
import { buildDeployOrchestratorDeps } from '../deploy/deploy-trigger-hook.js';
import { prepareDeploymentCheckout } from '../deploy/deployment-checkout.js';
import { getDeployment, listDeployments } from '../deploy/deployment-store.js';
import { handleBroadcastForNotifications } from '../notification-fanout.js';
import { automaticWorkOwner } from '../project-autonomy.js';
import { pauseAutomaticWork } from '../project-autonomy-pause.js';
import { findProject, saveProjects } from '../project-model.js';
import type { BroadcastFn } from '../types.js';

const environment = (url: string) => ({
  approval: false,
  'runs-on': 'host',
  health: { url, status: 200, start_timeout_seconds: 30, window_seconds: 30 },
  steps: [
    { name: 'Publish the start page', run: 'echo "published $(git rev-parse --short HEAD)"' },
  ],
});

function commit(cwd: string, message: string): void {
  const who = ['-c', 'user.name=Agent Hub Preview', '-c', 'user.email=preview@example.com'];
  execFileSync('git', [...who, 'commit', '-q', '--allow-empty', '-m', message], {
    cwd,
    stdio: 'pipe',
  });
}

export async function seedDeployHealth(projectId: string, broadcast: BroadcastFn): Promise<void> {
  if (listDeployments(projectId).length > 0) return;
  const project = findProject(projectId)!;
  saveDeploySettings(
    project,
    {
      production: environment('https://shop.example.invalid/healthz'),
      staging: environment('https://staging.example.invalid/healthz'),
      demo: environment('https://example.com/'),
    },
    null,
    automaticWorkOwner(project),
  );

  let clock = Date.now() - 60 * 60 * 1000;
  let answer = 200;
  const orchestrator = buildDeployOrchestratorDeps({
    broadcast,
    config,
    findProject,
    prepareCheckout: prepareDeploymentCheckout,
    overrides: { now: () => clock },
  });
  const watch = createDeployHealthWatch({
    broadcast,
    findProject,
    orchestrator,
    prepareCheckout: prepareDeploymentCheckout,
    pause: (id, reason) =>
      pauseAutomaticWork(findProject(id)!, reason, { saveProjects, broadcast }),
    notify: (event) => handleBroadcastForNotifications(event, { broadcast }),
    projectViewers: () => [],
    poll: async () => ({ status: answer, error: null }),
    now: () => clock,
  });

  async function watchFor(seconds: number): Promise<void> {
    for (let s = 0; s < seconds; s += 10) {
      clock += 10_000;
      await watch.tick();
    }
  }
  async function deploy(name: string): Promise<void> {
    const checkout = await prepareDeploymentCheckout({ project, ref: 'main' });
    await triggerDeployment(
      {
        projectId,
        environment: name,
        ref: checkout.resolvedRef,
        worktreePath: checkout.worktreePath,
        config: await loadEffectiveDeployConfig(project, () =>
          loadDeployConfig(path.join(checkout.worktreePath, '.agent-hub', 'deploy.yaml')),
        ),
        startedByPerson: true,
        triggeredBy: automaticWorkOwner(project),
        cleanupWorktreeOnTerminal: true,
      },
      orchestrator,
    );
  }

  await deploy('production');
  await watchFor(50);

  commit(project.cwd!, 'Rework the start page');
  answer = 500;
  await deploy('production');
  await watchFor(30);
  const rollback = listDeployments(projectId).find((d) => d.trigger === 'auto_rollback');
  if (!rollback) throw new Error(`Preview fixture: ${projectId} rolled nothing back`);
  for (let i = 0; getDeployment(rollback.id)?.status !== 'success'; i++) {
    if (i > 300) throw new Error(`Preview fixture: the rollback of ${projectId} did not finish`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  answer = 200;
  await watchFor(60);

  answer = 503;
  await deploy('staging');
  await watchFor(40);
}

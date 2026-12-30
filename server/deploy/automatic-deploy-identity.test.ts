/**
 * Whose git host login an automatic deploy uses, from each trigger through the
 * real orchestrator. The person who set the trigger up is not the project's owner.
 */
import '../test/setup.js';
import { mkdtemp } from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { RunnerBackend } from '../finalize/runner-backend.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import '../project-autonomy-owner.js';
import { autonomy } from '../test/autonomy.js';
import { getRequest } from '../test/helpers.js';
import type {
  AppConfig,
  DeploymentEnvironmentScheduleRow,
  DeploymentEnvironmentReleaseGateRow,
  DeploymentEnvironmentTriggerRow,
  Project,
} from '../types.js';
import { createUser } from '../users-store.js';
import { parseDeployConfig } from './deploy-config.js';
import { runScheduledDeployment } from './deploy-schedule-ticker.js';
import { maybeRunDeployTriggers } from './deploy-trigger-hook.js';
import { listDeployments } from './deployment-store.js';
import { fireReleaseGate } from './release-gate-ticker.js';

const TRIGGER_AUTHOR = 'trigger-author';
const CONFIG = parseDeployConfig(
  'version: 1\nenvironments:\n  prod:\n    steps:\n      - run: ./x.sh\n',
);

let owner: string;

beforeAll(async () => {
  vi.stubEnv('DEPLOY_ACQUIRE_BACKOFF_MS', '0');
  await getRequest();
  owner = createUser({
    username: `deploy-owner-${Date.now()}@example.com`,
    passwordHash: 'h',
    createdAt: '2026-01-01T00:00:00Z',
  }).id;
  createMembership(owner, getActiveOrgId(), 'Admin');
}, 60_000);
afterAll(() => vi.unstubAllEnvs());

type Kind = 'schedule' | 'release_gate' | 'push';

let seq = 0;

/** Fire one trigger and return the deploy it made and whose login it asked for. */
async function fire(kind: Kind, option: Project['autonomy']) {
  const project = { id: `ident-${++seq}`, name: 'P', autonomy: option } as unknown as Project;
  const resolveGithubToken = vi.fn(async (_userId: string) => 'token');
  // The login is resolved before a runner is asked for, so none is needed.
  const acquire = vi.fn(async () => {
    throw new Error('no runner in this test');
  });
  const deps = {
    broadcast: vi.fn(),
    config: {} as AppConfig,
    findProject: () => project,
    prepareCheckout: async () => ({
      worktreePath: await mkdtemp(path.join(os.tmpdir(), 'ident-test-')),
      resolvedRef: 'sha',
    }),
    loadConfig: async () => CONFIG,
    isEnvironmentDeployable: () => true,
    orchestratorDeps: {
      resolveGithubToken,
      runnerBackend: { kind: 'fake', acquire } as unknown as RunnerBackend,
    },
    log: vi.fn(),
  };
  const row = {
    id: 'row-1',
    project_id: project.id,
    environment_name: 'prod',
    ref: 'main',
    owner_user_id: TRIGGER_AUTHOR,
    enabled: 1,
  };
  if (kind === 'schedule') {
    const schedule = { ...row, cron: '0 3 * * *' } as DeploymentEnvironmentScheduleRow;
    await runScheduledDeployment(schedule, { ...deps, getSchedule: () => schedule });
  } else if (kind === 'release_gate') {
    const gate = {
      ...row,
      status: 'armed',
      session_ids: '["s1"]',
      epic_ids: '[]',
    } as unknown as DeploymentEnvironmentReleaseGateRow;
    await fireReleaseGate(gate, {
      ...deps,
      getReleaseGate: () => gate,
      resolvers: { sessionState: () => 'complete', epicState: () => 'complete' },
      markReleaseGateFired: () => true,
    } as unknown as Parameters<typeof fireReleaseGate>[1]);
  } else {
    await maybeRunDeployTriggers(project, 'push', ['refs/heads/main'], {
      ...deps,
      findMatchingTriggers: () => [row as unknown as DeploymentEnvironmentTriggerRow],
    });
  }
  const [deployment] = listDeployments(project.id);
  if (deployment && deployment.status !== 'awaiting_approval')
    await vi.waitFor(() => expect(acquire).toHaveBeenCalled());
  return { deployment, logins: resolveGithubToken.mock.calls.map(([userId]) => userId) };
}

describe.each<[Kind, string, string | null]>([
  ['schedule', 'triggeredBySchedule', TRIGGER_AUTHOR],
  ['release_gate', 'triggeredByReleaseGate', TRIGGER_AUTHOR],
  ['push', 'triggeredByEvent', null],
])('a %s deploy', (kind, metaKey, withoutOption) => {
  it("uses the project owner's login on a self-running project, and still says what triggered it", async () => {
    const { deployment, logins } = await fire(
      kind,
      autonomy({ ownerUserId: owner, alwaysAskRemoved: ['production_deploy'] }),
    );
    expect(logins).toEqual([owner]);
    expect(deployment).toMatchObject({ trigger: kind, triggered_by: owner });
    expect(JSON.parse(String(deployment!.meta))).toHaveProperty(metaKey);
  });

  it('waits for a person while production deploys are on the always-ask list', async () => {
    const { deployment, logins } = await fire(kind, autonomy({ ownerUserId: owner }));
    expect(deployment!.status).toBe('awaiting_approval');
    expect(logins).toEqual([]);
  });

  it('does not start when that owner is gone, instead of using someone else', async () => {
    const { deployment, logins } = await fire(kind, autonomy({ ownerUserId: 'deleted-user' }));
    expect(deployment).toBeUndefined();
    expect(logins).toEqual([]);
  });

  it.each([
    ['without the option', undefined],
    ['with it off', autonomy({ enabled: false, ownerUserId: 'deleted-user' })],
  ])('is unchanged %s', async (_name, option) => {
    const { deployment, logins } = await fire(kind, option);
    expect(deployment).toMatchObject({ trigger: kind, triggered_by: withoutOption });
    expect(logins).toEqual(withoutOption ? [withoutOption] : []);
  });
});

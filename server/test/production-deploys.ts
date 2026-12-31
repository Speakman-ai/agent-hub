/**
 * A Hub with a production pool and edge, for tests of deploys. Hosts, the edge machine
 * and the clock are simulated: nothing is built, no container starts, no AWS is called.
 */
import { vi } from 'vitest';
import config from '../config.js';
import { parseDeployConfig } from '../deploy/deploy-config.js';
import { createDeployHealthWatch } from '../deploy/deploy-health-watch.js';
import type { HealthPoll } from '../deploy/deploy-health.js';
import type { DeployOrchestratorDeps } from '../deploy/deploy-orchestrator.js';
import { listDeployments, listDeploymentSteps } from '../deploy/deployment-store.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import '../project-autonomy-owner.js';
import { pauseAutomaticWork } from '../project-autonomy-pause.js';
import { ensureAddressLabel } from '../preview/production-domains-store.js';
import { nextEdgeConfig } from '../preview/production-edge.js';
import {
  createProductionDeploys,
  type ProductionDeploysDeps,
} from '../preview/production-deploy.js';
import {
  getCurrentInstanceId,
  getInstance,
  listOpenInstances,
  listProjectInstances,
  patchInstance,
  type ProductionInstancePatch,
} from '../preview/production-environment-store.js';
import {
  startProductionInstance,
  stopProductionInstance,
} from '../preview/production-environment.js';
import { getProductionSlot, releaseProductionSlot } from '../preview/production-host-pool.js';
import {
  hostedEnvironment,
  onProductionDeployChange,
  requestProductionDeploy,
} from '../preview/production-release.js';
import { getRelease } from '../preview/production-release-store.js';
import type { ProjectAutonomy } from '../../shared/utils/projectAutonomy.js';
import type { ProductionAppSize } from '../preview/production-app-size.js';
import type { Project } from '../types.js';
import { createUser } from '../users-store.js';
import { autonomy } from './autonomy.js';
import { setUpEdgeHub } from './production-edge.js';

export const PROJECT = 'shop';
export const commit = (letter: string): string => letter.repeat(40);

const PREVIEW = 'preview: { compose: compose.yml, service: web, port: 80, health: /up }';
export const hostedConfig = (more = '') =>
  parseDeployConfig(
    `version: 1\nenvironments:\n  production:\n    hosting: hub\n${more}${PREVIEW}\n`,
  );

const set = (key: string, value: unknown) =>
  Object.defineProperty(config, key, { value, writable: true, configurable: true });

export function setUpDeployHub() {
  const edgeHub = setUpEdgeHub();
  for (const [name, value] of Object.entries({
    AGENT_HUB_PRODUCTION_POOL_ASG: 'pool',
    AGENT_HUB_PRODUCTION_POOL_REGION: 'us-east-2',
    AGENT_HUB_PRODUCTION_POOL_MAX_HOSTS: '1',
    // Room for two small apps: the one that runs and the next version.
    AGENT_HUB_PRODUCTION_POOL_HOST_CPUS: '1',
    AGENT_HUB_PRODUCTION_POOL_HOST_MEMORY_MIB: '2048',
    AGENT_HUB_PRODUCTION_POOL_HOST_DISK_GIB: '20',
    FINALIZE_RUNNER_BACKEND: 'remote',
    FINALIZE_RUNNER_BUNDLE_DIR: '/nowhere',
  })) {
    vi.stubEnv(name, value);
  }
  set('productionPoolEnabled', true);
  set('artifactsBucket', 'artifacts');
  vi.useFakeTimers({ toFake: ['Date'] });

  const owner = createUser({
    username: 'owner@example.com',
    passwordHash: 'h',
    createdAt: '2026-01-01T00:00:00Z',
  }).id;
  createMembership(owner, getActiveOrgId(), 'Admin');

  /** The self-running option, with no action that waits for a person. */
  const option = (over: Partial<ProjectAutonomy> = {}) =>
    autonomy({ ownerUserId: owner, alwaysAskRemoved: ['production_deploy'], ...over });

  const hub = {
    owner,
    option,
    clock: Date.UTC(2026, 11, 30),
    project: {
      id: PROJECT,
      name: 'Shop',
      agents: [],
      autonomy: option(),
    } as unknown as Project,
    config: hostedConfig(),
    /** What becomes of a version on its host, by commit. Healthy when not named. */
    fate: {} as Record<string, ProductionInstancePatch>,
    /** What the address of the environment's health block answers. */
    answer: { status: 200, error: null } as HealthPoll,
    /** What a version answers when its host asks it for that address directly. */
    direct: { status: 200, error: null } as HealthPoll,
    /** What happens while a step waits. */
    whileReadingGit: async () => {},
    whileAsking: async () => {},
    /** False while the hosts are out of touch with the Hub. */
    hostsReport: true,
    events: [] as Array<Record<string, any>>,
    notices: [] as Array<Record<string, any>>,
    deploys: null as unknown as ReturnType<typeof createProductionDeploys>,
    watch: null as unknown as ReturnType<typeof createDeployHealthWatch>,

    orchestrator(): DeployOrchestratorDeps {
      return {
        broadcast: (event) => void hub.events.push(event as Record<string, any>),
        findProject: (id) => (id === hub.project.id ? hub.project : null),
        now: () => hub.clock,
        collectReleaseRangeLinks: async ({ currentRef }) => {
          await hub.whileReadingGit();
          return { refs: [currentRef], prUrls: [] };
        },
      };
    },

    /** Also stands for a Hub that was restarted: nothing is kept in memory. */
    restart(over: Partial<ProductionDeploysDeps> = {}) {
      hub.deploys = createProductionDeploys({
        findProject: (id) => (id === hub.project.id ? hub.project : null),
        orchestrator: hub.orchestrator(),
        configAt: async () => hub.config,
        countCommits: async () => 3,
        now: () => hub.clock,
        log: () => {},
        ...over,
      });
      hub.watch = createDeployHealthWatch({
        broadcast: (event) => void hub.events.push(event as Record<string, any>),
        findProject: () => hub.project,
        orchestrator: hub.orchestrator(),
        prepareCheckout: async () => {
          throw new Error('a hosted app is switched back without a checkout');
        },
        pause: (_id, reason) =>
          pauseAutomaticWork(hub.project, reason, { saveProjects: () => {}, broadcast: () => {} }),
        notify: async (event) => {
          hub.notices.push(event);
          return { settled: event.notifyUserIds as string[] };
        },
        projectViewers: () => [],
        poll: async () => {
          await hub.whileAsking();
          return hub.answer;
        },
        now: () => hub.clock,
      });
      onProductionDeployChange(() => {});
    },

    advance(ms: number) {
      vi.setSystemTime((hub.clock += ms));
    },

    /** The hosts carry out what they were asked, and report. */
    hosts() {
      if (!hub.hostsReport) return;
      const now = hub.clock;
      for (const i of listOpenInstances()) {
        if (i.stopRequestedAt !== null) {
          patchInstance(i.id, { endedAt: now, edgeHost: null });
          releaseProductionSlot({ projectId: PROJECT, slot: i.slot }, now);
          continue;
        }
        const fate = hub.fate[i.commitSha!];
        patchInstance(i.id, {
          ...{ state: 'live', reason: null, detail: null, liveSince: i.liveSince ?? now },
          ...{ hostInstanceId: 'i-1', reportedAt: now, reportedStatus: 'running', silent: 0 },
          ...{ edgeHost: '10.0.153.7', edgePort: i.slot === 'live' ? 20001 : 20002 },
          ...(i.checkUrl ? { checkStatus: hub.direct.status, checkError: hub.direct.error } : {}),
          ...fate,
        });
      }
    },

    /** Everything that runs on a timer, for some time. */
    async run(seconds: number, everySeconds = 5) {
      for (let s = 0; s < seconds; s += everySeconds) {
        hub.advance(everySeconds * 1000);
        hub.hosts();
        await hub.deploys.tick();
        if ((hub.clock / 1000) % 10 === 0) await hub.watch.tick();
        await hub.deploys.tick();
      }
    },

    /** The app as a person started it, before there was any deploy. */
    startByHand(sha: string, size?: ProductionAppSize): string {
      const result = startProductionInstance({
        project: hub.project,
        by: { kind: 'person', userId: 'admin' },
        commit: sha,
        ...(size && { size }),
        now: hub.clock,
      });
      if (!result.ok) throw new Error(result.message);
      hub.hosts();
      return result.instance.id;
    },

    request: (sha: string) =>
      requestProductionDeploy({
        project: hub.project,
        environment: hostedEnvironment(),
        commit: sha,
        meta: { triggeredByEvent: 'merge', branch: 'main' },
        now: hub.clock,
      }),

    /** Commit visitors are meant to get, by what the Hub has stored. */
    live(): string | null {
      const id = getCurrentInstanceId(getActiveOrgId(), PROJECT);
      const i = id ? getInstance(id) : null;
      return i && i.stopRequestedAt === null ? i.commitSha : null;
    },
    /** Commits that take a place on a host. */
    running: (): Array<string | null> =>
      listProjectInstances(getActiveOrgId(), PROJECT)
        .filter((i) => i.endedAt === null)
        .map((i) => i.commitSha)
        .sort(),
    places: () =>
      ['live', 'next'].filter((slot) => getProductionSlot({ projectId: PROJECT, slot })).length,
    deployments: () => listDeployments(PROJECT).reverse(),
    last: () => listDeployments(PROJECT)[0]!,
    steps: (id: string) =>
      Object.fromEntries(listDeploymentSteps(id).map((s) => [s.name, s.status])),
    instanceOf: (deploymentId: string) => getInstance(getRelease(deploymentId)!.instanceId!)!,
    stop: stopProductionInstance,

    tearDown() {
      onProductionDeployChange(() => {});
      vi.useRealTimers();
      set('productionPoolEnabled', false);
      set('artifactsBucket', null);
      edgeHub.tearDown();
    },
  };
  vi.setSystemTime(hub.clock);
  ensureAddressLabel({ orgId: getActiveOrgId(), projectId: PROJECT });
  hub.restart();
  return hub;
}

/** The edge machine: loads what the Hub gives it, and sends visitors there. */
export function simulatedEdge() {
  const stop = new AbortController();
  const edge = {
    /** False: it gets no configuration and confirms none. */
    connected: true,
    /** Loses contact right after it loaded something, before it can say so. */
    dropsAfterLoad: false,
    /** In contact, but a load does not end: it cannot say what it runs, and takes nothing. */
    unsure: false,
    upstream: null as string | null,
    history: [] as Array<string | null>,
    stop: async () => {
      stop.abort();
      await loop;
    },
  };
  const loop = (async () => {
    let loaded: string | null = null;
    while (!stop.signal.aborted) {
      if (!edge.connected) {
        await new Promise((r) => setTimeout(r, 5));
        continue;
      }
      if (edge.unsure) {
        await nextEdgeConfig(null, { signal: stop.signal, holdMs: 100 });
        await new Promise((r) => setTimeout(r, 5));
        continue;
      }
      const next = await nextEdgeConfig(loaded, { signal: stop.signal, holdMs: 100 });
      if (!next || !edge.connected) continue;
      loaded = next.version;
      const dial = /"dial":"([^"]+)"/.exec(next.body)?.[1] ?? null;
      if (dial !== edge.upstream || edge.history.length === 0) edge.history.push(dial);
      edge.upstream = dial;
      if (edge.dropsAfterLoad) edge.connected = false;
    }
  })();
  return edge;
}

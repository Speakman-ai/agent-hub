/**
 * Runner-agent side of a production host: starts the apps the Hub placed here,
 * keeps them running, and reports how they are.
 *
 * It is the only thing that runs work on such a host, and it takes one kind of
 * job, `production_app`. Containers and networks are built by
 * `production-app-container.ts` and nowhere else, so an app never gets privileged
 * mode, a mount of the host, the Docker socket or the host's network.
 *
 * What runs here is read from Docker's labels each time. An agent that restarts
 * finds its apps running, and a host that rebooted gets them started again, both
 * without the Hub.
 */
import { spawn } from 'child_process';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import http from 'http';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import type { ReadableStream } from 'stream/web';
import { sleepUnlessAborted } from './abortable-sleep.js';
import {
  buildAppContainerArgv,
  buildAppNetworkArgv,
  type AppContainerOptions,
} from '../preview/production-app-container.js';
import {
  assertProductionPlan,
  serviceContainerOptions,
  splitEnvironment,
  type ProductionAppPlan,
  type ProductionServicePlan,
} from '../preview/production-app-plan.js';
import {
  lastWholeLines,
  wholeLineOrNote,
  type ProductionAppReport,
  type ProductionJobResult,
  type ProductionStartSpec,
} from './production-job-wire.js';
import { deliverCritical, type AgentLogFrame, type AgentTransport } from './runner-agent.js';
import type { RunnerJobWireSpec } from './runner-backend-remote.js';

export interface ProductionDocker {
  /** One `docker` call. Resolves, never rejects. `env` is added to the call's own environment. */
  run(
    argv: string[],
    opts?: { env?: Record<string, string>; timeoutMs?: number },
  ): Promise<{ ok: boolean; stdout: string; stderr: string }>;
  /** `docker load` from a URL. Resolves with what it printed. */
  load(url: string, signal: AbortSignal): Promise<string>;
}

export const APP_LABELS = {
  instance: 'agent-hub.app.instance',
  service: 'agent-hub.app.service',
  /** How many containers the app has, so that a start cut short is recognized. */
  count: 'agent-hub.app.count',
  once: 'agent-hub.app.once',
  /** On the container that answers visitors: JSON of {@link HealthTarget}. */
  health: 'agent-hub.app.health',
} as const;

interface HealthTarget {
  port: number;
  path: string;
  timeoutMs: number;
  /** The address of the environment's `health` block. */
  check?: string;
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;

/** Wait before each restart of a container that ended. After the last one it stays down. */
export const RESTART_DELAYS_MS = [0, 5 * SECOND, 15 * SECOND, 30 * SECOND, 60 * SECOND];
/** A container that ran this long starts again with no wait and a full count. */
export const STABLE_AFTER_MS = 10 * MINUTE;
/** A healthy app may miss its health check for this long. */
export const HEALTH_GRACE_MS = MINUTE;
/** Longest wait for a service another one depends on. */
const DEPENDENCY_LIMIT_MS = 5 * MINUTE;
const DEPENDENCY_POLL_MS = 2 * SECOND;
const PROBE_TIMEOUT_MS = 5 * SECOND;
export const REPORT_EVERY_MS = 10 * SECOND;
const LOG_TAIL = 200;
const IMAGE_PREFIX = 'agent-hub-app/';

/** The app did not start because of what it is, not because of the host. */
export class AppStartError extends Error {}

/** Not a name a compose service can have. */
export const MIGRATION_SERVICE = 'agent-hub:migration';
const MIGRATION = 'migration';
/** For clients that read it. The app's limit per statement is too short to build an index. */
const MIGRATION_ENV = { PGOPTIONS: '-c statement_timeout=0' };

/** The migration of this version ended badly. */
class MigrationError extends AppStartError {}
/** Failures of a start whose migration had gone through. */
const migratedBefore = new WeakSet<Error>();
/** Failures that may have left containers running, a migration among them. */
const uncleared = new WeakSet<Error>();

/**
 * Passwords in the addresses an app is started with, such as DATABASE_URL. What its
 * containers print goes to the Hub's job log, and a client that cannot connect often
 * prints the whole address.
 */
function addressPasswords(plan: ProductionAppPlan): string[] {
  const values = plan.services.flatMap((s) => Object.values(s.env));
  return values.flatMap((v) => [...v.matchAll(/:\/\/[^\s:/@]*:([^\s@]{4,})@/g)].map((m) => m[1]!));
}

const appName = (instanceId: string): string => `app-${instanceId.toLowerCase()}`;

interface ContainerState {
  id: string;
  name: string;
  image: string;
  instanceId: string;
  service: string;
  count: number;
  once: boolean;
  health: HealthTarget | null;
  running: boolean;
  exitCode: number;
  outOfMemory: boolean;
  startedAt: number;
  finishedAt: number;
  healthStatus: string | null;
  address: string | null;
  /** Its port on the host, for the edge. */
  published: { host: string; port: number } | null;
}

function parseHealthTarget(raw: string | undefined): HealthTarget | null {
  try {
    const v = JSON.parse(raw ?? '') as HealthTarget;
    return Number.isInteger(v.port) && typeof v.path === 'string' && v.timeoutMs > 0 ? v : null;
  } catch {
    return null;
  }
}

function parsePublished(bindings: unknown): ContainerState['published'] {
  const [first] = Object.values((bindings ?? {}) as Record<string, any[]>).flatMap((b) => b ?? []);
  return first ? { host: String(first.HostIp), port: Number(first.HostPort) } : null;
}

function parseContainers(stdout: string): ContainerState[] {
  const list = JSON.parse(stdout) as any[];
  return list.map((c) => {
    const labels = (c.Config?.Labels ?? {}) as Record<string, string>;
    const networks = Object.values((c.NetworkSettings?.Networks ?? {}) as Record<string, any>);
    return {
      id: String(c.Id),
      name: String(c.Name).replace(/^\//, ''),
      image: String(c.Config?.Image ?? ''),
      instanceId: labels[APP_LABELS.instance] ?? '',
      service: labels[APP_LABELS.service] ?? '',
      count: Number(labels[APP_LABELS.count]),
      once: labels[APP_LABELS.once] === '1',
      health: parseHealthTarget(labels[APP_LABELS.health]),
      running: c.State?.Running === true,
      exitCode: Number(c.State?.ExitCode ?? 0),
      outOfMemory: c.State?.OOMKilled === true,
      startedAt: Date.parse(c.State?.StartedAt) || 0,
      finishedAt: Date.parse(c.State?.FinishedAt) || 0,
      healthStatus: c.State?.Health?.Status ?? null,
      address: networks.map((n) => n?.IPAddress).find(Boolean) ?? null,
      published: parsePublished(c.HostConfig?.PortBindings),
    };
  });
}

const howItEnded = (c: ContainerState): string =>
  c.outOfMemory ? 'used more memory than it has' : `ended with exit code ${c.exitCode}`;

const ANY_TIME = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{9}Z(?= )/g;
/** Time of each entry in what `docker logs --timestamps` printed. A line in pieces has several. */
export const dockerLogTimes = (output: { stdout: string; stderr?: string }): string[] => [
  ...(output.stdout.match(ANY_TIME) ?? []),
  ...(output.stderr?.match(ANY_TIME) ?? []),
];

/** The Hub masks secrets in it, and would not recognize one that is cut in two. */
function withoutPieces(output: string, tail: number): string {
  const rows = output.split('\n');
  // It can begin in the middle of a line that Docker has in pieces.
  if (dockerLogTimes({ stdout: output }).length >= tail) rows.shift();
  return rows.map(wholeLineOrNote).join('\n');
}

export interface ProductionHostDeps {
  docker: ProductionDocker;
  /** Whether the app answers its health path. */
  probe?: (url: string) => Promise<boolean>;
  /** What the app answers to a request for `url` that is sent to `address`. */
  ask?: typeof askAs;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  tmpDir?: string;
  /** This machine's address in the VPC. Without it the edge reaches no app here. */
  address?: string | null;
}

export interface ProductionHost {
  /** Start an app from its plan. Throws {@link AppStartError} when the app is at fault. */
  start(spec: ProductionStartSpec, signal: AbortSignal, log: (line: string) => void): Promise<void>;
  remove(instanceId: string): Promise<void>;
  /** Restart what ended, drop images no app has, and say how every app is. */
  check(): Promise<{ apps: ProductionAppReport[]; partial: string[] }>;
  /** The Hub has these reports, so their logs need not be sent again. */
  delivered(apps: readonly ProductionAppReport[]): void;
}

async function httpProbe(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    await res.body?.cancel();
    return res.status >= 200 && res.status < 400;
  } catch {
    return false;
  }
}

/**
 * Ask an app for one of its public addresses without going there. The request looks as
 * the edge passes it on, so an app that checks its host name or redirects to HTTPS
 * answers as it would to a visitor. Redirects are not followed.
 */
export function askAs(
  url: string,
  address: { host: string; port: number },
): Promise<{ status: number | null; error: string | null }> {
  return new Promise((resolve) => {
    const failed = (err: Error) => resolve({ status: null, error: err.message });
    try {
      const { host, pathname, search, protocol } = new URL(url);
      http
        .get(
          {
            ...{ host: address.host, port: address.port, path: `${pathname}${search}` },
            headers: {
              ...{ Host: host, 'X-Forwarded-Host': host },
              'X-Forwarded-Proto': protocol.slice(0, -1),
            },
            agent: false,
            signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
          },
          (res) => {
            resolve({ status: res.statusCode ?? null, error: null });
            res.destroy();
          },
        )
        .on('error', failed);
    } catch (err) {
      failed(err as Error);
    }
  });
}

export function createProductionHost(deps: ProductionHostDeps): ProductionHost {
  const { docker } = deps;
  const probe = deps.probe ?? httpProbe;
  const ask = deps.ask ?? askAs;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? sleepUnlessAborted;

  /** Per container id. */
  const restarts = new Map<string, { count: number; crashed: boolean }>();
  /** Per app, and never counted down: `restarts` begins again for each container by itself. */
  const restarted = new Map<string, number>();
  const countingSince = now();
  /** Per app: when it last began to come up, and whether it has answered since. */
  const healthOf = new Map<
    string,
    { since: number; answered: boolean; silentSince: number | null }
  >();
  const logsSentFor = new Map<string, string>();
  /** Apps being started or removed. The check leaves them alone. */
  const busy = new Map<string, Promise<unknown>>();

  let sweeping: Promise<unknown> = Promise.resolve();

  /** One thing at a time per app. */
  function exclusive<T>(instanceId: string, work: () => Promise<T>): Promise<T> {
    const before = busy.get(instanceId) ?? Promise.resolve();
    const run = before.then(work, work);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    busy.set(instanceId, settled);
    void settled.then(() => {
      if (busy.get(instanceId) === settled) busy.delete(instanceId);
    });
    return run;
  }

  async function must(argv: string[], what: string, env?: Record<string, string>): Promise<string> {
    const res = await docker.run(argv, env ? { env } : {});
    if (!res.ok) throw new Error(`${what}: ${res.stderr.trim().slice(-600) || 'docker failed'}`);
    return res.stdout;
  }

  async function containers(instanceId?: string): Promise<ContainerState[]> {
    const filter = `label=${APP_LABELS.instance}${instanceId ? `=${instanceId}` : ''}`;
    const ids = (
      await must(
        ['docker', 'ps', '-a', '-q', '--no-trunc', '--filter', filter],
        'could not list containers',
      )
    )
      .split('\n')
      .filter(Boolean);
    if (!ids.length) return [];
    // Fails when one went away meanwhile, but still prints the others.
    const res = await docker.run(['docker', 'inspect', '--type', 'container', ...ids]);
    try {
      return parseContainers(res.stdout);
    } catch {
      throw new Error(`could not inspect containers: ${res.stderr.trim().slice(-600)}`);
    }
  }

  async function logsOf(list: readonly ContainerState[]): Promise<string> {
    const parts: string[] = [];
    for (const c of list) {
      const res = await docker.run([
        'docker',
        'logs',
        '--timestamps',
        '--tail',
        String(LOG_TAIL),
        c.name,
      ]);
      parts.push(
        `==> ${c.service}\n${withoutPieces(res.stdout, LOG_TAIL)}${withoutPieces(res.stderr, LOG_TAIL)}`,
      );
    }
    return lastWholeLines(parts.join('\n'));
  }

  /** Containers and network of one app. Throws while something of it is left. */
  async function clear(instanceId: string): Promise<ContainerState[]> {
    const found = await containers(instanceId);
    if (found.length) {
      await must(
        ['docker', 'rm', '-f', '-v', ...found.map((c) => c.id)],
        'could not remove the containers',
      );
    }
    for (const c of found) restarts.delete(c.id);
    healthOf.delete(instanceId);
    logsSentFor.delete(instanceId);
    const networks = (
      await must(
        ['docker', 'network', 'ls', '-q', '--filter', `label=${APP_LABELS.instance}=${instanceId}`],
        'could not list networks',
      )
    )
      .split('\n')
      .filter(Boolean);
    if (networks.length) {
      await must(['docker', 'network', 'rm', ...networks], 'could not remove the network');
    }
    return found;
  }

  async function ensureImages(
    plan: ProductionAppPlan,
    url: string,
    signal: AbortSignal,
    log: (line: string) => void,
  ): Promise<void> {
    const images = plan.services.map((s) => s.image);
    // Any other name could be the agent's own image or one of another app.
    const foreign = images.find((image) => !image.startsWith(IMAGE_PREFIX));
    if (foreign) throw new Error(`"${foreign}" is not an image the Hub built.`);
    const present = async (): Promise<boolean> =>
      (await docker.run(['docker', 'image', 'inspect', '--format', '{{.Id}}', ...images])).ok;
    if (await present()) return;
    log('==> loading the images');
    const loaded = [...(await docker.load(url, signal)).matchAll(/^Loaded image: (.+)$/gm)].map(
      (m) => m[1]!.trim(),
    );
    const extra = loaded.filter((image) => !images.includes(image));
    if (extra.length) {
      await docker.run(['docker', 'image', 'rm', ...extra]);
      throw new Error(`The archive holds images that are not this app's: ${extra.join(', ')}`);
    }
    if (!(await present())) throw new Error("The archive does not hold the app's images.");
  }

  async function waitFor(
    instanceId: string,
    service: ProductionServicePlan,
    signal: AbortSignal,
  ): Promise<void> {
    for (const need of service.needs) {
      if (need.until === 'started') continue;
      const deadline = now() + DEPENDENCY_LIMIT_MS;
      for (;;) {
        if (signal.aborted) throw new Error('The start was stopped.');
        const c = (await containers(instanceId)).find((x) => x.service === need.service);
        if (!c) throw new Error(`Service "${need.service}" went away while it was started.`);
        if (need.until === 'completed' && !c.running && c.startedAt > 0) {
          if (c.exitCode === 0 && !c.outOfMemory) break;
          throw new AppStartError(`Service "${need.service}" ${howItEnded(c)}.`);
        }
        if (need.until === 'healthy') {
          if (c.healthStatus === 'healthy') break;
          if (!c.running) throw new AppStartError(`Service "${need.service}" ${howItEnded(c)}.`);
        }
        if (now() >= deadline) {
          throw new AppStartError(
            `Service "${need.service}" was not ${need.until} after ${DEPENDENCY_LIMIT_MS / MINUTE} minutes, and "${service.name}" waits for it.`,
          );
        }
        await sleep(DEPENDENCY_POLL_MS, signal);
      }
    }
  }

  /**
   * Remove images no container here has: of removed apps, of starts that failed, and
   * of an agent that ended during one. Not while an app is being started, whose
   * containers do not exist yet; a start waits for a sweep that is going on.
   */
  async function sweepImages(): Promise<void> {
    if (busy.size) return;
    const sweep = async (): Promise<void> => {
      const reference = `reference=${IMAGE_PREFIX}*`;
      const format = '{{.Repository}}:{{.Tag}}';
      const listed = await docker.run([
        ...['docker', 'image', 'ls', '--filter', reference, '--format', format],
      ]);
      const images = listed.stdout.split('\n').filter((i) => i.startsWith(IMAGE_PREFIX));
      if (!images.length) return;
      const used = new Set((await containers()).map((c) => c.image));
      const unused = images.filter((i) => !used.has(i));
      if (unused.length) await docker.run(['docker', 'image', 'rm', ...unused]);
    };
    // Tried again at the next check.
    sweeping = sweep().catch(() => {});
    await sweeping;
  }

  /** One container from a service's image, with its variables in a file nobody else reads. */
  async function runContainer(args: {
    spec: ProductionStartSpec;
    service: ProductionServicePlan;
    dir: string;
    suffix: string;
    labels: Record<string, string>;
    env?: Record<string, string>;
    options?: Partial<AppContainerOptions>;
    what: string;
  }): Promise<void> {
    const { instanceId, plan } = args.spec;
    const name = appName(instanceId);
    const { file, passed } = splitEnvironment(args.env ?? args.service.env);
    const envFile = path.join(args.dir, args.suffix);
    await writeFile(envFile, file, { mode: 0o600 });
    const argv = buildAppContainerArgv({
      ...serviceContainerOptions(plan, args.service),
      ...args.options,
      name: `${name}-${args.suffix}`,
      network: name,
      envFile,
      passEnv: Object.keys(passed),
      labels: {
        [APP_LABELS.instance]: instanceId,
        [APP_LABELS.count]: String(plan.services.length),
        ...args.labels,
      },
    });
    await must(argv, `could not start ${args.what}`, passed);
  }

  /**
   * Run the plan's migration to its end, before any service of this version exists.
   * When it fails nothing of the version starts, so visitors stay with the old one.
   */
  async function migrate(
    spec: ProductionStartSpec,
    dir: string,
    signal: AbortSignal,
    log: (line: string) => void,
  ): Promise<void> {
    const migration = spec.plan.migrate;
    if (!migration) return;
    const service = spec.plan.services.find((s) => s.name === migration.service)!;
    // The Hub may have given the start up while the images were loading.
    if (signal.aborted) throw new Error('The start was stopped.');
    log(`==> migrating the database: ${migration.command}`);
    await runContainer({
      ...{ spec, service, dir, suffix: MIGRATION, what: 'the migration' },
      labels: { [APP_LABELS.service]: MIGRATION_SERVICE, [APP_LABELS.once]: '1' },
      env: { ...MIGRATION_ENV, ...service.env },
      options: { entrypoint: 'sh', command: ['-c', migration.command], health: undefined },
    });
    const deadline = now() + migration.timeoutMs;
    for (;;) {
      if (signal.aborted) throw new Error('The start was stopped.');
      const c = (await containers(spec.instanceId)).find((x) => x.service === MIGRATION_SERVICE);
      if (!c) throw new Error('The migration went away while it ran.');
      if (!c.running && c.startedAt > 0) {
        if (c.exitCode !== 0 || c.outOfMemory) {
          throw new MigrationError(`The migration ${howItEnded(c)}.`);
        }
        log(await logsOf([c]));
        await must(['docker', 'rm', '-f', '-v', c.id], 'could not remove the migration');
        return;
      }
      if (now() >= deadline) {
        throw new MigrationError(
          `The migration did not end within ${migration.timeoutMs / MINUTE} minutes.`,
        );
      }
      await sleep(DEPENDENCY_POLL_MS, signal);
    }
  }

  async function startContainers(
    spec: ProductionStartSpec,
    signal: AbortSignal,
    log: (line: string) => void,
  ): Promise<void> {
    const { instanceId, plan } = spec;
    await must(
      buildAppNetworkArgv({
        name: appName(instanceId),
        labels: { [APP_LABELS.instance]: instanceId },
        ownContainersTalk: plan.services.length > 1,
      }),
      'could not create the network',
    );
    const dir = await mkdtemp(path.join(deps.tmpDir ?? os.tmpdir(), 'app-env-'));
    let migrated = false;
    try {
      await migrate(spec, dir, signal, log);
      migrated = plan.migrate !== undefined;
      for (const [i, service] of plan.services.entries()) {
        await waitFor(instanceId, service, signal);
        if (signal.aborted) throw new Error('The start was stopped.');
        log(`==> starting ${service.name}`);
        const health: HealthTarget = {
          port: plan.port,
          path: plan.health,
          timeoutMs: plan.healthTimeoutMs,
          ...(spec.checkUrl ? { check: spec.checkUrl } : {}),
        };
        await runContainer({
          ...{ spec, service, dir, suffix: String(i), what: service.name },
          ...(service.name === plan.service && deps.address && spec.edgePort
            ? {
                options: {
                  publish: { address: deps.address, port: spec.edgePort, containerPort: plan.port },
                },
              }
            : {}),
          labels: {
            [APP_LABELS.service]: service.name,
            ...(service.oneShot ? { [APP_LABELS.once]: '1' } : {}),
            ...(service.name === plan.service
              ? { [APP_LABELS.health]: JSON.stringify(health) }
              : {}),
          },
        });
      }
    } catch (err) {
      if (migrated) migratedBefore.add(err as Error);
      throw err;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** Restart a container that ended, or say that it is given up. Null when all is well. */
  async function supervise(c: ContainerState): Promise<string | 'crashed' | null> {
    const seen = restarts.get(c.id) ?? { count: 0, crashed: false };
    if (c.running) {
      if (now() - c.startedAt >= STABLE_AFTER_MS) restarts.delete(c.id);
      return null;
    }
    if (c.once && c.exitCode === 0) return null;
    if (seen.crashed) return 'crashed';
    if (c.finishedAt - c.startedAt >= STABLE_AFTER_MS) seen.count = 0;
    const delay = RESTART_DELAYS_MS[seen.count];
    if (delay === undefined) {
      restarts.set(c.id, { ...seen, crashed: true });
      return 'crashed';
    }
    const detail = `Service "${c.service}" ${howItEnded(c)}. Restart ${seen.count + 1} of ${RESTART_DELAYS_MS.length}.`;
    if (now() - c.finishedAt >= delay) {
      restarts.set(c.id, { count: seen.count + 1, crashed: false });
      restarted.set(c.instanceId, (restarted.get(c.instanceId) ?? 0) + 1);
      healthOf.set(c.instanceId, { since: now(), answered: false, silentSince: null });
      await docker.run(['docker', 'start', c.name]);
    }
    return detail;
  }

  async function checkApp(
    instanceId: string,
    list: readonly ContainerState[],
  ): Promise<ProductionAppReport> {
    const front = list.find((c) => c.health);
    const total = () => list.reduce((sum, c) => sum + (restarts.get(c.id)?.count ?? 0), 0);
    const address =
      front?.health && front.address ? { host: front.address, port: front.health.port } : null;
    const say = async (
      status: ProductionAppReport['status'],
      detail: string | null = null,
      logsFrom: readonly ContainerState[] = [],
    ): Promise<ProductionAppReport> => {
      const edge = front?.published ?? null;
      const report = {
        ...{ instanceId, status, detail, address, edge, restarts: total() },
        restarted: { since: countingSince, total: restarted.get(instanceId) ?? 0 },
      };
      if (status !== 'crashed' && status !== 'unhealthy') {
        logsSentFor.delete(instanceId);
        return report;
      }
      return logsSentFor.get(instanceId) === status
        ? report
        : { ...report, logs: await logsOf(logsFrom) };
    };

    let restarting: string | null = null;
    for (const c of list) {
      const result = await supervise(c);
      if (result === 'crashed') {
        return say(
          'crashed',
          `Service "${c.service}" ${howItEnded(c)} and kept ending after ${RESTART_DELAYS_MS.length} restarts.`,
          [c, ...list.filter((x) => x !== c)],
        );
      }
      restarting ??= result;
    }
    if (restarting) return say('starting', restarting);

    const health = healthOf.get(instanceId) ?? { since: now(), answered: false, silentSince: null };
    healthOf.set(instanceId, health);
    const target = front?.health;
    if (
      target &&
      address &&
      (await probe(`http://${address.host}:${address.port}${target.path}`))
    ) {
      health.answered = true;
      health.silentSince = null;
      const report = await say('running');
      return target.check ? { ...report, check: await ask(target.check, address) } : report;
    }
    const silent = `${front?.service ?? 'The app'}:${target?.port ?? ''}${target?.path ?? ''} does not answer.`;
    if (health.answered) {
      health.silentSince ??= now();
      if (now() - health.silentSince < HEALTH_GRACE_MS) {
        return { ...(await say('running')), silent: true };
      }
      return say('unhealthy', silent, list);
    }
    return now() - health.since < (target?.timeoutMs ?? 0)
      ? say('starting', null)
      : say('unhealthy', silent, list);
  }

  return {
    start: (spec, signal, logRaw) =>
      exclusive(spec.instanceId, async () => {
        assertProductionPlan(spec.plan);
        const secrets = addressPasswords(spec.plan);
        const log = (text: string) =>
          logRaw(secrets.reduce((out, secret) => out.replaceAll(secret, '***'), text));
        await sweeping;
        const clearAll = (failure?: Error): Promise<unknown> =>
          clear(spec.instanceId).catch((err: Error) => {
            uncleared.add(failure ?? err);
            if (!failure) throw err;
          });
        await clearAll();
        try {
          await ensureImages(spec.plan, spec.archiveUrl, signal, log);
          await startContainers(spec, signal, log);
        } catch (err) {
          const output = await containers(spec.instanceId)
            .then(logsOf)
            .catch(() => '');
          if (output) log(output);
          await clearAll(err as Error);
          throw err;
        }
      }),
    remove: (instanceId) => exclusive(instanceId, async () => void (await clear(instanceId))),
    async check() {
      const byApp = new Map<string, ContainerState[]>();
      for (const c of await containers()) {
        byApp.set(c.instanceId, [...(byApp.get(c.instanceId) ?? []), c]);
      }
      const apps: ProductionAppReport[] = [];
      // An app that is being started may have no container yet. The Hub takes a report
      // without it as proof that nothing of it runs here, a migration in particular.
      const partial = [...busy.keys()];
      const unfinished = (list: readonly ContainerState[]): boolean =>
        list.length !== list[0]!.count || list.some((c) => c.service === MIGRATION_SERVICE);
      await Promise.all(
        [...byApp].map(async ([instanceId, list]) => {
          if (partial.includes(instanceId)) return;
          if (unfinished(list)) partial.push(instanceId);
          else apps.push(await exclusive(instanceId, () => checkApp(instanceId, list)));
        }),
      );
      await sweepImages();
      return { apps, partial };
    },
    delivered(apps) {
      for (const app of apps)
        if (app.logs !== undefined) logsSentFor.set(app.instanceId, app.status);
    },
  };
}

export interface ProductionHostTransport extends Pick<AgentTransport, 'postLogs' | 'heartbeat'> {
  postProductionResult(jobId: string, result: ProductionJobResult): Promise<void>;
  /** Resolves with the apps that should not be on this host. */
  postProductionReport(report: {
    apps: ProductionAppReport[];
    partial: string[];
  }): Promise<{ remove: string[] }>;
}

const NOT_AN_APP = 'this agent runs on a production app host and starts no CI job or environment';

/** Run one job on a production host. Anything but a `production_app` is refused. */
export async function runProductionHostJob(args: {
  jobId: string;
  spec: RunnerJobWireSpec;
  host: Pick<ProductionHost, 'start'>;
  transport: ProductionHostTransport;
  heartbeatMs?: number;
  delivery?: { attempts?: number; baseDelayMs?: number };
}): Promise<void> {
  const { jobId, spec, transport } = args;
  if (spec.kind !== 'production_app' || !spec.productionStart) throw new Error(NOT_AN_APP);
  const stop = new AbortController();
  const heartbeat = setInterval(
    () =>
      void transport
        .heartbeat(jobId)
        .then((r) => r?.gone && stop.abort())
        .catch(() => {}),
    args.heartbeatMs ?? 15_000,
  );
  let seq = 0;
  const log = (line: string): void => {
    const frame: AgentLogFrame = { seq: seq++, stepIndex: 0, stream: 'stdout', data: `${line}\n` };
    void transport.postLogs(jobId, [frame]).catch(() => {});
  };
  try {
    const result = await args.host
      .start(spec.productionStart, stop.signal, log)
      .then((): ProductionJobResult => ({ status: 'started' }))
      .catch(
        (err: Error): ProductionJobResult => ({
          status: 'failed',
          detail: err.message,
          appFault: err instanceof AppStartError,
          ...(uncleared.has(err) ? { uncleared: true as const } : {}),
          ...(err instanceof MigrationError
            ? { migration: 'failed' as const }
            : migratedBefore.has(err)
              ? { migration: 'done' as const }
              : {}),
        }),
      );
    // Nobody waits for it any more, but a migration that ended must not be run again.
    const migrated =
      result.status === 'failed' ? result.migration : spec.productionStart.plan.migrate;
    if (stop.signal.aborted && !migrated) return;
    await deliverCritical(
      `production app result (job=${jobId})`,
      () => transport.postProductionResult(jobId, result),
      args.delivery,
    );
  } finally {
    clearInterval(heartbeat);
  }
}

/** One round: restart what ended, report, and remove what the Hub does not want here. */
export async function reportProductionHost(
  host: Omit<ProductionHost, 'start'>,
  transport: Pick<ProductionHostTransport, 'postProductionReport'>,
): Promise<void> {
  const report = await host.check();
  const { remove } = await transport.postProductionReport(report);
  host.delivered(report.apps);
  for (const instanceId of remove) {
    await host.remove(instanceId).catch((err: unknown) => {
      console.error(`[runner-agent] removing app ${instanceId}: ${(err as Error).message}`);
    });
  }
}

/** Supervise the host until `shutdown`. The apps keep running after that. */
export async function superviseProductionHost(
  host: Omit<ProductionHost, 'start'>,
  transport: Pick<ProductionHostTransport, 'postProductionReport'>,
  shutdown: AbortSignal,
  everyMs = REPORT_EVERY_MS,
): Promise<void> {
  let last: string | null = null;
  while (!shutdown.aborted) {
    const failure = await reportProductionHost(host, transport).then(
      () => null,
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    if (failure && failure !== last) console.error(`[runner-agent] host report: ${failure}`);
    last = failure;
    await sleepUnlessAborted(everyMs, shutdown);
  }
}

const RUN_LIMIT_MS = 2 * MINUTE;
/** What comes after it is dropped. */
export const RUN_OUTPUT_LIMIT = 16 * 1024 * 1024;

/** The real thing. `docker` is the only program it can run. */
export function realProductionDocker(): ProductionDocker {
  return {
    run: (argv, opts = {}) =>
      new Promise((resolve) => {
        const child = spawn(argv[0]!, argv.slice(1), {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, ...opts.env },
          timeout: opts.timeoutMs ?? RUN_LIMIT_MS,
        });
        let stdout = '';
        let stderr = '';
        // Or a character that arrives in two parts would be lost.
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (d: string) => {
          if (stdout.length < RUN_OUTPUT_LIMIT) stdout += d;
        });
        child.stderr.on('data', (d: string) => {
          if (stderr.length < RUN_OUTPUT_LIMIT) stderr += d;
        });
        child.on('error', (err) => resolve({ ok: false, stdout, stderr: err.message }));
        child.on('close', (code) => resolve({ ok: code === 0, stdout, stderr }));
      }),
    async load(url, signal) {
      const res = await fetch(url, { signal });
      if (!res.ok || !res.body) {
        throw new Error(`downloading the images failed (HTTP ${res.status})`);
      }
      const child = spawn('docker', ['load'], { stdio: ['pipe', 'pipe', 'pipe'], signal });
      let out = '';
      let err = '';
      child.stdout.on('data', (d: Buffer) => (out += d.toString()));
      child.stderr.on('data', (d: Buffer) => (err += d.toString()));
      const done = new Promise<number | null>((resolve, reject) => {
        child.on('error', reject);
        child.on('close', resolve);
      });
      const [sent, code] = await Promise.allSettled([
        pipeline(Readable.fromWeb(res.body as ReadableStream), child.stdin),
        done,
      ]);
      if (code.status === 'rejected') throw code.reason;
      if (sent.status === 'rejected') throw sent.reason;
      if (code.value !== 0) throw new Error(`docker load failed: ${err.trim().slice(-600)}`);
      return out;
    },
  };
}

/**
 * Runner-agent side of a `production_build` job: build the images of a commit in a
 * throwaway container, like a pull request environment, and upload them as one
 * archive. What production refuses in the compose file is refused here, before
 * anything is built.
 */
import path from 'path';
import {
  ProductionPlanError,
  checkProductionCompose,
  parseComposeConfig,
  planProductionApp,
  type BuiltImage,
} from '../preview/production-app-plan.js';
import {
  MAX_ARCHIVE_BYTES,
  productionImageTag,
  type ProductionBuildSpec,
  type ProductionJobResult,
} from './production-job-wire.js';
import { containerConfirmedDown, type EnvironmentDocker } from './runner-agent-environment.js';
import { deliverCritical, type AgentLogFrame, type AgentTransport } from './runner-agent.js';
import type { AgentLeftovers } from './runner-agent-leftovers.js';
import type { RunnerJobWireSpec } from './runner-backend-remote.js';
import { environmentContainerName, shellQuote } from './runner-environment.js';
import { noopTaskProtection, type TaskProtection } from './ecs-task-protection.js';
import {
  chownWorktreeForJobRunner,
  clearWorktreeDestForRematerialize,
} from './worktree-job-ownership.js';

export interface ProductionBuildTransport extends Pick<AgentTransport, 'postLogs' | 'heartbeat'> {
  postProductionResult(jobId: string, result: ProductionJobResult): Promise<void>;
}

const MINUTE = 60_000;
const BUILD_LIMIT_MS = 30 * MINUTE;
const UPLOAD_LIMIT_MS = 20 * MINUTE;
const SHORT_LIMIT_MS = 5 * MINUTE;
/** The container ends itself after this, whatever happened to the agent. */
const CONTAINER_LIFETIME_S = 2 * 60 * 60;
const MAX_CAPTURE_CHARS = 4 * 1024 * 1024;

const OVERRIDE_PATH = '/tmp/agent-hub-production.compose.json';
const ARCHIVE_PATH = '/tmp/agent-hub-production-images.tar.gz';

/** A command of the build failed. The app's fault unless its container went down. */
class BuildStepError extends Error {}

export function buildSaveCommand(tags: readonly string[]): string {
  return `set -euo pipefail
docker save ${tags.map(shellQuote).join(' ')} | gzip -1 > ${ARCHIVE_PATH}
bytes=$(stat -c %s ${ARCHIVE_PATH})
if [ "$bytes" -gt ${MAX_ARCHIVE_BYTES} ]; then
  echo "The images are $((bytes / 1024 / 1024)) MiB, more than the ${MAX_ARCHIVE_BYTES / 1024 ** 2} MiB that can be stored" >&2
  exit 1
fi
echo "uploading $((bytes / 1024 / 1024)) MiB"
curl -fsS --connect-timeout 20 --retry 3 -X PUT -H 'Content-Type: application/octet-stream' -H 'Expect:' -T ${ARCHIVE_PATH} "$AH_ARCHIVE_URL"`;
}

export async function runAgentProductionBuild(args: {
  jobId: string;
  spec: RunnerJobWireSpec;
  build: ProductionBuildSpec;
  workspaceDir: string;
  transport: ProductionBuildTransport;
  docker: EnvironmentDocker;
  materialize: (spec: RunnerJobWireSpec, destPath: string) => Promise<void>;
  clearJobWorktreeDest?: (destPath: string) => Promise<void>;
  ensureJobWorktreeOwnership?: (destPath: string) => Promise<void>;
  leftovers?: Pick<AgentLeftovers, 'labels' | 'claimCheckout' | 'releaseCheckout'>;
  protection?: TaskProtection;
  heartbeatMs?: number;
  delivery?: { attempts?: number; baseDelayMs?: number };
}): Promise<ProductionJobResult> {
  const { jobId, spec, build, transport, docker } = args;
  const protection = args.protection ?? noopTaskProtection();
  void protection.set(true).catch(() => {});
  const stop = new AbortController();
  const heartbeat = setInterval(() => {
    void protection.set(true).catch(() => {});
    void transport
      .heartbeat(jobId)
      .then((r) => r?.gone && stop.abort())
      .catch(() => {});
  }, args.heartbeatMs ?? 30_000);

  let seq = 0;
  const frames: AgentLogFrame[] = [];
  const flush = async (): Promise<void> => {
    if (frames.length) await transport.postLogs(jobId, frames.splice(0)).catch(() => {});
  };
  const flusher = setInterval(() => void flush(), 500);
  const log = (stream: 'stdout' | 'stderr', data: string): void => {
    frames.push({ seq: seq++, stepIndex: 0, stream, data });
  };

  const name = environmentContainerName(spec.runId);
  const workspace = path.join(args.workspaceDir, 'repo');
  const clear = args.clearJobWorktreeDest ?? clearWorktreeDestForRematerialize;

  async function step(
    title: string,
    run: string,
    opts: { env?: Record<string, string>; limitMs: number; capture?: boolean },
  ): Promise<string> {
    if (stop.signal.aborted) throw new Error('The build was stopped.');
    log('stdout', `==> ${title}\n`);
    const ac = new AbortController();
    const abort = () => ac.abort();
    stop.signal.addEventListener('abort', abort, { once: true });
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      ac.abort();
    }, opts.limitMs);
    let out = '';
    try {
      const code = await docker.execStep(
        name,
        run,
        { ...spec.env, COMPOSE_FILE: build.composeFile, ...opts.env },
        (stream, data) => {
          // Captured output can hold the app's secrets, so it is not logged.
          if (!opts.capture || stream === 'stderr') log(stream, data);
          else if (out.length < MAX_CAPTURE_CHARS) out += data;
        },
        ac.signal,
      );
      if (stop.signal.aborted) throw new Error('The build was stopped.');
      if (code !== 0) {
        throw new BuildStepError(
          late
            ? `"${title}" took longer than ${opts.limitMs / MINUTE} minutes.`
            : `"${title}" failed (exit ${code}).`,
        );
      }
      return out;
    } finally {
      clearTimeout(timer);
      stop.signal.removeEventListener('abort', abort);
    }
  }

  async function buildImages(): Promise<ProductionJobResult> {
    const config = parseComposeConfig(
      await step('read the compose file', 'docker compose config --format json', {
        limitMs: SHORT_LIMIT_MS,
        capture: true,
      }),
    );
    const names = checkProductionCompose(config, build.target);
    const services = (config as { services: Record<string, Record<string, unknown>> }).services;
    const tags = names.map((_, i) => productionImageTag(build.instanceId, i));
    const own = names.filter((service) => services[service]!.build);
    if (own.length) {
      const override = {
        services: Object.fromEntries(own.map((s) => [s, { image: tags[names.indexOf(s)] }])),
      };
      await step(
        'compose build',
        `printf %s ${shellQuote(JSON.stringify(override))} > ${OVERRIDE_PATH}
COMPOSE_FILE="$COMPOSE_FILE:${OVERRIDE_PATH}" docker compose build ${own.map(shellQuote).join(' ')}`,
        { limitMs: BUILD_LIMIT_MS },
      );
    }
    const images: Record<string, BuiltImage> = {};
    for (const [i, service] of names.entries()) {
      const tag = tags[i]!;
      if (!own.includes(service)) {
        const image = String(services[service]!.image ?? '');
        if (!image || image.startsWith('-')) {
          throw new ProductionPlanError(`Service "${service}" has neither an image nor a build.`);
        }
        await step(
          `pull ${service}`,
          `docker pull -q ${shellQuote(image)} && docker tag ${shellQuote(image)} ${shellQuote(tag)}`,
          { limitMs: BUILD_LIMIT_MS },
        );
      }
      const inspected = JSON.parse(
        await step(
          `inspect ${service}`,
          `docker image inspect --format '{{json .Config}}' ${shellQuote(tag)}`,
          { limitMs: SHORT_LIMIT_MS, capture: true },
        ),
      ) as { Volumes?: Record<string, unknown> | null; Healthcheck?: { Test?: string[] } | null };
      const test = inspected.Healthcheck?.Test ?? [];
      images[service] = {
        image: tag,
        volumes: Object.keys(inspected.Volumes ?? {}),
        hasHealthcheck: test.length > 0 && test[0] !== 'NONE',
      };
    }
    const plan = planProductionApp(config, build.target, images);
    await step('store the images', buildSaveCommand(tags), {
      env: { AH_ARCHIVE_URL: build.uploadUrl },
      limitMs: UPLOAD_LIMIT_MS,
    });
    return { status: 'built', plan };
  }

  let result: ProductionJobResult;
  try {
    await args.leftovers?.claimCheckout(jobId);
    await clear(workspace);
    await args.materialize(spec, workspace);
    await (args.ensureJobWorktreeOwnership ?? chownWorktreeForJobRunner)(workspace);
    await docker.startContainer(spec, workspace, name, {
      labels: args.leftovers?.labels(jobId) ?? {},
      maxLifetimeSeconds: CONTAINER_LIFETIME_S,
    });
    result = await buildImages();
  } catch (err) {
    const appFault =
      err instanceof ProductionPlanError ||
      (err instanceof BuildStepError && !(await containerConfirmedDown(docker, name)));
    result = { status: 'failed', detail: (err as Error).message, appFault };
    log('stderr', `!! ${(err as Error).message}\n`);
  }
  clearInterval(flusher);
  await flush();
  try {
    if (!stop.signal.aborted) {
      await deliverCritical(
        `production build result (job=${jobId})`,
        () => transport.postProductionResult(jobId, result),
        args.delivery,
      );
    }
  } finally {
    clearInterval(heartbeat);
    await docker.stopContainer(name).catch(() => {});
    await clear(workspace)
      .then(() => args.leftovers?.releaseCheckout())
      .catch(() => {});
    await protection.set(false).catch(() => {});
  }
  return result;
}

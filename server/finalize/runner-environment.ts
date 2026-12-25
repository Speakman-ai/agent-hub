/**
 * PR environment bring-up, shared by the fleet runner-agent and the Hub-local
 * backend so both boot a stack the same way.
 *
 * An environment runs in one DinD container (the same runner image Finalize
 * uses). A project's dev-server config is run by runner-environment-dev-server.ts;
 * the rest of this comment is the compose stack. Inside the container, the
 * project's compose file is brought up as project
 * `pr-<n>` with a generated override that also publishes the exposed service
 * on a fixed gateway port. The outer container publishes that gateway port on
 * a free host port, which is the upstream the Hub routes to.
 *
 * Pure apart from the injected `exec`: no DB, no Hub imports, so it is safe in
 * the runner-agent bundle.
 */

import { newEnvironmentBoot, type EnvironmentBoot } from './environment-boot.js';
import {
  CONTAINERD_IMAGE_STORE_ENV,
  LAYERS_RESTORED,
  RESTORE_DEADLINE_MS,
  buildLayerCacheRestoreCommand,
  buildLayerCachedBuildCommand,
  layerCacheEnv,
  type EnvironmentLayerCacheSpec,
} from './environment-layer-cache.js';
import { timePhase } from './job-startup.js';
import {
  APP_LOG_PATH,
  buildDevServerDiagnosticsCommand,
  buildDevServerPhases,
  buildDevServerTeardownCommand,
  devServerBootLimitMs,
  devServerReadyTimeoutMs,
  waitForDevServer,
  type DevServerEnvironmentSpec,
} from './runner-environment-dev-server.js';
import {
  DEFAULT_ENVIRONMENT_HEALTH_TIMEOUT_MS,
  DEFAULT_ENVIRONMENT_PHASE_DEADLINE_MS,
  ENVIRONMENT_GATEWAY_PORT,
  GATEWAY_FAILED,
  HEALTH_POLL_MS,
  READY_MARKER_FAILED,
  RUNNER_NOT_ANSWERING,
  shellQuote,
  type EnvironmentBringupResult,
  type EnvironmentExec,
  type EnvironmentExecResult,
  type EnvironmentLimits,
  type EnvironmentPhase,
  type EnvironmentWaitContext,
} from './runner-environment-common.js';

export {
  DEFAULT_ENVIRONMENT_HEALTH_TIMEOUT_MS,
  DEFAULT_ENVIRONMENT_MAX_LIFETIME_MS,
  DEFAULT_ENVIRONMENT_PHASE_DEADLINE_MS,
  ENVIRONMENT_GATEWAY_PORT,
  PR_HUB_CONTACT_TIMEOUT_MS,
  QA_HUB_CONTACT_TIMEOUT_MS,
  READY_MARKER_FAILED,
  containerLifetimeSeconds,
  shellQuote,
} from './runner-environment-common.js';
export type {
  EnvironmentBringupResult,
  EnvironmentExec,
  EnvironmentExecResult,
  EnvironmentLimits,
  EnvironmentPhase,
} from './runner-environment-common.js';
export type { DevServerEnvironmentSpec } from './runner-environment-dev-server.js';

/** Compose override written inside the container (outside the checkout). */
export const ENVIRONMENT_OVERRIDE_PATH = '/tmp/agent-hub-prenv.compose.yml';

/**
 * Written once the stack passed its health check. A Hub-local environment
 * whose bring-up was cut short by a Hub restart has no marker, so reattach can
 * tell a healthy stack from a half-built one.
 */
export const ENVIRONMENT_READY_MARKER = '/tmp/agent-hub-prenv.ready';

/** Label on every environment container (value: the environment key). */
export const ENVIRONMENT_LABEL = 'agent-hub.prenv.key';

/** Attempts at writing the ready marker before bring-up fails. */
const MARKER_ATTEMPTS = 3;

/**
 * A compose stack (the `preview:` block). It has no `kind` on the wire: jobs
 * queued by, or running on, agents from before dev-server environments carry
 * exactly this shape.
 */
export interface ComposeEnvironmentSpec extends EnvironmentLimits {
  kind?: undefined;
  /** Compose project name, `pr-<n>`. */
  composeProject: string;
  /** Repo-relative compose file. */
  composeFile: string;
  /** Service whose container port is exposed. */
  service: string;
  /** Container port on `service`. */
  port: number;
  /** Health path probed on the exposed port. */
  health: string;
  /** Seed steps run after `compose up`. */
  steps: Array<{ name: string; run: string }>;
  /** From `preview.health_timeout_minutes`; defaults to 5 minutes. */
  healthTimeoutMs?: number;
  /**
   * Log each container's output when the health check times out, and again
   * before a healthy stack is torn down. Off for PR environments.
   */
  captureContainerLogs?: boolean;
  /**
   * The fleet agent keeps the job until it has checked that the container, its
   * volume and the checkout are gone, and says so when it finishes. Off for PR
   * environments.
   */
  verifyTeardown?: boolean;
  /** Reuse image layers of the project's earlier environments. */
  layerCache?: EnvironmentLayerCacheSpec;
}

/** What an environment job boots. Carried in the runner wire spec. */
export type RunnerEnvironmentSpec = ComposeEnvironmentSpec | DevServerEnvironmentSpec;

/** Container name for an environment key (`<envId>-g<generation>`). */
export function environmentContainerName(key: string): string {
  const slug = key.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 80);
  return `prenv-${slug}`.toLowerCase();
}

/** Env every compose command in the container runs with. */
export function environmentComposeEnv(spec: ComposeEnvironmentSpec): Record<string, string> {
  return {
    COMPOSE_PROJECT_NAME: spec.composeProject,
    COMPOSE_FILE: `${spec.composeFile}:${ENVIRONMENT_OVERRIDE_PATH}`,
  };
}

/** Env added to every command run in the container, on top of the job env. */
export function environmentExecEnv(spec: RunnerEnvironmentSpec): Record<string, string> {
  return spec.kind === 'dev_server' ? {} : environmentComposeEnv(spec);
}

/** Env the environment's container is started with, on top of the job env. */
export function environmentContainerEnv(spec: RunnerEnvironmentSpec): Record<string, string> {
  return spec.kind !== 'dev_server' && spec.layerCache ? CONTAINERD_IMAGE_STORE_ENV : {};
}

/**
 * Compose override that adds the gateway mapping to the exposed service.
 * Compose appends `ports` across files, so mappings in the project's own file
 * are kept. Names are JSON-quoted, which is valid YAML.
 */
export function buildEnvironmentOverrideYaml(spec: ComposeEnvironmentSpec): string {
  return [
    'services:',
    `  ${JSON.stringify(spec.service)}:`,
    '    ports:',
    `      - ${JSON.stringify(`${ENVIRONMENT_GATEWAY_PORT}:${spec.port}`)}`,
    '',
  ].join('\n');
}

const HEREDOC_TAG = 'AGENT_HUB_PRENV_EOF';

/**
 * Ordered bring-up commands. For a compose stack: write the override, fetch
 * saved image layers, build images, `compose up`, seed steps. Images build in
 * their own phase so a slow build does not eat the `up` deadline, which also has
 * to cover `depends_on: service_healthy` gates (a backend migrating an empty
 * database can hold `up -d` for many minutes).
 */
export function buildEnvironmentPhases(spec: RunnerEnvironmentSpec): EnvironmentPhase[] {
  if (spec.kind === 'dev_server') return buildDevServerPhases(spec);
  const deadlineMs = DEFAULT_ENVIRONMENT_PHASE_DEADLINE_MS;
  return [
    {
      name: 'compose override',
      run: `cat > ${ENVIRONMENT_OVERRIDE_PATH} <<'${HEREDOC_TAG}'\n${buildEnvironmentOverrideYaml(spec)}${HEREDOC_TAG}`,
      deadlineMs: 60_000,
    },
    ...(spec.layerCache
      ? [
          {
            name: 'restore image layers',
            run: buildLayerCacheRestoreCommand(),
            deadlineMs: RESTORE_DEADLINE_MS,
            timing: 'cache' as const,
            env: spec.layerCache.restoreUrl
              ? { AH_LAYER_CACHE_URL: spec.layerCache.restoreUrl }
              : {},
            optional: true,
          },
        ]
      : []),
    {
      name: 'compose build',
      run: spec.layerCache ? buildLayerCachedBuildCommand() : 'docker compose build',
      deadlineMs,
      timing: 'build',
    },
    {
      name: 'compose up',
      run: 'docker compose up -d --no-build --remove-orphans',
      deadlineMs,
      timing: 'start',
    },
    ...spec.steps.map((s) => ({
      name: s.name,
      run: s.run,
      deadlineMs,
      timing: 'data' as const,
    })),
  ];
}

/** Longest a bring-up can take: every phase at its own limit, then the wait for health. */
export function environmentBringupLimitMs(spec: RunnerEnvironmentSpec): number {
  const phases = buildEnvironmentPhases(spec).reduce((sum, p) => sum + p.deadlineMs, 0);
  const health =
    spec.kind === 'dev_server'
      ? devServerBootLimitMs(spec) + devServerReadyTimeoutMs(spec)
      : (spec.healthTimeoutMs ?? DEFAULT_ENVIRONMENT_HEALTH_TIMEOUT_MS);
  return phases + health;
}

/** Prints the HTTP status of the gateway's health path (`000` when unreachable). */
export function buildHealthProbeCommand(spec: ComposeEnvironmentSpec): string {
  const url = `http://127.0.0.1:${ENVIRONMENT_GATEWAY_PORT}${spec.health}`;
  return `curl -sS -o /dev/null -w '%{http_code}' --max-time 5 ${shellQuote(url)} || true`;
}

/**
 * Prints container states (including health) and each service's recent logs.
 * Run after a compose phase fails so the log shows which container held it up,
 * not just docker's "context canceled".
 */
export function buildEnvironmentDiagnosticsCommand(tail = 40): string {
  return [
    "echo '==> container status'",
    'docker compose ps -a',
    "echo '==> recent container logs'",
    `docker compose logs --no-color --timestamps --tail ${tail}`,
  ]
    .map((c) => `${c} || true`)
    .join('; ');
}

/** Lines per container kept when a spec sets `captureContainerLogs`. */
export const CAPTURED_CONTAINER_LOG_TAIL = 200;

/** Stops the stack and removes its volumes. Safe to run when nothing is up. */
export function buildEnvironmentTeardownCommand(): string {
  return 'docker compose down -v --remove-orphans --timeout 10 || true';
}

/**
 * The diagnostics that fit the environment. Without a spec (after a Hub
 * restart) the container itself says which kind it holds.
 */
export function environmentDiagnosticsCommand(
  spec: RunnerEnvironmentSpec | null,
  tail?: number,
): string {
  if (spec?.kind === 'dev_server') return buildDevServerDiagnosticsCommand(tail);
  const compose = buildEnvironmentDiagnosticsCommand(tail);
  if (spec) return compose;
  return `if [ -f ${APP_LOG_PATH} ]; then ${buildDevServerDiagnosticsCommand(tail)}; else ${compose}; fi`;
}

/** The teardown that fits the environment. Best effort: removing the container is what counts. */
export function environmentTeardownCommand(spec: RunnerEnvironmentSpec): string {
  return spec.kind === 'dev_server'
    ? buildDevServerTeardownCommand(spec)
    : buildEnvironmentTeardownCommand();
}

/** A failed bring-up whose message already says the app is not at fault. */
export function isInfrastructureBringupError(detail: string | null | undefined): boolean {
  return [READY_MARKER_FAILED, GATEWAY_FAILED, RUNNER_NOT_ANSWERING].some((prefix) =>
    detail?.startsWith(prefix),
  );
}

function formatDeadline(ms: number): string {
  return ms % 60_000 === 0 ? `${ms / 60_000} min` : `${Math.round(ms / 1000)}s`;
}

/** Host port from `docker port <container> <port>` output, e.g. `0.0.0.0:49153`. */
export function parseDockerPortOutput(out: string): number | null {
  for (const line of out.split('\n')) {
    const m = /:(\d+)\s*$/.exec(line.trim());
    if (m) {
      const port = Number(m[1]);
      if (port > 0 && port < 65536) return port;
    }
  }
  return null;
}

/** Poll the exposed service through the gateway mapping until it is healthy. */
async function waitForCompose(
  spec: ComposeEnvironmentSpec,
  ctx: EnvironmentWaitContext,
): Promise<EnvironmentBringupResult> {
  const { env, exec, log, now, sleep, stopped, phase } = ctx;
  const timeoutMs = spec.healthTimeoutMs ?? DEFAULT_ENVIRONMENT_HEALTH_TIMEOUT_MS;
  const deadline = now() + timeoutMs;
  const probe = buildHealthProbeCommand(spec);
  log(`==> health check ${spec.service}:${spec.port}${spec.health}`);
  let last = '';
  for (;;) {
    if (ctx.signal?.aborted) return stopped();
    const res = await exec(probe, {
      env,
      phase,
      deadlineMs: 15_000,
      quiet: true,
      signal: ctx.signal,
    });
    const code = Number.parseInt(res.stdout.trim().slice(-3), 10);
    if (code >= 200 && code < 400) break;
    const seen = Number.isFinite(code) && code > 0 ? `HTTP ${code}` : 'no response';
    if (seen !== last) log(`health: ${seen}`);
    last = seen;
    if (now() >= deadline) {
      if (spec.captureContainerLogs) {
        await exec(buildEnvironmentDiagnosticsCommand(CAPTURED_CONTAINER_LOG_TAIL), {
          env,
          phase,
          deadlineMs: 60_000,
          signal: ctx.signal,
        });
        if (ctx.signal?.aborted) return stopped();
      }
      return {
        ok: false,
        error: `${spec.service}:${spec.port}${spec.health} did not become healthy within ${Math.round(
          timeoutMs / 1000,
        )}s (last: ${seen}).`,
      };
    }
    await sleep(ctx.pollMs);
  }
  return { ok: true };
}

/**
 * Bring the stack up and wait until the exposed service answers its health
 * path with a 2xx/3xx (a dev server's other ports must answer too). `env` is
 * the job env (project preview secrets); the compose env is layered on top.
 */
export async function runEnvironmentBringup(args: {
  spec: RunnerEnvironmentSpec;
  env: Record<string, string>;
  exec: EnvironmentExec;
  log: (line: string) => void;
  signal?: AbortSignal;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  healthPollMs?: number;
  /** Receives the phase timings, also those of a boot that fails. */
  boot?: EnvironmentBoot;
}): Promise<EnvironmentBringupResult> {
  const { spec, exec, log } = args;
  const boot = args.boot ?? newEnvironmentBoot();
  const now = args.now ?? Date.now;
  const sleep = args.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const layerCache = spec.kind === 'dev_server' ? undefined : spec.layerCache;
  const env = {
    ...args.env,
    ...environmentExecEnv(spec),
    ...(layerCache ? layerCacheEnv(args.env) : {}),
  };
  if (layerCache) boot.layerCache = 'miss';
  const stopped = (): EnvironmentBringupResult => ({
    ok: false,
    error: 'Environment was stopped during bring-up.',
  });

  if (spec.kind === 'dev_server') for (const note of spec.notes ?? []) log(`!! ${note}`);
  const phases = buildEnvironmentPhases(spec);
  for (let i = 0; i < phases.length; i++) {
    if (args.signal?.aborted) return stopped();
    const phase = phases[i];
    log(`==> ${phase.name}`);
    const run = () =>
      exec(phase.run, {
        env: phase.env ? { ...env, ...phase.env } : env,
        phase: i,
        deadlineMs: phase.deadlineMs,
        signal: args.signal,
      });
    const res = phase.timing ? await timePhase(boot.phases, phase.timing, run, now) : await run();
    if (args.signal?.aborted) return stopped();
    if (phase.timing === 'cache' && res.stdout.includes(LAYERS_RESTORED)) boot.layerCache = 'hit';
    if (res.exitCode !== 0) {
      if (phase.optional) {
        log(`"${phase.name}" did not finish; going on without it`);
        continue;
      }
      if (phase.infrastructure) {
        return { ok: false, error: `${GATEWAY_FAILED} (exit ${res.exitCode ?? 'killed'}).` };
      }
      // Every phase after the first touches the stack.
      if (i > 0) {
        await exec(environmentDiagnosticsCommand(spec), {
          env,
          phase: i,
          deadlineMs: 60_000,
          signal: args.signal,
        });
        if (args.signal?.aborted) return stopped();
      }
      // docker reports the kill as "context canceled" (exit 1), which reads
      // like a crash; name the limit so the fix (a faster boot) is obvious.
      if (res.timedOut) {
        return {
          ok: false,
          error: `"${phase.name}" timed out after ${formatDeadline(phase.deadlineMs)}.`,
        };
      }
      return {
        ok: false,
        error: `"${phase.name}" failed (exit ${res.exitCode ?? 'killed'}).`,
      };
    }
  }

  const wait: EnvironmentWaitContext = {
    env,
    exec,
    log,
    now,
    sleep,
    stopped,
    phase: phases.length,
    signal: args.signal,
    pollMs: args.healthPollMs ?? HEALTH_POLL_MS,
  };
  const healthy = await timePhase(
    boot.phases,
    'health',
    () => (spec.kind === 'dev_server' ? waitForDevServer(spec, wait) : waitForCompose(spec, wait)),
    now,
  );
  if (!healthy.ok) return healthy;

  // The marker is how a Hub-local restart tells this healthy stack from an
  // interrupted bring-up, so ready is only reported once it exists.
  let marked: EnvironmentExecResult | null = null;
  for (let attempt = 0; attempt < MARKER_ATTEMPTS; attempt++) {
    if (args.signal?.aborted) return stopped();
    marked = await exec(`touch ${ENVIRONMENT_READY_MARKER}`, {
      env,
      phase: phases.length,
      deadlineMs: 15_000,
      quiet: true,
      signal: args.signal,
    });
    if (marked.exitCode === 0) break;
    if (attempt < MARKER_ATTEMPTS - 1) await sleep(args.healthPollMs ?? HEALTH_POLL_MS);
  }
  if (args.signal?.aborted) return stopped();
  if (marked?.exitCode !== 0) {
    return {
      ok: false,
      error: `${READY_MARKER_FAILED} (exit ${marked?.exitCode ?? 'killed'}).`,
    };
  }
  log('==> environment is healthy');
  return { ok: true };
}

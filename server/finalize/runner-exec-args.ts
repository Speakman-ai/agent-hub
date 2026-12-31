/**
 * Argv/env builders for the Finalize DinD runner.
 *
 * Extracted from job-container.ts so BOTH the Hub-local runner path and the
 * remote runner-agent (which runs the same `docker run --privileged` + `docker
 * exec` on a fleet box) build the container and step invocations from the SAME
 * source. Local/remote parity depends on this being the single definition — a
 * divergence here is the classic "passes locally, fails remotely" bug.
 *
 * Everything in this file is PURE (string/argv construction + env shaping); the
 * runtime that actually spawns/execs processes lives in job-container.ts and in
 * the runner-agent.
 */
import { FINALIZE_STEP_SHELL } from './ci-config.js';
import { FINALIZE_RUNNER_WORKSPACE } from './runner-images.js';
import { translateContainerPathToHost } from '../preview/host-path-translation.js';
import {
  resolveRunnerResourceArgs,
  type RepoVisibility,
  type RunnerResourceProfileName,
} from './runner-resource-profile.js';
import { withoutHubSettings } from '../child-env.js';

const STEP_SHELL_ARGV = FINALIZE_STEP_SHELL.split(/\s+/u);
export const RUNNER_USER = 'runner';
const RUNNER_HOME = '/home/runner';

/**
 * Resolve a worktree path for a docker bind mount. When the Hub itself runs in
 * a container, the path it sees is not the path the host daemon resolves, so
 * un-translate it back to the host-side path before handing it to `docker run`.
 */
export function resolveHostMountPath(worktreePath: string): string {
  const translation = translateContainerPathToHost(worktreePath);
  return translation.hostPath ?? worktreePath;
}

/**
 * Shared image cache, mounted into every runner so CI image builds can be done
 * once and reused across matrix shards (each shard has its own isolated inner
 * dockerd, so without this they'd each rebuild from scratch). run_e2e_ci.sh
 * `docker save`s built images here keyed by commit SHA and `docker load`s them
 * on later shards. Named volume → shared across all runner containers.
 *
 * NOTE (multi-tenant): this volume is global on a single host. When runners go
 * remote/multi-tenant the cache must be org-scoped (per-tenant ECR/S3) — see
 * the Stage 3 plan; do not share one volume across tenants.
 */
export const FINALIZE_IMAGE_CACHE_VOLUME = 'finalize-image-cache';
export const FINALIZE_IMAGE_CACHE_PATH = '/finalize-cache';

/** Hub server env keys that must not leak into DinD runners (wrong paths / permissions). */
const RUNNER_ENV_BLOCKLIST = new Set([
  // The Hub runs with NODE_ENV=production; leaking it into the runner makes
  // `npm ci` skip devDependencies (Angular CLI / `ng`, Cypress, build tooling),
  // so frontend lint/build/component and E2E jobs fail ("ng: not found",
  // missing cypress). CI runners must install dev deps — keep NODE_ENV unset.
  'NODE_ENV',
  'HOME',
  // macOS Hub hosts set TMPDIR=/var/folders/… — a path that does not
  // exist in the Linux runner. Tools that honor it (Cypress's installer,
  // anything using os.tmpdir()) fail with EACCES mkdir /var/folders.
  'TMPDIR',
  'TMP',
  'TEMP',
  'AGENT_HUB_DATA_DIR',
  'AGENT_HUB_HOST',
  'AGENT_HUB_PORT',
  'AGENT_HUB_HOST_PROJECTS_DIR',
  'AGENT_HUB_HOST_WORKSPACES_DIR',
  'AGENT_HUB_HOST_MAC_PROJECTS_DIR',
  'AGENT_HUB_CONTAINER_PROJECTS_DIR',
  'AGENT_HUB_CONTAINER_WORKSPACES_DIR',
  'AGENT_HUB_CONTAINER_MAC_PROJECTS_DIR',
  'AGENT_HUB_PREVIEW_HEALTH_HOST',
]);

/**
 * Bin dirs guaranteed to exist inside the finalize-runner image, where the
 * image's apt-installed toolchain lives (node, gh, docker, compose, buildx are
 * all under /usr/bin or /usr/local/bin; the runner user's pip/npm installs land
 * in ~/.local/bin). These are APPENDED to any caller-provided PATH so a minimal
 * or host-shaped PATH injected into the container can never *shadow away* the
 * image toolchain. Regression: a self-deploy restarted the Hub under a PM2/nvm
 * PATH that omitted /usr/bin; that PATH was carried into the deploy container
 * and the `github_workflow` recovery step died with `gh: command not found`
 * (watch exit 127) even though the image ships gh at /usr/bin/gh.
 */
const RUNNER_GUARANTEED_PATH_DIRS = [
  '/usr/local/sbin',
  '/usr/local/bin',
  '/usr/sbin',
  '/usr/bin',
  '/sbin',
  '/bin',
  `${RUNNER_HOME}/.local/bin`,
];

/**
 * Merge a caller-provided PATH with the container's guaranteed toolchain dirs.
 * Caller entries keep their order and priority (a legitimately prepended tool
 * dir still wins); the guaranteed dirs are appended and de-duped so the image
 * toolchain is always reachable regardless of what PATH the Hub host handed in.
 */
export function mergeRunnerPath(incoming: string | undefined): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of [...(incoming ? incoming.split(':') : []), ...RUNNER_GUARANTEED_PATH_DIRS]) {
    if (dir && !seen.has(dir)) {
      seen.add(dir);
      out.push(dir);
    }
  }
  return out.join(':');
}

/**
 * Sanitize env passed into a finalize runner container.
 * Hub runs with HOME=/data; runners need the runner user's home or npm hits EACCES on /data.
 */
export function finalizeRunnerEnv(
  base: NodeJS.ProcessEnv | undefined,
  extras?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: RUNNER_HOME,
    USER: RUNNER_USER,
    AGENT_HUB_RUNNER: '1',
    NPM_CONFIG_CACHE: '/tmp/.npm',
  };
  for (const source of [base, extras]) {
    if (!source) continue;
    for (const [key, value] of Object.entries(source)) {
      if (value === undefined || RUNNER_ENV_BLOCKLIST.has(key)) continue;
      env[key] = value;
    }
  }
  // Never let an inherited PATH hide the image toolchain (node, gh, docker, …).
  // Append the guaranteed container bin dirs whether or not a PATH was provided.
  env.PATH = mergeRunnerPath(env.PATH);
  return env;
}

export interface JobContainerOptions {
  containerName: string;
  image: string;
  worktreePath: string;
  composeProjectName: string;
  env?: NodeJS.ProcessEnv;
  labels?: Record<string, string>;
  /**
   * Pre-resolved host path to bind-mount as the workspace. The Hub omits this
   * (it derives the host path from `worktreePath` via `resolveHostMountPath`,
   * which un-translates the Hub's own container paths). The remote agent passes
   * the path where it materialized the worktree bundle directly — no Hub-side
   * path translation applies on the fleet box.
   */
  workspaceMount?: string;
  /**
   * Env source for resolving GitHub-parity CPU/memory caps (see
   * runner-resource-profile.ts). Defaults to `process.env`; tests inject a
   * fixed env to assert the resulting `--cpus` / `--memory` flags.
   */
  resourceEnv?: NodeJS.ProcessEnv;
  /**
   * The gated repo's GitHub visibility (detected Hub-side from the worktree's
   * origin). Selects the GitHub-parity tier when no explicit
   * FINALIZE_RUNNER_RESOURCE_PROFILE override is set: public -> ubuntu-public,
   * private -> ubuntu-private. Omitted/`'unknown'` keeps the stricter default.
   */
  visibility?: RepoVisibility;
  /**
   * Caller-forced resource profile that wins over the env override AND the
   * visibility tier. Used by the Deployment Module orchestrator to force
   * `'unconstrained'` — deploy jobs are real build/ship work and are NOT the
   * GitHub-parity gate, so the parity caps must not throttle them (epic
   * decision `runner-profile`). Left unset by Finalize gate jobs.
   */
  resourceProfile?: RunnerResourceProfileName;
  /**
   * When true, the container's baseline env is built from ONLY `opts.env` (plus
   * the runner basics `finalizeRunnerEnv` always sets), WITHOUT falling back to —
   * or folding in — the host/agent `process.env`. Deploy jobs set this so
   * arbitrary `deploy.yaml` commands never inherit the Hub/runner-agent box's own
   * environment (its infra creds), even if `opts.env` is empty/undefined.
   * Finalize gate jobs leave it unset (the trusted gate gets the host toolchain
   * env via the `process.env` fallback). Default false (legacy behaviour).
   */
  baseEnvOnly?: boolean;
  /**
   * Container ports to publish on the host, each on a free host port docker
   * picks (`docker port` reads it back). Only PR environment containers set
   * this; Finalize and deploy jobs accept no inbound traffic.
   */
  publish?: Array<{ containerPort: number; hostIp?: string }>;
  /**
   * The container ends itself after this long, with nobody's help. Only
   * environment containers set it: they outlive the call that started them.
   */
  maxLifetimeSeconds?: number;
  /** Create the graph volume with these labels before the container does. */
  graphVolumeLabels?: Record<string, string>;
}

export interface ExecJobStepOptions {
  containerName: string;
  run: string;
  env?: NodeJS.ProcessEnv;
}

/** Stable Docker container name for a job instance. */
export function sanitizeJobContainerName(runId: string, jobId: string, matrixKey: string): string {
  const slug = `${runId}-${jobId}-${matrixKey}`.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 80);
  return `finalize-${slug}`.toLowerCase();
}

export function sanitizeVolumeName(containerName: string): string {
  return `${containerName}-graph`.slice(0, 120);
}

/** A `docker` command and the environment its client has to run with. */
export interface DockerInvocation {
  argv: string[];
  env: NodeJS.ProcessEnv;
}

/**
 * Variables the docker client itself acts on: where it finds the daemon, its
 * configuration and its programs. The container's value must not replace the
 * client's, so these stay on the command line. None is meant to hold a secret.
 */
const DOCKER_CLIENT_ENV =
  /^(HOME|PATH|USER|LANG|LC_\w+|DOCKER_(HOST|CONTEXT|CONFIG|TLS|TLS_VERIFY|CERT_PATH|API_VERSION|DEFAULT_PLATFORM|CONTENT_TRUST|CONTENT_TRUST_SERVER|CUSTOM_HEADERS|CLI_\w+)|(HTTPS?|NO|ALL|FTP)_PROXY|XDG_\w+|SSH_AUTH_SOCK|SSL_CERT_(FILE|DIR)|GODEBUG|GOMAXPROCS|GOMEMLIMIT|GOGC|GOTRACEBACK|LD_\w+|OTEL_(?!.*HEADERS)\w+)$/i;

/**
 * Give the container its variables by name only and let docker read the values from
 * its own environment, so they are on no command line and in no error about one.
 */
function pushEnvArgs(args: string[], env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clientEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (DOCKER_CLIENT_ENV.test(key)) {
      args.push('-e', `${key}=${value}`);
    } else {
      args.push('-e', key);
      clientEnv[key] = value;
    }
  }
  return clientEnv;
}

/** Build `docker run -d ... image runner-entrypoint.sh daemon`. */
export function buildStartJobContainer(opts: JobContainerOptions): DockerInvocation {
  const hostMount = opts.workspaceMount ?? resolveHostMountPath(opts.worktreePath);
  const graphVolume = sanitizeVolumeName(opts.containerName);
  const args = ['run', '-d', '--privileged', '--cgroupns=host', '--name', opts.containerName];

  // GitHub-parity CPU/memory caps: the gate runner must never be faster/beefier
  // than the GitHub-hosted runner it stands in for (see runner-resource-profile.ts).
  // The repo's visibility picks the matching tier when no explicit override is set.
  args.push(
    ...resolveRunnerResourceArgs(opts.resourceEnv ?? process.env, {
      visibility: opts.visibility,
      forceProfile: opts.resourceProfile,
    }),
  );

  for (const [key, value] of Object.entries(opts.labels ?? {})) {
    args.push('--label', `${key}=${value}`);
  }

  for (const p of opts.publish ?? []) {
    args.push('-p', p.hostIp ? `${p.hostIp}::${p.containerPort}` : String(p.containerPort));
  }

  args.push('-v', `${hostMount}:${FINALIZE_RUNNER_WORKSPACE}:rw`);
  args.push('-v', `${graphVolume}:/var/lib/docker`);
  args.push('-v', `${FINALIZE_IMAGE_CACHE_VOLUME}:${FINALIZE_IMAGE_CACHE_PATH}`);
  args.push('-w', FINALIZE_RUNNER_WORKSPACE);

  // `baseEnvOnly` (deploy jobs) suppresses the process.env fallback so the
  // Hub/agent box env can never seed the container — not even when opts.env is
  // empty/undefined. Finalize keeps the fallback (trusted gate, host toolchain).
  const envBase = opts.baseEnvOnly ? (opts.env ?? {}) : (opts.env ?? withoutHubSettings());
  const env = finalizeRunnerEnv(envBase, {
    COMPOSE_PROJECT_NAME: opts.composeProjectName,
  });
  const clientEnv = pushEnvArgs(args, env);

  // With an init as PID 1 the kill below always lands: PID 1 itself ignores
  // signals from inside its container, and some `timeout`s exec the command.
  if (opts.maxLifetimeSeconds !== undefined) args.push('--init');
  args.push(opts.image);
  if (opts.maxLifetimeSeconds !== undefined) {
    // The image's entrypoint execs commands it does not know.
    args.push('timeout', '-s', 'KILL', String(Math.max(1, Math.ceil(opts.maxLifetimeSeconds))));
  }
  args.push('/usr/local/bin/runner-entrypoint.sh', 'daemon');
  return { argv: ['docker', ...args], env: clientEnv };
}

/** Build argv that creates the graph volume with labels; `docker run -v` cannot label one. */
export function buildCreateGraphVolumeArgv(
  containerName: string,
  labels: Record<string, string>,
): string[] {
  return [
    'docker',
    'volume',
    'create',
    ...Object.entries(labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]),
    sanitizeVolumeName(containerName),
  ];
}

/** Env var every Finalize step sees: the directory its JUnit XML goes in. */
export const FINALIZE_JUNIT_DIR_ENV = 'FINALIZE_JUNIT_DIR';

/**
 * Prefix `run` with a `mkdir -p` of `FINALIZE_JUNIT_DIR` when the step env
 * carries it, so `go-junit-report > "$FINALIZE_JUNIT_DIR/go.xml"` works
 * without the job creating the directory. The step's own script is unchanged
 * and the mkdir never fails the step. Used by every executor (DinD exec,
 * native host, remote agent) so the contract is the same everywhere.
 */
export function withJunitDirPrepare(run: string, env: NodeJS.ProcessEnv | undefined): string {
  const dir = env?.[FINALIZE_JUNIT_DIR_ENV];
  if (!dir) return run;
  return `mkdir -p "$${FINALIZE_JUNIT_DIR_ENV}" 2>/dev/null || true\n${run}`;
}

/** Build `docker exec -u runner ... bash -c <run>`. */
export function buildExecJobStep(opts: ExecJobStepOptions): DockerInvocation {
  const args = ['exec', '-i', '-u', RUNNER_USER, '-w', FINALIZE_RUNNER_WORKSPACE];
  const env = finalizeRunnerEnv(opts.env);
  const clientEnv = pushEnvArgs(args, env);
  args.push(opts.containerName, ...STEP_SHELL_ARGV, withJunitDirPrepare(opts.run, env));
  return { argv: ['docker', ...args], env: clientEnv };
}

/** Build argv for `docker rm -f -v <name>`. */
export function buildStopJobContainerArgv(containerName: string): string[] {
  return ['docker', 'rm', '-f', '-v', containerName];
}

/**
 * Build argv to remove the job's NAMED graph volume. `docker rm -v` only removes
 * ANONYMOUS volumes, so the named graph volume (`<container>-graph`) survives the
 * container removal and leaks one per job unless removed explicitly.
 */
export function buildRemoveGraphVolumeArgv(containerName: string): string[] {
  return ['docker', 'volume', 'rm', '-f', sanitizeVolumeName(containerName)];
}

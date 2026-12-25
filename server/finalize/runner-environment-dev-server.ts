/**
 * Boots a project's `prEnv.devServer` config in an environment container:
 * system packages, build, seed, then the start command, which keeps running.
 *
 * Commands run the way session previews run them (`sh -c` from `cwd`, in dev
 * mode). Differences a config author can notice:
 *   - the container holds one app, so PORT and AGENT_HUB_HOST_PORT are both the
 *     primary `internalPort` instead of a pooled host port;
 *   - the checkout is fresh and the Docker cache empty, so nothing bound to the
 *     port yet is given up to {@link devServerBootLimitMs}, and `readyTimeoutMs`
 *     (at least the default health timeout) starts at the first answer;
 *   - a 3xx health answer counts, without following it.
 *
 * The start command runs detached with its output in a file: attached to a
 * `docker exec`, it would die with the client (a Hub restart, on a Hub-local
 * environment). The wait for health copies new lines into the environment log.
 *
 * Images these commands build are not in the layer cache: the Hub does not run
 * the build, so it cannot tell which layers were given a secret.
 *
 * Part of the runner-agent bundle: no Hub imports.
 */
import {
  ENVIRONMENT_GATEWAY_SCRIPT,
  type EnvironmentGatewayConfig,
} from './environment-gateway-script.js';
import {
  DEFAULT_ENVIRONMENT_HEALTH_TIMEOUT_MS,
  DEFAULT_ENVIRONMENT_PHASE_DEADLINE_MS,
  ENVIRONMENT_GATEWAY_PORT,
  RUNNER_NOT_ANSWERING,
  shellQuote,
  type EnvironmentBringupResult,
  type EnvironmentLimits,
  type EnvironmentPhase,
  type EnvironmentWaitContext,
} from './runner-environment-common.js';

export interface DevServerEnvironmentPort {
  port: number;
  label: string;
}

export interface DevServerEnvironmentSpec extends EnvironmentLimits {
  kind: 'dev_server';
  /** Default compose project name in the container. */
  composeProject: string;
  /** Relative to the checkout. */
  cwd?: string;
  aptPackages?: string[];
  buildCommand?: string;
  seedCommand?: string;
  startCommand: string;
  stopCommand?: string;
  /** Primary first. */
  ports: DevServerEnvironmentPort[];
  /** Health path on the primary port. */
  health: string;
  /** The config's `readyTimeoutMs`. */
  healthTimeoutMs?: number;
  /** Lines for the top of the log, e.g. a secret that is not stored. No values. */
  notes?: string[];
  captureContainerLogs?: boolean;
  verifyTeardown?: boolean;
}

/**
 * Where a multi-port app finds its other ports, in the shape apps are told to
 * look for in a session preview (`/api/sessions/<id>/preview/proxy/`).
 */
export const ENVIRONMENT_PREVIEW_MOUNT = '/api/sessions/qa-environment/preview/proxy';

/** Path of one port on the environment's origin. */
export function environmentPortPath(port: number, primary: boolean): string {
  return primary ? '/' : `${ENVIRONMENT_PREVIEW_MOUNT}/p/${port}/`;
}

/** State files, outside the checkout. */
const STATE_DIR = '/tmp/agent-hub-dev-server';
export const APP_LOG_PATH = `${STATE_DIR}/app.log`;
const APP_EXIT_PATH = `${STATE_DIR}/app.exit`;
/** How many lines of the app log were already copied. */
const APP_CURSOR_PATH = `${STATE_DIR}/app.cursor`;
const GATEWAY_LOG_PATH = `${STATE_DIR}/gateway.log`;

const HEREDOC_TAG = 'AGENT_HUB_GATEWAY_EOF';
const APT_DEADLINE_MS = 10 * 60_000;
/** Most app log lines copied at once; a flood keeps its newest part. */
const LOG_COPY_MAX_LINES = 400;
/** Failed commands in a row that mean the container is not usable any more. */
const MAX_EXEC_FAILURES = 5;

/** How long nothing may be listening on the primary port. */
export function devServerBootLimitMs(spec: DevServerEnvironmentSpec): number {
  return Math.max(DEFAULT_ENVIRONMENT_PHASE_DEADLINE_MS, spec.healthTimeoutMs ?? 0);
}

/** How long the app may take to become healthy once it answers at all. */
export function devServerReadyTimeoutMs(spec: DevServerEnvironmentSpec): number {
  return Math.max(DEFAULT_ENVIRONMENT_HEALTH_TIMEOUT_MS, spec.healthTimeoutMs ?? 0);
}

/**
 * Enter the config's directory with dev-mode installs. The runner drops
 * NODE_ENV from the env it is given, so it is set here.
 */
function enter(spec: DevServerEnvironmentSpec): string {
  return `export NODE_ENV=development\ncd -- ${shellQuote(spec.cwd ?? '.')}`;
}

function projectCommand(spec: DevServerEnvironmentSpec, command: string): string {
  return `${enter(spec)}\nexec sh -c ${shellQuote(command)}`;
}

function gatewayPhase(spec: DevServerEnvironmentSpec): EnvironmentPhase {
  const config: EnvironmentGatewayConfig = {
    listen: ENVIRONMENT_GATEWAY_PORT,
    ports: spec.ports.map((p) => p.port),
    mount: spec.ports.length > 1 ? ENVIRONMENT_PREVIEW_MOUNT : null,
  };
  const loop = `while :; do node ${STATE_DIR}/gateway.cjs "$1"; sleep 1; done`;
  return {
    name: 'environment gateway',
    infrastructure: true,
    deadlineMs: 60_000,
    run: [
      `mkdir -p ${STATE_DIR}`,
      `cat > ${STATE_DIR}/gateway.cjs <<'${HEREDOC_TAG}'\n${ENVIRONMENT_GATEWAY_SCRIPT}${HEREDOC_TAG}`,
      `setsid bash -c ${shellQuote(loop)} gateway ${shellQuote(JSON.stringify(config))} > ${GATEWAY_LOG_PATH} 2>&1 < /dev/null &`,
      'for _ in $(seq 100); do',
      `  if curl -s -o /dev/null --max-time 2 http://127.0.0.1:${ENVIRONMENT_GATEWAY_PORT}/; then exit 0; fi`,
      '  sleep 0.2',
      'done',
      `cat ${GATEWAY_LOG_PATH}`,
      'exit 1',
    ].join('\n'),
  };
}

export function buildDevServerPhases(spec: DevServerEnvironmentSpec): EnvironmentPhase[] {
  const deadlineMs = DEFAULT_ENVIRONMENT_PHASE_DEADLINE_MS;
  // The gateway takes its port first, so an app that wants the same one gets
  // the "address in use" error.
  const phases = [gatewayPhase(spec)];
  if (spec.aptPackages?.length) {
    const packages = spec.aptPackages.map(shellQuote).join(' ');
    phases.push({
      name: 'system packages',
      run: `sudo apt-get update -qq\nsudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends -- ${packages}`,
      deadlineMs: APT_DEADLINE_MS,
      timing: 'build',
    });
  }
  if (spec.buildCommand) {
    phases.push({
      name: 'build command',
      run: projectCommand(spec, spec.buildCommand),
      deadlineMs,
      timing: 'build',
    });
  }
  if (spec.seedCommand) {
    phases.push({
      name: 'seed command',
      run: projectCommand(spec, spec.seedCommand),
      deadlineMs,
      timing: 'data',
    });
  }
  const wrapper = `sh -c "$1"; echo "$?" > ${APP_EXIT_PATH}`;
  phases.push({
    name: 'start command',
    run: [
      `rm -f ${APP_EXIT_PATH} ${APP_CURSOR_PATH}`,
      enter(spec),
      `setsid bash -c ${shellQuote(wrapper)} app ${shellQuote(spec.startCommand)} > ${APP_LOG_PATH} 2>&1 < /dev/null &`,
    ].join('\n'),
    deadlineMs: 60_000,
    timing: 'start',
  });
  return phases;
}

/**
 * Prints app output not printed before. While the app runs only whole lines
 * are taken; `final` includes a last line without a newline.
 */
export function buildAppLogCopyCommand(final = false): string {
  return [
    `seen=$(cat ${APP_CURSOR_PATH} 2>/dev/null || echo 0)`,
    `total=$(${final ? `grep -c '' ${APP_LOG_PATH}` : `wc -l < ${APP_LOG_PATH}`} || true)`,
    'total=${total:-0}',
    'if [ "$total" -gt "$seen" ]; then',
    '  from=$((seen + 1))',
    `  if [ $((total - seen)) -gt ${LOG_COPY_MAX_LINES} ]; then`,
    `    from=$((total - ${LOG_COPY_MAX_LINES} + 1))`,
    '    echo "[$((from - seen - 1)) lines of app output left out]"',
    '  fi',
    `  sed -n "\${from},\${total}p" ${APP_LOG_PATH}`,
    `  echo "$total" > ${APP_CURSOR_PATH}`,
    'fi',
  ].join('\n');
}

/** Remaining app output, then the state and logs of any nested containers. */
export function buildDevServerDiagnosticsCommand(tail = 40): string {
  return [
    `if [ -f ${APP_LOG_PATH} ]; then`,
    "echo '==> app output'",
    buildAppLogCopyCommand(true),
    'fi',
    'if [ -n "$(docker ps -aq 2>/dev/null)" ]; then',
    "echo '==> container status'",
    'docker ps -a || true',
    'for c in $(docker ps -a --format "{{.Names}}"); do',
    `echo "==> recent logs of $c"; docker logs --tail ${tail} "$c" 2>&1 || true`,
    'done',
    'fi',
  ].join('\n');
}

export function buildDevServerTeardownCommand(spec: DevServerEnvironmentSpec): string {
  return spec.stopCommand ? projectCommand(spec, spec.stopCommand) : 'true';
}

/**
 * Prints one line for the start command's exit code (`-` while it runs), one
 * for the HTTP status of the health path through the gateway, and one per
 * entry of `others` (`000`: nothing answers HTTP there). A port published by a
 * nested container accepts connections before its app listens, so an HTTP
 * answer is what counts.
 */
export function buildDevServerProbeCommand(
  spec: DevServerEnvironmentSpec,
  others: readonly number[],
): string {
  const probe = (url: string) =>
    `curl -s -o /dev/null -w '%{http_code}\\n' --max-time 5 ${shellQuote(url)} || true`;
  return [
    `cat ${APP_EXIT_PATH} 2>/dev/null || echo -`,
    probe(`http://127.0.0.1:${ENVIRONMENT_GATEWAY_PORT}${spec.health}`),
    ...others.map((port) => probe(`http://localhost:${port}/`)),
  ].join('\n');
}

/** Wait until the health path and every other port answer, or the app gives up. */
export async function waitForDevServer(
  spec: DevServerEnvironmentSpec,
  ctx: EnvironmentWaitContext,
): Promise<EnvironmentBringupResult> {
  const { env, exec, log, now, sleep, stopped, phase, signal } = ctx;
  const primary = spec.ports[0];
  let pending = spec.ports.slice(1);
  const names = spec.ports.map((p) => `${p.label}:${p.port}`).join(', ');
  log(`==> waiting for ${names} (health path ${spec.health})`);

  const copyLog = () => exec(buildAppLogCopyCommand(), { env, phase, deadlineMs: 30_000, signal });
  const fail = async (error: string): Promise<EnvironmentBringupResult> => {
    await exec(buildDevServerDiagnosticsCommand(), { env, phase, deadlineMs: 60_000, signal });
    return signal?.aborted ? stopped() : { ok: false, error };
  };

  const readyMs = devServerReadyTimeoutMs(spec);
  let deadline = now() + devServerBootLimitMs(spec);
  let answered = false;
  let healthy = false;
  let execFailures = 0;
  let last = '';
  for (;;) {
    if (signal?.aborted) return stopped();
    const res = await exec(
      buildDevServerProbeCommand(
        spec,
        pending.map((p) => p.port),
      ),
      {
        env,
        phase,
        deadlineMs: 10_000 + 5_000 * (pending.length + 1),
        quiet: true,
        signal,
      },
    );
    if (signal?.aborted) return stopped();
    await copyLog();
    const lines = res.stdout.trim().split('\n');
    if (res.exitCode !== 0 || lines.length < 2 + pending.length) {
      if (++execFailures >= MAX_EXEC_FAILURES) {
        return { ok: false, error: `${RUNNER_NOT_ANSWERING} while the app was starting.` };
      }
    } else {
      execFailures = 0;
      const [exit, status, ...others] = lines.map((l) => l.trim());
      if (exit !== '-') {
        return fail(
          `The start command exited (code ${exit}) before the app was ready. It has to keep running.`,
        );
      }
      const code = Number(status);
      // The gateway answers 502 itself while nothing listens.
      const answers = code > 0 && code !== 502;
      if (answers && !answered) {
        answered = true;
        deadline = now() + readyMs;
      }
      healthy = code >= 200 && code < 400;
      pending = pending.filter((_, i) => !(Number(others[i]) > 0));
      if (healthy && pending.length === 0) return { ok: true };
      const seen = answers ? `HTTP ${code}` : 'no response';
      if (seen !== last) log(`health: ${seen}`);
      last = seen;
    }
    if (now() >= deadline) {
      const where = `${primary.label}:${primary.port}${spec.health}`;
      if (!answered) {
        const minutes = Math.round(devServerBootLimitMs(spec) / 60_000);
        return fail(`Nothing answered on ${where} within ${minutes} min.`);
      }
      if (healthy) {
        const missing = pending.map((p) => `${p.label}:${p.port}`).join(', ');
        return fail(`${where} is healthy, but nothing answers HTTP on ${missing}.`);
      }
      return fail(
        `${where} did not become healthy within ${Math.round(readyMs / 1000)}s of its first answer (last: ${last}).`,
      );
    }
    await sleep(ctx.pollMs);
  }
}

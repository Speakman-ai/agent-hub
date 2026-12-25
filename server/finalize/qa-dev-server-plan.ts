/**
 * QA environment plan from the project's `prEnv.devServer` config, used when
 * the commit has no `preview:` stack. The env is built by the same code as a
 * session preview's.
 */
import { parseDevServerConfig } from '../dev-server-config.js';
import {
  buildDevServerSpawnEnv,
  resolveDevServerPortEntries,
} from '../preview/dev-server-runtime.js';
import { loadProjectEnvForSpawn } from '../preview/preview-secrets-store.js';
import {
  QaEnvironmentConfigError,
  type QaEnvironmentPlan,
  type QaEnvironmentPlanResolver,
} from './qa-environment.js';
import { ENVIRONMENT_GATEWAY_PORT } from './runner-environment.js';
import {
  environmentPortPath,
  type DevServerEnvironmentSpec,
} from './runner-environment-dev-server.js';

const APT_PACKAGE_RE = /^[a-z0-9][a-z0-9+.-]*(:[a-z0-9]+)?(=[A-Za-z0-9.+:~-]+)?$/;
/** Already in the runner image, and Ubuntu 24.04 has no such package. */
const APT_IN_IMAGE = new Set(['awscli']);

/** The schema accepts anything in `aptPackages`, so unusable entries are reported, not fatal. */
function aptPackagesOf(raw: unknown): { packages: string[]; notes: string[] } {
  if (raw === undefined || raw === null) return { packages: [], notes: [] };
  if (!Array.isArray(raw)) {
    return { packages: [], notes: ['aptPackages is not a list of package names; ignored.'] };
  }
  const packages: string[] = [];
  const notes: string[] = [];
  for (const entry of raw as unknown[]) {
    const name = typeof entry === 'string' ? entry.trim() : '';
    if (APT_IN_IMAGE.has(name)) continue;
    if (APT_PACKAGE_RE.test(name)) packages.push(name);
    else notes.push(`aptPackages entry ${JSON.stringify(entry)} is not a package name; ignored.`);
  }
  return { packages, notes };
}

export function devServerQaPlan(args: {
  /** Raw `prEnv.devServer`. */
  devServer: unknown;
  headSha: string;
  /** Decrypted project secrets; only the config's `secretKeys` are used. */
  loadSecrets: () => Record<string, string>;
}): QaEnvironmentPlan {
  if (args.devServer === undefined || args.devServer === null) {
    throw new QaEnvironmentConfigError('The project has no dev-server config.');
  }
  const parsed = parseDevServerConfig(args.devServer);
  if (!parsed.ok) throw new QaEnvironmentConfigError(parsed.error);
  const config = parsed.value;

  const entries = resolveDevServerPortEntries(config);
  const primary = entries.find((e) => e.primary)!;
  const ports = [primary, ...entries.filter((e) => e !== primary)].map((e) => ({
    port: e.internalPort,
    label: e.label,
  }));
  if (ports.some((p) => p.port === ENVIRONMENT_GATEWAY_PORT)) {
    throw new QaEnvironmentConfigError(
      `prEnv.devServer.portMap: port ${ENVIRONMENT_GATEWAY_PORT} is used by the QA environment itself. Use another port.`,
    );
  }

  const composeProjectName = `qa-${args.headSha.slice(0, 12)}`;
  // Nothing else runs in the container, so the app gets its own port number.
  const { env, missingSecretKeys } = buildDevServerSpawnEnv({
    config,
    projectSecrets: config.secretKeys.length ? args.loadSecrets() : {},
    envPort: primary.internalPort,
    hostPort: primary.internalPort,
    composeProjectName,
  });
  const apt = aptPackagesOf(config.aptPackages);
  const notes = [
    ...apt.notes,
    ...(missingSecretKeys.length
      ? [`secretKeys not stored for this project: ${missingSecretKeys.join(', ')}`]
      : []),
  ];

  const spec: DevServerEnvironmentSpec = {
    kind: 'dev_server',
    composeProject: env.COMPOSE_PROJECT_NAME ?? composeProjectName,
    startCommand: config.startCommand,
    ports,
    health: config.healthPath ?? '/',
    ...(config.cwd ? { cwd: config.cwd } : {}),
    ...(apt.packages.length ? { aptPackages: apt.packages } : {}),
    ...(config.buildCommand ? { buildCommand: config.buildCommand } : {}),
    ...(config.seedCommand ? { seedCommand: config.seedCommand } : {}),
    ...(config.stopCommand ? { stopCommand: config.stopCommand } : {}),
    ...(config.readyTimeoutMs ? { healthTimeoutMs: config.readyTimeoutMs } : {}),
    ...(notes.length ? { notes } : {}),
    captureContainerLogs: true,
    verifyTeardown: true,
  };
  return {
    spec,
    env,
    ...(ports.length > 1
      ? { ports: ports.map((p, i) => ({ ...p, path: environmentPortPath(p.port, i === 0) })) }
      : {}),
  };
}

export const resolveDevServerQaPlan: QaEnvironmentPlanResolver = async ({ project, headSha }) =>
  devServerQaPlan({
    devServer: project.prEnv?.devServer,
    headSha,
    loadSecrets: () => loadProjectEnvForSpawn(project.id),
  });

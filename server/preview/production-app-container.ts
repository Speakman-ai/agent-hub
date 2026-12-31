/**
 * Docker arguments for production apps, which run code agents wrote and serve
 * strangers. There is no way to ask for privileged mode, a mount of the host, the
 * Docker socket or the host's network: the options do not exist here. The one port an
 * app gets is on the host's private address, where only the edge may connect.
 *
 * What a container can reach is decided on the host, by
 * `ops/terraform/modules/production-pool/firewall.nft.tftpl`.
 */
import { isAppPort, isPrivateHostAddress } from './production-app-ports.js';
import { buildRunnerResourceArgs } from '../finalize/runner-resource-profile.js';
import {
  PRODUCTION_APP_SIZES,
  assertWithinAppSize,
  type ProductionAppSize,
  type ProductionResources,
} from './production-app-size.js';

/** What ordinary server images need to start and drop root. Not NET_RAW or MKNOD. */
const CAPABILITIES = [
  'CHOWN',
  'DAC_OVERRIDE',
  'FOWNER',
  'KILL',
  'NET_BIND_SERVICE',
  'SETGID',
  'SETUID',
];

const PIDS_LIMIT = 512;

/**
 * Public resolvers, asked from inside the container's own network. The VPC's
 * resolver is a private address, and would tell an app the names in the VPC.
 */
const DNS_SERVERS = ['1.1.1.1', '8.8.8.8'];

const NAME = /^[a-z0-9][a-z0-9_.-]{0,62}$/;

function dockerName(value: string): string {
  if (!NAME.test(value)) throw new Error(`Not a usable Docker name: ${JSON.stringify(value)}`);
  return value;
}

/** Limits and restrictions every container of a production app runs under. */
export function productionAppLimitArgs(limits: ProductionResources): string[] {
  return [
    // The flags CI runners are capped with: no swap on top of the memory.
    ...buildRunnerResourceArgs({
      name: 'unconstrained',
      cpus: limits.cpus,
      memoryBytes: limits.memoryMib * 1024 * 1024,
    }),
    // Needs overlay2 on XFS with project quotas. Docker refuses to start the
    // container without them, so an app never runs with no disk limit.
    '--storage-opt',
    `size=${limits.diskGib}g`,
    '--pids-limit',
    String(PIDS_LIMIT),
    '--cap-drop',
    'ALL',
    ...CAPABILITIES.flatMap((cap) => ['--cap-add', cap]),
    '--security-opt',
    'no-new-privileges',
    ...DNS_SERVERS.flatMap((server) => ['--dns', server]),
    '--log-driver',
    'json-file',
    '--log-opt',
    'max-size=10m',
    '--log-opt',
    'max-file=3',
  ];
}

export interface AppNetworkOptions {
  name: string;
  labels?: Record<string, string>;
  /**
   * For an app of several containers that call each other. Other apps are on
   * networks of their own either way.
   */
  ownContainersTalk?: boolean;
}

/** Each app gets a network of its own. */
export function buildAppNetworkArgv(opts: AppNetworkOptions): string[] {
  return [
    'docker',
    'network',
    'create',
    '--driver',
    'bridge',
    '--opt',
    `com.docker.network.bridge.enable_icc=${opts.ownContainersTalk === true}`,
    ...labelArgs(opts.labels),
    dockerName(opts.name),
  ];
}

export interface AppContainerOptions {
  name: string;
  /** From {@link buildAppNetworkArgv}. */
  network: string;
  image: string;
  size: ProductionAppSize;
  /** This container's part of the size, for an app of several. The whole size when left out. */
  limits?: ProductionResources;
  /**
   * The `VOLUME` paths the image declares. Docker would give each an unlimited
   * directory on the host's disk, so they become memory that counts toward the
   * container's limit.
   */
  imageVolumes: readonly string[];
  /** A file on the host with the app's variables, so none show in a process list. */
  envFile?: string;
  /**
   * Variables taken from the environment of the `docker` call, for values with a
   * line break, which an env file cannot hold.
   */
  passEnv?: readonly string[];
  labels?: Record<string, string>;
  /** The name the app's other containers call this one by. */
  alias?: string;
  entrypoint?: string;
  command?: readonly string[];
  user?: string;
  workdir?: string;
  /** Left out, the image's own check runs. `none`: not even that one. */
  health?: AppHealthcheck | 'none';
  /** For the container that answers visitors: where the edge reaches it. */
  publish?: { address: string; port: number; containerPort: number };
}

/** What is left out comes from the image's own check, as in compose. */
export interface AppHealthcheck {
  /** Run by a shell inside the container. */
  command?: string;
  interval?: string;
  timeout?: string;
  startPeriod?: string;
  startInterval?: string;
  retries?: number;
}

export function buildAppContainerArgv(opts: AppContainerOptions): string[] {
  const limits = opts.limits ?? PRODUCTION_APP_SIZES[opts.size];
  assertWithinAppSize(opts.size, [limits]);
  // "host" and "container:<id>" are not names of an app's own network.
  const network = dockerName(opts.network);
  if (['host', 'bridge', 'none', 'default'].includes(network)) {
    throw new Error(`An app cannot use Docker's ${network} network.`);
  }
  if (!opts.image || opts.image.startsWith('-')) throw new Error('Not an image name.');
  return [
    'docker',
    'run',
    '-d',
    '--name',
    dockerName(opts.name),
    '--network',
    network,
    ...productionAppLimitArgs(limits),
    ...publishArgs(opts.publish),
    ...opts.imageVolumes.flatMap((path) => ['--tmpfs', tmpfsPath(path)]),
    ...(opts.envFile ? ['--env-file', opts.envFile] : []),
    ...(opts.passEnv ?? []).flatMap((name) => ['--env', envName(name)]),
    ...(opts.alias
      ? ['--network-alias', flagValue('alias', opts.alias, /^[A-Za-z0-9][\w.-]*$/)]
      : []),
    ...(opts.entrypoint ? ['--entrypoint', opts.entrypoint] : []),
    ...(opts.user ? ['--user', flagValue('user', opts.user, /^[\w][\w.-]*(:[\w][\w.-]*)?$/)] : []),
    ...(opts.workdir ? ['--workdir', flagValue('workdir', opts.workdir, /^\/[^\n]*$/)] : []),
    ...healthArgs(opts.health),
    ...labelArgs(opts.labels),
    opts.image,
    ...(opts.command ?? []),
  ];
}

function publishArgs(publish: AppContainerOptions['publish']): string[] {
  if (!publish) return [];
  const { address, port, containerPort } = publish;
  // Without an address Docker would listen on all of them.
  if (!isPrivateHostAddress(address) || !isAppPort(port)) {
    throw new Error(`Not a usable address for an app: ${address}:${port}`);
  }
  return ['--publish', `${address}:${port}:${containerPort}/tcp`];
}

function flagValue(what: string, value: string, shape: RegExp): string {
  if (!shape.test(value)) throw new Error(`Not a usable ${what}: ${JSON.stringify(value)}`);
  return value;
}

/** With `NAME=value` the value would show in a process list. */
const envName = (name: string): string => flagValue('variable name', name, /^[A-Za-z_]\w*$/);

const DURATION = /^(\d+(\.\d+)?(ns|us|ms|s|m|h))+$/;

function healthArgs(health: AppContainerOptions['health']): string[] {
  if (!health) return [];
  // Docker refuses it together with any of the others.
  if (health === 'none') return ['--no-healthcheck'];
  const { command, interval, timeout, startPeriod, startInterval, retries } = health;
  if (typeof health !== 'object' || (command !== undefined && typeof command !== 'string')) {
    throw new Error('Not a usable health check.');
  }
  const time = (flag: string, value: string | undefined): string[] =>
    value ? [flag, flagValue('duration', value, DURATION)] : [];
  return [
    ...(command ? ['--health-cmd', command] : []),
    ...time('--health-interval', interval),
    ...time('--health-timeout', timeout),
    ...time('--health-start-period', startPeriod),
    ...time('--health-start-interval', startInterval),
    ...(retries ? ['--health-retries', String(Math.floor(retries))] : []),
  ];
}

/** `path:options` is Docker's syntax, so a colon would let an image set mount options. */
function tmpfsPath(path: string): string {
  if (!/^\/[^:,\s]+$/.test(path)) throw new Error(`Not a usable volume path: ${path}`);
  return path;
}

function labelArgs(labels: Record<string, string> = {}): string[] {
  return Object.entries(labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]);
}

/**
 * What of a project's compose file runs in production, and how.
 *
 * Pull request environments run the file as it is, inside a throwaway Docker of
 * their own. A production app shares its host with other apps, so every service
 * becomes a container built by `production-app-container.ts`. What would reach
 * past that container is refused with the service and the setting named. So is
 * what has no counterpart here: dropping it silently would run something other
 * than what was written.
 *
 * An app has one size. Its services share it.
 *
 * Part of the runner-agent bundle: no Hub imports.
 */
import {
  PRODUCTION_APP_SIZES,
  assertWithinAppSize,
  isProductionAppSize,
  type ProductionAppSize,
  type ProductionResources,
} from './production-app-size.js';
import {
  buildAppContainerArgv,
  type AppContainerOptions,
  type AppHealthcheck,
} from './production-app-container.js';

export type ServiceNeed = 'started' | 'healthy' | 'completed';

export interface ProductionServicePlan {
  name: string;
  image: string;
  limits: ProductionResources;
  env: Record<string, string>;
  /** Paths kept in memory: what the image declares as volumes, and compose `tmpfs`. */
  memoryPaths: string[];
  needs: Array<{ service: string; until: ServiceNeed }>;
  /** Runs once and exits, like a migration another service waits for. */
  oneShot: boolean;
  entrypoint?: string;
  command?: string[];
  user?: string;
  workdir?: string;
  /** `none` turns the image's own check off. Left out, that one runs. */
  health?: AppHealthcheck | 'none';
}

/** Brings the app's database to the shape this version needs, before any of it starts. */
export interface ProductionMigration {
  /** The service whose image and variables the command runs with. */
  service: string;
  /** Run by a shell. */
  command: string;
  timeoutMs: number;
}

export interface ProductionAppPlan {
  size: ProductionAppSize;
  /** The service that answers visitors, its port and its health path. */
  service: string;
  port: number;
  health: string;
  healthTimeoutMs: number;
  /** In starting order. */
  services: ProductionServicePlan[];
  /** Services that keep data somewhere that does not last. */
  ephemeral: string[];
  migrate?: ProductionMigration;
}

export interface ProductionAppTarget {
  size: ProductionAppSize;
  service: string;
  port: number;
  health: string;
  healthTimeoutMs: number;
  migrate?: ProductionMigration;
}

/** The app cannot run in production as it is written. */
export class ProductionPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProductionPlanError';
  }
}

type Json = Record<string, unknown>;
const isMap = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const isEmpty = (v: unknown): boolean =>
  v === null ||
  v === undefined ||
  v === false ||
  v === '' ||
  (Array.isArray(v) && v.length === 0) ||
  (isMap(v) && Object.keys(v).length === 0);

/** Settings that open a way out of the container, and why each is refused. */
export const BREAKS_ISOLATION: Record<string, string> = {
  privileged: 'a privileged container controls its host',
  network_mode: 'every app runs on a network of its own',
  pid: "it opens the host's processes",
  ipc: "it opens another container's memory",
  uts: "it uses the host's name",
  userns_mode: "it uses the host's users",
  cgroup: "it uses the host's control groups",
  cgroup_parent: "it leaves the app's limits",
  cap_add: 'extra capabilities are not given',
  devices: "it opens the host's devices",
  device_cgroup_rules: "it opens the host's devices",
  gpus: "it opens the host's devices",
  security_opt: 'the security options are fixed',
  volumes_from: 'containers do not share folders',
  runtime: 'the container runtime is fixed',
  sysctls: 'kernel settings are fixed',
};

/** Settings the plan uses, below. */
const USED = new Set([
  'image',
  'environment',
  'entrypoint',
  'command',
  'user',
  'working_dir',
  'healthcheck',
  'depends_on',
  'volumes',
  'tmpfs',
  'ports',
  'networks',
  'cpus',
  'mem_limit',
  'deploy',
  'scale',
]);

/** Settings that change nothing a visitor or the app could notice here. */
const NO_EFFECT = new Set([
  'build', // done by then
  'env_file', // already part of `environment`
  'restart', // the Hub restarts every service
  'container_name',
  'hostname',
  'expose',
  'labels',
  'annotations',
  'logging', // logs are capped by the Hub
  'profiles',
  'platform',
  'pull_policy',
  'develop',
  'attach',
  'stdin_open',
  'tty',
  'init',
  'stop_grace_period',
  'stop_signal',
  'cap_drop', // all but a few are dropped anyway
  'mem_reservation',
  'memswap_limit', // always none
  'pids_limit', // always set
]);

/** What a compose file has to look like to run in production, for whoever plans or writes one. */
export function productionComposeRules(): string[] {
  const reasons = Object.entries(BREAKS_ISOLATION).map(
    ([setting, why]) => `\`${setting}\` (${why})`,
  );
  return [
    `These settings are refused: ${reasons.join('; ')}.`,
    `Only these settings are used: ${[...USED].map((s) => `\`${s}\``).join(', ')}. These are accepted and change nothing: ${[...NO_EFFECT].map((s) => `\`${s}\``).join(', ')}. Any other setting is refused.`,
    'No published host port: name only the container port in `ports`, or use `expose`.',
    'No folder of the host and no Docker socket as a volume: copy files into the image. Named volumes and `tmpfs` are allowed, are not shared between services, and lose their data at every start.',
    'One copy of each service. Services call each other by service name on the default network.',
    'Every service another one waits for with `service_healthy` needs a healthcheck.',
  ];
}

const refuse = (service: string, setting: string, why: string): never => {
  throw new ProductionPlanError(
    `Service "${service}" cannot run in production: ${setting} is not allowed, because ${why}.`,
  );
};

const unsupported = (service: string, setting: string, hint: string): never => {
  throw new ProductionPlanError(
    `Service "${service}" cannot run in production: ${setting} is not supported. ${hint}`,
  );
};

const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
/** Variables the `docker` command itself reads, which cannot be passed through its environment. */
const DOCKER_CLIENT_ENV = /^(PATH|HOME|DOCKER_.*|LD_.*|NODE_.*|BUILDKIT_.*|.*_PROXY|.*_proxy)$/;

/** Parts of a core. A power of two, so that sums of them stay exact. */
const CPU_STEPS = 64;

/** Memory below which few images start at all. */
const MIN_MEMORY_MIB = 32;

function environmentOf(service: string, raw: unknown): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(isMap(raw) ? raw : {})) {
    // Compose's form of "take it from the shell, where it is not set".
    if (value === null || value === undefined) continue;
    if (!ENV_NAME.test(name)) {
      return unsupported(service, `the variable name ${JSON.stringify(name)}`, 'Rename it.');
    }
    const text = String(value);
    if (text.includes('\0')) {
      return unsupported(service, `a zero byte in ${name}`, 'Remove it.');
    }
    if (/[\r\n]/.test(text) && !canPassThrough(name)) {
      return unsupported(service, `a line break in ${name}`, 'Rename the variable.');
    }
    env[name] = text;
  }
  return env;
}

const canPassThrough = (name: string): boolean =>
  /^[A-Za-z_]\w*$/.test(name) && !DOCKER_CLIENT_ENV.test(name);

/** Which variables an env file can hold, and which go through the `docker` call. */
export function splitEnvironment(env: Record<string, string>): {
  file: string;
  passed: Record<string, string>;
} {
  const lines: string[] = [];
  const passed: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (/[\r\n]/.test(value)) passed[name] = value;
    else lines.push(`${name}=${value}\n`);
  }
  return { file: lines.join(''), passed };
}

const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** What a compose healthcheck says about its test. Tagged, because any text can be a real command. */
type HealthTest =
  | { kind: 'inherit' }
  | { kind: 'disabled' }
  | { kind: 'exec'; argv: string[] }
  | { kind: 'shell'; command: string };

/** A string is always a command for the shell. Only the first item of a list is a keyword, in capitals. */
function healthTestOf(service: string, test: unknown): HealthTest {
  if (test === null || test === undefined) return { kind: 'inherit' };
  const [keyword, ...rest] = Array.isArray(test) ? test.map(String) : ['CMD-SHELL', String(test)];
  const empty = () => unsupported(service, 'an empty healthcheck', 'Give it a command.');
  switch (keyword) {
    case undefined:
      return { kind: 'inherit' };
    case 'NONE':
      return { kind: 'disabled' };
    case 'CMD':
      return rest.length ? { kind: 'exec', argv: rest } : empty();
    case 'CMD-SHELL': {
      const [command = '', ...args] = rest;
      // Docker hands these to the shell as $0, $1 and so on, which `--health-cmd` cannot.
      if (args.length) {
        return unsupported(
          service,
          'a healthcheck with more than one item after "CMD-SHELL"',
          'Write the whole command as one item, or begin the list with "CMD".',
        );
      }
      return command.trim() ? { kind: 'shell', command } : empty();
    }
    default:
      return unsupported(
        service,
        `a healthcheck test that begins with ${JSON.stringify(keyword)}`,
        'Begin the list with "CMD", "CMD-SHELL" or "NONE".',
      );
  }
}

/** Undefined where compose changes nothing about the image's own check. */
function healthcheckOf(service: string, raw: unknown): ProductionServicePlan['health'] {
  if (!isMap(raw)) return undefined;
  if (raw.disable === true) return 'none';
  const test = healthTestOf(service, raw.test);
  const health: AppHealthcheck = {
    ...(raw.interval ? { interval: String(raw.interval) } : {}),
    ...(raw.timeout ? { timeout: String(raw.timeout) } : {}),
    ...(raw.start_period ? { startPeriod: String(raw.start_period) } : {}),
    ...(raw.start_interval ? { startInterval: String(raw.start_interval) } : {}),
    ...(Number(raw.retries) > 0 ? { retries: Number(raw.retries) } : {}),
  };
  switch (test.kind) {
    case 'disabled':
      return 'none';
    case 'inherit':
      return Object.keys(health).length ? health : undefined;
    case 'exec':
      // `--health-cmd` is always run by a shell.
      return { command: test.argv.map(shellQuote).join(' '), ...health };
    case 'shell':
      return { command: test.command, ...health };
  }
}

/** Whether Docker ever calls the container healthy. */
const isHealthChecked = (service: ProductionServicePlan, image: BuiltImage): boolean =>
  service.health !== 'none' && (!!service.health?.command || image.hasHealthcheck);

/**
 * What a service runs. In compose null keeps the image's own setting and an empty
 * list clears it. `docker run` cannot clear just one of the two, so a list that
 * leaves nothing to run in its place is refused: the image's default would run.
 */
function processOf(service: string, s: Json): { entrypoint?: string; command: string[] } {
  const list = (v: unknown): string[] | null => (Array.isArray(v) ? v.map(String) : null);
  const entrypoint = list(s.entrypoint);
  const command = list(s.command);
  if (entrypoint) {
    // With an entrypoint of its own a container ignores the image's command too.
    const [program, ...args] = [...entrypoint, ...(command ?? [])];
    if (program) return { entrypoint: program, command: args };
    return unsupported(
      service,
      'an empty entrypoint',
      'Name the program to run in "entrypoint" or "command".',
    );
  }
  if (command && !command.length) {
    return unsupported(
      service,
      "an empty command, which clears the image's own,",
      'Set "entrypoint" to the program to run without arguments.',
    );
  }
  return { command: command ?? [] };
}

const NEEDS: Record<string, ServiceNeed> = {
  service_started: 'started',
  service_healthy: 'healthy',
  service_completed_successfully: 'completed',
};

function needsOf(service: string, raw: unknown): ProductionServicePlan['needs'] {
  if (Array.isArray(raw)) return raw.map((s) => ({ service: String(s), until: 'started' }));
  return Object.entries(isMap(raw) ? raw : {}).map(([other, how]) => {
    const condition = String((isMap(how) && how.condition) || 'service_started');
    const until = NEEDS[condition];
    return until
      ? { service: other, until }
      : unsupported(service, `depends_on condition ${condition}`, 'Use one compose defines.');
  });
}

const targetOf = (volume: unknown): string =>
  String(isMap(volume) ? (volume.target ?? '') : (String(volume).split(':')[1] ?? volume));

/** Named volumes, by their name (null for an unnamed one). Anything from the host is refused. */
function volumesOf(service: string, raw: unknown): Array<{ name: string | null; path: string }> {
  return (Array.isArray(raw) ? raw : []).flatMap((volume) => {
    if (!isMap(volume)) {
      return unsupported(service, `the volume ${JSON.stringify(volume)}`, 'Use a named volume.');
    }
    const source = String(volume.source ?? '');
    const path = targetOf(volume);
    if (/docker\.sock/.test(source) || /docker\.sock/.test(path)) {
      return refuse(service, 'the Docker socket', 'it controls the host and every app on it');
    }
    if (volume.type === 'tmpfs') return [];
    if (volume.type !== 'volume') {
      return refuse(
        service,
        `the ${String(volume.type)} mount ${source || path}`,
        'an app cannot open folders of its host. Copy the files into the image',
      );
    }
    return [{ name: source || null, path }];
  });
}

function tmpfsOf(raw: unknown, volumes: unknown): string[] {
  const listed = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const mounted = (Array.isArray(volumes) ? volumes : [])
    .filter((v) => isMap(v) && v.type === 'tmpfs')
    .map(targetOf);
  return [...listed.map((t) => String(t).split(':')[0]!), ...mounted];
}

/** Bytes, or compose's `512m`. */
function memoryMib(raw: unknown): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*([bkmg]?)b?$/i.exec(String(raw ?? '').trim());
  if (!m) return null;
  const unit = { '': 1, b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[2]!.toLowerCase()]!;
  return Math.floor((Number(m[1]) * unit) / 1024 ** 2);
}

function askedLimits(s: Json): { cpus: number | null; memoryMib: number | null } {
  const deploy = isMap(s.deploy) ? s.deploy : {};
  const resources = isMap(deploy.resources) ? deploy.resources : {};
  const limits = isMap(resources.limits) ? resources.limits : {};
  const cpus = Number(limits.cpus ?? s.cpus);
  return {
    cpus: cpus > 0 ? cpus : null,
    memoryMib: memoryMib(limits.memory ?? s.mem_limit) || null,
  };
}

/**
 * `total` in whole steps over the services: what one asked for, and an equal part
 * of the rest for the others.
 */
function divide(total: number, asked: Array<number | null>): number[] | null {
  const fixed = asked.reduce<number>((sum, a) => sum + (a ?? 0), 0);
  const open = asked.filter((a) => a === null).length;
  const part = open ? Math.floor((total - fixed) / open) : 0;
  if (fixed > total || (open && part < 1)) return null;
  return asked.map((a) => a ?? part);
}

export function shareAppSize(
  size: ProductionAppSize,
  asked: ReadonlyArray<{ cpus: number | null; memoryMib: number | null }>,
): ProductionResources[] {
  const total = PRODUCTION_APP_SIZES[size];
  const tooBig = (what: string) =>
    new ProductionPlanError(
      `The services of this app ask for more ${what} than its size (${size}) has. Lower their limits or choose a larger size.`,
    );
  const cpus = divide(
    total.cpus * CPU_STEPS,
    asked.map((a) => (a.cpus === null ? null : Math.max(1, Math.floor(a.cpus * CPU_STEPS)))),
  );
  const memory = divide(
    total.memoryMib,
    asked.map((a) => a.memoryMib),
  );
  const disk = divide(
    total.diskGib,
    asked.map(() => null),
  );
  if (!cpus) throw tooBig('CPU');
  if (!memory || memory.some((m) => m < MIN_MEMORY_MIB)) throw tooBig('memory');
  if (!disk) throw tooBig('disk');
  return asked.map((_, i) => ({
    cpus: cpus[i]! / CPU_STEPS,
    memoryMib: memory[i]!,
    diskGib: disk[i]!,
  }));
}

function inStartingOrder(services: ProductionServicePlan[]): ProductionServicePlan[] {
  const byName = new Map(services.map((s) => [s.name, s]));
  const done: ProductionServicePlan[] = [];
  const visiting = new Set<string>();
  const visit = (s: ProductionServicePlan): void => {
    if (done.includes(s)) return;
    if (visiting.has(s.name)) {
      throw new ProductionPlanError(`Service "${s.name}" depends on itself through depends_on.`);
    }
    visiting.add(s.name);
    for (const need of s.needs) {
      const other = byName.get(need.service);
      if (!other) {
        throw new ProductionPlanError(
          `Service "${s.name}" depends on "${need.service}", which is not in the compose file.`,
        );
      }
      visit(other);
    }
    done.push(s);
  };
  services.forEach(visit);
  return done;
}

export interface BuiltImage {
  /** The name it is stored under. */
  image: string;
  /** The `VOLUME` paths it declares. */
  volumes: string[];
  /** It declares a health check of its own. */
  hasHealthcheck: boolean;
}

/**
 * The output of `docker compose config --format json`, which doubles every dollar
 * sign so that compose can read it again.
 */
export function parseComposeConfig(output: string): unknown {
  const doubled = !/(^|[^$])(\$\$)*\$([^$]|$)/.test(output);
  try {
    return JSON.parse(doubled ? output.replaceAll('$$', () => '$') : output);
  } catch {
    throw new ProductionPlanError('The compose file could not be read.');
  }
}

/** Refuse a compose file before anything is built from it. `config` is `docker compose config --format json`. */
export function checkProductionCompose(config: unknown, target: ProductionAppTarget): string[] {
  const services = isMap(config) && isMap(config.services) ? config.services : {};
  const names = Object.keys(services);
  if (!names.includes(target.service)) {
    throw new ProductionPlanError(
      `The compose file has no service "${target.service}", which "preview" in deploy.yaml names.`,
    );
  }
  const volumeUsers = new Map<string, string>();
  for (const [name, s] of Object.entries(services)) {
    if (!isMap(s) || !NAME.test(name)) {
      throw new ProductionPlanError(`Not a usable service: ${JSON.stringify(name)}.`);
    }
    for (const [setting, value] of Object.entries(s)) {
      if (USED.has(setting) || NO_EFFECT.has(setting) || isEmpty(value)) continue;
      const why = BREAKS_ISOLATION[setting];
      if (why) return refuse(name, setting, why);
      return unsupported(name, `"${setting}"`, 'Remove it from the compose file.');
    }
    for (const port of Array.isArray(s.ports) ? s.ports : []) {
      if (isMap(port) && isEmpty(port.published)) continue;
      const published = isMap(port) ? `${String(port.published)}:${String(port.target)}` : port;
      return refuse(
        name,
        `the published host port ${String(published)}`,
        'the Hub routes visitors to the app itself. Name only the container port, or use "expose"',
      );
    }
    for (const { name: volume } of volumesOf(name, s.volumes)) {
      if (!volume) continue;
      const other = volumeUsers.get(volume);
      if (other && other !== name) {
        return unsupported(
          name,
          `the volume "${volume}", shared with "${other}",`,
          'Containers do not share folders in production.',
        );
      }
      volumeUsers.set(volume, name);
    }
    for (const [network, how] of Object.entries(isMap(s.networks) ? s.networks : {})) {
      for (const setting of ['aliases', 'ipv4_address', 'ipv6_address', 'link_local_ips']) {
        if (isMap(how) && !isEmpty(how[setting])) {
          return unsupported(
            name,
            `"${setting}" on the network "${network}"`,
            'Services call each other by their service name.',
          );
        }
      }
    }
    const deploy = isMap(s.deploy) ? s.deploy : {};
    if (Number(s.scale ?? deploy.replicas ?? 1) !== 1) {
      return unsupported(name, 'more than one copy of a service', 'Set the count to 1.');
    }
    environmentOf(name, s.environment);
    processOf(name, s);
    healthcheckOf(name, s.healthcheck);
    needsOf(name, s.depends_on);
  }
  for (const [name, network] of Object.entries(
    isMap(config) && isMap(config.networks) ? config.networks : {},
  )) {
    if (!isMap(network)) continue;
    const driver = network.driver ?? 'bridge';
    if (!isEmpty(network.external) || driver !== 'bridge' || !isEmpty(network.driver_opts)) {
      throw new ProductionPlanError(
        `The network "${name}" cannot be used in production, because every app runs on a network of its own. Remove its driver and external settings.`,
      );
    }
  }
  return names;
}

export function planProductionApp(
  config: unknown,
  target: ProductionAppTarget,
  images: Readonly<Record<string, BuiltImage>>,
): ProductionAppPlan {
  const names = checkProductionCompose(config, target);
  const services = (config as { services: Record<string, Json> }).services;
  const limits = shareAppSize(
    target.size,
    names.map((name) => askedLimits(services[name]!)),
  );
  const ephemeral: string[] = [];
  const plans = names.map((name, i): ProductionServicePlan => {
    const s = services[name]!;
    const built = images[name];
    if (!built) throw new ProductionPlanError(`Service "${name}" has no image.`);
    if (volumesOf(name, s.volumes).length || built.volumes.length) ephemeral.push(name);
    const { entrypoint, command } = processOf(name, s);
    const health = healthcheckOf(name, s.healthcheck);
    return {
      name,
      image: built.image,
      limits: limits[i]!,
      env: environmentOf(name, s.environment),
      memoryPaths: [...new Set([...built.volumes, ...tmpfsOf(s.tmpfs, s.volumes)])],
      needs: needsOf(name, s.depends_on),
      oneShot: false,
      ...(entrypoint ? { entrypoint } : {}),
      ...(command.length ? { command } : {}),
      ...(s.user ? { user: String(s.user) } : {}),
      ...(s.working_dir ? { workdir: String(s.working_dir) } : {}),
      ...(health ? { health } : {}),
    };
  });
  for (const plan of plans) {
    for (const need of plan.needs) {
      if (need.until === 'completed') {
        for (const other of plans) if (other.name === need.service) other.oneShot = true;
      }
      if (need.until === 'healthy') {
        const other = plans.find((p) => p.name === need.service);
        if (other && !isHealthChecked(other, images[other.name]!)) {
          return unsupported(
            plan.name,
            `waiting for "${other.name}" to be healthy`,
            `Give "${other.name}" a healthcheck.`,
          );
        }
      }
    }
  }
  if (plans.find((p) => p.name === target.service)?.oneShot) {
    throw new ProductionPlanError(
      `Service "${target.service}" answers visitors, so no other service can wait for it to finish.`,
    );
  }
  return assertProductionPlan({ ...target, services: inStartingOrder(plans), ephemeral });
}

/** What the container of a service is started with. The host adds names and labels. */
export function serviceContainerOptions(
  plan: ProductionAppPlan,
  service: ProductionServicePlan,
): Pick<
  AppContainerOptions,
  | 'image'
  | 'size'
  | 'limits'
  | 'imageVolumes'
  | 'alias'
  | 'entrypoint'
  | 'command'
  | 'user'
  | 'workdir'
  | 'health'
> {
  return {
    image: service.image,
    size: plan.size,
    limits: service.limits,
    imageVolumes: service.memoryPaths,
    alias: service.name,
    ...(service.entrypoint ? { entrypoint: service.entrypoint } : {}),
    ...(service.command ? { command: service.command } : {}),
    ...(service.user ? { user: service.user } : {}),
    ...(service.workdir ? { workdir: service.workdir } : {}),
    ...(service.health ? { health: service.health } : {}),
  };
}

const strings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === 'string');

/**
 * Whoever receives a plan checks it again: it was made on a machine that runs
 * code agents wrote. Returns the plan, or throws {@link ProductionPlanError}.
 */
export function assertProductionPlan(raw: unknown): ProductionAppPlan {
  const plan = raw as ProductionAppPlan;
  const bad = (what: string) => new ProductionPlanError(`Not a usable production plan: ${what}.`);
  if (!isMap(raw) || !isProductionAppSize(raw.size)) throw bad('size');
  if (!Array.isArray(plan.services) || !plan.services.length) throw bad('services');
  if (!Number.isInteger(plan.port) || plan.port < 1 || plan.port > 65535) throw bad('port');
  if (typeof plan.health !== 'string' || !/^\/[^\s]*$/.test(plan.health)) throw bad('health');
  if (!(plan.healthTimeoutMs > 0) || !strings(plan.ephemeral)) throw bad('health timeout');
  const names = new Set<string>();
  for (const s of plan.services) {
    if (!isMap(s) || typeof s.name !== 'string' || !NAME.test(s.name) || names.has(s.name)) {
      throw bad('service name');
    }
    if (typeof s.image !== 'string' || !strings(s.memoryPaths)) throw bad(`service ${s.name}`);
    if (s.command !== undefined && !strings(s.command)) throw bad(`command of ${s.name}`);
    if (!isMap(s.env) || typeof s.oneShot !== 'boolean') throw bad(`service ${s.name}`);
    environmentOf(s.name, s.env);
    if (
      !Array.isArray(s.needs) ||
      !s.needs.every((n) => names.has(n.service) && Object.values(NEEDS).includes(n.until))
    ) {
      throw bad(`depends_on of ${s.name}`);
    }
    names.add(s.name);
    try {
      buildAppContainerArgv({
        name: 'check',
        network: 'check',
        ...serviceContainerOptions(plan, s),
      });
    } catch (err) {
      throw new ProductionPlanError(
        `Service "${s.name}" cannot run in production: ${(err as Error).message}`,
      );
    }
  }
  if (!names.has(plan.service)) throw bad('service');
  if (plan.migrate !== undefined) {
    const { service, command, timeoutMs } = plan.migrate;
    if (!names.has(service)) {
      throw new ProductionPlanError(
        `The migration names the service "${String(service)}", which is not in the compose file.`,
      );
    }
    if (typeof command !== 'string' || !command.trim() || !(timeoutMs > 0)) throw bad('migration');
  }
  try {
    assertWithinAppSize(
      plan.size,
      plan.services.map((s) => s.limits),
    );
  } catch (err) {
    throw new ProductionPlanError((err as Error).message);
  }
  return plan;
}

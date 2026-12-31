/**
 * `.agent-hub/deploy.yaml` parser for the Deployment Module.
 *
 * A project declares one or more deploy ENVIRONMENTS (dev / staging /
 * production / …); each environment is an ordered list of shell `steps:` that
 * the Phase 3 orchestrator runs inside a RunnerBackend lease (one
 * `bash -euo pipefail -c <run>` per step, fail-fast on the first non-zero exit).
 *
 * Wire format (v1):
 *
 *   version: 1
 *   environments:
 *     dev:
 *       steps:
 *         - name: build
 *           run: ./scripts/build.sh
 *         - run: ./scripts/deploy-dev.sh        # name defaults to "step 2"
 *     production:
 *       approval: true                           # gated (Admin/Owner must approve)
 *       runs-on: ubuntu-24.04                     # optional; default ubuntu-24.04
 *       timeout_minutes: 60                       # optional per-env step budget
 *       steps:
 *         - run: ./scripts/deploy-prod.sh
 *
 * Hard constraints (mirroring the `ci-config.ts` v1 contract so the two
 * pipelines stay legible to the same authors):
 *
 *   - `version` must be `1`. Any other value is `invalid_version`.
 *   - `environments` is a required, non-empty map. Each key is an environment
 *     name; the value is the environment block.
 *   - `steps[].run` is required and executed verbatim under
 *     {@link DEPLOY_STEP_SHELL}. There is no `shell:` override at v1.
 *   - `steps[].name` is optional and defaults to `step <index>` (1-indexed).
 *   - `approval` is an optional boolean (default false). When true the
 *     environment is GATED — an Admin/Owner approval is required before the
 *     orchestrator runs the steps (epic decision `approval-auth`; the gate
 *     itself is wired in a later phase, the parser only surfaces the flag).
 *   - `runs-on` is an optional runner label (default `ubuntu-24.04`). Use
 *     `host` to run steps directly on the Hub host with no container (no runner
 *     acquire) — for deploys that must reach the host Docker daemon or files
 *     without an SSH loopback.
 *   - `timeout_minutes` is optional (floor 1, ceiling 4h). The config may LOWER
 *     the runtime cap but never raise it.
 *   - `origin` is an optional http(s) origin (scheme://host[:port], no path)
 *     naming where this environment actually deploys. `readiness` is an optional
 *     same-origin probe URL, or a path resolved against `origin`. Both are
 *     recorded on each deployment; omitting them is valid.
 *   - `health` is an optional block naming what the Hub asks after a deploy, and
 *     goes back to the last verified release when it fails (`deploy-health.ts`).
 *     Only projects created with the self-running option may have one: every
 *     loader passes the config through {@link requireHealthAllowed}.
 *   - `hosting: hub` says that the environment is the app Agent Hub itself runs on
 *     its production hosts (`preview/production-environment.ts`). It has no steps,
 *     runner or timeout, and is not deployed through the orchestrator. Allowed in
 *     the same projects as `health`.
 *   - `migrate` is an optional block with the command that migrates the production
 *     database before a commit goes live (`deploy-migrate.ts`). Only with
 *     `hosting: hub`: no deploy step or runner reaches that database.
 *   - `preview` is an optional block declaring what a PR environment boots
 *     (compose file, exposed service + port, post-up steps, health path,
 *     preview-secret names). See `deploy-preview-config.ts`. When present,
 *     `environments` may be omitted.
 *   - Unknown top-level / environment / step keys are HARD ERRORS — we never
 *     silently drop a directive an author believed they enabled.
 *
 * Everything here is string in → validated object out; IO (reading the
 * file off disk) is the thin {@link loadDeployConfig} wrapper.
 */
import { promises as fs } from 'fs';
import { parse as parseYaml, YAMLParseError } from 'yaml';
import type { Project } from '../types.js';
import { DeployConfigError } from './deploy-config-error.js';
import { parseHealthConfig, type DeployHealthConfig } from './deploy-health.js';
import { parseMigrateConfig, type DeployMigrateConfig } from './deploy-migrate.js';
import {
  compileGithubWorkflowRun,
  parseGithubWorkflowStepConfig,
  type GithubWorkflowStepSpec,
} from './github-workflow-step.js';
import { parsePreviewConfig, type PreviewConfig } from './deploy-preview-config.js';

export { DeployConfigError } from './deploy-config-error.js';
export type { PreviewConfig, PreviewStep } from './deploy-preview-config.js';

/** Shell prefix the orchestrator uses to execute every `run` step. Matches Finalize. */
export const DEPLOY_STEP_SHELL = 'bash -euo pipefail -c';

/** Default runner label when an environment omits `runs-on`. */
export const DEPLOY_DEFAULT_RUNS_ON = 'ubuntu-24.04';

/** Hard ceiling on `timeout_minutes` (4 hours), matching the Finalize budget ceiling. */
export const DEPLOY_TIMEOUT_MAX_MINUTES = 4 * 60;

/** Floor on `timeout_minutes`. A zero/negative budget is meaningless. */
export const DEPLOY_TIMEOUT_MIN_MINUTES = 1;

/** Default per-environment step budget when `timeout_minutes` is omitted. */
export const DEPLOY_TIMEOUT_DEFAULT_MINUTES = 60;

const SUPPORTED_TOP_LEVEL_KEYS = new Set(['version', 'environments', 'preview']);
const SUPPORTED_ENV_KEYS = new Set([
  'approval',
  'runs-on',
  'timeout_minutes',
  'origin',
  'readiness',
  'health',
  'hosting',
  'migrate',
  'steps',
]);
const SUPPORTED_STEP_KEYS = new Set(['name', 'run', 'github_workflow']);

export interface DeployStep {
  /** Step display name; defaults to `step <index>` (1-indexed) when omitted. */
  name: string;
  /**
   * Shell command, executed verbatim under `bash -euo pipefail -c <run>`. For a
   * `github_workflow:` step this is the COMPILED dispatch-and-poll bash script
   * (see {@link compileGithubWorkflowRun}); {@link DeployStep.githubWorkflow}
   * carries the original spec for display.
   */
  run: string;
  /**
   * Set when this step was declared as a `github_workflow:` step. The runtime
   * `run` is compiled from this spec; the orchestrator executes `run`.
   */
  githubWorkflow?: GithubWorkflowStepSpec;
}

export interface DeployEnvironmentConfig {
  /** Environment name (the map key). */
  name: string;
  /** Gated environment — requires Admin/Owner approval before steps run. */
  approval: boolean;
  /** Runner label for the RunnerBackend lease (default `ubuntu-24.04`). */
  runsOn: string;
  /** Resolved per-environment step budget in minutes (default 60). */
  timeoutMinutes: number;
  /**
   * Where this environment deploys (scheme://host[:port]). Null when the YAML
   * omits `origin`.
   */
  origin: string | null;
  /**
   * Readiness probe URL on `origin`. A YAML path is resolved against `origin`.
   * Null when omitted.
   */
  readiness: string | null;
  /** What the Hub asks after a deploy. Absent or null: nothing. */
  health?: DeployHealthConfig | null;
  /** Agent Hub runs this environment on its own hosts. Absent: the steps deploy it. */
  hosting?: 'hub';
  /** What migrates the production database before a commit goes live. */
  migrate?: DeployMigrateConfig;
  /** Ordered steps: at least one, or none with `hosting`. */
  steps: DeployStep[];
}

export interface DeployConfig {
  version: 1;
  /** Environment name → config. Insertion order preserved from the YAML map. */
  environments: Map<string, DeployEnvironmentConfig>;
  /** PR environment contract from the `preview:` block; null when omitted. */
  preview: PreviewConfig | null;
}

/**
 * The deploy.yaml of an app that Agent Hub hosts, as an example for whoever writes one.
 * `origin` is the app's public address. Without one the `health` block is left out, and
 * the host's own check of the preview's health path decides.
 */
export const hostedDeployYamlExample = (origin: string | null): string =>
  [
    'version: 1',
    'preview:',
    '  compose: docker-compose.yml  # the file production runs too',
    '  service: web                 # the service visitors reach',
    '  port: 3000                   # its container port',
    '  health: /healthz             # answers 200 once the app can serve visitors',
    'environments:',
    '  production:',
    '    hosting: hub',
    ...(origin
      ? [`    origin: ${origin}`, '    health:', '      url: /healthz', '      status: 200']
      : []),
    '    migrate:                   # only when the app has a database',
    '      run: npm run db:migrate',
    '      service: web',
  ].join('\n');

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(
  obj: Record<string, unknown>,
  allowed: Set<string>,
  where: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new DeployConfigError(
        'unknown_key',
        `${where}: unknown key "${key}". Allowed: ${[...allowed].join(', ')}.`,
      );
    }
  }
}

function parseStep(raw: unknown, index: number, envName: string): DeployStep {
  const where = `environment "${envName}" step ${index}`;
  if (!isPlainObject(raw)) {
    throw new DeployConfigError('invalid_step', `${where}: each step must be a mapping.`);
  }
  rejectUnknownKeys(raw, SUPPORTED_STEP_KEYS, where);

  const { run, name } = raw;
  const githubWorkflowRaw = raw['github_workflow'];

  if (name !== undefined && (typeof name !== 'string' || name.trim() === '')) {
    throw new DeployConfigError(
      'invalid_name',
      `${where}: "name", when present, must be a non-empty string.`,
    );
  }
  const stepName = typeof name === 'string' ? name : `step ${index}`;

  const hasRun = run !== undefined;
  const hasGithubWorkflow = githubWorkflowRaw !== undefined;
  if (hasRun && hasGithubWorkflow) {
    throw new DeployConfigError(
      'conflicting_step',
      `${where}: a step must use either "run" or "github_workflow", not both.`,
    );
  }

  if (hasGithubWorkflow) {
    const spec = parseGithubWorkflowStepConfig(githubWorkflowRaw, where);
    return { name: stepName, run: compileGithubWorkflowRun(spec), githubWorkflow: spec };
  }

  if (typeof run !== 'string' || run.trim() === '') {
    throw new DeployConfigError(
      'missing_run',
      `${where}: "run" is required (or use "github_workflow") and must be a non-empty string.`,
    );
  }
  return { name: stepName, run };
}

function parseTimeoutMinutes(raw: unknown, envName: string): number {
  if (raw === undefined) return DEPLOY_TIMEOUT_DEFAULT_MINUTES;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw)) {
    throw new DeployConfigError(
      'invalid_timeout',
      `environment "${envName}": "timeout_minutes" must be an integer.`,
    );
  }
  if (raw < DEPLOY_TIMEOUT_MIN_MINUTES || raw > DEPLOY_TIMEOUT_MAX_MINUTES) {
    throw new DeployConfigError(
      'invalid_timeout',
      `environment "${envName}": "timeout_minutes" must be between ${DEPLOY_TIMEOUT_MIN_MINUTES} and ${DEPLOY_TIMEOUT_MAX_MINUTES}.`,
    );
  }
  return raw;
}

function parseOptionalOrigin(raw: unknown, envName: string): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new DeployConfigError(
      'invalid_origin',
      `environment "${envName}": "origin", when present, must be a non-empty http(s) origin.`,
    );
  }
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new DeployConfigError(
      'invalid_origin',
      `environment "${envName}": "origin" must be a valid http(s) URL.`,
    );
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new DeployConfigError(
      'invalid_origin',
      `environment "${envName}": "origin" must be an http(s) origin.`,
    );
  }
  if (u.username || u.password) {
    throw new DeployConfigError(
      'invalid_origin',
      `environment "${envName}": "origin" must not include credentials.`,
    );
  }
  if (u.pathname !== '/' || u.search || u.hash) {
    throw new DeployConfigError(
      'invalid_origin',
      `environment "${envName}": "origin" must be scheme://host[:port] with no path.`,
    );
  }
  return u.origin;
}

function parseOptionalReadiness(
  raw: unknown,
  origin: string | null,
  envName: string,
): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new DeployConfigError(
      'invalid_readiness',
      `environment "${envName}": "readiness", when present, must be a non-empty URL or path.`,
    );
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith('/')) {
    if (!origin) {
      throw new DeployConfigError(
        'invalid_readiness',
        `environment "${envName}": "readiness" path requires "origin".`,
      );
    }
    return new URL(trimmed, `${origin}/`).href;
  }
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    throw new DeployConfigError(
      'invalid_readiness',
      `environment "${envName}": "readiness" must be a valid http(s) URL or a path.`,
    );
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new DeployConfigError(
      'invalid_readiness',
      `environment "${envName}": "readiness" must be an http(s) URL.`,
    );
  }
  if (u.username || u.password) {
    throw new DeployConfigError(
      'invalid_readiness',
      `environment "${envName}": "readiness" must not include credentials.`,
    );
  }
  if (origin && u.origin !== origin) {
    throw new DeployConfigError(
      'invalid_readiness',
      `environment "${envName}": "readiness" must be on the same origin as "origin".`,
    );
  }
  return u.href;
}

function parseHosting(raw: Record<string, unknown>, envName: string): 'hub' | null {
  if (raw.hosting === undefined || raw.hosting === null) return null;
  if (raw.hosting !== 'hub') {
    throw new DeployConfigError(
      'invalid_hosting',
      `environment "${envName}": "hosting", when present, must be "hub".`,
    );
  }
  for (const key of ['steps', 'runs-on', 'timeout_minutes']) {
    if (raw[key] === undefined) continue;
    throw new DeployConfigError(
      'invalid_hosting',
      `environment "${envName}": "${key}" cannot be used with "hosting: hub", because Agent Hub builds and runs the app itself.`,
    );
  }
  return 'hub';
}

function parseEnvironment(name: string, raw: unknown): DeployEnvironmentConfig {
  if (!isPlainObject(raw)) {
    throw new DeployConfigError('invalid_environment', `environment "${name}": must be a mapping.`);
  }
  rejectUnknownKeys(raw, SUPPORTED_ENV_KEYS, `environment "${name}"`);

  const { approval, steps } = raw;
  const runsOnRaw = raw['runs-on'];

  if (approval !== undefined && typeof approval !== 'boolean') {
    throw new DeployConfigError(
      'invalid_approval',
      `environment "${name}": "approval" must be a boolean.`,
    );
  }
  if (runsOnRaw !== undefined && (typeof runsOnRaw !== 'string' || runsOnRaw.trim() === '')) {
    throw new DeployConfigError(
      'invalid_runs_on',
      `environment "${name}": "runs-on" must be a non-empty string.`,
    );
  }
  const hosting = parseHosting(raw, name);
  if (!hosting && (!Array.isArray(steps) || steps.length === 0)) {
    throw new DeployConfigError(
      'missing_steps',
      `environment "${name}": "steps" is required and must be a non-empty list.`,
    );
  }

  const origin = parseOptionalOrigin(raw.origin, name);
  const readiness = parseOptionalReadiness(raw.readiness, origin, name);
  const health = parseHealthConfig(raw.health, origin, name);
  const migrate = parseMigrateConfig(raw.migrate, raw.hosting, name);

  return {
    name,
    approval: approval === true,
    runsOn: typeof runsOnRaw === 'string' ? runsOnRaw.trim() : DEPLOY_DEFAULT_RUNS_ON,
    timeoutMinutes: parseTimeoutMinutes(raw['timeout_minutes'], name),
    origin,
    readiness,
    ...(health && { health }),
    ...(hosting && { hosting }),
    ...(migrate && { migrate }),
    steps: (hosting ? [] : (steps as unknown[])).map((step, i) => parseStep(step, i + 1, name)),
  };
}

/**
 * Parse + validate a deploy.yaml document. Throws {@link DeployConfigError} with
 * a stable `reason` on any malformed input.
 */
export function parseDeployConfig(rawYaml: string): DeployConfig {
  let doc: unknown;
  try {
    doc = parseYaml(rawYaml);
  } catch (err) {
    const detail = err instanceof YAMLParseError ? err.message : String(err);
    throw new DeployConfigError('invalid_yaml', `deploy.yaml is not valid YAML: ${detail}`);
  }

  if (!isPlainObject(doc)) {
    throw new DeployConfigError('invalid_root', 'deploy.yaml must be a top-level mapping.');
  }
  rejectUnknownKeys(doc, SUPPORTED_TOP_LEVEL_KEYS, 'deploy.yaml');

  if (doc.version !== 1) {
    throw new DeployConfigError(
      'invalid_version',
      `deploy.yaml: unsupported version ${JSON.stringify(doc.version)} — only version 1 is supported.`,
    );
  }

  const preview = doc.preview === undefined ? null : parsePreviewConfig(doc.preview);

  const envsRaw = doc.environments;
  // A preview-only file is valid: a project can declare its PR environment
  // before it declares any deploy targets.
  if (envsRaw === undefined && preview) {
    return { version: 1, environments: new Map(), preview };
  }
  if (!isPlainObject(envsRaw) || Object.keys(envsRaw).length === 0) {
    throw new DeployConfigError(
      'missing_environments',
      'deploy.yaml: "environments" must be a non-empty mapping (it may be omitted only when "preview" is declared).',
    );
  }

  return { version: 1, environments: parseDeployEnvironments(envsRaw), preview };
}

/**
 * Parse an `environments:` map (deploy.yaml wire shape: `runs-on`,
 * `timeout_minutes`, `github_workflow`, …) with the same rules as the file
 * parser. Shared by deploy.yaml and the environments saved from the
 * Deployments settings UI, so both sources validate identically. An empty map
 * is valid here; the file parser enforces non-emptiness itself.
 */
export function parseDeployEnvironments(raw: unknown): Map<string, DeployEnvironmentConfig> {
  if (!isPlainObject(raw)) {
    throw new DeployConfigError('missing_environments', '"environments" must be a mapping.');
  }
  const environments = new Map<string, DeployEnvironmentConfig>();
  for (const [envName, envRaw] of Object.entries(raw)) {
    if (envName.trim() === '') {
      throw new DeployConfigError('invalid_environment', 'environment names must be non-empty.');
    }
    if (envName !== envName.trim()) {
      throw new DeployConfigError(
        'invalid_environment',
        `environment "${envName}": names must not have leading or trailing spaces.`,
      );
    }
    environments.set(envName, parseEnvironment(envName, envRaw));
  }
  return environments;
}

/**
 * The config itself, when this project may use it. Throws
 * {@link DeployConfigError} when it has a health check, or an app hosted by Agent
 * Hub, and the project was created without the self-running option.
 */
export function requireHealthAllowed<
  T extends { environments: ReadonlyMap<string, DeployEnvironmentConfig> },
>(project: Pick<Project, 'autonomy'> | null | undefined, config: T): T {
  if (project?.autonomy) return config;
  for (const env of config.environments.values()) {
    const setting = env.health ? 'health' : env.hosting ? 'hosting' : null;
    if (!setting) continue;
    throw new DeployConfigError(
      `${setting}_not_available`,
      `environment "${env.name}": "${setting}" is only available in projects created with the self-running option. Remove it to deploy.`,
    );
  }
  return config;
}

/**
 * Resolve a single environment block from a parsed config. Throws
 * {@link DeployConfigError} (`unknown_environment`) when the name is absent so
 * the orchestrator/REST layer can map it to a 404.
 */
export function resolveDeployEnvironment(
  config: DeployConfig,
  environment: string,
): DeployEnvironmentConfig {
  const env = config.environments.get(environment);
  if (!env) {
    const known = [...config.environments.keys()].join(', ') || '(none)';
    throw new DeployConfigError(
      'unknown_environment',
      `deploy.yaml: no environment "${environment}". Declared: ${known}.`,
    );
  }
  return env;
}

/** Read + parse `.agent-hub/deploy.yaml` from a worktree root. */
export async function loadDeployConfig(deployYamlPath: string): Promise<DeployConfig> {
  let raw: string;
  try {
    raw = await fs.readFile(deployYamlPath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new DeployConfigError('not_found', `deploy.yaml not found at ${deployYamlPath}.`);
    }
    throw new DeployConfigError('read_error', `failed to read ${deployYamlPath}: ${String(err)}`);
  }
  return parseDeployConfig(raw);
}

/**
 * Is this Hub the one people use on this machine, or a second one beside it?
 *
 * A second Hub is a preview of Agent Hub, a Hub started inside a session, or one
 * run from a session's folder. It shares the machine with the live Hub: the home
 * folder, the Docker daemon, the AWS role. It may only touch what it created.
 *
 * The answer only ever comes from something that says so (a variable the live Hub
 * sets on what it starts, or the folder the code runs from). A Hub without any
 * such sign is the live one and keeps its cleanup: a developer's Hub and the
 * desktop app both count as live, and ownership (`workspace-ownership.ts`,
 * `hub-instance-id.ts`) keeps those apart.
 */
import path from 'path';
import { fileURLToPath } from 'url';

/** Set by a Hub on everything it starts (`child-env.ts`). */
export const SECOND_HUB_ENV = 'AGENT_HUB_SECOND_HUB';

const CODE_DIR = path.dirname(fileURLToPath(import.meta.url));

/** `<...>/.agent-hub/workspaces/<project>/session-<8 hex>/...`, or under a second Hub's data folder. */
const SESSION_CHECKOUT = /\/workspaces\/[^/]+\/session-([0-9a-f]{8})(\/|$)/;

const isTestRunner = (env: Record<string, string | undefined>): boolean =>
  !!env.VITEST || !!env.VITEST_WORKER_ID;

/** Why this Hub is a second Hub, or null when it is the live one. */
export function secondaryHubReason(
  env: Record<string, string | undefined> = process.env,
  codeDir: string | null = isTestRunner(process.env) ? null : CODE_DIR,
): string | null {
  const session = env.AGENT_HUB_SESSION_ID?.trim();
  if (session) return `this Hub was started inside session ${session}`;
  if (env.AGENT_HUB_PREVIEW_FIXTURE === '1') return 'this Hub runs the preview fixture';
  if (env.AGENT_HUB_PREVIEW === '1') return 'this Hub is a preview';
  if (env[SECOND_HUB_ENV] === '1') return 'this Hub was started by another Hub';
  const checkout = codeDir ? SESSION_CHECKOUT.exec(codeDir.replace(/\\/g, '/')) : null;
  if (checkout) return `this Hub runs from the folder of session ${checkout[1]}`;
  return null;
}

/**
 * Settings that steer what only the live Hub may steer: the runner fleet, the
 * production app hosts and their databases, the production buckets, its own log
 * shipping and its own ECS task. Matched by shape
 * so that a new bucket or fleet setting is covered without being listed.
 */
const LIVE_HUB_SETTING = [
  /^(AGENT_HUB|FINALIZE)_(.+_)?BUCKET(_REGION)?$/,
  /^FINALIZE_(FLEET|RUNNER_FLEET|HUB_TASK)_/,
  /^FINALIZE_RUNNER_(BACKEND|HUB_URL|TOKEN_SECRET|ORG_SCOPE|BUNDLE_DIR)$/,
  /^AGENT_HUB_PRODUCTION_(POOL|DATABASE|EDGE|MAIL)_/,
  /^AHLOG_/,
  /^ECS_(AGENT_URI|CONTAINER_METADATA_URI(_V4)?)$/,
];

export function isLiveHubSetting(name: string): boolean {
  return LIVE_HUB_SETTING.some((re) => re.test(name));
}

/** Folders and addresses that a Hub from before `child-env.ts` passes on. */
const SHARED_FOLDER_SETTINGS = [
  'AGENT_HUB_PROJECTS_DIR',
  'AGENT_HUB_UPLOADS_DIR',
  'AGENT_HUB_LEGACY_UPLOADS_DIR',
];
const LIVE_ADDRESS_SETTINGS = ['AGENT_HUB_PUBLIC_URL', 'AGENT_HUB_AGENT_URL'];

const isInside = (child: string, parent: string): boolean => {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

/**
 * Whether a second Hub has to ignore a setting. It cannot tell a folder it was
 * given from one it inherited, so it only accepts folders in its own data folder.
 * An inherited address would send its agents' API calls to the live Hub.
 */
function belongsToLiveHub(name: string, env: Record<string, string | undefined>): boolean {
  if (isLiveHubSetting(name) || LIVE_ADDRESS_SETTINGS.includes(name)) return true;
  if (!SHARED_FOLDER_SETTINGS.includes(name) || !env[name]) return false;
  const own = env.AGENT_HUB_DATA_DIR?.trim();
  return !own || !isInside(env[name], own);
}

/** Remove the live Hub's settings from a second Hub's environment. Returns their names. */
export function dropLiveHubSettings(env: Record<string, string | undefined>): string[] {
  const dropped = Object.keys(env)
    .filter((name) => belongsToLiveHub(name, env))
    .sort();
  for (const name of dropped) delete env[name];
  // Its removals would run as root against the live Hub's folder on the host.
  env.AGENT_HUB_DISABLE_FORCE_RM_DOCKER = '1';
  return dropped;
}

/**
 * `config.json` keys a second Hub ignores. A copied data folder carries them, and
 * they name the live Hub's storage, folders and address.
 */
export const LIVE_HUB_CONFIG_KEYS = [
  'artifactsBucket',
  'artifactsBucketRegion',
  'projectsDir',
  'uploadsDir',
  'legacyUploadsDir',
  'dataDir',
  'agentHubUrl',
  'publicUrl',
  'productionPoolEnabled',
  'productionPoolMaxHosts',
] as const;

/** Thrown when a second Hub reaches for something only the live Hub may use. */
export class LiveHubOnlyError extends Error {
  constructor(what: string, reason: string) {
    super(`${what} belongs to the live Hub, and ${reason}`);
    this.name = 'LiveHubOnlyError';
  }
}

/** Last check in front of the fleet and the buckets, whatever the settings say. */
export function assertLiveHub(
  what: string,
  env: Record<string, string | undefined> = process.env,
): void {
  const reason = secondaryHubReason(env);
  if (reason) throw new LiveHubOnlyError(what, reason);
}

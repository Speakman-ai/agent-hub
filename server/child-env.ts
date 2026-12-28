/**
 * The environment a Hub gives to what it starts: agent CLIs, background shells,
 * terminals, previews, installs and local check containers.
 *
 * A child gets the Hub's own environment without the Hub's own settings. Those
 * are recognized by prefix and only the names below get through, so a setting
 * added later stays with the Hub unless someone lists it here. Whoever starts the
 * child adds what that child needs (`buildSpawnEnv`, the dev server's config).
 *
 * This is what protects the live Hub from a preview of an older branch, whose
 * code has no guards of its own.
 */
import os from 'os';
import path from 'path';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  symlinkSync,
} from 'fs';
import { SECOND_HUB_ENV, dropLiveHubSettings } from './second-hub.js';

const HUB_SETTING =
  /^(AGENT_HUB|FINALIZE|AHLOG|GIT_HOST)_|^(ECS_AGENT_URI|ECS_CONTAINER_METADATA_URI(_V4)?|TRUST_PROXY|ALLOWED_ORIGINS)$/;

/** Hub-prefixed variables a child may inherit, and why it needs them. */
export const CHILD_MAY_INHERIT: Readonly<Record<string, string>> = {
  AGENT_HUB_REAL_GIT: 'the git wrapper calls it',
  AGENT_HUB_REAL_GH: 'the gh wrapper calls it',
  AGENT_HUB_GUARD_DEPTH: 'stops the git wrapper from calling itself',
  AGENT_HUB_PROTECT_SESSION_BRANCH: 'a restriction on git; dropping it would lift it',
  AGENT_HUB_ALLOW_BRANCH_OPS: 'set by tests that build throwaway repositories',
  AGENT_HUB_BLOCK_GIT_WRITES: 'a restriction on git; dropping it would lift it',
  AGENT_HUB_NO_GUARDRAILS: 'the git wrapper reads it',
  AGENT_HUB_FINALIZE_CI_CONFIGURED: 'the git wrapper reads it',
  AGENT_HUB_REVIEWER_LOCK: 'a restriction on reviews; dropping it would lift it',
  AGENT_HUB_REVIEWER_ROLE_LOCK: 'a restriction on reviewers; dropping it would lift it',
  AGENT_HUB_NODE_PTY_DONOR: 'npm install in a worktree copies the prebuilt terminal module',
  AGENT_HUB_REQUIRE_NODE_PTY: 'read by the same install script',
  AGENT_HUB_PREVIEW_SUBDOMAIN_BASE: "a host name that projects' preview servers allow",
  AGENT_HUB_PREVIEW_BASE_PATH: "a URL path that projects' preview servers use",
  AGENT_HUB_DISABLE_FORCE_RM_DOCKER: 'a restriction; dropping it would lift it',
  FINALIZE_REGISTRY_MIRROR: 'the check container pulls images through this cache',
  AGENT_HUB_RUNNER_IMAGE_STORE: 'the check container reads it',
  AGENT_HUB_TEST_MODE: 'keeps a server started by a test in test mode',
};

export function isHubSetting(name: string): boolean {
  return HUB_SETTING.test(name) && !Object.hasOwn(CHILD_MAY_INHERIT, name);
}

/** `base` without the Hub's own settings. */
export function withoutHubSettings(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(base).filter(([name]) => !isHubSetting(name)));
}

/**
 * `env` without the Hub's own settings it was built from. For an environment that
 * also got the project's variables: one of those with a Hub-like name stays.
 */
export function withoutInheritedHubSettings(
  env: NodeJS.ProcessEnv,
  inherited: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name, v]) => !isHubSetting(name) || v !== inherited[name]),
  );
}

/**
 * Where a Hub started in a session keeps its data unless told otherwise. Without
 * it, code from before the refusal in `hub-data-owner.ts` would fall back to
 * `~/.agent-hub/data`, which can be a live Hub's folder.
 */
export function scratchHubDataDir(sessionId?: string | null): string {
  return path.join(scratchDir(sessionId), 'data');
}

function scratchDir(sessionId?: string | null): string {
  const id = sessionId && /^[A-Za-z0-9_-]+$/.test(sessionId) ? sessionId : 'no-session';
  return path.join(os.tmpdir(), 'agent-hub-second-hub', id);
}

/**
 * What tells a Hub started by this one to stay off the shared Docker daemon. Code
 * from before `SECOND_HUB_ENV` only knows the other two. A Hub that needs Docker
 * for a test sets `AGENT_HUB_DISABLE_DOCKER_FEATURES=0`.
 */
const SECOND_HUB_MARKS = {
  [SECOND_HUB_ENV]: '1',
  AGENT_HUB_DISABLE_DOCKER_FEATURES: '1',
  AGENT_HUB_DISABLE_FORCE_RM_DOCKER: '1',
} as const;

/** Environment for a child of this Hub on this machine. */
export function childEnvFromHub(
  base: NodeJS.ProcessEnv = process.env,
  sessionId?: string | null,
): NodeJS.ProcessEnv {
  return {
    ...withoutHubSettings(base),
    AGENT_HUB_DATA_DIR: scratchHubDataDir(sessionId),
    ...SECOND_HUB_MARKS,
  };
}

/** Whether a folder is in a checkout of Agent Hub itself. */
export function isAgentHubCheckout(folder: string): boolean {
  for (let dir = path.resolve(folder); ; dir = path.dirname(dir)) {
    if (isAgentHubRoot(dir)) return true;
    // No further than the repository: other projects' clones can live in the data
    // folder of a preview, which is in a checkout of Agent Hub.
    if (existsSync(path.join(dir, '.git')) || path.dirname(dir) === dir) return false;
  }
}

function isAgentHubRoot(dir: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
      name?: unknown;
    };
    return pkg.name === 'agent-hub' && existsSync(path.join(dir, 'server', 'index.ts'));
  } catch {
    return false;
  }
}

/** Folders in the home folder where any version of the Hub keeps shared state. */
const HUB_HOME_FOLDERS = new Set(['.agent-hub', '.agent-hub-runtime', '.openclaw']);

/**
 * A home folder for shells in a checkout of Agent Hub: links to everything in the
 * real one (profile, keys, tool logins) except the Hub's own folders. A Hub of any
 * version started there finds its workspaces, projects and data through the home
 * folder, and so makes its own instead of opening the live ones.
 */
export function homeWithoutHubFolders(home: string, sessionId?: string | null): string {
  let dir = path.join(scratchDir(sessionId), 'home');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  const uid = process.getuid?.();
  // The temp folder is shared: somebody else could have made this one first.
  if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) {
    dir = mkdtempSync(path.join(os.tmpdir(), 'agent-hub-home-'));
  }
  for (const entry of readdirSync(home, { withFileTypes: true })) {
    if (HUB_HOME_FOLDERS.has(entry.name)) continue;
    try {
      symlinkSync(
        path.join(home, entry.name),
        path.join(dir, entry.name),
        entry.isDirectory() ? 'junction' : 'file',
      );
    } catch {
      // Linked by an earlier shell, or not allowed here. The shell works without it.
    }
  }
  return dir;
}

/**
 * `childEnvFromHub` for a process that runs in a session's folder. It names the
 * session, which is how older code tells that it is a second Hub. In a checkout of
 * Agent Hub it also gets a home folder without the Hub's folders.
 */
export function checkoutChildEnv(
  worktreePath: string,
  sessionId?: string | null,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env = childEnvFromHub(base, sessionId);
  if (sessionId) env.AGENT_HUB_SESSION_ID = sessionId;
  isolateCheckoutHome(env, worktreePath, sessionId);
  return env;
}

/**
 * The same for the environment an agent CLI is about to start with, changed in
 * place. Only when it would get the Hub's own home folder, as in the desktop app;
 * per-user homes have no Hub folders in them. The CLIs keep their logins: their
 * folders are linked, and Claude writes `~/.claude.json` through the link.
 */
export function isolateCheckoutHome(
  env: NodeJS.ProcessEnv,
  cwd: string,
  sessionId?: string | null,
): void {
  const home = env.HOME || os.homedir();
  if (path.resolve(home) !== path.resolve(os.homedir()) || !isAgentHubCheckout(cwd)) return;
  env.HOME = homeWithoutHubFolders(home, sessionId);
  if (process.platform === 'win32') env.USERPROFILE = env.HOME;
}

const AWS_CREDENTIALS = [
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_SECURITY_TOKEN',
  'AWS_PROFILE',
  'AWS_DEFAULT_PROFILE',
  'AWS_CONFIG_FILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
  'AWS_ROLE_ARN',
  'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
  'AWS_CONTAINER_CREDENTIALS_FULL_URI',
];

/** Tools and caches a preview of Agent Hub takes from the real home folder. */
function toolsFromHome(base: NodeJS.ProcessEnv): Record<string, string> {
  const home = base.HOME || os.homedir();
  const fromHome: Record<string, string> = {
    NVM_DIR: '.nvm',
    GIT_CONFIG_GLOBAL: '.gitconfig',
    npm_config_cache: '.npm',
    npm_config_userconfig: '.npmrc',
    PLAYWRIGHT_BROWSERS_PATH: path.join('.cache', 'ms-playwright'),
  };
  return Object.fromEntries(
    Object.entries(fromHome)
      .map(([name, rel]) => [name, path.join(home, rel)] as const)
      .filter(([name, target]) => !base[name] && existsSync(target)),
  );
}

/**
 * The variables for a preview of Agent Hub itself, given the ones its project
 * configured. `undefined` unsets a variable of the Hub.
 *
 * Every version of the Hub finds its workspaces and projects folders through the
 * home folder, so a preview gets a home of its own. It also gets no AWS login:
 * the machine's own role reaches the fleet and the buckets. The configured
 * variables cannot change any of this; `ignored` names the ones that tried.
 */
export function agentHubPreviewEnv(
  worktreePath: string,
  sessionId: string,
  configured: Record<string, string> = {},
  base: NodeJS.ProcessEnv = process.env,
): { env: Record<string, string | undefined>; ignored: string[] } {
  const root = path.join(worktreePath, '.agent-hub-preview');
  const fixed: Record<string, string | undefined> = {
    HOME: path.join(root, 'home'),
    USERPROFILE: path.join(root, 'home'),
    AGENT_HUB_DATA_DIR: path.join(root, 'data'),
    AGENT_HUB_SESSION_ID: sessionId,
    AWS_EC2_METADATA_DISABLED: 'true',
    ...SECOND_HUB_MARKS,
  };
  for (const name of AWS_CREDENTIALS) fixed[name] = undefined;
  const env: Record<string, string | undefined> = {
    ...toolsFromHome(base),
    ...configured,
    ...fixed,
  };
  dropLiveHubSettings(env);
  const ignored = Object.keys(configured).filter((name) => env[name] !== configured[name]);
  return { env, ignored: ignored.sort() };
}

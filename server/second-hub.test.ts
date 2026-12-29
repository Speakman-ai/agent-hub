/**
 * A second Hub on the live Hub's machine, tried as an attack: with an empty
 * database, a copied one, the live Hub's whole environment, and as code from an
 * older branch that has no guards and relies on what the live Hub hands over.
 */
import './test/setup.js';
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';
import cron from 'node-cron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHILD_MAY_INHERIT,
  agentHubPreviewEnv,
  checkoutChildEnv,
  childEnvFromHub,
  isAgentHubCheckout,
  withoutInheritedHubSettings,
} from './child-env.js';
import { assertLiveHub, dropLiveHubSettings, secondaryHubReason } from './second-hub.js';
import { resolveDockerAvailability, resolveDockerSweeps } from './docker-availability.js';
import { resolveWorkspacesRoot } from './workspaces-root.js';
import {
  COPIED_SESSION_OWNER,
  LiveHubDataDirError,
  UnclearDatabaseOriginError,
  assertOwnDataDir,
  claimDatabase,
  isCopiedDatabase,
  markLiveHubDataDir,
  settleDatabaseOrigin,
} from './hub-data-owner.js';
import { getDb, initDb, openDbHandle } from './db.js';
import { getOrgsDb, initOrgsDb, orgDataDir } from './orgs.js';
import { markLiveOrgDataDirs } from './org-databases.js';
import {
  hubJobInterval,
  hubJobMayRun,
  hubJobRefusal,
  runHubJob,
  scheduleHubJob,
} from './hub-jobs.js';
import { JobQueue } from './jobs/job-queue.js';
import { startScheduledAutoMergeTicker } from './native-pr/scheduled-auto-merge.js';
import { initQaTurnOns } from './qa-setup-turn-on.js';
import { startReplayRetentionSweeper } from './replays/replay-retention-sweeper.js';
import { startRumSegmentRetentionSweeper } from './replays/rum-segment-retention-sweeper.js';
import { SessionPollerScheduler } from './session-pollers/session-poller-scheduler.js';
import config, { buildSpawnEnv } from './config.js';
import { HostSessionEnv } from './session-env/host-session-env.js';
import { BackgroundShellRuntime } from './background-shells/background-shell-runtime.js';
import { DevServerRuntime } from './preview/dev-server-runtime.js';
import { failStuckFinalizeRunsOnBoot } from './finalize/boot-recovery.js';
import { S3ArtifactStore } from './artifacts/artifact-store-s3.js';
import { S3CacheStore } from './finalize/ci-cache-s3.js';
import { S3BundleStore } from './finalize/worktree-bundle-s3.js';
import { readFleetPools } from './finalize/runner-fleet-scaler.js';
import { sendEmail } from './email-sender.js';
import { sendExpoPush } from './push.js';
import { mirrorPolicy } from './git-host/mirror.js';
import { scheduleAll } from './heartbeat.js';
import { initProjects } from './project-model.js';
import type { Project } from './types.js';

const MINUTE = 60_000;

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

initOrgsDb();

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'second-hub-'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const mustNotHappen = (): never => {
  throw new Error('a second Hub reached the live Hub');
};

/** Every setting Terraform gives the production Hub, plus the secrets it keeps out of that list. */
function liveHubEnv(): NodeJS.ProcessEnv {
  const tf = readFileSync(path.join(REPO, 'ops/terraform/locals-agent-hub.tf'), 'utf8');
  const inventory = /hub_env_managed_key_inventory = \[([\s\S]*?)\]/.exec(tf)![1]!;
  const names = [...inventory.matchAll(/"([A-Z0-9_]+)"/g)].map((m) => m[1]!);
  expect(names.length).toBeGreaterThan(20);
  return Object.fromEntries(
    [
      ...names,
      'AGENT_HUB_API_KEY',
      'AGENT_HUB_DEFAULT_PASSWORD',
      'FINALIZE_RUNNER_FLEET_TOKEN',
      'FINALIZE_RUNNER_TOKEN_SECRET',
      'AGENT_HUB_DESKTOP_HOME_BUCKET',
      'AGENT_HUB_HOST_WORKSPACES_DIR',
      'AHLOG_TOKEN',
      'ECS_AGENT_URI',
      'AGENT_HUB_SOME_FUTURE_SETTING',
      'FINALIZE_SOME_FUTURE_BUCKET',
    ].map((name) => [name, `live-${name}`]),
  );
}

const liveValues = (env: NodeJS.ProcessEnv): string[] =>
  Object.keys(env)
    .filter((name) => env[name] === `live-${name}`)
    .sort();

describe('which Hub is this', () => {
  it('goes by what the live Hub sets on its children, and by the folder the code is in', () => {
    expect(secondaryHubReason({ AGENT_HUB_SESSION_ID: 'abc' }, null)).toContain('session abc');
    expect(secondaryHubReason({ AGENT_HUB_SECOND_HUB: '1' }, null)).toContain('another Hub');
    expect(
      secondaryHubReason({}, '/home/node/.agent-hub/workspaces/agent-hub/session-0badcafe/server'),
    ).toContain('0badcafe');
    expect(
      secondaryHubReason({}, 'C:\\Users\\a\\.agent-hub\\workspaces\\x\\session-0badcafe\\server'),
    ).toContain('0badcafe');
  });

  it("takes production, the desktop app and a developer's Hub for live Hubs", () => {
    expect(secondaryHubReason(liveHubEnv(), '/app/server')).toBeNull();
    const desktop = { ELECTRON: '1', AGENT_HUB_MODE: 'local', AGENT_HUB_DATA_DIR: '/x/userData' };
    expect(
      secondaryHubReason(desktop, '/Applications/Agent Hub.app/Contents/Resources/app/server'),
    ).toBeNull();
    const dev = { AGENT_HUB_PORT: '3052', AGENT_HUB_DEV_EMAIL_USER: '1' };
    expect(secondaryHubReason(dev, '/home/dev/projects/agent-hub/server')).toBeNull();
  });
});

describe('what the live Hub hands to a child', () => {
  it('passes on none of its own settings, known or added later', () => {
    const child = childEnvFromHub({ ...liveHubEnv(), PATH: '/bin', LANG: 'C', MY_APP: 'x' });
    expect(child).toMatchObject({
      PATH: '/bin',
      LANG: 'C',
      MY_APP: 'x',
      AGENT_HUB_SECOND_HUB: '1',
    });
    expect(liveValues(child)).toEqual([
      'AGENT_HUB_PREVIEW_SUBDOMAIN_BASE',
      // Not the Hub's: which region tools default to, and how Node runs.
      'AWS_REGION',
      'NODE_ENV',
    ]);
    for (const reason of Object.values(CHILD_MAY_INHERIT)) expect(reason).not.toBe('');
  });

  it('does not let configured variables undo the isolation of a preview', () => {
    const saved = {
      HOME: '/home/live',
      USERPROFILE: '/home/live',
      AGENT_HUB_DATA_DIR: '/live/data',
      AGENT_HUB_PROJECTS_DIR: '/home/live/projects',
      AGENT_HUB_SESSION_ID: '',
      AGENT_HUB_SECOND_HUB: '0',
      AGENT_HUB_DISABLE_DOCKER_FEATURES: '0',
      AWS_ACCESS_KEY_ID: 'live',
      AWS_EC2_METADATA_DISABLED: 'false',
      FINALIZE_FLEET_ECS_CLUSTER: 'live',
    };
    const { env, ignored } = agentHubPreviewEnv('/work/tree', 's1', { ...saved, MY_FLAG: 'kept' });
    expect(ignored).toEqual(Object.keys(saved).sort());
    expect(env.MY_FLAG).toBe('kept');
    expect(env.HOME).toBe('/work/tree/.agent-hub-preview/home');
    expect(env.AGENT_HUB_DATA_DIR).toBe('/work/tree/.agent-hub-preview/data');
    expect(Object.values(env).filter((v) => v?.includes('live'))).toEqual([]);
  });

  it('keeps a Hub of an older branch off the shared Docker daemon', () => {
    // The decision as it was before children were marked, and before second Hubs were told apart.
    const withoutSecondHubs = (env: NodeJS.ProcessEnv) =>
      env.AGENT_HUB_PREVIEW_FIXTURE !== '1' &&
      !['1', 'true', 'yes', 'on'].includes(env.AGENT_HUB_DISABLE_DOCKER_FEATURES ?? '');
    const withOlderSigns = (env: NodeJS.ProcessEnv) =>
      withoutSecondHubs(env) &&
      !env.AGENT_HUB_SESSION_ID?.trim() &&
      env.AGENT_HUB_PREVIEW_FIXTURE !== '1' &&
      env.AGENT_HUB_PREVIEW !== '1';
    const live = liveHubEnv();
    expect(withoutSecondHubs(live)).toBe(true);
    const children: Record<string, NodeJS.ProcessEnv> = {
      'agent or background shell': buildSpawnEnv(undefined, { sessionId: 's1' }),
      'agent without a session': buildSpawnEnv(),
      'terminal or startup command': checkoutChildEnv(dir, 's1', live),
      install: childEnvFromHub(live),
      preview: { ...checkoutChildEnv(REPO, 's1', live), ...agentHubPreviewEnv(dir, 's1').env },
    };
    for (const [name, env] of Object.entries(children)) {
      expect(withoutSecondHubs(env), name).toBe(false);
      expect(withOlderSigns(env), name).toBe(false);
    }
    // The other guards of the previous version go by the session.
    expect(children['terminal or startup command']!.AGENT_HUB_SESSION_ID).toBe('s1');
    expect(children.preview!.AGENT_HUB_SESSION_ID).toBe('s1');
    // A test that needs Docker can still ask for it, and does not sweep.
    const asked = {
      ...children['terminal or startup command'],
      AGENT_HUB_DISABLE_DOCKER_FEATURES: '0',
    };
    expect(resolveDockerAvailability({ env: asked }).enabled).toBe(true);
    expect(resolveDockerSweeps({ env: asked }).enabled).toBe(false);
  });

  it('gives check jobs the project’s variables and none of its own settings', () => {
    const live = liveHubEnv();
    const job = withoutInheritedHubSettings(
      // A project secret can have any name.
      { ...live, FINALIZE_HEAD_SHA: 'abc', AHLOG_TOKEN: 'project-secret', NPM_TOKEN: 't' },
      live,
    );
    expect(
      liveValues(job).filter((n) => /BUCKET|FLEET|TOKEN|KEY|PASSWORD|BACKEND/.test(n)),
    ).toEqual([]);
    expect(job).toMatchObject({ FINALIZE_HEAD_SHA: 'abc', AHLOG_TOKEN: 'project-secret' });
    const mirror = { FINALIZE_REGISTRY_MIRROR: 'http://cache:5000' };
    expect(withoutInheritedHubSettings(mirror, mirror)).toEqual(mirror);
  });

  it('does so for sessions, terminals, previews and background shells alike', () => {
    for (const [name, value] of Object.entries(liveHubEnv())) vi.stubEnv(name, value);
    const spawned: NodeJS.ProcessEnv[] = [];
    const capture = (_c: string, _a: string[], opts: { env?: NodeJS.ProcessEnv }) => {
      spawned.push(opts.env!);
      return { pid: 1, on: () => {}, stdout: null, stderr: null };
    };
    new HostSessionEnv({ sessionId: 's1', worktreePath: dir, spawn: capture as never }).spawn('x');
    spawned.push(buildSpawnEnv(undefined, { sessionId: 's1' }));
    expect(spawned).toHaveLength(2);
    for (const env of spawned) {
      expect(liveValues(env).filter((n) => /BUCKET|FLEET|BACKEND|DATA_DIR|AHLOG/.test(n))).toEqual(
        [],
      );
      expect(env.AGENT_HUB_SECOND_HUB).toBe('1');
      expect(env.AGENT_HUB_DATA_DIR).toContain(path.join('agent-hub-second-hub', 's1'));
    }
  });

  it('still tells the wrapper scripts where the session token is', () => {
    const env = buildSpawnEnv(undefined, { sessionId: 's1' });
    expect(path.basename(env.AGENT_HUB_SPAWN_CREDS_DIR!)).toBe('spawn-creds');
  });

  it('gives a shell in a checkout of Agent Hub a home without the live folders', async () => {
    const home = path.join(dir, 'home');
    mkdirSync(path.join(home, '.agent-hub', 'workspaces', 'app', 'session-0badcafe'), {
      recursive: true,
    });
    mkdirSync(path.join(home, '.ssh'));
    writeFileSync(path.join(home, '.ssh', 'config'), 'mine');
    vi.stubEnv('HOME', home);
    const sessionId = `shell-${path.basename(dir)}`;
    const shellHome = async (worktreePath: string): Promise<string> => {
      let env: Record<string, string> = {};
      const session = new HostSessionEnv({
        sessionId,
        worktreePath,
        openPty: async (opts) => {
          env = opts.env;
          const off = { dispose: () => {} };
          return {
            pid: 1,
            write() {},
            resize() {},
            kill() {},
            onData: () => off,
            onExit: () => off,
          };
        },
      });
      await session.openPty();
      return env.HOME!;
    };
    try {
      // How code from before this change finds the folders it sweeps.
      const workspacesOf = (h: string) => path.join(h, '.agent-hub', 'workspaces');
      const own = await shellHome(REPO);
      expect(existsSync(workspacesOf(own))).toBe(false);
      mkdirSync(workspacesOf(own), { recursive: true });
      rmSync(workspacesOf(own), { recursive: true });
      expect(existsSync(path.join(workspacesOf(home), 'app', 'session-0badcafe'))).toBe(true);
      expect(readFileSync(path.join(own, '.ssh', 'config'), 'utf8')).toBe('mine');
      // A second shell of the session gets the same one; other projects keep the real home.
      expect(await shellHome(REPO)).toBe(own);
      expect(await shellHome(dir)).toBe(home);
    } finally {
      rmSync(path.join(os.tmpdir(), 'agent-hub-second-hub', sessionId), {
        recursive: true,
        force: true,
      });
    }
  });

  it('gives a preview of Agent Hub its own home folder and no AWS login', () => {
    expect(isAgentHubCheckout(REPO)).toBe(true);
    expect(isAgentHubCheckout(dir)).toBe(false);
    mkdirSync(path.join(dir, 'home', '.nvm'), { recursive: true });
    const base = { HOME: path.join(dir, 'home'), AWS_ACCESS_KEY_ID: 'k', AWS_PROFILE: 'prod' };
    const env = {
      ...childEnvFromHub(base),
      ...agentHubPreviewEnv('/work/tree', 's1', {}, base).env,
    };
    expect(env.AWS_EC2_METADATA_DISABLED).toBe('true');
    expect(env.AWS_ACCESS_KEY_ID).toBeUndefined();
    expect(env.AWS_PROFILE).toBeUndefined();
    expect(env.NVM_DIR).toBe(path.join(dir, 'home', '.nvm'));
    // Code from before this change finds every shared folder through these two.
    for (const folder of [env.HOME!, env.AGENT_HUB_DATA_DIR!]) {
      expect(folder.startsWith('/work/tree/')).toBe(true);
    }
  });
});

describe('a second Hub started with the whole live environment', () => {
  it('forgets the fleet, the buckets and the log settings', () => {
    const env = liveHubEnv();
    const dropped = dropLiveHubSettings(env);
    expect(dropped).toEqual(
      expect.arrayContaining([
        'AGENT_HUB_ARTIFACTS_BUCKET',
        'FINALIZE_CACHE_BUCKET',
        'FINALIZE_WORKTREE_BUCKET',
        'FINALIZE_FLEET_ECS_SERVICE',
        'FINALIZE_RUNNER_FLEET_TOKEN',
        'FINALIZE_RUNNER_BACKEND',
        'FINALIZE_SOME_FUTURE_BUCKET',
        'AHLOG_TOKEN',
      ]),
    );
    expect(Object.keys(env).filter((n) => /BUCKET|FLEET|AHLOG/.test(n))).toEqual([]);
    expect(env.AGENT_HUB_DISABLE_FORCE_RM_DOCKER).toBe('1');
  });

  it('from an older live Hub also forgets its folders and address', async () => {
    const env = {
      ...liveHubEnv(),
      AGENT_HUB_SESSION_ID: 'abc',
      AGENT_HUB_DATA_DIR: path.join(dir, 'own'),
      AGENT_HUB_PROJECTS_DIR: path.join(dir, 'live-projects'),
      AGENT_HUB_UPLOADS_DIR: path.join(dir, 'live-uploads'),
      AGENT_HUB_LEGACY_UPLOADS_DIR: path.join(dir, 'live-legacy'),
      AGENT_HUB_AGENT_URL: 'https://live.example.com',
    };
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    vi.stubEnv('AGENT_HUB_PORT', '0');
    vi.resetModules();
    try {
      const { default: second } = await import('./config.js');
      const { mayChangeRecordedFolder } = await import('./own-folders.js');
      expect(second.projectsDir).toBe(path.join(dir, 'own', 'projects'));
      expect(second.uploadsDir).not.toContain('live');
      expect(second.legacyUploadsDir).toBeNull();
      expect(second.artifactsBucket).toBeNull();
      expect(second.publicUrl ?? '').not.toContain('live');
      expect(mayChangeRecordedFolder(path.join(dir, 'live-projects', 'app'))).toBe(false);
      expect(mayChangeRecordedFolder(path.join(dir, 'own', 'projects', 'app'))).toBe(true);
    } finally {
      vi.resetModules();
    }
  });

  it('keeps a projects folder that is in its own data folder', () => {
    const env = { AGENT_HUB_DATA_DIR: '/own', AGENT_HUB_PROJECTS_DIR: '/own/projects' };
    expect(dropLiveHubSettings(env)).toEqual([]);
  });

  it('keeps clones in its own data folder', () => {
    const own = { AGENT_HUB_DATA_DIR: '/own/data', AGENT_HUB_PREVIEW: '1' };
    expect(resolveWorkspacesRoot(own)).toBe(path.join('/own/data', 'workspaces'));
    expect(resolveWorkspacesRoot({ AGENT_HUB_DATA_DIR: '/data' })).toBe(
      path.join(os.homedir(), '.agent-hub', 'workspaces'),
    );
  });

  it('is refused by the fleet, the buckets, email, phones and the GitHub mirror', async () => {
    vi.stubEnv('AGENT_HUB_PREVIEW', '1');
    vi.stubEnv('FINALIZE_FLEET_ECS_CLUSTER', 'c');
    vi.stubEnv('FINALIZE_FLEET_ECS_SERVICE', 's');
    const bucket = { bucket: 'live' };
    expect(() => new S3ArtifactStore(bucket)).toThrow(/live Hub/);
    expect(() => new S3CacheStore(bucket)).toThrow(/live Hub/);
    expect(() => new S3BundleStore(bucket)).toThrow(/live Hub/);
    expect(readFleetPools()).toEqual([]);
    await expect(
      sendEmail({ to: 'a@example.com', subject: '', text: '', html: '' }),
    ).rejects.toThrow(/live Hub/);
    const fetchFn = vi.fn(mustNotHappen);
    await sendExpoPush([{ to: 't', title: '', body: '', sound: 'default' }], {
      fetchFn: fetchFn as never,
    });
    expect(fetchFn).not.toHaveBeenCalled();
    const project = { id: 'p', gitHost: 'agenthub', repoUrl: 'https://github.com/a/b' } as Project;
    expect(mirrorPolicy(project).enabled).toBe(false);
  });

  it('none of that is refused to the live Hub', () => {
    expect(() => assertLiveHub('x', liveHubEnv())).not.toThrow();
    vi.stubEnv('FINALIZE_FLEET_ECS_CLUSTER', 'c');
    vi.stubEnv('FINALIZE_FLEET_ECS_SERVICE', 's');
    expect(readFleetPools()).toHaveLength(1);
    expect(() => new S3ArtifactStore({ bucket: 'live' })).not.toThrow();
    const project = { id: 'p', gitHost: 'agenthub', repoUrl: 'https://github.com/a/b' } as Project;
    expect(mirrorPolicy(project).enabled).toBe(true);
  });
});

describe("the live Hub's data folder", () => {
  const second = { AGENT_HUB_SESSION_ID: 'abc' };

  it('is refused to a second Hub, also through a link, and says how to start a safe one', () => {
    markLiveHubDataDir(dir);
    const link = `${dir}-link`;
    symlinkSync(dir, link);
    try {
      expect(() => assertOwnDataDir(link, second)).toThrow(LiveHubDataDirError);
    } finally {
      rmSync(link);
    }
    expect(() => assertOwnDataDir(dir, second)).toThrow(/AGENT_HUB_DATA_DIR="\$\(mktemp -d\)"/);
  });

  it('is refused even when the running Hub left no note yet', () => {
    const env = { ...second, AGENT_HUB_SPAWN_CREDS_DIR: path.join(dir, 'spawn-creds') };
    expect(() => assertOwnDataDir(dir, env)).toThrow(LiveHubDataDirError);
  });

  it('opens for the live Hub, and a copy of it opens for a second one', () => {
    markLiveHubDataDir(dir);
    expect(() => assertOwnDataDir(dir, {}, null)).not.toThrow();
    const copy = path.join(dir, 'copy');
    mkdirSync(copy);
    copyFileSync(path.join(dir, '.live-hub.json'), path.join(copy, '.live-hub.json'));
    expect(() => assertOwnDataDir(copy, second)).not.toThrow();
  });

  it('is refused for every organization, before anything in its database is acted on', async () => {
    // Organizations other than the first live outside the data folder.
    const opened = path.join(dir, 'orgs', 'opened');
    mkdirSync(opened, { recursive: true });
    const { db } = openDbHandle(opened);
    db.exec(`
      INSERT INTO sessions (id, agent_id, name, engine, model) VALUES ('s1','a','n','claude-code','m');
      INSERT INTO background_shells (id, session_id, project_id, command, cwd, pid, status, created_at, updated_at)
        VALUES ('b1','s1','p','sleep 1','/x',4242,'running',datetime('now'),datetime('now'));`);
    const kill = vi.spyOn(process, 'kill').mockImplementation(mustNotHappen);
    vi.stubEnv('AGENT_HUB_SESSION_ID', 'abc');

    // As its data folder, which the server reads first.
    vi.stubEnv('AGENT_HUB_DATA_DIR', opened);
    vi.resetModules();
    await expect(import('./config.js')).rejects.toThrow(/Refusing to open/);
    // As an organization of a second Hub with a data folder of its own.
    vi.stubEnv('AGENT_HUB_DATA_DIR', path.join(dir, 'own'));
    vi.resetModules();
    const secondHub = await import('./db.js');
    expect(() => secondHub.openDbHandle(opened)).toThrow(/Refusing to open/);
    expect(() => secondHub.initDb(opened)).toThrow(/Refusing to open/);
    vi.resetModules();

    expect(kill).not.toHaveBeenCalled();
    expect(db.prepare('SELECT status, pid FROM background_shells').get()).toEqual({
      status: 'running',
      pid: 4242,
    });
  });

  it('is marked at boot for organizations nobody has opened yet', () => {
    const orgId = `idle-${path.basename(dir)}`;
    getOrgsDb().prepare('INSERT INTO orgs (id, name) VALUES (?, ?)').run(orgId, 'Idle');
    const idle = orgDataDir(orgId);
    mkdirSync(idle, { recursive: true });
    try {
      expect(() => assertOwnDataDir(idle, second)).not.toThrow();
      markLiveOrgDataDirs();
      expect(() => assertOwnDataDir(idle, second)).toThrow(LiveHubDataDirError);
    } finally {
      getOrgsDb().prepare('DELETE FROM orgs WHERE id = ?').run(orgId);
      rmSync(idle, { recursive: true, force: true });
    }
  });

  it('stops the server before it reads any setting', async () => {
    markLiveHubDataDir(dir);
    vi.stubEnv('AGENT_HUB_SESSION_ID', 'abc');
    vi.stubEnv('AGENT_HUB_DATA_DIR', dir);
    vi.resetModules();
    await expect(import('./config.js')).rejects.toThrow(/Refusing to open/);
    vi.resetModules();
  });
});

describe('a copied database', () => {
  /** The live Hub's database with work under way, and a copy of it. */
  /** An organization whose database is a copy, as a switch would find it. */
  function addCopiedOrg(): { orgId: string; orgDir: string } {
    const orgId = `copied-${path.basename(dir)}`;
    const orgDir = orgDataDir(orgId);
    expect(orgDir.startsWith(config.dataDir)).toBe(true);
    mkdirSync(orgDir, { recursive: true });
    copyFileSync(
      path.join(copyOfLiveDatabase(), 'agent-hub.db'),
      path.join(orgDir, 'agent-hub.db'),
    );
    getOrgsDb().prepare('INSERT INTO orgs (id, name) VALUES (?, ?)').run(orgId, 'Copied');
    return { orgId, orgDir };
  }

  function copyOfLiveDatabase(): string {
    const live = path.join(dir, 'live');
    const copy = path.join(dir, 'copy');
    mkdirSync(live);
    mkdirSync(copy);
    const { db } = openDbHandle(live);
    db.exec(`
      INSERT INTO sessions (id, agent_id, name, engine, model) VALUES ('s1','a','n','claude-code','m');
      INSERT INTO background_shells (id, session_id, project_id, command, cwd, pid, status, created_at, updated_at)
        VALUES ('b1','s1','p','sleep 1','/x',4242,'running',datetime('now'),datetime('now'));
      INSERT INTO worktree_preview_groups (id, session_id, project_id, status, runtime, last_active_at)
        VALUES ('g1','s1','p','ready','dev-server','2020-01-01 00:00:00');
      INSERT INTO worktree_preview_processes (id, group_id, name, pid, port, url, status)
        VALUES ('p1','g1','app',4243,4100,'http://x','ready');
      INSERT INTO active_tasks (session_id, message_id, agent_id, pid, prompt, engine, model, status)
        VALUES ('s1','m1','a',4244,'x','claude-code','m','running');
      INSERT INTO finalize_runs (id, card_id, session_id, project_id, branch, head_sha, idempotency_key, status, trigger_source, triggered_by_user_id, author_name, author_email, started_at)
        VALUES ('r1','c1','s1','p','b','abc','k1','running','user','u','n','e',1);
      INSERT INTO deployments (id, project_id, environment, ref, status) VALUES ('d1','p','production','main','running');
      INSERT INTO ios_builds (id, project_id, pr_number, branch, repo_url, status, vm_instance_id, created_at)
        VALUES ('i1','p',1,'b','u','building','i-0123','2020-01-01 00:00:00');
    `);
    db.pragma('wal_checkpoint(TRUNCATE)');
    copyFileSync(db.name, path.join(copy, 'agent-hub.db'));
    return copy;
  }

  it('leads to no signal, no restarted run and no resumed session', async () => {
    const { db, stmts } = openDbHandle(copyOfLiveDatabase());
    expect(isCopiedDatabase(db)).toBe(true);

    const kill = vi.fn(mustNotHappen);
    const shells = new BackgroundShellRuntime({
      db,
      kill,
      spawn: mustNotHappen,
      logSink: { open: mustNotHappen } as never,
      platform: 'linux',
      // As the live Hub's shell would look from here.
      readProcArgv: () => ['sh', '-c', 'sleep 1'],
      probeGroupAlive: () => true,
    });
    await shells.stop('b1');
    const servers = new DevServerRuntime({
      db,
      kill,
      fetch: mustNotHappen,
      getProject: () => null,
      createEnv: mustNotHappen,
      runDocker: mustNotHappen,
    });
    await servers.reap(Date.now());
    expect(kill).not.toHaveBeenCalled();

    expect(failStuckFinalizeRunsOnBoot(stmts)).toEqual([]);
    expect(stmts.getAllActiveTasks.all()).toEqual([]);
    expect(db.prepare('SELECT status FROM deployments').get()).toEqual({ status: 'cancelled' });
    // A hung build's machine is terminated by id; the copy no longer has one.
    expect(db.prepare('SELECT vm_instance_id AS vm FROM ios_builds').get()).toEqual({ vm: null });
    // Its Docker resources stay the live Hub's.
    expect(db.prepare('SELECT hub FROM session_docker_owners').get()).toEqual({
      hub: COPIED_SESSION_OWNER,
    });
  });

  it('leaves the original as it was, now and when the live Hub opens it again', () => {
    copyOfLiveDatabase();
    const { db } = openDbHandle(path.join(dir, 'live'));
    expect(settleDatabaseOrigin(db)).toBe('own');
    expect(db.prepare(`SELECT status, pid FROM background_shells`).get()).toEqual({
      status: 'running',
      pid: 4242,
    });
    expect(db.prepare('SELECT status FROM finalize_runs').get()).toEqual({ status: 'running' });
  });

  it('from before copies could be told apart is the own database of a live Hub', () => {
    copyOfLiveDatabase();
    const { db } = openDbHandle(path.join(dir, 'live'));
    db.exec('DELETE FROM hub_database_file');
    expect(settleDatabaseOrigin(db, null)).toBe('own');
  });

  it('does not touch configuration files in the folders it lists when projects are loaded', () => {
    const worktree = path.join(dir, 'live-worktree');
    const project = path.join(dir, 'live-project');
    const config = JSON.stringify({ mcpServers: { old: { _agentHub: true } } });
    const files = [worktree, project].map((cwd) => path.join(cwd, '.claude', 'mcp-config.json'));
    for (const file of files) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, config);
    }
    const data = path.join(dir, 'copied-data');
    mkdirSync(data);
    writeFileSync(
      path.join(data, 'projects.json'),
      JSON.stringify([{ id: 'p', name: 'P', cwd: project, agents: [] }]),
    );
    const sessionId = `mcp-${path.basename(dir)}`;
    getDb()
      .prepare('INSERT INTO sessions (id, agent_id, name, worktree_path) VALUES (?, ?, ?, ?)')
      .run(sessionId, 'a', 'n', worktree);
    try {
      vi.stubEnv('AGENT_HUB_PREVIEW', '1');
      initProjects(data);
      for (const file of files) expect(readFileSync(file, 'utf8')).toBe(config);
      // The live Hub still cleans them.
      vi.stubEnv('AGENT_HUB_PREVIEW', '');
      initProjects(data);
      for (const file of files)
        expect(existsSync(file) && readFileSync(file, 'utf8')).not.toBe(config);
    } finally {
      getDb().prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
    }
  });

  it('runs only the cleanup of its own folders', () => {
    vi.stubEnv('AGENT_HUB_PREVIEW', '1');
    getDb().exec(`UPDATE hub_database_file SET copied = 1`);
    const ticks = new Map<string, (ctx: never) => unknown>();
    vi.spyOn(cron, 'schedule').mockImplementation(((
      _e: string,
      tick: (ctx: never) => unknown,
      o: { name: string },
    ) => {
      ticks.set(o.name, tick);
      return { stop: () => {} };
    }) as never);
    vi.useFakeTimers();
    try {
      scheduleAll();
      expect([...ticks.keys()].sort()).toEqual([
        'system:wiki-memory-sync',
        'system:workspace-purge',
      ]);
      // Its run would answer with a promise.
      expect(ticks.get('system:wiki-memory-sync')!(undefined as never)).toBeUndefined();
      expect(hubJobRefusal('workspace-purge')).toBeNull();
    } finally {
      vi.useRealTimers();
      getDb().exec(`UPDATE hub_database_file SET copied = 0`);
    }
  });

  it('stops scheduled work once an organization with a copied database is there', () => {
    vi.stubEnv('AGENT_HUB_PREVIEW', '1');
    let tick: (ctx: never) => unknown = () => {};
    vi.spyOn(cron, 'schedule').mockImplementation(((_e: string, t: typeof tick) => {
      tick = t;
      return { stop: () => {} };
    }) as never);
    const work = vi.fn();
    // Booted on its own data.
    scheduleHubJob('chat-digests-and-check-ins', '* * * * *', work);
    tick(undefined as never);
    expect(work).toHaveBeenCalledTimes(1);

    const { orgId, orgDir } = addCopiedOrg();
    const own = getDb().name;
    try {
      tick(undefined as never);
      initDb(orgDir);
      expect(getDb().name).not.toBe(own);
      tick(undefined as never);
      expect(work).toHaveBeenCalledTimes(1);
    } finally {
      initDb(path.dirname(own));
      getOrgsDb().prepare('DELETE FROM orgs WHERE id = ?').run(orgId);
    }
    tick(undefined as never);
    expect(work).toHaveBeenCalledTimes(2);
  });

  it('stops the timers that modules keep once an organization with a copied database is there', async () => {
    vi.stubEnv('AGENT_HUB_PREVIEW', '1');
    vi.useFakeTimers();
    const work = {
      pollers: vi.fn(() => []),
      merges: vi.fn(() => []),
      replays: vi.fn(() => []),
      segments: vi.fn(() => []),
    };
    const pollers = new SessionPollerScheduler({
      store: { listActive: work.pollers },
      logger: { log: () => {}, warn: () => {} },
    } as never);
    const claims = vi.fn(() => hubJobMayRun('scheduled-job-queue'));
    const queue = new JobQueue({ db: getDb(), pollIntervalMs: MINUTE, mayWork: claims });
    const retention = { stmts: {}, config: { replayRetentionDays: 0 }, log: () => {} };
    const sql = vi.spyOn(getDb(), 'prepare');
    const turnOns = () => sql.mock.calls.filter(([text]) => /FROM qa_setup\b/.test(text)).length;
    // Booted on its own data.
    initQaTurnOns({} as never);
    runHubJob('session-pollers', () => pollers.start(MINUTE));
    runHubJob('scheduled-job-queue', () => queue.start());
    const stops = [
      runHubJob('scheduled-auto-merge', () =>
        startScheduledAutoMergeTicker({
          stmts: { listDueScheduledAutoMergePrs: { all: work.merges } },
        } as never),
      ),
      runHubJob('replay-retention', () =>
        startReplayRetentionSweeper(
          { ...retention, getRetentionOverrides: work.replays } as never,
          MINUTE,
        ),
      ),
      runHubJob('replay-retention', () =>
        startRumSegmentRetentionSweeper(
          { ...retention, getRetentionOverrides: work.segments } as never,
          MINUTE,
        ),
      ),
    ];
    const plain = vi.fn();
    const interval = hubJobInterval('background-shell-watch', plain, MINUTE);
    const safe = vi.fn();
    const safeInterval = hubJobInterval('qa-video-sweep', safe, MINUTE);
    const guarded = [work.pollers, work.merges, work.replays, work.segments, plain];
    const orgIds: string[] = [];
    try {
      await vi.advanceTimersByTimeAsync(MINUTE);
      for (const fn of guarded) expect(fn).toHaveBeenCalled();
      expect(claims).toHaveLastReturnedWith(true);
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(turnOns()).toBeGreaterThan(0);

      orgIds.push(addCopiedOrg().orgId);
      for (const fn of guarded) fn.mockClear();
      safe.mockClear();
      const settled = turnOns();
      await vi.advanceTimersByTimeAsync(6 * MINUTE);
      for (const fn of guarded) expect(fn).not.toHaveBeenCalled();
      expect(claims).toHaveLastReturnedWith(false);
      expect(turnOns()).toBe(settled);
      expect(safe).toHaveBeenCalledTimes(6);
    } finally {
      for (const id of orgIds) getOrgsDb().prepare('DELETE FROM orgs WHERE id = ?').run(id);
      for (const stop of stops) stop?.();
      pollers.stop();
      await queue.shutdown();
      clearInterval(interval);
      clearInterval(safeInterval);
      vi.useRealTimers();
    }
  });
});

describe('a database that may be the original', () => {
  const preview = 'this Hub is a preview';

  /** A database with a running run, as `prepare` leaves it, closed. */
  function database(folder: string, prepare = ''): string {
    mkdirSync(folder, { recursive: true });
    const work = mkdtempSync(path.join(dir, 'work-'));
    const { db } = openDbHandle(work);
    db.exec(`
      INSERT INTO sessions (id, agent_id, name, engine, model) VALUES ('s1','a','n','claude-code','m');
      INSERT INTO finalize_runs (id, card_id, session_id, project_id, branch, head_sha, idempotency_key, status, trigger_source, triggered_by_user_id, author_name, author_email, started_at)
        VALUES ('r1','c1','s1','p','b','abc','k1','running','user','u','n','e',1);
      ${prepare}`);
    db.pragma('wal_checkpoint(TRUNCATE)');
    const file = path.join(folder, 'agent-hub.db');
    copyFileSync(db.name, file);
    return file;
  }

  const record = (file: string, value: string): void => {
    const db = new Database(file);
    db.prepare('UPDATE hub_database_file SET file = ?').run(value);
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.close();
  };
  const inode = (file: string) => String(statSync(file, { bigint: true }).ino);

  it('is refused to a session script in the live folder of a Hub that left no sign', async () => {
    // The Hub of that version hands over its folder without the variable that names
    // it as its own, leaves no note, and has never recorded its database.
    const live = path.join(dir, 'live');
    const file = database(live, 'DELETE FROM hub_database_file; DROP TABLE hub_database_file;');
    const before = readFileSync(file);
    vi.stubEnv('AGENT_HUB_SESSION_ID', 'abc');
    vi.stubEnv('AGENT_HUB_DATA_DIR', live);
    vi.resetModules();
    await expect(import('./db.js')).rejects.toThrow(
      /Refusing to open .* Nothing in it was changed/,
    );
    vi.resetModules();
    expect(readFileSync(file).equals(before)).toBe(true);
    // Not even the settings files a Hub creates at startup.
    expect(readdirSync(live).filter((f) => !f.startsWith('agent-hub.db'))).toEqual([]);
  });

  it('is refused to a second Hub under another path, or restored at the same one', () => {
    const file = database(path.join(dir, 'live'));
    for (const recorded of [`${inode(file)}:/data/agent-hub.db`, `1:${realpathSync(file)}`]) {
      record(file, recorded);
      expect(() => assertOwnDataDir(path.dirname(file), {}, preview)).toThrow(
        UnclearDatabaseOriginError,
      );
      const db = new Database(file);
      expect(() => settleDatabaseOrigin(db, preview)).toThrow(UnclearDatabaseOriginError);
      expect(db.prepare('SELECT status FROM finalize_runs').get()).toEqual({ status: 'running' });
      expect(db.prepare('SELECT file, copied FROM hub_database_file').get()).toEqual({
        file: recorded,
        copied: 0,
      });
      db.close();
    }
  });

  it('is refused in place without a note, whether or not the record says who made it', () => {
    const live = path.join(dir, 'live');
    const file = database(live);
    const db = new Database(file);
    expect(settleDatabaseOrigin(db, null)).toBe('copied');
    // As the live Hub records its own, now and before it recorded which Hub it is.
    for (const change of ['copied = 0', 'second_hub = NULL', 'copied = 1']) {
      db.exec(`UPDATE hub_database_file SET ${change}`);
      expect(() => assertOwnDataDir(live, {}, preview)).toThrow(UnclearDatabaseOriginError);
      expect(() => settleDatabaseOrigin(db, preview)).toThrow(UnclearDatabaseOriginError);
    }
    db.exec('ALTER TABLE hub_database_file DROP COLUMN second_hub');
    expect(() => assertOwnDataDir(live, {}, preview)).toThrow(UnclearDatabaseOriginError);
    // The live Hub still opens it, and brings the record up to date.
    expect(settleDatabaseOrigin(db, null)).toBe('copied');
    expect(db.prepare('SELECT second_hub FROM hub_database_file').get()).toEqual({ second_hub: 0 });
    db.close();
  });

  it('opens again for the second Hub that made it, until the live Hub has used it', () => {
    const file = database(path.join(dir, 'copy'));
    const db = new Database(file);
    expect(settleDatabaseOrigin(db, preview)).toBe('copied');
    expect(() => assertOwnDataDir(path.dirname(file), {}, preview)).not.toThrow();
    expect(settleDatabaseOrigin(db, preview)).toBe('copied');
    settleDatabaseOrigin(db, null);
    expect(() => assertOwnDataDir(path.dirname(file), {}, preview)).toThrow(
      UnclearDatabaseOriginError,
    );
    db.close();
  });

  it('is refused when it cannot be read', () => {
    writeFileSync(path.join(dir, 'agent-hub.db'), 'not a database'.repeat(100));
    expect(() => assertOwnDataDir(dir, {}, preview)).toThrow(/cannot be read to see whose it is/);
  });

  it('is refused wherever it shows up: linked, mounted, unrecorded, or without its original', () => {
    // The places where second Hubs keep their data are no exception.
    const folders = ['workspaces/p/session-0123abcd/.agent-hub-preview/data', 'elsewhere'].map(
      (f) => path.join(dir, f),
    );
    const file = database(path.join(dir, 'live'));
    const original = new Database(file);
    settleDatabaseOrigin(original, null);
    original.exec(`UPDATE hub_database_file SET copied = 0;
                   UPDATE finalize_runs SET status = 'running', failure_reason = NULL;`);
    original.pragma('wal_checkpoint(TRUNCATE)');
    original.close();

    const mustRefuse = (folder: string) => {
      const target = path.join(folder, 'agent-hub.db');
      const before = readFileSync(target);
      expect(() => assertOwnDataDir(folder, {}, preview)).toThrow(UnclearDatabaseOriginError);
      const db = new Database(target);
      expect(() => settleDatabaseOrigin(db, preview)).toThrow(UnclearDatabaseOriginError);
      db.close();
      expect(readFileSync(target).equals(before)).toBe(true);
    };
    for (const folder of folders) {
      mkdirSync(folder, { recursive: true });
      const target = path.join(folder, 'agent-hub.db');
      for (const link of [linkSync, symlinkSync]) {
        link(file, target);
        mustRefuse(folder);
        rmSync(target);
      }
      for (const change of [
        'DELETE FROM hub_database_file',
        // No sessions is no proof either.
        'DELETE FROM hub_database_file; DELETE FROM finalize_runs; DELETE FROM sessions',
        `UPDATE hub_database_file SET file = '1:/not/here/agent-hub.db'`,
      ]) {
        copyFileSync(file, target);
        const db = new Database(target);
        db.exec(change);
        db.pragma('wal_checkpoint(TRUNCATE)');
        db.close();
        mustRefuse(folder);
        rmSync(target);
      }
    }
  });

  it('opens for a second Hub when it is a real copy, empty, or made by it', () => {
    const copy = database(path.join(dir, 'copy'));
    expect(() => assertOwnDataDir(path.dirname(copy), {}, preview)).not.toThrow();

    vi.stubEnv('AGENT_HUB_SESSION_ID', 'abc');
    for (const name of ['made', 'empty']) {
      const folder = path.join(dir, name);
      mkdirSync(folder);
      if (name === 'empty') writeFileSync(path.join(folder, 'agent-hub.db'), '');
      const { db } = openDbHandle(folder);
      expect(isCopiedDatabase(db)).toBe(false);
      expect(db.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 });
      expect(() => assertOwnDataDir(folder)).not.toThrow();
    }
  });

  it('opens for a second Hub whose first start was interrupted after creating tables', () => {
    const db = new Database(path.join(dir, 'agent-hub.db'));
    claimDatabase(db, false, preview);
    db.exec('CREATE TABLE sessions (id TEXT); CREATE TABLE more (id TEXT)');
    db.close();
    expect(() => assertOwnDataDir(dir, {}, preview)).not.toThrow();
  });

  it('is never claimed as new once it has tables', () => {
    const db = new Database(path.join(dir, 'agent-hub.db'));
    db.exec('CREATE TABLE sessions (id TEXT)');
    expect(() => claimDatabase(db, false, preview)).toThrow(UnclearDatabaseOriginError);
    db.close();
  });

  it.each(['absent', 'empty'])(
    'is refused when the live Hub fills an %s file while a second Hub starts',
    async (state) => {
      const shared = path.join(dir, 'shared');
      const file = path.join(shared, 'agent-hub.db');
      mkdirSync(shared);
      if (state === 'empty') writeFileSync(file, '');
      vi.stubEnv('AGENT_HUB_SESSION_ID', 'abc');
      vi.stubEnv('AGENT_HUB_DATA_DIR', path.join(dir, 'own'));
      // Runs after `initDb` has looked at the file and before it opens it.
      let between = () => {};
      vi.resetModules();
      vi.doMock('./db-safety.js', async (original) => ({
        ...(await original<typeof import('./db-safety.js')>()),
        seedTestDbFromTemplate: () => (between(), false),
      }));
      try {
        const secondHub = await import('./db.js');
        const own = secondHub.getDb().name;
        const tables = () => {
          const db = new Database(file, { readonly: true });
          const found = db.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all();
          const record = db.prepare('SELECT second_hub FROM hub_database_file').get();
          db.close();
          return { found, record };
        };
        let before: unknown;
        between = () => {
          const live = new Database(file);
          claimDatabase(live, false, null);
          live.exec(`CREATE TABLE sessions (id TEXT); INSERT INTO sessions VALUES ('s1')`);
          live.close();
          before = tables();
        };
        expect(() => secondHub.initDb(shared)).toThrow(/Refusing to open/);
        expect(tables()).toEqual(before);
        expect(before).toMatchObject({ record: { second_hub: 0 } });
        expect(secondHub.getDb().name).toBe(own);
      } finally {
        vi.doUnmock('./db-safety.js');
        vi.resetModules();
      }
    },
  );

  it('is refused when the live Hub marks the folder after the first look, before it writes', () => {
    const db = new Database(path.join(dir, 'agent-hub.db'));
    expect(() => assertOwnDataDir(dir, {}, preview)).not.toThrow();
    markLiveHubDataDir(dir);
    expect(() => claimDatabase(db, false, preview)).toThrow(LiveHubDataDirError);
    expect(db.prepare('SELECT * FROM sqlite_master').all()).toEqual([]);
    db.close();
  });
});

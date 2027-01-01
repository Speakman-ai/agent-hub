/** Real git: an unpushed session commit is what gets tested, without uncommitted edits. */
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { saveStripeConnection } from '../billing/stripe-connection-store.js';
import { prepareDeploymentCheckout } from '../deploy/deployment-checkout.js';
import { currentDbHandle } from '../db.js';
import { getActiveOrgId, initOrgsDb, setOrgsDbPathForTests } from '../orgs.js';
import { probePreviewConfigAtSha } from '../preview/pr-environment-config.js';
import { autonomy } from '../test/autonomy.js';
import type { Project } from '../types.js';
import { QaEnvironmentConfigError } from './qa-environment.js';
import { resolvePreviewQaPlan } from './qa-environment-setup.js';
import {
  LocalDirBundleStore,
  createWorktreeBundle,
  materializeWorktree,
} from './worktree-bundle.js';

vi.mock('../deploy/deploy-settings-lazy.js', () => ({ loadStoredDeployConfig: async () => null }));

const DEPLOY = (service: string) => `version: 1
preview:
  compose: compose.yml
  service: ${service}
  port: 3000
  health_timeout_minutes: 12
`;

let root: string;
let session: string;
let project: Project;
let sha: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
    .toString()
    .trim();

function commit(files: Record<string, string>): string {
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(session, name)), { recursive: true });
    writeFileSync(path.join(session, name), body);
  }
  git(session, 'add', '-A');
  git(session, 'commit', '-qm', 'work');
  return git(session, 'rev-parse', 'HEAD');
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'qa-env-src-'));
  const upstream = path.join(root, 'project');
  mkdirSync(upstream);
  git(upstream, 'init', '-q', '-b', 'main');
  git(upstream, 'commit', '-q', '--allow-empty', '-m', 'base');
  const clone = path.join(root, 'clone');
  git(root, 'clone', '-q', upstream, clone);
  // A linked worktree, as sessions use.
  session = path.join(root, 'session');
  git(clone, 'worktree', 'add', '-q', '-b', 'feat', session);
  project = { id: 'p1', cwd: upstream } as Project;
  sha = commit({ 'app.txt': 'committed', '.agent-hub/deploy.yaml': DEPLOY('web') });
  writeFileSync(path.join(session, 'app.txt'), 'uncommitted');
  writeFileSync(path.join(session, 'untracked.txt'), 'x');
  writeFileSync(path.join(session, '.agent-hub/deploy.yaml'), DEPLOY('edited'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function expectCommitted(dir: string) {
  expect(git(dir, 'rev-parse', 'HEAD')).toBe(sha);
  expect(readFileSync(path.join(dir, 'app.txt'), 'utf8')).toBe('committed');
  expect(existsSync(path.join(dir, 'untracked.txt'))).toBe(false);
}

it('local: clones the commit from the session worktree', async () => {
  const destDir = path.join(root, 'env', 'x');
  await prepareDeploymentCheckout({ project, ref: sha, destDir, sourcePath: session });
  expectCommitted(destDir);
  expect(readFileSync(path.join(session, 'app.txt'), 'utf8')).toBe('uncommitted');
});

it('local: still finds the commit after the session branch moved off it', async () => {
  git(session, 'commit', '-qam', 'later');
  git(session, 'reset', '-q', '--hard', 'main');
  const destDir = path.join(root, 'env', 'x');
  await prepareDeploymentCheckout({ project, ref: sha, destDir, sourcePath: session });
  expectCommitted(destDir);
});

it('fleet: the bundle carries the commit and none of the edits', async () => {
  const store = new LocalDirBundleStore(path.join(root, 'store'));
  const ref = await createWorktreeBundle({ worktreePath: session, key: 'k', store, rev: sha });
  const destPath = path.join(root, 'agent');
  await materializeWorktree({ ref, store, destPath, rev: sha });
  expectCommitted(destPath);
});

it('reads the preview config at the commit, which the project workspace does not have', async () => {
  const plan = await resolvePreviewQaPlan(currentDbHandle(), {
    project,
    sourcePath: session,
    headSha: sha,
  });
  expect(plan).toEqual({
    spec: {
      composeProject: `qa-${sha.slice(0, 12)}`,
      composeFile: 'compose.yml',
      service: 'web',
      port: 3000,
      health: '/',
      healthTimeoutMs: 12 * 60_000,
      steps: [],
      captureContainerLogs: true,
      verifyTeardown: true,
    },
    env: {},
  });
  expect(await probePreviewConfigAtSha(project, sha)).toBe('unresolved');
  expect(await probePreviewConfigAtSha(project, sha, session)).toBe('present');
});

it('gives the sandbox app key of a self-running project, and never a live one', async () => {
  setOrgsDbPathForTests(path.join(root, 'orgs.db'));
  initOrgsDb();
  for (const mode of ['live', 'sandbox'] as const) {
    saveStripeConnection({
      ...{ orgId: getActiveOrgId(), projectId: project.id, mode, accountId: 'acct_1' },
      ...{ accountFrom: 'stripe', webhookSecret: null, managedExpected: true },
      ...{ hubKey: `rk_${mode}_hub`, appKey: `rk_${mode}_app`, connectedBy: null },
      ...{ managedState: 'active', managedFrom: 'person', managedAt: 1, now: 1, nextCheckAt: 1 },
    });
  }
  const envOf = async (p: Project) =>
    (
      await resolvePreviewQaPlan(currentDbHandle(), {
        ...{ project: p, sourcePath: session, headSha: sha },
      })
    ).env;
  const env = await envOf({ ...project, autonomy: autonomy() });
  expect(env).toMatchObject({ STRIPE_SECRET_KEY: 'rk_sandbox_app' });
  expect(JSON.stringify(env)).not.toMatch(/rk_live|rk_sandbox_hub/);
  expect(await envOf(project)).toEqual({});
  setOrgsDbPathForTests(null);
});

it('separates a bad config from a commit that cannot be read', async () => {
  const plan = (headSha: string) =>
    resolvePreviewQaPlan(currentDbHandle(), { project, sourcePath: session, headSha });
  const invalid = commit({ '.agent-hub/deploy.yaml': 'version: 1\npreview: {port: nope}\n' });
  await expect(plan(invalid)).rejects.toBeInstanceOf(QaEnvironmentConfigError);
  const secret = commit({
    '.agent-hub/deploy.yaml': `${DEPLOY('web')}  secrets: [NOT_STORED]\n`,
  });
  await expect(plan(secret)).rejects.toThrow(/NOT_STORED/);
  await expect(plan(secret)).rejects.toBeInstanceOf(QaEnvironmentConfigError);
  const missing = await plan('d'.repeat(40)).catch((e: unknown) => e);
  expect(missing).toBeInstanceOf(Error);
  expect(missing).not.toBeInstanceOf(QaEnvironmentConfigError);
});

/**
 * Hosts the fixture project's checkout on the Hub and opens one pull request,
 * so the Repository pages have something to show.
 *
 * Hosting points the checkout's `origin` at the hosted repo. A session preview
 * loads this fixture from a real session worktree, so a checkout that already
 * has an `origin` is left alone.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { encodedGithubLogin, randomGithubToken } from '../security-audit/github-token-samples.mjs';
import type { HubRequest, HubResponse } from './seed.js';

export const FIXTURE_PULL_REQUEST = {
  headBranch: 'fix/card-order',
  baseBranch: 'main',
  title: 'Keep card order after a drag between columns',
  body: 'Cards dropped in the middle of a column stay there after a refresh.',
};
const CHANGED_FILE = 'docs/board-card-order.md';
const CHANGED_TEXT = `# Card order

A card dropped between two others keeps that place after a refresh.
`;

/**
 * A lockfile on main that pins a package with a published OSV advisory
 * (lodash 4.17.11, prototype pollution, fixed in 4.17.12), so the first
 * dependency scan of the hosted repo has open findings.
 */
export const VULNERABLE_LOCKFILE = 'fixtures/vulnerable-deps/package-lock.json';
const VULNERABLE_LOCKFILE_TEXT = `${JSON.stringify(
  {
    name: 'vulnerable-deps',
    version: '1.0.0',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': { name: 'vulnerable-deps', version: '1.0.0', dependencies: { lodash: '4.17.11' } },
      'node_modules/lodash': {
        version: '4.17.11',
        resolved: 'https://registry.npmjs.org/lodash/-/lodash-4.17.11.tgz',
      },
    },
  },
  null,
  2,
)}\n`;

/**
 * Files on main that each hold a made-up GitHub token only as base64, on line
 * {@link ENCODED_TOKEN_LINE}, for the Secrets scan to find. The tokens are
 * random and made here, so neither this repo nor the hosted one holds one in
 * plain text.
 */
export const ENCODED_TOKEN_SOURCE = 'fixtures/encoded-token/mirror-settings.ts';
export const ENCODED_TOKEN_TEST = 'fixtures/encoded-token/clone-login.test.ts';
export const ENCODED_TOKEN_LINE = 3;

const encodedTokenSource = () => `// Settings of the repository mirror.
export const mirrorUrl = 'https://github.com/example/mirror.git';
export const mirrorAccess = '${Buffer.from(randomGithubToken('ghp_')).toString('base64')}';
`;
const encodedTokenTest = () => `it('sends the login as a header', () => {
  const sent = headerOf(
    'Authorization: basic ${encodedGithubLogin(randomGithubToken('gho_'))}',
  );
  expect(sent).toBeTruthy();
});
`;

function git(cwd: string, args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile('git', args, { cwd, timeout: 60_000 }, (err, stdout) =>
      err ? reject(err) : resolve(stdout.trim()),
    );
    // git may exit before it reads its input; the exit code says how it went.
    child.stdin?.on('error', () => {});
    child.stdin?.end(input ?? '');
  });
}

const succeeds = (run: Promise<unknown>) =>
  run.then(
    () => true,
    () => false,
  );

/** A branch one commit ahead of the base, made without touching the working tree. */
async function createBranch(cwd: string): Promise<void> {
  const { headBranch, baseBranch, title } = FIXTURE_PULL_REQUEST;
  const ref = `refs/heads/${headBranch}`;
  if (await succeeds(git(cwd, ['rev-parse', '--verify', '--quiet', ref]))) return;
  const blob = await git(cwd, ['hash-object', '-w', '--stdin'], CHANGED_TEXT);
  // fast-import builds the commit from the base's tree, with no index involved.
  const stamp = `${Math.floor(Date.now() / 1000)} +0000`;
  await git(
    cwd,
    ['fast-import', '--quiet'],
    [
      `commit ${ref}`,
      `committer Agent Hub Dev <dev@agent-hub.invalid> ${stamp}`,
      `data ${Buffer.byteLength(title)}`,
      title,
      `from refs/heads/${baseBranch}^0`,
      `M 100644 ${blob} ${CHANGED_FILE}`,
      '',
    ].join('\n'),
  );
}

/** Commit a file on the base branch once, leaving the checkout clean. */
async function addToBase(cwd: string, file: string, text: string, message: string): Promise<void> {
  const { baseBranch } = FIXTURE_PULL_REQUEST;
  const ref = `refs/heads/${baseBranch}`;
  if (await succeeds(git(cwd, ['cat-file', '-e', `${ref}:${file}`]))) return;
  const blob = await git(cwd, ['hash-object', '-w', '--stdin'], text);
  const stamp = `${Math.floor(Date.now() / 1000)} +0000`;
  await git(
    cwd,
    ['fast-import', '--quiet'],
    [
      `commit ${ref}`,
      `committer Agent Hub Dev <dev@agent-hub.invalid> ${stamp}`,
      `data ${Buffer.byteLength(message)}`,
      message,
      `from ${ref}^0`,
      `M 100644 ${blob} ${file}`,
      '',
    ].join('\n'),
  );
  // The branch moved under a checkout that may have it checked out: put the
  // new file in the index and working tree so the checkout stays clean.
  const head = await git(cwd, ['symbolic-ref', '-q', 'HEAD']).catch(() => '');
  if (head === ref) await git(cwd, ['checkout', 'HEAD', '--', file]);
}

function expectStatus(step: string, res: HubResponse, status: number): void {
  if (res.status !== status) {
    throw new Error(
      `Preview fixture: ${step} failed with ${res.status}: ${JSON.stringify(res.body)}`,
    );
  }
}

interface HostStatus {
  enabled?: boolean;
  importState?: { status?: string; error?: string } | null;
}

/** Returns false when the project is hosted already or its checkout is not ours to change. */
export async function seedFixtureRepository(opts: {
  request: HubRequest;
  projectId: string;
  cwd: string;
  timeoutMs?: number;
  pollMs?: number;
}): Promise<boolean> {
  const { request, projectId, cwd } = opts;
  if (!existsSync(path.join(cwd, '.git'))) return false;
  const base = `/api/projects/${encodeURIComponent(projectId)}`;
  const status = async (): Promise<HostStatus> => {
    const res = await request('GET', `${base}/git-host`);
    expectStatus('reading the hosted repository', res, 200);
    return res.body as HostStatus;
  };

  if ((await status()).enabled) return false;
  if (await succeeds(git(cwd, ['remote', 'get-url', 'origin']))) return false;

  await addToBase(
    cwd,
    ENCODED_TOKEN_SOURCE,
    encodedTokenSource(),
    'Add the settings of the repository mirror',
  );
  await addToBase(cwd, ENCODED_TOKEN_TEST, encodedTokenTest(), 'Test the login of a clone');
  await addToBase(
    cwd,
    VULNERABLE_LOCKFILE,
    VULNERABLE_LOCKFILE_TEXT,
    'Add a lockfile with a known-vulnerable dependency',
  );
  await createBranch(cwd);
  await hostFixtureCheckout(opts);

  const pull = await request('POST', `${base}/pulls`, { json: FIXTURE_PULL_REQUEST });
  expectStatus('opening the pull request', pull, 201);
  return true;
}

/** Hosts a checkout that is not hosted yet, and waits until it is. */
export async function hostFixtureCheckout(opts: {
  request: HubRequest;
  projectId: string;
  timeoutMs?: number;
  pollMs?: number;
}): Promise<void> {
  const { request, projectId, timeoutMs = 120_000, pollMs = 200 } = opts;
  const base = `/api/projects/${encodeURIComponent(projectId)}`;
  const enabled = await request('POST', `${base}/git-host/enable`, { json: { importFrom: 'cwd' } });
  expectStatus('hosting the repository', enabled, 202);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await request('GET', `${base}/git-host`);
    expectStatus('reading the hosted repository', res, 200);
    const { importState } = res.body as HostStatus;
    if (importState?.status === 'ready') return;
    if (importState?.status === 'error') {
      throw new Error(`Preview fixture: hosting the repository failed: ${importState.error}`);
    }
    if (Date.now() > deadline) {
      throw new Error('Preview fixture: hosting the repository timed out');
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

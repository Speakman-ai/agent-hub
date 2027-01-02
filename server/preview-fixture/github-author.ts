/**
 * For the project setting "Commit as my GitHub account": the Admin test account
 * is connected to GitHub as {@link ADMIN_GITHUB} and has two open pull requests
 * with passed checks. The newest commit of the first is another person's; the
 * commits of the second are all Admin's. The Owner is not connected, so a merge
 * by the Owner shows whose account its commit is authored as.
 *
 * Nothing reaches GitHub: requests that carry the stand-in token are answered
 * here. Disconnecting only changes the Hub's database.
 */
import { getDb } from '../db.js';
import { githubNoreplyEmail } from '../commit-identity.js';
import { gitHostRepoPath } from '../git-host/repo-store.js';
import { upsertGithubConnection } from '../github-connections-store.js';
import { BULK_USERS } from './bulk/projects.js';
import { commit, git, openPassedPull } from './collisions.js';
import type { HubRequest } from './seed.js';

export const ADMIN_GITHUB = { id: 900_000_001, login: 'alice-gh' };
const COLLEAGUE_GITHUB = { id: 900_000_002, login: 'bob-gh' };
const STAND_IN_TOKEN = 'preview-stand-in-github';

const signature = ({ id, login }: typeof ADMIN_GITHUB) =>
  `${login} <${githubNoreplyEmail(id, login)}>`;

/** Each has files of its own, so merging one does not hold up the other. */
export const GITHUB_AUTHOR_PULLS = [
  {
    headBranch: 'docs/keyboard-tips',
    title: 'Add tips for the keyboard',
    body: 'Opened by the Admin. The newest commit is by bob-gh.',
    commits: [
      { by: ADMIN_GITHUB, message: 'Add keyboard tips', file: 'docs/tips/keyboard.md' },
      { by: COLLEAGUE_GITHUB, message: 'Add tips for the mouse', file: 'docs/tips/mouse.md' },
    ],
  },
  {
    headBranch: 'docs/label-names',
    title: 'Explain how to name labels',
    body: 'Opened by the Admin. Every commit is by alice-gh.',
    commits: [
      { by: ADMIN_GITHUB, message: 'Explain label names', file: 'docs/labels/names.md' },
      { by: ADMIN_GITHUB, message: 'Add examples of labels', file: 'docs/labels/examples.md' },
    ],
  },
];

/** Set once the pull requests exist, so a restart neither reopens nor reconnects anything. */
const SEEDED_REF = 'refs/agent-hub/preview-fixture/github-author';

let standInInstalled = false;

/** Answers GitHub requests made with the stand-in token; all others go out as before. */
function installGithubStandIn(): void {
  if (standInInstalled) return;
  standInInstalled = true;
  const overNetwork = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : null;
    const headers = new Headers(init?.headers ?? request?.headers);
    if (!headers.get('authorization')?.endsWith(` ${STAND_IN_TOKEN}`)) {
      return overNetwork(input, init);
    }
    const url = request?.url ?? String(input);
    return url === 'https://api.github.com/user'
      ? Response.json(ADMIN_GITHUB)
      : Response.json({ message: 'Not in the preview' }, { status: 404 });
  };
}

/** Needs the hosted repo and the accounts. Returns false when there is nothing to add. */
export async function seedFixtureGithubAuthor(opts: {
  request: HubRequest;
  projectId: string;
}): Promise<boolean> {
  const { request, projectId } = opts;
  installGithubStandIn();
  const host = await request('GET', `/api/projects/${encodeURIComponent(projectId)}/git-host`);
  if (!(host.body as { enabled?: boolean }).enabled) return false;
  const repo = gitHostRepoPath(projectId);
  if (await git(repo, ['for-each-ref', SEEDED_REF])) return false;

  const adminId = BULK_USERS.admin.id;
  upsertGithubConnection({
    userId: adminId,
    login: ADMIN_GITHUB.login,
    accessToken: STAND_IN_TOKEN,
    tokenExpiresAt: null,
    refreshToken: null,
    refreshExpiresAt: null,
  });

  const main = await git(repo, ['rev-parse', 'refs/heads/main']);
  for (const [i, { headBranch, title, body, commits }] of GITHUB_AUTHOR_PULLS.entries()) {
    let headSha = main;
    for (const { by, message, file } of commits) {
      const text = { [file]: `# ${message}\n` };
      const ref = `refs/heads/${headBranch}`;
      headSha = await commit(repo, ref, headSha, message, text, signature(by));
    }
    const number = await openPassedPull({
      ...{ request, projectId, headBranch, headSha, title, body },
      runId: `preview-fixture-${projectId}-github-author-${i + 1}`,
      endedAt: Date.now() - (20 - i) * 60_000,
    });
    // The fixture is signed in as the Owner, who the route names as the author.
    getDb()
      .prepare('UPDATE pull_requests SET author = ? WHERE project_id = ? AND number = ?')
      .run(adminId, projectId, number);
  }
  await git(repo, ['update-ref', SEEDED_REF, main]);
  return true;
}

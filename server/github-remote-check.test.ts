import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { projectHasGithubRemote } from './github-remote-check.js';

let cwd: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'github-remote-'));
  git('init', '--quiet');
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

describe('projectHasGithubRemote', () => {
  it('sees a plain GitHub remote, and no other', async () => {
    expect(await projectHasGithubRemote({ cwd })).toBe(false);
    git('remote', 'add', 'origin', 'https://gitlab.example.com/owner/repo.git');
    expect(await projectHasGithubRemote({ cwd })).toBe(false);
    git('remote', 'set-url', 'origin', 'git@github.com:owner/repo.git');
    expect(await projectHasGithubRemote({ cwd })).toBe(true);
  });

  it('sees a remote defined in an included file', async () => {
    writeFileSync(
      path.join(cwd, '.git', 'remotes.inc'),
      '[remote "origin"]\n\turl = https://github.com/owner/repo.git\n',
    );
    git('config', `includeIf.gitdir:${cwd}/.path`, 'remotes.inc');
    expect(await projectHasGithubRemote({ cwd })).toBe(true);
  });

  it('sees a remote rewritten to GitHub', async () => {
    git('remote', 'add', 'origin', 'work:owner/repo.git');
    expect(await projectHasGithubRemote({ cwd })).toBe(false);
    git('config', 'url.https://github.com/.insteadOf', 'work:');
    expect(await projectHasGithubRemote({ cwd })).toBe(true);
  });

  it('needs no checkout when the project says what it is', async () => {
    const missing = path.join(cwd, 'missing');
    expect(await projectHasGithubRemote({ cwd: missing, githubRepo: 'owner/repo' })).toBe(true);
    expect(await projectHasGithubRemote({ cwd: missing })).toBe(false);
  });
});

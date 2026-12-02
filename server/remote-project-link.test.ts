import { describe, it, expect } from 'vitest';
import {
  evaluateRemotes,
  githubRepoKey,
  githubRepoOfProject,
  gitRemoteKey,
  gitRemotesMatch,
  hubProjectGitUrl,
  linkSource,
  preferredGithubTransport,
  stripUserinfo,
} from './remote-project-link.js';

const expected = 'https://hub.example.com/git/acme.git';

describe('gitRemotesMatch', () => {
  it.each([
    'https://hub.example.com/git/acme.git',
    'http://hub.example.com/git/acme.git',
    'https://hub.example.com/git/acme',
    'https://hub.example.com/git/acme.git/',
    'https://HUB.Example.COM/git/acme.git',
    'https://alice@hub.example.com/git/acme.git',
    'https://alice:ahub_secret@hub.example.com/git/acme.git',
    'https://hub.example.com:443/git/acme.git',
    'http://hub.example.com:80/git/acme.git',
  ])('matches %s', (url) => {
    expect(gitRemotesMatch(url, expected)).toBe(true);
  });

  it.each([
    'https://other.example.com/git/acme.git',
    'https://hub.example.com/git/acme-two.git',
    'https://hub.example.com:8443/git/acme.git',
    'https://hub.example.com/prefix/git/acme.git',
    'https://hub.example.com/git/acme.git?x=1',
    'git@hub.example.com:git/acme.git',
    '/srv/git/acme.git',
    'not a url',
  ])('does not match %s', (url) => {
    expect(gitRemotesMatch(url, expected)).toBe(false);
  });

  it('keeps a non-default port and a path prefix in the key', () => {
    expect(gitRemoteKey('http://localhost:3051/hub/git/acme.git')).toBe(
      'localhost:3051/hub/git/acme',
    );
  });
});

describe('hubProjectGitUrl / stripUserinfo', () => {
  it('builds the plain hosted URL from a Hub base', () => {
    expect(hubProjectGitUrl('https://hub.example.com/', 'acme')).toBe(expected);
    expect(hubProjectGitUrl('https://u:p@hub.example.com/pre', 'acme')).toBe(
      'https://hub.example.com/pre/git/acme.git',
    );
  });

  it('removes credentials from a URL', () => {
    expect(stripUserinfo('https://bob:ahub_x@hub.example.com/git/a.git')).toBe(
      'https://hub.example.com/git/a.git',
    );
    expect(stripUserinfo('git@host:a.git')).toBe('git@host:a.git');
  });
});

describe('evaluateRemotes', () => {
  it('reports not a git repo', () => {
    expect(evaluateRemotes(null, [expected]).verdict).toBe('not_git_repo');
  });

  it('prefers origin when several remotes match', () => {
    const r = evaluateRemotes(
      [
        { name: 'agenthub', url: expected },
        { name: 'origin', url: 'http://hub.example.com/git/acme' },
      ],
      [expected],
    );
    expect(r).toEqual({ verdict: 'matched', matchedRemote: 'origin' });
  });

  it('matches against any candidate, such as the advertised clone URL', () => {
    const r = evaluateRemotes(
      [{ name: 'hub', url: 'https://git.example.com/git/acme.git' }],
      [expected, 'https://git.example.com/git/acme.git'],
    );
    expect(r.matchedRemote).toBe('hub');
  });

  it('reports missing when no remote points at the hosted repo', () => {
    expect(
      evaluateRemotes([{ name: 'origin', url: 'https://github.com/acme/acme.git' }], [expected])
        .verdict,
    ).toBe('missing');
  });
});

describe('GitHub remote matching', () => {
  const repo = 'https://github.com/Acme/Web.git';

  it.each([
    'https://github.com/acme/web.git',
    'https://github.com/acme/web',
    'https://github.com/ACME/WEB/',
    'http://github.com/acme/web.git',
    'https://x-access-token:ghs_secret@github.com/acme/web.git',
    'https://github.com:443/acme/web.git',
    'ssh://git@github.com/acme/web.git',
    'ssh://git@github.com:22/Acme/Web',
    'ssh://git@GitHub.com/acme/web.git/',
    'git@github.com:acme/web.git',
    'git@github.com:Acme/web',
    'github.com:acme/web.git',
  ])('matches %s', (url) => {
    expect(gitRemotesMatch(url, repo)).toBe(true);
    expect(gitRemotesMatch(repo, url)).toBe(true);
  });

  it.each([
    'https://gitlab.com/acme/web.git',
    'git@gitlab.com:acme/web.git',
    'ssh://git@gitlab.com/acme/web.git',
    'https://github.example.com/acme/web.git',
    'https://notgithub.com/acme/web.git',
    'https://github.com/acme/web-two.git',
    'https://github.com/other/web.git',
    'https://github.com/acme/web/tree/main',
    'https://github.com/acme/web.git?x=1',
    'https://github.com:8443/acme/web.git',
    'ssh://git@github.com:2222/acme/web.git',
    'git@github.com:acme.git',
    'file:///srv/github.com/acme/web.git',
    '/srv/github.com/acme/web.git',
    'not a url',
  ])('does not match %s', (url) => {
    expect(gitRemotesMatch(url, repo)).toBe(false);
  });

  it('keys the same repo in every transport the same way', () => {
    expect(githubRepoKey('git@github.com:Acme/Web.git')).toBe('acme/web');
    expect(githubRepoKey('ssh://git@github.com/acme/web')).toBe('acme/web');
    expect(githubRepoKey('https://hub.example.com/git/acme.git')).toBeNull();
  });

  it('leaves Hub matching alone: same path on GitHub is not the Hub repo', () => {
    expect(gitRemotesMatch('https://github.com/git/acme.git', expected)).toBe(false);
    expect(gitRemotesMatch(expected, 'git@github.com:git/acme.git')).toBe(false);
  });

  it('matches a GitHub candidate among remotes, preferring origin', () => {
    const r = evaluateRemotes(
      [
        { name: 'upstream', url: 'https://github.com/acme/web.git' },
        { name: 'origin', url: 'git@github.com:acme/web.git' },
      ],
      [repo],
    );
    expect(r).toEqual({ verdict: 'matched', matchedRemote: 'origin' });
  });
});

describe('githubRepoOfProject', () => {
  it('reads githubRepo first, then a github.com repoUrl', () => {
    expect(githubRepoOfProject({ githubRepo: 'acme/web' })).toEqual({ owner: 'acme', repo: 'web' });
    expect(
      githubRepoOfProject({ githubRepo: 'acme/web', repoUrl: 'https://github.com/x/y.git' }),
    ).toEqual({ owner: 'acme', repo: 'web' });
    expect(githubRepoOfProject({ repoUrl: 'https://github.com/acme/web.git' })).toEqual({
      owner: 'acme',
      repo: 'web',
    });
  });

  it('is null when neither names a GitHub repo', () => {
    expect(githubRepoOfProject({})).toBeNull();
    expect(githubRepoOfProject({ githubRepo: '', repoUrl: null })).toBeNull();
    expect(githubRepoOfProject({ githubRepo: 'not a slug' })).toBeNull();
    expect(githubRepoOfProject({ repoUrl: 'https://gitlab.com/acme/web.git' })).toBeNull();
  });
});

describe('preferredGithubTransport', () => {
  it('follows origin, then any GitHub remote, else https', () => {
    expect(preferredGithubTransport([])).toBe('https');
    expect(preferredGithubTransport([{ name: 'hub', url: 'git@gitlab.com:acme/web.git' }])).toBe(
      'https',
    );
    expect(preferredGithubTransport([{ name: 'fork', url: 'git@github.com:me/web.git' }])).toBe(
      'ssh',
    );
    expect(
      preferredGithubTransport([{ name: 'fork', url: 'ssh://git@github.com/me/web.git' }]),
    ).toBe('ssh');
    expect(
      preferredGithubTransport([
        { name: 'fork', url: 'git@github.com:me/web.git' },
        { name: 'origin', url: 'https://github.com/acme/web.git' },
      ]),
    ).toBe('https');
  });
});

describe('linkSource', () => {
  it('reads a link saved without a source as Hub-hosted', () => {
    expect(linkSource({})).toBe('hub');
    expect(linkSource({ source: 'hub' })).toBe('hub');
    expect(linkSource({ source: 'github' })).toBe('github');
  });
});

describe('stripUserinfo for ssh', () => {
  it('keeps the ssh user and drops a password', () => {
    expect(stripUserinfo('ssh://git@github.com/acme/web.git')).toBe(
      'ssh://git@github.com/acme/web.git',
    );
    expect(stripUserinfo('ssh://git:pw@github.com/acme/web.git')).toBe(
      'ssh://git@github.com/acme/web.git',
    );
  });
});

import { describe, it, expect } from 'vitest';
import {
  evaluateRemotes,
  gitRemoteKey,
  gitRemotesMatch,
  hubProjectGitUrl,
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

import { describe, expect, it, vi } from 'vitest';
import { GithubHandoffError, openGithubHandoffRepo } from './github-handoff-branch.js';

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });

function authOf(init?: RequestInit): string | null {
  return new Headers(init?.headers).get('authorization');
}

describe('openGithubHandoffRepo', () => {
  it('skips tokens GitHub refuses and keeps the first that can read the repo', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) =>
      authOf(init) === 'Bearer good'
        ? json(
            String(_url).endsWith('/branches/trunk')
              ? { name: 'trunk', commit: { sha: 'e'.repeat(40) } }
              : { default_branch: 'trunk' },
          )
        : json({ message: 'Not Found' }, 404),
    );
    const repo = await openGithubHandoffRepo({
      repo: 'acme/web',
      tokens: [async () => null, async () => 'stale', async () => 'good'],
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(repo.defaultBranch).toBe('trunk');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('passes over a token that reads the repo but not its branches', async () => {
    // A fine-grained token with Metadata read only: the repo answers, branches do not.
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      const auth = authOf(init);
      if (u.endsWith('/repos/acme/web')) return json({ default_branch: 'main' });
      if (auth === 'Bearer metadata-only') {
        return json({ message: 'Resource not accessible by personal access token' }, 403);
      }
      if (u.endsWith('/branches/main'))
        return json({ name: 'main', commit: { sha: 'c'.repeat(40) } });
      if (u.endsWith('/branches/feature')) {
        return json({ name: 'feature', commit: { sha: 'd'.repeat(40) } });
      }
      return json({}, 404);
    });
    const repo = await openGithubHandoffRepo({
      repo: 'acme/web',
      tokens: [async () => 'metadata-only', async () => 'owner'],
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(await repo.branchSha('feature')).toBe('d'.repeat(40));
    const last = fetchImpl.mock.calls[fetchImpl.mock.calls.length - 1];
    expect(authOf(last[1])).toBe('Bearer owner');
  });

  it('prefers a token that reads branches over one that gets 404 for them, and keeps 404 for a missing branch', async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith('/repos/acme/web')) return json({ default_branch: 'main' });
      if (authOf(init) === 'Bearer owner' && u.endsWith('/branches/main')) {
        return json({ name: 'main', commit: { sha: 'c'.repeat(40) } });
      }
      return json({ message: 'Not Found' }, 404);
    });
    const repo = await openGithubHandoffRepo({
      repo: 'acme/web',
      tokens: [async () => 'metadata-only', async () => 'owner'],
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(await repo.branchSha('main')).toBe('c'.repeat(40));
    expect(await repo.branchSha('gone')).toBeNull();
  });

  it('reports no access when no token works', async () => {
    const fetchImpl = vi.fn(async () => json({ message: 'Bad credentials' }, 401));
    await expect(
      openGithubHandoffRepo({
        repo: 'acme/web',
        tokens: [async () => 'a'],
        fetchImpl: fetchImpl as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: 'github_no_access', status: 403 });
  });

  it('treats a rate limit as GitHub being unavailable, not as no access', async () => {
    const fetchImpl = vi.fn(async () =>
      json({ message: 'API rate limit exceeded' }, 403, { 'x-ratelimit-remaining': '0' }),
    );
    const err = await openGithubHandoffRepo({
      repo: 'acme/web',
      tokens: [async () => 'a', async () => 'b'],
      fetchImpl: fetchImpl as typeof fetch,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GithubHandoffError);
    expect(err).toMatchObject({ code: 'github_unavailable', status: 502 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('reads a branch head, keeps slashes in the path, and ignores a renamed branch', async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.endsWith('/repos/acme/web')) return json({ default_branch: 'main' });
      if (u.endsWith('/branches/local/feature')) {
        return json({ name: 'local/feature', commit: { sha: 'a'.repeat(40) } });
      }
      if (u.endsWith('/branches/old-name')) return json({ name: 'new-name', commit: { sha: 'b' } });
      if (u.includes('/compare/main...')) return json({ ahead_by: 3, status: 'ahead' });
      return json({}, 404);
    });
    const repo = await openGithubHandoffRepo({
      repo: 'acme/web',
      tokens: [async () => 't'],
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(await repo.branchSha('local/feature')).toBe('a'.repeat(40));
    expect(await repo.branchSha('old-name')).toBeNull();
    expect(await repo.branchSha('gone')).toBeNull();
    expect(await repo.aheadBy('main', 'a'.repeat(40))).toBe(3);
  });
});

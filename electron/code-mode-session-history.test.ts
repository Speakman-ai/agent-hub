import { describe, expect, it, vi } from 'vitest';
import { createHubSessionHistoryLoader, OUTDATED_MESSAGE } from './code-mode-session-history.js';
import { parseEditorBridgeRequest } from './code-mode-editor-protocol.js';

const BASE = 'b'.repeat(40);
const HEAD = 'c'.repeat(40);
const SHA = 'd'.repeat(40);
const target = { sessionId: 's 1', hubUrl: 'https://hub.test/', projectId: 'p1' };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

function loader(routes: Record<string, Response | Error>) {
  const fetchMock = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
    const path = String(url).replace('https://hub.test/api/sessions/s%201', '');
    const answer = routes[path];
    if (!answer) throw new Error(`unexpected ${path}`);
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const load = createHubSessionHistoryLoader({
    getKey: () => 'key-1',
    fetch: fetchMock as unknown as typeof fetch,
  });
  return { load, fetchMock };
}

const changes = {
  diffBase: 'branch',
  notGitRepo: false,
  baseBranch: 'main',
  baseSha: BASE,
  headSha: HEAD,
  branch: 'feature',
  dirty: true,
  files: [{ path: 'src/a.ts', status: 'modified', additions: 2, deletions: 1, binary: false }],
  truncated: false,
  scope: 'committed',
};

describe('createHubSessionHistoryLoader', () => {
  it('reads committed changes and commits with the stored key', async () => {
    const { load, fetchMock } = loader({
      '/changes?scope=committed': json(200, changes),
      '/changes/commits': json(200, {
        baseBranch: 'main',
        baseSha: BASE,
        commits: [{ sha: HEAD, shortSha: 'ccccccc', subject: 'Add a', author: 'A', date: 'x' }],
        truncated: true,
      }),
    });
    const result = await load.history(target);
    expect(result).toEqual({
      ok: true,
      value: {
        kind: 'branch',
        changes: expect.objectContaining({ baseBranch: 'main', scope: 'committed' }),
        commits: [{ sha: HEAD, shortSha: 'ccccccc', subject: 'Add a', author: 'A', date: 'x' }],
        commitsTruncated: true,
      },
    });
    const init = fetchMock.mock.calls[0][1]!;
    expect((init.headers as Record<string, string>)['X-API-Key']).toBe('key-1');
  });

  it('refuses an answer that is not committed-only (an app too old for scope=committed)', async () => {
    const { load, fetchMock } = loader({
      '/changes?scope=committed': json(200, {
        ...changes,
        scope: undefined,
        files: [{ path: 'src/a.ts', status: 'modified', additions: 1, deletions: 0 }],
      }),
    });
    expect(await load.history(target)).toEqual({
      ok: false,
      error: 'unavailable',
      status: 502,
      message: OUTDATED_MESSAGE,
    });
    // Nothing else is read: the view shows the reason, not a mix of committed and uncommitted work.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports a work-in-place folder and a folder that is not a repository', async () => {
    const inPlace = loader({
      '/changes?scope=committed': json(200, { ...changes, diffBase: 'working-tree' }),
    });
    expect(await inPlace.load.history(target)).toEqual({ ok: true, value: { kind: 'in-place' } });
    const notGit = loader({
      '/changes?scope=committed': json(200, {
        ...changes,
        diffBase: 'working-tree',
        notGitRepo: true,
      }),
    });
    expect(await notGit.load.history(target)).toEqual({ ok: true, value: { kind: 'not-git' } });
  });

  it('reports a session with no worktree', async () => {
    const { load } = loader({
      '/changes?scope=committed': json(200, { ...changes, baseSha: null, headSha: null }),
      '/changes/commits': json(404, { error: 'Session has no worktree' }),
    });
    expect(await load.history(target)).toEqual({ ok: true, value: { kind: 'no-worktree' } });
  });

  it("passes the Hub's 503 reason through for an offline desktop-run session", async () => {
    const { load } = loader({
      '/changes?scope=committed': json(503, {
        error: 'machine_offline',
        message: 'The computer this session runs on is offline.',
      }),
    });
    expect(await load.history(target)).toEqual({
      ok: false,
      error: 'unavailable',
      status: 503,
      message: 'The computer this session runs on is offline.',
    });
  });

  it('says so when the Hub cannot be reached', async () => {
    const { load } = loader({ '/changes?scope=committed': new Error('ECONNREFUSED') });
    const result = await load.history(target);
    expect(result).toMatchObject({ ok: false, error: 'unavailable', status: 502 });
  });

  it("reads one commit's files and reports a commit that is gone", async () => {
    const { load } = loader({
      [`/changes/commits/${SHA}`]: json(200, {
        sha: SHA,
        parentSha: HEAD,
        files: [{ path: 'b.ts', oldPath: 'a.ts', status: 'renamed', additions: 0, deletions: 0 }],
        truncated: false,
      }),
      [`/changes/commits/${HEAD}`]: json(404, { error: 'commit is not part of this session' }),
    });
    expect(await load.commitFiles(target, SHA)).toEqual({
      ok: true,
      value: {
        sha: SHA,
        parentSha: HEAD,
        files: [{ path: 'b.ts', oldPath: 'a.ts', status: 'renamed', additions: 0, deletions: 0 }],
        truncated: false,
      },
    });
    expect(await load.commitFiles(target, HEAD)).toMatchObject({ ok: false, error: 'no-commit' });
  });
});

describe('session history bridge requests', () => {
  it('parses sessionHistory and sessionCommitFiles with a full sha only', () => {
    expect(parseEditorBridgeRequest({ type: 'sessionHistory' })).toEqual({
      ok: true,
      value: { type: 'sessionHistory' },
    });
    expect(parseEditorBridgeRequest({ type: 'sessionCommitFiles', sha: SHA })).toEqual({
      ok: true,
      value: { type: 'sessionCommitFiles', sha: SHA },
    });
    expect(parseEditorBridgeRequest({ type: 'sessionCommitFiles', sha: 'HEAD' }).ok).toBe(false);
    expect(parseEditorBridgeRequest({ type: 'sessionCommitFiles', sha: 'abc1234' }).ok).toBe(false);
  });
});

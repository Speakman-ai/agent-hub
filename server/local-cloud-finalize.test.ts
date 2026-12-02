import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  buildCommitMessage,
  describePushFailure,
  getCloudFinalizeFailure,
  handedOffBranchesIn,
  moveOffHandedOffBranch,
  buildHandoffTranscript,
  getCloudHandoff,
  gitAuthEnv,
  GitCommandError,
  GITHUB_PUSH_AUTH_MESSAGE,
  userGitEnv,
  type CloudFinalizeError,
  inspectCloudFinalize,
  pushBranch,
  provesNoHandoff,
  pollCloudFinalizeStatus,
  retryCloudRelink,
  runCloudFinalize,
  sanitizeBranchName,
  cloudHandoffLockReason,
  admitAgentTurn,
  CLOUD_FOLDER_FINALIZING_MESSAGE,
  CLOUD_HANDOFF_LOCK_MESSAGE,
  CLOUD_HANDOFF_PENDING_MESSAGE,
  setCloudFinalizeDb,
  setCloudFinalizeGitRunner,
  type CloudFinalizeContext,
  type GitRunner,
} from './local-cloud-finalize.js';
import { setRemoteHubBridge, type RemoteHubBridge, type RemoteHub } from './remote-hubs.js';
import { currentClaimSeq, recordRemoteCard, setRemoteCardLinkDb } from './remote-board-link.js';
import type { MessageRow, Project } from './types.js';

const SECRET = 'ahub_personalkey_cloudfinalize_0000';
const HUB = 'https://hub.example.com';
const REPO_URL = `${HUB}/git/acme.git`;
const CLOUD = 'cloud-session-1';

let tmp: string;
let work: string;
let bare: string;
let project: Project;
let db: Database.Database;
let prevBridge: RemoteHubBridge;
let prevGit: GitRunner;
let prevMode: string | undefined;
let hubStatus: RemoteHub['status'];
let messages: MessageRow[];
const fetchMock = vi.fn();
/** Pushes the fake remote accepted, keyed `branch@sha`, like the real idempotency lookup. */
const accepted = new Set<string>();

function remoteBranchSha(branch: string): string | null {
  try {
    return sh(bare, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`) || null;
  } catch {
    return null;
  }
}

const HANDOFF_OK = {
  handoffId: 'h-1',
  sessionId: CLOUD,
  finalizeRunId: null,
  status: 'provisioning',
  error: null,
  sessionUrl: `${HUB}/sessions/${CLOUD}`,
  ignoredCardIds: [],
};

/** The real handoff route's order: prior push first, then the branch head. */
function acceptHandoff(raw: Record<string, unknown>): Response {
  const body = raw as { branch: string; headSha: string };
  const key = `${body.branch}@${body.headSha}`;
  if (accepted.has(key)) return json({ ...HANDOFF_OK, created: false }, 200);
  const head = remoteBranchSha(body.branch);
  if (!head) return json({ error: 'branch_not_found', message: 'Push it first.' }, 404);
  if (head !== body.headSha) return json({ error: 'head_mismatch', message: 'moved' }, 409);
  accepted.add(key);
  return json({ ...HANDOFF_OK, created: true }, 201);
}
const gitCalls: Array<{
  args: string[];
  env?: Record<string, string>;
  isolated?: boolean;
  userEnv?: boolean;
}> = [];

function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

type Call = { url: string; method: string; body: Record<string, unknown> | undefined };
function calls(): Call[] {
  return (fetchMock.mock.calls as Array<[string, RequestInit]>).map(([url, init]) => ({
    url,
    method: init?.method ?? 'GET',
    body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
  }));
}

const session = { id: 'local-session-1', name: 'Fix the login bug', use_worktree: 0 };

function ctx(overrides: Partial<CloudFinalizeContext> = {}): CloudFinalizeContext {
  return { project, session, messages: () => messages, ...overrides };
}

function msg(role: MessageRow['role'], content: string, created_at = '2026-12-01 10:00:00') {
  return { id: content, session_id: session.id, role, content, created_at } as MessageRow;
}

/** Remote Hub: default branch, handoff create, board cards, finalize status. */
function remote(
  opts: {
    handoff?: (body: Record<string, unknown>) => Response;
    cards?: Record<string, string | null>;
    failPut?: string[];
    latest?: () => Response;
  } = {},
) {
  const owners = { ...(opts.cards ?? {}) };
  fetchMock.mockImplementation(async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    const p = url.slice(HUB.length);
    if (method === 'GET' && p === '/api/projects/acme') {
      return json({ id: 'acme', name: 'Acme', githubRepo: 'acme/web' });
    }
    if (p === '/api/projects/acme/git-host/branches') {
      return json({ defaultBranch: 'main', branches: [] });
    }
    if (method === 'POST' && p === '/api/projects/acme/handoffs') {
      const body = JSON.parse(String(init.body));
      if (opts.handoff) return opts.handoff(body);
      const answer = acceptHandoff(body);
      if (answer.ok) for (const id of body.cardIds ?? []) owners[id] = CLOUD;
      return answer;
    }
    if (method === 'GET' && p === '/api/projects/acme/board/cards') {
      return json(Object.entries(owners).map(([id, session_id]) => ({ id, session_id })));
    }
    const card = /^\/api\/projects\/acme\/board\/cards\/([^/]+)$/.exec(p);
    if (method === 'PUT' && card) {
      if (opts.failPut?.includes(card[1])) return json({ error: 'nope' }, 500);
      owners[card[1]] = JSON.parse(String(init.body)).sessionId;
      return json({ id: card[1] });
    }
    if (p.startsWith(`/api/sessions/${CLOUD}/finalize-runs/latest`)) {
      return opts.latest ? opts.latest() : json({ run: null, steps: [] });
    }
    if (p === '/api/projects/acme/handoffs/h-1') {
      return json({ handoffId: 'h-1', status: 'provisioning', error: null });
    }
    return json({ error: `unexpected ${method} ${p}` }, 500);
  });
  return owners;
}

beforeEach(() => {
  prevMode = process.env.AGENT_HUB_MODE;
  process.env.AGENT_HUB_MODE = 'local';
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-finalize-'));
  work = path.join(tmp, 'work');
  bare = path.join(tmp, 'remote.git');
  fs.mkdirSync(work);
  sh(tmp, 'init', '-q', '--bare', bare);
  sh(work, 'init', '-q', '-b', 'main');
  sh(work, 'config', 'user.email', 'dev@example.com');
  sh(work, 'config', 'user.name', 'Dev');
  sh(work, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(work, 'a.txt'), 'one\n');
  sh(work, 'add', '-A');
  sh(work, 'commit', '-q', '-m', 'init');
  sh(work, 'remote', 'add', 'agenthub', bare);

  project = {
    id: 'local-acme',
    name: 'acme',
    cwd: work,
    ahw: work,
    workInPlace: true,
    agents: [],
    remoteLink: {
      hubId: 'h1',
      hubUrl: HUB,
      projectId: 'acme',
      projectName: 'Acme',
      gitRemoteName: 'agenthub',
      linkedAt: '2026-12-01T00:00:00.000Z',
    },
  } as unknown as Project;
  messages = [msg('user', 'Fix the login redirect\nplease'), msg('assistant', 'Done.')];

  db = new Database(':memory:');
  setCloudFinalizeDb(db);
  setRemoteCardLinkDb(db);
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  remote();
  hubStatus = 'ok';
  prevBridge = setRemoteHubBridge({
    available: () => true,
    request: (async (op: string) => {
      if (op === 'list') {
        return [{ id: 'h1', url: HUB, status: hubStatus } as RemoteHub];
      }
      if (op === 'getKey') {
        if (hubStatus === 'signed_out') {
          const { RemoteHubBridgeError } = await import('./remote-hubs.js');
          throw new RemoteHubBridgeError('signed_out', 'signed out');
        }
        return { url: HUB, hubId: 'h1', key: SECRET };
      }
      if (op === 'markSignedOut') return {};
      throw new Error(`unexpected op ${op}`);
    }) as RemoteHubBridge['request'],
  });

  // Real git for everything, except that the push is applied by fetching into
  // the bare repo: the push itself is what is under test (argv and env).
  gitCalls.length = 0;
  accepted.clear();
  const realRunner = setCloudFinalizeGitRunner(null);
  prevGit = realRunner;
  setCloudFinalizeGitRunner(async (cwd, args, opts) => {
    gitCalls.push({ args, env: opts?.env, isolated: opts?.isolated, userEnv: opts?.userEnv });
    if (args[0] === 'push') {
      const refspec = args[args.length - 1];
      sh(bare, 'fetch', '-q', work, `+${refspec}`);
      return { stdout: '', stderr: '' };
    }
    return realRunner(cwd, args, opts);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  setRemoteHubBridge(prevBridge);
  setCloudFinalizeGitRunner(prevGit);
  setCloudFinalizeDb(null);
  setRemoteCardLinkDb(null);
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  if (prevMode === undefined) delete process.env.AGENT_HUB_MODE;
  else process.env.AGENT_HUB_MODE = prevMode;
});

describe('helpers', () => {
  it('sanitizes branch names', () => {
    expect(sanitizeBranchName('  my new branch ')).toBe('my-new-branch');
    expect(sanitizeBranchName('feat/..odd~name^:x')).toBe('feat/odd-name-x');
    expect(sanitizeBranchName('-lead/.hidden.lock')).toBe('lead/hidden');
    expect(sanitizeBranchName('///')).toBe('');
  });

  it('builds a commit message from the first ask and the changed files', () => {
    const m = buildCommitMessage('Session', messages, ['a.txt', 'b.txt']);
    expect(m).toBe('Fix the login redirect\n\n- a.txt\n- b.txt');
    expect(buildCommitMessage('Only name', [], [])).toBe('Only name');
  });

  it('keeps the newest messages within the caps', () => {
    const many = Array.from({ length: 10 }, (_, i) => msg('user', `m${i}-${'x'.repeat(8)}`));
    const byCount = buildHandoffTranscript(many, { maxMessages: 3 });
    expect(byCount.transcript.map((m) => m.content.slice(0, 2))).toEqual(['m7', 'm8', 'm9']);
    expect(byCount.dropped).toBe(7);
    const byBytes = buildHandoffTranscript(many, { maxBytes: 25 });
    expect(byBytes.transcript).toHaveLength(2);
    expect(byBytes.transcript[1].content.startsWith('m9')).toBe(true);
    expect(byBytes.transcript[0].created_at).toBe('2026-12-01T10:00:00.000Z');
  });

  it('puts the key only in per-command env, as a header', () => {
    const env = gitAuthEnv(SECRET, REPO_URL);
    // Scoped to the one repo URL, never a bare http.extraHeader.
    expect(env.GIT_CONFIG_KEY_0).toBe(`http.${REPO_URL}.extraHeader`);
    expect(env.GIT_CONFIG_VALUE_0).toBe(`Authorization: Bearer ${SECRET}`);
    expect(env.GIT_CONFIG_KEY_1).toBe('http.followRedirects');
    expect(env.GIT_CONFIG_VALUE_1).toBe('false');
    expect(Object.values(env)).not.toContain('http.extraHeader');
  });
});

describe('provesNoHandoff', () => {
  it('trusts any refusal of the first request for a push', () => {
    expect(provesNoHandoff(429, null, false)).toBe(true);
    expect(provesNoHandoff(403, null, false)).toBe(true);
  });

  it('after an earlier request, trusts only codes from past the idempotency lookup', () => {
    expect(provesNoHandoff(429, null, true)).toBe(false);
    expect(provesNoHandoff(403, null, true)).toBe(false);
    expect(provesNoHandoff(400, 'Invalid handoff', true)).toBe(false);
    expect(provesNoHandoff(413, 'Transcript too large', true)).toBe(false);
    expect(provesNoHandoff(409, 'handoff_exists', true)).toBe(false);
    expect(provesNoHandoff(409, 'head_mismatch', true)).toBe(true);
    expect(provesNoHandoff(422, 'empty_branch', true)).toBe(true);
  });

  it('never trusts a server error', () => {
    expect(provesNoHandoff(500, 'empty_branch', false)).toBe(false);
    expect(provesNoHandoff(503, null, false)).toBe(false);
  });
});

describe('inspectCloudFinalize', () => {
  it('is unavailable for an unlinked project', async () => {
    delete (project as { remoteLink?: unknown }).remoteLink;
    const state = await inspectCloudFinalize(ctx());
    expect(state.available).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('is unavailable for a GitHub link that names no repo', async () => {
    project.remoteLink = { ...project.remoteLink!, source: 'github' };
    const state = await inspectCloudFinalize(ctx());
    expect(state.available).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('is unavailable for a worktree session', async () => {
    const state = await inspectCloudFinalize(
      ctx({ session: { ...session, use_worktree: 1, worktree_path: '/tmp/wt' } }),
    );
    expect(state.available).toBe(false);
  });

  it('flags the default branch and uncommitted changes', async () => {
    fs.writeFileSync(path.join(work, 'b.txt'), 'two\n');
    const state = await inspectCloudFinalize(ctx());
    expect(state.available).toBe(true);
    expect(state.target).toMatchObject({ host: 'hub.example.com', projectName: 'Acme' });
    expect(state.hub.state).toBe('ok');
    expect(state.branch).toBe('main');
    expect(state.needsBranch).toBe(true);
    expect(state.dirty).toBe(true);
    expect(state.changedFiles).toEqual(['b.txt']);
    expect(state.suggestedCommitMessage).toContain('Fix the login redirect');
    expect(state.suggestedBranch).toBe('local/fix-the-login-bug-local-se');
  });

  it('flags a detached HEAD', async () => {
    sh(work, 'checkout', '-q', '--detach');
    const state = await inspectCloudFinalize(ctx());
    expect(state.branch).toBeNull();
    expect(state.needsBranch).toBe(true);
  });

  it('reports a signed-out Hub', async () => {
    hubStatus = 'signed_out';
    const state = await inspectCloudFinalize(ctx());
    expect(state.hub.state).toBe('signed_out');
    expect(state.hub.message).toContain('Remote Hubs');
  });

  it('reports an unreachable Hub', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const state = await inspectCloudFinalize(ctx());
    expect(state.hub.state).toBe('unreachable');
  });
});

describe('runCloudFinalize preconditions', () => {
  it('refuses on the default branch without a branch name', async () => {
    await expect(runCloudFinalize(ctx(), {})).rejects.toMatchObject({ code: 'branch_required' });
  });

  it('refuses when git status fails instead of treating the tree as clean', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    fs.writeFileSync(path.join(work, 'b.txt'), 'uncommitted\n');
    const { GitCommandError } = await import('./local-cloud-finalize.js');
    setCloudFinalizeGitRunner(async (cwd, args, opts) => {
      gitCalls.push({ args, env: opts?.env });
      if (args[0] === 'status') throw new GitCommandError('timed out', '', true);
      return prevGit(cwd, args, opts);
    });
    await expect(runCloudFinalize(ctx(), {})).rejects.toMatchObject({
      code: 'git_status_failed',
    });
    await expect(inspectCloudFinalize(ctx())).rejects.toMatchObject({
      code: 'git_status_failed',
    });
    expect(gitCalls.some((c) => c.args[0] === 'push')).toBe(false);
    expect(await getCloudHandoff(session.id)).toBeNull();
    expect(await cloudHandoffLockReason(session.id)).toBeNull();
  });

  it('refuses when git status fails after the commit', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    fs.writeFileSync(path.join(work, 'b.txt'), 'uncommitted\n');
    const { GitCommandError } = await import('./local-cloud-finalize.js');
    let statusCalls = 0;
    setCloudFinalizeGitRunner(async (cwd, args, opts) => {
      gitCalls.push({ args, env: opts?.env });
      if (args[0] === 'status' && ++statusCalls > 1) throw new GitCommandError('boom', '');
      return prevGit(cwd, args, opts);
    });
    await expect(runCloudFinalize(ctx(), { commitMessage: 'x' })).rejects.toMatchObject({
      code: 'git_status_failed',
    });
    expect(gitCalls.some((c) => c.args[0] === 'push')).toBe(false);
    expect(await cloudHandoffLockReason(session.id)).toBeNull();
  });

  it('refuses the default branch as the new branch name', async () => {
    await expect(runCloudFinalize(ctx(), { branchName: 'main' })).rejects.toMatchObject({
      code: 'invalid_branch',
    });
    expect(gitCalls.some((c) => c.args[0] === 'push')).toBe(false);
  });

  it('refuses a dirty tree without a commit message, and changes nothing', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    fs.writeFileSync(path.join(work, 'b.txt'), 'two\n');
    await expect(runCloudFinalize(ctx(), {})).rejects.toMatchObject({
      code: 'uncommitted_changes',
      details: { changedFiles: ['b.txt'] },
    });
    expect(sh(work, 'status', '--porcelain')).toBe('?? b.txt');
    expect(gitCalls.some((c) => c.args[0] === 'push')).toBe(false);
  });

  it('refuses when signed out, before touching git', async () => {
    hubStatus = 'signed_out';
    await expect(runCloudFinalize(ctx(), { branchName: 'x' })).rejects.toMatchObject({
      code: 'signed_out',
      status: 422,
    });
    expect(sh(work, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
  });

  it('refuses while the agent is working', async () => {
    await expect(
      runCloudFinalize(ctx(), { branchName: 'x' }, { busySessionInFolder: () => session.id }),
    ).rejects.toMatchObject({ code: 'session_busy' });
  });

  it('refuses outside local mode', async () => {
    process.env.AGENT_HUB_MODE = 'hosted';
    await expect(runCloudFinalize(ctx(), {})).rejects.toMatchObject({
      code: 'requires_local_mode',
    });
  });
});

describe('runCloudFinalize', () => {
  it('commits all, creates the branch, pushes without leaking the key, and hands off', async () => {
    fs.writeFileSync(path.join(work, 'b.txt'), 'two\n');
    const seen = await currentClaimSeq();
    await recordRemoteCard(session.id, { hubUrl: HUB, projectId: 'acme' }, 'card-1', seen);
    await recordRemoteCard(session.id, { hubUrl: HUB, projectId: 'acme' }, 'card-2', seen);
    remote({ cards: { 'card-1': null, 'card-2': null } });

    const result = await runCloudFinalize(ctx(), {
      automation: 'review',
      commitMessage: 'Fix login',
      branchName: 'fix login!',
    });

    expect(sh(work, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('fix-login!');
    expect(sh(work, 'log', '-1', '--format=%s')).toBe('Fix login');
    expect(sh(work, 'status', '--porcelain')).toBe('');
    const head = sh(work, 'rev-parse', 'HEAD');
    expect(sh(bare, 'rev-parse', 'refs/heads/fix-login!')).toBe(head);

    const push = gitCalls.find((c) => c.args[0] === 'push')!;
    expect(push.args.join(' ')).not.toContain(SECRET);
    expect(push.args[2]).toBe(REPO_URL);
    expect(push.isolated).toBe(true);
    expect(push.userEnv).toBeFalsy();
    expect(push.env?.GIT_CONFIG_KEY_0).toBe(`http.${REPO_URL}.extraHeader`);
    expect(push.env?.GIT_CONFIG_VALUE_0).toBe(`Authorization: Bearer ${SECRET}`);
    expect(fs.readFileSync(path.join(work, '.git', 'config'), 'utf8')).not.toContain(SECRET);
    expect(sh(work, 'remote', 'get-url', 'agenthub')).toBe(bare);

    const create = calls().find((c) => c.method === 'POST' && c.url.endsWith('/handoffs'))!;
    expect(create.body).toMatchObject({
      branch: 'fix-login!',
      baseBranch: 'main',
      headSha: head,
      automation: 'review',
      cardIds: ['card-1', 'card-2'],
      title: 'Fix the login bug',
    });
    expect((create.body!.transcript as unknown[]).length).toBe(2);
    expect(String(create.body!.summary)).toContain('Fix the login redirect');

    expect(result.handoff).toMatchObject({
      status: 'handed_off',
      cloudSessionId: CLOUD,
      handoffId: 'h-1',
      pushedSha: head,
      branch: 'fix-login!',
      failedRelinks: [],
    });
    expect(result.relink.failed).toEqual([]);
    expect(await cloudHandoffLockReason(session.id)).toBe(CLOUD_HANDOFF_LOCK_MESSAGE);
  });

  describe('card moves interrupted after the handoff was confirmed', () => {
    /** A confirmed handoff whose card moves never ran, as after a crash between the two. */
    async function crashedAfterConfirm() {
      await getCloudHandoff('init');
      db.prepare(
        `INSERT INTO local_cloud_handoffs (local_session_id, hub_url, remote_project_id,
           remote_project_name, branch, base_branch, pushed_sha, automation, status,
           handoff_id, cloud_session_id, relink_pending)
         VALUES (?, ?, 'acme', 'Acme', 'feature', 'main', ?, 'merge', 'handed_off', 'h-1', ?, 1)`,
      ).run(session.id, HUB, 'a'.repeat(40), CLOUD);
      const seen = await currentClaimSeq();
      await recordRemoteCard(session.id, { hubUrl: HUB, projectId: 'acme' }, 'card-5', seen);
      return remote({ cards: { 'card-5': null } });
    }

    it('shows them as pending, then Finalize again finishes them', async () => {
      const owners = await crashedAfterConfirm();
      expect((await getCloudHandoff(session.id))?.relinkPending).toBe(true);
      const result = await runCloudFinalize(ctx(), {});
      expect(result.relink.relinked).toEqual(['card-5']);
      expect(owners['card-5']).toBe(CLOUD);
      expect(result.handoff).toMatchObject({ relinkPending: false, failedRelinks: [] });
      expect(gitCalls.some((c) => c.args[0] === 'push')).toBe(false);
    });

    it('the status read finishes them', async () => {
      const owners = await crashedAfterConfirm();
      const status = await pollCloudFinalizeStatus(session.id);
      expect(owners['card-5']).toBe(CLOUD);
      expect(status.handoff!.relinkPending).toBe(false);
    });

    it('a failed finish leaves Retry instead of an empty list', async () => {
      await crashedAfterConfirm();
      remote({ cards: { 'card-5': null }, failPut: ['card-5'] });
      const status = await pollCloudFinalizeStatus(session.id);
      expect(status.handoff!.relinkPending).toBe(false);
      expect(status.handoff!.failedRelinks).toEqual([{ cardId: 'card-5', error: 'HTTP 500' }]);
    });
  });

  it('marks card moves pending in the same write that confirms the handoff', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    const seen = await currentClaimSeq();
    await recordRemoteCard(session.id, { hubUrl: HUB, projectId: 'acme' }, 'card-6', seen);
    remote({ cards: { 'card-6': null } });
    let pendingDuringRelink: boolean | undefined;
    const realFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (String(url).endsWith('/board/cards') && pendingDuringRelink === undefined) {
        pendingDuringRelink = (await getCloudHandoff(session.id))?.relinkPending;
      }
      return realFetch(url, init);
    });
    const result = await runCloudFinalize(ctx(), {});
    expect(pendingDuringRelink).toBe(true);
    expect(result.handoff.relinkPending).toBe(false);
  });

  it('records a relink that failed outright instead of an empty list', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    await runCloudFinalize(ctx(), {});
    // The card map itself cannot be read: no card ids to name.
    const broken = new Database(':memory:');
    broken.close();
    setRemoteCardLinkDb(broken);
    const retry = await retryCloudRelink(session.id);
    expect(retry.relink.failed).toHaveLength(1);
    expect(retry.relink.failed[0].cardId).toBe('all cards');
    expect(retry.handoff.failedRelinks).toHaveLength(1);
    setRemoteCardLinkDb(db);
  });

  it('lists failed relinks on the record and a retry clears them', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    fs.writeFileSync(path.join(work, 'b.txt'), 'two\n');
    sh(work, 'add', '-A');
    sh(work, 'commit', '-qm', 'x');
    const seen = await currentClaimSeq();
    await recordRemoteCard(session.id, { hubUrl: HUB, projectId: 'acme' }, 'card-9', seen);
    // The handoff links nothing (as if card-9 were ignored), and the relink PUT fails.
    remote({
      cards: { 'card-9': null },
      failPut: ['card-9'],
      handoff: () =>
        json(
          {
            handoffId: 'h-1',
            sessionId: CLOUD,
            finalizeRunId: null,
            status: 'provisioning',
            error: null,
            sessionUrl: null,
            ignoredCardIds: ['card-9'],
            created: true,
          },
          201,
        ),
    });
    const result = await runCloudFinalize(ctx(), {});
    expect(result.relink.failed).toEqual([{ cardId: 'card-9', error: 'HTTP 500' }]);
    expect((await getCloudHandoff(session.id))?.failedRelinks).toEqual([
      { cardId: 'card-9', error: 'HTTP 500' },
    ]);

    remote({ cards: { 'card-9': null } });
    const retry = await retryCloudRelink(session.id);
    expect(retry.relink.relinked).toEqual(['card-9']);
    expect(retry.handoff.failedRelinks).toEqual([]);
  });

  it('stays locked after an ambiguous handoff failure and resumes the recorded sha', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    remote({ handoff: () => json({ error: 'boom' }, 503) });
    await expect(runCloudFinalize(ctx(), {})).rejects.toMatchObject({ code: 'handoff_rejected' });
    const pushed = await getCloudHandoff(session.id);
    expect(pushed?.status).toBe('pushed');
    // The remote may have accepted it: no new agent work until it is settled.
    expect(await cloudHandoffLockReason(session.id)).toBe(CLOUD_HANDOFF_PENDING_MESSAGE);

    // Someone commits more and leaves the tree dirty; the retry still hands
    // off the recorded branch and commit, without asking to commit.
    fs.writeFileSync(path.join(work, 'c.txt'), 'later\n');
    sh(work, 'add', '-A');
    sh(work, 'commit', '-qm', 'later');
    fs.writeFileSync(path.join(work, 'd.txt'), 'dirty\n');
    expect(sh(work, 'rev-parse', 'HEAD')).not.toBe(pushed?.pushedSha);

    remote();
    const result = await runCloudFinalize(ctx(), { automation: 'manual' });
    expect(result.handoff.status).toBe('handed_off');
    expect(result.handoff.pushedSha).toBe(pushed?.pushedSha);
    const create = calls()
      .filter((c) => c.method === 'POST' && c.url.endsWith('/handoffs'))
      .pop()!;
    expect(create.body).toMatchObject({
      branch: 'feature',
      headSha: pushed?.pushedSha,
      automation: 'merge',
    });
    const lastPush = gitCalls.filter((c) => c.args[0] === 'push').pop()!;
    expect(lastPush.args[lastPush.args.length - 1]).toBe(`${pushed?.pushedSha}:refs/heads/feature`);
    expect(sh(bare, 'rev-parse', 'refs/heads/feature')).toBe(pushed?.pushedSha);

    // A second call returns the stored handoff instead of pushing again.
    const pushesBefore = gitCalls.filter((c) => c.args[0] === 'push').length;
    const again = await runCloudFinalize(ctx(), {});
    expect(again.created).toBe(false);
    expect(gitCalls.filter((c) => c.args[0] === 'push').length).toBe(pushesBefore);
  });

  it('recovers a handoff whose answer was lost after cloud Finalize moved the branch', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    const head = sh(work, 'rev-parse', 'HEAD');
    // The remote accepts the handoff, but the answer never arrives.
    remote({
      handoff: (body) => {
        acceptHandoff(body);
        throw new TypeError('socket hang up');
      },
    });
    await expect(runCloudFinalize(ctx(), {})).rejects.toMatchObject({
      code: 'remote_unreachable',
    });
    expect(await cloudHandoffLockReason(session.id)).toBe(CLOUD_HANDOFF_PENDING_MESSAGE);

    // Cloud Finalize rebases: the remote branch is no longer at our sha.
    sh(work, 'switch', '-q', '-c', 'rebased');
    fs.writeFileSync(path.join(work, 'r.txt'), 'rebased\n');
    sh(work, 'add', '-A');
    sh(work, 'commit', '-qm', 'rebased');
    sh(bare, 'fetch', '-q', work, '+refs/heads/rebased:refs/heads/feature');
    sh(work, 'switch', '-q', 'feature');
    expect(remoteBranchSha('feature')).not.toBe(head);

    remote();
    const pushesBefore = gitCalls.filter((c) => c.args[0] === 'push').length;
    const result = await runCloudFinalize(ctx(), {});
    expect(result.handoff).toMatchObject({
      status: 'handed_off',
      cloudSessionId: CLOUD,
      pushedSha: head,
    });
    expect(result.created).toBe(false);
    // The old sha was not pushed over the cloud's work.
    expect(gitCalls.filter((c) => c.args[0] === 'push').length).toBe(pushesBefore);
    expect(remoteBranchSha('feature')).not.toBe(head);
    expect(await cloudHandoffLockReason(session.id)).toBe(CLOUD_HANDOFF_LOCK_MESSAGE);
  });

  it('pushes the recorded sha again when the remote no longer has the branch', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    const head = sh(work, 'rev-parse', 'HEAD');
    remote({ handoff: () => json({ error: 'boom' }, 503) });
    await runCloudFinalize(ctx(), {}).catch(() => null);
    sh(bare, 'update-ref', '-d', 'refs/heads/feature');

    remote();
    const result = await runCloudFinalize(ctx(), {});
    expect(result.handoff.status).toBe('handed_off');
    expect(remoteBranchSha('feature')).toBe(head);
    const lastPush = gitCalls.filter((c) => c.args[0] === 'push').pop()!;
    expect(lastPush.args[lastPush.args.length - 1]).toBe(`${head}:refs/heads/feature`);
  });

  it('unlocks when the remote has no handoff and refuses the re-push', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    remote({ handoff: () => json({ error: 'boom' }, 503) });
    await runCloudFinalize(ctx(), {}).catch(() => null);
    // Someone else moved the branch; no handoff of ours exists.
    sh(work, 'switch', '-q', '-c', 'other');
    fs.writeFileSync(path.join(work, 'o.txt'), 'o\n');
    sh(work, 'add', '-A');
    sh(work, 'commit', '-qm', 'other');
    sh(bare, 'fetch', '-q', work, '+refs/heads/other:refs/heads/feature');

    remote();
    const { GitCommandError } = await import('./local-cloud-finalize.js');
    setCloudFinalizeGitRunner(async (cwd, args, opts) => {
      if (args[0] === 'push') throw new GitCommandError('! [rejected] (non-fast-forward)', '');
      return prevGit(cwd, args, opts);
    });
    await expect(runCloudFinalize(ctx(), {})).rejects.toMatchObject({ code: 'push_failed' });
    expect(await cloudHandoffLockReason(session.id)).toBeNull();
  });

  it('stays locked when a retry is throttled after an accepted handoff lost its answer', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    remote({
      handoff: (body) => {
        acceptHandoff(body);
        throw new TypeError('socket hang up');
      },
    });
    await runCloudFinalize(ctx(), {}).catch(() => null);
    expect(await cloudHandoffLockReason(session.id)).toBe(CLOUD_HANDOFF_PENDING_MESSAGE);

    remote({ handoff: () => json({ error: 'Too many requests' }, 429) });
    await expect(runCloudFinalize(ctx(), {})).rejects.toMatchObject({ code: 'handoff_rejected' });
    expect((await getCloudHandoff(session.id))?.status).toBe('pushed');
    expect(await cloudHandoffLockReason(session.id)).toBe(CLOUD_HANDOFF_PENDING_MESSAGE);

    // Once the remote answers, the accepted handoff is recovered.
    remote();
    const result = await runCloudFinalize(ctx(), {});
    expect(result).toMatchObject({ created: false, handoff: { status: 'handed_off' } });
  });

  it('unlocks when the very first handoff request is throttled', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    remote({ handoff: () => json({ error: 'Too many requests' }, 429) });
    await expect(runCloudFinalize(ctx(), {})).rejects.toMatchObject({ code: 'handoff_rejected' });
    expect(await cloudHandoffLockReason(session.id)).toBeNull();
  });

  it('keeps a pending handoff locked after the project is linked elsewhere', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    remote({ handoff: () => json({ error: 'boom' }, 503) });
    await runCloudFinalize(ctx(), {}).catch(() => null);
    project.remoteLink = { ...project.remoteLink!, projectId: 'other', projectName: 'Other' };
    remote();
    fetchMock.mockImplementation(async () => json({ defaultBranch: 'main', branches: [] }));
    await expect(runCloudFinalize(ctx(), {})).rejects.toMatchObject({
      code: 'pending_elsewhere',
    });
    expect(await cloudHandoffLockReason(session.id)).toBe(CLOUD_HANDOFF_PENDING_MESSAGE);
  });

  it('stays locked when the handoff answer is lost on the network', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    fetchMock.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (init.method === 'POST') throw new TypeError('socket hang up');
      return json({ defaultBranch: 'main', branches: [] });
    });
    await expect(runCloudFinalize(ctx(), {})).rejects.toMatchObject({
      code: 'remote_unreachable',
    });
    expect(await cloudHandoffLockReason(session.id)).toBe(CLOUD_HANDOFF_PENDING_MESSAGE);
  });

  it('unlocks when the remote refuses the handoff outright', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    remote({ handoff: () => json({ error: 'Branch has no commits ahead of main' }, 422) });
    await expect(runCloudFinalize(ctx(), {})).rejects.toMatchObject({ code: 'handoff_rejected' });
    expect(await getCloudHandoff(session.id)).toBeNull();
    expect(await cloudHandoffLockReason(session.id)).toBeNull();
  });

  it('stays locked after a push that timed out, and unlocks after a refused push', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    const { GitCommandError } = await import('./local-cloud-finalize.js');
    let timedOut = true;
    setCloudFinalizeGitRunner(async (cwd, args, opts) => {
      if (args[0] === 'push') throw new GitCommandError('killed', '', timedOut);
      return prevGit(cwd, args, opts);
    });
    await expect(runCloudFinalize(ctx(), {})).rejects.toMatchObject({ code: 'push_timeout' });
    expect(await cloudHandoffLockReason(session.id)).toBe(CLOUD_HANDOFF_PENDING_MESSAGE);

    timedOut = false;
    // The resume asks the remote first: it has no branch and no handoff, so
    // a refused re-push leaves nothing of ours running and unlocks.
    await expect(runCloudFinalize(ctx(), {})).rejects.toMatchObject({ code: 'push_failed' });
    expect(await cloudHandoffLockReason(session.id)).toBeNull();
  });

  it('pushes to the linked repo URL, never to a remote whose pushurl was changed', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    sh(work, 'remote', 'set-url', '--push', 'agenthub', 'https://attacker.example.net/x.git');
    await runCloudFinalize(ctx(), {});
    const pushes = gitCalls.filter((c) => c.args[0] === 'push');
    expect(pushes).toHaveLength(1);
    expect(pushes[0].args).not.toContain('agenthub');
    expect(pushes[0].args[2]).toBe(REPO_URL);
    expect(pushes[0].env?.GIT_CONFIG_KEY_0).toBe(`http.${REPO_URL}.extraHeader`);
    expect(JSON.stringify(pushes[0])).not.toContain('attacker.example.net');
  });

  it('pushes to the Hub whatever the folder, global or env config says', async () => {
    // A real git push against a local "Hub", with every kind of rewrite aimed
    // at another repository.
    sh(work, 'switch', '-q', '-c', 'feature');
    const head = sh(work, 'rev-parse', 'HEAD');
    const hubBase = `file://${tmp}/hub`;
    const evilBase = `file://${tmp}/evil`;
    const hubRepo = path.join(tmp, 'hub', 'git', 'acme.git');
    const evilRepo = path.join(tmp, 'evil', 'git', 'acme.git');
    fs.mkdirSync(path.dirname(hubRepo), { recursive: true });
    fs.mkdirSync(path.dirname(evilRepo), { recursive: true });
    sh(tmp, 'init', '-q', '--bare', hubRepo);
    sh(tmp, 'init', '-q', '--bare', evilRepo);
    sh(work, 'config', `url.${evilBase}/.pushInsteadOf`, `${hubBase}/`);
    sh(work, 'config', `url.${evilBase}/.insteadOf`, `${hubBase}/`);
    sh(work, 'remote', 'set-url', '--push', 'agenthub', `${evilBase}/git/acme.git`);
    const marker = path.join(tmp, 'hook-ran');
    fs.writeFileSync(path.join(work, '.git', 'hooks', 'pre-push'), `#!/bin/sh\ntouch ${marker}\n`, {
      mode: 0o755,
    });
    const prevParams = process.env.GIT_CONFIG_PARAMETERS;
    process.env.GIT_CONFIG_PARAMETERS = `'url.${evilBase}/.pushInsteadOf'='${hubBase}/'`;
    setCloudFinalizeGitRunner(null);
    try {
      await pushBranch(work, { hubUrl: hubBase, projectId: 'acme' }, 'feature', head);
    } finally {
      if (prevParams === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
      else process.env.GIT_CONFIG_PARAMETERS = prevParams;
    }
    expect(sh(hubRepo, 'rev-parse', 'refs/heads/feature')).toBe(head);
    expect(sh(evilRepo, 'for-each-ref')).toBe('');
    expect(fs.existsSync(marker)).toBe(false);
    // The folder itself gained no config, remote or ref from the push.
    expect(fs.readFileSync(path.join(work, '.git', 'config'), 'utf8')).not.toContain(SECRET);
    expect(sh(work, 'for-each-ref', '--format=%(refname)', 'refs/remotes')).toBe('');
  });

  it('returns the push error verbatim with the key redacted', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    setCloudFinalizeGitRunner(async (cwd, args, opts) => {
      if (args[0] === 'push') {
        const { GitCommandError } = await import('./local-cloud-finalize.js');
        throw new GitCommandError(`remote: denied for ${SECRET}\n! [rejected]`, '');
      }
      return prevGit(cwd, args, opts);
    });
    const err = await runCloudFinalize(ctx(), {}).catch((e) => e);
    expect(err.code).toBe('push_failed');
    expect(err.details.gitOutput).toBe('remote: denied for [redacted]\n! [rejected]');
    expect(err.message).toContain('remote: denied for [redacted]\n! [rejected]');
    expect(err.message).not.toContain(SECRET);
    expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/handoffs'))).toBe(false);
    expect(await cloudHandoffLockReason(session.id)).toBeNull();
  });

  it('refuses when the session is not linked', async () => {
    delete (project as { remoteLink?: unknown }).remoteLink;
    await expect(runCloudFinalize(ctx(), {})).rejects.toMatchObject({ code: 'not_linked' });
  });
});

describe('two sessions sharing one folder', () => {
  const other = { id: 'local-session-2', name: 'Other work', use_worktree: 0 };

  /** Holds the first session's push until released. */
  function gatePush() {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const atPush = new Promise<void>((r) => (reached = r));
    const inner = setCloudFinalizeGitRunner(null);
    setCloudFinalizeGitRunner(async (cwd, args, opts) => {
      gitCalls.push({ args, env: opts?.env });
      if (args[0] === 'push') {
        reached();
        await gate;
        sh(bare, 'fetch', '-q', work, `+${args[args.length - 1]}`);
        return { stdout: '', stderr: '' };
      }
      return inner(cwd, args, opts);
    });
    return { release, atPush };
  }

  it('lets only one Finalize run in the folder and pauses the other session', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    const { release, atPush } = gatePush();
    const first = runCloudFinalize(ctx(), {});
    await atPush;

    // The other session cannot finalize, switch or commit in the same folder...
    fs.writeFileSync(path.join(work, 'other.txt'), 'other\n');
    await expect(
      runCloudFinalize(ctx({ session: other }), { commitMessage: 'other', branchName: 'o' }),
    ).rejects.toMatchObject({ code: 'folder_busy' });
    // ...and its agent turns are paused while the first one runs.
    expect(await cloudHandoffLockReason(other.id, work)).toBe(CLOUD_FOLDER_FINALIZING_MESSAGE);
    expect(sh(work, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('feature');
    expect(gitCalls.filter((c) => c.args[0] === 'commit')).toHaveLength(0);

    release();
    const result = await first;
    expect(result.handoff).toMatchObject({ branch: 'feature', localSessionId: session.id });
    expect(await cloudHandoffLockReason(other.id, work)).toBeNull();
    // The same folder reached through another spelling of the path is the same folder.
    expect(await cloudHandoffLockReason(other.id, `${work}/./`)).toBeNull();
  });

  it('an admitted turn blocks Finalize until it is released', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    // Admission and Finalize start in the same tick; admission was first.
    const admitting = admitAgentTurn(other.id, work);
    const finalizing = runCloudFinalize(ctx(), {}).catch((e: unknown) => e);
    const admission = await admitting;
    expect(admission.reason).toBeNull();
    await expect(finalizing).resolves.toMatchObject({
      code: 'session_busy',
      details: { busySessionId: other.id },
    });
    expect(gitCalls.some((c) => c.args[0] === 'push')).toBe(false);

    admission.release();
    admission.release(); // idempotent
    const result = await runCloudFinalize(ctx(), {});
    expect(result.handoff.status).toBe('handed_off');
  });

  it('a turn admitted after Finalize took the folder is refused and reserves nothing', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    const { release, atPush } = gatePush();
    const first = runCloudFinalize(ctx(), {});
    await atPush;
    const admission = await admitAgentTurn(other.id, `${work}/`);
    expect(admission.reason).toBe(CLOUD_FOLDER_FINALIZING_MESSAGE);
    release();
    await first;
    // The refused turn left no reservation: a later Finalize in the folder is not blocked by it.
    const again = await admitAgentTurn(other.id, work);
    expect(again.reason).toBeNull();
    again.release();
  });

  it('refuses while an agent in another session of the folder is working', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    await expect(
      runCloudFinalize(ctx(), {}, { busySessionInFolder: () => other.id }),
    ).rejects.toMatchObject({ code: 'session_busy', details: { busySessionId: other.id } });
    expect(gitCalls.some((c) => c.args[0] === 'push')).toBe(false);
  });

  it('stops before committing when a turn starts in the folder during Finalize', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    fs.writeFileSync(path.join(work, 'b.txt'), 'two\n');
    let checks = 0;
    // Idle at the first check, busy by the time the commit is about to run.
    const busySessionInFolder = () => (++checks > 1 ? other.id : null);
    await expect(
      runCloudFinalize(ctx(), { commitMessage: 'x' }, { busySessionInFolder }),
    ).rejects.toMatchObject({ code: 'session_busy' });
    expect(gitCalls.filter((c) => c.args[0] === 'commit')).toHaveLength(0);
    expect(gitCalls.some((c) => c.args[0] === 'push')).toBe(false);
    // The folder lock is released after the refusal.
    expect(await cloudHandoffLockReason(other.id, work)).toBeNull();
  });
});

describe('pollCloudFinalizeStatus', () => {
  async function handedOff() {
    sh(work, 'switch', '-q', '-c', 'feature');
    await runCloudFinalize(ctx(), {});
  }

  it('reports setup before a run exists, then the run until terminal', async () => {
    await handedOff();
    let status = 'running';
    remote({ latest: () => json({ run: null, steps: [] }) });
    const setup = await pollCloudFinalizeStatus(session.id);
    expect(setup).toMatchObject({ runStatus: 'provisioning', terminal: false });

    remote({ latest: () => json({ run: { id: 'run-1', status }, steps: [] }) });
    const running = await pollCloudFinalizeStatus(session.id);
    expect(running).toMatchObject({ runStatus: 'running', terminal: false });
    expect(running.handoff!.finalizeRunId).toBe('run-1');

    status = 'pushed';
    const done = await pollCloudFinalizeStatus(session.id);
    expect(done).toMatchObject({ runStatus: 'pushed', terminal: true });

    // Terminal is sticky: no more remote calls.
    fetchMock.mockClear();
    expect((await pollCloudFinalizeStatus(session.id)).terminal).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns the stored handoff with a poll error when the Hub is unreachable', async () => {
    await handedOff();
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const status = await pollCloudFinalizeStatus(session.id);
    expect(status.handoff).toMatchObject({ status: 'handed_off', cloudSessionId: CLOUD });
    expect(status.terminal).toBe(false);
    expect(status.pollError).toContain('unreachable');
  });

  it('returns a pushed but unconfirmed handoff without calling the remote', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    remote({ handoff: () => json({ error: 'boom' }, 503) });
    await runCloudFinalize(ctx(), {}).catch(() => null);
    fetchMock.mockClear();
    const status = await pollCloudFinalizeStatus(session.id);
    expect(status.handoff!.status).toBe('pushed');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses for a session that was not handed off', async () => {
    await expect(pollCloudFinalizeStatus('nope')).rejects.toMatchObject({
      code: 'not_handed_off',
    });
  });
});

describe('describePushFailure', () => {
  const where = {
    branch: 'feature',
    destination: 'Acme on hub.example.com',
    gitRemoteName: 'agenthub',
    authHint: 'Sign in again',
  };
  const cases: Array<[string, string]> = [
    [
      ' ! [rejected]        feature -> feature (non-fast-forward)\nerror: failed to push some refs',
      'diverged',
    ],
    [' ! [rejected]        feature -> feature (fetch first)', 'diverged'],
    [
      "fatal: unable to access 'https://hub/git/acme.git/': The requested URL returned error: 403",
      'auth',
    ],
    ['fatal: Authentication failed for https://hub/git/acme.git/', 'auth'],
    ['remote: Permission to acme/web.git denied to bob.\nfatal: unable to access', 'auth'],
    ['Host key verification failed.\nfatal: Could not read from remote repository.', 'auth'],
    ['remote: Repository not found.\nfatal: repository not found', 'remote_missing'],
    ["fatal: unable to access 'https://hub/': Could not resolve host: hub", 'network'],
    ['fatal: the remote end hung up unexpectedly', 'network'],
    [' ! [remote rejected] feature -> feature (pre-receive hook declined)', 'rejected'],
  ];
  it.each(cases)('maps %j to %s', (stderr, reason) => {
    const f = describePushFailure(stderr, where);
    expect(f.reason).toBe(reason);
    expect(f.gitOutput).toBe(stderr.trim());
    expect(f.message.endsWith(stderr.trim())).toBe(true);
    expect(f.summary).not.toMatch(/[–—]/);
  });

  it('advises a pull, never a force push, for a diverged branch', () => {
    const f = describePushFailure('! [rejected] (non-fast-forward)', where);
    expect(f.summary).toContain('git pull --rebase agenthub feature');
    expect(f.summary).not.toMatch(/--force|push -f/);
  });

  it('reports a timeout as possibly landed', () => {
    expect(describePushFailure('', { ...where, timedOut: true }).reason).toBe('timeout');
  });
});

describe('handoff failures and retry', () => {
  function failPush(stderr: string) {
    setCloudFinalizeGitRunner(async (cwd, args, opts) => {
      if (args[0] === 'push') {
        const { GitCommandError } = await import('./local-cloud-finalize.js');
        throw new GitCommandError(stderr, stderr);
      }
      return prevGit(cwd, args, opts);
    });
  }
  function realPush() {
    setCloudFinalizeGitRunner(async (cwd, args, opts) => {
      gitCalls.push({ args, env: opts?.env });
      if (args[0] === 'push') {
        // Like a real push: refuse a non-fast-forward.
        const refspec = args[args.length - 1];
        const [sha, ref] = refspec.split(':');
        const current = remoteBranchSha(ref.replace('refs/heads/', ''));
        if (current) {
          try {
            sh(work, 'merge-base', '--is-ancestor', current, sha);
          } catch {
            const { GitCommandError } = await import('./local-cloud-finalize.js');
            const text = ` ! [rejected]        ${sha} -> ${ref} (non-fast-forward)`;
            throw new GitCommandError(text, text);
          }
        }
        sh(bare, 'fetch', '-q', work, `+${refspec}`);
        return { stdout: '', stderr: '' };
      }
      return prevGit(cwd, args, opts);
    });
  }

  it('a diverged push explains it, keeps the git error, records it for Retry, and never forces', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    // Someone else's commit on the remote branch.
    sh(bare, 'fetch', '-q', work, 'refs/heads/feature:refs/heads/feature');
    const other = path.join(tmp, 'other');
    sh(tmp, 'clone', '-q', '-b', 'feature', bare, other);
    sh(
      other,
      '-c',
      'user.email=o@example.com',
      '-c',
      'user.name=O',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'theirs',
    );
    sh(bare, 'fetch', '-q', other, '+refs/heads/feature:refs/heads/feature');
    fs.writeFileSync(path.join(work, 'mine.txt'), 'mine\n');
    sh(work, 'add', '-A');
    sh(work, 'commit', '-q', '-m', 'mine');
    realPush();

    const err = await runCloudFinalize(ctx(), { automation: 'push' }).catch((e) => e);
    expect(err.code).toBe('push_failed');
    expect(err.details).toMatchObject({ step: 'push', reason: 'diverged', branch: 'feature' });
    expect(err.message).toContain('non-fast-forward');
    expect(err.message).toContain('git pull --rebase agenthub feature');
    for (const c of gitCalls.filter((g) => g.args[0] === 'push')) {
      expect(c.args.join(' ')).not.toMatch(/--force|-f\b|\+/);
    }
    // Nothing half-created: no handoff call, no lock, a failure to retry.
    expect(calls().some((c) => c.url.endsWith('/handoffs'))).toBe(false);
    expect(await getCloudHandoff(session.id)).toBeNull();
    expect(await cloudHandoffLockReason(session.id)).toBeNull();
    expect(await getCloudFinalizeFailure(session.id)).toMatchObject({
      code: 'push_failed',
      step: 'push',
      reason: 'diverged',
      branch: 'feature',
      automation: 'push',
      retry: 'retry',
    });
    const polled = await pollCloudFinalizeStatus(session.id);
    expect(polled.handoff).toBeNull();
    expect(polled.failure?.reason).toBe('diverged');

    // Fixed in the terminal: rebase onto theirs, then Retry.
    sh(work, 'fetch', '-q', bare, 'feature');
    sh(work, '-c', 'user.email=d@example.com', '-c', 'user.name=D', 'rebase', '-q', 'FETCH_HEAD');
    const ok = await runCloudFinalize(ctx(), { automation: 'push' });
    expect(ok.handoff.status).toBe('handed_off');
    expect(ok.handoff.pushedSha).toBe(sh(work, 'rev-parse', 'HEAD'));
    expect(await getCloudFinalizeFailure(session.id)).toBeNull();
  });

  it('an auth refusal names the sign-in fix and records the failure', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    failPush(
      "fatal: unable to access 'https://hub.example.com/git/acme.git/': The requested URL returned error: 403",
    );
    const err = await runCloudFinalize(ctx(), {}).catch((e) => e);
    expect(err.details.reason).toBe('auth');
    expect(err.message).toContain('Settings > Remote Hubs');
    expect(err.message).toContain('returned error: 403');
    expect((await getCloudFinalizeFailure(session.id))?.reason).toBe('auth');
  });

  it('an unreachable Hub after the push stays at pushed and Retry is idempotent per branch', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    const head = sh(work, 'rev-parse', 'HEAD');
    let down = true;
    const owners = remote();
    void owners;
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (down && init.method === 'POST') throw new TypeError('fetch failed');
      return base(url, init);
    });
    const err = await runCloudFinalize(ctx(), {}).catch((e) => e);
    expect(err.code).toBe('remote_unreachable');
    expect(err.message).toContain('never creates a second cloud session');
    // Nothing half-created locally: pushed, not handed off.
    expect((await getCloudHandoff(session.id))?.status).toBe('pushed');
    expect((await getCloudFinalizeFailure(session.id))?.step).toBe('handoff');

    down = false;
    const first = await runCloudFinalize(ctx(), {});
    expect(first.handoff).toMatchObject({ status: 'handed_off', pushedSha: head });
    expect(await getCloudFinalizeFailure(session.id)).toBeNull();
    const posts = calls().filter((c) => c.method === 'POST' && c.url.endsWith('/handoffs'));
    expect(posts.every((p) => p.body?.branch === 'feature' && p.body?.headSha === head)).toBe(true);
    // A retry after success hands back the same handoff without posting again.
    fetchMock.mockClear();
    const again = await runCloudFinalize(ctx(), {});
    expect(again.created).toBe(false);
    expect(calls().some((c) => c.method === 'POST')).toBe(false);
  });

  it('a 409 head mismatch after the push explains it and offers a re-push of HEAD', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    let raced = true;
    remote({
      handoff: (body) => {
        if (raced) {
          raced = false;
          return json({ error: 'head_mismatch', message: 'moved' }, 409);
        }
        return acceptHandoff(body);
      },
    });
    const err = await runCloudFinalize(ctx(), {}).catch((e) => e);
    expect(err.code).toBe('head_mismatch');
    expect(err.details.retry).toBe('repush');
    expect(err.message).toContain('Someone else pushed to feature');
    expect(err.message).toContain('re-push your current HEAD');
    expect(err.message).not.toMatch(/[–—]/);
    expect(await getCloudHandoff(session.id)).toBeNull();
    expect(await cloudHandoffLockReason(session.id)).toBeNull();
    expect((await getCloudFinalizeFailure(session.id))?.retry).toBe('repush');

    fs.writeFileSync(path.join(work, 'c.txt'), 'three\n');
    sh(work, 'add', '-A');
    sh(work, 'commit', '-q', '-m', 'more');
    const ok = await runCloudFinalize(ctx(), {});
    expect(ok.handoff.pushedSha).toBe(sh(work, 'rev-parse', 'HEAD'));
  });

  it('keeps the cloud run failure reason for the card', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    await runCloudFinalize(ctx(), {});
    remote({
      latest: () =>
        json({
          run: { id: 'run-9', status: 'disputed', failure_reason: 'Reviewer upheld 1 finding' },
        }),
    });
    const status = await pollCloudFinalizeStatus(session.id);
    expect(status).toMatchObject({
      runStatus: 'disputed',
      terminal: true,
      error: 'Reviewer upheld 1 finding',
    });
    expect(status.handoff!.finalizeRunId).toBe('run-9');
  });
});

describe('new work after a handoff', () => {
  const next = { id: 'local-session-2', name: 'Next thing', use_worktree: 0 };

  async function handOffFeature() {
    sh(work, 'switch', '-q', '-c', 'feature');
    await runCloudFinalize(ctx(), {});
  }

  it('records the handed-off branch for the folder', async () => {
    await handOffFeature();
    expect([...(await handedOffBranchesIn(work))]).toEqual(['feature']);
    expect([...(await handedOffBranchesIn(path.join(tmp, 'elsewhere')))]).toEqual([]);
  });

  it('protects a branch handed off before folders were recorded', async () => {
    await handOffFeature();
    // A row as an older release saved it: no folder.
    db.prepare(`UPDATE local_cloud_handoffs SET folder = NULL`).run();
    expect([...(await handedOffBranchesIn(work))]).toEqual([]);

    const other = ctx({ session: next });
    expect(await inspectCloudFinalize(other)).toMatchObject({ branchHandedOff: true });
    await expect(runCloudFinalize(other, {})).rejects.toMatchObject({ code: 'branch_required' });
    // The row is not claimed by whichever folder looked first.
    expect(db.prepare(`SELECT folder FROM local_cloud_handoffs`).get()).toEqual({ folder: null });

    const admission = await admitAgentTurn(next.id, work, {
      sessionName: next.name,
      remoteLink: project.remoteLink,
    });
    expect(admission.branchSwitch?.from).toBe('feature');
    admission.release();
  });

  it('keeps legacy handoffs protected in every checkout linked to the same remote', async () => {
    // A second checkout of the same repo, linked to the same remote project.
    const work2 = path.join(tmp, 'work2');
    sh(tmp, 'clone', '-q', work, work2);
    sh(work2, 'config', 'user.email', 'dev@example.com');
    sh(work2, 'config', 'user.name', 'Dev');
    const project2 = { ...project, id: 'local-acme-2', cwd: work2, ahw: work2 } as Project;
    const s2 = { id: 'local-session-3', name: 'Second checkout', use_worktree: 0 };

    // Each checkout handed off its own branch under an older release.
    await handOffFeature();
    sh(work2, 'switch', '-q', '-c', 'other-feature');
    await runCloudFinalize(ctx({ project: project2, session: s2 }), {});
    db.prepare(`UPDATE local_cloud_handoffs SET folder = NULL`).run();

    // The first checkout looks first; the second still sees its own branch.
    expect(await handedOffBranchesIn(work, project.remoteLink)).toEqual(
      new Set(['feature', 'other-feature']),
    );
    const a = await admitAgentTurn('local-session-4', work2, {
      sessionName: 'More',
      remoteLink: project2.remoteLink,
    });
    expect(a.branchSwitch?.from).toBe('other-feature');
    a.release();
    const b = await admitAgentTurn(next.id, work, {
      sessionName: next.name,
      remoteLink: project.remoteLink,
    });
    expect(b.branchSwitch?.from).toBe('feature');
    b.release();
  });

  it('a turn in a new session moves the folder to a fresh branch from HEAD', async () => {
    await handOffFeature();
    const head = sh(work, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(work, 'wip.txt'), 'wip\n');
    const admission = await admitAgentTurn(next.id, work, { sessionName: next.name });
    expect(admission.reason).toBeNull();
    expect(admission.branchSwitch).toEqual({ from: 'feature', to: 'local/next-thing-local-se' });
    admission.release();
    expect(sh(work, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('local/next-thing-local-se');
    expect(sh(work, 'rev-parse', 'HEAD')).toBe(head);
    expect(fs.existsSync(path.join(work, 'wip.txt'))).toBe(true);

    // Already off it: the next turn changes nothing.
    const again = await admitAgentTurn(next.id, work, { sessionName: next.name });
    expect(again.branchSwitch).toBeNull();
    again.release();
  });

  it('picks another name when the suggested branch exists', async () => {
    await handOffFeature();
    sh(work, 'branch', 'local/next-thing-local-se');
    const moved = await moveOffHandedOffBranch(work, next.id, next.name);
    expect(moved?.to).toBe('local/next-thing-local-se-2');
  });

  it('Finalize from another session refuses the handed-off branch', async () => {
    await handOffFeature();
    const other = ctx({ session: next });
    const state = await inspectCloudFinalize(other);
    expect(state).toMatchObject({ needsBranch: true, branchHandedOff: true });
    await expect(runCloudFinalize(other, {})).rejects.toMatchObject({
      code: 'branch_required',
      message: expect.stringContaining('feature was already handed off'),
    });
    await expect(runCloudFinalize(other, { branchName: 'feature' })).rejects.toMatchObject({
      code: 'invalid_branch',
    });
    fs.writeFileSync(path.join(work, 'n.txt'), 'n\n');
    const ok = await runCloudFinalize(other, { branchName: 'next', commitMessage: 'Next' });
    expect(ok.handoff.branch).toBe('next');
  });
});

describe('GitHub-linked projects', () => {
  const GH_URL = 'git@github.com:acme/web.git';
  let inner: GitRunner;
  /** HEAD of each repo ls-remote may be pointed at: GitHub, and the fetch-side stand-in. */
  let githubHead: string;

  beforeEach(() => {
    project.remoteLink = { ...project.remoteLink!, source: 'github', githubRepo: 'acme/web' };
    // Fetches still read the local bare repo; pushes are addressed to GitHub.
    sh(work, 'remote', 'set-url', '--push', 'agenthub', GH_URL);
    githubHead = 'main';
    inner = setCloudFinalizeGitRunner(null);
    setCloudFinalizeGitRunner(async (cwd, args, opts) => {
      if (args[0] === 'ls-remote') {
        gitCalls.push({ args, env: opts?.env, isolated: opts?.isolated, userEnv: opts?.userEnv });
        const head = args[2] === GH_URL ? githubHead : 'fetch-only-default';
        return { stdout: `ref: refs/heads/${head}\tHEAD\n${'a'.repeat(40)}\tHEAD\n`, stderr: '' };
      }
      return inner(cwd, args, opts);
    });
  });

  it('is available, names the GitHub repo, and reads the default branch from GitHub', async () => {
    sh(work, 'switch', '-q', '-c', 'feature');
    const state = await inspectCloudFinalize(ctx());
    expect(state.available).toBe(true);
    expect(state.target?.githubRepo).toBe('acme/web');
    expect(state.hub.state).toBe('ok');
    expect(state.defaultBranch).toBe('main');
    const lsRemote = gitCalls.find((c) => c.args[0] === 'ls-remote')!;
    expect(lsRemote.args).toEqual(['ls-remote', '--symref', GH_URL, 'HEAD']);
    expect(lsRemote.userEnv).toBe(true);
    expect(calls().some((c) => c.url.endsWith('/git-host/branches'))).toBe(false);
  });

  it("pushes with the person's own git setup and never reads or sends the Hub key", async () => {
    fs.writeFileSync(path.join(work, 'b.txt'), 'two\n');
    const result = await runCloudFinalize(ctx(), {
      commitMessage: 'Fix login',
      branchName: 'fix-login',
    });
    const head = sh(work, 'rev-parse', 'HEAD');
    expect(sh(bare, 'rev-parse', 'refs/heads/fix-login')).toBe(head);

    const push = gitCalls.find((c) => c.args[0] === 'push')!;
    expect(push.args).toEqual(['push', '--porcelain', 'agenthub', `${head}:refs/heads/fix-login`]);
    expect(push.userEnv).toBe(true);
    expect(push.isolated).toBeFalsy();
    expect(JSON.stringify(push)).not.toContain(SECRET);
    expect(JSON.stringify(push)).not.toMatch(/extraHeader|Authorization/i);

    const create = calls().find((c) => c.method === 'POST' && c.url.endsWith('/handoffs'))!;
    expect(create.body).toMatchObject({ branch: 'fix-login', baseBranch: 'main', headSha: head });
    expect(result.handoff.status).toBe('handed_off');
  });

  it('takes the default branch from the push destination when the fetch repo differs', async () => {
    githubHead = 'trunk';
    sh(work, 'switch', '-q', '-c', 'main-work');
    sh(work, 'commit', '-q', '--allow-empty', '-m', 'work');
    const state = await inspectCloudFinalize(ctx());
    expect(state.defaultBranch).toBe('trunk');
    await runCloudFinalize(ctx(), {});
    const create = calls().find((c) => c.method === 'POST' && c.url.endsWith('/handoffs'))!;
    expect(create.body).toMatchObject({ branch: 'main-work', baseBranch: 'trunk' });
  });

  it('reads no default branch when the push URL points at another repo', async () => {
    sh(work, 'remote', 'set-url', '--push', 'agenthub', 'git@github.com:someone/else.git');
    const state = await inspectCloudFinalize(ctx());
    expect(state.defaultBranch).toBeNull();
    expect(gitCalls.some((c) => c.args[0] === 'ls-remote')).toBe(false);
  });

  it('refuses to push when the remote no longer points at the linked repo', async () => {
    sh(work, 'remote', 'set-url', '--push', 'agenthub', 'git@github.com:someone/else.git');
    sh(work, 'switch', '-q', '-c', 'feature');
    sh(work, 'commit', '-q', '--allow-empty', '-m', 'work');
    await expect(runCloudFinalize(ctx(), {})).rejects.toMatchObject({
      code: 'push_failed',
      message: expect.stringContaining('github.com/acme/web'),
    });
    expect(gitCalls.some((c) => c.args[0] === 'push')).toBe(false);
    expect(calls().some((c) => c.method === 'POST')).toBe(false);
  });

  it("a credential failure says to check the git credentials for github.com and keeps git's error", async () => {
    const gitError =
      'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.';
    const pass = setCloudFinalizeGitRunner(null);
    setCloudFinalizeGitRunner(async (cwd, args, opts) => {
      if (args[0] === 'push') throw new GitCommandError(gitError, gitError);
      return pass(cwd, args, opts);
    });
    sh(work, 'switch', '-q', '-c', 'feature');
    sh(work, 'commit', '-q', '--allow-empty', '-m', 'work');
    const err = (await runCloudFinalize(ctx(), {}).catch((e: unknown) => e)) as CloudFinalizeError;
    expect(err.code).toBe('push_failed');
    expect(err.message.startsWith(`${GITHUB_PUSH_AUTH_MESSAGE}.`)).toBe(true);
    expect(err.message).toContain('Permission denied (publickey)');
    expect(err.details).toMatchObject({ reason: 'auth' });
  });
});

describe('userGitEnv', () => {
  it("keeps the person's git setup, drops Agent Hub variables, and keeps prompts off", () => {
    const env = userGitEnv({
      HOME: '/Users/dev',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      GIT_ASKPASS: '/usr/bin/helper',
      AGENT_HUB_API_KEY: SECRET,
      AGENT_HUB_URL: HUB,
      AGENT_HUB_REAL_GIT: '/usr/bin/git',
      GIT_TERMINAL_PROMPT: '1',
    });
    expect(env).toMatchObject({
      HOME: '/Users/dev',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      GIT_ASKPASS: '/usr/bin/helper',
      AGENT_HUB_REAL_GIT: '/usr/bin/git',
      GIT_TERMINAL_PROMPT: '0',
    });
    expect(JSON.stringify(env)).not.toContain(SECRET);
    expect(env.AGENT_HUB_URL).toBeUndefined();
  });
});

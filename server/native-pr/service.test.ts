/**
 * NativePrService tests — live test DB (test/setup) + real git against a
 * hosted bare repo in the per-process test data dir. Covers the PR
 * lifecycle end-to-end including the kanban Done-move, the revert path, and
 * the base-branch-moved mirror hook.
 */
import '../test/setup.js';
import { describe, it, expect, afterEach, beforeAll, beforeEach, vi } from 'vitest';
import { execSync, type ChildProcess } from 'child_process';
import diagnosticsChannel from 'diagnostics_channel';
import { mkdirSync, renameSync, writeFileSync } from 'fs';
import path from 'path';
import os from 'os';
import { v4 as uuidv4 } from 'uuid';
import type { BroadcastFn, KanbanCardRow, Project, Stmts } from '../types.js';

const { resolveUserGithubToken, fetchUserInfo } = vi.hoisted(() => ({
  resolveUserGithubToken: vi.fn<(userId: string) => Promise<string | null>>(async () => null),
  fetchUserInfo: vi.fn(),
}));
vi.mock('../skill-credentials-github.js', async (original) => ({
  ...(await original<object>()),
  resolveUserGithubToken,
}));
vi.mock('../github-oauth.js', async (original) => ({
  ...(await original<object>()),
  fetchUserInfo,
}));

let stmts: Stmts;
let createNativePrService: typeof import('./service.js').createNativePrService;
let NativePrError: typeof import('./service.js').NativePrError;
let createHostedRepo: typeof import('../git-host/repo-store.js').createHostedRepo;
let gitHostRepoPath: typeof import('../git-host/repo-store.js').gitHostRepoPath;
let getOrCreateBoard: typeof import('../routes/board.js').getOrCreateBoard;

beforeAll(async () => {
  const helpers = await import('../test/helpers.js');
  await helpers.getRequest(); // boots app + initDb into the test data dir
  stmts = (await import('../db.js')).stmts!;
  ({ createNativePrService, NativePrError } = await import('./service.js'));
  ({ createHostedRepo, gitHostRepoPath } = await import('../git-host/repo-store.js'));
  ({ getOrCreateBoard } = await import('../routes/board.js'));
});

function git(cwd: string, cmd: string): string {
  return execSync(`git ${cmd}`, { cwd, stdio: 'pipe' }).toString().trim();
}

function makeProject(id: string): Project {
  return { id, name: id, cwd: '', ahw: '', gitHost: 'agenthub' } as Project;
}

/** Seed a hosted repo with main + a feature branch carrying one commit. */
async function seedHostedRepoWithBranch(
  projectId: string,
  branch: string,
  opts: { conflictOnMain?: boolean } = {},
): Promise<{ work: string; bare: string; headSha: string }> {
  const work = path.join(
    os.tmpdir(),
    `npr-svc-${projectId}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(work, { recursive: true });
  execSync('git init --initial-branch=main', { cwd: work, stdio: 'pipe' });
  git(work, 'config user.email "t@example.com"');
  git(work, 'config user.name "T"');
  writeFileSync(path.join(work, 'base.txt'), 'base\n');
  git(work, 'add base.txt');
  git(work, 'commit -m initial');

  await createHostedRepo({ id: projectId, cwd: work, repoUrl: null }, {});
  const bare = gitHostRepoPath(projectId);
  git(work, `remote add origin "${bare}"`);

  git(work, `checkout -b ${branch}`);
  writeFileSync(path.join(work, 'feature.txt'), 'feature\n');
  git(work, 'add feature.txt');
  git(work, 'commit -m "add feature"');
  const headSha = git(work, 'rev-parse HEAD');
  git(work, `push -u origin ${branch}`);
  git(work, 'checkout main');

  if (opts.conflictOnMain) {
    writeFileSync(path.join(work, 'feature.txt'), 'conflicting\n');
    git(work, 'add feature.txt');
    git(work, 'commit -m "conflicting main change"');
    git(work, 'push origin main');
  }

  return { work, bare, headSha };
}

const TEST_PR_AUTHOR = '00000000-0000-4000-8000-000000000010';

describe('NativePrService', () => {
  it('list and detail show the author username, not the raw Hub user id', async () => {
    const { createUser } = await import('../users-store.js');
    const author = createUser({ username: `pr-author-${uuidv4().slice(0, 8)}`, passwordHash: 'x' });
    const projectId = `npr-${uuidv4().slice(0, 8)}`;
    const project = makeProject(projectId);
    const branch = 'agent-hub/dev/session-user1234';
    const { headSha } = await seedHostedRepoWithBranch(projectId, branch);
    const service = createNativePrService({ stmts, broadcast: () => {} });
    service.createOrGetOpenPr({
      project,
      headBranch: branch,
      baseBranch: 'main',
      headSha,
      title: 'Author label',
      body: '',
      author: author.id,
    });

    const [summary] = await service.listPulls({ project, state: 'open', limit: 10 });
    expect(summary).toMatchObject({ user: author.username, user_id: author.id });

    const reviewed = service.submitReview({
      project,
      number: 1,
      state: 'commented',
      body: 'looks fine',
      reviewer: author.id,
    });
    expect(reviewed.review).toMatchObject({ user: author.username, user_id: author.id });
    const detail = await service.getDetail({ project, number: 1 });
    expect(detail.pr).toMatchObject({ user: author.username });
    expect(detail.reviews[0]).toMatchObject({ user: author.username, user_id: author.id });
  });

  it('full lifecycle: create → list/detail shapes → merge → card Done + events + base-branch-moved hook', async () => {
    const projectId = `npr-${uuidv4().slice(0, 8)}`;
    const project = makeProject(projectId);
    const branch = 'agent-hub/dev/session-abcd1234';
    const { bare, headSha } = await seedHostedRepoWithBranch(projectId, branch);

    const broadcasts: Array<Record<string, unknown>> = [];
    const broadcast: BroadcastFn = (data) => broadcasts.push(data);
    const afterBaseBranchMoved = vi.fn<
      (args: {
        project: Project;
        baseBranch: string;
        sha: string;
        reason: 'merge' | 'revert';
      }) => Promise<void>
    >(async () => {});
    const service = createNativePrService({ stmts, broadcast, afterBaseBranchMoved });

    // Kanban card matched by title (the webhook-era discovery path).
    const board = getOrCreateBoard(stmts, projectId);
    const cardId = uuidv4();
    stmts.createKanbanCard.run(
      cardId,
      board.columns[0].id,
      board.board.id,
      'Add feature flag',
      '',
      'medium',
      null,
      '[]',
      null,
      null,
      'test',
      null,
      0,
    );

    const created = service.createOrGetOpenPr({
      project,
      headBranch: branch,
      baseBranch: 'main',
      headSha,
      title: 'Add feature flag',
      body: 'Adds the feature.',
      author: TEST_PR_AUTHOR,
    });
    expect(created.created).toBe(true);
    expect(created.prUrl).toBe(`/projects/${projectId}/pulls/1`);

    // List shape — the fields PullRequestsPage consumes.
    const pulls = await service.listPulls({ project, state: 'open', limit: 30 });
    expect(pulls).toHaveLength(1);
    expect(pulls[0]).toMatchObject({
      number: 1,
      title: 'Add feature flag',
      state: 'open',
      draft: false,
      html_url: created.prUrl,
      user: TEST_PR_AUTHOR,
      head: branch,
      base: 'main',
      labels: [],
      mergeable: true,
      merge_blocked_reason: null,
    });
    expect(typeof pulls[0].created_at).toBe('string');

    // Detail computes mergeability + stat + commits from the bare repo.
    const detail = await service.getDetail({ project, number: 1 });
    expect(detail.source).toBe('agenthub');
    expect(detail.pr).toMatchObject({ mergeable: true, changed_files: 1, additions: 1 });
    expect(detail.headSha).toBe(headSha);
    expect(detail.commits[0]).toMatchObject({ subject: 'add feature' });

    const diff = await service.diff({ project, number: 1 });
    expect(diff.diff).toContain('feature.txt');
    const files = await service.files({ project, number: 1 });
    expect(files.files[0]).toMatchObject({ filename: 'feature.txt', status: 'added' });

    // Merge: bare main advances, row flips, card moves to Done, events fire.
    const mainBefore = git(bare, 'rev-parse refs/heads/main');
    const result = await service.merge({
      project,
      number: 1,
      mergeMethod: 'squash',
      actor: 'u-tester',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(git(bare, 'rev-parse refs/heads/main')).toBe(result.mergedSha);
    expect(git(bare, `rev-list --parents -n1 ${result.mergedSha}`)).toContain(mainBefore);

    const merged = await service.listPulls({ project, state: 'closed', limit: 10 });
    expect(merged[0]).toMatchObject({ number: 1, state: 'closed', merged: true });
    expect(merged[0].merged_at).toBeTruthy();

    const card = stmts.getKanbanCard.get(cardId) as KanbanCardRow;
    expect(card.pr_url).toBe(created.prUrl);
    const doneCol = board.columns.find((c) => c.name === 'Done');
    expect(card.column_id).toBe(doneCol?.id);

    expect(broadcasts.some((b) => b.type === 'webhook_pr_merged')).toBe(true);
    expect(broadcasts.some((b) => b.type === 'card_moved' && b.columnName === 'Done')).toBe(true);
    await vi.waitFor(() => expect(afterBaseBranchMoved).toHaveBeenCalledOnce());
    expect(afterBaseBranchMoved.mock.calls[0][0]).toMatchObject({
      baseBranch: 'main',
      sha: result.mergedSha,
      reason: 'merge',
    });
  });

  it('getDetail: preview_available follows the preview-block probe at the head sha', async () => {
    const projectId = `npr-${uuidv4().slice(0, 8)}`;
    const project = makeProject(projectId);
    // Hand-named branch: environments no longer depend on a session branch.
    const branch = 'fix/preview-gate';
    const { headSha } = await seedHostedRepoWithBranch(projectId, branch);

    const hasPreviewEnvironmentConfig = vi
      .fn<(project: Project, headSha: string) => Promise<boolean>>()
      .mockResolvedValue(true);
    const service = createNativePrService({
      stmts,
      broadcast: () => {},
      hasPreviewEnvironmentConfig,
    });
    service.createOrGetOpenPr({
      project,
      headBranch: branch,
      baseBranch: 'main',
      headSha,
      title: 'Preview gate',
      body: '',
      author: TEST_PR_AUTHOR,
    });

    const withBlock = await service.getDetail({ project, number: 1 });
    expect(withBlock.preview_available).toBe(true);
    expect(hasPreviewEnvironmentConfig).toHaveBeenCalledWith(project, headSha);
    expect(withBlock).not.toHaveProperty('preview_session_available');

    hasPreviewEnvironmentConfig.mockRejectedValue(new Error('git read failed'));
    expect((await service.getDetail({ project, number: 1 })).preview_available).toBe(false);
  });

  it('getDetail: an environment with failed cleanup keeps the panel after the head drops preview', async () => {
    const projectId = `npr-${uuidv4().slice(0, 8)}`;
    const project = makeProject(projectId);
    const branch = 'fix/drop-preview';
    const { headSha } = await seedHostedRepoWithBranch(projectId, branch);
    let env: { status: 'stopped'; stopReason: 'no_preview_config'; cleanupPending: boolean } = {
      status: 'stopped',
      stopReason: 'no_preview_config',
      cleanupPending: true,
    };
    const service = createNativePrService({
      stmts,
      broadcast: () => {},
      hasPreviewEnvironmentConfig: async () => false, // the new head has no block
      getPrEnvironment: () => env,
    });
    service.createOrGetOpenPr({
      project,
      headBranch: branch,
      baseBranch: 'main',
      headSha,
      title: 'Drop preview',
      body: '',
      author: TEST_PR_AUTHOR,
    });
    expect((await service.getDetail({ project, number: 1 })).preview_available).toBe(true);

    env = { ...env, cleanupPending: false };
    expect((await service.getDetail({ project, number: 1 })).preview_available).toBe(false);
  });

  it('getDetail: a closed PR shows the panel only while its environment needs attention', async () => {
    const projectId = `npr-${uuidv4().slice(0, 8)}`;
    const project = makeProject(projectId);
    const branch = 'fix/close-failed-teardown';
    const { headSha } = await seedHostedRepoWithBranch(projectId, branch);
    let env: { status: 'stopped'; stopReason: 'closed'; cleanupPending: boolean } | null = {
      status: 'stopped',
      stopReason: 'closed',
      cleanupPending: true,
    };
    const service = createNativePrService({
      stmts,
      broadcast: () => {},
      hasPreviewEnvironmentConfig: async () => true, // the head still declares preview
      getPrEnvironment: () => env,
    });
    service.createOrGetOpenPr({
      project,
      headBranch: branch,
      baseBranch: 'main',
      headSha,
      title: 'Close with failed teardown',
      body: '',
      author: TEST_PR_AUTHOR,
    });
    service.close({ project, number: 1 });
    expect((await service.getDetail({ project, number: 1 })).preview_available).toBe(true);

    env = { ...env!, cleanupPending: false };
    expect((await service.getDetail({ project, number: 1 })).preview_available).toBe(false);
    env = null;
    expect((await service.getDetail({ project, number: 1 })).preview_available).toBe(false);
  });

  it('close and reopen fire their PR-environment hooks', async () => {
    const projectId = `npr-${uuidv4().slice(0, 8)}`;
    const project = makeProject(projectId);
    const branch = 'fix/close-reopen';
    const { headSha } = await seedHostedRepoWithBranch(projectId, branch);
    const afterPrClosed = vi.fn();
    const afterPrReopened = vi.fn();
    const service = createNativePrService({
      stmts,
      broadcast: () => {},
      afterPrClosed,
      afterPrReopened,
    });
    service.createOrGetOpenPr({
      project,
      headBranch: branch,
      baseBranch: 'main',
      headSha,
      title: 'Close me',
      body: '',
      author: TEST_PR_AUTHOR,
    });
    service.close({ project, number: 1 });
    expect(afterPrClosed).toHaveBeenCalledWith(
      expect.objectContaining({ row: expect.objectContaining({ number: 1, status: 'closed' }) }),
    );
    service.reopen({ project, number: 1 });
    expect(afterPrReopened).toHaveBeenCalledWith(
      expect.objectContaining({ row: expect.objectContaining({ number: 1, status: 'open' }) }),
    );
  });

  it('broadcasts a merge without a linked card and fires afterPrMerged', async () => {
    const projectId = `npr-${uuidv4().slice(0, 8)}`;
    const project = makeProject(projectId);
    const branch = 'agent-hub/dev/session-beef0001';
    const { headSha } = await seedHostedRepoWithBranch(projectId, branch);

    const afterPrMerged =
      vi.fn<(args: { project: Project; row: { head_branch: string; status: string } }) => void>();
    const broadcast = vi.fn<BroadcastFn>();
    const service = createNativePrService({
      stmts,
      broadcast,
      afterPrMerged: afterPrMerged as unknown as Parameters<
        typeof createNativePrService
      >[0]['afterPrMerged'],
    });

    service.createOrGetOpenPr({
      project,
      headBranch: branch,
      baseBranch: 'main',
      headSha,
      title: 'Teardown on merge',
      body: '',
      author: TEST_PR_AUTHOR,
    });

    const result = await service.merge({
      project,
      number: 1,
      mergeMethod: 'squash',
      actor: 'u-tester',
    });
    expect(result.ok).toBe(true);
    expect(broadcast).toHaveBeenCalledWith({
      type: 'native_pr_update',
      projectId,
      prNumber: 1,
      action: 'merged',
    });
    expect(await service.listPulls({ project, state: 'open', limit: 30 })).toEqual([]);

    expect(afterPrMerged).toHaveBeenCalledOnce();
    const arg = afterPrMerged.mock.calls[0][0];
    expect(arg.project.id).toBe(projectId);
    // The head branch string survives the git-side branch deletion because the
    // hook keys off the persisted row, which is what teardown needs to resolve
    // the session behind the branch.
    expect(arg.row.head_branch).toBe(branch);
    expect(arg.row.status).toBe('merged');
  });

  it('records the head that was merged, also when the branch moved past the row', async () => {
    const projectId = `npr-${uuidv4().slice(0, 8)}`;
    const project = makeProject(projectId);
    const branch = 'agent-hub/dev/session-beef0002';
    const { bare, headSha } = await seedHostedRepoWithBranch(projectId, branch);
    const service = createNativePrService({ stmts, broadcast: vi.fn<BroadcastFn>() });
    service.createOrGetOpenPr({
      ...{ project, headBranch: branch, baseBranch: 'main', headSha, title: 'Two commits' },
      ...{ body: '', author: TEST_PR_AUTHOR },
    });
    const pushed = git(
      bare,
      `-c user.name=T -c user.email=t@example.com commit-tree ${headSha}^{tree} -p ${headSha} -m more`,
    );
    git(bare, `update-ref refs/heads/${branch} ${pushed}`);
    const args = { project, number: 1, mergeMethod: 'squash' as const, actor: 'u-tester' };
    expect((await service.merge(args)).ok).toBe(true);
    expect(stmts.getPullRequestByNumber.get(projectId, 1)).toMatchObject({
      ...{ head_sha: headSha, merged_head_sha: pushed },
    });
  });

  it('a hook throw does not fail the merge (fire-and-forget)', async () => {
    const projectId = `npr-${uuidv4().slice(0, 8)}`;
    const project = makeProject(projectId);
    const branch = 'agent-hub/dev/session-beef0002';
    const { headSha } = await seedHostedRepoWithBranch(projectId, branch);

    const service = createNativePrService({
      stmts,
      broadcast: () => {},
      afterPrMerged: () => {
        throw new Error('teardown boom');
      },
    });
    service.createOrGetOpenPr({
      project,
      headBranch: branch,
      baseBranch: 'main',
      headSha,
      title: 'Hook throws',
      body: '',
      author: TEST_PR_AUTHOR,
    });
    const result = await service.merge({
      project,
      number: 1,
      mergeMethod: 'squash',
      actor: 'u-tester',
    });
    expect(result.ok).toBe(true);
  });

  describe('commitAsOwner', () => {
    const ALICE = TEST_PR_AUTHOR;

    /** Alice's PR, whose newest commit is Bob's; both use GitHub noreply addresses. */
    async function mergeAlicesPr(enabled: boolean): Promise<string> {
      const projectId = `npr-${uuidv4().slice(0, 8)}`;
      const project = { ...makeProject(projectId), commitAsOwner: { enabled } } as Project;
      const branch = 'agent-hub/dev/session-author12';
      const { work, bare } = await seedHostedRepoWithBranch(projectId, branch);
      git(work, `checkout ${branch}`);
      const by = (who: string) => `--author="${who}"`;
      git(work, `commit --amend --no-edit ${by('alice-gh <1+alice-gh@users.noreply.github.com>')}`);
      git(
        work,
        `commit --allow-empty -m later ${by('bob-gh <2+bob-gh@users.noreply.github.com>')}`,
      );
      git(work, `push --force origin ${branch}`);
      const service = createNativePrService({ stmts, broadcast: () => {} });
      service.createOrGetOpenPr({
        project,
        headBranch: branch,
        baseBranch: 'main',
        headSha: git(work, 'rev-parse HEAD'),
        title: 'Author of the merge',
        body: '',
        author: ALICE,
      });
      const outcome = await service.merge({
        project,
        number: 1,
        mergeMethod: 'squash',
        actor: 'u1',
      });
      expect(outcome).toMatchObject({ ok: true });
      return git(bare, 'log -1 --format="%an <%ae>" main');
    }

    beforeEach(() => {
      resolveUserGithubToken.mockImplementation(async (userId) =>
        userId === ALICE ? 'alice-token' : null,
      );
      fetchUserInfo.mockResolvedValue({ id: 1, login: 'alice-gh' });
    });
    afterEach(() => {
      resolveUserGithubToken.mockReset().mockResolvedValue(null);
      fetchUserInfo.mockReset();
    });

    it('authors the merge as the PR author, not as a later contributor', async () => {
      expect(await mergeAlicesPr(true)).toBe('alice-gh <1+alice-gh@users.noreply.github.com>');
    });

    it('falls back to Agent Hub when the PR author disconnected GitHub after committing', async () => {
      resolveUserGithubToken.mockResolvedValue(null);
      expect(await mergeAlicesPr(true)).toBe('Agent Hub <agent-hub@localhost>');
    });

    it('stays Agent Hub with the setting off', async () => {
      expect(await mergeAlicesPr(false)).toBe('Agent Hub <agent-hub@localhost>');
    });
  });

  it('merge conflict → 409 with mergeable:false; PR stays open', async () => {
    const projectId = `npr-${uuidv4().slice(0, 8)}`;
    const project = makeProject(projectId);
    const branch = 'agent-hub/dev/session-ffff0000';
    const { headSha } = await seedHostedRepoWithBranch(projectId, branch, {
      conflictOnMain: true,
    });

    const service = createNativePrService({ stmts, broadcast: () => {} });
    service.createOrGetOpenPr({
      project,
      headBranch: branch,
      baseBranch: 'main',
      headSha,
      title: 'Conflicting change',
      body: '',
      author: TEST_PR_AUTHOR,
    });

    const detail = await service.getDetail({ project, number: 1 });
    expect(detail.pr.mergeable).toBe(false);

    const result = await service.merge({
      project,
      number: 1,
      mergeMethod: 'squash',
      actor: 'u-tester',
    });
    expect(result).toMatchObject({ ok: false, status: 409, mergeable: false });
    const [summary] = await service.listPulls({ project, state: 'open', limit: 10 });
    expect(summary).toMatchObject({ number: 1, mergeable: false });
  });

  it('starts no git for a list of unchanged PRs', async () => {
    const projectId = `npr-${uuidv4().slice(0, 8)}`;
    const project = {
      ...makeProject(projectId),
      branchProtection: { requiredChecks: true, requiredReview: false },
    } as Project;
    const { bare, work, headSha } = await seedHostedRepoWithBranch(projectId, 'feature-0');
    const service = createNativePrService({ stmts, broadcast: () => {} });
    const open = (headBranch: string) =>
      service.createOrGetOpenPr({
        project,
        headBranch,
        baseBranch: 'main',
        headSha,
        title: headBranch,
        body: '',
        author: TEST_PR_AUTHOR,
      });
    // A ci.yaml and a base that moved on, so every row needs all the git reads.
    git(work, 'checkout feature-0');
    mkdirSync(path.join(work, '.agent-hub'), { recursive: true });
    writeFileSync(
      path.join(work, '.agent-hub', 'ci.yaml'),
      'version: 1\njobs:\n  t:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: "true"\n',
    );
    git(work, 'add .agent-hub/ci.yaml');
    git(work, 'commit -m ci');
    git(work, 'push origin feature-0');
    git(work, 'checkout main');
    writeFileSync(path.join(work, 'later.txt'), 'later\n');
    git(work, 'add later.txt');
    git(work, 'commit -m later');
    git(work, 'push origin main');
    open('feature-0');
    for (let i = 1; i < 6; i += 1) {
      git(bare, `branch feature-${i} feature-0`);
      open(`feature-${i}`);
    }

    let started = 0;
    const count = () => {
      started += 1;
    };
    const first = await service.listPulls({ project, state: 'open', limit: 30 });
    diagnosticsChannel.subscribe('child_process', count);
    try {
      const again = await service.listPulls({ project, state: 'open', limit: 30 });
      expect(again).toEqual(first);
      expect(started).toBe(0);
    } finally {
      diagnosticsChannel.unsubscribe('child_process', count);
    }
    expect(first).toHaveLength(6);
    expect(first.every((row) => row.mergeable === true)).toBe(true);

    // A branch that moves is seen on the next read.
    git(work, 'checkout -b clash feature-0~2');
    writeFileSync(path.join(work, 'later.txt'), 'clash\n');
    git(work, 'add later.txt');
    git(work, 'commit -m clash');
    git(work, 'push --force origin clash:feature-3');
    const moved = await service.listPulls({ project, state: 'open', limit: 30 });
    expect(
      moved.find((row) => row.head_ref === 'feature-3' || row.title === 'feature-3'),
    ).toMatchObject({
      mergeable: false,
    });
  });

  it('starts no git when an unchanged PR is opened again', async () => {
    const { hasPreviewConfigAtSha } = await import('../preview/pr-environment-config.js');
    const projectId = `npr-${uuidv4().slice(0, 8)}`;
    const project = {
      ...makeProject(projectId),
      branchProtection: { requiredChecks: true, requiredReview: false },
    } as Project;
    const { work, headSha } = await seedHostedRepoWithBranch(projectId, 'again');
    writeFileSync(path.join(work, 'later.txt'), 'later\n');
    git(work, 'add later.txt');
    git(work, 'commit -m later');
    git(work, 'push origin main');
    const service = createNativePrService({
      stmts,
      broadcast: () => {},
      hasPreviewEnvironmentConfig: hasPreviewConfigAtSha,
    });
    service.createOrGetOpenPr({
      project,
      headBranch: 'again',
      baseBranch: 'main',
      headSha,
      title: 'Again',
      body: '',
      author: TEST_PR_AUTHOR,
    });
    const args = { project, number: 1 };
    const read = async () => ({
      detail: await service.getDetail(args),
      diff: await service.diff(args),
      files: await service.files(args),
    });
    const first = await read();
    expect(first.detail.pr).toMatchObject({ behind_by: 1, changed_files: 1, additions: 1 });
    expect(first.detail.commits).toHaveLength(1);

    const children: ChildProcess[] = [];
    const record = (message: unknown) => {
      children.push((message as { process: ChildProcess }).process);
    };
    diagnosticsChannel.subscribe('child_process', record);
    try {
      expect(await read()).toEqual(first);
    } finally {
      diagnosticsChannel.unsubscribe('child_process', record);
    }
    expect(children.map((child) => child.spawnargs.join(' '))).toEqual([]);

    // Reviews and pushes still show at once.
    service.submitReview({
      project,
      number: 1,
      state: 'commented',
      body: 'seen',
      reviewer: TEST_PR_AUTHOR,
    });
    git(work, 'checkout again');
    writeFileSync(path.join(work, 'more.txt'), 'more\n');
    git(work, 'add more.txt');
    git(work, 'commit -m more');
    git(work, 'push origin again');
    const moved = await service.getDetail(args);
    expect(moved.reviews).toHaveLength(1);
    expect(moved.commits).toHaveLength(2);
    expect(moved.pr).toMatchObject({ changed_files: 2 });
  });

  it('does not look for a missing ci.yaml again while the PR head stays put', async () => {
    const projectId = `npr-${uuidv4().slice(0, 8)}`;
    const project = {
      ...makeProject(projectId),
      branchProtection: { requiredChecks: true, requiredReview: false },
    } as Project;
    const { bare, headSha } = await seedHostedRepoWithBranch(projectId, 'no-ci-0');
    const service = createNativePrService({ stmts, broadcast: () => {} });
    for (let i = 0; i < 6; i += 1) {
      // Each branch gets its own commit, so no answer is shared between rows.
      const tree = git(bare, `rev-parse ${headSha}^{tree}`);
      const sha = git(
        bare,
        `-c user.name=T -c user.email=t@example.com commit-tree ${tree} -p ${headSha} -m c${i}`,
      );
      git(bare, `update-ref refs/heads/no-ci-${i} ${sha}`);
      service.createOrGetOpenPr({
        project,
        headBranch: `no-ci-${i}`,
        baseBranch: 'main',
        headSha: sha,
        title: `no-ci-${i}`,
        body: '',
        author: TEST_PR_AUTHOR,
      });
    }
    const first = await service.listPulls({ project, state: 'open', limit: 30 });
    expect(first).toHaveLength(6);
    expect(first.every((row) => row.merge_blocked_reason === null)).toBe(true);

    let started = 0;
    const count = () => {
      started += 1;
    };
    diagnosticsChannel.subscribe('child_process', count);
    try {
      expect(await service.listPulls({ project, state: 'open', limit: 30 })).toEqual(first);
    } finally {
      diagnosticsChannel.unsubscribe('child_process', count);
    }
    expect(started).toBe(0);
  });

  it('reads ci.yaml again after a read that failed', async () => {
    const projectId = `npr-${uuidv4().slice(0, 8)}`;
    const project = {
      ...makeProject(projectId),
      branchProtection: { requiredChecks: true, requiredReview: false },
    } as Project;
    const { work, bare } = await seedHostedRepoWithBranch(projectId, 'ci-later');
    git(work, 'checkout ci-later');
    mkdirSync(path.join(work, '.agent-hub'), { recursive: true });
    writeFileSync(
      path.join(work, '.agent-hub', 'ci.yaml'),
      'version: 1\njobs:\n  t:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: "true"\n',
    );
    git(work, 'add .agent-hub/ci.yaml');
    git(work, 'commit -m ci');
    git(work, 'push origin ci-later');
    const service = createNativePrService({ stmts, broadcast: () => {} });
    service.createOrGetOpenPr({
      project,
      headBranch: 'ci-later',
      baseBranch: 'main',
      headSha: git(work, 'rev-parse HEAD'),
      title: 'CI later',
      body: '',
      author: TEST_PR_AUTHOR,
    });
    const blocked = async () =>
      (await service.listPulls({ project, state: 'open', limit: 30 }))[0].merge_blocked_reason;

    renameSync(path.join(bare, 'objects'), path.join(bare, 'objects-away'));
    try {
      await blocked().catch(() => null);
    } finally {
      renameSync(path.join(bare, 'objects-away'), path.join(bare, 'objects'));
    }
    expect(await blocked()).toContain('Branch protection');
  });

  it('revert: undoes the merge on the base branch, records it, and re-fires the branch-moved hook', async () => {
    const projectId = `npr-${uuidv4().slice(0, 8)}`;
    const project = makeProject(projectId);
    const branch = 'agent-hub/dev/session-revert01';
    const { bare, headSha } = await seedHostedRepoWithBranch(projectId, branch);

    const broadcasts: Array<Record<string, unknown>> = [];
    const afterBaseBranchMoved = vi.fn<
      (args: {
        project: Project;
        baseBranch: string;
        sha: string;
        reason: 'merge' | 'revert';
      }) => Promise<void>
    >(async () => {});
    const service = createNativePrService({
      stmts,
      broadcast: (data) => broadcasts.push(data),
      afterBaseBranchMoved,
    });
    service.createOrGetOpenPr({
      project,
      headBranch: branch,
      baseBranch: 'main',
      headSha,
      title: 'Add feature',
      body: '',
      author: TEST_PR_AUTHOR,
    });
    const merged = await service.merge({
      project,
      number: 1,
      mergeMethod: 'squash',
      actor: 'u-tester',
    });
    expect(merged.ok).toBe(true);
    expect(git(bare, 'ls-tree --name-only refs/heads/main').split('\n')).toContain('feature.txt');

    const result = await service.revert({ project, number: 1, actor: 'u-reverter' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // The file the PR added is gone from the base branch, without a rewrite.
    expect(git(bare, 'rev-parse refs/heads/main')).toBe(result.revertSha);
    expect(git(bare, 'ls-tree --name-only refs/heads/main').split('\n')).not.toContain(
      'feature.txt',
    );

    // The PR stays merged; the revert is recorded alongside it.
    const [summary] = await service.listPulls({ project, state: 'closed', limit: 10 });
    expect(summary).toMatchObject({
      number: 1,
      merged: true,
      reverted: true,
      revert_sha: result.revertSha,
      reverted_by: 'u-reverter',
    });
    expect(summary.reverted_at).toBeTruthy();

    expect(broadcasts.some((b) => b.type === 'native_pr_update' && b.action === 'reverted')).toBe(
      true,
    );
    // The mirror/CI hook must fire again — otherwise the revert stays local
    // to the Hub and GitHub keeps serving the reverted code.
    await vi.waitFor(() => expect(afterBaseBranchMoved).toHaveBeenCalledTimes(2));
    expect(afterBaseBranchMoved.mock.calls[1][0]).toMatchObject({
      baseBranch: 'main',
      sha: result.revertSha,
      reason: 'revert',
    });
  });

  it('revert is refused for an unmerged PR and for an already-reverted one', async () => {
    const projectId = `npr-${uuidv4().slice(0, 8)}`;
    const project = makeProject(projectId);
    const branch = 'agent-hub/dev/session-revert02';
    const { bare, headSha } = await seedHostedRepoWithBranch(projectId, branch);
    const service = createNativePrService({ stmts, broadcast: () => {} });
    service.createOrGetOpenPr({
      project,
      headBranch: branch,
      baseBranch: 'main',
      headSha,
      title: 'Add feature',
      body: '',
      author: TEST_PR_AUTHOR,
    });

    const whileOpen = await service.revert({ project, number: 1, actor: 'u' });
    expect(whileOpen).toMatchObject({ ok: false, status: 409 });

    await service.merge({ project, number: 1, mergeMethod: 'squash', actor: 'u-tester' });
    expect((await service.revert({ project, number: 1, actor: 'u' })).ok).toBe(true);
    const tipAfterFirst = git(bare, 'rev-parse refs/heads/main');

    // Second revert is refused by the DB guard, before git runs — no second
    // revert commit stacks onto the branch.
    const second = await service.revert({ project, number: 1, actor: 'u' });
    expect(second).toMatchObject({ ok: false, status: 409 });
    expect(git(bare, 'rev-parse refs/heads/main')).toBe(tipAfterFirst);
  });

  it('marks PR head-change callbacks as created vs reused-head update', async () => {
    const projectId = `npr-${uuidv4().slice(0, 8)}`;
    const project = makeProject(projectId);
    const branch = 'agent-hub/dev/session-reused';
    const { work, headSha } = await seedHostedRepoWithBranch(projectId, branch);
    const onPrHeadChanged = vi.fn();
    const service = createNativePrService({
      stmts,
      broadcast: () => {},
      onPrHeadChanged,
    });

    service.createOrGetOpenPr({
      project,
      headBranch: branch,
      baseBranch: 'main',
      headSha,
      title: 'Initial PR',
      body: '',
      author: TEST_PR_AUTHOR,
    });

    git(work, 'checkout ' + branch);
    writeFileSync(path.join(work, 'feature.txt'), 'feature\nmore\n');
    git(work, 'add feature.txt');
    git(work, 'commit -m "update feature"');
    const updatedHeadSha = git(work, 'rev-parse HEAD');
    git(work, `push origin ${branch}`);

    service.createOrGetOpenPr({
      project,
      headBranch: branch,
      baseBranch: 'main',
      headSha: updatedHeadSha,
      title: 'Updated PR',
      body: 'new body',
      author: TEST_PR_AUTHOR,
    });

    expect(onPrHeadChanged).toHaveBeenCalledTimes(2);
    expect(onPrHeadChanged.mock.calls[0][2]).toEqual({ reason: 'created' });
    expect(onPrHeadChanged.mock.calls[1][2]).toEqual({ reason: 'head_updated' });
  });

  it('close transitions the row; double-close and non-hosted projects are rejected', async () => {
    const projectId = `npr-${uuidv4().slice(0, 8)}`;
    const project = makeProject(projectId);
    const branch = 'agent-hub/dev/session-22220000';
    const { headSha } = await seedHostedRepoWithBranch(projectId, branch);

    const service = createNativePrService({ stmts, broadcast: () => {} });
    service.createOrGetOpenPr({
      project,
      headBranch: branch,
      baseBranch: 'main',
      headSha,
      title: 'To be closed',
      body: '',
      author: 'u1',
    });

    expect(service.close({ project, number: 1 }).row.status).toBe('closed');
    expect(() => service.close({ project, number: 1 })).toThrow(NativePrError);
    await expect(
      service.listPulls({ project: { ...project, gitHost: 'github' }, state: 'open', limit: 5 }),
    ).rejects.toThrow(NativePrError);
    await expect(service.getDetail({ project, number: 99 })).rejects.toThrow('not found');
  });

  it('listPullsForBranch: branch-scoped rows carry linked_epic; non-hosted throws', async () => {
    const projectId = `npr-${uuidv4().slice(0, 8)}`;
    const project = makeProject(projectId);
    const branch = 'feature/reliability';
    const { headSha } = await seedHostedRepoWithBranch(projectId, branch);
    const service = createNativePrService({ stmts, broadcast: () => {} });

    // Epic whose feature branch IS the pushed branch.
    const board = getOrCreateBoard(stmts, projectId);
    const epicId = uuidv4();
    stmts.createKanbanEpic.run(epicId, board.board.id, 'Reliability', null, '#111', 0, null);
    const { getDb } = await import('../db.js');
    getDb().prepare('UPDATE kanban_epics SET pr_base_branch = ? WHERE id = ?').run(branch, epicId);

    // PR whose head IS the feature branch → relation `integration`.
    service.createOrGetOpenPr({
      project,
      headBranch: branch,
      baseBranch: 'main',
      headSha,
      title: 'Ship reliability',
      body: '',
      author: TEST_PR_AUTHOR,
    });

    const rows = service.listPullsForBranch({ project, branch });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ number: 1, head: branch, base: 'main' });
    expect(rows[0].linked_epic).toMatchObject({
      id: epicId,
      relation: 'integration',
      feature_branch: branch,
    });

    // Guard: a non-hosted project throws rather than returning []. The board
    // endpoint relies on this surfacing (5xx) instead of masking as "no PRs".
    expect(() =>
      service.listPullsForBranch({ project: { ...project, gitHost: 'github' }, branch }),
    ).toThrow(NativePrError);
  });

  it('retargetBase: repoints an open PR onto another base, recomputes diff, guards invalid targets', async () => {
    const projectId = `npr-${uuidv4().slice(0, 8)}`;
    const project = makeProject(projectId);
    const branch = 'agent-hub/dev/session-basere00';
    const { work, headSha } = await seedHostedRepoWithBranch(projectId, branch);

    // A second base branch to retarget onto.
    git(work, 'checkout main');
    git(work, 'checkout -b develop');
    git(work, 'push -u origin develop');
    git(work, 'checkout main');

    const broadcasts: Array<Record<string, unknown>> = [];
    const service = createNativePrService({
      stmts,
      broadcast: (data) => broadcasts.push(data),
    });
    service.createOrGetOpenPr({
      project,
      headBranch: branch,
      baseBranch: 'main',
      headSha,
      title: 'Repoint me',
      body: '',
      author: TEST_PR_AUTHOR,
    });

    // Successful retarget updates the row and broadcasts an edit.
    const { row } = await service.retargetBase({ project, number: 1, baseBranch: 'develop' });
    expect(row.base_branch).toBe('develop');
    expect(broadcasts.at(-1)).toMatchObject({
      type: 'native_pr_update',
      prNumber: 1,
      action: 'edited',
    });
    // getDetail recomputes against the new base with no extra plumbing.
    const detail = await service.getDetail({ project, number: 1 });
    expect(detail.pr).toMatchObject({ base: 'develop' });

    // No-op retarget (same base) returns the row without a fresh broadcast.
    const before = broadcasts.length;
    const noop = await service.retargetBase({ project, number: 1, baseBranch: 'develop' });
    expect(noop.row.base_branch).toBe('develop');
    expect(broadcasts.length).toBe(before);

    // A base that isn't on the hosted repo 404s.
    await expect(
      service.retargetBase({ project, number: 1, baseBranch: 'nope-missing' }),
    ).rejects.toThrow(/not found/);

    // Base equal to the head branch is refused.
    await expect(service.retargetBase({ project, number: 1, baseBranch: branch })).rejects.toThrow(
      /cannot equal/,
    );

    // An unsafe branch name is refused.
    await expect(
      service.retargetBase({ project, number: 1, baseBranch: '../evil' }),
    ).rejects.toThrow(/invalid base branch/);

    // A closed PR locks the base branch.
    service.close({ project, number: 1 });
    await expect(service.retargetBase({ project, number: 1, baseBranch: 'main' })).rejects.toThrow(
      /locked/,
    );
  });

  it('records on the PR that its merge message was redacted', async () => {
    const { BANNED_TOKENS_PATH } = await import('../banned-tokens.js');
    const { bannedTokensFile } = await import('../test/banned-tokens-fixture.js');
    const projectId = `npr-${uuidv4().slice(0, 8)}`;
    const project = makeProject(projectId);
    const branch = 'agent-hub/dev/session-redact01';
    const work = path.join(os.tmpdir(), `npr-redact-${projectId}`);
    mkdirSync(path.join(work, '.agent-hub'), { recursive: true });
    execSync('git init --initial-branch=main', { cwd: work, stdio: 'pipe' });
    git(work, 'config user.email "t@example.com"');
    git(work, 'config user.name "T"');
    writeFileSync(path.join(work, BANNED_TOKENS_PATH), bannedTokensFile('acmetracker'));
    git(work, 'add .');
    git(work, 'commit -m "ban list"');
    git(work, `checkout -b ${branch}`);
    writeFileSync(path.join(work, 'feature.txt'), 'feature\n');
    git(work, 'add .');
    git(work, 'commit -m "add feature"');
    const headSha = git(work, 'rev-parse HEAD');
    const bare = gitHostRepoPath(projectId);
    git(work, `clone --bare "${work}" "${bare}"`);

    const service = createNativePrService({ stmts, broadcast: () => {} });
    service.createOrGetOpenPr({
      project,
      headBranch: branch,
      baseBranch: 'main',
      headSha,
      title: 'Add feature',
      body: 'Needed by Acme Tracker.',
      author: TEST_PR_AUTHOR,
    });
    const result = await service.merge({ project, number: 1, mergeMethod: 'squash', actor: 'u1' });
    expect(result.ok).toBe(true);
    expect(git(bare, 'log --format=%B -n1 refs/heads/main')).toContain('Needed by [redacted].');

    const { reviews } = await service.getDetail({ project, number: 1 });
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({ state: 'COMMENTED' });
    expect(reviews[0].body).toContain('test name');
  });
});

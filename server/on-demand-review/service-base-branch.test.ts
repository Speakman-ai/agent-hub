/**
 * Choosing the branch an on-demand review compares against: the default path
 * unchanged, an explicit branch, refusals, the remembered choice per session,
 * the branch list, and that the session's PR base is never touched. The
 * reviewer, the diff and the desktop machine are fakes.
 */
import '../test/setup.js';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { getDb, getStmts } from '../db.js';
import type { AgentLookup, Project } from '../types.js';
import type { DesktopRunnerRegistry } from '../desktop-runner/registry.js';
import type { ReviewerRunResult } from '../finalize/reviewer-dispatch.js';
import { createOnDemandReviewService, type OnDemandReviewDeps } from './service.js';
import { WorkingTreeDiffError, type WorkingTreeReviewDiff } from './working-tree-diff.js';

const OWNER = 'user-owner';

function project(): Project {
  return {
    id: `proj-${uuidv4().slice(0, 6)}`,
    name: 'Proj',
    cwd: '/tmp/proj',
    agents: [
      { id: 'dev', name: 'Dev', role: 'dev', engine: 'claude-code' },
      { id: 'rev', name: 'Reviewer', role: 'reviewer', engine: 'claude-code' },
    ],
  } as unknown as Project;
}

function seedSession(opts: { desktop?: boolean; prBase?: string | null } = {}): string {
  const id = `odrb-${uuidv4().slice(0, 8)}`;
  getDb()
    .prepare(
      `INSERT INTO sessions (id, agent_id, name, created_at, updated_at, owner_user_id,
         worktree_path, runner_kind, runner_machine_id, runner_machine_name, pr_base_branch)
       VALUES (?, 'dev', 'Session', datetime('now'), datetime('now'), ?, '/tmp/worktree', ?, ?, ?, ?)`,
    )
    .run(
      id,
      OWNER,
      opts.desktop ? 'desktop' : null,
      opts.desktop ? 'mac-1' : null,
      opts.desktop ? 'Laptop' : null,
      opts.prBase ?? null,
    );
  return id;
}

function diff(source: 'remote' | 'local' | 'none' = 'remote'): WorkingTreeReviewDiff {
  return {
    baseSha: 'a'.repeat(40),
    headSha: 'b'.repeat(40),
    changedFiles: ['a.ts'],
    unifiedDiff: 'diff --git a/a.ts b/a.ts\n+x',
    omittedFileCount: 0,
    omittedFiles: [],
    severedPatch: false,
    diffDegraded: false,
    fileListUnavailable: false,
    baseSource: source,
    noChanges: false,
  };
}

function setup(over: Partial<OnDemandReviewDeps> = {}) {
  const proj = project();
  const runReviewer = vi.fn(
    async (): Promise<ReviewerRunResult> => ({ verdict: 'approved', threads: [] }),
  );
  const collectLocalDiff = vi.fn(async (_args: { baseBranch: string }) => diff());
  const deps: OnDemandReviewDeps = {
    db: getDb(),
    stmts: getStmts(),
    broadcast: vi.fn(),
    findAgent: () => ({ project: proj }) as unknown as AgentLookup,
    isLocalServer: () => true,
    runReviewer,
    collectLocalDiff,
    localDefaultBranch: async () => 'main',
    ...over,
  };
  return {
    service: createOnDemandReviewService(deps),
    runReviewer,
    collectLocalDiff: deps.collectLocalDiff as typeof collectLocalDiff,
  };
}

async function run(
  service: ReturnType<typeof setup>['service'],
  sessionId: string,
  baseBranch?: string | null,
) {
  const result = service.start({
    sessionId,
    userId: OWNER,
    ...(baseBranch !== undefined ? { baseBranch } : {}),
  });
  if (result.kind === 'refused') return result;
  await (result as { done: Promise<void> }).done;
  return result;
}

function prBase(sessionId: string): string | null {
  return (
    getDb().prepare('SELECT pr_base_branch FROM sessions WHERE id = ?').get(sessionId) as {
      pr_base_branch: string | null;
    }
  ).pr_base_branch;
}

describe('on-demand review base branch', () => {
  it('keeps the default path unchanged: same diff arguments, nothing remembered', async () => {
    const { service, collectLocalDiff } = setup();
    const sessionId = seedSession();
    await run(service, sessionId);
    expect(collectLocalDiff.mock.calls).toEqual([
      [{ folder: '/tmp/worktree', baseBranch: 'main' }],
    ]);
    expect(service.latest(sessionId)).toMatchObject({
      baseBranch: 'main',
      baseChosen: false,
      baseSource: 'remote',
    });
    expect(service.baseChoice(sessionId)).toBeNull();
  });

  it('reviews against a chosen branch, names it, stores it and remembers it', async () => {
    const { service, collectLocalDiff, runReviewer } = setup();
    const sessionId = seedSession();
    await run(service, sessionId, 'release/2.3');
    expect(collectLocalDiff).toHaveBeenCalledWith({
      folder: '/tmp/worktree',
      baseBranch: 'release/2.3',
      strictBase: true,
    });
    const args = (
      runReviewer.mock.calls[0] as unknown as [{ baseBranch: string; onDemand: { label: string } }]
    )[0];
    expect(args.baseBranch).toBe('release/2.3');
    expect(args.onDemand.label).toMatch(/against `release\/2\.3` \(origin\)/);
    expect(service.latest(sessionId)).toMatchObject({
      baseBranch: 'release/2.3',
      baseChosen: true,
      baseSource: 'remote',
    });
    expect(service.baseChoice(sessionId)).toBe('release/2.3');

    // The next review with no pick uses the remembered branch.
    await run(service, sessionId);
    expect(collectLocalDiff).toHaveBeenLastCalledWith({
      folder: '/tmp/worktree',
      baseBranch: 'release/2.3',
      strictBase: true,
    });

    // Use project default forgets it and reviews against the default.
    await run(service, sessionId, null);
    expect(collectLocalDiff).toHaveBeenLastCalledWith({
      folder: '/tmp/worktree',
      baseBranch: 'main',
    });
    expect(service.baseChoice(sessionId)).toBeNull();
  });

  it('remembers per session, not per project', async () => {
    const { service } = setup();
    const a = seedSession();
    const b = seedSession();
    await run(service, a, 'release/2.3');
    expect(service.baseChoice(a)).toBe('release/2.3');
    expect(service.baseChoice(b)).toBeNull();
  });

  it('names the remote the base came from', async () => {
    const { service, runReviewer } = setup({
      collectLocalDiff: vi.fn(async () => ({ ...diff('remote'), baseRemote: 'upstream' })),
    });
    const sessionId = seedSession();
    await run(service, sessionId, 'release/3.0');
    expect(service.latest(sessionId)).toMatchObject({
      baseSource: 'remote',
      baseRemote: 'upstream',
    });
    const args = (runReviewer.mock.calls[0] as unknown as [{ onDemand: { label: string } }])[0];
    expect(args.onDemand.label).toMatch(/\(upstream\)/);
  });

  it('says when the branch has no origin copy', async () => {
    const { service } = setup({ collectLocalDiff: vi.fn(async () => diff('local')) });
    const sessionId = seedSession();
    await run(service, sessionId, 'wip-experiment');
    expect(service.latest(sessionId)).toMatchObject({
      baseBranch: 'wip-experiment',
      baseSource: 'local',
    });
  });

  it('refuses a branch that does not exist, runs nothing and does not remember it', async () => {
    const { service, runReviewer } = setup({
      collectLocalDiff: vi.fn(async () => {
        throw new WorkingTreeDiffError(
          'no_base',
          'There is no branch named nope here or on origin. Choose another branch.',
        );
      }),
    });
    const sessionId = seedSession();
    await run(service, sessionId, 'nope');
    expect(runReviewer).not.toHaveBeenCalled();
    expect(service.latest(sessionId)).toMatchObject({ status: 'failed' });
    expect(service.latest(sessionId)?.message).toMatch(/no branch named nope/);
    expect(service.baseChoice(sessionId)).toBeNull();
  });

  it('treats choosing the default branch as no choice and forgets an earlier one', async () => {
    const { service, collectLocalDiff } = setup();
    const sessionId = seedSession();
    await run(service, sessionId, 'release/2.3');
    await run(service, sessionId, 'main');
    expect(collectLocalDiff).toHaveBeenLastCalledWith({
      folder: '/tmp/worktree',
      baseBranch: 'main',
    });
    expect(service.baseChoice(sessionId)).toBeNull();
  });

  it.each(['-oops', 'a..b', 'has space', 'x.lock', 'a:b', 'bad\u0007', '--upload-pack=x', ''])(
    'refuses the unsafe name %j before anything runs',
    (name) => {
      const { service, collectLocalDiff } = setup();
      const sessionId = seedSession();
      expect(service.start({ sessionId, userId: OWNER, baseBranch: name })).toMatchObject({
        kind: 'refused',
        error: 'invalid_base_branch',
      });
      expect(collectLocalDiff).not.toHaveBeenCalled();
    },
  );

  it("never changes the session's PR base", async () => {
    const { service, collectLocalDiff } = setup();
    const sessionId = seedSession({ prBase: 'develop' });
    await run(service, sessionId);
    expect(collectLocalDiff).toHaveBeenLastCalledWith({
      folder: '/tmp/worktree',
      baseBranch: 'develop',
    });
    await run(service, sessionId, 'release/2.3');
    await run(service, sessionId, null);
    expect(prBase(sessionId)).toBe('develop');
    const card = getDb()
      .prepare('SELECT COUNT(*) AS n FROM kanban_cards WHERE session_id = ?')
      .get(sessionId) as { n: number };
    expect(card.n).toBe(0);
  });

  it('lists local branches with the remembered and recent ones first', async () => {
    const listLocalBranches = vi.fn(async () => [
      { name: 'feature-x', local: true, remote: true, committedAt: 300 },
      { name: 'main', local: true, remote: true, committedAt: 200 },
      { name: 'release/2.3', local: false, remote: true, committedAt: 100 },
      { name: 'wip', local: true, remote: false, committedAt: 50 },
    ]);
    const { service } = setup({ listLocalBranches });
    const sessionId = seedSession();
    await run(service, sessionId, 'wip');
    await run(service, sessionId, 'release/2.3');
    const res = await service.branches({ sessionId });
    expect(res.kind).toBe('ok');
    if (res.kind !== 'ok') return;
    expect(res.branches.supported).toBe(true);
    expect(res.branches.defaultBranch).toBe('main');
    expect(res.branches.baseChoice).toBe('release/2.3');
    expect(res.branches.branches.map((b) => b.name)).toEqual([
      'release/2.3',
      'wip',
      'feature-x',
      'main',
    ]);
    expect(res.branches.branches.find((b) => b.name === 'main')?.isDefault).toBe(true);
    expect(res.branches.branches[1]).toMatchObject({ recent: true, remote: false });
    expect(listLocalBranches).toHaveBeenCalledWith({ folder: '/tmp/worktree', query: null });
  });

  describe('desktop-run sessions', () => {
    function registry(capabilities: string[]) {
      const emitter = new EventEmitter();
      const requestReviewDiff = vi.fn(async () => ({
        ok: true as const,
        diff: diff() as unknown,
      }));
      const requestReviewBranches = vi.fn(async () =>
        capabilities.includes('review-branches')
          ? {
              ok: true as const,
              branches: [{ name: 'release/2.3', local: false, remote: true, committedAt: 1 }],
            }
          : {
              ok: false as const,
              code: 'unsupported' as const,
              message: 'The desktop app on Laptop is too old to list branches.',
            },
      );
      const reg = {
        getRunner: vi.fn(() => ({ automatedTurns: true, capabilities })),
        supports: vi.fn((_u: string, _m: string, c: string) => capabilities.includes(c)),
        canListReviewBranches: vi.fn(() => capabilities.includes('review-branches')),
        requestReviewDiff,
        requestReviewBranches,
        on: emitter.on.bind(emitter),
        off: emitter.off.bind(emitter),
      };
      return {
        registry: reg as unknown as DesktopRunnerRegistry,
        requestReviewDiff,
        requestReviewBranches,
      };
    }

    it('asks the machine for the diff against the chosen branch, strictly', async () => {
      const r = registry(['review-turn', 'review-working-tree', 'review-branches']);
      const { service, collectLocalDiff } = setup({
        isLocalServer: () => false,
        desktop: { registry: r.registry, defaultBranch: async () => 'main' },
      });
      const sessionId = seedSession({ desktop: true });
      await run(service, sessionId, 'release/2.3');
      expect(collectLocalDiff).not.toHaveBeenCalled();
      expect(r.requestReviewDiff).toHaveBeenCalledWith(OWNER, 'mac-1', {
        sessionId,
        remoteProjectId: expect.any(String),
        baseBranch: 'release/2.3',
        scope: 'working_tree',
        strictBase: true,
      });
    });

    it('lists the branches from the machine', async () => {
      const r = registry(['review-turn', 'review-working-tree', 'review-branches']);
      const { service } = setup({
        isLocalServer: () => false,
        desktop: { registry: r.registry, defaultBranch: async () => 'main' },
      });
      const sessionId = seedSession({ desktop: true });
      const res = await service.branches({ sessionId, query: 'rel' });
      expect(r.requestReviewBranches).toHaveBeenCalledWith(OWNER, 'mac-1', {
        sessionId,
        remoteProjectId: expect.any(String),
        query: 'rel',
      });
      expect(res).toMatchObject({
        kind: 'ok',
        branches: { supported: true, branches: [{ name: 'release/2.3', remote: true }] },
      });
    });

    it('falls back to a typed name on an app too old to list branches', async () => {
      const r = registry(['review-turn', 'review-working-tree']);
      const { service } = setup({
        isLocalServer: () => false,
        desktop: { registry: r.registry, defaultBranch: async () => 'main' },
      });
      const sessionId = seedSession({ desktop: true });
      const res = await service.branches({ sessionId });
      expect(res).toMatchObject({
        kind: 'ok',
        branches: { supported: false, message: expect.stringMatching(/too old/) },
      });
    });

    it('refuses a chosen branch on an app too old to resolve one, without asking for a diff', async () => {
      // The finding's case: the branch is local and on upstream, not origin;
      // an older app would quietly diff against the local copy.
      const r = registry(['review-turn', 'review-working-tree']);
      const { service, runReviewer } = setup({
        isLocalServer: () => false,
        desktop: { registry: r.registry, defaultBranch: async () => 'main' },
      });
      const sessionId = seedSession({ desktop: true });
      await run(service, sessionId, 'release/2.3');
      expect(r.requestReviewDiff).not.toHaveBeenCalled();
      expect(runReviewer).not.toHaveBeenCalled();
      expect(service.latest(sessionId)).toMatchObject({ status: 'failed' });
      expect(service.latest(sessionId)?.message).toMatch(
        /too old to review against a chosen branch/,
      );
      expect(service.baseChoice(sessionId)).toBeNull();
    });

    it('still reviews against the default on an app too old to resolve a chosen branch', async () => {
      const r = registry(['review-turn', 'review-working-tree']);
      const { service, runReviewer } = setup({
        isLocalServer: () => false,
        desktop: { registry: r.registry, defaultBranch: async () => 'main' },
      });
      const sessionId = seedSession({ desktop: true });
      await run(service, sessionId);
      expect(r.requestReviewDiff).toHaveBeenCalledWith(
        OWNER,
        'mac-1',
        expect.not.objectContaining({ strictBase: true }),
      );
      expect(runReviewer).toHaveBeenCalled();
    });
  });
});

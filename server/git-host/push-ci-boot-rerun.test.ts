/**
 * A Hub restart sweeps in-flight push CI (git_push) and PR CI (pr_push) runs
 * to infra_error, and boot-retrigger skips them (no worktree, sentinel card),
 * so a PR head whose checks were pending never got a checks-passed event.
 * Boot now re-runs CI for exactly the head the restart interrupted.
 *
 * A restart is `vi.resetModules()` plus fresh imports over the same SQLite
 * file and hosted bare repo, then the boot sweep. The job phase is mocked:
 * no docker, no CLI.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import type { FinalizeRunRow, Project, RouteDeps, Stmts } from '../types.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
}

const CI_YAML = [
  'version: 2',
  'on: [push]',
  'timeout_minutes: 10',
  'jobs:',
  '  unit:',
  '    runs-on: ubuntu-24.04',
  '    steps:',
  '      - name: test',
  '        run: echo ok',
].join('\n');

function commitFile(work: string, file: string, body = `${file}\n`): string {
  mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
  writeFileSync(path.join(work, file), body);
  git(work, ['add', '-A']);
  git(work, ['commit', '-q', '-m', file]);
  return git(work, ['rev-parse', 'HEAD']);
}

interface World {
  project: Project;
  work: string;
  bare: string;
  branch: string;
  headSha: string;
  prNumber: number;
  baseTip: string;
  ciRunId: string;
}

function publishBranch(w: Pick<World, 'work' | 'bare' | 'branch'>): void {
  git(w.bare, ['fetch', '-q', w.work, `+HEAD:refs/heads/${w.branch}`]);
}

/** Inserts a push/PR CI row the way runCiForSha does, left in flight. */
function insertCiRun(
  stmts: Stmts,
  project: Project,
  branch: string,
  headSha: string,
  trigger: 'pr_push' | 'git_push',
  key: string,
): string {
  const sessionId = uuidv4();
  stmts.createSession.run(sessionId, 'ci-push', 'CI', 'claude-code', 'none', 0, 0, 1);
  const runId = uuidv4();
  stmts.insertFinalizeRun.run(
    runId,
    'ci-push',
    sessionId,
    project.id,
    branch,
    headSha,
    key,
    'running',
    null,
    trigger,
    null,
    'system',
    'Agent Hub CI',
    'ci@agent-hub.local',
    null,
    Date.now(),
    'checks',
  );
  stmts.upsertFinalizeRunJob.run(runId, 'unit', '', 'running', null, Date.now(), null, 'a');
  return runId;
}

/**
 * Hub before the restart: an Auto Merge push of a head Finalize had not
 * validated (a "push anyway"), so its merge waits on PR CI, which was running.
 */
async function pendingPrCiBeforeRestart(): Promise<World> {
  vi.resetModules();
  const { getStmts } = await import('../db.js');
  const stmts = getStmts();
  const { createHostedRepo, gitHostRepoPath } = await import('./repo-store.js');
  const { createNativePrService } = await import('../native-pr/service.js');
  const { stampPushedAutomationLevel } = await import('../finalize/pr-merge-intent.js');
  const { lockSessionAfterFinalizePush } = await import('../finalize/post-push-session-lock.js');

  const projectId = `boot-ci-${uuidv4().slice(0, 8)}`;
  const work = path.join(os.tmpdir(), `${projectId}-work`);
  mkdirSync(work, { recursive: true });
  git(work, ['init', '-q', '--initial-branch=main']);
  git(work, ['config', 'user.email', 't@example.com']);
  git(work, ['config', 'user.name', 'T']);
  const baseTip = commitFile(work, '.agent-hub/ci.yaml', CI_YAML);
  await createHostedRepo({ id: projectId, cwd: work, repoUrl: null }, {});
  const bare = gitHostRepoPath(projectId);
  const branch = `agent-hub/dev/session-${projectId.slice(-8)}`;
  const headSha = commitFile(work, 'feature.txt');
  publishBranch({ work, bare, branch });

  const project = {
    id: projectId,
    name: projectId,
    cwd: work,
    ahw: '',
    gitHost: 'agenthub',
    branchProtection: { requiredChecks: true },
    deleteBranchOnMerge: true,
  } as Project;

  const sessionId = uuidv4();
  stmts.createSession.run(sessionId, 'dev', 'dev session', 'claude-code', 'sonnet', 1, 0, 1);
  stmts.updateSessionFinalizeAutomation.run('merge', sessionId);
  stmts.updateSessionWorktreePath.run(work, `session-${sessionId}`, sessionId);

  const service = createNativePrService({ stmts, broadcast: () => {} });
  const row = service.createOrGetOpenPr({
    project,
    headBranch: branch,
    baseBranch: 'main',
    headSha,
    title: 'Feature',
    body: '',
    author: '00000000-0000-4000-8000-000000000010',
  }).row;
  const prUrl = `/projects/${projectId}/pulls/${row.number}`;

  const runId = uuidv4();
  stmts.insertFinalizeRun.run(
    runId,
    'card-x',
    sessionId,
    projectId,
    branch,
    headSha,
    `boot|${uuidv4()}`,
    'queued',
    null,
    'agent_block',
    work,
    'user',
    'Test',
    't@example.com',
    null,
    Date.now(),
    'full',
  );
  stmts.setFinalizeRunPushedHeadSha.run(headSha, runId);
  stmts.updateFinalizeRunPrUrl.run(prUrl, runId);
  stmts.markFinalizeRunPushed.run(runId);
  const session = stmts.getSession.get(sessionId) as Parameters<
    typeof stampPushedAutomationLevel
  >[2];
  stampPushedAutomationLevel(stmts, runId, session, true);
  lockSessionAfterFinalizePush(stmts, sessionId);

  const ciRunId = insertCiRun(
    stmts,
    project,
    branch,
    headSha,
    'pr_push',
    `git-push|${projectId}|${headSha}`,
  );

  return { project, work, bare, branch, headSha, prNumber: row.number, baseTip, ciRunId };
}

/** A green job phase that records its job row, as the real runner does. */
const okJobPhase = () =>
  vi.fn(async (deps: { stmts: Stmts }, opts: { runId: string }) => {
    deps.stmts.upsertFinalizeRunJob.run(opts.runId, 'unit', '', 'passed', 0, 1, 2, 'a');
    return { status: 'success' as const, stepResults: [], activeSecondsBilled: 1 };
  });

/** Hub after the restart: fresh modules, the boot sweep, then the boot steps. */
async function boot(
  w: World,
  opts: { runJobPhase?: ReturnType<typeof okJobPhase>; maxGenerations?: number } = {},
) {
  vi.resetModules();
  const { getStmts } = await import('../db.js');
  const stmts = getStmts() as Stmts;
  const { failStuckFinalizeRunsOnBoot } = await import('../finalize/boot-recovery.js');
  failStuckFinalizeRunsOnBoot(stmts);

  const { createNativePrService } = await import('../native-pr/service.js');
  const runner = await import('../finalize/automation-runner.js');
  const pushCi = await import('./push-ci.js');
  const { rerunInterruptedCiOnBoot } = await import('./push-ci-boot-rerun.js');
  const service = createNativePrService({ stmts, broadcast: () => {} });
  const merge = vi.fn(service.merge.bind(service));
  runner.setFinalizeAutomationRouteDeps({
    stmts,
    nativePr: { ...service, merge },
    broadcast: () => {},
    config: {},
    findProject: (id: string) => (id === w.project.id ? w.project : undefined),
    findAgent: () => null,
    activeProcesses: new Map(),
  } as unknown as RouteDeps);

  // index.ts wires the hook the same way; keep the promise so the test can await it.
  const hookRuns: Promise<void>[] = [];
  const checksPassed = vi.fn();
  pushCi.setChecksPassedHook((args) => {
    checksPassed(args);
    hookRuns.push(runner.maybeAutoMergeAfterChecks({ project: args.project, branch: args.branch }));
  });

  const mergeResults = await runner.recoverDroppedMergesOnBoot([w.project]);
  const runJobPhase = opts.runJobPhase ?? okJobPhase();
  const rerun = await rerunInterruptedCiOnBoot([w.project], {
    stmts,
    broadcast: () => {},
    runJobPhase: runJobPhase as never,
    mergeSecrets: () => {},
    ...(opts.maxGenerations !== undefined ? { maxGenerations: opts.maxGenerations } : {}),
  });
  await rerun.done;
  await Promise.all(hookRuns);
  return { stmts, merge, mergeResults, rerun, runJobPhase, checksPassed };
}

function ciRunsForHead(stmts: Stmts, w: World): FinalizeRunRow[] {
  return (stmts.listFinalizeRunsForSha.all(w.project.id, w.headSha, w.headSha) as FinalizeRunRow[])
    .filter((r) => r.trigger_source === 'pr_push')
    .sort((a, b) => a.started_at - b.started_at);
}

function mainCommitsSinceBase(w: World): number {
  return Number(git(w.bare, ['rev-list', '--count', `${w.baseTip}..refs/heads/main`]));
}

function prStatus(stmts: Stmts, w: World): string {
  return (stmts.getPullRequestByNumber.get(w.project.id, w.prNumber) as { status: string }).status;
}

afterEach(async () => {
  (await import('./push-ci.js')).setChecksPassedHook(null);
});

describe('boot re-runs push/PR CI a restart interrupted', () => {
  it('re-runs the swept head, and its success merges the Auto Merge PR once', async () => {
    const w = await pendingPrCiBeforeRestart();
    const { stmts, merge, mergeResults, rerun, runJobPhase, checksPassed } = await boot(w);

    // Boot merge recovery alone leaves it waiting on checks.
    expect(mergeResults[0].outcome.kind).toBe('waiting');
    expect(rerun.results).toEqual([
      expect.objectContaining({ branch: w.branch, headSha: w.headSha, outcome: 'rerun' }),
    ]);
    expect(runJobPhase).toHaveBeenCalledOnce();
    expect(runJobPhase.mock.calls[0]).toEqual([
      expect.anything(),
      expect.objectContaining({ headSha: w.headSha, branch: w.branch }),
    ]);

    const runs = ciRunsForHead(stmts, w);
    expect(runs.map((r) => r.status)).toEqual(['infra_error', 'succeeded']);
    expect(runs[0].id).toBe(w.ciRunId);
    expect(checksPassed).toHaveBeenCalledWith(
      expect.objectContaining({ branch: w.branch, headSha: w.headSha, trigger: 'pr_push' }),
    );

    // The boot recovery's attempt is blocked on checks; the checks-passed one lands.
    expect(merge).toHaveBeenCalledTimes(2);
    expect(prStatus(stmts, w)).toBe('merged');
    expect(mainCommitsSinceBase(w)).toBe(1);
  });

  it('does not re-run a head that moved after the restart', async () => {
    const w = await pendingPrCiBeforeRestart();
    commitFile(w.work, 'by-hand.txt');
    publishBranch(w);

    const { stmts, rerun, runJobPhase } = await boot(w);

    expect(runJobPhase).not.toHaveBeenCalled();
    expect(rerun.results).toEqual([
      expect.objectContaining({
        branch: w.branch,
        headSha: w.headSha,
        outcome: 'skipped',
        reason: expect.stringContaining('head moved'),
      }),
    ]);
    expect(ciRunsForHead(stmts, w).map((r) => r.status)).toEqual(['infra_error']);
  });

  it('stops at the crash-loop cap and logs it', async () => {
    const w = await pendingPrCiBeforeRestart();
    const warn = vi.spyOn(console, 'warn');

    const { stmts, rerun, runJobPhase } = await boot(w, { maxGenerations: 1 });

    expect(runJobPhase).not.toHaveBeenCalled();
    expect(rerun.results).toEqual([
      expect.objectContaining({
        outcome: 'skipped',
        reason: expect.stringContaining('crash_loop_cap'),
      }),
    ]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('crash_loop_cap'));
    const [swept] = ciRunsForHead(stmts, w);
    expect(swept.failure_reason).toMatch(/^Finalize run interrupted \(server restart or crash\)/);
    expect(swept.failure_reason).toContain('not re-run automatically');
    warn.mockRestore();
  });

  it('a second boot does not start another run', async () => {
    const w = await pendingPrCiBeforeRestart();
    // The first boot's run never finishes before the second restart starts:
    // it is in flight, so that sweep counts it too.
    const hang = vi.fn(
      () =>
        new Promise<never>(() => {
          /* never settles */
        }),
    );
    const first = await (async () => {
      vi.resetModules();
      const { getStmts } = await import('../db.js');
      const stmts = getStmts() as Stmts;
      (await import('../finalize/boot-recovery.js')).failStuckFinalizeRunsOnBoot(stmts);
      const { rerunInterruptedCiOnBoot } = await import('./push-ci-boot-rerun.js');
      return rerunInterruptedCiOnBoot([w.project], {
        stmts,
        broadcast: () => {},
        runJobPhase: hang as never,
        mergeSecrets: () => {},
      });
    })();
    expect(first.results[0].outcome).toBe('rerun');
    await vi.waitFor(() => expect(hang).toHaveBeenCalledOnce());

    const second = await boot(w);
    expect(second.runJobPhase).toHaveBeenCalledOnce();
    const statuses = ciRunsForHead(second.stmts, w).map((r) => r.status);
    expect(statuses).toEqual(['infra_error', 'infra_error', 'succeeded']);

    // A third boot finds the head green: nothing to do.
    const third = await boot(w);
    expect(third.runJobPhase).not.toHaveBeenCalled();
    expect(third.rerun.results).toEqual([]);
    expect(ciRunsForHead(third.stmts, w)).toHaveLength(3);
  });

  it('boot recovery twice before the first re-run is recorded starts one run', async () => {
    const w = await pendingPrCiBeforeRestart();
    vi.resetModules();
    const { getStmts } = await import('../db.js');
    const stmts = getStmts() as Stmts;
    (await import('../finalize/boot-recovery.js')).failStuckFinalizeRunsOnBoot(stmts);
    const { rerunInterruptedCiOnBoot } = await import('./push-ci-boot-rerun.js');
    const runJobPhase = okJobPhase();
    const deps = {
      stmts,
      broadcast: () => {},
      runJobPhase: runJobPhase as never,
      mergeSecrets: () => {},
    };
    const [a, b] = await Promise.all([
      rerunInterruptedCiOnBoot([w.project], deps),
      rerunInterruptedCiOnBoot([w.project], deps),
    ]);
    await Promise.all([a.done, b.done]);

    expect(runJobPhase).toHaveBeenCalledOnce();
    expect(ciRunsForHead(stmts, w).map((r) => r.status)).toEqual(['infra_error', 'succeeded']);
  });

  it('runs CI on a default-branch head that moved past the interrupted run', async () => {
    vi.resetModules();
    const { getStmts } = await import('../db.js');
    const stmts = getStmts() as Stmts;
    const { createHostedRepo, gitHostRepoPath } = await import('./repo-store.js');
    const projectId = `boot-main-${uuidv4().slice(0, 8)}`;
    const work = path.join(os.tmpdir(), `${projectId}-work`);
    mkdirSync(work, { recursive: true });
    git(work, ['init', '-q', '--initial-branch=main']);
    git(work, ['config', 'user.email', 't@example.com']);
    git(work, ['config', 'user.name', 'T']);
    const interruptedSha = commitFile(work, '.agent-hub/ci.yaml', CI_YAML);
    await createHostedRepo({ id: projectId, cwd: work, repoUrl: null }, {});
    const bare = gitHostRepoPath(projectId);
    const project = {
      id: projectId,
      name: projectId,
      cwd: work,
      ahw: '',
      gitHost: 'agenthub',
      ciOnPush: { enabled: true },
    } as Project;
    const sweptId = insertCiRun(
      stmts,
      project,
      'main',
      interruptedSha,
      'git_push',
      `git-push|${projectId}|${interruptedSha}`,
    );
    // A release bump reaches main with no push notification, then the Hub restarts.
    const newHead = commitFile(work, 'VERSION', '2\n');
    git(bare, ['fetch', '-q', work, '+HEAD:refs/heads/main']);

    vi.resetModules();
    const fresh = (await import('../db.js')).getStmts() as Stmts;
    (await import('../finalize/boot-recovery.js')).failStuckFinalizeRunsOnBoot(fresh);
    const { rerunInterruptedCiOnBoot } = await import('./push-ci-boot-rerun.js');
    const runJobPhase = okJobPhase();
    const rerun = await rerunInterruptedCiOnBoot([project], {
      stmts: fresh,
      broadcast: () => {},
      runJobPhase: runJobPhase as never,
      mergeSecrets: () => {},
    });
    await rerun.done;

    expect(rerun.results).toEqual([
      expect.objectContaining({ branch: 'main', sweptRunId: sweptId, outcome: 'new_head' }),
    ]);
    expect(runJobPhase).toHaveBeenCalledOnce();
    expect(runJobPhase.mock.calls[0]).toEqual([
      expect.anything(),
      expect.objectContaining({ headSha: newHead, branch: 'main' }),
    ]);
    const latest = fresh.getLatestCiRunForBranch.get(projectId, 'main') as FinalizeRunRow;
    expect(latest).toMatchObject({ head_sha: newHead, status: 'succeeded' });
  });
});

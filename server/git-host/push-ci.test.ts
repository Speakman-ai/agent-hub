/**
 * Push-CI engine tests: real git bare repos + live test DB, with the job
 * phase stubbed (running real DinD/runners in unit tests is forbidden).
 */
import '../test/setup.js';
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { execSync } from 'child_process';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import os from 'os';
import { v4 as uuidv4 } from 'uuid';
import type { FinalizeRunRow, Project, Stmts } from '../types.js';

let stmts: Stmts;
let maybeRunPushCi: typeof import('./push-ci.js').maybeRunPushCi;
let maybeRunPrCi: typeof import('./push-ci.js').maybeRunPrCi;
let rerunCiRun: typeof import('./push-ci.js').rerunCiRun;
let isFeatureIntegrationBranch: typeof import('./push-ci.js').isFeatureIntegrationBranch;
let __clearPushCiQueues: typeof import('./push-ci.js').__clearPushCiQueues;
let setChecksPassedHook: typeof import('./push-ci.js').setChecksPassedHook;
let setPrChecksFailedHook: typeof import('./push-ci.js').setPrChecksFailedHook;
let setDefaultBranchBreakageHook: typeof import('./push-ci.js').setDefaultBranchBreakageHook;
let createHostedRepo: typeof import('./repo-store.js').createHostedRepo;
let gitHostRepoPath: typeof import('./repo-store.js').gitHostRepoPath;
let configDataDir: string;

beforeAll(async () => {
  const helpers = await import('../test/helpers.js');
  await helpers.getRequest(); // boots app + initDb into the test data dir
  stmts = (await import('../db.js')).stmts!;
  ({
    maybeRunPushCi,
    maybeRunPrCi,
    rerunCiRun,
    isFeatureIntegrationBranch,
    __clearPushCiQueues,
    setChecksPassedHook,
    setPrChecksFailedHook,
    setDefaultBranchBreakageHook,
  } = await import('./push-ci.js'));
  ({ createHostedRepo, gitHostRepoPath } = await import('./repo-store.js'));
  configDataDir = (await import('../config.js')).default.dataDir;
});

beforeEach(() => {
  __clearPushCiQueues();
});

function git(cwd: string, cmd: string): string {
  return execSync(`git ${cmd}`, { cwd, stdio: 'pipe' }).toString().trim();
}

const VALID_CI_YAML = [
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

/** Seed a hosted repo whose default branch carries a ci.yaml. */
async function seedHostedProject(
  opts: { ciYaml?: string | null; defaultBranch?: string } = {},
): Promise<{
  project: Project;
  headSha: string;
}> {
  const id = `pushci-${uuidv4().slice(0, 8)}`;
  const work = path.join(os.tmpdir(), `pushci-seed-${id}`);
  const defaultBranch = opts.defaultBranch ?? 'main';
  mkdirSync(work, { recursive: true });
  execSync(`git init --initial-branch=${defaultBranch}`, { cwd: work, stdio: 'pipe' });
  git(work, 'config user.email "t@example.com"');
  git(work, 'config user.name "T"');
  if (opts.ciYaml !== null) {
    mkdirSync(path.join(work, '.agent-hub'), { recursive: true });
    writeFileSync(path.join(work, '.agent-hub', 'ci.yaml'), opts.ciYaml ?? VALID_CI_YAML);
  }
  writeFileSync(path.join(work, 'src.txt'), 'code\n');
  git(work, 'add -A');
  git(work, 'commit -m initial');
  await createHostedRepo({ id, cwd: work, repoUrl: null }, {});
  const headSha = git(gitHostRepoPath(id), `rev-parse refs/heads/${defaultBranch}`);
  const project = {
    id,
    name: id,
    cwd: '',
    ahw: '',
    gitHost: 'agenthub',
    ciOnPush: { enabled: true },
  } as Project;
  return { project, headSha };
}

function runRowFor(project: Project, sha: string): FinalizeRunRow | undefined {
  return stmts.getFinalizeRunByIdempotencyKey.get(`git-push|${project.id}|${sha}`) as
    | FinalizeRunRow
    | undefined;
}

describe('push CI engine', () => {
  it('runs ci.yaml jobs on a default-branch push and records a succeeded run', async () => {
    const { project, headSha } = await seedHostedProject();
    const broadcasts: Array<Record<string, unknown>> = [];
    const runJobPhase = vi.fn(async (_deps: unknown, opts: Record<string, unknown>) => {
      // The clone handed to the job phase is a real checkout of the sha.
      expect(git(String(opts.worktreePath), 'rev-parse HEAD')).toBe(headSha);
      expect(existsSync(path.join(String(opts.worktreePath), 'src.txt'))).toBe(true);
      return { status: 'success' as const, stepResults: [], activeSecondsBilled: 1 };
    });

    await maybeRunPushCi(project, ['refs/heads/main'], {
      stmts,
      broadcast: (d) => broadcasts.push(d),
      runJobPhase: runJobPhase as never,
      mergeSecrets: () => {},
    });

    expect(runJobPhase).toHaveBeenCalledOnce();
    const callOpts = runJobPhase.mock.calls[0][1] as Record<string, unknown>;
    expect(callOpts).toMatchObject({ branch: 'main', headSha, projectId: project.id });

    const run = runRowFor(project, headSha);
    expect(run).toMatchObject({
      status: 'succeeded',
      trigger_source: 'git_push',
      mode: 'checks',
      branch: 'main',
      head_sha: headSha,
    });
    expect(run?.ended_at).toBeTruthy();
    // Ephemeral clone is removed afterwards.
    expect(existsSync(String(callOpts.worktreePath))).toBe(false);
    // Sentinel log session exists for step output.
    expect(run?.session_id).toBeTruthy();
    expect(
      broadcasts.some((b) => b.type === 'finalize_run_phase_changed' && b.status === 'succeeded'),
    ).toBe(true);
  });

  it('fires the checks-passed hook on a successful run (drives deferred auto-merge)', async () => {
    const { project, headSha } = await seedHostedProject();
    const calls: Array<{ branch: string; headSha: string; trigger: string }> = [];
    setChecksPassedHook((a) => {
      calls.push({ branch: a.branch, headSha: a.headSha, trigger: a.trigger });
    });
    try {
      await maybeRunPushCi(project, ['refs/heads/main'], {
        stmts,
        broadcast: () => {},
        runJobPhase: vi.fn(async () => ({
          status: 'success' as const,
          stepResults: [],
          activeSecondsBilled: 1,
        })) as never,
        mergeSecrets: () => {},
      });
    } finally {
      setChecksPassedHook(null); // don't leak the hook into sibling tests
    }
    expect(calls).toEqual([{ branch: 'main', headSha, trigger: 'git_push' }]);
  });

  it('does NOT fire the checks-passed hook when jobs fail', async () => {
    const { project, headSha } = await seedHostedProject();
    let fired = false;
    setChecksPassedHook(() => {
      fired = true;
    });
    try {
      await maybeRunPushCi(project, ['refs/heads/main'], {
        stmts,
        broadcast: () => {},
        runJobPhase: vi.fn(async () => ({
          status: 'failure' as const,
          stepResults: [],
          activeSecondsBilled: 1,
        })) as never,
        mergeSecrets: () => {},
      });
    } finally {
      setChecksPassedHook(null);
    }
    expect(fired).toBe(false);
    expect(runRowFor(project, headSha)?.status).toBe('failed');
  });

  it('records checks_failed when jobs fail — report-only, no fix dispatch', async () => {
    const { project, headSha } = await seedHostedProject();
    await maybeRunPushCi(project, ['refs/heads/main'], {
      stmts,
      broadcast: () => {},
      runJobPhase: vi.fn(async () => ({
        status: 'failure' as const,
        stepResults: [],
        activeSecondsBilled: 1,
      })) as never,
      mergeSecrets: () => {},
    });
    expect(runRowFor(project, headSha)).toMatchObject({
      status: 'failed',
      failure_reason: 'checks_failed',
    });
  });

  it('records red default-branch instances and opens a breakage card; infra errors record nothing', async () => {
    const { project, headSha } = await seedHostedProject();
    await maybeRunPushCi(project, ['refs/heads/main'], {
      stmts,
      broadcast: () => {},
      runJobPhase: vi.fn(async (_deps: unknown, opts: { runId: string }) => {
        stmts.upsertFinalizeRunJob.run(opts.runId, 'unit', '', 'failed', 1, 1, 2, null);
        return { status: 'failure' as const, stepResults: [], activeSecondsBilled: 1 };
      }) as never,
      mergeSecrets: () => {},
    });
    const failing = stmts.listDefaultBranchFailures.all(project.id) as Array<{
      job_id: string;
      first_failing_sha: string;
      breakage_id: string;
    }>;
    expect(failing).toMatchObject([{ job_id: 'unit', first_failing_sha: headSha }]);
    const breakage = stmts.getOpenDefaultBranchBreakage.get(project.id) as {
      id: string;
      card_id: string | null;
    };
    expect(breakage.id).toBe(failing[0].breakage_id);
    expect(breakage.card_id).toBeTruthy();

    const other = await seedHostedProject();
    await maybeRunPushCi(other.project, ['refs/heads/main'], {
      stmts,
      broadcast: () => {},
      runJobPhase: vi.fn(async (_deps: unknown, opts: { runId: string }) => {
        stmts.upsertFinalizeRunJob.run(opts.runId, 'unit', '', 'failed', null, 1, 2, null);
        return { status: 'infra_error' as const, stepResults: [], activeSecondsBilled: 1 };
      }) as never,
      mergeSecrets: () => {},
    });
    expect(stmts.listDefaultBranchFailures.all(other.project.id)).toEqual([]);
  });

  it('dedupes by (project, sha): a replayed push does not re-run', async () => {
    const { project, headSha } = await seedHostedProject();
    const runJobPhase = vi.fn(async () => ({
      status: 'success' as const,
      stepResults: [],
      activeSecondsBilled: 1,
    }));
    const deps = {
      stmts,
      broadcast: () => {},
      runJobPhase: runJobPhase as never,
      mergeSecrets: () => {},
    };
    await maybeRunPushCi(project, ['refs/heads/main'], deps);
    await maybeRunPushCi(project, ['refs/heads/main'], deps);
    expect(runJobPhase).toHaveBeenCalledOnce();
    expect(runRowFor(project, headSha)?.status).toBe('succeeded');
  });

  it('skips when disabled, when not hosted, or when only a feature branch moved', async () => {
    const { project } = await seedHostedProject();
    const runJobPhase = vi.fn();
    const deps = {
      stmts,
      broadcast: () => {},
      runJobPhase: runJobPhase as never,
      mergeSecrets: () => {},
    };

    await maybeRunPushCi({ ...project, ciOnPush: { enabled: false } }, ['refs/heads/main'], deps);
    await maybeRunPushCi({ ...project, ciOnPush: undefined }, ['refs/heads/main'], deps);
    await maybeRunPushCi({ ...project, gitHost: 'github' }, ['refs/heads/main'], deps);
    await maybeRunPushCi(project, ['refs/heads/feature-x'], deps);
    expect(runJobPhase).not.toHaveBeenCalled();
  });

  it('recognizes configured feature integration branches and leaves them exempt from push CI', async () => {
    const { project } = await seedHostedProject();
    const boardId = uuidv4();
    stmts.createKanbanBoard.run(boardId, project.id, 'Board', 'TST');
    stmts.createKanbanEpic.run(uuidv4(), boardId, 'Feature A', null, '#6366F1', 0, null);
    const epic = (stmts.getKanbanEpics.all(boardId) as Array<{ id: string }>)[0];
    const row = stmts.getKanbanEpic.get(epic.id) as {
      name: string;
      description: string | null;
      color: string;
      autonomous: number;
      autonomous_interval: number;
      autonomous_max_concurrent: number;
      autonomous_model: string | null;
      orchestration_budgets_json?: string | null;
      labels?: string | null;
    };
    stmts.updateKanbanEpic.run(
      row.name,
      row.description,
      row.color,
      row.autonomous,
      row.autonomous_interval,
      row.autonomous_max_concurrent,
      row.autonomous_model,
      row.orchestration_budgets_json ?? null,
      'feature/feature-a',
      row.labels ?? null,
      epic.id,
    );

    expect(isFeatureIntegrationBranch(stmts, project.id, 'feature/feature-a')).toBe(true);

    const runJobPhase = vi.fn();
    await maybeRunPushCi(project, ['refs/heads/feature/feature-a'], {
      stmts,
      broadcast: () => {},
      runJobPhase: runJobPhase as never,
      mergeSecrets: () => {},
    });

    expect(runJobPhase).not.toHaveBeenCalled();
  });

  it('records ci_config_invalid for a missing or version-1 ci.yaml', async () => {
    const missing = await seedHostedProject({ ciYaml: null });
    const v1 = await seedHostedProject({
      ciYaml: 'version: 1\non: [push]\nsteps:\n  - name: t\n    run: echo ok\n',
    });
    const deps = {
      stmts,
      broadcast: () => {},
      runJobPhase: vi.fn() as never,
      mergeSecrets: () => {},
    };

    await maybeRunPushCi(missing.project, ['refs/heads/main'], deps);
    expect(runRowFor(missing.project, missing.headSha)).toMatchObject({
      status: 'failed',
      failure_reason: 'ci_config_invalid',
    });

    await maybeRunPushCi(v1.project, ['refs/heads/main'], deps);
    expect(runRowFor(v1.project, v1.headSha)).toMatchObject({
      status: 'failed',
      failure_reason: 'ci_config_invalid',
    });
  });

  it('step output written under the sentinel session survives FK enforcement', async () => {
    const { project, headSha } = await seedHostedProject();
    const runJobPhase = vi.fn(async (deps2: { stmts: Stmts }, opts: { sessionId: string }) => {
      // Simulate what the real step-runner does: persist an output line
      // as a session message — must not violate the messages FK.
      deps2.stmts.addMessage.run(
        uuidv4(),
        opts.sessionId,
        'system',
        '[stdout] hello from CI',
        null,
        null,
        null,
        JSON.stringify({ kind: 'finalize_step_output', stepIndex: 1 }),
        null,
        null,
        null,
      );
      return { status: 'success' as const, stepResults: [], activeSecondsBilled: 1 };
    });
    await maybeRunPushCi(project, ['refs/heads/main'], {
      stmts,
      broadcast: () => {},
      runJobPhase: runJobPhase as never,
      mergeSecrets: () => {},
    });
    const run = runRowFor(project, headSha)!;
    const messages = stmts.getMessages.all(run.session_id) as Array<{ content: string }>;
    expect(messages.some((m) => m.content.includes('hello from CI'))).toBe(true);
  });

  it('cleans up the ephemeral clone dir even on failure', async () => {
    const { project, headSha } = await seedHostedProject();
    let seenDir = '';
    await maybeRunPushCi(project, ['refs/heads/main'], {
      stmts,
      broadcast: () => {},
      runJobPhase: vi.fn(async (_d: unknown, opts: Record<string, unknown>) => {
        seenDir = String(opts.worktreePath);
        throw new Error('runner exploded');
      }) as never,
      mergeSecrets: () => {},
    });
    expect(runRowFor(project, headSha)).toMatchObject({
      status: 'failed',
      failure_reason: 'infra_error',
    });
    expect(seenDir).toContain(path.join(configDataDir, 'push-ci'));
    expect(existsSync(seenDir)).toBe(false);
  });
});

describe('PR-level CI (maybeRunPrCi) — session-validation passthrough', () => {
  it('runs only for pull requests targeting the repository default branch', async () => {
    const { project, headSha } = await seedHostedProject({ defaultBranch: 'trunk' });
    const runJobPhase = vi.fn(async () => ({
      status: 'success' as const,
      stepResults: [],
      activeSecondsBilled: 1,
    }));
    const deps = {
      stmts,
      broadcast: () => {},
      runJobPhase: runJobPhase as never,
      mergeSecrets: () => {},
    };

    await maybeRunPrCi(
      project,
      { number: 6, head_branch: 'trunk', base_branch: 'feature/integration' },
      deps,
    );
    expect(runJobPhase).not.toHaveBeenCalled();
    expect(runRowFor(project, headSha)).toBeUndefined();

    await maybeRunPrCi(project, { number: 7, head_branch: 'trunk', base_branch: 'trunk' }, deps);
    expect(runJobPhase).toHaveBeenCalledOnce();
  });

  it('skips entirely when the head sha was fully validated by Finalize', async () => {
    const { project, headSha } = await seedHostedProject();
    // Seed a fully-validated finalize run for this exact (branch, sha).
    const finRunId = uuidv4();
    stmts.insertFinalizeRun.run(
      finRunId,
      'card-x',
      null,
      project.id,
      'main',
      headSha,
      `test|${finRunId}`,
      'queued',
      null,
      'ui_button',
      null,
      'user',
      'Test User',
      't@example.com',
      null,
      Date.now(),
      'full',
    );
    stmts.markFinalizeRunReadyToPush.run(headSha, finRunId);

    const runJobPhase = vi.fn();
    await maybeRunPrCi(
      project,
      { number: 1, head_branch: 'main', base_branch: 'main' },
      { stmts, broadcast: () => {}, runJobPhase: runJobPhase as never, mergeSecrets: () => {} },
    );

    expect(runJobPhase).not.toHaveBeenCalled();
    expect(runRowFor(project, headSha)).toBeUndefined();
  });

  it('skips when Finalize validated the same sha on the session branch', async () => {
    const { project, headSha } = await seedHostedProject();
    const prBranch = 'feature/replay-upload-retry';
    git(gitHostRepoPath(project.id), `branch ${prBranch} ${headSha}`);

    // Regression for PR 291: Finalize validated the session worktree branch,
    // then pushed the currently checked-out feature branch as the native PR
    // head. The commit object is the same and should satisfy the passthrough.
    const finRunId = uuidv4();
    stmts.insertFinalizeRun.run(
      finRunId,
      'card-x',
      null,
      project.id,
      'agent-hub/agent-hub-dev/session-a93e0b3e',
      headSha,
      `test|${finRunId}`,
      'queued',
      null,
      'agent_block',
      null,
      'user',
      'Test User',
      't@example.com',
      null,
      Date.now(),
      'full',
    );
    stmts.markFinalizeRunReadyToPush.run(headSha, finRunId);

    const runJobPhase = vi.fn();
    await maybeRunPrCi(
      project,
      { number: 291, head_branch: prBranch, base_branch: 'main' },
      { stmts, broadcast: () => {}, runJobPhase: runJobPhase as never, mergeSecrets: () => {} },
    );

    expect(runJobPhase).not.toHaveBeenCalled();
    expect(runRowFor(project, headSha)).toBeUndefined();
  });

  it('runs CI for an unvalidated head and records trigger pr_push', async () => {
    const { project, headSha } = await seedHostedProject();
    const runJobPhase = vi.fn(async () => ({
      status: 'success' as const,
      stepResults: [],
      activeSecondsBilled: 1,
    }));

    await maybeRunPrCi(
      project,
      { number: 7, head_branch: 'main', base_branch: 'main' },
      { stmts, broadcast: () => {}, runJobPhase: runJobPhase as never, mergeSecrets: () => {} },
    );

    expect(runJobPhase).toHaveBeenCalledOnce();
    expect(runRowFor(project, headSha)).toMatchObject({
      status: 'succeeded',
      trigger_source: 'pr_push',
      branch: 'main',
      head_sha: headSha,
    });
  });

  it('skips silently when the head sha carries no ci.yaml', async () => {
    const { project, headSha } = await seedHostedProject({ ciYaml: null });
    const runJobPhase = vi.fn();
    await maybeRunPrCi(
      project,
      { number: 2, head_branch: 'main', base_branch: 'main' },
      { stmts, broadcast: () => {}, runJobPhase: runJobPhase as never, mergeSecrets: () => {} },
    );
    expect(runJobPhase).not.toHaveBeenCalled();
    expect(runRowFor(project, headSha)).toBeUndefined();
  });

  it('dedupes against a prior run of the same sha (either trigger)', async () => {
    const { project, headSha } = await seedHostedProject();
    const ok = async () => ({
      status: 'success' as const,
      stepResults: [],
      activeSecondsBilled: 1,
    });
    const first = vi.fn(ok);
    const second = vi.fn(ok);
    await maybeRunPushCi(project, ['refs/heads/main'], {
      stmts,
      broadcast: () => {},
      runJobPhase: first as never,
      mergeSecrets: () => {},
    });
    await maybeRunPrCi(
      project,
      { number: 3, head_branch: 'main', base_branch: 'main' },
      { stmts, broadcast: () => {}, runJobPhase: second as never, mergeSecrets: () => {} },
    );
    expect(first).toHaveBeenCalledOnce();
    expect(second).not.toHaveBeenCalled();
    expect(runRowFor(project, headSha)?.trigger_source).toBe('git_push');
  });
});

describe('PR-level CI — rejected configs', () => {
  it('fails loudly with ci_config_invalid when ci.yaml declares version 1', async () => {
    // `version: 1` is not a schema the parser accepts any more. A committed
    // v1 file is present-but-invalid, so PR CI must surface a red run the
    // author can act on rather than skipping as if CI were never configured.
    const v1 = [
      'version: 1',
      'on: [finalize, manual]',
      'timeout_minutes: 30',
      'steps:',
      '  - name: backend-tests',
      '    run: echo hi',
    ].join('\n');
    const { project, headSha } = await seedHostedProject({ ciYaml: v1 });
    const runJobPhase = vi.fn();
    await maybeRunPrCi(
      project,
      { number: 9, head_branch: 'main', base_branch: 'main' },
      { stmts, broadcast: () => {}, runJobPhase: runJobPhase as never, mergeSecrets: () => {} },
    );
    expect(runJobPhase).not.toHaveBeenCalled();
    expect(runRowFor(project, headSha)).toMatchObject({
      status: 'failed',
      failure_reason: 'ci_config_invalid',
    });
  });

  it('still skips silently when the commit has no ci.yaml at all', async () => {
    const { project, headSha } = await seedHostedProject({ ciYaml: null });
    const runJobPhase = vi.fn();
    await maybeRunPrCi(
      project,
      { number: 10, head_branch: 'main', base_branch: 'main' },
      { stmts, broadcast: () => {}, runJobPhase: runJobPhase as never, mergeSecrets: () => {} },
    );
    expect(runJobPhase).not.toHaveBeenCalled();
    expect(runRowFor(project, headSha)).toBeUndefined();
  });
});

describe('re-run (rerunCiRun)', () => {
  it('re-runs the same sha despite the per-sha dedupe; jobId narrows to one job', async () => {
    const { project, headSha } = await seedHostedProject();
    const ok = async () => ({
      status: 'success' as const,
      stepResults: [],
      activeSecondsBilled: 1,
    });
    const first = vi.fn(ok);
    await maybeRunPushCi(project, ['refs/heads/main'], {
      stmts,
      broadcast: () => {},
      runJobPhase: first as never,
      mergeSecrets: () => {},
    });
    const original = runRowFor(project, headSha)!;
    expect(original.status).toBe('succeeded');

    // Whole-run re-run: a NEW run row appears for the same sha.
    const second = vi.fn(ok);
    await rerunCiRun(project, original, {
      stmts,
      broadcast: () => {},
      runJobPhase: second as never,
      mergeSecrets: () => {},
    });
    expect(second).toHaveBeenCalledOnce();
    const all = stmts.listFinalizeRunsForProject.all(project.id, 'all', 'all', 10) as Array<{
      id: string;
      head_sha: string;
      status: string;
    }>;
    expect(all.filter((r) => r.head_sha === headSha)).toHaveLength(2);

    // Per-job re-run: the job phase receives a config narrowed to that job.
    const third = vi.fn(ok);
    await rerunCiRun(
      project,
      original,
      { stmts, broadcast: () => {}, runJobPhase: third as never, mergeSecrets: () => {} },
      { jobId: 'unit' },
    );
    expect(third).toHaveBeenCalledOnce();
    const cfg = (
      (third.mock.calls[0] as unknown[])[1] as { config: { jobs: Record<string, unknown> } }
    ).config;
    expect(Object.keys(cfg.jobs)).toEqual(['unit']);

    // Unknown job → run records ci_config_invalid.
    const fourth = vi.fn(ok);
    await rerunCiRun(
      project,
      original,
      { stmts, broadcast: () => {}, runJobPhase: fourth as never, mergeSecrets: () => {} },
      { jobId: 'nope' },
    );
    expect(fourth).not.toHaveBeenCalled();
    const latest = stmts.listFinalizeRunsForProject.all(project.id, 'all', 'all', 1) as Array<{
      failure_reason: string | null;
    }>;
    expect(latest[0].failure_reason).toBe('ci_config_invalid');
  });
});

/** Advance a hosted repo branch by one commit (as a smart-HTTP push would). */
function pushNewCommit(project: Project, branch = 'main'): string {
  const bare = gitHostRepoPath(project.id);
  const work = path.join(os.tmpdir(), `pushci-advance-${uuidv4().slice(0, 8)}`);
  execSync(`git clone --quiet --branch ${branch} ${bare} ${work}`, { stdio: 'pipe' });
  git(work, 'config user.email "t@example.com"');
  git(work, 'config user.name "T"');
  writeFileSync(path.join(work, 'src.txt'), `change ${uuidv4()}\n`);
  git(work, 'commit -am next');
  // Fetch into the bare repo rather than pushing: same resulting ref move.
  git(bare, `fetch --quiet ${work} +refs/heads/${branch}:refs/heads/${branch}`);
  return git(bare, `rev-parse refs/heads/${branch}`);
}

type JobOpts = { headSha: string; signal?: { onAbort(fn: () => void): () => void } };

describe('push concurrency (per-branch groups)', () => {
  it('cancel: a newer push cancels the running CI and runs the new head', async () => {
    const { project, headSha: first } = await seedHostedProject();
    project.pushConcurrency = { ci: 'cancel' };
    const started: string[] = [];
    const runJobPhase = vi.fn((_deps: unknown, opts: JobOpts) => {
      started.push(opts.headSha);
      if (opts.headSha !== first) {
        return Promise.resolve({
          status: 'success' as const,
          stepResults: [],
          activeSecondsBilled: 1,
        });
      }
      // The first run only ends when the newer push aborts it.
      return new Promise((resolve) => {
        opts.signal?.onAbort(() =>
          resolve({ status: 'failure' as const, stepResults: [], activeSecondsBilled: 1 }),
        );
      });
    });
    const deps = {
      stmts,
      broadcast: () => {},
      runJobPhase: runJobPhase as never,
      mergeSecrets: () => {},
    };

    const p1 = maybeRunPushCi(project, ['refs/heads/main'], deps);
    await vi.waitFor(() => expect(started).toEqual([first]), { timeout: 10_000 });

    const second = pushNewCommit(project);
    const p2 = maybeRunPushCi(project, ['refs/heads/main'], deps);
    await Promise.all([p1, p2]);

    expect(runRowFor(project, first)).toMatchObject({
      status: 'cancelled',
      failure_reason: 'superseded',
    });
    expect(runRowFor(project, second)?.status).toBe('succeeded');
  });

  it('stop: the cancel route aborts a running push-CI run through the abort registry', async () => {
    const { abortFinalizeRunInProcess, isFinalizeRunLive } =
      await import('../finalize/run-abort-registry.js');
    const { project, headSha } = await seedHostedProject();
    let started = false;
    const runJobPhase = vi.fn(
      (_deps: unknown, opts: JobOpts) =>
        new Promise((resolve) => {
          started = true;
          opts.signal?.onAbort(() =>
            resolve({ status: 'failure' as const, stepResults: [], activeSecondsBilled: 1 }),
          );
        }),
    );
    const p = maybeRunPushCi(project, ['refs/heads/main'], {
      stmts,
      broadcast: () => {},
      runJobPhase: runJobPhase as never,
      mergeSecrets: () => {},
    });
    await vi.waitFor(() => expect(started).toBe(true), { timeout: 10_000 });

    const runId = runRowFor(project, headSha)!.id;
    expect(isFinalizeRunLive(runId)).toBe(true);
    // What the cancel route does: write the terminal row, then trip the run.
    stmts.failFinalizeRun.run('cancelled', 'cancelled', runId);
    expect(abortFinalizeRunInProcess(runId)).toBe(true);
    await p;

    expect(runRowFor(project, headSha)).toMatchObject({
      status: 'cancelled',
      failure_reason: 'cancelled',
    });
    expect(isFinalizeRunLive(runId)).toBe(false);
  });

  it('queue: the running CI finishes, then the newest push runs', async () => {
    const { project, headSha: first } = await seedHostedProject();
    const events: string[] = [];
    let releaseFirst: () => void = () => {};
    const runJobPhase = vi.fn((_deps: unknown, opts: JobOpts) => {
      events.push(`start:${opts.headSha}`);
      const done = { status: 'success' as const, stepResults: [], activeSecondsBilled: 1 };
      if (opts.headSha !== first) return Promise.resolve(done);
      return new Promise((resolve) => {
        releaseFirst = () => {
          events.push(`end:${first}`);
          resolve(done);
        };
      });
    });
    const deps = {
      stmts,
      broadcast: () => {},
      runJobPhase: runJobPhase as never,
      mergeSecrets: () => {},
    };

    const p1 = maybeRunPushCi(project, ['refs/heads/main'], deps);
    await vi.waitFor(() => expect(events).toEqual([`start:${first}`]), { timeout: 10_000 });

    pushNewCommit(project);
    const p2 = maybeRunPushCi(project, ['refs/heads/main'], deps);
    const third = pushNewCommit(project);
    const p3 = maybeRunPushCi(project, ['refs/heads/main'], deps);
    releaseFirst();
    await Promise.all([p1, p2, p3]);

    expect(events).toEqual([`start:${first}`, `end:${first}`, `start:${third}`]);
    expect(runRowFor(project, first)?.status).toBe('succeeded');
    expect(runRowFor(project, third)?.status).toBe('succeeded');
  });

  it('cancel: a push to an unrelated branch does not cancel running default-branch CI', async () => {
    const { project, headSha: first } = await seedHostedProject();
    project.pushConcurrency = { ci: 'cancel' };
    let releaseFirst: () => void = () => {};
    const runJobPhase = vi.fn(
      (_deps: unknown, opts: JobOpts) =>
        new Promise((resolve) => {
          releaseFirst = () =>
            resolve({ status: 'success' as const, stepResults: [], activeSecondsBilled: 1 });
          opts.signal?.onAbort(() =>
            resolve({ status: 'failure' as const, stepResults: [], activeSecondsBilled: 1 }),
          );
        }),
    );
    const deps = {
      stmts,
      broadcast: () => {},
      runJobPhase: runJobPhase as never,
      mergeSecrets: () => {},
    };

    const p1 = maybeRunPushCi(project, ['refs/heads/main'], deps);
    await vi.waitFor(() => expect(runJobPhase).toHaveBeenCalledOnce(), { timeout: 10_000 });
    await maybeRunPushCi(project, ['refs/heads/feature/unrelated'], deps);
    releaseFirst();
    await p1;

    expect(runRowFor(project, first)?.status).toBe('succeeded');
    expect(runJobPhase).toHaveBeenCalledOnce();
  });

  it('queue: a push to an unrelated branch does not drop a pending default-branch push', async () => {
    const { project, headSha: first } = await seedHostedProject();
    const started: string[] = [];
    let releaseFirst: () => void = () => {};
    const runJobPhase = vi.fn((_deps: unknown, opts: JobOpts) => {
      started.push(opts.headSha);
      const done = { status: 'success' as const, stepResults: [], activeSecondsBilled: 1 };
      if (opts.headSha !== first) return Promise.resolve(done);
      return new Promise((resolve) => {
        releaseFirst = () => resolve(done);
      });
    });
    const deps = {
      stmts,
      broadcast: () => {},
      runJobPhase: runJobPhase as never,
      mergeSecrets: () => {},
    };

    const p1 = maybeRunPushCi(project, ['refs/heads/main'], deps);
    await vi.waitFor(() => expect(started).toEqual([first]), { timeout: 10_000 });
    const second = pushNewCommit(project);
    const p2 = maybeRunPushCi(project, ['refs/heads/main'], deps);
    const p3 = maybeRunPushCi(project, ['refs/heads/feature/unrelated'], deps);
    await p3;
    releaseFirst();
    await Promise.all([p1, p2]);

    expect(started).toEqual([first, second]);
    expect(runRowFor(project, second)?.status).toBe('succeeded');
  });

  it('cancel: overlapping notifications for the same head do not cancel its run', async () => {
    const { project } = await seedHostedProject();
    project.pushConcurrency = { ci: 'cancel' };
    // Both notifications resolve the branch after it already moved to `latest`.
    const latest = pushNewCommit(project);
    let releaseRun: () => void = () => {};
    const runJobPhase = vi.fn(
      (_deps: unknown, opts: JobOpts) =>
        new Promise((resolve) => {
          releaseRun = () =>
            resolve({ status: 'success' as const, stepResults: [], activeSecondsBilled: 1 });
          opts.signal?.onAbort(() =>
            resolve({ status: 'failure' as const, stepResults: [], activeSecondsBilled: 1 }),
          );
        }),
    );
    const deps = {
      stmts,
      broadcast: () => {},
      runJobPhase: runJobPhase as never,
      mergeSecrets: () => {},
    };

    const p1 = maybeRunPushCi(project, ['refs/heads/main'], deps);
    await vi.waitFor(() => expect(runJobPhase).toHaveBeenCalledOnce(), { timeout: 10_000 });
    const p2 = maybeRunPushCi(project, ['refs/heads/main'], deps);
    await p2;
    releaseRun();
    await Promise.all([p1, p2]);

    expect(runJobPhase).toHaveBeenCalledOnce();
    expect(runRowFor(project, latest)?.status).toBe('succeeded');
  });

  it('cancel: a new PR head whose CI is skipped (no ci.yaml) does not cancel the running run', async () => {
    const { project, headSha: first } = await seedHostedProject();
    project.pushConcurrency = { ci: 'cancel' };
    const bare = gitHostRepoPath(project.id);
    git(bare, `branch feature/pr ${first}`);
    let releaseRun: () => void = () => {};
    const runJobPhase = vi.fn(
      (_deps: unknown, opts: JobOpts) =>
        new Promise((resolve) => {
          releaseRun = () =>
            resolve({ status: 'success' as const, stepResults: [], activeSecondsBilled: 1 });
          opts.signal?.onAbort(() =>
            resolve({ status: 'failure' as const, stepResults: [], activeSecondsBilled: 1 }),
          );
        }),
    );
    const deps = {
      stmts,
      broadcast: () => {},
      runJobPhase: runJobPhase as never,
      mergeSecrets: () => {},
    };
    const pr = { number: 3, head_branch: 'feature/pr', base_branch: 'main' };

    const p1 = maybeRunPrCi(project, pr, deps);
    await vi.waitFor(() => expect(runJobPhase).toHaveBeenCalledOnce(), { timeout: 10_000 });

    // Next head removes ci.yaml, so it has nothing to run.
    const work = path.join(os.tmpdir(), `pushci-noci-${uuidv4().slice(0, 8)}`);
    execSync(`git clone --quiet --branch feature/pr ${bare} ${work}`, { stdio: 'pipe' });
    git(work, 'config user.email "t@example.com"');
    git(work, 'config user.name "T"');
    git(work, 'rm -q .agent-hub/ci.yaml');
    git(work, 'commit -qm drop-ci');
    git(bare, `fetch --quiet ${work} +refs/heads/feature/pr:refs/heads/feature/pr`);

    await maybeRunPrCi(project, pr, deps);
    releaseRun();
    await p1;

    expect(runRowFor(project, first)?.status).toBe('succeeded');
  });

  it('preserves push order when an older push is slow to admit (cancel and queue)', async () => {
    for (const ci of ['cancel', 'queue'] as const) {
      const { project } = await seedHostedProject();
      project.pushConcurrency = { ci };
      const b = pushNewCommit(project);
      let releaseB: () => void = () => {};
      const bHeld = new Promise<void>((resolve) => (releaseB = resolve));
      const started: string[] = [];
      const runJobPhase = vi.fn((_deps: unknown, opts: JobOpts) => {
        started.push(opts.headSha);
        return Promise.resolve({
          status: 'success' as const,
          stepResults: [],
          activeSecondsBilled: 1,
        });
      });
      const deps = {
        stmts,
        broadcast: () => {},
        runJobPhase: runJobPhase as never,
        mergeSecrets: () => {},
        // B's notification resolves B, then stalls mid-admission.
        onAdmissionHead: (sha: string) => (sha === b ? bHeld : Promise.resolve()),
      };

      const pB = maybeRunPushCi(project, ['refs/heads/main'], deps);
      await new Promise((r) => setTimeout(r, 200)); // B is now parked in admission
      const c = pushNewCommit(project);
      const pC = maybeRunPushCi(project, ['refs/heads/main'], deps);
      // C's notification cannot overtake B's admission.
      await new Promise((r) => setTimeout(r, 200));
      expect(runJobPhase).not.toHaveBeenCalled();

      releaseB();
      await Promise.all([pB, pC]);

      expect(started[started.length - 1]).toBe(c);
      expect(runRowFor(project, c)?.status).toBe('succeeded');
    }
  });
});

describe('PR checks-failed hook (auto-resolve trigger)', () => {
  it('fires on the first failed PR CI job, before the rest of the run settles', async () => {
    const { project, headSha } = await seedHostedProject({ defaultBranch: 'trunk' });
    const calls: Array<{ branch: string; headSha: string; reason: string }> = [];
    let firedBeforePhaseEnded = false;
    setPrChecksFailedHook((a) => {
      calls.push({ branch: a.branch, headSha: a.headSha, reason: a.reason });
    });
    try {
      await maybeRunPrCi(
        project,
        { number: 9, head_branch: 'trunk', base_branch: 'trunk' },
        {
          stmts,
          broadcast: () => {},
          runJobPhase: vi.fn(async (_d: unknown, opts: Record<string, unknown>) => {
            const onFailed = opts.onInstanceFailed as (i: {
              jobId: string;
              matrixKey: string;
              status: 'failure';
            }) => void;
            onFailed({ jobId: 'unit', matrixKey: 'shard-1', status: 'failure' });
            firedBeforePhaseEnded = calls.length === 1;
            return { status: 'failure' as const, stepResults: [], activeSecondsBilled: 1 };
          }) as never,
          mergeSecrets: () => {},
        },
      );
    } finally {
      setPrChecksFailedHook(null);
    }
    expect(firedBeforePhaseEnded).toBe(true);
    expect(calls[0]).toEqual({ branch: 'trunk', headSha, reason: 'job unit (shard-1) failed' });
    // The run-level failure fires again; the consumer dedupes per head.
    expect(calls.map((c) => c.reason)).toContain('checks_failed');
  });

  it('does not fire for default-branch push CI', async () => {
    const { project } = await seedHostedProject();
    let fired = false;
    setPrChecksFailedHook(() => {
      fired = true;
    });
    try {
      await maybeRunPushCi(project, ['refs/heads/main'], {
        stmts,
        broadcast: () => {},
        runJobPhase: vi.fn(async (_d: unknown, opts: Record<string, unknown>) => {
          (opts.onInstanceFailed as (i: unknown) => void)({
            jobId: 'unit',
            matrixKey: '',
            status: 'failure',
          });
          return { status: 'failure' as const, stepResults: [], activeSecondsBilled: 1 };
        }) as never,
        mergeSecrets: () => {},
      });
    } finally {
      setPrChecksFailedHook(null);
    }
    expect(fired).toBe(false);
  });
});

describe('default-branch breakage hook', () => {
  const failing = vi.fn(async () => ({
    status: 'failure' as const,
    stepResults: [],
    activeSecondsBilled: 1,
  }));
  const passing = vi.fn(async () => ({
    status: 'success' as const,
    stepResults: [],
    activeSecondsBilled: 1,
  }));

  async function run(runJobPhase: typeof failing | typeof passing, failingCount: number) {
    const { project, headSha } = await seedHostedProject();
    const calls: Array<{ headSha: string; branch: string; breakageId: string | null }> = [];
    setDefaultBranchBreakageHook(({ headSha: sha, branch, result }) => {
      calls.push({
        headSha: sha,
        branch,
        breakageId: result.kind === 'recorded' ? result.breakageId : null,
      });
    });
    try {
      await maybeRunPushCi(project, ['refs/heads/main'], {
        stmts,
        broadcast: () => {},
        runJobPhase: runJobPhase as never,
        mergeSecrets: () => {},
        recordDefaultBranch: vi.fn(async () => ({
          kind: 'recorded' as const,
          failing: failingCount,
          breakageId: failingCount > 0 ? 'b1' : null,
          cardId: failingCount > 0 ? 'c1' : null,
        })) as never,
      });
    } finally {
      setDefaultBranchBreakageHook(null);
    }
    return { calls, headSha };
  }

  it('fires after a red default-branch run records an open breakage', async () => {
    const { calls, headSha } = await run(failing, 1);
    expect(calls).toEqual([{ headSha, branch: 'main', breakageId: 'b1' }]);
  });

  it('does not fire for a green run', async () => {
    const { calls } = await run(passing, 0);
    expect(calls).toEqual([]);
  });
});

describe('push CI test inventory', () => {
  const report = {
    jobId: 'unit',
    matrixKey: '',
    testFiles: ['src/a.test.ts'],
    status: 'reported' as const,
  };

  it('a full default-branch run collects JUnit and writes the inventory at its sha', async () => {
    const { project, headSha } = await seedHostedProject();
    const runJobPhase = vi.fn(async (_d: unknown, opts: Record<string, unknown>) => {
      expect(typeof opts.onJunitReport).toBe('function');
      (opts.onJunitReport as (r: typeof report) => void)(report);
      return { status: 'failure' as const, stepResults: [], activeSecondsBilled: 1 };
    });
    await maybeRunPushCi(project, ['refs/heads/main'], {
      stmts,
      broadcast: () => {},
      runJobPhase: runJobPhase as never,
      mergeSecrets: () => {},
      recordDefaultBranch: vi.fn() as never,
    });
    const { readTestInventory } = await import('../finalize/test-inventory.js');
    const { getDb } = await import('../db.js');
    const inv = readTestInventory(getDb(), project.id);
    expect(inv?.state).toMatchObject({ sha: headSha, branch: 'main' });
    expect(inv?.entries).toEqual([{ jobId: 'unit', matrixKey: '', testFile: 'src/a.test.ts' }]);
  });

  it('PR CI and per-job re-runs never collect or write it', async () => {
    const { project, headSha } = await seedHostedProject();
    const recordTestInventory = vi.fn(async () => true);
    const ok = vi.fn(async (_d: unknown, opts: Record<string, unknown>) => {
      expect(opts.onJunitReport).toBeUndefined();
      return { status: 'success' as const, stepResults: [], activeSecondsBilled: 1 };
    });
    const deps = {
      stmts,
      broadcast: () => {},
      runJobPhase: ok as never,
      mergeSecrets: () => {},
      recordTestInventory,
    };
    await maybeRunPrCi(project, { number: 3, head_branch: 'main', base_branch: 'main' }, deps);
    await rerunCiRun(
      project,
      { branch: 'main', head_sha: headSha, trigger_source: 'git_push' },
      deps,
      { jobId: 'unit' },
    );
    expect(ok).toHaveBeenCalled();
    expect(recordTestInventory).not.toHaveBeenCalled();
  });
});

describe('merge checks', () => {
  const TWO_JOB_CI = [
    'version: 2',
    'on: [push]',
    'jobs:',
    '  backend-checks:',
    '    runs-on: ubuntu-24.04',
    '    steps:',
    '      - run: echo checks',
    '  e2e:',
    '    runs-on: ubuntu-24.04',
    '    steps:',
    '      - run: echo e2e',
  ].join('\n');

  /** Feature branch adds `branchFile`; main then gains `baseFile`. */
  async function seedDrift(branchFile: string, baseFile: string) {
    const { project } = await seedHostedProject({ ciYaml: TWO_JOB_CI });
    const bare = gitHostRepoPath(project.id);
    const work = path.join(os.tmpdir(), `pushci-mc-${uuidv4().slice(0, 8)}`);
    execSync(`git clone --quiet "${bare}" "${work}"`, { stdio: 'pipe' });
    git(work, 'config user.email "t@example.com"');
    git(work, 'config user.name "T"');
    git(work, 'checkout -b feature');
    mkdirSync(path.dirname(path.join(work, branchFile)), { recursive: true });
    writeFileSync(path.join(work, branchFile), 'feature\n');
    git(work, 'add -A');
    git(work, 'commit -m feature');
    git(work, 'push origin feature');
    const headSha = git(work, 'rev-parse HEAD');
    git(work, 'checkout main');
    mkdirSync(path.dirname(path.join(work, baseFile)), { recursive: true });
    writeFileSync(path.join(work, baseFile), 'main\n');
    git(work, 'add -A');
    git(work, 'commit -m "main moves"');
    git(work, 'push origin main');
    const baseTip = git(work, 'rev-parse HEAD');
    return { project, headSha, baseTip };
  }

  function latestMergeCheckRun(project: Project, prefix: string) {
    return stmts.getLatestFinalizeRunByIdempotencyPrefix.get(project.id, prefix, prefix) as
      | FinalizeRunRow
      | undefined;
  }

  it('runs only the flagged jobs on the would-be merge commit and reports success for the PR head', async () => {
    const { startMergeCheckRun } = await import('./push-ci.js');
    const { project, headSha, baseTip } = await seedDrift(
      'training/migrations/0029_a.py',
      'training/migrations/0029_b.py',
    );
    const passed = vi.fn();
    setChecksPassedHook(passed);
    const runJobPhase = vi.fn(async (_deps: unknown, opts: Record<string, unknown>) => {
      const wt = String(opts.worktreePath);
      // The checked-out commit merges the current main tip with the PR head.
      expect(git(wt, 'rev-parse HEAD^1')).toBe(baseTip);
      expect(git(wt, 'rev-parse HEAD^2')).toBe(headSha);
      expect(existsSync(path.join(wt, 'training/migrations/0029_a.py'))).toBe(true);
      expect(existsSync(path.join(wt, 'training/migrations/0029_b.py'))).toBe(true);
      expect(Object.keys((opts.config as { jobs: object }).jobs)).toEqual(['backend-checks']);
      return { status: 'success' as const, stepResults: [], activeSecondsBilled: 1 };
    });
    const prefix = `merge-check|${project.id}|${headSha}|${baseTip}`;
    try {
      const { started, done } = await startMergeCheckRun(
        project,
        {
          prNumber: 7,
          headBranch: 'feature',
          headSha,
          baseTip,
          jobs: ['backend-checks'],
          idempotencyKeyPrefix: prefix,
        },
        { stmts, broadcast: () => {}, runJobPhase: runJobPhase as never, mergeSecrets: () => {} },
      );
      expect(started).toBe(true);
      await done;
    } finally {
      setChecksPassedHook(null);
    }
    expect(runJobPhase).toHaveBeenCalledTimes(1);
    expect(latestMergeCheckRun(project, prefix)).toMatchObject({
      status: 'succeeded',
      trigger_source: 'merge_check',
    });
    expect(passed).toHaveBeenCalledWith(
      expect.objectContaining({ branch: 'feature', headSha, trigger: 'merge_check' }),
    );
  });

  it('a failing merge check fires the merge-checks-failed hook with the PR head', async () => {
    const { startMergeCheckRun, setMergeChecksFailedHook } = await import('./push-ci.js');
    const { project, headSha, baseTip } = await seedDrift('app/a.py', 'app/b.py');
    const failed = vi.fn();
    const prFailed = vi.fn();
    setMergeChecksFailedHook(failed);
    setPrChecksFailedHook(prFailed);
    const prefix = `merge-check|${project.id}|${headSha}|${baseTip}`;
    try {
      const { done } = await startMergeCheckRun(
        project,
        {
          prNumber: 9,
          headBranch: 'feature',
          headSha,
          baseTip,
          jobs: ['backend-checks'],
          idempotencyKeyPrefix: prefix,
        },
        {
          stmts,
          broadcast: () => {},
          runJobPhase: vi.fn(async (_d: unknown, opts: Record<string, unknown>) => {
            (opts.onInstanceFailed as (a: { jobId: string; matrixKey: string }) => void)({
              jobId: 'backend-checks',
              matrixKey: '',
            });
            return { status: 'failure' as const, stepResults: [], activeSecondsBilled: 1 };
          }) as never,
          mergeSecrets: () => {},
        },
      );
      await done;
    } finally {
      setMergeChecksFailedHook(null);
      setPrChecksFailedHook(null);
    }
    expect(latestMergeCheckRun(project, prefix)?.status).toBe('failed');
    expect(failed).toHaveBeenCalledWith(
      expect.objectContaining({
        prNumber: 9,
        branch: 'feature',
        headSha,
        reason: 'job backend-checks failed',
      }),
    );
    // PR-CI auto-resolve must not see the synthetic merge commit.
    expect(prFailed).not.toHaveBeenCalled();
  });

  it('fails without running anything when any configured job is missing from ci.yaml', async () => {
    const { startMergeCheckRun, setMergeChecksFailedHook } = await import('./push-ci.js');
    const { project, headSha, baseTip } = await seedDrift('app/a.py', 'app/b.py');
    const failed = vi.fn();
    setMergeChecksFailedHook(failed);
    const runJobPhase = vi.fn();
    const prefix = `merge-check|${project.id}|${headSha}|${baseTip}|mixed`;
    try {
      const { done } = await startMergeCheckRun(
        project,
        {
          prNumber: 12,
          headBranch: 'feature',
          headSha,
          baseTip,
          // e2e exists; backend-check (typo) does not. e2e alone must not pass.
          jobs: ['e2e', 'backend-check'],
          idempotencyKeyPrefix: prefix,
        },
        { stmts, broadcast: () => {}, runJobPhase: runJobPhase as never, mergeSecrets: () => {} },
      );
      await done;
    } finally {
      setMergeChecksFailedHook(null);
    }
    expect(runJobPhase).not.toHaveBeenCalled();
    expect(latestMergeCheckRun(project, prefix)).toMatchObject({
      status: 'failed',
      failure_reason: 'ci_config_invalid',
    });
    // A settings mistake is not something a PR resolve session can fix.
    expect(failed).not.toHaveBeenCalled();
  });

  it('does not start when the PR conflicts with the base', async () => {
    const { startMergeCheckRun } = await import('./push-ci.js');
    const { project, headSha, baseTip } = await seedDrift('src.txt', 'src.txt');
    const runJobPhase = vi.fn();
    const { started } = await startMergeCheckRun(
      project,
      {
        prNumber: 11,
        headBranch: 'feature',
        headSha,
        baseTip,
        jobs: ['backend-checks'],
        idempotencyKeyPrefix: `merge-check|${project.id}|${headSha}|${baseTip}`,
      },
      { stmts, broadcast: () => {}, runJobPhase: runJobPhase as never, mergeSecrets: () => {} },
    );
    expect(started).toBe(false);
    expect(runJobPhase).not.toHaveBeenCalled();
  });
});

describe('push CI base sha (FINALIZE_BASE_SHA)', () => {
  /** Clone the hosted repo, commit `file` on `branch`, push it back; returns the new sha. */
  function pushCommit(project: Project, branch: string, file: string, from?: string): string {
    const scratch = path.join(os.tmpdir(), `pushci-scratch-${uuidv4().slice(0, 8)}`);
    execSync(`git clone --quiet ${gitHostRepoPath(project.id)} ${scratch}`, { stdio: 'pipe' });
    git(scratch, 'config user.email "t@example.com"');
    git(scratch, 'config user.name "T"');
    git(scratch, `checkout --quiet -B ${branch} ${from ?? 'origin/main'}`);
    writeFileSync(path.join(scratch, file), `${file}\n`);
    git(scratch, 'add -A');
    git(scratch, `commit --quiet -m ${file}`);
    git(scratch, `push --quiet origin ${branch}`);
    return git(scratch, 'rev-parse HEAD');
  }

  const okPhase = () =>
    vi.fn(async (_deps: unknown, _opts: Record<string, unknown>) => ({
      status: 'success' as const,
      stepResults: [],
      activeSecondsBilled: 1,
    }));

  it('passes the previous default-branch tip on a default-branch push', async () => {
    const { project, headSha: first } = await seedHostedProject();
    const second = pushCommit(project, 'main', 'next.txt');
    const runJobPhase = okPhase();

    await maybeRunPushCi(project, ['refs/heads/main'], {
      stmts,
      broadcast: () => {},
      runJobPhase: runJobPhase as never,
      mergeSecrets: () => {},
    });

    expect(runJobPhase).toHaveBeenCalledOnce();
    expect(runJobPhase.mock.calls[0][1]).toMatchObject({ headSha: second, baseSha: first });
  });

  it('passes the merge base with the base branch on a PR run', async () => {
    const { project, headSha: branchPoint } = await seedHostedProject();
    const prHead = pushCommit(project, 'feature', 'feature.txt', branchPoint);
    // main moves on after the branch point; the base must stay the branch point.
    pushCommit(project, 'main', 'later-main.txt', branchPoint);
    const runJobPhase = okPhase();

    await maybeRunPrCi(
      project,
      { number: 41, head_branch: 'feature', base_branch: 'main' },
      {
        stmts,
        broadcast: () => {},
        runJobPhase: runJobPhase as never,
        mergeSecrets: () => {},
      },
    );

    expect(runJobPhase).toHaveBeenCalledOnce();
    expect(runJobPhase.mock.calls[0][1]).toMatchObject({ headSha: prHead, baseSha: branchPoint });
  });
});

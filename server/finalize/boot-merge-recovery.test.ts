/**
 * A Hub restart between an automated push and its merge dropped the merge:
 * the pushed head was already validated, so no push CI ran and no
 * checks-passed event came to retry it. The PR sat green until a person
 * merged it. Boot now runs such PRs through the same automated merge path.
 *
 * A restart is `vi.resetModules()` plus fresh imports over the same SQLite
 * file and hosted bare repo. Commits reach the bare repo with `git fetch` run
 * inside it, never a push.
 */
import { describe, it, expect, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import type { MessageRow, Project, RouteDeps, Stmts } from '../types.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
}

function commitFile(work: string, file: string): string {
  mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
  writeFileSync(path.join(work, file), `${file}\n`);
  git(work, ['add', '-A']);
  git(work, ['commit', '-q', '-m', file]);
  return git(work, ['rev-parse', 'HEAD']);
}

interface World {
  project: Project;
  work: string;
  bare: string;
  branch: string;
  sessionId: string;
  prNumber: number;
  prUrl: string;
  baseTip: string;
}

/** Moves the hosted PR branch to the work repo's HEAD (what a push does). */
function publishBranch(w: Pick<World, 'work' | 'bare' | 'branch'>): void {
  git(w.bare, ['fetch', '-q', w.work, `+HEAD:refs/heads/${w.branch}`]);
}

/** Hub before the restart: an Auto Merge (or other level) push, merge never ran. */
async function pushedBeforeRestart(
  level: string,
  opts: { validated?: boolean; byPerson?: boolean } = {},
) {
  vi.resetModules();
  const { getStmts } = await import('../db.js');
  const stmts = getStmts();
  const { createHostedRepo, gitHostRepoPath } = await import('../git-host/repo-store.js');
  const { createNativePrService } = await import('../native-pr/service.js');
  const { stampPushedAutomationLevel } = await import('./pr-merge-intent.js');
  const { lockSessionAfterFinalizePush } = await import('./post-push-session-lock.js');

  const projectId = `boot-merge-${uuidv4().slice(0, 8)}`;
  const work = path.join(os.tmpdir(), `${projectId}-work`);
  mkdirSync(work, { recursive: true });
  git(work, ['init', '-q', '--initial-branch=main']);
  git(work, ['config', 'user.email', 't@example.com']);
  git(work, ['config', 'user.name', 'T']);
  const baseTip = commitFile(work, '.agent-hub/ci.yaml');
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
  stmts.updateSessionFinalizeAutomation.run(level, sessionId);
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

  // What the Finalize push step persists before the merge would have run.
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
  if (opts.validated !== false) stmts.markFinalizeRunReadyToPush.run(headSha, runId);
  stmts.setFinalizeRunPushedHeadSha.run(headSha, runId);
  stmts.updateFinalizeRunPrUrl.run(prUrl, runId);
  stmts.markFinalizeRunPushed.run(runId);
  const session = stmts.getSession.get(sessionId) as Parameters<
    typeof stampPushedAutomationLevel
  >[2];
  stampPushedAutomationLevel(stmts, runId, session, !opts.byPerson);
  lockSessionAfterFinalizePush(stmts, sessionId, session as never);

  return {
    project,
    work,
    bare,
    branch,
    sessionId,
    prNumber: row.number,
    prUrl,
    baseTip,
  } satisfies World;
}

/** Hub after the restart: fresh modules over the same DB, then the boot step. */
async function boot(w: World) {
  vi.resetModules();
  const { getStmts } = await import('../db.js');
  const stmts = getStmts() as Stmts;
  const { createNativePrService } = await import('../native-pr/service.js');
  const runner = await import('./automation-runner.js');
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
  const results = await runner.recoverDroppedMergesOnBoot([w.project]);
  return { stmts, merge, results };
}

function mainCommitsSinceBase(w: World): number {
  return Number(git(w.bare, ['rev-list', '--count', `${w.baseTip}..refs/heads/main`]));
}

function prStatus(stmts: Stmts, w: World): string {
  return (stmts.getPullRequestByNumber.get(w.project.id, w.prNumber) as { status: string }).status;
}

function waitingNotes(stmts: Stmts, sessionId: string): string[] {
  return (stmts.getMessages.all(sessionId) as MessageRow[])
    .filter((m) => m.role === 'system' && (m.metadata ?? '').includes('pr_awaiting_merge'))
    .map((m) => m.content);
}

describe('MergeIntentPreserved: boot recovers an automated merge a restart dropped', () => {
  it('merges a PR pushed at Auto Merge exactly once', async () => {
    const w = await pushedBeforeRestart('merge');
    const { stmts, merge, results } = await boot(w);

    expect(merge).toHaveBeenCalledTimes(1);
    expect(results).toEqual([{ prUrl: w.prUrl, outcome: { kind: 'merged' } }]);
    expect(prStatus(stmts, w)).toBe('merged');
    expect(mainCommitsSinceBase(w)).toBe(1);
  });

  it('a second boot does not merge again', async () => {
    const w = await pushedBeforeRestart('merge');
    await boot(w);
    const second = await boot(w);

    expect(second.merge).not.toHaveBeenCalled();
    expect(second.results).toEqual([]);
    expect(mainCommitsSinceBase(w)).toBe(1);
  });

  it('two recoveries racing in one boot still land once', async () => {
    const w = await pushedBeforeRestart('merge');
    vi.resetModules();
    const { getStmts } = await import('../db.js');
    const stmts = getStmts() as Stmts;
    const { createNativePrService } = await import('../native-pr/service.js');
    const runner = await import('./automation-runner.js');
    const service = createNativePrService({ stmts, broadcast: () => {} });
    runner.setFinalizeAutomationRouteDeps({
      stmts,
      nativePr: service,
      broadcast: () => {},
      config: {},
      activeProcesses: new Map(),
    } as unknown as RouteDeps);

    const [a, b] = await Promise.all([
      runner.recoverDroppedMergesOnBoot([w.project]),
      runner.recoverDroppedMergesOnBoot([w.project]),
    ]);

    const merged = [...a, ...b].filter((r) => r.outcome.kind === 'merged');
    expect(merged).toHaveLength(1);
    expect(mainCommitsSinceBase(w)).toBe(1);
  });

  it('does not merge after an errored turn, and the timeline says why', async () => {
    const w = await pushedBeforeRestart('merge');
    vi.resetModules();
    const { getStmts } = await import('../db.js');
    getStmts().updateSessionLastTurnError.run('API Error: socket closed', w.sessionId);

    const { stmts, merge, results } = await boot(w);

    expect(merge).not.toHaveBeenCalled();
    expect(results[0].outcome.kind).toBe('skipped');
    expect(prStatus(stmts, w)).toBe('open');
    expect(mainCommitsSinceBase(w)).toBe(0);
    const note = expect.stringContaining("last turn ended in an error, so automation won't merge");
    expect(waitingNotes(stmts, w.sessionId)).toEqual([note]);

    // A later restart doesn't repeat the note.
    const again = await boot(w);
    expect(waitingNotes(again.stmts, w.sessionId)).toEqual([note]);
  });

  it('does not merge a PR pushed at Manual', async () => {
    const w = await pushedBeforeRestart('manual');
    const { stmts, merge, results } = await boot(w);

    expect(merge).not.toHaveBeenCalled();
    expect(results[0].outcome).toEqual({
      kind: 'skipped',
      reason: 'no push to it was made at Auto Merge',
    });
    expect(prStatus(stmts, w)).toBe('open');
  });

  it("does not merge a person's push of a validated head", async () => {
    const w = await pushedBeforeRestart('merge', { byPerson: true });
    const { stmts, merge, results } = await boot(w);

    expect(merge).not.toHaveBeenCalled();
    expect(results[0].outcome).toEqual({
      kind: 'skipped',
      reason: 'the last push was not made by automation',
    });
    expect(prStatus(stmts, w)).toBe('open');
  });

  it('does not merge a head that moved since the recorded push', async () => {
    const w = await pushedBeforeRestart('merge');
    commitFile(w.work, 'by-hand.txt');
    publishBranch(w);

    const { stmts, merge, results } = await boot(w);

    expect(merge).not.toHaveBeenCalled();
    expect(results[0].outcome.kind).toBe('skipped');
    expect(prStatus(stmts, w)).toBe('open');
    expect(mainCommitsSinceBase(w)).toBe(0);
  });

  it('leaves a head whose checks never passed open', async () => {
    const w = await pushedBeforeRestart('merge', { validated: false });
    const { stmts, merge, results } = await boot(w);

    expect(merge).toHaveBeenCalledTimes(1);
    expect(results[0].outcome.kind).toBe('waiting');
    expect(prStatus(stmts, w)).toBe('open');
    expect(mainCommitsSinceBase(w)).toBe(0);
  });
});

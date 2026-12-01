/**
 * Conformance test for formal/finalize-automation, the native merge half:
 * drives the real `NativePrService.merge` (branch-protection gate, git merge
 * in a hosted bare repo, the per-PR merge lock) against a real test DB, and
 * checks the model's invariants at the moment each merge lands in git. The
 * session-gate half lives in finalize-automation-gates-conformance.test.ts.
 *
 * Every git call the merge path awaits parks on fast-check's scheduler first,
 * so the scheduler picks which merge resumes when, and generated commands run
 * between resumptions: a person's or automation's merge click, a push that
 * moves the PR head, and checks passing for the current head (a validated
 * Finalize run for that sha). `deleteBranchOnMerge` is generated too, since
 * a kept head branch widens the double-merge window.
 *
 * Also here, as plain properties: boot re-trigger always leaves a reaped
 * run's card with a live run, a parked run, or a comment
 * (`ReapedRunNeverStrandsCard`), and an automated kickoff never opens a new
 * attempt for a head that already has a run (`NoAutoPushPastDispute`).
 *
 * Reproduce a failure with FC_SEED=<seed> (and FC_PATH=<path>); FC_RUNS
 * raises the run count for a local soak.
 */
import './test/setup.js';
import { describe, it, expect, vi, beforeAll } from 'vitest';
import fc from 'fast-check';
import { AsyncLocalStorage } from 'async_hooks';
import { execSync } from 'child_process';
import { mkdirSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import type { FinalizeRunRow, Project, PullRequestRow, RouteDeps, Stmts } from './types.js';

interface Task {
  live: boolean;
  lastHead: string | null;
}
const taskStore = new AsyncLocalStorage<Task>();
let sched: fc.Scheduler | null = null;
let running = 0;
let BRANCH = '';
let onLanded: ((headSha: string) => void) | null = null;

/** Parks the calling merge on the scheduler before each awaited git call. */
async function park(label: string): Promise<void> {
  const t = taskStore.getStore();
  if (!sched || !t) return;
  if (t.live) {
    t.live = false;
    running--;
  }
  await sched.schedule(Promise.resolve(label), label);
  t.live = true;
  running++;
}

vi.mock('./native-pr/git-read.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./native-pr/git-read.js')>();
  return {
    ...real,
    revParse: async (repoPath: string, ref: string) => {
      await park(`revParse ${ref}`);
      const sha = await real.revParse(repoPath, ref);
      const t = taskStore.getStore();
      if (t && ref === `refs/heads/${BRANCH}`) t.lastHead = sha;
      return sha;
    },
    mergeTree: async (...args: Parameters<typeof real.mergeTree>) => {
      await park('mergeTree');
      return real.mergeTree(...args);
    },
    git: async (repoPath: string, args: string[]) => {
      await park(`git ${args[0]}`);
      const out = await real.git(repoPath, args);
      const t = taskStore.getStore();
      // tryMergeOnce lands the merge with a compare-and-swap update-ref on
      // the base; the head it merged is the last one it read.
      if (t && args[0] === 'update-ref' && args[1] === 'refs/heads/main' && t.lastHead) {
        onLanded?.(t.lastHead);
      }
      return out;
    },
  };
});

vi.mock('./git-host/repo-store.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./git-host/repo-store.js')>();
  return {
    ...real,
    hostedRepoDefaultBranch: async (...args: Parameters<typeof real.hostedRepoDefaultBranch>) => {
      await park('defaultBranch');
      return real.hostedRepoDefaultBranch(...args);
    },
  };
});

let stmts: Stmts;
let createNativePrService: typeof import('./native-pr/service.js').createNativePrService;
let createHostedRepo: typeof import('./git-host/repo-store.js').createHostedRepo;
let gitHostRepoPath: typeof import('./git-host/repo-store.js').gitHostRepoPath;

beforeAll(async () => {
  const helpers = await import('./test/helpers.js');
  await helpers.getRequest();
  stmts = (await import('./db.js')).stmts!;
  ({ createNativePrService } = await import('./native-pr/service.js'));
  ({ createHostedRepo, gitHostRepoPath } = await import('./git-host/repo-store.js'));
});

const FC_SEED = process.env.FC_SEED ? Number(process.env.FC_SEED) : 20261201;
const FC_PATH = process.env.FC_PATH;
const FC_RUNS = process.env.FC_RUNS ? Number(process.env.FC_RUNS) : 30;

function git(cwd: string, cmd: string): string {
  return execSync(`git ${cmd}`, { cwd, stdio: 'pipe' }).toString().trim();
}

function commitFile(work: string, file: string): void {
  mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
  writeFileSync(path.join(work, file), `${file}\n`);
  git(work, 'add -A');
  git(work, `commit -q -m "${file}"`);
}

function validate(projectId: string, sha: string): void {
  const runId = `fin-${uuidv4().slice(0, 8)}`;
  stmts.insertFinalizeRun.run(
    runId,
    'card-x',
    null,
    projectId,
    BRANCH,
    sha,
    `fc|${uuidv4()}`,
    'queued',
    null,
    'ui_button',
    null,
    'user',
    'Test',
    't@example.com',
    null,
    Date.now(),
    'full',
  );
  stmts.markFinalizeRunReadyToPush.run(sha, runId);
}

function isValidated(projectId: string, sha: string): boolean {
  return Boolean(stmts.getValidatedFinalizeRunForSha.get(projectId, sha));
}

/** A hosted repo with ci.yaml (so unchecked heads are blocked) and an open PR on a validated head. */
async function seed(deleteBranchOnMerge: boolean) {
  const projectId = `fa-fc-${uuidv4().slice(0, 8)}`;
  BRANCH = `agent-hub/dev/session-${projectId.slice(-8)}`;
  const work = path.join(os.tmpdir(), `${projectId}-work`);
  mkdirSync(work, { recursive: true });
  git(work, 'init -q --initial-branch=main');
  git(work, 'config user.email "t@example.com"');
  git(work, 'config user.name "T"');
  commitFile(work, '.agent-hub/ci.yaml');
  await createHostedRepo({ id: projectId, cwd: work, repoUrl: null }, {});
  const bare = gitHostRepoPath(projectId);
  git(work, `remote add origin "${bare}"`);
  git(work, `checkout -q -b ${BRANCH}`);
  commitFile(work, 'feature-0.txt');
  git(work, `push -q -u origin ${BRANCH}`);
  const headSha = git(work, 'rev-parse HEAD');
  validate(projectId, headSha);
  const project = {
    id: projectId,
    name: projectId,
    cwd: '',
    ahw: '',
    gitHost: 'agenthub',
    branchProtection: { requiredChecks: true },
    deleteBranchOnMerge,
  } as Project;
  const service = createNativePrService({ stmts, broadcast: () => {} });
  const row = service.createOrGetOpenPr({
    project,
    headBranch: BRANCH,
    baseBranch: 'main',
    headSha,
    title: 'Feature',
    body: '',
    author: '00000000-0000-4000-8000-000000000010',
  }).row;
  return { project, service, number: row.number, work, bare };
}

function branchTip(bare: string): string | null {
  try {
    return git(bare, `rev-parse --verify -q refs/heads/${BRANCH}`);
  } catch {
    return null;
  }
}

/** Lets released merges run until each is parked again, waiting, or done. */
async function settle(): Promise<void> {
  for (let i = 0; i < 2_000 && running > 0; i++) {
    await new Promise((r) => setTimeout(r, 1));
  }
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
}

type Command = { k: 'merge'; human: boolean } | { k: 'push' } | { k: 'validate' } | { k: 'step' };

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  { weight: 2, arbitrary: fc.record({ k: fc.constant('merge' as const), human: fc.boolean() }) },
  { weight: 1, arbitrary: fc.constant({ k: 'push' as const }) },
  { weight: 1, arbitrary: fc.constant({ k: 'validate' as const }) },
  { weight: 5, arbitrary: fc.constant({ k: 'step' as const }) },
);

describe('formal/finalize-automation conformance: native merge', () => {
  it('NoMergeWithFailedOrPendingChecks and AtMostOneMergePerHead hold under interleaving', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.boolean(),
        fc.array(commandArb, { minLength: 4, maxLength: 24 }),
        async (s, deleteBranchOnMerge, commands) => {
          const { project, service, number, work, bare } = await seed(deleteBranchOnMerge);
          const landed = new Map<string, number>();
          const violations: string[] = [];
          onLanded = (headSha) => {
            const n = (landed.get(headSha) ?? 0) + 1;
            landed.set(headSha, n);
            if (n > 1) violations.push(`AtMostOneMergePerHead: ${headSha} landed ${n} times`);
            if (!isValidated(project.id, headSha)) {
              violations.push(`NoMergeWithFailedOrPendingChecks: ${headSha} landed unchecked`);
            }
          };
          sched = s;
          running = 0;
          const tasks: Promise<unknown>[] = [];
          let pushes = 0;
          try {
            for (const c of commands) {
              if (c.k === 'merge') {
                const t: Task = { live: false, lastHead: null };
                tasks.push(
                  taskStore.run(t, () =>
                    service
                      .merge({
                        project,
                        number,
                        mergeMethod: 'squash',
                        actor: c.human ? 'u1' : 'finalize-automation',
                        armOnMergeChecks: c.human,
                      })
                      .catch((err: unknown) => ({ ok: false, error: String(err) }))
                      .finally(() => {
                        if (t.live) {
                          t.live = false;
                          running--;
                        }
                      }),
                  ),
                );
                await settle();
              } else if (c.k === 'push') {
                if (branchTip(bare) === null) continue;
                commitFile(work, `feature-${++pushes}.txt`);
                git(work, `push -q origin ${BRANCH}`);
              } else if (c.k === 'validate') {
                const tip = branchTip(bare);
                if (tip) validate(project.id, tip);
              } else if (s.count() > 0) {
                await s.waitOne();
                await settle();
              }
            }
            while (s.count() > 0) {
              await s.waitOne();
              await settle();
            }
            await Promise.all(tasks);
          } finally {
            sched = null;
            onLanded = null;
          }
          expect(violations).toEqual([]);
        },
      ),
      { seed: FC_SEED, path: FC_PATH, numRuns: FC_RUNS, endOnFailure: true },
    );
  }, 60_000);

  it('refuses to land a head pushed after the gate judged the previous one', async () => {
    const { project, service, number, work, bare } = await seed(true);
    const before = branchTip(bare)!;
    const landedHeads: string[] = [];
    onLanded = (sha) => landedHeads.push(sha);
    let pushed = false;
    const realSchedule = {
      schedule: async (p: Promise<unknown>, label?: string) => {
        // Push a new, unchecked head after the gate read the old one and
        // before the merge re-reads the branch.
        if (!pushed && label === 'revParse refs/heads/main') {
          pushed = true;
          commitFile(work, 'late.txt');
          git(work, `push -q origin ${BRANCH}`);
        }
        return p;
      },
    };
    sched = realSchedule as unknown as fc.Scheduler;
    try {
      const t: Task = { live: false, lastHead: null };
      const out = await taskStore.run(t, () =>
        service.merge({ project, number, mergeMethod: 'squash', actor: 'u1' }),
      );
      expect(pushed).toBe(true);
      expect(out).toMatchObject({ ok: false, status: 409 });
      expect(landedHeads).toEqual([]);
      expect(branchTip(bare)).not.toBe(before);
    } finally {
      sched = null;
      onLanded = null;
    }
  });
});

describe('formal/finalize-automation conformance: land guard', () => {
  it('re-checks the caller guard after the gate, right before the base moves', async () => {
    const { project, service, number, bare } = await seed(true);
    const mainBefore = git(bare, 'rev-parse refs/heads/main');
    const landedHeads: string[] = [];
    onLanded = (sha) => landedHeads.push(sha);
    let turnErrored = false;
    // The turn errors after the gate passed, while the merge reads git.
    sched = {
      schedule: async (p: Promise<unknown>, label?: string) => {
        if (label === 'mergeTree') turnErrored = true;
        return p;
      },
    } as unknown as fc.Scheduler;
    try {
      const t: Task = { live: false, lastHead: null };
      const out = await taskStore.run(t, () =>
        service.merge({
          project,
          number,
          mergeMethod: 'squash',
          actor: 'finalize-automation',
          landGuard: () => (turnErrored ? 'turn errored' : null),
        }),
      );
      expect(turnErrored).toBe(true);
      expect(out).toMatchObject({ ok: false, status: 409, error: 'turn errored' });
      expect(landedHeads).toEqual([]);
      expect(git(bare, 'rev-parse refs/heads/main')).toBe(mainBefore);
    } finally {
      sched = null;
      onLanded = null;
    }
  });
});

describe('formal/finalize-automation conformance: restart mid-merge', () => {
  /** A merge whose process dies after update-ref and before markMerged commits. */
  async function crashAfterLanding(
    service: ReturnType<typeof createNativePrService>,
    project: Project,
    number: number,
  ): Promise<void> {
    const real = stmts.markPullRequestMerged;
    (stmts as { markPullRequestMerged: unknown }).markPullRequestMerged = {
      run: () => {
        throw new Error('hub died');
      },
    };
    try {
      const t: Task = { live: false, lastHead: null };
      await taskStore
        .run(t, () => service.merge({ project, number, mergeMethod: 'squash', actor: 'u1' }))
        .catch(() => undefined);
    } finally {
      (stmts as { markPullRequestMerged: unknown }).markPullRequestMerged = real;
    }
  }

  function restartedService() {
    const afterPrMerged = vi.fn();
    const afterBaseBranchMoved = vi.fn(async () => undefined);
    const service = createNativePrService({
      stmts,
      broadcast: () => {},
      afterPrMerged,
      afterBaseBranchMoved,
    });
    return { service, afterPrMerged, afterBaseBranchMoved };
  }

  function prRow(projectId: string, number: number) {
    return stmts.getPullRequestByNumber.get(projectId, number) as {
      status: string;
      merged_sha: string | null;
    };
  }

  const mainCommits = (bare: string) => Number(git(bare, 'rev-list --count refs/heads/main'));

  it('AtMostOneMergePerHead: boot finishes a merge that landed before the row update', async () => {
    const { project, service, number, bare } = await seed(true);
    const landed: string[] = [];
    onLanded = (sha) => landed.push(sha);
    const quiet = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await crashAfterLanding(service, project, number);
      expect(landed).toHaveLength(1);
      expect(mainCommits(bare)).toBe(2);
      expect(prRow(project.id, number).status).toBe('open');

      const boot = restartedService();
      const counts = await boot.service.reconcileMergeIntents((id) =>
        id === project.id ? project : undefined,
      );
      expect(counts).toEqual({ recorded: 1, dropped: 0, kept: 0 });
      const row = prRow(project.id, number);
      expect(row.status).toBe('merged');
      expect(row.merged_sha).toBe(git(bare, 'rev-parse refs/heads/main'));
      expect(branchTip(bare)).toBeNull();
      expect(boot.afterPrMerged).toHaveBeenCalledTimes(1);
      expect(boot.afterBaseBranchMoved).toHaveBeenCalledTimes(1);

      const t: Task = { live: false, lastHead: null };
      const again = await taskStore.run(t, () =>
        boot.service.merge({ project, number, mergeMethod: 'squash', actor: 'u1' }),
      );
      expect(again).toMatchObject({ ok: false, status: 409 });
      expect(await boot.service.reconcileMergeIntents(() => project)).toEqual({
        recorded: 0,
        dropped: 0,
        kept: 0,
      });
      expect(landed).toHaveLength(1);
      expect(mainCommits(bare)).toBe(2);
      expect(boot.afterPrMerged).toHaveBeenCalledTimes(1);
      expect(boot.afterBaseBranchMoved).toHaveBeenCalledTimes(1);
    } finally {
      onLanded = null;
      quiet.mockRestore();
    }
  });

  it('AtMostOneMergePerHead: a merge after the restart finishes the leftover intent instead of landing again', async () => {
    const { project, service, number, bare } = await seed(false);
    const landed: string[] = [];
    onLanded = (sha) => landed.push(sha);
    const quiet = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await crashAfterLanding(service, project, number);
      const boot = restartedService();
      // Without branch protection no drift gate stands between the leftover
      // open row and a second landing.
      const unprotected = { ...project, branchProtection: undefined } as Project;
      const t: Task = { live: false, lastHead: null };
      const out = await taskStore.run(t, () =>
        boot.service.merge({ project: unprotected, number, mergeMethod: 'squash', actor: 'u1' }),
      );
      expect(out).toMatchObject({ ok: false, status: 409 });
      expect(landed).toHaveLength(1);
      expect(mainCommits(bare)).toBe(2);
      expect(prRow(project.id, number).status).toBe('merged');
      // deleteBranchOnMerge: false keeps the head branch.
      expect(branchTip(bare)).not.toBeNull();
      expect(boot.afterPrMerged).toHaveBeenCalledTimes(1);
      expect(boot.afterBaseBranchMoved).toHaveBeenCalledTimes(1);
    } finally {
      onLanded = null;
      quiet.mockRestore();
    }
  });

  it('drops an intent whose update-ref never ran and leaves the PR mergeable', async () => {
    const { project, number, bare } = await seed(true);
    const { recordMergeIntent, getMergeIntent } = await import('./native-pr/store.js');
    const row = stmts.getPullRequestByNumber.get(project.id, number) as PullRequestRow;
    const baseSha = git(bare, 'rev-parse refs/heads/main');
    // The squash commit was written, then the Hub died before update-ref.
    const dangling = git(
      bare,
      `-c user.name=T -c user.email=t@example.com commit-tree ${baseSha}^{tree} -p ${baseSha} -m never-landed`,
    );
    recordMergeIntent(stmts, row, {
      headSha: branchTip(bare)!,
      baseShaBefore: baseSha,
      mergedSha: dangling,
      mergeMethod: 'squash',
      actor: 'u1',
      deleteHeadBranch: true,
    });
    const landed: string[] = [];
    onLanded = (sha) => landed.push(sha);
    try {
      const boot = restartedService();
      expect(await boot.service.reconcileMergeIntents(() => project)).toEqual({
        recorded: 0,
        dropped: 1,
        kept: 0,
      });
      expect(getMergeIntent(stmts, row.id)).toBeNull();
      expect(prRow(project.id, number).status).toBe('open');
      expect(boot.afterPrMerged).not.toHaveBeenCalled();

      const t: Task = { live: false, lastHead: null };
      const out = await taskStore.run(t, () =>
        boot.service.merge({ project, number, mergeMethod: 'squash', actor: 'u1' }),
      );
      expect(out).toMatchObject({ ok: true });
      expect(landed).toHaveLength(1);
      expect(mainCommits(bare)).toBe(2);
      expect(getMergeIntent(stmts, row.id)).toBeNull();
      expect(boot.afterPrMerged).toHaveBeenCalledTimes(1);
    } finally {
      onLanded = null;
    }
  });
});

describe('formal/finalize-automation conformance: boot re-trigger', () => {
  it('ReapedRunNeverStrandsCard: every reaped run is re-run, parked, or noted on its card', async () => {
    const { retriggerInterruptedFinalizeRunsOnBoot } = await import('./finalize/boot-retrigger.js');
    type Outcome = 'ok' | 'ready_to_push' | 'declined' | 'throws';
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            session: fc.integer({ min: 0, max: 2 }),
            prior: fc.integer({ min: 0, max: 4 }),
            outcome: fc.constantFrom<Outcome>('ok', 'ready_to_push', 'declined', 'throws'),
          }),
          { minLength: 1, maxLength: 5 },
        ),
        async (items) => {
          const interrupted = items.map((it, i) => ({
            runId: `run-${i}`,
            sessionId: `s${it.session}`,
            cardId: `card-${it.session}`,
            projectId: 'p1',
            headSha: `sha-${i}`,
          }));
          const comments = new Set<string>();
          const deps = {
            stmts: {
              countInterruptedFinalizeRunsForSessionHead: {
                get: (_s: string, headSha: string) => ({
                  n: items[Number(headSha.slice(4))].prior,
                }),
              },
              markFinalizeRunSupersededByBootRetrigger: { run: () => undefined },
              createKanbanCardComment: {
                run: (_id: string, cardId: string) => comments.add(cardId),
              },
            },
            broadcast: () => undefined,
          } as unknown as RouteDeps;
          const covered = new Set<string>();
          const quiet = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
          const quietErr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
          try {
            await retriggerInterruptedFinalizeRunsOnBoot(deps, interrupted, {
              maxGenerations: 3,
              start: async (_deps, item) => {
                const it = items[Number(item.runId.slice(4))];
                if (it.outcome === 'throws') throw new Error('boom');
                if (it.outcome === 'ok') {
                  covered.add(item.sessionId);
                  return { ok: true, runId: 'new', status: 'queued' };
                }
                if (it.outcome === 'ready_to_push') {
                  covered.add(item.sessionId);
                  return { ok: false, error: 'ready_to_push', runId: 'parked' };
                }
                return { ok: false, error: 'nothing_to_commit' };
              },
            });
          } finally {
            quiet.mockRestore();
            quietErr.mockRestore();
          }
          for (const run of interrupted) {
            if (covered.has(run.sessionId) || comments.has(run.cardId)) continue;
            throw new Error(
              `ReapedRunNeverStrandsCard: ${run.runId} left card ${run.cardId} silent`,
            );
          }
        },
      ),
      { seed: FC_SEED, path: FC_PATH, numRuns: 200 },
    );
  });
});

describe('formal/finalize-automation conformance: kickoff attempts', () => {
  it('NoAutoPushPastDispute: an agent_block kickoff never opens a new attempt for a head with a run', async () => {
    const { resolveFinalizeAttempt } = await import('./finalize/trigger-run.js');
    const statuses = [
      'queued',
      'running',
      'ready_to_push',
      'pushed',
      'failed',
      'infra_error',
      'disputed',
      'cancelled',
    ] as const;
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...statuses), { minLength: 1, maxLength: 4 }),
        (rows) => {
          const byKey = new Map<string, FinalizeRunRow>();
          const keys: string[] = [];
          const out = resolveFinalizeAttempt({
            projectId: 'p1',
            branch: 'b',
            headSha: 'h',
            mode: 'full',
            triggerSource: 'agent_block',
            lookup: (key) => {
              keys.push(key);
              if (!byKey.has(key) && byKey.size < rows.length) {
                byKey.set(key, {
                  id: `r${byKey.size}`,
                  status: rows[byKey.size],
                } as FinalizeRunRow);
              }
              return byKey.get(key);
            },
          });
          expect(out.kind).not.toBe('start');
          if (rows[0] === 'disputed') expect(out).toMatchObject({ kind: 'reused' });
        },
      ),
      { seed: FC_SEED, path: FC_PATH, numRuns: 200 },
    );
  });
});

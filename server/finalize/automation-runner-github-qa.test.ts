import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FinalizeRunRow, RouteDeps } from '../types.js';

// Auto-merge of a GitHub PR waits for its checks, for up to an hour. A person
// can push a commit whose required QA failed meanwhile, and that must not be
// what automation merges.

const OLD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);
const PR = 'https://github.com/acme/repo/pull/42';

/** Set by each test: the PR head GitHub reports. */
let liveHead = OLD;
let onChecksRead = () => {};
const gh: string[][] = [];
vi.mock('child_process', async (importActual) => ({
  ...(await importActual<typeof import('child_process')>()),
  execFile: (cmd: string, args: string[], _opts: unknown, done: (e: null, r: unknown) => void) => {
    if (cmd !== 'gh') throw new Error(`unexpected ${cmd}`);
    gh.push(args);
    const statusCheckRollup = [
      { __typename: 'CheckRun', name: 't', status: 'COMPLETED', conclusion: 'SUCCESS' },
    ];
    const view = JSON.stringify({ headRefOid: liveHead, statusCheckRollup });
    if (args[1] === 'view') onChecksRead();
    done(null, { stdout: args[1] === 'view' ? view : '{}', stderr: '' });
  },
}));
vi.mock('../auto-git.js', async (importActual) => ({
  ...(await importActual<typeof import('../auto-git.js')>()),
  resolveOrgOwnerGithubToken: async () => 'token',
  autoGitChildEnv: () => ({}),
}));
vi.mock('./push-run.js', () => ({
  isFinalizeRunPushInProgress: () => false,
  runFinalizePush: async () => {
    published.push({ ...parked, status: 'pushed', pushed_head_sha: OLD } as FinalizeRunRow);
    return { ok: true, prUrl: PR };
  },
}));
vi.mock('./trigger-run.js', () => ({ startFinalizeRunBackground: vi.fn() }));
vi.mock('./ensure-kanban-card.js', () => ({
  ensureKanbanCardForSession: () => ({ card: { id: 'c1' } }),
}));
vi.mock('./push-lock.js', () => ({
  acquirePushLock: async () => ({ ok: true, handle: { release: () => undefined } }),
  onPushLockReleased: () => () => undefined,
}));
vi.mock('./resolve-base-branch.js', () => ({
  resolveFinalizeBaseBranchForCard: async () => 'main',
  resolveFinalizeGateBase: () => 'main',
}));
vi.mock('../github-card-on-merge.js', () => ({ handleGithubCardOnMerge: vi.fn() }));

const { autoPushReadyFinalizeRun, setFinalizeAutomationRouteDeps } =
  await import('./automation-runner.js');

const qa = (status: string, headSha: string) =>
  JSON.stringify({ status, mode: 'required', headSha });
const parked = {
  id: 'run1',
  session_id: 's1',
  status: 'ready_to_push',
  mode: 'full',
  flake_recovered_jobs: null,
  validated_head_sha: OLD,
  pushed_automation_level: 'merge',
  qa_outcome: qa('passed', OLD),
} as unknown as FinalizeRunRow;
let published: FinalizeRunRow[] = [];

async function autoPush(): Promise<string[][]> {
  const done = autoPushReadyFinalizeRun({ sessionId: 's1', runId: 'run1' });
  await vi.advanceTimersByTimeAsync(120_000);
  await done;
  return gh.filter((args) => args[1] !== 'view');
}

beforeEach(() => {
  vi.useFakeTimers();
  gh.length = 0;
  liveHead = OLD;
  onChecksRead = () => {};
  published = [];
  const project = { id: 'p1', gitHost: 'github', finalizeQa: { mode: 'required' } };
  setFinalizeAutomationRouteDeps({
    stmts: {
      getSession: {
        get: () => ({
          id: 's1',
          agent_id: 'a1',
          worktree_path: '/wt',
          finalize_automation: 'merge',
        }),
      },
      getPushedFinalizeRunForSession: { get: () => undefined },
      getFinalizeRun: { get: () => parked },
      getKanbanCardBySession: { get: () => undefined },
      listPushedFinalizeRunsByPrUrl: { all: () => published },
      listFinalizeRunsByPushedHeadSha: {
        all: (_project: string, sha: string) => published.filter((r) => r.pushed_head_sha === sha),
      },
      addMessage: { run: () => undefined },
      touchSession: { run: () => undefined },
      getMessageById: { get: () => undefined },
    },
    findProject: () => project,
    findAgent: () => ({ project }),
    broadcast: vi.fn(),
    config: {},
  } as unknown as RouteDeps);
});
afterEach(() => vi.useRealTimers());

describe('auto-merge of a GitHub PR with required QA', () => {
  it('merges the commit that passed, pinned', async () => {
    const writes = await autoPush();
    expect(writes).toHaveLength(1);
    expect(writes[0]).toContain(`sha=${OLD}`);
  });

  it('does not merge a commit pushed during the checks wait whose QA failed', async () => {
    onChecksRead = () => {
      if (gh.length !== 2) return;
      liveHead = NEW;
      published.push({
        ...parked,
        id: 'run2',
        pushed_head_sha: NEW,
        validated_head_sha: NEW,
        qa_outcome: qa('failed', NEW),
      } as FinalizeRunRow);
    };
    expect(await autoPush()).toEqual([]);
  });
});

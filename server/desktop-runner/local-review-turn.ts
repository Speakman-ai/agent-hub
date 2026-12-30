/**
 * The machine side of a Finalize review for a desktop-run session.
 *
 * `collectLocalReviewDiff` fetches the base branch from `origin` and diffs
 * the session branch against it with the same function the Hub uses for its
 * own worktrees, so both see the same scope: committed work on the branch
 * (uncommitted changes are not reviewed, as on the Hub). An on-demand review
 * asks for the working tree instead.
 *
 * `createLocalReviewTurnRunner` spawns the reviewer's engine with the local
 * CLI login, in the session worktree, with the reviewer's read-only flags
 * and the git shim's write block. It never resumes a CLI conversation, so
 * the session agent's resume id is not touched. A missing, broken or
 * signed-out CLI fails with one readable reason naming the engine; the raw
 * output is kept for the desktop app's log only.
 */
import { spawn } from 'node:child_process';
import type { ReviewDiffPayload } from '../../shared/utils/desktopRunnerProtocol.js';
import { collectLocalDiffInputs, defaultRunGit } from '../finalize/reviewer-dispatch.js';
import {
  resolveReviewerReadAccessDeps,
  runReviewerCliTurn,
  type ReviewerReadAccessDeps,
} from '../finalize/in-session-reviewer.js';
import { applySessionGitGuards } from '../finalize/spawn-ship-guards.js';
import { classifyEngineFailure } from '../engine-failover.js';
import {
  classifyEngineStartFailure,
  engineStartFailureMessage,
} from '../../shared/utils/engineStartFailure.js';
import type { AppConfig } from '../types.js';
import { gitFailureReason } from './local-worktree.js';
import { ReviewTurnError, type LocalReviewTurnArgs } from './local-host.js';
import { createReviewSpendCollector } from './review-spend.js';
import {
  coerceReviewerSandboxMode,
  emptyReviewerToolStats,
  isReviewerWorktreeUnreadableError,
  reviewerReadsAllDenied,
  type ReadAccessDecision,
} from '../finalize/reviewer-read-access.js';
import {
  collectWorkingTreeReviewDiff,
  WorkingTreeDiffError,
} from '../on-demand-review/working-tree-diff.js';

const FETCH_TIMEOUT_MS = 60_000;

type RunGit = typeof defaultRunGit;

/**
 * The session branch against the freshly fetched `origin/<baseBranch>`, or
 * with `scope: 'working_tree'` the current changes, uncommitted work
 * included (an on-demand review; see working-tree-diff.ts).
 */
export async function collectLocalReviewDiff(
  args: {
    folder: string;
    baseBranch: string;
    scope?: 'branch' | 'working_tree';
    strictBase?: boolean;
  },
  runGit: RunGit = defaultRunGit,
): Promise<ReviewDiffPayload> {
  const { folder, baseBranch } = args;
  if (args.scope === 'working_tree') {
    try {
      const { noChanges: _noChanges, ...diff } = await collectWorkingTreeReviewDiff(
        { folder, baseBranch, ...(args.strictBase ? { strictBase: true } : {}) },
        runGit,
      );
      return diff;
    } catch (err) {
      if (err instanceof WorkingTreeDiffError) throw new ReviewTurnError('failed', err.message);
      throw err;
    }
  }
  try {
    // Named refspec: a single-branch clone's default refspec may not cover the base.
    await runGit(
      ['fetch', '--quiet', 'origin', `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`],
      { cwd: folder, timeoutMs: FETCH_TIMEOUT_MS },
    );
  } catch (err) {
    throw new ReviewTurnError(
      'fetch_failed',
      `Could not fetch ${baseBranch} from origin, so the diff would be against a stale base: ${gitFailureReason(err, 'git fetch failed')}.`,
    );
  }
  const inputs = await collectLocalDiffInputs({ worktreePath: folder, baseBranch, runGit });
  return {
    baseSha: inputs.baseSha,
    headSha: inputs.headSha,
    changedFiles: inputs.changedFiles,
    unifiedDiff: inputs.unifiedDiff,
    omittedFileCount: inputs.omittedFileCount ?? 0,
    omittedFiles: inputs.omittedFiles ?? [],
    severedPatch: !!inputs.severedPatch,
    diffDegraded: !!inputs.diffDegraded,
    fileListUnavailable: !!inputs.fileListUnavailable,
  };
}

export interface LocalReviewTurnDeps {
  getConfig(): AppConfig;
  bins(): { claude: string; cursor: string; gemini: string; codex: string; grok: string };
  /** The CLI env for `engine` with this machine's login, as a chat spawn in the session gets it. */
  spawnEnv(engine: string, sessionId: string): NodeJS.ProcessEnv;
  spawn?: typeof spawn;
  timeoutMs?: number;
  /** The pre-review read check and guarded-mode copy; tests inject fakes. */
  readAccess?: Partial<ReviewerReadAccessDeps>;
}

/** Read-only review spawns: the reviewer flags plus the git shim's write block. */
export function reviewSpawnEnv(base: NodeJS.ProcessEnv, sessionId: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, AGENT_HUB_SESSION_ID: sessionId };
  applySessionGitGuards(env, null, { noGuardrails: false, blockGitWrites: true });
  return env;
}

/**
 * An engine that could not start or is not signed in, as a ReviewTurnError
 * the host turns into one readable message. The raw output rides along for
 * the local log only. Null: some other failure.
 */
function engineFailure(engine: string, err: unknown): ReviewTurnError | null {
  const e = err as NodeJS.ErrnoException | null;
  const text = err instanceof Error ? err.message : String(err);
  // An error with a code came from spawning the engine's own path; a launcher
  // that started and then failed reports through its output instead.
  const kind =
    classifyEngineStartFailure({ code: e?.code ?? null, ownSpawn: !!e?.code, text }) ??
    (classifyEngineFailure(text) === 'engine-auth' ? 'not_signed_in' : null);
  if (!kind) return null;
  // The run's own message first: it is what is shown if this turns out not to be an engine failure.
  const detail = err instanceof Error && err.stack ? `${text}\n${err.stack}` : text;
  return new ReviewTurnError(
    'engine_unavailable',
    engineStartFailureMessage({ engine, kind, machine: null, purpose: 'review' }),
    { kind, detail: e?.code ? `${detail}\n${JSON.stringify(e)}` : detail },
  );
}

export function createLocalReviewTurnRunner(deps: LocalReviewTurnDeps) {
  return async function runLocalReviewTurn(args: LocalReviewTurnArgs): Promise<string> {
    const config = deps.getConfig();
    const { signal } = args;
    let spawnEnv: NodeJS.ProcessEnv;
    try {
      spawnEnv = reviewSpawnEnv(deps.spawnEnv(args.engine, args.sessionId), args.sessionId);
    } catch (err) {
      throw (
        engineFailure(args.engine, err) ??
        new ReviewTurnError(
          'engine_unavailable',
          engineStartFailureMessage({
            engine: args.engine,
            kind: 'not_signed_in',
            machine: null,
            purpose: 'review',
          }),
          { kind: 'not_signed_in', detail: String((err as Error)?.stack ?? err) },
        )
      );
    }
    // The same read check as a Hub review: the reviewer must be able to read
    // the worktree, or the review fails here instead of judging the diff alone.
    let access: ReadAccessDecision;
    try {
      const readAccess = resolveReviewerReadAccessDeps(deps.readAccess);
      access = await readAccess.check({
        engine: args.engine,
        cwd: args.cwd,
        setting: coerceReviewerSandboxMode(config.reviewerSandboxMode),
        codexBin: deps.bins().codex,
        env: spawnEnv,
        spawnFn: deps.spawn ?? spawn,
      });
    } catch (err) {
      throw new ReviewTurnError(
        'worktree_unreadable',
        isReviewerWorktreeUnreadableError(err)
          ? err.message
          : `The reviewer could not read the worktree: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const toolStats = emptyReviewerToolStats();
    let reply: string;
    try {
      reply = await runReviewerCliTurn({
        engine: args.engine,
        model: args.model ?? '',
        systemPrompt: args.systemPrompt,
        userPrompt: args.userPrompt,
        reviewCorpus: args.reviewCorpus,
        bins: deps.bins(),
        cwd: args.cwd,
        spawnEnv,
        logTag: `desktop review ${args.sessionId}`,
        codexDangerBypass: !!config.codexDangerBypass,
        cursorSandboxBypass: config.cursorSandboxBypass !== false,
        codexProfile: config.codexProfile,
        reviewerReadOnly: true,
        reviewerSandbox: access.mode,
        toolStats,
        ...(args.spend ? { spend: createReviewSpendCollector(args.spend) } : {}),
        tailReminder: args.tailReminder,
        timeoutMs: deps.timeoutMs ?? 10 * 60_000,
        signal: {
          get aborted() {
            return signal.aborted;
          },
          onAbort(listener) {
            signal.addEventListener('abort', listener, { once: true });
            return () => signal.removeEventListener('abort', listener);
          },
        },
        // Not in the session's process slot: the session's own CLI stays free to resume.
        sessionId: args.sessionId,
        spawnFn: deps.spawn ?? spawn,
        broadcast: (data) => {
          if (data.type === 'stream' && typeof data.content === 'string') args.onText(data.content);
        },
        reviewerName: 'Reviewer',
        reviewerColor: null,
        reviewerId: 'reviewer',
        assistantMsgId: 'review',
        config,
        ownerUserId: null,
        dataDir: config.dataDir,
      });
    } catch (err) {
      if (signal.aborted) throw err;
      throw engineFailure(args.engine, err) ?? err;
    }
    if (args.readStats) {
      // The Hub applies its own diff-only rule to these counts.
      args.readStats.readAttempts = toolStats.readAttempts;
      args.readStats.readSuccesses = toolStats.readSuccesses;
      args.readStats.sandboxDenials = toolStats.sandboxDenials;
      return reply;
    }
    // A Hub that did not ask for the counts cannot tell, so a turn whose reads
    // were all refused fails here rather than reaching it as a normal verdict.
    if (reviewerReadsAllDenied(toolStats)) {
      throw new ReviewTurnError(
        'worktree_unreadable',
        `The reviewer could not read the worktree: its sandbox refused every file read it tried (${toolStats.sandboxDenials} of ${toolStats.readAttempts} reads refused).`,
      );
    }
    return reply;
  };
}

/**
 * Build a production {@link OrchestratorDeps}
 * bundle from the route-layer {@link RouteDeps} singleton.
 */
import { createPrTitleHooks } from './pr-title-hooks.js';
import { getDb } from '../db.js';
import { createCardLifecycle } from './card-lifecycle.js';
import { createDispatchAndWaitForTurnEnd } from './dispatch-and-wait.js';
import { createPushAndCreatePr } from './push-and-create-pr.js';
import type { CancelSignal, FixDispatchTrigger } from './fix-dispatch.js';
import type { RunReviewerOnLocalDiff } from './reviewer-dispatch.js';
import { createInSessionReviewer, type InSessionReviewerDeps } from './in-session-reviewer.js';
import { finalizeTurnEndSubscriber } from './turn-end.js';
import { createSpawnFinalizeFixTurn } from './spawn-fix-turn.js';
import { buildEnrichedPrompt } from '../chat.js';
import { projectHasGithubRemote } from '../github-remote-check.js';
import { createFinalizeStepLogStore } from './finalize-log-store.js';
import type { OrchestratorDeps } from './orchestrator.js';
import type { EnrichedAgent, KanbanCardRow, RouteDeps } from '../types.js';
import { waitForPreFinalizeBackgroundShells } from './pre-finalize-background-shells.js';
import { resolveTestSelection } from './test-selection.js';
import { collectReviewerSelectionContext } from './reviewer-selection-context.js';
import { listSettledDisputes } from './dispute-ruling.js';
import { loadPendingFindingFeedback, recordFindingFeedbackOutcomes } from './finding-feedback.js';
import { fileLateFindingFollowUps } from './late-finding-follow-up.js';
import { listQaFixOpenFindings } from './qa-fix-open-findings.js';
import { recordFailedTests } from './failed-tests-store.js';
import { recordLogFailures } from './log-failures-store.js';
import { runningEpicManagerForWorker } from '../epic-worker-manager.js';
import { desktopRunnerRegistry } from '../desktop-runner/registry.js';
import { postSessionSystemNote } from './desktop-reviewer.js';
import { createFinalizePhaseDetailReporter } from './machine-wait.js';
import { waitForDiskSpace } from './disk-wait.js';
import { beginFinalizeQa } from './qa-phase.js';

// Stub seams (tests only)

const stubRunReviewer: RunReviewerOnLocalDiff = async () => {
  throw new Error(
    '[finalize] stubRunReviewer invoked — production wiring should use createInSessionReviewer.',
  );
};

const stubTurnEnd = finalizeTurnEndSubscriber;

async function stubDispatchAndWaitForTurnEnd(_args: {
  sessionId: string;
  cardId: string;
  body: string;
}): Promise<{ userMessagePersisted: boolean }> {
  throw new Error(
    '[finalize] dispatchAndWaitForTurnEnd not wired — production should use createDispatchAndWaitForTurnEnd.',
  );
}

/**
 * The in-session reviewer's dependencies bound to the live server: the
 * Finalize review phase and the on-demand review both use them, so both run
 * the same reviewer the same way.
 */
export function buildInSessionReviewerDeps(routeDeps: RouteDeps): InSessionReviewerDeps {
  return {
    stmts: routeDeps.stmts,
    broadcast: routeDeps.broadcast,
    getEnrichedAgent: routeDeps.getEnrichedAgent,
    findAgent: routeDeps.findAgent,
    buildEnrichedPrompt: async (agent: EnrichedAgent): Promise<string> => {
      const lookup = routeDeps.findAgent(agent.id);
      if (lookup?.project) {
        return buildEnrichedPrompt(lookup.project, agent, {
          hasGithubRemote: await projectHasGithubRemote(lookup.project),
          useWorktree: false,
          isFirstMessage: false,
          omitDevLifecycle: true,
          _getEnrichedAgent: routeDeps.getEnrichedAgent,
        });
      }
      return buildEnrichedPrompt(agent, undefined, {
        hasGithubRemote: await projectHasGithubRemote({ cwd: agent.cwd }),
        useWorktree: false,
        isFirstMessage: false,
        omitDevLifecycle: true,
      });
    },
    getClaudeBin: routeDeps.getClaudeBin,
    getCursorBin: routeDeps.getCursorBin ?? (() => 'cursor-agent'),
    getGeminiBin: routeDeps.getGeminiBin ?? (() => 'gemini'),
    getCodexBin: routeDeps.getCodexBin ?? (() => 'codex'),
    getGrokBin: routeDeps.getGrokBin ?? (() => 'grok'),
    getConfig: () => routeDeps.config,
    activeProcesses: routeDeps.activeProcesses,
    reportPhaseDetail: createFinalizePhaseDetailReporter(routeDeps),
    desktop: {
      registry: desktopRunnerRegistry,
      postNote: (sessionId, body) => postSessionSystemNote(routeDeps, sessionId, body),
      holdMs: routeDeps.config.desktopHeldTurnTtlMinutes * 60_000,
      reportPhaseDetail: createFinalizePhaseDetailReporter(routeDeps),
    },
  };
}

// Public API

export function buildOrchestratorDeps(
  routeDeps: RouteDeps,
  card: KanbanCardRow,
  projectId: string,
): OrchestratorDeps {
  const runReviewer = createInSessionReviewer(buildInSessionReviewerDeps(routeDeps));

  // One spawn helper, shared by both dispatch seams: the fix-dispatch loop
  // (failed step / reviewer changes) and the rebase-conflict dispatch. Both
  // must actually trigger the session agent — otherwise the run hangs on a
  // turn-end that never fires until the active-time budget expires.
  const spawnFixTurn = createSpawnFinalizeFixTurn({
    stmts: routeDeps.stmts,
    findAgent: routeDeps.findAgent,
    handleChat: routeDeps.handleChat,
  });

  const dispatchAndWaitForTurnEnd = createDispatchAndWaitForTurnEnd({
    stmts: routeDeps.stmts,
    broadcast: routeDeps.broadcast,
    turnEnd: finalizeTurnEndSubscriber,
    spawnTurn: spawnFixTurn,
  });

  return {
    config: routeDeps.config,
    stmts: routeDeps.stmts,
    broadcast: routeDeps.broadcast,
    logStore: createFinalizeStepLogStore(routeDeps.config),
    transactional: <T>(fn: () => T): T => getDb().transaction(fn)(),
    runReviewer,
    turnEnd: finalizeTurnEndSubscriber,
    pushAndCreatePr: createPushAndCreatePr({
      config: routeDeps.config,
      nativePr: routeDeps.nativePr,
      titleHooks: createPrTitleHooks(routeDeps),
    }),
    dispatchAndWaitForTurnEnd,
    spawnFixTurn,
    cardLifecycle: createCardLifecycle(
      { stmts: routeDeps.stmts, broadcast: routeDeps.broadcast },
      { cardId: card.id, projectId, moveToDoneOnPush: routeDeps.config.cardDoneOnPush !== false },
    ),
    resolveTestSelection: (args) => resolveTestSelection({ ...args, db: getDb() }),
    collectReviewerSelectionContext: (args) =>
      collectReviewerSelectionContext({ ...args, db: getDb() }),
    loadSettledDisputes: (sessionId) => listSettledDisputes(getDb(), sessionId),
    loadFindingFeedback: (args) => loadPendingFindingFeedback(getDb(), args),
    recordFindingFeedback: (args) => recordFindingFeedbackOutcomes(getDb(), args),
    recordFailedTests: (runId, report) => recordFailedTests(getDb(), runId, report),
    recordLogFailures: (runId, report) => recordLogFailures(getDb(), runId, report),
    fileLateFindingFollowUps: (args) =>
      fileLateFindingFollowUps(
        { db: getDb(), stmts: routeDeps.stmts, broadcast: routeDeps.broadcast },
        args,
      ),
    listQaFixOpenFindings: (args) =>
      listQaFixOpenFindings({ db: getDb(), stmts: routeDeps.stmts }, args),
    epicManagerHandlesDispute: (sessionId) =>
      runningEpicManagerForWorker(routeDeps.stmts, sessionId) !== null,
    beginQa: (ctx) => beginFinalizeQa(routeDeps, ctx),
    waitForDiskSpace: (args) =>
      waitForDiskSpace({ stmts: routeDeps.stmts, broadcast: routeDeps.broadcast }, args),
    waitForBackgroundShells: async ({ sessionId, signal }) =>
      waitForPreFinalizeBackgroundShells(routeDeps, sessionId, { signal }),
  };
}

export const __test = {
  stubRunReviewer,
  stubTurnEnd,
  stubDispatchAndWaitForTurnEnd,
};

export type { CancelSignal, FixDispatchTrigger };

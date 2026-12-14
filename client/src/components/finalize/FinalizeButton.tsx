import { workbenchOverlay } from '../codeview/workbenchOverlay';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  FlaskConical,
  Loader2,
  Upload,
  Square,
  CheckCircle2,
  AlertTriangle,
  ChevronDown,
} from 'lucide-react';
import TitleBarMenu from '../codeview/TitleBarMenu';
import { finalizeReviewEngineOffer } from '@shared/utils/finalizePhaseDetail';
import { FinalizeEngineChoice } from './FinalizeReviewEngineBlock';
import {
  useFinalizeRun,
  isFinalizeInFlight,
  isReadyToPush,
  describeRunPhase,
  formatDuration,
} from '../../hooks/useFinalizeRun';
import { api } from '../../utils/api';
import { getApiBase, getAuthHeaders } from '../../utils/connection';
import {
  hasCommittableChangesFromReady,
  noCommittableChangesTooltip,
} from '../../utils/committableChanges';
import { SESSION_ACTION_MENU_ITEM_CLASS } from '../../utils/sessionActionMenu';
import { OPEN_SESSION_EVENT } from '@shared/utils/correctionCheck';
import { useMoveToHubAsk, type MoveToHubAsk } from './MoveToHubDialog';
import { inheritedFailuresCardPath, inheritedFailuresLabel } from '@shared/utils/inheritedFailures';
import {
  forcedFullLabel,
  readTestSelection,
  selectedRunLabel,
} from '@shared/utils/testSelectionDisplay';

const OPTIMISTIC_BLOCK_MS = 1500;
const WORKTREE_POLL_MS = 15_000;

// A phase summary counts as "passed" once its run is validated (parked at
// ready_to_push) or already pushed. Auto-push can then fail with
// `infra_error` while `validated_head_sha` stays set — that must still
// count as passed so the Push button stays confirm-free (and the label
// stays "Finalized") instead of claiming Finalize never ran.
function phasePassed(summary: any) {
  if (summary?.status === 'ready_to_push' || summary?.status === 'pushed') return true;
  return summary?.status === 'infra_error' && !!summary?.validated_head_sha;
}

/**
 * Confirm-dialog copy for a not-fully-validated push. Resolve-PR sessions push
 * to an existing pull request (their worktree is pinned to the PR head branch),
 * so the wording must not promise a brand-new PR.
 */
export const PUSH_NEEDS_FINALIZE_HINT =
  'Run Finalize first. Pushing before it passes is only available in Build sessions.';

export function pushConfirmMessage(isResolveSession: any) {
  return isResolveSession
    ? 'Review and checks have not both passed. Push to the existing pull request anyway?'
    : 'Review and checks have not both passed. Push branch and open PR on GitHub anyway?';
}

/** Label and tooltip of Finalize on a Local session of a linked project. */
export const MOVE_TO_HUB_LABEL = 'Finalize on Hub';
export const MOVE_TO_HUB_TOOLTIP =
  'Moves this session to the Hub and finalizes it there. It then runs on the Hub, where web and mobile can open it; start a new session here for more work.';
export const MOVING_TO_HUB_TOOLTIP =
  'Moving this session to the Hub: committing, importing it, pushing the branch from this computer, then starting Finalize there.';

/**
 * Move a Local session of a linked project to the Hub. Asks first for the
 * automation level the Hub finalizes at (preselected to `currentLevel`), then
 * before it commits uncommitted work or creates a branch. Resolves with the
 * Hub session, or null when the person cancelled. Throws the server's refusal
 * otherwise.
 */
export async function moveSessionToHubWithPrompts(
  sessionId: string,
  machineId: string | null,
  ask: MoveToHubAsk,
  currentLevel: string | null = null,
): Promise<{
  sessionId: string;
  agentId: string | null;
  keptWorktree?: string;
  keptReason?: 'newer_work' | 'remove_failed';
} | null> {
  const automation = await ask.chooseLevel(currentLevel ?? 'manual');
  if (!automation) return null;
  const extra: {
    automation: string;
    commitAll?: boolean;
    commitMessage?: string;
    branchName?: string;
  } = { automation };
  let levelLocked = false;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      return await api.moveSessionToHub(sessionId, { machineId, ...extra });
    } catch (err: any) {
      const body = err?.body ?? {};
      if (body.error === 'uncommitted' && !extra.commitAll) {
        const subject = String(body.commitMessage ?? '').split('\n')[0];
        if (!(await ask.confirm(`${body.message}\n\nCommit message: ${subject}`))) return null;
        extra.commitAll = true;
        if (typeof body.commitMessage === 'string') extra.commitMessage = body.commitMessage;
        continue;
      }
      // An unconfirmed earlier move may be on the Hub at the level it sent.
      if (body.error === 'level_locked' && typeof body.automation === 'string' && !levelLocked) {
        if (!(await ask.confirm(String(body.message)))) return null;
        levelLocked = true;
        extra.automation = body.automation;
        continue;
      }
      if (body.error === 'needs_branch' && !extra.branchName) {
        const name = await ask.prompt(body.message, body.suggestedBranch ?? '');
        if (!name || !name.trim()) return null;
        extra.branchName = name.trim();
        continue;
      }
      throw err;
    }
  }
  return null;
}

async function fetchGithubConnected() {
  try {
    const res = await fetch(`${getApiBase()}/auth/github/status`, {
      headers: { ...getAuthHeaders() },
    });
    if (!res.ok) return false;
    const data = await res.json();
    return Boolean(data?.connected);
  } catch {
    return false;
  }
}

export default function FinalizeButton({
  projectId,
  cardId,
  sessionId = null,
  prefetchedRun,
  branchLabel = '',
  pendingChanges = null,
  onError,
  variant = 'default',
  /** True when the project's repo is hosted on Agent Hub (gitHost 'agenthub'). */
  hosted = false,
  /** True for `[Resolve PR #N]` sessions — push updates the existing PR. */
  isResolveSession = false,
  /**
   * Set for a desktop-run session, whose code is on its machine: Finalize
   * hands it to the Hub. `block` says why it cannot start here (null: it can),
   * and `machineId` is this client's machine, sent for the Hub to check.
   */
  desktopRun = null,
  /**
   * False outside Build (manual) sessions: pushing before Finalize passed is
   * refused there, so the Push button waits for a passing run.
   */
  ungatedPushAllowed = true,
  /** False when the session ships only through Finalize (a linked project's local session). */
  allowPush = true,
  /**
   * Set for a Local session of a linked project: Finalize moves it to the Hub
   * and the Hub finalizes it. `machineId` is this desktop machine;
   * `automation` is the session's current level, preselected in the level
   * question.
   */
  moveToHub = null,
}: any) {
  const { run, steps, phases, status, phase, activeSeconds } = useFinalizeRun({
    sessionId,
    prefetchedRun,
    enabled: !!sessionId,
  });

  const [optimisticBlock, setOptimisticBlock] = useState(false);
  const [pushPending, setPushPending] = useState(false);
  // True while a Stop request is in flight, so the stop button disables to
  // prevent double-cancel until the terminal broadcast lands.
  const [stopping, setStopping] = useState(false);
  const [githubConnected, setGithubConnected] = useState(false);
  const [worktreeCommittable, setWorktreeCommittable] = useState(false);
  // Uncommitted work is not shippable, but it changes WHY the trigger is
  // disabled: the hint has to say "commit it" rather than "nothing here", or a
  // Changes badge counting those files reads as a contradiction.
  const [worktreeUncommitted, setWorktreeUncommitted] = useState(false);
  const [worktreeBranch, setWorktreeBranch] = useState<any>(null);
  // Current worktree HEAD — used to expire a phase's done-state once new
  // commits land (the validated commit no longer matches HEAD).
  const [worktreeHeadSha, setWorktreeHeadSha] = useState<any>(null);
  const optimisticTimerRef = useRef<any>(null);
  const [moving, setMoving] = useState(false);
  const { ask: moveAsk, dialog: moveDialog } = useMoveToHubAsk();

  useEffect(
    () => () => {
      if (optimisticTimerRef.current) clearTimeout(optimisticTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    fetchGithubConnected().then((connected: any) => {
      if (!cancelled) setGithubConnected(connected);
    });
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId) {
      setWorktreeCommittable(false);
      setWorktreeUncommitted(false);
      setWorktreeBranch(null);
      setWorktreeHeadSha(null);
      return undefined;
    }
    let cancelled = false;
    const poll = () => {
      api
        .getSessionWorktreeChanges(sessionId)
        .then((data: any) => {
          if (!cancelled) {
            setWorktreeCommittable(Boolean(data?.committable));
            setWorktreeUncommitted(Boolean(data?.hasUncommitted));
            setWorktreeBranch(typeof data?.branch === 'string' ? data.branch : null);
            setWorktreeHeadSha(typeof data?.headSha === 'string' ? data.headSha : null);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setWorktreeCommittable(false);
            setWorktreeUncommitted(false);
            setWorktreeBranch(null);
            setWorktreeHeadSha(null);
          }
        });
    };
    poll();
    const timer = setInterval(poll, WORKTREE_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [sessionId]);

  const readyToPush = isReadyToPush(status);
  const inFlight = isFinalizeInFlight(status) || optimisticBlock || moving;
  const runId = run?.id ?? null;
  const hasCommittableChanges =
    worktreeCommittable || hasCommittableChangesFromReady(pendingChanges);
  // The Hub cannot see a desktop-run session's code, so the machine's checks
  // (committed, on a branch) run when the hand-off starts instead.
  // A Local session's checks (committed, on a branch) run when the move starts.
  const canShip = moveToHub
    ? true
    : desktopRun
      ? !desktopRun.block
      : hasCommittableChanges || readyToPush;
  const noChangesHint = desktopRun?.block
    ? desktopRun.block
    : noCommittableChangesTooltip(worktreeBranch || branchLabel, {
        hasUncommitted: worktreeUncommitted || Boolean(pendingChanges?.hasUncommitted),
      });

  const handleStart = useCallback(async () => {
    // A run already in flight blocks a second trigger. A prior
    // `ready_to_push` row does NOT — re-running Finalize against new commits
    // is the normal re-validate path.
    if (inFlight || !canShip) return;
    if (!projectId || !sessionId) return;
    if (moveToHub) {
      setMoving(true);
      try {
        const moved = await moveSessionToHubWithPrompts(
          sessionId,
          moveToHub.machineId ?? null,
          moveAsk,
          moveToHub.automation ?? null,
        );
        if (moved?.keptWorktree) {
          onError?.(
            moved.keptReason === 'remove_failed'
              ? `The session moved to the Hub, but ${moved.keptWorktree} could not be removed from this computer. Its work is on the Hub; delete the folder by hand.`
              : `The session moved to the Hub. ${moved.keptWorktree} on this computer has changes the Hub does not, so it was kept.`,
          );
        }
        if (moved?.sessionId && moved.agentId) {
          window.dispatchEvent(
            new CustomEvent(OPEN_SESSION_EVENT, {
              detail: { agentId: moved.agentId, sessionId: moved.sessionId },
            }),
          );
        }
      } catch (err: any) {
        onError?.(err?.message || 'Could not move the session to the Hub');
      } finally {
        setMoving(false);
      }
      return;
    }
    setOptimisticBlock(true);
    if (optimisticTimerRef.current) clearTimeout(optimisticTimerRef.current);
    optimisticTimerRef.current = setTimeout(() => {
      setOptimisticBlock(false);
    }, OPTIMISTIC_BLOCK_MS);
    try {
      // The single Finalize button always runs the full pipeline (rebase +
      // reviewer + checks). Push stays a separate, explicit gate.
      const machineId = desktopRun?.machineId ?? undefined;
      if (cardId) {
        await api.startFinalizeRun(projectId, cardId, { mode: 'full', machineId });
      } else {
        await api.startFinalizeRunForSession(projectId, sessionId, { mode: 'full', machineId });
      }
    } catch (err: any) {
      if (optimisticTimerRef.current) {
        clearTimeout(optimisticTimerRef.current);
        optimisticTimerRef.current = null;
      }
      setOptimisticBlock(false);
      onError?.(err?.message || 'Failed to start runner');
    }
  }, [inFlight, canShip, projectId, cardId, sessionId, onError, desktopRun, moveToHub, moveAsk]);

  // A validation is only "fresh" while the commit it validated is still the
  // worktree HEAD. Once the session lands a new commit, HEAD moves and the
  // prior done-state is stale — Finalize must run again. Before the first
  // worktree poll resolves (`worktreeHeadSha` null) we trust the server's
  // status to avoid a flash of "Finalize".
  const headFresh = (validatedHeadSha: any) => {
    if (!worktreeHeadSha) return true;
    return !!validatedHeadSha && validatedHeadSha === worktreeHeadSha;
  };

  const phaseFresh = (summary: any) =>
    phasePassed(summary) && headFresh(summary?.validated_head_sha);

  const tested = phaseFresh(phases?.checks);
  const reviewed = phaseFresh(phases?.review);
  // The branch is fully validated only when BOTH phases passed against the
  // SAME (still-current) commit — a combined `full` run, or two legacy phase
  // runs with no commits in between (matching `validated_head_sha`).
  const bothValidated =
    tested &&
    reviewed &&
    !!phases?.checks?.validated_head_sha &&
    phases.checks.validated_head_sha === phases?.review?.validated_head_sha;

  // Single source of truth for "this branch is finalized" — reviewer approved
  // AND checks green on the same commit. Falls back to the legacy single-run
  // check when the per-phase summaries are unavailable (e.g. the prefetch
  // path delivers a `ready_to_push` full run with no `phases`). The fallback
  // is freshness-gated the same way `phaseFresh` is: once the worktree poll
  // resolves, the run must have validated the CURRENT HEAD — otherwise a new
  // commit since the run would leave "Finalized" stale and let Push skip its
  // confirmation. Both the button's done-state and the confirm-free push key
  // off this single value.
  const fullyValidated = phases
    ? bothValidated
    : readyToPush && run?.mode === 'full' && headFresh(run?.validated_head_sha);

  const handlePush = useCallback(async () => {
    // Push is only meaningful when there's something to push — uncommitted or
    // unpushed work. A clean, fully-pushed branch leaves the button disabled.
    if (!projectId || !sessionId || pushPending || !hasCommittableChanges) return;
    if (!fullyValidated && !ungatedPushAllowed) return;

    // Only a fully-validated branch unlocks a confirm-free push. Anything else
    // warns first — the test+reviewer gate has not been satisfied.
    if (!fullyValidated) {
      const ok = window.confirm(pushConfirmMessage(isResolveSession));
      if (!ok) return;
    }

    setPushPending(true);
    try {
      if (runId && fullyValidated) {
        await api.pushFinalizeRun(projectId, runId);
      } else if (runId) {
        await api.pushFinalizeRun(projectId, runId, { force: true });
      } else {
        await api.pushSessionToGithub(projectId, sessionId, { force: true });
      }
    } catch (err: any) {
      onError?.(
        err?.message || (hosted ? 'Failed to push to Agent Hub' : 'Failed to push to GitHub'),
      );
    } finally {
      setPushPending(false);
    }
  }, [
    projectId,
    sessionId,
    runId,
    fullyValidated,
    pushPending,
    hasCommittableChanges,
    onError,
    isResolveSession,
    hosted,
    ungatedPushAllowed,
  ]);

  // Stop an in-flight phase. The server trips the orchestrator's cancel
  // signal, kills the session's agent turn, and broadcasts the terminal
  // state — so all turns halt and the session waits for user input.
  const handleStop = useCallback(async () => {
    if (!projectId || !runId || stopping) return;
    setStopping(true);
    try {
      await api.cancelFinalizeRun(projectId, runId);
    } catch (err: any) {
      onError?.(err?.message || 'Failed to stop runner');
    } finally {
      setStopping(false);
    }
  }, [projectId, runId, stopping, onError]);

  const titleBar = variant === 'titlebar';
  const compact = variant === 'compact' || titleBar;
  const isMenu = variant === 'menu';
  const runningStep = steps.find((s: any) => s.state === 'running');
  let phaseLabel = inFlight
    ? moving
      ? 'moving to the Hub'
      : optimisticBlock && !isFinalizeInFlight(status)
        ? 'queued'
        : describeRunPhase(status, phase, run?.phase_detail)
    : null;
  if (inFlight && runningStep && status === 'running') {
    phaseLabel = `${phaseLabel}: ${runningStep.name}`;
  }

  const baseBtnClasses = isMenu
    ? SESSION_ACTION_MENU_ITEM_CLASS
    : compact
      ? 'inline-flex items-center gap-1 text-[11px] font-medium px-2 py-1 rounded-md border transition-colors'
      : 'flex w-[150px] min-w-[150px] shrink-0 justify-center items-center gap-1.5 text-xs font-medium px-2.5 py-1.5 rounded-lg border transition-colors sm:w-auto sm:min-w-0 sm:inline-flex';
  // While the run executes its trigger flips into a red "Stop" affordance.
  const triggerClasses = (busy: any, passed: any) => {
    if (isMenu) {
      if (busy) return `${baseBtnClasses} text-red-200`;
      if (!canShip) return `${baseBtnClasses} text-purple-300/50`;
      if (passed) return `${baseBtnClasses} text-emerald-200`;
      return `${baseBtnClasses} text-purple-200`;
    }
    if (busy) {
      return `${baseBtnClasses} border-red-700/60 bg-red-950/40 text-red-100 hover:bg-red-900/50 hover:text-white ${
        stopping ? 'cursor-wait opacity-90' : 'cursor-pointer'
      }`;
    }
    return `${baseBtnClasses} border-purple-700/60 bg-purple-950/40 ${
      !canShip
        ? 'text-purple-300/50 cursor-not-allowed opacity-60'
        : passed
          ? 'text-emerald-200/90 hover:bg-purple-900/50'
          : 'text-purple-100 hover:bg-purple-900/50 hover:text-white'
    }`;
  };
  const pushClasses = isMenu
    ? `${SESSION_ACTION_MENU_ITEM_CLASS} text-emerald-200`
    : `${baseBtnClasses} border-emerald-700/60 bg-emerald-950/40 text-emerald-100 hover:bg-emerald-900/50 hover:text-white disabled:opacity-60 disabled:cursor-not-allowed`;

  const triggerDisabled = inFlight || !canShip;
  // A busy run can only be stopped once its run row (with an id) has landed.
  const finalizeStoppable = inFlight && !!runId && !stopping;
  const finalizeLabel = moving
    ? 'Moving to Hub'
    : inFlight
      ? 'Stop Finalize'
      : moveToHub
        ? MOVE_TO_HUB_LABEL
        : fullyValidated
          ? 'Finalized'
          : 'Finalize';
  const noChangesOr = (active: any) => (!canShip ? noChangesHint : active);
  const activeSuffix =
    typeof activeSeconds === 'number' ? ` · ${formatDuration(activeSeconds)} active` : '';

  // Hub-hosted projects push via the Hub API (no GitHub OAuth required).
  // GitHub-backed projects still need a connected GitHub account.
  // A desktop-run session's branch lives on its machine, which the Hub's push
  // cannot reach: it ships through Finalize's hand-off instead.
  const showPush = !!sessionId && allowPush && !desktopRun && (hosted || githubConnected);
  const pushNeedsFinalize = !fullyValidated && !ungatedPushAllowed;

  // The machine review could not start the reviewer's engine: offer the ones
  // that can, here as well as in the timeline.
  const engineOffer =
    !inFlight && !optimisticBlock ? finalizeReviewEngineOffer(run?.phase_detail, status) : null;

  // A run whose only failures were already red on the default branch passed
  // without a fix turn; say so and link the breakage card.
  const inheritedLabel = !inFlight && phasePassed(run) ? inheritedFailuresLabel(run) : null;
  const inheritedHref = inheritedLabel ? inheritedFailuresCardPath(projectId, run) : null;
  // A pass from a dynamic run that skipped job instances says how much ran.
  const runPassed = !inFlight && phasePassed(run);
  const selectedLabel = runPassed ? selectedRunLabel(run) : null;
  const forcedFull = runPassed && !selectedLabel ? forcedFullLabel(readTestSelection(run)) : null;

  const secondaryActions = (
    <>
      {inheritedLabel ? (
        inheritedHref ? (
          <a
            href={inheritedHref}
            target="_blank"
            rel="noreferrer"
            data-testid="finalize-inherited-failures"
            title="These failures were already failing on the default branch; open the breakage card"
            className="text-[11px] text-amber-300 underline decoration-dotted hover:text-amber-200"
          >
            {inheritedLabel}
          </a>
        ) : (
          <span data-testid="finalize-inherited-failures" className="text-[11px] text-amber-300">
            {inheritedLabel}
          </span>
        )
      ) : null}
      {selectedLabel ? (
        <span
          data-testid="finalize-selected-run"
          title="Only the selected job instances ran; the full suite runs after merge on the default branch"
          className="text-[11px] text-sky-300"
        >
          {selectedLabel}
        </span>
      ) : null}
      {forcedFull ? (
        <span
          data-testid="finalize-forced-full"
          title={forcedFull}
          className="max-w-[16rem] truncate text-[11px] text-slate-400"
        >
          {forcedFull}
        </span>
      ) : null}
      {engineOffer && projectId && sessionId ? (
        <ReviewEngineOfferToggle
          offer={engineOffer}
          projectId={projectId}
          cardId={cardId ?? null}
          sessionId={sessionId}
          machineId={desktopRun?.machineId ?? null}
          inline={isMenu || titleBar}
        />
      ) : null}
      {showPush ? (
        <button
          type="button"
          onClick={handlePush}
          disabled={pushPending || !hasCommittableChanges || pushNeedsFinalize}
          title={
            compact && !titleBar
              ? undefined
              : !hasCommittableChanges
                ? noChangesHint
                : pushNeedsFinalize
                  ? PUSH_NEEDS_FINALIZE_HINT
                  : fullyValidated
                    ? `Review and checks passed. Push the branch and open PR on ${hosted ? 'Agent Hub' : 'GitHub'}`
                    : 'Push anyway (review and checks have not both passed)'
          }
          aria-label="Push changes"
          aria-busy={pushPending}
          data-testid="finalize-push-to-github-button"
          className={pushClasses}
        >
          {pushPending ? (
            <Loader2 size={compact ? 12 : 14} className="animate-spin shrink-0" />
          ) : (
            <Upload size={compact ? 12 : 14} />
          )}
          Push changes
        </button>
      ) : null}
    </>
  );

  return (
    <div
      data-tour={titleBar ? 'finalize-button' : undefined}
      className={
        isMenu
          ? 'relative flex w-full flex-col'
          : 'relative flex shrink-0 gap-2 sm:inline-flex sm:items-center sm:gap-1'
      }
    >
      <button
        type="button"
        onClick={inFlight ? handleStop : handleStart}
        disabled={inFlight ? !finalizeStoppable : triggerDisabled}
        title={
          compact && !titleBar
            ? undefined
            : moving
              ? MOVING_TO_HUB_TOOLTIP
              : inFlight
                ? `Stop finalize: halts the run and waits for input (${phaseLabel}${activeSuffix})`
                : moveToHub
                  ? MOVE_TO_HUB_TOOLTIP
                  : noChangesOr(
                      desktopRun
                        ? 'Push this branch to the Hub; the session then runs on the Hub and Finalize starts there'
                        : fullyValidated
                          ? 'Tests and reviewer passed. Run again to re-finalize'
                          : `Rebase, run CI checks and the reviewer${
                              branchLabel ? ` · ${branchLabel}` : ''
                            } (does not push)`,
                    )
        }
        aria-label={finalizeLabel}
        aria-busy={inFlight}
        data-testid="finalize-button"
        className={triggerClasses(inFlight, fullyValidated)}
      >
        {inFlight ? (
          finalizeStoppable ? (
            <Square size={compact ? 12 : 14} className="shrink-0 fill-current" />
          ) : (
            <Loader2 size={compact ? 12 : 14} className="animate-spin shrink-0" />
          )
        ) : fullyValidated ? (
          <CheckCircle2 size={compact ? 12 : 14} className="shrink-0 text-emerald-400" />
        ) : (
          <FlaskConical size={compact ? 12 : 14} />
        )}
        {finalizeLabel}
      </button>
      {moveDialog}
      {titleBar ? (
        <TitleBarMenu
          key={sessionId}
          label="Finalize options"
          icon={<ChevronDown size={14} />}
          panelClassName="w-80 p-3 flex flex-col gap-2"
        >
          {secondaryActions}
        </TitleBarMenu>
      ) : (
        secondaryActions
      )}
    </div>
  );
}

/**
 * Under a failed run whose machine review could not start its engine: the
 * reason and Review with another engine, opened from a small toggle so the
 * strip stays one line.
 */
function ReviewEngineOfferToggle({
  offer,
  projectId,
  cardId,
  sessionId,
  machineId,
  inline,
}: {
  offer: NonNullable<ReturnType<typeof finalizeReviewEngineOffer>>;
  projectId: string;
  cardId: string | null;
  sessionId: string;
  machineId: string | null;
  inline: boolean;
}) {
  const [open, setOpen] = useState(inline);
  const panel = (
    <div
      {...workbenchOverlay}
      data-testid="finalize-strip-review-engine"
      className={
        inline
          ? 'px-3 py-2 text-xs text-gray-300'
          : 'absolute right-0 top-full z-30 mt-1 w-80 rounded-lg border border-gray-800 bg-gray-900 px-3 py-2 text-xs text-gray-300 shadow-lg'
      }
    >
      <p className="break-words">{offer.message}</p>
      <FinalizeEngineChoice
        projectId={projectId}
        cardId={cardId}
        sessionId={sessionId}
        machine={offer.machine}
        engineChoices={offer.engineChoices}
        machineId={machineId}
      />
    </div>
  );
  if (inline) return panel;
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        data-testid="finalize-strip-review-engine-toggle"
        title={offer.message}
        className="inline-flex items-center gap-1 text-[11px] text-amber-300 hover:text-amber-200"
      >
        <AlertTriangle size={12} />
        {offer.engineChoices.length ? 'Review with another engine' : 'Review engine cannot start'}
      </button>
      {open ? panel : null}
    </>
  );
}

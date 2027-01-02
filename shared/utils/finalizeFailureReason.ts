// Human-readable explanations for Finalize Code Changes terminal failure
// reason codes. The orchestrator (server/finalize/orchestrator.ts) terminates a
// run with a short machine code like `fix_no_progress`; that code is the only
// failure detail that survives into the `finalize_run_terminal` timeline
// metadata. On its own it reads as "the run just stopped" to anyone who does
// not know the internal vocabulary, so the UI pairs the code with one of these
// plain-English lines.
//
// Keep keys in sync with the failure reasons passed to `terminate()` /
// `outcomeFromFailed()` in server/finalize/orchestrator.ts, the reviewer
// dispatch outcomes in server/finalize/reviewer-dispatch.ts, and the push
// outcomes in server/finalize/push-run.ts.
const FINALIZE_FAILURE_REASON_DESCRIPTIONS = {
  fix_no_progress:
    'The automated fix did not land a new commit, so re-running the checks would fail the same way. The fixer may have committed to a different branch or made no commit.',
  fix_engine_error:
    'The AI engine failed while fixing the findings, and no other engine could take over. The checks were not run again, because nothing was committed. This is not a problem with your code. Run Finalize again once the engine works.',
  ci_config_invalid:
    'Your .agent-hub/ci.yaml could not be parsed. Fix the config and run Finalize again.',
  // A run with a reviewer phase no longer fails on an absent config — it goes
  // checks-free instead. This code now only reaches the UI from "Run Tests",
  // which has no other phase to fall back on, and from historical rows.
  ci_config_missing:
    'No CI config is set up for this project, so there are no tests to run. Commit a .agent-hub/ci.yaml or store one on the Agent Hub server.',
  review_failed:
    'The in-hub reviewer requested changes that were not resolved before the run ended.',
  review_stalled:
    'The reviewer step could not complete for an infrastructure reason (engine timeout, or every review engine was out of quota / failed to authenticate) — not a problem with your code. Re-run Finalize once a review engine is available again.',
  reviewer_model_unavailable:
    "The reviewer's model was unavailable (at capacity, overloaded or rate limited) on every retry. This is not a problem with your code; Finalize runs again automatically when it can, or run it again later.",
  reviewer_worktree_unreadable:
    "The reviewer could not read this session's worktree, so the review did not run rather than judge the change from the diff alone. This is a problem with the review host, not your code; the timeline says what failed.",
  reviewer_hub_access:
    'Agent Hub refused the key it gave the reviewer, so the review did not start. This is a problem with the Hub, not your code; the timeline says what failed.',
  review_not_converging:
    'Review is not converging: the reviewer kept requesting changes round after round, so the run was handed back for a human to look at the root cause instead of burning the whole time budget.',
  review_disputed:
    'The agent disputed reviewer findings and the reviewer upheld them, so the run stopped for a human to decide. In the "Review disputed" message in the chat, drop the finding and continue, or have the agent make the change.',
  qa_disputed:
    'The agent disputed a QA finding and QA upheld it after testing again, so the run stopped for a person to decide. Push anyway if the agent is right, or tell the agent to make the change and run Finalize again.',
  qa_failed:
    'QA is required for this project and its cases still failed after the last fix round. The timeline names them. Fix them and run Finalize again.',
  infra_error:
    'A Finalize infrastructure problem interrupted the run. This is usually transient — try again.',
  container_unavailable:
    'The Finalize runner container was unavailable. This is usually transient — try again.',
  disk_full:
    "The Hub's disk was full, so Finalize could not write the files the checks need. This is not a problem with your code. Finalize tries again by itself and waits for space; if it has stopped, run it again once an admin has freed some.",
  disk_full_timeout:
    "The Hub's disk stayed full for as long as Finalize waits, so the checks did not start. This is not a problem with your code. Run Finalize again once an admin has freed space.",
  timeout: 'A Finalize step ran past its time limit and was stopped.',
  no_worktree: "Finalize could not access this session's worktree.",
  worktree_create_failed: "Finalize could not create this session's worktree.",
  // Deliberately NOT "there were no code changes". This code fires when the
  // diff could not be computed (base/head SHA would not resolve), which a large
  // change set can reach — telling someone with hundreds of modified files that
  // they changed nothing sends them looking in entirely the wrong place.
  no_diff_inputs:
    "Finalize could not work out the diff between this branch and its base. The branch's base ref may be missing or unfetched.",
  stalled: 'A dispatched fix session stopped responding before it finished.',
  stalled_no_response: 'A dispatched fix session stopped responding before it finished.',
  push_gate: 'The push was blocked because the branch state did not satisfy the push gate.',
  head_sha_moved:
    'The branch moved after validation, so the push was refused to avoid pushing unreviewed commits.',
  rebase_aborted:
    'The rebase onto the base branch was aborted, likely due to conflicts that could not be auto-resolved.',
  cancelled: 'The run was cancelled.',
} as Record<string, any>;

/**
 * Map a Finalize terminal failure reason code to a one-line human explanation.
 * Returns null for unknown / empty codes so callers can fall back to the bare
 * code rather than invent a wrong description.
 *
 * @param {unknown} reason
 * @returns {string | null}
 */
export function describeFinalizeFailureReason(reason: any) {
  if (!reason || typeof reason !== 'string') return null;
  return FINALIZE_FAILURE_REASON_DESCRIPTIONS[reason] ?? null;
}

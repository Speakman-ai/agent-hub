/**
 * Parse Finalize timeline system-message metadata written by
 * `server/finalize/timeline-message.ts`.
 */

import { parseKeptResults } from './finalizeSummaryCopy.js';

export const FINALIZE_TIMELINE_KINDS = [
  'finalize_run_started',
  'finalize_rebase_result',
  'finalize_review_round',
  'finalize_ci_absent',
  'finalize_checks_round',
  'finalize_qa_round',
  'finalize_qa_outcome',
  'finalize_ready_to_push',
  'finalize_landing_wait',
  'finalize_disk_wait',
  'finalize_run_summary',
  'finalize_run_terminal',
  'finalize_fix_dispatch',
  'finalize_step_output',
  'finalize_review_stalled',
  'finalize_review_not_converging',
  'finalize_review_disputed',
  'finalize_review_unreadable',
];

function parseRaw(metadataString: any) {
  if (metadataString == null) return null;
  try {
    const parsed = typeof metadataString === 'string' ? JSON.parse(metadataString) : metadataString;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function parseFinalizeTimelineKind(metadataString: any) {
  const parsed = parseRaw(metadataString);
  if (!parsed || typeof parsed.kind !== 'string') return null;
  if (!FINALIZE_TIMELINE_KINDS.includes(parsed.kind)) return null;
  return parsed.kind;
}

/**
 * Returns the **flat** metadata object: `{ kind, ...payload }`.
 *
 * The server writes metadata as `JSON.stringify({ kind, ...payload })` (see
 * `writeFinalizeTimelineMessage`), so every payload field sits at the TOP LEVEL
 * — there is no `payload` property to read through. All the per-kind parsers
 * below therefore read `parsed.<field>` directly.
 *
 * ⚠️ The server has an identically-named `parseFinalizeTimelineMetadata` that
 * returns `{ kind, payload }` instead — same name, different shape. `payload`
 * there is an alias for this same flat object, not a nested one. Do not "fix"
 * the parsers below to read `parsed.payload.<field>`: that yields undefined for
 * every field and silently renders empty blocks. Pinned by the
 * "server-shaped (flat) metadata" test in FinalizeRunSummaryBlock.test.tsx.
 */
export function parseFinalizeTimelineMetadata(metadataString: any) {
  const parsed = parseRaw(metadataString);
  if (!parsed || typeof parsed.kind !== 'string') return null;
  if (!FINALIZE_TIMELINE_KINDS.includes(parsed.kind)) return null;
  return parsed;
}

export type StuckReviewChoice = 'ship' | 'keep_fixing';
/** Whose side a person takes on a disputed finding. */
export type DisputeChoice = 'agent' | 'reviewer';

interface DecisionOption<C extends string> {
  choice: C;
  label: string;
  /** Shown in place of the buttons once this was chosen. */
  doneText: string;
}

interface DecisionOf<K extends string, C extends string> {
  kind: K;
  sessionId: string;
  runId: string;
  options: Array<DecisionOption<C>>;
  /** Set once someone decided. */
  choice: C | null;
}

/** A Finalize notice that waits for a person to choose how to go on. */
export type ReviewDecision =
  | DecisionOf<'stuck-review', StuckReviewChoice>
  | DecisionOf<'review-dispute', DisputeChoice>;

export const STUCK_REVIEW_TITLE = 'Review keeps failing: needs your decision';

const STUCK_REVIEW_OPTIONS: Array<DecisionOption<StuckReviewChoice>> = [
  {
    choice: 'ship',
    label: 'Ship with follow-up cards',
    doneText: 'You chose to ship with follow-up cards. Finalize is running again.',
  },
  {
    choice: 'keep_fixing',
    label: 'Keep fixing',
    doneText: 'You chose to keep fixing. The agent has the open findings.',
  },
];

// Neutral wording: an epic manager can decide a dispute too.
const DISPUTE_OPTIONS: Array<DecisionOption<DisputeChoice>> = [
  {
    choice: 'agent',
    label: 'Drop and continue',
    doneText: 'Decided: dropped. Finalize is running again.',
  },
  {
    choice: 'reviewer',
    label: 'Make the change',
    doneText: 'Decided: the agent was asked to make the change.',
  },
];

function knownChoice<C extends string>(options: Array<DecisionOption<C>>, value: unknown) {
  return options.find((o) => o.choice === value)?.choice ?? null;
}

/** The decision a review notice asks for, or null when it asks for none. */
export function parseReviewDecision(metadataString: any): ReviewDecision | null {
  const parsed = parseFinalizeTimelineMetadata(metadataString);
  const decision = parsed?.decision;
  if (typeof parsed?.runId !== 'string' || typeof decision?.sessionId !== 'string') return null;
  const at = { sessionId: decision.sessionId as string, runId: parsed.runId as string };
  if (parsed.kind === 'finalize_review_not_converging') {
    const options = STUCK_REVIEW_OPTIONS;
    return { ...at, kind: 'stuck-review', options, choice: knownChoice(options, decision.choice) };
  }
  if (parsed.kind === 'finalize_review_disputed') {
    const options = DISPUTE_OPTIONS;
    return {
      ...at,
      kind: 'review-dispute',
      options,
      choice: knownChoice(options, decision.choice),
    };
  }
  return null;
}

export function isFinalizeStepOutputMessage(metadataString: any) {
  return parseFinalizeTimelineKind(metadataString) === 'finalize_step_output';
}

/** Why a review pass read only the diff, as the round block says it. */
export function diffOnlyReviewLabel(reason: 'no_access' | 'reads_failed' | null): string | null {
  if (reason === 'no_access') {
    return 'Diff-only review: the reviewer could not read the worktree, so it did not check the code around the change.';
  }
  if (reason === 'reads_failed') {
    return 'Diff-only review: the reviewer sandbox refused every file read, so it did not check the code around the change.';
  }
  return null;
}

export function parseFinalizeReviewRoundMetadata(metadataString: any) {
  const parsed = parseFinalizeTimelineMetadata(metadataString);
  if (!parsed || parsed.kind !== 'finalize_review_round') return null;
  const reused = parsed.reusedFrom;
  return {
    runId: parsed.runId ?? parsed.run_id ?? null,
    round: typeof parsed.round === 'number' ? parsed.round : 0,
    verdict: parsed.verdict ?? null,
    threads: Array.isArray(parsed.threads) ? parsed.threads : [],
    /** The machine whose approval of this commit the Hub reused instead of reviewing again. */
    reusedFromMachine:
      reused && typeof reused.machine === 'string' && reused.machine ? reused.machine : null,
    /** The pass reviewed the diff alone (`no_access` / `reads_failed`); null when it read the worktree. */
    diffOnly:
      parsed.diffOnly === 'no_access' || parsed.diffOnly === 'reads_failed'
        ? (parsed.diffOnly as 'no_access' | 'reads_failed')
        : null,
  };
}

/**
 * Where a Finalize step ran, for a desktop-run session: "On <machine>" for the
 * machine's rebase and review, "On the Hub" after the hand-off. Null for
 * Hub sessions, whose steps all run on the Hub.
 */
export function finalizeRanOnLabel(metadataString: any): string | null {
  const parsed = parseFinalizeTimelineMetadata(metadataString);
  const ranOn = parsed?.ranOn;
  if (!ranOn || typeof ranOn !== 'object') return null;
  if (typeof ranOn.machine === 'string' && ranOn.machine.trim()) {
    return `On ${ranOn.machine.trim()}`;
  }
  return ranOn.hub === true ? 'On the Hub' : null;
}

export function parseFinalizeChecksRoundMetadata(metadataString: any) {
  const parsed = parseFinalizeTimelineMetadata(metadataString);
  if (!parsed || parsed.kind !== 'finalize_checks_round') return null;
  return {
    runId: parsed.runId ?? parsed.run_id ?? null,
    round: typeof parsed.round === 'number' ? parsed.round : 0,
    steps: Array.isArray(parsed.steps) ? parsed.steps : [],
  };
}

export function parseFinalizeRebaseMetadata(metadataString: any) {
  const parsed = parseFinalizeTimelineMetadata(metadataString);
  if (!parsed || parsed.kind !== 'finalize_rebase_result') return null;
  const reloopReason =
    parsed.reloopReason === 'base_branch_moved' ||
    parsed.reloopReason === 'head_sha_moved' ||
    parsed.reloopReason === 'clean_merge_check' ||
    parsed.reloopReason === 'test_data_only'
      ? parsed.reloopReason
      : null;
  return {
    runId: parsed.runId ?? parsed.run_id ?? null,
    round: typeof parsed.round === 'number' ? parsed.round : 0,
    ok: Boolean(parsed.ok),
    conflict: Boolean(parsed.conflict),
    headSha: typeof parsed.headSha === 'string' ? parsed.headSha : null,
    detail: typeof parsed.detail === 'string' ? parsed.detail : null,
    reloopReason,
    reusedJobs: Array.isArray(parsed.reusedJobs)
      ? parsed.reusedJobs.filter((j: unknown): j is string => typeof j === 'string')
      : [],
    fullRerunNote:
      typeof parsed.fullRerunNote === 'string' && parsed.fullRerunNote
        ? parsed.fullRerunNote
        : null,
    /** The review was not repeated: the rebase left the branch's own diff unchanged. */
    approvalKept: parsed.approvalKept === true,
  };
}

/** Why a Finalize round re-ran, worded for the rebase block. Null when it needs no note. */
export function describeFinalizeRebaseReloop(
  meta: ReturnType<typeof parseFinalizeRebaseMetadata>,
): string | null {
  if (!meta) return null;
  if (meta.reloopReason === 'head_sha_moved') {
    return 'Re-running because a new commit landed, so the previous review and checks were validated against an older commit.';
  }
  if (meta.reloopReason === 'clean_merge_check') {
    const why =
      'The base branch gained changes that merge cleanly, so this branch is checked together with them before the push.';
    if (meta.fullRerunNote) return `${why} ${meta.fullRerunNote}`;
    return meta.approvalKept ? `${why} The approval and the other results stand.` : why;
  }
  if (meta.reloopReason === 'test_data_only') {
    const why =
      'Only test data for QA was added since the last checks, so the review covers just that.';
    if (meta.reusedJobs.length > 0) {
      return `${why} ${meta.reusedJobs.join(', ')} ${
        meta.reusedJobs.length === 1 ? 'keeps its' : 'keep their'
      } passing result; the other checks run again.`;
    }
    return meta.fullRerunNote ? `${why} ${meta.fullRerunNote}` : why;
  }
  if (meta.reloopReason !== 'base_branch_moved') return null;
  if (meta.reusedJobs.length > 0) {
    return `Re-running because the base branch advanced. ${meta.reusedJobs.join(', ')} ${
      meta.reusedJobs.length === 1 ? 'keeps its' : 'keep their'
    } passing result from the previous round; ${
      meta.approvalKept
        ? "the approval stands because this branch's own changes are the same, and the other checks run again."
        : 'review and the other checks run again.'
    }`;
  }
  if (meta.approvalKept) {
    const kept =
      "Re-running the checks because the base branch advanced. The approval stands because this branch's own changes are the same.";
    return meta.fullRerunNote ? `${kept} ${meta.fullRerunNote}` : kept;
  }
  const base =
    'Re-running because the base branch advanced, so the previous review and checks were validated against older code.';
  return meta.fullRerunNote ? `${base} ${meta.fullRerunNote}` : base;
}

export function parseFinalizeRunStartedMetadata(metadataString: any) {
  const parsed = parseFinalizeTimelineMetadata(metadataString);
  if (!parsed || parsed.kind !== 'finalize_run_started') return null;
  return {
    runId: parsed.runId ?? parsed.run_id ?? null,
    triggerSource: parsed.triggerSource ?? parsed.trigger_source ?? null,
    headSha: typeof parsed.headSha === 'string' ? parsed.headSha : null,
  };
}

export const DISK_WAIT_TITLE = 'Waiting for disk space';

export const LANDING_WAIT_TITLE = 'Passed, in line to land';

/** Worded so it still reads right once the runs ahead have landed. */
export function landingWaitText(runsAhead: number): string {
  return runsAhead === 1
    ? 'Passed. In line to land after another run with conflicting changes.'
    : `Passed. In line to land after ${runsAhead} other runs with conflicting changes.`;
}

/** The runs a waiting run was behind, as one viewer may see them. */
export interface LandingWaitRuns {
  runs: Array<{
    name: string;
    /** Null when the session is archived and cannot be opened. */
    session: { id: string; agentId: string } | null;
  }>;
  /** Runs left unnamed: another person's, or no longer on record. */
  hidden: number;
}

/** What to say about the runs left unnamed next to the named ones, or null. */
export function landingWaitHiddenText({ runs, hidden }: LandingWaitRuns): string | null {
  if (hidden === 0 || runs.length === 0) return null;
  return `and ${hidden} you cannot open`;
}

export function parseFinalizeLandingWaitMetadata(metadataString: any) {
  const parsed = parseFinalizeTimelineMetadata(metadataString);
  if (!parsed || parsed.kind !== 'finalize_landing_wait') return null;
  const aheadRunIds: string[] = Array.isArray(parsed.aheadRunIds)
    ? parsed.aheadRunIds.filter((id: unknown) => typeof id === 'string')
    : [];
  return { runId: parsed.runId ?? null, aheadRunIds };
}

export function parseFinalizeReadyToPushMetadata(metadataString: any) {
  const parsed = parseFinalizeTimelineMetadata(metadataString);
  if (!parsed || parsed.kind !== 'finalize_ready_to_push') return null;
  return {
    runId: parsed.runId ?? parsed.run_id ?? null,
    validatedHeadSha: typeof parsed.validatedHeadSha === 'string' ? parsed.validatedHeadSha : null,
    round: typeof parsed.round === 'number' ? parsed.round : 0,
    // 'agenthub' when the project repo is Hub-hosted; pre-feature
    // messages lack the field and default to GitHub wording.
    host: parsed.host === 'agenthub' ? 'agenthub' : 'github',
    // False for pre-feature messages — lets the block fall back to the
    // live project state instead of trusting the default.
    hostStamped: parsed.host === 'agenthub' || parsed.host === 'github',
  };
}

function normalizeSummaryFinding(raw: any) {
  if (!raw || typeof raw !== 'object') return null;
  const body = typeof raw.body === 'string' ? raw.body : '';
  if (!body) return null;
  const lineStart = raw.lineStart ?? raw.line_start;
  const lineEnd = raw.lineEnd ?? raw.line_end;
  return {
    filePath: raw.filePath ?? raw.file_path ?? '(unknown)',
    lineStart: typeof lineStart === 'number' ? lineStart : null,
    lineEnd: typeof lineEnd === 'number' ? lineEnd : null,
    body,
  };
}

export function parseFinalizeRunSummaryMetadata(metadataString: any) {
  const parsed = parseFinalizeTimelineMetadata(metadataString);
  if (!parsed || parsed.kind !== 'finalize_run_summary') return null;
  const rounds = Array.isArray(parsed.reviewRounds) ? parsed.reviewRounds : [];
  return {
    runId: parsed.runId ?? parsed.run_id ?? null,
    round: typeof parsed.round === 'number' ? parsed.round : 0,
    headSha: typeof parsed.headSha === 'string' ? parsed.headSha : null,
    summary: typeof parsed.summary === 'string' ? parsed.summary : '',
    commits: Array.isArray(parsed.commits)
      ? parsed.commits.filter((c: any) => typeof c === 'string' && c)
      : [],
    truncatedCommits: typeof parsed.truncatedCommits === 'number' ? parsed.truncatedCommits : 0,
    diffStat: typeof parsed.diffStat === 'string' ? parsed.diffStat : '',
    filesChanged: typeof parsed.filesChanged === 'number' ? parsed.filesChanged : null,
    insertions: typeof parsed.insertions === 'number' ? parsed.insertions : null,
    deletions: typeof parsed.deletions === 'number' ? parsed.deletions : null,
    reviewRounds: rounds.map((r: any) => ({
      round: typeof r?.round === 'number' ? r.round : 0,
      verdict: r?.verdict ?? null,
      findings: (Array.isArray(r?.findings) ? r.findings : [])
        .map(normalizeSummaryFinding)
        .filter(Boolean),
      truncatedFindings: typeof r?.truncatedFindings === 'number' ? r.truncatedFindings : 0,
    })),
    totalFindings: typeof parsed.totalFindings === 'number' ? parsed.totalFindings : 0,
    finalVerdict: parsed.finalVerdict ?? null,
    reviewNotes: typeof parsed.reviewNotes === 'string' ? parsed.reviewNotes : '',
    manualTesting: Array.isArray(parsed.manualTesting)
      ? parsed.manualTesting.filter((s: any) => typeof s === 'string' && s)
      : [],
    /** Null when QA did not apply; read it with `parseFinalizeQaSummary`. */
    qa: (parsed.qa ?? null) as unknown,
    summarySource: parsed.summarySource === 'llm' ? 'llm' : 'none',
    followUps: Array.isArray(parsed.followUps)
      ? parsed.followUps.filter((s: any) => typeof s === 'string' && s)
      : [],
    followUpCards: ((Array.isArray(parsed.followUpCards) ? parsed.followUpCards : []) as any[])
      .filter((c: any) => c && typeof c.id === 'string' && typeof c.projectId === 'string')
      .map((c: any) => ({
        id: c.id as string,
        projectId: c.projectId as string,
        title: typeof c.title === 'string' && c.title ? c.title : 'Review follow-up',
      })),
    deferredParts: ((Array.isArray(parsed.deferredParts) ? parsed.deferredParts : []) as any[])
      .filter((p: any) => p && typeof p.cardId === 'string' && typeof p.projectId === 'string')
      .map((p: any) => ({
        cardId: p.cardId as string,
        projectId: p.projectId as string,
        cardTitle: typeof p.cardTitle === 'string' && p.cardTitle ? p.cardTitle : 'Open card',
        body: typeof p.body === 'string' ? p.body : '',
      })),
    keptResults: parseKeptResults(parsed.keptResults),
  };
}

export function parseFinalizeTerminalMetadata(metadataString: any) {
  const parsed = parseFinalizeTimelineMetadata(metadataString);
  if (!parsed || parsed.kind !== 'finalize_run_terminal') return null;
  const rawPrUrl = parsed.prUrl ?? parsed.pr_url;
  return {
    runId: parsed.runId ?? parsed.run_id ?? null,
    status: parsed.status ?? null,
    failureReason: parsed.failureReason ?? parsed.failure_reason ?? null,
    failureDetail: typeof parsed.failureDetail === 'string' ? parsed.failureDetail : null,
    round: typeof parsed.round === 'number' ? parsed.round : 0,
    bypassedGates: Boolean(parsed.bypassedGates ?? parsed.bypassed_gates),
    prUrl: typeof rawPrUrl === 'string' && rawPrUrl ? rawPrUrl : null,
  };
}

export function parseFinalizeFixDispatchMetadata(metadataString: any) {
  const parsed = parseFinalizeTimelineMetadata(metadataString);
  if (!parsed || parsed.kind !== 'finalize_fix_dispatch') return null;
  return {
    runId: parsed.runId ?? parsed.run_id ?? null,
    reviewerVerdict: parsed.reviewerVerdict ?? null,
    failedStepName: parsed.failedStepName ?? null,
    reviewerThreadCount:
      typeof parsed.reviewerThreadCount === 'number' ? parsed.reviewerThreadCount : 0,
  };
}

export function parseRawReviewVerdictContent(content: any) {
  if (typeof content !== 'string') return null;
  let parsed: any;
  try {
    parsed = JSON.parse(content.trim());
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const verdict = parsed.verdict;
  if (verdict !== 'approved' && verdict !== 'changes_requested') return null;
  return {
    kind: 'finalize_review_round',
    runId: null,
    round: 0,
    verdict,
    threads: Array.isArray(parsed.threads) ? parsed.threads : [],
  };
}

function reviewVerdictMetadata(parsed: any) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const verdict = parsed.verdict;
  if (verdict !== 'approved' && verdict !== 'changes_requested') return null;
  return {
    kind: 'finalize_review_round',
    runId: null,
    round: 0,
    verdict,
    threads: Array.isArray(parsed.threads) ? parsed.threads : [],
  };
}

function parseReviewVerdictPayload(raw: any) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const body = fenced ? fenced[1] : trimmed;
  try {
    return reviewVerdictMetadata(JSON.parse(body));
  } catch {
    return null;
  }
}

function findTrailingReviewVerdictJson(content: any) {
  const trimmed = content.trimEnd();
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```\s*$/i);
  if (fenceMatch && fenceMatch.index != null) {
    const meta = parseReviewVerdictPayload(fenceMatch[1] ?? '');
    if (meta) return { meta, startIndex: fenceMatch.index };
  }

  for (
    let brace = trimmed.lastIndexOf('{');
    brace >= 0;
    brace = trimmed.lastIndexOf('{', brace - 1)
  ) {
    const tail = trimmed.slice(brace);
    const meta = parseReviewVerdictPayload(tail);
    if (meta) return { meta, startIndex: brace };
  }

  return null;
}

export function extractReviewVerdictContent(content: any) {
  if (typeof content !== 'string') return { prose: content, verdict: null };

  const tagMatch = content.match(
    /<agenthub:review-verdict>\s*([\s\S]*?)\s*<\/agenthub:review-verdict>/i,
  );
  if (tagMatch) {
    const verdict = parseReviewVerdictPayload(tagMatch[1] ?? '');
    if (verdict) {
      return {
        prose: content.replace(tagMatch[0], '').trim(),
        verdict,
      };
    }
  }

  const trailing = findTrailingReviewVerdictJson(content);
  if (trailing) {
    return {
      prose: content.trimEnd().slice(0, trailing.startIndex).trimEnd(),
      verdict: trailing.meta,
    };
  }

  return { prose: content, verdict: null };
}

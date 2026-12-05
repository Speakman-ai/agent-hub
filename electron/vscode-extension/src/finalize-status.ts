/**
 * What the Finalize status bar item and notifications say for a ship state.
 * No vscode import, so it runs in plain tests.
 */
import {
  FINALIZE_LEVEL_OPTIONS,
  finalizeLevelLabel,
  shipRunAwaitingAutoPush,
  shipRunAwaitingMerge,
  shipRunInProgress,
  shipDiffOnlyLabel,
  type FinalizeLevel,
  type ShipJob,
  type ShipReviewEngine,
  type ShipRun,
  type ShipState,
} from '../../code-mode-editor-protocol.js';

export type FinalizeTone = 'idle' | 'working' | 'success' | 'warning' | 'error';

export interface FinalizeStatusView {
  text: string;
  tooltip: string;
  tone: FinalizeTone;
  /** Clicking starts Finalize (nothing has run yet); otherwise it opens the panel. */
  clickStarts: boolean;
}

/** A start the Hub accepted whose run has not shown up in the ship state yet. */
export interface FinalizeStarting {
  /** The Hub's status for the start (`queued`, `handing_off`). */
  status: string;
}

/** Status bar text treats `$(name)` as an icon; keep Hub text literal. */
function literal(text: string): string {
  return text.replace(/\$\(/g, '$​(');
}

function oneLine(text: string, max = 300): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

const PHASE_NAMES: Record<string, string> = {
  rebase: 'rebase',
  review: 'review',
  tasks: 'checks',
  dispatching: 'fixing',
  push: 'push',
};

export const runInProgress = shipRunInProgress;

/**
 * The phase by the name the editor shows: rebase, review, checks, fixing,
 * push, merge. `queued` before the first phase; null for a run that ended
 * other than in a push.
 */
export function finalizePhase(run: ShipRun): string | null {
  // A machine approval at Build and Push or Auto Merge goes on to the hand-off.
  if (shipRunAwaitingAutoPush(run)) return run.ranOn ? 'handing off to the Hub' : 'push';
  if (run.status === 'pushed' && run.pushedLevel === 'merge') return 'merge';
  if (run.phase && PHASE_NAMES[run.phase]) return PHASE_NAMES[run.phase];
  if (run.active) return run.status === 'queued' || !run.phase ? 'queued' : run.phase;
  return null;
}

export interface JobCounts {
  done: number;
  total: number;
  failed: number;
}

/** Jobs that ran or will run; a job not selected for this change does not count. */
export function jobCounts(jobs: ShipJob[]): JobCounts {
  const counted = jobs.filter((j) => j.status !== 'not_selected');
  return {
    total: counted.length,
    done: counted.filter((j) => j.status !== 'queued' && j.status !== 'running').length,
    failed: counted.filter((j) => j.status === 'failed').length,
  };
}

/** `#12` from a GitHub or Hub pull request link; null when the link has no number. */
export function prNumber(url: string | null): string | null {
  if (!url) return null;
  const m = /\/pulls?\/(\d+)(?:[/?#]|$)/.exec(url);
  return m ? `#${m[1]}` : null;
}

function prLabel(url: string | null, merge: ShipRun['prMerge'] = null): string {
  const n = prNumber(url) ?? (merge?.number ? `#${merge.number}` : null);
  return n ? `PR ${n}` : 'the PR';
}

/** How long "PR #N merged" stays on the status bar after the editor sees it, before going back to idle. */
export const MERGED_SHOW_MS = 15_000;

type MergeEnd = 'merged' | 'closed' | 'refused';

/** How an Auto Merge run's merge step ended; null while it waits or when it cannot be followed. */
export function mergeEnd(run: ShipRun): MergeEnd | null {
  if (run.status !== 'pushed' || run.pushedLevel !== 'merge' || !run.prMerge) return null;
  if (run.prMerge.state === 'merged') return 'merged';
  if (run.prMerge.state === 'closed') return 'closed';
  return run.prMerge.refusal ? 'refused' : null;
}

/**
 * Milliseconds "PR #N merged" still shows, counted from when this editor first
 * saw the merge (`seenAt`), not from the merge itself: the Hub can learn of a
 * merge minutes after it happened. 0 once it has gone back to idle.
 */
export function mergedShowLeft(run: ShipRun, now: number, seenAt: number | null): number {
  if (mergeEnd(run) !== 'merged' || seenAt === null) return 0;
  return Math.max(0, seenAt + MERGED_SHOW_MS - now);
}

function failedPhase(run: ShipRun): string {
  if (run.phase && PHASE_NAMES[run.phase]) return PHASE_NAMES[run.phase];
  return run.status.replace(/_/g, ' ');
}

const START_HINT = 'Run Agent Hub: Finalize to start a new run.';

export function finalizeStatus(
  state: ShipState | null,
  starting: FinalizeStarting | null = null,
  now: number = Date.now(),
  /** When this editor first saw the run's PR merged; null when it has not. */
  mergedSeenAt: number | null = null,
): FinalizeStatusView {
  const offline =
    state && !state.hubReachable ? 'The Hub cannot be reached; this is the last state seen.' : null;
  const view = statusFor(state, starting, now, mergedSeenAt);
  const run = starting ? null : (state?.run ?? null);
  const diffOnly = run?.reviewerVerdict ? shipDiffOnlyLabel(run.reviewerDiffOnly) : null;
  if (diffOnly) {
    view.text += ' (diff only)';
    view.tooltip = `${view.tooltip}\n${diffOnly}`;
  }
  if (offline) view.tooltip = `${offline}\n${view.tooltip}`;
  return view;
}

function mergeStatus(run: ShipRun, now: number, mergedSeenAt: number | null): FinalizeStatusView {
  const pr = prLabel(run.prUrl, run.prMerge);
  switch (mergeEnd(run)) {
    case 'merged':
      if (mergedShowLeft(run, now, mergedSeenAt) > 0) {
        return {
          text: `$(check) Finalize: ${pr} merged`,
          tooltip: `Agent Hub: Finalize pushed ${pr} at Auto Merge and it merged. ${START_HINT}`,
          tone: 'success',
          clickStarts: false,
        };
      }
      return {
        text: '$(rocket) Finalize',
        tooltip: `Agent Hub: ${pr} merged. Start Finalize for this session.`,
        tone: 'idle',
        clickStarts: true,
      };
    case 'closed':
      return {
        text: `$(error) Finalize: ${pr} closed`,
        tooltip: `Agent Hub: ${pr} was closed without merging. ${START_HINT}`,
        tone: 'error',
        clickStarts: false,
      };
    case 'refused': {
      const why = literal(oneLine(run.prMerge?.refusal ?? '', 200));
      return {
        text: `$(error) Finalize: merge refused, ${pr}`,
        tooltip: `Agent Hub: ${pr} did not merge automatically: ${why}. It waits for someone to merge it. Click for details in the panel.`,
        tone: 'error',
        clickStarts: false,
      };
    }
    default:
      if (shipRunAwaitingMerge(run)) {
        return {
          text: `$(git-merge) Finalize: waiting to merge ${pr}`,
          tooltip: `Agent Hub: Finalize pushed ${pr} at Auto Merge; it merges once its checks pass. Click to follow it in the panel.`,
          tone: 'working',
          clickStarts: false,
        };
      }
      return {
        text: `$(git-merge) Finalize: merge, ${pr}`,
        tooltip: `Agent Hub: Finalize pushed ${pr} at Auto Merge; it merges once its checks pass. ${START_HINT}`,
        tone: 'success',
        clickStarts: false,
      };
  }
}

function statusFor(
  state: ShipState | null,
  starting: FinalizeStarting | null,
  now: number,
  mergedSeenAt: number | null,
): FinalizeStatusView {
  if (starting) {
    const handingOff = starting.status === 'handing_off';
    if (starting.status === 'finalizing_local') {
      return {
        text: '$(sync~spin) Finalize: starting on this machine',
        tooltip:
          'Agent Hub: rebase and review run on this machine; the session moves to the Hub after the reviewer approves. Click to follow it in the panel.',
        tone: 'working',
        clickStarts: false,
      };
    }
    return {
      text: `$(sync~spin) Finalize: ${handingOff ? 'handing off' : 'starting'}`,
      tooltip: handingOff
        ? 'Agent Hub: pushing the branch so the Hub can run Finalize. Click to follow it in the panel.'
        : 'Agent Hub: Finalize is starting. Click to follow it in the panel.',
      tone: 'working',
      clickStarts: false,
    };
  }
  const run = state?.run ?? null;
  if (!run) {
    return {
      text: '$(rocket) Finalize',
      tooltip: 'Agent Hub: start Finalize for this session',
      tone: 'idle',
      clickStarts: true,
    };
  }
  const level = finalizeLevelLabel(run.level);
  if (runInProgress(run)) {
    const phase = finalizePhase(run) ?? 'queued';
    const counts = jobCounts(state?.jobs ?? []);
    const changes = run.reviewerVerdict === 'changes_requested';
    let detail = phase;
    if (phase === 'checks' && counts.total > 0) {
      detail = `checks ${counts.done}/${counts.total}`;
      if (counts.failed > 0) detail += `, ${counts.failed} failed`;
    } else if (phase === 'review' && changes) {
      detail = 'review: changes requested';
    } else if (phase === 'fixing' && changes) {
      detail = 'fixing review changes';
    }
    const failing = counts.failed > 0 || changes || phase === 'fixing';
    if (run.phaseDetail && run.active) {
      // Names the machine already: `review: Waiting for Ana Mac to reconnect`.
      detail += `: ${literal(oneLine(run.phaseDetail, 120))}`;
    } else if (run.ranOn && run.active) {
      detail += ` on ${literal(oneLine(run.ranOn, 80))}`;
    }
    return {
      text: `$(sync~spin) Finalize: ${detail}`,
      tooltip: `Agent Hub: Finalize at ${level}, ${detail}. Click to follow it in the panel.`,
      tone: failing ? 'error' : 'working',
      clickStarts: false,
    };
  }
  const reason = run.failureReason ? `: ${literal(oneLine(run.failureReason, 200))}` : '';
  switch (run.outcome) {
    case 'passed': {
      if (run.status === 'pushed') {
        const pr = prLabel(run.prUrl, run.prMerge);
        if (run.pushedLevel === 'merge') return mergeStatus(run, now, mergedSeenAt);
        return {
          text: `$(check) Finalize: ${pr} open`,
          tooltip: `Agent Hub: Finalize pushed ${pr}. ${START_HINT}`,
          tone: 'success',
          clickStarts: false,
        };
      }
      if (run.status === 'ready_to_push' && run.ranOn) {
        const machine = literal(oneLine(run.ranOn, 80));
        return {
          text: `$(check) Finalize: approved on ${machine}`,
          tooltip: `Agent Hub: the review passed on ${machine}; nothing was pushed. Run Agent Hub: Finalize to hand the session to the Hub for checks.`,
          tone: 'success',
          clickStarts: true,
        };
      }
      if (run.status === 'ready_to_push') {
        return {
          text: '$(check) Finalize passed: ready to push',
          tooltip: `Agent Hub: review and checks passed. Push from the panel. ${START_HINT}`,
          tone: 'success',
          clickStarts: false,
        };
      }
      return {
        text: '$(check) Finalize passed',
        tooltip: `Agent Hub: Finalize passed. ${START_HINT}`,
        tone: 'success',
        clickStarts: false,
      };
    }
    case 'cancelled':
      return {
        text: '$(circle-slash) Finalize cancelled',
        tooltip: `Agent Hub: the last Finalize run was cancelled. ${START_HINT}`,
        tone: 'idle',
        clickStarts: false,
      };
    case 'disputed':
      return {
        text: '$(warning) Finalize: review disputed',
        tooltip: `Agent Hub: Finalize stopped on a disputed review finding${reason}. Click for details in the panel.`,
        tone: 'warning',
        clickStarts: false,
      };
    default: {
      if (run.reviewEngine) {
        const offer = run.reviewEngine;
        return {
          text: '$(error) Finalize: review engine cannot start',
          tooltip: `Agent Hub: ${literal(oneLine(offer.message))} ${
            offer.engineChoices.length
              ? 'Click to review with another engine.'
              : literal(noUsableEngineText(offer.machine))
          }`,
          tone: 'error',
          clickStarts: true,
        };
      }
      const phase = failedPhase(run);
      return {
        text: `$(error) Finalize failed: ${phase}`,
        tooltip: `Agent Hub: Finalize failed in ${phase}${reason}. Click for details in the panel. ${START_HINT}`,
        tone: 'error',
        clickStarts: false,
      };
    }
  }
}

export interface FinalizeNotice {
  severity: 'info' | 'warning' | 'error';
  message: string;
  /** Plain web link to open from the notification; only on success. */
  prUrl: string | null;
  /** The machine review could not start its engine: offer Review with another engine. */
  reviewEngine?: ShipReviewEngine;
}

const ENGINE_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  'codex-cli': 'Codex',
  'cursor-agent': 'Cursor',
  'grok-cli': 'Grok',
};

export function engineLabel(engine: string): string {
  return ENGINE_LABELS[engine] ?? engine;
}

/** No engine passed the start check on the machine: say what to do instead of offering a pick. */
export function noUsableEngineText(machine: string): string {
  return `No other review engine can start on ${machine} either. Install or sign in to Claude Code, Codex, Cursor or Grok there, then run Finalize again.`;
}

export interface EngineRetryItem {
  label: string;
  description?: string;
  /** Null: Finalize as before, with the reviewer's own engine. */
  engine: string | null;
}

/** What Finalize offers after a machine review could not start its engine. */
export function engineRetryItems(offer: ShipReviewEngine): EngineRetryItem[] {
  return [
    ...offer.engineChoices.map((engine) => ({
      label: `Review with ${engineLabel(engine)}`,
      description: `on ${offer.machine}`,
      engine,
    })),
    {
      label: 'Finalize as before',
      description: `review with ${engineLabel(offer.engine)} again`,
      engine: null,
    },
  ];
}

export interface KeepEngineItem {
  label: string;
  keep: boolean;
}

export function keepEngineItems(engine: string, machine: string): KeepEngineItem[] {
  return [
    { label: 'Just this Finalize', keep: false },
    { label: `Use ${engineLabel(engine)} for every review on ${machine}`, keep: true },
  ];
}

/** What to tell the user once a run has finished; null for a cancelled run (the user stopped it). */
export function finishedNotice(run: ShipRun): FinalizeNotice | null {
  const reason = run.failureReason ? `: ${oneLine(run.failureReason)}` : '.';
  switch (run.outcome) {
    case 'passed':
      if (run.status === 'pushed') {
        const pr = prLabel(run.prUrl, run.prMerge);
        switch (mergeEnd(run)) {
          case 'merged':
            return { severity: 'info', message: `Agent Hub: ${pr} merged.`, prUrl: run.prUrl };
          case 'closed':
            return {
              severity: 'error',
              message: `Agent Hub: ${pr} was closed without merging.`,
              prUrl: null,
            };
          case 'refused':
            return {
              severity: 'error',
              message: `Agent Hub: ${pr} did not merge automatically: ${oneLine(run.prMerge?.refusal ?? '')}`,
              prUrl: null,
            };
        }
        const merge = run.pushedLevel === 'merge' ? ' It merges once its checks pass.' : '';
        return {
          severity: 'info',
          message: `Agent Hub: Finalize pushed ${pr}.${merge}`,
          prUrl: run.prUrl,
        };
      }
      if (run.status === 'ready_to_push' && run.ranOn) {
        return {
          severity: 'info',
          message: `Agent Hub: the review passed on ${oneLine(run.ranOn, 80)}. Run Finalize again to hand the session to the Hub for checks.`,
          prUrl: null,
        };
      }
      if (run.status === 'ready_to_push') {
        return {
          severity: 'info',
          message: 'Agent Hub: Finalize passed review and checks. Push it from the panel.',
          prUrl: null,
        };
      }
      return { severity: 'info', message: 'Agent Hub: Finalize passed.', prUrl: run.prUrl };
    case 'cancelled':
      return null;
    case 'disputed':
      return {
        severity: 'warning',
        message: `Agent Hub: Finalize stopped on a disputed review finding${reason}`,
        prUrl: null,
      };
    case 'failed':
      if (run.reviewEngine) {
        const offer = run.reviewEngine;
        return {
          severity: 'error',
          message: `Agent Hub: Finalize stopped. ${oneLine(offer.message)}${
            offer.engineChoices.length ? '' : ` ${noUsableEngineText(offer.machine)}`
          }`,
          prUrl: null,
          reviewEngine: offer,
        };
      }
      return {
        severity: 'error',
        message: `Agent Hub: Finalize failed in ${failedPhase(run)}${reason}`,
        prUrl: null,
      };
    default:
      return null;
  }
}

/** Window-scoped storage that survives a reload (the window's workspaceState). */
export interface NoticeMemory {
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void>;
}

export const NOTICE_KEYS = {
  seen: 'agentHub.finalize.runsSeenInProgress',
  notified: 'agentHub.finalize.runsNotified',
  awaitedMerge: 'agentHub.finalize.runsSeenAwaitingMerge',
} as const;
const KEEP = 20;

/**
 * Decides when a finished run gets a notification: once per run, and only for
 * a run this window saw in progress (or started). A run pushed at Auto Merge
 * finishes when its PR merges, closes or has its merge refused; one whose
 * merge state is unknown finishes at the push, as nothing would say more. The memory is the window's
 * workspaceState: a reload keeps it, and every Code mode window opens a new
 * workspace file, so a newly opened window starts empty and stays quiet about
 * runs that ended before it opened.
 */
export function createRunNotifier(memory: NoticeMemory) {
  let expectAfter: { previousRunId: string | null } | null = null;
  const list = (key: string): string[] => {
    const value = memory.get(key);
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
  };
  const add = (key: string, id: string): void => {
    const ids = list(key);
    if (ids.includes(id)) return;
    void memory.update(key, [...ids, id].slice(-KEEP));
  };

  return {
    /** A start was accepted: the next new run is this window's, even if it is already over. */
    expectNewRun(previousRunId: string | null): void {
      expectAfter = { previousRunId };
    },
    observe(state: ShipState): FinalizeNotice | null {
      const run = state.run;
      if (!run) return null;
      if (expectAfter && run.id !== expectAfter.previousRunId) {
        expectAfter = null;
        add(NOTICE_KEYS.seen, run.id);
      }
      // An Auto Merge run is not over until its PR merges, closes or is refused.
      if (runInProgress(run) || shipRunAwaitingMerge(run)) {
        add(NOTICE_KEYS.seen, run.id);
        // Only an answer that the PR is open starts a watch. A first lookup
        // still pending can turn out unavailable, and then the push-time
        // notice is the one to send.
        if (shipRunAwaitingMerge(run) && run.prMerge?.state === 'open') {
          add(NOTICE_KEYS.awaitedMerge, run.id);
        }
        return null;
      }
      if (!list(NOTICE_KEYS.seen).includes(run.id)) return null;
      if (list(NOTICE_KEYS.notified).includes(run.id)) return null;
      // A PR this window saw open now reads unknown: the Hub lost access for a
      // while or stopped following it. Nothing says how the merge ended, so
      // stay quiet, but keep the notice for a later answer that does.
      if (list(NOTICE_KEYS.awaitedMerge).includes(run.id) && !mergeEnd(run)) return null;
      add(NOTICE_KEYS.notified, run.id);
      return finishedNotice(run);
    },
  };
}

export interface LevelPickItem {
  label: string;
  description?: string;
  detail: string;
  level: FinalizeLevel;
}

/** The Hub's levels for the quick pick, the session's current level first. */
export function levelPickItems(current: FinalizeLevel | null): LevelPickItem[] {
  const items = FINALIZE_LEVEL_OPTIONS.map((o) => ({
    label: o.label,
    detail: o.description,
    level: o.level,
    ...(o.level === current ? { description: 'current level' } : {}),
  }));
  const at = items.findIndex((i) => i.level === current);
  return at > 0 ? [items[at], ...items.slice(0, at), ...items.slice(at + 1)] : items;
}

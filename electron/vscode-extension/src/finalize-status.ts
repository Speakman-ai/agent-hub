/**
 * What the Finalize status bar item and notifications say for a ship state.
 * No vscode import, so it runs in plain tests.
 */
import {
  FINALIZE_LEVEL_OPTIONS,
  finalizeLevelLabel,
  shipRunAwaitingAutoPush,
  shipRunInProgress,
  type FinalizeLevel,
  type ShipJob,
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
  if (shipRunAwaitingAutoPush(run)) return 'push';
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

function prLabel(url: string | null): string {
  const n = prNumber(url);
  return n ? `PR ${n}` : 'the PR';
}

function failedPhase(run: ShipRun): string {
  if (run.phase && PHASE_NAMES[run.phase]) return PHASE_NAMES[run.phase];
  return run.status.replace(/_/g, ' ');
}

const START_HINT = 'Run Agent Hub: Finalize to start a new run.';

export function finalizeStatus(
  state: ShipState | null,
  starting: FinalizeStarting | null = null,
): FinalizeStatusView {
  const offline =
    state && !state.hubReachable ? 'The Hub cannot be reached; this is the last state seen.' : null;
  const view = statusFor(state, starting);
  if (offline) view.tooltip = `${offline}\n${view.tooltip}`;
  return view;
}

function statusFor(state: ShipState | null, starting: FinalizeStarting | null): FinalizeStatusView {
  if (starting) {
    const handingOff = starting.status === 'handing_off';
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
        const pr = prLabel(run.prUrl);
        if (run.pushedLevel === 'merge') {
          return {
            text: `$(git-merge) Finalize: merge, ${pr}`,
            tooltip: `Agent Hub: Finalize pushed ${pr} at Auto Merge; it merges once its checks pass. ${START_HINT}`,
            tone: 'success',
            clickStarts: false,
          };
        }
        return {
          text: `$(check) Finalize: ${pr} open`,
          tooltip: `Agent Hub: Finalize pushed ${pr}. ${START_HINT}`,
          tone: 'success',
          clickStarts: false,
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
}

/** What to tell the user once a run has finished; null for a cancelled run (the user stopped it). */
export function finishedNotice(run: ShipRun): FinalizeNotice | null {
  const reason = run.failureReason ? `: ${oneLine(run.failureReason)}` : '.';
  switch (run.outcome) {
    case 'passed':
      if (run.status === 'pushed') {
        const merge = run.pushedLevel === 'merge' ? ' It merges once its checks pass.' : '';
        return {
          severity: 'info',
          message: `Agent Hub: Finalize pushed ${prLabel(run.prUrl)}.${merge}`,
          prUrl: run.prUrl,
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
} as const;
const KEEP = 20;

/**
 * Decides when a finished run gets a notification: once per run, and only for
 * a run this window saw in progress (or started). The memory is the window's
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
      if (runInProgress(run)) {
        add(NOTICE_KEYS.seen, run.id);
        return null;
      }
      if (!list(NOTICE_KEYS.seen).includes(run.id)) return null;
      if (list(NOTICE_KEYS.notified).includes(run.id)) return null;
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

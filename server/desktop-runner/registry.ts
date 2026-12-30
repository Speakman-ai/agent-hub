/**
 * In-memory registry of desktop runners connected to this Hub.
 *
 * A desktop runner is the Agent Hub desktop app on a user's machine. It holds
 * one WebSocket to the Hub (see `hub-websocket.ts`) and serves the cloud
 * projects it has a linked folder for. Connections are keyed by the user who
 * owns the key and the machine id the app persisted, so a user's machines are
 * never visible to, or drivable by, another user.
 *
 * `sendTurn` hands a turn to a runner and returns its events as an async
 * stream that ends on `turn-done` and throws on `turn-error` or disconnect.
 */
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type {
  DesktopRunnerCapability,
  HubToRunnerFrame,
  HubTurnFrame,
  PushErrorCode,
  AdoptErrorCode,
  PushTarget,
  PtyDataFrame,
  ReviewDiffErrorCode,
  FinalizeGitErrorCode,
  FinalizeGitOp,
  ReviewDiffScope,
  FinalizeGitState,
  ReviewDiffPayload,
  ReviewBranchRef,
  RunnerFolder,
  RunnerPreviewStatusFrame,
  RunnerScreencastFrame,
  RunnerScreencastInputResultFrame,
  RunnerScreencastStateFrame,
  RunnerVerifyEvidenceFrame,
  RunnerVerifyRecordFrame,
  RunnerSitePolicyFrame,
  RunnerSiteApprovalFrame,
  RunnerSiteApprovalCancelFrame,
  RunnerFlowSecretFrame,
  RunnerChromeOpFrame,
  RunnerWorkspaceFrame,
  RunnerWorktreeCleanupResultFrame,
  RunnerWorktreeCleanupConfirmFrame,
  RunnerPtyErrorFrame,
  RunnerPtyExitFrame,
  RunnerToHubFrame,
  TurnErrorCode,
  CodeFilesOp,
} from '../../shared/utils/desktopRunnerProtocol.js';
import type { EngineStartFailure } from '../../shared/utils/engineStartFailure.js';
import { MemoryTurnedOffStore, type DesktopRunnerTurnedOffStore } from './turned-off-store.js';

export interface DesktopRunnerInfo {
  userId: string;
  machineId: string;
  machineName: string;
  appVersion: string;
  folders: RunnerFolder[];
  connectedAt: string;
  /** Optional features the app announced in its hello. */
  capabilities?: DesktopRunnerCapability[];
  /** The machine's switch for automated turns on this Hub; absent means allowed. */
  automatedTurns?: boolean;
  /** Epic workers the machine runs at once; absent uses the Hub default. */
  workerSessionCap?: number;
  /** The engine the owner saved for reviews on this machine; absent: the reviewer agent's. */
  reviewerEngine?: string;
}

/** The transport behind one registered runner. */
export interface RunnerTransport {
  send(frame: HubToRunnerFrame): boolean;
  close(code: number, reason: string): void;
}

export type DesktopRunnerTurnErrorCode = TurnErrorCode | 'offline' | 'disconnected';

export class DesktopRunnerTurnError extends Error {
  constructor(
    readonly code: DesktopRunnerTurnErrorCode,
    message: string,
    /** With `engine_unavailable`: the engine that could not start on the machine. */
    readonly engineFailure: EngineStartFailure | null = null,
    /** The machine's reviewer could not read the worktree. */
    readonly reason: 'worktree_unreadable' | null = null,
  ) {
    super(message);
    this.name = 'DesktopRunnerTurnError';
  }
}

export type TurnRequest = Omit<HubTurnFrame, 'type' | 'turnId'> & { turnId?: string };

export interface DesktopRunnerTurn {
  turnId: string;
  sessionId: string;
  /** Stream events in order; ends on `turn-done`, throws `DesktopRunnerTurnError`. */
  events: AsyncIterable<Record<string, unknown>>;
  /**
   * Resolves with whether the runner reported the turn as cancelled, and
   * whether the person at the machine stopped it there.
   */
  done: Promise<DesktopRunnerTurnDone>;
  /** `reason` rides on the cancel frame so the machine names the cause. */
  cancel(reason?: 'mode_change'): void;
}

export type RunnerPtyFrame = PtyDataFrame | RunnerPtyExitFrame | RunnerPtyErrorFrame;

export interface DesktopRunnerRegistryEvents {
  connect: [DesktopRunnerInfo];
  disconnect: [DesktopRunnerInfo];
  folders: [DesktopRunnerInfo];
  /** The machine changed its settings for this Hub while connected. */
  settings: [DesktopRunnerInfo];
  pty: [{ userId: string; machineId: string; frame: RunnerPtyFrame }];
  preview: [{ userId: string; machineId: string; frame: RunnerPreviewStatusFrame }];
  screencast: [{ userId: string; machineId: string; frame: RunnerScreencastFrameUp }];
  verify: [{ userId: string; machineId: string; frame: RunnerVerifyFrame }];
  'site-policy': [{ userId: string; machineId: string; frame: RunnerSitePolicyRequestFrame }];
  'approval-request': [{ userId: string; machineId: string; frame: RunnerApprovalFrame }];
  'flow-secret': [{ userId: string; machineId: string; frame: RunnerFlowSecretFrame }];
  'chrome-op': [{ userId: string; machineId: string; frame: RunnerChromeOpFrame }];
  workspace: [{ userId: string; machineId: string; frame: RunnerWorkspaceFrame }];
  cleanup: [{ userId: string; machineId: string; frame: RunnerWorktreeCleanupResultFrame }];
  'cleanup-confirm': [
    { userId: string; machineId: string; frame: RunnerWorktreeCleanupConfirmFrame },
  ];
}

export type RunnerScreencastFrameUp =
  | RunnerScreencastStateFrame
  | RunnerScreencastFrame
  | RunnerScreencastInputResultFrame;
export type RunnerVerifyFrame = RunnerVerifyRecordFrame | RunnerVerifyEvidenceFrame;
export type RunnerApprovalFrame = Extract<
  RunnerToHubFrame,
  { type: 'approval-request' | 'approval-request-cancel' }
>;

export type RunnerSitePolicyRequestFrame =
  | RunnerSitePolicyFrame
  | RunnerSiteApprovalFrame
  | RunnerSiteApprovalCancelFrame;

interface PendingTurn {
  sessionId: string;
  push(event: Record<string, unknown>): void;
  finish(cancelled: boolean, stoppedOnMachine?: boolean, unexplainedCancel?: 'mode_change'): void;
  fail(err: DesktopRunnerTurnError): void;
}

export interface DesktopRunnerTurnDone {
  cancelled: boolean;
  stoppedOnMachine?: boolean;
  /** The machine stopped the turn before its chat ran; the Hub explains the stop. */
  unexplainedCancel?: 'mode_change';
}

/** What a hand-off push produced: the branch and commit now on the target, or why not. */
export type DesktopRunnerPushOutcome =
  | { ok: true; branch: string; headSha: string }
  | {
      ok: false;
      code: PushErrorCode | 'offline' | 'unsupported' | 'disconnected' | 'timeout';
      message: string;
    };

interface PendingPush {
  sessionId: string;
  resolve(outcome: DesktopRunnerPushOutcome): void;
}

/** Whether the machine fetched a branch the Hub pushed for a session moving to it. */
export type DesktopRunnerAdoptOutcome =
  | { ok: true }
  | {
      ok: false;
      code: AdoptErrorCode | 'offline' | 'unsupported' | 'disconnected' | 'timeout';
      message: string;
    };

interface PendingAdopt {
  sessionId: string;
  resolve(outcome: DesktopRunnerAdoptOutcome): void;
}

/** The review diff the machine computed, or why it could not. */
export type DesktopRunnerReviewDiffOutcome =
  | { ok: true; diff: ReviewDiffPayload }
  | {
      ok: false;
      code: ReviewDiffErrorCode | 'offline' | 'unsupported' | 'disconnected' | 'timeout';
      message: string;
    };

interface PendingReviewDiff {
  sessionId: string;
  resolve(outcome: DesktopRunnerReviewDiffOutcome): void;
}

/** The branches the machine listed for a review, or why it could not. */
export type DesktopRunnerReviewBranchesOutcome =
  | { ok: true; branches: ReviewBranchRef[] }
  | {
      ok: false;
      code: ReviewDiffErrorCode | 'offline' | 'unsupported' | 'disconnected' | 'timeout';
      message: string;
    };

interface PendingReviewBranches {
  sessionId: string;
  resolve(outcome: DesktopRunnerReviewBranchesOutcome): void;
}

/** The machine's answer to a Finalize git step, or why there was none. */
export type DesktopRunnerFinalizeGitOutcome =
  | { ok: true; state: FinalizeGitState }
  | {
      ok: false;
      code:
        | FinalizeGitErrorCode
        | 'offline'
        | 'unsupported'
        | 'disconnected'
        | 'timeout'
        | 'cancelled'
        | 'automation_off';
      message: string;
      /** The worktree state, when the machine could read it (e.g. `dirty`). */
      state?: FinalizeGitState;
    };

/** A machine's answer to a Code view op: the HTTP status and body the Hub returns. */
export interface DesktopRunnerCodeFilesOutcome {
  status: number;
  body: Record<string, unknown>;
}

export interface DesktopRunnerCodeFilesRequest {
  sessionId: string;
  remoteProjectId: string;
  op: CodeFilesOp;
  path?: string | null;
  sha?: string | null;
  baseBranch?: string | null;
  content?: string | null;
  version?: string | null;
  committed?: boolean;
}

interface PendingCodeFiles {
  sessionId: string;
  resolve(outcome: DesktopRunnerCodeFilesOutcome): void;
}

function machineUnavailable(error: string, message: string): DesktopRunnerCodeFilesOutcome {
  return { status: 503, body: { error, message } };
}

interface PendingFinalizeGit {
  sessionId: string;
  resolve(outcome: DesktopRunnerFinalizeGitOutcome): void;
}

interface Entry {
  info: DesktopRunnerInfo;
  transport: RunnerTransport;
  turns: Map<string, PendingTurn>;
  pushes: Map<string, PendingPush>;
  adopts: Map<string, PendingAdopt>;
  reviewDiffs: Map<string, PendingReviewDiff>;
  reviewBranches: Map<string, PendingReviewBranches>;
  finalizeGits: Map<string, PendingFinalizeGit>;
  codeFiles: Map<string, PendingCodeFiles>;
}

/** Minimal unbounded async queue backing a turn's event stream. */
function createTurnStream() {
  const buffered: Record<string, unknown>[] = [];
  let waiter: {
    resolve: (r: IteratorResult<Record<string, unknown>>) => void;
    reject: (e: Error) => void;
  } | null = null;
  let ended: { error: Error | null } | null = null;

  const iterator: AsyncIterableIterator<Record<string, unknown>> = {
    [Symbol.asyncIterator]() {
      return iterator;
    },
    next() {
      const head = buffered.shift();
      if (head) return Promise.resolve({ value: head, done: false });
      if (ended) {
        return ended.error
          ? Promise.reject(ended.error)
          : Promise.resolve({ value: undefined, done: true });
      }
      return new Promise((resolve, reject) => {
        waiter = { resolve, reject };
      });
    },
    return() {
      ended ??= { error: null };
      buffered.length = 0;
      return Promise.resolve({ value: undefined, done: true });
    },
  };

  return {
    iterator,
    push(event: Record<string, unknown>) {
      if (ended) return;
      if (waiter) {
        const w = waiter;
        waiter = null;
        w.resolve({ value: event, done: false });
      } else buffered.push(event);
    },
    end(error: Error | null) {
      if (ended) return;
      ended = { error };
      if (waiter && buffered.length === 0) {
        const w = waiter;
        waiter = null;
        if (error) w.reject(error);
        else w.resolve({ value: undefined, done: true });
      }
    },
  };
}

/**
 * One registered connection. Frames and unregister go through this handle,
 * which is bound to the connection itself: once a newer connection from the
 * same machine replaces it, everything the old one sends is ignored.
 */
export interface RunnerRegistration {
  /** True while this connection is the machine's registered one. */
  readonly active: boolean;
  handleFrame(frame: RunnerToHubFrame): void;
  /** Drop the connection. `turnedOff`: the user turned local sessions off for this Hub. */
  unregister(opts?: { turnedOff?: boolean }): void;
}

/**
 * Sessions whose run location is changing (a session move). While held, no
 * frame that could open, write or run anything in the session's folder on a
 * machine leaves the Hub: turns, the terminal, the preview and its
 * screencast, Code view reads and writes, and Finalize's git and review
 * steps. Only the move's own frames and teardown (cancel, closing a
 * terminal, stopping a preview, cleanup) pass. Checked at the transport, the
 * one place every frame to a machine goes through.
 */
const heldSessions = new Set<string>();

const FRAMES_ALLOWED_WHILE_HELD: ReadonlySet<HubToRunnerFrame['type']> = new Set<
  HubToRunnerFrame['type']
>([
  'push-branch',
  'adopt-branch',
  'cancel',
  'pty-close',
  'preview-stop',
  'screencast-stop',
  'worktree-cleanup',
  'worktree-cleanup-confirmed',
]);

export function holdDesktopSession(sessionId: string): void {
  heldSessions.add(sessionId);
}

export function releaseDesktopSessionHold(sessionId: string): void {
  heldSessions.delete(sessionId);
}

export function desktopSessionHeld(sessionId: string): boolean {
  return heldSessions.has(sessionId);
}

/** Whether `frame` may go to a machine now. Frames that name no session always may. */
export function frameAllowedByHolds(frame: HubToRunnerFrame): boolean {
  const sessionId = (frame as { sessionId?: unknown }).sessionId;
  if (typeof sessionId !== 'string' || !heldSessions.has(sessionId)) return true;
  return FRAMES_ALLOWED_WHILE_HELD.has(frame.type);
}

function heldTransport(transport: RunnerTransport): RunnerTransport {
  return {
    send: (frame) => frameAllowedByHolds(frame) && transport.send(frame),
    close: (code, reason) => transport.close(code, reason),
  };
}

export class DesktopRunnerRegistry extends EventEmitter<DesktopRunnerRegistryEvents> {
  readonly #byUser = new Map<string, Map<string, Entry>>();
  #sessionName: ((sessionId: string) => string | null) | null = null;

  /** How `sendTurn` names a session for the machine's automation indicator. */
  setSessionNameLookup(fn: ((sessionId: string) => string | null) | null): void {
    this.#sessionName = fn;
  }
  /** Machines whose last close was the user turning local sessions off. */
  #turnedOff: DesktopRunnerTurnedOffStore = new MemoryTurnedOffStore();

  /** Keep the turned-off state somewhere that outlives this process (the Hub's SQLite). */
  setTurnedOffStore(store: DesktopRunnerTurnedOffStore): void {
    this.#turnedOff = store;
  }

  /** Register a connection after its hello. Replaces an older one for the same machine. */
  register(
    info: Omit<DesktopRunnerInfo, 'connectedAt'>,
    transport: RunnerTransport,
  ): RunnerRegistration {
    this.#turnedOff.remove(info.userId, info.machineId);
    const previous = this.#byUser.get(info.userId)?.get(info.machineId);
    if (previous) {
      this.#drop(previous, 'disconnected', 'This machine reconnected; the turn was lost.');
      previous.transport.close(4409, 'Replaced by a newer connection from this machine');
    }
    // Read after the drop: dropping the user's last machine removes the map.
    const machines = this.#byUser.get(info.userId) ?? new Map<string, Entry>();
    this.#byUser.set(info.userId, machines);
    const entry: Entry = {
      info: {
        ...info,
        folders: [...info.folders],
        ...(info.capabilities ? { capabilities: [...info.capabilities] } : {}),
        connectedAt: new Date().toISOString(),
      },
      transport: heldTransport(transport),
      turns: new Map(),
      pushes: new Map(),
      adopts: new Map(),
      reviewDiffs: new Map(),
      reviewBranches: new Map(),
      finalizeGits: new Map(),
      codeFiles: new Map(),
    };
    machines.set(info.machineId, entry);
    this.emit('connect', { ...entry.info });
    const isCurrent = () => this.#current(entry);
    return {
      get active() {
        return isCurrent();
      },
      handleFrame: (frame) => {
        if (this.#current(entry)) this.#handleFrame(entry, frame);
      },
      unregister: (opts) => {
        if (!this.#current(entry)) return;
        if (opts?.turnedOff) this.#turnedOff.add(entry.info.userId, entry.info.machineId);
        this.#drop(
          entry,
          'disconnected',
          `${entry.info.machineName} disconnected during the turn.`,
        );
      },
    };
  }

  #current(entry: Entry): boolean {
    return this.#byUser.get(entry.info.userId)?.get(entry.info.machineId) === entry;
  }

  #drop(entry: Entry, code: DesktopRunnerTurnErrorCode, message: string): void {
    const machines = this.#byUser.get(entry.info.userId);
    if (machines?.get(entry.info.machineId) === entry) {
      machines.delete(entry.info.machineId);
      if (machines.size === 0) this.#byUser.delete(entry.info.userId);
    }
    for (const turn of entry.turns.values()) turn.fail(new DesktopRunnerTurnError(code, message));
    entry.turns.clear();
    for (const push of entry.pushes.values()) {
      push.resolve({
        ok: false,
        code: 'disconnected',
        message: `${entry.info.machineName} disconnected before the push finished.`,
      });
    }
    entry.pushes.clear();
    for (const adopt of entry.adopts.values()) {
      adopt.resolve({
        ok: false,
        code: 'disconnected',
        message: `${entry.info.machineName} disconnected before it fetched the branch.`,
      });
    }
    entry.adopts.clear();
    for (const diff of entry.reviewDiffs.values()) {
      diff.resolve({
        ok: false,
        code: 'disconnected',
        message: `${entry.info.machineName} disconnected before the review diff was ready.`,
      });
    }
    entry.reviewDiffs.clear();
    for (const list of entry.reviewBranches.values()) {
      list.resolve({
        ok: false,
        code: 'disconnected',
        message: `${entry.info.machineName} disconnected before it listed the branches.`,
      });
    }
    entry.reviewBranches.clear();
    for (const git of entry.finalizeGits.values()) {
      git.resolve({
        ok: false,
        code: 'disconnected',
        message: `${entry.info.machineName} disconnected before the Finalize step finished.`,
      });
    }
    entry.finalizeGits.clear();
    for (const pending of entry.codeFiles.values()) {
      pending.resolve(
        machineUnavailable(
          'machine_disconnected',
          `${entry.info.machineName} disconnected before it answered.`,
        ),
      );
    }
    entry.codeFiles.clear();
    this.emit('disconnect', { ...entry.info });
  }

  getRunner(userId: string, machineId: string): DesktopRunnerInfo | null {
    const entry = this.#byUser.get(userId)?.get(machineId);
    return entry ? { ...entry.info, folders: [...entry.info.folders] } : null;
  }

  /**
   * True while the machine is disconnected because its user turned "Allow
   * local sessions" off for this Hub. Cleared when it connects again; kept
   * across a Hub restart once the Hub attaches its SQLite store.
   */
  localSessionsTurnedOff(userId: string, machineId: string): boolean {
    return this.#turnedOff.has(userId, machineId);
  }

  /** Every connected machine and its owner, for keeping one user's machines from another. */
  listAllMachines(): Array<{ userId: string; machineId: string; machineName: string }> {
    const out: Array<{ userId: string; machineId: string; machineName: string }> = [];
    for (const [userId, machines] of this.#byUser) {
      for (const e of machines.values()) {
        out.push({ userId, machineId: e.info.machineId, machineName: e.info.machineName });
      }
    }
    return out;
  }

  listRunners(userId: string): DesktopRunnerInfo[] {
    return [...(this.#byUser.get(userId)?.values() ?? [])].map((e) => ({
      ...e.info,
      folders: [...e.info.folders],
    }));
  }

  /** Route one frame from the machine's current connection. */
  #handleFrame(entry: Entry, frame: RunnerToHubFrame): void {
    const { userId, machineId } = entry.info;
    switch (frame.type) {
      case 'folders':
        entry.info.folders = [...frame.folders];
        this.emit('folders', { ...entry.info });
        return;
      case 'runner-settings':
        entry.info.automatedTurns = frame.automatedTurns;
        // The app sends its whole settings each time, so an absent cap means
        // the user cleared it and the Hub default applies again.
        if (frame.workerSessionCap !== undefined) {
          entry.info.workerSessionCap = frame.workerSessionCap;
        } else {
          delete entry.info.workerSessionCap;
        }
        if (frame.reviewerEngine) entry.info.reviewerEngine = frame.reviewerEngine;
        else delete entry.info.reviewerEngine;
        this.emit('settings', { ...entry.info });
        return;
      case 'event': {
        const turn = entry.turns.get(frame.turnId);
        if (turn && turn.sessionId === frame.sessionId) turn.push(frame.event);
        return;
      }
      case 'turn-done': {
        const turn = entry.turns.get(frame.turnId);
        if (!turn || turn.sessionId !== frame.sessionId) return;
        entry.turns.delete(frame.turnId);
        turn.finish(
          frame.cancelled === true,
          frame.stoppedOnMachine === true,
          frame.unexplainedCancel,
        );
        return;
      }
      case 'turn-error': {
        const turn = entry.turns.get(frame.turnId);
        if (!turn || turn.sessionId !== frame.sessionId) return;
        entry.turns.delete(frame.turnId);
        turn.fail(
          new DesktopRunnerTurnError(
            frame.code,
            frame.message,
            frame.engineFailure ?? null,
            frame.reason ?? null,
          ),
        );
        return;
      }
      case 'pty-data':
      case 'pty-exit':
      case 'pty-error':
        this.emit('pty', { userId, machineId, frame });
        return;
      case 'preview-status':
        this.emit('preview', { userId, machineId, frame });
        return;
      case 'screencast-state':
      case 'screencast-frame':
      case 'screencast-input-result':
        this.emit('screencast', { userId, machineId, frame });
        return;
      case 'verify-record':
      case 'verify-evidence':
        this.emit('verify', { userId, machineId, frame });
        return;
      case 'site-policy':
      case 'site-approval':
      case 'site-approval-cancel':
        this.emit('site-policy', { userId, machineId, frame });
        return;
      case 'approval-request':
      case 'approval-request-cancel':
        this.emit('approval-request', { userId, machineId, frame });
        return;
      case 'flow-secret':
        this.emit('flow-secret', { userId, machineId, frame });
        return;
      case 'chrome-op':
        this.emit('chrome-op', { userId, machineId, frame });
        return;
      case 'workspace':
        this.emit('workspace', { userId, machineId, frame });
        return;
      case 'worktree-cleanup-result':
        this.emit('cleanup', { userId, machineId, frame });
        return;
      case 'worktree-cleanup-confirm':
        this.emit('cleanup-confirm', { userId, machineId, frame });
        return;
      case 'push-result': {
        const push = entry.pushes.get(frame.requestId);
        if (!push || push.sessionId !== frame.sessionId) return;
        entry.pushes.delete(frame.requestId);
        push.resolve(
          frame.ok && frame.branch && frame.headSha
            ? { ok: true, branch: frame.branch, headSha: frame.headSha }
            : {
                ok: false,
                code: frame.code ?? 'failed',
                message: frame.message || 'The push failed.',
              },
        );
        return;
      }
      case 'adopt-result': {
        const adopt = entry.adopts.get(frame.requestId);
        if (!adopt || adopt.sessionId !== frame.sessionId) return;
        entry.adopts.delete(frame.requestId);
        adopt.resolve(
          frame.ok
            ? { ok: true }
            : {
                ok: false,
                code: frame.code ?? 'failed',
                message: frame.message || 'The machine could not fetch the branch.',
              },
        );
        return;
      }
      case 'finalize-git-result': {
        const pending = entry.finalizeGits.get(frame.requestId);
        if (!pending || pending.sessionId !== frame.sessionId) return;
        entry.finalizeGits.delete(frame.requestId);
        pending.resolve(
          frame.ok && frame.state
            ? { ok: true, state: frame.state }
            : {
                ok: false,
                code: frame.code ?? 'failed',
                message: frame.message || 'The Finalize step failed.',
                ...(frame.state ? { state: frame.state } : {}),
              },
        );
        return;
      }
      case 'review-diff-result': {
        const pending = entry.reviewDiffs.get(frame.requestId);
        if (!pending || pending.sessionId !== frame.sessionId) return;
        entry.reviewDiffs.delete(frame.requestId);
        pending.resolve(
          frame.ok && frame.diff
            ? { ok: true, diff: frame.diff }
            : {
                ok: false,
                code: frame.code ?? 'failed',
                message: frame.message || 'The review diff failed.',
              },
        );
        return;
      }
      case 'code-files-result': {
        const pending = entry.codeFiles.get(frame.requestId);
        if (!pending || pending.sessionId !== frame.sessionId) return;
        entry.codeFiles.delete(frame.requestId);
        pending.resolve({ status: frame.status, body: frame.body });
        return;
      }
      case 'review-branches-result': {
        const pending = entry.reviewBranches.get(frame.requestId);
        if (!pending || pending.sessionId !== frame.sessionId) return;
        entry.reviewBranches.delete(frame.requestId);
        pending.resolve(
          frame.ok && frame.branches
            ? { ok: true, branches: frame.branches }
            : {
                ok: false,
                code: frame.code ?? 'failed',
                message: frame.message || 'Could not list the branches.',
              },
        );
        return;
      }
      default:
        return;
    }
  }

  /**
   * Send a turn to `machineId`. Throws `offline` when it is not connected and
   * `not_linked` when it has no folder for the turn's project, so a turn is
   * never sent to a machine that would have to guess where to run it.
   */
  sendTurn(userId: string, machineId: string, req: TurnRequest): DesktopRunnerTurn {
    const entry = this.#byUser.get(userId)?.get(machineId);
    if (!entry) {
      throw new DesktopRunnerTurnError('offline', `Machine ${machineId} is not connected.`);
    }
    if (!entry.info.folders.some((f) => f.remoteProjectId === req.remoteProjectId)) {
      throw new DesktopRunnerTurnError(
        'not_linked',
        `${entry.info.machineName} has no folder linked to ${req.remoteProjectId}.`,
      );
    }
    const turnId = req.turnId ?? randomUUID();
    if (entry.turns.has(turnId)) {
      throw new DesktopRunnerTurnError('invalid', `Turn ${turnId} is already running.`);
    }
    const stream = createTurnStream();
    let settle!: (v: DesktopRunnerTurnDone) => void;
    let reject!: (e: Error) => void;
    const done = new Promise<DesktopRunnerTurnDone>((res, rej) => {
      settle = res;
      reject = rej;
    });
    // Callers that only iterate events must not see an unhandled rejection.
    done.catch(() => {});
    entry.turns.set(turnId, {
      sessionId: req.sessionId,
      push: (event) => stream.push(event),
      finish: (cancelled, stoppedOnMachine, unexplainedCancel) => {
        stream.end(null);
        settle({
          cancelled,
          ...(cancelled && stoppedOnMachine ? { stoppedOnMachine } : {}),
          ...(cancelled && unexplainedCancel ? { unexplainedCancel } : {}),
        });
      },
      fail: (err) => {
        stream.end(err);
        reject(err);
      },
    });
    const { turnId: _ignored, ...rest } = req;
    let sessionName = rest.sessionName ?? null;
    if (!sessionName && this.#sessionName) {
      try {
        sessionName = this.#sessionName(req.sessionId);
      } catch {
        sessionName = null;
      }
    }
    const sent = entry.transport.send({
      type: 'turn',
      turnId,
      ...rest,
      ...(sessionName ? { sessionName } : {}),
      // The machine judges devtools reads by this Hub's site policy only when
      // something here answers its requests.
      ...(this.listenerCount('site-policy') > 0 ? { sitePolicy: true } : {}),
      ...(this.listenerCount('flow-secret') > 0 ? { flowSecrets: true } : {}),
      ...(this.listenerCount('chrome-op') > 0 ? { chrome: true } : {}),
    });
    if (!sent) {
      const pending = entry.turns.get(turnId);
      entry.turns.delete(turnId);
      pending?.fail(new DesktopRunnerTurnError('disconnected', 'Could not reach the machine.'));
    }
    return {
      turnId,
      sessionId: req.sessionId,
      events: stream.iterator,
      done,
      cancel: (reason) => {
        if (!entry.turns.has(turnId)) return;
        entry.transport.send({ type: 'cancel', turnId, ...(reason ? { reason } : {}) });
      },
    };
  }

  /** Send a terminal frame. False when the machine is offline or lacks the project. */
  sendPty(
    userId: string,
    machineId: string,
    frame: Extract<
      HubToRunnerFrame,
      { type: 'pty-open' | 'pty-data' | 'pty-resize' | 'pty-close' }
    >,
  ): boolean {
    const entry = this.#byUser.get(userId)?.get(machineId);
    if (!entry) return false;
    if (
      frame.type === 'pty-open' &&
      !entry.info.folders.some((f) => f.remoteProjectId === frame.remoteProjectId)
    ) {
      return false;
    }
    return entry.transport.send(frame);
  }

  /** Send a preview frame, checking the machine is connected, linked and new enough. */
  sendPreview(
    userId: string,
    machineId: string,
    frame: Extract<HubToRunnerFrame, { type: 'preview-watch' | 'preview-start' | 'preview-stop' }>,
  ): PreviewSendResult {
    const entry = this.#byUser.get(userId)?.get(machineId);
    if (!entry) return 'offline';
    if (!entry.info.capabilities?.includes('preview')) return 'unsupported';
    if (
      frame.type !== 'preview-stop' &&
      !entry.info.folders.some((f) => f.remoteProjectId === frame.remoteProjectId)
    ) {
      return 'not_linked';
    }
    return entry.transport.send(frame) ? 'sent' : 'offline';
  }

  /** True when the machine is connected and announced `capability`. */
  supports(userId: string, machineId: string, capability: DesktopRunnerCapability): boolean {
    return !!this.#byUser.get(userId)?.get(machineId)?.info.capabilities?.includes(capability);
  }

  /** Send a screencast frame; same checks as `sendPreview`, for the screencast capability. */
  sendScreencast(
    userId: string,
    machineId: string,
    frame: Extract<
      HubToRunnerFrame,
      {
        type: 'screencast-start' | 'screencast-stop' | 'screencast-input' | 'screencast-navigate';
      }
    >,
  ): PreviewSendResult {
    const entry = this.#byUser.get(userId)?.get(machineId);
    if (!entry) return 'offline';
    if (!entry.info.capabilities?.includes('preview-screencast')) return 'unsupported';
    if (
      frame.type === 'screencast-start' &&
      !entry.info.folders.some((f) => f.remoteProjectId === frame.remoteProjectId)
    ) {
      return 'not_linked';
    }
    return entry.transport.send(frame) ? 'sent' : 'offline';
  }

  /**
   * Ask `machineId` to push the session's branch to `target` and wait for the
   * answer. Never throws: offline, too old, not linked, a dropped connection
   * and no answer within `timeoutMs` all come back as `ok: false`.
   */
  requestPush(
    userId: string,
    machineId: string,
    req: {
      sessionId: string;
      remoteProjectId: string;
      target: PushTarget;
      protectedBranches: string[];
    },
    timeoutMs = 10 * 60_000,
  ): Promise<DesktopRunnerPushOutcome> {
    const entry = this.#byUser.get(userId)?.get(machineId);
    if (!entry) {
      return Promise.resolve({
        ok: false,
        code: 'offline',
        message: `Machine ${machineId} is not connected.`,
      });
    }
    if (!entry.info.capabilities?.includes('session-handoff')) {
      return Promise.resolve({
        ok: false,
        code: 'unsupported',
        message: `The desktop app on ${entry.info.machineName} is too old to hand sessions off to the Hub. Update it and try again.`,
      });
    }
    if (!entry.info.folders.some((f) => f.remoteProjectId === req.remoteProjectId)) {
      return Promise.resolve({
        ok: false,
        code: 'not_linked',
        message: `${entry.info.machineName} has no folder linked to ${req.remoteProjectId}.`,
      });
    }
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!entry.pushes.delete(requestId)) return;
        resolve({
          ok: false,
          code: 'timeout',
          message: `${entry.info.machineName} did not finish the push in time.`,
        });
      }, timeoutMs);
      timer.unref?.();
      entry.pushes.set(requestId, {
        sessionId: req.sessionId,
        resolve: (outcome) => {
          clearTimeout(timer);
          resolve(outcome);
        },
      });
      const sent = entry.transport.send({ type: 'push-branch', requestId, ...req });
      if (!sent) {
        entry.pushes.get(requestId)?.resolve({
          ok: false,
          code: 'disconnected',
          message: 'Could not reach the machine.',
        });
        entry.pushes.delete(requestId);
      }
    });
  }

  /**
   * Ask `machineId` to fetch the branch the Hub pushed for a session moving
   * to it, and wait for the answer. Never throws: offline, too old, not
   * linked, a dropped connection and no answer within `timeoutMs` all come
   * back as `ok: false`.
   */
  requestAdopt(
    userId: string,
    machineId: string,
    req: {
      sessionId: string;
      remoteProjectId: string;
      /** Absent for a move that carries no branch: the machine only checks it can take the session. */
      fetch?: { target: PushTarget; branch: string; headSha: string } | null;
    },
    timeoutMs = 10 * 60_000,
  ): Promise<DesktopRunnerAdoptOutcome> {
    const entry = this.#byUser.get(userId)?.get(machineId);
    if (!entry) {
      return Promise.resolve({
        ok: false,
        code: 'offline',
        message: `Machine ${machineId} is not connected.`,
      });
    }
    if (!entry.info.capabilities?.includes('session-adopt')) {
      return Promise.resolve({
        ok: false,
        code: 'unsupported',
        message: `The desktop app on ${entry.info.machineName} is too old to take sessions over from the Hub. Update it and try again.`,
      });
    }
    if (!entry.info.folders.some((f) => f.remoteProjectId === req.remoteProjectId)) {
      return Promise.resolve({
        ok: false,
        code: 'not_linked',
        message: `${entry.info.machineName} has no folder linked to ${req.remoteProjectId}.`,
      });
    }
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!entry.adopts.delete(requestId)) return;
        resolve({
          ok: false,
          code: 'timeout',
          message: `${entry.info.machineName} did not fetch the branch in time.`,
        });
      }, timeoutMs);
      timer.unref?.();
      entry.adopts.set(requestId, {
        sessionId: req.sessionId,
        resolve: (outcome) => {
          clearTimeout(timer);
          resolve(outcome);
        },
      });
      const base = {
        type: 'adopt-branch' as const,
        requestId,
        sessionId: req.sessionId,
        remoteProjectId: req.remoteProjectId,
      };
      const sent = entry.transport.send(req.fetch ? { ...base, ...req.fetch } : base);
      if (!sent) {
        entry.adopts.get(requestId)?.resolve({
          ok: false,
          code: 'disconnected',
          message: 'Could not reach the machine.',
        });
        entry.adopts.delete(requestId);
      }
    });
  }

  /**
   * Ask `machineId` for the session's review diff against `baseBranch`.
   * Never throws: offline, too old, not linked, a dropped connection and no
   * answer within `timeoutMs` all come back as `ok: false`.
   */
  requestReviewDiff(
    userId: string,
    machineId: string,
    req: {
      sessionId: string;
      remoteProjectId: string;
      baseBranch: string;
      /** `working_tree` needs an app with `review-working-tree`. */
      scope?: ReviewDiffScope;
      /** A base the person chose; apps without `review-branches` ignore it. */
      strictBase?: boolean;
    },
    timeoutMs = 5 * 60_000,
  ): Promise<DesktopRunnerReviewDiffOutcome> {
    const entry = this.#byUser.get(userId)?.get(machineId);
    if (!entry) {
      return Promise.resolve({
        ok: false,
        code: 'offline',
        message: `Machine ${machineId} is not connected.`,
      });
    }
    if (!entry.info.capabilities?.includes('review-turn')) {
      return Promise.resolve({
        ok: false,
        code: 'unsupported',
        message: `The desktop app on ${entry.info.machineName} is too old to run reviews. Update it and try again.`,
      });
    }
    if (req.scope === 'working_tree' && !entry.info.capabilities?.includes('review-working-tree')) {
      return Promise.resolve({
        ok: false,
        code: 'unsupported',
        message: `The desktop app on ${entry.info.machineName} is too old to review uncommitted changes. Update it and try again.`,
      });
    }
    if (!entry.info.folders.some((f) => f.remoteProjectId === req.remoteProjectId)) {
      return Promise.resolve({
        ok: false,
        code: 'not_linked',
        message: `${entry.info.machineName} has no folder linked to ${req.remoteProjectId}.`,
      });
    }
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!entry.reviewDiffs.delete(requestId)) return;
        resolve({
          ok: false,
          code: 'timeout',
          message: `${entry.info.machineName} did not compute the review diff in time.`,
        });
      }, timeoutMs);
      timer.unref?.();
      entry.reviewDiffs.set(requestId, {
        sessionId: req.sessionId,
        resolve: (outcome) => {
          clearTimeout(timer);
          resolve(outcome);
        },
      });
      const { scope, strictBase, ...rest } = req;
      const sent = entry.transport.send({
        type: 'review-diff',
        requestId,
        ...rest,
        ...(scope === 'working_tree' ? { scope } : {}),
        ...(strictBase ? { strictBase: true } : {}),
      });
      if (!sent) {
        entry.reviewDiffs.get(requestId)?.resolve({
          ok: false,
          code: 'disconnected',
          message: 'Could not reach the machine.',
        });
        entry.reviewDiffs.delete(requestId);
      }
    });
  }

  /**
   * Run one browser Code view op in a desktop-run session's folder on
   * `machineId`. Never throws: an offline, too old or silent machine answers
   * 503 with a reason the page shows.
   */
  requestCodeFiles(
    userId: string,
    machineId: string,
    req: DesktopRunnerCodeFilesRequest,
    timeoutMs = 30_000,
  ): Promise<DesktopRunnerCodeFilesOutcome> {
    const entry = this.#byUser.get(userId)?.get(machineId);
    if (!entry) {
      return Promise.resolve(
        machineUnavailable(
          'machine_offline',
          'The computer this session runs on is offline. Open the desktop app there to see its files.',
        ),
      );
    }
    if (!entry.info.capabilities?.includes('code-files')) {
      return Promise.resolve(
        machineUnavailable(
          'machine_unsupported',
          `The desktop app on ${entry.info.machineName} is too old to show this session's files here. Update it and try again.`,
        ),
      );
    }
    if (!entry.info.folders.some((f) => f.remoteProjectId === req.remoteProjectId)) {
      return Promise.resolve({
        status: 404,
        body: {
          error: 'not_linked',
          message: `${entry.info.machineName} has no folder linked to ${req.remoteProjectId}.`,
        },
      });
    }
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!entry.codeFiles.delete(requestId)) return;
        resolve(
          machineUnavailable(
            'machine_timeout',
            `${entry.info.machineName} did not answer in time.`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();
      entry.codeFiles.set(requestId, {
        sessionId: req.sessionId,
        resolve: (outcome) => {
          clearTimeout(timer);
          resolve(outcome);
        },
      });
      const sent = entry.transport.send({
        type: 'code-files',
        requestId,
        sessionId: req.sessionId,
        remoteProjectId: req.remoteProjectId,
        op: req.op,
        ...(req.path ? { path: req.path } : {}),
        ...(req.sha ? { sha: req.sha } : {}),
        ...(req.baseBranch ? { baseBranch: req.baseBranch } : {}),
        ...(typeof req.content === 'string' ? { content: req.content } : {}),
        ...(req.version ? { version: req.version } : {}),
        ...(req.committed ? { committed: true as const } : {}),
      });
      if (!sent) {
        entry.codeFiles
          .get(requestId)
          ?.resolve(machineUnavailable('machine_disconnected', 'Could not reach the machine.'));
        entry.codeFiles.delete(requestId);
      }
    });
  }

  /** Whether `machineId` can list review branches (`review-branches`). */
  canListReviewBranches(userId: string, machineId: string): boolean {
    const entry = this.#byUser.get(userId)?.get(machineId);
    return !!entry?.info.capabilities?.includes('review-branches');
  }

  /**
   * Ask `machineId` for the branches a session's review can compare against.
   * Never throws, like {@link requestReviewDiff}.
   */
  requestReviewBranches(
    userId: string,
    machineId: string,
    req: { sessionId: string; remoteProjectId: string; query?: string | null },
    timeoutMs = 30_000,
  ): Promise<DesktopRunnerReviewBranchesOutcome> {
    const entry = this.#byUser.get(userId)?.get(machineId);
    if (!entry) {
      return Promise.resolve({
        ok: false,
        code: 'offline',
        message: `Machine ${machineId} is not connected.`,
      });
    }
    if (!entry.info.capabilities?.includes('review-branches')) {
      return Promise.resolve({
        ok: false,
        code: 'unsupported',
        message: `The desktop app on ${entry.info.machineName} is too old to list branches or review against a chosen one. Update it, or use the project default.`,
      });
    }
    if (!entry.info.folders.some((f) => f.remoteProjectId === req.remoteProjectId)) {
      return Promise.resolve({
        ok: false,
        code: 'not_linked',
        message: `${entry.info.machineName} has no folder linked to ${req.remoteProjectId}.`,
      });
    }
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!entry.reviewBranches.delete(requestId)) return;
        resolve({
          ok: false,
          code: 'timeout',
          message: `${entry.info.machineName} did not list the branches in time.`,
        });
      }, timeoutMs);
      timer.unref?.();
      entry.reviewBranches.set(requestId, {
        sessionId: req.sessionId,
        resolve: (outcome) => {
          clearTimeout(timer);
          resolve(outcome);
        },
      });
      const query = req.query?.trim();
      const sent = entry.transport.send({
        type: 'review-branches',
        requestId,
        sessionId: req.sessionId,
        remoteProjectId: req.remoteProjectId,
        ...(query ? { query } : {}),
      });
      if (!sent) {
        entry.reviewBranches.get(requestId)?.resolve({
          ok: false,
          code: 'disconnected',
          message: 'Could not reach the machine.',
        });
        entry.reviewBranches.delete(requestId);
      }
    });
  }

  /**
   * Ask `machineId` to read (`status`) or rebase (`rebase`) a session's
   * worktree for Finalize. Never throws, like {@link requestReviewDiff}.
   */
  requestFinalizeGit(
    userId: string,
    machineId: string,
    req: {
      sessionId: string;
      remoteProjectId: string;
      op: FinalizeGitOp;
      baseBranch: string;
      expectedBranch?: string | null;
      changedFiles?: boolean;
    },
    timeoutMs = 10 * 60_000,
  ): Promise<DesktopRunnerFinalizeGitOutcome> {
    const entry = this.#byUser.get(userId)?.get(machineId);
    if (!entry) {
      return Promise.resolve({
        ok: false,
        code: 'offline',
        message: `Machine ${machineId} is not connected.`,
      });
    }
    if (!entry.info.capabilities?.includes('finalize-local')) {
      return Promise.resolve({
        ok: false,
        code: 'unsupported',
        message: `The desktop app on ${entry.info.machineName} is too old to run Finalize steps. Update it and try again.`,
      });
    }
    if (!entry.info.folders.some((f) => f.remoteProjectId === req.remoteProjectId)) {
      return Promise.resolve({
        ok: false,
        code: 'not_linked',
        message: `${entry.info.machineName} has no folder linked to ${req.remoteProjectId}.`,
      });
    }
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!entry.finalizeGits.delete(requestId)) return;
        resolve({
          ok: false,
          code: 'timeout',
          message: `${entry.info.machineName} did not finish the Finalize step in time.`,
        });
      }, timeoutMs);
      timer.unref?.();
      entry.finalizeGits.set(requestId, {
        sessionId: req.sessionId,
        resolve: (outcome) => {
          clearTimeout(timer);
          resolve(outcome);
        },
      });
      const sent = entry.transport.send({ type: 'finalize-git', requestId, ...req });
      if (!sent) {
        entry.finalizeGits.get(requestId)?.resolve({
          ok: false,
          code: 'disconnected',
          message: 'Could not reach the machine.',
        });
        entry.finalizeGits.delete(requestId);
      }
    });
  }

  /**
   * Ask `machineId` to remove a session's worktree. Answers come back as
   * `cleanup` events. A machine without `session-cleanup` is skipped.
   */
  sendWorktreeCleanup(
    userId: string,
    machineId: string,
    frame: Extract<HubToRunnerFrame, { type: 'worktree-cleanup' | 'worktree-cleanup-confirmed' }>,
  ): 'sent' | 'offline' | 'unsupported' {
    const entry = this.#byUser.get(userId)?.get(machineId);
    if (!entry) return 'offline';
    if (!entry.info.capabilities?.includes('session-cleanup')) return 'unsupported';
    return entry.transport.send(frame) ? 'sent' : 'offline';
  }

  /** Answer a runner's site policy or approval request. False when the machine went away. */
  sendSitePolicyReply(
    userId: string,
    machineId: string,
    frame: Extract<HubToRunnerFrame, { type: 'site-policy-reply' | 'site-approval-reply' }>,
  ): boolean {
    const entry = this.#byUser.get(userId)?.get(machineId);
    return entry ? entry.transport.send(frame) : false;
  }

  /** Answer a runner's approval request. False when the machine went away. */
  sendApprovalReply(
    userId: string,
    machineId: string,
    frame: Extract<HubToRunnerFrame, { type: 'approval-request-reply' }>,
  ): boolean {
    const entry = this.#byUser.get(userId)?.get(machineId);
    return entry ? entry.transport.send(frame) : false;
  }

  /** Answer a runner's flow secret request. False when the machine went away. */
  sendFlowSecretReply(
    userId: string,
    machineId: string,
    frame: Extract<HubToRunnerFrame, { type: 'flow-secret-reply' }>,
  ): boolean {
    const entry = this.#byUser.get(userId)?.get(machineId);
    return entry ? entry.transport.send(frame) : false;
  }

  /** Answer a runner's chrome op. False when the machine went away. */
  sendChromeOpReply(
    userId: string,
    machineId: string,
    frame: Extract<HubToRunnerFrame, { type: 'chrome-op-reply' }>,
  ): boolean {
    const entry = this.#byUser.get(userId)?.get(machineId);
    return entry ? entry.transport.send(frame) : false;
  }

  /** Answer a runner's verify request. False when the machine went away. */
  sendVerifyReply(
    userId: string,
    machineId: string,
    frame: Extract<HubToRunnerFrame, { type: 'verify-reply' }>,
  ): boolean {
    const entry = this.#byUser.get(userId)?.get(machineId);
    return entry ? entry.transport.send(frame) : false;
  }
}

export type PreviewSendResult = 'sent' | 'offline' | 'not_linked' | 'unsupported';

/** The process-wide registry the Hub's runner socket and routes share. */
export const desktopRunnerRegistry = new DesktopRunnerRegistry();

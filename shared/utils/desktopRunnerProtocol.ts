/**
 * Wire protocol between a desktop runner (the Electron app) and a cloud Hub.
 *
 * The runner keeps one outbound WebSocket per signed-in Hub. The Hub sends
 * turns, cancels and terminal input for desktop-run sessions; the runner
 * answers with the turn's stream events and terminal output. Every frame is
 * a JSON object with a `type`. Both ends parse with the functions here, so a
 * malformed or unknown frame is refused the same way on either side.
 *
 * Auth rides on the WebSocket subprotocol list (`[DESKTOP_RUNNER_SUBPROTOCOL,
 * runnerKeyProtocol(key)]`), not the URL, so the personal key never lands in
 * proxy access logs. The Hub echoes only `DESKTOP_RUNNER_SUBPROTOCOL`.
 */
import { nameDict } from './nameDict.js';
import {
  isEngineStartFailureKind,
  isMachineReviewEngine,
  type EngineStartFailure,
} from './engineStartFailure.js';
import { isReviewBranchName } from './reviewBranchName.js';
import { isFinalizeAutomationLevel, type FinalizeAutomationLevel } from './sessionLabels.js';
import {
  DEVTOOLS_ACTION_KINDS,
  type DevtoolsActionKind,
  type DevtoolsRequest,
  type DevtoolsResult,
} from './devtoolsTool.js';
import { checkDevtoolsResult } from './chromeExtensionProtocol.js';
import {
  PERSONAL_RULE_MAX_BODY_BYTES,
  PERSONAL_RULE_PREFIX,
  type ProjectRule,
  type ProjectRuleMode,
} from './projectRules.js';

/**
 * Bump when a frame changes incompatibly. Both ends refuse other versions.
 *
 * New frame types are added compatibly instead: after hello, either end drops
 * a frame it cannot parse with a warning. A feature that needs replies from
 * the runner is gated on a capability the runner lists in its hello, so a Hub
 * never waits on an app too old to answer.
 */
export const DESKTOP_RUNNER_PROTOCOL_VERSION = 1;

/** Optional features a runner can serve, listed in `hello.capabilities`. */
export const DESKTOP_RUNNER_CAPABILITIES = [
  'preview',
  /** Streams the hidden preview window to the Agent browser pane and takes human input. */
  'preview-screencast',
  /** Records preview `verify` evidence on the Hub. */
  'preview-verify',
  /** Runs each session in its own git worktree and reports its branch with `workspace` frames. */
  'session-worktree',
  /** Pushes the session's branch to the Hub so Finalize can take the session over. */
  'session-handoff',
  /** Removes a session's worktree when the Hub archives, deletes or adopts the session. */
  'session-cleanup',
  /** Applies a turn's `access` (read-only CLI flags, blocked tools, git write block). */
  'turn-access',
  /** Resolves skill file placeholders in a turn's prompt and takes `skillFiles`. */
  'skill-paths',
  /** Computes the Finalize review diff (`review-diff`) and runs reviewer turns (`turn.review`). */
  'review-turn',
  /** Runs Finalize's git steps in the session worktree (`finalize-git`): status and rebase. */
  'finalize-local',
  /** Computes `review-diff` with `scope: 'working_tree'`, uncommitted work included. */
  'review-working-tree',
  /**
   * Lists the branches a review can compare against (`review-branches`), and
   * honours `strictBase` on `review-diff`.
   */
  'review-branches',
  /**
   * Takes the session mode on a turn (`sessionMode`) and states it in every
   * message the turn sends its CLI, follow-ups included, and starts a new CLI
   * conversation when the turn says the mode changed (`newConversation`).
   */
  'turn-mode',
  /**
   * Answers `code-files`: the browser Code view's change list, diffs, folder
   * listing, and reading and saving one file in a session's folder.
   */
  'code-files',
  /**
   * Resolves the turn's project rules against its own checkout: the prompt
   * keeps the rules placeholder and `rules` carries what only the Hub has
   * (the owner's personal rules, the linked card's description).
   */
  'session-rules',
  /**
   * Takes a session over from the Hub: fetches the branch the Hub pushed
   * (`adopt-branch`) into the linked repo, and opens the session's worktree
   * on a turn's `checkoutBranch`.
   */
  'session-adopt',
  /** Takes the files the user attached to a turn's message (`turn.attachments`). */
  'turn-attachments',
  /**
   * Knows the `hub-relay` turn source. An older app refuses a turn frame
   * naming a source it does not know, so the Hub leaves the source off for it.
   */
  'turn-source-hub-relay',
  /**
   * Sends the agent's `approval` requests to the Hub when the turn says
   * `approvals: 'hub'`, and knows the `approval-answer` turn source.
   */
  'hub-approvals',
] as const;
export type DesktopRunnerCapability = (typeof DESKTOP_RUNNER_CAPABILITIES)[number];

export const DESKTOP_RUNNER_WS_PATH = '/api/desktop-runner/ws';
export const DESKTOP_RUNNER_SUBPROTOCOL = `agenthub-desktop-runner.v${DESKTOP_RUNNER_PROTOCOL_VERSION}`;
const KEY_PROTOCOL_PREFIX = 'agenthub.key.';

/** Fork IPC channels between Electron main and the bundled local server. */
export const DESKTOP_RUNNER_IPC_IN = 'agenthub:desktop-runner:in';
export const DESKTOP_RUNNER_IPC_OUT = 'agenthub:desktop-runner:out';
/** Main to server: `{ type, hubUrl }` when a Hub connection ends; drop what it owned. */
export const DESKTOP_RUNNER_IPC_HUB_CLOSED = 'agenthub:desktop-runner:hub-closed';
/** Server to main: drive the local preview browser (`{ type, id, sessionId, hubUrl, origin, op, args }`). */
export const DESKTOP_RUNNER_IPC_PREVIEW_OP = 'agenthub:desktop-runner:preview-op';
/** Main to server: the result of one preview op (`{ type, id, result }`). */
export const DESKTOP_RUNNER_IPC_PREVIEW_RESULT = 'agenthub:desktop-runner:preview-result';
/**
 * Server to main: one `devtools` op on the debug browser of a session's Code
 * mode window (`{ type, id, request: DevtoolsRequest }`, see devtoolsTool.ts).
 */
export const DESKTOP_RUNNER_IPC_DEVTOOLS_OP = 'agenthub:desktop-runner:devtools-op';
/** Main to server: `{ type, id, result: DevtoolsResult }`. */
export const DESKTOP_RUNNER_IPC_DEVTOOLS_RESULT = 'agenthub:desktop-runner:devtools-result';
/**
 * Server to main: push a session's checked branch (`DesktopRunnerPushRequest`).
 * Main holds the Hub key, so main runs the push and answers the Hub itself.
 */
export const DESKTOP_RUNNER_IPC_PUSH = 'agenthub:desktop-runner:push';
/**
 * Server to main: fetch a branch the Hub pushed into the linked repo
 * (`DesktopRunnerFetchRequest`). Main holds the Hub key, so main fetches and
 * answers the Hub itself.
 */
export const DESKTOP_RUNNER_IPC_FETCH = 'agenthub:desktop-runner:fetch';
/**
 * Main to server: the folder Code mode opens for a desktop-run session
 * (`{ type, id, hubUrl, hubId, sessionId, remoteProjectId }`). The path never
 * leaves this machine.
 */
export const DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER = 'agenthub:desktop-runner:code-mode-folder';
/**
 * Main to server: the folder Code mode opens for a session on this local
 * server (`{ type, id, sessionId }`): its worktree, when it has one on disk.
 * Answered with the same result message as the desktop-run lookup.
 */
export const DESKTOP_RUNNER_IPC_LOCAL_CODE_MODE_FOLDER =
  'agenthub:desktop-runner:local-code-mode-folder';
/** Server to main: `{ type, id, ok: true, folder }` or `{ type, id, ok: false, error }`. */
export const DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER_RESULT =
  'agenthub:desktop-runner:code-mode-folder-result';

/**
 * Server to main: snapshot a session's folder at the start or end of a turn,
 * for Code mode's Agent changes view (`{ type, id, phase, sessionId, turnId, folder }`).
 * The server waits for the result before the CLI starts, and before it
 * reports the turn finished.
 */
export const DESKTOP_RUNNER_IPC_TURN_SNAPSHOT = 'agenthub:desktop-runner:turn-snapshot';
/**
 * Server to main: `{ type, sessionId, hubUrl }` once the agent's interaction
 * with a session is over (its CLIs exited, their ReAct actions ran, and no
 * continuation follows). The debug browser resumes a page the agent paused
 * and drops breakpoints it did not keep.
 */
export const DESKTOP_RUNNER_IPC_AGENT_IDLE = 'agenthub:desktop-runner:agent-idle';
/**
 * Server to main: `{ type, sessionId, hubUrl }` when the agent's interaction
 * with a session starts (the session was idle). Pauses the debugger hits
 * from then on belong to the agent.
 */
export const DESKTOP_RUNNER_IPC_AGENT_ACTIVE = 'agenthub:desktop-runner:agent-active';
/** Main to server: `{ type, id }` once the snapshot is written or given up on. */
export const DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_RESULT =
  'agenthub:desktop-runner:turn-snapshot-result';

/**
 * Server to main: `{ type, id }` when the server stopped waiting for a
 * snapshot. Main stops it and discards whatever it wrote, since the turn
 * went on without it and the snapshot may not show the right moment.
 */
export const DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_CANCEL =
  'agenthub:desktop-runner:turn-snapshot-cancel';

/**
 * Main to server: processes and ports local preview must never report as a
 * session's app, sent whenever they change. `editors` are the running Code
 * mode editors (code-server wrapper pid and port), `appPids` the desktop
 * app's own processes, `appPorts` ports it listens on, and `editorDirs`
 * where the editor and its extensions are installed.
 */
export const DESKTOP_RUNNER_IPC_PREVIEW_EXCLUSIONS = 'agenthub:desktop-runner:preview-exclusions';

export interface DesktopRunnerPreviewExclusions {
  /** `folder` is the real path the editor is open on; its terminals belong to that folder's sessions. */
  editors: Array<{ pid: number; port: number; folder?: string }>;
  appPids: number[];
  appPorts: number[];
  editorDirs: string[];
}

const MAX_EXCLUSION_ITEMS = 256;

function exclusionPid(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 1;
}

function exclusionPort(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 65535;
}

/** The exclusions in a preview-exclusions IPC message; invalid entries are dropped. Null when it is not one. */
export function parsePreviewExclusionsMessage(raw: unknown): DesktopRunnerPreviewExclusions | null {
  if (!raw || typeof raw !== 'object') return null;
  const msg = raw as Record<string, unknown>;
  if (msg.type !== DESKTOP_RUNNER_IPC_PREVIEW_EXCLUSIONS) return null;
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v.slice(0, MAX_EXCLUSION_ITEMS) : []);
  const editors = list(msg.editors).flatMap((e) => {
    const r = e && typeof e === 'object' ? (e as Record<string, unknown>) : {};
    if (!exclusionPid(r.pid) || !exclusionPort(r.port)) return [];
    const folder =
      typeof r.folder === 'string' && r.folder.length > 1 && r.folder.length < 4096
        ? { folder: r.folder }
        : {};
    return [{ pid: r.pid, port: r.port, ...folder }];
  });
  return {
    editors,
    appPids: list(msg.appPids).filter(exclusionPid),
    appPorts: list(msg.appPorts).filter(exclusionPort),
    editorDirs: list(msg.editorDirs).filter(
      (d): d is string => typeof d === 'string' && d.length > 1 && d.length < 4096,
    ),
  };
}

export interface DesktopRunnerTurnSnapshotRequest {
  type: typeof DESKTOP_RUNNER_IPC_TURN_SNAPSHOT;
  id: string;
  phase: 'start' | 'end';
  sessionId: string;
  turnId: string;
  folder: string;
}

/** Close codes the Hub uses; the runner reads them to decide whether to retry. */
export const DESKTOP_RUNNER_CLOSE = {
  /** Version mismatch or malformed hello: retrying will not help. */
  protocolError: 4400,
  /** Another connection for the same machine replaced this one. */
  replaced: 4409,
  /** No hello in time. */
  helloTimeout: 4408,
} as const;

/**
 * Close reason the desktop app sends when the user turns "Allow local
 * sessions" off for a Hub. The Hub then refuses messages for that machine's
 * sessions instead of queueing them for a reconnect that will not come.
 */
export const DESKTOP_RUNNER_TURNED_OFF_REASON = 'Local sessions turned off';

/** Personal keys are `ahub_` + URL-safe characters, which are valid subprotocol tokens. */
const PERSONAL_KEY_RE = /^ahub_[A-Za-z0-9_-]{8,}$/;

export function runnerKeyProtocol(key: string): string {
  if (!PERSONAL_KEY_RE.test(key)) throw new Error('Not a personal API key.');
  return `${KEY_PROTOCOL_PREFIX}${key}`;
}

/** The key carried in an offered subprotocol list, or null. */
export function keyFromRunnerProtocols(offered: Iterable<string>): string | null {
  for (const raw of offered) {
    const p = raw.trim();
    if (!p.startsWith(KEY_PROTOCOL_PREFIX)) continue;
    const key = p.slice(KEY_PROTOCOL_PREFIX.length);
    return PERSONAL_KEY_RE.test(key) ? key : null;
  }
  return null;
}

// ── frames ─────────────────────────────────────────────────────────────────

export interface RunnerFolder {
  /** Project id on the Hub this connection talks to. */
  remoteProjectId: string;
  /** Basename of the linked local folder; the full path never leaves the machine. */
  folderName: string;
}

export interface RunnerHelloFrame {
  type: 'hello';
  protocolVersion: number;
  machineId: string;
  machineName: string;
  appVersion: string;
  folders: RunnerFolder[];
  /** Features this app serves beyond turns and terminals. Absent on older apps. */
  capabilities?: DesktopRunnerCapability[];
  /**
   * Whether this machine runs automated turns (pollers, epic manager, review
   * and Finalize automation) for this Hub. Absent means allowed.
   */
  automatedTurns?: boolean;
  /**
   * How many epic worker sessions this machine runs at once for this Hub.
   * Absent uses the Hub's default.
   */
  workerSessionCap?: number;
  /** The engine the owner chose for reviews on this machine; absent: the reviewer agent's. */
  reviewerEngine?: string;
}

/** Sent when the machine's settings for this Hub change while connected. */
export interface RunnerSettingsFrame {
  type: 'runner-settings';
  automatedTurns: boolean;
  workerSessionCap?: number;
  reviewerEngine?: string;
}

/** Sent when folders are linked or unlinked while connected. */
export interface RunnerFoldersFrame {
  type: 'folders';
  folders: RunnerFolder[];
}

export interface RunnerEventFrame {
  type: 'event';
  turnId: string;
  sessionId: string;
  /** One event the local server broadcast for the turn (stream, done, tool use, ...). */
  event: Record<string, unknown>;
}

export interface RunnerTurnDoneFrame {
  type: 'turn-done';
  turnId: string;
  sessionId: string;
  /** True when the turn ended because the Hub cancelled it. */
  cancelled?: boolean;
  /** The person at the machine stopped the turn from the desktop app, not the Hub. */
  stoppedOnMachine?: boolean;
  /**
   * The cancel's reason, sent only when the machine stopped the turn before
   * its chat ran, so nothing on the machine wrote the cancel line and the Hub
   * writes it instead.
   */
  unexplainedCancel?: 'mode_change';
}

export type TurnErrorCode =
  | 'not_linked'
  | 'disabled'
  /** The turn was automated and this machine has automated turns turned off. */
  | 'automation_disabled'
  | 'busy'
  | 'invalid'
  | 'local_server_unavailable'
  /** The turn's engine CLI is not installed or not signed in on this machine. */
  | 'engine_unavailable'
  | 'failed';

export interface RunnerTurnErrorFrame {
  type: 'turn-error';
  turnId: string;
  sessionId: string;
  code: TurnErrorCode;
  message: string;
  /**
   * With `engine_unavailable`: which engine could not start and why, and the
   * engines that can. The raw output stays in the machine's log.
   */
  engineFailure?: EngineStartFailure;
  /**
   * With `failed`: the reviewer could not read the worktree (its read check
   * failed, or its sandbox refused every read). Hubs that do not know the
   * field still read a plain `failed`.
   */
  reason?: 'worktree_unreadable';
}

export interface PtyDataFrame {
  type: 'pty-data';
  sessionId: string;
  /** Base64 of the UTF-8 terminal bytes. */
  data: string;
}

export interface RunnerPtyExitFrame {
  type: 'pty-exit';
  sessionId: string;
  exitCode: number | null;
  signal?: number | null;
}

export interface RunnerPtyErrorFrame {
  type: 'pty-error';
  sessionId: string;
  message: string;
}

/** Max length of a reported branch name (git refs are far shorter in practice). */
export const WORKSPACE_BRANCH_MAX = 255;
/** Max length of the note a workspace report carries. */
export const WORKSPACE_NOTE_MAX = 2000;

/**
 * The folder a desktop-run session works in: its branch and the folder's
 * name (never its path). Sent when the worktree is set up and again after
 * each turn and terminal close, since the user may switch branches.
 */
export interface RunnerWorkspaceFrame {
  type: 'workspace';
  sessionId: string;
  /** The checked-out branch; null on a detached HEAD. */
  branch: string | null;
  folderName: string;
  /** Shown once in the session, e.g. the branch was cut without fetching. */
  note?: string;
}

/**
 * Where a hand-off push goes: the Hub's own git host (authenticated with the
 * key Electron main holds), or the folder's `origin` remote with the user's
 * own git setup for a project the Hub does not host.
 */
export type PushTarget = 'hub' | 'origin';

export type PushErrorCode =
  | 'not_linked'
  | 'no_worktree'
  | 'busy'
  | 'dirty'
  | 'detached'
  | 'protected_branch'
  | 'push_failed'
  | 'local_server_unavailable'
  | 'failed';

/** The Hub asks the machine to push the session's branch before Finalize takes it over. */
export interface HubPushBranchFrame {
  type: 'push-branch';
  requestId: string;
  sessionId: string;
  remoteProjectId: string;
  target: PushTarget;
  /**
   * Branches the push must never land on: the target's default branch and
   * the session's base. Checked on the machine before anything is pushed,
   * since a push there would publish the work without review or checks.
   */
  protectedBranches: string[];
}

/** The outcome of a `push-branch`: the branch and commit that are now on the target. */
export interface RunnerPushResultFrame {
  type: 'push-result';
  requestId: string;
  sessionId: string;
  ok: boolean;
  branch?: string;
  headSha?: string;
  code?: PushErrorCode;
  message?: string;
}

export type AdoptErrorCode =
  | 'not_linked'
  | 'busy'
  | 'folder_exists'
  | 'fetch_failed'
  | 'local_server_unavailable'
  | 'failed';

/**
 * The Hub moves a session to this machine. The machine checks it can take
 * it (linked folder, local server up, no turn running, no folder left for the
 * session) and forgets any earlier local conversation. With a branch it also
 * fetches `branch` (at `headSha`) from `target` into the linked repo as a
 * local branch of the same name, which the session's first folder opens.
 * Every move to a machine sends one, with or without a branch, and the Hub
 * switches the session only after it succeeded.
 */
export type HubAdoptBranchFrame = {
  type: 'adopt-branch';
  requestId: string;
  sessionId: string;
  remoteProjectId: string;
} & (
  | { target: PushTarget; branch: string; headSha: string }
  | { target?: undefined; branch?: undefined; headSha?: undefined }
);

/** The outcome of an `adopt-branch`. */
export interface RunnerAdoptResultFrame {
  type: 'adopt-result';
  requestId: string;
  sessionId: string;
  ok: boolean;
  code?: AdoptErrorCode;
  message?: string;
}

/** IPC from the local server to main: fetch the adopted branch into `cwd`, the linked repo. */
export interface DesktopRunnerFetchRequest {
  type: typeof DESKTOP_RUNNER_IPC_FETCH;
  hubUrl: string;
  requestId: string;
  sessionId: string;
  remoteProjectId: string;
  target: PushTarget;
  cwd: string;
  branch: string;
  headSha: string;
}

/**
 * IPC from the local server to main once the session's folder passed its
 * checks. `cwd` is a local path: it goes to main, never to the Hub.
 */
export interface DesktopRunnerPushRequest {
  type: typeof DESKTOP_RUNNER_IPC_PUSH;
  hubUrl: string;
  requestId: string;
  sessionId: string;
  remoteProjectId: string;
  target: PushTarget;
  cwd: string;
  branch: string;
  headSha: string;
  /** From the Hub's `push-branch`; main refuses these again before pushing. */
  protectedBranches: string[];
}

/**
 * Session worktree folder names: `session-` plus the first 8 characters of
 * the session id. A cleanup naming anything else is refused, so a Hub can
 * only ever remove runner worktrees.
 */
export const RUNNER_WORKTREE_NAME_RE = /^session-[A-Za-z0-9_-]{1,8}$/;

/** The folder name a session's worktree has on the machine. */
export function runnerWorktreeName(sessionId: string): string {
  return `session-${sessionId.slice(0, 8)}`;
}

/** True when `name` is the worktree folder name of `sessionId`. */
export function isRunnerWorktreeName(name: string, sessionId: string): boolean {
  return RUNNER_WORKTREE_NAME_RE.test(name) && name === runnerWorktreeName(sessionId);
}

/**
 * The Hub asks the machine to remove a session's worktree: the session was
 * archived or deleted, or handed off to the Hub. The machine finds the folder
 * under its own data dir from the session id; `worktreeName` is a cross-check,
 * never a path.
 */
export interface HubWorktreeCleanupFrame {
  type: 'worktree-cleanup';
  cleanupId: string;
  sessionId: string;
  remoteProjectId: string;
  worktreeName: string;
  /**
   * Set after a hand-off: the commit the Hub adopted. The branch may be
   * deleted when it has nothing beyond this commit and origin.
   */
  pushedSha: string | null;
}

/**
 * The machine asks before it removes anything: its checks passed and
 * `git worktree remove` is next. The Hub answers `proceed: false` when the
 * cleanup was cancelled (the session was restored), and records the
 * confirmation otherwise, so a restore waits for the removal to finish. No
 * answer within `WORKTREE_CLEANUP_CONFIRM_TIMEOUT_MS` means no.
 */
export interface RunnerWorktreeCleanupConfirmFrame {
  type: 'worktree-cleanup-confirm';
  cleanupId: string;
  sessionId: string;
}

export interface HubWorktreeCleanupConfirmedFrame {
  type: 'worktree-cleanup-confirmed';
  cleanupId: string;
  sessionId: string;
  proceed: boolean;
  /**
   * Set by the desktop app itself, not the Hub, when it holds the folder open
   * (a Code mode window): do not proceed now, try again later.
   */
  inUse?: boolean;
}

/** How long the machine waits for `worktree-cleanup-confirmed` before giving up. */
export const WORKTREE_CLEANUP_CONFIRM_TIMEOUT_MS = 30_000;

export type WorktreeCleanupOutcome =
  /** The worktree is gone (the branch may have been kept, see `branchKept`). */
  | 'removed'
  /** There was no worktree to remove. */
  | 'missing'
  /** Uncommitted or untracked files: the folder was kept as it is. */
  | 'kept-dirty'
  /** Detached HEAD with commits no branch or origin has: the folder was kept. */
  | 'kept-detached'
  /** A turn, setup or Code mode window is using it; try again later. */
  | 'busy'
  /** The Hub said not to proceed (the session was restored); nothing was removed. */
  | 'cancelled'
  | 'not_linked'
  /** The name or folder is not a session worktree this machine made. */
  | 'refused'
  | 'failed';

export interface RunnerWorktreeCleanupResultFrame {
  type: 'worktree-cleanup-result';
  cleanupId: string;
  sessionId: string;
  outcome: WorktreeCleanupOutcome;
  folderName: string;
  /** The branch the worktree had checked out, when known. */
  branch: string | null;
  /** True when the branch was left in place (commits not on origin, or not the session's own branch). */
  branchKept: boolean;
  message: string;
}

/** Local preview state for one session: listening ports and the dev server the Hub started. */
export type LocalPreviewServerStatus = 'idle' | 'starting' | 'ready' | 'failed' | 'stopped';

export interface RunnerPreviewStatusFrame {
  type: 'preview-status';
  sessionId: string;
  /** TCP ports listening from processes in the session's folder, ascending. */
  ports: number[];
  server: LocalPreviewServerStatus;
  message: string | null;
  /** Last dev-server output lines, oldest first. */
  logTail: string[];
}

/** What the runner needs to run a project's `prEnv.devServer` locally. Secrets are never sent. */
export interface LocalDevServerSpec {
  startCommand: string;
  buildCommand: string | null;
  /** Relative to the linked folder. */
  cwd: string | null;
  env: Record<string, string>;
  /** The primary port; injected as PORT and used for readiness. */
  port: number | null;
  /** Env names the desktop refused to set (see `isDeniedDevServerEnvName`). */
  droppedEnv?: string[];
}

// Agent browser pane: the hidden preview window, streamed while a Hub viewer watches.

/** Largest screencast frame (base64 chars); bigger frames are dropped, not split. */
export const SCREENCAST_FRAME_MAX_BASE64 = 1024 * 1024;
/** Largest verify screenshot (base64 chars). */
export const VERIFY_SCREENSHOT_MAX_BASE64 = 3 * 1024 * 1024;
/** Most features a verify request asks about (the features the diff touches). */
export const VERIFY_FEATURES_MAX = 200;
/**
 * Most evidence rows a verify reply carries. The Hub returns at most two per
 * requested feature (its newest row and its newest row for the current
 * fingerprint), which is all the gate reads, so this is never a truncation.
 */
export const VERIFY_EVIDENCE_MAX_ROWS = 2 * VERIFY_FEATURES_MAX;

/** A feature the diff touches and its current fingerprint. */
export interface VerifyFeatureRef {
  featureId: string;
  fingerprint: string;
}

export type ScreencastStatus = 'waiting' | 'live' | 'closed';

export interface RunnerScreencastStateFrame {
  type: 'screencast-state';
  sessionId: string;
  status: ScreencastStatus;
  url: string | null;
  viewport: { width: number; height: number } | null;
  /** An agent preview op is running in the window; human input is refused. */
  busy: boolean;
  /**
   * `script`: the state of the session's script browser (the local server's
   * Chromium the agent's Playwright scripts connect to). Absent: the preview
   * window.
   */
  surface?: 'script';
}

export interface RunnerScreencastFrame {
  type: 'screencast-frame';
  sessionId: string;
  /** Base64 JPEG. */
  data: string;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  url: string | null;
  /** `script`: a frame of the script browser. Absent: the preview window. */
  surface?: 'script';
}

export type ScreencastInputErrorCode =
  | 'no_browser'
  | 'agent_busy'
  | 'unsupported'
  | 'input_failed'
  | 'refused';

export interface RunnerScreencastInputResultFrame {
  type: 'screencast-input-result';
  sessionId: string;
  inputId: string;
  ok: boolean;
  code?: ScreencastInputErrorCode;
  message?: string;
  /** The page URL after a navigate. */
  url?: string | null;
}

/** Same shape the Agent browser pane sends (`BrowserViewerInput` on the Hub). */
export type ScreencastViewerInput =
  | {
      kind: 'mouse';
      type: 'move' | 'down' | 'up' | 'click';
      x: number;
      y: number;
      button?: 'left' | 'right' | 'middle';
      clickCount?: number;
    }
  | { kind: 'wheel'; x: number; y: number; deltaX: number; deltaY: number }
  | {
      kind: 'key';
      type: 'press' | 'down' | 'up';
      key: string;
      modifiers?: { alt?: boolean; ctrl?: boolean; meta?: boolean; shift?: boolean };
    }
  | { kind: 'text'; text: string };

export interface HubScreencastStartFrame {
  type: 'screencast-start';
  sessionId: string;
  remoteProjectId: string;
  maxWidth: number;
  maxHeight: number;
  quality: number;
  /**
   * The Hub shows the script browser too, so the machine may stream it with
   * `surface: 'script'`. An older Hub leaves this off and never gets those.
   */
  script?: boolean;
}

export interface HubScreencastStopFrame {
  type: 'screencast-stop';
  sessionId: string;
}

export interface HubScreencastInputFrame {
  type: 'screencast-input';
  sessionId: string;
  inputId: string;
  input: ScreencastViewerInput;
  /** `script`: for the script browser. Absent: for the preview window. */
  surface?: 'script';
}

export interface HubScreencastNavigateFrame {
  type: 'screencast-navigate';
  sessionId: string;
  inputId: string;
  url: string;
}

// Preview verify: the machine has the code, the Hub keeps the evidence.

/** `unverifiable`: the preview cannot exercise the feature; the note says why. */
export const VERIFY_RESULTS = ['pass', 'fail', 'unverifiable'] as const;
export type VerifyResult = (typeof VERIFY_RESULTS)[number];

export interface RunnerVerifyRecordFrame {
  type: 'verify-record';
  requestId: string;
  sessionId: string;
  featureId: string;
  featureName: string;
  proof: string[];
  result: VerifyResult;
  headSha: string | null;
  fingerprint: string;
  note: string | null;
  screenshot: { mime: 'image/jpeg' | 'image/png'; data: string } | null;
  /** The features the reply's evidence is for (the touched ones plus this one). */
  features: VerifyFeatureRef[];
}

/** Ask for the session's recorded evidence (verify_status). */
export interface RunnerVerifyEvidenceFrame {
  type: 'verify-evidence';
  requestId: string;
  sessionId: string;
  /** The features to answer for; the reply holds the rows the gate needs for each. */
  features: VerifyFeatureRef[];
}

export interface VerifyEvidenceEntry {
  id: string;
  featureId: string;
  featureName: string;
  proof: string[];
  result: VerifyResult;
  commitSha: string | null;
  fingerprint: string | null;
  note: string | null;
  artifactId: string | null;
  createdBy: string | null;
  createdAt: string;
}

export interface HubVerifyReplyFrame {
  type: 'verify-reply';
  requestId: string;
  sessionId: string;
  ok: boolean;
  error?: string;
  /** The id of the row a `verify-record` wrote. */
  recordedId?: string;
  /** The session's evidence, newest first. */
  evidence: VerifyEvidenceEntry[];
}

// Site policy: a desktop-run session's devtools ops are judged by the owner's
// browser profile policy on the Hub, and approvals are raised there.

/** Ask for the session owner's site policy entries, read once per devtools op. */
export interface RunnerSitePolicyFrame {
  type: 'site-policy';
  requestId: string;
  sessionId: string;
}

/**
 * Ask the Hub's site gate whether an op of `kind` may run on `url`. The Hub
 * raises an approval when the policy asks for one and replies once it is
 * answered, so the reply may come hours later.
 */
export interface RunnerSiteApprovalFrame {
  type: 'site-approval';
  requestId: string;
  sessionId: string;
  kind: DevtoolsActionKind;
  /** Approval action key; Always allow remembers (site, action). Starts with `devtools_`. */
  action: string;
  url: string;
  /** What the op does, shown on the approval card. */
  description: string;
}

/** The turn waiting on a `site-approval` stopped on the machine: close the request. */
export interface RunnerSiteApprovalCancelFrame {
  type: 'site-approval-cancel';
  requestId: string;
  sessionId: string;
}

export const SITE_POLICY_MAX_ENTRIES = 2000;

export interface SitePolicyEntry {
  domain: string;
  policy: 'allow' | 'ask' | 'block';
}

export interface HubSitePolicyReplyFrame {
  type: 'site-policy-reply';
  requestId: string;
  sessionId: string;
  ok: boolean;
  error?: string;
  /** The owner's browser profile entries; empty when they have no profile. */
  entries: SitePolicyEntry[];
}

export interface HubSiteApprovalReplyFrame {
  type: 'site-approval-reply';
  requestId: string;
  sessionId: string;
  ok: boolean;
  /** Set when `ok` is false: the Hub could not judge the request. */
  error?: string;
  proceed: boolean;
  /** Approval notice for the observation when the op may run. */
  notice?: string;
  /** Refusal observation, written by the Hub's gate. */
  markdown?: string;
  hostDetail?: string;
  halt?: string;
}

// Agent approvals: on a project with a list of actions that always wait for a
// person, the Hub decides a desktop-run session's `approval` requests.

/**
 * Ask the Hub about the agent's `approval` request. The fields are normalized
 * by the machine (`parseApprovalInput`). The reply comes once a person in the
 * chat answers, which may take hours, or at once when nobody is there.
 */
export interface RunnerApprovalRequestFrame {
  type: 'approval-request';
  requestId: string;
  sessionId: string;
  action: string;
  target: string;
  details: string;
  domain?: string;
}

/** The turn waiting on an `approval-request` stopped on the machine: close the request. */
export interface RunnerApprovalRequestCancelFrame {
  type: 'approval-request-cancel';
  requestId: string;
  sessionId: string;
}

export interface HubApprovalRequestReplyFrame {
  type: 'approval-request-reply';
  requestId: string;
  sessionId: string;
  /**
   * `local`: not on the project's list, the machine asks its own person.
   * `granted`: the agent may act. `not_granted`: it may not, as `markdown`
   * says. `error`: the Hub could not judge it, so the agent may not act.
   */
  outcome: 'local' | 'granted' | 'not_granted' | 'error';
  /** What the agent reads; for `error`, the reason. */
  markdown?: string;
  hostDetail?: string;
  hostExit?: number;
}

// Flow secrets: a desktop-run session's flow run takes placeholder values
// from the session's Hub, where its credential requests and the owner's
// skill credentials are stored. The values go to the machine's local server
// and from there to Electron main for that one run. Neither end logs this
// frame's contents.

/** Most values one `flow-secret-reply` carries; a flow asks for at most this many placeholders. */
export const FLOW_SECRET_MAX_VALUES = 50;
/** Longest value, as Electron main holds for a run. */
export const FLOW_SECRET_MAX_VALUE_CHARS = 10_000;

export type FlowSecretSourceRequest =
  /** Consume the session's agenthub:credential-request with this requestId. */
  | { kind: 'credential-request'; credentialRequestId: string }
  /** Read the owner's stored credentials for these skill keys. */
  | { kind: 'skill'; refs: Array<{ skill: string; key: string }> };

export interface RunnerFlowSecretFrame {
  type: 'flow-secret';
  requestId: string;
  sessionId: string;
  source: FlowSecretSourceRequest;
}

export const FLOW_SECRET_ERROR_CODES = [
  /** No such credential request on the session, or not submitted yet. */
  'missing',
  /** The credential request's time ran out. */
  'expired',
  /** A skill key the skill does not declare, or that the agent cannot use. */
  'undeclared',
  /** A declared skill key with no stored value. */
  'not_stored',
  /** Not the session's owner, not its machine, or not a desktop-run session. */
  'refused',
  'failed',
] as const;
export type FlowSecretErrorCode = (typeof FLOW_SECRET_ERROR_CODES)[number];

// Chrome: a desktop-run session's `chrome` op goes to its Hub, which runs it
// on the session owner's Chrome extension connected there.

export interface RunnerChromeOpFrame {
  type: 'chrome-op';
  requestId: string;
  sessionId: string;
  action: DevtoolsRequest['action'];
  expectOrigin?: string | null;
  expectRequestUrl?: string;
  timeoutMs?: number;
}

export interface HubChromeOpReplyFrame {
  type: 'chrome-op-reply';
  requestId: string;
  sessionId: string;
  result: DevtoolsResult;
}

export interface HubFlowSecretReplyFrame {
  type: 'flow-secret-reply';
  requestId: string;
  sessionId: string;
  ok: boolean;
  code?: FlowSecretErrorCode;
  /** Why it failed; names a key or request, never a value. */
  error?: string;
  /**
   * The values: request fields by field key, skill credentials by
   * `<skill>/<key>`. Present only when `ok`.
   */
  values?: Record<string, string>;
}

export interface PingFrame {
  type: 'ping';
  at: number;
}

export interface PongFrame {
  type: 'pong';
  at: number;
}

export interface HubWelcomeFrame {
  type: 'welcome';
  protocolVersion: number;
  userId: string;
  /** Epic workers the Hub lets a machine run at once when the app sets no cap. */
  defaultWorkerSessionCap?: number;
}

/** What a runner cannot read itself to resolve a turn's rules. */
export interface TurnRulesContext {
  /** The session owner's enabled personal rules, named `personal:<name>`. */
  personalRules: ProjectRule[];
  /** The linked card's description, for glob matching on paths it names. */
  cardDescription: string | null;
}

/**
 * Budget for a turn's `rules`, checked the same way by the Hub before it sends
 * them and by the runner when it parses them. A context over it is never
 * sent: the Hub resolves the rules itself and fills them into the prompt, so
 * no rule is dropped and the turn still runs.
 */
export const TURN_RULES_MAX_TOTAL_BYTES = 1024 * 1024;
export const TURN_RULES_MAX_CARD_DESCRIPTION = 64 * 1024;

function turnRuleBytes(r: Pick<ProjectRule, 'name' | 'description' | 'globs' | 'body'>): number {
  return (
    utf8Bytes(r.name) +
    utf8Bytes(r.description ?? '') +
    r.globs.reduce((n, g) => n + utf8Bytes(g), 0) +
    utf8Bytes(r.body)
  );
}

/** True when `rules` can travel in a turn frame (see `TURN_RULES_MAX_TOTAL_BYTES`). */
export function turnRulesFitTransport(rules: TurnRulesContext): boolean {
  if ((rules.cardDescription?.length ?? 0) > TURN_RULES_MAX_CARD_DESCRIPTION) return false;
  let total = 0;
  for (const r of rules.personalRules) {
    if (r.name.length > 128 || (r.description?.length ?? 0) > 1000) return false;
    if (r.globs.length > 50 || r.globs.some((g) => g.length > 512)) return false;
    if (r.body.length > PERSONAL_RULE_MAX_BODY_BYTES) return false;
    total += turnRuleBytes(r);
    if (total > TURN_RULES_MAX_TOTAL_BYTES) return false;
  }
  return true;
}
const TURN_RULE_MODES: readonly ProjectRuleMode[] = ['always', 'auto', 'agent', 'manual'];

export interface HubTurnFrame {
  type: 'turn';
  turnId: string;
  sessionId: string;
  remoteProjectId: string;
  agentId: string;
  /** Role of the cloud agent, used to pick the matching local agent when ids differ. */
  agentRole?: string | null;
  engine: string;
  model: string | null;
  message: string;
  systemPrompt: string;
  cliSessionId?: string | null;
  /** The project's dev server, so the agent's `preview` start can run it locally. */
  devServer?: LocalDevServerSpec | null;
  /** Skill files the machine cannot have, listed in the prompt under the delivered root. */
  skillFiles?: RunnerSkillFile[];
  /**
   * Hub-side inputs for the turn's rules. Sent only to runners that list
   * `session-rules`; `systemPrompt` then still holds the rules placeholder.
   */
  rules?: TurnRulesContext | null;
  /**
   * How the turn's CLI may touch the workspace, from the session's mode on
   * the Hub. Absent means unrestricted. Sent only to runners that list the
   * `turn-access` capability, since an older app would drop it.
   */
  access?: DesktopTurnAccess | null;
  /** Set when automation started the turn rather than a typed message. */
  automation?: TurnAutomation | null;
  /** The session's name, so the desktop app can say which session is running. */
  sessionName?: string | null;
  /**
   * Set for a message the owner typed: the device it came from, so the
   * machine can show a notice when someone elsewhere started a turn on it.
   */
  sentFrom?: TurnSentFrom | null;
  /**
   * Set for a Finalize reviewer turn. The machine runs the reviewer's engine
   * as its own one-shot CLI conversation in the session worktree, read-only,
   * instead of a chat turn of the session agent. `systemPrompt` is the
   * reviewer's. Sent only to runners that list `review-turn`.
   */
  review?: ReviewTurnSpec | null;
  /**
   * The session's mode changed since the machine's last turn: drop the local
   * CLI conversation id and start a new conversation with `systemPrompt`, as
   * the Hub does for its own turns. Sent only to runners that list
   * `turn-mode`.
   */
  newConversation?: boolean;
  /**
   * The Hub session's mode for this turn. The machine's own session row does
   * not carry it, so the machine tags each CLI message with this. Sent only to
   * runners that list `turn-mode`; older apps get the tag in `message`.
   */
  sessionMode?: string;
  /** The Hub session's Finalize automation level, sent and stated with `sessionMode`. */
  finalizeAutomation?: FinalizeAutomationLevel;
  /**
   * The Hub answers `site-policy` and `site-approval` for this session. A
   * Hub that does not set it is too old: the machine refuses devtools reads
   * off loopback for the session instead of judging them by a local policy.
   */
  sitePolicy?: boolean;
  /**
   * The Hub answers `flow-secret` for this session. Without it the machine
   * asks the person for a flow's values and says the Hub needs updating.
   */
  flowSecrets?: boolean;
  /**
   * Who decides the agent's `approval` requests. `hub`: send each as
   * `approval-request`; the project was created with the self-running option.
   * `local`: any other project; the machine asks its own person. Absent: the
   * Hub is too old to say, so the machine looks the project up when asked.
   */
  approvals?: TurnApprovals;
  /**
   * The Hub answers `chrome-op` for this session. Without it the machine
   * answers the chrome tool with "your Chrome is not connected".
   */
  chrome?: boolean;
  /**
   * The Hub stores tool result images sent inline. Without it the machine
   * relays them by its own `/uploads/...` URL, which the Hub cannot serve.
   */
  toolImages?: boolean;
  /**
   * The branch a new session worktree is cut from (the session's PR target,
   * else its card's, else its epic's). Absent: the repo's default branch. An
   * existing worktree is never moved.
   */
  baseBranch?: string | null;
  /**
   * The session moved here from the Hub on this branch: a new session
   * worktree checks it out (the machine fetched it on `adopt-branch`)
   * instead of cutting a new branch. An existing worktree is never moved.
   */
  checkoutBranch?: string | null;
  /**
   * The files the user attached to the message, bytes inline, so the agent on
   * the machine can open them. Sent only to runners that list
   * `turn-attachments`; a file that does not fit the frame is named in
   * `message` instead.
   */
  attachments?: TurnAttachment[];
}

export const TURN_APPROVALS = ['hub', 'local'] as const;
export type TurnApprovals = (typeof TURN_APPROVALS)[number];

/** One file attached to a turn's message, stored under its upload filename. */
export interface TurnAttachment {
  filename: string;
  /** The name the user's file had. */
  originalName?: string | null;
  contentType?: string | null;
  /** The file's bytes, base64. */
  data: string;
}

/** The most files one turn carries. */
export const TURN_ATTACHMENTS_MAX = 20;
/** An upload filename: no path separators, no leading dot. */
const ATTACHMENT_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

/** True when a runner accepts `filename` in `turn.attachments`. */
export function isTurnAttachmentFilename(filename: string): boolean {
  return ATTACHMENT_FILENAME_RE.test(filename) && !filename.includes('..');
}

/** The reviewer prompt pieces, built on the Hub. */
export interface ReviewTurnSpec {
  userPrompt: string;
  /** The attached review corpus (diff plus spec), passed out of band from the argv prompt. */
  reviewCorpus: string | null;
  /** Directive pinned at the tail of the combined prompt. */
  tailReminder: string;
  /**
   * The owner picked this turn's engine and asked to keep it as the
   * machine's reviewer engine for this Hub. The desktop app saves it.
   */
  rememberEngine?: boolean;
  /**
   * The Hub judges the reviewer's file reads itself: the machine sends their
   * counts on `review-reply` instead of failing a turn whose reads were all
   * refused. Older apps ignore it, send no counts and keep failing the turn.
   */
  reportReadStats?: boolean;
  /**
   * The Hub records what the review cost: the machine sends the figures its
   * CLI reported. Older apps ignore it and send none.
   */
  reportSpend?: boolean;
}

/**
 * The reviewer's file reads during a machine review turn, counted from its
 * CLI event stream. Counts only: no paths, commands or output leave the machine.
 */
export interface ReviewReadStats {
  readAttempts: number;
  readSuccesses: number;
  sandboxDenials: number;
}

/** The machine's final event of a review turn, relayed in an `event` frame. */
export interface ReviewReplyEvent {
  type: 'review-reply';
  sessionId: string;
  text: string;
  /** Sent when the turn asked for `reportReadStats`; absent from older apps. */
  readStats?: ReviewReadStats;
  /** Sent when the turn asked for `reportSpend` and the CLI reported figures. */
  spend?: ReviewSpend;
}

/** Sent before the end of a review turn that has no reply, when its CLI reported figures. */
export interface ReviewSpendEvent {
  type: 'review-spend';
  sessionId: string;
  spend: ReviewSpend;
}

/** Token counts of a CLI result. Null: the engine did not report that count. */
export interface ReviewSpendTokens {
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number | null;
}

/** The figures of one `result` event of the CLI, under the names the event has. */
export interface ReviewSpendResult extends Partial<ReviewSpendTokens> {
  costUsd: number | null;
  spendTokens?: ReviewSpendTokens;
}

/** What a machine review turn cost, as its CLI reported it. */
export interface ReviewSpend {
  /** The CLI conversation: Codex counts are running totals of it. */
  threadId: string | null;
  /** In the order reported. */
  results: ReviewSpendResult[];
}

export const MAX_REVIEW_SPEND_RESULTS = 50;
/** Far above what one review can use; a larger figure is an error, not a cost. */
const MAX_REVIEW_COST_USD = 1_000;
const MAX_REVIEW_INPUT_TOKENS = 500_000_000;
const MAX_REVIEW_OUTPUT_TOKENS = 10_000_000;

/**
 * The `spend` of a machine review, or null when it is absent or any figure in
 * it is malformed: the review is then recorded as one that reported nothing.
 */
export function parseReviewSpend(raw: unknown): ReviewSpend | null {
  const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!isObj(raw) || !Array.isArray(raw.results)) return null;
  if (raw.results.length === 0 || raw.results.length > MAX_REVIEW_SPEND_RESULTS) return null;
  const threadId = raw.threadId ?? null;
  if (threadId !== null && (typeof threadId !== 'string' || threadId.length > 256)) return null;

  let valid = true;
  const figure = (v: unknown, max: number, whole: boolean): number | null => {
    if (v == null) return null;
    if (typeof v === 'number' && v >= 0 && v <= max && (!whole || Number.isInteger(v))) return v;
    valid = false;
    return null;
  };
  const tokens = (o: Obj): ReviewSpendTokens => ({
    inputTokens: figure(o.inputTokens, MAX_REVIEW_INPUT_TOKENS, true),
    cachedInputTokens: figure(o.cachedInputTokens, MAX_REVIEW_INPUT_TOKENS, true),
    cacheWriteTokens: figure(o.cacheWriteTokens, MAX_REVIEW_INPUT_TOKENS, true),
    outputTokens: figure(o.outputTokens, MAX_REVIEW_OUTPUT_TOKENS, true),
  });
  const results: ReviewSpendResult[] = [];
  for (const o of raw.results) {
    if (!isObj(o)) return null;
    if (o.spendTokens != null && !isObj(o.spendTokens)) return null;
    results.push({
      costUsd: figure(o.costUsd, MAX_REVIEW_COST_USD, false),
      ...tokens(o),
      ...(o.spendTokens != null ? { spendTokens: tokens(o.spendTokens) } : {}),
    });
  }
  return valid ? { threadId, results } : null;
}

const MAX_READ_COUNT = 1_000_000;

/**
 * The `readStats` of a `review-reply` event, or null when it is absent or
 * malformed: the Hub then does not know whether the reviewer could read.
 */
export function parseReviewReadStats(raw: unknown): ReviewReadStats | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Obj;
  const count = (v: unknown): number | null =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_READ_COUNT ? v : null;
  const readAttempts = count(o.readAttempts);
  const readSuccesses = count(o.readSuccesses);
  const sandboxDenials = count(o.sandboxDenials);
  if (readAttempts === null || readSuccesses === null || sandboxDenials === null) return null;
  if (readSuccesses + sandboxDenials > readAttempts) return null;
  return { readAttempts, readSuccesses, sandboxDenials };
}

/** The Hub asks the machine for the review diff of a session against the base branch. */
export interface HubReviewDiffFrame {
  type: 'review-diff';
  requestId: string;
  sessionId: string;
  remoteProjectId: string;
  /** The branch the work merges into; the machine fetches it from `origin` first. */
  baseBranch: string;
  /**
   * `working_tree` (apps with `review-working-tree`): the current changes,
   * staged, unstaged and untracked files included, against the merge base
   * with the base branch, read through a throwaway index so the real index,
   * HEAD and stash are untouched. Absent: the committed branch, as Finalize.
   */
  scope?: ReviewDiffScope;
  /**
   * The person chose `baseBranch`: refuse a branch that is missing, checked
   * out in the session, or shares no history, instead of falling back. Apps
   * without `review-branches` ignore it.
   */
  strictBase?: boolean;
}

/** The Hub asks the machine which branches a session's review can compare against. */
export interface HubReviewBranchesFrame {
  type: 'review-branches';
  requestId: string;
  sessionId: string;
  remoteProjectId: string;
  /** Case-insensitive substring of the branch name; absent: all. */
  query?: string;
}

/** One branch as the machine reports it: a name and a commit time, never a path. */
export interface ReviewBranchRef {
  name: string;
  local: boolean;
  remote: boolean;
  /** The remotes that have it, `origin` first. Absent from older apps. */
  remotes?: string[];
  /** Unix seconds of the newest commit; null when unknown. */
  committedAt: number | null;
}

/** Most branches a `review-branches-result` may carry. */
export const REVIEW_BRANCHES_FRAME_MAX = 500;

export interface RunnerReviewBranchesResultFrame {
  type: 'review-branches-result';
  requestId: string;
  sessionId: string;
  ok: boolean;
  branches?: ReviewBranchRef[];
  code?: ReviewDiffErrorCode;
  message?: string;
}

export const REVIEW_DIFF_SCOPES = ['branch', 'working_tree'] as const;
export type ReviewDiffScope = (typeof REVIEW_DIFF_SCOPES)[number];

export type ReviewDiffErrorCode =
  | 'not_linked'
  | 'no_worktree'
  | 'fetch_failed'
  | 'local_server_unavailable'
  | 'failed';

/**
 * The machine's answer to `review-diff`: the committed changes on the
 * session branch against the freshly fetched base, with repo-relative paths.
 */
export interface RunnerReviewDiffResultFrame {
  type: 'review-diff-result';
  requestId: string;
  sessionId: string;
  ok: boolean;
  diff?: ReviewDiffPayload;
  code?: ReviewDiffErrorCode;
  message?: string;
}

/** What the browser Code view can ask a machine to do in a session's folder. */
export const CODE_FILES_OPS = [
  'changes',
  'diff',
  'commits',
  'commit',
  'commit-diff',
  'list',
  'read',
  'write',
] as const;
export type CodeFilesOp = (typeof CODE_FILES_OPS)[number];

/** Largest file the browser editor opens or saves, in UTF-8 bytes. */
export const CODE_FILES_CONTENT_MAX = 1_000_000;

/**
 * The Hub asks the machine for one Code view op on a desktop-run session's
 * folder. The machine answers with the HTTP status and JSON body the Hub
 * route returns, so both ends share one implementation.
 */
export interface HubCodeFilesFrame {
  type: 'code-files';
  requestId: string;
  sessionId: string;
  remoteProjectId: string;
  op: CodeFilesOp;
  path?: string;
  sha?: string;
  /** The session's target branch; absent: the repository default. */
  baseBranch?: string;
  /** `write` only. */
  content?: string;
  /** `write` only: the version the editor read. */
  version?: string;
  /**
   * `changes` only: committed work alone (merge-base against HEAD). A desktop
   * app too old to know it answers with every change and `scope: 'all'`.
   */
  committed?: true;
}

export interface RunnerCodeFilesResultFrame {
  type: 'code-files-result';
  requestId: string;
  sessionId: string;
  status: number;
  body: Record<string, unknown>;
}

/**
 * The Hub asks the machine about, or rebases, a desktop-run session's
 * worktree for Finalize. `status` only reads. `rebase` fetches `baseBranch`
 * from `origin` and rebases the session branch onto it; on a conflict or any
 * other failure the machine aborts the rebase, so the worktree is left as it
 * was. Neither op ever stashes, resets or force-moves anything.
 */
export interface HubFinalizeGitFrame {
  type: 'finalize-git';
  requestId: string;
  sessionId: string;
  remoteProjectId: string;
  op: FinalizeGitOp;
  baseBranch: string;
  /**
   * The session branch Finalize works on. When set, the machine refuses the
   * step (`wrong_branch`) if another branch is checked out, before changing
   * anything.
   */
  expectedBranch?: string | null;
  /** On a refused dirty rebase, also report the paths the session and base both changed. */
  changedFiles?: boolean;
}

export const FINALIZE_GIT_OPS = ['status', 'rebase'] as const;
export type FinalizeGitOp = (typeof FINALIZE_GIT_OPS)[number];

export const FINALIZE_GIT_REBASE_OUTCOMES = ['up_to_date', 'rebased', 'conflict'] as const;
export type FinalizeGitRebaseOutcome = (typeof FINALIZE_GIT_REBASE_OUTCOMES)[number];

export type FinalizeGitErrorCode =
  | 'not_linked'
  | 'no_worktree'
  | 'fetch_failed'
  | 'dirty'
  | 'rebase_in_progress'
  | 'wrong_branch'
  | 'local_server_unavailable'
  | 'failed';

/** The worktree as the machine sees it, after the op. */
export interface FinalizeGitState {
  /** Checked-out branch; null when HEAD is detached. */
  branch: string | null;
  headSha: string;
  /** Tracked files with uncommitted changes (`git status --porcelain`, untracked files excluded). */
  dirtyFiles: string[];
  /** Set for `rebase`. */
  rebase?: FinalizeGitRebaseOutcome;
  /** Files that conflicted, for a `conflict` rebase (already aborted). */
  conflictFiles?: string[];
  /**
   * With `changedFiles`, on a refused dirty rebase: paths both the session
   * (committed, uncommitted or untracked) and its base changed since the
   * branch forked. Absent when the machine could not read them.
   */
  overlapFiles?: string[];
}

export interface RunnerFinalizeGitResultFrame {
  type: 'finalize-git-result';
  requestId: string;
  sessionId: string;
  ok: boolean;
  state?: FinalizeGitState;
  code?: FinalizeGitErrorCode;
  message?: string;
}

/** Same fields as the Hub's own local-diff collection. */
export interface ReviewDiffPayload {
  baseSha: string;
  headSha: string;
  changedFiles: string[];
  unifiedDiff: string;
  omittedFileCount: number;
  omittedFiles: string[];
  severedPatch: boolean;
  diffDegraded: boolean;
  fileListUnavailable: boolean;
  /** Working-tree scope: why the base is not the freshly fetched one (fetch failed, no such branch). */
  baseNote?: string;
  /** Working-tree scope: a remote's copy, the local branch, or neither. */
  baseSource?: 'remote' | 'local' | 'none';
  /** The remote whose copy is the base, when `baseSource` is `remote`. */
  baseRemote?: string;
}

/** Per-turn workspace access; the same fields the Hub derives for its own spawns. */
export interface DesktopTurnAccess {
  /** Read-only CLI (Claude `--permission-mode plan` and each engine's equivalent). */
  readOnly: boolean;
  /** Disable the CLI's native file edit tools while keeping its shell. */
  blockCodeMutationTools: boolean;
  /** Refuse every git write through the spawn `git` shim, for this turn's CLI only. */
  blockGitWrites: boolean;
}

/** What may start an automated turn on a machine. */
export const DESKTOP_TURN_SOURCE_KINDS = [
  'mode',
  'poller',
  'epic-manager',
  'phase-dispatch',
  'finalize-automation',
  'reviewer',
  'hub-relay',
  'approval-answer',
] as const;
export type DesktopTurnSourceKind = (typeof DESKTOP_TURN_SOURCE_KINDS)[number];

/** What started an automated turn, sent with the turn and stored with it. */
export interface TurnSentFrom {
  /** The desktop machine the message was typed on; null for the web app and mobile. */
  machineId: string | null;
  /** The session's name, for the notice. */
  sessionName?: string | null;
}

export interface TurnAutomation {
  source: DesktopTurnSourceKind;
  /** The Hub user the automation acts for (the session owner). */
  actingForUserId: string;
  /** The poller, epic, mode or Finalize run behind the turn. */
  ref?: string | null;
}

/** One text file of a Hub-only skill, sent with a turn. */
export interface RunnerSkillFile {
  /** `<skill>/references/<file>` or `<skill>/scripts/<file>`, `/`-separated. */
  path: string;
  content: string;
  executable?: boolean;
}

/** Longest session name a turn frame carries; longer names are cut. */
export const SESSION_NAME_MAX = 200;

export const RUNNER_SKILL_FILE_MAX_BYTES = 128 * 1024;
export const RUNNER_SKILL_FILES_MAX_TOTAL_BYTES = 1024 * 1024;
export const RUNNER_SKILL_FILES_MAX_COUNT = 200;

/** A relative `/`-separated path with no empty, dot or dot-dot segments. */
export function isSafeRunnerSkillFilePath(p: string): boolean {
  if (!p || p.length > 512 || p.includes('\\') || p.includes('\0') || p.startsWith('/')) {
    return false;
  }
  return p
    .split('/')
    .every((seg) => seg !== '' && seg !== '.' && seg !== '..' && !seg.includes(':'));
}

export interface HubCancelFrame {
  type: 'cancel';
  turnId: string;
  /**
   * Why the Hub stopped the turn, when it was not a plain Stop. The machine
   * passes it to its own cancel so the transcript names the cause. Apps that
   * predate the field drop it and record a plain Stop.
   */
  reason?: 'mode_change';
}

export interface HubPtyOpenFrame {
  type: 'pty-open';
  sessionId: string;
  remoteProjectId: string;
  cols: number;
  rows: number;
}

export interface HubPtyResizeFrame {
  type: 'pty-resize';
  sessionId: string;
  cols: number;
  rows: number;
}

export interface HubPtyCloseFrame {
  type: 'pty-close';
  sessionId: string;
}

/** Someone is looking at the session's preview: detect its ports for a while. */
export interface HubPreviewWatchFrame {
  type: 'preview-watch';
  sessionId: string;
  remoteProjectId: string;
}

export interface HubPreviewStartFrame {
  type: 'preview-start';
  sessionId: string;
  remoteProjectId: string;
  devServer: LocalDevServerSpec;
}

export interface HubPreviewStopFrame {
  type: 'preview-stop';
  sessionId: string;
}

export type RunnerToHubFrame =
  | RunnerHelloFrame
  | RunnerSettingsFrame
  | RunnerFoldersFrame
  | RunnerEventFrame
  | RunnerTurnDoneFrame
  | RunnerTurnErrorFrame
  | PtyDataFrame
  | RunnerPtyExitFrame
  | RunnerPtyErrorFrame
  | RunnerPreviewStatusFrame
  | RunnerScreencastStateFrame
  | RunnerScreencastFrame
  | RunnerScreencastInputResultFrame
  | RunnerVerifyRecordFrame
  | RunnerVerifyEvidenceFrame
  | RunnerWorkspaceFrame
  | RunnerPushResultFrame
  | RunnerAdoptResultFrame
  | RunnerWorktreeCleanupResultFrame
  | RunnerWorktreeCleanupConfirmFrame
  | RunnerReviewDiffResultFrame
  | RunnerReviewBranchesResultFrame
  | RunnerFinalizeGitResultFrame
  | RunnerCodeFilesResultFrame
  | RunnerSitePolicyFrame
  | RunnerSiteApprovalFrame
  | RunnerSiteApprovalCancelFrame
  | RunnerApprovalRequestFrame
  | RunnerApprovalRequestCancelFrame
  | RunnerFlowSecretFrame
  | RunnerChromeOpFrame
  | PingFrame
  | PongFrame;

export type HubToRunnerFrame =
  | HubWelcomeFrame
  | HubTurnFrame
  | HubCancelFrame
  | HubPtyOpenFrame
  | PtyDataFrame
  | HubPtyResizeFrame
  | HubPtyCloseFrame
  | HubPreviewWatchFrame
  | HubPreviewStartFrame
  | HubPreviewStopFrame
  | HubScreencastStartFrame
  | HubScreencastStopFrame
  | HubScreencastInputFrame
  | HubScreencastNavigateFrame
  | HubVerifyReplyFrame
  | HubPushBranchFrame
  | HubAdoptBranchFrame
  | HubWorktreeCleanupFrame
  | HubWorktreeCleanupConfirmedFrame
  | HubReviewDiffFrame
  | HubReviewBranchesFrame
  | HubFinalizeGitFrame
  | HubCodeFilesFrame
  | HubSitePolicyReplyFrame
  | HubSiteApprovalReplyFrame
  | HubApprovalRequestReplyFrame
  | HubFlowSecretReplyFrame
  | HubChromeOpReplyFrame
  | PingFrame
  | PongFrame;

export type ParseResult<T> = { ok: true; frame: T } | { ok: false; error: string };

// ── parsing ────────────────────────────────────────────────────────────────

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_TEXT = 4 * 1024 * 1024;
/** The longest serialized frame either side accepts. */
export const RUNNER_FRAME_MAX_CHARS = MAX_TEXT * 2;
const MAX_FOLDERS = 500;
const MAX_DIMENSION = 10_000;
const TURN_ERROR_CODES = new Set<TurnErrorCode>([
  'not_linked',
  'disabled',
  'automation_disabled',
  'busy',
  'invalid',
  'local_server_unavailable',
  'engine_unavailable',
  'failed',
]);

const REVIEW_DIFF_ERROR_CODES = [
  'not_linked',
  'no_worktree',
  'fetch_failed',
  'local_server_unavailable',
  'failed',
] as const;
const FINALIZE_GIT_ERROR_CODES = [
  'not_linked',
  'no_worktree',
  'fetch_failed',
  'dirty',
  'rebase_in_progress',
  'wrong_branch',
  'local_server_unavailable',
  'failed',
] as const satisfies readonly FinalizeGitErrorCode[];
/** Paths a finalize-git state lists; the Hub shows a handful. */
const FINALIZE_GIT_MAX_FILES = 500;
/** Changed paths a review diff may list; the prompt renders far fewer. */
const REVIEW_DIFF_MAX_FILES = 20_000;

const ADOPT_ERROR_CODES = [
  'not_linked',
  'busy',
  'folder_exists',
  'fetch_failed',
  'local_server_unavailable',
  'failed',
] as const satisfies readonly AdoptErrorCode[];
const PUSH_ERROR_CODES = [
  'not_linked',
  'no_worktree',
  'busy',
  'dirty',
  'detached',
  'protected_branch',
  'push_failed',
  'local_server_unavailable',
  'failed',
] as const satisfies readonly PushErrorCode[];
const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const CLEANUP_OUTCOMES = [
  'removed',
  'missing',
  'kept-dirty',
  'kept-detached',
  'busy',
  'cancelled',
  'not_linked',
  'refused',
  'failed',
] as const satisfies readonly WorktreeCleanupOutcome[];

const PREVIEW_STATUSES = new Set<LocalPreviewServerStatus>([
  'idle',
  'starting',
  'ready',
  'failed',
  'stopped',
]);
const MAX_PORTS = 64;
export const PREVIEW_LOG_TAIL_MAX_LINES = 200;
export const PREVIEW_LOG_LINE_MAX_CHARS = 2000;
/** Limits on a dev server spec sent to the desktop; the Hub's config validator uses the same. */
export const DEV_SERVER_SPEC_LIMITS = {
  commandChars: 2000,
  envEntries: 64,
  envKeyChars: 128,
  envValueChars: 4096,
} as const;
const MAX_ENV_ENTRIES = DEV_SERVER_SPEC_LIMITS.envEntries;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The longest `sh -c` command a valid spec can produce (`devServerShellCommand`
 * on the desktop): every env entry plus PORT exported as `export K='v'; `
 * with each value quote expanded to `'\''`, then `build && start`. The
 * approval dialog accepts anything up to this, so a valid spec can always be
 * approved.
 */
export const DEV_SERVER_SHELL_COMMAND_MAX_CHARS =
  (DEV_SERVER_SPEC_LIMITS.envEntries + 1) *
    ('export '.length +
      DEV_SERVER_SPEC_LIMITS.envKeyChars +
      '='.length +
      DEV_SERVER_SPEC_LIMITS.envValueChars * 4 +
      2 +
      '; '.length) +
  DEV_SERVER_SPEC_LIMITS.commandChars * 2 +
  ' && '.length;

/**
 * Env names a Hub may not set for a dev server on the desktop: they make the
 * loader, the shell or a language runtime run code of their own before the
 * command does, so a value nobody reads closely becomes a command.
 */
const DENIED_DEV_SERVER_ENV = new Set([
  'NODE_OPTIONS',
  'BASH_ENV',
  'ENV',
  'SHELLOPTS',
  'BASHOPTS',
  'PS4',
  'PROMPT_COMMAND',
  'IFS',
  'PERL5OPT',
  'RUBYOPT',
  'PYTHONSTARTUP',
  'JAVA_TOOL_OPTIONS',
  '_JAVA_OPTIONS',
]);
const DENIED_DEV_SERVER_ENV_PREFIXES = ['LD_', 'DYLD_', 'BASH_FUNC_'];

export function isDeniedDevServerEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    DENIED_DEV_SERVER_ENV.has(upper) ||
    DENIED_DEV_SERVER_ENV_PREFIXES.some((p) => upper.startsWith(p))
  );
}

class FrameError extends Error {}

/** Echo at most a short, printable prefix of a peer-supplied type in errors. */
function describeType(type: unknown): string {
  const raw = typeof type === 'string' ? type : typeof type;
  const safe = raw.replace(/[^A-Za-z0-9._:-]/g, '?');
  return safe.length > 32 ? `${safe.slice(0, 32)}...` : safe;
}

type Obj = Record<string, unknown>;

function id(o: Obj, key: string): string {
  const v = o[key];
  if (typeof v !== 'string' || !ID_RE.test(v)) throw new FrameError(`${key} must be an id`);
  return v;
}

function text(o: Obj, key: string, max = MAX_TEXT): string {
  const v = o[key];
  if (typeof v !== 'string') throw new FrameError(`${key} must be a string`);
  if (v.length > max) throw new FrameError(`${key} is too long`);
  return v;
}

function optText(o: Obj, key: string, max = 256): string | null {
  const v = o[key];
  if (v === undefined || v === null) return null;
  return text(o, key, max);
}

function int(o: Obj, key: string, min: number, max: number): number {
  const v = o[key];
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw new FrameError(`${key} must be an integer from ${min} to ${max}`);
  }
  return v;
}

function optInt(o: Obj, key: string): number | null {
  const v = o[key];
  if (v === undefined || v === null) return null;
  if (typeof v !== 'number' || !Number.isInteger(v))
    throw new FrameError(`${key} must be an integer`);
  return v;
}

function folders(o: Obj): RunnerFolder[] {
  const v = o.folders;
  if (!Array.isArray(v) || v.length > MAX_FOLDERS) throw new FrameError('folders must be a list');
  return v.map((raw) => {
    if (!raw || typeof raw !== 'object') throw new FrameError('folder must be an object');
    const f = raw as Obj;
    return { remoteProjectId: id(f, 'remoteProjectId'), folderName: text(f, 'folderName', 255) };
  });
}

function ports(o: Obj): number[] {
  const v = o.ports;
  if (!Array.isArray(v) || v.length > MAX_PORTS) throw new FrameError('ports must be a list');
  for (const p of v) {
    if (typeof p !== 'number' || !Number.isInteger(p) || p < 1 || p > 65535) {
      throw new FrameError('ports must be TCP ports');
    }
  }
  return [...new Set(v as number[])].sort((a, b) => a - b);
}

function logTail(o: Obj): string[] {
  const v = o.logTail;
  if (!Array.isArray(v) || v.length > PREVIEW_LOG_TAIL_MAX_LINES) {
    throw new FrameError('logTail must be a list');
  }
  return v.map((line) => {
    if (typeof line !== 'string') throw new FrameError('logTail lines must be strings');
    return line.length > PREVIEW_LOG_LINE_MAX_CHARS
      ? line.slice(0, PREVIEW_LOG_LINE_MAX_CHARS)
      : line;
  });
}

function turnAccess(raw: unknown): DesktopTurnAccess {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new FrameError('access must be an object');
  }
  const o = raw as Obj;
  const flag = (key: keyof DesktopTurnAccess): boolean => {
    const v = o[key];
    if (v === undefined) return false;
    if (typeof v !== 'boolean') throw new FrameError(`access.${key} must be a boolean`);
    return v;
  };
  return {
    readOnly: flag('readOnly'),
    blockCodeMutationTools: flag('blockCodeMutationTools'),
    blockGitWrites: flag('blockGitWrites'),
  };
}

const FLOW_SKILL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const FLOW_SKILL_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

function flowSecretSource(raw: unknown): FlowSecretSourceRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new FrameError('source must be an object');
  }
  const o = raw as Obj;
  if (o.kind === 'credential-request') {
    return { kind: 'credential-request', credentialRequestId: id(o, 'credentialRequestId') };
  }
  if (o.kind === 'skill') {
    const refs = o.refs;
    if (!Array.isArray(refs) || !refs.length || refs.length > FLOW_SECRET_MAX_VALUES) {
      throw new FrameError('source.refs must be a list');
    }
    return {
      kind: 'skill',
      refs: refs.map((r) => {
        const ref = (r && typeof r === 'object' ? r : {}) as Obj;
        if (typeof ref.skill !== 'string' || !FLOW_SKILL_ID_RE.test(ref.skill)) {
          throw new FrameError('source.refs[].skill must be a skill id');
        }
        if (typeof ref.key !== 'string' || !FLOW_SKILL_KEY_RE.test(ref.key)) {
          throw new FrameError('source.refs[].key must be a credential key');
        }
        return { skill: ref.skill, key: ref.key };
      }),
    };
  }
  throw new FrameError('source.kind must be credential-request or skill');
}

/** Values of a reply. Errors name the problem, never the value. */
function flowSecretValues(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new FrameError('values must be an object');
  }
  const entries = Object.entries(raw as Obj);
  if (entries.length > FLOW_SECRET_MAX_VALUES) throw new FrameError('too many values');
  const out = nameDict<string>();
  for (const [k, v] of entries) {
    if (!/^[A-Za-z0-9_./-]{1,260}$/.test(k)) throw new FrameError('a value key is not valid');
    if (typeof v !== 'string' || v.length > FLOW_SECRET_MAX_VALUE_CHARS) {
      throw new FrameError('a value is not a string of the allowed length');
    }
    out[k] = v;
  }
  return out;
}

function capabilities(o: Obj): DesktopRunnerCapability[] | undefined {
  const v = o.capabilities;
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length > 32) throw new FrameError('capabilities must be a list');
  // Unknown capabilities come from newer apps; keep only the ones this build knows.
  const known = new Set<string>(DESKTOP_RUNNER_CAPABILITIES);
  return v.filter((c): c is DesktopRunnerCapability => typeof c === 'string' && known.has(c));
}

function skillFiles(raw: unknown): RunnerSkillFile[] {
  if (!Array.isArray(raw) || raw.length > RUNNER_SKILL_FILES_MAX_COUNT) {
    throw new FrameError('skillFiles must be a list');
  }
  let total = 0;
  return raw.map((f) => {
    if (!f || typeof f !== 'object' || Array.isArray(f)) {
      throw new FrameError('skillFiles entries must be objects');
    }
    const o = f as Obj;
    const p = text(o, 'path', 512);
    if (!isSafeRunnerSkillFilePath(p)) throw new FrameError('skillFiles path is not allowed');
    const content = text(o, 'content', RUNNER_SKILL_FILE_MAX_BYTES);
    total += content.length;
    if (total > RUNNER_SKILL_FILES_MAX_TOTAL_BYTES) throw new FrameError('skillFiles is too large');
    return { path: p, content, ...(o.executable === true ? { executable: true } : {}) };
  });
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

function turnRules(raw: unknown): TurnRulesContext {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new FrameError('rules must be an object');
  }
  const o = raw as Obj;
  const list = o.personalRules;
  if (!Array.isArray(list)) {
    throw new FrameError('rules.personalRules must be a list');
  }
  let total = 0;
  const personalRules = list.map((r): ProjectRule => {
    if (!r || typeof r !== 'object' || Array.isArray(r)) {
      throw new FrameError('rules.personalRules entries must be objects');
    }
    const e = r as Obj;
    const name = text(e, 'name', 128);
    if (!name.startsWith(PERSONAL_RULE_PREFIX)) {
      throw new FrameError('rules.personalRules names must start with personal:');
    }
    const body = text(e, 'body', PERSONAL_RULE_MAX_BODY_BYTES);
    const globsRaw = e.globs;
    if (!Array.isArray(globsRaw) || globsRaw.length > 50) {
      throw new FrameError('rules.personalRules globs must be a list');
    }
    const globs = globsRaw.map((g) => {
      if (typeof g !== 'string' || g.length > 512) throw new FrameError('bad rule glob');
      return g;
    });
    const mode = e.mode;
    if (typeof mode !== 'string' || !TURN_RULE_MODES.includes(mode as ProjectRuleMode)) {
      throw new FrameError('rules.personalRules mode is not known');
    }
    const description = optText(e, 'description', 1000);
    total += turnRuleBytes({ name, description, globs, body });
    if (total > TURN_RULES_MAX_TOTAL_BYTES) throw new FrameError('rules is too large');
    return {
      name,
      source: 'personal',
      path: '',
      description,
      globs,
      alwaysApply: e.alwaysApply === true,
      mode: mode as ProjectRuleMode,
      bytes: utf8Bytes(body),
      parseError: null,
      body,
    };
  });
  return {
    personalRules,
    cardDescription: optText(o, 'cardDescription', TURN_RULES_MAX_CARD_DESCRIPTION),
  };
}

function devServerSpec(raw: unknown): LocalDevServerSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new FrameError('devServer must be an object');
  }
  const d = raw as Obj;
  const startCommand = text(d, 'startCommand', DEV_SERVER_SPEC_LIMITS.commandChars);
  if (!startCommand.trim()) throw new FrameError('devServer.startCommand is empty');
  const cwd = optText(d, 'cwd', 512);
  if (cwd && (cwd.startsWith('/') || cwd.startsWith('\\') || /^[A-Za-z]:/.test(cwd))) {
    throw new FrameError('devServer.cwd must be relative');
  }
  if (cwd && cwd.split(/[\\/]+/).includes('..')) {
    throw new FrameError('devServer.cwd must stay inside the folder');
  }
  const envRaw = d.env ?? {};
  if (!envRaw || typeof envRaw !== 'object' || Array.isArray(envRaw)) {
    throw new FrameError('devServer.env must be an object');
  }
  const entries = Object.entries(envRaw as Obj);
  if (entries.length > MAX_ENV_ENTRIES) throw new FrameError('devServer.env has too many entries');
  const env: Record<string, string> = {};
  // A spec is parsed on the Hub and again on each hop, after the denied names
  // left `env`; keep the names an earlier pass dropped so the person still sees them.
  const droppedEnv: string[] = [];
  const priorDropped = Array.isArray(d.droppedEnv) ? d.droppedEnv : [];
  for (const k of priorDropped.slice(0, MAX_ENV_ENTRIES)) {
    if (typeof k === 'string' && ENV_KEY_RE.test(k) && isDeniedDevServerEnvName(k)) {
      if (!droppedEnv.includes(k)) droppedEnv.push(k);
    }
  }
  for (const [k, v] of entries) {
    if (
      !ENV_KEY_RE.test(k) ||
      k.length > DEV_SERVER_SPEC_LIMITS.envKeyChars ||
      typeof v !== 'string' ||
      v.length > DEV_SERVER_SPEC_LIMITS.envValueChars
    ) {
      throw new FrameError('devServer.env must map names to strings');
    }
    if (isDeniedDevServerEnvName(k)) {
      if (!droppedEnv.includes(k)) droppedEnv.push(k);
    } else env[k] = v;
  }
  const port = d.port === undefined || d.port === null ? null : int(d, 'port', 1, 65535);
  return {
    startCommand,
    buildCommand: optText(d, 'buildCommand', DEV_SERVER_SPEC_LIMITS.commandChars),
    cwd,
    env,
    port,
    ...(droppedEnv.length > 0 ? { droppedEnv } : {}),
  };
}

function turnSentFrom(v: unknown): TurnSentFrom {
  if (!v || typeof v !== 'object' || Array.isArray(v)) {
    throw new FrameError('sentFrom must be an object');
  }
  const o = v as Obj;
  return {
    machineId: o.machineId === undefined || o.machineId === null ? null : id(o, 'machineId'),
    sessionName: optText(o, 'sessionName', 256),
  };
}

function turnAutomation(v: unknown): TurnAutomation {
  if (!v || typeof v !== 'object' || Array.isArray(v)) {
    throw new FrameError('automation must be an object');
  }
  const o = v as Obj;
  const source = o.source;
  if (
    typeof source !== 'string' ||
    !(DESKTOP_TURN_SOURCE_KINDS as readonly string[]).includes(source)
  ) {
    throw new FrameError('automation.source is not a known source');
  }
  return {
    source: source as DesktopTurnSourceKind,
    actingForUserId: text(o, 'actingForUserId', 256),
    ref: optText(o, 'ref', 256),
  };
}

function reviewTurnSpec(raw: unknown): ReviewTurnSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new FrameError('review must be an object');
  }
  const o = raw as Obj;
  return {
    userPrompt: text(o, 'userPrompt'),
    reviewCorpus: optText(o, 'reviewCorpus', MAX_TEXT),
    tailReminder: text(o, 'tailReminder', 16_000),
    ...(o.rememberEngine === true ? { rememberEngine: true } : {}),
    ...(o.reportReadStats === true ? { reportReadStats: true } : {}),
    ...(o.reportSpend === true ? { reportSpend: true } : {}),
  };
}

/** A reviewer engine the machine reports; an unknown one from a newer app is dropped. */
function reviewerEngine(o: Obj): { reviewerEngine?: string } {
  return isMachineReviewEngine(o.reviewerEngine) ? { reviewerEngine: o.reviewerEngine } : {};
}

function engineFailure(raw: unknown): { engineFailure?: EngineStartFailure } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const o = raw as Obj;
  if (typeof o.engine !== 'string' || !/^[a-z0-9-]{1,40}$/.test(o.engine)) return {};
  if (!isEngineStartFailureKind(o.kind)) return {};
  const usable = Array.isArray(o.usableEngines)
    ? o.usableEngines.filter((e): e is string => isMachineReviewEngine(e)).slice(0, 8)
    : undefined;
  return {
    engineFailure: {
      engine: o.engine,
      kind: o.kind,
      ...(typeof o.ref === 'string' && /^[a-f0-9]{4,32}$/.test(o.ref) ? { ref: o.ref } : {}),
      ...(usable ? { usableEngines: usable } : {}),
    },
  };
}

/** A branch name the machine may pass to git: no option or refspec syntax. */
function branchName(o: Obj, key: string): string {
  const v = text(o, key, WORKSPACE_BRANCH_MAX);
  if (!v.trim() || v.startsWith('-') || /[\s:~^?*[\\]|\.\.|@\{/.test(v)) {
    throw new FrameError(`${key} is not a branch name`);
  }
  return v;
}

function reviewDiff(raw: unknown): ReviewDiffPayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new FrameError('diff must be an object');
  }
  const o = raw as Obj;
  const sha = (key: string): string => {
    const v = text(o, key, 64);
    if (!SHA_RE.test(v)) throw new FrameError(`${key} must be a commit id`);
    return v;
  };
  const flag = (key: string): boolean => o[key] === true;
  return {
    baseSha: sha('baseSha'),
    headSha: sha('headSha'),
    changedFiles: stringList(o, 'changedFiles', REVIEW_DIFF_MAX_FILES, 4096),
    unifiedDiff: text(o, 'unifiedDiff'),
    omittedFileCount: int(o, 'omittedFileCount', 0, REVIEW_DIFF_MAX_FILES * 10),
    omittedFiles: stringList(o, 'omittedFiles', REVIEW_DIFF_MAX_FILES, 4096),
    severedPatch: flag('severedPatch'),
    diffDegraded: flag('diffDegraded'),
    fileListUnavailable: flag('fileListUnavailable'),
    ...(typeof o.baseNote === 'string' && o.baseNote.trim()
      ? { baseNote: o.baseNote.trim().slice(0, 1000) }
      : {}),
    ...(o.baseSource === 'remote' || o.baseSource === 'local' || o.baseSource === 'none'
      ? { baseSource: o.baseSource }
      : {}),
    ...(typeof o.baseRemote === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(o.baseRemote)
      ? { baseRemote: o.baseRemote }
      : {}),
  };
}

function reviewBranchRefs(raw: unknown): ReviewBranchRef[] {
  if (!Array.isArray(raw)) throw new FrameError('branches must be a list');
  if (raw.length > REVIEW_BRANCHES_FRAME_MAX) throw new FrameError('branches is too long');
  const out: ReviewBranchRef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const b = item as Obj;
    // A name that is not a safe branch name is dropped, not trusted.
    if (!isReviewBranchName(b.name)) continue;
    const at = b.committedAt;
    const names = Array.isArray(b.remotes)
      ? b.remotes
          .filter(
            (r): r is string =>
              typeof r === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(r),
          )
          .slice(0, 20)
      : [];
    out.push({
      name: b.name,
      local: b.local === true,
      remote: b.remote === true || names.length > 0,
      ...(names.length ? { remotes: names } : {}),
      committedAt: typeof at === 'number' && Number.isInteger(at) && at >= 0 ? at : null,
    });
  }
  return out;
}

function finalizeGitState(raw: unknown): FinalizeGitState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new FrameError('state must be an object');
  }
  const o = raw as Obj;
  const headSha = text(o, 'headSha', 64);
  if (!SHA_RE.test(headSha)) throw new FrameError('headSha must be a commit id');
  const state: FinalizeGitState = {
    branch: optText(o, 'branch', WORKSPACE_BRANCH_MAX),
    headSha,
    dirtyFiles: stringList(o, 'dirtyFiles', FINALIZE_GIT_MAX_FILES, 4096),
  };
  if (o.rebase !== undefined) state.rebase = oneOf(o, 'rebase', FINALIZE_GIT_REBASE_OUTCOMES);
  if (o.conflictFiles !== undefined) {
    state.conflictFiles = stringList(o, 'conflictFiles', FINALIZE_GIT_MAX_FILES, 4096);
  }
  if (o.overlapFiles !== undefined) {
    state.overlapFiles = stringList(o, 'overlapFiles', FINALIZE_GIT_MAX_FILES, 4096);
  }
  return state;
}

/**
 * The Hub's default worker cap from `welcome`. Only shown to the user, so a
 * missing or out-of-range value is dropped instead of refusing the welcome.
 */
function defaultWorkerSessionCap(o: Obj): { defaultWorkerSessionCap?: number } {
  const v = o.defaultWorkerSessionCap;
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 32
    ? { defaultWorkerSessionCap: v }
    : {};
}

/** Optional `workerSessionCap`: a whole number from 1 to 32. */
function workerSessionCap(o: Obj): { workerSessionCap?: number } {
  return o.workerSessionCap === undefined
    ? {}
    : { workerSessionCap: int(o, 'workerSessionCap', 1, 32) };
}

function bool(o: Obj, key: string): boolean {
  const v = o[key];
  if (typeof v !== 'boolean') throw new FrameError(`${key} must be a boolean`);
  return v;
}

function optUrl(o: Obj, key: string): string | null {
  return optText(o, key, 4096);
}

/** At least one branch, so a frame that names none cannot let a default-branch push through. */
function protectedBranches(o: Obj): string[] {
  const list = stringList(o, 'protectedBranches', 8, WORKSPACE_BRANCH_MAX).filter((b) => b.trim());
  if (list.length === 0) throw new FrameError('protectedBranches must name the default branch');
  return list;
}

function stringList(o: Obj, key: string, maxItems: number, maxChars: number): string[] {
  const v = o[key];
  if (!Array.isArray(v) || v.length > maxItems) throw new FrameError(`${key} must be a list`);
  return v.map((item) => {
    if (typeof item !== 'string') throw new FrameError(`${key} must hold strings`);
    return item.length > maxChars ? item.slice(0, maxChars) : item;
  });
}

const SCREENCAST_STATUSES = new Set<ScreencastStatus>(['waiting', 'live', 'closed']);
const SCREENCAST_INPUT_CODES = new Set<ScreencastInputErrorCode>([
  'no_browser',
  'agent_busy',
  'unsupported',
  'input_failed',
  'refused',
]);
const COORD_MAX = 100_000;

function coord(o: Obj, key: string): number {
  const v = o[key];
  if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > COORD_MAX) {
    throw new FrameError(`${key} must be a coordinate`);
  }
  return v;
}

function sitePolicyEntry(raw: unknown): SitePolicyEntry {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new FrameError('entry must be an object');
  }
  const e = raw as Obj;
  return {
    domain: text(e, 'domain', 253),
    policy: oneOf(e, 'policy', ['allow', 'ask', 'block'] as const),
  };
}

function oneOf<T extends string>(o: Obj, key: string, allowed: readonly T[]): T {
  const v = o[key];
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) {
    throw new FrameError(`${key} must be one of ${allowed.join(', ')}`);
  }
  return v as T;
}

function viewerInput(raw: unknown): ScreencastViewerInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new FrameError('input must be an object');
  }
  const i = raw as Obj;
  switch (i.kind) {
    case 'mouse':
      return {
        kind: 'mouse',
        type: oneOf(i, 'type', ['move', 'down', 'up', 'click'] as const),
        x: coord(i, 'x'),
        y: coord(i, 'y'),
        ...(i.button !== undefined
          ? { button: oneOf(i, 'button', ['left', 'right', 'middle'] as const) }
          : {}),
        ...(i.clickCount !== undefined ? { clickCount: int(i, 'clickCount', 1, 3) } : {}),
      };
    case 'wheel':
      return {
        kind: 'wheel',
        x: coord(i, 'x'),
        y: coord(i, 'y'),
        deltaX: coord(i, 'deltaX'),
        deltaY: coord(i, 'deltaY'),
      };
    case 'key': {
      const key = text(i, 'key', 32);
      if (!key) throw new FrameError('key is empty');
      let modifiers: { alt?: boolean; ctrl?: boolean; meta?: boolean; shift?: boolean } | undefined;
      if (i.modifiers !== undefined) {
        const m = i.modifiers;
        if (!m || typeof m !== 'object' || Array.isArray(m)) {
          throw new FrameError('modifiers must be an object');
        }
        modifiers = {};
        for (const name of ['alt', 'ctrl', 'meta', 'shift'] as const) {
          const v = (m as Obj)[name];
          if (v === undefined) continue;
          if (typeof v !== 'boolean') throw new FrameError('modifiers must be booleans');
          modifiers[name] = v;
        }
      }
      return {
        kind: 'key',
        type: oneOf(i, 'type', ['press', 'down', 'up'] as const),
        key,
        ...(modifiers ? { modifiers } : {}),
      };
    }
    case 'text': {
      const t = text(i, 'text', 4000);
      if (!t) throw new FrameError('text is empty');
      return { kind: 'text', text: t };
    }
    default:
      throw new FrameError('input kind is not supported');
  }
}

/** `surface: 'script'` when the frame says so; any other value means the preview window. */
function scriptSurface(o: Obj): { surface?: 'script' } {
  return o.surface === 'script' ? { surface: 'script' } : {};
}

function viewport(o: Obj): { width: number; height: number } | null {
  const v = o.viewport;
  if (v === undefined || v === null) return null;
  if (typeof v !== 'object' || Array.isArray(v)) throw new FrameError('viewport must be an object');
  return {
    width: int(v as Obj, 'width', 1, MAX_DIMENSION),
    height: int(v as Obj, 'height', 1, MAX_DIMENSION),
  };
}

function verifyScreenshot(raw: unknown): RunnerVerifyRecordFrame['screenshot'] {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new FrameError('screenshot must be an object');
  }
  const s = raw as Obj;
  const data = base64(s, 'data', VERIFY_SCREENSHOT_MAX_BASE64);
  return { mime: oneOf(s, 'mime', ['image/jpeg', 'image/png'] as const), data };
}

function featureRefs(o: Obj): VerifyFeatureRef[] {
  const v = o.features;
  if (!Array.isArray(v) || v.length > VERIFY_FEATURES_MAX) {
    throw new FrameError('features must be a list');
  }
  return v.map((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new FrameError('features must hold objects');
    }
    const f = raw as Obj;
    return { featureId: text(f, 'featureId', 128), fingerprint: text(f, 'fingerprint', 128) };
  });
}

function evidenceEntry(raw: unknown): VerifyEvidenceEntry {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new FrameError('evidence must hold objects');
  }
  const e = raw as Obj;
  return {
    id: text(e, 'id', 128),
    featureId: text(e, 'featureId', 128),
    featureName: text(e, 'featureName', 256),
    proof: stringList(e, 'proof', 50, 1000),
    result: oneOf(e, 'result', VERIFY_RESULTS),
    commitSha: optText(e, 'commitSha', 64),
    fingerprint: optText(e, 'fingerprint', 128),
    note: optText(e, 'note', 2000),
    artifactId: optText(e, 'artifactId', 128),
    createdBy: optText(e, 'createdBy', 128),
    createdAt: text(e, 'createdAt', 64),
  };
}

function base64(o: Obj, key: string, max = MAX_TEXT): string {
  const v = text(o, key, max);
  if (v.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(v)) {
    throw new FrameError(`${key} must be base64`);
  }
  return v;
}

function turnAttachments(v: unknown): TurnAttachment[] {
  if (!Array.isArray(v) || v.length > TURN_ATTACHMENTS_MAX) {
    throw new FrameError('attachments must be a short list');
  }
  return v.map((e) => {
    if (!e || typeof e !== 'object' || Array.isArray(e)) {
      throw new FrameError('attachments entries must be objects');
    }
    const a = e as Obj;
    const filename = text(a, 'filename', 200);
    if (!isTurnAttachmentFilename(filename)) {
      throw new FrameError('attachment filename is invalid');
    }
    return {
      filename,
      originalName: optText(a, 'originalName', 512),
      contentType: optText(a, 'contentType', 255),
      data: base64(a, 'data', RUNNER_FRAME_MAX_CHARS),
    };
  });
}

function decode(raw: unknown): Obj {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    if (raw.length > RUNNER_FRAME_MAX_CHARS) throw new FrameError('frame is too large');
    try {
      value = JSON.parse(raw);
    } catch {
      throw new FrameError('frame is not JSON');
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new FrameError('frame must be an object');
  }
  return value as Obj;
}

function shared(o: Obj): PtyDataFrame | PingFrame | PongFrame | null {
  switch (o.type) {
    case 'pty-data':
      return { type: 'pty-data', sessionId: id(o, 'sessionId'), data: base64(o, 'data') };
    case 'ping':
    case 'pong':
      return { type: o.type, at: int(o, 'at', 0, Number.MAX_SAFE_INTEGER) };
    default:
      return null;
  }
}

function runnerFrame(o: Obj): RunnerToHubFrame {
  const common = shared(o);
  if (common) return common;
  switch (o.type) {
    case 'hello': {
      const caps = capabilities(o);
      return {
        type: 'hello',
        protocolVersion: int(o, 'protocolVersion', 1, 1_000_000),
        machineId: id(o, 'machineId'),
        machineName: text(o, 'machineName', 255),
        appVersion: text(o, 'appVersion', 64),
        folders: folders(o),
        ...(caps ? { capabilities: caps } : {}),
        ...(o.automatedTurns !== undefined ? { automatedTurns: bool(o, 'automatedTurns') } : {}),
        ...workerSessionCap(o),
        ...reviewerEngine(o),
      };
    }
    case 'runner-settings':
      return {
        type: 'runner-settings',
        automatedTurns: bool(o, 'automatedTurns'),
        ...workerSessionCap(o),
        ...reviewerEngine(o),
      };
    case 'folders':
      return { type: 'folders', folders: folders(o) };
    case 'event': {
      const event = o.event;
      if (!event || typeof event !== 'object' || Array.isArray(event)) {
        throw new FrameError('event must be an object');
      }
      return {
        type: 'event',
        turnId: id(o, 'turnId'),
        sessionId: id(o, 'sessionId'),
        event: event as Obj,
      };
    }
    case 'turn-done':
      return {
        type: 'turn-done',
        turnId: id(o, 'turnId'),
        sessionId: id(o, 'sessionId'),
        ...(o.cancelled === true ? { cancelled: true } : {}),
        ...(o.stoppedOnMachine === true ? { stoppedOnMachine: true } : {}),
        ...(o.cancelled === true && o.unexplainedCancel === 'mode_change'
          ? { unexplainedCancel: 'mode_change' as const }
          : {}),
      };
    case 'turn-error': {
      const code = o.code as TurnErrorCode;
      if (!TURN_ERROR_CODES.has(code)) throw new FrameError('code is not a turn error code');
      return {
        type: 'turn-error',
        turnId: id(o, 'turnId'),
        sessionId: id(o, 'sessionId'),
        code,
        message: text(o, 'message', 4096),
        ...(code === 'engine_unavailable' ? engineFailure(o.engineFailure) : {}),
        ...(code === 'failed' && o.reason === 'worktree_unreadable'
          ? { reason: 'worktree_unreadable' as const }
          : {}),
      };
    }
    case 'pty-exit':
      return {
        type: 'pty-exit',
        sessionId: id(o, 'sessionId'),
        exitCode: optInt(o, 'exitCode'),
        signal: optInt(o, 'signal'),
      };
    case 'pty-error':
      return {
        type: 'pty-error',
        sessionId: id(o, 'sessionId'),
        message: text(o, 'message', 4096),
      };
    case 'workspace': {
      const note = optText(o, 'note', WORKSPACE_NOTE_MAX);
      const folderName = text(o, 'folderName', 255);
      if (!folderName || /[\\/]/.test(folderName)) {
        throw new FrameError('folderName must be a folder name, not a path');
      }
      return {
        type: 'workspace',
        sessionId: id(o, 'sessionId'),
        branch: optText(o, 'branch', WORKSPACE_BRANCH_MAX) || null,
        folderName,
        ...(note ? { note } : {}),
      };
    }
    case 'preview-status': {
      const server = o.server as LocalPreviewServerStatus;
      if (!PREVIEW_STATUSES.has(server)) throw new FrameError('server is not a preview status');
      return {
        type: 'preview-status',
        sessionId: id(o, 'sessionId'),
        ports: ports(o),
        server,
        message: optText(o, 'message', 4096),
        logTail: logTail(o),
      };
    }
    case 'screencast-state': {
      const status = o.status as ScreencastStatus;
      if (!SCREENCAST_STATUSES.has(status))
        throw new FrameError('status is not a screencast status');
      return {
        type: 'screencast-state',
        sessionId: id(o, 'sessionId'),
        status,
        url: optUrl(o, 'url'),
        viewport: viewport(o),
        busy: bool(o, 'busy'),
        ...scriptSurface(o),
      };
    }
    case 'screencast-frame':
      return {
        type: 'screencast-frame',
        sessionId: id(o, 'sessionId'),
        data: base64(o, 'data', SCREENCAST_FRAME_MAX_BASE64),
        width: int(o, 'width', 1, MAX_DIMENSION),
        height: int(o, 'height', 1, MAX_DIMENSION),
        viewportWidth: int(o, 'viewportWidth', 1, MAX_DIMENSION),
        viewportHeight: int(o, 'viewportHeight', 1, MAX_DIMENSION),
        url: optUrl(o, 'url'),
        ...scriptSurface(o),
      };
    case 'screencast-input-result': {
      const ok = bool(o, 'ok');
      const code = o.code as ScreencastInputErrorCode | undefined;
      if (code !== undefined && !SCREENCAST_INPUT_CODES.has(code)) {
        throw new FrameError('code is not an input error code');
      }
      const message = optText(o, 'message', 1000);
      return {
        type: 'screencast-input-result',
        sessionId: id(o, 'sessionId'),
        inputId: id(o, 'inputId'),
        ok,
        ...(code ? { code } : {}),
        ...(message !== null ? { message } : {}),
        ...(o.url !== undefined ? { url: optUrl(o, 'url') } : {}),
      };
    }
    case 'site-policy':
      return { type: 'site-policy', requestId: id(o, 'requestId'), sessionId: id(o, 'sessionId') };
    case 'site-approval': {
      const action = text(o, 'action', 64);
      if (!/^devtools_[a-z0-9_]{1,55}$/.test(action)) {
        throw new FrameError('action must be a devtools_ action');
      }
      return {
        type: 'site-approval',
        requestId: id(o, 'requestId'),
        sessionId: id(o, 'sessionId'),
        kind: oneOf(o, 'kind', DEVTOOLS_ACTION_KINDS),
        action,
        url: text(o, 'url', 4096),
        description: text(o, 'description', 300),
      };
    }
    case 'site-approval-cancel':
      return {
        type: 'site-approval-cancel',
        requestId: id(o, 'requestId'),
        sessionId: id(o, 'sessionId'),
      };
    case 'approval-request': {
      const domain = optText(o, 'domain', 253);
      return {
        type: 'approval-request',
        requestId: id(o, 'requestId'),
        sessionId: id(o, 'sessionId'),
        action: text(o, 'action', 64),
        target: text(o, 'target', 500),
        details: text(o, 'details', 2000),
        ...(domain ? { domain } : {}),
      };
    }
    case 'approval-request-cancel':
      return {
        type: 'approval-request-cancel',
        requestId: id(o, 'requestId'),
        sessionId: id(o, 'sessionId'),
      };
    case 'chrome-op': {
      const action = o.action;
      if (!action || typeof action !== 'object' || Array.isArray(action)) {
        throw new FrameError('action must be an object');
      }
      if (typeof (action as { op?: unknown }).op !== 'string') {
        throw new FrameError('action.op must be text');
      }
      const timeoutMs = o.timeoutMs;
      return {
        type: 'chrome-op',
        requestId: id(o, 'requestId'),
        sessionId: id(o, 'sessionId'),
        action: action as DevtoolsRequest['action'],
        ...(typeof o.expectOrigin === 'string' || o.expectOrigin === null
          ? { expectOrigin: (o.expectOrigin as string | null)?.slice(0, 4096) ?? null }
          : {}),
        ...(typeof o.expectRequestUrl === 'string'
          ? { expectRequestUrl: o.expectRequestUrl.slice(0, 16_384) }
          : {}),
        ...(typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
          ? { timeoutMs: Math.min(Math.floor(timeoutMs), 600_000) }
          : {}),
      };
    }
    case 'flow-secret':
      return {
        type: 'flow-secret',
        requestId: id(o, 'requestId'),
        sessionId: id(o, 'sessionId'),
        source: flowSecretSource(o.source),
      };
    case 'verify-record':
      return {
        type: 'verify-record',
        requestId: id(o, 'requestId'),
        sessionId: id(o, 'sessionId'),
        featureId: text(o, 'featureId', 128),
        featureName: text(o, 'featureName', 256),
        proof: stringList(o, 'proof', 50, 1000),
        result: oneOf(o, 'result', VERIFY_RESULTS),
        headSha: optText(o, 'headSha', 64),
        fingerprint: text(o, 'fingerprint', 128),
        note: optText(o, 'note', 2000),
        screenshot: verifyScreenshot(o.screenshot),
        features: featureRefs(o),
      };
    case 'verify-evidence':
      return {
        type: 'verify-evidence',
        requestId: id(o, 'requestId'),
        sessionId: id(o, 'sessionId'),
        features: featureRefs(o),
      };
    case 'push-result': {
      const ok = bool(o, 'ok');
      const requestId = id(o, 'requestId');
      const sessionId = id(o, 'sessionId');
      if (ok) {
        const branch = text(o, 'branch', WORKSPACE_BRANCH_MAX);
        if (!branch.trim()) throw new FrameError('branch is empty');
        const headSha = text(o, 'headSha', 64);
        if (!SHA_RE.test(headSha)) throw new FrameError('headSha must be a commit id');
        return { type: 'push-result', requestId, sessionId, ok, branch, headSha };
      }
      return {
        type: 'push-result',
        requestId,
        sessionId,
        ok,
        code: oneOf(o, 'code', PUSH_ERROR_CODES),
        message: text(o, 'message', 4096),
      };
    }
    case 'adopt-result': {
      const ok = bool(o, 'ok');
      const requestId = id(o, 'requestId');
      const sessionId = id(o, 'sessionId');
      if (ok) return { type: 'adopt-result', requestId, sessionId, ok };
      return {
        type: 'adopt-result',
        requestId,
        sessionId,
        ok,
        code: oneOf(o, 'code', ADOPT_ERROR_CODES),
        message: text(o, 'message', 4096),
      };
    }
    case 'review-diff-result': {
      const ok = bool(o, 'ok');
      const requestId = id(o, 'requestId');
      const sessionId = id(o, 'sessionId');
      if (ok)
        return { type: 'review-diff-result', requestId, sessionId, ok, diff: reviewDiff(o.diff) };
      return {
        type: 'review-diff-result',
        requestId,
        sessionId,
        ok,
        code: oneOf(o, 'code', REVIEW_DIFF_ERROR_CODES),
        message: text(o, 'message', 4096),
      };
    }
    case 'code-files-result': {
      const status = int(o, 'status', 100, 599);
      const body = o.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new FrameError('body must be an object');
      }
      return {
        type: 'code-files-result',
        requestId: id(o, 'requestId'),
        sessionId: id(o, 'sessionId'),
        status,
        body: body as Record<string, unknown>,
      };
    }
    case 'review-branches-result': {
      const ok = bool(o, 'ok');
      const requestId = id(o, 'requestId');
      const sessionId = id(o, 'sessionId');
      if (ok) {
        return {
          type: 'review-branches-result',
          requestId,
          sessionId,
          ok,
          branches: reviewBranchRefs(o.branches),
        };
      }
      return {
        type: 'review-branches-result',
        requestId,
        sessionId,
        ok,
        code: oneOf(o, 'code', REVIEW_DIFF_ERROR_CODES),
        message: text(o, 'message', 4096),
      };
    }
    case 'finalize-git-result': {
      const ok = bool(o, 'ok');
      const requestId = id(o, 'requestId');
      const sessionId = id(o, 'sessionId');
      if (ok) {
        return {
          type: 'finalize-git-result',
          requestId,
          sessionId,
          ok,
          state: finalizeGitState(o.state),
        };
      }
      return {
        type: 'finalize-git-result',
        requestId,
        sessionId,
        ok,
        code: oneOf(o, 'code', FINALIZE_GIT_ERROR_CODES),
        message: text(o, 'message', 4096),
        ...(o.state ? { state: finalizeGitState(o.state) } : {}),
      };
    }
    case 'worktree-cleanup-confirm':
      return {
        type: 'worktree-cleanup-confirm',
        cleanupId: id(o, 'cleanupId'),
        sessionId: id(o, 'sessionId'),
      };
    case 'worktree-cleanup-result':
      return {
        type: 'worktree-cleanup-result',
        cleanupId: id(o, 'cleanupId'),
        sessionId: id(o, 'sessionId'),
        outcome: oneOf(o, 'outcome', CLEANUP_OUTCOMES),
        folderName: text(o, 'folderName', 255),
        branch: optText(o, 'branch', WORKSPACE_BRANCH_MAX),
        branchKept: bool(o, 'branchKept'),
        message: text(o, 'message', 4096),
      };
    default:
      throw new FrameError(`unknown frame type ${describeType(o.type)}`);
  }
}

function hubFrame(o: Obj): HubToRunnerFrame {
  const common = shared(o);
  if (common) return common;
  switch (o.type) {
    case 'welcome':
      return {
        type: 'welcome',
        protocolVersion: int(o, 'protocolVersion', 1, 1_000_000),
        userId: text(o, 'userId', 256),
        ...defaultWorkerSessionCap(o),
      };
    case 'turn':
      return {
        type: 'turn',
        turnId: id(o, 'turnId'),
        sessionId: id(o, 'sessionId'),
        remoteProjectId: id(o, 'remoteProjectId'),
        agentId: id(o, 'agentId'),
        agentRole: optText(o, 'agentRole', 64),
        engine: id(o, 'engine'),
        model: optText(o, 'model', 128),
        message: text(o, 'message'),
        systemPrompt: text(o, 'systemPrompt'),
        cliSessionId: optText(o, 'cliSessionId', 256),
        ...(o.devServer ? { devServer: devServerSpec(o.devServer) } : {}),
        ...(o.access ? { access: turnAccess(o.access) } : {}),
        ...(o.automation ? { automation: turnAutomation(o.automation) } : {}),
        ...(o.sentFrom ? { sentFrom: turnSentFrom(o.sentFrom) } : {}),
        ...(o.skillFiles ? { skillFiles: skillFiles(o.skillFiles) } : {}),
        ...(o.rules ? { rules: turnRules(o.rules) } : {}),
        ...(o.review ? { review: reviewTurnSpec(o.review) } : {}),
        ...(o.newConversation === true ? { newConversation: true } : {}),
        ...(typeof o.sessionMode === 'string' && /^[a-z][a-z-]{0,31}$/.test(o.sessionMode)
          ? { sessionMode: o.sessionMode }
          : {}),
        ...(isFinalizeAutomationLevel(o.finalizeAutomation)
          ? { finalizeAutomation: o.finalizeAutomation }
          : {}),
        ...(typeof o.sessionName === 'string' && o.sessionName.trim()
          ? { sessionName: o.sessionName.trim().slice(0, SESSION_NAME_MAX) }
          : {}),
        ...(o.sitePolicy === true ? { sitePolicy: true } : {}),
        ...(o.flowSecrets === true ? { flowSecrets: true } : {}),
        ...((TURN_APPROVALS as readonly unknown[]).includes(o.approvals)
          ? { approvals: o.approvals as TurnApprovals }
          : {}),
        ...(o.chrome === true ? { chrome: true } : {}),
        ...(o.toolImages === true ? { toolImages: true } : {}),
        ...(typeof o.baseBranch === 'string' && o.baseBranch.trim()
          ? { baseBranch: branchName(o, 'baseBranch') }
          : {}),
        ...(typeof o.checkoutBranch === 'string' && o.checkoutBranch.trim()
          ? { checkoutBranch: branchName(o, 'checkoutBranch') }
          : {}),
        ...(o.attachments ? { attachments: turnAttachments(o.attachments) } : {}),
      };
    case 'review-diff':
      return {
        type: 'review-diff',
        requestId: id(o, 'requestId'),
        sessionId: id(o, 'sessionId'),
        remoteProjectId: id(o, 'remoteProjectId'),
        baseBranch: branchName(o, 'baseBranch'),
        ...(o.scope === 'working_tree' ? { scope: 'working_tree' as const } : {}),
        ...(o.strictBase === true ? { strictBase: true } : {}),
      };
    case 'code-files': {
      const path = optText(o, 'path', 4096);
      const sha = optText(o, 'sha', 64);
      const content = o.content === undefined ? null : text(o, 'content', CODE_FILES_CONTENT_MAX);
      const version = optText(o, 'version', 128);
      return {
        type: 'code-files',
        requestId: id(o, 'requestId'),
        sessionId: id(o, 'sessionId'),
        remoteProjectId: id(o, 'remoteProjectId'),
        op: oneOf(o, 'op', CODE_FILES_OPS),
        ...(path !== null ? { path } : {}),
        ...(sha !== null ? { sha } : {}),
        ...(typeof o.baseBranch === 'string' && o.baseBranch.trim()
          ? { baseBranch: branchName(o, 'baseBranch') }
          : {}),
        ...(content !== null ? { content } : {}),
        ...(version !== null ? { version } : {}),
        ...(o.committed === true ? { committed: true as const } : {}),
      };
    }
    case 'review-branches': {
      const query = optText(o, 'query', 200);
      return {
        type: 'review-branches',
        requestId: id(o, 'requestId'),
        sessionId: id(o, 'sessionId'),
        remoteProjectId: id(o, 'remoteProjectId'),
        ...(query && query.trim() ? { query: query.trim() } : {}),
      };
    }
    case 'finalize-git':
      return {
        type: 'finalize-git',
        requestId: id(o, 'requestId'),
        sessionId: id(o, 'sessionId'),
        remoteProjectId: id(o, 'remoteProjectId'),
        op: oneOf(o, 'op', FINALIZE_GIT_OPS),
        baseBranch: branchName(o, 'baseBranch'),
        ...(typeof o.expectedBranch === 'string'
          ? { expectedBranch: branchName(o, 'expectedBranch') }
          : {}),
        ...(o.changedFiles === true ? { changedFiles: true } : {}),
      };
    case 'cancel':
      return {
        type: 'cancel',
        turnId: id(o, 'turnId'),
        ...(o.reason === 'mode_change' ? { reason: 'mode_change' as const } : {}),
      };
    case 'pty-open':
      return {
        type: 'pty-open',
        sessionId: id(o, 'sessionId'),
        remoteProjectId: id(o, 'remoteProjectId'),
        cols: int(o, 'cols', 1, MAX_DIMENSION),
        rows: int(o, 'rows', 1, MAX_DIMENSION),
      };
    case 'pty-resize':
      return {
        type: 'pty-resize',
        sessionId: id(o, 'sessionId'),
        cols: int(o, 'cols', 1, MAX_DIMENSION),
        rows: int(o, 'rows', 1, MAX_DIMENSION),
      };
    case 'pty-close':
      return { type: 'pty-close', sessionId: id(o, 'sessionId') };
    case 'preview-watch':
      return {
        type: 'preview-watch',
        sessionId: id(o, 'sessionId'),
        remoteProjectId: id(o, 'remoteProjectId'),
      };
    case 'preview-start':
      return {
        type: 'preview-start',
        sessionId: id(o, 'sessionId'),
        remoteProjectId: id(o, 'remoteProjectId'),
        devServer: devServerSpec(o.devServer),
      };
    case 'preview-stop':
      return { type: 'preview-stop', sessionId: id(o, 'sessionId') };
    case 'screencast-start':
      return {
        type: 'screencast-start',
        sessionId: id(o, 'sessionId'),
        remoteProjectId: id(o, 'remoteProjectId'),
        maxWidth: int(o, 'maxWidth', 16, MAX_DIMENSION),
        maxHeight: int(o, 'maxHeight', 16, MAX_DIMENSION),
        quality: int(o, 'quality', 10, 100),
        ...(o.script === true ? { script: true } : {}),
      };
    case 'screencast-stop':
      return { type: 'screencast-stop', sessionId: id(o, 'sessionId') };
    case 'screencast-input':
      return {
        type: 'screencast-input',
        sessionId: id(o, 'sessionId'),
        inputId: id(o, 'inputId'),
        input: viewerInput(o.input),
        ...scriptSurface(o),
      };
    case 'screencast-navigate':
      return {
        type: 'screencast-navigate',
        sessionId: id(o, 'sessionId'),
        inputId: id(o, 'inputId'),
        url: text(o, 'url', 4096),
      };
    case 'site-policy-reply': {
      const list = o.entries;
      if (!Array.isArray(list) || list.length > SITE_POLICY_MAX_ENTRIES) {
        throw new FrameError('entries must be a list');
      }
      const error = optText(o, 'error', 2000);
      return {
        type: 'site-policy-reply',
        requestId: id(o, 'requestId'),
        sessionId: id(o, 'sessionId'),
        ok: bool(o, 'ok'),
        ...(error !== null ? { error } : {}),
        entries: list.map(sitePolicyEntry),
      };
    }
    case 'site-approval-reply': {
      const error = optText(o, 'error', 2000);
      const notice = optText(o, 'notice', 2000);
      const markdown = optText(o, 'markdown', 8000);
      const hostDetail = optText(o, 'hostDetail', 128);
      const halt = optText(o, 'halt', 2000);
      return {
        type: 'site-approval-reply',
        requestId: id(o, 'requestId'),
        sessionId: id(o, 'sessionId'),
        ok: bool(o, 'ok'),
        proceed: bool(o, 'proceed'),
        ...(error !== null ? { error } : {}),
        ...(notice !== null ? { notice } : {}),
        ...(markdown !== null ? { markdown } : {}),
        ...(hostDetail !== null ? { hostDetail } : {}),
        ...(halt !== null ? { halt } : {}),
      };
    }
    case 'approval-request-reply': {
      const markdown = optText(o, 'markdown', 8000);
      const hostDetail = optText(o, 'hostDetail', 128);
      return {
        type: 'approval-request-reply',
        requestId: id(o, 'requestId'),
        sessionId: id(o, 'sessionId'),
        outcome: oneOf(o, 'outcome', ['local', 'granted', 'not_granted', 'error'] as const),
        ...(markdown !== null ? { markdown } : {}),
        ...(hostDetail !== null ? { hostDetail } : {}),
        ...(o.hostExit !== undefined ? { hostExit: int(o, 'hostExit', 0, 255) } : {}),
      };
    }
    case 'chrome-op-reply': {
      let result: DevtoolsResult;
      try {
        result = checkDevtoolsResult(o.result);
      } catch (err) {
        throw new FrameError(`result: ${(err as Error).message}`);
      }
      return {
        type: 'chrome-op-reply',
        requestId: id(o, 'requestId'),
        sessionId: id(o, 'sessionId'),
        result,
      };
    }
    case 'flow-secret-reply': {
      const ok = bool(o, 'ok');
      const code = o.code;
      if (code !== undefined && !(FLOW_SECRET_ERROR_CODES as readonly unknown[]).includes(code)) {
        throw new FrameError('code is not a flow secret error code');
      }
      const error = optText(o, 'error', 2000);
      return {
        type: 'flow-secret-reply',
        requestId: id(o, 'requestId'),
        sessionId: id(o, 'sessionId'),
        ok,
        ...(code !== undefined ? { code: code as FlowSecretErrorCode } : {}),
        ...(error !== null ? { error } : {}),
        ...(ok ? { values: flowSecretValues(o.values) } : {}),
      };
    }
    case 'verify-reply': {
      const list = o.evidence;
      if (!Array.isArray(list) || list.length > VERIFY_EVIDENCE_MAX_ROWS) {
        throw new FrameError('evidence must be a list');
      }
      const error = optText(o, 'error', 4096);
      const recordedId = optText(o, 'recordedId', 128);
      return {
        type: 'verify-reply',
        requestId: id(o, 'requestId'),
        sessionId: id(o, 'sessionId'),
        ok: bool(o, 'ok'),
        ...(error !== null ? { error } : {}),
        ...(recordedId !== null ? { recordedId } : {}),
        evidence: list.map(evidenceEntry),
      };
    }
    case 'adopt-branch': {
      const base = {
        type: 'adopt-branch' as const,
        requestId: id(o, 'requestId'),
        sessionId: id(o, 'sessionId'),
        remoteProjectId: id(o, 'remoteProjectId'),
      };
      // No branch: a move that carries no work still gets the machine's checks.
      if (o.branch === undefined || o.branch === null) return base;
      const headSha = text(o, 'headSha', 64);
      if (!SHA_RE.test(headSha)) throw new FrameError('headSha must be a commit id');
      return {
        ...base,
        target: oneOf(o, 'target', ['hub', 'origin'] as const),
        branch: branchName(o, 'branch'),
        headSha,
      };
    }
    case 'push-branch':
      return {
        type: 'push-branch',
        requestId: id(o, 'requestId'),
        sessionId: id(o, 'sessionId'),
        remoteProjectId: id(o, 'remoteProjectId'),
        target: oneOf(o, 'target', ['hub', 'origin'] as const),
        protectedBranches: protectedBranches(o),
      };
    case 'worktree-cleanup-confirmed':
      return {
        type: 'worktree-cleanup-confirmed',
        cleanupId: id(o, 'cleanupId'),
        sessionId: id(o, 'sessionId'),
        proceed: bool(o, 'proceed'),
        ...(o.inUse === true ? { inUse: true } : {}),
      };
    case 'worktree-cleanup': {
      const sessionId = id(o, 'sessionId');
      const worktreeName = text(o, 'worktreeName', 64);
      if (!isRunnerWorktreeName(worktreeName, sessionId)) {
        throw new FrameError("worktreeName is not this session's worktree");
      }
      const pushedSha = optText(o, 'pushedSha', 64);
      if (pushedSha !== null && !SHA_RE.test(pushedSha)) {
        throw new FrameError('pushedSha must be a commit id');
      }
      return {
        type: 'worktree-cleanup',
        cleanupId: id(o, 'cleanupId'),
        sessionId,
        remoteProjectId: id(o, 'remoteProjectId'),
        worktreeName,
        pushedSha,
      };
    }
    default:
      throw new FrameError(`unknown frame type ${describeType(o.type)}`);
  }
}

function parseWith<T>(raw: unknown, fn: (o: Obj) => T): ParseResult<T> {
  try {
    return { ok: true, frame: fn(decode(raw)) };
  } catch (err) {
    if (err instanceof FrameError) return { ok: false, error: err.message };
    throw err;
  }
}

/** Parse a frame the Hub received from a runner (string or already-decoded object). */
export function parseRunnerToHubFrame(raw: unknown): ParseResult<RunnerToHubFrame> {
  return parseWith(raw, runnerFrame);
}

/** Parse a frame a runner received from the Hub (string or already-decoded object). */
export function parseHubToRunnerFrame(raw: unknown): ParseResult<HubToRunnerFrame> {
  return parseWith(raw, hubFrame);
}

/**
 * Ports a listening app process holds that are never its page: debugger
 * attach ports (debugpy, Node's inspector, JDWP) and the ephemeral range,
 * which debug adapters and tooling pick at random. They stay in the ports
 * list, but never become the preview's primary while another port exists.
 */
const NON_PAGE_PORTS = new Set([5678, 9229, 9230, 5005]);
const EPHEMERAL_PORT_START = 49152;

export function isLikelyPagePort(port: number): boolean {
  return !NON_PAGE_PORTS.has(port) && port < EPHEMERAL_PORT_START;
}

/**
 * The port a desktop-run session's preview is on, or null when it is not
 * ready. With a configured dev-server port only that port counts (an API on
 * another port is not the preview); without one, the lowest listening port
 * that looks like a page (see isLikelyPagePort), else the lowest of all.
 * The runner, its agent tool and the Hub all decide readiness with this.
 */
export function localPreviewPort(
  ports: readonly number[],
  configuredPort: number | null,
): number | null {
  if (configuredPort !== null) return ports.includes(configuredPort) ? configuredPort : null;
  if (ports.length === 0) return null;
  const pages = ports.filter(isLikelyPagePort);
  return Math.min(...(pages.length > 0 ? pages : ports));
}

/**
 * The canonical origin of a local preview port: what `new URL(...).origin`
 * returns, so port 80 is `http://localhost`. Every origin comparison (Electron's
 * pin, the agent tool's backstop) uses this form.
 */
export function localPreviewOriginForPort(port: number): string {
  return new URL(`http://localhost:${port}`).origin;
}

/** Validate a dev-server spec built elsewhere; null when it is not usable. */
export function parseLocalDevServerSpec(raw: unknown): LocalDevServerSpec | null {
  try {
    return devServerSpec(raw);
  } catch (err) {
    if (err instanceof FrameError) return null;
    throw err;
  }
}

export function encodeFrame(frame: RunnerToHubFrame | HubToRunnerFrame): string {
  return JSON.stringify(frame);
}

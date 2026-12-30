/**
 * The bundled local server's side of a desktop runner.
 *
 * Electron main holds the WebSocket to the cloud Hub and forwards turns,
 * cancels and terminal frames here over the fork IPC channel. Nothing else
 * can reach this: there is no HTTP route, so a local agent or web page on
 * this machine cannot start turns, even though local mode skips auth.
 *
 * A turn runs through the same `handleChat` path as a normal local chat,
 * in the folder linked to the cloud project (work in place), with the
 * user's own environment and CLI login. The Hub supplies only the message,
 * engine/model and the system prompt it built. The session uses the cloud
 * session id, so the board/wiki proxy and the terminal key off the same id.
 */
import { createLocalScriptScreencast } from './local-script-screencast.js';
import { buildRunCancelledSystemMessage } from '../process-termination.js';
import { randomUUID } from 'node:crypto';
import {
  classifyEngineStartFailure,
  engineStartFailureMessage,
  MACHINE_REVIEW_ENGINES,
  sanitizeFailureText,
  type EngineStartFailure,
  type EngineStartFailureKind,
} from '../../shared/utils/engineStartFailure.js';
import { failureRef, type EnginePreflight } from './engine-preflight.js';
import { classifyEngineFailure } from '../engine-failover.js';
import { createTurnSnapshotter, type TurnSnapshotMessage } from './turn-snapshot.js';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { UploadedAttachment } from '../../shared/types/uploads.js';
import {
  DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER,
  DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER_RESULT,
  DESKTOP_RUNNER_IPC_LOCAL_CODE_MODE_FOLDER,
  DESKTOP_RUNNER_IPC_HUB_CLOSED,
  DESKTOP_RUNNER_IPC_IN,
  DESKTOP_RUNNER_IPC_OUT,
  DESKTOP_RUNNER_IPC_DEVTOOLS_OP,
  DESKTOP_RUNNER_IPC_AGENT_IDLE,
  DESKTOP_RUNNER_IPC_AGENT_ACTIVE,
  DESKTOP_RUNNER_IPC_DEVTOOLS_RESULT,
  DESKTOP_RUNNER_IPC_PREVIEW_OP,
  DESKTOP_RUNNER_IPC_PREVIEW_RESULT,
  parsePreviewExclusionsMessage,
  DESKTOP_RUNNER_IPC_PUSH,
  DESKTOP_RUNNER_IPC_FETCH,
  DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_RESULT,
  parseHubToRunnerFrame,
  type DesktopRunnerPushRequest,
  type DesktopRunnerFetchRequest,
  type HubAdoptBranchFrame,
  type HubPushBranchFrame,
  type HubPreviewStartFrame,
  type HubPreviewStopFrame,
  type HubPreviewWatchFrame,
  type HubPtyCloseFrame,
  type HubPtyOpenFrame,
  type HubPtyResizeFrame,
  type DesktopTurnAccess,
  type HubTurnFrame,
  type TurnRulesContext,
  type HubReviewDiffFrame,
  type HubCodeFilesFrame,
  type HubReviewBranchesFrame,
  type ReviewBranchRef,
  type HubFinalizeGitFrame,
  type FinalizeGitErrorCode,
  type FinalizeGitOp,
  type FinalizeGitState,
  type ReviewDiffPayload,
  type ReviewReadStats,
  type ReviewSpend,
  type ReviewSpendEvent,
  type ReviewReplyEvent,
  type ReviewTurnSpec,
  type HubVerifyReplyFrame,
  type HubSiteApprovalReplyFrame,
  type HubSitePolicyReplyFrame,
  type HubApprovalRequestReplyFrame,
  type HubFlowSecretReplyFrame,
  type HubChromeOpReplyFrame,
  type FlowSecretSourceRequest,
  type HubWorktreeCleanupFrame,
  type HubWorktreeCleanupConfirmedFrame,
  type LocalDevServerSpec,
  WORKTREE_CLEANUP_CONFIRM_TIMEOUT_MS,
  RUNNER_FRAME_MAX_CHARS,
  type PtyDataFrame,
  type RunnerToHubFrame,
  type TurnApprovals,
  type RunnerVerifyRecordFrame,
  type VerifyEvidenceEntry,
  type VerifyFeatureRef,
} from '../../shared/utils/desktopRunnerProtocol.js';
import {
  removeRunnerSkillCache,
  resolveRunnerSkillPaths,
  runnerSkillCacheDir,
  writeDeliveredSkillFiles,
} from './skill-paths.js';
import type {
  LocalPreviewDriveRequest,
  LocalPreviewDriveResult,
  LocalPreviewManager,
} from './local-preview.js';
import type { AdoptedBranchStore } from './adopted-branches.js';
import { handoffAliasFor } from './handoff-aliases.js';
import {
  currentBranch,
  gitFailureReason,
  MovedBranchMissingError,
  handoffReadiness,
  type HandoffReadiness,
  type LocalWorktreeArgs,
  type LocalWorktreeResult,
  type RemoveLocalWorktreeArgs,
  type RemoveLocalWorktreeResult,
} from './local-worktree.js';
import { createLocalCodeModeFolders } from './local-code-mode-folder.js';
import type { DevtoolsRequest, DevtoolsResult } from '../../shared/utils/devtoolsTool.js';
import { CHROME_NOT_CONNECTED_ERROR } from '../../shared/utils/chromeExtensionProtocol.js';
import type {
  DevtoolsSiteCheck,
  HubSiteAuthorizeResult,
  HubSitePolicyClient,
  HubSitePolicyLookup,
} from '../devtools/devtools-site-policy.js';
import type { HubApprovalClient, HubApprovalResult } from './desktop-approvals.js';
import type { FlowValuesResult, HubFlowSecretClient } from '../devtools/devtools-flows.js';
import { APPROVAL_TIMEOUT_MS } from '../approval-requests.js';
import { LocalFinalizeGitError } from './local-finalize-git.js';
import { busyRefusalMessage } from './local-busy.js';
import {
  CODE_FILES_FAILURE,
  folderHasActiveWriter,
  runCodeFilesOp,
} from '../session-code-files.js';
import { HostWorktreeIo } from '../session-env/worktree-io.js';
import { inlineServedToolResultImages } from '../tool-result-images.js';
import type { ToolResultEvent } from '../types.js';

export { DESKTOP_RUNNER_IPC_IN, DESKTOP_RUNNER_IPC_OUT };

export type HostInboundFrame =
  | HubTurnFrame
  | { type: 'cancel'; turnId: string }
  | HubPtyOpenFrame
  | PtyDataFrame
  | HubPtyResizeFrame
  | HubPtyCloseFrame
  | HubPreviewWatchFrame
  | HubPreviewStartFrame
  | HubPreviewStopFrame
  | HubVerifyReplyFrame
  | HubPushBranchFrame
  | HubWorktreeCleanupFrame
  | HubWorktreeCleanupConfirmedFrame;

/** One IPC message from main: a Hub frame plus which Hub it came from. */
export interface HostInboundMessage {
  type: typeof DESKTOP_RUNNER_IPC_IN;
  hubUrl: string;
  hubId: string | null;
  frame: HostInboundFrame;
}

export interface HostOutboundMessage {
  type: typeof DESKTOP_RUNNER_IPC_OUT;
  hubUrl: string;
  frame: RunnerToHubFrame;
}

/** Server to main: run one op in Electron's preview browser. */
export interface HostPreviewOpMessage extends LocalPreviewDriveRequest {
  type: typeof DESKTOP_RUNNER_IPC_PREVIEW_OP;
  id: string;
  /** The Hub the session belongs to; null when this machine no longer knows it. */
  hubUrl: string | null;
}

/** Server to main: run one devtools op on a session's debug browser. */
export interface HostDevtoolsOpMessage {
  type: typeof DESKTOP_RUNNER_IPC_DEVTOOLS_OP;
  id: string;
  request: DevtoolsRequest;
}

/** Server to main: the folder Code mode opens, or why there is none. */
export type HostCodeModeFolderResult = {
  type: typeof DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER_RESULT;
  id: string;
} & ({ ok: true; folder: string } | { ok: false; error: string });

export interface HostProject {
  id: string;
  name?: string;
  /** The linked local folder. */
  cwd?: string;
  /** `workflow` for no-code projects, which never open in Code mode. */
  mode?: string | null;
  agents: Array<{
    id: string;
    role?: string | null;
    engine?: string | null;
    model?: string | null;
  }>;
  remoteLink?: { hubId?: string; hubUrl?: string; projectId?: string } | null;
}

export interface HostSessionRow {
  id: string;
  agent_id: string;
  engine?: string | null;
  model?: string | null;
  engine_session_id?: string | null;
  deleted_at?: string | null;
  worktree_path?: string | null;
  project_id?: string | null;
  use_worktree?: number | null;
  sidebar_parent_id?: string | null;
}

export interface LocalReviewTurnArgs {
  sessionId: string;
  engine: string;
  model: string | null;
  systemPrompt: string;
  userPrompt: string;
  reviewCorpus: string | null;
  tailReminder: string;
  cwd: string;
  signal: AbortSignal;
  /** The reply so far, each time the CLI streams more. */
  onText(text: string): void;
  /**
   * Set when the Hub asked for the reviewer's read counts: the runner fills
   * it and leaves judging a turn whose reads were all refused to the Hub.
   */
  readStats?: ReviewReadStats;
  /** Set when the Hub asked what the review cost: the runner fills it, also for a run that fails. */
  spend?: ReviewSpend;
}

/** A failure the Hub shows as is; the code becomes the turn error code. */
export class ReviewTurnError extends Error {
  constructor(
    readonly code: 'engine_unavailable' | 'fetch_failed' | 'worktree_unreadable' | 'failed',
    message: string,
    /** With `engine_unavailable`: why the engine could not start, and the raw output for the log. */
    readonly engineStart: { kind: EngineStartFailureKind; detail: string } | null = null,
  ) {
    super(message);
    this.name = 'ReviewTurnError';
  }
}

export interface HostPtySession {
  write(data: string): boolean;
  resize(viewerId: string, cols: number, rows: number): void;
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): () => void;
}

export interface LocalRunnerHostDeps {
  getProjects(): HostProject[];
  /** Why no new work may start for this local project now (it is being unlinked), or null. */
  runnerAdmissionClosed?(projectId: string): string | null;
  getSession(sessionId: string): HostSessionRow | undefined;
  createSession(row: {
    id: string;
    agentId: string;
    name: string;
    engine: string;
    model: string;
  }): void;
  setSessionEngine(sessionId: string, engine: string, model: string): void;
  /** The configured default model for an engine; `sessions.model` is NOT NULL. */
  defaultModel(engine: string): string;
  /** Store the CLI's resume id, or clear it with null. */
  setEngineSessionId(sessionId: string, cliSessionId: string | null): void;
  isKnownEngine(engine: string): boolean;
  handleChat(msg: {
    type: 'chat';
    agentId: string;
    sessionId: string;
    content: string;
    /** Files the user attached, already in `uploadsDir`. */
    images?: UploadedAttachment[];
  }): Promise<void>;
  handleCancel(sessionId: string, reason?: 'mode_change'): void;
  /**
   * The session's agent interaction on this machine is not over: a CLI runs,
   * its exit handler or a continuation is pending, or a message is queued.
   */
  isSessionBusy(sessionId: string): boolean;
  /** When the session's current work on this machine started (epoch ms), or null when unknown. */
  sessionBusySince?(sessionId: string): number | null;
  /**
   * Whether any session of this computer's server (a local session, or a
   * Hub session running here) is running in `folder`. Absent: only this
   * host's own turns are known.
   */
  isFolderBusy?(folder: string): boolean;
  /**
   * Whether a background shell this computer's server started (`bg.sh`) is
   * running in `folder`. Absent: no shells are known.
   */
  hasRunningShellIn?(folder: string): boolean;
  addBroadcastTap(tap: (data: Record<string, unknown>) => void): () => void;
  /**
   * This server's uploads folder. A tool result image it wrote there is sent
   * inline to a Hub that stores them, since the Hub cannot serve this file.
   */
  uploadsDir?: string;
  /**
   * Use the Hub's prompt and workspace access for this session's spawns,
   * continuations included. Null access derives it from the local row.
   */
  setSystemPrompt(
    sessionId: string,
    prompt: string,
    access: DesktopTurnAccess | null,
    opts?: {
      sessionMode?: string | null;
      finalizeAutomation?: string | null;
      rules?: TurnRulesContext | null;
    },
  ): void;
  /**
   * Where skill placeholders in a Hub prompt resolve: this app's bundled
   * default skills, and the root of the per-session cache for files the Hub
   * delivers. Absent: prompts are used as the Hub sent them.
   */
  skillPaths?: { defaultSkillsDir: string; cacheRoot: string };
  /** Back to the locally built prompt; called when the remote turn settles. */
  clearSystemPrompt(sessionId: string): void;
  ptyHost: {
    attach(
      sessionId: string,
      viewer: { id: string; cols: number; rows: number; onData: (data: string) => void },
    ): Promise<{ snapshot: string; detach: () => void }>;
    get(sessionId: string): HostPtySession | undefined;
  };
  send(
    msg:
      | HostOutboundMessage
      | HostPreviewOpMessage
      | HostDevtoolsOpMessage
      | DesktopRunnerPushRequest
      | DesktopRunnerFetchRequest
      | HostCodeModeFolderResult
      | TurnSnapshotMessage
      | {
          type: typeof DESKTOP_RUNNER_IPC_AGENT_IDLE | typeof DESKTOP_RUNNER_IPC_AGENT_ACTIVE;
          sessionId: string;
          hubUrl: string | null;
        },
  ): void;
  /**
   * Ask main to snapshot the folder when a turn starts and ends, for Code
   * mode's Agent changes view. The CLI starts only after the start snapshot.
   */
  snapshotTurns?: boolean;
  /** Whether a path is a directory; tests stub it. Defaults to a stat. */
  isDirectory?: (dir: string) => boolean;
  /** How long a turn waits for main's snapshot before going on without it (default 15 s). */
  turnSnapshotTimeoutMs?: number;
  /**
   * Create or reuse the session's worktree. Absent: turns, terminal and
   * preview run in the linked folder, and no workspace is reported.
   */
  /**
   * Give a linked project with no folder the runner's own checkout of its
   * repo and return the folder. Errors carry a `code`; their messages may
   * name local paths.
   */
  provisionFolder?: (projectId: string) => Promise<string>;
  prepareWorktree?: (
    args: Pick<
      LocalWorktreeArgs,
      | 'repoDir'
      | 'projectId'
      | 'agentId'
      | 'sessionId'
      | 'reuseOnly'
      | 'baseBranch'
      | 'checkoutBranch'
    >,
  ) => Promise<LocalWorktreeResult>;
  /**
   * Whether this machine still has a worktree folder for the session (from
   * an earlier stint here). A session moving here from the Hub is refused
   * then, since the old folder would be opened instead of the Hub's branch.
   */
  sessionWorktreeExists?: (projectId: string, sessionId: string) => boolean;
  /**
   * The branch each session moved here on (`adopt-branch`), until its
   * worktree exists. Every folder this host creates for such a session opens
   * that branch. Absent: only a turn's `checkoutBranch` is used.
   */
  adoptedBranches?: AdoptedBranchStore;
  /**
   * Create a local-server session's own worktree before its first turn, for
   * Code mode. Absent: such sessions are refused until a turn has made one.
   */
  prepareLocalSessionWorktree?: (sessionId: string) => Promise<unknown>;
  /** How long a local Code mode lookup waits on a worktree being made (default 110 s). */
  localWorktreeReplyMs?: number;
  /**
   * Whether a local row is the copy this app runs a Hub session's turns in.
   * Code mode opened on one from the local window gets the runner's worktree,
   * which the row never records.
   */
  isRunnerSession?: (sessionId: string) => boolean;
  /**
   * The Hub project's dev server, asked of the Hub for a linked project: null
   * when it has none, undefined when the Hub could not be asked. A preview the
   * window opens before any turn needs it to pick the configured primary port.
   */
  hubDevServerSpec?: (project: HostProject) => Promise<LocalDevServerSpec | null | undefined>;
  /** Point the session's chat spawns, terminal and background shells at its worktree. */
  setSessionWorktree?: (sessionId: string, worktreePath: string | null) => void;
  /** Remember the PR target branch the Hub named for the session (Changes pane base). */
  setSessionBaseBranch?: (sessionId: string, baseBranch: string | null) => void;
  /** The branch checked out in a folder (null when detached). */
  currentBranch?: (dir: string) => Promise<string | null>;
  /**
   * Remove a session's worktree (the root dir is bound by the caller). Absent:
   * cleanups are answered as failed.
   */
  removeWorktree?: (
    args: Omit<RemoveLocalWorktreeArgs, 'rootDir'>,
  ) => Promise<RemoveLocalWorktreeResult>;
  /** How long to wait for the Hub to confirm a removal (default 30 s). */
  cleanupConfirmTimeoutMs?: number;
  /** Whether a folder is committed and on a branch, ready to push for a hand-off. */
  handoffReadiness?: (dir: string) => Promise<HandoffReadiness>;
  /**
   * Build the local preview manager (port watch and dev server), given how to
   * send its frames to a Hub. Absent in tests that do not cover preview.
   */
  createPreview?: (
    send: (hubUrl: string, frame: RunnerToHubFrame) => void,
  ) => LocalPreviewManager | null;
  /** How long a preview op may take in Electron before it fails. */
  previewOpTimeoutMs?: number;
  /** How long a devtools op may take in Electron before it is reported as timed out. */
  devtoolsOpTimeoutMs?: number;
  /** How long to wait for the Hub to answer a verify request. */
  verifyTimeoutMs?: number;
  /** How long to wait for the Hub's site policy entries. */
  sitePolicyTimeoutMs?: number;
  /** How long to wait for the Hub to answer a flow secret request. */
  flowSecretTimeoutMs?: number;
  /** Extra time a relayed chrome op may take past its own deadline. */
  chromeRelayGraceMs?: number;
  /**
   * How long to wait for a site approval. The Hub times the human out itself
   * (24 hours); this only catches a Hub that never answers.
   */
  siteApprovalTimeoutMs?: number;
  /** How often a waiting site approval checks whether its turn was stopped. */
  siteApprovalCancelPollMs?: number;
  /**
   * Run a Finalize reviewer turn with the local CLI of `engine`, read-only,
   * as its own conversation in `cwd`. Resolves with the reply text. Absent:
   * review turns are refused.
   */
  runReviewTurn?: (args: LocalReviewTurnArgs) => Promise<string>;
  /**
   * Checks that an engine CLI starts on this machine before a turn or review
   * uses it. Absent: no check, and failures are reported as they come.
   */
  enginePreflight?: EnginePreflight;
  /** Engines a review may be offered with when the reviewer's cannot start. */
  reviewEngines?: readonly string[];
  /** Fetch `origin/<baseBranch>` in `folder` and diff the branch against it. */
  collectReviewDiff?: (args: {
    folder: string;
    baseBranch: string;
    /** `working_tree`: uncommitted work included (an on-demand review). */
    scope?: 'branch' | 'working_tree';
    /** A base the person chose: refused rather than fallen back from. */
    strictBase?: boolean;
  }) => Promise<ReviewDiffPayload>;
  /** The branches of `folder` a review can compare against (names only). */
  listReviewBranches?: (args: {
    folder: string;
    query?: string | null;
  }) => Promise<ReviewBranchRef[]>;
  /** Read or rebase the session worktree for Finalize (`local-finalize-git.ts`). */
  finalizeGit?: (args: {
    folder: string;
    op: FinalizeGitOp;
    baseBranch: string;
    expectedBranch?: string | null;
    changedFiles?: boolean;
  }) => Promise<FinalizeGitState>;
  /** How often to check that a finished turn stays idle. */
  idlePollMs?: number;
  /** Consecutive idle checks before a turn counts as done (ReAct continuations restart it). */
  idleChecks?: number;
  logger?: { warn: (m: string) => void };
}

function normalizeHubUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

/** The local project linked to `remoteProjectId` on the Hub the frame came from. */
export function findLinkedProject(
  projects: HostProject[],
  hub: { hubUrl: string; hubId: string | null },
  remoteProjectId: string,
): HostProject | null {
  const hubUrl = normalizeHubUrl(hub.hubUrl);
  return (
    projects.find((p) => {
      const link = p.remoteLink;
      if (!link || link.projectId !== remoteProjectId) return false;
      if (hub.hubId && link.hubId === hub.hubId) return true;
      return !!hubUrl && normalizeHubUrl(link.hubUrl) === hubUrl;
    }) ?? null
  );
}

/** The cloud agent's local counterpart: same id, else same role, else the project's dev agent. */
export function chooseRunnerAgent(
  project: HostProject,
  agentId: string,
  agentRole: string | null | undefined,
): HostProject['agents'][number] | null {
  const agents = project.agents ?? [];
  return (
    agents.find((a) => a.id === agentId) ??
    (agentRole ? agents.find((a) => a.role === agentRole) : undefined) ??
    agents.find((a) => a.id === `${project.id}-dev`) ??
    agents.find((a) => a.role === 'dev') ??
    agents[0] ??
    null
  );
}

function encodePty(data: string): string {
  return Buffer.from(data, 'utf8').toString('base64');
}

/** Rewrite paths under the worktree as repo-relative, so no local path reaches the Hub. */
export function repoRelative(text: string, folder: string): string {
  let outText = text;
  for (const sep of new Set([path.sep, '/'])) {
    const prefix = folder.endsWith(sep) ? folder : `${folder}${sep}`;
    outText = outText.split(prefix).join('');
  }
  return outText;
}

function decodePty(data: string): string {
  return Buffer.from(data, 'base64').toString('utf8');
}

class HostError extends Error {
  constructor(
    readonly code: 'not_linked' | 'busy' | 'invalid' | 'engine_unavailable' | 'failed',
    message: string,
    /** The folder could not be made because the branch the session moved here on is gone. */
    readonly movedBranchMissing = false,
  ) {
    super(message);
  }
}

/** Whether a relayed broadcast is the transcript line explaining a stop for `reason`. */
function isCancelLineFor(data: Record<string, unknown>, reason: 'mode_change'): boolean {
  if (data.type !== 'message') return false;
  const message = data.message as { role?: unknown; content?: unknown } | undefined;
  return message?.role === 'system' && message.content === buildRunCancelledSystemMessage(reason);
}

export function createLocalRunnerHost(deps: LocalRunnerHostDeps) {
  const idlePollMs = deps.idlePollMs ?? 500;
  const idleChecks = deps.idleChecks ?? 3;
  const logger = deps.logger ?? { warn: (m: string) => console.warn(m) };
  // Every turn and terminal belongs to the Hub connection that opened it.
  // Turns are keyed by Hub and turn id, because turn ids come from the Hub
  // and two Hubs may pick the same one. Frames from any other Hub are ignored.
  interface TurnState {
    turnId: string;
    sessionId: string;
    hubKey: string;
    cancelled: boolean;
    /** The Hub connection ended: stop relaying, the Hub already failed the turn. */
    detached: boolean;
    hubUrl: string;
    /** The linked folder the turn runs in. */
    folder: string | null;
    /** Stops a review turn's CLI; chat turns cancel through the session instead. */
    abort?: () => void;
    /** Why the Hub cancelled the turn, when it said. */
    cancelReason?: 'mode_change';
    /** A cancel line for `cancelReason` went to the Hub during the turn. */
    cancelExplained?: boolean;
  }
  const turns = new Map<string, TurnState>();
  const busySessions = new Set<string>();
  // One runner viewer per local session. `token` is taken before attach is
  // awaited; close, hub-closed and a newer open replace or drop the entry,
  // and an attach that finishes for a stale token is detached at once.
  interface PtyEntry {
    hubKey: string;
    token: symbol;
    viewerId: string;
    detach: (() => void) | null;
    offExit: (() => void) | null;
    hubUrl: string;
    /** The folder the shell runs in, once resolved. */
    folder: string | null;
  }
  const ptys = new Map<string, PtyEntry>();
  // Releases of preview polling holds: one per running turn and open terminal.
  const previewHolds = new Map<string, () => void>();
  const pendingOps = new Map<
    string,
    { resolve: (r: LocalPreviewDriveResult) => void; timer: ReturnType<typeof setTimeout> }
  >();
  const previewOpTimeoutMs = deps.previewOpTimeoutMs ?? 90_000;
  const devtoolsOpTimeoutMs = deps.devtoolsOpTimeoutMs ?? 30_000;
  const pendingDevtools = new Map<
    string,
    { op: string; resolve: (r: DevtoolsResult) => void; timer: ReturnType<typeof setTimeout> }
  >();
  const verifyTimeoutMs = deps.verifyTimeoutMs ?? 30_000;
  const pendingVerify = new Map<
    string,
    {
      hubKey: string;
      sessionId: string;
      resolve: (r: LocalVerifyReply) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const sitePolicyTimeoutMs = deps.sitePolicyTimeoutMs ?? 15_000;
  const siteApprovalTimeoutMs = deps.siteApprovalTimeoutMs ?? APPROVAL_TIMEOUT_MS + 10 * 60_000;
  const siteApprovalCancelPollMs = deps.siteApprovalCancelPollMs ?? 1_000;
  type SitePending =
    | {
        kind: 'policy';
        hubKey: string;
        sessionId: string;
        resolve: (r: HubSitePolicyLookup) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    | {
        kind: 'approval';
        hubKey: string;
        sessionId: string;
        resolve: (r: HubSiteAuthorizeResult) => void;
        timer: ReturnType<typeof setTimeout>;
        poll: ReturnType<typeof setInterval> | null;
      };
  const pendingSite = new Map<string, SitePending>();
  // Sessions whose Hub said, on their latest turn, that it answers site
  // policy requests; keyed to that Hub.
  const sitePolicyHubs = new Map<string, string>();
  // Who decides each session's approval requests, as its Hub said on the
  // latest turn (null: it did not say), and the Hub project it is for.
  const approvalDeciders = new Map<
    string,
    { hubKey: string; hubUrl: string; projectId: string; decidedBy: TurnApprovals | null }
  >();
  const pendingApprovals = new Map<
    string,
    { hubKey: string; sessionId: string; settle: (r: HubApprovalResult) => void }
  >();
  const flowSecretTimeoutMs = deps.flowSecretTimeoutMs ?? 15_000;
  // Values travel in the reply: only the request's own Hub and session settle it.
  const pendingFlowSecret = new Map<
    string,
    {
      hubKey: string;
      sessionId: string;
      resolve: (r: FlowValuesResult) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  // Sessions whose Hub said, on their latest turn, that it answers flow secret requests.
  const flowSecretHubs = new Map<string, string>();
  // Sessions whose Hub said, on their latest turn, that it relays chrome ops.
  const chromeHubs = new Map<string, string>();
  const pendingChrome = new Map<
    string,
    {
      hubKey: string;
      sessionId: string;
      op: string;
      resolve: (r: DevtoolsResult) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const snapshotter = createTurnSnapshotter({
    send: (msg) => deps.send(msg),
    timeoutMs: deps.turnSnapshotTimeoutMs,
    logger,
  });
  const hubKeyOf = (hub: { hubUrl: string }) => normalizeHubUrl(hub.hubUrl) ?? hub.hubUrl;
  const turnKey = (hubKey: string, turnId: string) => `${hubKey}\n${turnId}`;
  const ownedPty = (hub: { hubUrl: string }, sessionId: string) => {
    const entry = ptys.get(sessionId);
    return entry && entry.hubKey === hubKeyOf(hub) ? entry : undefined;
  };
  const currentPty = (sessionId: string, token: symbol) => ptys.get(sessionId)?.token === token;

  // Folders whose paths must not reach the Hub in error or status text:
  // linked folders and session worktrees. Only their names may.
  const sessionFolders = new Set<string>();
  const redact = (text: string): string => {
    const folders = [
      ...sessionFolders,
      ...deps.getProjects().flatMap((p) => (p.cwd ? [p.cwd] : [])),
    ].sort((a, b) => b.length - a.length);
    let outText = text;
    for (const folder of folders) {
      if (folder.length > 1) outText = outText.split(folder).join(path.basename(folder));
    }
    const home = homedir();
    return home.length > 1 ? outText.split(home).join('~') : outText;
  };
  /** Strip local paths from the free-text fields of a frame bound for the Hub. */
  const redactFrame = (frame: RunnerToHubFrame): RunnerToHubFrame => {
    switch (frame.type) {
      case 'turn-error': {
        // The one place a failure leaves this machine: a short line, never a
        // stack, spawn arguments, env or paths. The full text goes to the log.
        const message = sanitizeFailureText(redact(frame.message), 600) || 'The turn failed.';
        if (message !== frame.message) {
          logger.warn(`[desktop-runner] turn ${frame.turnId} failed: ${frame.message}`);
        }
        return { ...frame, message };
      }
      case 'pty-error':
        return { ...frame, message: redact(frame.message) };
      case 'preview-status':
        return frame.message ? { ...frame, message: redact(frame.message) } : frame;
      case 'workspace':
        return frame.note ? { ...frame, note: redact(frame.note) } : frame;
      case 'worktree-cleanup-result':
        return { ...frame, message: redact(frame.message) };
      default:
        return frame;
    }
  };

  const out = (hubUrl: string, frame: RunnerToHubFrame) => {
    try {
      deps.send({ type: DESKTOP_RUNNER_IPC_OUT, hubUrl, frame: redactFrame(frame) });
    } catch (err) {
      logger.warn(`[desktop-runner] IPC send failed: ${(err as Error).message}`);
    }
  };

  const preview: LocalPreviewManager | null = deps.createPreview?.(out) ?? null;
  const scriptScreencast = createLocalScriptScreencast({
    send: out,
    hubKeyOf: (hubUrl) => hubKeyOf({ hubUrl }),
  });

  /**
   * The turn-error for an engine that could not start: one readable message,
   * the raw detail in this machine's log under a ref, and for a review the
   * engines that can run it instead.
   */
  async function engineStartFailure(
    engine: string,
    kind: EngineStartFailureKind,
    detail: string,
    purpose: 'review' | 'turn',
  ): Promise<{ message: string; engineFailure: EngineStartFailure }> {
    const ref = failureRef();
    logger.warn(`[desktop-runner] ${engine} could not start (${kind}, ref ${ref}): ${detail}`);
    deps.enginePreflight?.invalidate(engine);
    let usableEngines: string[] | undefined;
    if (purpose === 'review' && deps.enginePreflight) {
      const candidates = (deps.reviewEngines ?? MACHINE_REVIEW_ENGINES).filter(
        (e) => e !== engine && deps.isKnownEngine(e),
      );
      try {
        usableEngines = await deps.enginePreflight.usable(candidates);
      } catch {
        usableEngines = [];
      }
    }
    return {
      message: engineStartFailureMessage({ engine, kind, machine: null, purpose, ref }),
      engineFailure: { engine, kind, ref, ...(usableEngines ? { usableEngines } : {}) },
    };
  }

  /** Null when the engine starts here (or there is no check). */
  async function preflightFailure(
    engine: string,
    purpose: 'review' | 'turn',
  ): Promise<{ message: string; engineFailure: EngineStartFailure } | null> {
    if (!deps.enginePreflight) return null;
    let result;
    try {
      result = await deps.enginePreflight.check(engine);
    } catch (err) {
      logger.warn(`[desktop-runner] engine check for ${engine} threw: ${(err as Error)?.message}`);
      return null;
    }
    return result.ok ? null : engineStartFailure(engine, result.kind, result.detail, purpose);
  }

  /**
   * A real run (review or session turn) failed with output that looks like
   * an engine failure: confirm it before saying so. A failing re-check
   * confirms it; a sign-in failure from the run stands even when the check
   * passes (it cannot see a rejected key). Without a check, only a sign-in
   * failure or a spawn error on the engine's own path counts. Null: an
   * ordinary failure, logged here.
   */
  async function confirmRunFailure(
    engine: string,
    looksLike: EngineStartFailureKind,
    detail: string,
    purpose: 'review' | 'turn',
    label: string,
  ): Promise<{ message: string; engineFailure: EngineStartFailure } | null> {
    deps.enginePreflight?.invalidate(engine);
    const recheck = deps.enginePreflight ? await preflightFailure(engine, purpose) : null;
    if (recheck) return recheck;
    const trustRun =
      looksLike === 'not_signed_in' || (!deps.enginePreflight && looksLike === 'not_installed');
    if (trustRun) return engineStartFailure(engine, looksLike, detail, purpose);
    logger.warn(`[desktop-runner] ${label}: ${engine} failed but starts fine here: ${detail}`);
    return null;
  }

  /** The linked project, and the session row for `sessionId` under it (created when missing). */
  /**
   * Whether a Hub session may run on this machine, without changing
   * anything: the project is linked and open for new work, and the
   * session's local copy, if any, is live and belongs to that project. The
   * one check both a turn (`ensureSession`) and a move here (adoption) apply,
   * so a move is never accepted for a session whose turns would be refused.
   */
  function admitSession(
    hub: { hubUrl: string; hubId: string | null },
    args: { sessionId: string; remoteProjectId: string },
  ): { project: HostProject; existing: HostSessionRow | null } {
    const project = findLinkedProject(deps.getProjects(), hub, args.remoteProjectId);
    if (!project) {
      throw new HostError(
        'not_linked',
        `No folder on this computer is linked to ${args.remoteProjectId}.`,
      );
    }
    const closed = deps.runnerAdmissionClosed?.(project.id);
    if (closed) throw new HostError('busy', closed);
    const existing = deps.getSession(args.sessionId);
    if (existing?.deleted_at) {
      throw new HostError('invalid', 'This session was deleted on this computer.');
    }
    // Never let a cloud id take over a session of another project.
    if (existing && !project.agents.some((a) => a.id === existing.agent_id)) {
      throw new HostError('invalid', 'This session id belongs to another local project.');
    }
    return { project, existing: existing ?? null };
  }

  function ensureSession(
    hub: { hubUrl: string; hubId: string | null },
    args: {
      sessionId: string;
      remoteProjectId: string;
      agentId: string;
      agentRole?: string | null;
      engine?: string;
      model?: string | null;
    },
  ): { project: HostProject; agentId: string } {
    const { project, existing } = admitSession(hub, args);
    if (existing) {
      const model = args.engine ? args.model || deps.defaultModel(args.engine) : null;
      if (args.engine && model && (existing.engine !== args.engine || existing.model !== model)) {
        deps.setSessionEngine(args.sessionId, args.engine, model);
        // A resume id belongs to the engine that issued it: switching engines
        // starts a fresh CLI conversation (same rule as the session engine
        // route). A model-only change keeps it.
        if (existing.engine !== args.engine) deps.setEngineSessionId(args.sessionId, null);
      }
      return { project, agentId: existing.agent_id };
    }
    const agent = chooseRunnerAgent(project, args.agentId, args.agentRole);
    if (!agent) throw new HostError('not_linked', 'The linked local project has no agent.');
    const engine = args.engine ?? agent.engine ?? 'claude-code';
    deps.createSession({
      id: args.sessionId,
      agentId: agent.id,
      name: 'Cloud session',
      engine,
      // A terminal or preview opened before any turn carries no engine or
      // model, and the local agent may have no model set either.
      model: (args.engine ? args.model : agent.model) || deps.defaultModel(engine),
    });
    return { project, agentId: agent.id };
  }

  /**
   * The folder a preview watch looks at, refusing a session id another local
   * project owns. Never creates a worktree: a session with no local row yet
   * has nothing running, so its linked folder is watched until it starts.
   */
  function previewWatchFolder(
    hub: { hubUrl: string; hubId: string | null },
    sessionId: string,
    remoteProjectId: string,
  ): string | null | Promise<string | null> {
    const project = findLinkedProject(deps.getProjects(), hub, remoteProjectId);
    if (!project?.cwd) return null;
    const existing = deps.getSession(sessionId);
    if (!existing || existing.deleted_at) return project.cwd;
    if (!project.agents.some((a) => a.id === existing.agent_id)) return null;
    const known = knownFolder(project, sessionId);
    if (known) return known.folder;
    try {
      return resolveFolder(project, sessionId, existing.agent_id, true).then(
        (r) => r.folder,
        () => project.cwd ?? null,
      );
    } catch {
      return project.cwd;
    }
  }

  // The folder each session works in once resolved: its worktree, or the
  // linked folder for sessions that run in place. Only worktrees are cached,
  // so a session that could not get one tries again next time.
  const worktrees = new Map<string, string>();
  const preparing = new Map<string, { reuseOnly: boolean; promise: Promise<ResolvedFolder> }>();
  // Last workspace report per session, so unchanged reports are not resent.
  // Keyed by session; the value names the Hub it was sent to. A Hub whose
  // connection ended may have dropped the last report, so its entries are
  // forgotten and nothing is reported to it until it sends a frame again.
  const reported = new Map<string, { hubKey: string; value: string }>();
  // Sessions whose worktree is being removed, settled when removal ends.
  // Nothing may use the folder meanwhile: folder lookups wait for it, then
  // make the worktree again if a turn still needs one.
  const cleaning = new Map<string, Promise<void>>();
  const closedHubs = new Set<string>();
  const branchOf = deps.currentBranch ?? currentBranch;

  interface ResolvedFolder {
    /** Null when the linked project has no folder set. */
    folder: string | null;
    /** Set when the worktree was just created from a stale base. */
    note: string | null;
  }

  /**
   * The folder a session works in, creating its worktree on first use.
   * `reuseOnly` keeps a session whose CLI conversation began in the linked
   * folder there, unless it already has a worktree or branch.
   */
  /** The session's folder when no git work is needed, so callers can stay synchronous. */
  /**
   * What is still running for a session on this machine, or null: a turn,
   * a folder being made, or a folder cleanup. The one list adoption and
   * cleanup both wait on, so neither starts on top of the others.
   */
  function sessionWorkInFlight(sessionId: string): string | null {
    if (busySessions.has(sessionId) || deps.isSessionBusy(sessionId)) {
      return 'A turn is running for this session on this computer.';
    }
    if (preparing.has(sessionId)) {
      return 'This computer is opening a folder for this session right now.';
    }
    if (cleaning.has(sessionId)) {
      return 'This computer is still removing the folder this session used before.';
    }
    return null;
  }

  function knownFolder(project: HostProject, sessionId: string): ResolvedFolder | null {
    const repoDir = project.cwd || null;
    // A folderless linked project gets its checkout in resolveFolder.
    if (!repoDir)
      return deps.provisionFolder && project.remoteLink ? null : { folder: null, note: null };
    if (!deps.prepareWorktree) return { folder: repoDir, note: null };
    if (cleaning.has(sessionId)) return null;
    const cached = worktrees.get(sessionId);
    return cached && existsSync(cached) ? { folder: cached, note: null } : null;
  }

  // One clone per project, however many sessions ask at once.
  const provisioning = new Map<string, Promise<string>>();
  function provisionFolder(project: HostProject): Promise<string> {
    let pending = provisioning.get(project.id);
    if (!pending) {
      pending = deps.provisionFolder!(project.id)
        .catch((err: unknown) => {
          const code = (err as { code?: unknown })?.code;
          logger.warn(
            `[desktop-runner] checkout for ${project.id} failed: ${(err as Error)?.message ?? err}`,
          );
          // Only messages without local paths go to the Hub.
          const safe = code === 'not_hosted' || code === 'unknown_hub' || code === 'signed_out';
          throw new HostError(
            'failed',
            safe
              ? (err as Error).message
              : `Could not prepare a checkout of ${project.name ?? project.id} on this computer. Details are in the desktop app's log.`,
          );
        })
        .finally(() => provisioning.delete(project.id));
      provisioning.set(project.id, pending);
    }
    return pending;
  }

  async function resolveFolder(
    project: HostProject,
    sessionId: string,
    agentId: string,
    reuseOnly: boolean,
    baseBranch: string | null = null,
    checkoutBranch: string | null = null,
  ): Promise<ResolvedFolder> {
    for (let removal = cleaning.get(sessionId); removal; removal = cleaning.get(sessionId)) {
      await removal;
    }
    if (!project.cwd && deps.provisionFolder && project.remoteLink) {
      project.cwd = await provisionFolder(project);
    }
    const known = knownFolder(project, sessionId);
    if (known) return known;
    const repoDir = project.cwd as string;
    for (;;) {
      const inFlight = preparing.get(sessionId);
      if (!inFlight) break;
      const result = await inFlight.promise.catch(() => null);
      if (preparing.get(sessionId) === inFlight) preparing.delete(sessionId);
      // A reuse-only lookup that found nothing does not answer a call that may create.
      if (result && (result.folder !== repoDir || reuseOnly || !inFlight.reuseOnly)) return result;
    }
    const prepare = deps.prepareWorktree;
    if (!prepare) return { folder: repoDir, note: null };
    // Recorded on adoption and kept for as long as the session has a folder
    // here: the first folder (a turn, the terminal, Code mode, the preview,
    // before or after a restart) and any replacement for a folder removed by
    // hand open the moved branch, never a newly cut one.
    const adopted = deps.adoptedBranches?.get(sessionId) ?? checkoutBranch;
    const promise = (async (): Promise<ResolvedFolder> => {
      let result: LocalWorktreeResult;
      try {
        result = await prepare({
          repoDir,
          projectId: project.id,
          agentId,
          sessionId,
          reuseOnly,
          ...(baseBranch ? { baseBranch } : {}),
          ...(adopted ? { checkoutBranch: adopted } : {}),
        });
      } catch (err) {
        // Git's message names local paths; only a fixed reason goes to the Hub.
        logger.warn(
          `[desktop-runner] session worktree for ${sessionId} failed: ${(err as Error)?.message ?? err}`,
        );
        if (err instanceof MovedBranchMissingError) {
          throw new HostError('failed', err.message, true);
        }
        throw new HostError(
          'failed',
          `Could not create the session worktree: ${gitFailureReason(err)}. Details are in the desktop app's log.`,
        );
      }
      if (result.kind === 'worktree') {
        worktrees.set(sessionId, result.path);
        sessionFolders.add(result.path);
        deps.setSessionWorktree?.(sessionId, result.path);
        return { folder: result.path, note: result.note };
      }
      deps.setSessionWorktree?.(sessionId, null);
      return { folder: repoDir, note: null };
    })();
    const entry = { reuseOnly, promise };
    preparing.set(sessionId, entry);
    try {
      return await promise;
    } finally {
      if (preparing.get(sessionId) === entry) preparing.delete(sessionId);
    }
  }

  /**
   * Tell the Hub which branch the session's folder has checked out, and the
   * folder's name (never its path). Skipped when nothing changed, unless
   * there is a note to deliver. Needs `prepareWorktree`: an app without
   * worktrees does not advertise the capability.
   */
  async function reportWorkspace(
    hubUrl: string,
    sessionId: string,
    folder: string | null,
    note: string | null = null,
  ): Promise<void> {
    if (!deps.prepareWorktree || !folder) return;
    let branch: string | null = null;
    try {
      branch = await branchOf(folder);
    } catch {
      branch = null;
    }
    const hubKey = hubKeyOf({ hubUrl });
    // Checked after the await too: the connection may have ended meanwhile.
    if (closedHubs.has(hubKey)) return;
    // A moved session follows the branch its folder is on, so a replacement
    // folder reopens the branch the work went to.
    if (branch && deps.adoptedBranches) {
      const recorded = deps.adoptedBranches.get(sessionId);
      if (recorded && recorded !== branch) deps.adoptedBranches.set(sessionId, branch);
    }
    const folderName = path.basename(folder);
    const value = `${folderName}\n${branch ?? ''}`;
    const last = reported.get(sessionId);
    if (!note && last?.hubKey === hubKey && last.value === value) return;
    reported.set(sessionId, { hubKey, value });
    out(hubUrl, {
      type: 'workspace',
      sessionId,
      branch,
      folderName,
      ...(note ? { note } : {}),
    });
  }

  function previewOwnedBy(hub: { hubUrl: string }, sessionId: string): boolean {
    const url = preview?.hubUrlOf(sessionId);
    return !!url && hubKeyOf({ hubUrl: url }) === hubKeyOf(hub);
  }

  // Bumped per session when a Hub stops its preview.
  // A watch or start that awaited worktree setup checks it before acting, so
  // nothing starts after the stop or disconnect that should have prevented it.
  const previewEpochs = new Map<string, number>();
  const previewEpoch = (sessionId: string) => previewEpochs.get(sessionId) ?? 0;
  // Bumped when a Hub connection ends, so a quick reconnect does not revive
  // a request the old connection made.
  const hubGenerations = new Map<string, number>();
  const hubGeneration = (hubKey: string) => hubGenerations.get(hubKey) ?? 0;

  async function handlePreviewFrame(
    hub: { hubUrl: string; hubId: string | null },
    frame: HubPreviewWatchFrame | HubPreviewStartFrame | HubPreviewStopFrame,
  ) {
    if (!preview) return;
    const hubKey = hubKeyOf(hub);
    if (frame.type === 'preview-stop') {
      previewEpochs.set(frame.sessionId, previewEpoch(frame.sessionId) + 1);
      if (previewOwnedBy(hub, frame.sessionId)) preview.stop(frame.sessionId);
      return;
    }
    // A session another Hub is watching stays with that Hub.
    const otherHubOwns = () => {
      const owner = preview.hubUrlOf(frame.sessionId);
      return !!owner && hubKeyOf({ hubUrl: owner }) !== hubKey;
    };
    if (otherHubOwns()) return;
    const epoch = previewEpoch(frame.sessionId);
    const generation = hubGeneration(hubKey);
    const stale = () =>
      previewEpoch(frame.sessionId) !== epoch ||
      hubGeneration(hubKey) !== generation ||
      otherHubOwns();
    const failed = (message: string) =>
      out(hub.hubUrl, {
        type: 'preview-status',
        sessionId: frame.sessionId,
        ports: [],
        server: 'failed',
        message,
        logTail: [],
      });
    if (frame.type === 'preview-watch') {
      const found = previewWatchFolder(hub, frame.sessionId, frame.remoteProjectId);
      const folder = found instanceof Promise ? await found : found;
      if (stale()) return;
      if (!folder) {
        failed(`No folder on this computer is linked to ${frame.remoteProjectId}.`);
        return;
      }
      preview.watch(frame.sessionId, hub.hubUrl, folder);
      return;
    }
    // The dev server is a background shell of the local session, so the
    // session row must exist even when no turn has run in it yet.
    let resolved: ResolvedFolder;
    let projectId: string;
    try {
      const reuseOnly = !!deps.getSession(frame.sessionId)?.engine_session_id;
      const { project, agentId } = ensureSession(hub, {
        sessionId: frame.sessionId,
        remoteProjectId: frame.remoteProjectId,
        agentId: '',
      });
      projectId = project.id;
      resolved =
        knownFolder(project, frame.sessionId) ??
        (await resolveFolder(project, frame.sessionId, agentId, reuseOnly));
    } catch (err) {
      if (!stale()) failed((err as Error).message);
      return;
    }
    if (stale()) return;
    if (!resolved.folder) {
      failed(`No folder on this computer is linked to ${frame.remoteProjectId}.`);
      return;
    }
    void reportWorkspace(hub.hubUrl, frame.sessionId, resolved.folder, resolved.note);
    preview.start(
      frame.sessionId,
      { hubUrl: hub.hubUrl, folder: resolved.folder, projectId },
      frame.devServer,
    );
  }

  /** Run one op in Electron's preview browser; resolves with a failed result on timeout. */
  function drivePreview(req: LocalPreviewDriveRequest): Promise<LocalPreviewDriveResult> {
    const id = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingOps.delete(id);
        resolve({
          ok: false,
          op: req.op,
          error: 'The desktop preview browser did not answer in time.',
        });
      }, previewOpTimeoutMs);
      pendingOps.set(id, { resolve, timer });
      try {
        // The window belongs to the session's Hub: only that Hub's pane may watch or drive it.
        deps.send({
          type: DESKTOP_RUNNER_IPC_PREVIEW_OP,
          id,
          ...req,
          hubUrl: sessionLink(req.sessionId)?.hubUrl ?? null,
        });
      } catch (err) {
        clearTimeout(timer);
        pendingOps.delete(id);
        resolve({ ok: false, op: req.op, error: (err as Error).message || 'IPC send failed.' });
      }
    });
  }

  function previewResult(raw: { id?: unknown; result?: unknown }) {
    if (typeof raw.id !== 'string') return;
    const pending = pendingOps.get(raw.id);
    if (!pending) return;
    pendingOps.delete(raw.id);
    clearTimeout(pending.timer);
    const r = raw.result as Partial<LocalPreviewDriveResult> | null | undefined;
    if (!r || typeof r !== 'object' || typeof r.ok !== 'boolean') {
      pending.resolve({ ok: false, op: 'unknown', error: 'Malformed preview result.' });
      return;
    }
    pending.resolve({
      ok: r.ok,
      op: typeof r.op === 'string' ? r.op : 'unknown',
      ...(r.data !== undefined ? { data: r.data } : {}),
      ...(typeof r.error === 'string' ? { error: r.error } : {}),
      ...(typeof r.imageBase64 === 'string' ? { imageBase64: r.imageBase64 } : {}),
      ...(typeof r.url === 'string' || r.url === null ? { url: r.url } : {}),
    });
  }

  /**
   * Run one devtools op on the debug browser of the session's Code mode
   * window. The request names the session's Hub (null for a session of this
   * server), so main only ever looks in that session's own window.
   */
  function driveDevtools(
    sessionId: string,
    action: DevtoolsRequest['action'],
    opts: { expectOrigin?: string | null; expectRequestUrl?: string; timeoutMs?: number } = {},
  ): Promise<DevtoolsResult> {
    const id = randomUUID();
    const op = action.op;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingDevtools.delete(id);
        resolve({
          ok: false,
          op,
          code: 'timeout',
          error: 'The desktop app did not answer the devtools op in time.',
        });
      }, opts.timeoutMs ?? devtoolsOpTimeoutMs);
      pendingDevtools.set(id, { op, resolve, timer });
      const request: DevtoolsRequest = {
        sessionId,
        hubUrl: sessionLink(sessionId)?.hubUrl ?? null,
        action,
        ...(opts.expectOrigin !== undefined ? { expectOrigin: opts.expectOrigin } : {}),
        ...(opts.expectRequestUrl !== undefined ? { expectRequestUrl: opts.expectRequestUrl } : {}),
      };
      try {
        deps.send({ type: DESKTOP_RUNNER_IPC_DEVTOOLS_OP, id, request });
      } catch (err) {
        clearTimeout(timer);
        pendingDevtools.delete(id);
        resolve({
          ok: false,
          op,
          code: 'failed',
          error: (err as Error).message || 'IPC send failed.',
        });
      }
    });
  }

  /** The agent's interaction with a session started: tell main, for the debug browser's debugger. */
  function agentActive(sessionId: string): void {
    try {
      deps.send({
        type: DESKTOP_RUNNER_IPC_AGENT_ACTIVE,
        sessionId,
        hubUrl: sessionLink(sessionId)?.hubUrl ?? null,
      });
    } catch (err) {
      console.warn(`[desktop-runner] agent active IPC failed: ${(err as Error).message}`);
    }
  }

  /** The agent's interaction with a session is over: tell main, for the debug browser's debugger. */
  function agentIdle(sessionId: string): void {
    try {
      deps.send({
        type: DESKTOP_RUNNER_IPC_AGENT_IDLE,
        sessionId,
        hubUrl: sessionLink(sessionId)?.hubUrl ?? null,
      });
    } catch (err) {
      console.warn(`[desktop-runner] agent idle IPC failed: ${(err as Error).message}`);
    }
  }

  function devtoolsResult(raw: { id?: unknown; result?: unknown }) {
    if (typeof raw.id !== 'string') return;
    const pending = pendingDevtools.get(raw.id);
    if (!pending) return;
    pendingDevtools.delete(raw.id);
    clearTimeout(pending.timer);
    const r = raw.result as Partial<DevtoolsResult> | null | undefined;
    if (!r || typeof r !== 'object' || typeof r.ok !== 'boolean') {
      pending.resolve({
        ok: false,
        op: pending.op,
        code: 'failed',
        error: 'Malformed devtools result.',
      });
      return;
    }
    pending.resolve(r as DevtoolsResult);
  }

  /** Snapshot the turn's folder in main; a no-op unless snapshotTurns is on. */
  function snapshotTurn(
    phase: 'start' | 'end',
    sessionId: string,
    turnId: string,
    folder: string | null,
  ): Promise<void> {
    if (!deps.snapshotTurns) return Promise.resolve();
    return snapshotter.snapshot(phase, sessionId, turnId, folder);
  }

  async function waitIdle(sessionId: string): Promise<void> {
    let quiet = 0;
    while (quiet < idleChecks) {
      await new Promise((r) => setTimeout(r, idlePollMs));
      quiet = deps.isSessionBusy(sessionId) ? 0 : quiet + 1;
    }
  }

  /** The Hub's prompt with its skill file placeholders resolved on this machine. */
  function localSystemPrompt(frame: HubTurnFrame, folder: string | null): string {
    const roots = deps.skillPaths;
    if (!roots) return frame.systemPrompt;
    const cacheDir = runnerSkillCacheDir(roots.cacheRoot, frame.sessionId);
    let deliveredDir: string | null = null;
    if (cacheDir) {
      try {
        deliveredDir = writeDeliveredSkillFiles(cacheDir, frame.skillFiles ?? []);
      } catch (err) {
        console.warn(
          `[desktop-runner] could not write skill files for ${frame.sessionId}: ${(err as Error).message}`,
        );
      }
    }
    return resolveRunnerSkillPaths(frame.systemPrompt, {
      defaultSkillsDir: roots.defaultSkillsDir,
      worktree: folder,
      deliveredDir,
    });
  }

  /**
   * The folder a review reads: the session's worktree on this computer. A
   * review never creates one or a local session row: a session that has not
   * run here has nothing to review.
   */
  async function reviewFolder(
    hub: { hubUrl: string; hubId: string | null },
    sessionId: string,
    remoteProjectId: string,
  ): Promise<
    | { ok: true; folder: string }
    | { ok: false; code: 'not_linked' | 'no_worktree' | 'failed'; message: string }
  > {
    const project = findLinkedProject(deps.getProjects(), hub, remoteProjectId);
    const closed = project ? deps.runnerAdmissionClosed?.(project.id) : null;
    if (closed) return { ok: false, code: 'failed', message: closed };
    if (!project?.cwd) {
      return {
        ok: false,
        code: 'not_linked',
        message: `No folder on this computer is linked to ${remoteProjectId}.`,
      };
    }
    const existing = deps.getSession(sessionId);
    if (!existing || existing.deleted_at) {
      return {
        ok: false,
        code: 'no_worktree',
        message: 'This session has not run on this computer, so there is nothing to review here.',
      };
    }
    if (!project.agents.some((a) => a.id === existing.agent_id)) {
      return {
        ok: false,
        code: 'failed',
        message: 'This session id belongs to another local project.',
      };
    }
    const { folder } =
      knownFolder(project, sessionId) ??
      (await resolveFolder(project, sessionId, existing.agent_id, true));
    if (!folder) {
      return {
        ok: false,
        code: 'no_worktree',
        message: `No folder on this computer is linked to ${remoteProjectId}.`,
      };
    }
    return { ok: true, folder };
  }

  /** Answer `finalize-git`: read or rebase the session worktree. */
  async function finalizeGitStep(
    hub: { hubUrl: string; hubId: string | null },
    frame: HubFinalizeGitFrame,
  ) {
    const { requestId, sessionId } = frame;
    const fail = (code: FinalizeGitErrorCode, message: string, state?: FinalizeGitState) =>
      out(hub.hubUrl, {
        type: 'finalize-git-result',
        requestId,
        sessionId,
        ok: false,
        code,
        message: redact(message),
        ...(state ? { state } : {}),
      });
    if (!deps.finalizeGit) {
      fail('local_server_unavailable', 'This desktop app cannot run Finalize steps. Update it.');
      return;
    }
    try {
      const resolved = await reviewFolder(hub, sessionId, frame.remoteProjectId);
      if (!resolved.ok) {
        fail(resolved.code, resolved.message);
        return;
      }
      const state = await deps.finalizeGit({
        folder: resolved.folder,
        op: frame.op,
        baseBranch: frame.baseBranch,
        expectedBranch: frame.expectedBranch ?? null,
        ...(frame.changedFiles === true ? { changedFiles: true } : {}),
      });
      out(hub.hubUrl, { type: 'finalize-git-result', requestId, sessionId, ok: true, state });
    } catch (err) {
      logger.warn(
        `[desktop-runner] finalize ${frame.op} for ${sessionId} failed: ${(err as Error)?.message ?? err}`,
      );
      if (err instanceof LocalFinalizeGitError) {
        fail(err.code, err.message, err.state);
      } else if (err instanceof HostError) {
        fail('failed', err.message);
      } else {
        fail('failed', `The Finalize ${frame.op} step failed: ${gitFailureReason(err)}.`);
      }
    }
  }

  /** Answer `review-branches`: the session folder's branch names, nothing else. */
  async function reviewBranches(
    hub: { hubUrl: string; hubId: string | null },
    frame: HubReviewBranchesFrame,
  ) {
    const { requestId, sessionId } = frame;
    const fail = (
      code: 'not_linked' | 'no_worktree' | 'local_server_unavailable' | 'failed',
      message: string,
    ) =>
      out(hub.hubUrl, {
        type: 'review-branches-result',
        requestId,
        sessionId,
        ok: false,
        code,
        message: redact(message),
      });
    if (!deps.listReviewBranches) {
      fail('local_server_unavailable', 'This desktop app cannot list branches. Update it.');
      return;
    }
    try {
      const resolved = await reviewFolder(hub, sessionId, frame.remoteProjectId);
      if (!resolved.ok) {
        fail(resolved.code, resolved.message);
        return;
      }
      const branches = await deps.listReviewBranches({
        folder: resolved.folder,
        query: frame.query ?? null,
      });
      out(hub.hubUrl, { type: 'review-branches-result', requestId, sessionId, ok: true, branches });
    } catch (err) {
      logger.warn(
        `[desktop-runner] branch list for ${sessionId} failed: ${(err as Error)?.message ?? err}`,
      );
      fail('failed', `Could not list the branches: ${gitFailureReason(err)}.`);
    }
  }

  /** The folder a running turn of this host writes in, when it is known. */
  function runningFolder(sessionId: string): string | null {
    const cached = worktrees.get(sessionId);
    if (cached) return cached;
    if (deps.prepareWorktree) return null;
    const row = deps.getSession(sessionId);
    const project = row
      ? deps.getProjects().find((p) => p.agents.some((a) => a.id === row.agent_id))
      : undefined;
    return project?.cwd ?? null;
  }

  /**
   * Answer `code-files`: run the browser Code view's op in the session's
   * folder on this computer, with the same code the Hub runs on its own
   * worktrees.
   */
  async function codeFiles(
    hub: { hubUrl: string; hubId: string | null },
    frame: HubCodeFilesFrame,
  ) {
    const { requestId, sessionId } = frame;
    const reply = (status: number, body: Record<string, unknown>) =>
      out(hub.hubUrl, { type: 'code-files-result', requestId, sessionId, status, body });
    try {
      const resolved = await reviewFolder(hub, sessionId, frame.remoteProjectId);
      if (!resolved.ok) {
        reply(resolved.code === 'failed' ? 409 : 404, {
          error: resolved.code,
          message: redact(resolved.message),
        });
        return;
      }
      const folder = resolved.folder;
      // No base named means the default branch now, so an older target is dropped.
      deps.setSessionBaseBranch?.(sessionId, frame.baseBranch ?? null);
      const result = await runCodeFilesOp(
        {
          io: new HostWorktreeIo(folder),
          mode: 'branch',
          baseBranch: frame.baseBranch ?? null,
          writerActive: () => {
            if (
              deps.isSessionBusy(sessionId) ||
              deps.isFolderBusy?.(folder) === true ||
              folderHasActiveWriter(folder, [...busySessions].map(runningFolder))
            ) {
              return 'agent';
            }
            return deps.hasRunningShellIn?.(folder) === true ? 'background_shell' : null;
          },
        },
        frame,
      );
      reply(result.status, result.body);
    } catch (err) {
      logger.warn(
        `[desktop-runner] code view ${frame.op} for ${sessionId} failed: ${(err as Error)?.message ?? err}`,
      );
      reply(500, {
        error: CODE_FILES_FAILURE[frame.op],
        message: redact(`The ${frame.op} step failed: ${gitFailureReason(err)}.`),
      });
    }
  }

  /**
   * Answer `review-diff`: fetch the base, then diff the session branch (or,
   * for `working_tree`, the current changes) against it.
   */
  async function reviewDiff(
    hub: { hubUrl: string; hubId: string | null },
    frame: HubReviewDiffFrame,
  ) {
    const { requestId, sessionId } = frame;
    const fail = (
      code: 'not_linked' | 'no_worktree' | 'fetch_failed' | 'local_server_unavailable' | 'failed',
      message: string,
    ) =>
      out(hub.hubUrl, {
        type: 'review-diff-result',
        requestId,
        sessionId,
        ok: false,
        code,
        message: redact(message),
      });
    if (!deps.collectReviewDiff) {
      fail('local_server_unavailable', 'This desktop app cannot compute review diffs. Update it.');
      return;
    }
    try {
      const resolved = await reviewFolder(hub, sessionId, frame.remoteProjectId);
      if (!resolved.ok) {
        fail(resolved.code, resolved.message);
        return;
      }
      const diff = await deps.collectReviewDiff({
        folder: resolved.folder,
        baseBranch: frame.baseBranch,
        ...(frame.scope === 'working_tree' ? { scope: 'working_tree' as const } : {}),
        ...(frame.strictBase ? { strictBase: true } : {}),
      });
      out(hub.hubUrl, { type: 'review-diff-result', requestId, sessionId, ok: true, diff });
    } catch (err) {
      logger.warn(
        `[desktop-runner] review diff for ${sessionId} failed: ${(err as Error)?.message ?? err}`,
      );
      if (err instanceof ReviewTurnError && err.code === 'fetch_failed') {
        fail('fetch_failed', err.message);
      } else if (err instanceof HostError) {
        fail('failed', err.message);
      } else {
        fail('failed', `Could not compute the review diff: ${gitFailureReason(err)}.`);
      }
    }
  }

  /**
   * Run a Finalize reviewer turn: the reviewer's engine, read-only, as a
   * one-shot conversation in the session worktree. The session row, its
   * engine and its CLI resume id are left alone, so the session agent's next
   * turn resumes its own conversation. Paths under the worktree are sent as
   * repo-relative.
   */
  async function runReviewTurn(
    hub: { hubUrl: string; hubId: string | null },
    frame: HubTurnFrame,
    review: ReviewTurnSpec,
  ) {
    const { turnId, sessionId } = frame;
    const hubKey = hubKeyOf(hub);
    const key = turnKey(hubKey, turnId);
    const fail = (code: HostError['code'], message: string) =>
      out(hub.hubUrl, { type: 'turn-error', turnId, sessionId, code, message });
    const runReview = deps.runReviewTurn;
    if (!runReview) {
      fail('invalid', 'This desktop app cannot run reviews. Update it and try again.');
      return;
    }
    if (!deps.isKnownEngine(frame.engine)) {
      fail(
        'engine_unavailable',
        `The reviewer uses ${frame.engine}, which this desktop app does not support.`,
      );
      return;
    }
    if (turns.has(key)) {
      fail('invalid', 'A turn with this id is already running.');
      return;
    }
    if (busySessions.has(sessionId) || deps.isSessionBusy(sessionId)) {
      fail('busy', busyRefusalMessage(deps.sessionBusySince?.(sessionId) ?? null));
      return;
    }
    const controller = new AbortController();
    const state: TurnState = {
      turnId,
      sessionId,
      hubKey,
      cancelled: false,
      detached: false,
      hubUrl: hub.hubUrl,
      folder: null,
      abort: () => controller.abort(),
    };
    busySessions.add(sessionId);
    turns.set(key, state);
    const relay = (f: RunnerToHubFrame) => {
      if (!state.detached) out(hub.hubUrl, f);
    };
    const spend: ReviewSpend | undefined = review.reportSpend
      ? { threadId: null, results: [] }
      : undefined;
    // A review that ends without a reply has still cost something.
    const relaySpendWithoutReply = () => {
      if (!spend?.results.length) return;
      relay({
        type: 'event',
        turnId,
        sessionId,
        event: { type: 'review-spend', sessionId, spend } satisfies ReviewSpendEvent,
      });
    };
    try {
      const unavailable = deps.enginePreflight
        ? await preflightFailure(frame.engine, 'review')
        : null;
      if (unavailable) {
        relay({
          type: 'turn-error',
          turnId,
          sessionId,
          code: 'engine_unavailable',
          ...unavailable,
        });
        return;
      }
      const resolved = await reviewFolder(hub, sessionId, frame.remoteProjectId);
      if (!resolved.ok) {
        throw new HostError(
          resolved.code === 'not_linked' ? 'not_linked' : 'invalid',
          resolved.message,
        );
      }
      const folder = resolved.folder;
      state.folder = folder;
      if (state.cancelled || state.detached) {
        relay({ type: 'turn-done', turnId, sessionId, cancelled: true });
        return;
      }
      const relative = (text: string) => repoRelative(text, folder);
      const readStats: ReviewReadStats | undefined = review.reportReadStats
        ? { readAttempts: 0, readSuccesses: 0, sandboxDenials: 0 }
        : undefined;
      const reply = await runReview({
        sessionId,
        engine: frame.engine,
        model: frame.model,
        systemPrompt: localSystemPrompt(frame, folder),
        userPrompt: review.userPrompt,
        reviewCorpus: review.reviewCorpus,
        tailReminder: review.tailReminder,
        cwd: folder,
        signal: controller.signal,
        onText: (text) =>
          relay({
            type: 'event',
            turnId,
            sessionId,
            event: { type: 'stream', sessionId, content: relative(text) },
          }),
        ...(readStats ? { readStats } : {}),
        ...(spend ? { spend } : {}),
      });
      if (state.cancelled) {
        relaySpendWithoutReply();
        relay({ type: 'turn-done', turnId, sessionId, cancelled: true });
        return;
      }
      relay({
        type: 'event',
        turnId,
        sessionId,
        event: {
          type: 'review-reply',
          sessionId,
          text: relative(reply),
          ...(readStats ? { readStats: { ...readStats } } : {}),
          ...(spend?.results.length ? { spend } : {}),
        } satisfies ReviewReplyEvent,
      });
      relay({ type: 'turn-done', turnId, sessionId });
    } catch (err) {
      relaySpendWithoutReply();
      if (state.cancelled) {
        relay({ type: 'turn-done', turnId, sessionId, cancelled: true });
        return;
      }
      if (err instanceof ReviewTurnError && err.engineStart) {
        const unavailable = await confirmRunFailure(
          frame.engine,
          err.engineStart.kind,
          err.engineStart.detail,
          'review',
          `review ${turnId}`,
        );
        if (unavailable) {
          relay({
            type: 'turn-error',
            turnId,
            sessionId,
            code: 'engine_unavailable',
            ...unavailable,
          });
          return;
        }
        // Not an engine failure after all: report the run's own reason, not
        // the install or sign-in hint it was first read as.
        relay({
          type: 'turn-error',
          turnId,
          sessionId,
          code: 'failed',
          message: err.engineStart.detail || 'The review failed.',
        });
        return;
      }
      const code: HostError['code'] =
        err instanceof HostError
          ? err.code
          : err instanceof ReviewTurnError && err.code === 'engine_unavailable'
            ? 'engine_unavailable'
            : 'failed';
      relay({
        type: 'turn-error',
        turnId,
        sessionId,
        code,
        message: (err as Error)?.message || 'The review failed.',
        ...(err instanceof ReviewTurnError && err.code === 'worktree_unreadable'
          ? { reason: 'worktree_unreadable' as const }
          : {}),
      });
    } finally {
      if (turns.get(key) === state) turns.delete(key);
      busySessions.delete(sessionId);
    }
  }

  /**
   * The relayed frame with this machine's tool result images inline, or as
   * it was when they cannot be read or the frame would pass the size the Hub
   * accepts (the Hub drops an oversized frame, image and result alike).
   */
  function withInlineToolImages(
    frame: Extract<RunnerToHubFrame, { type: 'event' }>,
  ): RunnerToHubFrame {
    const data = frame.event;
    const inner = data.event as Record<string, unknown> | undefined;
    if (!deps.uploadsDir || data.type !== 'session-event' || inner?.type !== 'tool_result') {
      return frame;
    }
    // Room for the base64 strings and their keys, less what the frame
    // already takes.
    const room = RUNNER_FRAME_MAX_CHARS - JSON.stringify(frame).length - 4096;
    if (room <= 0) return frame;
    const event = inlineServedToolResultImages(
      inner as unknown as ToolResultEvent,
      deps.uploadsDir,
      room,
    );
    if (event === (inner as unknown)) return frame;
    const inlined = { ...frame, event: { ...data, event } };
    return JSON.stringify(inlined).length <= RUNNER_FRAME_MAX_CHARS ? inlined : frame;
  }

  /**
   * Write the turn's attached files to this server's uploads folder, where
   * the chat turn copies them into the session folder for the agent. A file
   * that cannot be written is named in the message instead.
   */
  function saveTurnAttachments(frame: HubTurnFrame): {
    images: UploadedAttachment[];
    notice: string;
  } {
    const images: UploadedAttachment[] = [];
    const failed: string[] = [];
    for (const a of frame.attachments ?? []) {
      try {
        if (!deps.uploadsDir) throw new Error('no uploads folder');
        mkdirSync(deps.uploadsDir, { recursive: true });
        writeFileSync(path.join(deps.uploadsDir, a.filename), Buffer.from(a.data, 'base64'));
        images.push({
          id: a.filename.replace(/\.[^.]*$/, ''),
          filename: a.filename,
          originalName: a.originalName || a.filename,
          contentType: a.contentType || 'application/octet-stream',
          url: `/uploads/${encodeURIComponent(a.filename)}`,
        });
      } catch (err) {
        logger.warn(
          `[desktop-runner] could not save attachment ${a.filename} for turn ${frame.turnId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        failed.push(`"${a.filename}"`);
      }
    }
    const notice = failed.length
      ? `\n\n[The user attached ${failed.join(', ')}, but this computer could not save them. Tell the user you cannot see them.]`
      : '';
    return { images, notice };
  }

  async function runTurn(hub: { hubUrl: string; hubId: string | null }, frame: HubTurnFrame) {
    if (frame.review) return runReviewTurn(hub, frame, frame.review);
    const { turnId, sessionId } = frame;
    const hubKey = hubKeyOf(hub);
    const key = turnKey(hubKey, turnId);
    const fail = (code: HostError['code'], message: string) =>
      out(hub.hubUrl, { type: 'turn-error', turnId, sessionId, code, message });

    if (!deps.isKnownEngine(frame.engine)) {
      fail('invalid', `Engine ${frame.engine} is not supported by this desktop app.`);
      return;
    }
    if (turns.has(key)) {
      fail('invalid', 'A turn with this id is already running.');
      return;
    }
    if (busySessions.has(sessionId) || deps.isSessionBusy(sessionId)) {
      fail('busy', busyRefusalMessage(deps.sessionBusySince?.(sessionId) ?? null));
      return;
    }
    // A session whose CLI conversation already began in the linked folder
    // stays there: its resume id belongs to that folder.
    const before = deps.getSession(sessionId);
    const reuseOnly = !!before && !before.deleted_at && !!before.engine_session_id;
    let agentId: string;
    let project: HostProject;
    try {
      ({ agentId, project } = ensureSession(hub, frame));
    } catch (err) {
      if (err instanceof HostError) fail(err.code, err.message);
      else fail('failed', (err as Error)?.message || 'Could not prepare the session.');
      return;
    }
    // The mode changed on the Hub: the previous conversation holds the old
    // mode's instructions, so this turn starts a new one with the Hub prompt.
    if (frame.newConversation) {
      deps.setEngineSessionId(sessionId, null);
      // Tells the Hub the reset took effect; a turn refused above never says so.
      out(hub.hubUrl, {
        type: 'event',
        turnId,
        sessionId,
        event: { type: 'conversation_reset', sessionId },
      });
    }
    if (frame.sitePolicy) sitePolicyHubs.set(sessionId, hubKey);
    else sitePolicyHubs.delete(sessionId);
    if (frame.flowSecrets) flowSecretHubs.set(sessionId, hubKey);
    else flowSecretHubs.delete(sessionId);
    approvalDeciders.set(sessionId, {
      hubKey,
      hubUrl: hub.hubUrl,
      projectId: frame.remoteProjectId,
      decidedBy: frame.approvals ?? null,
    });
    if (frame.chrome) chromeHubs.set(sessionId, hubKey);
    else chromeHubs.delete(sessionId);
    const existing = deps.getSession(sessionId);
    if (frame.cliSessionId && !existing?.engine_session_id) {
      deps.setEngineSessionId(sessionId, frame.cliSessionId);
    }

    // Everything above is synchronous, so no other turn can claim the
    // session or the key between the checks and these writes.
    const state: TurnState = {
      turnId,
      sessionId,
      hubKey,
      cancelled: false,
      detached: false,
      hubUrl: hub.hubUrl,
      folder: null,
    };
    busySessions.add(sessionId);
    turns.set(key, state);
    let releasePreview: (() => void) | null = null;
    let untap: (() => void) | null = null;
    let snapshotted = false;
    const endSnapshot = async () => {
      if (!snapshotted) return;
      snapshotted = false;
      await snapshotTurn('end', sessionId, turnId, state.folder);
    };
    const relay = (f: RunnerToHubFrame) => {
      if (!state.detached) out(hub.hubUrl, f);
    };
    // A cancel that lands before the chat starts is honoured here: nothing on
    // this machine writes a cancel line for it, so the reason goes back to the
    // Hub to write.
    // Checked synchronously so a turn that was not cancelled starts without
    // extra ticks.
    const cancelledBeforeChat = () => state.cancelled || state.detached;
    const reportStoppedBeforeChat = async () => {
      await endSnapshot();
      relay({
        type: 'turn-done',
        turnId,
        sessionId,
        cancelled: true,
        ...(state.cancelReason ? { unexplainedCancel: state.cancelReason } : {}),
      });
    };
    try {
      // Only awaited when there is a check, so a turn without one starts as before.
      const unavailable = deps.enginePreflight
        ? await preflightFailure(frame.engine, 'turn')
        : null;
      if (unavailable) {
        relay({
          type: 'turn-error',
          turnId,
          sessionId,
          code: 'engine_unavailable',
          ...unavailable,
        });
        return;
      }
      if (deps.enginePreflight && cancelledBeforeChat()) {
        await reportStoppedBeforeChat();
        return;
      }
      deps.setSessionBaseBranch?.(sessionId, frame.baseBranch ?? null);
      const { folder, note } =
        knownFolder(project, sessionId) ??
        (await resolveFolder(
          project,
          sessionId,
          agentId,
          reuseOnly,
          frame.baseBranch ?? null,
          frame.checkoutBranch ?? null,
        ));
      state.folder = folder;
      if (!state.detached && deps.prepareWorktree) {
        await reportWorkspace(hub.hubUrl, sessionId, folder, note);
      }
      if (cancelledBeforeChat()) {
        await reportStoppedBeforeChat();
        return;
      }
      if (preview && folder) {
        preview.setSpec(sessionId, hub.hubUrl, folder, frame.devServer ?? null, project.id);
        releasePreview = preview.hold(sessionId, hub.hubUrl, folder);
      }
      await snapshotTurn('start', sessionId, turnId, folder);
      snapshotted = true;
      if (cancelledBeforeChat()) {
        await reportStoppedBeforeChat();
        return;
      }
      deps.setSystemPrompt(sessionId, localSystemPrompt(frame, folder), frame.access ?? null, {
        sessionMode: frame.sessionMode ?? null,
        finalizeAutomation: frame.finalizeAutomation ?? null,
        rules: frame.rules ?? null,
      });
      // An error that looks like the engine failing to start or sign in is
      // held until the turn ends and confirmed, so the Hub never shows the
      // CLI's raw output for it.
      let heldError: { event: Record<string, unknown>; looksLike: EngineStartFailureKind } | null =
        null;
      untap = deps.addBroadcastTap((data) => {
        if (data.sessionId !== sessionId) return;
        // The Hub knows the cloud agent, not the local one it was mapped to.
        const event = data.agentId === agentId ? { ...data, agentId: frame.agentId } : data;
        if (data.type === 'error' && typeof data.error === 'string') {
          const looksLike =
            classifyEngineStartFailure({ text: data.error }) ??
            (classifyEngineFailure(data.error) === 'engine-auth' ? 'not_signed_in' : null);
          if (looksLike) {
            heldError ??= { event, looksLike };
            return;
          }
        }
        if (state.cancelReason && isCancelLineFor(data, state.cancelReason)) {
          state.cancelExplained = true;
        }
        const relayed = { type: 'event' as const, turnId, sessionId, event };
        relay(frame.toolImages ? withInlineToolImages(relayed) : relayed);
      });
      const attached = saveTurnAttachments(frame);
      await deps.handleChat({
        type: 'chat',
        agentId,
        sessionId,
        content: frame.message + attached.notice,
        ...(attached.images.length ? { images: attached.images } : {}),
      });
      await waitIdle(sessionId);
      const held = heldError as {
        event: Record<string, unknown>;
        looksLike: EngineStartFailureKind;
      } | null;
      if (held && !state.cancelled) {
        const raw = String(held.event.error);
        const unavailable = await confirmRunFailure(
          frame.engine,
          held.looksLike,
          raw,
          'turn',
          `turn ${turnId}`,
        );
        if (unavailable) {
          await endSnapshot();
          relay({
            type: 'turn-error',
            turnId,
            sessionId,
            code: 'engine_unavailable',
            ...unavailable,
          });
          return;
        }
        // An ordinary failure: pass it on as one plain line.
        relay({
          type: 'event',
          turnId,
          sessionId,
          event: {
            ...held.event,
            error: sanitizeFailureText(redact(raw), 600) || 'The turn failed.',
          },
        });
      }
      // The agent may have switched branches; the Hub shows (and hands off) what is checked out.
      if (!state.detached && deps.prepareWorktree) {
        await reportWorkspace(hub.hubUrl, sessionId, folder);
      }
      // Before turn-done, so the Hub cannot start the next turn while this one is being read.
      await endSnapshot();
      relay({
        type: 'turn-done',
        turnId,
        sessionId,
        ...(state.cancelled ? { cancelled: true } : {}),
        // A cancel that landed when nothing here could explain it (after the
        // chat ended, while the workspace or snapshot was being reported):
        // the Hub writes the line instead.
        ...(state.cancelled && state.cancelReason && !state.cancelExplained
          ? { unexplainedCancel: state.cancelReason }
          : {}),
      });
    } catch (err) {
      await endSnapshot();
      relay({
        type: 'turn-error',
        turnId,
        sessionId,
        code: err instanceof HostError ? err.code : 'failed',
        message: (err as Error)?.message || 'The turn failed.',
      });
    } finally {
      releasePreview?.();
      untap?.();
      // The session is idle again (waitIdle covered ReAct continuations), so
      // a later ordinary local chat in it builds its own prompt.
      deps.clearSystemPrompt(sessionId);
      if (turns.get(key) === state) turns.delete(key);
      busySessions.delete(sessionId);
    }
  }

  function cancelTurn(state: TurnState, reason?: 'mode_change') {
    if (state.cancelled) return;
    state.cancelled = true;
    if (reason) state.cancelReason = reason;
    if (state.abort) state.abort();
    else if (reason) deps.handleCancel(state.sessionId, reason);
    else deps.handleCancel(state.sessionId);
  }

  function cancel(hub: { hubUrl: string }, turnId: string, reason?: 'mode_change') {
    const state = turns.get(turnKey(hubKeyOf(hub), turnId));
    if (state) cancelTurn(state, reason);
  }

  async function openPty(hub: { hubUrl: string; hubId: string | null }, frame: HubPtyOpenFrame) {
    const { sessionId } = frame;
    const hubKey = hubKeyOf(hub);
    const existing = ptys.get(sessionId);
    if (existing && existing.hubKey !== hubKey) {
      out(hub.hubUrl, {
        type: 'pty-error',
        sessionId,
        message: 'This terminal is open from another Hub.',
      });
      return;
    }
    // A reopen (the Hub reconnected or a new viewer) re-attaches, so the
    // viewer gets the current screen as a snapshot instead of a blank pane.
    if (existing) closePty(sessionId);
    const token = Symbol(sessionId);
    const viewerId = randomUUID();
    const entry: PtyEntry = {
      hubKey,
      token,
      viewerId,
      detach: null,
      offExit: null,
      hubUrl: hub.hubUrl,
      folder: null,
    };
    ptys.set(sessionId, entry);
    let folder: string | null;
    try {
      const reuseOnly = !!deps.getSession(sessionId)?.engine_session_id;
      const { project, agentId } = ensureSession(hub, {
        sessionId,
        remoteProjectId: frame.remoteProjectId,
        agentId: '',
      });
      // The shell opens in the worktree, so it must exist before the attach.
      const resolved =
        knownFolder(project, sessionId) ??
        (await resolveFolder(project, sessionId, agentId, reuseOnly));
      folder = resolved.folder;
      entry.folder = folder;
      if (currentPty(sessionId, token)) {
        void reportWorkspace(hub.hubUrl, sessionId, folder, resolved.note);
      }
    } catch (err) {
      if (!currentPty(sessionId, token)) return;
      ptys.delete(sessionId);
      out(hub.hubUrl, { type: 'pty-error', sessionId, message: (err as Error).message });
      return;
    }
    if (!currentPty(sessionId, token)) return;
    let attached: { snapshot: string; detach: () => void };
    try {
      attached = await deps.ptyHost.attach(sessionId, {
        id: viewerId,
        cols: frame.cols,
        rows: frame.rows,
        onData: (data) => {
          if (currentPty(sessionId, token)) {
            out(hub.hubUrl, { type: 'pty-data', sessionId, data: encodePty(data) });
          }
        },
      });
    } catch (err) {
      if (!currentPty(sessionId, token)) return;
      ptys.delete(sessionId);
      // The pty factory's message names the errno, shell, cwd and helper path.
      out(hub.hubUrl, {
        type: 'pty-error',
        sessionId,
        message: (err as Error)?.message || 'Could not open the terminal.',
      });
      return;
    }
    // Closed, Hub gone or superseded while attaching: give the viewer back.
    if (!currentPty(sessionId, token)) {
      attached.detach();
      return;
    }
    entry.detach = attached.detach;
    if (preview && folder) {
      previewHolds.get(sessionId)?.();
      previewHolds.set(sessionId, preview.hold(sessionId, hub.hubUrl, folder));
    }
    entry.offExit =
      deps.ptyHost.get(sessionId)?.onExit((e) => {
        if (!currentPty(sessionId, token)) return;
        ptys.delete(sessionId);
        previewHolds.get(sessionId)?.();
        previewHolds.delete(sessionId);
        void reportWorkspace(hub.hubUrl, sessionId, folder);
        out(hub.hubUrl, {
          type: 'pty-exit',
          sessionId,
          exitCode: e.exitCode,
          signal: e.signal ?? null,
        });
      }) ?? null;
    if (attached.snapshot) {
      out(hub.hubUrl, { type: 'pty-data', sessionId, data: encodePty(attached.snapshot) });
    }
  }

  /** Drop the entry; a still-pending attach sees the stale token and detaches itself. */
  function closePty(sessionId: string) {
    const entry = ptys.get(sessionId);
    if (!entry) return;
    ptys.delete(sessionId);
    previewHolds.get(sessionId)?.();
    previewHolds.delete(sessionId);
    entry.offExit?.();
    entry.detach?.();
    // Commands typed in the terminal may have switched branches.
    void reportWorkspace(entry.hubUrl, sessionId, entry.folder);
  }

  /** A Hub connection ended: its terminals detach and its turns are cancelled. */
  function hubClosed(hub: { hubUrl: string }) {
    const key = hubKeyOf(hub);
    // Before closing terminals: their close reports would go to a dead connection.
    closedHubs.add(key);
    scriptScreencast.hubClosed(hub.hubUrl);
    for (const [sessionId, last] of [...reported]) {
      if (last.hubKey === key) reported.delete(sessionId);
    }
    // Watches and starts this connection asked for that are still setting up must not land.
    hubGenerations.set(key, hubGeneration(key) + 1);
    for (const [sessionId, entry] of [...ptys]) {
      if (entry.hubKey === key) closePty(sessionId);
    }
    for (const state of turns.values()) {
      if (state.hubKey !== key) continue;
      state.detached = true;
      cancelTurn(state);
    }
    for (const [requestId, p] of [...pendingVerify]) {
      if (p.hubKey !== key) continue;
      pendingVerify.delete(requestId);
      clearTimeout(p.timer);
      p.resolve({ ok: false, error: 'The connection to the Hub ended before it answered.' });
    }
    for (const [requestId, p] of [...pendingSite]) {
      if (p.hubKey === key)
        settleSite(requestId, 'the connection to the Hub ended before it answered');
    }
    for (const p of [...pendingApprovals.values()]) {
      if (p.hubKey === key) {
        p.settle({ ok: false, error: 'the connection to the Hub ended', dropped: true });
      }
    }
    for (const [requestId, p] of [...pendingChrome]) {
      if (p.hubKey === key) settleChrome(requestId, notConnectedChrome(p.op));
    }
    for (const [requestId, p] of [...pendingFlowSecret]) {
      if (p.hubKey === key)
        settleFlowSecret(
          requestId,
          'unreachable',
          'the connection to the Hub ended before it answered',
        );
    }
    // An unconfirmed removal does not run.
    for (const [cleanupId, p] of [...pendingConfirms]) {
      if (p.hubKey === key) settleConfirm(cleanupId, 'stop');
    }
  }

  /** The Hub and folder of a session this machine runs: its live turn, else its preview. */
  function sessionLink(sessionId: string): { hubUrl: string; folder: string | null } | null {
    for (const t of turns.values()) {
      if (t.sessionId === sessionId && !t.detached) return { hubUrl: t.hubUrl, folder: t.folder };
    }
    const hubUrl = preview?.hubUrlOf(sessionId) ?? null;
    return hubUrl ? { hubUrl, folder: preview?.folderOf(sessionId) ?? null } : null;
  }

  /** Send a verify frame to the session's Hub and wait for its `verify-reply`. */
  function requestVerify(
    sessionId: string,
    body:
      | Omit<RunnerVerifyRecordFrame, 'requestId' | 'sessionId'>
      | { type: 'verify-evidence'; features: VerifyFeatureRef[] },
  ): Promise<LocalVerifyReply> {
    const link = sessionLink(sessionId);
    if (!link) {
      return Promise.resolve({
        ok: false,
        error: 'This session is not connected to its Hub on this computer.',
      });
    }
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingVerify.delete(requestId);
        resolve({
          ok: false,
          error:
            'The Hub did not answer in time. It may be too old to record verification from the desktop app.',
        });
      }, verifyTimeoutMs);
      pendingVerify.set(requestId, { hubKey: hubKeyOf(link), sessionId, resolve, timer });
      out(link.hubUrl, { ...body, requestId, sessionId } as RunnerToHubFrame);
    });
  }

  function verifyReply(hub: { hubUrl: string }, frame: HubVerifyReplyFrame) {
    const p = pendingVerify.get(frame.requestId);
    if (!p || p.hubKey !== hubKeyOf(hub) || p.sessionId !== frame.sessionId) return;
    pendingVerify.delete(frame.requestId);
    clearTimeout(p.timer);
    p.resolve(
      frame.ok
        ? {
            ok: true,
            evidence: frame.evidence,
            ...(frame.recordedId ? { recordedId: frame.recordedId } : {}),
          }
        : { ok: false, error: frame.error || 'The Hub refused the request.' },
    );
  }

  function settleSite(requestId: string, error: string, stopped = false) {
    const p = pendingSite.get(requestId);
    if (!p) return;
    pendingSite.delete(requestId);
    clearTimeout(p.timer);
    if (p.kind === 'approval') {
      if (p.poll) clearInterval(p.poll);
      p.resolve({ ok: false, error, ...(stopped ? { stopped } : {}) });
    } else {
      p.resolve({ ok: false, error });
    }
  }

  /** The Hub link of a session whose Hub answers site policy requests, or null. */
  function sitePolicyLink(sessionId: string): { hubUrl: string } | null {
    const link = sessionLink(sessionId);
    const hubKey = sitePolicyHubs.get(sessionId);
    return link && hubKey && hubKeyOf(link) === hubKey ? link : null;
  }

  const sitePolicy: HubSitePolicyClient = {
    supported: (sessionId) => sitePolicyHubs.has(sessionId),
    lookup(sessionId) {
      const link = sitePolicyLink(sessionId);
      if (!link) {
        return Promise.resolve({ ok: false, error: 'this session is not connected to its Hub' });
      }
      const requestId = randomUUID();
      return new Promise<HubSitePolicyLookup>((resolve) => {
        const timer = setTimeout(
          () => settleSite(requestId, 'the Hub did not answer in time'),
          sitePolicyTimeoutMs,
        );
        pendingSite.set(requestId, {
          kind: 'policy',
          hubKey: hubKeyOf(link),
          sessionId,
          resolve,
          timer,
        });
        out(link.hubUrl, { type: 'site-policy', requestId, sessionId });
      });
    },
    authorize(sessionId, check: DevtoolsSiteCheck, opts = {}) {
      const link = sitePolicyLink(sessionId);
      if (!link) {
        return Promise.resolve({ ok: false, error: 'this session is not connected to its Hub' });
      }
      const requestId = randomUUID();
      return new Promise<HubSiteAuthorizeResult>((resolve) => {
        const timer = setTimeout(
          () => settleSite(requestId, 'the Hub did not answer in time'),
          siteApprovalTimeoutMs,
        );
        const poll = opts.isCancelled
          ? setInterval(() => {
              if (!opts.isCancelled!() || !pendingSite.has(requestId)) return;
              out(link.hubUrl, { type: 'site-approval-cancel', requestId, sessionId });
              settleSite(requestId, 'the turn was stopped while it waited for approval', true);
            }, siteApprovalCancelPollMs)
          : null;
        poll?.unref?.();
        pendingSite.set(requestId, {
          kind: 'approval',
          hubKey: hubKeyOf(link),
          sessionId,
          resolve,
          timer,
          poll,
        });
        out(link.hubUrl, {
          type: 'site-approval',
          requestId,
          sessionId,
          kind: check.kind,
          action: check.action,
          url: check.url,
          description: check.description.slice(0, 300),
        });
      });
    },
  };

  const approvals: HubApprovalClient = {
    decidedBy: (sessionId) => approvalDeciders.get(sessionId)?.decidedBy ?? null,
    projectOf: (sessionId) => approvalDeciders.get(sessionId) ?? null,
    request(sessionId, input, opts = {}) {
      const link = sessionLink(sessionId);
      const hubKey = approvalDeciders.get(sessionId)?.hubKey;
      if (!link || hubKeyOf(link) !== hubKey) {
        return Promise.resolve({ ok: false, error: 'this session is not connected to its Hub' });
      }
      const requestId = randomUUID();
      return new Promise<HubApprovalResult>((resolve) => {
        const settle = (r: HubApprovalResult) => {
          if (!pendingApprovals.delete(requestId)) return;
          clearTimeout(timer);
          clearInterval(poll);
          resolve(r);
        };
        // The Hub's own 24 hours end first; this only covers one that went quiet.
        const timer = setTimeout(
          () => settle({ ok: false, error: 'the Hub did not answer in time' }),
          siteApprovalTimeoutMs,
        );
        const poll = setInterval(() => {
          if (!opts.isCancelled?.()) return;
          out(link.hubUrl, { type: 'approval-request-cancel', requestId, sessionId });
          settle({
            ok: false,
            error: 'the turn was stopped while it waited for approval',
            stopped: true,
          });
        }, siteApprovalCancelPollMs);
        poll.unref?.();
        pendingApprovals.set(requestId, { hubKey, sessionId, settle });
        out(link.hubUrl, {
          type: 'approval-request',
          requestId,
          sessionId,
          action: input.action,
          target: input.target,
          details: input.details,
          ...(input.domain ? { domain: input.domain } : {}),
        });
      });
    },
  };

  function approvalReply(hub: { hubUrl: string }, frame: HubApprovalRequestReplyFrame) {
    const p = pendingApprovals.get(frame.requestId);
    if (!p || p.hubKey !== hubKeyOf(hub) || p.sessionId !== frame.sessionId) return;
    if (frame.outcome === 'local') {
      p.settle({ ok: true, outcome: 'local' });
    } else if (frame.outcome === 'error' || !frame.markdown) {
      p.settle({ ok: false, error: frame.markdown || 'the Hub gave no answer' });
    } else {
      const granted = frame.outcome === 'granted';
      p.settle({
        ok: true,
        outcome: {
          markdown: frame.markdown,
          hostExit: granted ? 0 : (frame.hostExit ?? 1),
          hostDetail: frame.hostDetail || frame.outcome,
          ...(granted ? { allowedByHub: true } : {}),
        },
      });
    }
  }

  function settleFlowSecret(
    requestId: string,
    code: Extract<FlowValuesResult, { ok: false }>['code'],
    error: string,
  ) {
    const p = pendingFlowSecret.get(requestId);
    if (!p) return;
    pendingFlowSecret.delete(requestId);
    clearTimeout(p.timer);
    p.resolve({ ok: false, code, error });
  }

  const flowSecrets: HubFlowSecretClient = {
    supported: (sessionId) => {
      const link = sessionLink(sessionId);
      const hubKey = flowSecretHubs.get(sessionId);
      return !!link && !!hubKey && hubKeyOf(link) === hubKey;
    },
    request(sessionId, source: FlowSecretSourceRequest) {
      const link = sessionLink(sessionId);
      const hubKey = flowSecretHubs.get(sessionId);
      if (!link || !hubKey || hubKeyOf(link) !== hubKey) {
        return Promise.resolve({
          ok: false,
          code: link ? 'unsupported' : 'unreachable',
          error: link
            ? 'the Hub does not hand out flow values yet (it needs updating)'
            : 'this session is not connected to its Hub',
        });
      }
      const requestId = randomUUID();
      return new Promise<FlowValuesResult>((resolve) => {
        const timer = setTimeout(
          () => settleFlowSecret(requestId, 'unreachable', 'the Hub did not answer in time'),
          flowSecretTimeoutMs,
        );
        pendingFlowSecret.set(requestId, { hubKey, sessionId, resolve, timer });
        out(link.hubUrl, { type: 'flow-secret', requestId, sessionId, source });
      });
    },
  };

  function notConnectedChrome(op: string): DevtoolsResult {
    return { ok: false, op, code: 'no_window', error: CHROME_NOT_CONNECTED_ERROR };
  }

  function settleChrome(requestId: string, result: DevtoolsResult) {
    const p = pendingChrome.get(requestId);
    if (!p) return;
    pendingChrome.delete(requestId);
    clearTimeout(p.timer);
    p.resolve(result);
  }

  const chromeRelayGraceMs = deps.chromeRelayGraceMs ?? 5_000;

  /**
   * Run a `chrome` op of a desktop-run session on its owner's Chrome, which
   * connects to the session's Hub. Never rejects. A Hub that does not relay
   * chrome ops (too old), or no link to it, reads as not connected.
   */
  function driveChrome(
    sessionId: string,
    action: DevtoolsRequest['action'],
    opts: { expectOrigin?: string | null; expectRequestUrl?: string; timeoutMs?: number } = {},
  ): Promise<DevtoolsResult> {
    const op = String((action as { op?: unknown }).op ?? '');
    const link = sessionLink(sessionId);
    const hubKey = chromeHubs.get(sessionId);
    if (!link || !hubKey || hubKeyOf(link) !== hubKey) {
      return Promise.resolve(notConnectedChrome(op));
    }
    const requestId = randomUUID();
    const timeoutMs = opts.timeoutMs ?? 30_000;
    return new Promise<DevtoolsResult>((resolve) => {
      const timer = setTimeout(
        () =>
          settleChrome(requestId, {
            ok: false,
            op,
            code: 'timeout',
            error: 'The Hub did not answer in time.',
          }),
        timeoutMs + chromeRelayGraceMs,
      );
      pendingChrome.set(requestId, { hubKey, sessionId, op, resolve, timer });
      out(link.hubUrl, {
        type: 'chrome-op',
        requestId,
        sessionId,
        action,
        ...(opts.expectOrigin !== undefined ? { expectOrigin: opts.expectOrigin } : {}),
        ...(opts.expectRequestUrl !== undefined ? { expectRequestUrl: opts.expectRequestUrl } : {}),
        timeoutMs,
      });
    });
  }

  function chromeOpReply(hub: { hubUrl: string }, frame: HubChromeOpReplyFrame) {
    const p = pendingChrome.get(frame.requestId);
    if (!p || p.hubKey !== hubKeyOf(hub) || p.sessionId !== frame.sessionId) return;
    settleChrome(frame.requestId, frame.result);
  }

  function flowSecretReply(hub: { hubUrl: string }, frame: HubFlowSecretReplyFrame) {
    const p = pendingFlowSecret.get(frame.requestId);
    if (!p || p.hubKey !== hubKeyOf(hub) || p.sessionId !== frame.sessionId) return;
    pendingFlowSecret.delete(frame.requestId);
    clearTimeout(p.timer);
    p.resolve(
      frame.ok && frame.values
        ? { ok: true, values: frame.values }
        : {
            ok: false,
            code: frame.code ?? 'failed',
            error: frame.error || 'the Hub refused the request',
          },
    );
  }

  function sitePolicyReply(
    hub: { hubUrl: string },
    frame: HubSitePolicyReplyFrame | HubSiteApprovalReplyFrame,
  ) {
    const p = pendingSite.get(frame.requestId);
    if (!p || p.hubKey !== hubKeyOf(hub) || p.sessionId !== frame.sessionId) return;
    const want = frame.type === 'site-policy-reply' ? 'policy' : 'approval';
    if (p.kind !== want) return;
    if (!frame.ok) {
      settleSite(frame.requestId, frame.error || 'the Hub refused the request');
      return;
    }
    pendingSite.delete(frame.requestId);
    clearTimeout(p.timer);
    if (p.kind === 'policy' && frame.type === 'site-policy-reply') {
      p.resolve({ ok: true, entries: frame.entries });
      return;
    }
    if (p.kind === 'approval' && frame.type === 'site-approval-reply') {
      if (p.poll) clearInterval(p.poll);
      p.resolve({
        ok: true,
        result: frame.proceed
          ? { proceed: true, host: null, ...(frame.notice ? { notice: frame.notice } : {}) }
          : {
              proceed: false,
              markdown:
                frame.markdown ||
                '## Devtools refused\n\nThe Hub refused this op. Tell the human in chat what you could not do.',
              hostDetail: frame.hostDetail || 'refused',
              summary: 'Refused by the Hub',
              halt:
                frame.halt || `devtools op refused by the Hub (${frame.hostDetail || 'refused'})`,
            },
      });
    }
  }

  /**
   * The Hub is moving a session to this machine. Check that the linked repo
   * can take it (no turn running, no old folder for the session), forget the
   * local CLI conversation, then hand the fetch to main, which holds the Hub
   * key and answers the Hub itself.
   */
  function adoptBranch(hub: { hubUrl: string; hubId: string | null }, frame: HubAdoptBranchFrame) {
    const { requestId, sessionId } = frame;
    const fail = (code: 'not_linked' | 'busy' | 'folder_exists' | 'failed', message: string) =>
      out(hub.hubUrl, {
        type: 'adopt-result',
        requestId,
        sessionId,
        ok: false,
        code,
        message: redact(message),
      });
    let project: HostProject;
    let existing: HostSessionRow | null;
    try {
      ({ project, existing } = admitSession(hub, frame));
    } catch (err) {
      const e = err as HostError;
      fail(
        e.code === 'not_linked' ? 'not_linked' : e.code === 'busy' ? 'busy' : 'failed',
        e.message || 'This computer cannot take the session.',
      );
      return;
    }
    if (!project.cwd) {
      fail('not_linked', `No folder on this computer is linked to ${frame.remoteProjectId}.`);
      return;
    }
    // Anything still settling for this session here would finish on the
    // state from before this adoption: a folder being made read the branch
    // it opens, and a cleanup still running drops the recorded branch when it
    // ends. Refused until it settles; work started after this point reads
    // the adopted branch recorded below.
    const inFlight = sessionWorkInFlight(sessionId);
    if (inFlight) {
      fail('busy', `${inFlight} Wait for it to finish, then move again.`);
      return;
    }
    const cached = worktrees.get(sessionId);
    if ((cached && existsSync(cached)) || deps.sessionWorktreeExists?.(project.id, sessionId)) {
      fail(
        'folder_exists',
        'This computer still has a folder for this session from before, with changes that were never moved. Remove it (or commit and move them first), then try again.',
      );
      return;
    }
    // Its next turn starts a new conversation seeded by the Hub.
    if (existing) deps.setEngineSessionId(sessionId, null);
    // The Hub starts this session with no folder recorded for this machine:
    // the next folder report must go out even if it matches an earlier one.
    reported.delete(sessionId);
    if (!frame.branch) {
      // Nothing to fetch: the first folder is cut fresh, as for a new session.
      deps.adoptedBranches?.delete(sessionId);
      out(hub.hubUrl, { type: 'adopt-result', requestId, sessionId, ok: true });
      return;
    }
    deps.adoptedBranches?.set(sessionId, frame.branch);
    try {
      deps.send({
        type: DESKTOP_RUNNER_IPC_FETCH,
        hubUrl: hub.hubUrl,
        requestId,
        sessionId,
        remoteProjectId: frame.remoteProjectId,
        target: frame.target,
        cwd: project.cwd,
        branch: frame.branch,
        headSha: frame.headSha,
      });
    } catch (err) {
      fail('failed', (err as Error)?.message || 'Could not reach the desktop app.');
    }
  }

  /**
   * The Hub wants the session's branch for Finalize. Check the folder here
   * (no turn running, everything committed, a branch checked out), then hand
   * the push to main, which holds the Hub key and answers the Hub itself.
   */
  async function pushBranch(
    hub: { hubUrl: string; hubId: string | null },
    frame: HubPushBranchFrame,
  ) {
    const { requestId, sessionId } = frame;
    const fail = (
      code:
        | 'not_linked'
        | 'no_worktree'
        | 'busy'
        | 'dirty'
        | 'detached'
        | 'protected_branch'
        | 'failed',
      message: string,
    ) =>
      out(hub.hubUrl, {
        type: 'push-result',
        requestId,
        sessionId,
        ok: false,
        code,
        message: redact(message),
      });
    // A Local session moving to the Hub under this new id: its own folder answers.
    const alias = handoffAliasFor(sessionId);
    const localId = alias?.localSessionId ?? sessionId;
    const isBusy = () => busySessions.has(localId) || deps.isSessionBusy(localId);
    const project = findLinkedProject(deps.getProjects(), hub, frame.remoteProjectId);
    if (!project?.cwd) {
      fail('not_linked', `No folder on this computer is linked to ${frame.remoteProjectId}.`);
      return;
    }
    const existing = alias ? null : deps.getSession(sessionId);
    if (!alias && (!existing || existing.deleted_at)) {
      fail(
        'no_worktree',
        'This session has not run on this computer, so there is nothing to push.',
      );
      return;
    }
    if (existing && !project.agents.some((a) => a.id === existing.agent_id)) {
      fail('failed', 'This session id belongs to another local project.');
      return;
    }
    if (isBusy()) {
      fail('busy', 'A turn is running for this session on this computer. Wait for it to finish.');
      return;
    }
    let folder: string | null;
    let readiness: HandoffReadiness;
    try {
      folder = alias
        ? alias.folder
        : (
            knownFolder(project, sessionId) ??
            (await resolveFolder(project, sessionId, existing!.agent_id, true))
          ).folder;
      if (!folder) {
        fail('no_worktree', `No folder on this computer is linked to ${frame.remoteProjectId}.`);
        return;
      }
      readiness = await (deps.handoffReadiness ?? handoffReadiness)(folder);
    } catch (err) {
      // No folder here and the branch it would open is gone: there is no
      // work on this computer to push. Saying so (not a failure) lets the Hub
      // move the session over from the branch it still has.
      if (err instanceof HostError && err.movedBranchMissing) {
        fail(
          'no_worktree',
          'This session has no folder on this computer and the branch it moved here on is gone, so there is nothing to push.',
        );
        return;
      }
      logger.warn(
        `[desktop-runner] hand-off check for ${sessionId} failed: ${(err as Error)?.message ?? err}`,
      );
      fail('failed', `Could not read the session folder: ${gitFailureReason(err)}.`);
      return;
    }
    const name = path.basename(folder);
    if (readiness.kind === 'dirty') {
      fail(
        'dirty',
        `${name} has ${readiness.changed} uncommitted ${readiness.changed === 1 ? 'change' : 'changes'}. Commit or discard ${readiness.changed === 1 ? 'it' : 'them'}, then start Finalize again.`,
      );
      return;
    }
    if (readiness.kind === 'detached') {
      fail(
        'detached',
        `${name} has no branch checked out (detached HEAD). Check out a branch, then start Finalize again.`,
      );
      return;
    }
    if (frame.protectedBranches.includes(readiness.branch)) {
      fail(
        'protected_branch',
        `${name} is on ${readiness.branch}, the branch this work would merge into. Move the commits to a feature branch (git switch -c <name>), then start Finalize again.`,
      );
      return;
    }
    // The check may have just made the folder (a session moved here that ran
    // no turn yet). The Hub learns of it before the push result, on the same
    // connection, so the hand-off queues the folder's cleanup.
    if (!alias) await reportWorkspace(hub.hubUrl, sessionId, folder);
    // The checks awaited git: a turn may have started meanwhile.
    if (isBusy()) {
      fail('busy', 'A turn is running for this session on this computer. Wait for it to finish.');
      return;
    }
    try {
      deps.send({
        type: DESKTOP_RUNNER_IPC_PUSH,
        hubUrl: hub.hubUrl,
        requestId,
        sessionId,
        remoteProjectId: frame.remoteProjectId,
        target: frame.target,
        cwd: folder,
        branch: readiness.branch,
        headSha: readiness.headSha,
        protectedBranches: frame.protectedBranches,
      });
    } catch (err) {
      fail('failed', (err as Error)?.message || 'Could not reach the desktop app.');
    }
  }

  /**
   * The folder Code mode opens for a session: its worktree, created the same
   * way a terminal would create it. Only Electron main asks, over the fork
   * IPC channel, and the answer goes back the same way; the Hub only gets the
   * usual workspace report (folder name and branch).
   */
  async function codeModeFolder(raw: Record<string, unknown>): Promise<void> {
    const id = typeof raw.id === 'string' ? raw.id : null;
    if (!id) return;
    const reply = (result: { ok: true; folder: string } | { ok: false; error: string }) => {
      try {
        deps.send({ type: DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER_RESULT, id, ...result });
      } catch (err) {
        logger.warn(`[desktop-runner] code mode reply failed: ${(err as Error)?.message ?? err}`);
      }
    };
    const { hubUrl, sessionId, remoteProjectId } = raw;
    if (
      typeof hubUrl !== 'string' ||
      typeof sessionId !== 'string' ||
      !sessionId ||
      typeof remoteProjectId !== 'string' ||
      !remoteProjectId
    ) {
      reply({ ok: false, error: 'Malformed Code mode request.' });
      return;
    }
    const hub = { hubUrl, hubId: typeof raw.hubId === 'string' ? raw.hubId : null };
    try {
      const reuseOnly = !!deps.getSession(sessionId)?.engine_session_id;
      const { project, agentId } = ensureSession(hub, { sessionId, remoteProjectId, agentId: '' });
      const resolved =
        knownFolder(project, sessionId) ??
        (await resolveFolder(project, sessionId, agentId, reuseOnly));
      if (!resolved.folder) {
        reply({ ok: false, error: 'The linked local project has no folder.' });
        return;
      }
      void reportWorkspace(hub.hubUrl, sessionId, resolved.folder, resolved.note);
      reply({ ok: true, folder: resolved.folder });
    } catch (err) {
      reply({ ok: false, error: (err as Error)?.message || 'Could not find the session folder.' });
    }
  }

  const localFolders = createLocalCodeModeFolders({
    getSession: (sessionId) => deps.getSession(sessionId),
    getProject: (projectId) => deps.getProjects().find((p) => p.id === projectId),
    // Session rows name their agent, not their project.
    getProjectForAgent: (agentId) =>
      deps.getProjects().find((p) => p.agents.some((a) => a.id === agentId)),
    ...(deps.isDirectory ? { isDirectory: deps.isDirectory } : {}),
    ...(deps.prepareLocalSessionWorktree
      ? { prepareWorktree: deps.prepareLocalSessionWorktree }
      : {}),
    watchWorktreeFailure: (sessionId, onFailure) =>
      deps.addBroadcastTap((data) => {
        if (data.type === 'worktree_failed' && data.sessionId === sessionId) {
          onFailure(typeof data.error === 'string' && data.error ? data.error : 'unknown error');
        }
      }),
    ...(deps.localWorktreeReplyMs !== undefined
      ? { replyWithinMs: deps.localWorktreeReplyMs }
      : {}),
  });

  /**
   * Code mode from the local window on a Hub session this app runs: the
   * runner's folder for it, found as a turn would find it (reusing, never
   * cutting, a branch for a conversation already under way). Null for any
   * other session.
   */
  async function runnerSessionFolder(
    sessionId: string,
  ): Promise<{ ok: true; folder: string } | { ok: false; error: string } | null> {
    const session = deps.getSession(sessionId);
    if (!session || session.deleted_at || !deps.isRunnerSession?.(sessionId)) return null;
    const project = deps
      .getProjects()
      .find((p) => p.remoteLink && p.agents.some((a) => a.id === session.agent_id));
    if (!project) return { ok: false, error: 'The linked local project for this session is gone.' };
    const resolved =
      knownFolder(project, sessionId) ??
      (await resolveFolder(project, sessionId, session.agent_id, !!session.engine_session_id));
    if (!resolved.folder) return { ok: false, error: 'The linked local project has no folder.' };
    return { ok: true, folder: resolved.folder };
  }

  /**
   * Code mode from the local window on a Hub session this computer runs that
   * has had no turn here yet, so the runner has no row for it. The window
   * showed it under a linked local project, which names its Hub; the row is
   * made now the way a first turn would make it, and its folder prepared.
   * Null when the project is not linked.
   */
  async function linkedSessionFolder(
    sessionId: string,
    projectId: string,
  ): Promise<{ ok: true; folder: string } | { ok: false; error: string } | null> {
    const linked = deps.getProjects().find((p) => p.id === projectId);
    const link = linked?.remoteLink;
    if (!linked || !link?.hubUrl || !link.projectId) return null;
    const hub = { hubUrl: link.hubUrl, hubId: link.hubId ?? null };
    const reuseOnly = !!deps.getSession(sessionId)?.engine_session_id;
    const { project, agentId } = ensureSession(hub, {
      sessionId,
      remoteProjectId: link.projectId,
      agentId: '',
    });
    const resolved =
      knownFolder(project, sessionId) ??
      (await resolveFolder(project, sessionId, agentId, reuseOnly));
    if (!resolved.folder) return { ok: false, error: 'The linked local project has no folder.' };
    void reportWorkspace(hub.hubUrl, sessionId, resolved.folder, resolved.note);
    return { ok: true, folder: resolved.folder };
  }

  /**
   * The app's own window asked for a Hub session's preview state. If this
   * machine runs the session but the port detector does not watch it yet (no
   * turn since the server started), start a watch on its folder, found as a
   * turn would find it. True when the detector watches the session.
   */
  async function watchPreviewForWindow(sessionId: string): Promise<boolean> {
    if (!preview) return false;
    const session = deps.getSession(sessionId);
    if (!session || session.deleted_at || !deps.isRunnerSession?.(sessionId)) {
      return !!preview.hubUrlOf(sessionId);
    }
    const project = deps
      .getProjects()
      .find((p) => !!p.remoteLink?.hubUrl && p.agents.some((a) => a.id === session.agent_id));
    const hubUrl = project?.remoteLink?.hubUrl;
    if (preview.hubUrlOf(sessionId)) {
      if (project) await learnPreviewSpec(sessionId, project);
      return true;
    }
    if (!project || !hubUrl) return false;
    const found = await runnerSessionFolder(sessionId);
    if (!found?.ok) return false;
    // Tracked before the spec is asked for, so a turn's spec set meanwhile wins.
    preview.setSpecIfUnknown(sessionId, hubUrl, found.folder, undefined, project.id);
    await learnPreviewSpec(sessionId, project);
    preview.watch(sessionId, hubUrl, found.folder);
    return true;
  }

  /**
   * A watch the window started has no turn frame to carry the project's dev
   * server, so its configured primary port would be unknown and the preview
   * could open the first port found (an API) instead of the frontend. Ask the
   * Hub once; a failed ask is retried on the next poll.
   */
  async function learnPreviewSpec(sessionId: string, project: HostProject): Promise<void> {
    if (!preview || !deps.hubDevServerSpec || preview.specKnown(sessionId)) return;
    let spec: LocalDevServerSpec | null | undefined;
    try {
      spec = await deps.hubDevServerSpec(project);
    } catch {
      spec = undefined;
    }
    if (spec === undefined) return;
    const hubUrl = preview.hubUrlOf(sessionId);
    const folder = preview.folderOf(sessionId);
    if (!hubUrl || !folder) return;
    preview.setSpecIfUnknown(sessionId, hubUrl, folder, spec, project.id);
  }

  /**
   * Code mode for a session of this local server: its worktree (made now when
   * a new session has none yet) or, working in place, its project folder. A
   * Hub session shown under a linked project that is not on this server yet
   * gets its runner row first.
   */
  async function localSessionFolder(raw: Record<string, unknown>): Promise<void> {
    const id = typeof raw.id === 'string' ? raw.id : null;
    if (!id) return;
    const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : '';
    const projectId = typeof raw.projectId === 'string' ? raw.projectId : '';
    let result: { ok: true; folder: string } | { ok: false; error: string };
    try {
      if (!sessionId) result = { ok: false, error: 'Malformed Code mode request.' };
      else {
        result =
          (await runnerSessionFolder(sessionId)) ??
          (projectId && !deps.getSession(sessionId)
            ? await linkedSessionFolder(sessionId, projectId)
            : null) ??
          (await localFolders.resolve(sessionId));
      }
    } catch (err) {
      result = {
        ok: false,
        error: (err as Error)?.message || 'Could not find the session folder.',
      };
    }
    try {
      deps.send({ type: DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER_RESULT, id, ...result });
    } catch (err) {
      logger.warn(`[desktop-runner] code mode reply failed: ${(err as Error)?.message ?? err}`);
    }
  }

  // Removals waiting for the Hub to say whether to proceed, by cleanup id.
  const pendingConfirms = new Map<
    string,
    {
      hubKey: string;
      sessionId: string;
      resolve: (answer: ProceedAnswer) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const confirmTimeoutMs = deps.cleanupConfirmTimeoutMs ?? WORKTREE_CLEANUP_CONFIRM_TIMEOUT_MS;

  function settleConfirm(cleanupId: string, answer: ProceedAnswer): void {
    const pending = pendingConfirms.get(cleanupId);
    if (!pending) return;
    pendingConfirms.delete(cleanupId);
    clearTimeout(pending.timer);
    pending.resolve(answer);
  }

  /**
   * Ask the Hub, right before removing anything, whether the cleanup still
   * stands. The session may have been restored since the request was sent.
   * No answer in time, or a closed connection, means no.
   */
  function askToProceed(
    hub: { hubUrl: string },
    frame: Pick<HubWorktreeCleanupFrame, 'cleanupId' | 'sessionId'>,
  ): Promise<ProceedAnswer> {
    settleConfirm(frame.cleanupId, 'stop');
    return new Promise<ProceedAnswer>((resolve) => {
      const timer = setTimeout(() => settleConfirm(frame.cleanupId, 'stop'), confirmTimeoutMs);
      pendingConfirms.set(frame.cleanupId, {
        hubKey: hubKeyOf(hub),
        sessionId: frame.sessionId,
        resolve,
        timer,
      });
      out(hub.hubUrl, {
        type: 'worktree-cleanup-confirm',
        cleanupId: frame.cleanupId,
        sessionId: frame.sessionId,
      });
    });
  }

  /**
   * Remove a session's worktree for the Hub (archived, deleted or handed
   * off). Never removes a folder with uncommitted work, and never one in use.
   */
  async function cleanupWorktree(
    hub: { hubUrl: string; hubId: string | null },
    frame: HubWorktreeCleanupFrame,
  ): Promise<void> {
    const { sessionId, cleanupId, worktreeName } = frame;
    // Skill files the Hub delivered for this session are of no further use.
    if (deps.skillPaths && !busySessions.has(sessionId)) {
      try {
        removeRunnerSkillCache(deps.skillPaths.cacheRoot, sessionId);
      } catch (err) {
        console.warn(
          `[desktop-runner] could not remove skill files for ${sessionId}: ${(err as Error).message}`,
        );
      }
    }
    const reply = (
      outcome: RunnerWorktreeCleanupResult['outcome'],
      message: string,
      extra: { branch?: string | null; branchKept?: boolean } = {},
    ) =>
      out(hub.hubUrl, {
        type: 'worktree-cleanup-result',
        cleanupId,
        sessionId,
        outcome,
        folderName: worktreeName,
        branch: extra.branch ?? null,
        branchKept: extra.branchKept ?? false,
        message,
      });
    const project = findLinkedProject(deps.getProjects(), hub, frame.remoteProjectId);
    if (!project) {
      reply('not_linked', `No folder on this computer is linked to ${frame.remoteProjectId}.`);
      return;
    }
    if (!deps.removeWorktree) {
      reply('failed', 'This desktop app cannot remove session worktrees.');
      return;
    }
    const existing = deps.getSession(sessionId);
    if (existing && !project.agents.some((a) => a.id === existing.agent_id)) {
      reply('refused', 'This session id belongs to another local project.');
      return;
    }
    const inUse = () => sessionWorkInFlight(sessionId) !== null;
    if (inUse()) {
      reply('busy', 'A turn or setup is running in this session on this computer.');
      return;
    }
    // Nobody on the Hub can use this session's terminal any more.
    if (ptys.has(sessionId)) closePty(sessionId);
    // The session is gone on the Hub: its local preview and dev server go too.
    previewEpochs.set(sessionId, previewEpoch(sessionId) + 1);
    preview?.stop(sessionId);
    let result: RemoveLocalWorktreeResult | null = null;
    let answer: ProceedAnswer | null = null;
    let settle!: () => void;
    cleaning.set(
      sessionId,
      new Promise<void>((resolve) => {
        settle = resolve;
      }),
    );
    try {
      result = await deps.removeWorktree({
        projectId: project.id,
        sessionId,
        worktreeName,
        pushedSha: frame.pushedSha,
        confirm: async () => {
          answer = await askToProceed(hub, frame);
          return answer === 'proceed';
        },
      });
    } catch (err) {
      logger.warn(
        `[desktop-runner] removing the worktree of ${sessionId} failed: ${(err as Error)?.message ?? err}`,
      );
      reply('failed', `Could not remove ${worktreeName}: ${gitFailureReason(err)}.`);
      return;
    } finally {
      // Forget the folder before waiters resume, so they make a new one.
      if (result?.outcome === 'removed' || result?.outcome === 'missing') {
        const cached = worktrees.get(sessionId);
        worktrees.delete(sessionId);
        if (cached) sessionFolders.delete(cached);
        reported.delete(sessionId);
        deps.setSessionWorktree?.(sessionId, null);
      }
      cleaning.delete(sessionId);
      settle();
    }
    if (!result) return;
    switch (result.outcome) {
      case 'refused':
        reply('refused', result.reason);
        return;
      case 'cancelled':
        if (answer === 'in-use') {
          reply(
            'busy',
            `A Code mode window is open on this session; ${worktreeName} is removed after it closes.`,
          );
        } else {
          reply(
            'cancelled',
            `The removal of ${worktreeName} was not confirmed; nothing was removed.`,
          );
        }
        return;
      case 'kept-dirty':
        reply(
          'kept-dirty',
          `${worktreeName} has ${result.changed} uncommitted ${result.changed === 1 ? 'change' : 'changes'}, so it was kept. Nothing was deleted.`,
          { branch: result.branch, branchKept: true },
        );
        return;
      case 'kept-detached':
        reply(
          'kept-detached',
          `${worktreeName} has no branch checked out and ${result.commits === null ? 'commits' : `${result.commits} ${result.commits === 1 ? 'commit' : 'commits'}`} not on origin, so it was kept. Create a branch for them (git switch -c <name>) to keep them, then remove the folder.`,
        );
        return;
      case 'missing':
      case 'removed': {
        // The session's folder here is gone for good (archived, deleted or
        // moved away); a later move here records its branch anew.
        deps.adoptedBranches?.delete(sessionId);
        if (result.outcome === 'missing') {
          reply('missing', `${worktreeName} was already gone.`);
          return;
        }
        const kept = result.branchKept;
        const why = !kept
          ? result.branch
            ? ` Branch ${result.branch} was deleted.`
            : ''
          : kept.reason === 'unpushed'
            ? ` Branch ${result.branch} was kept: it has ${kept.commits === null ? 'commits' : `${kept.commits} ${kept.commits === 1 ? 'commit' : 'commits'}`} not on origin.`
            : kept.reason === 'in-use'
              ? ` Branch ${result.branch} was kept: another folder has it checked out.`
              : ` Branch ${result.branch} was kept: it is not the session's own branch.`;
        reply('removed', `Removed ${worktreeName}.${why}`, {
          branch: result.branch,
          branchKept: !!kept,
        });
        return;
      }
    }
  }

  /** Handle one IPC message. Returns false when it is not for the runner host. */
  function handleMessage(raw: unknown): boolean {
    if (!raw || typeof raw !== 'object') return false;
    const closed = raw as { type?: unknown; hubUrl?: unknown };
    if (closed.type === DESKTOP_RUNNER_IPC_HUB_CLOSED && typeof closed.hubUrl === 'string') {
      hubClosed({ hubUrl: closed.hubUrl });
      return true;
    }
    if (closed.type === DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER) {
      void codeModeFolder(raw as Record<string, unknown>);
      return true;
    }
    if (closed.type === DESKTOP_RUNNER_IPC_LOCAL_CODE_MODE_FOLDER) {
      void localSessionFolder(raw as Record<string, unknown>);
      return true;
    }
    if (closed.type === DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_RESULT) {
      const id = (raw as { id?: unknown }).id;
      if (typeof id === 'string') snapshotter.resolve(id);
      return true;
    }
    const exclusions = parsePreviewExclusionsMessage(raw);
    if (exclusions) {
      preview?.setExclusions(exclusions);
      return true;
    }
    if (closed.type === DESKTOP_RUNNER_IPC_PREVIEW_RESULT) {
      previewResult(raw as { id?: unknown; result?: unknown });
      return true;
    }
    if (closed.type === DESKTOP_RUNNER_IPC_DEVTOOLS_RESULT) {
      devtoolsResult(raw as { id?: unknown; result?: unknown });
      return true;
    }
    const msg = raw as Partial<HostInboundMessage>;
    if (msg.type !== DESKTOP_RUNNER_IPC_IN || typeof msg.hubUrl !== 'string' || !msg.frame) {
      return false;
    }
    const hub = { hubUrl: msg.hubUrl, hubId: typeof msg.hubId === 'string' ? msg.hubId : null };
    // A frame from the Hub means its connection is up again.
    closedHubs.delete(hubKeyOf(hub));
    // Main parsed this already; parse again so the host never trusts its shape.
    const parsed = parseHubToRunnerFrame(msg.frame);
    if (!parsed.ok) {
      logger.warn(`[desktop-runner] dropped malformed frame: ${parsed.error}`);
      return true;
    }
    const frame = parsed.frame;
    switch (frame.type) {
      case 'turn':
        void runTurn(hub, frame);
        break;
      case 'cancel':
        cancel(hub, frame.turnId, frame.reason);
        break;
      case 'pty-open':
        void openPty(hub, frame);
        break;
      case 'pty-data':
        if (ownedPty(hub, frame.sessionId))
          deps.ptyHost.get(frame.sessionId)?.write(decodePty(frame.data));
        break;
      case 'pty-resize': {
        const entry = ownedPty(hub, frame.sessionId);
        if (entry)
          deps.ptyHost.get(frame.sessionId)?.resize(entry.viewerId, frame.cols, frame.rows);
        break;
      }
      case 'pty-close':
        if (ownedPty(hub, frame.sessionId)) closePty(frame.sessionId);
        break;
      case 'preview-watch':
      case 'preview-start':
      case 'preview-stop':
        void handlePreviewFrame(hub, frame);
        break;
      // Main streams the preview window itself and forwards these for the script browser.
      case 'screencast-start':
      case 'screencast-stop':
      case 'screencast-input':
        scriptScreencast.handleHubFrame(hub.hubUrl, frame);
        break;
      case 'verify-reply':
        verifyReply(hub, frame);
        break;
      case 'site-policy-reply':
      case 'site-approval-reply':
        sitePolicyReply(hub, frame);
        break;
      case 'approval-request-reply':
        approvalReply(hub, frame);
        break;
      case 'flow-secret-reply':
        flowSecretReply(hub, frame);
        break;
      case 'chrome-op-reply':
        chromeOpReply(hub, frame);
        break;
      case 'push-branch':
        void pushBranch(hub, frame);
        break;
      case 'finalize-git':
        void finalizeGitStep(hub, frame);
        break;
      case 'review-diff':
        void reviewDiff(hub, frame);
        break;
      case 'adopt-branch':
        adoptBranch(hub, frame);
        break;
      case 'review-branches':
        void reviewBranches(hub, frame);
        break;
      case 'code-files':
        void codeFiles(hub, frame);
        break;
      case 'worktree-cleanup':
        void cleanupWorktree(hub, frame);
        break;
      case 'worktree-cleanup-confirmed': {
        const pending = pendingConfirms.get(frame.cleanupId);
        if (pending && pending.hubKey === hubKeyOf(hub) && pending.sessionId === frame.sessionId) {
          settleConfirm(
            frame.cleanupId,
            frame.proceed ? 'proceed' : frame.inUse ? 'in-use' : 'stop',
          );
        }
        break;
      }
      default:
        break;
    }
    return true;
  }

  const verification: LocalVerifyClient = {
    folderOf: (sessionId) => sessionLink(sessionId)?.folder ?? null,
    record: (sessionId, input) => requestVerify(sessionId, { type: 'verify-record', ...input }),
    evidence: (sessionId, features) =>
      requestVerify(sessionId, { type: 'verify-evidence', features }),
  };

  return {
    handleMessage,
    /** Sessions with a Hub turn running here, from setup to the end (reviews too). */
    busySessionIds: (): string[] => [...busySessions],
    drivePreview,
    driveDevtools,
    agentIdle,
    agentActive,
    /** Site policy and approvals of desktop-run sessions, from their Hub. */
    sitePolicy,
    /** The agent's approval requests in desktop-run sessions, for their Hub to decide. */
    approvals,
    /** Flow run values of desktop-run sessions, from their Hub. */
    flowSecrets,
    /** The chrome tool of desktop-run sessions, relayed to the owner's Chrome through their Hub. */
    driveChrome,
    /** The cloud Hub of a session this machine runs, or null. */
    hubUrlOf: (sessionId: string): string | null => sessionLink(sessionId)?.hubUrl ?? null,
    /** Ask main for a turn snapshot (Code mode's Agent changes view); local chat turns use it too. */
    snapshotTurn,
    /** Preview verify through the session's Hub. */
    verification,
    /** The local preview manager, when preview is wired. */
    preview,
    /** Start the port detector's watch on a Hub session this machine runs, for the app's own window. */
    watchPreviewForWindow,
    /** Turn ids in flight (tests and diagnostics). */
    activeTurns: () => [...turns.values()].map((t) => t.turnId),
    /** Drop every terminal viewer, e.g. when the IPC parent goes away. */
    closeAllPtys: () => {
      for (const id of [...ptys.keys()]) closePty(id);
    },
  };
}

export type LocalRunnerHost = ReturnType<typeof createLocalRunnerHost>;

/** The answer to a removal confirm: go ahead, do not (cancelled or no answer), or not now. */
type ProceedAnswer = 'proceed' | 'stop' | 'in-use';

type RunnerWorktreeCleanupResult = Extract<RunnerToHubFrame, { type: 'worktree-cleanup-result' }>;

export type LocalVerifyReply =
  | { ok: true; evidence: VerifyEvidenceEntry[]; recordedId?: string }
  | { ok: false; error: string };

/** What the local `preview` tool needs to record and read verify evidence on the Hub. */
export interface LocalVerifyClient {
  /** The linked folder the session's code is in. */
  folderOf(sessionId: string): string | null;
  record(
    sessionId: string,
    input: Omit<RunnerVerifyRecordFrame, 'type' | 'requestId' | 'sessionId'>,
  ): Promise<LocalVerifyReply>;
  /** The evidence the gate reads for `features` (touched features and their fingerprints). */
  evidence(sessionId: string, features: VerifyFeatureRef[]): Promise<LocalVerifyReply>;
}

interface IpcParent {
  send?(msg: unknown): boolean;
  connected?: boolean;
  on(event: 'message', listener: (msg: unknown) => void): unknown;
}

/**
 * Listen for runner frames from Electron main. Only the desktop app's fork
 * child has a parent that speaks this channel; elsewhere this is a no-op.
 */
export function attachLocalRunnerHostIpc(
  deps: Omit<LocalRunnerHostDeps, 'send'>,
  opts: { proc?: IpcParent; enabled: boolean },
): LocalRunnerHost | null {
  const proc = opts.proc ?? (process as unknown as IpcParent);
  if (!opts.enabled || typeof proc.send !== 'function') return null;
  const host = createLocalRunnerHost({
    ...deps,
    send: (msg) => {
      if (proc.connected !== false) proc.send?.(msg);
    },
  });
  proc.on('message', (msg) => {
    host.handleMessage(msg);
  });
  return host;
}

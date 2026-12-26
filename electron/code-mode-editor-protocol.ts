import type { CodeEditorState } from '../shared/codeViewFiles.js';
import type {
  ChangesSummary,
  CommitFiles,
  SessionCommit,
} from '../shared/utils/sessionChangesModel.js';
import {
  FINALIZE_AUTOMATION_LABELS,
  FINALIZE_AUTOMATION_LEVELS,
  finalizeAutomationLabel,
  isFinalizeAutomationLevel,
  type FinalizeAutomationLevel,
} from '../shared/utils/sessionLabels.js';
/**
 * Messages between the bundled Agent Hub editor extension and Electron main.
 *
 * Main listens on 127.0.0.1 on a random port. Each Code mode window gets its
 * own random token; the port, token and session id reach the extension host
 * as settings in the window's own workspace file (code-mode-workspace.ts),
 * never through code-server's env, which every window on a folder shares.
 * Every request is a POST of one JSON message to
 * EDITOR_BRIDGE_PATH with `Authorization: Bearer <token>`.
 *
 * Main pushes to the extension over a server-sent events stream: the
 * extension GETs EDITOR_BRIDGE_EVENTS_PATH with the same token and keeps the
 * response open, reconnecting with backoff. Each `data:` line is one
 * EditorBridgeEvent as JSON.
 *
 * This file is bundled into the extension, so it imports only dependency-free
 * shared modules.
 */

/** Env vars the runtime passes to code-server. Only names with this prefix are accepted. */
export const EDITOR_BRIDGE_ENV_PREFIX = 'AGENT_HUB_CODE_MODE_';
/**
 * Comma-separated settings the user's settings.json sets that Agent Hub
 * overrides in the editor; the extension explains it once.
 */
export const ENFORCED_SETTINGS_ENV = 'AGENT_HUB_CODE_MODE_ENFORCED_SETTINGS';
/** Workspace settings that connect one window's extension host to main. */
export const EDITOR_BRIDGE_SETTINGS = {
  port: 'agentHub.bridge.port',
  token: 'agentHub.bridge.token',
  sessionId: 'agentHub.bridge.sessionId',
} as const;

/**
 * Which sidebar a Code mode window shows beside the editor, set per window in
 * its workspace file (code-mode-editor-sidebar.ts): `hub` keeps the Agent Hub
 * Files and Changes panel and hides the editor's activity bar; `editor` shows
 * the editor's own activity bar and side bar, as a local session does.
 */
export const EDITOR_SIDEBAR_SETTING = 'agentHub.editorSidebar';
export type EditorSidebar = 'hub' | 'editor';

export const EDITOR_BRIDGE_PATH = '/agent-hub/editor-bridge/v1';
export const EDITOR_BRIDGE_EVENTS_PATH = '/agent-hub/editor-bridge/v1/events';
export const EDITOR_BRIDGE_MAX_BODY_BYTES = 64 * 1024;
/**
 * Files above this size get a notice instead of a diff, on both sides: main
 * does not serve larger turn-start content, and the extension does not diff a
 * larger file on disk.
 */
export const MAX_DIFF_BYTES = 1024 * 1024;

/** Panel tabs the editor may focus. */
export const EDITOR_PANEL_TABS = ['chat', 'board', 'epic', 'wiki'] as const;
export type EditorPanelTab = (typeof EDITOR_PANEL_TABS)[number];

export type EditorBridgeRequest =
  /** The session's linked card and epic. */
  | { type: 'context' }
  /** Show the Hub panel on `tab` and focus it, opened on `target` when given. */
  | { type: 'focusPanel'; tab: EditorPanelTab; target?: EditorPanelTarget }
  /** Insert an editor selection into the panel composer and focus it. */
  | { type: 'sendSelection'; selection: EditorSelection }
  /** The extension received the pushed event with this id. */
  | { type: 'ack'; id: string }
  /** The session's recent finished turns and the files each changed, newest first. */
  | { type: 'turns' }
  /** A file's content at the start of a turn (worktree-relative path), or at its end with `at: 'end'`. */
  | { type: 'turnFile'; turnId: string; path: string; at?: TurnFileMoment }
  /** Put a file back the way it was at the start of a turn. */
  | { type: 'discardFile'; turnId: string; path: string }
  /** Run `git init` in the folder of a session that is not a git repository (the user confirmed). */
  | { type: 'initRepo' }
  /** The session's current ship state; main also pushes it on every change. */
  | { type: 'shipState' }
  /**
   * Start Finalize for the session at `level` (the session's level is set to
   * it first). `reviewerEngine` reviews with that engine on the machine
   * (Review with another engine); `rememberReviewerEngine` keeps it there.
   */
  | {
      type: 'startFinalize';
      level: FinalizeLevel;
      reviewerEngine?: string;
      rememberReviewerEngine?: boolean;
    }
  /** Cancel the session's Finalize run that is in progress. */
  | { type: 'cancelFinalize' }
  /** The session's epic progress; main also pushes it on every change. `refresh` reads the Hub first. */
  | { type: 'epicProgress'; refresh?: boolean }
  /** Record a reply on a reviewer finding on the Hub. */
  | { type: 'replyFinding'; findingId: string; body: string }
  /** Record that the user disputes a reviewer finding, with the reason, on the Hub. */
  | { type: 'disputeFinding'; findingId: string; reason: string }
  /**
   * Put a message for the session agent into the panel composer and focus
   * it; nothing is sent. `selection` adds the code it is about.
   */
  | { type: 'askAgent'; prompt: string; selection?: EditorSelection; send?: true }
  /** A file as it was in a commit (worktree-relative path), to map review lines onto the file now. */
  | { type: 'reviewedFile'; commit: string; path: string }
  /** Stop the automated turn running on the session on this computer. */
  | { type: 'stopAutomatedTurn' }
  /**
   * Start an on-demand review of the session's current changes (no Finalize,
   * nothing pushed). `engine` runs it with another engine than the
   * reviewer's; `rememberEngine` also keeps it as this machine's.
   * `baseBranch`: a name reviews against that branch and remembers it for
   * the session, null against the default (forgetting the remembered one),
   * absent against the remembered one, else the default.
   */
  | {
      type: 'startReview';
      engine?: string;
      rememberEngine?: boolean;
      baseBranch?: string | null;
    }
  /** The branches the session's review can compare against, for Review changes against.... */
  | { type: 'reviewBranches'; query?: string }
  /** Cancel the session's on-demand review that is running. */
  | { type: 'cancelReview' }
  /** The answer to a `refQuery` event, matched by `searchId`. */
  | { type: 'refAnswer'; answer: RefAnswer }
  | { type: 'editorState'; state: CodeEditorState }
  /** The answer to an `unsavedQuery` event, matched by `queryId`. */
  | { type: 'unsavedAnswer'; answer: UnsavedAnswer }
  /** Open the desktop app's Settings on AI providers, where editor AI keys are entered. */
  | { type: 'openAiProviders' }
  /** Whether a provider is set up for each editor AI purpose; makes no model request. */
  | { type: 'aiProviders' }
  /** Close the window (after the unsaved files check); sent by Close Editor with no tabs open. */
  | { type: 'closeWindow' }
  /** The session's commits since the merge-base and its committed changes, from its Hub. */
  | { type: 'sessionHistory' }
  /** The files one of the session's commits changed, against its first parent. */
  | { type: 'sessionCommitFiles'; sha: string };

/**
 * What the Session view shows. `branch`: a worktree session, its commits since
 * the merge-base with the target branch (newest first) and the files those
 * commits changed. `in-place`: a folder edited in place, with no target
 * branch. `not-git`: the folder is not a repository. `no-worktree`: the
 * session has no folder to read.
 */
export type SessionHistory =
  | {
      kind: 'branch';
      changes: ChangesSummary;
      commits: SessionCommit[];
      commitsTruncated: boolean;
    }
  | { kind: 'in-place' }
  | { kind: 'not-git' }
  | { kind: 'no-worktree' };

/** Per editor AI purpose: a provider, key and model are set up in Settings, AI providers. */
export interface AiProvidersReady {
  completion: boolean;
  edit: boolean;
}

function parseAiProvidersReady(raw: unknown): AiProvidersReady | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.completion !== 'boolean' || typeof r.edit !== 'boolean') return null;
  return { completion: r.completion, edit: r.edit };
}

/**
 * What a panel tab opens on: a card on the Board tab, an epic on the Epic
 * tab, a Finalize step's log over the Chat tab.
 */
export type EditorPanelTarget = { cardId: string } | { epicId: string } | { log: EditorPanelLog };

/** A Finalize step log; `stepIndex` starts at 1 as the Hub numbers steps. */
export interface EditorPanelLog {
  runId: string;
  stepIndex: number;
  /** The log viewer's title, such as the job name; null shows the step number. */
  name: string | null;
}

const PANEL_LOG_NAME_MAX = 256;

function parsePanelLog(raw: unknown): EditorPanelLog | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!isHubId(r.runId)) return null;
  if (typeof r.stepIndex !== 'number' || !Number.isInteger(r.stepIndex) || r.stepIndex < 1) {
    return null;
  }
  if (r.name !== null && r.name !== undefined && typeof r.name !== 'string') return null;
  const name = typeof r.name === 'string' ? r.name.trim().slice(0, PANEL_LOG_NAME_MAX) : '';
  return { runId: r.runId, stepIndex: r.stepIndex, name: name || null };
}

const HUB_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** A Hub card or epic id: what may go into a panel URL. */
export function isHubId(value: unknown): value is string {
  return typeof value === 'string' && HUB_ID_RE.test(value);
}

function parsePanelTarget(
  tab: EditorPanelTab,
  raw: unknown,
): { ok: true; value: EditorPanelTarget | undefined } | { ok: false; message: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  if (tab === 'board' && isHubId(r.cardId) && r.epicId === undefined) {
    return { ok: true, value: { cardId: r.cardId } };
  }
  if (tab === 'epic' && isHubId(r.epicId) && r.cardId === undefined) {
    return { ok: true, value: { epicId: r.epicId } };
  }
  const log =
    tab === 'chat' && r.cardId === undefined && r.epicId === undefined
      ? parsePanelLog(r.log)
      : null;
  if (log) return { ok: true, value: { log } };
  return {
    ok: false,
    message:
      'target must be a cardId for the board tab, an epicId for the epic tab or a log for the chat tab.',
  };
}

/** Longest reply or dispute reason the Hub takes. */
export const FINDING_REPLY_MAX = 4000;
/** Longest composer prompt the extension may insert. */
export const ASK_AGENT_PROMPT_MAX = 16 * 1024;
const FINDING_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const COMMIT_RE = /^[0-9a-f]{7,64}$/;
const FULL_SHA_RE = /^[0-9a-f]{40}$/;

/** The session's Finalize automation levels, in the order the Hub lists them. */
export const FINALIZE_LEVELS = FINALIZE_AUTOMATION_LEVELS;
export type FinalizeLevel = FinalizeAutomationLevel;

/** The labels and descriptions the Hub's level picker shows. */
export const FINALIZE_LEVEL_OPTIONS: ReadonlyArray<{
  level: FinalizeLevel;
  label: string;
  description: string;
}> = [
  {
    level: 'manual',
    label: FINALIZE_AUTOMATION_LABELS.manual,
    description: 'Review and checks run; you push.',
  },
  {
    level: 'review',
    label: FINALIZE_AUTOMATION_LABELS.review,
    description: 'Tests and a review run after every turn; you push.',
  },
  {
    level: 'push',
    label: FINALIZE_AUTOMATION_LABELS.push,
    description: 'Review, checks, then push and open a pull request. No merge.',
  },
  {
    level: 'merge',
    label: FINALIZE_AUTOMATION_LABELS.merge,
    description: 'Review, checks, push, and merge when everything passes.',
  },
];

export function isFinalizeLevel(value: unknown): value is FinalizeLevel {
  return isFinalizeAutomationLevel(value);
}

export function finalizeLevelLabel(level: string | null | undefined): string {
  return finalizeAutomationLabel(level);
}

/** What the Hub said when it accepted a start or cancel. */
export interface FinalizeAccepted {
  /** The Hub's status for the run (`queued`, `handing_off`, `cancelled`, …). */
  status: string;
  runId: string | null;
  /** The Hub's own message, when it sent one. */
  message: string | null;
}

export type TurnChangeStatus = 'added' | 'modified' | 'deleted' | 'renamed';
export const TURN_CHANGE_STATUSES: readonly TurnChangeStatus[] = [
  'added',
  'modified',
  'deleted',
  'renamed',
];

/** One file a turn changed. Paths are worktree-relative with `/` separators. */
export interface TurnFileChange {
  path: string;
  /** The path at the start of the turn, for a rename. */
  oldPath?: string;
  status: TurnChangeStatus;
  /** Line counts; null for a binary file. */
  additions: number | null;
  deletions: number | null;
}

/**
 * What changed in the worktree between the start and end of one turn. Edits
 * the user made by hand during the turn are included: this is a list of
 * changes during the turn, not of the agent's authorship.
 */
export interface TurnChangesSummary {
  turnId: string;
  startedAt: string;
  finishedAt: string;
  files: TurnFileChange[];
  /** More files changed than the list carries. */
  truncated: boolean;
  /**
   * Set when HEAD moved to another branch or to a commit that does not
   * descend from the start one. When the commit changed too, `files` is
   * empty: the snapshots differ by everything between the two commits, which
   * the turn did not write. At the same commit the files are the turn's edits.
   */
  headMove?: TurnHeadMove;
}

/** HEAD at a snapshot: its commit (null on an unborn branch) and branch (null when detached). */
export interface TurnHead {
  sha: string | null;
  branch: string | null;
}

export interface TurnHeadMove {
  from: TurnHead;
  to: TurnHead;
}

/** Whether a turn with this move lists no files (the checked-out commit changed). */
export function headMoveHidesFiles(move: TurnHeadMove): boolean {
  return move.from.sha !== move.to.sha;
}

/** Which snapshot of a turn a `turnFile` request reads. */
export type TurnFileMoment = 'start' | 'end';

/** A file at the start (or end) of a turn. `absent`: the file did not exist then. */
export type TurnFileContent =
  | { kind: 'text'; text: string }
  | { kind: 'absent' }
  | { kind: 'binary' }
  | { kind: 'tooLarge'; bytes: number };

/**
 * Text selected in the editor. `path` is relative to the worktree, with `/`
 * separators: it ends up in a chat message, so absolute paths are refused.
 * Lines are 1-based and inclusive.
 */
export interface EditorSelection {
  path: string;
  startLine: number;
  endLine: number;
  languageId: string;
  text: string;
}

/** A message for the session agent, with the code it is about when there is some. */
export interface AgentPrompt {
  prompt: string;
  selection?: EditorSelection;
  /** Send it to the session agent as a message instead of leaving it in the composer. */
  send?: true;
}

/** What main hands the panel composer: an editor selection, or a prompt. */
export type ComposerInsert = EditorSelection | AgentPrompt;

/** Main to extension, over the events stream. */
export type EditorBridgeEventBody =
  /** Open `path` (absolute, already checked to be inside the worktree) at a 1-based line and column. */
  | {
      type: 'openFile';
      path: string;
      line: number;
      column: number;
      preview?: boolean;
      /** Show the file without moving keyboard focus into it. */
      preserveFocus?: boolean;
    }
  /**
   * Show a diff: `path` (and `oldPath` for a rename) relative to `root`, the
   * worktree; checked by main to stay inside it. The left side is the file at
   * commit `base`, the right side the file at commit `head`, or without `head`
   * the file on disk at `disk` (its realpath, checked by main to be inside the
   * worktree), or an empty side when `disk` is absent because the file is gone.
   */
  | {
      type: 'openDiff';
      root: string;
      path: string;
      oldPath?: string;
      base: string;
      head?: string;
      disk?: string;
    }
  /** A turn finished; `turn` lists what changed in the worktree during it. */
  | { type: 'turnChanges'; turn: TurnChangesSummary }
  /** A turn pushed earlier is no longer kept (its snapshot was dropped); forget it. */
  | { type: 'turnRemoved'; turnId: string }
  /** The session's ship state changed (or the extension reconnected); replaces the last one. */
  | { type: 'shipState'; state: ShipState }
  /** The session's epic progress changed (or the extension reconnected); replaces the last one. */
  | { type: 'epicProgress'; state: EpicProgress }
  /** An automated turn started or ended on the session here; null when none runs. */
  | { type: 'automatedTurn'; state: AutomatedTurnState | null }
  /** A question for the extension; it answers with a `refAnswer` request carrying `searchId`. */
  | { type: 'refQuery'; query: RefQuery }
  /** Which files are unsaved (after saving them all, with `save`); answered with `unsavedAnswer`. */
  | { type: 'unsavedQuery'; query: UnsavedQuery }
  /** AI provider settings changed in the desktop app (or the extension reconnected). */
  | { type: 'aiProviders'; state: AiProvidersReady }
  /** Run one editor command from `EDITOR_COMMANDS` (a menu item or a routed shortcut). */
  | { type: 'runCommand'; command: EditorCommandId };

/**
 * Close the active editor tab, or with no tab open ask main to close the
 * window. The extension's own command; not a VS Code one.
 */
export const CLOSE_EDITOR_OR_WINDOW = 'agentHub.closeEditorOrWindow';

/**
 * The debug browser's editor tab. The extension opens one webview tab of this
 * type; the editor page reports where it sits and main draws the browser over
 * it (code-view-editor-preload.cjs).
 */
export const BROWSER_TAB_VIEW_TYPE = 'agentHub.browser';
export const BROWSER_TAB_COMMANDS = {
  show: 'agentHub.browser.show',
  /** Opens or reveals the tab without taking keyboard focus (an automatic open). */
  showInBackground: 'agentHub.browser.showInBackground',
  close: 'agentHub.browser.close',
} as const;

/**
 * The extension's command that opens its getting-started walkthrough. The
 * bridge carries this one rather than `workbench.action.openWalkthrough`, so
 * it can only ever open Agent Hub's own walkthrough.
 */
export const OPEN_GETTING_STARTED = 'agentHub.openGettingStarted';

/** The extension's command that reveals its Agent changes view (per-turn diffs). */
export const SHOW_AGENT_CHANGES = 'agentHub.showChanges';

/**
 * The only editor commands main may ask the extension to run. Main sends
 * them for the Code mode menu bar and routed shortcuts; anything else is
 * refused on both sides, so the bridge is never a general command runner.
 */
export const EDITOR_COMMANDS = [
  CLOSE_EDITOR_OR_WINDOW,
  BROWSER_TAB_COMMANDS.show,
  BROWSER_TAB_COMMANDS.showInBackground,
  BROWSER_TAB_COMMANDS.close,
  OPEN_GETTING_STARTED,
  SHOW_AGENT_CHANGES,
  'workbench.action.closeActiveEditor',
  'undo',
  'redo',
  'editor.action.selectAll',
  'workbench.action.files.newUntitledFile',
  'workbench.action.files.openFile',
  'workbench.action.files.save',
  'workbench.action.files.saveAs',
  'workbench.action.files.saveAll',
  'workbench.action.files.revert',
  'actions.find',
  'editor.action.startFindReplaceAction',
  'workbench.action.findInFiles',
  'workbench.action.replaceInFiles',
  'editor.action.commentLine',
  'editor.action.blockComment',
  'editor.action.smartSelect.expand',
  'editor.action.smartSelect.shrink',
  'editor.action.copyLinesUpAction',
  'editor.action.copyLinesDownAction',
  'editor.action.moveLinesUpAction',
  'editor.action.moveLinesDownAction',
  'editor.action.insertCursorAbove',
  'editor.action.insertCursorBelow',
  'editor.action.addSelectionToNextFindMatch',
  'editor.action.selectHighlights',
  'workbench.action.showCommands',
  'workbench.action.toggleMenuBar',
  'workbench.action.quickOpen',
  'workbench.action.showAllSymbols',
  'workbench.view.explorer',
  'workbench.view.search',
  'workbench.view.scm',
  'workbench.view.extensions',
  'workbench.actions.view.problems',
  'workbench.action.editor.changeLanguageMode',
  'editor.action.indentation',
  'agentHub.completions.toggle',
  'agentHub.completions.menu',
  'workbench.action.terminal.toggleTerminal',
  'workbench.action.toggleSidebarVisibility',
  'workbench.action.closeSidebar',
  'workbench.action.togglePanel',
  'workbench.action.toggleZenMode',
  'workbench.action.openSettings',
  'workbench.action.openGlobalKeybindings',
] as const;

export type EditorCommandId = (typeof EDITOR_COMMANDS)[number];

export function isEditorCommand(value: unknown): value is EditorCommandId {
  return typeof value === 'string' && (EDITOR_COMMANDS as readonly string[]).includes(value);
}

/** An automated turn running on the session on this computer, for the status bar. */
export interface AutomatedTurnState {
  /** What started it, in plain words (Poller, Epic manager, Review, ...). */
  source: string;
  /** Epoch ms. */
  startedAt: number;
  stopping: boolean;
}

const AUTOMATED_SOURCE_MAX = 64;

function parseAutomatedTurnState(raw: unknown): AutomatedTurnState | null | undefined {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.source !== 'string' || !r.source || r.source.length > AUTOMATED_SOURCE_MAX) {
    return undefined;
  }
  if (typeof r.startedAt !== 'number' || !Number.isFinite(r.startedAt)) return undefined;
  return { source: r.source, startedAt: r.startedAt, stopping: r.stopping === true };
}

/** Each pushed event carries an id the extension acks with `{ type: 'ack', id }`. */
export type EditorBridgeEvent = EditorBridgeEventBody & { id: string };

const EVENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TURN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export const MAX_PATH_LENGTH = 4096;

export interface EditorSessionContext {
  sessionId: string;
  card: { id: string; shortId: string; title: string } | null;
  epicId: string | null;
  /** The session's Finalize automation level; null when the Hub did not say. */
  finalizeLevel?: FinalizeLevel | null;
}

export type EditorBridgeErrorCode =
  | 'unauthorized'
  | 'bad-request'
  | 'no-epic'
  | 'no-window'
  | 'no-panel'
  | 'no-turn'
  /** The session's folder is not a git repository, so turns are not tracked. */
  | 'not-git'
  /** The Hub refused; `message` is the Hub's reason, word for word. */
  | 'refused'
  /** Cancel was asked for, but no Finalize run is in progress. */
  | 'no-run'
  /** Start was asked for while a Finalize run is in progress; nothing was changed. */
  | 'run-in-progress'
  /** Cancel review was asked for, but no on-demand review is running. */
  | 'no-review'
  /** The commit asked for is not one of the session's (any more). */
  | 'no-commit'
  | 'unavailable';

export type EditorBridgeResponse =
  | {
      ok: true;
      context?: EditorSessionContext;
      turns?: TurnChangesSummary[];
      file?: TurnFileContent;
      shipState?: ShipState;
      finalize?: FinalizeAccepted;
      epicProgress?: EpicProgress;
      reply?: ShipFindingReply;
      /** For `startReview` and `cancelReview`: the review as the Hub reported it. */
      review?: ShipOnDemandReview;
      /** For `startReview`: a review was already running, and this is it. */
      alreadyRunning?: boolean;
      /** For `aiProviders`. */
      aiProviders?: AiProvidersReady;
      /** For `reviewBranches`. */
      branches?: ShipReviewBranches;
      /** For `sessionHistory`. */
      history?: SessionHistory;
      /** For `sessionCommitFiles`. */
      commitFiles?: CommitFiles;
    }
  | {
      ok: false;
      error: EditorBridgeErrorCode;
      message: string;
      /** For `refused`: the Hub's error code (`in_flight`, `desktop_runner_offline`, …). */
      hubError?: string;
    };

export function parseEditorBridgeRequest(
  raw: unknown,
): { ok: true; value: EditorBridgeRequest } | { ok: false; message: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, message: 'Expected a JSON object.' };
  const r = raw as Record<string, unknown>;
  switch (r.type) {
    case 'context':
      return { ok: true, value: { type: 'context' } };
    case 'focusPanel': {
      if (!EDITOR_PANEL_TABS.includes(r.tab as EditorPanelTab)) {
        return { ok: false, message: `tab must be one of ${EDITOR_PANEL_TABS.join(', ')}.` };
      }
      const tab = r.tab as EditorPanelTab;
      const target = parsePanelTarget(tab, r.target);
      if (!target.ok) return target;
      return {
        ok: true,
        value: target.value
          ? { type: 'focusPanel', tab, target: target.value }
          : { type: 'focusPanel', tab },
      };
    }
    case 'epicProgress':
      return {
        ok: true,
        value:
          r.refresh === true ? { type: 'epicProgress', refresh: true } : { type: 'epicProgress' },
      };
    case 'ack':
      if (typeof r.id !== 'string' || !EVENT_ID_RE.test(r.id)) {
        return { ok: false, message: 'id must be an event id.' };
      }
      return { ok: true, value: { type: 'ack', id: r.id } };
    case 'turns':
      return { ok: true, value: { type: 'turns' } };
    case 'initRepo':
      return { ok: true, value: { type: 'initRepo' } };
    case 'shipState':
      return { ok: true, value: { type: 'shipState' } };
    case 'stopAutomatedTurn':
      return { ok: true, value: { type: 'stopAutomatedTurn' } };
    case 'startReview': {
      const base: { baseBranch?: string | null } = {};
      if (r.baseBranch === null) base.baseBranch = null;
      else if (r.baseBranch !== undefined) {
        if (
          typeof r.baseBranch !== 'string' ||
          !r.baseBranch ||
          r.baseBranch.length > EDITOR_BRANCH_NAME_MAX
        ) {
          return { ok: false, message: 'baseBranch must be a branch name or null.' };
        }
        base.baseBranch = r.baseBranch;
      }
      if (r.engine === undefined) return { ok: true, value: { type: 'startReview', ...base } };
      if (typeof r.engine !== 'string' || !/^[a-z0-9-]{1,40}$/.test(r.engine)) {
        return { ok: false, message: 'engine must be an engine id.' };
      }
      return {
        ok: true,
        value: {
          type: 'startReview',
          engine: r.engine,
          rememberEngine: r.rememberEngine === true,
          ...base,
        },
      };
    }
    case 'reviewBranches': {
      if (r.query === undefined || r.query === '') {
        return { ok: true, value: { type: 'reviewBranches' } };
      }
      if (typeof r.query !== 'string' || r.query.length > EDITOR_BRANCH_NAME_MAX) {
        return { ok: false, message: 'query must be a short string.' };
      }
      return { ok: true, value: { type: 'reviewBranches', query: r.query } };
    }
    case 'cancelReview':
      return { ok: true, value: { type: 'cancelReview' } };
    case 'openAiProviders':
      return { ok: true, value: { type: 'openAiProviders' } };
    case 'aiProviders':
      return { ok: true, value: { type: 'aiProviders' } };
    case 'startFinalize':
      if (!isFinalizeLevel(r.level)) {
        return { ok: false, message: `level must be one of ${FINALIZE_LEVELS.join(', ')}.` };
      }
      if (r.reviewerEngine === undefined) {
        return { ok: true, value: { type: 'startFinalize', level: r.level } };
      }
      if (typeof r.reviewerEngine !== 'string' || !/^[a-z0-9-]{1,40}$/.test(r.reviewerEngine)) {
        return { ok: false, message: 'reviewerEngine must be an engine id.' };
      }
      return {
        ok: true,
        value: {
          type: 'startFinalize',
          level: r.level,
          reviewerEngine: r.reviewerEngine,
          rememberReviewerEngine: r.rememberReviewerEngine === true,
        },
      };
    case 'cancelFinalize':
      return { ok: true, value: { type: 'cancelFinalize' } };
    case 'turnFile':
    case 'discardFile': {
      if (typeof r.turnId !== 'string' || !TURN_ID_RE.test(r.turnId)) {
        return { ok: false, message: 'turnId must be a turn id.' };
      }
      if (typeof r.path !== 'string' || !isRelativeWorktreePath(r.path)) {
        return { ok: false, message: 'path must be a path relative to the worktree.' };
      }
      if (r.type === 'turnFile' && r.at !== undefined) {
        if (r.at !== 'start' && r.at !== 'end')
          return { ok: false, message: 'at must be start or end.' };
        return { ok: true, value: { type: 'turnFile', turnId: r.turnId, path: r.path, at: r.at } };
      }
      return { ok: true, value: { type: r.type, turnId: r.turnId, path: r.path } };
    }
    case 'sendSelection': {
      const selection = parseEditorSelection(r.selection);
      return selection.ok
        ? { ok: true, value: { type: 'sendSelection', selection: selection.value } }
        : selection;
    }
    case 'replyFinding':
    case 'disputeFinding': {
      if (typeof r.findingId !== 'string' || !FINDING_ID_RE.test(r.findingId)) {
        return { ok: false, message: 'findingId must be a finding id.' };
      }
      const key = r.type === 'replyFinding' ? 'body' : 'reason';
      const value = typeof r[key] === 'string' ? (r[key] as string).trim() : '';
      if (!value || value.length > FINDING_REPLY_MAX) {
        return {
          ok: false,
          message:
            r.type === 'replyFinding'
              ? `The reply must be 1 to ${FINDING_REPLY_MAX} characters.`
              : `A dispute needs a reason of 1 to ${FINDING_REPLY_MAX} characters.`,
        };
      }
      return r.type === 'replyFinding'
        ? { ok: true, value: { type: 'replyFinding', findingId: r.findingId, body: value } }
        : { ok: true, value: { type: 'disputeFinding', findingId: r.findingId, reason: value } };
    }
    case 'askAgent': {
      if (
        typeof r.prompt !== 'string' ||
        !r.prompt.trim() ||
        r.prompt.length > ASK_AGENT_PROMPT_MAX
      ) {
        return { ok: false, message: `prompt must be 1 to ${ASK_AGENT_PROMPT_MAX} characters.` };
      }
      const send = r.send === true ? { send: true as const } : {};
      if (r.selection === undefined)
        return { ok: true, value: { type: 'askAgent', prompt: r.prompt, ...send } };
      const selection = parseEditorSelection(r.selection);
      return selection.ok
        ? {
            ok: true,
            value: { type: 'askAgent', prompt: r.prompt, selection: selection.value, ...send },
          }
        : selection;
    }
    case 'editorState': {
      const state = parseCodeEditorState(r.state);
      return state
        ? { ok: true, value: { type: 'editorState', state } }
        : { ok: false, message: 'Invalid editor state.' };
    }
    case 'refAnswer': {
      const answer = parseRefAnswer(r.answer);
      return answer
        ? { ok: true, value: { type: 'refAnswer', answer } }
        : { ok: false, message: 'answer must be a reference search answer.' };
    }
    case 'unsavedAnswer': {
      const answer = parseUnsavedAnswer(r.answer);
      return answer
        ? { ok: true, value: { type: 'unsavedAnswer', answer } }
        : { ok: false, message: 'answer must be an unsaved files answer.' };
    }
    case 'closeWindow':
      return { ok: true, value: { type: 'closeWindow' } };
    case 'sessionHistory':
      return { ok: true, value: { type: 'sessionHistory' } };
    case 'sessionCommitFiles':
      if (typeof r.sha !== 'string' || !FULL_SHA_RE.test(r.sha)) {
        return { ok: false, message: 'sha must be a full commit sha.' };
      }
      return { ok: true, value: { type: 'sessionCommitFiles', sha: r.sha } };
    case 'reviewedFile': {
      if (typeof r.commit !== 'string' || !COMMIT_RE.test(r.commit)) {
        return { ok: false, message: 'commit must be a commit sha.' };
      }
      if (typeof r.path !== 'string' || !isRelativeWorktreePath(r.path)) {
        return { ok: false, message: 'path must be a path relative to the worktree.' };
      }
      return { ok: true, value: { type: 'reviewedFile', commit: r.commit, path: r.path } };
    }
    default:
      return { ok: false, message: 'Unknown message type.' };
  }
}

function isLine(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

/** A worktree-relative path: no drive, no leading slash, no `..` segment. */
export function isRelativeWorktreePath(value: string): boolean {
  if (!value || value.length > MAX_PATH_LENGTH || value.includes('\0')) return false;
  if (value.startsWith('/') || value.includes('\\') || /^[A-Za-z]:/.test(value)) return false;
  return value.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

export function parseCodeEditorState(raw: unknown): CodeEditorState | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.path !== null && (typeof r.path !== 'string' || !isRelativeWorktreePath(r.path)))
    return null;
  if (typeof r.dirty !== 'boolean' || typeof r.language !== 'string' || r.language.length > 100)
    return null;
  for (const field of ['line', 'column', 'problems']) {
    if (typeof r[field] !== 'number' || !Number.isSafeInteger(r[field]) || (r[field] as number) < 0)
      return null;
  }
  if (r.focused !== undefined && typeof r.focused !== 'boolean') return null;
  if (
    r.selectionSize !== undefined &&
    (typeof r.selectionSize !== 'number' ||
      !Number.isSafeInteger(r.selectionSize) ||
      r.selectionSize < 0)
  )
    return null;
  const indentation = r.indentation as CodeEditorState['indentation'];
  if (
    indentation != null &&
    (typeof indentation !== 'object' ||
      !Number.isSafeInteger(indentation.tabSize) ||
      indentation.tabSize < 1 ||
      indentation.tabSize > 1000 ||
      typeof indentation.insertSpaces !== 'boolean')
  )
    return null;
  const tabCompletion = r.tabCompletion as CodeEditorState['tabCompletion'];
  if (
    tabCompletion != null &&
    (typeof tabCompletion !== 'object' ||
      typeof tabCompletion.enabled !== 'boolean' ||
      typeof tabCompletion.text !== 'string' ||
      tabCompletion.text.length > 200 ||
      typeof tabCompletion.tooltip !== 'string' ||
      tabCompletion.tooltip.length > 2000)
  )
    return null;
  return {
    path: r.path as string | null,
    dirty: r.dirty,
    language: r.language,
    line: r.line as number,
    column: r.column as number,
    problems: r.problems as number,
    ...(r.focused !== undefined ? { focused: r.focused as boolean } : {}),
    ...(r.selectionSize !== undefined ? { selectionSize: r.selectionSize as number } : {}),
    ...(indentation !== undefined ? { indentation } : {}),
    ...(tabCompletion !== undefined ? { tabCompletion } : {}),
  };
}

export function parseEditorSelection(
  raw: unknown,
): { ok: true; value: EditorSelection } | { ok: false; message: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, message: 'selection is missing.' };
  const r = raw as Record<string, unknown>;
  if (typeof r.path !== 'string' || !isRelativeWorktreePath(r.path)) {
    return { ok: false, message: 'selection.path must be a path relative to the worktree.' };
  }
  if (!isLine(r.startLine) || !isLine(r.endLine) || r.endLine < r.startLine) {
    return { ok: false, message: 'selection lines must be 1-based, with endLine >= startLine.' };
  }
  if (typeof r.text !== 'string') return { ok: false, message: 'selection.text must be text.' };
  const languageId =
    typeof r.languageId === 'string' && /^[A-Za-z0-9_.+#-]{0,64}$/.test(r.languageId)
      ? r.languageId
      : '';
  return {
    ok: true,
    value: { path: r.path, startLine: r.startLine, endLine: r.endLine, languageId, text: r.text },
  };
}

function count(value: unknown): number | null | undefined {
  if (value === null) return null;
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function parseTurnFileChange(raw: unknown): TurnFileChange | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.path !== 'string' || !isRelativeWorktreePath(r.path)) return null;
  if (!TURN_CHANGE_STATUSES.includes(r.status as TurnChangeStatus)) return null;
  const additions = count(r.additions);
  const deletions = count(r.deletions);
  if (additions === undefined || deletions === undefined) return null;
  const change: TurnFileChange = {
    path: r.path,
    status: r.status as TurnChangeStatus,
    additions,
    deletions,
  };
  if (r.status === 'renamed') {
    if (typeof r.oldPath !== 'string' || !isRelativeWorktreePath(r.oldPath)) return null;
    change.oldPath = r.oldPath;
  }
  return change;
}

/** Validates a turn summary from main; files that do not parse are dropped. */
export function parseTurnChangesSummary(raw: unknown): TurnChangesSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.turnId !== 'string' || !TURN_ID_RE.test(r.turnId)) return null;
  if (typeof r.startedAt !== 'string' || typeof r.finishedAt !== 'string') return null;
  if (!Array.isArray(r.files)) return null;
  const files = r.files.map(parseTurnFileChange).filter((f): f is TurnFileChange => !!f);
  const summary: TurnChangesSummary = {
    turnId: r.turnId,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    files,
    truncated: r.truncated === true || files.length !== r.files.length,
  };
  const headMove = parseTurnHeadMove(r.headMove);
  if (headMove) summary.headMove = headMove;
  return summary;
}

const HEAD_SHA_RE = /^[0-9a-f]{40,64}$/;
const MAX_BRANCH_LENGTH = 256;

function parseTurnHead(raw: unknown): TurnHead | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const sha =
    r.sha === null
      ? null
      : typeof r.sha === 'string' && HEAD_SHA_RE.test(r.sha)
        ? r.sha
        : undefined;
  const branch =
    r.branch === null
      ? null
      : typeof r.branch === 'string' && r.branch && r.branch.length <= MAX_BRANCH_LENGTH
        ? r.branch
        : undefined;
  if (sha === undefined || branch === undefined) return null;
  return { sha, branch };
}

function parseTurnHeadMove(raw: unknown): TurnHeadMove | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const from = parseTurnHead(r.from);
  const to = parseTurnHead(r.to);
  return from && to ? { from, to } : null;
}

const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;

/** A worktree-relative `/` path with no empty, `.` or `..` segment. */
function isRelativeDiffPath(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > MAX_PATH_LENGTH) return false;
  if (value.includes('\0') || value.includes('\\') || value.startsWith('/')) return false;
  return value.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

function parseOpenDiff(r: Record<string, unknown>): EditorBridgeEvent | null {
  if (typeof r.id !== 'string') return null;
  if (typeof r.root !== 'string' || !r.root || r.root.length > MAX_PATH_LENGTH) return null;
  if (!isRelativeDiffPath(r.path)) return null;
  if (r.oldPath !== undefined && !isRelativeDiffPath(r.oldPath)) return null;
  if (typeof r.base !== 'string' || !COMMIT_SHA_RE.test(r.base)) return null;
  if (r.head !== undefined && (typeof r.head !== 'string' || !COMMIT_SHA_RE.test(r.head)))
    return null;
  if (
    r.disk !== undefined &&
    (typeof r.disk !== 'string' || !r.disk || r.disk.length > MAX_PATH_LENGTH)
  )
    return null;
  if (r.head !== undefined && r.disk !== undefined) return null;
  return {
    type: 'openDiff',
    id: r.id,
    root: r.root,
    path: r.path,
    ...(typeof r.oldPath === 'string' ? { oldPath: r.oldPath } : {}),
    base: r.base,
    ...(typeof r.head === 'string' ? { head: r.head } : {}),
    ...(typeof r.disk === 'string' ? { disk: r.disk } : {}),
  };
}

export function parseEditorBridgeEvent(raw: unknown): EditorBridgeEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !EVENT_ID_RE.test(r.id)) return null;
  if (r.type === 'turnRemoved') {
    return typeof r.turnId === 'string' && TURN_ID_RE.test(r.turnId)
      ? { type: 'turnRemoved', id: r.id, turnId: r.turnId }
      : null;
  }
  if (r.type === 'turnChanges') {
    const turn = parseTurnChangesSummary(r.turn);
    return turn ? { type: 'turnChanges', id: r.id, turn } : null;
  }
  if (r.type === 'shipState') {
    const state = parseShipState(r.state);
    return state ? { type: 'shipState', id: r.id, state } : null;
  }
  if (r.type === 'epicProgress') {
    const state = parseEpicProgress(r.state);
    return state ? { type: 'epicProgress', id: r.id, state } : null;
  }
  if (r.type === 'automatedTurn') {
    const state = parseAutomatedTurnState(r.state);
    return state === undefined ? null : { type: 'automatedTurn', id: r.id, state };
  }
  if (r.type === 'aiProviders') {
    const state = parseAiProvidersReady(r.state);
    return state ? { type: 'aiProviders', id: r.id, state } : null;
  }
  if (r.type === 'refQuery') {
    const query = parseRefQuery(r.query);
    return query ? { type: 'refQuery', id: r.id, query } : null;
  }
  if (r.type === 'unsavedQuery') {
    const query = parseUnsavedQuery(r.query);
    return query ? { type: 'unsavedQuery', id: r.id, query } : null;
  }
  if (r.type === 'runCommand') {
    return isEditorCommand(r.command) ? { type: 'runCommand', id: r.id, command: r.command } : null;
  }
  if (r.type === 'openDiff') return parseOpenDiff(r);
  if (r.type !== 'openFile') return null;
  if (typeof r.path !== 'string' || !r.path || r.path.length > MAX_PATH_LENGTH) return null;
  if (!isLine(r.line) || !isLine(r.column)) return null;
  return {
    type: 'openFile',
    id: r.id,
    path: r.path,
    line: r.line,
    column: r.column,
    ...(typeof r.preview === 'boolean' ? { preview: r.preview } : {}),
    ...(r.preserveFocus === true ? { preserveFocus: true } : {}),
  };
}

// ── Ship state ──────────────────────────────────────────────────────────────
//
// The session's Finalize state as main follows it on the session's Hub. Paths
// are worktree-relative with `/` separators and were checked by main to be
// inside the session folder; an item whose path did not map has no location.
// No Hub credential and no absolute path from another machine is in here.

/** Bump when a change would make an older extension misread the state. */
export const SHIP_STATE_VERSION = 1;

export const SHIP_JOB_STATUSES = [
  'queued',
  'running',
  'passed',
  'failed',
  'skipped',
  'not_selected',
] as const;
export type ShipJobStatus = (typeof SHIP_JOB_STATUSES)[number];

export const SHIP_FAILURE_KINDS = ['test', 'lint', 'typecheck', 'other'] as const;
export type ShipFailureKind = (typeof SHIP_FAILURE_KINDS)[number];

export const SHIP_FINDING_STATUSES = ['open', 'disputed', 'settled'] as const;
export type ShipFindingStatus = (typeof SHIP_FINDING_STATUSES)[number];

export const SHIP_RUN_OUTCOMES = ['passed', 'failed', 'cancelled', 'disputed'] as const;
export type ShipRunOutcome = (typeof SHIP_RUN_OUTCOMES)[number];

export const SHIP_PR_MERGE_STATES = ['pending', 'open', 'merged', 'closed', 'unknown'] as const;
export type ShipPrMergeState = (typeof SHIP_PR_MERGE_STATES)[number];

export interface ShipPrMerge {
  /**
   * `pending` while the Hub's first check of the PR has not answered;
   * `unknown` when the Hub cannot tell (an older Hub, or a PR it cannot read).
   */
  state: ShipPrMergeState;
  /** The PR number, also for a Hub-hosted PR whose link is not a web URL. */
  number: number | null;
  /** ISO 8601 time of the merge or close; null while open or unknown. */
  at: string | null;
  /** Why the automated merge did not go through; null when it did not refuse. */
  refusal: string | null;
}

export interface ShipRun {
  id: string;
  /** The Hub's run status (`queued`, `reviewing`, `running`, `ready_to_push`, `pushed`, …). */
  status: string;
  /** `rebase`, `review`, `tasks`, `dispatching`, `push`; null before the first phase. */
  phase: string | null;
  /** The session's Finalize automation level: `manual`, `review`, `push` or `merge`. */
  level: string;
  /** ISO 8601. */
  startedAt: string;
  finishedAt: string | null;
  /** True while the run is working; false once it ended or waits at `ready_to_push`. */
  active: boolean;
  /** Null while the run is active. */
  outcome: ShipRunOutcome | null;
  failureReason: string | null;
  /** A plain http(s) web URL, never one carrying credentials. */
  prUrl: string | null;
  /** `approved` or `changes_requested`; null before the reviewer answered. */
  reviewerVerdict: string | null;
  /**
   * The latest review read only the diff: `no_access` or `reads_failed`.
   * Absent when it read the worktree, or on older Hubs and mains.
   */
  reviewerDiffOnly?: ShipDiffOnlyReason;
  /** The level the run pushed under (`merge`: the PR merges once its checks pass); null until it pushes. */
  pushedLevel: string | null;
  /** Merge state of the run's PR; null when the run has no PR. */
  prMerge: ShipPrMerge | null;
  /** The machine the run's steps ran on (a local session's review); null: the Hub. */
  ranOn: string | null;
  /** True while the Hub is handing an approved machine run off; absent on older Hubs (false). */
  handingOff?: boolean;
  /** What the current phase waits on (`Waiting for Ana Mac to reconnect`); absent on older Hubs. */
  phaseDetail?: string;
  /**
   * Set on a failed run whose machine review could not start the reviewer's
   * engine: the engines that can (Review with another engine). Absent otherwise.
   */
  reviewEngine?: ShipReviewEngine;
}

export const SHIP_DIFF_ONLY_REASONS = ['no_access', 'reads_failed'] as const;
export type ShipDiffOnlyReason = (typeof SHIP_DIFF_ONLY_REASONS)[number];

export function parseShipDiffOnlyReason(raw: unknown): ShipDiffOnlyReason | undefined {
  return (SHIP_DIFF_ONLY_REASONS as readonly unknown[]).includes(raw)
    ? (raw as ShipDiffOnlyReason)
    : undefined;
}

/** Why a review read only the diff, in the words the web round block uses. */
export function shipDiffOnlyLabel(reason: ShipDiffOnlyReason | undefined): string | null {
  if (reason === 'no_access') {
    return 'Diff-only review: the reviewer could not read the worktree, so it did not check the code around the change.';
  }
  if (reason === 'reads_failed') {
    return 'Diff-only review: the reviewer sandbox refused every file read, so it did not check the code around the change.';
  }
  return null;
}

/** Review with another engine for a Finalize run. */
export interface ShipReviewEngine {
  machine: string;
  /** The engine that could not start. */
  engine: string;
  /** Engines that passed the start check on the machine; may be empty. */
  engineChoices: string[];
  /** The readable reason. */
  message: string;
}

const ENGINE_ID = /^[a-z0-9-]{1,40}$/;

/** A run's engine offer from the Hub or from main; undefined when absent or malformed. */
export function parseShipReviewEngine(raw: unknown): ShipReviewEngine | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const machine = text(r.machine, 255);
  const engine = typeof r.engine === 'string' && ENGINE_ID.test(r.engine) ? r.engine : null;
  const message = text(r.message, 1024);
  if (!machine || !engine || !message || !Array.isArray(r.engineChoices)) return undefined;
  return {
    machine,
    engine,
    engineChoices: r.engineChoices
      .filter((e): e is string => typeof e === 'string' && ENGINE_ID.test(e))
      .slice(0, 8),
    message,
  };
}

export interface ShipJob {
  name: string;
  /** Matrix shard key; empty for a job without a matrix. */
  shard: string;
  status: ShipJobStatus;
  durationMs: number | null;
  /** The Finalize step whose output explains the job, for opening its log on the Hub. */
  logStepIndex: number | null;
  /** Some of the job's lint or typecheck failures were left out (the Hub caps them per job and run). */
  failuresCapped?: boolean;
}

export interface ShipLocation {
  path: string;
  line?: number;
  column?: number;
  endLine?: number;
}

export interface ShipFailure {
  /** Null when the run failed outside a job (rebase, push). */
  job: string | null;
  shard: string | null;
  kind: ShipFailureKind;
  message: string;
  /** The failed testcase; absent for a job-level failure. */
  test?: string;
  location?: ShipLocation;
}

export const SHIP_FINDING_REPLY_KINDS = ['reply', 'dispute'] as const;
export type ShipFindingReplyKind = (typeof SHIP_FINDING_REPLY_KINDS)[number];
export const SHIP_FINDING_REPLY_OUTCOMES = [
  'pending',
  'sent',
  'withdrawn',
  'upheld',
  'not_sent',
] as const;
export type ShipFindingReplyOutcome = (typeof SHIP_FINDING_REPLY_OUTCOMES)[number];

/** A reply a person left on a finding. */
export interface ShipFindingReply {
  id: string;
  kind: ShipFindingReplyKind;
  body: string;
  author: string;
  /** ISO 8601. */
  createdAt: string;
  /**
   * What the review made of it: waiting for the next pass, shown to the
   * reviewer, a dispute withdrawn or upheld, or not sent because the finding
   * was settled. Absent from Hubs that do not report it.
   */
  outcome?: ShipFindingReplyOutcome;
}

export interface ShipFinding {
  id: string;
  /** 1 to 10; null when the reviewer gave none. */
  severity: number | null;
  body: string;
  status: ShipFindingStatus;
  /** The review pass that raised it. */
  round: number | null;
  /** Line numbers are as of `commit`. */
  location?: ShipLocation;
  /**
   * The commit the finding's review pass read. Each pass reviews a different
   * commit, so a finding kept from an earlier pass has its own. Absent when
   * the Hub did not record it.
   */
  commit?: string;
  replies: ShipFindingReply[];
  /** From the session's latest on-demand review, not a Finalize run: it cannot be disputed. */
  onDemand?: true;
}

export const SHIP_ON_DEMAND_STATUSES = [
  'running',
  'approved',
  'changes_requested',
  'no_changes',
  'failed',
  'cancelled',
] as const;
export type ShipOnDemandStatus = (typeof SHIP_ON_DEMAND_STATUSES)[number];

/** Where an on-demand review's base came from: origin's copy, the local branch, or neither. */
export const SHIP_BASE_SOURCES = ['remote', 'local', 'none'] as const;
export type ShipBaseSource = (typeof SHIP_BASE_SOURCES)[number];

/** One branch an on-demand review can compare against. */
export interface ShipReviewBranch {
  name: string;
  local: boolean;
  remote: boolean;
  /** The remotes that have it, `origin` first; empty when unknown. */
  remotes: string[];
  isDefault: boolean;
  remembered: boolean;
  recent: boolean;
}

/** The branches for Review changes against..., in the order to show them. */
export interface ShipReviewBranches {
  /** False when the machine cannot list them (an older desktop app, which reviews only against the default). */
  supported: boolean;
  message: string | null;
  defaultBranch: string | null;
  /** The session's remembered branch; null: the default. */
  baseChoice: string | null;
  branches: ShipReviewBranch[];
}

/** Longest branch name the editor passes on; main and the Hub check the rest. */
export const EDITOR_BRANCH_NAME_MAX = 200;

/** The session's latest on-demand review: one a person asked for outside Finalize. */
export interface ShipOnDemandReview {
  id: string;
  status: ShipOnDemandStatus;
  /** `approved` or `changes_requested`; null until it finished with a verdict. */
  verdict: string | null;
  /** ISO 8601. */
  startedAt: string;
  finishedAt: string | null;
  baseBranch: string | null;
  /** Where the base came from; absent on older reviews. */
  baseSource?: ShipBaseSource;
  /** The remote whose copy was the base, when `baseSource` is `remote`. */
  baseRemote?: string;
  /** Why it failed or was cancelled, or the no-changes text. */
  message: string | null;
  /** The machine it ran on; null: the session's own server. */
  ranOn: string | null;
  findingCount: number;
  /** Part of the diff did not fit the reviewer's size budget. */
  partial: boolean;
  /** The session agent was working while it read the changes. */
  changesInProgress: boolean;
  /**
   * Set when its engine could not start where it runs: the engines that can,
   * for Review with another engine. May be empty.
   */
  engineChoices?: string[] | null;
  /** Why the reviewer read only the diff; absent when it read the worktree or on older Hubs. */
  diffOnly?: ShipDiffOnlyReason;
}

export interface ShipState {
  version: typeof SHIP_STATE_VERSION;
  sessionId: string;
  /** False while main cannot reach the Hub; the rest is the last state it saw. */
  hubReachable: boolean;
  /** Null when the session has never run Finalize. */
  run: ShipRun | null;
  jobs: ShipJob[];
  failures: ShipFailure[];
  findings: ShipFinding[];
  /** The latest on-demand review; null or absent when there was none. */
  onDemandReview?: ShipOnDemandReview | null;
}

const SHIP_TEXT_MAX = 64 * 1024;
const SHIP_ITEMS_MAX = 500;

function text(value: unknown, max = SHIP_TEXT_MAX): string | null {
  return typeof value === 'string' && value.length <= max ? value : null;
}

function optText(value: unknown): string | null | undefined {
  if (value === null) return null;
  const t = text(value, 2048);
  return t === null ? undefined : t;
}

function oneOf<T extends string>(list: readonly T[], value: unknown): T | null {
  return list.includes(value as T) ? (value as T) : null;
}

function nonNegInt(value: unknown): number | null | undefined {
  if (value === null) return null;
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/** A location from main; anything that is not a worktree-relative path is dropped. */
export function parseShipLocation(raw: unknown): ShipLocation | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.path !== 'string' || !isRelativeWorktreePath(r.path)) return undefined;
  const loc: ShipLocation = { path: r.path };
  if (isLine(r.line)) loc.line = r.line;
  if (isLine(r.column)) loc.column = r.column;
  if (isLine(r.endLine) && loc.line !== undefined && r.endLine >= loc.line) loc.endLine = r.endLine;
  return loc;
}

function parseShipPrMerge(raw: unknown): ShipPrMerge | null | undefined {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const state = oneOf(SHIP_PR_MERGE_STATES, r.state);
  const number = nonNegInt(r.number);
  const at = optText(r.at);
  const refusal = optText(r.refusal);
  if (!state || number === undefined || at === undefined || refusal === undefined) {
    return undefined;
  }
  return { state, number, at, refusal };
}

function parseShipRun(raw: unknown): ShipRun | null | undefined {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const id = text(r.id, 128);
  const status = text(r.status, 64);
  const level = text(r.level, 32);
  const startedAt = text(r.startedAt, 64);
  const phase = optText(r.phase);
  const finishedAt = optText(r.finishedAt);
  const failureReason = optText(r.failureReason);
  const prUrl = optText(r.prUrl);
  // Older mains did not send these; missing reads as null.
  const reviewerVerdict = r.reviewerVerdict === undefined ? null : optText(r.reviewerVerdict);
  const pushedLevel = r.pushedLevel === undefined ? null : optText(r.pushedLevel);
  const ranOn = r.ranOn === undefined ? null : optText(r.ranOn);
  const phaseDetail = r.phaseDetail === undefined ? null : optText(r.phaseDetail);
  if (!id || !status || level === null || !startedAt || typeof r.active !== 'boolean') {
    return undefined;
  }
  if (phase === undefined || finishedAt === undefined || failureReason === undefined) {
    return undefined;
  }
  if (prUrl === undefined || reviewerVerdict === undefined || pushedLevel === undefined) {
    return undefined;
  }
  if (ranOn === undefined || phaseDetail === undefined) return undefined;
  if (prUrl !== null && !isPlainWebUrl(prUrl)) return undefined;
  const prMerge = parseShipPrMerge(r.prMerge);
  if (prMerge === undefined) return undefined;
  const outcome = r.outcome === null ? null : oneOf(SHIP_RUN_OUTCOMES, r.outcome);
  if (r.outcome !== null && outcome === null) return undefined;
  const run: ShipRun = {
    id,
    status,
    phase,
    level,
    startedAt,
    finishedAt,
    active: r.active,
    outcome,
    failureReason,
    prUrl,
    reviewerVerdict,
    pushedLevel,
    prMerge,
    ranOn,
    ...(r.handingOff === true ? { handingOff: true } : {}),
    ...(phaseDetail ? { phaseDetail } : {}),
  };
  const reviewEngine = parseShipReviewEngine(r.reviewEngine);
  if (reviewEngine) run.reviewEngine = reviewEngine;
  const diffOnly = parseShipDiffOnlyReason(r.reviewerDiffOnly);
  if (diffOnly) run.reviewerDiffOnly = diffOnly;
  return run;
}

/**
 * A run pushed at Auto Merge whose PR is open, or still being checked, and has
 * not had its merge refused. Null-merge and `unknown` runs are not waiting:
 * nothing will tell the editor when they end.
 */
export function shipRunAwaitingMerge(run: ShipRun): boolean {
  return (
    run.status === 'pushed' &&
    run.pushedLevel === 'merge' &&
    (run.prMerge?.state === 'open' || run.prMerge?.state === 'pending') &&
    !run.prMerge.refusal
  );
}

/** A run parked at ready_to_push under Push or Auto Merge, about to push on its own. */
export function shipRunAwaitingAutoPush(run: ShipRun): boolean {
  if (run.status !== 'ready_to_push') return false;
  // A machine approval goes on only while the Hub says a hand-off is running;
  // otherwise it stopped at approval or the hand-off failed.
  if (run.ranOn) return run.handingOff === true;
  return run.level === 'push' || run.level === 'merge';
}

/**
 * The run is still going somewhere: working, or about to push. Everything that
 * asks "is a run in progress" (the status bar, notifications, the Finalize
 * command, cancel) uses this one rule.
 */
export function shipRunInProgress(run: ShipRun): boolean {
  return run.active || shipRunAwaitingAutoPush(run);
}

/** An http(s) URL with no user name or password in it. */
export function isPlainWebUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password
    );
  } catch {
    return false;
  }
}

function parseShipJob(raw: unknown): ShipJob | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const name = text(r.name, 256);
  const shard = text(r.shard, 256);
  const status = oneOf(SHIP_JOB_STATUSES, r.status);
  const durationMs = nonNegInt(r.durationMs);
  const logStepIndex = nonNegInt(r.logStepIndex);
  if (!name || shard === null || !status || durationMs === undefined) return null;
  if (logStepIndex === undefined) return null;
  const job: ShipJob = { name, shard, status, durationMs, logStepIndex };
  if (r.failuresCapped === true) job.failuresCapped = true;
  return job;
}

function parseShipFailure(raw: unknown): ShipFailure | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const job = optText(r.job);
  const shard = optText(r.shard);
  const kind = oneOf(SHIP_FAILURE_KINDS, r.kind);
  const message = text(r.message);
  if (job === undefined || shard === undefined || !kind || message === null) return null;
  const failure: ShipFailure = { job, shard, kind, message };
  const test = text(r.test, 1024);
  if (test) failure.test = test;
  const location = parseShipLocation(r.location);
  if (location) failure.location = location;
  return failure;
}

function parseShipFinding(raw: unknown): ShipFinding | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = text(r.id, 128);
  const body = text(r.body);
  const status = oneOf(SHIP_FINDING_STATUSES, r.status);
  const severity = nonNegInt(r.severity);
  const round = nonNegInt(r.round);
  if (!id || body === null || !status || severity === undefined || round === undefined) {
    return null;
  }
  const finding: ShipFinding = {
    id,
    severity,
    body,
    status,
    round,
    replies: parseList(r.replies, parseShipFindingReply) ?? [],
  };
  if (typeof r.commit === 'string' && COMMIT_RE.test(r.commit)) finding.commit = r.commit;
  const location = parseShipLocation(r.location);
  if (location) finding.location = location;
  if (r.onDemand === true) finding.onDemand = true;
  return finding;
}

/** An on-demand review from main; null when absent or malformed. */
export function parseShipOnDemandReview(raw: unknown): ShipOnDemandReview | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = text(r.id, 128);
  const status = oneOf(SHIP_ON_DEMAND_STATUSES, r.status);
  const startedAt = text(r.startedAt, 64);
  const findingCount = nonNegInt(r.findingCount);
  if (!id || !status || !startedAt || typeof findingCount !== 'number') return null;
  const opt = (value: unknown, max: number) =>
    typeof value === 'string' && value.length <= max ? value : null;
  return {
    id,
    status,
    verdict: opt(r.verdict, 64),
    startedAt,
    finishedAt: opt(r.finishedAt, 64),
    baseBranch: opt(r.baseBranch, 256),
    ...((SHIP_BASE_SOURCES as readonly unknown[]).includes(r.baseSource)
      ? { baseSource: r.baseSource as ShipBaseSource }
      : {}),
    ...withBaseRemote(r.baseRemote),
    message: opt(r.message, 4096),
    ranOn: opt(r.ranOn, 255),
    findingCount,
    partial: r.partial === true,
    changesInProgress: r.changesInProgress === true,
    ...withEngineChoices(r.engineChoices),
    ...withOnDemandDiffOnly(r.diffOnly),
  };
}

/** Why an on-demand review read only the diff; nothing when absent or unknown. */
export function withOnDemandDiffOnly(raw: unknown): { diffOnly?: ShipDiffOnlyReason } {
  const reason = parseShipDiffOnlyReason(raw);
  return reason ? { diffOnly: reason } : {};
}

/** The remote a review's base came from; nothing when absent or not a remote name. */
export function withBaseRemote(raw: unknown): { baseRemote?: string } {
  return typeof raw === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(raw)
    ? { baseRemote: raw }
    : {};
}

/** Engine ids for Review with another engine; nothing when absent or malformed. */
function withEngineChoices(raw: unknown): { engineChoices?: string[] } {
  if (!Array.isArray(raw)) return {};
  return {
    engineChoices: raw
      .filter((e): e is string => typeof e === 'string' && /^[a-z0-9-]{1,40}$/.test(e))
      .slice(0, 8),
  };
}

export function parseShipFindingReply(raw: unknown): ShipFindingReply | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = text(r.id, 128);
  const kind = oneOf(SHIP_FINDING_REPLY_KINDS, r.kind);
  const body = text(r.body, FINDING_REPLY_MAX);
  const author = text(r.author, 256);
  const createdAt = text(r.createdAt, 64);
  if (!id || !kind || !body || author === null || !createdAt) return null;
  const outcome = oneOf(SHIP_FINDING_REPLY_OUTCOMES, r.outcome);
  return { id, kind, body, author, createdAt, ...(outcome ? { outcome } : {}) };
}

function parseList<T>(raw: unknown, parse: (item: unknown) => T | null): T[] | null {
  if (!Array.isArray(raw)) return null;
  return raw
    .slice(0, SHIP_ITEMS_MAX)
    .map(parse)
    .filter((item): item is T => item !== null);
}

/**
 * Validates a ship state from main. A different version is refused, so an
 * extension never guesses at fields it does not know; items that do not
 * parse are dropped.
 */
export function parseShipState(raw: unknown): ShipState | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.version !== SHIP_STATE_VERSION) return null;
  const sessionId = text(r.sessionId, 128);
  if (!sessionId || typeof r.hubReachable !== 'boolean') return null;
  const run = parseShipRun(r.run);
  if (run === undefined) return null;
  const jobs = parseList(r.jobs, parseShipJob);
  const failures = parseList(r.failures, parseShipFailure);
  const findings = parseList(r.findings, parseShipFinding);
  if (!jobs || !failures || !findings) return null;
  const onDemandReview = parseShipOnDemandReview(r.onDemandReview);
  return {
    version: SHIP_STATE_VERSION,
    sessionId,
    hubReachable: r.hubReachable,
    run,
    jobs,
    failures,
    findings,
    ...(onDemandReview ? { onDemandReview } : {}),
  };
}

// ── Epic progress ───────────────────────────────────────────────────────────
//
// The session's epic as main reads it from the session's Hub: phases in saved
// order and each card's column, assignee and blocked flag. With no epic, no
// cards. Read-only: nothing here writes to the board.

/** Bump when a change would make an older extension misread the state. */
export const EPIC_PROGRESS_VERSION = 2;

export const EPIC_CARD_STATES = [
  'not_started',
  'in_progress',
  'review',
  'done',
  'cancelled',
] as const;
export type EpicCardState = (typeof EPIC_CARD_STATES)[number];

export interface EpicProgressCard {
  id: string;
  /** {@link shortCardId} of the id. */
  shortId: string;
  title: string;
  /** The column's name on the board. */
  column: string;
  state: EpicCardState;
  assignee: string | null;
  /** Null for a card outside any phase. */
  phaseId: string | null;
  /** A blocker of this card is not done yet. */
  blocked: boolean;
  /** The card this session works on. */
  current: boolean;
}

export interface EpicProgressPhase {
  id: string;
  name: string;
  /** The first phase in order with work left. */
  current: boolean;
  /** Counted by the Hub over every card of the phase (cancelled excluded), including any left out of `cards`. */
  done: number;
  total: number;
}

export interface EpicProgress {
  version: typeof EPIC_PROGRESS_VERSION;
  sessionId: string;
  /** False while main cannot reach the Hub; the rest is the last state it saw. */
  hubReachable: boolean;
  /** False until the Hub has answered once. */
  loaded: boolean;
  /** `done` / `total` cover every card of the epic, like a phase's. */
  epic: { id: string; name: string; state: string | null; done: number; total: number } | null;
  phases: EpicProgressPhase[];
  cards: EpicProgressCard[];
  /** The Hub left cards out. */
  truncated: boolean;
}

function parseEpicCard(raw: unknown): EpicProgressCard | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const title = text(r.title, 1024);
  const column = text(r.column, 256);
  const state = oneOf(EPIC_CARD_STATES, r.state);
  const assignee = optText(r.assignee);
  if (!isHubId(r.id) || title === null || column === null || !state || assignee === undefined) {
    return null;
  }
  const phaseId = r.phaseId === null ? null : isHubId(r.phaseId) ? r.phaseId : undefined;
  if (phaseId === undefined) return null;
  if (typeof r.blocked !== 'boolean' || typeof r.current !== 'boolean') return null;
  return {
    id: r.id,
    shortId: shortCardId(r.id),
    title,
    column,
    state,
    assignee,
    phaseId,
    blocked: r.blocked,
    current: r.current,
  };
}

function parseEpicPhase(raw: unknown): EpicProgressPhase | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const name = text(r.name, 512);
  if (!isHubId(r.id) || name === null || typeof r.current !== 'boolean') return null;
  const tally = progressCounts(r);
  return tally ? { id: r.id, name, current: r.current, ...tally } : null;
}

function progressCounts(r: Record<string, unknown>): { done: number; total: number } | null {
  const done = nonNegInt(r.done);
  const total = nonNegInt(r.total);
  if (typeof done !== 'number' || typeof total !== 'number' || done > total) return null;
  return { done, total };
}

/**
 * Validates epic progress from main. A different version is refused; cards
 * and phases that do not parse are dropped, and the state is then marked
 * truncated.
 */
export function parseEpicProgress(raw: unknown): EpicProgress | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.version !== EPIC_PROGRESS_VERSION) return null;
  const sessionId = text(r.sessionId, 128);
  if (!sessionId || typeof r.hubReachable !== 'boolean' || typeof r.loaded !== 'boolean') {
    return null;
  }
  let epic: EpicProgress['epic'] = null;
  if (r.epic !== null) {
    const e = r.epic && typeof r.epic === 'object' ? (r.epic as Record<string, unknown>) : {};
    const name = text(e.name, 512);
    const state = optText(e.state);
    const tally = progressCounts(e);
    if (!isHubId(e.id) || name === null || state === undefined || !tally) return null;
    epic = { id: e.id, name, state, ...tally };
  }
  const phases = parseList(r.phases, parseEpicPhase);
  const cards = parseList(r.cards, parseEpicCard);
  if (!phases || !cards) return null;
  const dropped =
    phases.length !== (r.phases as unknown[]).length ||
    cards.length !== (r.cards as unknown[]).length;
  return {
    version: EPIC_PROGRESS_VERSION,
    sessionId,
    hubReachable: r.hubReachable,
    loaded: r.loaded,
    epic,
    phases,
    cards,
    truncated: r.truncated === true || dropped,
  };
}

/** Bytes a message takes on the wire, for the size check before sending. */
export function messageBytes(msg: unknown): number {
  return new TextEncoder().encode(JSON.stringify(msg)).length;
}

/** First eight characters, the form the Hub shows card ids in. */
export function shortCardId(id: string): string {
  return id.slice(0, 8);
}

// ── File and symbol references ──────────────────────────────────────────────
//
// The panel composer's `@` picker searches the worktree through the editor.
// Main pushes a `refQuery` event; the extension answers with a `refAnswer`
// request carrying the same `searchId`. Paths are worktree-relative with `/`
// separators, since a picked one ends up in a chat message.

export const REF_SEARCH_KINDS = ['all', 'file', 'symbol'] as const;
export type RefSearchKind = (typeof REF_SEARCH_KINDS)[number];
/** Most items one answer carries. */
export const REF_RESULT_MAX = 50;
export const REF_QUERY_MAX = 200;
const REF_NAME_MAX = 256;
const REF_SYMBOL_KIND_MAX = 32;
const SEARCH_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export type RefQuery =
  /** Files and symbols matching `query`; an empty query lists open and recent files. */
  | { searchId: string; op: 'search'; query: string; kind: RefSearchKind; limit: number }
  /** The active editor's file and selection, read when the user picks it. */
  | { searchId: string; op: 'active' };

export interface RefItem {
  kind: 'file' | 'symbol';
  /** File name, or symbol name. */
  name: string;
  path: string;
  /** For symbols: the enclosing container (class, namespace) when the provider names one. */
  container?: string;
  /** For symbols: the provider's kind (Function, Class, ...). */
  symbolKind?: string;
  /** For symbols: 1-based, inclusive. */
  startLine?: number;
  endLine?: number;
}

/** The active editor: its file, and the selected lines when there is a selection. */
export interface ActiveEditorRef {
  path: string;
  selection: { startLine: number; endLine: number } | null;
}

export interface RefAnswer {
  searchId: string;
  items: RefItem[];
  /** Null when no worktree file is active in the editor. */
  active: ActiveEditorRef | null;
  /** False when no symbol provider answered, so the items are files only. */
  symbols: boolean;
}

function parseLineRange(r: Record<string, unknown>): { startLine: number; endLine: number } | null {
  return isLine(r.startLine) && isLine(r.endLine) && r.endLine >= r.startLine
    ? { startLine: r.startLine, endLine: r.endLine }
    : null;
}

function shortText(value: unknown, max: number): string | null {
  return typeof value === 'string' && value && value.length <= max && !/[\r\n\0]/.test(value)
    ? value
    : null;
}

export function parseRefQuery(raw: unknown): RefQuery | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.searchId !== 'string' || !SEARCH_ID_RE.test(r.searchId)) return null;
  if (r.op === 'active') return { searchId: r.searchId, op: 'active' };
  if (r.op !== 'search') return null;
  if (typeof r.query !== 'string' || r.query.length > REF_QUERY_MAX) return null;
  if (!REF_SEARCH_KINDS.includes(r.kind as RefSearchKind)) return null;
  const limit =
    typeof r.limit === 'number' && Number.isInteger(r.limit) && r.limit >= 1
      ? Math.min(r.limit, REF_RESULT_MAX)
      : REF_RESULT_MAX;
  return {
    searchId: r.searchId,
    op: 'search',
    query: r.query,
    kind: r.kind as RefSearchKind,
    limit,
  };
}

/** One result; null when its path is not worktree-relative or a symbol has no range. */
export function parseRefItem(raw: unknown): RefItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.kind !== 'file' && r.kind !== 'symbol') return null;
  if (typeof r.path !== 'string' || !isRelativeWorktreePath(r.path)) return null;
  const name = shortText(r.name, REF_NAME_MAX);
  if (!name) return null;
  if (r.kind === 'file') return { kind: 'file', name, path: r.path };
  const range = parseLineRange(r);
  if (!range) return null;
  const container = shortText(r.container, REF_NAME_MAX);
  const symbolKind = shortText(r.symbolKind, REF_SYMBOL_KIND_MAX);
  return {
    kind: 'symbol',
    name,
    path: r.path,
    ...(container ? { container } : {}),
    ...(symbolKind ? { symbolKind } : {}),
    ...range,
  };
}

export function parseActiveEditorRef(raw: unknown): ActiveEditorRef | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.path !== 'string' || !isRelativeWorktreePath(r.path)) return null;
  const sel =
    r.selection && typeof r.selection === 'object'
      ? parseLineRange(r.selection as Record<string, unknown>)
      : null;
  return { path: r.path, selection: sel };
}

/** Validates an answer; items that do not parse are dropped, and at most REF_RESULT_MAX kept. */
export function parseRefAnswer(raw: unknown): RefAnswer | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.searchId !== 'string' || !SEARCH_ID_RE.test(r.searchId)) return null;
  if (!Array.isArray(r.items)) return null;
  const items = r.items
    .map(parseRefItem)
    .filter((i): i is RefItem => !!i)
    .slice(0, REF_RESULT_MAX);
  return {
    searchId: r.searchId,
    items,
    active: r.active == null ? null : parseActiveEditorRef(r.active),
    symbols: r.symbols === true,
  };
}

// ── Unsaved files ───────────────────────────────────────────────────────────
//
// Before the desktop app restarts to install an update it asks each Code mode
// editor which files are unsaved, and may ask it to save them all first. Main
// pushes an `unsavedQuery` event; the extension answers with `unsavedAnswer`
// carrying the same `queryId`. Names are for a dialog only.

/** Most file names one answer carries. */
export const UNSAVED_FILES_MAX = 100;
const UNSAVED_NAME_MAX = 512;
const QUERY_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface UnsavedQuery {
  queryId: string;
  /** Save every unsaved file first, then report what is still unsaved. */
  save: boolean;
  /**
   * With `save`, also save untitled files, each through its Save As dialog
   * (closing a window or quitting, where the person is there to answer).
   * A dialog the person cancels leaves that file unsaved.
   */
  untitled?: true;
}

export interface UnsavedAnswer {
  queryId: string;
  /** Worktree-relative paths, or the editor's title for files outside it. */
  files: string[];
}

export function parseUnsavedQuery(raw: unknown): UnsavedQuery | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.queryId !== 'string' || !QUERY_ID_RE.test(r.queryId)) return null;
  if (typeof r.save !== 'boolean') return null;
  return r.untitled === true && r.save
    ? { queryId: r.queryId, save: r.save, untitled: true }
    : { queryId: r.queryId, save: r.save };
}

/**
 * A dialog-safe label for one unsaved file. Never drops an entry: an odd name
 * (a newline in a file name, say) still means a dirty file, so it is cleaned
 * up rather than removed, and a non-text entry gets a placeholder.
 */
function unsavedFileLabel(raw: unknown): string {
  if (typeof raw !== 'string') return '(unnamed file)';
  const clean = [...raw]
    .map((ch) => {
      const code = ch.charCodeAt(0);
      return code < 32 || code === 127 ? ' ' : ch;
    })
    .join('')
    .replace(/ {2,}/g, ' ')
    .trim();
  if (!clean) return '(unnamed file)';
  return clean.length > UNSAVED_NAME_MAX ? `${clean.slice(0, UNSAVED_NAME_MAX - 3)}...` : clean;
}

/** Validates an answer; every entry is kept as a label, at most UNSAVED_FILES_MAX. */
export function parseUnsavedAnswer(raw: unknown): UnsavedAnswer | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.queryId !== 'string' || !QUERY_ID_RE.test(r.queryId)) return null;
  if (!Array.isArray(r.files)) return null;
  const files = r.files.slice(0, UNSAVED_FILES_MAX).map(unsavedFileLabel);
  return { queryId: r.queryId, files };
}

/**
 * Run one turn of a desktop-run session: hand it to the owner's desktop
 * runner and treat the relayed events like a local CLI stream.
 *
 * The Hub never spawns a CLI here. `handleChat` builds the system prompt and
 * stores the user's message as usual, then calls this instead of spawning.
 * The runner runs the turn through its own chat path and relays every event
 * the local server broadcast for the session. Chat events are rebroadcast to
 * cloud clients and assistant messages are stored in the cloud transcript.
 * Events that describe the local session row, queue or board are dropped:
 * the cloud keeps its own.
 *
 * Stop maps to the turn's cancel through the `activeProcesses` handle, so the
 * normal cancel path works unchanged. A runner that is offline when the turn
 * is sent leaves an error message in the session; there is no spawn fallback.
 */
import {
  engineStartFailureMessage,
  sanitizeFailureText,
} from '../../shared/utils/engineStartFailure.js';
import type { FinalizeAutomationLevel } from '../../shared/utils/sessionLabels.js';
import { v4 as uuidv4 } from 'uuid';
import { wrapGuestChatProcess, type ActiveChatProcess } from '../active-chat-process.js';
import { takeReactChainCancelNotice } from '../react-chain-cancel.js';
import {
  buildRunCancelledSystemMessage,
  consumeSessionTermination,
  peekSessionTermination,
  type ProcessTerminationReason,
} from '../process-termination.js';
import {
  notifyFinalizeSessionSpawnFailed,
  notifyFinalizeSessionTurnEnd,
  shouldNotifyFinalizeOfTermination,
} from '../finalize/turn-end.js';
import type { TurnEndDetail } from '../finalize/fix-dispatch.js';
import type { BroadcastFn, StreamEvent, ToolResultEvent } from '../types.js';
import {
  RUNNER_FRAME_MAX_CHARS,
  turnRulesFitTransport,
  type DesktopRunnerCapability,
  type DesktopTurnAccess,
  type LocalDevServerSpec,
  type TurnApprovals,
  type TurnAutomation,
  type TurnSentFrom,
  type TurnRulesContext,
} from '../../shared/utils/desktopRunnerProtocol.js';
import {
  DESKTOP_RUN_UPDATE_APP_APPROVALS_REFUSAL,
  DESKTOP_RUN_UPDATE_APP_MODE_SWITCH_REFUSAL,
  DESKTOP_RUN_UPDATE_APP_REFUSAL,
} from '../../shared/utils/desktopRunModes.js';
import {
  DesktopRunnerTurnError,
  type DesktopRunnerRegistry,
  type DesktopRunnerTurn,
} from './registry.js';
import { placeholderRunnerSkillPaths, type HubSkillRoots } from './skill-paths.js';
import {
  MISSED_NOTICE_RESERVE_CHARS,
  missedAttachmentsNotice,
  packTurnAttachments,
  type LoadedTurnAttachment,
} from './turn-attachments.js';
import { fillSessionRulesPlaceholder } from '../rules-resolver.js';
import {
  desktopRunnerOfflineMessage,
  machineLabel,
  type DesktopRunnerTarget,
} from './session-runner.js';
import { runPendingEpicSiblingRebase } from '../epic-sibling-rebase.js';
import { clampPayload } from '../session-events-store.js';
import { offloadToolResultImages } from '../tool-result-images.js';

interface RunStmt {
  run(...args: unknown[]): unknown;
}

export interface DesktopTurnDeps {
  registry: DesktopRunnerRegistry;
  stmts: {
    addMessage: RunStmt;
    /** `(parent_kind, parent_id, seq, event_type, payload)`, as the local chat path writes it. */
    addSessionEvent: RunStmt;
    touchSession: RunStmt;
    insertActiveTask: RunStmt;
    deleteActiveTask: RunStmt;
  };
  broadcast: BroadcastFn;
  activeProcesses: Map<string, ActiveChatProcess>;
  /** Persist the session's state cache and push `session_state`. */
  recomputeState(sessionId: string): void;
  drainQueue(sessionId: string): void;
  /**
   * Where tool result images the machine sends inline are written, so the
   * page loads them from this Hub. Absent: the machine keeps its own URLs.
   */
  uploadsDir?: string;
  /** Each engine event the machine relays, once, for the spend ledger. */
  onSessionEvent?(messageId: string, event: StreamEvent): void;
  logger?: { warn: (m: string) => void };
}

export interface DesktopTurnArgs {
  sessionId: string;
  ownerUserId: string;
  target: DesktopRunnerTarget;
  remoteProjectId: string;
  agent: { id: string; name?: string | null; color?: string | null; role?: string | null };
  engine: string;
  model: string | null;
  /** What the CLI receives as the user turn (the stored message plus Hub context). */
  message: string;
  /** The stored user message, recorded on the active task. */
  content: string;
  /**
   * Files the user attached to the message, already read (`loadTurnAttachments`)
   * so nothing between the caller's launch gate and the send awaits.
   */
  attachments?: LoadedTurnAttachment[];
  systemPrompt: string;
  cliSessionId: string | null;
  /** The branch a new worktree on the machine is cut from; null for the default branch. */
  baseBranch?: string | null;
  /** The branch the session moved here on; sent only to runners that list `session-adopt`. */
  checkoutBranch?: string | null;
  /** The project's dev server, so the agent's `preview` start can run it on the machine. */
  devServer?: LocalDevServerSpec | null;
  /** Workspace access from the session's mode; null or absent runs unrestricted. */
  access?: DesktopTurnAccess | null;
  /** Who decides the agent's approval requests (see the frame field). */
  approvals?: TurnApprovals;
  /** The project asks a person before some actions now, which an app that cannot ask the Hub would skip. */
  requiresHubApprovals?: boolean;
  /** Sent only to runners that list `turn-mode` (see the frame field). */
  sessionMode?: string;
  /** Sent with `sessionMode`. */
  finalizeAutomation?: FinalizeAutomationLevel;
  /**
   * The mode changed since the machine's last turn, so it must start a new CLI
   * conversation. Only an app with `turn-mode` does; an older one would resume
   * the previous mode's conversation and is refused until it updates.
   */
  newConversation?: boolean;
  /**
   * Called when the machine reports it dropped its conversation id for this
   * turn (a `conversation_reset` event). Only that confirms a reset: a turn
   * can reach the machine and still be refused before it applies one.
   */
  onConversationReset?: () => void;
  /**
   * Called once, when the machine's CLI first answers this turn (streamed
   * text or an assistant message). Unlike a conversation reset, which the
   * machine reports before its preflight and worktree setup, this means the
   * CLI received the turn's message.
   */
  onAgentReply?: () => void;
  /** What started the turn when automation did; sent to the machine and stored on replies. */
  automation?: TurnAutomation | null;
  /** For a typed message: the device it came from, sent to the machine for its notice. */
  sentFrom?: TurnSentFrom | null;
  /**
   * Called instead of writing an error when the turn never reached the
   * machine (offline at send, app too old for a restricted turn). The caller
   * then reports it; poller runs record a skip.
   */
  onUndelivered?: (failure: { code: string; reason: string }) => void;
  /**
   * The machine refused the turn because the session is still busy there (a
   * turn the Hub is not tracking). Return true when the caller kept the
   * message (queued it again); the turn then ends without an error line.
   */
  onMachineBusy?: (machineMessage: string) => boolean;
  /**
   * Where skill files live on the Hub. When the machine resolves skill paths,
   * the prompt's skill listings are rewritten to roots it maps locally.
   */
  skillRoots?: HubSkillRoots;
  /**
   * The turn's rules. A runner with `session-rules` gets the prompt with the
   * rules placeholder left in and resolves project rules against its own
   * checkout, from `context`; an older one gets `hubRulesPrompt` (resolved on
   * the Hub's checkout) filled in.
   */
  rules?: { context: TurnRulesContext; hubRulesPrompt: string };
}

/** Local events that describe local state the cloud keeps for itself. */
const LOCAL_STATE_EVENTS = new Set([
  'session-updated',
  'session_created',
  'session_state',
  'session_needs_input',
  'sessions-changed',
  'session-worktree-detected',
  'queue_updated',
  'queue_item_processing',
  'queue_item_edited',
  'kanban_update',
  'background_shell_update',
  'agenthub_preview',
]);

/** Events whose `message` is a stored row the cloud transcript must also hold. */
const MESSAGE_EVENTS = new Set(['message', 'message_added', 'done']);

function str(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

/** The row's metadata as stored, with `desktopTurnSource` added for automated turns. */
export function withAutomation(raw: unknown, automation: TurnAutomation | null): string | null {
  if (!automation) {
    if (raw == null) return null;
    return typeof raw === 'string' ? raw : JSON.stringify(raw);
  }
  let base: Record<string, unknown> = {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        base = parsed as Record<string, unknown>;
      }
    } catch {
      /* not JSON: replaced by the source record */
    }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    base = raw as Record<string, unknown>;
  }
  return JSON.stringify({
    ...base,
    desktopTurnSource: {
      kind: automation.source,
      actingForUserId: automation.actingForUserId,
      ref: automation.ref ?? null,
    },
  });
}

/** Sources an older app may not know, and the capability that says it does. */
const SOURCE_CAPABILITY: Partial<Record<TurnAutomation['source'], DesktopRunnerCapability>> = {
  'hub-relay': 'turn-source-hub-relay',
  'approval-answer': 'hub-approvals',
};

/**
 * Whether the machine can take this automation source on the turn frame. An
 * older app refuses a frame with an unknown source; the Hub already admitted
 * the turn, so the source is left off and the app runs it untagged.
 */
export function automationSourceKnown(
  deps: Pick<DesktopTurnDeps, 'registry'>,
  args: Pick<DesktopTurnArgs, 'ownerUserId'>,
  target: Pick<DesktopRunnerTarget, 'machineId'>,
  automation: TurnAutomation,
): boolean {
  const capability = SOURCE_CAPABILITY[automation.source];
  return !capability || deps.registry.supports(args.ownerUserId, target.machineId, capability);
}

function errorText(err: unknown, machine: string): string {
  if (err instanceof DesktopRunnerTurnError) {
    // The session's engine could not start there: say which machine, once.
    if (err.code === 'engine_unavailable' && err.engineFailure) {
      return engineStartFailureMessage({
        engine: err.engineFailure.engine,
        kind: err.engineFailure.kind,
        machine,
        purpose: 'turn',
        ref: err.engineFailure.ref,
      });
    }
    return sanitizeFailureText(err.message, 600) || 'The turn failed.';
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * How a desktop-run turn ended. `completed` means the machine finished it
 * without an error, which is when Finalize automation may look at it.
 * `delivered` is false when the machine never got the turn (refused before
 * sending, or the send itself failed), true when it failed while running.
 */
/** Shown when the machine finished a turn with no reply, stream or error. */
export function desktopTurnNoReplyMessage(target: DesktopRunnerTarget): string {
  return `${machineLabel(target)} ended the turn without a reply or an error, so the agent may not have run. The Agent Hub desktop app's server.log on that machine has the reason; on a Mac it is in ~/Library/Application Support/Agent Hub/data.`;
}

/** Event a desktop app sends on a turn's stream once it has dropped its conversation id. */
export const CONVERSATION_RESET_EVENT = 'conversation_reset';

/** How an error is written into the transcript as an assistant row. */
const ERROR_ROW_PREFIX = '⚠️ Error: ';

export type DesktopRunnerTurnOutcome =
  | { status: 'completed' }
  | { status: 'cancelled'; terminationReason?: ProcessTerminationReason }
  | {
      status: 'failed';
      disconnected: boolean;
      delivered: boolean;
      /** The machine was busy and the caller queued the message to run later. */
      requeued?: boolean;
    };

/**
 * Whether the machine never got the turn and is still reachable, so a
 * finished worker's freed machine slot and Finalize wait can be given back.
 * A turn that failed while running changed the worker's state, so it is not.
 */
export function desktopTurnNeverRan(outcome: DesktopRunnerTurnOutcome): boolean {
  return outcome.status === 'failed' && !outcome.delivered && !outcome.disconnected;
}

/**
 * The Finalize turn-end signal a finished machine turn sends, or null for
 * none. A Finalize fix or rebase-conflict wait on the Hub settles on it, as
 * it does for a turn the Hub ran itself; without it the review loop never
 * learns the fix turn ended.
 */
export function finalizeSignalForDesktopTurn(
  outcome: DesktopRunnerTurnOutcome,
): { outcome: 'turn_ended' } | { outcome: 'spawn_failed'; detail?: TurnEndDetail } | null {
  if (outcome.status === 'completed') return { outcome: 'turn_ended' };
  if (outcome.status === 'cancelled') {
    const reason = outcome.terminationReason ?? 'user_cancel';
    // A Hub shutdown leaves the wait open so boot recovery re-runs it.
    if (!shouldNotifyFinalizeOfTermination(reason)) return null;
    return { outcome: 'spawn_failed', detail: { terminationReason: reason } };
  }
  // A queued message runs later, and that turn's end settles the wait.
  if (outcome.requeued) return null;
  return { outcome: 'spawn_failed' };
}

function notifyFinalizeOfDesktopTurn(sessionId: string, outcome: DesktopRunnerTurnOutcome): void {
  const signal = finalizeSignalForDesktopTurn(outcome);
  if (!signal) return;
  if (signal.outcome === 'turn_ended') notifyFinalizeSessionTurnEnd(sessionId);
  else notifyFinalizeSessionSpawnFailed(sessionId, signal.detail);
}

export async function runDesktopRunnerTurn(
  deps: DesktopTurnDeps,
  args: DesktopTurnArgs,
): Promise<DesktopRunnerTurnOutcome> {
  const outcome = await runDesktopRunnerTurnUnsignalled(deps, args);
  try {
    notifyFinalizeOfDesktopTurn(args.sessionId, outcome);
  } catch (err) {
    (deps.logger ?? console).warn(
      `[desktop-runner] Finalize turn-end notify for ${args.sessionId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  return outcome;
}

async function runDesktopRunnerTurnUnsignalled(
  deps: DesktopTurnDeps,
  args: DesktopTurnArgs,
): Promise<DesktopRunnerTurnOutcome> {
  const { sessionId, target } = args;
  const logger = deps.logger ?? { warn: (m: string) => console.warn(m) };
  const stored = new Set<string>();
  // Set only by text the machine sent, stored or streamed: an empty message or
  // stream event is not a reply, so a turn that ends empty is told apart.
  let replied = false;
  let agentReplied = false;
  const noteAgentReply = () => {
    if (agentReplied) return;
    agentReplied = true;
    try {
      args.onAgentReply?.();
    } catch {}
  };

  const storeMessage = (row: Record<string, unknown>) => {
    const id = str(row.id);
    const role = str(row.role);
    // The runner echoes the user turn it was given; the cloud already has it.
    if (!id || !role || role === 'user' || stored.has(id)) return;
    stored.add(id);
    if (str(row.content)) replied = true;
    const metadata = withAutomation(row.metadata, args.automation ?? null);
    try {
      deps.stmts.addMessage.run(
        id,
        sessionId,
        role,
        typeof row.content === 'string' ? row.content : '',
        str(row.engine) ?? args.engine,
        str(row.model) ?? args.model,
        typeof row.attachments === 'string' ? row.attachments : null,
        metadata,
        null,
        null,
        null,
      );
      deps.stmts.touchSession.run(sessionId);
    } catch (err) {
      // A duplicate id means the row is already stored.
      logger.warn(
        `[desktop-runner] could not store message ${id}: ${errorText(err, machineLabel(target))}`,
      );
    }
  };

  // The machine's parser lifts forward cards, asks and steps out of the reply
  // text into their own events, so the stored message text no longer holds
  // them. Hub readers of a turn's cards (epic worker dispatch, auto start,
  // needs-input, a reloaded transcript) read these rows, as for a local turn.
  const storedEvents = new Set<string>();
  // An image read on the machine arrives inline; it is written here and
  // replaced by this Hub's URL before the event is stored or broadcast.
  const offloadImages = (event: Record<string, unknown>): Record<string, unknown> => {
    const inner = event.event as Record<string, unknown> | undefined;
    if (!deps.uploadsDir || !inner || inner.type !== 'tool_result') return event;
    const images = inner.images;
    if (!Array.isArray(images) || !images.some((img) => img && img.dataBase64)) return event;
    return {
      ...event,
      event: offloadToolResultImages(inner as unknown as ToolResultEvent, deps.uploadsDir),
    };
  };
  const storeSessionEvent = (event: Record<string, unknown>) => {
    const messageId = str(event.messageId);
    const seq = typeof event.seq === 'number' && Number.isInteger(event.seq) ? event.seq : null;
    const inner =
      event.event && typeof event.event === 'object'
        ? (event.event as Record<string, unknown>)
        : null;
    const eventType = inner ? str(inner.type) : null;
    if (!messageId || seq == null || !inner || !eventType) return;
    const key = `${messageId}:${seq}`;
    if (storedEvents.has(key)) return;
    storedEvents.add(key);
    deps.onSessionEvent?.(messageId, inner as unknown as StreamEvent);
    try {
      deps.stmts.addSessionEvent.run(
        'message',
        messageId,
        seq,
        eventType,
        clampPayload(JSON.stringify(inner)),
      );
    } catch (err) {
      logger.warn(
        `[desktop-turn] could not store ${eventType} event for ${messageId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  };

  const storeError = (messageId: string, text: string) => {
    if (stored.has(messageId)) return;
    storeMessage({ id: messageId, role: 'assistant', content: `${ERROR_ROW_PREFIX}${text}` });
  };

  let errored = false;
  const fail = (text: string) => {
    errored = true;
    const messageId = uuidv4();
    storeError(messageId, text);
    deps.broadcast({ type: 'error', messageId, sessionId, error: text });
  };

  // Streamed text per assistant message, stored if the turn ends before the
  // runner sends the finished message (disconnect, cancel, runner error).
  const partials = new Map<string, string>();
  const storePartials = () => {
    for (const [id, content] of partials) {
      if (!stored.has(id) && content) storeMessage({ id, role: 'assistant', content });
    }
    partials.clear();
  };

  const onEvent = (relayed: Record<string, unknown>) => {
    const type = str(relayed.type);
    const event = type === 'session-event' ? offloadImages(relayed) : relayed;
    if (!type || event.sessionId !== sessionId || LOCAL_STATE_EVENTS.has(type)) return;
    if (type === CONVERSATION_RESET_EVENT) {
      args.onConversationReset?.();
      return;
    }
    if (type === 'stream') {
      // An empty stream event is not output; only text counts as a reply.
      if (str(event.content) || str(event.chunk)) {
        replied = true;
        noteAgentReply();
      }
      const messageId = str(event.messageId);
      if (messageId) {
        const so = partials.get(messageId) ?? '';
        partials.set(
          messageId,
          typeof event.content === 'string'
            ? event.content
            : so + (typeof event.chunk === 'string' ? event.chunk : ''),
        );
      }
    }
    const message =
      event.message && typeof event.message === 'object'
        ? (event.message as Record<string, unknown>)
        : null;
    if (type === 'session-event') storeSessionEvent(event);
    if (MESSAGE_EVENTS.has(type) && message) {
      if (message.role === 'user') return;
      // Only the machine's own answer counts; error rows (stored as assistant
      // rows on both ends) do not mean the CLI received the message.
      const content = str(message.content);
      if (message.role === 'assistant' && content && !content.startsWith(ERROR_ROW_PREFIX)) {
        noteAgentReply();
      }
      storeMessage(message);
    }
    if (type === 'error') {
      errored = true;
      const messageId = str(event.messageId);
      const text = str(event.error);
      if (messageId && text) storeError(messageId, text);
    }
    deps.broadcast(
      type === 'done'
        ? { ...event, sessionId, ownerUserId: args.ownerUserId, message: message ?? undefined }
        : { ...event, sessionId },
    );
  };

  // An app without `turn-access` would drop the access and run the turn with
  // full write access, so a restricted turn is refused instead.
  if (
    args.access &&
    deps.registry.getRunner(args.ownerUserId, target.machineId) &&
    !deps.registry.supports(args.ownerUserId, target.machineId, 'turn-access')
  ) {
    if (args.onUndelivered) {
      args.onUndelivered({ code: 'update_app', reason: DESKTOP_RUN_UPDATE_APP_REFUSAL });
    } else fail(DESKTOP_RUN_UPDATE_APP_REFUSAL);
    deps.recomputeState(sessionId);
    return { status: 'failed', disconnected: false, delivered: false };
  }
  if (
    args.newConversation &&
    deps.registry.getRunner(args.ownerUserId, target.machineId) &&
    !deps.registry.supports(args.ownerUserId, target.machineId, 'turn-mode')
  ) {
    if (args.onUndelivered) {
      args.onUndelivered({
        code: 'update_app',
        reason: DESKTOP_RUN_UPDATE_APP_MODE_SWITCH_REFUSAL,
      });
    } else fail(DESKTOP_RUN_UPDATE_APP_MODE_SWITCH_REFUSAL);
    deps.recomputeState(sessionId);
    return { status: 'failed', disconnected: false, delivered: false };
  }
  if (
    args.requiresHubApprovals &&
    deps.registry.getRunner(args.ownerUserId, target.machineId) &&
    !deps.registry.supports(args.ownerUserId, target.machineId, 'hub-approvals')
  ) {
    if (args.onUndelivered) {
      args.onUndelivered({ code: 'update_app', reason: DESKTOP_RUN_UPDATE_APP_APPROVALS_REFUSAL });
    } else fail(DESKTOP_RUN_UPDATE_APP_APPROVALS_REFUSAL);
    deps.recomputeState(sessionId);
    return { status: 'failed', disconnected: false, delivered: false };
  }
  // Rules over the transport budget are resolved here instead: the runner
  // would refuse the frame, and the Hub's fill keeps every rule.
  const rulesFit = !!args.rules && turnRulesFitTransport(args.rules.context);
  if (args.rules && !rulesFit) {
    deps.logger?.warn(
      `[desktop-runner] rules for ${sessionId} exceed the turn budget; sending them resolved on the Hub`,
    );
  }
  const rulesOnMachine =
    rulesFit && deps.registry.supports(args.ownerUserId, target.machineId, 'session-rules');
  const systemPrompt =
    args.rules && !rulesOnMachine
      ? fillSessionRulesPlaceholder(args.systemPrompt, args.rules.hubRulesPrompt)
      : args.systemPrompt;
  // An app too old to resolve placeholders keeps the Hub paths it always got.
  const skillPaths =
    args.skillRoots && deps.registry.supports(args.ownerUserId, target.machineId, 'skill-paths')
      ? placeholderRunnerSkillPaths(systemPrompt, args.skillRoots)
      : null;

  const loadedAttachments = args.attachments ?? [];
  const takesAttachments =
    loadedAttachments.length > 0 &&
    deps.registry.supports(args.ownerUserId, target.machineId, 'turn-attachments');

  let turn: DesktopRunnerTurn;
  try {
    const request = {
      sessionId,
      remoteProjectId: args.remoteProjectId,
      agentId: args.agent.id,
      agentRole: args.agent.role ?? null,
      engine: args.engine,
      model: args.model,
      message: args.message,
      systemPrompt: skillPaths?.systemPrompt ?? systemPrompt,
      cliSessionId: args.cliSessionId,
      ...(args.baseBranch ? { baseBranch: args.baseBranch } : {}),
      ...(args.checkoutBranch &&
      deps.registry.supports(args.ownerUserId, target.machineId, 'session-adopt')
        ? { checkoutBranch: args.checkoutBranch }
        : {}),
      ...(args.devServer ? { devServer: args.devServer } : {}),
      ...(args.access ? { access: args.access } : {}),
      ...(args.approvals ? { approvals: args.approvals } : {}),
      ...(args.newConversation ? { newConversation: true } : {}),
      ...(args.sessionMode &&
      deps.registry.supports(args.ownerUserId, target.machineId, 'turn-mode')
        ? {
            sessionMode: args.sessionMode,
            ...(args.finalizeAutomation ? { finalizeAutomation: args.finalizeAutomation } : {}),
          }
        : {}),
      ...(args.automation && automationSourceKnown(deps, args, target, args.automation)
        ? { automation: args.automation }
        : {}),
      ...(args.sentFrom && !args.automation ? { sentFrom: args.sentFrom } : {}),
      ...(skillPaths?.skillFiles.length ? { skillFiles: skillPaths.skillFiles } : {}),
      ...(rulesOnMachine && args.rules ? { rules: args.rules.context } : {}),
      ...(deps.uploadsDir ? { toolImages: true } : {}),
    };
    // Synchronous from here to the send: a Stop is judged by the caller's
    // launch gate, and no cancel handle exists until the turn is sent.
    if (loadedAttachments.length > 0) {
      if (takesAttachments) {
        // The frame must stay under the runner's cap once the registry adds
        // its fields (the slack) and the missed-file notice is appended.
        const limit = RUNNER_FRAME_MAX_CHARS - 8192;
        const baseMessage = request.message;
        const room = limit - JSON.stringify(request).length - MISSED_NOTICE_RESERVE_CHARS;
        const packed = packTurnAttachments(loadedAttachments, room);
        const fits = () => {
          if (packed.attachments.length > 0) {
            Object.assign(request, { attachments: packed.attachments });
          } else {
            delete (request as { attachments?: unknown }).attachments;
          }
          request.message = baseMessage + missedAttachmentsNotice(packed.missed);
          return JSON.stringify(request).length <= limit;
        };
        // The reserve covers the notice; this check backs it up so an
        // oversized frame never reaches the runner, which would refuse it whole.
        while (!fits() && packed.attachments.length > 0) {
          const dropped = packed.attachments.pop()!;
          packed.missed.push({
            name: dropped.originalName?.trim() || dropped.filename,
            reason: 'too_large',
          });
        }
      } else {
        const notice = missedAttachmentsNotice(
          loadedAttachments.map(({ ref }) => ({
            name: ref.originalName?.trim() || ref.filename,
            reason: 'unreadable' as const,
          })),
          !takesAttachments,
        );
        if (notice) request.message += notice;
      }
    }
    turn = deps.registry.sendTurn(args.ownerUserId, target.machineId, request);
  } catch (err) {
    const offline = err instanceof DesktopRunnerTurnError && err.code === 'offline';
    if (args.onUndelivered) {
      args.onUndelivered(
        offline
          ? { code: 'offline', reason: `${machineLabel(target)} went offline as the run started.` }
          : { code: 'send_failed', reason: errorText(err, machineLabel(target)) },
      );
    } else
      fail(offline ? desktopRunnerOfflineMessage(target) : errorText(err, machineLabel(target)));
    deps.recomputeState(sessionId);
    return { status: 'failed', disconnected: offline, delivered: false };
  }

  // The cancel path records its reason before killing; forward a mode change
  // so the machine's cancel line names it instead of a plain Stop.
  const handle = wrapGuestChatProcess(() =>
    peekSessionTermination(sessionId) === 'mode_change'
      ? turn.cancel('mode_change')
      : turn.cancel(),
  );
  deps.activeProcesses.set(sessionId, handle);
  try {
    deps.stmts.insertActiveTask.run(
      sessionId,
      turn.turnId,
      args.agent.id,
      null,
      args.content,
      args.engine,
      args.model,
    );
  } catch (err) {
    logger.warn(
      `[desktop-runner] active task for ${sessionId}: ${errorText(err, machineLabel(target))}`,
    );
  }
  deps.recomputeState(sessionId);

  let outcome: DesktopRunnerTurnOutcome = { status: 'completed' };
  try {
    for await (const event of turn.events) onEvent(event);
    const { cancelled, stoppedOnMachine, unexplainedCancel } = await turn.done;
    storePartials();
    if (cancelled && stoppedOnMachine) {
      const id = uuidv4();
      const content = `Stopped on ${machineLabel(target)} from the desktop app.`;
      storeMessage({ id, role: 'system', content });
      deps.broadcast({
        type: 'message',
        message: {
          id,
          session_id: sessionId,
          role: 'system',
          content,
          created_at: new Date().toISOString(),
        },
      });
    }
    if (cancelled && unexplainedCancel) {
      // The machine stopped the turn before its chat ran, so it wrote no line.
      const id = uuidv4();
      const content = buildRunCancelledSystemMessage(unexplainedCancel);
      storeMessage({ id, role: 'system', content });
      deps.broadcast({
        type: 'message',
        message: {
          id,
          session_id: sessionId,
          role: 'system',
          content,
          created_at: new Date().toISOString(),
        },
      });
    }
    if (cancelled) {
      const reason = peekSessionTermination(sessionId) ?? unexplainedCancel ?? null;
      outcome = reason
        ? { status: 'cancelled', terminationReason: reason }
        : { status: 'cancelled' };
      deps.broadcast({ type: 'interrupted', sessionId });
    } else if (errored) outcome = { status: 'failed', disconnected: false, delivered: true };
    else if (!replied) {
      // The machine's local chat can stop before the agent runs without
      // reporting why (an older app drops those refusals); without this line
      // the session just sits after the person's message.
      const id = uuidv4();
      const content = desktopTurnNoReplyMessage(target);
      logger.warn(`[desktop-runner] turn ${turn.turnId} for ${sessionId} ended without a reply`);
      storeMessage({ id, role: 'system', content });
      deps.broadcast({
        type: 'message',
        message: {
          id,
          session_id: sessionId,
          role: 'system',
          content,
          created_at: new Date().toISOString(),
        },
      });
    }
  } catch (err) {
    storePartials();
    if (
      err instanceof DesktopRunnerTurnError &&
      err.code === 'busy' &&
      !replied &&
      args.onMachineBusy?.(errorText(err, machineLabel(target)))
    ) {
      // Refused before it ran: the message waits in the queue instead.
      outcome = { status: 'failed', disconnected: false, delivered: false, requeued: true };
      return outcome;
    }
    const disconnected =
      err instanceof DesktopRunnerTurnError &&
      (err.code === 'disconnected' || err.code === 'offline');
    outcome = { status: 'failed', disconnected, delivered: true };
    fail(
      disconnected
        ? `${machineLabel(target)} disconnected before the turn finished. ${errorText(err, machineLabel(target))}`
        : errorText(err, machineLabel(target)),
    );
  } finally {
    // The machine explained the stop, or reported it unexplained above; drop
    // the Hub-side record so a later turn's close does not read it.
    if (deps.activeProcesses.get(sessionId) === handle) {
      deps.activeProcesses.delete(sessionId);
      consumeSessionTermination(sessionId);
      // The machine explains the stop (or reports it unexplained above), so
      // the chain's copy of the reason is not posted on the Hub.
      takeReactChainCancelNotice(sessionId);
    }
    try {
      deps.stmts.deleteActiveTask.run(sessionId);
    } catch {
      /* already gone */
    }
    deps.recomputeState(sessionId);
    // A sibling card in this session's epic merged while the turn ran.
    await runPendingEpicSiblingRebase(sessionId);
    deps.drainQueue(sessionId);
  }
  return outcome;
}

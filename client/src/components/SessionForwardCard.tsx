import {
  autoStartForwardMode,
  autoStartModeLabel,
  forwardCardMode,
  startedForwardMode,
} from '@shared/utils/orchestrateForwardMode';
import { sessionForwardDispatchKey } from '@shared/utils/sessionForwardDispatchKey';
import { forwardWaitingLabel } from '@shared/utils/orchestrateLaunchClient';
import {
  createContext,
  memo,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { ArrowRight, ExternalLink, X } from 'lucide-react';
import {
  SESSION_FORWARD_MODE_OPTIONS,
  forwardSuggestedMode,
  initialSessionForwardMode,
  parseSessionForwardMode,
  resolveForwardTarget,
  sessionForwardModeLabel,
  sessionForwardModesFor,
  sessionForwardStorageKey,
  type ExtractedForward,
  type SessionForwardMode,
} from '@shared/utils/extractForwardBlocks';
import { createSessionForwardStore } from '@shared/utils/sessionForwardStore';
import { hubRelayStartAction, type HubRelayStartAction } from '@shared/utils/hubRelay';
import {
  sessionForwardTargetText,
  sessionForwardRunner,
  sessionForwardTargetLabel,
  sessionForwardTargets,
  linkedForwardAgents,
  linkedForwardStart,
  type SessionForwardTarget,
} from '@shared/utils/sessionForwardTarget';
import {
  DISMISSED_FORWARD_VALUE,
  createSessionForwardDock,
  dockedForwardsFor,
  parseSavedForwardState,
} from '@shared/utils/sessionForwardDock';
import { api } from '../utils/api';
import { getAuthRecord, isLocalBundledDeployment } from '../utils/auth';
import { getServerBase } from '../utils/connection';
import { isWorkflowProject } from '../utils/projectMode';
import { orchestrateLaunch, useOrchestrateSessionActive } from '../utils/orchestrateLaunchSettings';
import { clientMachineId } from '../utils/clientMachine';
import { isLinkedDesktopProject } from '../utils/linkedAgents';
import type { PressedLocalForward } from '../utils/codeMode';

interface ForwardRecord {
  sessionId: string;
  agentId: string;
  name: string;
  mode: SessionForwardMode;
}

/** Dispatch state per card identity for this client; outlives card mounts. */
export const forwardStore = createSessionForwardStore<ForwardRecord>();

/** Open cards pinned to the end of their chat; see `sessionForwardDock`. */
export const forwardDock = createSessionForwardDock();

/**
 * True inside a chat that renders `SessionForwardDock`. Without it a card
 * stays in its message, so a surface with no dock never loses one.
 */
export const SessionForwardDockContext = createContext(false);

/**
 * The project of the chat the cards sit in. A desktop chat served by a Hub
 * names the Hub's ids in its cards; this lets the card map them to the
 * linked local project (`resolveForwardTarget`).
 */
export const SessionForwardChatProjectContext = createContext<string | null>(null);

/**
 * True inside Channels: a forward renders as one compact Start button on the
 * assistant's message instead of the Session forward card.
 */
export const SessionForwardInlineContext = createContext(false);

/** The machine the chat showing the cards runs on; null for cloud sessions. */
export const SessionForwardSourceMachineContext = createContext<string | null>(null);

/**
 * In the desktop app's window on a linked project, whether the chat showing
 * the cards is a Hub session or a Local one: its cards start beside it unless
 * the person picks the other place. Null everywhere else.
 */
export const SessionForwardSourcePlaceContext = createContext<'hub' | 'local' | null>(null);

/** The chat's project and, in a linked desktop project, its place, for the cards in it. */
export function SessionForwardChatProvider({
  projectId,
  sourcePlace,
  children,
}: {
  projectId: string | null;
  sourcePlace: 'hub' | 'local' | null;
  children: ReactNode;
}) {
  return (
    <SessionForwardChatProjectContext.Provider value={projectId}>
      <SessionForwardSourcePlaceContext.Provider value={sourcePlace}>
        {children}
      </SessionForwardSourcePlaceContext.Provider>
    </SessionForwardChatProjectContext.Provider>
  );
}

type PressedHereHandler = (started: PressedLocalForward) => void;
let pressedHereHandler: PressedHereHandler | null = null;

/**
 * Called after a person presses Session forward with Runs on: This computer
 * and the session starts, so the desktop app can open it in Code mode. Never
 * called for a card the server started on its own (Auto start, epic workers).
 * Returns the unregister function.
 */
export function setSessionForwardPressedHereHandler(handler: PressedHereHandler): () => void {
  pressedHereHandler = handler;
  return () => {
    if (pressedHereHandler === handler) pressedHereHandler = null;
  };
}

function cardKeys(
  sessionId: string | null | undefined,
  messageId: string | number | null | undefined,
  forwardId: string,
  occurrence: number,
): { storageKey: string | null; identity: string } {
  const storageKey = sessionForwardStorageKey({
    owner: storageOwner(),
    sessionId,
    messageId,
    forwardId,
    occurrence,
  });
  return {
    storageKey,
    identity:
      storageKey ??
      ['local', sessionId ?? '', String(messageId ?? ''), forwardId, occurrence].join(':'),
  };
}

function readSavedState(key: string | null): 'dismissed' | 'forwarded' | null {
  if (!key) return null;
  try {
    return parseSavedForwardState(localStorage.getItem(key));
  } catch {
    return null;
  }
}

function useForwardEntry(identity: string) {
  return useSyncExternalStore(
    (onChange) => forwardStore.subscribe(identity, onChange),
    () => forwardStore.get(identity),
  );
}

function storageOwner(): string {
  const server = getServerBase() || (typeof window !== 'undefined' ? window.location.origin : '');
  return `${server}|${getAuthRecord()?.user?.id ?? ''}`;
}

function readForwardRecord(key: string | null): ForwardRecord | null {
  if (!key) return null;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ForwardRecord>;
    if (!parsed.sessionId || !parsed.agentId) return null;
    return {
      sessionId: parsed.sessionId,
      agentId: parsed.agentId,
      name: parsed.name || 'New session',
      mode: parseSessionForwardMode(parsed.mode),
    };
  } catch {
    return null;
  }
}

function writeForwardRecord(key: string | null, record: ForwardRecord): void {
  if (!key) return;
  try {
    localStorage.setItem(key, JSON.stringify(record));
  } catch {
    /* a private window can refuse storage; the card still shows this turn */
  }
}

function agentName(agents: any[] | undefined, agentId: string): string {
  const match = (agents || []).find((agent: any) => agent?.id === agentId);
  return match?.name || agentId;
}

type ForwardCardIdentity = {
  forward: ExtractedForward;
  occurrence?: number;
  sessionId?: string | null;
  messageId?: string | number | null;
  agents?: any[];
  projects?: any[];
  /** The message is still streaming, so a card read from its text is unchecked. */
  streaming?: boolean;
};

/**
 * Dispatch state for one forward card, shared by the Session forward card
 * (Full Hub) and the compact Start button (Channels). Both use the same
 * module store identity and the same server idempotency key, so whichever
 * surface is pressed first starts the one session and the other shows it.
 */
function useSessionForwardDispatch({
  forward,
  occurrence = 0,
  sessionId,
  messageId,
  agents,
  projects,
  streaming,
}: ForwardCardIdentity) {
  const refusedReason = forward.refusedReason || null;
  const checking = !!streaming && !!forward.unchecked;
  const chatProjectId = useContext(SessionForwardChatProjectContext);
  const { projectId, agentId: targetAgentId } = resolveForwardTarget(forward, {
    chatProjectId,
    projects,
    agents,
  });
  const { storageKey, identity } = useMemo(
    () => cardKeys(sessionId, messageId, forward.forwardId, occurrence),
    [sessionId, messageId, forward.forwardId, occurrence],
  );
  const machineId = clientMachineId();
  const sourceMachineId = useContext(SessionForwardSourceMachineContext);
  const sourcePlace = useContext(SessionForwardSourcePlaceContext);
  const targetProject = (projects || []).find((project: any) => project?.id === projectId);
  // The desktop window on a linked project starts a forward on the Hub or on
  // this computer, by the agent it sends (the gateway routes on it).
  // An epic card's worker runs where the epic's run target says, never in a
  // place picked here, so it keeps its own agent and the epic checks.
  const linked =
    !forward.cardId && isLinkedDesktopProject(targetProject)
      ? {
          ...linkedForwardAgents(
            targetAgentId,
            targetProject.agents ??
              (agents || []).filter((agent: any) => agent?.projectId === projectId),
          ),
          sourcePlace,
        }
      : null;
  // Forwarding to this computer needs a Hub page that knows a linked folder
  // here. The desktop app's own server starts forwards on itself, so its card
  // offers one target, labelled This computer.
  const targets = sessionForwardTargets({
    machineId,
    projectLinked: null,
    sourceMachineId,
    cardId: forward.cardId,
    linked,
  });
  // `loaded` is the saved record for one identity. Until it matches the
  // current card, that card may already be forwarded, so starting stays
  // disabled.
  const [loaded, setLoaded] = useState<{
    key: string;
    record: ForwardRecord | null;
    dismissed: boolean;
  } | null>(null);
  const hydrated = loaded?.key === identity;
  const savedRecord = hydrated ? (loaded?.record ?? null) : null;
  const entry = useForwardEntry(identity);
  const pending = entry?.status === 'pending';
  const error = entry?.status === 'failed' ? entry.message : null;
  const record = entry?.status === 'done' ? entry.record : savedRecord;
  const dispatchKey = useMemo(
    () =>
      sessionForwardDispatchKey({ sessionId, messageId, forwardId: forward.forwardId, occurrence }),
    [sessionId, messageId, forward.forwardId, occurrence],
  );
  // The server runs the countdown and starts the card; the card shows it.
  const serverStarted = orchestrateLaunch.useStarted(dispatchKey);
  // Dismissed on another device or browser, whose localStorage this one cannot see.
  const serverDismissed = orchestrateLaunch.useDismissed(dispatchKey);
  const dismissed =
    !record &&
    (entry?.status === 'dismissed' || serverDismissed || (hydrated && !!loaded?.dismissed));

  useEffect(() => {
    setLoaded({
      key: identity,
      record: readForwardRecord(storageKey),
      dismissed: readSavedState(storageKey) === 'dismissed',
    });
  }, [identity, storageKey]);

  const start = async (opts: {
    mode: SessionForwardMode;
    modeChosen?: boolean;
    target?: SessionForwardTarget;
  }): Promise<boolean> => {
    const key = identity;
    const savedKey = storageKey;
    // The claim is in the module store, so a remounted card sees a dispatch
    // that is still in flight and cannot start a second one.
    if (
      !hydrated ||
      record ||
      dismissed ||
      refusedReason ||
      checking ||
      targets.unavailable ||
      !forwardStore.claim(key)
    ) {
      return false;
    }
    const ship = opts.mode;
    try {
      // The server starts at most one session per card for this user, so a
      // second tab or device pressing or auto-starting it gets the same one.
      const idempotencyKey = dispatchKey;
      const target = opts.target ?? targets.defaultTarget;
      // In a linked desktop project the agent picks the place: the gateway
      // sends a Hub agent's card to the Hub (see `linkedForwardStart`);
      // elsewhere This computer is a runner.
      const placed = linked ? linkedForwardStart(linked, target, machineId) : null;
      // A linked card starts only with its place's agent: the card's own agent
      // may be one the chat's server cannot start.
      if (linked && !placed) throw new Error('This card cannot start there.');
      const runner = linked ? placed?.runner : sessionForwardRunner(target, machineId);
      const agentId = placed ? placed.agentId : targetAgentId;
      const request = {
        prompt: forward.prompt,
        agentId,
        name: forward.name,
        mode: ship,
        ...(opts.modeChosen ? { modeChosen: true } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
        ...(runner ? { runner } : {}),
      };
      const started = sessionId
        ? await api.dispatchSession(projectId, request, { parentSessionId: sessionId })
        : await api.dispatchSession(projectId, request);
      const next: ForwardRecord = {
        sessionId: started.sessionId,
        agentId: started.agentId || agentId,
        name: started.name || forward.name,
        mode: startedForwardMode(started.mode, ship),
      };
      writeForwardRecord(savedKey, next);
      forwardStore.succeed(key, next);
      // The prompt is already the session's first message; opening the editor
      // runs beside that turn and never holds it up.
      if (runner && pressedHereHandler) {
        pressedHereHandler({
          agentId: next.agentId,
          sessionId: next.sessionId,
          projectId: started.projectId || projectId,
          machineId: runner.machineId,
        });
      }
      return true;
    } catch (err) {
      forwardStore.fail(key, err instanceof Error ? err.message : 'Could not start the session');
      return false;
    }
  };
  useEffect(() => {
    if (!serverStarted || !hydrated || record || pending) return;
    const next: ForwardRecord = {
      sessionId: serverStarted.sessionId,
      agentId: serverStarted.agentId || targetAgentId,
      name: serverStarted.name || forward.name,
      mode: parseSessionForwardMode(serverStarted.mode),
    };
    writeForwardRecord(storageKey, next);
    forwardStore.succeed(identity, next);
  }, [serverStarted, hydrated, record, pending, storageKey, identity, forward, targetAgentId]);

  return {
    projectId,
    targetAgentId,
    storageKey,
    identity,
    targets,
    linked: !!linked,
    hydrated,
    loaded,
    pending,
    error,
    record,
    dismissed,
    dispatchKey,
    refusedReason,
    checking,
    start,
  };
}

/**
 * Confirm-then-start card. The session does not exist until Session forward
 * is pressed, and the dropdown is the ship level that press will use.
 */
function SessionForwardCard({
  forward,
  occurrence = 0,
  sessionId,
  messageId,
  agents,
  projects,
  streaming,
  onOpenSession,
}: ForwardCardIdentity & {
  onOpenSession?: (agentId: string, sessionId: string) => void;
}) {
  const dispatch = useSessionForwardDispatch({
    forward,
    occurrence,
    sessionId,
    messageId,
    agents,
    projects,
    streaming,
  });
  const {
    projectId,
    targetAgentId,
    storageKey,
    identity,
    targets,
    linked,
    hydrated,
    pending,
    error,
    record,
    dismissed,
    dispatchKey,
    refusedReason,
    checking,
  } = dispatch;
  const targetProject = (projects || []).find((project: any) => project?.id === projectId);
  const suggestedMode = forwardSuggestedMode(forward, targetProject);
  const allowedModes = sessionForwardModesFor(
    targetProject ? isWorkflowProject(targetProject) : null,
    suggestedMode,
  );
  const modeOptions = SESSION_FORWARD_MODE_OPTIONS.filter((option) =>
    allowedModes.includes(option.value),
  );
  const [chosen, setChosen] = useState<{ key: string; mode: SessionForwardMode } | null>(null);
  const [chosenTarget, setChosenTarget] = useState<{
    key: string;
    target: SessionForwardTarget;
  } | null>(null);
  // The Orchestrate chat's settings, from the server (null until loaded).
  const launch = orchestrateLaunch.useSettings(sessionId);
  const railMode = launch?.mode ?? 'manual';
  // Auto start belongs to Orchestrate: once the chat leaves that mode, the
  // rail holding the switch is gone and cards go back to a manual press.
  const orchestrating = useOrchestrateSessionActive(sessionId);
  // A card for one of the epic's kanban cards starts at the epic's level, not Default build.
  const epicMode = orchestrateLaunch.useEpicWorkerMode(sessionId, forward.cardId);
  const managesEpic = orchestrateLaunch.useManagesEpic(sessionId);
  const epicRunTarget = orchestrateLaunch.useEpicRunTarget(sessionId);
  const localServer = isLocalBundledDeployment();
  useEffect(() => {
    if (managesEpic) orchestrateLaunch.refreshEpicCard(sessionId, forward.cardId);
  }, [managesEpic, sessionId, forward.cardId]);
  // The level the server starts this card at; a workflow target resolves to consult.
  const autoStartMode = autoStartForwardMode(allowedModes, railMode, epicMode);
  const chosenMode = chosen?.key === identity ? chosen.mode : null;
  const mode = forwardCardMode({
    allowed: allowedModes,
    chosen: chosenMode,
    suggested: suggestedMode,
    orchestrating,
    railMode,
    epicMode,
  });
  const setMode = (next: SessionForwardMode) => setChosen({ key: identity, mode: next });
  const picked = chosenTarget?.key === identity ? chosenTarget.target : null;
  const target = picked && targets.options.includes(picked) ? picked : targets.defaultTarget;
  const selected = modeOptions.find((option) => option.value === mode) ?? modeOptions[0];
  const deadline = orchestrateLaunch.useDeadline(dispatchKey);
  // Set while the server retries a card it could not start yet (no free epic slot).
  const waitingReason = orchestrateLaunch.useWaiting(dispatchKey);
  const serverCancelled = orchestrateLaunch.useCancelled(dispatchKey);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);

  // Only a pick on the card overrides an epic worker's level on the server.
  const start = (modeOverride?: SessionForwardMode) =>
    dispatch.start({
      mode: modeOverride ?? mode,
      modeChosen: !modeOverride && chosenMode != null,
      target,
    });

  const counting =
    deadline != null && orchestrating && hydrated && !record && !dismissed && !serverCancelled;
  useEffect(() => {
    if (!counting) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [counting]);
  const remaining = counting ? Math.max(0, Math.ceil((deadline - nowMs) / 1000)) : 0;

  /** Tell the server not to start this card. Resolves false when it did not take it. */
  const cancelOnServer = async (dismissCard = false): Promise<boolean> => {
    if (!sessionId || messageId == null) return true;
    setCancelling(true);
    setCancelError(null);
    try {
      await orchestrateLaunch.cancel(
        sessionId,
        { messageId, forwardId: forward.forwardId, occurrence },
        { dismissed: dismissCard },
      );
      return true;
    } catch {
      return false;
    } finally {
      setCancelling(false);
    }
  };

  const dismiss = async () => {
    if (!hydrated || record || pending || cancelling) return;
    // A dismissed card must not be started by Auto start later either.
    if (!(await cancelOnServer(true))) {
      setCancelError("Couldn't dismiss it on the server. Try again.");
      return;
    }
    if (storageKey) {
      try {
        localStorage.setItem(storageKey, DISMISSED_FORWARD_VALUE);
      } catch {
        /* the card still closes for this visit */
      }
    }
    forwardStore.dismiss(identity);
  };

  const toName = agentName(agents, record?.agentId || targetAgentId);

  return (
    <div
      data-testid="session-forward-card"
      className="my-2 overflow-hidden rounded-xl border border-amber-700/40 bg-gradient-to-br from-amber-950/30 to-gray-900/40"
    >
      <div className="flex items-center gap-2 border-b border-amber-800/30 bg-amber-950/30 px-4 py-2.5">
        <ArrowRight size={14} className="flex-shrink-0 text-amber-400" />
        <span className="text-xs font-semibold uppercase tracking-wide text-amber-300/90">
          Session forward
        </span>
        <span className="min-w-0 truncate text-sm text-amber-100">{forward.name}</span>
      </div>
      <div className="px-4 py-3">
        <div className="mb-1.5 text-[10px] uppercase tracking-wide text-amber-200/60">
          What it will do
        </div>
        <div
          data-testid="session-forward-summary"
          className="markdown-content text-sm leading-relaxed text-gray-200"
        >
          <ReactMarkdown remarkPlugins={[remarkGfm]}>{forward.summary}</ReactMarkdown>
        </div>
        <p className="mt-2 text-xs text-gray-400">For {toName}</p>
      </div>
      <div className="flex flex-wrap items-center gap-3 px-4 pb-3 pt-1">
        {dismissed ? (
          <p
            data-testid="session-forward-dismissed"
            className="min-w-[12rem] flex-1 text-[11px] italic text-gray-500"
          >
            Dismissed. Nothing was started.
          </p>
        ) : record ? (
          <>
            <p className="min-w-[12rem] flex-1 text-[11px] italic text-gray-500">
              Forwarded as {sessionForwardModeLabel(record.mode)}.
            </p>
            {typeof onOpenSession === 'function' && (
              <button
                type="button"
                data-testid="session-forward-open"
                onClick={() => onOpenSession(record.agentId, record.sessionId)}
                className="inline-flex items-center gap-1.5 rounded-md border border-amber-700/50 bg-amber-900/40 px-2.5 py-1 text-xs font-medium text-amber-100 transition-colors hover:bg-amber-800/60"
              >
                <ExternalLink size={12} />
                Open session
              </button>
            )}
          </>
        ) : refusedReason ? (
          <>
            <p
              data-testid="session-forward-refused"
              className="min-w-[12rem] flex-1 text-xs text-gray-400"
            >
              Can&apos;t be started: {refusedReason}
            </p>
            <button
              type="button"
              data-testid="session-forward"
              disabled
              className="inline-flex items-center gap-1.5 self-start rounded-md border border-gray-700 px-2.5 py-1.5 text-xs font-medium text-gray-400 opacity-60"
            >
              <ArrowRight size={12} />
              Session forward
            </button>
          </>
        ) : counting ? (
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            {waitingReason ? (
              <p data-testid="session-forward-waiting" className="text-xs text-amber-100">
                {forwardWaitingLabel(waitingReason)}
              </p>
            ) : (
              <p data-testid="session-forward-countdown" className="text-xs text-amber-100">
                {remaining > 0
                  ? `Starting in ${remaining}s as ${autoStartModeLabel(sessionForwardModeLabel(autoStartMode), epicMode)}`
                  : 'Starting…'}
              </p>
            )}
            {!waitingReason && (
              <button
                type="button"
                data-testid="session-forward-start-now"
                disabled={pending || cancelling}
                onClick={() => void start(autoStartMode)}
                className="inline-flex items-center gap-1.5 rounded-md border border-amber-700/50 bg-amber-900/40 px-2.5 py-1 text-xs font-medium text-amber-100 transition-colors hover:bg-amber-800/60 disabled:opacity-60"
              >
                Start
              </button>
            )}
            <button
              type="button"
              data-testid="session-forward-cancel-auto"
              disabled={pending || cancelling}
              onClick={() => {
                void cancelOnServer().then((ok) => {
                  if (!ok) setCancelError("Couldn't cancel. The server may still start it.");
                });
              }}
              className="inline-flex items-center rounded-md border border-gray-700 px-2.5 py-1 text-xs text-gray-300 hover:bg-gray-800 disabled:opacity-60"
            >
              Cancel
            </button>
            {error && (
              <p data-testid="session-forward-error" className="w-full text-xs text-red-300">
                {error}
              </p>
            )}
            {cancelError && (
              <p data-testid="session-forward-cancel-error" className="w-full text-xs text-red-300">
                {cancelError}
              </p>
            )}
          </div>
        ) : (
          <>
            <label className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="text-[10px] uppercase tracking-wide text-amber-200/60">
                Automation
              </span>
              <select
                data-testid="session-forward-mode"
                value={mode}
                onChange={(event) => setMode(parseSessionForwardMode(event.target.value))}
                className="min-w-0 max-w-full rounded-md border border-gray-700 bg-gray-900 px-2 py-1.5 text-sm text-gray-100"
              >
                {modeOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
              <span className="text-[11px] text-gray-500">{selected?.description}</span>
            </label>
            <label className="flex min-w-0 flex-col gap-1">
              <span className="text-[10px] uppercase tracking-wide text-amber-200/60">Runs on</span>
              {targets.options.length > 1 ? (
                <select
                  data-testid="session-forward-target"
                  value={target}
                  onChange={(event) =>
                    setChosenTarget({
                      key: identity,
                      target: event.target.value as SessionForwardTarget,
                    })
                  }
                  className="min-w-0 max-w-full rounded-md border border-gray-700 bg-gray-900 px-2 py-1.5 text-sm text-gray-100"
                >
                  {targets.options.map((option) => (
                    <option key={option} value={option}>
                      {sessionForwardTargetLabel(option, localServer, linked)}
                    </option>
                  ))}
                </select>
              ) : (
                <span data-testid="session-forward-target" className="py-1.5 text-sm text-gray-300">
                  {targets.unavailable
                    ? 'Unavailable'
                    : sessionForwardTargetText(
                        target,
                        forward.cardId,
                        epicRunTarget,
                        localServer,
                        linked,
                      )}
                </span>
              )}
            </label>
            <button
              type="button"
              data-testid="session-forward"
              disabled={pending || checking || !hydrated || !!targets.unavailable}
              onClick={() => void start()}
              className="inline-flex items-center gap-1.5 self-start rounded-md border border-amber-700/50 bg-amber-900/40 px-2.5 py-1.5 text-xs font-medium text-amber-100 transition-colors hover:bg-amber-800/60 disabled:opacity-60"
            >
              <ArrowRight size={12} />
              {pending ? 'Starting…' : 'Session forward'}
            </button>
            <button
              type="button"
              data-testid="session-forward-dismiss"
              disabled={pending || !hydrated}
              onClick={dismiss}
              className="inline-flex items-center gap-1.5 self-start rounded-md border border-gray-700 px-2.5 py-1.5 text-xs font-medium text-gray-400 transition-colors hover:bg-gray-800 hover:text-gray-200 disabled:opacity-60"
            >
              <X size={12} />
              Dismiss
            </button>
            {targets.unavailable && (
              <p data-testid="session-forward-unavailable" className="w-full text-xs text-gray-400">
                {targets.unavailable}
              </p>
            )}
            {error && (
              <p data-testid="session-forward-error" className="w-full text-xs text-red-300">
                {error}
              </p>
            )}
            {cancelError && (
              <p data-testid="session-forward-cancel-error" className="w-full text-xs text-red-300">
                {cancelError}
              </p>
            )}
          </>
        )}
      </div>
    </div>
  );
}

const Card = memo(SessionForwardCard);
export default Card;

type CardProps = Parameters<typeof SessionForwardCard>[0];

/**
 * The card's place in its message. While the card is open and the chat has a
 * dock, it is pinned to the end of the chat and this renders nothing; once it
 * is launched or dismissed it renders here, in the message that proposed it.
 * A streaming message keeps its card inline: it is already at the bottom.
 */
export const SessionForwardSlot = memo(function SessionForwardSlot(props: CardProps) {
  const inline = useContext(SessionForwardInlineContext);
  return inline ? <SessionForwardInlineStart {...props} /> : <SessionForwardSlotCard {...props} />;
});

const SessionForwardSlotCard = memo(function SessionForwardSlotCard(props: CardProps) {
  const { forward, sessionId, messageId, streaming } = props;
  const occurrence = props.occurrence ?? 0;
  const docked = useContext(SessionForwardDockContext);
  const { storageKey, identity } = useMemo(
    () => cardKeys(sessionId, messageId, forward.forwardId, occurrence),
    [sessionId, messageId, forward.forwardId, occurrence],
  );
  const entry = useForwardEntry(identity);
  const serverDismissed = orchestrateLaunch.useDismissed(
    sessionForwardDispatchKey({ sessionId, messageId, forwardId: forward.forwardId, occurrence }),
  );
  useEffect(() => {
    orchestrateLaunch.ensureLoaded(sessionId);
  }, [sessionId]);
  const resolved =
    entry?.status === 'done' ||
    entry?.status === 'dismissed' ||
    (entry?.status !== 'pending' && (serverDismissed || readSavedState(storageKey) !== null));
  // A refused card has nothing to press, so it stays in its message.
  const pin =
    docked && !streaming && !resolved && !forward.refusedReason && !!sessionId && messageId != null;

  useEffect(() => {
    if (pin && sessionId && messageId != null) {
      forwardDock.pin({ identity, chatSessionId: sessionId, messageId, forward, occurrence });
    } else if (resolved) {
      forwardDock.unpin(identity);
    }
  }, [pin, resolved, identity, sessionId, messageId, forward, occurrence]);

  return pin ? null : <Card {...props} />;
});

/** Leaves the dock on its own once resolved, even if its message is not mounted. */
function DockedCard({ identity, ...props }: CardProps & { identity: string }) {
  const entry = useForwardEntry(identity);
  const serverDismissed = orchestrateLaunch.useDismissed(
    sessionForwardDispatchKey({
      sessionId: props.sessionId,
      messageId: props.messageId,
      forwardId: props.forward.forwardId,
      occurrence: props.occurrence ?? 0,
    }),
  );
  const resolved =
    entry?.status === 'done' ||
    entry?.status === 'dismissed' ||
    (entry?.status !== 'pending' && serverDismissed);
  // A card can be pinned from a message whose row never mounted, so its slot
  // never asked for the chat's launch state.
  useEffect(() => {
    orchestrateLaunch.ensureLoaded(props.sessionId);
  }, [props.sessionId]);
  useEffect(() => {
    if (resolved) forwardDock.unpin(identity);
  }, [resolved, identity]);
  return <Card {...props} />;
}

/** Open cards for one chat, rendered after its last message. */
export function SessionForwardDock({
  chatSessionId,
  agents,
  projects,
  onOpenSession,
}: {
  chatSessionId: string | null | undefined;
  agents?: any[];
  projects?: any[];
  onOpenSession?: (agentId: string, sessionId: string) => void;
}) {
  const snapshot = useSyncExternalStore(forwardDock.subscribe, forwardDock.snapshot);
  const pinned = useMemo(
    () => dockedForwardsFor(snapshot, chatSessionId),
    [snapshot, chatSessionId],
  );
  if (pinned.length === 0) return null;
  return (
    <div data-testid="session-forward-dock">
      {pinned.map((entry) => (
        <DockedCard
          key={entry.identity}
          identity={entry.identity}
          forward={entry.forward}
          occurrence={entry.occurrence}
          sessionId={entry.chatSessionId}
          messageId={entry.messageId}
          agents={agents}
          projects={projects}
          onOpenSession={onOpenSession}
        />
      ))}
    </div>
  );
}

/**
 * The Start action a forward offers in Channels: the `inlineAction` the
 * server put on a hub channel's `session_forward` event, or the same action
 * built from the forward when it came from the message text.
 */
export function inlineStartActionFor(
  forward: ExtractedForward,
  project?: { mode?: string | null; defaultSessionMode?: unknown } | null,
): HubRelayStartAction {
  // A block that named no mode starts at the project default, whatever the
  // server put on the carried action before the project was known.
  if (forward.modeDefaulted && project) {
    return hubRelayStartAction({
      forwardId: forward.forwardId,
      projectId: forward.projectId,
      agentId: forward.agentId,
      name: forward.name,
      summary: forward.summary,
      mode: forwardSuggestedMode(forward, project),
    });
  }
  const carried = (forward as ExtractedForward & { inlineAction?: unknown }).inlineAction as
    | Partial<HubRelayStartAction>
    | undefined;
  if (
    carried &&
    carried.kind === 'hub_relay_start' &&
    typeof carried.label === 'string' &&
    carried.label.trim()
  ) {
    return {
      kind: 'hub_relay_start',
      forwardId: carried.forwardId || forward.forwardId,
      projectId: carried.projectId || forward.projectId,
      agentId: carried.agentId || forward.agentId,
      name: carried.name || forward.name,
      summary: typeof carried.summary === 'string' ? carried.summary : forward.summary,
      mode: (carried.mode as HubRelayStartAction['mode']) || forward.mode,
      label: carried.label,
    };
  }
  return hubRelayStartAction({
    forwardId: forward.forwardId,
    projectId: forward.projectId,
    agentId: forward.agentId,
    name: forward.name,
    summary: forward.summary,
    mode: forward.mode,
  });
}

/**
 * Channels' build confirm: one Start button with the summary as its caption.
 * Same dispatch as the Session forward card, so pressing it here or the card
 * in Full Hub starts one session between them.
 */
export function SessionForwardInlineStart(props: CardProps) {
  const { forward, occurrence = 0, sessionId, messageId, agents, projects, onOpenSession } = props;
  const dispatch = useSessionForwardDispatch({
    forward,
    occurrence,
    sessionId,
    messageId,
    agents,
    projects,
    streaming: props.streaming,
  });
  useEffect(() => {
    orchestrateLaunch.ensureLoaded(sessionId);
  }, [sessionId]);
  const targetProject = (projects || []).find((project: any) => project?.id === dispatch.projectId);
  const action = inlineStartActionFor(forward, targetProject);
  const allowed = sessionForwardModesFor(
    targetProject ? isWorkflowProject(targetProject) : null,
    forwardSuggestedMode(forward, targetProject),
  );
  const mode = initialSessionForwardMode(allowed, parseSessionForwardMode(action.mode));
  const { record, dismissed, pending, hydrated, error } = dispatch;
  const unavailable = dispatch.refusedReason
    ? `Can't be started: ${dispatch.refusedReason}`
    : dispatch.targets.unavailable;

  return (
    <div
      className="my-1.5 flex flex-wrap items-center gap-2"
      data-testid="session-forward-inline"
      data-dispatch-key={dispatch.dispatchKey ?? ''}
    >
      {dismissed ? (
        <span className="text-[12px] italic text-gray-500">Not started.</span>
      ) : record ? (
        <>
          <span className="text-[12px] text-gray-400">
            Started {record.name} ({sessionForwardModeLabel(record.mode)}).
          </span>
          {typeof onOpenSession === 'function' && (
            <button
              type="button"
              data-testid="session-forward-inline-open"
              onClick={() => onOpenSession(record.agentId, record.sessionId)}
              className="inline-flex items-center gap-1 text-[12px] font-medium text-sky-300 hover:text-sky-200 hover:underline"
            >
              <ExternalLink size={12} />
              Open session
            </button>
          )}
        </>
      ) : (
        <>
          <button
            type="button"
            data-testid="session-forward-inline-start"
            disabled={pending || dispatch.checking || !hydrated || !!unavailable}
            title={unavailable}
            onClick={() => void dispatch.start({ mode })}
            className="inline-flex items-center gap-1.5 rounded-md bg-sky-700 px-2.5 py-1 text-[12px] font-medium text-white hover:bg-sky-600 disabled:opacity-60"
          >
            <ArrowRight size={12} />
            {pending ? 'Starting…' : action.label}
          </button>
          {(unavailable || action.summary) && (
            <span
              className="min-w-0 flex-1 truncate text-[12px] text-gray-400"
              title={unavailable || action.summary}
            >
              {unavailable || action.summary}
            </span>
          )}
        </>
      )}
      {error && !record && <span className="w-full text-[12px] text-red-300">{error}</span>}
    </div>
  );
}

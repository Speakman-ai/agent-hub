import { hubRelayStartAction, type HubRelayStartAction } from '@shared/utils/hubRelay';
import {
  autoStartForwardMode,
  autoStartModeLabel,
  forwardCardMode,
  startedForwardMode,
} from '@shared/utils/orchestrateForwardMode';
import { sessionForwardDispatchKey } from '@shared/utils/sessionForwardDispatchKey';
import { forwardWaitingLabel } from '@shared/utils/orchestrateLaunchClient';
import React, {
  createContext,
  memo,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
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
import { colors } from '../theme/colors';
import { createSessionForwardStore } from '@shared/utils/sessionForwardStore';
import {
  DISMISSED_FORWARD_VALUE,
  createSessionForwardDock,
  dockedForwardsFor,
  parseSavedForwardState,
} from '@shared/utils/sessionForwardDock';
import { api } from '../utils/api';
import { getAuthRecord } from '../utils/auth';
import { getServerBaseUrl } from '../utils/config';
import { isWorkflowProject } from '../utils/project-mode';
import { eventsToBlocks } from '../utils/sessionTailBlocks';
import { hubRelayStartActionOf } from '../utils/channelsShell';
import { messageMayHoldForward } from '@shared/utils/userInputRequest';
import {
  orchestrateLaunch,
  useOrchestrateSessionActive,
} from '../context/orchestrateLaunchSettings';
import {
  sessionForwardTargetText,
  sessionForwardTargets,
} from '@shared/utils/sessionForwardTarget';

const mobileTargets = sessionForwardTargets({
  machineId: null,
  projectLinked: null,
  sourceMachineId: null,
});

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

async function readSavedState(key: string | null): Promise<'dismissed' | 'forwarded' | null> {
  if (!key) return null;
  try {
    return parseSavedForwardState(await AsyncStorage.getItem(key));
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
  return `${getServerBaseUrl() ?? ''}|${getAuthRecord()?.user?.id ?? ''}`;
}

async function readForwardRecord(key: string | null): Promise<ForwardRecord | null> {
  if (!key) return null;
  try {
    const raw = await AsyncStorage.getItem(key);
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

/**
 * Start the session a forward proposes, once. The claim is in the module
 * store, so a remounted card (or the Channels Start for the same event) sees a
 * dispatch that is still in flight and cannot start a second one. The server
 * starts at most one session per dispatch key for this user, so another tab or
 * device pressing the same card gets the same session.
 */
async function dispatchForward(args: {
  identity: string;
  storageKey: string | null;
  forward: ExtractedForward;
  sessionId?: string | null;
  messageId?: string | number | null;
  occurrence: number;
  projectId: string;
  agentId: string;
  mode: SessionForwardMode;
  modeChosen: boolean;
}): Promise<boolean> {
  const { identity, storageKey, forward, sessionId, messageId, occurrence } = args;
  if (!forwardStore.claim(identity)) return false;
  try {
    const idempotencyKey = sessionForwardDispatchKey({
      sessionId,
      messageId,
      forwardId: forward.forwardId,
      occurrence,
    });
    const request = {
      prompt: forward.prompt,
      agentId: args.agentId,
      name: forward.name,
      mode: args.mode,
      ...(args.modeChosen ? { modeChosen: true } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
    };
    const started = sessionId
      ? await api.dispatchSession(args.projectId, request, { parentSessionId: sessionId })
      : await api.dispatchSession(args.projectId, request);
    const next: ForwardRecord = {
      sessionId: started.sessionId,
      agentId: started.agentId || args.agentId,
      name: started.name || forward.name,
      mode: startedForwardMode(started.mode, args.mode),
    };
    try {
      if (storageKey) await AsyncStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      /* the card still shows forwarded for this visit */
    }
    forwardStore.succeed(identity, next);
    return true;
  } catch (err) {
    forwardStore.fail(identity, err instanceof Error ? err.message : 'Could not start the session');
    return false;
  }
}

/**
 * Where one forward stands for this user: its saved record, whether it was
 * started (here, on another device, or by the server's auto start) or
 * dismissed (here, saved on this phone, or on another device per the
 * server). The Session forward card and the Channels compact Start both read
 * it, so the two surfaces always agree on the same event.
 */
function useForwardDispatchState({
  identity,
  storageKey,
  dispatchKey,
  forward,
  agentId,
}: {
  identity: string;
  storageKey: string | null;
  dispatchKey: string | null;
  forward: ExtractedForward;
  agentId: string;
}) {
  // The saved record for one identity. Until it matches the current forward,
  // it may already be forwarded, so starting it stays disabled.
  const [loaded, setLoaded] = useState<{
    key: string;
    record: ForwardRecord | null;
    dismissed: boolean;
  } | null>(null);
  useEffect(() => {
    let cancelled = false;
    void Promise.all([readForwardRecord(storageKey), readSavedState(storageKey)]).then(
      ([saved, state]) => {
        if (!cancelled)
          setLoaded({ key: identity, record: saved, dismissed: state === 'dismissed' });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [identity, storageKey]);
  const hydrated = loaded?.key === identity;
  const entry = useForwardEntry(identity);
  const pending = entry?.status === 'pending';
  const error = entry?.status === 'failed' ? entry.message : null;
  const record =
    entry?.status === 'done' ? entry.record : hydrated ? (loaded?.record ?? null) : null;
  const serverStarted = orchestrateLaunch.useStarted(dispatchKey);
  // Dismissed on another device, whose saved state this one cannot see.
  const serverDismissed = orchestrateLaunch.useDismissed(dispatchKey);
  const dismissed =
    !record &&
    (entry?.status === 'dismissed' || serverDismissed || (hydrated && !!loaded?.dismissed));
  useEffect(() => {
    if (!serverStarted || !hydrated || record || pending) return;
    const next: ForwardRecord = {
      sessionId: serverStarted.sessionId,
      agentId: serverStarted.agentId || agentId,
      name: serverStarted.name || forward.name,
      mode: parseSessionForwardMode(serverStarted.mode),
    };
    if (storageKey) {
      AsyncStorage.setItem(storageKey, JSON.stringify(next)).catch(() => {
        /* the card still shows forwarded for this visit */
      });
    }
    forwardStore.succeed(identity, next);
  }, [serverStarted, hydrated, record, pending, storageKey, identity, forward, agentId]);
  return { hydrated, record, dismissed, pending, error };
}

/**
 * Same confirm card as the web client. The dropdown is the four ship levels;
 * Session forward is what actually starts the session.
 */
export default function SessionForwardCard({
  forward,
  occurrence = 0,
  sessionId,
  messageId,
  agents,
  projects,
  streaming,
  onOpenSession,
}: {
  forward: ExtractedForward;
  /** The message is still streaming, so a card read from its text is unchecked. */
  streaming?: boolean;
  /** Position among cards with this id in the same message. */
  occurrence?: number;
  /** Chat session and message the card was posted in. */
  sessionId?: string | null;
  messageId?: string | number | null;
  agents?: any[];
  projects?: any[];
  onOpenSession?: (agentId: string, sessionId: string) => void;
}) {
  const checking = !!streaming && !!forward.unchecked;
  const chatProjectId = useContext(SessionForwardChatProjectContext);
  const { projectId, agentId: targetAgentId } = resolveForwardTarget(forward, {
    chatProjectId,
    projects,
    agents,
  });
  const targetProject = (projects || []).find((project: any) => project?.id === projectId);
  const suggestedMode = forwardSuggestedMode(forward, targetProject);
  const allowedModes = sessionForwardModesFor(
    targetProject ? isWorkflowProject(targetProject) : null,
    suggestedMode,
  );
  const modeOptions = SESSION_FORWARD_MODE_OPTIONS.filter((option) =>
    allowedModes.includes(option.value),
  );
  const { storageKey, identity } = useMemo(
    () => cardKeys(sessionId, messageId, forward.forwardId, occurrence),
    [sessionId, messageId, forward.forwardId, occurrence],
  );
  const [chosen, setChosen] = useState<{ key: string; mode: SessionForwardMode } | null>(null);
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
  const [menuOpen, setMenuOpen] = useState(false);
  const selected = modeOptions.find((option) => option.value === mode) ?? modeOptions[0];
  const dispatchKey = useMemo(
    () =>
      sessionForwardDispatchKey({ sessionId, messageId, forwardId: forward.forwardId, occurrence }),
    [sessionId, messageId, forward.forwardId, occurrence],
  );
  const { hydrated, record, dismissed, pending, error } = useForwardDispatchState({
    identity,
    storageKey,
    dispatchKey,
    forward,
    agentId: targetAgentId,
  });
  // The server runs the countdown and starts the card; the card shows it.
  const deadline = orchestrateLaunch.useDeadline(dispatchKey);
  // Set while the server retries a card it could not start yet (no free epic slot).
  const waitingReason = orchestrateLaunch.useWaiting(dispatchKey);
  const serverCancelled = orchestrateLaunch.useCancelled(dispatchKey);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const toAgent = (agents || []).find(
    (agent: any) => agent?.id === (record?.agentId || targetAgentId),
  );
  const toName = toAgent?.name || record?.agentId || targetAgentId;

  const start = async (modeOverride?: SessionForwardMode): Promise<boolean> => {
    if (!hydrated || record || dismissed || forward.refusedReason || checking) return false;
    // Only a pick on the card overrides an epic worker's level on the server.
    return dispatchForward({
      identity,
      storageKey,
      forward,
      sessionId,
      messageId,
      occurrence,
      projectId,
      agentId: targetAgentId,
      mode: modeOverride ?? mode,
      modeChosen: !modeOverride && chosenMode != null,
    });
  };
  const counting =
    deadline != null && orchestrating && hydrated && !record && !dismissed && !serverCancelled;
  useEffect(() => {
    if (!counting) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 250);
    return () => clearInterval(timer);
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
    forwardStore.dismiss(identity);
    if (storageKey) {
      AsyncStorage.setItem(storageKey, DISMISSED_FORWARD_VALUE).catch(() => {
        /* the card still closes for this visit */
      });
    }
  };

  return (
    <View style={styles.card} testID="session-forward-card">
      <View style={styles.header}>
        <Text style={styles.kicker}>SESSION FORWARD</Text>
        <Text style={styles.title} numberOfLines={1}>
          {forward.name}
        </Text>
      </View>
      <Text style={styles.section}>What it will do</Text>
      <Text testID="session-forward-summary" style={styles.summary}>
        {forward.summary}
      </Text>
      <Text style={styles.forLine}>For {toName}</Text>
      {dismissed ? (
        <View style={styles.footer}>
          <Text testID="session-forward-dismissed" style={styles.note}>
            Dismissed. Nothing was started.
          </Text>
        </View>
      ) : record ? (
        <View style={styles.footer}>
          <Text style={styles.note}>Forwarded as {sessionForwardModeLabel(record.mode)}.</Text>
          {typeof onOpenSession === 'function' ? (
            <Pressable
              testID="session-forward-open"
              accessibilityRole="button"
              onPress={() => onOpenSession(record.agentId, record.sessionId)}
              style={styles.button}
            >
              <Text style={styles.buttonText}>Open session</Text>
            </Pressable>
          ) : null}
        </View>
      ) : forward.refusedReason ? (
        <View style={styles.footer}>
          <Text testID="session-forward-refused" style={styles.note}>
            Can&apos;t be started: {forward.refusedReason}
          </Text>
          <Pressable
            testID="session-forward"
            accessibilityRole="button"
            accessibilityLabel="Session forward"
            disabled
            style={[styles.secondaryButton, styles.inlineButtonBusy]}
          >
            <Text style={styles.secondaryButtonText}>Session forward</Text>
          </Pressable>
        </View>
      ) : counting ? (
        <View style={styles.footer}>
          {waitingReason ? (
            <Text testID="session-forward-waiting" style={styles.countdown}>
              {forwardWaitingLabel(waitingReason)}
            </Text>
          ) : (
            <Text testID="session-forward-countdown" style={styles.countdown}>
              {remaining > 0
                ? `Starting in ${remaining}s as ${autoStartModeLabel(sessionForwardModeLabel(autoStartMode), epicMode)}`
                : 'Starting…'}
            </Text>
          )}
          <View style={styles.countdownActions}>
            {waitingReason ? null : (
              <Pressable
                testID="session-forward-start-now"
                accessibilityRole="button"
                accessibilityLabel="Start"
                disabled={pending || cancelling}
                onPress={() => void start(autoStartMode)}
                style={styles.button}
              >
                <Text style={styles.buttonText}>Start</Text>
              </Pressable>
            )}
            <Pressable
              testID="session-forward-cancel-auto"
              accessibilityRole="button"
              accessibilityLabel="Cancel"
              disabled={pending || cancelling}
              onPress={() => {
                void cancelOnServer().then((ok) => {
                  if (!ok) setCancelError("Couldn't cancel. The server may still start it.");
                });
              }}
              style={styles.cancel}
            >
              <Text style={styles.cancelText}>Cancel</Text>
            </Pressable>
          </View>
          {error ? (
            <Text testID="session-forward-error" style={styles.error}>
              {error}
            </Text>
          ) : null}
          {cancelError ? (
            <Text testID="session-forward-cancel-error" style={styles.error}>
              {cancelError}
            </Text>
          ) : null}
        </View>
      ) : (
        <View style={styles.footer}>
          <Text style={styles.section}>Automation</Text>
          <Pressable
            testID="session-forward-mode"
            accessibilityRole="button"
            accessibilityLabel="Automation"
            onPress={() => setMenuOpen((open) => !open)}
            style={styles.select}
          >
            <Text style={styles.selectText}>{selected?.label}</Text>
          </Pressable>
          {menuOpen
            ? modeOptions.map((option) => (
                <Pressable
                  key={option.value}
                  testID={`session-forward-mode-${option.value}`}
                  accessibilityRole="button"
                  onPress={() => {
                    setMode(option.value);
                    setMenuOpen(false);
                  }}
                  style={styles.option}
                >
                  <Text style={styles.optionText}>{option.label}</Text>
                  <Text style={styles.optionHint}>{option.description}</Text>
                </Pressable>
              ))
            : null}
          {!menuOpen ? <Text style={styles.note}>{selected?.description}</Text> : null}
          <Text style={styles.section}>Runs on</Text>
          {/* A phone cannot run a local session: Cloud, or the epic's target for a card. */}
          <Text testID="session-forward-target" style={styles.note}>
            {sessionForwardTargetText(mobileTargets.defaultTarget, forward.cardId, epicRunTarget)}
          </Text>
          <Pressable
            testID="session-forward"
            accessibilityRole="button"
            accessibilityLabel="Session forward"
            disabled={pending || checking || !hydrated}
            onPress={() => void start()}
            style={styles.button}
          >
            <Text style={styles.buttonText}>{pending ? 'Starting…' : 'Session forward'}</Text>
          </Pressable>
          <Pressable
            testID="session-forward-dismiss"
            accessibilityRole="button"
            accessibilityLabel="Dismiss"
            disabled={pending || !hydrated}
            onPress={dismiss}
            style={styles.secondaryButton}
          >
            <Text style={styles.secondaryButtonText}>Dismiss</Text>
          </Pressable>
          {error ? (
            <Text testID="session-forward-error" style={styles.error}>
              {error}
            </Text>
          ) : null}
          {cancelError ? (
            <Text testID="session-forward-cancel-error" style={styles.error}>
              {cancelError}
            </Text>
          ) : null}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  dock: { paddingHorizontal: 12 },
  card: {
    marginVertical: 8,
    borderWidth: 1,
    borderColor: 'rgba(180, 83, 9, 0.4)',
    borderRadius: 12,
    backgroundColor: colors.amber900_40,
    overflow: 'hidden',
  },
  header: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: 'rgba(180, 83, 9, 0.35)',
    gap: 2,
  },
  kicker: { color: colors.amber400, fontSize: 11, fontWeight: '700', letterSpacing: 0.6 },
  title: { color: colors.white, fontSize: 14, fontWeight: '600' },
  section: {
    marginTop: 8,
    marginHorizontal: 12,
    color: colors.amber400,
    fontSize: 10,
    fontWeight: '600',
    letterSpacing: 0.6,
  },
  summary: { marginHorizontal: 12, marginTop: 4, color: colors.gray200, fontSize: 14 },
  forLine: { marginHorizontal: 12, marginTop: 6, color: colors.gray400, fontSize: 12 },
  footer: { paddingHorizontal: 12, paddingBottom: 12, gap: 6 },
  select: {
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    backgroundColor: colors.gray900,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  selectText: { color: colors.gray100, fontSize: 14 },
  option: {
    paddingVertical: 6,
    paddingHorizontal: 8,
    borderRadius: 8,
    backgroundColor: colors.gray900,
  },
  optionText: { color: colors.gray100, fontSize: 14 },
  optionHint: { color: colors.gray400, fontSize: 11, marginTop: 2 },
  note: { color: colors.gray400, fontSize: 11 },
  button: {
    alignSelf: 'flex-start',
    borderWidth: 1,
    borderColor: 'rgba(180, 83, 9, 0.5)',
    borderRadius: 8,
    backgroundColor: 'rgba(120, 53, 15, 0.45)',
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  buttonText: { color: colors.amber400, fontSize: 13, fontWeight: '600' },
  secondaryButton: {
    alignSelf: 'flex-start',
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  secondaryButtonText: { color: colors.gray400, fontSize: 13, fontWeight: '600' },
  error: { color: colors.red400, fontSize: 12 },
  countdown: { color: colors.amber400, fontSize: 13 },
  countdownActions: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  cancel: {
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  cancelText: { color: colors.gray300, fontSize: 13 },
  inline: { marginHorizontal: 16, marginBottom: 8, gap: 6, alignItems: 'flex-start' },
  inlineCaption: { color: colors.gray400, fontSize: 12 },
  inlineButton: {
    backgroundColor: colors.blue600,
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 7,
  },
  inlineButtonBusy: { opacity: 0.5 },
  inlineButtonText: { color: colors.white, fontSize: 13, fontWeight: '600' },
  inlineStarted: { color: colors.gray400, fontSize: 12 },
  inlineLink: { color: colors.blue400, fontWeight: '600' },
});

type CardProps = Parameters<typeof SessionForwardCard>[0];

/**
 * True inside the Channels shell: a forward carrying a hub relay Start action
 * renders as one compact button instead of the Session forward card.
 */
export const SessionForwardInlineContext = createContext(false);

/**
 * The compact Start for a hub channel's forward event (`inlineAction`). It
 * shares the card's store, saved record and dispatch key, so pressing it and
 * pressing the Full Hub card for the same event start one session.
 */
export function SessionForwardInlineStart({
  forward,
  action,
  occurrence = 0,
  sessionId,
  messageId,
  agents,
  projects,
  streaming,
  onOpenSession,
}: CardProps & { action: HubRelayStartAction }) {
  const blocked = !!forward.refusedReason || (!!streaming && !!forward.unchecked);
  const caption = forward.refusedReason
    ? `Can't be started: ${forward.refusedReason}`
    : action.summary;
  const chatProjectId = useContext(SessionForwardChatProjectContext);
  const { projectId, agentId } = resolveForwardTarget(forward, {
    chatProjectId,
    projects,
    agents,
  });
  const targetProject = (projects || []).find((project: any) => project?.id === projectId);
  const suggestedMode = forwardSuggestedMode(forward, targetProject);
  const mode = initialSessionForwardMode(
    sessionForwardModesFor(targetProject ? isWorkflowProject(targetProject) : null, suggestedMode),
    suggestedMode,
  );
  // A block that named no mode starts at the project default, so its button
  // says so instead of the level the server guessed before the project was known.
  const label =
    forward.modeDefaulted && targetProject
      ? hubRelayStartAction({ ...forward, projectId: forward.projectId || projectId, mode }).label
      : action.label;
  const { storageKey, identity } = useMemo(
    () => cardKeys(sessionId, messageId, forward.forwardId, occurrence),
    [sessionId, messageId, forward.forwardId, occurrence],
  );
  const dispatchKey = sessionForwardDispatchKey({
    sessionId,
    messageId,
    forwardId: forward.forwardId,
    occurrence,
  });
  // The same state the Session forward card reads: started or dismissed on
  // either surface, this phone or another device.
  const { hydrated, record, dismissed, pending, error } = useForwardDispatchState({
    identity,
    storageKey,
    dispatchKey,
    forward,
    agentId,
  });
  useEffect(() => {
    if (sessionId) orchestrateLaunch.ensureLoaded(sessionId);
  }, [sessionId]);

  if (record) {
    return (
      <Pressable
        testID="session-forward-inline-open"
        accessibilityRole="link"
        accessibilityLabel={`Open ${record.name}`}
        onPress={() => onOpenSession?.(record.agentId, record.sessionId)}
        style={styles.inline}
      >
        <Text style={styles.inlineStarted} numberOfLines={1}>
          Started: <Text style={styles.inlineLink}>{record.name}</Text>
        </Text>
      </Pressable>
    );
  }
  if (dismissed) {
    return (
      <View testID="session-forward-inline" style={styles.inline}>
        <Text testID="session-forward-inline-dismissed" style={styles.inlineStarted}>
          Dismissed. Nothing was started.
        </Text>
      </View>
    );
  }
  return (
    <View testID="session-forward-inline" style={styles.inline}>
      {caption ? (
        <Text testID="session-forward-inline-caption" style={styles.inlineCaption}>
          {caption}
        </Text>
      ) : null}
      <Pressable
        testID="session-forward-inline-start"
        accessibilityRole="button"
        accessibilityLabel={label}
        disabled={!hydrated || pending || blocked}
        onPress={() =>
          dispatchForward({
            identity,
            storageKey,
            forward,
            sessionId,
            messageId,
            occurrence,
            projectId,
            agentId,
            mode,
            modeChosen: false,
          })
        }
        style={[styles.inlineButton, (!hydrated || pending || blocked) && styles.inlineButtonBusy]}
      >
        <Text style={styles.inlineButtonText}>{pending ? 'Starting…' : label}</Text>
      </Pressable>
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  );
}

/**
 * The card's place in its message. While the card is open and the chat has a
 * dock, it is pinned to the end of the chat and this renders nothing; once it
 * is launched or dismissed it renders here, in the message that proposed it.
 * A streaming message keeps its card inline: it is already at the bottom.
 * In Channels, a forward carrying a hub relay Start renders as that compact button instead.
 */
export const SessionForwardSlot = memo(function SessionForwardSlot(props: CardProps) {
  const inline = useContext(SessionForwardInlineContext);
  const action = inline ? hubRelayStartActionOf(props.forward) : null;
  return action ? (
    <SessionForwardInlineStart {...props} action={action} />
  ) : (
    <SessionForwardCardSlot {...props} />
  );
});

const SessionForwardCardSlot = memo(function SessionForwardCardSlot(props: CardProps) {
  const { forward, sessionId, messageId, streaming } = props;
  const occurrence = props.occurrence ?? 0;
  const docked = useContext(SessionForwardDockContext);
  const { storageKey, identity } = useMemo(
    () => cardKeys(sessionId, messageId, forward.forwardId, occurrence),
    [sessionId, messageId, forward.forwardId, occurrence],
  );
  const entry = useForwardEntry(identity);
  const [saved, setSaved] = useState<{
    key: string;
    state: 'dismissed' | 'forwarded' | null;
  } | null>(null);
  useEffect(() => {
    let cancelled = false;
    void readSavedState(storageKey).then((state) => {
      if (!cancelled) setSaved({ key: identity, state });
    });
    return () => {
      cancelled = true;
    };
  }, [identity, storageKey]);
  const hydrated = saved?.key === identity;
  const serverDismissed = orchestrateLaunch.useDismissed(
    sessionForwardDispatchKey({ sessionId, messageId, forwardId: forward.forwardId, occurrence }),
  );
  useEffect(() => {
    orchestrateLaunch.ensureLoaded(sessionId);
  }, [sessionId]);
  const resolved =
    entry?.status === 'done' ||
    entry?.status === 'dismissed' ||
    (entry?.status !== 'pending' && (serverDismissed || (hydrated && saved?.state != null)));
  // A refused card has nothing to press, so it stays in its message.
  const dockable =
    docked && !streaming && !forward.refusedReason && !!sessionId && messageId != null;
  const pin = dockable && hydrated && !resolved;

  useEffect(() => {
    if (pin && sessionId && messageId != null) {
      forwardDock.pin({ identity, chatSessionId: sessionId, messageId, forward, occurrence });
    } else if (resolved) {
      forwardDock.unpin(identity);
    }
  }, [pin, resolved, identity, sessionId, messageId, forward, occurrence]);

  // Until the saved state is read, a dockable card could be either; show nothing.
  if (dockable && !resolved && !hydrated) return null;
  return pin ? null : <SessionForwardCard {...props} />;
});

/** Leaves the dock on its own once resolved, even if its row is virtualized away. */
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
  return <SessionForwardCard {...props} />;
}

/** Pinned cards for one chat; the chat adds a list row only when there are some. */
export function useDockedForwards(chatSessionId: string | null | undefined) {
  const snapshot = useSyncExternalStore(forwardDock.subscribe, forwardDock.snapshot);
  return useMemo(() => dockedForwardsFor(snapshot, chatSessionId), [snapshot, chatSessionId]);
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
  const pinned = useDockedForwards(chatSessionId);
  if (pinned.length === 0) return null;
  return (
    <View testID="session-forward-dock" style={styles.dock}>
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
    </View>
  );
}

/**
 * Pin one message's open cards. False when its events could not be loaded,
 * so the caller knows the message still needs a check.
 */
async function pinOpenForwardsOf(
  message: any,
  eventsByMessage: Record<string, unknown>,
  loadEvents: (messageId: string) => Promise<unknown[] | null>,
): Promise<boolean> {
  const known = eventsByMessage[message.id];
  const events = Array.isArray(known) ? known : await loadEvents(String(message.id));
  if (!Array.isArray(events)) return false;
  const blocks = eventsToBlocks(events).filter((block: any) => block.kind === 'session_forward');
  for (const block of blocks) {
    const { type: _type, ...forward } = block.event as ExtractedForward & { type?: string };
    if (forward.refusedReason) continue;
    const occurrence = block.occurrence ?? 0;
    const { storageKey, identity } = cardKeys(
      message.session_id,
      message.id,
      forward.forwardId,
      occurrence,
    );
    const status = forwardStore.get(identity)?.status;
    if (status === 'done' || status === 'dismissed') continue;
    if (status !== 'pending' && (await readSavedState(storageKey)) !== null) continue;
    forwardDock.pin({
      identity,
      chatSessionId: message.session_id,
      messageId: message.id,
      forward,
      occurrence,
    });
  }
  return true;
}

export interface OpenForwardScanner {
  /**
   * Check every message not yet checked. Resolves to the ids whose events
   * could not be loaded; those stay unchecked and are tried on the next scan.
   */
  scan(messages: ReadonlyArray<any>, eventsByMessage: Record<string, unknown>): Promise<string[]>;
}

/**
 * Pins a chat's open cards from its loaded messages, without waiting for
 * their rows to mount. A long chat opens scrolled to the end, so the FlatList
 * may never render the row that proposed a card. Only rows stamped as holding
 * a forward have their events loaded. A message counts as checked only after
 * its check succeeds; one in flight is skipped, a failed one is retried.
 */
export function createOpenForwardScanner(
  loadEvents: (messageId: string) => Promise<unknown[] | null>,
): OpenForwardScanner {
  const checked = new Set<string>();
  // A scan that finds a message already in flight waits for that check, so
  // its failure is reported by whichever scan is still listening.
  const inFlight = new Map<string, Promise<boolean>>();
  return {
    async scan(messages, eventsByMessage) {
      const work: Array<Promise<string | null>> = [];
      for (const message of messages) {
        const id = message?.id == null ? '' : String(message.id);
        if (!id || checked.has(id)) continue;
        let check = inFlight.get(id);
        if (!check) {
          if (!message.session_id || !messageMayHoldForward(message)) {
            checked.add(id);
            continue;
          }
          check = pinOpenForwardsOf(message, eventsByMessage, loadEvents)
            .catch(() => false)
            .then((ok) => {
              inFlight.delete(id);
              if (ok) checked.add(id);
              return ok;
            });
          inFlight.set(id, check);
        }
        work.push(check.then((ok) => (ok ? null : id)));
      }
      const results = await Promise.all(work);
      return results.filter((id): id is string => id !== null);
    },
  };
}

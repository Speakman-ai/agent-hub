import React, { useRef, useEffect, useState, useCallback, useMemo } from 'react';
import {
  desktopRunComposerState,
  desktopRunMachineBoundReason,
  sessionTerminalAvailable,
} from '@shared/utils/desktopRunSession';
import { isSessionVisibleInOwnSidebar } from '@shared/utils/sessionSidebarOwnership';
import { runnerWorkspaceLabel } from '@shared/utils/desktopRunWorkspace';
import {
  View,
  Text,
  FlatList,
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  Alert,
  ActivityIndicator,
} from 'react-native';
import { liveNeedsInputKind } from '@shared/utils/sessionState';
import { MESSAGES_PAGE_SIZE } from '@shared/utils/messagePagination';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import { useApp } from '../context/AppContext';
import { colors } from '../theme/colors';
import ProjectViewTabs from '../components/ProjectViewTabs';
import TopBar from '../components/TopBar';
import ChatMessage from '../components/ChatMessage';
import StreamingMessage from '../components/StreamingMessage';
import ThinkingIndicator from '../components/ThinkingIndicator';
import MessageInput from '../components/MessageInput';
import AcceptanceCasesCard from '../components/AcceptanceCasesCard';
import SessionApprovalCard from '../components/SessionApprovalCard';
import ChromeConnectCard from '../components/ChromeConnectCard';
import QaSetupOffer from '../components/QaSetupOffer';
import SessionPollerBanner from '../components/SessionPollerBanner';
import SessionEngineModelSheet from '../components/SessionEngineModelSheet';
import AgentSwitcher from '../components/AgentSwitcher';
import DelegationPanel from '../components/DelegationPanel';
import SessionTail from '../components/SessionTail';
import {
  SessionForwardDock,
  SessionForwardDockContext,
  SessionForwardChatProjectContext,
  SessionForwardInlineContext,
  createOpenForwardScanner,
  useDockedForwards,
} from '../components/SessionForwardCard';
import ProactiveMessageItems from '../components/ProactiveMessageItems';
import { useChatAutoScroll } from '../hooks/useChatAutoScroll';
import {
  indexOfMessage,
  proactiveMetadataOf,
  visibleChannelMessages,
} from '../utils/channelsShell';
import { api } from '../utils/api';
import { mapRowsFromMessageEventsApi } from '../utils/sessionTailEventsLoad';
// FinalizeBar — single action row (Summary, View changes, Build, Finalize, Push).
import SessionActionsMenuSheet from '../components/SessionActionsMenuSheet';
import FinalizeBar from '../components/FinalizeBar';
import { FinalizeQaLiveBlock } from '../components/FinalizeQaRound';
import SessionBranchControl from '../components/SessionBranchControl';
import { OnDemandReviewAction, onDemandAskAgent } from '../components/OnDemandReview';
import { SessionMoveAction } from '../components/SessionMoveAction';
import SpawnedSessionsSheet from '../components/SpawnedSessionsSheet';
import SessionDesignFilesPanel from '../components/SessionDesignFilesPanel';
import SessionArtifactsPanel from '../components/SessionArtifactsPanel';
import SessionChatDraftsPanel from '../components/SessionChatDraftsPanel';
import SlackDrafts from '../components/SlackDrafts';
import SessionTimelinePanel from '../components/SessionTimelinePanel';
import MobileTerminalPane from '../components/MobileTerminalPane';
import MobileBrowserPane from '../components/MobileBrowserPane';
import { getAuthRecord } from '../utils/auth';
import { useEventsMissed } from '../hooks/useEventsMissed';
import { useHostedTerminal } from '../hooks/useHostedTerminal';
import { getApiBaseUrl } from '../utils/config';
import MobilePreviewPane from '../components/MobilePreviewPane';
import PreviewChatLayout from '../components/PreviewChatLayout';
import MobileContextUsagePanel from '../components/MobileContextUsagePanel';
import {
  ChevronDown,
  Files,
  Gauge,
  Globe,
  History,
  MessageCircleQuestion,
  Monitor,
  SquareTerminal,
} from 'lucide-react-native';
import SessionSideBarSheet from '../components/SessionSideBarSheet';
import { useFinalizeRunPoll } from '../hooks/useFinalizeRunPoll';
import { showsLiveFinalizeQa } from '@shared/utils/finalizeQaProgress';
import { useSessionCommittable } from '../hooks/useSessionCommittable';
import { isWorkflowProject } from '../utils/project-mode';
import ResolveSessionPrBanner from '../components/ResolveSessionPrBanner';
import { shouldShowViewChanges } from '../utils/sessionExtras';
import {
  inferPrUrlFromSessionTitle,
  isResolvePrSessionTitle,
  parseResolvePrNumberFromTitle,
} from '@shared/utils/sessionTitlePr';
import { resolveLiveStreamIdentity } from '@shared/utils/activeTaskSnapshot';
import { HUB_ASSISTANT_AGENT_ID } from '@shared/utils/hub';
import { isHubRelayWakeContent } from '@shared/utils/hubRelay';
import { latestSuggestedReplies } from '@shared/utils/suggestedReplies';
import WindowKeyboardAvoidingView from '../components/WindowKeyboardAvoidingView';
import { orchestrateComposerCopy } from '@shared/utils/orchestrateComposer';
import { orchestrateRailParentId } from '@shared/utils/orchestrateRail';
import { sessionPanelsBarChips, type SessionPanelKey } from '../utils/sessionPanelsBar';

const FORWARD_SCAN_RETRY_BASE_MS = 2_000;
const FORWARD_SCAN_RETRY_MAX_MS = 30_000;
const FORWARD_SCAN_MAX_RETRIES = 6;

export default function ChatScreen({
  embedded = false,
  simple = false,
  simpleServer = false,
  channels = false,
  actionsMenu = true,
  focusMessageId = null,
  focusRequest = 0,
  assistantName,
  composePrefix = '',
  emptyHint,
  onOpenSession,
  onOpenSpawnedSession,
}: {
  embedded?: boolean;
  /** Messaging shell: no finalize, timeline, progress, or status chrome. */
  simple?: boolean;
  /** The simple chat is the Server Agent, so sends stay on the Hub session. */
  simpleServer?: boolean;
  /**
   * The Channels shell: relay wake turns are hidden, forward events with a
   * hub relay action render as a compact Start, and nothing is docked.
   */
  channels?: boolean;
  /** Shows the Actions button and sheet. Channels turns it off. */
  actionsMenu?: boolean;
  /** Scroll to this message once it is loaded (a push tap). */
  focusMessageId?: string | null;
  /** Bumped for every push tap, so a second tap on the same message scrolls again. */
  focusRequest?: number;
  /** Label for assistant messages, overriding the stored agent name. */
  assistantName?: string;
  composePrefix?: string;
  emptyHint?: string;
  /** Opens a session linked from the transcript. Defaults to switching in place. */
  onOpenSession?: (agentId: string, sessionId: string) => void;
  /** Opens a row picked in the sessions sheet. Defaults to switching in place. */
  onOpenSpawnedSession?: (row: { id: string; agent_id: string }) => void;
} = {}) {
  const {
    agents,
    activeAgent,
    activeAgentId,
    setActiveAgentId,
    messages,
    thinking,
    streamingContent,
    streamingEngine,
    streamingAgent,
    streamingMsgId,
    sessionModel,
    sessionEngine,
    sessionReasoningEffort,
    modelConfig,
    persistHubModel,
    handleEngineChange,
    handleModelChange,
    handleReasoningEffortChange,
    connected,
    isProcessing,
    handleSend,
    handleCancel,
    chatScrollNonce,
    skills,
    delegations,
    messageQueues,
    eventsByMessage,
    browserScreensBySession,
    previewEventBySession,
    handleDequeue,
    handleInterruptQueuedMessage,
    handleEditQueuedMessage,
    handleDelegationCancel,
    handleEventsLoaded,
    activeSessionId,
    changesReady,
    dismissChangesReady,
    projects,
    sessionHandoffs,
    handleOpenHandoffSession,
    sessionConsultMode,
    askSubmitted,
    handleAskSubmit,
    handleCredentialSubmit,
    reloadMessages,
    loadOlderMessages,
    loadMessagesThrough,
    olderMessages,
    sessionAgents,
    sessions,
    artifactReloadBySession,
    presentedArtifactBySession,
    acknowledgePresentedArtifact,
    hubSessionId,
    browserPaneRequest,
    applySessionRow,
    needsInputBySession,
  } = useApp();
  // NOTE: `activeSession` is declared once below (useMemo) — a duplicate
  // plain declaration here previously made this module fail to parse.
  const navigation = useNavigation<any>();
  const flatListRef = useRef<any>(null);
  const [showSwitcher, setShowSwitcher] = useState(false);
  const [showTerminal, setShowTerminal] = useState(false);
  const [showBrowser, setShowBrowser] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const [previewFullscreen, setPreviewFullscreen] = useState(false);
  useEffect(() => {
    if (browserPaneRequest && browserPaneRequest.sessionId === activeSessionId) {
      setShowBrowser(true);
    }
  }, [browserPaneRequest, activeSessionId]);
  const [showArtifacts, setShowArtifacts] = useState(false);
  // The simple chat mounts its artifacts panel only on demand, and Channels has
  // no Actions button to ask for it, so a presented artifact opens the panel.
  const presentedHere = activeSessionId
    ? (presentedArtifactBySession?.[activeSessionId]?.id ?? null)
    : null;
  useEffect(() => {
    if (simple && presentedHere) setShowArtifacts(true);
  }, [simple, presentedHere]);
  const [showContextUsage, setShowContextUsage] = useState(false);
  const [showSideBar, setShowSideBar] = useState(false);
  const [showTimeline, setShowTimeline] = useState(false);
  const [showActions, setShowActions] = useState(false);
  const [spawnedOpen, setSpawnedOpen] = useState(false);
  const [showHubModelPicker, setShowHubModelPicker] = useState(false);
  const [selectedTimelineAnchor, setSelectedTimelineAnchor] = useState<string | null>(null);
  // Reload the active session's messages every time the Chat screen gains
  // focus — either from a cold launch, returning from another stack screen,
  // or the user tapping a session in the drawer (which routes through
  // `navigation.navigate('Chat')`). This guarantees the chat reflects the
  // server's latest history without having to toggle sessions off-and-on.
  // The `activeSessionId` dep also covers the case where the session changes
  // while this screen is already focused.
  useFocusEffect(
    useCallback(() => {
      if (activeSessionId) {
        reloadMessages();
      }
    }, [activeSessionId, reloadMessages]),
  );
  const queuedIds = new Set((messageQueues[activeSessionId] || []).map((q: any) => q.id));
  const activeDelegation = delegations[activeSessionId];
  const pendingChanges = changesReady?.[activeSessionId];
  const activeProject = projects?.find((p: any) => p.id === activeAgent?.projectId);
  const workflowProject = isWorkflowProject(activeProject);
  const activeSession = useMemo<any>(
    () => sessions?.find((s: any) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId],
  );
  // The row says whether the session has acceptance cases and whether they are
  // approved. Both change while the app is in the background, unheard.
  const subscribeMissed = useEventsMissed();
  useEffect(() => {
    if (!activeSessionId) return undefined;
    return subscribeMissed(() => {
      api
        .getSession(activeSessionId)
        .then(applySessionRow)
        .catch(() => {});
    });
  }, [subscribeMissed, activeSessionId, applySessionRow]);
  const ownsActiveSession = isSessionVisibleInOwnSidebar(
    activeSession,
    getAuthRecord()?.user?.id ?? null,
  );
  // The owner can message a desktop-run session from the phone; the turn runs
  // on the session's machine. The phone is never that machine.
  const desktopComposer = desktopRunComposerState(activeSession, {
    clientMachineId: null,
    viewerUserId: getAuthRecord()?.user?.id ?? null,
  });
  // Its shell lives on that machine and opens only in the desktop app there.
  const terminalElsewhere = desktopRunMachineBoundReason(activeSession, null);
  // Turned off on the server: no terminal row, chip or pane at all.
  const hostedTerminal = useHostedTerminal(getApiBaseUrl());
  const terminalAvailable = sessionTerminalAvailable(activeSession, hostedTerminal);
  // Embedded used to mean "this is the Hub assistant". A simple project chat
  // is also embedded, and must keep sending as that project agent.
  const hubBound = (embedded && !simple) || simpleServer;
  const hubSession = hubBound || activeSession?.session_mode === 'hub';
  const consultLike = sessionConsultMode || activeSession?.session_mode === 'consult' || hubSession;
  const orchestrateCopy = orchestrateComposerCopy(activeSession?.session_mode);
  // A Server Agent channel lists the sessions it started, like an Orchestrate chat.
  const orchestrateParentId =
    orchestrateRailParentId(activeSession) ?? (hubSession ? (activeSession?.id ?? null) : null);
  const orchestrateParent =
    orchestrateParentId === activeSession?.id
      ? activeSession
      : sessions?.find((s: any) => s.id === orchestrateParentId);
  const orchestrateParentEpicMode = orchestrateParent?.session_mode === 'scoping';
  const orchestrateParentIsChannel =
    orchestrateParent?.session_mode === 'hub' ||
    (hubSession && orchestrateParentId === activeSession?.id);
  const panelChips =
    activeSessionId && (simple || !hubSession)
      ? sessionPanelsBarChips({
          simple: !!simple,
          consult: activeSession?.session_mode === 'consult',
          hubSession: !!hubSession,
          terminalElsewhere,
          terminalAvailable,
          open: {
            timeline: showTimeline,
            artifacts: showArtifacts,
            terminal: showTerminal,
            browser: showBrowser,
            preview: showPreview,
            context: showContextUsage,
            sidebar: showSideBar,
          },
        })
      : [];
  const togglePanel = (key: SessionPanelKey) => {
    if (key === 'timeline') setShowTimeline((open) => !open);
    else if (key === 'artifacts') setShowArtifacts((open) => !open);
    else if (key === 'terminal') setShowTerminal((open) => !open);
    else if (key === 'browser') setShowBrowser((open) => !open);
    else if (key === 'context') setShowContextUsage((open) => !open);
    else if (key === 'sidebar') setShowSideBar(true);
    else if (key === 'preview') {
      setShowPreview((open) => {
        if (open) setPreviewFullscreen(false);
        return !open;
      });
    }
  };
  const hasComposerChips = Boolean(orchestrateParentId || panelChips.length > 0);
  // Chats with a model pill put it on the chip row so the composer stacks one
  // row above the input instead of two.
  const showComposerModelChip = Boolean(hubSession || simple);
  const composerChips = hasComposerChips ? (
    <>
      {orchestrateParentId ? (
        <TouchableOpacity
          testID="open-spawned-sessions"
          accessibilityRole="button"
          accessibilityLabel="Sessions"
          onPress={() => setSpawnedOpen(true)}
          style={styles.sessionsBar}
        >
          <Text style={styles.sessionsBarText}>Sessions</Text>
        </TouchableOpacity>
      ) : null}
      {panelChips.map((chip) => (
        <TouchableOpacity
          key={chip.key}
          testID={`panel-chip-${chip.key}`}
          accessibilityRole="button"
          accessibilityLabel={chip.label}
          accessibilityState={{ expanded: chip.open, disabled: chip.disabled }}
          disabled={chip.disabled}
          onPress={() => togglePanel(chip.key)}
          style={[
            styles.sessionsBar,
            chip.open && styles.panelChipOpen,
            chip.disabled && styles.panelChipDisabled,
          ]}
        >
          <Text style={styles.sessionsBarText}>{chip.label}</Text>
        </TouchableOpacity>
      ))}
    </>
  ) : null;
  // In the embedded Hub assistant tab, only send once the live Hub session is
  // the active one. Before HubScreen's GET resolves (or if it failed) the
  // active session may still be a restored project row — never post there.
  const hubComposerLocked = hubBound && (!hubSessionId || activeSessionId !== hubSessionId);
  // Quick replies from the Server Agent's latest question; none while a turn runs.
  const suggestedReplies = useMemo(
    () =>
      hubSession && !streamingMsgId && !thinking
        ? latestSuggestedReplies(
            messages,
            (m) => m.role === 'user' && isHubRelayWakeContent(m.content),
          )
        : null,
    [hubSession, streamingMsgId, thinking, messages],
  );
  const sendChat = useCallback(
    (content: any, images: any = [], opts: any = {}) => {
      if (hubComposerLocked) return false;
      // In the embedded Hub tab, bind the turn to the canonical Hub identity —
      // `__hub_assistant__` + the live Hub session — never the shared
      // activeAgentId/activeSessionId, which init/restore can leave on a
      // project agent (the server spawns from the message's agentId).
      const merged = hubBound
        ? { ...opts, agentId: HUB_ASSISTANT_AGENT_ID, sessionId: hubSessionId }
        : opts;
      if (composePrefix) {
        const body = typeof content === 'string' ? content : String(content || '');
        return handleSend(
          [composePrefix, body.trim()].filter(Boolean).join('\n\n'),
          images,
          merged,
        );
      }
      return handleSend(content, images, merged);
    },
    [composePrefix, handleSend, hubComposerLocked, hubBound, hubSessionId],
  );
  const askAgent = useMemo(
    () => onDemandAskAgent(desktopComposer.block, hubComposerLocked, (text) => sendChat(text)),
    [desktopComposer.block, hubComposerLocked, sendChat],
  );
  useEffect(() => {
    if (!activeSessionId) {
      setShowTerminal(false);
      setShowTimeline(false);
      setShowActions(false);
      setSelectedTimelineAnchor(null);
    }
  }, [activeSessionId]);
  const activeResolvePrBannerInfo = useMemo<any>(() => {
    if (!activeSession?.name || !isResolvePrSessionTitle(activeSession.name)) return null;
    return {
      prUrl: inferPrUrlFromSessionTitle(activeSession.name, activeProject?.githubRepo, {
        gitHost: activeProject?.gitHost ?? null,
        projectId: activeProject?.id ?? null,
      }),
      prNumber: parseResolvePrNumberFromTitle(activeSession.name),
    };
  }, [activeSession, activeProject]);
  const openNativePrDetail = useCallback(
    (projectId: any, prNumber: any) => {
      if (!projectId) return;
      navigation.navigate('PullRequests', {
        projectId,
        project: projects?.find((p: any) => p.id === projectId) ?? undefined,
        prNumber: prNumber ?? undefined,
      });
    },
    [navigation, projects],
  );
  const showFinalizeBar = !simple && Boolean(activeSessionId && activeProject?.id);
  const finalize = useFinalizeRunPoll(activeSessionId, {
    enabled: showFinalizeBar && !workflowProject,
  });
  const hasCommittableChanges = useSessionCommittable(activeSessionId, { pendingChanges });
  const resolvedStream = resolveLiveStreamIdentity({
    streamingAgent,
    streamingEngine,
    sessionAgentName: activeAgent?.name,
    sessionAgentColor: activeAgent?.color,
    sessionModel,
  });
  // Channels names the hub assistant by its configured name everywhere,
  // including the live tail and the message row it streams into.
  const liveStream = assistantName
    ? { ...resolvedStream, agentName: assistantName }
    : resolvedStream;
  const dockedForwards = useDockedForwards(activeSessionId);
  // Rows the FlatList never mounts still pin their open cards. The scanner
  // remembers only successful checks; a failed load is retried with backoff,
  // and sooner when new events or messages arrive.
  const handleEventsLoadedRef = useRef(handleEventsLoaded);
  handleEventsLoadedRef.current = handleEventsLoaded;
  const forwardScanner = useMemo(
    () =>
      createOpenForwardScanner(async (messageId) => {
        try {
          const rows = mapRowsFromMessageEventsApi(await api.getMessageEvents(messageId));
          handleEventsLoadedRef.current(messageId, rows);
          return rows;
        } catch {
          return null;
        }
      }),
    [],
  );
  const [forwardScanRetry, setForwardScanRetry] = useState(0);
  const forwardScanAttempts = useRef(0);
  useEffect(() => {
    // Channels shows its forwards in place and has no dock to pin them to.
    if (channels) return undefined;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    void forwardScanner.scan(messages, eventsByMessage).then((failed) => {
      if (cancelled) return;
      if (failed.length === 0) {
        forwardScanAttempts.current = 0;
        return;
      }
      const attempt = forwardScanAttempts.current++;
      if (attempt >= FORWARD_SCAN_MAX_RETRIES) return;
      timer = setTimeout(
        () => setForwardScanRetry((n) => n + 1),
        Math.min(FORWARD_SCAN_RETRY_BASE_MS * 2 ** attempt, FORWARD_SCAN_RETRY_MAX_MS),
      );
    });
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [channels, forwardScanner, messages, eventsByMessage, forwardScanRetry]);
  // Build list data: messages + thinking + streaming indicators
  const shownMessages = useMemo(
    () => (channels ? visibleChannelMessages(messages) : messages),
    [channels, messages],
  );
  const listData = [
    ...shownMessages.map((msg: any) => ({ type: 'message', key: msg.id, data: msg })),
    ...(showsLiveFinalizeQa(finalize.qaProgress, finalize.run)
      ? [{ type: 'finalize-qa-live', key: 'finalize-qa-live' }]
      : []),
    ...(thinking ? [{ type: 'thinking', key: 'thinking' }] : []),
    ...(streamingContent
      ? [
          {
            type: 'streaming',
            key: 'streaming',
            data: { content: streamingContent, engine: liveStream.engine },
          },
        ]
      : []),
    // Open Session forward cards stay at the end until launched or dismissed.
    ...(dockedForwards.length > 0 && !channels
      ? [{ type: 'forward-dock', key: 'forward-dock' }]
      : []),
    ...(!simple && activeDelegation?.tasks?.length > 0
      ? [{ type: 'delegation', key: 'delegation', data: activeDelegation }]
      : []),
    ...(!simple &&
    pendingChanges &&
    !workflowProject &&
    !thinking &&
    !streamingContent &&
    activeResolvePrBannerInfo
      ? [{ type: 'resolve-pr-banner', key: 'resolve-pr-banner', data: activeResolvePrBannerInfo }]
      : []),
    // Finalize controls live in FinalizeBar below TopBar (not inline in the feed).
  ];
  const focusIndex = indexOfMessage(listData, focusMessageId);
  // A pushed message older than the loaded pages: load back to it, and the
  // auto-scroll pins to it once its row exists. One lookup per push: a failed
  // or fruitless one falls back to the latest messages instead of retrying.
  const transcriptLoaded = messages.length > 0;
  const focusLoaded = !!focusMessageId && messages.some((m: any) => m?.id === focusMessageId);
  const focusLookupRef = useRef<string | null>(null);
  useEffect(() => {
    if (!focusMessageId || !transcriptLoaded || focusLoaded) return;
    if (typeof loadMessagesThrough !== 'function') return;
    const key = `${activeSessionId}:${focusRequest}:${focusMessageId}`;
    if (focusLookupRef.current === key) return;
    focusLookupRef.current = key;
    void loadMessagesThrough(focusMessageId);
  }, [
    focusMessageId,
    focusRequest,
    activeSessionId,
    transcriptLoaded,
    focusLoaded,
    loadMessagesThrough,
  ]);
  // Every automatic scroll (following the end, jumping to a pushed message)
  // goes through this one controller; see useChatAutoScroll.
  const autoScroll = useChatAutoScroll(
    {
      sessionId: activeSessionId ?? null,
      focusKey: focusMessageId ? `${focusRequest}:${focusMessageId}` : null,
      focusIndex,
      count: messages.length,
      nonce: chatScrollNonce,
      hasContent: messages.length > 0 || !!thinking || !!streamingContent || chatScrollNonce > 0,
    },
    {
      scrollToEnd: (animated) => flatListRef.current?.scrollToEnd({ animated }),
      scrollToIndex: (index) =>
        flatListRef.current?.scrollToIndex?.({ index, animated: true, viewPosition: 0 }),
      scrollToOffset: (offset) =>
        flatListRef.current?.scrollToOffset?.({ offset, animated: false }),
    },
    { messages, thinking, streaming: streamingContent },
    { onReachTop: loadOlderMessages },
  );
  const renderItem = ({ item }: any) => {
    switch (item.type) {
      case 'message': {
        const msg = item.data;
        const isQueued = queuedIds.has(msg.id);
        return (
          <View>
            <ChatMessage
              message={{
                ...msg,
                queued: isQueued,
                ...(assistantName && msg.role === 'assistant' ? { agent_name: assistantName } : {}),
              }}
              agentColor={activeAgent?.color}
              agentName={assistantName ?? activeAgent?.name}
              onDequeue={isQueued ? handleDequeue : undefined}
              onEditQueued={isQueued ? handleEditQueuedMessage : undefined}
              onInterrupt={isQueued && isProcessing ? handleInterruptQueuedMessage : undefined}
              inFlightWhileStreaming={isQueued && isProcessing}
              fromAgent={activeAgent}
              agents={agents}
              sessionHandoffs={sessionHandoffs}
              onOpenSession={onOpenSession ?? handleOpenHandoffSession}
              hosted={activeProject?.gitHost === 'agenthub'}
              onOpenPrDetail={openNativePrDetail}
              projectId={activeProject?.id ?? null}
              onAskAgent={askAgent}
            />
            {proactiveMetadataOf(msg) ? (
              <ProactiveMessageItems
                message={msg}
                onOpenSession={onOpenSession ?? handleOpenHandoffSession}
              />
            ) : null}
            {msg.role === 'assistant' && (
              <SessionTail
                message={msg}
                events={eventsByMessage[msg.id]}
                agentColor={activeAgent?.color}
                onEventsLoaded={handleEventsLoaded}
                hideStatus={simple}
                agents={agents}
                projects={projects}
                onOpenSession={onOpenSession ?? handleOpenHandoffSession}
                onAskSubmit={handleAskSubmit}
                onCredentialSubmit={handleCredentialSubmit}
                askSubmittedIds={askSubmitted}
                browserScreenshots={
                  (activeSessionId && browserScreensBySession[activeSessionId]?.[msg.id]) || {}
                }
              />
            )}
          </View>
        );
      }
      case 'thinking':
        return <ThinkingIndicator agentColor={liveStream.agentColor} />;
      case 'streaming':
        return (
          <View>
            <StreamingMessage
              content={item.data.content}
              agentColor={liveStream.agentColor}
              agentName={liveStream.agentName}
              engine={item.data.engine}
              hideStatus={simple}
              onInterrupt={handleCancel}
            />
            {/* Parity with web (client/src/App.jsx): render a SessionTail for
                                the live-streaming message so stream events like
                                `ask_user_question` surface their picker in real time, rather
                                than only appearing after `done` adds the assistant message to
                                `messages`. */}
            {streamingMsgId && (
              <SessionTail
                message={{
                  id: streamingMsgId,
                  session_id: activeSessionId,
                  role: 'assistant',
                  engine: liveStream.engine,
                  model: liveStream.model,
                  agent_name: liveStream.agentName,
                }}
                events={eventsByMessage[streamingMsgId]}
                agentColor={liveStream.agentColor}
                streaming
                onEventsLoaded={handleEventsLoaded}
                hideStatus={simple}
                agents={agents}
                projects={projects}
                onOpenSession={onOpenSession ?? handleOpenHandoffSession}
                onAskSubmit={handleAskSubmit}
                onCredentialSubmit={handleCredentialSubmit}
                askSubmittedIds={askSubmitted}
                browserScreenshots={
                  (activeSessionId && browserScreensBySession[activeSessionId]?.[streamingMsgId]) ||
                  {}
                }
              />
            )}
          </View>
        );
      case 'finalize-qa-live':
        return activeSessionId ? (
          <FinalizeQaLiveBlock
            sessionId={activeSessionId}
            projectId={activeProject?.id ?? null}
            progress={finalize.qaProgress}
            run={finalize.run}
            messages={messages}
          />
        ) : null;
      case 'delegation':
        return (
          <View style={{ paddingHorizontal: 12 }}>
            <DelegationPanel
              delegations={item.data.tasks}
              sessionId={activeSessionId}
              onCancel={handleDelegationCancel}
            />
          </View>
        );
      case 'forward-dock':
        return (
          <SessionForwardDock
            chatSessionId={activeSessionId}
            agents={agents}
            projects={projects}
            onOpenSession={onOpenSession ?? handleOpenHandoffSession}
          />
        );
      case 'resolve-pr-banner':
        return (
          <ResolveSessionPrBanner
            sessionId={activeSessionId}
            prUrl={item.data.prUrl}
            prNumber={item.data.prNumber}
            branchLabel={pendingChanges?.branch}
            onDismiss={dismissChangesReady}
            onOpenPrDetail={openNativePrDetail}
          />
        );
      default:
        return null;
    }
  };
  const renderEmpty = () => (
    <View style={styles.emptyContainer}>
      <Text style={styles.emptyTitle}>{hubSession ? 'Ask Hub' : 'Start a conversation'}</Text>
      {activeAgent && !hubSession ? (
        <Text style={styles.emptySubtitle}>with {activeAgent.name}</Text>
      ) : null}
      <Text style={styles.emptyHint}>
        {emptyHint
          ? emptyHint
          : hubSession
            ? 'What to focus on next, kick off an agent, or configure Agent Hub.'
            : 'Tap the menu to switch agents'}
      </Text>
    </View>
  );
  const finalizeBarProps = {
    projectId: activeProject?.id,
    project: activeProject,
    sessionId: activeSessionId,
    cardId: activeSession?.card_id ?? null,
    session: activeSession,
    sessionAgents,
    hosted: activeProject?.gitHost === 'agenthub',
    hasChanges: hasCommittableChanges,
    showViewChanges: shouldShowViewChanges(activeSession),
    onViewChanges: () =>
      navigation.navigate('SessionChanges', {
        sessionId: activeSessionId,
        sessionName: activeSession?.name || '',
        projectId: activeProject?.id || null,
        cardId: activeSession?.card_id ?? null,
        hosted: activeProject?.gitHost === 'agenthub',
        session: activeSession || null,
      }),
    showFinalize: showFinalizeBar,
    status: finalize.status,
    phase: finalize.phase,
    phases: finalize.phases,
    run: finalize.run,
    onChanged: finalize.refetch,
    ownsSession: ownsActiveSession,
  };
  return (
    <SafeAreaView style={styles.container} edges={embedded ? ['bottom'] : ['top', 'bottom']}>
      {embedded || simple ? null : (
        <TopBar
          onOpenChatChannel={(channelId) => navigation.navigate('Hub', { tab: 'chat', channelId })}
        />
      )}
      {embedded || simple || hubSession ? null : (
        <ProjectViewTabs navigation={navigation} active="chat" menu={false} />
      )}
      {!simple && activeSessionId && !hubSession ? (
        <FinalizeBar part="status" {...finalizeBarProps} />
      ) : null}
      {!simple && activeSessionId && !hubSession && activeProject?.id ? (
        // Always visible: the branch and how far it is from its upstream.
        // Switching lives in the Actions sheet.
        <SessionBranchControl
          session={activeSession}
          projectId={activeProject.id}
          turnActive={isProcessing}
          summaryOnly
        />
      ) : null}
      {!simple && activeSessionId && activeSession?.session_mode === 'design' ? (
        <SessionDesignFilesPanel
          sessionId={activeSessionId}
          reloadNonce={isProcessing ? 0 : messages.length}
        />
      ) : null}
      {((!simple && !hubSession) || (simple && showArtifacts)) && activeSessionId ? (
        <SessionArtifactsPanel
          sessionId={activeSessionId}
          reloadNonce={artifactReloadBySession?.[activeSessionId] || 0}
          presentedArtifact={presentedArtifactBySession?.[activeSessionId] || null}
          onPresentedArtifact={acknowledgePresentedArtifact}
        />
      ) : null}
      {!simple && activeSessionId && !hubSession ? (
        <>
          <SessionChatDraftsPanel sessionId={activeSessionId} />
          <SlackDrafts sessionId={activeSessionId} />
        </>
      ) : null}
      {activeSessionId && (simple || !hubSession) ? (
        <>
          {actionsMenu ? (
            <View style={styles.terminalToggleRow}>
              <TouchableOpacity
                testID="toggle-mobile-actions"
                accessibilityRole="button"
                accessibilityState={{ expanded: showActions }}
                onPress={() => setShowActions((open) => !open)}
                style={[styles.terminalToggle, showActions && styles.timelineToggleActive]}
              >
                <ChevronDown size={14} color={showActions ? colors.gray200 : colors.gray300} />
                <Text style={styles.terminalToggleText}>Actions</Text>
              </TouchableOpacity>
            </View>
          ) : null}
          {actionsMenu && showActions ? (
            <SessionActionsMenuSheet>
              {!simple && !hubSession ? <FinalizeBar part="actions" {...finalizeBarProps} /> : null}
              {!simple && !hubSession && activeProject?.id ? (
                <SessionBranchControl
                  session={activeSession}
                  projectId={activeProject.id}
                  turnActive={isProcessing}
                  onError={(message) => Alert.alert('Branch', message)}
                />
              ) : null}
              {!simple ? (
                <TouchableOpacity
                  testID="toggle-mobile-timeline"
                  accessibilityRole="button"
                  accessibilityState={{ expanded: showTimeline }}
                  onPress={() => setShowTimeline((open) => !open)}
                  style={[styles.actionRow, showTimeline && styles.actionRowActive]}
                >
                  <History size={14} color={showTimeline ? colors.gray200 : colors.gray300} />
                  <Text style={styles.terminalToggleText}>
                    {showTimeline ? 'Hide timeline' : 'Timeline'}
                  </Text>
                </TouchableOpacity>
              ) : null}
              {simple ? (
                <TouchableOpacity
                  testID="toggle-mobile-artifacts"
                  accessibilityRole="button"
                  accessibilityState={{ expanded: showArtifacts }}
                  onPress={() => {
                    setShowArtifacts((open) => !open);
                    setShowActions(false);
                  }}
                  style={[styles.actionRow, showArtifacts && styles.actionRowActive]}
                >
                  <Files size={14} color={showArtifacts ? colors.gray200 : colors.gray300} />
                  <Text style={styles.terminalToggleText}>
                    {showArtifacts ? 'Hide artifacts' : 'Artifacts'}
                  </Text>
                </TouchableOpacity>
              ) : null}
              {!simple &&
              activeSession?.session_mode !== 'consult' &&
              !hubSession &&
              terminalAvailable ? (
                <TouchableOpacity
                  testID="toggle-mobile-terminal"
                  accessibilityRole="button"
                  accessibilityState={{ expanded: showTerminal, disabled: !!terminalElsewhere }}
                  disabled={!!terminalElsewhere}
                  onPress={() => setShowTerminal((open) => !open)}
                  style={[styles.actionRow, showTerminal && styles.actionRowActive]}
                >
                  <SquareTerminal
                    size={14}
                    color={showTerminal ? colors.teal300 : colors.gray300}
                  />
                  <Text style={styles.terminalToggleText}>
                    {terminalElsewhere
                      ? `Terminal: ${terminalElsewhere}`
                      : showTerminal
                        ? 'Hide terminal'
                        : 'Open terminal'}
                  </Text>
                </TouchableOpacity>
              ) : null}
              <TouchableOpacity
                testID="toggle-mobile-browser"
                accessibilityRole="button"
                accessibilityState={{ expanded: showBrowser }}
                onPress={() => {
                  setShowBrowser((open) => !open);
                  if (simple) setShowActions(false);
                }}
                style={[styles.actionRow, showBrowser && styles.actionRowActive]}
              >
                <Globe size={14} color={showBrowser ? colors.sky300 : colors.gray300} />
                <Text style={styles.terminalToggleText}>
                  {showBrowser ? 'Hide agent browser' : 'Agent browser'}
                </Text>
              </TouchableOpacity>
              {!simple ? (
                <TouchableOpacity
                  testID="toggle-mobile-preview"
                  accessibilityRole="button"
                  accessibilityState={{ expanded: showPreview }}
                  onPress={() => {
                    setShowPreview((open) => {
                      if (open) setPreviewFullscreen(false);
                      return !open;
                    });
                  }}
                  style={[styles.actionRow, showPreview && styles.actionRowActive]}
                >
                  <Monitor size={14} color={showPreview ? colors.sky300 : colors.gray300} />
                  <Text style={styles.terminalToggleText}>
                    {showPreview ? 'Hide preview' : 'Preview'}
                  </Text>
                </TouchableOpacity>
              ) : null}
              <TouchableOpacity
                testID="toggle-mobile-sidebar"
                accessibilityRole="button"
                accessibilityState={{ expanded: showSideBar }}
                onPress={() => {
                  setShowSideBar(true);
                  if (simple) setShowActions(false);
                }}
                style={[styles.actionRow, showSideBar && styles.actionRowActive]}
              >
                <MessageCircleQuestion
                  size={14}
                  color={showSideBar ? colors.amber400 : colors.gray300}
                />
                <Text style={styles.terminalToggleText}>SideBar</Text>
              </TouchableOpacity>
              <TouchableOpacity
                testID="toggle-mobile-context-usage"
                accessibilityRole="button"
                accessibilityState={{ expanded: showContextUsage }}
                onPress={() => {
                  setShowContextUsage((open) => !open);
                  setShowActions(false);
                }}
                style={[styles.actionRow, showContextUsage && styles.actionRowActive]}
              >
                <Gauge size={14} color={showContextUsage ? colors.sky300 : colors.gray300} />
                <Text style={styles.terminalToggleText}>
                  {showContextUsage ? 'Hide context usage' : 'Context usage'}
                </Text>
              </TouchableOpacity>
            </SessionActionsMenuSheet>
          ) : null}
          {!simple && showTimeline ? (
            <SessionTimelinePanel
              messages={messages}
              selectedAnchorId={selectedTimelineAnchor}
              onSelect={(marker) => {
                setSelectedTimelineAnchor(marker.anchorId);
                const idx = messages.findIndex((m: any) => m.id === marker.messageId);
                if (idx >= 0) {
                  flatListRef.current?.scrollToIndex?.({
                    index: idx,
                    animated: true,
                    viewPosition: 0.25,
                  });
                }
              }}
            />
          ) : null}
          {showTerminal && !consultLike && !terminalElsewhere && terminalAvailable ? (
            <MobileTerminalPane
              sessionId={activeSessionId}
              onClose={() => setShowTerminal(false)}
            />
          ) : null}
          {showBrowser ? (
            <MobileBrowserPane
              key={activeSessionId}
              sessionId={activeSessionId}
              onClose={() => setShowBrowser(false)}
            />
          ) : null}
          {showContextUsage ? (
            <MobileContextUsagePanel
              sessionId={activeSessionId}
              onClose={() => setShowContextUsage(false)}
            />
          ) : null}
          <SessionSideBarSheet
            visible={showSideBar}
            onClose={() => setShowSideBar(false)}
            parentSessionId={activeSessionId}
            agentId={activeSession?.agent_id ?? activeAgent?.id}
            agentName={activeAgent?.name}
          />
        </>
      ) : null}

      <WindowKeyboardAvoidingView style={styles.flex}>
        <PreviewChatLayout
          fullscreen={previewFullscreen}
          preview={
            showPreview && activeSessionId && !hubSession && !simple ? (
              <MobilePreviewPane
                sessionId={activeSessionId}
                event={previewEventBySession?.[activeSessionId]}
                fullscreen={previewFullscreen}
                onToggleFullscreen={() => setPreviewFullscreen((v) => !v)}
                onClose={() => {
                  setShowPreview(false);
                  setPreviewFullscreen(false);
                }}
              />
            ) : null
          }
        >
          <>
            <QaSetupOffer
              projectId={hubSession ? null : activeProject?.id}
              onOpenSession={({ sessionId, agentId }) =>
                handleOpenHandoffSession(agentId, sessionId)
              }
            />
            <SessionPollerBanner sessionId={activeSessionId ?? null} />
            {/* Messages */}
            <SessionForwardChatProjectContext.Provider value={activeProject?.id ?? null}>
              <SessionForwardInlineContext.Provider value={channels}>
                <SessionForwardDockContext.Provider value={!channels}>
                  <View style={styles.listFrame}>
                    <FlatList
                      ref={flatListRef}
                      data={listData}
                      renderItem={renderItem}
                      keyExtractor={(item: any) => item.key}
                      ListEmptyComponent={!thinking && !streamingContent ? renderEmpty : undefined}
                      contentContainerStyle={
                        listData.length === 0 ? styles.emptyListContent : styles.listContent
                      }
                      showsVerticalScrollIndicator={false}
                      // Rows above the reader that load or grow (older pages,
                      // tool lines, images) keep the visible row in place.
                      maintainVisibleContentPosition={MAINTAIN_VISIBLE_CONTENT}
                      initialNumToRender={MESSAGES_PAGE_SIZE}
                      onLayout={autoScroll.onLayout}
                      onScrollToIndexFailed={autoScroll.onScrollToIndexFailed}
                      onScroll={autoScroll.onScroll}
                      scrollEventThrottle={32}
                      onScrollBeginDrag={autoScroll.onScrollBeginDrag}
                      onScrollEndDrag={autoScroll.onScrollEndDrag}
                      onMomentumScrollBegin={autoScroll.onMomentumScrollBegin}
                      onMomentumScrollEnd={autoScroll.onMomentumScrollEnd}
                      onContentSizeChange={() => {
                        if (listData.length > 0) {
                          autoScroll.onContentSizeChange();
                        }
                      }}
                    />
                    {/* An overlay, not a list header: a header is the list's first
                        subview, and iOS would anchor older pages to it. */}
                    {olderMessages?.loading ? (
                      <View
                        style={styles.olderLoading}
                        pointerEvents="none"
                        testID="chat-older-messages"
                      >
                        <ActivityIndicator size="small" color={colors.gray500} />
                      </View>
                    ) : null}
                  </View>
                </SessionForwardDockContext.Provider>
              </SessionForwardInlineContext.Provider>
            </SessionForwardChatProjectContext.Provider>

            {!simple &&
            activeSessionId &&
            ((activeSession?.acceptance_case_state ?? 'none') !== 'none' ||
              liveNeedsInputKind(activeSession, needsInputBySession) === 'acceptance_cases') ? (
              <AcceptanceCasesCard
                key={activeSessionId}
                variant="chat"
                source={{ sessionId: activeSessionId }}
                canEdit={ownsActiveSession}
              />
            ) : null}
            <SessionApprovalCard
              sessionId={activeSessionId ?? null}
              includeOtherSessions={hubSession}
              onOpenSession={onOpenSession ?? handleOpenHandoffSession}
            />
            <ChromeConnectCard sessionId={activeSessionId ?? null} wsConnected={connected} />
            {hasComposerChips && !showComposerModelChip ? (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                keyboardShouldPersistTaps="handled"
                style={styles.composerBar}
                contentContainerStyle={styles.composerBarContent}
                testID="composer-panels-bar"
              >
                {composerChips}
              </ScrollView>
            ) : null}
            {desktopComposer.note ? (
              <Text style={styles.runsOnLabel} testID="chat-runs-on" numberOfLines={2}>
                {desktopComposer.note}
                {activeSession?.runner_online !== false && runnerWorkspaceLabel(activeSession)
                  ? ` · ${runnerWorkspaceLabel(activeSession)}`
                  : ''}
              </Text>
            ) : null}
            {!simple && !hubSession ? (
              <OnDemandReviewAction
                session={activeSession}
                currentUserId={getAuthRecord()?.user?.id ?? null}
              />
            ) : null}
            {!simple && !hubSession ? (
              <SessionMoveAction
                session={activeSession}
                projectId={activeProject?.id ?? null}
                currentUserId={getAuthRecord()?.user?.id ?? null}
              />
            ) : null}
            {/* Input */}
            <MessageInput
              onSend={sendChat}
              onCancel={handleCancel}
              suggestedReplies={suggestedReplies?.replies ?? null}
              suggestedRepliesKey={suggestedReplies?.key ?? null}
              disabled={!activeAgentId || !connected || isProcessing || hubComposerLocked}
              disabledReason={desktopComposer.block}
              isProcessing={isProcessing}
              agentColor={activeAgent?.color}
              skills={skills}
              queueLength={(messageQueues[activeSessionId] || []).length}
              consultMode={simple ? Boolean(orchestrateCopy) : consultLike}
              composerPlaceholder={orchestrateCopy?.placeholder ?? null}
              rulesProjectId={hubSession ? null : (activeProject?.id ?? null)}
              rulesSessionId={activeSessionId || null}
              toolbarStart={
                showComposerModelChip ? (
                  <View style={styles.composerToolsRow} testID="composer-tools-row">
                    {hasComposerChips ? (
                      <ScrollView
                        horizontal
                        showsHorizontalScrollIndicator={false}
                        keyboardShouldPersistTaps="handled"
                        style={styles.composerToolsChips}
                        contentContainerStyle={styles.composerToolsChipsContent}
                        testID="composer-panels-bar"
                      >
                        {composerChips}
                      </ScrollView>
                    ) : null}
                    <TouchableOpacity
                      testID="hub-model-picker"
                      onPress={() => setShowHubModelPicker(true)}
                      style={[styles.hubModelChip, styles.composerToolsModelChip]}
                      accessibilityLabel="Model"
                    >
                      <Text style={styles.hubModelLabel} numberOfLines={1}>
                        {sessionModel || 'Model'}
                      </Text>
                    </TouchableOpacity>
                  </View>
                ) : null
              }
            />
            {hubSession || simple ? (
              <SessionEngineModelSheet
                visible={showHubModelPicker}
                onClose={() => setShowHubModelPicker(false)}
                modelConfig={modelConfig}
                engine={sessionEngine}
                model={sessionModel}
                reasoningEffort={sessionReasoningEffort}
                onSelectEngine={(engine: string) => {
                  // Never fall back to the previous engine's model — a cross-engine
                  // model is invalid for `engine` and the server would 400 it. Skip
                  // the persist when the new engine has no resolvable default.
                  const next =
                    modelConfig?.engineDefaultModels?.[engine] ||
                    modelConfig?.engineValidModels?.[engine]?.[0] ||
                    '';
                  if (!next) return;
                  if (hubBound) void persistHubModel(engine, next);
                  else void handleEngineChange(engine);
                }}
                onSelectModel={(model: string) => {
                  if (hubBound) void persistHubModel(sessionEngine, model);
                  else void handleModelChange(model);
                }}
                onSelectReasoningEffort={handleReasoningEffortChange}
              />
            ) : null}
          </>
        </PreviewChatLayout>
      </WindowKeyboardAvoidingView>

      {spawnedOpen && orchestrateParentId ? (
        <SpawnedSessionsSheet
          key={orchestrateParentId}
          visible
          parentSessionId={orchestrateParentId}
          activeSessionId={activeSessionId}
          epicMode={orchestrateParentEpicMode}
          channelMode={orchestrateParentIsChannel}
          onClose={() => setSpawnedOpen(false)}
          onOpenSession={onOpenSpawnedSession}
        />
      ) : null}
      {/* Agent Switcher Modal */}
      <AgentSwitcher
        visible={showSwitcher}
        agents={agents}
        onSelect={(id: any) => setActiveAgentId(id)}
        onClose={() => setShowSwitcher(false)}
      />
    </SafeAreaView>
  );
}
const MAINTAIN_VISIBLE_CONTENT = { minIndexForVisible: 0 };
const styles = StyleSheet.create({
  listFrame: {
    flex: 1,
    minHeight: 0,
  },
  olderLoading: {
    position: 'absolute',
    top: 8,
    left: 0,
    right: 0,
    alignItems: 'center',
  },
  runsOnLabel: {
    fontSize: 11,
    color: colors.gray400,
    paddingHorizontal: 16,
    paddingTop: 4,
  },
  container: {
    flex: 1,
    backgroundColor: colors.gray950,
  },
  flex: {
    flex: 1,
  },
  terminalToggleRow: {
    borderBottomWidth: 1,
    borderBottomColor: colors.gray800,
    paddingHorizontal: 12,
    paddingVertical: 6,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  terminalToggle: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 6,
    backgroundColor: colors.gray900,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  terminalToggleActive: {
    borderColor: colors.teal500,
    backgroundColor: colors.teal900_30,
  },
  timelineToggleActive: {
    borderColor: colors.gray500,
    backgroundColor: colors.gray800,
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 6,
  },
  actionRowActive: {
    backgroundColor: colors.gray800,
  },
  terminalToggleText: { color: colors.gray200, fontSize: 12 },
  listContent: {
    paddingVertical: 12,
  },
  emptyListContent: {
    flexGrow: 1,
  },
  emptyContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 80,
  },
  emptyEmoji: {
    fontSize: 48,
    marginBottom: 16,
  },
  emptyTitle: {
    fontSize: 18,
    color: colors.gray600,
  },
  emptySubtitle: {
    fontSize: 14,
    color: colors.gray600,
    marginTop: 4,
  },
  emptyHint: {
    fontSize: 12,
    color: colors.gray700,
    marginTop: 16,
  },
  composerToolsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 0,
    gap: 8,
  },
  // The chips give up width (and scroll) before the model pill does, but keep
  // room for the Sessions button.
  composerToolsChips: { flexGrow: 1, flexShrink: 1, minWidth: 72 },
  composerToolsChipsContent: { gap: 6, alignItems: 'center' },
  composerToolsModelChip: { alignSelf: 'center', flexShrink: 0, maxWidth: 160 },
  // ScrollView defaults to flexShrink: 1, so with the keyboard open and a long
  // transcript Yoga squeezed this row to a sliver under the composer border.
  composerBar: { flexGrow: 0, flexShrink: 0, marginBottom: 6 },
  composerBarContent: { paddingHorizontal: 12, gap: 6 },
  panelChipOpen: { backgroundColor: colors.gray800, borderColor: colors.sky300 },
  panelChipDisabled: { opacity: 0.5 },
  sessionsBar: {
    alignSelf: 'flex-start',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.gray700,
    backgroundColor: colors.gray900,
  },
  sessionsBarText: { color: colors.gray200, fontSize: 12, fontWeight: '600' },
  hubModelChip: {
    alignSelf: 'flex-start',
    maxWidth: 220,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: colors.gray900,
    borderWidth: 1,
    borderColor: colors.gray800,
  },
  hubModelLabel: { color: colors.gray200, fontSize: 12, fontWeight: '500' },
});

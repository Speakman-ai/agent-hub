import React, { useState, useContext } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, Alert, ActivityIndicator } from 'react-native';
import AppIcon from './AppIcon';
import HubChatBacklinks from './HubChatBacklinks';
import { useApp } from '../context/AppContext';
import { colors } from '../theme/colors';
import { SidebarContext } from '../context/SidebarContext';
import { api } from '../utils/api';
import { getAuthRecord } from '../utils/auth';
import { copyToClipboard } from '../utils/clipboard';
import {
  engineOptionsFromConfig,
  modelsForEngine,
  currentModelDisplay,
} from '../utils/engineOptions';
import ForwardSessionModal, { filterForwardTargets } from './ForwardSessionModal';
import SessionStateIcon from './SessionStateIcon';
import SessionEngineModelSheet from './SessionEngineModelSheet';
import { truncateSessionId } from '../utils/sessionId';
import { useNavigation } from '@react-navigation/native';
import NotificationBell from './NotificationBell';
type TopBarProps = {
  /** Opens an Agent Hub chat channel (from the session's chat backlinks). */
  onOpenChatChannel?: (channelId: string) => void;
};

export default function TopBar({ onOpenChatChannel }: TopBarProps = {}) {
  const {
    activeAgent,
    sessionEngine,
    sessionModel,
    sessionReasoningEffort,
    handleReasoningEffortChange,
    sessionComputerToolOn,
    sessionComputerToolSetting,
    handleComputerToolChange,
    modelConfig,
    sessionConsultMode,
    handleEngineChange,
    handleModelChange,
    activeSessionId,
    activeSessionState,
    activeSessionPollerNextRunAt,
    agents,
    handleOpenHandoffSession,
  } = useApp();
  const { openSidebar } = useContext(SidebarContext);
  const navigation = useNavigation<any>();
  const [showPicker, setShowPicker] = useState(false);
  const [showForward, setShowForward] = useState(false);
  const [summarizing, setSummarizing] = useState(false);
  const [extractingSkill, setExtractingSkill] = useState(false);
  const [startingFollowUp, setStartingFollowUp] = useState(false);
  const canForward =
    !!activeSessionId && filterForwardTargets(agents || [], activeAgent).length > 0;
  // A session that already pushed through Finalize is locked in ask mode, so
  // the only way to make one more change is a fresh session. This seeds that
  // session with the end-of-run briefing instead of making the operator
  // rebuild the context by hand.
  const handleStartFollowUp = async () => {
    if (!activeSessionId || startingFollowUp) return;
    setStartingFollowUp(true);
    try {
      const result = await api.startFollowUpSession(activeSessionId, {});
      const session = result?.session;
      if (session && typeof handleOpenHandoffSession === 'function') {
        handleOpenHandoffSession(session.agent_id, session.id);
      }
    } catch (err: any) {
      Alert.alert('Follow-up failed', err?.message || 'Unknown error');
    } finally {
      setStartingFollowUp(false);
    }
  };
  const handleSummarize = async () => {
    if (!activeSessionId || summarizing) return;
    setSummarizing(true);
    try {
      const { summary } = await api.summarizeSession(activeSessionId);
      if (!summary) throw new Error('Empty summary returned');
      const copied = await copyToClipboard(summary);
      Alert.alert(copied ? 'Summary copied' : 'Summary ready', summary, [{ text: 'OK' }]);
    } catch (err: any) {
      Alert.alert('Summary failed', err?.message || 'Unknown error');
    } finally {
      setSummarizing(false);
    }
  };
  const handleExtractSkill = async () => {
    if (!activeSessionId || extractingSkill) return;
    setExtractingSkill(true);
    try {
      await api.extractSkillFromSession(activeSessionId);
      Alert.alert(
        'Turning session into a skill',
        'Skill Builder is drafting a skill from this session. Open the new "[Skill from] …" session to review and save it.',
        [{ text: 'OK' }],
      );
    } catch (err: any) {
      Alert.alert('Turn into Skill failed', err?.message || 'Unknown error');
    } finally {
      setExtractingSkill(false);
    }
  };
  const handleCopySessionId = async () => {
    if (!activeSessionId) return;
    const copied = await copyToClipboard(activeSessionId);
    Alert.alert(copied ? 'Session id copied' : 'Session id', activeSessionId);
  };
  const engineOptions = engineOptionsFromConfig(modelConfig);
  const currentEngine = engineOptions.find((e: any) => e.id === sessionEngine) || engineOptions[0];
  const engineModels = modelsForEngine(sessionEngine, modelConfig);
  const currentModel = currentModelDisplay(engineModels, sessionModel);
  return (
    <View style={styles.container}>
      <View style={styles.left}>
        <TouchableOpacity style={styles.menuButton} onPress={openSidebar}>
          <AppIcon name="menu" size={24} color={colors.gray400} />
        </TouchableOpacity>
        <NotificationBell
          onPress={() => navigation.navigate('Notifications')}
          buttonStyle={styles.bellButton}
          testID="topbar-notification-bell"
        />
        {activeAgent && (
          <View style={styles.agentInfo}>
            <View style={[styles.agentDot, { backgroundColor: activeAgent.color }]} />
            {activeSessionId ? (
              <SessionStateIcon
                state={activeSessionState}
                size={14}
                testID="topbar-session-state-icon"
                pollerNextRunAt={activeSessionPollerNextRunAt}
              />
            ) : null}
            <View style={styles.agentText}>
              <Text style={styles.agentName} numberOfLines={1}>
                {activeAgent.name}
              </Text>
              {activeSessionId ? (
                <View style={styles.sessionRow}>
                  <TouchableOpacity
                    onPress={handleCopySessionId}
                    accessibilityRole="button"
                    accessibilityLabel={`Copy session id ${activeSessionId}`}
                    style={styles.sessionIdBadge}
                  >
                    <Text style={styles.sessionIdLabel} numberOfLines={1}>
                      Session
                    </Text>
                    <Text style={styles.sessionIdText} numberOfLines={1}>
                      {truncateSessionId(activeSessionId)}
                    </Text>
                  </TouchableOpacity>
                  <HubChatBacklinks
                    kind="session"
                    targetId={activeSessionId}
                    variant="chip"
                    onOpenChannel={onOpenChatChannel}
                  />
                </View>
              ) : null}
            </View>
          </View>
        )}
      </View>

      <View style={styles.right}>
        {/* Ask-mode badge — only when read-only mode is active */}
        {activeAgent && sessionConsultMode && (
          <TouchableOpacity
            onPress={() => setShowPicker(true)}
            accessibilityRole="button"
            accessibilityLabel="Consult mode on — Hub project updates only, no code ship or Finalize"
            style={styles.askBadge}
          >
            <Text style={styles.askBadgeText}>Consult</Text>
          </TouchableOpacity>
        )}

        {/* Engine + Model button */}
        {activeAgent && (
          <TouchableOpacity style={styles.engineButton} onPress={() => setShowPicker(true)}>
            <View style={[styles.engineDotSmall, { backgroundColor: currentEngine.color }]} />
            <Text style={styles.engineLabel}>{currentModel.short}</Text>
            <AppIcon name="chevron-down" size={12} color={colors.gray500} />
          </TouchableOpacity>
        )}

        {/* Forward session to another agent in the same project */}
        {activeAgent && activeSessionId && (
          <TouchableOpacity
            style={styles.newButton}
            onPress={() => setShowForward(true)}
            disabled={!canForward}
            accessibilityRole="button"
            accessibilityLabel="Forward session to another agent"
          >
            <AppIcon
              name="arrow-redo-outline"
              size={18}
              color={canForward ? colors.white : colors.gray500}
            />
          </TouchableOpacity>
        )}

        {/* Start a follow-up session seeded with this session's Finalize summary */}
        {activeAgent && (
          <TouchableOpacity
            style={styles.newButton}
            onPress={handleStartFollowUp}
            disabled={!activeSessionId || startingFollowUp}
            accessibilityRole="button"
            accessibilityLabel="Start a follow-up session from this session"
          >
            {startingFollowUp ? (
              <ActivityIndicator size="small" color={colors.white} />
            ) : (
              <AppIcon
                name="play-forward-outline"
                size={18}
                color={activeSessionId ? colors.white : colors.gray500}
              />
            )}
          </TouchableOpacity>
        )}

        {/* Summarize current session — disabled when no session or mid-request */}
        {activeAgent && (
          <TouchableOpacity
            style={styles.newButton}
            onPress={handleSummarize}
            disabled={!activeSessionId || summarizing}
            accessibilityRole="button"
            accessibilityLabel="Summarize session and copy to clipboard"
          >
            {summarizing ? (
              <ActivityIndicator size="small" color={colors.white} />
            ) : (
              <AppIcon
                name="document-text-outline"
                size={18}
                color={activeSessionId ? colors.white : colors.gray500}
              />
            )}
          </TouchableOpacity>
        )}

        {/* Turn this session into a skill — Skill Builder Phase 4 */}
        {activeAgent && (
          <TouchableOpacity
            style={styles.newButton}
            onPress={handleExtractSkill}
            disabled={!activeSessionId || extractingSkill}
            accessibilityRole="button"
            accessibilityLabel="Turn this session into a skill"
          >
            {extractingSkill ? (
              <ActivityIndicator size="small" color={colors.white} />
            ) : (
              <AppIcon
                name="bulb-outline"
                size={18}
                color={activeSessionId ? colors.white : colors.gray500}
              />
            )}
          </TouchableOpacity>
        )}
      </View>

      {/* Forward Session Modal */}
      <ForwardSessionModal
        visible={showForward}
        sourceAgent={activeAgent}
        agents={agents || []}
        sessionId={activeSessionId}
        modelConfig={modelConfig}
        loadMembers={api.hubChat.members}
        currentUserId={getAuthRecord()?.user?.id ?? null}
        onClose={() => setShowForward(false)}
        onForward={({ targetAgentId, prompt, autoStart, model, engine, targetUserId }: any) =>
          api.forwardSession(activeSessionId, {
            targetAgentId,
            prompt,
            autoStart,
            model,
            engine,
            targetUserId,
          })
        }
        onForwarded={(result: any) => {
          const session = result?.session;
          if (!session) return;
          // Handed to someone else: it is theirs now, so stay here.
          if (result?.forwardedTo) {
            Alert.alert('Session sent', `Sent to ${result.forwardedTo.username}`);
            return;
          }
          // Reuse the handoff-open path: flips activeAgent + activeSession,
          // stashing targetSessionId in pendingSessionIdRef so the sessions
          // loader honors it instead of clobbering with data[0].id.
          if (typeof handleOpenHandoffSession === 'function') {
            handleOpenHandoffSession(session.agent_id, session.id);
          }
        }}
        onError={(msg: any) => Alert.alert('Forward failed', msg)}
      />

      {/* Engine/Model Picker Sheet — per-session; persists via
              api.setSessionEngine / api.setSessionModel inside the context
              handlers and Alerts on failure. */}
      <SessionEngineModelSheet
        visible={showPicker}
        onClose={() => setShowPicker(false)}
        modelConfig={modelConfig}
        engine={sessionEngine}
        model={sessionModel}
        reasoningEffort={sessionReasoningEffort}
        onSelectEngine={handleEngineChange}
        onSelectModel={handleModelChange}
        onSelectReasoningEffort={handleReasoningEffortChange}
        computerToolOn={sessionComputerToolOn}
        computerToolSetting={sessionComputerToolSetting}
        onToggleComputerTool={handleComputerToolChange}
      />
    </View>
  );
}
const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 8,
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: colors.gray800,
    backgroundColor: colors.gray900 + '80',
  },
  left: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    minWidth: 0,
  },
  menuButton: {
    padding: 8,
    marginRight: 4,
  },
  agentInfo: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  agentDot: {
    width: 12,
    height: 12,
    borderRadius: 6,
  },
  agentName: {
    fontSize: 16,
    fontWeight: '600',
    color: colors.white,
  },
  agentText: {
    flex: 1,
    minWidth: 0,
  },
  sessionRow: { flexDirection: 'row', alignItems: 'center', minWidth: 0 },
  sessionIdBadge: {
    alignSelf: 'flex-start',
    flexShrink: 1,
    flexDirection: 'row',
    alignItems: 'center',
    maxWidth: '100%',
    marginTop: 2,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
    backgroundColor: colors.gray800,
  },
  sessionIdLabel: {
    flexShrink: 0,
    marginRight: 4,
    fontSize: 10,
    color: colors.gray500,
  },
  sessionIdText: {
    flexShrink: 1,
    minWidth: 0,
    fontSize: 10,
    color: colors.gray300,
    fontFamily: 'monospace',
  },
  bellButton: {
    padding: 6,
    marginRight: 4,
  },
  right: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  engineButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: colors.gray800,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  engineDotSmall: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  engineLabel: {
    fontSize: 12,
    color: colors.gray300,
  },
  newButton: {
    backgroundColor: colors.gray800,
    borderRadius: 8,
    padding: 6,
  },
  // Picker modal styles moved to SessionEngineModelSheet.js.
  // Worktree detection badge (header)
  worktreeBadge: {
    paddingHorizontal: 6,
    paddingVertical: 3,
    borderRadius: 10,
    borderWidth: 1,
    minWidth: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  worktreeBadgeOk: {
    backgroundColor: colors.emerald900_40,
    borderColor: colors.emerald900_50,
  },
  worktreeBadgeWarn: {
    backgroundColor: colors.amber900_40,
    borderColor: colors.amber400,
  },
  worktreeBadgeOff: {
    backgroundColor: colors.gray800,
    borderColor: colors.gray700,
  },
  worktreeBadgeText: {
    fontSize: 10,
    fontWeight: '600',
  },
  worktreeBadgeTextOk: { color: colors.emerald400 },
  worktreeBadgeTextWarn: { color: colors.amber400 },
  worktreeBadgeTextOff: { color: colors.gray500 },
  // Worktree hint (inside modal)
  worktreeHint: {
    fontSize: 11,
    paddingHorizontal: 12,
    paddingVertical: 4,
    marginHorizontal: 8,
    marginBottom: 4,
    borderRadius: 4,
  },
  worktreeHintOk: {
    color: colors.emerald400,
    backgroundColor: colors.emerald900_40,
  },
  worktreeHintWarn: {
    color: colors.amber400,
    backgroundColor: colors.amber900_40,
  },
  worktreeHintOff: {
    color: colors.gray500,
    backgroundColor: colors.gray800,
  },
  // Ask-mode badge (header — only shown when read-only mode is on)
  askBadge: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 10,
    borderWidth: 1,
    backgroundColor: colors.blue900_40,
    borderColor: colors.blue400,
  },
  askBadgeText: {
    fontSize: 10,
    fontWeight: '600',
    color: colors.blue400,
  },
});

/**
 * FinalizeBar — single chat action row (Summary, View changes, Build, Finalize, Push).
 *
 * Mirrors the web/mobile reference layout: one horizontal strip directly under
 * TopBar. Voice input lives in MessageInput, not here.
 */
import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  ActivityIndicator,
  StyleSheet,
  Alert,
  Modal,
  Pressable,
  ScrollView,
} from 'react-native';
import AppIcon from './AppIcon';
import { api } from '../utils/api';
import { colors } from '../theme/colors';
import SessionSummarySheet from './SessionSummarySheet';
import {
  sessionControlLabel,
  sessionControlPatch,
  deriveSessionFinalizeMode,
  sessionControlOptionsForProject,
  sessionControlValueForProject,
} from '../utils/finalizeAutomation';
import { sessionControlAppIcon } from '../utils/sessionControlIcons';
import {
  deriveFinalizeButton,
  canPush,
  isFullyValidated,
  hidesShipControls,
} from '../utils/finalizeView';
import { describeRunPhase } from '../utils/finalizeRun';
import { autopilotShipCounter } from '@shared/utils/sessionAutopilot';
import { useApp } from '../context/AppContext';
import { discardBlockedReason } from '@shared/utils/discardChanges';
import { isResolvePrSessionTitle } from '@shared/utils/sessionTitlePr';
import DiscardChangesButton from './DiscardChangesButton';
import SessionQaControl from './SessionQaControl';
import { useNavigation } from '@react-navigation/native';
import { readInheritedFailures, inheritedFailuresLabel } from '@shared/utils/inheritedFailures';
import {
  forcedFullLabel,
  readTestSelection,
  selectedRunLabel,
} from '@shared/utils/testSelectionDisplay';
const PURPLE = '#7C3AED';

function resolveSessionModeFromRow(session: any) {
  const m = session?.session_mode;
  if (
    m === 'design' ||
    m === 'scoping' ||
    m === 'skill-builder' ||
    m === 'consult' ||
    m === 'orchestrate' ||
    m === 'isolated' ||
    m === 'autopilot' ||
    m === 'qa' ||
    m === 'no-guardrails'
  )
    return m;
  return 'chat';
}

export default function FinalizeBar({
  projectId,
  sessionId,
  cardId,
  session,
  sessionAgents = [],
  project = null,
  hosted = false,
  hasChanges = true,
  showViewChanges = true,
  onViewChanges,
  showFinalize = true,
  status,
  phase,
  phases,
  run,
  onChanged,
  onError,
}: any) {
  const [showSummary, setShowSummary] = useState(false);
  const [automation, setAutomation] = useState(() => deriveSessionFinalizeMode(session).automation);
  const [askMode, setAskMode] = useState(() => deriveSessionFinalizeMode(session).askMode);
  const [menuOpen, setMenuOpen] = useState(false);
  const [busy, setBusy] = useState(false); // finalize/cancel in flight (optimistic)
  const [pushing, setPushing] = useState(false);
  const [mode, setMode] = useState(() => resolveSessionModeFromRow(session));
  const { lastFinalizeRunEvent, dismissChangesReady } = useApp();
  const [prCount, setPrCount] = useState(() => Number(session?.finalize_pushed_count) || 0);
  const [liveAutopilot, setLiveAutopilot] = useState<unknown>(() => session?.autopilot ?? null);
  const [unsticking, setUnsticking] = useState(false);
  // Re-sync the dropdown from the session whenever the session changes (the bar
  // is reused across sessions) or these fields change (e.g. session arrived
  // null and loaded later, or another surface updated the mode). Without this,
  // the bar can display and mutate a previous/default mode — and a stale
  // `askMode === false` would skip disabling Ask mode on the server when
  // switching to a non-ask automation, stranding the session in Ask mode.
  useEffect(() => {
    const next = deriveSessionFinalizeMode(session);
    setAutomation(next.automation);
    setAskMode(next.askMode);
    setMode(resolveSessionModeFromRow(session));
    // Keyed on the session id + the fields the bar mirrors; intentionally
    // not the whole session object, so unrelated session updates don't clobber
    // an in-flight optimistic selection.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, session?.finalize_automation, session?.ask_mode, session?.session_mode]);
  useEffect(() => {
    const next = Number(session?.finalize_pushed_count);
    if (Number.isFinite(next) && next >= 0) setPrCount(Math.floor(next));
  }, [sessionId, session?.finalize_pushed_count]);
  useEffect(() => {
    setLiveAutopilot(session?.autopilot ?? null);
  }, [sessionId, session?.autopilot]);
  useEffect(() => {
    if (!sessionId) return;
    if (lastFinalizeRunEvent?.sessionId !== sessionId) return;
    if (lastFinalizeRunEvent?.status !== 'pushed') return;
    api
      .getSession(sessionId)
      .then((row: { finalize_pushed_count?: unknown; autopilot?: unknown }) => {
        const next = Number(row?.finalize_pushed_count);
        if (Number.isFinite(next) && next >= 0) setPrCount(Math.floor(next));
        if (row && 'autopilot' in row) setLiveAutopilot(row.autopilot);
      })
      .catch(() => {
        /* keep last known count */
      });
  }, [sessionId, lastFinalizeRunEvent]);
  // Worktree-backed (dev) OR workflow/no-code project (data-dir design store).
  // Server `can_design_mode` covers the worktree arm; OR in the workflow arm
  // here (the bar has `project`) so stale broadcast rows still enable Design.
  const canDesignMode = !!session?.can_design_mode || project?.mode === 'workflow';
  // Skill Builder is a dev-agent mode; hide it from the picker when this
  // session's agent is a helper (the server rejects it for those roles too).
  const workflowProject = project?.mode === 'workflow';
  const shipCounter = autopilotShipCounter({ autopilot: liveAutopilot }, prCount);
  const sessionAgent =
    (sessionAgents || []).find((a: any) => a.id === session?.agent_id) ||
    (sessionAgents || [])[0] ||
    null;
  const controlOptions = sessionControlOptionsForProject(project, sessionAgent, {
    canUseVm: session?.can_isolated_mode === true,
  });
  const fullyValidated = isFullyValidated(phases);
  const btn = deriveFinalizeButton({ status, fullyValidated, hasChanges });
  const navigation = useNavigation<any>();
  // Only failures already red on the default branch: passed without a fix
  // turn. Tapping opens the breakage card.
  const runPassed = run?.status === 'ready_to_push' || run?.status === 'pushed';
  const inheritedLabel = !btn.inFlight && runPassed ? inheritedFailuresLabel(run) : null;
  const inheritedCardId = inheritedLabel ? readInheritedFailures(run)?.cardId : null;
  const selectedLabel = !btn.inFlight && runPassed ? selectedRunLabel(run) : null;
  const forcedFull =
    !btn.inFlight && runPassed && !selectedLabel ? forcedFullLabel(readTestSelection(run)) : null;
  const pushEnabled = canPush({ status, hasChanges }) && !!run?.id;
  const pushLabel = 'Push changes';
  const selectedValue = sessionControlValueForProject(project, {
    sessionMode: mode,
    askMode,
    automation,
  });
  const consultActive = selectedValue === 'consult' || selectedValue === 'orchestrate';
  const shipControlsHidden = hidesShipControls(selectedValue, mode);
  const dropdownLabel = sessionControlLabel(selectedValue);
  const reportError = useCallback(
    (msg: any) => {
      if (onError) onError(msg);
      else Alert.alert('Runner', msg);
    },
    [onError],
  );
  const selectAutomation = useCallback(
    async (value: any) => {
      setMenuOpen(false);
      if (value === 'design' && !canDesignMode) return;
      // Collapse the (possibly multi-axis) change into ONE atomic PATCH. Applying
      // the axes as separate calls risked a partial commit — e.g. clearing ship
      // intent succeeds but the mode switch then fails its worktree check — and
      // the old per-step revert could even desync local state from a server that
      // already changed one axis. A single transactional call is all-or-nothing.
      const patch = sessionControlPatch({ sessionMode: mode, askMode, automation }, value, {
        project,
      });
      if (!sessionId || patch === null) return;
      // Snapshot for revert; the server applies the patch atomically, so on
      // failure nothing changed server-side and we restore every local axis.
      const prev = { mode, askMode, automation };
      if (patch.session_mode !== undefined) setMode(patch.session_mode); // optimistic
      if (patch.ask_mode !== undefined) setAskMode(patch.ask_mode);
      if (patch.finalize_automation !== undefined) setAutomation(patch.finalize_automation);
      try {
        await api.updateSession(sessionId, patch);
        onChanged?.();
      } catch (err: any) {
        setMode(prev.mode);
        setAskMode(prev.askMode);
        setAutomation(prev.automation);
        reportError(err?.message || 'Failed to update session mode');
      }
    },
    [sessionId, mode, automation, askMode, canDesignMode, project, onChanged, reportError],
  );
  const handleUnstick = useCallback(async () => {
    if (!sessionId || unsticking) return;
    setUnsticking(true);
    try {
      await api.unstickSessionAutopilot(sessionId);
      await onChanged?.();
    } catch (err: any) {
      reportError(err?.message || 'Failed to unstick Autopilot');
    } finally {
      setUnsticking(false);
    }
  }, [sessionId, unsticking, onChanged, reportError]);
  const handleFinalize = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (btn.inFlight) {
        if (run?.id) await api.cancelFinalizeRun(projectId, run.id);
      } else if (cardId) {
        await api.startFinalizeRun(projectId, cardId);
      } else {
        await api.startFinalizeRunForSession(projectId, sessionId);
      }
      await onChanged?.();
    } catch (err: any) {
      reportError(err?.message || 'Failed to start runner');
    } finally {
      setBusy(false);
    }
  }, [busy, btn.inFlight, run?.id, cardId, projectId, sessionId, onChanged, reportError]);
  const doPush = useCallback(
    async (force: any) => {
      if (!run?.id) return;
      setPushing(true);
      try {
        await api.pushFinalizeRun(projectId, run.id, { force });
        await onChanged?.();
      } catch (err: any) {
        reportError(err?.message || 'Failed to push');
      } finally {
        setPushing(false);
      }
    },
    [run?.id, projectId, onChanged, reportError],
  );
  const handlePush = useCallback(() => {
    if (!pushEnabled || pushing) return;
    if (fullyValidated) {
      doPush(false);
    } else {
      Alert.alert(
        pushLabel,
        'Review and checks have not both passed. Push the branch and open a PR anyway?',
        [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Push anyway', style: 'destructive', onPress: () => doPush(true) },
        ],
      );
    }
  }, [pushEnabled, pushing, fullyValidated, pushLabel, doPush]);
  return (
    <View style={styles.bar}>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.row}
        keyboardShouldPersistTaps="handled"
      >
        <TouchableOpacity
          style={styles.outlineBtn}
          onPress={() => setShowSummary(true)}
          accessibilityRole="button"
          accessibilityLabel="Open session summary"
        >
          <AppIcon name="information-circle-outline" size={12} color={colors.gray400} />
          <Text style={styles.outlineBtnText}>Summary</Text>
        </TouchableOpacity>

        {showViewChanges &&
          !workflowProject &&
          !consultActive &&
          typeof onViewChanges === 'function' && (
            <TouchableOpacity
              style={styles.outlineBtn}
              onPress={onViewChanges}
              accessibilityRole="button"
              accessibilityLabel="View code changes for this session"
            >
              <AppIcon name="git-compare-outline" size={12} color={colors.gray400} />
              <Text style={styles.outlineBtnText}>Changes</Text>
            </TouchableOpacity>
          )}

        {showFinalize && projectId ? (
          <>
            {/* Session mode dropdown — always shown; ship controls hidden on workflow projects. */}
            <TouchableOpacity
              style={styles.dropdown}
              onPress={() => setMenuOpen(true)}
              disabled={!sessionId}
              testID="finalize-automation-select"
            >
              <AppIcon
                name={sessionControlAppIcon(selectedValue)}
                size={12}
                color={colors.gray400}
              />
              <Text style={styles.dropdownText} numberOfLines={1}>
                {dropdownLabel}
              </Text>
              <AppIcon name="chevron-down" size={12} color={colors.gray400} />
            </TouchableOpacity>

            {!workflowProject && !shipControlsHidden && mode === 'autopilot' ? (
              <>
                <TouchableOpacity
                  testID="autopilot-unstick-button"
                  accessibilityRole="button"
                  accessibilityLabel="Unstick Autopilot"
                  onPress={() => void handleUnstick()}
                  disabled={unsticking}
                  style={[styles.unstickBtn, unsticking && styles.btnDisabled]}
                >
                  {unsticking ? (
                    <ActivityIndicator size="small" color={colors.amber400} />
                  ) : (
                    <AppIcon name="arrow-redo-outline" size={12} color={colors.amber400} />
                  )}
                  <Text style={styles.unstickBtnText}>
                    {unsticking ? 'Unsticking…' : 'Unstick'}
                  </Text>
                </TouchableOpacity>
                <View
                  style={styles.prCounter}
                  testID="autopilot-pr-counter"
                  accessibilityLabel={shipCounter.label}
                >
                  <AppIcon
                    name={shipCounter.mainline ? 'git-commit-outline' : 'git-pull-request-outline'}
                    size={12}
                    color={colors.emerald300}
                  />
                  <Text style={styles.prCounterText}>{shipCounter.label}</Text>
                </View>
              </>
            ) : !workflowProject && !shipControlsHidden ? (
              <>
                {/* Finalize / Stop */}
                <TouchableOpacity
                  style={[
                    styles.finalizeBtn,
                    btn.tone === 'busy' && styles.finalizeBtnBusy,
                    btn.tone === 'done' && styles.finalizeBtnDone,
                    btn.disabled && !btn.inFlight && styles.btnDisabled,
                  ]}
                  onPress={handleFinalize}
                  disabled={btn.disabled && !btn.inFlight}
                  testID="finalize-code-changes-button"
                >
                  {busy || btn.inFlight ? (
                    <ActivityIndicator size="small" color={colors.white} />
                  ) : (
                    <AppIcon
                      name={btn.tone === 'done' ? 'checkmark-circle' : 'flask-outline'}
                      size={12}
                      color={colors.white}
                    />
                  )}
                  <Text style={styles.finalizeText}>
                    {busy && !btn.inFlight ? 'Starting' : btn.label}
                  </Text>
                </TouchableOpacity>

                {/* Push */}
                <TouchableOpacity
                  style={[styles.pushBtn, (!pushEnabled || pushing) && styles.btnDisabled]}
                  onPress={handlePush}
                  disabled={!pushEnabled || pushing}
                  testID="finalize-push-button"
                  accessibilityLabel="Push changes"
                >
                  {pushing ? (
                    <ActivityIndicator size="small" color={colors.emerald300} />
                  ) : (
                    <AppIcon name="cloud-upload-outline" size={12} color={colors.emerald300} />
                  )}
                  <Text style={styles.pushText} numberOfLines={1}>
                    {pushLabel}
                  </Text>
                </TouchableOpacity>

                {/* Discard (not for Resolve-PR sessions: their PR is open, so the server refuses) */}
                {sessionId && !isResolvePrSessionTitle(session?.name) ? (
                  <DiscardChangesButton
                    sessionId={sessionId}
                    blockedReason={discardBlockedReason({
                      sessionId,
                      finalizeInFlight: btn.inFlight || busy,
                      readyToPush: status === 'ready_to_push',
                    })}
                    onDiscarded={({ sessionId: id }) => {
                      dismissChangesReady(id);
                      void onChanged?.();
                    }}
                    onError={reportError}
                  />
                ) : null}
              </>
            ) : null}
            {/* Not gated on Consult: a shipped session flips to Consult,
                which is when the post-merge button is needed. */}
            {sessionId &&
            !workflowProject &&
            mode !== 'qa' &&
            Number(session?.use_worktree ?? 1) !== 0 ? (
              <SessionQaControl
                sessionId={sessionId}
                sessionState={session?.state ?? null}
                onOpenPlan={(planId) => navigation.navigate('Qa', { projectId, project, planId })}
                onError={reportError}
              />
            ) : null}
          </>
        ) : null}
      </ScrollView>

      {/* Live status line while a run is active */}
      {showFinalize &&
        !workflowProject &&
        !shipControlsHidden &&
        mode !== 'autopilot' &&
        btn.inFlight && <Text style={styles.statusLine}>{describeRunPhase(status, phase)}…</Text>}

      {showFinalize && inheritedLabel ? (
        <Text
          style={styles.statusLine}
          testID="finalize-inherited-failures"
          onPress={
            inheritedCardId
              ? () => navigation.navigate('Kanban', { projectId, project, cardId: inheritedCardId })
              : undefined
          }
        >
          {inheritedLabel}
        </Text>
      ) : null}

      {showFinalize && selectedLabel ? (
        <Text style={[styles.statusLine, styles.selectedLine]} testID="finalize-selected-run">
          {selectedLabel}
        </Text>
      ) : null}
      {showFinalize && forcedFull ? (
        <Text
          style={[styles.statusLine, styles.forcedFullLine]}
          numberOfLines={1}
          testID="finalize-forced-full"
        >
          {forcedFull}
        </Text>
      ) : null}

      <SessionSummarySheet
        visible={showSummary}
        onClose={() => setShowSummary(false)}
        sessionId={sessionId}
        sessionAgents={sessionAgents}
      />

      {/* Build dropdown menu */}
      {showFinalize && projectId ? (
        <Modal
          visible={menuOpen}
          transparent
          animationType="fade"
          onRequestClose={() => setMenuOpen(false)}
        >
          <Pressable style={styles.menuBackdrop} onPress={() => setMenuOpen(false)}>
            <View style={styles.menu}>
              <ScrollView>
                {controlOptions.map((opt: any) => {
                  const active = opt.value === selectedValue;
                  const optDisabled = opt.value === 'design' && !canDesignMode;
                  return (
                    <TouchableOpacity
                      key={opt.value}
                      style={[
                        styles.menuItem,
                        active && styles.menuItemActive,
                        optDisabled && styles.menuItemDisabled,
                      ]}
                      disabled={optDisabled}
                      onPress={() => selectAutomation(opt.value)}
                    >
                      <View style={styles.menuItemRow}>
                        <AppIcon
                          name={sessionControlAppIcon(opt.value)}
                          size={16}
                          color={active ? colors.indigo300 : colors.gray400}
                          style={styles.menuItemIcon}
                        />
                        <View style={styles.menuItemText}>
                          <Text
                            style={[styles.menuItemLabel, active && styles.menuItemLabelActive]}
                          >
                            {opt.label}
                          </Text>
                          <Text style={styles.menuItemDesc}>
                            {optDisabled
                              ? 'Needs a session with an isolated worktree'
                              : opt.description}
                          </Text>
                        </View>
                      </View>
                    </TouchableOpacity>
                  );
                })}
              </ScrollView>
            </View>
          </Pressable>
        </Modal>
      ) : null}
    </View>
  );
}
const styles = StyleSheet.create({
  bar: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderBottomWidth: 1,
    borderBottomColor: colors.gray800,
    backgroundColor: colors.gray950,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingRight: 4,
  },
  outlineBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 5,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
    backgroundColor: colors.gray900,
  },
  outlineBtnText: {
    fontSize: 10,
    fontWeight: '600',
    color: colors.gray200,
  },
  dropdown: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingHorizontal: 7,
    paddingVertical: 5,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
    backgroundColor: colors.gray900,
  },
  dropdownText: {
    fontSize: 10,
    fontWeight: '600',
    color: colors.gray200,
    maxWidth: 64,
  },
  finalizeBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 6,
    backgroundColor: PURPLE,
    minHeight: 28,
  },
  finalizeBtnBusy: {
    backgroundColor: colors.red500 || '#ef4444',
  },
  finalizeBtnDone: {
    backgroundColor: colors.emerald600 || '#059669',
  },
  finalizeText: {
    color: colors.white,
    fontSize: 10,
    fontWeight: '600',
  },
  pushBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 5,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.emerald700 || 'rgba(4,120,87,0.6)',
    backgroundColor: 'rgba(6,78,59,0.4)',
    flexShrink: 1,
    maxWidth: 118,
  },
  pushText: {
    color: colors.emerald300 || '#6ee7b7',
    fontSize: 10,
    fontWeight: '600',
    flexShrink: 1,
  },
  prCounter: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 5,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.emerald700 || 'rgba(4,120,87,0.6)',
    backgroundColor: 'rgba(6,78,59,0.4)',
  },
  prCounterText: {
    color: colors.emerald300 || '#6ee7b7',
    fontSize: 10,
    fontWeight: '600',
  },
  unstickBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 5,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.amber400,
    backgroundColor: colors.amber900_40,
  },
  unstickBtnText: {
    color: colors.amber400,
    fontSize: 10,
    fontWeight: '600',
  },
  btnDisabled: {
    opacity: 0.45,
  },
  selectedLine: { color: colors.sky300 },
  forcedFullLine: { color: colors.gray400 },
  statusLine: {
    marginTop: 6,
    fontSize: 11,
    color: colors.amber400,
  },
  menuBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.45)',
    justifyContent: 'center',
    paddingHorizontal: 24,
  },
  menu: {
    backgroundColor: colors.gray900,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.gray700,
    maxHeight: 360,
    overflow: 'hidden',
  },
  menuItem: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: colors.gray800,
  },
  menuItemRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  menuItemIcon: {
    marginTop: 1,
  },
  menuItemText: {
    flex: 1,
    minWidth: 0,
  },
  menuItemActive: {
    backgroundColor: 'rgba(99,102,241,0.18)',
  },
  menuItemDisabled: {
    opacity: 0.4,
  },
  menuItemLabel: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.gray200,
  },
  menuItemLabelActive: {
    color: colors.indigo300 || '#a5b4fc',
  },
  menuItemDesc: {
    fontSize: 11,
    color: colors.gray500,
    marginTop: 2,
  },
});

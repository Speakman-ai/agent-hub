/**
 * FinalizeBar: the session's ship controls (Summary, View changes, Build,
 * Finalize, Push) and the run's status lines.
 *
 * `part="all"` is one horizontal strip. The chat screen splits it: `actions`
 * renders the buttons as rows of its Actions menu, `status` keeps the run
 * status lines above the chat so a running Finalize stays visible.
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
import { useApp } from '../context/AppContext';
import { discardBlockedReason } from '@shared/utils/discardChanges';
import { isResolvePrSessionTitle } from '@shared/utils/sessionTitlePr';
import { desktopRunFinalizeBlock } from '@shared/utils/desktopRunSession';
import { desktopRunControlBlock } from '@shared/utils/desktopRunModes';
import DiscardChangesButton from './DiscardChangesButton';
import SessionQaControl from './SessionQaControl';
import { useNavigation } from '@react-navigation/native';
import { finalizeReviewEngineOffer } from '@shared/utils/finalizePhaseDetail';
import { FinalizeEngineChoice } from './FinalizeReviewEngine';
import { readInheritedFailures, inheritedFailuresLabel } from '@shared/utils/inheritedFailures';
import {
  forcedFullLabel,
  readTestSelection,
  selectedRunLabel,
} from '@shared/utils/testSelectionDisplay';
const PURPLE = '#7C3AED';

export const PUSH_NEEDS_FINALIZE_MESSAGE =
  'Run Finalize first. Pushing before it passes is only available in Build sessions.';

function resolveSessionModeFromRow(session: any) {
  const m = session?.session_mode;
  if (
    m === 'design' ||
    m === 'scoping' ||
    m === 'skill-builder' ||
    m === 'consult' ||
    m === 'orchestrate' ||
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
  part = 'all',
}: any) {
  const showButtons = part !== 'status';
  const showStatus = part !== 'actions';
  const asMenu = part === 'actions';
  const [showSummary, setShowSummary] = useState(false);
  const [automation, setAutomation] = useState(() => deriveSessionFinalizeMode(session).automation);
  const [askMode, setAskMode] = useState(() => deriveSessionFinalizeMode(session).askMode);
  const [menuOpen, setMenuOpen] = useState(false);
  const [busy, setBusy] = useState(false); // finalize/cancel in flight (optimistic)
  const [pushing, setPushing] = useState(false);
  const [mode, setMode] = useState(() => resolveSessionModeFromRow(session));
  const { dismissChangesReady } = useApp();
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
  // Worktree-backed (dev) OR workflow/no-code project (data-dir design store).
  // Server `can_design_mode` covers the worktree arm; OR in the workflow arm
  // here (the bar has `project`) so stale broadcast rows still enable Design.
  const canDesignMode = !!session?.can_design_mode || project?.mode === 'workflow';
  // Skill Builder is a dev-agent mode; hide it from the picker when this
  // session's agent is a helper (the server rejects it for those roles too).
  const workflowProject = project?.mode === 'workflow';
  const sessionAgent =
    (sessionAgents || []).find((a: any) => a.id === session?.agent_id) ||
    (sessionAgents || [])[0] ||
    null;
  const controlOptions = sessionControlOptionsForProject(project, sessionAgent);
  const fullyValidated = isFullyValidated(phases);
  const btn = deriveFinalizeButton({ status, fullyValidated, hasChanges });
  // A desktop-run session moves to the Hub on Finalize, and only the desktop
  // app on its own machine can push its branch. A phone is never that machine.
  const desktopBlock = desktopRunFinalizeBlock(session, null);
  const navigation = useNavigation<any>();
  // Only failures already red on the default branch: passed without a fix
  // turn. Tapping opens the breakage card.
  const runPassed = run?.status === 'ready_to_push' || run?.status === 'pushed';
  const inheritedLabel = !btn.inFlight && runPassed ? inheritedFailuresLabel(run) : null;
  const inheritedCardId = inheritedLabel ? readInheritedFailures(run)?.cardId : null;
  const selectedLabel = !btn.inFlight && runPassed ? selectedRunLabel(run) : null;
  const forcedFull =
    !btn.inFlight && runPassed && !selectedLabel ? forcedFullLabel(readTestSelection(run)) : null;
  // Without a Finalize run a Build session still pushes directly through the
  // session endpoint, as on the web; other levels are refused in handlePush.
  const pushEnabled = canPush({ status, hasChanges });
  // The machine review could not start the reviewer's engine: offer the ones that can.
  const engineOffer = btn.inFlight ? null : finalizeReviewEngineOffer(run?.phase_detail, status);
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
      if (desktopRunControlBlock(session, value)) return;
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
    [sessionId, session, mode, automation, askMode, canDesignMode, project, onChanged, reportError],
  );
  const handleFinalize = useCallback(async () => {
    if (busy) return;
    if (desktopBlock && !btn.inFlight) {
      reportError(desktopBlock);
      return;
    }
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
  }, [
    busy,
    btn.inFlight,
    desktopBlock,
    run?.id,
    cardId,
    projectId,
    sessionId,
    onChanged,
    reportError,
  ]);
  const doPush = useCallback(
    async (force: any) => {
      setPushing(true);
      try {
        if (run?.id) await api.pushFinalizeRun(projectId, run.id, { force });
        else await api.pushSessionToGithub(projectId, sessionId, { force: true });
        await onChanged?.();
      } catch (err: any) {
        reportError(err?.message || 'Failed to push');
      } finally {
        setPushing(false);
      }
    },
    [run?.id, projectId, sessionId, onChanged, reportError],
  );
  const handlePush = useCallback(() => {
    if (!pushEnabled || pushing) return;
    if (fullyValidated) {
      doPush(false);
    } else if (automation !== 'manual') {
      // Pushing before Finalize passed is only offered in Build sessions.
      Alert.alert(pushLabel, PUSH_NEEDS_FINALIZE_MESSAGE);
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
  }, [pushEnabled, pushing, fullyValidated, automation, pushLabel, doPush]);
  const statusLines =
    showFinalize &&
    ((!workflowProject && !shipControlsHidden && btn.inFlight) ||
      (engineOffer && projectId && sessionId) ||
      inheritedLabel ||
      selectedLabel ||
      forcedFull);
  if (!showButtons && !statusLines) return null;
  const buttons = (
    <>
      <TouchableOpacity
        style={[styles.outlineBtn, asMenu && styles.menuRowBtn]}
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
            style={[styles.outlineBtn, asMenu && styles.menuRowBtn]}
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
            style={[styles.dropdown, asMenu && styles.menuRowBtn]}
            onPress={() => setMenuOpen(true)}
            disabled={!sessionId}
            testID="finalize-automation-select"
          >
            <AppIcon name={sessionControlAppIcon(selectedValue)} size={12} color={colors.gray400} />
            <Text style={styles.dropdownText} numberOfLines={1}>
              {dropdownLabel}
            </Text>
            <AppIcon name="chevron-down" size={12} color={colors.gray400} />
          </TouchableOpacity>

          {!workflowProject && !shipControlsHidden ? (
            <>
              {/* Finalize / Stop */}
              <TouchableOpacity
                style={[
                  styles.finalizeBtn,
                  asMenu && styles.menuRowBtn,
                  btn.tone === 'busy' && styles.finalizeBtnBusy,
                  btn.tone === 'done' && styles.finalizeBtnDone,
                  (btn.disabled || desktopBlock) && !btn.inFlight && styles.btnDisabled,
                ]}
                onPress={handleFinalize}
                // Stays pressable when only the desktop rule blocks it, to say why.
                disabled={btn.disabled && !btn.inFlight && !desktopBlock}
                accessibilityHint={desktopBlock ?? undefined}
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
                style={[
                  styles.pushBtn,
                  asMenu && styles.menuRowBtn,
                  (!pushEnabled || pushing) && styles.btnDisabled,
                ]}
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
    </>
  );
  return (
    <View style={asMenu ? styles.menuColumn : styles.bar} testID={`finalize-bar-${part}`}>
      {!showButtons ? null : asMenu ? (
        buttons
      ) : (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.row}
          keyboardShouldPersistTaps="handled"
        >
          {buttons}
        </ScrollView>
      )}

      {!showStatus ? null : (
        <>
          {/* Live status line while a run is active */}
          {showFinalize && !workflowProject && !shipControlsHidden && btn.inFlight && (
            <Text style={styles.statusLine}>
              {describeRunPhase(status, phase, run?.phase_detail)}…
            </Text>
          )}

          {showFinalize && engineOffer && projectId && sessionId ? (
            <View style={styles.engineOffer} testID="finalize-bar-review-engine">
              <Text style={styles.engineOfferText}>{engineOffer.message}</Text>
              <FinalizeEngineChoice
                projectId={projectId}
                cardId={cardId ?? null}
                sessionId={sessionId}
                machine={engineOffer.machine}
                engineChoices={engineOffer.engineChoices}
              />
            </View>
          ) : null}

          {showFinalize && inheritedLabel ? (
            <Text
              style={styles.statusLine}
              testID="finalize-inherited-failures"
              onPress={
                inheritedCardId
                  ? () =>
                      navigation.navigate('Kanban', { projectId, project, cardId: inheritedCardId })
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
        </>
      )}

      {showButtons ? (
        <SessionSummarySheet
          visible={showSummary}
          onClose={() => setShowSummary(false)}
          sessionId={sessionId}
          sessionAgents={sessionAgents}
        />
      ) : null}

      {/* Build dropdown menu */}
      {showButtons && showFinalize && projectId ? (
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
                  const desktopBlock = desktopRunControlBlock(session, opt.value);
                  const optDisabled = (opt.value === 'design' && !canDesignMode) || !!desktopBlock;
                  return (
                    <TouchableOpacity
                      key={opt.value}
                      testID={`finalize-automation-option-${opt.value}`}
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
                            {desktopBlock ??
                              (optDisabled
                                ? 'Needs a session with an isolated worktree'
                                : opt.description)}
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
  engineOffer: { paddingHorizontal: 10, paddingVertical: 6 },
  engineOfferText: { color: colors.amber400, fontSize: 12 },
  bar: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderBottomWidth: 1,
    borderBottomColor: colors.gray800,
    backgroundColor: colors.gray950,
  },
  menuColumn: {
    gap: 6,
    paddingBottom: 4,
  },
  // Full-width rows with a touch-sized height when the buttons sit in the Actions menu.
  menuRowBtn: {
    alignSelf: 'stretch',
    maxWidth: undefined,
    minHeight: 36,
    paddingHorizontal: 10,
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

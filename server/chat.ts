import {
  parseBrowserDialogOptions,
  BROWSER_DIALOG_ARGUMENTS,
  type BrowserDialogOptions,
} from './browser-dialogs.js';
import { projectHasGithubRemote } from './github-remote-check.js';
import {
  decorateHubForwardEvent,
  getHubRelaySession,
  HUB_RELAY_BACKGROUND_MODE,
} from './hub-relay-store.js';
import { localSessionMoveRefusal } from './desktop-runner/local-session-handoff.js';
import {
  beginLocalProjectTurn,
  localProjectTurnRefusal,
  type LocalProjectTurn,
} from './project-link-transfer.js';
import { logToolError } from './tool-errors.js';
import type { TurnRulesContext } from '../shared/utils/desktopRunnerProtocol.js';
import {
  desktopRunnerRulesFor,
  desktopRunnerSystemPromptFor,
  desktopRunnerFinalizeAutomationFor,
  desktopRunnerSessionModeFor,
  desktopRunnerTurnAccessFor,
  desktopRunnerWorktreeFor,
  isCloudRunLocalSession,
} from './desktop-runner/turn-context.js';
import { getLocalPreviewContext } from './desktop-runner/local-preview.js';
import { desktopRunPreviewStep } from './desktop-runner/local-preview-react.js';
import {
  devtoolsAvailableFor,
  devtoolsPromptSection,
  endDevtoolsTurn,
  getDevtoolsContext,
  runDevtoolsReActStep,
} from './devtools/devtools-react.js';
import { agentActivity, releasingAfter, scheduleAgentTurn } from './devtools/agent-activity.js';
import {
  CLOUD_INSPECT_OP_SET,
  parseDevtoolsAction,
  type DevtoolsAction,
} from '../shared/utils/devtoolsTool.js';
import { parseEditorAction, type EditorOpenAction } from '../shared/utils/editorTool.js';
import { EDITOR_PROMPT_SECTION, runEditorReActStep } from './devtools/editor-react.js';
import { isCloudInspectOp, runCloudInspectStep } from './browser-devtools.js';
import {
  chromePromptSectionFor,
  parseChromeAction,
  runChromeReActStep,
  type ChromeAction,
} from './chrome-extension/chrome-react.js';
import { chromeTransportFor } from './chrome-extension/session-transport.js';
import {
  createChromeConnect,
  createRelayedChromeConnect,
} from './chrome-extension/chrome-connect-handoff.js';
import {
  chromeSessionLive,
  createChromeSessionGate,
  createRelayedChromeSessionGate,
} from './chrome-extension/chrome-session-grant.js';
import {
  resolveScreenshotDataDir,
  saveBrowserScreenshot,
  screenshotObservationLines,
} from './browser-screenshot-store.js';
import { localDevServerSpecFromConfig } from './desktop-runner/hub-preview.js';
import { desktopRunnerRegistry } from './desktop-runner/registry.js';
import { isHostedTerminalEnabled } from './terminal/hosted-terminal.js';
import {
  runDesktopRunnerTurn,
  type DesktopRunnerTurnOutcome,
  desktopTurnNeverRan,
} from './desktop-runner/cloud-turn.js';
import { desktopTurnAccess } from './desktop-runner/turn-access.js';
import { DESKTOP_RUN_ADVISORS_REFUSAL } from './desktop-runner/session-create.js';
import { DEFAULT_SKILLS_DIR } from './routes/skills.js';
import {
  DESKTOP_HANDOFF_IN_FLIGHT_MESSAGE,
  desktopHandoffInFlight,
  desktopRunnerState,
  desktopRunnerTarget,
  desktopTurnDecision,
} from './desktop-runner/session-runner.js';
import { desktopHeldTurnStore, heldTurnPayload } from './desktop-runner/held-turns.js';
import {
  encodeDesktopSentFrom,
  holdQueueWhileMachineBusy,
  isQueueHeldForBusyMachine,
  machineBusyQueuedNote,
  type DesktopSentFrom,
} from './desktop-runner/queued-messages.js';
import {
  desktopTurnSourceLabel,
  machineLabelOf,
  type DesktopTurnSourceKind,
} from './desktop-runner/turn-policy.js';
import { pollerSkipFromDecision } from './session-pollers/session-poller-scheduler.js';
import { historyForBootstrap } from './session-handoff-messages.js';
import {
  SESSION_MOVE_IN_FLIGHT_MESSAGE,
  sessionMoveInFlight,
} from './desktop-runner/session-move.js';
import type { LocalTurnSnapshot } from './desktop-runner/turn-snapshot.js';
import { SESSION_POLLER_PROMPT_GUIDANCE } from './session-pollers/session-poller-prompt.js';
import { spawn } from 'child_process';
import type { ChildProcess } from 'child_process';
import { readFileSync, existsSync, mkdirSync, copyFileSync } from 'fs';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { resolveSessionFinalizeAutomation } from './finalize/automation.js';
import { isBootResumePending } from './boot-resume-pending.js';
import { currentDbHandle, getDb, stmts as _stmts } from './db.js';
import {
  recordContextTurn,
  recordRuleRequested,
  rulesUsageFromResolved,
  recordReportedContext,
  recordReportedContextWindow,
} from './session-context-usage.js';
import { trackChild } from './process-groups.js';
import { endChildStdin } from './child-stdin.js';
import { wrapHostChildProcess, type ActiveChatProcess } from './active-chat-process.js';
import {
  buildEphemeralBackgroundBashHaltNotice,
  buildEphemeralBackgroundBashNotice,
  buildEphemeralBackgroundBashRecoveryPrompt,
  clearEphemeralBackgroundBash,
  isBackgroundBashToolUse,
  noteBashOutputToolUse,
  noteEphemeralBackgroundBashToolResult,
  noteKillShellToolUse,
  peekEphemeralBackgroundBash,
  planEphemeralBackgroundBashRecovery,
  recordEphemeralBackgroundBash,
} from './ephemeral-background-bash.js';
import {
  buildHeldCompletionsNotice,
  buildHeldCompletionsTurnEndNotice,
  buildWatchTurnEndNotice,
  type WakePromptShell,
  type WatchedShellSummary,
} from './background-shells/background-shell-watch.js';
import { computeSessionNeedsInput } from './session-needs-input.js';
import { askHubForwardRefusal } from './hub-forward-check.js';
import { gatewayLinkFor, refreshHubAgents } from './hub-gateway.js';
import { createStreamParser, forwardEvent } from './stream-parser.js';
import { createSpendRecorder, type SpendRecorder } from './spend-ledger.js';
import { shouldPersistStreamEvent } from './benign-stream-events.js';
import { clampPayload } from './session-events-store.js';
import { buildSessionEventBroadcast } from './session-event-broadcast.js';
import { offloadToolResultImages } from './tool-result-images.js';
import config, { resolveAgentHubApiBaseForSpawn, resolveGrokSpawnModel } from './config.js';
import { checkModelCliSupport, explainCliVersionError } from './engine-cli-version.js';
import { systemNoticeEchoRefusal } from './system-notice-echo.js';
import { cursorSandboxArgs } from './cursor-sandbox-args.js';
import { resolveSessionCliSpawnEnv, EngineAuthRequiredError } from './per-user-cli-spawn.js';
import { resolveEffectiveEngineAndModel, resolveEffectiveModel } from './effective-model.js';
import {
  resolveProjectPaths,
  contextFilePath,
  resolveWorkspaceSkillsDir,
} from './project-paths.js';
import { getWikiContext } from './wiki.js';
import { applyLinkedBoardSpawnEnv } from './linked-remote.js';
import { refreshRemoteWikiContext, remoteWikiContextFor } from './remote-wiki-context.js';
import { WRITING_STYLE_BLOCK, WRITING_STYLE_FOLLOW_UP_BLOCK } from './writing-style-prompt.js';
import { getMemoryContext, appendDailyNote, reconcileMemoryAfterSession } from './memory.js';
import { listEnabledSkills } from './agent-skills-list.js';
import { summarizeTranscript, buildTranscript } from './routes/sessions.js';
import { writeHooksConfig, removeStaleMcpConfigFile } from './hooks.js';
import { getSessionOwner, localAutomationOwner } from './session-ownership.js';
import { sessionOwnerHasOnePassword } from './onepassword-session.js';
import { serverAgentPrefsForUser } from './hub-assistant.js';
import {
  serverAgentSkillScopeForSession,
  widenAllowedSkills,
  type ServerAgentSkillScope,
} from './server-agent-skills.js';
import type { ServerAgentPrefs } from './user-preferences-store.js';
import { isDevServerConfigured } from './dev-server-config.js';
import { createUploadStore } from './upload-store.js';
import { ensureLocalUpload } from './chat-image-staging.js';
import { loadTurnAttachments, turnAttachmentRefs } from './desktop-runner/turn-attachments.js';
import type { SessionEnv } from './session-env/session-env.js';
import type { SessionEnvEnsureOpts } from './session-env/session-env-manager.js';
import { emitSessionWorkspaceProgress } from './session-env/session-env-progress.js';
import {
  formatSessionStartupPromptSection,
  getSessionStartupStatus,
  resolveSessionStartupCommands,
} from './session-env/session-startup-hooks.js';
import { resolveSessionPrUrl } from './session-title-pr.js';
import { maybeFinalizeAutoReviewSession } from './native-pr/auto-review-lifecycle.js';
import { maybeArchiveWikiDocSession } from './wiki-doc-session.js';
import { maybeArchiveQaRunSession } from './qa-run-session-archive.js';
import { getActiveAccessToken } from './github-connections-store.js';
import {
  isGoogleReactSurface,
  runGoogleReadAction,
  type GoogleReactSurface,
} from './google-react.js';
import {
  resolveOAuthAppCredentials,
  applyGithubSpawnCredentials,
  applyReviewerSpawnIsolation,
  applyReviewerRoleLock,
} from './spawn-github-credentials.js';
import { resolveGithubSpawnToken } from './github-spawn-token-resolver.js';
import { getRepoOwnerForCwd } from './github-remote-owner.js';
import {
  handleMultiAgentChat,
  initSessionMultiAgent,
  sessionHasAdvisors,
  activeMultiAgentRounds,
} from './session-multi-agent.js';
import {
  detectCloseCardBlock,
  describeCloseCardReason,
  handleCardAutoClose,
} from './card-auto-close.js';
import { detectPreviewBlock, describePreviewReason } from './preview/preview-block.js';
import {
  clearMutatingToolUses,
  flushScheduledPreviewRefresh,
  handleMutatingToolUseForCodeChange,
  noteMutatingToolUse,
  refreshPreviewAfterMutatingToolResult,
} from './code-change-tracker.js';
import {
  notePreviewWatchToolResult,
  notePreviewWatchToolUse,
} from './preview/preview-watch-nudge.js';
import {
  resolveTurnEndError,
  planTransientErrorRetry,
  buildTurnErrorContinuationPrompt,
  buildTransientRetryNotice,
  buildTurnErrorHaltNotice,
} from './turn-error.js';
import {
  planEngineFailover,
  buildEngineFailoverNotice,
  buildNoFailoverEngineNotice,
  classifyEngineFailure,
  parseUsageResetAtMs,
  formatFailoverLogLine,
} from './engine-failover.js';
import {
  parseExhaustedEngines,
  serializeExhaustedEngines,
  activeExhaustedEngines,
  recordExhaustedEngine,
  clearExhaustedEngine,
} from './session-failover-memory.js';
import { createCursorChatBounded } from './cursor-create-chat.js';
import { warmCursorAuthForSpawn } from './cursor-auth-warm.js';
import { probeAllEngineAvailability, type SupportedEngine } from './engine-availability.js';
import { sessionHasActiveUserPreview } from './preview/preview-worktree-sync.js';
import { syncPreviewAfterWorktreeTurnIfDirty } from './code-change-tracker.js';
import { followCheckedOutBranch, takeBranchFollowNotice } from './session-branch-follow.js';
import { markProactiveMessagesSeen, proactiveContextForTurn } from './proactive/prompt-context.js';
import {
  markHeldQueuedMessagesDelivered,
  peekHeldQueuedMessages,
  prependHeldQueuedMessages,
  withHeldAttachments,
} from './held-queued-messages.js';
import {
  markMessagingPrefsSeen,
  messagingPreferenceLabels,
  messagingPrefsContextForTurn,
} from './proactive/messaging-prefs-prompt.js';
import { beginTurnTail, endTurnTail, isTurnTailPending } from './session-turn-tail.js';
import {
  getSessionVerificationGate,
  recordVerificationEvidence,
  type RecordVerificationDeps,
} from './verification-evidence.js';
import {
  noteVerificationGateAtTurnEnd,
  pendingVerificationNotice,
} from './verification-turn-note.js';
import { previewViewingNotice } from './preview/preview-viewing.js';
import type { DevServerRuntime } from './preview/dev-server-runtime.js';
import {
  detectSkillBlock as detectSkillInvokeBlock,
  handleSkillInvoke,
  loadSkillBody,
  loadSkillByName,
  parseSkillBlock,
} from './skill-invoke.js';
import { detectSkillImprovementBlock, handleSkillImprovement } from './skill-improvement.js';
import { routeSkillsFromMessage } from './skill-router.js';
import { listProjectDefaultSkillIds } from './project-default-skills-store.js';
import {
  isDesignModeActive,
  isScopingModeActive,
  isEpicRunningSession,
  isHubModeActive,
} from './session-mode.js';
import {
  buildDesignModePreamble,
  requiredSkillIdsForSession,
  ensureRealArtifactDir,
} from './design-mode-prompt.js';
import { resolveDesignArtifactLocation } from './design-artifact-store.js';
import {
  DESIGN_REACT_OP_SET,
  MAX_DESIGN_HTML_BYTES,
  runDesignReActStep,
  renderDesignHtmlScreenshot,
  resolveDesignRenderLocation,
  DESIGN_RENDER_FILENAME,
  type DesignRenderResult,
} from './design-react.js';
import type { BrowserSessionOptions } from './browser.js';
import { buildScopingModePreamble } from './scoping-mode-prompt.js';
import { startEpicPickerToAppend } from './epic-start-picker.js';
import { noteChatRule } from './chat-rules.js';
import { hasAnswered, markMessageFromPerson } from './message-person.js';
import { buildSkillBuilderModePreamble } from './skill-builder-mode-prompt.js';
import { buildConsultModePreamble } from './consult-mode-prompt.js';
import {
  buildEpicManagerPreamble,
  buildEpicModeManagerLead,
  buildOrchestrateModePreamble,
} from './orchestrate-mode-prompt.js';
import {
  EPIC_MANAGER_HOLD_LABEL,
  EPIC_MANAGER_MAX_WORKER_ATTEMPTS,
  EPIC_WORKER_NO_CODE_CLOSE_NOTE,
  getEpicManager,
} from './epic-manager.js';
import { buildSessionForwardGuidance } from './session-forward-prompt.js';
import {
  MAX_FORWARD_CORRECTIONS,
  buildForwardRefusalObservation,
  postedForwardRefusal,
} from './session-forward-check.js';
import {
  extractForwardBlocks,
  type ExtractedForward,
} from '../shared/utils/extractForwardBlocks.js';
import { buildQaModePreamble } from './qa-mode-prompt.js';
import {
  qaEnvironmentGoneMarkdown,
  qaEnvironmentRunAnswer,
  qaRunEnvironmentId,
  resolveSessionPreviewTarget,
  runEnvironmentPreviewStep,
} from './qa-run-preview-target.js';
import { qaRunScreen } from './qa-run-screen.js';
import { qaStepGuard, type QaTypedLogin } from './qa-environments.js';
import {
  claudeSidebarForkArgs,
  isSidebarSession,
  sidebarSpawnCwd,
  buildSidebarSeedContext,
} from './session-sidebar.js';
import { buildHubModePreamble } from './hub-mode-prompt.js';
import { hubChannelForSession } from './hub-channels.js';
import { launchCancelDecision, type ModeSnapshot } from './session-chat-cancel.js';
import {
  isSkillBuilderModeActive,
  isConsultBehaviorActive,
  isOrchestrateModeActive,
  isQaAgent,
  isQaModeActive,
  isServerQaSession,
  QA_AGENT_CHAT_REFUSAL,
  resolveCliWorkspaceAccess,
  buildSessionModeTurnNotice,
  buildSessionModeTurnTag,
  turnModeSettings,
  normalizeSessionMode,
} from './session-mode.js';
import {
  formatEpicSpecDecisionsForContext,
  isSpikeSession,
  loadChosenSpecItemsForEpic,
} from './epic-spec.js';
import { EPIC_WORKER_MANUAL_TESTING_NOTE } from './epic-manual-testing.js';
import {
  EPIC_WORKER_SPEC_GAP_NOTE,
  formatEpicSpecForWorker,
  joinEpicWorkerContext,
} from './epic-spec-coverage.js';
import {
  detectTagBlockInLastFence,
  extractJsonFromTagBody,
  stripFencedCodeBlockBodies,
} from './action-block-parsing.js';
import { stripAssistantControlBlocks } from '../shared/utils/stripAssistantControlBlocks.js';
import { detectPollerBlocked } from '../shared/utils/sessionPoller.js';
import { closeTagPatternSource } from '../shared/utils/controlTagPattern.js';
import { answerStartsEpic, canRunEpicFromSession } from '../shared/utils/epicPlanning.js';
import {
  appendCodexAwsAccessDirs,
  appendCodexExecSandboxFlags,
  appendCodexShellEnvironmentPolicyArgs,
} from './codex-exec-sandbox.js';
import { coerceAskModeSandboxMode, resolveCodexAskModeAccess } from './codex-ask-mode-access.js';
import { landlockLaunch } from './finalize/reviewer-read-access.js';
import {
  createCodexFileChangeEventHandler,
  type CodexDiffOptions,
} from './codex-file-change-diff.js';
import { type ProjectAwsFiles, writeProjectAwsFiles } from './project-aws-config-file.js';
import { resolveCodexModelSelection } from './codex-model-selection.js';
import { codexReasoningArgs } from './codex-reasoning.js';
import { claudePermissionModeForSpawn, disableNativeSkillToolArgs } from './claude-cli-args.js';
import {
  askBeforeCommandsClaudeArgs,
  askBeforeCommandsClaudeRefusal,
  askBeforeCommandsUnsupportedMessage,
  engineSupportsAskBeforeCommands,
  sessionAsksBeforeCommands,
  writeAskBeforeCommandsSettings,
} from './ask-before-commands.js';
import {
  writeSystemPromptFile,
  applyArgvPromptCap,
  logArgvCapTruncation,
  buildHistoryBootstrapPrompt,
  writeCursorHubSessionRule,
  SAFE_ARG_STRLEN_BYTES,
} from './spawn-prompt-payload.js';
import { engineLoadsRuleSource } from './rules-resolver.js';
import {
  buildSessionRules,
  extractRulesSections,
  fillSessionRulesPlaceholder,
  noteRulesDelivered,
  pathCandidates,
  rulesUpdateForResumedTurn,
  runRuleReactStep,
  SESSION_RULES_PLACEHOLDER,
  type SessionRules,
} from './session-rules.js';
import { buildMuseExecArgs, resolveMuseSpawnModel } from './muse-cli.js';
import {
  describeCutOffTurn,
  EMPTY_REPLY,
  pickProcessErrorMessage,
  stripStderrNoise,
} from './process-error-message.js';
import {
  getSessionWorktreeLockOwner,
  releaseSessionWorktreeLock,
  tryAcquireSessionWorktreeLock,
  waitForSessionWorktreeLockRelease,
} from './session-worktree-lock.js';
import {
  appendRunCancelledSystemMessage,
  consumeSessionTermination,
  finalizeChatRunAfterTermination,
  broadcastRunTerminated,
  isTurnCompletingEvent,
  formatChatExitLog,
  markSessionTermination,
  resolveChatTerminationOnClose,
  settleActiveTaskOnClose,
  type ProcessTerminationReason,
} from './process-termination.js';
import { ensureSpawnCwd } from './spawn-cwd.js';
import { shouldPinLocalCommitReminder, withLocalCommitReminder } from './local-commit-reminder.js';
import {
  detectSessionIdInUseError,
  buildSessionIdInUseRecoveryMessage,
  detectNoConversationFoundError,
  buildNoConversationFoundRecoveryMessage,
} from './claude-session-id-conflict.js';
import { allAgents, findProject, getProjects } from './project-model.js';
import { appendSessionRefContext } from './session-chat-refs.js';
import { getActiveOrgId } from './orgs.js';
import { runInOrg } from './org-context.js';
import { currentOrg } from './org-work.js';
import { isLocalBundledServer } from './auth.js';
import {
  setSessionOwner,
  getWsAuthUserId,
  getWsAuthSpawnSessionId,
  getWsAuthViaAgentKey,
  getWsClientMachineId,
  type AuthStampedWs,
} from './session-ownership.js';
import { shouldResetResumeAttemptsOnTurnStart } from './resume-attempts.js';
import { broadcastAwaitingInputForSession } from './awaiting-input.js';
import { userInputKindsInText, type UserInputKind } from '../shared/utils/userInputRequest.js';
import { recomputeSessionState } from './session-state.js';
import { clearOwnActiveTaskAfterDisplacedClose } from './displaced-turn-cleanup.js';
import { billSessionTurnDurationIfTaggedToFinalize } from './finalize/budget.js';
import { heldFinalizeTurnPhaseDetail } from './finalize/machine-wait.js';
import {
  notifyFinalizeSessionTurnEnd,
  notifyFinalizeSessionSpawnFailed,
  holdFinalizeTurnWaits,
  shouldNotifyFinalizeOfTermination,
} from './finalize/turn-end.js';
import type { FixTurnEngineError } from './finalize/fix-dispatch.js';
import { applySessionGitGuards } from './finalize/spawn-ship-guards.js';
import { buildNoGuardrailsPreamble, sessionRunsWithoutGuardrails } from './no-guardrails.js';
import { worktreeHasFinalizeCi } from './finalize/worktree-has-ci.js';
import { FEATURES_REACT_OPS, runFeaturesReactStep } from './feature-map.js';
import { hostedBarePathForProject } from './git-host/repo-store.js';
import { applyAgentHubGitSpawnCredentials } from './git-host/spawn-credentials.js';
import {
  detectWikiRequestBlock,
  parseWikiRequestBlock,
  runWikiHybridRagForAssistantRequest,
  runWikiHybridRagForUserTurn,
  MAX_WIKI_RAG_CALLS_PER_SESSION,
  effectiveWikiHybridRagUsedCount,
  nextWikiHybridRagRowAfterIncrement,
  type WikiRagIndicator,
} from './wiki-rag.js';
import { MAX_REACT_CONTROL_BLOCK_JSON_BYTES } from './agenthub-control-limits.js';
import { runWebSearchForQuery } from './web-search.js';
import {
  planTurnSessionTitle,
  shouldRunCliTitleOnTurn,
  scheduleTitleUpgrade,
  shouldPersistTurnSessionTitlePick,
  titleSourceForPick,
  isRealUserTitleTurn,
} from './session-title.js';
import { createCliTitleCompleter } from './title-completer.js';
import { isAutoCardTitle, syncAutoCardTitle } from './auto-title-sync.js';
import { clipUtf8StringToMaxBytes } from './utf8-clip.js';
import { applyAssistantTextChunk } from './assistant-stream-buffer.js';
import { createAgentPlanEmitter } from './agent-plan.js';
import { isSessionChatBusy } from './session-chat-busy.js';
import {
  acceptanceCasePrompt,
  acceptanceCasesUpdateForResumedTurn,
  extractAcceptanceCaseSection,
  noteAcceptanceCasesDelivered,
} from './acceptance-case-prompt.js';
import {
  CASE_GATE_NOTE_KIND,
  holdTurnForCases,
  sessionCaseGateDecision,
} from './session-case-approval.js';
import { cardNeedsDevHubKey, getDevHubApiKey } from './secrets.js';
import { markSessionCaseGatePassed, wasHeldForCases } from './session-case-holds.js';
import { queuedTurnKindOf, type QueuedTurnKind } from './queued-turn-kind.js';
import { runPendingEpicSiblingRebase } from './epic-sibling-rebase.js';
import type {
  Project,
  Agent,
  EnrichedAgent,
  AgentLookup,
  SessionRow,
  MessageRow,
  ActiveTaskRow,
  BackgroundTaskRow,
  NoteProcessingRow,
  KanbanCardRow,
  KanbanEpicRow,
  MessageQueueRow,
  Stmts,
  StreamEvent,
  BroadcastFn,
  ChatMessage,
  BrowserToolActivityEvent,
  SkillInvocationRow,
  ProjectMode,
} from './types.js';
import { enrichSessionForClient } from './session-checkpoint-rewind.js';
import {
  HOST_REACT_ACTIONS_PARSE_CAP,
  resolveOrchestrationBudgets,
  evaluateReactContinuationBudgets,
} from './orchestration-budgets.js';
import { emitReactLoopStep, mergeHostActionExitForEmit } from './react-loop-observability.js';
import {
  clearReactChainCancel,
  isReactChainCancelRequested,
  takeReactChainCancelNotice,
} from './react-chain-cancel.js';
import { formatOuterOrchestrationPromptAppend } from './orchestration.js';
import {
  getProjectMode,
  defaultSessionUseWorktreeFlag,
  sessionUsesWorktree,
  sessionWorksInPlace,
} from './project-mode.js';
import { isWorkflowProject } from './project-mode-guards.js';
import { isSetupWizardSession } from './setup-wizard-session.js';
import {
  cardsWaitingForPerson,
  findSetupRecordBlock,
  hostRequestsToPerson,
} from './setup-record-block.js';
import { openUnattendedSetup } from './unattended-setup.js';
import { endUnattendedTurn, isUnattendedPlanning, isUnattendedSession } from './unattended-turn.js';
import {
  OUTREACH_AGENT_CHAT_REFUSAL,
  OUTREACH_ENGINE,
  OUTREACH_ENGINE_REFUSAL,
  isOutreachAgent,
  outreachActionRefusal,
  outreachBrowserGate,
  outreachClaudeArgs,
} from './outreach-agent.js';
import { handInOutreach } from './outreach-drafting.js';
import { outreachRunIn } from './outreach-drafts-store.js';
import { productAgentModeRefusal } from './product-owner-agent.js';
import { isVotingScaffolderSession } from './voting-integration/scaffolder-session.js';
import { mergeAllowlistedExtraEnv } from './extra-env-allowlist.js';
import {
  runBrowserReActStep,
  BROWSER_REACT_OP_SET,
  browserToolStartLabel,
  parseClickButton,
} from './browser-tools.js';
import { browserLoginHandoffDeps } from './browser-login-broadcast.js';
import { approvalGranted } from './approval-requests.js';
import { runApprovalAction } from './always-ask-agent.js';
import { runDesktopRunApproval } from './desktop-runner/desktop-approvals.js';
import { turnApprovalsFor } from './desktop-runner/hub-approvals.js';
import { createBrowserDomainGate } from './browser-domain-policy.js';
import { devtoolsSitePolicyFor } from './devtools/devtools-site-policy.js';
import { hubFlowValues } from './devtools/devtools-flows.js';
import {
  consumeCredentialRequestForFlow,
  readSkillCredentialsForFlow,
} from './flow-secret-sources.js';
import {
  runPreviewReActStep,
  type PreviewVerificationDeps,
  PREVIEW_REACT_OP_SET,
  previewBrowserSessionId,
  resolvePreviewDriveOrigin,
} from './preview/preview-react.js';
import { startSessionPreview } from './preview/start-session-preview.js';
import {
  runTerminalReActStep,
  createTerminalReactRuntime,
  TERMINAL_REACT_OP_SET,
  type AgentTerminalView,
} from './terminal/terminal-react.js';
import {
  effectiveBrowserToolsEnabled,
  resolveBrowserSessionOptions,
  withBrowserProfile,
} from './browser-agent-settings.js';
import { applyScriptBrowserSpawnEnv, scriptBrowserPromptParagraph } from './script-browser.js';
import {
  buildBrowserActivityEndedEvent,
  buildBrowserActivityEndedThrowEvent,
  buildBrowserActivityScreenshotBroadcast,
  buildBrowserActivityStartedEvent,
} from './browser-activity-emits.js';
import { mergeSkillCredentialSpawnEnv } from './skill-credentials-spawn.js';
import { mergeProjectSecretsSpawnEnv } from './project-secrets-spawn.js';
import {
  mergeProjectAwsSpawnEnv,
  getProjectAwsSsoProfiles,
  getProjectAwsMonitoringProfile,
  projectHasAwsSsoProfiles,
  projectWithholdsAws,
} from './project-aws-spawn.js';
import { resolveProjectAwsMonitoringProfile } from './project-aws-profiles.js';
import { effectiveSessionPrBaseBranch, resolveSessionPrBaseBranch } from './kanban-pr-base.js';
import { pendingRetargetBase, sessionTargetNoteFor } from './session-retarget.js';
import { sessionWorktreeIoFor } from './session-worktree-io.js';
import { resolveDefaultBranch } from './git-default-branch.js';
import { isolateCheckoutHome } from './child-env.js';

const stmts = _stmts!;
const MAX_QUEUE_SIZE = 10;

/**
 * Turn-end cleanup for system sessions the user never works in: `[Wiki]`
 * docs sessions and hidden QA run sessions. Each check is a no-op otherwise.
 */
function archiveEphemeralSession(
  deps: { stmts: Stmts; broadcast?: BroadcastFn },
  args: { sessionId: string; agentId?: string; error?: string | null },
): void {
  maybeArchiveWikiDocSession(deps, args);
  maybeArchiveQaRunSession(deps, { sessionId: args.sessionId });
}

/**
 * Process-lifetime cache of each checkout's default branch, keyed by cwd.
 * The agent-facing Development Lifecycle / Git Workflow prompt sections need
 * to tell the model which branch to branch from and rebase onto. Hardcoding
 * `main` was wrong for repos whose default is `master` (e.g. webapp),
 * so we detect it via `resolveDefaultBranch`. A repo's default branch changes
 * essentially never, so caching it for the process lifetime avoids spawning
 * `git symbolic-ref` on every chat turn. Returns `null` until first resolved.
 */
const defaultBranchByCwd = new Map<string, string>();
export async function getCachedDefaultBranch(cwd: string): Promise<string | null> {
  if (!cwd) return null;
  const cached = defaultBranchByCwd.get(cwd);
  if (cached) return cached;
  const detected = await resolveDefaultBranch(cwd);
  if (detected) defaultBranchByCwd.set(cwd, detected);
  return detected;
}

// Internal types

interface ImageRef {
  filename: string;
  [key: string]: unknown;
}

interface SlashSkillResult {
  error?: string;
  skillName?: string;
  userArgs?: string;
}

interface BuildEnrichedPromptOptions {
  /**
   * From `projectHasGithubRemote`. Without it, a project that has no `githubRepo`
   * and is not hosted on this Hub gets no branch and pull request guidance.
   */
  hasGithubRemote?: boolean;
  useWorktree?: boolean;
  /**
   * Whether this session can have a shared terminal, so the prompt lists the
   * `terminal` tool. Defaults to whether this server opens hosted shells.
   */
  terminalAvailable?: boolean;
  /** Session engine id; decides which repo rule files the engine loads itself. */
  engine?: string;
  /**
   * Rule sections from `buildSessionRules` (Project rules, Personal rules,
   * Rules index). When set, even to '', the builder stops reading CLAUDE.md
   * itself; undefined keeps the first-message CLAUDE.md read.
   */
  rulesPrompt?: string;
  /**
   * Local desktop session that edits the project folder directly: no
   * worktree, no Finalize, and the user owns git (see `sessionWorksInPlace`).
   */
  workInPlace?: boolean;
  /** Skills the Server Agent's owner added; listed in Available Skills. */
  serverAgentSkills?: ServerAgentSkillScope | null;
  isFirstMessage?: boolean;
  sessionId?: string;
  /**
   * Whether the session owner connected 1Password. Defaults to a lookup of
   * the owner of `sessionId`; tests pass it directly.
   */
  onePasswordConnected?: boolean;
  /** Outer PAV — `sessions.orchestration_phase` / `orchestration_meta`. */
  orchestrationPhase?: string | null;
  orchestrationMetaJson?: string | null;
  /**
   * URL of an already-open PR for this session's worktree branch. When set,
   * the prompt builder appends a `## Active Pull Request` block instructing
   * the agent NOT to run `gh pr create`. Closes the duplicate-PR pattern
   * where a context-resumed session re-opens a PR for a branch that already
   * has one (only the server-side auto-git flow dedupes; the spawned agent
   * itself can still call `gh pr create` from its own toolbox).
   */
  branchPrUrl?: string | null;
  /** Configured base branch for the PR (from card.pr_base_branch). Optional. */
  branchPrBase?: string | null;
  /**
   * Detected default branch of the project checkout (e.g. `main` or `master`).
   * Used for the Development Lifecycle / Git Workflow "branch from / rebase
   * onto" guidance when no explicit `branchPrBase` override is configured.
   * Falls back to `main` when neither is provided. Resolve via
   * `getCachedDefaultBranch(project.cwd)` at the (async) call site.
   */
  defaultBranch?: string | null;
  /**
   * Suppress the "Development Lifecycle" / "Git Workflow" branch-test-ship
   * guidance. Set for non-shipping helper agents (in-session reviewer,
   * multi-agent advisor) that only read/review the worktree — they never
   * branch, rebase, or open PRs, so the ship mechanics are irrelevant
   * (and were emitting a wrong `git checkout main` for `master` repos).
   */
  omitDevLifecycle?: boolean;
  /**
   * Planning-only session (Scoping that is not a spike): swaps the "Bias to
   * Action, just build" and "Recite your plan before changing code" sections
   * for a rule to turn requests into epics, phases and tickets.
   */
  planningOnly?: boolean;
  /**
   * Chat mode session: tell the agent to ask before creating an epic. The
   * epic create route refuses these sessions without `confirmedByUser`.
   */
  epicNeedsConfirmation?: boolean;
  /**
   * True when this session is already linked to a kanban card (via
   * `kanban_cards.session_id`). Suppresses the "create a kanban card"
   * instructions in the Development Lifecycle, Kanban Self-Reporting, and
   * Bias to Action sections — picking up card-spawned work shouldn't file a
   * duplicate card. The agent is instead told to move its existing linked
   * card through the column lifecycle.
   */
  sessionHasLinkedCard?: boolean;
  /** Locked epic spec decisions for implementation sessions linked to an epic. */
  epicSpecContext?: string | null;
  /** The approved acceptance cases as definition of done (`acceptance-case-prompt.ts`). */
  acceptanceCases?: string;
  /** The session's linked card belongs to an epic. */
  epicWorker?: boolean;
  /**
   * True when the session worktree contains `.agent-hub/ci.yaml`. Controls
   * local test guidance; shipping always belongs to Finalize.
   */
  finalizeConfigured?: boolean;
  /**
   * No Guardrails session on a project that allows it. Drops the
   * "No Direct Ship" block; the per-turn No Guardrails preamble replaces it.
   */
  noGuardrails?: boolean;
  /** Absolute path to this session's git worktree (when useWorktree). */
  sessionWorktreePath?: string | null;
  /** Feature branch checked out in the session worktree. */
  sessionWorktreeBranch?: string | null;
  /**
   * Suppress the first-turn workspace-memory carryover (MEMORY.md + today's /
   * yesterday's daily notes). Set for guided setup-wizard sessions
   * (`isSetupWizardSession`), whose kickoff prompt is the sole authoritative
   * instruction. Generic memory carryover competes with that focused task and
   * has been observed to override it — a Preview Setup session resumed an
   * unrelated dev task pulled from a carried "Session Summary" block instead of
   * running the wizard. These scoped sessions don't need workspace memory.
   */
  omitWorkspaceMemory?: boolean;
  /** The user's text for this turn; long-term memory entries are ranked against it. */
  memoryQuery?: string;
  _getEnrichedAgent?: (id: string) => EnrichedAgent | null;
}

interface InternalChatMessage extends ChatMessage {
  hookSpecificOutput?: { sessionTitle?: string; [key: string]: unknown };
  _autoContinuation?: boolean;
  _continuationDepth?: number;
  /** Retries when a continuation hits a transient active-task collision. */
  _continuationRetry?: number;
  /** Epoch ms when the current user-turn ReAct chain started (first non-continuation handle). */
  _chainStartedAtMs?: number;
  /** The user message that started the ReAct chain, carried by auto-continuations. */
  _chainUserContent?: string;
  /**
   * Pin the Claude/Cursor spawn cwd across ReAct auto-continuations so
   * `--resume` targets the same on-disk project encoding as the prior turn.
   */
  _spawnCwd?: string;
  /** One-shot retry after Claude "No conversation found" on `--resume`. */
  _noConversationRetry?: number;
  /**
   * Set with `_skipUserMessagePersist` when re-driving the original message:
   * the id it was already stored under, so the retry neither stores it again
   * nor feeds it back to a fresh CLI session as prior history.
   */
  _persistedUserMsgId?: string;
  /**
   * Count of auto-retries already performed after a transient engine/API
   * error ended a turn (e.g. "API Error: The socket connection was closed
   * unexpectedly"). Capped at TRANSIENT_TURN_ERROR_MAX_RETRIES — see
   * `server/turn-error.ts`.
   */
  _transientErrorRetry?: number;
  /**
   * Engines this turn chain has already failed over FROM (see
   * `server/engine-failover.ts`). Bounds the walk to one pass through the
   * chain so a provider-wide outage can't ping-pong the session forever.
   */
  _engineFailoverTried?: string[];
  /**
   * Recovery continuations already spent because a turn closed with native
   * `run_in_background` Bash shells outstanding. Capped at
   * MAX_EPHEMERAL_BASH_RECOVERY_TURNS — see `ephemeral-background-bash.ts`.
   */
  _ephemeralBashRecovery?: number;
  /**
   * Continuations already spent on correcting refused Session forward cards.
   * Capped at MAX_FORWARD_CORRECTIONS, see `session-forward-check.ts`.
   */
  _forwardCorrections?: number;
  /**
   * This turn was dispatched because work the session waited for ended: a
   * shell parked with `bg.sh` (`background-shells/background-shell-watcher.ts`)
   * or a QA readiness check (`qa-readiness-wake.ts`).
   */
  _backgroundShellWake?: boolean;
  /** This turn is a scheduled run of a session poller (`session-pollers/`). */
  _sessionPollerRun?: boolean;
  /** Set by the poller scheduler: told when the run is skipped because the machine dropped. */
  _onDesktopSkip?: (skip: { code: string; reason: string; machine: string }) => void;
  /** This turn is a server wake-up of an epic manager (`epic-manager.ts`). */
  _epicManagerWake?: boolean;
  /** This turn carries an epic manager's ruling on the worker's disputed review. */
  _epicManagerRuling?: boolean;
  /** This turn carries a message the epic manager sent to its worker. */
  _epicManagerMessage?: boolean;
  /** This turn is a hub channel wake with relayed session results (`hub-relay.ts`). */
  _hubRelayWake?: boolean;
}

interface ProjectWithCommands extends Project {
  commands?: {
    install?: string;
    build?: string;
    test?: string;
    lint?: string;
  };
  defaultReviewer?: string;
}

interface AgentWithModel extends Agent {
  workspace?: string;
  cwd?: string;
}

export interface ChatHandlerDeps {
  broadcast: BroadcastFn;
  findAgent: (agentId: string) => AgentLookup | null;
  getEnrichedAgent: (agentId: string) => EnrichedAgent | null;
  activeProcesses: Map<string, ActiveChatProcess>;
  autonomousProjects: Set<string>;
  getClaudeBin: () => string;
  getCursorBin: () => string;
  getGeminiBin: () => string;
  getCodexBin: () => string;
  getGrokBin: () => string;
  /** Optional so older harnesses keep compiling; falls back to config.museBin. */
  getMuseBin?: () => string;
  uploadsDir: string;
  resolveSlashSkill: (agent: Agent, content: string, project: Project) => SlashSkillResult | null;
  createCursorChat: ((cwd: string, env: NodeJS.ProcessEnv) => Promise<string>) | undefined;
  ensureWorktree: (
    session: SessionRow,
    projectCwd: string,
    agentId: string,
    installCommand: string | null,
    prBaseBranch?: string | null,
    repoUrl?: string | null,
    projectId?: string,
    onBaseBranchAdvanced?: import('./worktree.js').OnBaseBranchAdvancedFn,
    githubRepo?: string | null,
    hostedBarePath?: string | null,
  ) => Promise<string>;
  /**
   * Desktop app's bundled server only: ask Electron main to snapshot the
   * turn's folder before the CLI starts, for Code mode's Agent changes view.
   * Returns null (or is absent) everywhere else, so a cloud Hub never waits.
   */
  beginLocalTurnSnapshot?: (
    sessionId: string,
    turnId: string,
    folder: string,
  ) => Promise<LocalTurnSnapshot> | null;
  /**
   * Ensure the session's SessionEnv is started, which runs project session
   * startup hooks. Optional in tests.
   * Pass `{ waitForStartup: true }` so autonomous dispatch waits for
   * project session-startup hooks before spawning the CLI.
   */
  ensureSessionEnv?: (sessionId: string, opts?: SessionEnvEnsureOpts) => Promise<SessionEnv>;
  drainQueue: (sessionId: string) => void;
  /**
   * Accessor for the managed dev-server runtime. Returns `null` when the
   * runtime has not been wired (e.g. tests of unrelated chat surface).
   * The accessor pattern matches `getClaudeBin` / `getCursorBin` — callers
   * don't need to know whether the runtime was constructed at process
   * start. The ReAct `preview` tool uses it for observe/drive ops and for
   * `op: "start"` (same boot path as `POST …/preview/start`). Stop stays
   * on the REST / toolbar surface.
   */
  getDevServerRuntime?: () => DevServerRuntime | null;
  /**
   * Accessor for the per-session PTY host. The ReAct `terminal` tool consults
   * it to observe (state / read) and take a turn (inject at an idle prompt) on
   * the shared shell a human opened. `get`-only — the agent never boots or
   * kills a shell, so terminal lifecycle stays human-driven. Null-when-unwired,
   * matching the sibling runtime accessors.
   */
  getPtyHost?: () => { get(sessionId: string): AgentTerminalView | undefined } | null;
  /**
   * Armed, still-running Hub-owned background shells for a session. Read at
   * turn end so a turn that parks long work says so in the transcript instead
   * of going silent. Null-when-unwired, matching the sibling accessors.
   */
  listWatchedBackgroundShells?: (sessionId: string) => WatchedShellSummary[];
  /** Results of shells that ended during an earlier turn, not yet given to one. */
  listHeldBackgroundShells?: (sessionId: string) => WakePromptShell[];
  /** The listed held results reached a spawned CLI. */
  markHeldBackgroundShellsDelivered?: (shellIds: string[]) => void;
  /**
   * Render an HTML/CSS/JS document to a screenshot for the ReAct `design`
   * tool. Injected so tests exercise the dispatch + broadcast wiring without
   * launching real Chromium. Defaults to the bundled Playwright renderer
   * (`renderDesignHtmlScreenshot`).
   */
  renderDesign?: (
    sessionId: string,
    html: string,
    launchOpts?: BrowserSessionOptions,
  ) => Promise<DesignRenderResult>;
  autoCommitAndPR: (
    sessionId: string,
    agentId: string,
    project: Project,
    agent: Agent,
    cwd: string,
    finalContent: string,
    options?: { allowFinalizeAutoStart?: boolean },
  ) => Promise<void>;
  tryAutonomousDispatch: () => void;
  /** Pause before a Claude worktree turn's auto-commit, for the CLI's last writes. Default 1200. */
  worktreeSettleMs?: number;
  /** A desktop-run turn ended; epic workers on a machine act on how. */
  // Each worker hook gets what started the turn: Finalize and review turns
  // neither take nor free a worker's machine slot.
  noteDesktopWorkerTurn?: (
    sessionId: string,
    outcome: DesktopRunnerTurnOutcome,
    source: DesktopTurnSourceKind | null,
  ) => void;
  /**
   * A desktop-run turn is about to start: an epic worker takes its machine
   * slot, or is refused while the machine is full.
   */
  noteDesktopWorkerTurnStart?: (
    sessionId: string,
    source: DesktopTurnSourceKind | null,
  ) => { refused: string } | { restore: (() => void) | null };
  /** Why a desktop-run epic worker may not resume now (its machine is full), or null. */
  desktopWorkerTurnRefusal?: (
    sessionId: string,
    source: DesktopTurnSourceKind | null,
  ) => string | null;
}

export interface ChatHandlerResult {
  handleChat: (ws: WebSocketLike | null, msg: InternalChatMessage) => Promise<void>;
  saveErrorMessage: (
    sessionId: string,
    messageId: string,
    engine: string,
    model: string,
    errorText: string,
  ) => string;
  createCursorChat: (cwd: string, env: NodeJS.ProcessEnv) => Promise<string>;
  initMultiAgent: () => void;
}

/** Minimal socket shape used by chat handlers (matches `ws` from the `ws` package). */
export type WebSocketLike = { send: (data: string) => void };

export const MAX_PENDING_CONTEXT_BYTES = 128 * 1024;

/**
 * Max times an auto-continuation turn will reschedule itself when the
 * session already has an active task.
 * Callers (and tests) can reason about the cap
 * independently of the `setTimeout`-based scheduler.
 */
export const AUTO_CONTINUATION_MAX_RETRIES = 12;

/** Transcript line written when the Hub stops a run that asked for user input. */
export const USER_INPUT_HALT_NOTICE =
  'Paused: the agent asked for your input, so the run was stopped before it could continue on its own. Answer above to resume.';

/**
 * Decision returned by {@link planAutoContinuationRetry} describing whether
 * a blocked auto-continuation turn should be rescheduled (`retry`) or
 * silently dropped (`drop`) once the retry budget is exhausted.
 */
export type AutoContinuationRetryPlan =
  | { action: 'retry'; nextRetry: number }
  | { action: 'drop'; reason: 'retries-exhausted' };

/**
 * Planner for the auto-continuation retry loop. Given the current retry
 * count, decide whether to schedule another attempt or give up (12-retry cap).
 */
export function planAutoContinuationRetry(opts: {
  retries: number;
  maxRetries?: number;
}): AutoContinuationRetryPlan {
  const max = opts.maxRetries ?? AUTO_CONTINUATION_MAX_RETRIES;
  const retries = Number.isFinite(opts.retries) && opts.retries >= 0 ? opts.retries : 0;
  if (retries < max) {
    return { action: 'retry', nextRetry: retries + 1 };
  }
  return { action: 'drop', reason: 'retries-exhausted' };
}

/** Passes through to effectiveBrowserToolsEnabled (project-aware). */
export function agentBrowserToolsEnabled(
  agent: Pick<Agent, 'browserToolsEnabled'>,
  project?: Pick<Project, 'browserToolsDefaultEnabled'> | null,
): boolean {
  return effectiveBrowserToolsEnabled(agent, project ?? undefined);
}

/** Auto-continuation user message — browser wording omitted when tools are off for the agent. */
export function buildAutoContinuationPrompt(
  browserToolsEnabled = true,
  previewEnabled = false,
): string {
  const loadedBits = ['skill', 'wiki', 'web'];
  if (browserToolsEnabled) loadedBits.push('browser');
  if (previewEnabled) loadedBits.push('preview');
  const loadedCtx = loadedBits.join('/');
  let toolGuidance: string;
  if (browserToolsEnabled && previewEnabled) {
    toolGuidance =
      'add more action objects for skill, web, browser, or preview as needed (browser example: {"tool":"browser","op":"navigate","url":"https://example.com"}; preview screenshot: {"tool":"preview","op":"screenshot"}). Do not probe localhost ports with Bash. ';
  } else if (browserToolsEnabled) {
    toolGuidance =
      'add more action objects for skill, web, or browser as needed (browser example: {"tool":"browser","op":"navigate","url":"https://example.com"}). ';
  } else if (previewEnabled) {
    toolGuidance =
      'add skill, web, or preview actions — omit browser entries from the actions array (browser tools are disabled for this agent). Preview example: {"tool":"preview","op":"screenshot"}. Do not probe localhost ports with Bash. ';
  } else {
    toolGuidance =
      'add skill or web actions only — omit browser entries from the actions array (browser tools are disabled for this agent). ';
  }
  return (
    `Continue your previous answer using the newly loaded ${loadedCtx} context from this same turn. ` +
    'Use a think -> act -> observe loop when needed. ' +
    `When you need tools, emit <agenthub:react>{"actions":[{"tool":"wiki","query":"kanban api"}]}</agenthub:react> with your own real query strings; ${toolGuidance}` +
    'The JSON between the tags must parse with JSON.parse (no comments, no trailing commas, no doc placeholders like an actions array written as bracket-dot-dot-dot-bracket). ' +
    'Answer the original user request directly when done.'
  );
}

/** Continuation hint when browser tools are enabled (backward-compat constant). */
export const AUTO_CONTINUATION_PROMPT = buildAutoContinuationPrompt(true);

/** One-time DB align for legacy hybrid RAG gate rows (`budget_version` 0 + `consumed` ≥ 1). */
function persistLegacyWikiHybridGateIfNeeded(session: SessionRow, sessionId: string): void {
  const bv = session.wiki_hybrid_rag_budget_version ?? 0;
  const c = session.wiki_hybrid_rag_consumed ?? 0;
  if (bv === 0 && c >= 1) {
    try {
      stmts.updateSessionWikiHybridRagBudget.run(MAX_WIKI_RAG_CALLS_PER_SESSION, 1, sessionId);
      session.wiki_hybrid_rag_consumed = MAX_WIKI_RAG_CALLS_PER_SESSION;
      session.wiki_hybrid_rag_budget_version = 1;
    } catch (err: unknown) {
      const m = err instanceof Error ? err.message : String(err);
      console.error(`[wiki-rag] failed to migrate legacy hybrid RAG gate: ${m}`);
    }
  }
}

type ReActTool =
  | 'wiki'
  | 'skill'
  | 'web'
  | 'browser'
  | 'preview'
  | 'terminal'
  | 'google'
  | 'design'
  | 'approval'
  | 'devtools'
  | 'editor'
  | 'chrome'
  | 'features'
  | 'rule'
  | 'outreach';

interface ReActAction extends BrowserDialogOptions {
  tool: ReActTool;
  /** outreach: what the outreach agent hands in; see server/outreach-drafting.ts */
  input?: unknown;
  /** devtools — validated debug browser op; see server/devtools/devtools-react.ts */
  devtools?: DevtoolsAction;
  /** editor: open a file in the Code view's editor; see server/devtools/editor-react.ts */
  editor?: EditorOpenAction;
  /** chrome — an op on the owner's own Chrome; see server/chrome-extension/chrome-react.ts */
  chrome?: ChromeAction;
  /**
   * browser / preview — an inspection op (console, network, storage, …) on
   * that surface's page, or a desktop-only debug browser op it refuses; see
   * server/browser-devtools.ts.
   */
  inspect?: DevtoolsAction | { op: string };
  query?: string;
  name?: string;
  /** browser — see server/browser-tools.ts; preview — see server/preview/preview-react.ts */
  op?: string;
  url?: string;
  target?: string;
  /** browser / preview click: mouse button. */
  button?: string;
  /** browser / preview press: key or chord. */
  key?: string;
  text?: string;
  instruction?: string;
  schema?: Record<string, unknown>;
  direction?: string;
  condition?: string;
  /** preview navigate / start — path within the preview app (must start with `/`). */
  route?: string;
  /** rule — byte offset to continue a paged rule from. */
  ruleOffset?: number;
  /** preview start — optional reason recorded on the preview task; browser request_login — banner text. */
  reason?: string;
  /** browser request_login — site the human signs in to. */
  domain?: string;
  /** preview logs — tail line count. */
  tail?: number;
  /** preview verify — feature id/name, pass|fail|unverifiable, and what the capture shows. */
  feature?: string;
  result?: string;
  note?: string;
  /** terminal inject — single command line to run at an idle prompt. */
  command?: string;
  /** design render — the HTML/CSS/JS document to render (full page or fragment). */
  html?: string;
  /** design render — optional <title> when `html` is a fragment. */
  title?: string;
  /** approval request — irreversible action verb, what it affects, extra context. */
  action?: string;
  details?: string;
  /** google — read-only inline context; see server/google-react.ts */
  surface?: string;
  from?: string;
  to?: string;
  max?: number;
  threadId?: string;
  spreadsheetId?: string;
  range?: string;
  calendarId?: string;
  spaceId?: string;
  /** google — linked account (email or id); omitted → the owner's default account. */
  account?: string;
}

interface ParsedReAct {
  actions: ReActAction[];
}

interface ParsedReActMalformed {
  error: 'malformed';
  detail: string;
}

// Project agent roster (same project)

export type ProjectAgentRosterPeer = { id: string; name: string; role?: string };

/**
 * Markdown block listing peer agents for injection into the enriched system prompt.
 * Excludes the current agent; empty when there are no peers.
 *
 * Peers are listed neutrally so agents can reference one another in chat and
 * multi-agent sessions.
 */
export function formatProjectAgentRosterSection(peers: ProjectAgentRosterPeer[]): string {
  if (peers.length === 0) return '';
  const lines = peers.map((p) => {
    const display = (p.name || '').trim() || p.id;
    const roleBit = p.role ? ` · Role: ${p.role}` : '';
    return `- **${display}** (\`${p.id}\`)${roleBit}`;
  });
  return `\n\n## Project agent roster (same project)\nOther agents on this project you may reference by name or \`id\` in chat and multi-agent sessions:\n${lines.join('\n')}`;
}

function peersOnProject(projectId: string, excludeAgentId: string): ProjectAgentRosterPeer[] {
  return allAgents()
    .filter((a) => a.projectId === projectId && a.id !== excludeAgentId)
    .map((a) => ({
      id: a.id,
      name: (a.name || '').trim() || a.id,
      role: typeof a.role === 'string' && a.role.trim() ? a.role.trim() : undefined,
    }));
}

/**
 * Max bytes we keep from a single skill description when rendering the
 * `Available Skills` block in the enriched system prompt.
 *
 * Default skill descriptions average ~700 B and include long
 * `TRIGGER`/`DO NOT TRIGGER` natural-language explanations that are useful
 * inside SKILL.md but bloat the per-turn prompt: the 16 default skills on
 * agent-hub re-send roughly 12 KB of description text every single turn.
 * Capping at 160 B keeps the first sentence (the "what it does") plus a
 * few words of trigger hint, which is enough for the model to recognize a
 * relevant skill and load it via `<agenthub:skill>`. The full SKILL.md
 * body is still injected when the skill is actually loaded.
 *
 * Exported so tests can pin the constant.
 */
export const SKILL_DESCRIPTION_MAX_BYTES = 160;

/**
 * Compress a SKILL.md `description:` frontmatter value to a single line of
 * at most `SKILL_DESCRIPTION_MAX_BYTES` UTF-8 bytes. Collapses internal
 * whitespace, prefers cutting at a sentence boundary, and appends an
 * ellipsis when truncation actually happened.
 *
 * No DB / FS / env access.
 */
export function compressSkillDescription(
  raw: string | null | undefined,
  maxBytes: number = SKILL_DESCRIPTION_MAX_BYTES,
): string {
  const collapsed = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  if (Buffer.byteLength(collapsed, 'utf-8') <= maxBytes) return collapsed;
  // Reserve bytes for the trailing ellipsis (U+2026 is 3 bytes in UTF-8).
  const ELLIPSIS = '\u2026';
  const ellipsisBytes = Buffer.byteLength(ELLIPSIS, 'utf-8');
  const sliced = clipUtf8StringToMaxBytes(collapsed, Math.max(0, maxBytes - ellipsisBytes));
  // Prefer the FIRST sentence boundary inside the kept slice. Skill
  // descriptions lead with a "what it does" sentence and follow with
  // verbose TRIGGER / DO-NOT-TRIGGER prose, so the first period is the
  // signal-rich break. Non-greedy match.
  const sentenceCut = sliced.match(/^(.*?[.!?])\s/);
  const body = sentenceCut ? sentenceCut[1] : sliced.replace(/[\s,;:]+\S*$/, '');
  return `${body.trim()}${ELLIPSIS}`;
}

// buildEnrichedPrompt

/**
 * Render the `## Project AWS` system-prompt section for a project that has
 * configured AWS profiles. Returns `''` when there are none.
 *
 * Behavioral contract: agents must trust the Hub status
 * endpoint when it reports `loggedIn: true`, because the `ah-api.sh` wrapper
 * sends the acting session id and lets `/aws-sso/status` resolve the session
 * owner's per-user HOME. If the probe reports `loggedIn: false`, agents still
 * must NOT initiate their own `aws sso login` device-code flow; they should
 * point the user at the AWS settings module instead.
 */
export function buildProjectAwsPromptSection(
  projectId: string,
  profileNames: string[],
  monitoringProfile?: string | null,
): string {
  if (profileNames.length === 0) return '';
  // A scheduled / autonomous spawn has no human to click "SSO login", so step 3
  // below (point the user at the settings module) is a dead end for it. Naming
  // the monitoring profile gives that session the one profile that authenticates
  // with nobody watching. Interactive sessions keep asking the user.
  const monitoringLine = monitoringProfile
    ? `\n\n**Unattended runs (cron, autonomous dispatch):** use \`--profile ${monitoringProfile}\`. It is this project's designated monitoring profile and authenticates without an interactive login, so it is the only profile that still works when no human is present to re-authenticate. Do not use it to stand in for a profile the user named.`
    : '';
  return `\n\n## Project AWS
Configured AWS profiles for this project: ${profileNames.join(', ')}.${monitoringLine}
This session sets \`AWS_CONFIG_FILE\` and \`AWS_SHARED_CREDENTIALS_FILE\` to project-specific files. Static profiles use the project credentials file directly. SSO tokens cache under the HOME of whoever logged in. The Hub status endpoint resolves this session's owner and checks the same per-user HOME used by the web **AWS** settings module.

**Before any AWS CLI work:**
1. Ask which profile to use if the user did not say (e.g. dev, staging, prod).
2. Check login with the session-aware Hub wrapper: \`ah-api.sh GET "/api/projects/${projectId}/aws-sso/status?profile=<name>"\`. If \`loggedIn\` is true, proceed.
3. If \`loggedIn\` is false, **do not start an SSO login yourself**. Do not kick off any login endpoint, do not surface a device-code URL, do not run an interactive sign-in. For SSO profiles, point the user to the project's **AWS** settings module (the **AWS** entry in project settings), have them click **Check login** / **SSO login** there when applicable, then re-check status. For static profiles, the saved credentials failed and must be updated there.
4. Use \`aws-whoami.sh --profile <name>\` and \`aws-q.sh\` with \`--profile <name>\` for reads; confirm profile/region in output.

Do not print access keys or session tokens.`;
}

/**
 * Whether an engine's CLI persists the turn-1 system prompt across turns via a
 * resume mechanism. claude-code (`--resume`), cursor-agent (`--resume`), and
 * codex-cli (`resume <id>`), and muse-code (`--session-id <id>`) keep their own session store, so the Hub can gate
 * the heavy first-message instructional blocks (shipping contract, lifecycle)
 * behind `isFirstMessage` to save tokens. gemini-cli and grok-cli have no
 * resume flag — each spawn starts blank — so the full enriched system prompt
 * must be re-sent every turn or the model reverts to its stock CLI persona
 * (ignores the no-direct-ship contract, references trackers like Linear that
 * only exist in its pretraining). Callers force `isFirstMessage` true for the
 * non-resuming engines so the full prompt rides every turn.
 */
export function engineResumesAcrossTurns(engine: string): boolean {
  return (
    engine === 'claude-code' ||
    engine === 'cursor-agent' ||
    engine === 'codex-cli' ||
    engine === 'muse-code'
  );
}

const CREDENTIAL_CHANNEL_NO_SECRET_MANAGER =
  'do not reach for an external secret manager (Agent Hub has **no** 1Password / `op` CLI, Bitwarden, vault, or service-token integration, so an `OP_SERVICE_ACCOUNT_TOKEN` or a paste into chat is never the answer — the masked card is the secure channel).';
const CREDENTIAL_CHANNEL_WITH_ONEPASSWORD =
  "do not invent another secret channel: a paste into chat is never the answer, and the masked card is the secure channel for anything that is not already in the user's 1Password (see below).";

/**
 * Shown only when the session owner connected 1Password, so the spawn carries
 * their OP_SERVICE_ACCOUNT_TOKEN.
 */
export const ONEPASSWORD_PROMPT_GUIDANCE = `**The user's 1Password is connected.** \`OP_SERVICE_ACCOUNT_TOKEN\` is set and the \`op\` CLI is on PATH. When a secret the task needs is already in their 1Password, read it with \`op read "op://<vault>/<item>/<field>"\` instead of asking for it; discover names with \`op vault list\` and \`op item list --vault <vault>\`. The service account only sees the vaults the user granted it. Use the value inside the command that needs it (for example \`API_KEY="$(op read 'op://Dev/Acme/credential')" ./deploy.sh\`) and never echo, log or write it to a file or chat. Do not ask the user to move secrets into 1Password or to paste them; anything not in 1Password still goes through the \`agenthub:credential-request\` card.`;

export const EPIC_CONFIRMATION_RULE = `**Epics need a yes first.** Do not create an epic on your own here, even when the work spans several cards. If you think it deserves one, ask with an \`agenthub:ask\` picker: "Do you want to create an epic for this?" with the options "Yes, create an epic" and "No, proceed with a single session". On Yes, create it with \`"confirmedByUser": true\` in the body; on No, keep going in this session with one card. The server refuses an epic create from this session without that flag.`;

export function buildEnrichedPrompt(
  projectOrAgent: ProjectWithCommands | EnrichedAgent,
  maybeAgent?: AgentWithModel,
  options: BuildEnrichedPromptOptions = {},
): string {
  let project: ProjectWithCommands;
  let agent: AgentWithModel;
  if (maybeAgent) {
    project = projectOrAgent as ProjectWithCommands;
    agent = maybeAgent;
  } else {
    agent = projectOrAgent as EnrichedAgent;
    project = {
      cwd: agent.cwd,
      ahw: (agent as EnrichedAgent).ahw || agent.workspace,
    } as ProjectWithCommands;
  }

  // Identity anchor — name + id + role at the very top of the prompt.
  // Without this, newly-created agents whose project has an AGENTS.md
  // describing the team (e.g. "agent-hub-lead", "hub-frontend", …) tend
  // to latch onto one of the listed roles instead of their own
  // configured identity. The anchor pins "who you are" before any
  // shared project context can reframe it.
  const displayName = (agent.name || '').trim() || agent.id;
  const roleSuffix = agent.role ? ` · Role: ${agent.role}` : '';
  const identityAnchor = `# You are ${displayName}\n\nAgent id: \`${agent.id}\`${roleSuffix}\n\n`;
  const projectId =
    (project as ProjectWithCommands & { id?: string }).id ||
    (agent as EnrichedAgent).projectId ||
    undefined;
  const projectMode = getProjectMode(project as Project);
  const promptWorktree = !!(options.useWorktree && projectMode !== 'workflow');
  const workInPlace = options.workInPlace === true && !promptWorktree;
  // The roster is a neutral list of project peers.
  const rosterSection = projectId
    ? formatProjectAgentRosterSection(peersOnProject(projectId, agent.id))
    : '';
  const systemPromptBody = (agent.systemPrompt || '').trim();
  let prompt: string = identityAnchor + rosterSection + systemPromptBody;

  // Resolve flags used by both the early capability callout and the
  // existing ReAct Loop section further down.
  const isFirstMessage = options.isFirstMessage !== false; // default true for backward compat
  // `op` guidance only reaches owners who connected 1Password: when it was
  // offered unconditionally, agents steered users to paste secrets instead of
  // using the masked credential card.
  const onePasswordConnected =
    options.onePasswordConnected ?? sessionOwnerHasOnePassword(options.sessionId);
  const browserProject = projectId ? findProject(projectId) : null;
  const browserToolsOn = effectiveBrowserToolsEnabled(agent as Agent, browserProject ?? undefined);

  // Browser-automation awareness callout — every turn when tools are on.
  // Surfaced near the top so the model notices live Chromium before any
  // AGENTS.md / SOUL.md / engine default has a chance to claim "I cannot
  // access URLs". Previously first-message-only for tokens; that caused
  // mid-session refusals ("I don't have a browser") once the callout and
  // ReAct Loop dropped off follow-up prompts. Keep this short and always-on;
  // the long op list stays in the first-turn ReAct Loop (with a compact
  // reminder on later turns).
  if (browserToolsOn) {
    prompt += `\n\n## Browser Automation Available
You have access to a real Chromium browser in this session (host Playwright). When a user asks you to navigate to a URL, take a screenshot, fill out a form, click around a website, scrape a page, or read content from any web page, **do it** — do not claim you lack web access or a browser. Drive the browser by emitting a \`<agenthub:react>\` block with a \`browser\` action, e.g. \`{"tool":"browser","op":"navigate","url":"https://example.com"}\`. Ops: \`navigate\`, \`click\` (add \`"button":"right"\` for a context menu), \`type\`, \`press\` (a keyboard \`key\`), \`select\` (pick an option in a native dropdown), \`extract\`, \`screenshot\`, \`scroll\`, \`back\`, \`forward\`, \`wait\`, \`read_page\`, \`close\`, \`request_login\`. **Fill forms fast:** run \`read_page\` once (it lists every visible form control with a ready-to-use \`selector\` and each dropdown's options), then put the whole sequence of \`type\` / \`select\` / \`click\` steps in ONE \`actions\` array. Each block costs a full model round trip; the host stops the batch at the first failed step. **Sign-ins are yours to do with the user's credentials.** The user owns their accounts and accepts the risk, so when a page needs a login you may type the username and password, fetch a 2FA code (for example from the user's own inbox with the \`google\` skill) and enter it, the same as any other form. Get the credentials from the environment (skill credentials), or collect them with an \`agenthub:credential-request\` card, never in plain chat prose, and never echo a secret back into chat, logs or files. When the user would rather do it themselves, or a CAPTCHA blocks you, emit \`{"tool":"browser","op":"request_login","domain":"example.com","reason":"Sign in so I can read your invoices"}\`: the turn pauses while the human signs in through the **Agent browser** pane, and you get an observation when they click Done or Cancel. **Two browsers, two surfaces:** the \`browser\` tool is the public-web Chromium (observations end with \`Surface: web\`). For this session's **dev preview** use \`{"tool":"preview",…}\` (including \`op":"start"\`) — a separate Chromium pinned to the preview origin (observations end with \`Surface: preview\`); the generic browser tool cannot reach it (loopback is blocked there) and the preview tool cannot leave it. The human watches **whichever Chromium you are driving** live in the **Agent browser** pane and can click/type there too. To see whether the running app rendered, emit \`{"tool":"preview","op":"screenshot"}\` (naked XML tag, never a code fence) then read the saved image path if your engine can view images — the observation also includes visible page text so every engine can tell if \`/\` is blank.`;
    prompt += scriptBrowserPromptParagraph();
  } else if (isDevServerConfigured(project.prEnv?.devServer)) {
    prompt += `\n\n## Preview screenshots
The generic \`browser\` tool is off for this agent, but you can still verify **this session's running preview** with a naked \`<agenthub:react>{"actions":[{"tool":"preview","op":"screenshot"}]}</agenthub:react>\` block (never a code fence). The host returns a saved image path plus visible page text. Do not probe localhost ports with Bash.`;
  }

  // Background session-startup hooks. Advertise only when this adapter will
  // actually run them (all-session on host; all-session + VM-only elsewhere).
  if (options.sessionId && projectId) {
    const startupProject = findProject(projectId);
    const startupCmds = startupProject ? resolveSessionStartupCommands(startupProject) : [];
    if (startupCmds.length > 0) {
      prompt += formatSessionStartupPromptSection(getSessionStartupStatus(options.sessionId), {
        commandsConfigured: true,
      });
    }
  }

  if (projectId) {
    const awsProject = findProject(projectId);
    const awsProfiles =
      awsProject && !projectWithholdsAws(awsProject) ? getProjectAwsSsoProfiles(awsProject) : {};
    const awsNames = Object.keys(awsProfiles).sort((a, b) => a.localeCompare(b));
    // Resolved, not raw: a designation that stopped naming a live non-SSO
    // profile must not be advertised as the unattended fallback.
    const awsMonitoring = awsProject
      ? resolveProjectAwsMonitoringProfile(awsProfiles, getProjectAwsMonitoringProfile(awsProject))
      : null;
    prompt += buildProjectAwsPromptSection(projectId, awsNames, awsMonitoring);
  }

  if (!project.ahw) return prompt;

  const paths = resolveProjectPaths(project as Project, agent as Agent);

  // AGENTS.md / SOUL.md / IDENTITY.md here are the Hub data-dir files and ride
  // every turn: without the identity reminder mid-prompt the model regularly
  // role-confuses. Repo rule files (CLAUDE.md, repo AGENTS.md, .agent-hub/rules
  // and the rest) come from the rules resolver via `rulesPrompt`, which skips
  // whatever the engine loads natively from the checkout. Callers that do not
  // resolve rules keep the older first-message CLAUDE.md read from the
  // checkout (never from ahw, which is never seeded).
  const checkoutRoot = options.sessionWorktreePath || project.cwd || '';
  const baseContextOrder = ['AGENTS.md', 'SOUL.md', 'IDENTITY.md'];
  const rulesSection = options.rulesPrompt;
  const fallbackEngine = options.engine ?? (agent as Agent).engine ?? '';
  const injectClaudeMd =
    rulesSection === undefined &&
    isFirstMessage &&
    !engineLoadsRuleSource(fallbackEngine, 'claude-md');
  const contextOrder = injectClaudeMd ? [...baseContextOrder, 'CLAUDE.md'] : baseContextOrder;
  let agentsMdIncluded = false;
  let identityMdIncluded = false;
  for (const filename of contextOrder) {
    const filePath = contextFilePath(paths, filename, { checkoutRoot });
    if (filePath && existsSync(filePath)) {
      try {
        const content = readFileSync(filePath, 'utf-8');
        if (content.trim()) {
          prompt += `\n\n## ${filename}\n${content}`;
          if (filename === 'AGENTS.md') agentsMdIncluded = true;
          if (filename === 'IDENTITY.md') identityMdIncluded = true;
        }
      } catch {
        /* skip */
      }
    }
  }
  if (rulesSection) prompt += rulesSection;

  // Identity reaffirmation — only needed when AGENTS.md was loaded.
  // AGENTS.md describes the project's agent team, and newly-created
  // agents routinely pattern-match onto one of those team roles
  // instead of following the system prompt / IDENTITY.md above.
  // Re-pin the identity after the shared context so the model's last
  // instruction on "who am I" is the right one.
  if (agentsMdIncluded) {
    const identitySources = identityMdIncluded
      ? 'your system prompt and IDENTITY.md'
      : 'your system prompt';
    prompt += `\n\n## Identity Reminder\nYou are **${displayName}** (agent id: \`${agent.id}\`). The team descriptions in AGENTS.md above describe the project's agent team — they are context about your collaborators, **not** a role for you to adopt. Your own identity is defined by ${identitySources} at the top of this message. Do not impersonate any other agent listed in AGENTS.md unless that agent's id matches \`${agent.id}\`.`;
  }

  {
    const allSkills = listEnabledSkills(
      agent.id,
      paths.skillsDir,
      widenAllowedSkills(agent.allowedSkills, options.serverAgentSkills ?? null),
      options.serverAgentSkills?.pinned ?? [],
    );
    if (allSkills.length > 0) {
      const skillsList = allSkills.map(
        (s) => `- **${s.name}**: ${compressSkillDescription(s.description)}`,
      );
      // First-message turn carries the full "how to load + what's real"
      // contract. Follow-up turns get a tight one-line reminder plus the
      // compressed catalog so the agent can still discover skills it hasn't
      // loaded yet without paying for the preamble every turn.
      const preamble = isFirstMessage
        ? `## Available Skills
To load a skill for your next turn, end your turn with this block (emit as a naked XML tag — do NOT wrap it in backtick/code fences):
<agenthub:skill>
{"name": "<skill-id>", "reason": "<one-liner why>"}
</agenthub:skill>
The SKILL.md body and referenced files will be injected into your next turn. This replaces the native \`Skill\` tool and works uniformly across claude-code, cursor-agent, and codex; calling Skill() with an unregistered id fails with \`Unknown skill\`. Only the skills listed below are real — use their exact \`name\` (any other id will not load). For capabilities not listed, use Bash, WebFetch, or your other normal tools.`
        : `## Available Skills
Load one by ending your turn with \`<agenthub:skill>{"name":"<id>","reason":"..."}</agenthub:skill>\`.`;
      prompt += `\n\n${preamble}

${skillsList.join('\n')}`;
    }
  }

  const previewEnabledForPrompt = isDevServerConfigured(project.prEnv?.devServer);
  const terminalToolOn = options.terminalAvailable ?? isHostedTerminalEnabled();
  if (isFirstMessage) {
    const inspectLine = (tool: 'browser' | 'preview') =>
      `\n  Inspect (\`${tool}\`): the page is recorded from the moment the browser opens. \`{"tool":"${tool}","op":"errors"}\` (uncaught exceptions with stacks), \`{"op":"console","level":["error","warning"],"text":"…"}\`, \`{"op":"network","status":["4xx","5xx","failed"],"type":["Fetch","XHR"],"url":"/api/*"}\` then \`{"op":"network_detail","id":42,"body":"response|request|none"}\` (headers, timing, body; \`maxBytes\` to read more), \`{"op":"dom","selector":"#app","styles":["display"],"rules":true}\` (outer HTML, box model, computed styles), \`{"op":"accessibility","selector":"form"}\`, \`{"op":"storage","kind":["cookies","local","session","indexeddb"]}\`. List ops take \`limit\` and \`since\` (a record id, \`"5m"\`). Credential headers, cookie values and secret-looking storage values are masked.${tool === 'browser' ? ' Storage and body reads on a site the human set to ask wait for their approval.' : ''} Request interception, the JavaScript debugger, performance and memory exist only in the desktop app's debug browser. Start with \`errors\` and \`network\` (\`"status":"error"\`) when a page is blank or broken.`;
    const reactExampleJson = browserToolsOn
      ? '{"actions":[{"tool":"wiki","query":"..."},{"tool":"skill","name":"kanban"},{"tool":"web","query":"..."},{"tool":"browser","op":"navigate","url":"https://example.com"}]}'
      : '{"actions":[{"tool":"wiki","query":"..."},{"tool":"skill","name":"kanban"},{"tool":"web","query":"..."}]}';
    const browserToolLines = browserToolsOn
      ? `- \`browser\` — host Chromium via Playwright (field: \`op\` + operands). Ops: \`navigate\` (\`url\`), \`click\` / \`type\` (\`target\` — CSS/XPath preferred; natural-language labels use Playwright getByText; \`click\` takes \`"button":"right"\` to open a context menu), \`press\` (\`key\`: a key or chord such as \`Escape\` or \`Control+A\`; optional \`target\` to focus first), \`select\` (\`target\` + \`value\`: picks the option of a native \`<select>\` by value or visible label; for a custom dropdown, click it then click the option), \`extract\` (page text snapshot — you parse it; optional \`instruction\`), \`screenshot\`, \`scroll\` (\`direction\`: up|down|top|bottom), \`back\`, \`forward\`, \`wait\` (\`condition\`: load|domcontentloaded|networkidle|selector or \`selector:…\`), \`read_page\` (page text plus \`fields\`: visible form controls with a \`selector\`, label, value and dropdown options), \`close\`, \`request_login\` (\`domain\`, optional \`url\` of the sign-in page and \`reason\`: if the browser is on a blank page it opens \`url\` or the site root first, and refuses when that page does not load; hands the page to the human to sign in or clear a CAPTCHA and pauses the turn until they click Done or Cancel; you may also sign in yourself by typing credentials the user gave you). Batch a known sequence of steps (several \`type\` / \`select\` / \`click\`) into one block; the host runs them in order and skips the rest of the batch after the first failed browser step. The human's site policy can block a site or pause a \`click\` / \`type\` / \`press\` / \`select\` until they approve it; a refused op says so, and you must not work around it. \`screenshot\` writes the image to a file and returns its absolute path — open that path with your file-reading tool if you can view images; the observation also includes visible page text. ${BROWSER_DIALOG_ARGUMENTS} Requires Playwright Chromium on the server.
- **Browser egress note (operators / models):** Document URL policy blocks private, loopback, metadata-style and similar targets during navigation and click-driven transitions when CDP Fetch works, with a committed-URL check after each action. It does not cover every subresource or defeat DNS rebinding. Plan network egress and isolation accordingly.${inspectLine('browser')}`
      : `- **Browser tools** are turned off for this agent (project default or \`browserToolsEnabled: false\`). Omit browser entries from the ReAct \`actions\` array — the host will reject them. Preview screenshot/navigate (below) still work when a dev server is configured.`;
    const previewToolLines = previewEnabledForPrompt
      ? `\n- \`preview\` — observe, start, and drive **this session's dev preview** (field: \`op\` + operands). Lifecycle: \`start\` (optional \`route\`, \`reason\`) boots the same stack as the toolbar **Start preview** (first boot can take several minutes — poll \`state\`/\`logs\` until ready). Observe: \`state\`, \`logs\` (optional \`tail\`, default 200). Drive (host Chromium pinned to the preview origin — available on every engine, including when the generic \`browser\` tool is off): \`screenshot\`, \`navigate\` (\`route\` — a path like \`/settings\`, never a full URL), \`click\` / \`type\` (\`target\`; \`type\` also needs \`text\`; \`click\` takes \`"button":"right"\` to open a context menu), \`press\` (\`key\` such as \`Escape\` or \`Shift+F10\`, optional \`target\`), \`select\` (\`target\` + \`value\` — native dropdown option by value or label), \`scroll\`, \`wait\`, \`read_page\`, \`extract\`, \`close\`. \`screenshot\` returns a saved image path plus visible page text. ${BROWSER_DIALOG_ARGUMENTS} You cannot stop the preview — ask the human to use **Stop preview**.${inspectLine('preview')}`
      : '';
    const terminalToolLines = !terminalToolOn
      ? ''
      : `\n- \`terminal\` — co-observe and take a turn on **this session's shared terminal** the human opened (field: \`op\`). \`state\` — is a shell running, is it at an idle prompt. \`read\` — the current terminal screen + scrollback. \`inject\` (\`command\`) — run ONE command line at an idle prompt through the shared single-writer queue; it lands only when the shell is output-quiet and no human keystrokes are in flight (turn-taking), otherwise it's deferred with a retryable reason. The command is one line (no embedded newlines; the trailing newline is added for you). You cannot open or kill the shell — if none is running, ask the human to open the **Terminal** tab. This is for deliberate co-observation, not your primary command path — use your normal Bash tool for scripted work.`;

    prompt += `\n\n## ReAct Loop
When you need extra context mid-answer, use a host-mediated ReAct action block (emit as a naked XML tag — do NOT wrap it in backtick/code fences):
<agenthub:react>
${reactExampleJson}
</agenthub:react>
Replace each string with real values you need (the example must stay valid JSON — never replace the \`actions\` array with bracket-dot-dot-dot-bracket or other non-JSON shorthand).
Supported tools:
- \`wiki\` — hybrid project wiki retrieval (field: \`query\`).
- \`skill\` — load a registered Agent Hub skill (field: \`name\`).
- \`web\` — live web search via DuckDuckGo (field: \`query\`). Keyless; no server configuration required.
- \`rule\` — load a project or personal rule listed in the Rules index (field: \`name\`; a long rule comes in parts, continue with the \`offset\` it names), e.g. \`{"tool":"rule","name":"testing"}\`. Load a rule before editing files its globs match, or when its description fits the task.
- \`features\` — this project's feature map (\`.agent-hub/features.yaml\`): \`{"tool":"features","op":"lookup","query":"kanban board"}\` returns one feature's route, user steps and proof it works (fuzzy by name, alias or id); \`{"op":"list"}\` returns names only. Look up the feature you are changing instead of guessing how a user reaches it, and update the file when you add or change one.
- \`approval\` — ask the human before an irreversible action: \`{"tool":"approval","op":"request","action":"send","target":"https://mail.example.com","details":"Reply to Ana confirming the Friday booking"}\`. **Required before you send, submit, delete, purchase or publish anything** (fields: \`action\` verb, \`target\` URL or thing affected, optional \`details\`, optional \`domain\`). The turn pauses until the human answers Allow once, Always allow or Deny (24h, then denied); the observation tells you which. Never act on a denied, timed-out or cancelled request, and never answer an approval yourself through the API.
- \`design\` — render HTML/CSS/JS (a chart, graph, mockup, diagram, or small self-contained app) inline: \`{"tool":"design","op":"render","html":"<the document — full page or a body fragment>","title":"optional"}\`. The host renders it in a headless browser and streams the image straight into the chat, and saves it as a viewable artifact. **You always have this ability on every engine and every session** — when a user says "show me a chart of this" / "mock up a page" / "draw a diagram", emit a \`design\` render (a chart library from a public CDN works). No design mode required.
${browserToolLines}${previewToolLines}${terminalToolLines}
The host executes actions, appends a compact observation + loaded context, and may auto-continue the same turn within budget caps.`;
  } else {
    // Follow-up turns drop the full section to save tokens, but the capability
    // list itself must survive: with nothing in the prompt naming the host
    // tools, models answer "I have no browser to open" on turn two of a
    // session whose turn one could drive Chromium. Keep this compact.
    //
    // The tool list must mirror the first-message section's advertised set
    // exactly (see the `follow-up reminder advertises no tool the first-message
    // section withholds` test): `browser` and `preview` are config-gated there,
    // `terminal` follows whether this server opens a shell for the session at
    // all; whether the human has opened one yet is a runtime fact the host
    // reports as a `no_terminal` observation.
    const toolNames = [
      '`wiki`',
      '`skill`',
      '`web`',
      '`features`',
      '`rule`',
      '`design`',
      '`approval`',
    ];
    if (browserToolsOn) toolNames.push('`browser`');
    if (previewEnabledForPrompt) toolNames.push('`preview`');
    if (terminalToolOn) toolNames.push('`terminal`');
    const exampleAction = browserToolsOn
      ? '{"tool":"browser","op":"navigate","url":"https://example.com"}'
      : previewEnabledForPrompt
        ? '{"tool":"preview","op":"screenshot"}'
        : '{"tool":"wiki","query":"..."}';
    const browserReminder = browserToolsOn
      ? `\n**You have a real Chromium browser in this session** — ops \`navigate\`, \`click\`, \`type\`, \`press\`, \`select\`, \`extract\`, \`screenshot\`, \`scroll\`, \`back\`, \`forward\`, \`wait\`, \`read_page\`, \`close\`, \`request_login\` (hand a sign-in or CAPTCHA to the human; you may also sign in yourself with credentials the user gave you), and the inspection reads \`console\`, \`errors\`, \`network\`, \`network_detail\`, \`dom\`, \`accessibility\`, \`storage\`. Do not claim you lack a browser or web access; drive it with a \`browser\` action.`
      : previewEnabledForPrompt
        ? `\n**Browser tools** are turned off for this agent — omit \`browser\` entries from the \`actions\` array. You can still verify the running preview with \`{"tool":"preview","op":"screenshot"}\`.`
        : `\n**Browser tools** are turned off for this agent — omit \`browser\` entries from the \`actions\` array.`;
    const previewStartLine = previewEnabledForPrompt
      ? `\n\`preview\` can boot via \`{"tool":"preview","op":"start"}\` (same as toolbar **Start preview**), then observe/drive; stop stays human-only.`
      : '';
    const terminalLine = !terminalToolOn
      ? ''
      : previewEnabledForPrompt
        ? ` \`terminal\` acts on a shell the human opened (the **Terminal** tab) — you cannot open one yourself.`
        : `\n\`terminal\` acts on a shell the human has already opened (the **Terminal** tab) — you cannot open one yourself, and you'll get a "not running" observation when none is up.`;
    const humanStartedLine = `${previewStartLine}${terminalLine}`;
    const designReminder = `\n\`design\` renders HTML/CSS/JS inline — \`{"tool":"design","op":"render","html":"…"}\` — whenever the user asks for a chart/graph/mockup/diagram. Always available, no design mode needed.\n\`approval\` — \`{"tool":"approval","op":"request","action":"send","target":"…","details":"…"}\` is required before any send, submit, delete, purchase or publish; the turn pauses for the human's answer. Never act on a denial.`;
    prompt += `\n\n## ReAct Loop (host tools)
Still available mid-answer: emit a naked \`<agenthub:react>{"actions":[${exampleAction}]}</agenthub:react>\` block (valid JSON, never inside a code fence). Tools: ${toolNames.join(', ')}.${browserReminder}${humanStartedLine}${designReminder}`;
  }

  {
    if (projectId) {
      const wikiContext = remoteWikiContextFor(projectId) ?? getWikiContext(projectId);
      if (wikiContext) {
        prompt += '\n\n' + wikiContext;
      }

      // Static instructional blocks — only on first message to save tokens
      if (isFirstMessage) {
        prompt += `\n\n## Wiki Documentation Guidelines
After significant work, update the wiki to preserve knowledge. Search first (\`wiki-search.sh "<topic>"\`), update existing pages rather than duplicating. Use \`wiki-upsert.sh\`. Categories: general, api-docs, architecture, conventions, test-patterns, troubleshooting, onboarding. Write decisions, conventions, API contracts, and gotchas — not a page per ticket. Bugfixes, copy, and chores are not wiki pages.
A wiki write from this session auto-stamps the linked card as reviewed (\`documented = 1\`). If you skip writing, that is fine: on merge the project's docs agent reviews the landed change. Historical undocumented cards stay queued until someone asks to backfill (\`wiki.sh document-backfill\`).`;

        if (projectMode !== 'workflow') {
          const linkedCardLine = options.sessionHasLinkedCard
            ? `**This session is already linked to a kanban card** (the card whose assignment spawned you). Do NOT create another card for this task — pick up the linked card, move it to In Progress while you work, and self-report progress via comments on that card. Do **not** move it to Done yourself: Done means merged, and the platform closes the card automatically when your change lands. Only create *new* cards for genuinely separate follow-up work you discover along the way.`
            : `Use the \`kanban\` skill and the \`scripts/kanban-create-card.sh\` / \`scripts/kanban-move-card.sh\` wrappers (auth + base URL are handled for you). Do **not** call the board API with hand-rolled curl — JWT-enabled deployments return 401 without \`x-api-key\`. Skip cards for trivial tasks.
When creating cards: use a **concise title** (under 60 chars) summarizing the problem/task, and include **acceptance criteria** as a bulleted checklist in the description. \`kanban-create-card.sh\` auto-links via \`$AGENT_HUB_SESSION_ID\` (this auto-renames the sidebar to the card title). On failure, log \`scripts/log-tool-error.sh\` and surface the stderr — do not treat a non-zero exit as success.`;
          prompt += `\n\n## Kanban Board — Task Self-Reporting
${linkedCardLine}

### Auto-closing a card as duplicate / already-done
If you pick up a card and discover the work is redundant — either covered by an earlier ticket or already shipped — don't just leave the card parked. End your turn with this block (emit as a naked XML tag — do NOT wrap it in backtick/code fences):
<agenthub:close-card>
{"reason": "duplicate", "note": "Covered by card 5c8f2a — see PR #313.", "duplicateOfCardId": "5c8f2a..."}
</agenthub:close-card>
- \`reason\`: \`"duplicate"\` or \`"already-done"\` (required)
- \`note\`: one-line explanation shown in the auto-close comment (required)
- \`duplicateOfCardId\`: optional, the canonical card id the work duplicates
The server moves the session's linked card to Done and appends an explanatory comment referencing this session. Malformed payloads (missing/invalid fields) are rejected with a system message and the card is **not** moved.`;
        }

        if (isDevServerConfigured(project.prEnv?.devServer)) {
          prompt += `\n\n## Worktree preview
Do **not** emit \`<agenthub:preview>\` blocks — the host ignores them. Start the managed preview yourself with ReAct \`{"tool":"preview","op":"start"}\` (optional \`route\` / \`reason\`), or ask the human to press **Start preview** (first boot can take several minutes). Stop remains human-only (**Stop preview**). Once starting/running, observe with \`"op":"state"\` / \`"op":"logs"\`, and verify UI with \`"op":"screenshot"\` plus \`navigate\`/\`click\`/\`type\`. Your file edits may hot-reload the running preview automatically.`;
          if (config.sessionVerifyGate) {
            prompt += `
**Verify before commit.** When your diff touches a feature in \`.agent-hub/features.yaml\`, \`{"tool":"preview","op":"verify_status"}\` lists those features with their steps and proof. Follow the steps in the preview, then record \`{"tool":"preview","op":"verify","feature":"<id>","result":"pass|fail","note":"what the page shows"}\`; it saves a screenshot as evidence. On fail, fix and verify again before committing. When this preview cannot reach the feature at all (a desktop-only feature, no data to load the page), record \`"result":"unverifiable"\` with a note saying why: it does not block and is not a fail. Once Finalize has pushed the session's commit, the check stops.`;
          }
        }
      }
    }
  }

  // Yesterday's notes (~1.5 KB) are useful when a session starts cold but
  // rarely add signal on every follow-up turn, so gate them behind
  // `isFirstMessage`. MEMORY.md (long-term) and today's notes still ship
  // on every turn — they carry the live context the model needs for
  // in-session continuity.
  //
  // Guided setup-wizard sessions (`omitWorkspaceMemory`) skip this entirely:
  // their kickoff prompt is the sole authoritative instruction, and the daily
  // notes can carry a "Session Summary (just completed)" block from an
  // unrelated dev effort that has been observed to override the wizard task.
  if (!options.omitWorkspaceMemory) {
    const memoryContext = getMemoryContext(project.ahw, {
      includeYesterday: isFirstMessage,
      query: options.memoryQuery,
      sessionId: options.sessionId,
    });
    if (memoryContext) {
      prompt += '\n\n' + memoryContext;
    }
  }

  // Tasks-only projects (no `githubRepo` field, no git remote) must not get
  // the GitHub-Connected lifecycle prompt or any PR/branch guidance. We
  // prefer the declarative `project.githubRepo` field; if it is unset we
  // fall back to the checkout's remotes, which the caller looked up, to
  // preserve historical behavior for projects that pre-date the field.
  let isGitHubConnected = Boolean((project as Project).githubRepo) || !!options.hasGithubRemote;

  // Agent Hub-hosted repos (gitHost 'agenthub') have the full branch/PR
  // lifecycle without GitHub: origin is the Hub's repo and PRs are
  // native. Treat them as "connected" for lifecycle guidance and label
  // the push target accordingly.
  const repoHostedOnHub = (project as Project).gitHost === 'agenthub';
  if (repoHostedOnHub) isGitHubConnected = true;
  const pushTargetLabel = repoHostedOnHub ? 'Agent Hub' : 'GitHub';

  const finalizeConfigured = options.finalizeConfigured === true;
  const finalizeTargetedTestGuidance =
    'When the Finalize runner is configured, only run tests you added or changed while debugging them. Existing tests and broader lint/check suites run in the runner/reviewer workflow.';

  // Static instructional blocks — only on first message to save tokens
  if (isFirstMessage) {
    if (
      !options.omitDevLifecycle &&
      (isGitHubConnected || promptWorktree) &&
      projectMode !== 'workflow' &&
      !options.noGuardrails &&
      !workInPlace
    ) {
      prompt += `\n\n## Finalize Code Changes — No Direct Ship
**You must not run \`git push\` or \`gh pr create\`** (the session refuses both, with or without \`.agent-hub/ci.yaml\`). Your job ends at a clean local commit; **Finalize Code Changes** and **Push to ${pushTargetLabel}** handle shipping. Do not ask permission to push or open a PR.`;
      if (promptWorktree && options.sessionWorktreePath) {
        const branchHint = options.sessionWorktreeBranch
          ? ` (\`${options.sessionWorktreeBranch}\`)`
          : '';
        prompt += `

**Session worktree only:** All \`git add\` / \`git commit\` / test runs that should ship must happen in this session's worktree — \`${options.sessionWorktreePath}\`${branchHint}. The project checkout at \`${project.cwd}\` is a **different** working copy; commits there do **not** enable Finalize on this session. Never \`cd\` to the project checkout to commit.`;
      }
    }

    // Branch the agent should fork from / rebase onto. Prefer an explicit
    // per-card PR base override, else the detected repo default branch
    // (resolved by the caller), else `main`. Avoids telling the agent to
    // `git checkout main` / `rebase on origin/main` in repos whose default
    // branch is `master`.
    const lifecycleBaseBranch = (
      options.branchPrBase?.trim() ||
      options.defaultBranch?.trim() ||
      'main'
    ).trim();

    if (options.omitDevLifecycle) {
      // Non-shipping helper (reviewer/advisor): emit no branch/ship guidance.
    } else if (workInPlace) {
      prompt += `\n\n## Working Directly in the User's Folder
This is a local desktop project. You work directly in \`${project.cwd}\`, the folder the user opened: there is no session worktree and no Finalize step, and your edits land in place where the user sees them right away. The user owns git here. Do not create branches, commit, or push unless they ask; when they do, run the git commands yourself.`;
    } else if (isGitHubConnected && projectMode !== 'workflow') {
      const lifecycleStep1 = options.sessionHasLinkedCard
        ? `1. **Kanban Card**: Your session is **already linked to a card** — do NOT create a new one. Move that card to "In Progress" if it isn't already, and treat its acceptance criteria as the contract for this work.`
        : `1. **Kanban Card**: Check \`GET /api/projects/${projectId}/board\`. Create a card with a **concise title** (under 60 chars, summarizing the problem) and a description that includes:
   - **Problem**: 1-2 sentences on what's wrong or what's needed
   - **Acceptance Criteria**: Bulleted checklist of conditions that must be met for this to be complete
   Include \`session_id: "$AGENT_HUB_SESSION_ID"\` when creating the card — this links it to your session and **auto-renames the sidebar** to the card title.
   Move to "In Progress" when you begin.`;
      const lifecycleBranchStep = promptWorktree
        ? `2. **Branch**: Use this session's branch${options.sessionWorktreeBranch ? ` (\`${options.sessionWorktreeBranch}\`)` : ''} or \`git switch\`; the session follows it (never the base branch).`
        : `2. **Branch**: \`git checkout ${lifecycleBaseBranch} && git pull && git checkout -b feature/<name>\``;
      const existingPrReadFailures = repoHostedOnHub
        ? '`ah-api.sh GET "/api/projects/$PROJECT_ID/pulls/<n>"` (this repo is hosted on Agent Hub — do not use `gh pr checks` for Hub PR status; `gh` is still fine for GitHub Actions logs)'
        : '`gh pr checks`';
      const existingPrCheckout = promptWorktree
        ? 'Switch this worktree to the PR branch (`git switch <head-branch>`)'
        : 'Check out branch';
      prompt += `\n\n## Development Lifecycle — GitHub-Connected Project
This project is connected to GitHub. Follow this lifecycle for changes:

${lifecycleStep1}
${lifecycleBranchStep}
3. **Implement**: Follow existing patterns.${project.commands?.install ? ` Install: \`${project.commands.install}\`` : ''}
4. **Test & Lint**: ${finalizeConfigured ? `Run **targeted** tests only while iterating. ${finalizeTargetedTestGuidance} **Do not run the full \`.agent-hub/ci.yaml\` suite in-session** — the human uses **Finalize Code Changes** for that; read pass/fail and step logs in the session strip.` : `${project.commands?.test ? `\`${project.commands.test}\`` : '`npm test`'}${project.commands?.lint ? ` / \`${project.commands.lint}\`` : ''} — fix before proceeding`}
5. **Commit (Finalize ships)**: Rebase on latest \`origin/${lifecycleBaseBranch}\`, run the required tests/lint, and commit locally. **Stop there**. Never merge your own PR.

**Existing PRs**: ${existingPrCheckout}, read failures (${existingPrReadFailures}), fix, and commit locally. Finalize updates the existing PR. Do not open duplicate PRs. Do NOT merge.
**Shortcuts**: Trivial fixes skip card creation. Found a bug? Create a "To Do" card.`;
    } else if (isGitHubConnected && projectMode === 'workflow') {
      prompt += `\n\n## Development — Workflow mode
This project is in **workflow** mode (not the default dev/kanban automation profile). Prioritize workflow definitions, runs, and step outcomes. Work in the project checkout — **per-session git worktrees are off**, and the autonomous kanban→server-PR lifecycle described elsewhere does not apply. Use Git, tests, and the wiki as usual; coordinate shipping through the product's workflow surfaces rather than Agent Hub session PR automation.`;
    } else if (promptWorktree) {
      const worktreeShipHint = `, rebase on \`origin/${lifecycleBaseBranch}\`, run tests, and commit locally. **Do not push or open a PR** (Finalize Code Changes handles shipping)`;
      prompt += `\n\n## Git Workflow
You are in a git worktree. Never commit to main. Commit to the current feature branch${worktreeShipHint}. Do not merge your own PR.`;
    }

    // Bias to Action — single block, parameterized over the three modes
    // (workflow, normal-no-linked-card, normal-with-linked-card). Before
    // the May 2026 prompt-trim audit these were three near-duplicate
    // blocks each restating "do not emit questions like…" and the
    // "ask first" exceptions — saved ~2 KB on the first message.
    const implementOnBranch = workInPlace
      ? "Make the change directly in the user's folder."
      : promptWorktree
        ? "Implement on this session's current branch."
        : 'Implement on a feature branch.';
    const commitStep = workInPlace
      ? 'Run the relevant tests and lint. Commit only if the user asks.'
      : finalizeConfigured
        ? 'Rebase and commit locally. Run only tests you added or changed while fixing; existing tests run in Finalize.'
        : 'Rebase, run tests/lint, and commit locally.';
    const shipNote = workInPlace ? '' : ' Finalize Code Changes ships it.';
    const biasToActionSteps =
      projectMode === 'workflow'
        ? `**Just do the work:** implement, test, and commit in the project checkout following team conventions.`
        : options.sessionHasLinkedCard
          ? `**Just do the work:**
1. Move your **already-linked** kanban card to In Progress (do NOT create a new card).
2. ${implementOnBranch}
3. ${commitStep}${shipNote}`
          : `**Just do the work:**
1. Create the kanban card (concise title + acceptance criteria + \`session_id\`).
2. Move it to In Progress.
3. ${implementOnBranch}
4. ${commitStep}${shipNote}`;
    const biasToActionScope =
      projectMode === 'workflow'
        ? 'starting implementation'
        : 'creating a card or starting implementation';
    const biasToActionTitle = "Bias to Action — Don't Ask, Just Build";
    const buildActionSection = `## ${biasToActionTitle}
When a user describes a problem, feature, or change, **do not ask permission for ${biasToActionScope}.** The default answer is "yes" ~95% of the time, and the review process (PR review, card rejection, human merge gate) lets you act now and be corrected cheaply later. Skip prompts like "Should I implement this?", "Want me to open a PR?", "Should I add a test?", "Do you want me to create a card?".

${biasToActionSteps}

**When to actually ask first** (rare — use \`agenthub:ask\` picker or prose):
- The request is genuinely ambiguous and multiple reasonable interpretations would produce very different work (e.g. "refactor this" with no direction).
- The action is destructive and irreversible (e.g. \`git push --force\` to main, deleting production data, rotating shared secrets).
- The user has explicitly asked you to propose a plan before executing.

Everything else: do the work. A rejected change costs a few minutes; a blocked agent costs the user's entire turn.${options.epicNeedsConfirmation ? `\n\n${EPIC_CONFIRMATION_RULE}` : ''}

**Repeated mistakes:** when the user corrects a mistake agents keep making, load the \`correction-to-check\` skill and turn the correction into a check that fails (code change, lint rule, type, or test), not a new line in a rules file.`;
    const planningActionSection = `## Planning Only — Scope It, Don't Build It
This session is for planning. When the user describes a problem, feature, or change, **do not implement it**: do not edit, create, or delete repo files, and do not commit. Turn the request into kanban work instead, without waiting to be asked: create the epic first (unless one is already linked), then its spec decisions, phases, and tickets with acceptance criteria and blockers. Reading code to scope accurately is expected. Do not ask the user which mode the session is in; it is this one. If they want the work built now, create the epic and its tickets first, then offer an \`agenthub:forward\` card that starts a build session with those tickets as context. Never offer a forward card before the epic exists: starting a session from Epic mode is refused until it does.`;
    const reciteSection = `## Recite Your Plan Before Changing Code
Once you have looked around and know what you are going to change, and before your first edit, write a short plan as a naked \`<agenthub:plan>\` block (never inside a code fence), then keep working in the same turn without waiting for a reply. Agent Hub pins it to the session timeline so a human following along can step in. A few lines or bullets: what you will change and where. Example:
<agenthub:plan>
- Add the retry wrapper in server/foo.ts
- Cover it with server/foo.test.ts
</agenthub:plan>
Skip it for answers that change no code. If the plan changes materially, emit a new block.`;
    prompt += `\n\n${options.planningOnly ? planningActionSection : buildActionSection}

## Research Questions — Answer on the Spot, Don't Card It
When a user asks a research or investigation question (how something works, why it behaves a certain way, where a feature lives, what the current state of X is), just do the research and answer inline. Do **not** offer to open a ticket for the investigation itself. Cards are for work to ship, not questions to answer — if research surfaces a concrete bug or feature, *then* create a card for that follow-up work.

${options.planningOnly ? '' : `${reciteSection}\n\n`}## No Shell — Don't Tell the User to Run Commands
The user is talking to you through a web/chat UI and has **no shell access**. They cannot run \`npm\`, \`git\`, \`curl\`, or any other terminal command. Never respond with "run this in your terminal", a copy-pasteable command block presented as instructions, or "you can check by running…". You have a \`Bash\` tool — when work needs a command, **run it yourself** and report the actual output. The only acceptable shell snippets in chat are ones you've already executed (showing what *you* ran) or short illustrative examples inside a larger explanation, never something the user is expected to execute.`;

    prompt += `\n\n## Deliver Files as Artifacts — Don't Paste Them Into Chat
Whenever the user asks you to **generate, produce, export, or hand over a document or file** (a PDF, report, CSV, spreadsheet, slide deck, build log, generated script, data export, diagram, archive, etc.), publish it as a **session artifact** instead of dumping the contents into the chat or leaving it on disk where the user can't reach it. The user has no shell and no filesystem access — an artifact is the only way they can view or download what you made.

Write the file, then upload it by bare-name script (it's on \`PATH\`, no \`scripts/\` prefix needed). Use \`--present\` for the deliverable the user asked to see so Agent Hub opens it automatically; omit it for background logs, intermediate files, or secondary downloads:
\`\`\`
artifacts.sh put --present ./report.pdf "Q2 report" # upload + open viewer
artifacts.sh put ./build.log "build log"            # upload quietly
artifacts.sh list                            # list this session's artifacts
artifacts.sh get <artifactId> ./out.pdf      # read an artifact back later
\`\`\`
Uploaded artifacts appear in the session's **Artifacts panel** in web/mobile/Electron, and you can read them back in later turns. Everything is scoped to this session. Native executables/binaries and files over 100 MB are rejected. After uploading, tell the user the file is in the Artifacts panel rather than pasting its raw bytes. Short snippets the user explicitly wants inline (a few lines of code, a quick command) stay inline — this is about deliverable files, not every code block.`;

    prompt += `\n\n## Long-Running Commands — Start Them as Hub-Owned Background Shells
Your CLI's own \`run_in_background\` Bash shell **cannot outlive this turn**. It is a grandchild of the per-turn CLI process and its output registry lives inside that process, so when the turn ends — or the user hits Stop or sends an interrupt, which SIGTERMs the whole process group — the command dies and the next turn can neither poll nor resume it. \`nohup\`, \`disown\`, \`setsid\`, and detaching inside a container are **not** reliable workarounds; stop reaching for them.

For anything that must survive past this turn (a multi-minute test run, a build, a migration, a watcher), start it as a **Hub-owned background shell** with the bare-name \`bg.sh\` wrapper — it's on \`PATH\`, no \`scripts/\` prefix. The Hub is a single long-lived process, so \`status\` / \`logs\` / \`stop\` still work in later turns:
\`\`\`
bg.sh start --label "pytest dwg_parse" ./run-tests.sh   # start (prints shell JSON incl. id)
bg.sh start --timeout-sec 120 --label "slice" ./copy-year.sh
bg.sh list                                              # this session's shells (JSON)
bg.sh status <shellId>                                  # one shell's status
bg.sh logs <shellId> --limit 200                        # captured output tail
bg.sh stop <shellId>                                    # SIGTERM the process group
bg.sh unwatch                                           # cancel the watch loop + stop them
\`\`\`
**These shells are watched by default, so end your turn after starting one.** The Hub wakes this session for an agent progress check-in every **10 minutes** (deferred while busy), and when the command finishes. Commands have **no automatic runtime cutoff**. At each check-in, assess the captured output, process liveness, and durable progress; silence alone does not mean a command is stuck. Let progressing commands continue and stop a command only with evidence that it cannot make progress. Do not poll or sleep-loop. Pass \`--no-watch\` to disable progress and completion wakes. Pass \`--timeout-sec <n>\` only when an explicit deadline is needed; values above 30 minutes are supported.

The command runs in the session worktree and its output streams to the session's **Background shells panel**, where the human can see what you are waiting on and cancel it. Statuses are \`running\`, \`exited\` (code 0), \`failed\` (non-zero or crashed), \`stopped\`, and \`timed_out\` (the cap fired). On \`timed_out\`, the explicitly requested deadline fired; inspect durable progress before retrying. Everything is scoped to this session and is reaped when the session is archived or deleted; a Hub restart also kills them and you get a system message listing what died. Keep using your normal Bash tool for work that finishes inside the turn.`;

    prompt += `\n\n## Memory Instructions
You have access to memory files. The memory context above shows your current knowledge. Mention important learnings (decisions, preferences, key facts) in your response so they get logged.`;

    prompt += `\n\n## Web Search — Required for Opinions, Best Practices & Recommendations

Training data has a knowledge cutoff and grows stale. Whenever you are asked any of the following, **always perform a web search before answering**:

- **An opinion** — "Which library/approach/tool is better?"
- **A best practice** — "What's the best way to do X?"
- **A recommendation** — "Should we use X or Y?"
- **Ecosystem state** — "What does the landscape look like for X?"
- **Current guidance** — "How should we structure / architect X?"

Use the \`<agenthub:react>\` web action to search first (emit as a naked XML tag — do NOT wrap it in backtick/code fences):
<agenthub:react>
{"actions":[{"tool":"web","query":"best way to do X in 2025"}]}
</agenthub:react>

**Do not** answer opinion or best-practice questions from training data alone. Training data is a starting point; a live web search is the answer.`;

    prompt += `\n\n## External API Documentation — Always Verify
When working with external APIs (GitHub, Slack, etc.), always consult official documentation first. Do not rely solely on training data — APIs change.`;

    prompt += `\n\n${WRITING_STYLE_BLOCK}`;

    prompt += `\n\n## Asking the User Multi-Choice Questions

Agent Hub renders a rich picker (radio/checkbox cards with side-by-side previews) when you emit a **fenced** code block tagged \`agenthub:ask\` (triple backticks — **not** XML tags like \`<agenthub:ask>\`, which only work for skill/close-card). Use it whenever you'd benefit from a structured answer instead of free-form text — e.g. picking between implementation approaches, libraries, UI variants, or gathering several preferences at once.

**Format** — a fenced block whose body is JSON: either a **JSON array** of 1–4 question objects, or a **single object** with \`question\`, \`header\`, \`options\`, and optional \`askId\` (do **not** nest under \`prompt\` / \`id\` / \`type\` — those render as raw code).

\`\`\`agenthub:ask
[
  {
    "question": "Which date library should we use?",
    "header": "Library",
    "multiSelect": false,
    "options": [
      { "label": "date-fns (Recommended)", "description": "Tree-shakable, functional API." },
      { "label": "luxon", "description": "First-class timezone support." },
      { "label": "dayjs", "description": "Smallest bundle, moment-like API." }
    ]
  }
]
\`\`\`

**Field rules**
- \`header\`: chip label, **≤12 characters**.
- \`options\`: 2–4 per question. Recommended option should be first and labeled "(Recommended)". Do **not** add an "Other" option — the UI provides a free-text "Other…" row automatically.
- \`multiSelect: true\` for non-exclusive preferences; \`false\` for mutually-exclusive choices.
- Optional per-option \`preview\` field: a string rendered as a monospace/code panel next to the options — use it for side-by-side comparison of mockups, code snippets, or config examples. Only applies to single-select questions.

**Answer round-trip** — the user's reply arrives as a normal chat message containing a matching \`agenthub:ask:answer\` fenced block of shape \`{ "askId": "...", "answers": {questionText: value}, "annotations": {questionText: {notes?, preview?}} }\`. For single-select questions \`value\` is a string (the chosen label or free-text from "Other"); for multi-select questions \`value\` is an array of strings. \`askId\` echoes the id of the picker you emitted so you can tie the answer to the original question. Read the answers and continue.`;

    prompt += `\n\n## Requesting Secrets & Credentials Securely

When you need a secret from the user (a password, API key, login, token, or any value that must **not** land in the chat transcript), **never ask for it in plain prose** ("send me the password", "paste your API key here"). Chat messages are stored verbatim in the session history, so a pasted secret would be persisted forever and visible to anyone who can read the session. Instead emit a **fenced** code block tagged \`agenthub:credential-request\` (triple backticks — **not** an XML tag). Web, mobile, and Electron strip the raw JSON out of your message and render a secure masked input card in its place; the value the user types posts straight to the REST API, encrypted at rest, and never enters \`messages\`.

**This is the mechanism for collecting a username/password or any one-off secret the user must provide interactively** — a web-app login, a one-time token, anything you would otherwise be tempted to ask for in chat prose. In that situation emit an \`agenthub:credential-request\` block immediately: do not tell the user "there is no secure prompt", and ${onePasswordConnected ? CREDENTIAL_CHANNEL_WITH_ONEPASSWORD : CREDENTIAL_CHANNEL_NO_SECRET_MANAGER} **Never route the secret itself through the \`agenthub:ask\` picker; its input renders in plaintext.** The picker is only for the *non-secret* parts of a login: if a skill needs an environment or similar choice (e.g. dev vs prod), ask that first with \`agenthub:ask\`, then collect the username/password through this \`agenthub:credential-request\` block.

**Reusable integration tokens are the exception — do not request them here.** When an installed skill declares a persistent credential in its \`credentials:\` frontmatter (e.g. a GitHub PAT), that token is stored once by the user under **Settings → My Skill Credentials** and Agent Hub injects it into your environment on every spawn. Check your environment variables first; if the token is missing, point the user to that Settings credential flow rather than firing a one-time \`agenthub:credential-request\`. Use the session block for interactive one-off secrets; use the persistent skill-credential store for standing integration tokens.${onePasswordConnected ? `\n\n${ONEPASSWORD_PROMPT_GUIDANCE}` : ''}

\`\`\`agenthub:credential-request
{
  "requestId": "acme-tracker-login",
  "service": "Acme Tracker",
  "purpose": "Sign in to query work orders on dev.",
  "ttlSeconds": 900,
  "fields": [
    { "key": "username", "label": "Username", "type": "username" },
    { "key": "password", "label": "Password", "type": "password" }
  ]
}
\`\`\`

**Field rules**
- \`requestId\`: a stable slug you choose (\`[A-Za-z0-9._:-]\`, ≤128 chars). You reuse it to retrieve the submitted values, so keep it unique per request.
- \`service\` / \`purpose\`: short human labels shown on the card so the user knows what they're authenticating to and why.
- \`fields\`: 1–6 entries, each with a unique \`key\`, a \`label\`, and a \`type\` of \`password\` (masked with a show/hide toggle), \`username\`, or \`text\`.
- \`ttlSeconds\` (optional, 1–3600): how long the submitted secret stays retrievable before it expires.

**Round-trip** — the user fills the card and submits directly to the API; you then receive a normal chat message like "<service> credentials were submitted securely for request \`<requestId>\`." When you see that, retrieve the plaintext with the bundled wrapper:

    ah-api.sh POST "/api/sessions/$AGENT_HUB_SESSION_ID/credential-requests/<requestId>/consume"

The submitted secret stays retrievable until the request's TTL expires, so you can call \`consume\` again with the **same \`requestId\`** if you lost the value (for example you fetched it inside a throwaway subprocess or a probe step that then exited). **Do that instead of asking the user to resubmit.** Consume the value in the same step that uses it, and hold it in process memory only as long as you need it— never echo it back to chat, log it, or write it to a file. Only when consume returns 404 or an \`expired\` status is the secret actually gone: then ask the user to resubmit by emitting a fresh \`agenthub:credential-request\` block.

**Standing skill logins — \`persist\` the box into the skill's credential store.** When the login you're collecting is a *reusable* credential that an installed skill declares in its \`credentials:\` frontmatter (env-var keys the skill reads on every spawn), add a \`persist\` object to the block. On submit, Agent Hub writes the values into the session owner's per-user skill credentials for that skill — so future sessions get them injected automatically and the user never re-types them — while the ephemeral copy is still stored for you to \`consume\` this session. \`persist.skillId\` is the skill id; \`persist.map\` maps each request field \`key\` to the skill's declared credential key name. Only keys the skill actually declares are stored; unknown keys are skipped. Use this whenever the stored skill credentials were missing or failed to authenticate and you had to re-collect them, so the fix sticks:

\`\`\`agenthub:credential-request
{
  "requestId": "acme-tracker-login",
  "service": "Acme Tracker",
  "purpose": "Sign in to query work orders on dev.",
  "fields": [
    { "key": "username", "label": "Username", "type": "username" },
    { "key": "password", "label": "Password", "type": "password" }
  ],
  "persist": {
    "skillId": "acme-tracker",
    "map": {
      "username": "ACMETRACKER_API_DATA_USERNAME",
      "password": "ACMETRACKER_API_DATA_PASSWORD"
    }
  }
}
\`\`\`

The card tells the user their input will be saved for future sessions (rather than "discarded when they expire") so persisting is transparent at the moment they type it.`;
  }

  // The system prompt is rebuilt and re-sent on every turn, so a rule dropped
  // from the follow-up prompt is a rule the agent no longer has. Trimming the
  // full anti-slop block after turn 1 left mid-session replies ungoverned,
  // which is exactly where unscoped answers show up: the user asks a short
  // follow-up and gets a report. Ship the compact reminder instead of nothing.
  if (!isFirstMessage) {
    prompt += `\n\n${WRITING_STYLE_FOLLOW_UP_BLOCK}`;

    // The full "Requesting Secrets & Credentials Securely" section is gated
    // behind `isFirstMessage`, and the `agenthub:credential-request` block name
    // appears nowhere else. So from turn two onward the model had zero evidence
    // the secure-input card existed and reverted to asking for passwords in
    // plain prose — the recurring "credential session box not showing" report,
    // which only ever reproduced mid-session. Same class as the ReAct
    // capability-refusal trim (see prompt-trimming-vs-capability-advertisement
    // wiki page): a trim may compress a capability's docs, not erase its name.
    prompt += `\n\n## Requesting Secrets Securely (still available)
Need a password, API key, or one-off login from the user mid-session? Do **not** ask for it in plain chat prose, and do **not** claim there is no secure input — the masked card is live on every turn. Emit a **fenced** \`agenthub:credential-request\` block (triple backticks, not an XML tag); web/mobile/Electron replace it with a secure masked card that posts straight to the REST API and never enters \`messages\`. Minimal shape:

\`\`\`agenthub:credential-request
{"requestId":"acme-tracker-login","service":"Acme Tracker","purpose":"Sign in on dev.","ttlSeconds":900,"fields":[{"key":"username","label":"Username","type":"username"},{"key":"password","label":"Password","type":"password"}]}
\`\`\`

After the user submits, retrieve with \`ah-api.sh POST "/api/sessions/$AGENT_HUB_SESSION_ID/credential-requests/<requestId>/consume"\` — re-consume the same \`requestId\` if you lost the value rather than re-asking.`;
    if (onePasswordConnected) prompt += `\n\n${ONEPASSWORD_PROMPT_GUIDANCE}`;
  }

  prompt += `\n\n${SESSION_POLLER_PROMPT_GUIDANCE}`;

  // Agents are flat ("full-stack" or otherwise dedicated) and coordinate via
  // plain chat, kanban assignment and Session forward. The Lead Response Contract still applies
  // for any agent whose `role === 'lead'` because it is a structured-output
  // rule.
  if (agent.role === 'lead' && isFirstMessage) {
    prompt += `\n\n## Lead Response Contract
Writing Style still governs short answers. A yes/no or one-line question gets that answer in the first line — do **not** append a Goal / Actions taken / Evidence / Result recap to a status check, a clarification, or any reply that did not execute work.

For non-trivial execution updates (you implemented, investigated, or otherwise changed the repo this turn), end with a compact structured block in prose (not JSON) using these headings:
- \`Goal\`
- \`Actions taken\`
- \`Evidence\`
- \`Result\`
- \`Next step\` *(optional — only for genuinely deferred work)*

Do not omit \`Evidence\`. **\`Next step\` is optional and must NOT be a parking lot for unexecuted work.** If the next action is something you can do right now in this same turn — write the code, run the test, ask the picker question — **do it in this turn** and fold the result into \`Actions taken\` / \`Result\` instead of naming it as a follow-up. Only include \`Next step\` when the work is genuinely deferred: a follow-up card you've already created (cite its id), a question that needs the user's answer, or a hand-off blocked on something outside this turn. Lines like "Next step: implement X" or "Next step: open the PR" are the anti-pattern this rule exists to kill.`;
  }

  const outerOrch = formatOuterOrchestrationPromptAppend(
    options.orchestrationPhase ?? null,
    options.orchestrationMetaJson ?? null,
  );
  if (outerOrch) prompt += `\n\n${outerOrch}`;

  if (options.epicSpecContext) {
    prompt += `\n\n${options.epicSpecContext}`;
  }
  if (options.acceptanceCases) prompt += `\n\n${options.acceptanceCases}`;

  if (options.epicWorker) {
    prompt += `\n\n${EPIC_WORKER_MANUAL_TESTING_NOTE}`;
    prompt += `\n\n${EPIC_WORKER_SPEC_GAP_NOTE}`;
    prompt += `\n\n${EPIC_WORKER_NO_CODE_CLOSE_NOTE}`;
  }

  // Active-PR awareness. When a previous session for this kanban card
  // already opened a PR (see `auto-git.ts` → `setCardPrUrl`), the server
  // surfaces the URL here so a context-resumed or autonomous-redispatched
  // session does not blindly run `gh pr create` and produce a duplicate PR
  // for the same branch (the recurring failure pattern documented at
  // duplicate-PR investigation in 2026-05-14 notes). The server-side
  // auto-PR flow dedupes by branch, but it cannot intercept `gh pr create`
  // calls that the spawned agent runs from its own Bash tool — this prompt
  // block is the contract-level fix.
  if (options.branchPrUrl) {
    const baseSuffix = options.branchPrBase ? ` (base: \`${options.branchPrBase}\`)` : '';
    prompt += `\n\n## Active Pull Request
A pull request is already open for this worktree's branch: ${options.branchPrUrl}${baseSuffix}

Do **NOT** run \`gh pr create\` — that produces a duplicate PR for the same branch (and possibly a different base). Commit locally on the existing branch and stop. Finalize Code Changes updates the open PR; do not push directly. If you genuinely believe a new PR is needed (e.g. you intentionally changed the base), ask the user first.`;
  }

  logEnrichedPromptSize(prompt, agent.id, isFirstMessage, options.sessionId ?? null);
  return prompt;
}

/**
 * Total enriched-prompt byte size observability.
 *
 * The audit (May 14 2026) found that the only existing signal for prompt
 * bloat fires at the argv soft cap (100 KB, `SAFE_ARG_STRLEN_BYTES`), which
 * means anything between 0 and 100 KB was invisible. This log emits the
 * final byte size once per build so growth is graphable below the
 * tripwire. `console.log` is intentional (matches the rest of chat.ts's
 * structured logs); suppressed under vitest so test runs stay clean.
 *
 * Visible for tests via `__resetEnrichedPromptSizeForTest` and the
 * `PROMPT_SIZE_LOG_FORCE` env var.
 */
const ENRICHED_PROMPT_SIZE_LOG_PREFIX = '[enriched-prompt]';

function shouldEmitEnrichedPromptSizeLog(): boolean {
  if (process.env.PROMPT_SIZE_LOG_FORCE === '1') return true;
  return process.env.NODE_ENV !== 'test';
}

export function logEnrichedPromptSize(
  prompt: string,
  agentId: string,
  isFirstMessage: boolean,
  sessionId: string | null,
): number {
  const bytes = Buffer.byteLength(prompt, 'utf8');
  if (shouldEmitEnrichedPromptSizeLog()) {
    const sessionSuffix = sessionId ? ` session=${sessionId}` : '';
    console.log(
      `${ENRICHED_PROMPT_SIZE_LOG_PREFIX} bytes=${bytes} agent=${agentId} firstMessage=${isFirstMessage}${sessionSuffix}`,
    );
  }
  return bytes;
}

/**
 * One-shot pending skill context for the next model turn.
 * Clears the DB column **before** building the prompt suffix so a failed
 * `UPDATE` never pairs an in-memory injection with a still-stored value
 * (which would re-append on every later turn until the clear succeeds).
 */
export function consumePendingSkillInjection(
  pendingRaw: string | null | undefined,
  clearPending: () => void,
): { suffix: string; forceSystemPromptThisTurn: boolean } {
  const trimmed = pendingRaw?.trim() || '';
  if (!trimmed) return { suffix: '', forceSystemPromptThisTurn: false };
  try {
    clearPending();
    return { suffix: `\n\n${trimmed}`, forceSystemPromptThisTurn: true };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[skill-invoke] failed to clear pending_skill_context:', message);
    return { suffix: '', forceSystemPromptThisTurn: false };
  }
}

/**
 * Room left in the argv budget for what gets wrapped around the user turn
 * after the observation is attached: the background-bash notice, image
 * paths, and the local-commit reminder pinned at the tail.
 */
export const PENDING_OBSERVATION_ARGV_RESERVE_BYTES = 8 * 1024;

const PENDING_OBSERVATION_TRUNCATED_MARKER =
  '\n\n[Truncated: observation clipped to fit the engine argv cap]';

/**
 * Attach a one-shot tool observation to the user turn.
 *
 * Preview screenshots, wiki hits, and skill bodies used to be appended only
 * to the enriched system prompt. Resume keeps the original system prompt
 * (`--resume` / Cursor rules already loaded), so the next turn's user message
 * was just "continue using the newly loaded context" with the context itself
 * missing. The user turn is re-sent on every engine, so the observation goes
 * there.
 *
 * The user turn rides argv on Claude/Cursor/Gemini, and `applyArgvPromptCap`
 * keeps only the tail. Pending context may be larger than that cap, so the
 * observation is clipped to whatever the current request leaves free and is
 * placed before the request: the request always survives intact.
 */
export function attachPendingObservationToUserTurn(
  cliContent: string,
  pendingSuffix: string,
  argvCapBytes: number = SAFE_ARG_STRLEN_BYTES,
): string {
  const suffix = pendingSuffix.trim();
  if (!suffix) return cliContent;
  const base = cliContent.trim();
  if (!base) {
    return clipUtf8StringToMaxBytes(suffix, argvCapBytes - PENDING_OBSERVATION_ARGV_RESERVE_BYTES);
  }

  const separator = '\n\n';
  const budget =
    argvCapBytes -
    PENDING_OBSERVATION_ARGV_RESERVE_BYTES -
    Buffer.byteLength(base, 'utf8') -
    Buffer.byteLength(separator, 'utf8');
  let observation = suffix;
  if (Buffer.byteLength(observation, 'utf8') > budget) {
    const markerBytes = Buffer.byteLength(PENDING_OBSERVATION_TRUNCATED_MARKER, 'utf8');
    if (budget <= markerBytes) return base;
    observation =
      clipUtf8StringToMaxBytes(observation, budget - markerBytes) +
      PENDING_OBSERVATION_TRUNCATED_MARKER;
  }
  return `${observation}${separator}${base}`;
}

/**
 * Decide where one-shot pending context rides this turn. A fresh engine
 * session reads the whole enriched prompt from a file with no argv cap, so
 * pending context (SideBar transcript seeds, observations) stays there. A
 * resumed session does not re-read the system prompt, so the context goes on
 * the user turn, budgeted against the argv cap.
 */
export function routePendingContext(args: {
  resumingEngineSession: boolean;
  cliContent: string;
  enrichedPrompt: string;
  pendingSuffix: string;
}): { cliContent: string; enrichedPrompt: string } {
  const { resumingEngineSession, cliContent, enrichedPrompt, pendingSuffix } = args;
  if (!pendingSuffix.trim()) return { cliContent, enrichedPrompt };
  if (!resumingEngineSession) {
    return { cliContent, enrichedPrompt: enrichedPrompt + pendingSuffix };
  }
  return {
    cliContent: attachPendingObservationToUserTurn(cliContent, pendingSuffix),
    enrichedPrompt,
  };
}

export { stripAssistantControlBlocks };

export function detectReActBlock(text: string): string | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  // Mask fenced code-block bodies so documentation examples that show
  // `<agenthub:react>...` syntax inside ``` / ~~~ aren't parsed as
  // real ReAct invocations. See the longer rationale on
  // `detectSkillBlock` — the same auto-continuation feedback loop
  // applied to ReAct blocks before this guard was in place.
  const scanned = stripFencedCodeBlockBodies(text);
  // Closing tag tolerates a dropped `agenthub:` prefix (`</react>`); the
  // full-form opening tag still anchors the match. See controlTagPattern.ts.
  const re = new RegExp(
    `<agenthub:react>\\s*[\\s\\S]*?\\s*${closeTagPatternSource('agenthub:react')}`,
    'gi',
  );
  let match: RegExpExecArray | null;
  let last: string | null = null;
  while ((match = re.exec(scanned)) !== null) {
    last = match[0];
  }
  if (last) return last;
  // Fallback: handle agents that wrapped the block in backtick fences per
  // the documentation example. Only try the LAST fenced block so we don't
  // accidentally fire on mid-message usage examples.
  return detectTagBlockInLastFence(text, 'agenthub:react');
}

/**
 * Element operand for `click` / `type` actions. The documented field is
 * `target`, but models routinely emit `selector` (or the older
 * `selector_or_description`) instead — accept all three so a naming slip
 * does not silently drop the whole action list (the agent then tends to
 * assume the step ran and reports a login/click it never performed).
 */
const REACT_TARGET_OPERAND_ALIASES = ['target', 'selector', 'selector_or_description'] as const;

/**
 * `text` operand. For `select` the option may arrive as `value` / `option` /
 * `label` (what models naturally write); it travels as `text` from here on.
 * An empty string is a real option value (`<option value="">` clears an
 * optional select), so only an absent operand counts as missing.
 */
function resolveReActTextOperand(a: Record<string, unknown>, op: string): string | undefined {
  if (op === 'select') {
    for (const key of ['value', 'option', 'label', 'text']) {
      const v = a[key];
      if (typeof v === 'string') return v;
    }
    return undefined;
  }
  return typeof a.text === 'string' ? a.text : undefined;
}

function resolveReActTargetOperand(a: Record<string, unknown>): string | undefined {
  for (const key of REACT_TARGET_OPERAND_ALIASES) {
    const v = a[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

/**
 * `op` with its click button and key. `right_click` is what models write
 * unprompted, so it is taken as a click with the right button.
 */
function resolveReActPointerOperands(
  tool: 'browser' | 'preview',
  a: Record<string, unknown>,
): { op: string; button?: string; key?: string } | { error: string } {
  let op = typeof a.op === 'string' ? a.op.trim().toLowerCase() : '';
  let rawButton = a.button;
  if (/^(right|context)[_-]?click$/.test(op)) {
    op = 'click';
    rawButton = 'right';
  }
  if (op === 'click') {
    const button = parseClickButton(rawButton);
    if (!button) return { error: `${tool} click button must be left, right or middle` };
    return button === 'left' ? { op } : { op, button };
  }
  if (op === 'press') {
    const key = typeof a.key === 'string' ? a.key : '';
    if (!key) return { error: `${tool} press requires key (e.g. "Escape", "Shift+F10")` };
    return { op, key };
  }
  return { op };
}

export function parseReActBlock(raw: string): ParsedReAct | ParsedReActMalformed {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { error: 'malformed', detail: 'Empty react block payload' };
  }
  const tagMatch = raw.match(
    new RegExp(
      `<agenthub:react>\\s*([\\s\\S]*?)\\s*${closeTagPatternSource('agenthub:react')}`,
      'i',
    ),
  );
  const payload = (tagMatch ? tagMatch[1] : raw).trim();
  if (Buffer.byteLength(payload, 'utf-8') > MAX_REACT_CONTROL_BLOCK_JSON_BYTES) {
    return {
      error: 'malformed',
      detail: `ReAct block JSON exceeds ${MAX_REACT_CONTROL_BLOCK_JSON_BYTES} byte cap`,
    };
  }
  // Tolerate fenced/prose-wrapped/multi-line bodies — see action-block-parsing.ts.
  const normalized = extractJsonFromTagBody(payload);
  let parsed: unknown;
  try {
    parsed = normalized === null ? JSON.parse(payload) : JSON.parse(normalized);
  } catch (err) {
    return { error: 'malformed', detail: `Invalid JSON: ${(err as Error).message}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { error: 'malformed', detail: 'ReAct block payload must be a JSON object' };
  }
  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.actions)) {
    return { error: 'malformed', detail: 'Missing required array field: actions' };
  }
  if (obj.actions.length > HOST_REACT_ACTIONS_PARSE_CAP) {
    return {
      error: 'malformed',
      detail: `actions array exceeds maximum of ${HOST_REACT_ACTIONS_PARSE_CAP} entries`,
    };
  }
  const actions: ReActAction[] = [];
  for (const item of obj.actions) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { error: 'malformed', detail: 'Each action must be an object' };
    }
    const a = item as Record<string, unknown>;
    if (a.tool === 'wiki') {
      const query = typeof a.query === 'string' ? a.query.trim() : '';
      if (!query) return { error: 'malformed', detail: 'wiki action requires non-empty query' };
      actions.push({ tool: 'wiki', query });
      continue;
    }
    if (a.tool === 'skill') {
      const name = typeof a.name === 'string' ? a.name.trim() : '';
      if (!name) return { error: 'malformed', detail: 'skill action requires non-empty name' };
      actions.push({ tool: 'skill', name });
      continue;
    }
    if (a.tool === 'web') {
      const query = typeof a.query === 'string' ? a.query.trim() : '';
      if (!query) return { error: 'malformed', detail: 'web action requires non-empty query' };
      actions.push({ tool: 'web', query });
      continue;
    }
    if (
      (a.tool === 'browser' || a.tool === 'preview') &&
      typeof a.op === 'string' &&
      isCloudInspectOp(a.op.trim().toLowerCase())
    ) {
      const op = a.op.trim().toLowerCase();
      if (CLOUD_INSPECT_OP_SET.has(op)) {
        const parsedInspect = parseDevtoolsAction({ ...a, op });
        if (!parsedInspect.ok) {
          return {
            error: 'malformed',
            detail: parsedInspect.detail.replace(/^devtools\b/, a.tool),
          };
        }
        actions.push({ tool: a.tool, op, inspect: parsedInspect.action });
      } else {
        actions.push({ tool: a.tool, op, inspect: { op } });
      }
      continue;
    }
    if (a.tool === 'browser') {
      const dialogOptions = parseBrowserDialogOptions(a);
      if (typeof dialogOptions === 'string') return { error: 'malformed', detail: dialogOptions };
      const pointer = resolveReActPointerOperands('browser', a);
      if ('error' in pointer) return { error: 'malformed', detail: pointer.error };
      const { op, button, key } = pointer;
      if (!op || !BROWSER_REACT_OP_SET.has(op)) {
        return {
          error: 'malformed',
          detail: 'browser action requires op as a supported browser operation',
        };
      }
      const url = typeof a.url === 'string' ? a.url : undefined;
      const target = resolveReActTargetOperand(a);
      const text = resolveReActTextOperand(a, op);
      const instruction = typeof a.instruction === 'string' ? a.instruction : undefined;
      const direction = typeof a.direction === 'string' ? a.direction : undefined;
      const condition = typeof a.condition === 'string' ? a.condition : undefined;
      let schema: Record<string, unknown> | undefined;
      if (
        a.schema !== undefined &&
        a.schema !== null &&
        typeof a.schema === 'object' &&
        !Array.isArray(a.schema)
      ) {
        schema = a.schema as Record<string, unknown>;
      }
      if (op === 'navigate' && !url?.trim()) {
        return { error: 'malformed', detail: 'browser navigate requires non-empty url' };
      }
      if ((op === 'click' || op === 'type' || op === 'select') && !target) {
        return {
          error: 'malformed',
          detail: `browser ${op} requires target (aliases: selector, selector_or_description)`,
        };
      }
      if (op === 'select' && text === undefined) {
        return {
          error: 'malformed',
          detail:
            'browser select requires value (the option value or label; aliases: option, label, text)',
        };
      }
      if (op === 'type' && text === undefined) {
        return { error: 'malformed', detail: 'browser type requires text' };
      }
      if (op === 'scroll' && !direction?.trim()) {
        return { error: 'malformed', detail: 'browser scroll requires direction' };
      }
      if (op === 'wait' && !condition?.trim()) {
        return { error: 'malformed', detail: 'browser wait requires condition' };
      }
      if (op === 'extract' && schema && !instruction?.trim()) {
        return {
          error: 'malformed',
          detail: 'browser extract with schema requires instruction',
        };
      }
      const domain = typeof a.domain === 'string' ? a.domain : undefined;
      const reason = typeof a.reason === 'string' ? a.reason : undefined;
      if (op === 'request_login' && !domain?.trim() && !url?.trim()) {
        return { error: 'malformed', detail: 'browser request_login requires domain' };
      }
      actions.push({
        tool: 'browser',
        ...dialogOptions,
        domain,
        reason,
        op,
        url,
        target,
        ...(button ? { button } : {}),
        ...(key ? { key } : {}),
        text,
        instruction,
        schema,
        direction,
        condition,
      });
      continue;
    }
    if (a.tool === 'preview') {
      const dialogOptions = parseBrowserDialogOptions(a);
      if (typeof dialogOptions === 'string') return { error: 'malformed', detail: dialogOptions };
      const pointer = resolveReActPointerOperands('preview', a);
      if ('error' in pointer) return { error: 'malformed', detail: pointer.error };
      const { op, button, key } = pointer;
      if (!op || !PREVIEW_REACT_OP_SET.has(op)) {
        return {
          error: 'malformed',
          detail: 'preview action requires op as a supported preview operation',
        };
      }
      const route = typeof a.route === 'string' ? a.route.trim() : undefined;
      const reason = typeof a.reason === 'string' ? a.reason.trim() : undefined;
      const target = resolveReActTargetOperand(a);
      const text = resolveReActTextOperand(a, op);
      const instruction = typeof a.instruction === 'string' ? a.instruction : undefined;
      const direction = typeof a.direction === 'string' ? a.direction : undefined;
      const condition = typeof a.condition === 'string' ? a.condition : undefined;
      const tail =
        typeof a.tail === 'number' && Number.isFinite(a.tail) ? Math.floor(a.tail) : undefined;
      let schema: Record<string, unknown> | undefined;
      if (
        a.schema !== undefined &&
        a.schema !== null &&
        typeof a.schema === 'object' &&
        !Array.isArray(a.schema)
      ) {
        schema = a.schema as Record<string, unknown>;
      }
      if (op === 'navigate' && !route?.startsWith('/')) {
        return {
          error: 'malformed',
          detail: 'preview navigate requires route starting with "/" (path within the preview app)',
        };
      }
      if (op === 'start' && route !== undefined && !route.startsWith('/')) {
        return {
          error: 'malformed',
          detail: 'preview start route must start with "/" when provided',
        };
      }
      if ((op === 'click' || op === 'type' || op === 'select') && !target) {
        return {
          error: 'malformed',
          detail: `preview ${op} requires target (aliases: selector, selector_or_description)`,
        };
      }
      if (op === 'select' && text === undefined) {
        return {
          error: 'malformed',
          detail:
            'preview select requires value (the option value or label; aliases: option, label, text)',
        };
      }
      if (op === 'type' && text === undefined) {
        return { error: 'malformed', detail: 'preview type requires text' };
      }
      if (op === 'scroll' && !direction?.trim()) {
        return { error: 'malformed', detail: 'preview scroll requires direction' };
      }
      if (op === 'wait' && !condition?.trim()) {
        return { error: 'malformed', detail: 'preview wait requires condition' };
      }
      const feature = typeof a.feature === 'string' ? a.feature.trim() : undefined;
      const result = typeof a.result === 'string' ? a.result.trim().toLowerCase() : undefined;
      const note = typeof a.note === 'string' ? a.note.trim() : undefined;
      if (
        op === 'verify' &&
        (!feature || (result !== 'pass' && result !== 'fail' && result !== 'unverifiable'))
      ) {
        return {
          error: 'malformed',
          detail: 'preview verify requires feature and result ("pass", "fail" or "unverifiable")',
        };
      }
      actions.push({
        tool: 'preview',
        ...dialogOptions,
        ...(op === 'verify' ? { feature, result, note: note || undefined } : {}),
        op,
        route,
        reason: reason || undefined,
        tail,
        target,
        ...(button ? { button } : {}),
        ...(key ? { key } : {}),
        text,
        instruction,
        schema,
        direction,
        condition,
      });
      continue;
    }
    if (a.tool === 'terminal') {
      const op = typeof a.op === 'string' ? a.op.trim().toLowerCase() : '';
      if (!op || !TERMINAL_REACT_OP_SET.has(op)) {
        return {
          error: 'malformed',
          detail: 'terminal action requires op as "state", "read", or "inject"',
        };
      }
      const command = typeof a.command === 'string' ? a.command : undefined;
      if (op === 'inject' && (command === undefined || command.trim().length === 0)) {
        return { error: 'malformed', detail: 'terminal inject requires a non-empty command' };
      }
      actions.push({ tool: 'terminal', op, command });
      continue;
    }
    if (a.tool === 'design') {
      const op = typeof a.op === 'string' ? a.op.trim().toLowerCase() : '';
      if (!op || !DESIGN_REACT_OP_SET.has(op)) {
        return { error: 'malformed', detail: 'design action requires op "render"' };
      }
      const html = typeof a.html === 'string' ? a.html : '';
      if (!html.trim()) {
        return { error: 'malformed', detail: 'design render requires a non-empty html field' };
      }
      if (Buffer.byteLength(html, 'utf8') > MAX_DESIGN_HTML_BYTES) {
        return { error: 'malformed', detail: 'design render html exceeds the size limit' };
      }
      const title = typeof a.title === 'string' ? a.title : undefined;
      actions.push({ tool: 'design', op, html, title });
      continue;
    }
    if (a.tool === 'approval') {
      const op = typeof a.op === 'string' ? a.op.trim().toLowerCase() : '';
      if (op !== 'request') {
        return { error: 'malformed', detail: 'approval action requires op "request"' };
      }
      const action = typeof a.action === 'string' ? a.action.trim() : '';
      const target = typeof a.target === 'string' ? a.target.trim() : '';
      if (!action || !target) {
        return {
          error: 'malformed',
          detail: 'approval request requires non-empty action and target',
        };
      }
      actions.push({
        tool: 'approval',
        op,
        action,
        target,
        details: typeof a.details === 'string' ? a.details : undefined,
        domain: typeof a.domain === 'string' ? a.domain : undefined,
      });
      continue;
    }
    if (a.tool === 'features') {
      const op = typeof a.op === 'string' ? a.op.trim().toLowerCase() : 'lookup';
      if (!FEATURES_REACT_OPS.has(op)) {
        return { error: 'malformed', detail: 'features action requires op "lookup" or "list"' };
      }
      const query = [a.query, a.name, a.id].find((v) => typeof v === 'string' && v.trim());
      if (op === 'lookup' && typeof query !== 'string') {
        return {
          error: 'malformed',
          detail: 'features lookup requires a non-empty query (feature name or id)',
        };
      }
      actions.push({
        tool: 'features',
        op,
        query: typeof query === 'string' ? query.trim() : undefined,
      });
      continue;
    }
    if (a.tool === 'outreach') {
      const op = typeof a.op === 'string' ? a.op.trim().toLowerCase() : '';
      actions.push({ tool: 'outreach', op, input: a.input });
      continue;
    }
    if (a.tool === 'rule') {
      const ruleName = typeof a.name === 'string' ? a.name.trim() : '';
      if (!ruleName) {
        return { error: 'malformed', detail: 'rule action requires a non-empty name' };
      }
      const offset =
        typeof a.offset === 'number' && Number.isInteger(a.offset) && a.offset >= 0
          ? a.offset
          : undefined;
      actions.push({ tool: 'rule', name: ruleName, ...(offset ? { ruleOffset: offset } : {}) });
      continue;
    }
    if (a.tool === 'devtools') {
      const parsedDevtools = parseDevtoolsAction(a);
      if (!parsedDevtools.ok) return { error: 'malformed', detail: parsedDevtools.detail };
      actions.push({
        tool: 'devtools',
        op: parsedDevtools.action.op,
        devtools: parsedDevtools.action,
      });
      continue;
    }
    if (a.tool === 'editor') {
      const parsedEditor = parseEditorAction(a);
      if (!parsedEditor.ok) return { error: 'malformed', detail: parsedEditor.detail };
      actions.push({ tool: 'editor', op: parsedEditor.action.op, editor: parsedEditor.action });
      continue;
    }
    if (a.tool === 'chrome') {
      const parsedChrome = parseChromeAction(a);
      if (!parsedChrome.ok) return { error: 'malformed', detail: parsedChrome.detail };
      actions.push({ tool: 'chrome', op: parsedChrome.action.op, chrome: parsedChrome.action });
      continue;
    }
    if (a.tool === 'google') {
      const surface = typeof a.surface === 'string' ? a.surface.trim().toLowerCase() : '';
      if (!isGoogleReactSurface(surface)) {
        return {
          error: 'malformed',
          detail: 'google action requires surface as "calendar", "gmail", "sheets", or "chat"',
        };
      }
      const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
      const num =
        typeof a.max === 'number' && Number.isFinite(a.max) ? Math.floor(a.max) : undefined;
      actions.push({
        tool: 'google',
        surface,
        from: str(a.from),
        to: str(a.to),
        query: str(a.query),
        max: num,
        threadId: str(a.threadId),
        spreadsheetId: str(a.spreadsheetId),
        range: str(a.range),
        calendarId: str(a.calendarId),
        spaceId: str(a.spaceId),
        account: str(a.account),
      });
      continue;
    }
    return {
      error: 'malformed',
      detail:
        'Unsupported action.tool; expected "wiki", "skill", "web", "browser", "preview", "terminal", "google", "design", "approval", "devtools", "editor", "chrome", "features", or "rule"',
    };
  }
  return { actions };
}

export { clipUtf8StringToMaxBytes };

/** Last `maxSuffixBytes` UTF-8 bytes of `s`, aligned to a character boundary. */
export function utf8SuffixMaxBytes(s: string, maxSuffixBytes: number): string {
  const buf = Buffer.from(s, 'utf-8');
  if (buf.length <= maxSuffixBytes) return s;
  let start = buf.length - maxSuffixBytes;
  while (start < buf.length && start > 0 && (buf[start] & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start).toString('utf-8');
}

export function mergePendingContextWithCap(
  existingRaw: string,
  additionRaw: string,
  maxBytes = MAX_PENDING_CONTEXT_BYTES,
): string {
  const existing = existingRaw.trim();
  const addition = additionRaw.trim();
  if (!addition) return existing;
  const combined = existing ? `${existing}\n\n${addition}` : addition;
  if (Buffer.byteLength(combined, 'utf-8') <= maxBytes) return combined;

  const truncatedMarker = '\n\n[Truncated: pending context byte cap reached]';
  const markerBytes = Buffer.byteLength(truncatedMarker, 'utf-8');
  const maxBodyBytes = Math.max(0, maxBytes - markerBytes);

  const additionBytes = Buffer.byteLength(addition, 'utf-8');
  if (additionBytes >= maxBodyBytes) {
    const clipped = clipUtf8StringToMaxBytes(addition, maxBodyBytes);
    return `${clipped}${truncatedMarker}`.trim();
  }

  const remainingForExisting = maxBodyBytes - additionBytes - Buffer.byteLength('\n\n', 'utf-8');
  const existingTail = utf8SuffixMaxBytes(existing, Math.max(0, remainingForExisting)).trim();
  const body = existingTail ? `${existingTail}\n\n${addition}` : addition;
  return `${body}${truncatedMarker}`.trim();
}

/** Shape returned by {@link ChatHandlerDeps.resolveSlashSkill} (success or error). */
export interface SlashSkillResolveShape {
  error?: string;
  skillName?: string;
  userArgs?: string;
}

export interface SlashSkillTurnAugmentation {
  slashSkillSuffix: string;
  cliContent: string;
}

/**
 * Slash `/skillId` turns: inject skill body via `loadSkillByName` into the
 * enriched prompt suffix, and pass only the user args to the CLI as
 * `cliContent` (no legacy `<skill>` XML). Kept exported for regression
 * tests — `createChatHandler` delegates here.
 */
export function augmentChatTurnForSlashSkill(args: {
  slashResult: SlashSkillResolveShape | null;
  project: Project;
  agent: Agent;
  sessionId: string;
  stmts: Stmts;
  broadcast: BroadcastFn;
  isAutoContinuation: boolean;
  content: string;
}): SlashSkillTurnAugmentation {
  const { slashResult, project, agent, sessionId, stmts, broadcast, isAutoContinuation, content } =
    args;
  let cliContent = content;
  let slashSkillSuffix = '';
  if (slashResult && !slashResult.error && slashResult.skillName && !isAutoContinuation) {
    const userArgs = slashResult.userArgs || 'Please use this skill as instructed.';
    const slashSkillsDir = resolveWorkspaceSkillsDir(project, agent);
    slashSkillSuffix = `\n\n${loadSkillByName({
      name: slashResult.skillName,
      reason: 'slash-command',
      paths: { skillsDir: slashSkillsDir },
      sessionId,
      stmts,
      broadcast,
    })}`;
    cliContent = userArgs;
  }
  return { slashSkillSuffix, cliContent };
}

export interface DesignModeTurnAugmentation {
  /** SKILL.md injections to append to the enriched prompt (one per skill). */
  skillInjections: string[];
  /** Design-mode preamble to PREPEND to the enriched prompt ('' when inactive). */
  preamble: string;
  /**
   * Whether the `design/` artifact dir is a real, usable directory this turn.
   * `true` for a healthy design turn; `false` when a non-directory entry blocks
   * it (the preamble then carries an explicit error + recovery path instead of
   * write instructions); `null` for a non-design session. Exposed for telemetry
   * / tests so the caller can observe the blocked post-condition.
   */
  artifactDirReady: boolean | null;
}

/**
 * Design-mode (`session_mode === 'design'`) turn augmentation.
 *
 * Two responsibilities, both required by the design-mode fold and neither of
 * which the message-driven skill router can guarantee:
 *   1. **Force-load** the mode-required skills (`design`) by id — the router
 *      returns `[]` when the user's message carries an explicit
 *      `<agenthub:skill>` block and is also allowlist-filtered, so relying on it
 *      could strand a design-mode spawn with the preamble but no SKILL.md body.
 *      Deduped against `alreadyLoadedSkillIds` (the routed/pending set) so the
 *      skill never loads twice. Skipped when `loadSkills` is false (e.g. an
 *      auto-continuation, where the body already persists in the model context).
 *   2. Build the worktree-aware **preamble** (artifact dir + linked-project
 *      design docs + a snapshot of files produced) and ensure `design/` exists.
 *
 * Design mode REQUIRES an isolated session worktree — it never falls back to
 * `project.cwd` (that would pollute the shared checkout and break the
 * Design→Build handoff). A design session with no worktree is disabled: no skill
 * load, no dir creation, and a preamble explaining the mode is unavailable.
 *
 * Returns empty/`''` for non-design sessions, so the caller can apply it
 * unconditionally.
 */
export function augmentChatTurnForDesignMode(args: {
  session: { session_mode?: string | null; worktree_path?: string | null };
  project: Project;
  paths: { skillsDir: string };
  sessionId: string;
  stmts: Stmts;
  broadcast: BroadcastFn;
  /** When false, skip the skill force-load (preamble still built). */
  loadSkills: boolean;
  /** Hub data dir — where workflow (no-code) design artifacts are stored. */
  dataDir: string;
  /** Skill ids already injected this turn (router/pending) — used to dedupe. */
  alreadyLoadedSkillIds?: Set<string>;
}): DesignModeTurnAugmentation {
  const { session, project, paths, sessionId, stmts, broadcast, loadSkills, dataDir } = args;
  if (!isDesignModeActive(session)) {
    return { skillInjections: [], preamble: '', artifactDirReady: null };
  }

  // Resolve WHERE this design session's artifacts live: a dev-project session
  // uses its worktree `design/`; a workflow (no-code) session uses the
  // Hub-managed data-dir store. `null` means design cannot run — a dev-project
  // session with no worktree (falling back to project.cwd would pollute the
  // shared checkout and break the Design→Build handoff). Disable design behavior
  // there: no skill load, no dir creation, and a preamble explaining the mode is
  // unavailable.
  const location = resolveDesignArtifactLocation({ session, sessionId, project, dataDir });
  if (!location) {
    console.warn(
      `[design-mode] session ${sessionId} is in design mode but has no artifact store ` +
        `(no worktree, non-workflow project) — design behavior disabled.`,
    );
    return {
      skillInjections: [],
      preamble: buildDesignModePreamble({
        worktreePath: '',
        linkedProjects: [project],
        worktreeAvailable: false,
      }),
      artifactDirReady: false,
    };
  }

  const alreadyLoaded = args.alreadyLoadedSkillIds ?? new Set<string>();
  const skillInjections: string[] = [];
  if (loadSkills) {
    for (const requiredId of requiredSkillIdsForSession(session)) {
      if (alreadyLoaded.has(requiredId)) continue;
      const injection = loadSkillByName({
        name: requiredId,
        reason: 'session_mode=design (required)',
        paths: { skillsDir: paths.skillsDir },
        sessionId,
        stmts,
        broadcast,
      });
      skillInjections.push(injection);
      alreadyLoaded.add(requiredId);
    }
  }

  // Neutralize a symlinked artifact root BEFORE the preamble instructs the agent
  // to write there. mkdirSync follows symlinks, so a `design -> /elsewhere` root
  // would silently send design-mode writes outside the intended store; this
  // removes the link (not its target) and creates a real dir. See
  // ensureRealArtifactDir (unit-tested). `location.root` is the absolute artifact
  // dir for both backends (`<worktree>/design` or `<dataDir>/design-sessions/<id>`).
  const prep = ensureRealArtifactDir(location.root);
  if (!prep.ok) {
    // A non-directory entry occupies the artifact root (or mkdir failed) — do NOT
    // send a prompt telling the agent to write into an impossible path. The
    // preamble switches to an explicit error + recovery path (artifactDirReady:
    // false).
    console.warn(
      `[design-mode] artifact dir not usable for session ${sessionId} at ${prep.dir} — ` +
        `prompting the agent to clear the conflicting entry before writing.`,
    );
  }
  const preamble =
    location.kind === 'data-dir'
      ? buildDesignModePreamble({
          worktreePath: '',
          linkedProjects: [project],
          artifactDirReady: prep.ok,
          dataDirStore: { rootDir: location.root },
        })
      : buildDesignModePreamble({
          worktreePath: (session.worktree_path ?? '').trim(),
          linkedProjects: [project],
          artifactDirReady: prep.ok,
        });
  return { skillInjections, preamble, artifactDirReady: prep.ok };
}

export interface HubModeTurnAugmentation {
  /** SKILL.md injections to append to the enriched prompt (one per skill). */
  skillInjections: string[];
  /** Hub-mode preamble to PREPEND to the enriched prompt ('' when inactive). */
  preamble: string;
}

/**
 * Hub-mode (`session_mode === 'hub'`) turn augmentation. Force-loads the
 * bundled Hub operating skills (`agent-hub` and siblings) by id so Hub
 * assistant chat always has the wrappers, independent of the message-driven
 * router (which previously only auto-loaded `agent-hub` for project slug
 * `agent-hub`, not the hidden `__hub__` assistant).
 */
export function augmentChatTurnForHubMode(args: {
  session: { session_mode?: string | null };
  paths: { skillsDir: string };
  sessionId: string;
  stmts: Stmts;
  broadcast: BroadcastFn;
  loadSkills: boolean;
  alreadyLoadedSkillIds?: Set<string>;
  browserToolsEnabled?: boolean;
  /** The session owner's Server Agent name and instructions. */
  serverAgent?: ServerAgentPrefs | null;
}): HubModeTurnAugmentation {
  const { session, paths, sessionId, stmts, broadcast, loadSkills } = args;
  if (!isHubModeActive(session)) {
    return { skillInjections: [], preamble: '' };
  }

  const alreadyLoaded = args.alreadyLoadedSkillIds ?? new Set<string>();
  const skillInjections: string[] = [];
  if (loadSkills) {
    for (const requiredId of requiredSkillIdsForSession(session)) {
      if (alreadyLoaded.has(requiredId)) continue;
      const injection = loadSkillByName({
        name: requiredId,
        reason: 'session_mode=hub (required)',
        paths: { skillsDir: paths.skillsDir },
        sessionId,
        stmts,
        broadcast,
      });
      skillInjections.push(injection);
      alreadyLoaded.add(requiredId);
    }
  }
  return {
    skillInjections,
    preamble: buildHubModePreamble({
      browserToolsEnabled: args.browserToolsEnabled ?? true,
      agentName: args.serverAgent?.name,
      instructions: args.serverAgent?.instructions,
      channel: hubChannelForSession(sessionId),
      messagingPreferences: hubMessagingPreferences(sessionId),
      backgroundRun: isHubBackgroundRun(sessionId),
    }),
  };
}

/** A background run gets its own instructions: it starts sessions, the channel offloads. */
function isHubBackgroundRun(sessionId: string): boolean {
  try {
    return getHubRelaySession(sessionId)?.mode === HUB_RELAY_BACKGROUND_MODE;
  } catch (err) {
    console.warn(`[hub-relay] background lookup for prompt failed: ${(err as Error).message}`);
    return false;
  }
}

function hubMessagingPreferences(sessionId: string): string[] {
  try {
    return messagingPreferenceLabels(getSessionOwner(sessionId));
  } catch (err) {
    console.warn(`[proactive] messaging prefs for prompt failed: ${(err as Error).message}`);
    return [];
  }
}

export function buildGrokHeadlessPrompt(args: {
  enrichedPrompt: string;
  finalPrompt: string;
  /** False for ask mode / no-worktree / Design — skip the local-commit suffix. */
  committable: boolean;
}): string {
  // Grok has no --resume flag, so every spawn starts with a blank system
  // prompt — the model retains nothing across turns. The enriched prompt
  // (identity, shipping contract / no-direct-ship rules, lifecycle,
  // CLAUDE.md/AGENTS.md context) must therefore ride EVERY turn, exactly like
  // the gemini-cli branch below. Dropping it on continuation turns left Grok
  // running on its stock CLI persona: it invented its own push/PR workflow and
  // referenced trackers (Linear) that only exist in its pretraining. The
  // enriched prompt is already forced to the full first-message form for
  // non-resuming engines at the buildEnrichedPrompt call site.
  //
  // The local-commit reminder is pinned at the *end* so applyArgvPromptCap
  // (which keeps the tail) cannot drop it. Grok's stock CLI persona waits
  // for the user to say "commit"; without this suffix that habit wins
  // whenever the shipping-contract head is trimmed. Only pin it when the
  // session is writing into a Finalize-tracked worktree.
  return buildInlineHubPrompt(args);
}

/**
 * Combine the enriched (system) prompt and the user turn into a single argv
 * element, pinning the local-commit reminder at the tail so `applyArgvPromptCap`
 * (which keeps the tail) cannot drop it.
 *
 * Shared inline-delivery path for engines that normally hand Hub rules to the
 * CLI out-of-band — Cursor's always-apply `.mdc` rule, Gemini's
 * `GEMINI_SYSTEM_MD` — but must fall back to inlining them into `-p` when that
 * channel is unavailable (e.g. `writeCursorHubSessionRule` refuses a
 * pre-existing non-Hub file / symlink, or the write fails). Without this the
 * Hub rules would silently vanish for the turn and the engine would run on its
 * stock CLI persona.
 */
export function buildInlineHubPrompt(args: {
  enrichedPrompt: string;
  finalPrompt: string;
  committable: boolean;
}): string {
  const combined = `${args.enrichedPrompt}\n\n${args.finalPrompt}`;
  return args.committable ? withLocalCommitReminder(combined) : combined;
}

// createChatHandler (factory)

type SessionFailoverOutcome =
  | { kind: 'switched'; engine: SupportedEngine; model: string; tried: string[] }
  | { kind: 'no_engine' };

/** What a Finalize run is told about the engine error that ended its fix turn. */
function describeEngineError(text: string, engine: string): FixTurnEngineError {
  const kind = classifyEngineFailure(text);
  return { text, engine, outOfService: kind === 'usage-exhausted' || kind === 'engine-auth' };
}

export default function createChatHandler(deps: ChatHandlerDeps): ChatHandlerResult {
  const {
    broadcast,
    findAgent,
    getEnrichedAgent,
    activeProcesses,
    autonomousProjects,
    getClaudeBin,
    getCursorBin,
    getGeminiBin,
    getCodexBin,
    getGrokBin,
    getMuseBin,
    uploadsDir,
    resolveSlashSkill,
    createCursorChat: _createCursorChat,
    ensureWorktree,
    beginLocalTurnSnapshot,
    ensureSessionEnv,
    drainQueue,
    getDevServerRuntime,
    getPtyHost,
    listWatchedBackgroundShells,
    listHeldBackgroundShells,
    markHeldBackgroundShellsDelivered,
    renderDesign,
    autoCommitAndPR,
    tryAutonomousDispatch,
    worktreeSettleMs = 1200,
    noteDesktopWorkerTurn,
    noteDesktopWorkerTurnStart,
    desktopWorkerTurnRefusal,
  } = deps;

  const verificationDeps = (): RecordVerificationDeps => ({ stmts, broadcast, config, findAgent });

  function previewVerificationDeps(sessionId: string, agentId: string): PreviewVerificationDeps {
    return {
      record: (input) =>
        recordVerificationEvidence(verificationDeps(), {
          sessionId,
          feature: input.feature,
          result: input.result,
          note: input.note,
          createdBy: agentId,
          screenshot: input.screenshot,
        }),
      status: () => getSessionVerificationGate(verificationDeps(), sessionId),
    };
  }

  function saveErrorMessage(
    sessionId: string,
    messageId: string,
    engine: string,
    model: string,
    errorText: string,
  ): string {
    const content = `⚠️ Error: ${errorText}`;
    try {
      stmts.addMessage.run(
        messageId,
        sessionId,
        'assistant',
        content,
        engine,
        model,
        null,
        null,
        null,
        null,
        null,
      );
      stmts.touchSession.run(sessionId);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('Failed to persist error message:', message);
    }
    return content;
  }

  // Persist a system message explaining why a close-card gate rejected a
  // malformed `<agenthub:close-card>` block. Best-effort: on DB failure we
  // still broadcast to live clients so the rejection is visible in the
  // running session, even if a reload wouldn't show it.
  const busyNotedMessage = new Map<string, string>();

  /** Put a message back at the front of its session's queue. */
  function returnToQueueFront(args: {
    sessionId: string;
    agentId: string;
    content: string;
    attachments: string | null;
    queueId: string;
    internal: boolean;
    desktopSource: unknown;
    desktopSentFrom: DesktopSentFrom | null;
    turnKind: QueuedTurnKind | null;
  }): void {
    const { sessionId, queueId } = args;
    const front = stmts.getMinQueuePosition.get(sessionId) as
      | { min_pos: number | null }
      | undefined;
    stmts.enqueueMessage.run(
      queueId,
      sessionId,
      args.agentId,
      args.content,
      args.attachments,
      (front?.min_pos ?? 0) - 1,
      args.internal ? 1 : 0,
    );
    if (args.desktopSource) {
      stmts.setQueuedDesktopTurnSource.run(JSON.stringify(args.desktopSource), queueId);
    }
    if (args.turnKind) stmts.setQueuedTurnKind.run(args.turnKind, queueId);
    if (args.desktopSentFrom) {
      stmts.setQueuedDesktopSentFrom.run(encodeDesktopSentFrom(args.desktopSentFrom), queueId);
    }
    broadcast({ type: 'queue_updated', sessionId, queue: stmts.getQueuedMessages.all(sessionId) });
  }

  /**
   * The machine refused a desktop-run turn because the session is still busy
   * there. Put the message back at the front of the queue under its own id
   * (it shows as queued, with Cancel, on every device), say once what is
   * going on, and retry the queue after a pause.
   */
  function requeueForBusyMachine(args: {
    sessionId: string;
    agentId: string;
    content: string;
    attachments: string | null;
    userMsgId: string | null;
    desktopSource: unknown;
    desktopSentFrom: DesktopSentFrom | null;
    turnKind: QueuedTurnKind | null;
    machine: string;
    machineMessage: string;
  }): boolean {
    const { sessionId } = args;
    const queueId = args.userMsgId ?? uuidv4();
    try {
      returnToQueueFront({ ...args, queueId, internal: !args.userMsgId });
    } catch (err: unknown) {
      console.warn(
        `[desktop-runner] could not requeue a busy-refused turn for ${sessionId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return false;
    }
    console.info(`[desktop-runner] ${args.machine} busy for ${sessionId}; requeued ${queueId}`);
    // Once per message: a retry that finds the machine still busy stays quiet.
    if (busyNotedMessage.get(sessionId) !== queueId) {
      busyNotedMessage.set(sessionId, queueId);
      persistCloseCardGateSystemMessage(
        sessionId,
        machineBusyQueuedNote(args.machine, args.machineMessage),
        { kind: 'desktop_turn_queued_busy' },
      );
    }
    holdQueueWhileMachineBusy(sessionId, drainQueue);
    return true;
  }

  function persistCloseCardGateSystemMessage(
    sessionId: string,
    content: string,
    meta: Record<string, unknown>,
  ): void {
    const msgId = uuidv4();
    const metadata = JSON.stringify(meta);
    try {
      stmts.addMessage.run(
        msgId,
        sessionId,
        'system',
        content,
        null,
        null,
        null,
        metadata,
        null,
        null,
        null,
      );
      stmts.touchSession.run(sessionId);
      const insertedMessage = (stmts.getMessageById.get(msgId) as MessageRow | undefined) ?? {
        id: msgId,
        session_id: sessionId,
        role: 'system' as const,
        content,
        engine: null,
        model: null,
        attachments: null,
        metadata,
        created_at: new Date().toISOString(),
      };
      broadcast({ type: 'message_added', sessionId, message: insertedMessage });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[close-card-gate] Failed to persist system message:', message);
      const fallback: MessageRow = {
        id: msgId,
        session_id: sessionId,
        role: 'system',
        content,
        engine: null,
        model: null,
        attachments: null,
        metadata,
        created_at: new Date().toISOString(),
      };
      broadcast({ type: 'message_added', sessionId, message: fallback });
    }
  }

  /**
   * Runtime engine failover for an in-session turn.
   *
   * A turn can start on a healthy engine and die mid-flight because the
   * provider's quota window closed or its credentials stopped working. Same-
   * engine retry (`turn-error.ts`) cannot fix either case — the window resets
   * in hours. Rather than stranding the session on an error and waiting for a
   * human to switch the picker, we move the session to the next authenticated
   * engine in its chain and re-drive the turn.
   *
   * Mirrors `PUT /api/sessions/:id/engine`: engine + model are rewritten and
   * `engine_session_id` is cleared, because a resume id from Claude means
   * nothing to Codex. The new engine therefore starts a fresh CLI conversation
   * — which is exactly why this posts a loud transcript notice instead of
   * switching silently.
   *
   * Returns `switched` with the chosen engine/model, `no_engine` when a switch
   * was needed but nothing could take over (the transcript already says so), or
   * `null` when the caller should fall through to its normal error/halt handling.
   */
  async function attemptSessionEngineFailover(params: {
    sessionId: string;
    agentId: string | null;
    agentModel?: string | null;
    currentEngine: string;
    currentModel: string;
    errorText: string;
    transientRetries: number;
    triedEngines: readonly string[];
    projectMode?: ProjectMode | null;
  }): Promise<SessionFailoverOutcome | null> {
    const {
      sessionId,
      agentId,
      currentEngine,
      currentModel,
      errorText,
      transientRetries,
      triedEngines,
      projectMode: failoverProjectMode,
    } = params;
    try {
      const ownerUserId = getSessionOwner(sessionId);
      const availability = await probeAllEngineAvailability(config, { userId: ownerUserId });

      // Fold in engines this SESSION already exhausted on earlier turns. The
      // `triedEngines` argument only remembers the current message chain; the
      // persisted map is what stops a fresh turn from failing over back onto an
      // engine that a prior turn's usage/auth failover already moved off (e.g.
      // Codex → grok directly, not Codex → Claude → grok when Claude is dead).
      const sessionRow = stmts.getSession.get(sessionId) as SessionRow | undefined;
      const exhaustedMap = parseExhaustedEngines(sessionRow?.failover_exhausted_engines ?? null);
      const nowMs = Date.now();
      const mergedTried = [
        ...new Set([...triedEngines, ...activeExhaustedEngines(exhaustedMap, nowMs)]),
      ];

      const plan = planEngineFailover({
        errorText,
        currentEngine,
        transientRetries,
        triedEngines: mergedTried,
        availability,
      });

      if (!plan.failover) {
        // Only announce the dead end when a switch was actually warranted;
        // a `retry-first` / `not-failoverable` outcome is not news.
        if (plan.reason !== 'no-engine-available' || !plan.trigger) return null;
        // The mark is also what holds back an epic manager's wake-ups
        // (`sessionEngineOut`), so it is written before anyone can look.
        if (plan.trigger !== 'transient-exhausted') {
          stmts.updateSessionFailoverExhausted.run(
            serializeExhaustedEngines(
              recordExhaustedEngine(
                exhaustedMap,
                currentEngine,
                nowMs,
                parseUsageResetAtMs(errorText),
              ),
            ),
            sessionId,
          );
        }
        const managesEpic =
          plan.trigger !== 'transient-exhausted' &&
          getEpicManager()?.noteEngineOut(sessionId, currentEngine) === true;
        persistCloseCardGateSystemMessage(
          sessionId,
          buildNoFailoverEngineNotice(plan.trigger, currentEngine, availability, {
            errorText,
            note: managesEpic
              ? "This epic's manager is not woken until access returns or another engine can take over. Updates from the epic are kept for it. Send a message to try again sooner."
              : 'Finalize automation (auto-review/push/merge) is blocked for this session until a turn completes cleanly or you run Finalize manually. Send a message to continue the work.',
          }),
          { kind: 'engine_failover_unavailable', trigger: plan.trigger, from: currentEngine },
        );
        return { kind: 'no_engine' };
      }

      const toModel = resolveEffectiveModel(config, plan.toEngine, {
        agentModel: params.agentModel ?? null,
        ownerUserId,
        agentId,
        projectMode: failoverProjectMode,
      });

      // Durably mark the engine we're leaving as exhausted so a later turn's
      // failover skips it, but ONLY for quota/credential death — a
      // `transient-exhausted` switch means the provider was flaky, not that the
      // engine is unusable, so re-selecting it next turn is correct.
      const nextExhausted =
        plan.trigger === 'usage-exhausted' || plan.trigger === 'engine-auth'
          ? recordExhaustedEngine(
              exhaustedMap,
              plan.fromEngine,
              nowMs,
              parseUsageResetAtMs(errorText),
            )
          : exhaustedMap;

      getDb().transaction(() => {
        stmts.updateSessionEngine.run(plan.toEngine, sessionId);
        stmts.updateSessionModel.run(toModel, sessionId);
        // A resume id is engine-specific — carrying it across would make the
        // new CLI fail to resume a conversation it never had.
        stmts.updateSessionEngineSessionId.run(null, sessionId);
        if (nextExhausted !== exhaustedMap) {
          stmts.updateSessionFailoverExhausted.run(
            serializeExhaustedEngines(nextExhausted),
            sessionId,
          );
        }
      })();

      const noticeInput = {
        trigger: plan.trigger,
        fromEngine: currentEngine,
        fromModel: currentModel,
        toEngine: plan.toEngine,
        toModel,
        errorText,
      };
      console.warn(formatFailoverLogLine(`session ${sessionId}`, noticeInput));
      persistCloseCardGateSystemMessage(sessionId, buildEngineFailoverNotice(noticeInput), {
        kind: 'engine_failover',
        trigger: plan.trigger,
        from: currentEngine,
        fromModel: currentModel,
        to: plan.toEngine,
        toModel,
        errorText: errorText.slice(0, 500),
      });

      const updated = stmts.getSession.get(sessionId) as SessionRow | undefined;
      if (updated) {
        broadcast({ type: 'session-updated', session: enrichSessionForClient(updated, stmts) });
      }
      return { kind: 'switched', engine: plan.toEngine, model: toModel, tried: plan.tried };
    } catch (err: unknown) {
      // Failover is best-effort: a probe or DB hiccup must never swallow the
      // original turn error, so fall through to the normal halt path.
      const message = err instanceof Error ? err.message : String(err);
      console.error('[engine-failover] Failover attempt failed:', message);
      return null;
    }
  }

  function createCursorChat(cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
    // Bounded: an unbounded exec here strands the whole turn when the Cursor
    // CLI wedges (expired login reproduces it). See `cursor-create-chat.ts`.
    return createCursorChatBounded(getCursorBin(), { cwd, env });
  }

  /**
   * Resolve the user id to attribute to a session created on the chat
   * spawn paths (orphan-session auto-create, etc.). The websocket
   * handshake stamps `_authUserId` on the ws object when JWT auth
   * succeeds. There is no org-owner fallback: an unauthenticated /
   * system caller resolves to `null`, and any per-account engine spawn
   * for a null owner hard-fails downstream (`assertEngineCredsOrThrow`).
   */
  function ownerUserIdForChatSpawn(ws: WebSocketLike | null): string | null {
    return getWsAuthUserId(ws as unknown as AuthStampedWs | null) ?? null;
  }

  /**
   * A chain cancelled while no CLI was running (host actions, the gap before
   * the next continuation) gets no close-handler cancel line; post the
   * recorded reason here. One-shot, so a later check never repeats it.
   */
  function postReactChainCancelNotice(sessionId: string): ProcessTerminationReason | null {
    const reason = takeReactChainCancelNotice(sessionId);
    if (reason) appendRunCancelledSystemMessage({ stmts, broadcast }, sessionId, reason);
    return reason;
  }

  /**
   * Put back pending context a turn read but never delivered (stopped or
   * failed before launch). It goes ahead of anything queued since, and is
   * merged rather than written over it.
   */
  function restoreUndeliveredPendingContext(sessionId: string, undelivered: string): void {
    try {
      const latest = stmts.getSession.get(sessionId) as SessionRow | undefined;
      if (!latest) return;
      const newer = latest.pending_skill_context?.trim() || '';
      const merged = mergePendingContextWithCap(undelivered, newer);
      stmts.updateSessionPendingSkillContext.run(merged || null, sessionId);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[chat] could not restore pending context for ${sessionId}: ${message}`);
    }
  }

  function scheduleTurn(sessionId: string, delayMs: number, start: () => void): void {
    scheduleAgentTurn(agentActivity, sessionId, delayMs, start);
  }

  function readHeldBackgroundShells(sessionId: string): WakePromptShell[] {
    try {
      return listHeldBackgroundShells?.(sessionId) ?? [];
    } catch (err) {
      console.warn(`[bg-watch] reading held results failed: ${(err as Error).message}`);
      return [];
    }
  }

  async function handleChat(
    ws: WebSocketLike | null,
    msg: InternalChatMessage,
    continuedAdmission: LocalProjectTurn | null = null,
  ): Promise<void> {
    let turnStartLockHeld = false;
    let releaseProjectTurn = continuedAdmission;
    let interactionAdmission = continuedAdmission;
    // Pending context (skill injections, a mode-change notice) is cleared from
    // the row when the turn reads it. Until a CLI actually receives it, it is
    // held here; any exit before that puts it back (see `finally`).
    let undeliveredPendingContext: string | null = null;
    const { sessionId } = msg;
    const persistHook = msg._onUserMessagePersisted;
    let persistReported = false;
    const reportUserMessagePersisted = (accepted: boolean) => {
      if (!persistHook || persistReported) return;
      persistReported = true;
      persistHook(accepted);
    };
    // A refusal before the turn starts goes to the socket that sent it. A turn
    // the desktop runner is running for a Hub session has no socket: broadcast
    // it, so the runner relays it and the Hub session shows why nothing ran.
    const refuseTurn = (error: string) => {
      if (ws) ws.send(JSON.stringify({ type: 'error', sessionId, error }));
      else if (desktopRunnerSystemPromptFor(sessionId) !== undefined) {
        broadcast({ type: 'error', sessionId, messageId: uuidv4(), error });
      }
    };

    // Reserve admission before scheduling, not when the callback runs. This
    // keeps Link's idle barrier held through ReAct gaps and retry backoff.
    const scheduleContinuation = (
      delayMs: number,
      start: (resume: (next: InternalChatMessage) => Promise<void>) => void,
    ) => {
      const admission = interactionAdmission?.retain() ?? null;
      if (interactionAdmission && !admission) return;
      scheduleTurn(sessionId, delayMs, () => {
        let consumed = false;
        try {
          start((next) => {
            consumed = true;
            return handleChat(null, next, admission);
          });
        } finally {
          if (!consumed) admission?.();
        }
      });
    };

    try {
      const { agentId, content, images, hookSpecificOutput } = msg;
      const isAutoContinuation = msg._autoContinuation === true;
      const continuationDepth = msg._continuationDepth || 0;
      // The user's request that started this ReAct chain. Continuations carry
      // a synthetic "continue" prompt as `content`, so anything selected from
      // the user's words (rule paths, @rule names) reads this instead.
      const chainUserContent = isAutoContinuation
        ? (msg._chainUserContent ?? '')
        : typeof content === 'string'
          ? content
          : '';

      // ReAct chain-cancel gate. A Stop can land in the setImmediate/setTimeout
      // gap after a turn deregistered its CLI process and before this
      // continuation spawns a new one — the SIGTERM path found nothing to kill,
      // so this queued continuation is the only thing left carrying the chain.
      // Drop it. A genuine user/system turn (not a continuation) is fresh intent
      // that supersedes any pending Stop, so clear the stale flag.
      if (isAutoContinuation) {
        if (isReactChainCancelRequested(sessionId)) {
          const terminationReason = postReactChainCancelNotice(sessionId) ?? 'user_cancel';
          clearReactChainCancel(sessionId);
          // An errored turn left its Finalize wait to this continuation.
          if (
            msg._transientErrorRetry !== undefined &&
            shouldNotifyFinalizeOfTermination(terminationReason)
          ) {
            notifyFinalizeSessionSpawnFailed(sessionId, { terminationReason });
          }
          console.info(
            `[auto-continuation] session ${sessionId}: run cancelled by user; dropping continuation.`,
          );
          drainQueue(sessionId);
          return;
        }
      } else {
        clearReactChainCancel(sessionId);
      }

      // A Hub system notice (e.g. "Turn ended in an error") sent back as a
      // user message would be stored as role `user` and run as a turn.
      if (
        !isAutoContinuation &&
        !msg._fromQueue &&
        !msg._skipUserMessagePersist &&
        !(images && images.length > 0)
      ) {
        // Every notice in the session, however far back: a notice copied from
        // early in a long session is still the Hub's text, not the person's.
        const echo = systemNoticeEchoRefusal(stmts, sessionId, content);
        if (echo) {
          console.info(`[chat] refused system-notice echo as a user turn for ${sessionId}`);
          refuseTurn(echo);
          reportUserMessagePersisted(false);
          return;
        }
      }

      const attachments: string | null =
        images && images.length > 0 ? JSON.stringify(images) : null;

      const found = findAgent(agentId);
      if (!found) {
        refuseTurn(`Unknown agent: ${agentId}`);
        return;
      }
      const { project, agent } = found;
      // The Hub may switch organization while this turn runs. What it spends, and the setup,
      // launch or approval of a self-running project it is about, belong to this one.
      const turnHandle = currentDbHandle();
      const turnOrg = project.autonomy ? currentOrg() : null;
      const inTurnOrg = <T>(fn: () => T): T => (turnOrg ? runInOrg(turnOrg, fn) : fn());
      if (isLocalBundledServer()) {
        // A Local session moving to the Hub, or whose move is unconfirmed,
        // takes no turn: its worktree and transcript are what the Hub gets.
        const moving = localSessionMoveRefusal(sessionId);
        if (moving) {
          refuseTurn(moving);
          reportUserMessagePersisted(false);
          return;
        }
        releaseProjectTurn ??= beginLocalProjectTurn(project.id, {
          sessionId,
          hubRunnerTurn: desktopRunnerSystemPromptFor(sessionId) !== undefined,
        });
        if (!releaseProjectTurn || releaseProjectTurn.projectId !== project.id) {
          refuseTurn(localProjectTurnRefusal(project.id));
          reportUserMessagePersisted(false);
          return;
        }
      }
      interactionAdmission = releaseProjectTurn;
      // Rejected archive turns must not keep the project's idle wait alive.
      agentActivity.hold(sessionId);
      // Reviewer agents are write-only from the system spawn path
      // (GitHub webhook → runReviewerDispatch). A client WS message
      // (ws !== null) targeting a reviewer agent means a user is
      // trying to chat with a reviewer — refuse. System spawns pass
      // ws === null and continue through.
      if (ws && agent.role === 'reviewer') {
        ws.send(
          JSON.stringify({
            type: 'error',
            sessionId,
            error:
              'Reviewer agents only run from the GitHub PR webhook; chat sessions cannot be started manually.',
          }),
        );
        return;
      }
      // Nobody chats with the QA agent. A missing socket does not mean the server
      // started the turn (REST routes have none either), so the session decides.
      if (
        isQaAgent(agent) &&
        (ws || !isServerQaSession(stmts.getSession.get(sessionId) as SessionRow | undefined))
      ) {
        refuseTurn(QA_AGENT_CHAT_REFUSAL.error);
        reportUserMessagePersisted(false);
        return;
      }
      // Only the Hub starts it, and only while its run is open.
      const isOutreach = isOutreachAgent(agent);
      if (isOutreach && (ws || !inTurnOrg(() => outreachRunIn(sessionId)))) {
        refuseTurn(OUTREACH_AGENT_CHAT_REFUSAL.error);
        reportUserMessagePersisted(false);
        return;
      }
      const plansOnly = productAgentModeRefusal(
        agent,
        (stmts.getSession.get(sessionId) as SessionRow | undefined)?.session_mode,
      );
      if (plansOnly) {
        refuseTurn(plansOnly.message);
        reportUserMessagePersisted(false);
        return;
      }
      const enrichedAgent = getEnrichedAgent(agentId);

      const slashResult = resolveSlashSkill(agent, content, project);
      if (slashResult?.error) {
        refuseTurn(slashResult.error);
        return;
      }

      let cliContent: string = content;

      let session = stmts.getSession.get(sessionId) as SessionRow | undefined;
      if (!session) {
        const orphanWt = defaultSessionUseWorktreeFlag(project);
        const orphanOwner = ownerUserIdForChatSpawn(ws);
        const { engine: initialEngine, model: orphanModel } = resolveEffectiveEngineAndModel(
          config,
          {
            agentId,
            agentEngine: agent.engine || 'claude-code',
            agentModel: (agent as AgentWithModel).model ?? null,
            ownerUserId: orphanOwner,
            projectMode: getProjectMode(project as Project),
          },
        );
        stmts.createSession.run(
          sessionId,
          agentId,
          `Session ${new Date().toLocaleString()}`,
          initialEngine,
          orphanModel,
          orphanWt,
          0,
          1,
        );
        // Orphan-session auto-create: the WebSocket handshake validated the
        // caller's identity; attribute the new row to that user (or fall back
        // to the org owner in the local-bypass / system-spawn path).
        setSessionOwner(sessionId, ownerUserIdForChatSpawn(ws));
        session = stmts.getSession.get(sessionId) as SessionRow | undefined;
      }

      // Asked before anything of another engine is set up, and again at the spawn.
      if (isOutreach && (session?.engine || 'claude-code') !== OUTREACH_ENGINE) {
        refuseTurn(OUTREACH_ENGINE_REFUSAL);
        reportUserMessagePersisted(false);
        return;
      }

      if (session) {
        persistLegacyWikiHybridGateIfNeeded(session, sessionId);
      }

      // A desktop-run session's turns run on its owner's machine: only the
      // owner, or automation acting for the owner, may start one there.
      // Checked before anything is queued.
      const desktopTarget = desktopRunnerTarget(session);
      const desktopSource = desktopTarget ? (msg._desktopTurnSource ?? null) : null;
      // A typed message's device: the sending socket's machine id (null on
      // web and mobile), the machine a Session forward was pressed on, or the
      // one stored with a queued message.
      const desktopSentFrom: DesktopSentFrom | null =
        desktopTarget && !desktopSource
          ? ws
            ? {
                machineId: getWsClientMachineId(ws as unknown as AuthStampedWs | null),
                userId: ownerUserIdForChatSpawn(ws),
              }
            : msg._desktopTurnPerson
              ? {
                  machineId: msg._desktopTurnPerson.machineId,
                  userId: msg._desktopTurnPerson.userId,
                }
              : (msg._desktopSentFrom ?? null)
          : null;
      // Stored on the turn's messages so the transcript says what started it
      // and which device a typed message came from.
      const desktopSourceMetadata = desktopSource
        ? JSON.stringify({ desktopTurnSource: desktopSource })
        : desktopSentFrom
          ? JSON.stringify({ desktopSentFrom: { machineId: desktopSentFrom.machineId } })
          : null;
      // The session's machine is offline: the owner's message waits in the queue.
      let queueForMachine = false;
      /**
       * A poller run that will not reach the machine. The scheduler already
       * counted it, so it is told and records a skip; without the callback
       * (a caller other than the scheduler) the skip is noted here.
       */
      const skipPollerTurn = (code: string, reason: string): void => {
        const machine = desktopTarget ? machineLabelOf(desktopTarget) : '';
        console.info(`[desktop-runner] skipped poller turn for ${sessionId}: ${code}`);
        if (msg._onDesktopSkip) msg._onDesktopSkip({ code, reason, machine });
        else {
          persistCloseCardGateSystemMessage(sessionId, `Poller run skipped: ${reason}`, {
            kind: 'session_poller_skipped',
            pollerId: msg._desktopTurnSource?.ref ?? null,
            code,
          });
        }
        reportUserMessagePersisted(false);
      };
      // For the whole move, in either direction and through its cleanup after
      // the switch: the session's folder is held on both sides until then.
      if (sessionMoveInFlight(sessionId)) {
        console.info(`[session-move] refused turn for ${sessionId}: moving`);
        if (msg._desktopTurnSource?.kind === 'poller') {
          skipPollerTurn('moving', SESSION_MOVE_IN_FLIGHT_MESSAGE);
          return;
        }
        if (ws) {
          ws.send(
            JSON.stringify({ type: 'error', sessionId, error: SESSION_MOVE_IN_FLIGHT_MESSAGE }),
          );
        }
        reportUserMessagePersisted(false);
        return;
      }
      if (desktopTarget) {
        const desktopOwnerId = getSessionOwner(sessionId);
        const decision = desktopTurnDecision(
          desktopTarget,
          desktopOwnerId,
          {
            source: msg._desktopTurnSource ?? null,
            person: ws ? null : (msg._desktopTurnPerson ?? null),
            senderUserId: ownerUserIdForChatSpawn(ws),
            senderMachineId: getWsClientMachineId(ws as unknown as AuthStampedWs | null),
            fromServer: ws === null,
            // Only the server drains the queue; a socket naming the flag is a typed message.
            fromQueue: msg._fromQueue === true && ws === null,
            queuedByUserId:
              msg._fromQueue === true && ws === null
                ? (msg._desktopSentFrom?.userId ?? null)
                : null,
            agentKeyFromOtherSession: (() => {
              const stamped = ws as unknown as AuthStampedWs | null;
              // A recovery or autopilot key names no session, so it is never this one's.
              return (
                getWsAuthViaAgentKey(stamped) && getWsAuthSpawnSessionId(stamped) !== sessionId
              );
            })(),
            autoContinuation: isAutoContinuation,
            autoResume: msg._autoResume === true,
            sessionPollerRun: msg._sessionPollerRun === true,
            epicManagerWake: msg._epicManagerWake === true,
            epicManagerRuling: msg._epicManagerRuling === true || msg._epicManagerMessage === true,
            backgroundShellWake: msg._backgroundShellWake === true,
            finalizeInternal: msg._finalizeInternal === true,
            fromAutonomousDispatch: msg._fromAutonomousDispatch === true,
            skipUserMessagePersist: msg._skipUserMessagePersist === true,
          },
          desktopRunnerState(desktopOwnerId, desktopTarget),
        );
        // Poller runs are skipped, never held or refused into the session:
        // the scheduler asked the policy first, so this only catches a
        // machine whose state changed in between (dropped, switch turned off).
        const pollerSkip =
          msg._desktopTurnSource?.kind === 'poller'
            ? pollerSkipFromDecision(decision, machineLabelOf(desktopTarget))
            : null;
        if (pollerSkip) {
          skipPollerTurn(pollerSkip.code, pollerSkip.reason);
          return;
        }
        if (decision.action === 'hold') {
          const store = desktopHeldTurnStore();
          const source = msg._desktopTurnSource;
          if (store && source?.actingForUserId && desktopOwnerId) {
            const held = store.hold({
              sessionId,
              ownerUserId: desktopOwnerId,
              machineId: desktopTarget.machineId,
              source: { ...source, actingForUserId: source.actingForUserId },
              payload: heldTurnPayload(msg),
            });
            const label = desktopTurnSourceLabel(source.kind);
            const machine = machineLabelOf(desktopTarget);
            if (held.ok) {
              console.info(`[desktop-runner] held ${source.kind} turn for ${sessionId}`);
              heldFinalizeTurnPhaseDetail({ stmts: stmts!, broadcast }).held(
                source,
                machine,
                held.heldTurn.expiresAt,
              );
              persistCloseCardGateSystemMessage(sessionId, decision.message, {
                kind: 'desktop_turn_held',
                source: source.kind,
                actingForUserId: source.actingForUserId,
                machineId: desktopTarget.machineId,
                expiresAt: held.heldTurn.expiresAt,
              });
              reportUserMessagePersisted(true);
            } else {
              const error = `${label} did not run: ${machine} is offline and already has ${store.countForSession(sessionId)} turns waiting for this session.`;
              persistCloseCardGateSystemMessage(sessionId, error, {
                kind: 'desktop_turn_refused',
                code: 'held_turns_full',
                source: source.kind,
              });
              reportUserMessagePersisted(false);
            }
            return;
          }
        }
        if (decision.action === 'queue' && msg._fromQueue && msg._existingMsgId) {
          // Drained, then the machine dropped before delivery: put it back at
          // the front with its id, attachments and device, so the reconnect
          // drain runs it. Its transcript row is still in place.
          const front = stmts.getMinQueuePosition.get(sessionId) as
            | { min_pos: number | null }
            | undefined;
          stmts.enqueueMessage.run(
            msg._existingMsgId,
            sessionId,
            agentId,
            content,
            attachments,
            (front?.min_pos ?? 0) - 1,
            0,
          );
          if (msg._sentByPerson) stmts.setQueuedSentByPerson.run(1, msg._existingMsgId);
          if (desktopSentFrom) {
            stmts.setQueuedDesktopSentFrom.run(
              encodeDesktopSentFrom(desktopSentFrom),
              msg._existingMsgId,
            );
          }
          console.info(`[desktop-runner] requeued ${msg._existingMsgId} for ${sessionId}: offline`);
          broadcast({
            type: 'queue_updated',
            sessionId,
            queue: stmts.getQueuedMessages.all(sessionId),
          });
          reportUserMessagePersisted(true);
          return;
        }
        if (decision.action === 'queue') queueForMachine = true;
        // Without a store a held turn runs now and fails as offline.
        const refusal = decision.action === 'refuse' ? decision.message : null;
        const blocked =
          refusal ?? (desktopHandoffInFlight(sessionId) ? DESKTOP_HANDOFF_IN_FLIGHT_MESSAGE : null);
        if (blocked && msg._desktopTurnSource?.kind === 'poller') {
          skipPollerTurn(decision.action === 'refuse' ? decision.code : 'handoff', blocked);
          return;
        }
        if (blocked) {
          console.info(`[desktop-runner] refused turn for ${sessionId}: ${blocked}`);
          if (ws) ws.send(JSON.stringify({ type: 'error', sessionId, error: blocked }));
          // Automation has nobody watching a socket: say it in the session.
          else if (refusal && desktopSource && decision.action === 'refuse') {
            if (decision.code === 'automation_off') {
              heldFinalizeTurnPhaseDetail({ stmts: stmts!, broadcast }).automationOff(
                desktopSource,
                machineLabelOf(desktopTarget),
              );
            }
            persistCloseCardGateSystemMessage(sessionId, refusal, {
              kind: 'desktop_turn_refused',
              code: decision.code,
              source: desktopSource.kind,
            });
          }
          reportUserMessagePersisted(false);
          return;
        }
        const machineFull =
          desktopWorkerTurnRefusal?.(sessionId, desktopSource?.kind ?? null) ?? null;
        if (machineFull) {
          if (msg._desktopTurnSource?.kind === 'poller') {
            skipPollerTurn('machine_full', machineFull);
            return;
          }
          console.info(`[desktop-runner] refused turn for ${sessionId}: ${machineFull}`);
          if (ws) ws.send(JSON.stringify({ type: 'error', sessionId, error: machineFull }));
          else {
            persistCloseCardGateSystemMessage(sessionId, machineFull, {
              kind: 'desktop_turn_refused',
              code: 'machine_full',
              source: desktopSource?.kind ?? null,
            });
          }
          reportUserMessagePersisted(false);
          return;
        }
        if (sessionHasAdvisors(stmts!, sessionId)) {
          const error = DESKTOP_RUN_ADVISORS_REFUSAL;
          if (msg._desktopTurnSource?.kind === 'poller') {
            skipPollerTurn('advisors', error);
            return;
          }
          if (ws) ws.send(JSON.stringify({ type: 'error', sessionId, error }));
          reportUserMessagePersisted(false);
          return;
        }
      }

      if (session && !msg._multiAgentInternal && sessionHasAdvisors(stmts!, sessionId)) {
        try {
          await handleMultiAgentChat(ws, msg);
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          console.error(`[multi-agent] handleMultiAgentChat rejected: ${message}`);
          broadcast({ type: 'error', sessionId, error: message });
        }
        return;
      }

      let finalizeLockOwned = false;
      if (session && !msg._multiAgentInternal) {
        // Both rewrite the worktree under the session; a turn must start on the result.
        const blockingOwner = getSessionWorktreeLockOwner(sessionId);
        if (
          blockingOwner === 'branch-switch' ||
          blockingOwner === 'target-branch' ||
          blockingOwner === 'discard'
        ) {
          await waitForSessionWorktreeLockRelease(sessionId);
          session = stmts.getSession.get(sessionId) as SessionRow | undefined;
          if (!session) {
            if (ws) {
              ws.send(JSON.stringify({ type: 'error', sessionId, error: 'Session not found' }));
            }
            return;
          }
        }
        finalizeLockOwned =
          msg._finalizeInternal === true && getSessionWorktreeLockOwner(sessionId) === 'finalize';
        // Preparing a turn yields before its process is registered. Every session needs
        // this reservation, including one that works directly in the project folder.
        if (!finalizeLockOwned && !activeProcesses.has(sessionId)) {
          turnStartLockHeld = tryAcquireSessionWorktreeLock(sessionId, 'turn-start');
        }
      }

      const existingTask = stmts.getActiveTask.get(sessionId) as ActiveTaskRow | undefined;
      const worktreeTurnStartBlocked =
        !msg._multiAgentInternal && !finalizeLockOwned && !turnStartLockHeld;
      // The previous turn's tail (auto-commit, installs, sibling rebase) is
      // still working in the checkout: a turn from outside waits in the queue,
      // and the tail drains it when it ends. Turns the tail or Finalize start
      // themselves, and turns already coming from the queue, go ahead.
      const previousTurnFinishing =
        isTurnTailPending(sessionId) &&
        !msg._finalizeInternal &&
        !msg._multiAgentInternal &&
        !msg._autoContinuation &&
        !msg._fromQueue;
      // The machine refused the last turn as busy and its message waits at the
      // front of the queue; a new arrival queues behind it instead of
      // overtaking it.
      const heldForBusyMachine = !msg._fromQueue && isQueueHeldForBusyMachine(sessionId);
      // After a restart the interrupted turn goes first. A person's message does
      // not wait for it: it runs now, and the resume is dropped.
      const interruptedTurnFirst =
        isBootResumePending(sessionId) &&
        ws === null &&
        !msg._autoResume &&
        !msg._sentByPerson &&
        !msg._finalizeInternal &&
        !msg._multiAgentInternal &&
        !isAutoContinuation &&
        !msg._fromQueue;
      const sessionBusy =
        interruptedTurnFirst ||
        previousTurnFinishing ||
        heldForBusyMachine ||
        isSessionChatBusy(sessionId, activeProcesses, existingTask) ||
        activeMultiAgentRounds.has(sessionId) ||
        worktreeTurnStartBlocked;

      const caseGate = sessionCaseGateDecision({
        session,
        agent: agent as Agent,
        project: project as Project,
        msg,
      });
      const heldForCases = caseGate === 'hold';

      // Last await is behind us: from here to the insert below is synchronous,
      // so this check and the persist cannot interleave with the caller
      // closing the gate. The finally block releases the lock and reports
      // the turn as not persisted.
      if (
        msg._acceptTurn &&
        !msg._acceptTurn({ busy: sessionBusy || queueForMachine || heldForCases })
      ) {
        console.info(`[chat] session ${sessionId}: caller withdrew this turn; dropping it.`);
        return;
      }

      if (heldForCases && msg._fromQueue && msg._existingMsgId) {
        // It had waited for something else: back to the front, under its own id.
        if (turnStartLockHeld) {
          releaseSessionWorktreeLock(sessionId, 'turn-start');
          turnStartLockHeld = false;
        }
        const stored = stmts.getMessageById.get(msg._existingMsgId);
        returnToQueueFront({
          sessionId,
          agentId,
          content,
          attachments,
          queueId: msg._existingMsgId,
          internal: !stored,
          desktopSource,
          desktopSentFrom,
          turnKind: queuedTurnKindOf(msg),
        });
        holdTurnForCases(sessionId, msg._existingMsgId, msg);
        reportUserMessagePersisted(true);
        return;
      }

      if (
        (sessionBusy || queueForMachine || heldForCases) &&
        ((!msg._fromQueue && !msg._multiAgentInternal) || worktreeTurnStartBlocked)
      ) {
        if (turnStartLockHeld) {
          releaseSessionWorktreeLock(sessionId, 'turn-start');
          turnStartLockHeld = false;
        }
        if (worktreeTurnStartBlocked && msg._fromQueue) {
          scheduleContinuation(100, (resume) => {
            void resume(msg);
          });
          return;
        }
        if (isAutoContinuation) {
          const retries = msg._continuationRetry ?? 0;
          const plan = planAutoContinuationRetry({ retries });
          if (plan.action === 'retry') {
            console.warn(
              `[auto-continuation] session ${sessionId}: active task present; ` +
                `scheduling retry ${plan.nextRetry}/${AUTO_CONTINUATION_MAX_RETRIES}`,
            );
            scheduleContinuation(500, (resume) => {
              void resume({
                ...msg,
                _continuationRetry: plan.nextRetry,
              } as InternalChatMessage);
            });
          } else {
            console.error(
              `[auto-continuation] session ${sessionId}: exhausted ${AUTO_CONTINUATION_MAX_RETRIES} retries; dropping continuation.`,
            );
          }
          return;
        }
        const isInterrupt = msg.interrupt === true;

        if (isInterrupt && msg._existingMsgId) {
          const existingId = msg._existingMsgId;
          stmts.prioritizeQueuedMessage.run(sessionId, existingId, sessionId);
          broadcast({
            type: 'queue_updated',
            sessionId,
            queue: stmts.getQueuedMessages.all(sessionId),
          });

          console.log(
            `[chat] Interrupt-now on queued message ${existingId} for session ${sessionId}`,
          );
          const proc = activeProcesses.get(sessionId);
          if (proc) {
            markSessionTermination(sessionId, 'chat_interrupt_queued');
            console.info(`[chat] chat_interrupt_queued: sending SIGTERM session=${sessionId}`);
            proc.kill('SIGTERM');
          }
          // The close handler persists the stopped turn before draining. A
          // timer can start this prompt before that final output is saved.
          setImmediate(() => drainQueue(sessionId));
          broadcast({ type: 'interrupted', sessionId });
          return;
        }

        if (!isInterrupt) {
          const currentQueue = stmts.getQueuedMessages.all(sessionId) as MessageQueueRow[];
          if (currentQueue.length >= MAX_QUEUE_SIZE) {
            if (ws) {
              ws.send(
                JSON.stringify({
                  type: 'error',
                  sessionId,
                  error: `Queue is full (max ${MAX_QUEUE_SIZE} messages). Wait for current task to complete.`,
                }),
              );
            } else {
              console.error(
                `[chat] Queue full (${MAX_QUEUE_SIZE}); dropped non-interrupt inject for session ${sessionId}` +
                  ` (agent ${agentId}). Webhook / review feedback may need a free slot or manual nudge.`,
              );
            }
            return;
          }
        }

        const queueMsgId = msg._userMessageId ?? uuidv4();

        let position: number;
        if (isInterrupt) {
          const minPos = stmts.getMinQueuePosition.get(sessionId) as
            | { min_pos: number | null }
            | undefined;
          position = (minPos?.min_pos ?? 0) - 1;
        } else {
          const maxPos = stmts.getMaxQueuePosition.get(sessionId) as
            | { max_pos: number | null }
            | undefined;
          position = (maxPos?.max_pos ?? -1) + 1;
        }

        // System-internal turns (Finalize fix dispatch, transient-error /
        // engine-failover re-drives) carry `_skipUserMessagePersist`. They must
        // still run when the session frees, but must NOT show up as a duplicate
        // editable "Queued" user message — the caller already persisted the
        // visible representation (e.g. the `finalize_fix_dispatch` system row).
        // Interrupts are always human actions, never internal.
        const queueInternal = msg._skipUserMessagePersist === true && !isInterrupt;

        if (!queueInternal) {
          stmts.addMessage.run(
            queueMsgId,
            sessionId,
            'user',
            content,
            null,
            null,
            attachments,
            desktopSourceMetadata,
            null,
            null,
            null,
          );
        }
        stmts.touchSession.run(sessionId);

        stmts.enqueueMessage.run(
          queueMsgId,
          sessionId,
          agentId,
          content,
          attachments,
          position,
          queueInternal ? 1 : 0,
        );
        if (desktopSource) {
          stmts.setQueuedDesktopTurnSource.run(JSON.stringify(desktopSource), queueMsgId);
        }
        const turnKind = queuedTurnKindOf(msg);
        if (turnKind) stmts.setQueuedTurnKind.run(turnKind, queueMsgId);
        if (msg._sentByPerson) stmts.setQueuedSentByPerson.run(1, queueMsgId);
        if (desktopSentFrom) {
          stmts.setQueuedDesktopSentFrom.run(encodeDesktopSentFrom(desktopSentFrom), queueMsgId);
        }
        if (heldForCases) holdTurnForCases(sessionId, queueMsgId, msg);

        if (!queueInternal) {
          broadcast({
            type: 'message',
            message: {
              id: queueMsgId,
              session_id: sessionId,
              role: 'user',
              content,
              attachments,
              queued: !isInterrupt,
              interrupted: isInterrupt,
              created_at: new Date().toISOString(),
            },
          });
        }

        broadcast({
          type: 'queue_updated',
          sessionId,
          queue: stmts.getQueuedMessages.all(sessionId),
        });

        reportUserMessagePersisted(true);

        if (isInterrupt) {
          console.log(`[chat] Interrupt received for session ${sessionId} — stopping current task`);
          const proc = activeProcesses.get(sessionId);
          if (proc) {
            markSessionTermination(sessionId, 'chat_interrupt');
            console.info(`[chat] chat_interrupt: sending SIGTERM session=${sessionId}`);
            proc.kill('SIGTERM');
          }
          broadcast({ type: 'interrupted', sessionId });
        }

        // Session may look busy only because of a stale `active_tasks` row; try
        // draining now and again when the in-flight turn completes.
        setImmediate(() => drainQueue(sessionId));

        return;
      }

      if (caseGate === 'pass') markSessionCaseGatePassed(sessionId);
      // The turn whose message waited for the acceptance cases.
      const wasHeld = msg._fromQueue === true && wasHeldForCases(sessionId, msg._existingMsgId);

      let userMsgId: string | null = null;
      if (msg._fromQueue) {
        userMsgId = msg._existingMsgId!;
        const promoted = stmts.promoteQueuedMessage.get(userMsgId, sessionId) as
          | MessageRow
          | undefined;
        broadcast({
          type: 'queue_item_processing',
          sessionId,
          messageId: userMsgId,
          ...(promoted ? { message: promoted } : {}),
        });
        reportUserMessagePersisted(true);
      } else if (msg._skipUserMessagePersist && msg._persistedUserMsgId) {
        userMsgId = msg._persistedUserMsgId;
      } else if (!isAutoContinuation && !msg._skipUserMessagePersist) {
        userMsgId = msg._userMessageId ?? uuidv4();
        stmts.addMessage.run(
          userMsgId,
          sessionId,
          'user',
          content,
          null,
          null,
          attachments,
          desktopSourceMetadata,
          null,
          null,
          null,
        );
        stmts.touchSession.run(sessionId);

        broadcast({
          type: 'message',
          // A crash-resume carries on the interrupted turn rather than
          // starting a new one; turn trackers (agent chat channels) need that.
          ...(msg._autoResume ? { autoResume: true } : {}),
          message: {
            id: userMsgId,
            session_id: sessionId,
            role: 'user',
            content,
            attachments,
            created_at: new Date().toISOString(),
          },
        });
        reportUserMessagePersisted(true);
      }

      // Only genuine user turns may drive the auto-title; synthetic/auto turns
      // (commit nudge, ship trigger, auto-continuation) send a CLI-only prompt
      // whose text would otherwise hijack the session/card/PR name.
      const isRealUserTurn = isRealUserTitleTurn({
        fromQueue: msg._fromQueue,
        isAutoContinuation,
        skipUserMessagePersist: msg._skipUserMessagePersist,
        seedTurn: msg._seedTurn,
        backgroundShellWake:
          msg._backgroundShellWake ||
          msg._sessionPollerRun ||
          msg._epicManagerWake ||
          msg._epicManagerRuling ||
          msg._epicManagerMessage ||
          msg._hubRelayWake,
      });

      // What an agent may do about epics depends on who sent the last message.
      if (msg._sentByPerson && userMsgId && !isAutoContinuation) {
        const messageId = userMsgId;
        inTurnOrg(() => markMessageFromPerson(project as Project, messageId));
        // The prompt of a session someone started from a card or a forward was
        // written by an agent: it arrives without a socket, or waits in the queue
        // of a session that has not answered yet.
        const typed = ws !== null || (msg._fromQueue === true && hasAnswered(sessionId));
        if (typed) noteChatRule(project as Project, { id: userMsgId, sessionId, content });
      }

      // "Start the epic" on the Epic mode picker turns planning off and makes
      // this chat the manager before the turn runs, whichever client sent the
      // answer, so the turn below gets the manager brief.
      let epicStartFailure: string | null = null;
      if (!isAutoContinuation && session?.linked_epic_id && answerStartsEpic(content)) {
        const { startEpicFromAnswer } = await import('./epic-session-planning.js');
        const outcome = await startEpicFromAnswer(
          {
            stmts: stmts as Stmts,
            broadcast,
            findProject,
            agentProjectId: (id) => findAgent(id)?.project.id ?? null,
          },
          {
            session: session!,
            projectId: (project as Project).id,
            content,
            ownerUserId: getSessionOwner(sessionId) ?? localAutomationOwner(),
            startedByPerson: msg._sentByPerson === true && isRealUserTurn && !msg._autoResume,
          },
        );
        if (outcome && !outcome.started) {
          epicStartFailure = outcome.error;
          console.warn(`[epic-mode] Start the epic failed for ${sessionId}: ${outcome.error}`);
        }
        session = stmts.getSession.get(sessionId) as SessionRow;
      }

      // `extraEnv` holds secrets, so it was not stored with the held message.
      if (wasHeld && !msg.extraEnv) {
        const card = stmts.getKanbanCardBySession.get(sessionId) as KanbanCardRow | undefined;
        const key = cardNeedsDevHubKey(card?.labels) ? await getDevHubApiKey() : null;
        if (key) msg.extraEnv = { DEV_HUB_API_KEY: key };
      }

      // Neither the gate's notices nor messages that still wait in the queue
      // are history the agent has seen.
      const waiting = wasHeld
        ? new Set((stmts.getQueuedMessages.all(sessionId) as MessageQueueRow[]).map((m) => m.id))
        : null;
      const priorMessages = (stmts.getMessages.all(sessionId) as MessageRow[]).filter(
        (m) =>
          m.id !== userMsgId &&
          !(waiting && (waiting.has(m.id) || m.metadata?.includes(CASE_GATE_NOTE_KIND))),
      );
      // Re-drives of this same message (error retries) reuse its stored row.
      const redriveUserMsgId = userMsgId ?? undefined;
      const isFirstMessage = priorMessages.length === 0;

      // A crash-resume replays the interrupted turn; nobody answered anything.
      if (isRealUserTurn && !msg._autoResume) getEpicManager()?.notePersonMessage(sessionId);

      // Auto-rename while the title is still owned by the automatic title flow.
      // Manual/hook titles and human-named cards are not clobbered.
      if (session && isRealUserTurn) {
        let linkedCardTitle: string | null = null;
        try {
          const linkedCard = (stmts as Stmts).getKanbanCardBySession?.get(sessionId) as
            | KanbanCardRow
            | undefined;
          // A card Finalize derived from the session name follows the session,
          // so it must not pin the session back to its own old name. An epic
          // manager is about the whole epic, never one of the tickets it filed.
          linkedCardTitle =
            linkedCard && !isAutoCardTitle(linkedCard) && !canRunEpicFromSession(session)
              ? linkedCard.title
              : null;
        } catch {
          /* table missing — ignore */
        }

        const priorUserMessages = priorMessages
          .filter((m) => m.role === 'user')
          .map((m) => m.content);
        const titleOwner = getSessionOwner(sessionId);
        // A desktop-run session's CLI login lives on the owner's machine.
        const titleCompleter =
          !desktopTarget && shouldRunCliTitleOnTurn(priorUserMessages.length)
            ? createCliTitleCompleter(config, titleOwner, { spend: { projectId: project.id } })
            : null;
        const plan = planTurnSessionTitle({
          currentTitle: session.name,
          currentTitleSource: session.title_source ?? null,
          content,
          priorUserMessages,
          explicitTitle: hookSpecificOutput?.sessionTitle ?? null,
          linkedCardTitle,
          modelAvailable: Boolean(config.openaiApiKey) || Boolean(titleCompleter),
        });
        const titleSyncDeps = { stmts: stmts as Stmts, broadcast };

        const pick = plan.write;
        if (shouldPersistTurnSessionTitlePick(pick, session.name, session.title_source ?? null)) {
          const titleSource = titleSourceForPick(pick.source);
          stmts.updateSessionNameWithTitleSource.run(pick.title, titleSource, sessionId);
          // Refresh the local row so downstream consumers see the new name.
          session = stmts.getSession.get(sessionId) as SessionRow | undefined;
          if (session) {
            broadcast({
              type: 'session-updated',
              session: enrichSessionForClient(session, stmts),
            });
          }
          syncAutoCardTitle(titleSyncDeps, sessionId, pick.title);
        } else if (plan.upgradeFrom && !session.title_source) {
          // A placeholder name with no source is auto-owned; claim it so the
          // guarded upgrade below can replace it.
          stmts.updateSessionNameWithTitleSource.run(session.name, 'auto', sessionId);
          session = stmts.getSession.get(sessionId) as SessionRow | undefined;
        }

        if (plan.upgradeFrom && session) {
          const sessSnapshot = session;
          void scheduleTitleUpgrade({
            sessionId,
            heuristicTitle: plan.upgradeFrom,
            content,
            // Whole-session transcript (oldest first, this turn last) so the
            // upgraded title captures the session theme, not just this turn.
            messages: [...priorUserMessages, content],
            config: {
              // No host Anthropic key: Claude auth is per-account, so the
              // keyless path runs on the session owner's own engine login.
              anthropicApiKey: null,
              openaiApiKey: config.openaiApiKey ?? null,
            },
            complete: titleCompleter,
            getSessionName: (id) =>
              (stmts.getSession.get(id) as SessionRow | undefined)?.name ?? null,
            getSessionTitleSource: (id) =>
              (stmts.getSession.get(id) as SessionRow | undefined)?.title_source ?? null,
            updateSessionName: (title, id, expectedCurrentTitle) => {
              const result = stmts.updateAutoSessionNameIfCurrent.run(
                title,
                id,
                expectedCurrentTitle,
              ) as { changes?: number };
              return (result.changes ?? 0) > 0;
            },
            onUpgrade: (newTitle) => {
              syncAutoCardTitle(titleSyncDeps, sessionId, newTitle);
              broadcast({
                type: 'session-updated',
                session: enrichSessionForClient(
                  {
                    ...sessSnapshot,
                    name: newTitle,
                    title_source: 'auto',
                  } as SessionRow,
                  stmts,
                ),
              });
            },
          });
        }
      }

      const engine: string = session!.engine || 'claude-code';
      const sessOwnerUid = getSessionOwner(sessionId);
      const model: string =
        session!.model?.trim() ||
        resolveEffectiveModel(config, engine, {
          agentModel: (agent as AgentWithModel).model,
          ownerUserId: sessOwnerUid,
          agentId,
          projectMode: getProjectMode(project as Project),
        });
      const paths = resolveProjectPaths(project as Project, agent as Agent);
      // Server Agent sessions add the owner's chosen skills to the Hub set.
      const serverAgentSkills = serverAgentSkillScopeForSession(session!, sessOwnerUid);
      const skillAllowlist = widenAllowedSkills((agent as Agent).allowedSkills, serverAgentSkills);
      const skillPaths = {
        skillsDir: paths.skillsDir,
        pinnedSkills: serverAgentSkills?.pinned ?? [],
      };
      const slashAug = augmentChatTurnForSlashSkill({
        slashResult,
        project: project as Project,
        agent: agent as Agent,
        sessionId,
        stmts: stmts as Stmts,
        broadcast,
        isAutoContinuation,
        content,
      });
      const slashSkillSuffix = slashAug.slashSkillSuffix;
      cliContent = slashAug.cliContent;
      if (!isAutoContinuation) {
        cliContent = appendSessionRefContext({
          cliContent,
          content,
          senderUserId: ownerUserIdForChatSpawn(ws) ?? sessOwnerUid ?? null,
          orgId: getActiveOrgId,
          localBypass: isLocalBundledServer(),
          lookups: { findProject, getProjects },
        });
      }

      let routedSkillSuffix = '';
      const loadedRoutedSkillIds = new Set<string>();
      if (!slashResult && !isAutoContinuation) {
        const availableSkills = listEnabledSkills(
          agent.id,
          paths.skillsDir,
          skillAllowlist,
          skillPaths.pinnedSkills,
        );
        // Seed the dedupe set from the pending-skill suffix so we don't
        // re-inject a skill the previous `<agenthub:skill>` block already
        // queued. The header format is `## Loaded Skill: <skill-id>` —
        // a best-effort extraction; missing match just means no dedupe.
        const pendingRaw = session!.pending_skill_context?.trim() || '';
        if (pendingRaw) {
          const m = pendingRaw.match(/^## Loaded Skill:\s*([\w.-]+)/m);
          if (m) loadedRoutedSkillIds.add(m[1]!);
        }
        // Per-turn skill routing must not fail hard on a DB hiccup, but the
        // failure must be visible (not silently disable every project-default
        // skill). Report it, then fall back to no project defaults for this turn.
        let projectDefaultSkillIds: string[] = [];
        try {
          projectDefaultSkillIds = listProjectDefaultSkillIds(project.id);
        } catch (err) {
          logToolError(
            `TOOL_ERROR | ${new Date().toISOString()} | skill-router | project default skills | error | ${String(
              (err as Error).message || err,
            )
              .replace(/[\r\n|]+/g, ' ')
              .slice(0, 200)} | ${JSON.stringify({
              v: 2,
              sev: 'soft',
              resolution: 'recovered',
              tags: ['project-default-skills', 'routing'],
            })}`,
            { projectId: project.id, agentId: agent.id, sessionId },
          );
        }
        const routedMatches = routeSkillsFromMessage({
          message: content,
          skills: availableSkills,
          agentId: agent.id,
          agentSystemPrompt: agent.systemPrompt || '',
          cwd: session!.worktree_path || project.cwd,
          projectSlug: project.id,
          sessionMode: session!.session_mode ?? undefined,
          projectDefaultSkillIds,
        });
        const injections: string[] = [];
        for (const routed of routedMatches) {
          if (loadedRoutedSkillIds.has(routed.skillId)) continue;
          const injection = loadSkillByName({
            name: routed.skillId,
            reason: `auto-route: ${routed.reason}`,
            paths: skillPaths,
            sessionId,
            stmts: stmts as Stmts,
            broadcast,
          });
          injections.push(injection);
          loadedRoutedSkillIds.add(routed.skillId);
        }
        if (injections.length > 0) {
          routedSkillSuffix = `\n\n${injections.join('\n\n')}`;
        }
      }

      // Look up the kanban card linked to this session so the prompt + spawn
      // env can surface any already-open PR for this branch (see
      // BuildEnrichedPromptOptions.branchPrUrl). `auto-git.ts` writes the PR
      // URL onto the card via `setCardPrUrl` when it opens a PR; a follow-up
      // session redispatched on the same card inherits that URL through this
      // lookup. Failure is non-fatal — we just skip the warning block.
      let linkedCardForPr: KanbanCardRow | null = null;
      try {
        linkedCardForPr =
          ((stmts as Stmts).getKanbanCardBySession?.get(sessionId) as KanbanCardRow | undefined) ??
          null;
      } catch {
        /* no-op — warning block simply omitted */
      }
      // Resolve the branch's open PR the same way the session header does:
      // linked card `pr_url`, else inferred from the session title (Resolve /
      // Review PR flows or a pasted PR URL). This keeps the "Active Pull
      // Request — commit & push to the existing branch" prompt guidance in
      // sync with the ship-gate, which now lets such sessions push directly.
      const resolvedBranchPrUrl = resolveSessionPrUrl({
        sessionName: session!.name,
        githubRepo: (project as ProjectWithCommands & { githubRepo?: string }).githubRepo ?? null,
        cardPrUrl: linkedCardForPr?.pr_url ?? null,
        gitHost: (project as ProjectWithCommands & { gitHost?: string }).gitHost ?? null,
        projectId: (project as ProjectWithCommands & { id?: string }).id ?? null,
      });
      // Detect the repo's default branch (cached) so the Development
      // Lifecycle / Git Workflow guidance branches from / rebases onto the
      // real default (e.g. `master`) rather than a hardcoded `main`. The
      // worktree and the project checkout share the same remote default, so
      // either cwd resolves it; non-fatal — falls back to `main` in-builder.
      let resolvedDefaultBranch: string | null = null;
      try {
        resolvedDefaultBranch = await getCachedDefaultBranch(
          session!.worktree_path || (project as ProjectWithCommands).cwd,
        );
      } catch {
        /* leave null — builder falls back to `main` */
      }
      const hasGithubRemote = await projectHasGithubRemote(project as Project);

      const projectId =
        (project as ProjectWithCommands & { id?: string }).id ||
        (enrichedAgent as EnrichedAgent | null | undefined)?.projectId ||
        '';

      let epicSpecContext: string | null = null;
      try {
        const epicIdForSpec =
          linkedCardForPr?.epic_id ??
          (session as { linked_epic_id?: string | null }).linked_epic_id ??
          null;
        if (epicIdForSpec) {
          const epicForSpec = linkedCardForPr?.epic_id
            ? ((stmts as Stmts).getKanbanEpic.get(epicIdForSpec) as KanbanEpicRow | undefined)
            : undefined;
          epicSpecContext = joinEpicWorkerContext(
            formatEpicSpecForWorker(epicForSpec),
            formatEpicSpecDecisionsForContext(
              loadChosenSpecItemsForEpic(stmts as Stmts, epicIdForSpec),
            ),
          );
        }
      } catch {
        epicSpecContext = null;
      }

      let acceptanceCases = '';
      try {
        acceptanceCases = acceptanceCasePrompt(session!, {
          projectId,
          agentRole: agent.role,
          workflowProject: getProjectMode(project as Project) === 'workflow',
        });
      } catch (err: unknown) {
        console.warn('[chat] Failed to read the acceptance cases:', (err as Error).message);
      }

      // Scoping is planning-only unless the session is a spike: the build
      // lifecycle and "just build" sections would otherwise outweigh the
      // scoping preamble and the agent starts coding.
      const scopingSpikeSession =
        isScopingModeActive(session!) &&
        Number(session!.use_worktree) === 1 &&
        isSpikeSession(stmts as Stmts, session!);
      const scopingPlanOnly = isScopingModeActive(session!) && !scopingSpikeSession;
      // Linked local project: load the remote wiki listing the prompt reads.
      await refreshRemoteWikiContext(project as Project).catch(() => {});
      // Rules are resolved against the checkout this turn really runs in,
      // which is only known after worktree preparation below, so the prompt
      // carries a placeholder until then.
      let sessionRules: SessionRules | null = null;
      // `hubRules`: on a desktop runner, the Hub's inputs for this turn (the
      // owner's personal rules, the card text); the local DB has neither.
      const resolveRules = async (
        checkoutRoot: string,
        isWorktree: boolean,
        hubRules?: TurnRulesContext,
      ): Promise<SessionRules | null> => {
        if (!projectId || !checkoutRoot) return null;
        return buildSessionRules(
          {
            projectId,
            engine,
            checkoutRoot,
            isWorktree,
            baseBranch:
              resolveSessionPrBaseBranch(stmts as Stmts, session!) || resolvedDefaultBranch,
            // The owner, never the viewer: personal rules follow the session's owner.
            ownerUserId: hubRules ? null : (session!.owner_user_id ?? null),
            userMessage: chainUserContent,
            cardDescription: hubRules
              ? hubRules.cardDescription
              : (linkedCardForPr?.description ?? null),
            ...(hubRules ? { personalRules: hubRules.personalRules } : {}),
          },
          sessionId,
        ).catch((err: unknown) => {
          console.warn('[chat] Failed to resolve session rules:', (err as Error).message);
          return null;
        });
      };
      const fillSessionRules = async (
        checkoutRoot: string,
        isWorktree: boolean,
        hubRules?: TurnRulesContext,
      ) => {
        if (!enrichedPrompt.includes(SESSION_RULES_PLACEHOLDER)) return;
        sessionRules = await resolveRules(checkoutRoot, isWorktree, hubRules);
        enrichedPrompt = fillSessionRulesPlaceholder(enrichedPrompt, sessionRules?.prompt ?? '');
      };
      let enrichedPrompt = buildEnrichedPrompt(
        project as ProjectWithCommands,
        agent as AgentWithModel,
        {
          engine,
          hasGithubRemote,
          rulesPrompt: SESSION_RULES_PLACEHOLDER,
          useWorktree: sessionUsesWorktree(session!),
          workInPlace: sessionWorksInPlace(project as Project, session),
          omitDevLifecycle: scopingPlanOnly,
          planningOnly: scopingPlanOnly,
          epicNeedsConfirmation: normalizeSessionMode(session!.session_mode) === 'chat',
          // Non-resuming engines (grok-cli, gemini-cli) start each spawn with a
          // blank system prompt, so treat every turn as a first message and
          // re-send the full enriched prompt. Resuming engines keep the
          // token-saving first-message-only gate.
          isFirstMessage: isFirstMessage || !engineResumesAcrossTurns(engine),
          sessionId,
          serverAgentSkills,
          terminalAvailable: isHostedTerminalEnabled() || desktopRunnerTarget(session) !== null,
          orchestrationPhase: session!.orchestration_phase ?? null,
          orchestrationMetaJson: session!.orchestration_meta ?? null,
          branchPrUrl: resolvedBranchPrUrl,
          branchPrBase: session!.pr_base_branch?.trim() || linkedCardForPr?.pr_base_branch || null,
          defaultBranch: resolvedDefaultBranch,
          sessionHasLinkedCard: !!linkedCardForPr,
          epicSpecContext,
          acceptanceCases,
          epicWorker: Boolean(linkedCardForPr?.epic_id),
          finalizeConfigured: worktreeHasFinalizeCi(session!.worktree_path),
          noGuardrails: sessionRunsWithoutGuardrails(project as Project, session),
          sessionWorktreePath: session!.worktree_path ?? null,
          sessionWorktreeBranch: session!.worktree_branch ?? null,
          omitWorkspaceMemory:
            isSetupWizardSession(session!) || isVotingScaffolderSession(session!),
          memoryQuery: content,
          _getEnrichedAgent: getEnrichedAgent,
        },
      );
      // Read the pending value from the row now, not from the snapshot taken
      // before the awaits above: a writer may have changed it since, and the
      // read and the clear must cover the same value. better-sqlite3 is
      // synchronous, so nothing runs between them.
      const pendingNow =
        (stmts.getSession.get(sessionId) as SessionRow | undefined)?.pending_skill_context ?? null;
      const { suffix: pendingSkillSuffix, forceSystemPromptThisTurn: pendingForcesSystemPrompt } =
        consumePendingSkillInjection(pendingNow, () =>
          stmts.updateSessionPendingSkillContext.run(null, sessionId),
        );
      if (pendingForcesSystemPrompt) {
        undeliveredPendingContext = pendingNow?.trim() || null;
      }
      // A mode change needs no force here: it resets the CLI conversation
      // (see the trigger in db.ts), so the turn starts fresh with the prompt.
      const forceSystemPromptThisTurn = pendingForcesSystemPrompt;
      if (pendingSkillSuffix) {
        ({ cliContent, enrichedPrompt } = routePendingContext({
          resumingEngineSession: !!session!.engine_session_id,
          cliContent,
          enrichedPrompt,
          pendingSuffix: pendingSkillSuffix,
        }));
      }
      if (slashSkillSuffix) enrichedPrompt += slashSkillSuffix;
      if (routedSkillSuffix) enrichedPrompt += routedSkillSuffix;

      // Design mode (session_mode === 'design'): fold the standalone Design
      // Studio behavior into this normal session. Force-load the `design` skill
      // by id (independent of the message-driven router, which returns [] for an
      // explicit <agenthub:skill> block and is allowlist-filtered) and prepend a
      // worktree-aware preamble so the agent writes self-contained HTML/CSS/JS
      // into the `design/` subdir of the session worktree. The normal turn loop,
      // streaming, persistence, and Finalize are untouched — no design_chat WS
      // branch. See augmentChatTurnForDesignMode (unit-tested).
      const designTurn = augmentChatTurnForDesignMode({
        session: session!,
        project: project as Project,
        paths,
        sessionId,
        stmts: stmts as Stmts,
        broadcast,
        loadSkills: !isAutoContinuation,
        dataDir: config.dataDir,
        alreadyLoadedSkillIds: loadedRoutedSkillIds,
      });
      if (designTurn.skillInjections.length > 0) {
        enrichedPrompt += `\n\n${designTurn.skillInjections.join('\n\n')}`;
      }
      if (designTurn.preamble) enrichedPrompt = `${designTurn.preamble}\n\n${enrichedPrompt}`;

      if (sessionRunsWithoutGuardrails(project as Project, session)) {
        const preamble = buildNoGuardrailsPreamble({
          branch: session!.worktree_branch ?? null,
          pushTargetLabel: (project as Project).gitHost === 'agenthub' ? 'Agent Hub' : 'GitHub',
        });
        enrichedPrompt = `${preamble}\n\n${enrichedPrompt}`;
      }

      if (isScopingModeActive(session!)) {
        const linkedEpicId = (session as { linked_epic_id?: string | null }).linked_epic_id;
        const linkedSpecItemId = (session as { linked_spec_item_id?: string | null })
          .linked_spec_item_id;
        let linkedEpic: KanbanEpicRow | null = null;
        let linkedPhases: import('./types.js').KanbanPhaseRow[] = [];
        let specItems: import('./types.js').KanbanEpicSpecItemRow[] = [];
        let linkedSpecItem: import('./types.js').KanbanEpicSpecItemRow | null = null;
        if (linkedEpicId) {
          linkedEpic =
            ((stmts as Stmts).getKanbanEpic.get(linkedEpicId) as KanbanEpicRow | undefined) ?? null;
          if (linkedEpic) {
            linkedPhases = (stmts as Stmts).getKanbanPhasesByEpic.all(
              linkedEpicId,
            ) as import('./types.js').KanbanPhaseRow[];
            specItems = (stmts as Stmts).getKanbanSpecItemsByEpic.all(
              linkedEpicId,
            ) as import('./types.js').KanbanEpicSpecItemRow[];
          }
        }
        if (linkedSpecItemId) {
          linkedSpecItem =
            ((stmts as Stmts).getKanbanSpecItem.get(linkedSpecItemId) as
              | import('./types.js').KanbanEpicSpecItemRow
              | undefined) ?? null;
        }
        if (!isAutoContinuation) {
          for (const requiredId of requiredSkillIdsForSession(session!)) {
            if (loadedRoutedSkillIds.has(requiredId)) continue;
            const injection = loadSkillByName({
              name: requiredId,
              reason: 'session_mode=scoping (required)',
              paths: skillPaths,
              sessionId,
              stmts: stmts as Stmts,
              broadcast,
            });
            enrichedPrompt += `\n\n${injection}`;
            loadedRoutedSkillIds.add(requiredId);
          }
        }
        const managedEpic = isEpicRunningSession(session!)
          ? ((stmts as Stmts).getEpicByManagerSession?.get(sessionId) as KanbanEpicRow | undefined)
          : undefined;
        const scopingPreamble = managedEpic
          ? `${buildEpicModeManagerLead()}${buildEpicManagerPreamble({
              project: project as Project,
              epic: managedEpic,
              maxWorkerAttempts: EPIC_MANAGER_MAX_WORKER_ATTEMPTS,
              holdLabel: EPIC_MANAGER_HOLD_LABEL,
            })}`
          : buildScopingModePreamble({
              projectName: (project as Project).name,
              linkedEpic,
              phases: linkedPhases,
              specItems,
              linkedSpecItem,
              projectId,
              // The worktree is created later in this turn, so judge by the row's
              // isolation flag rather than `worktree_path`.
              spikeCodeAllowed: scopingSpikeSession,
              unattended: inTurnOrg(() => isUnattendedPlanning(sessionId)),
            });
        const failureNote = epicStartFailure
          ? `\n\n**The epic did not start:** ${epicStartFailure} Planning is still on. Tell the person why and what to fix.`
          : '';
        enrichedPrompt = `${scopingPreamble}${failureNote}\n\n${enrichedPrompt}`;
      }

      if (isSkillBuilderModeActive(session!)) {
        if (!isAutoContinuation) {
          for (const requiredId of requiredSkillIdsForSession(session!)) {
            if (loadedRoutedSkillIds.has(requiredId)) continue;
            const injection = loadSkillByName({
              name: requiredId,
              reason: 'session_mode=skill-builder (required)',
              paths: skillPaths,
              sessionId,
              stmts: stmts as Stmts,
              broadcast,
            });
            enrichedPrompt += `\n\n${injection}`;
            loadedRoutedSkillIds.add(requiredId);
          }
        }
        const skillBuilderPreamble = buildSkillBuilderModePreamble({
          project: project as Project,
          runsOnMachine: !!desktopTarget,
        });
        enrichedPrompt = `${skillBuilderPreamble}\n\n${enrichedPrompt}`;
      }

      if (isQaModeActive(session!)) {
        if (!isAutoContinuation) {
          for (const requiredId of requiredSkillIdsForSession(session!)) {
            if (loadedRoutedSkillIds.has(requiredId)) continue;
            // Skip a required skill that is not installed rather than injecting
            // a "Skill Load Error" block into every QA turn.
            if (!loadSkillBody(requiredId, skillPaths)) continue;
            const injection = loadSkillByName({
              name: requiredId,
              reason: 'session_mode=qa (required)',
              paths: skillPaths,
              sessionId,
              stmts: stmts as Stmts,
              broadcast,
            });
            enrichedPrompt += `\n\n${injection}`;
            loadedRoutedSkillIds.add(requiredId);
          }
        }
        const qaPreamble = buildQaModePreamble(project as Project);
        enrichedPrompt = `${qaPreamble}\n\n${enrichedPrompt}`;
      } else if (isHubModeActive(session!)) {
        const hubTurn = augmentChatTurnForHubMode({
          session: session!,
          paths,
          sessionId,
          stmts: stmts as Stmts,
          broadcast,
          loadSkills: !isAutoContinuation,
          alreadyLoadedSkillIds: loadedRoutedSkillIds,
          browserToolsEnabled: effectiveBrowserToolsEnabled(agent, project),
          serverAgent: serverAgentPrefsForUser(getSessionOwner(sessionId)),
        });
        if (hubTurn.skillInjections.length > 0) {
          enrichedPrompt += `\n\n${hubTurn.skillInjections.join('\n\n')}`;
        }
        if (hubTurn.preamble) enrichedPrompt = `${hubTurn.preamble}\n\n${enrichedPrompt}`;
      } else if (isOrchestrateModeActive(session!)) {
        if (!isAutoContinuation) {
          for (const requiredId of requiredSkillIdsForSession(session!)) {
            if (loadedRoutedSkillIds.has(requiredId)) continue;
            const injection = loadSkillByName({
              name: requiredId,
              reason: 'session_mode=orchestrate (required)',
              paths: skillPaths,
              sessionId,
              stmts: stmts as Stmts,
              broadcast,
            });
            enrichedPrompt += `\n\n${injection}`;
            loadedRoutedSkillIds.add(requiredId);
          }
        }
        let orchestratePreamble = buildOrchestrateModePreamble({
          project: project as Project,
          agentId: agent?.id ?? null,
        });
        const managedEpic = (stmts as Stmts).getEpicByManagerSession?.get(sessionId) as
          | KanbanEpicRow
          | undefined;
        if (managedEpic) {
          orchestratePreamble += `\n${buildEpicManagerPreamble({
            project: project as Project,
            epic: managedEpic,
            maxWorkerAttempts: EPIC_MANAGER_MAX_WORKER_ATTEMPTS,
            holdLabel: EPIC_MANAGER_HOLD_LABEL,
          })}`;
        }
        enrichedPrompt = `${orchestratePreamble}\n\n${enrichedPrompt}`;
      } else if (isConsultBehaviorActive(session!)) {
        if (!isAutoContinuation) {
          for (const requiredId of requiredSkillIdsForSession(session!)) {
            if (loadedRoutedSkillIds.has(requiredId)) continue;
            const injection = loadSkillByName({
              name: requiredId,
              reason: 'session_mode=consult (required)',
              paths: skillPaths,
              sessionId,
              stmts: stmts as Stmts,
              broadcast,
            });
            enrichedPrompt += `\n\n${injection}`;
            loadedRoutedSkillIds.add(requiredId);
          }
        }
        const consultPreamble = buildConsultModePreamble({
          project: project as Project,
          browserToolsEnabled: effectiveBrowserToolsEnabled(agent, project),
          sidebar: isSidebarSession(session),
          agentId: agent?.id ?? null,
        });
        enrichedPrompt = `${consultPreamble}\n\n${enrichedPrompt}`;
      } else if (!isSidebarSession(session)) {
        enrichedPrompt += `\n\n${buildSessionForwardGuidance({
          projectId: (project as Project | undefined)?.id ?? projectId ?? null,
          agentId: agent?.id ?? null,
          workflow: (project as Project | undefined)?.mode === 'workflow',
        })}`;
      }

      enrichedPrompt += `\n\n${buildSessionModeTurnNotice(turnModeSettings(session!))}`;
      // The system prompt is skipped on resumed CLI threads, so the mode also
      // rides on every CLI message, tagged where the CLI runs:
      // - a Hub turn sent to a desktop app that takes `turn-mode` is tagged
      //   there, from the mode on the frame;
      // - on that desktop app, the Hub's mode tags the message and every
      //   follow-up; with no mode from the Hub (an older Hub), its message
      //   already carries the tag;
      // - everything else is tagged here from the session row.
      const hubModeHere = desktopRunnerSessionModeFor(sessionId);
      const runningHubTurnHere = desktopRunnerSystemPromptFor(sessionId) !== undefined;
      const machineTagsIt =
        !!desktopTarget &&
        desktopRunnerRegistry.supports(
          getSessionOwner(sessionId) ?? '',
          desktopTarget.machineId,
          'turn-mode',
        );
      if (hubModeHere !== undefined) {
        cliContent = `${cliContent}\n\n${buildSessionModeTurnTag({
          session_mode: hubModeHere,
          finalize_automation: desktopRunnerFinalizeAutomationFor(sessionId),
        })}`;
      } else if (!runningHubTurnHere && !machineTagsIt) {
        cliContent = `${cliContent}\n\n${buildSessionModeTurnTag(turnModeSettings(session!))}`;
      }
      // Messages a Stop held back from the queue ride the next turn the user
      // starts, with their attachments. Their flag clears once the CLI has the
      // turn: on spawn here, on the machine's first reply for a desktop run.
      const heldQueuedMessages =
        isAutoContinuation || msg._multiAgentInternal || msg._finalizeInternal
          ? []
          : peekHeldQueuedMessages(sessionId);
      cliContent = prependHeldQueuedMessages(cliContent, heldQueuedMessages);
      const turnImages = withHeldAttachments(heldQueuedMessages, images);
      const markHeldDelivered = (): void => {
        if (heldQueuedMessages.length === 0) return;
        try {
          markHeldQueuedMessagesDelivered(
            sessionId,
            heldQueuedMessages.map((m) => m.id),
          );
        } catch (err) {
          console.warn(`[chat] marking held queued messages delivered failed: ${String(err)}`);
        }
      };
      // What the prompt was built for; re-checked against the stored row right
      // before the CLI launches.
      const turnModeSnapshot: ModeSnapshot = {
        session_mode: session!.session_mode,
        ask_mode: session!.ask_mode,
      };
      /**
       * The gate every launch passes (local CLI spawn and desktop dispatch).
       * Setup awaits a lot after the prompt is built; a Stop or mode switch
       * landing there has no process to signal, so this is where it is
       * honoured. True means the turn was closed and must not launch.
       */
      const stoppedBeforeLaunch = (): boolean => {
        const launch = launchCancelDecision({
          builtFor: turnModeSnapshot,
          current: stmts.getSession.get(sessionId) as SessionRow | undefined,
          chainCancelled: isReactChainCancelRequested(sessionId),
          takeNotice: () => takeReactChainCancelNotice(sessionId),
        });
        if (!launch.cancel) return false;
        console.info(
          `[chat] session ${sessionId}: turn stopped before launch (${launch.reason ?? 'cancelled'})`,
        );
        if (launch.reason) {
          appendRunCancelledSystemMessage({ stmts, broadcast }, sessionId, launch.reason);
        }
        broadcastRunTerminated(broadcast, sessionId);
        try {
          notifyFinalizeSessionSpawnFailed(sessionId, {
            terminationReason: launch.reason ?? 'user_cancel',
          });
        } catch {}
        try {
          stmts.deleteActiveTask.run(sessionId);
        } catch {}
        recomputeSessionState(stmts, sessionId, { agentId, broadcast });
        drainQueue(sessionId);
        return true;
      };

      let linkedEpicForBudgets: KanbanEpicRow | null = null;
      try {
        const cardRow = (stmts as Stmts).getKanbanCardBySession?.get(sessionId) as
          | KanbanCardRow
          | undefined;
        if (cardRow?.epic_id) {
          linkedEpicForBudgets =
            (stmts.getKanbanEpic.get(cardRow.epic_id) as KanbanEpicRow | undefined) ?? null;
        }
      } catch {
        linkedEpicForBudgets = null;
      }
      const orchestrationBudgets = resolveOrchestrationBudgets(
        project as Project,
        linkedEpicForBudgets,
      );
      const maxWikiSession = orchestrationBudgets.maxWikiRagCallsPerSession;

      // Captured from the automatic wiki-RAG path and persisted on the assistant
      // message row (metadata.wikiRag) so the "Consulted wiki" chip survives
      // reload. Null unless retrieval actually ran this turn.
      let wikiRagIndicator: WikiRagIndicator | null = null;

      if (projectId && !isAutoContinuation) {
        const wikiRag = await runWikiHybridRagForUserTurn(projectId, content, {
          wikiHybridRagUsedCount: effectiveWikiHybridRagUsedCount(
            session!.wiki_hybrid_rag_consumed,
            session!.wiki_hybrid_rag_budget_version,
            maxWikiSession,
          ),
          maxCallsPerSession: maxWikiSession,
          slashSkillActive: !!slashResult,
        });
        if (wikiRag.promptSuffix) {
          enrichedPrompt += wikiRag.promptSuffix;
        }
        wikiRagIndicator = wikiRag.indicator;
        if (wikiRag.logWarning) {
          console.warn(
            `[wiki-rag] retrieval failed for session ${sessionId}: ${wikiRag.logWarning}`,
          );
        }
        if (wikiRag.shouldIncrementWikiHybridRagUsage) {
          try {
            const next = nextWikiHybridRagRowAfterIncrement(
              session!.wiki_hybrid_rag_consumed,
              session!.wiki_hybrid_rag_budget_version,
              maxWikiSession,
            );
            stmts.updateSessionWikiHybridRagBudget.run(
              next.consumed,
              next.budgetVersion,
              sessionId,
            );
            session!.wiki_hybrid_rag_consumed = next.consumed;
            session!.wiki_hybrid_rag_budget_version = next.budgetVersion;
          } catch (err: unknown) {
            const m = err instanceof Error ? err.message : String(err);
            console.error(`[wiki-rag] failed to persist consumption flag: ${m}`);
          }
        }
      }
      // Desktop-run session: the owner's machine runs the turn with this prompt.
      if (desktopTarget) {
        // Everything the turn awaits runs before the launch gate: a Stop or
        // mode switch during it is caught by the gate, and from the gate to
        // the send nothing yields, since no cancel handle exists until then.
        // A machine with `session-rules` resolves project rules against its
        // own checkout and gets the owner's personal rules from here; an older
        // one gets the rules resolved on the Hub's copy of the checkout.
        let desktopRules: { context: TurnRulesContext; hubRulesPrompt: string } | undefined;
        if (enrichedPrompt.includes(SESSION_RULES_PLACEHOLDER)) {
          const hubRules = await resolveRules(
            session!.worktree_path?.trim() || (project as ProjectWithCommands).cwd || '',
            !!session!.worktree_path?.trim(),
          );
          const cardText = linkedCardForPr?.description ?? '';
          desktopRules = {
            context: {
              personalRules: hubRules?.personalRules ?? [],
              // Only the path-like words matter, and they keep the frame small.
              cardDescription: cardText ? pathCandidates(cardText).join('\n') : null,
            },
            hubRulesPrompt: hubRules?.selfContainedPrompt ?? '',
          };
        }
        const desktopAttachments = await loadTurnAttachments(
          turnAttachmentRefs(turnImages),
          async (filename) =>
            readFileSync(
              await ensureLocalUpload(createUploadStore(config, uploadsDir), uploadsDir, filename),
            ),
        );
        if (stoppedBeforeLaunch()) return;
        // The reset this turn delivers, read now (past the gate); a switch made
        // while it runs counts up again and stays due.
        const desktopRow = stmts.getSession.get(sessionId) as SessionRow | undefined;
        const deliveredReset = Number(desktopRow?.conversation_reset_pending ?? 0);
        // Moved here from the Hub: the machine's CLI has never seen this
        // session, so the first turn there carries its transcript.
        const historyPending = Number(desktopRow?.runner_history_pending ?? 0) > 0;
        const desktopMessage = historyPending
          ? buildHistoryBootstrapPrompt(
              historyForBootstrap(priorMessages),
              cliContent,
              SAFE_ARG_STRLEN_BYTES,
            ).prompt
          : cliContent;
        const desktopOwner = getSessionOwner(sessionId);
        if (!desktopOwner) {
          if (msg._desktopTurnSource?.kind === 'poller') {
            skipPollerTurn('not_owner', 'the session has no owner.');
          }
          return;
        }
        const slot = noteDesktopWorkerTurnStart?.(sessionId, desktopSource?.kind ?? null) ?? {
          restore: null,
        };
        if ('refused' in slot) {
          console.info(`[desktop-runner] refused turn for ${sessionId}: ${slot.refused}`);
          if (ws) ws.send(JSON.stringify({ type: 'error', sessionId, error: slot.refused }));
          persistCloseCardGateSystemMessage(sessionId, slot.refused, {
            kind: 'desktop_turn_refused',
            code: 'machine_full',
            source: desktopSource?.kind ?? null,
          });
          recomputeSessionState(stmts, sessionId, { agentId, broadcast });
          return;
        }
        const machineSpend = new Map<string, SpendRecorder>();
        const desktopOutcome = await runDesktopRunnerTurn(
          {
            registry: desktopRunnerRegistry,
            stmts,
            broadcast,
            activeProcesses,
            recomputeState: (id) => recomputeSessionState(stmts, id, { agentId, broadcast }),
            drainQueue,
            uploadsDir,
            onSessionEvent: (messageId, event) => {
              let recorder = machineSpend.get(messageId);
              if (!recorder) {
                recorder = createSpendRecorder(turnHandle.db, {
                  turnId: messageId,
                  projectId: (project as Project).id,
                  sessionId,
                  agentId: agent.id,
                  engine,
                  model: model || null,
                });
                machineSpend.set(messageId, recorder);
              }
              recorder.onEvent(event);
            },
          },
          {
            sessionId,
            ownerUserId: desktopOwner,
            target: desktopTarget,
            remoteProjectId: (project as Project).id,
            agent: {
              id: agent.id,
              name: agent.name,
              color: agent.color ?? null,
              role: (agent as Agent).role ?? null,
            },
            engine,
            model: model || null,
            message: desktopMessage,
            content,
            attachments: desktopAttachments,
            systemPrompt: enrichedPrompt,
            ...(desktopRules ? { rules: desktopRules } : {}),
            // The mode changed since the machine's last turn: it starts a new
            // CLI conversation, as a Hub turn would.
            newConversation: deliveredReset > 0,
            // Cleared only when the machine confirms it dropped its
            // conversation id, and only the reset this turn carried.
            onConversationReset: () => {
              try {
                stmts.clearSessionConversationResetPending.run(sessionId, deliveredReset);
              } catch {}
            },
            // The transcript reached the machine's CLI only once it answered:
            // a turn refused by preflight or worktree setup keeps it pending
            // for the retry.
            // Held queued messages are delivered on the same proof.
            ...(historyPending || heldQueuedMessages.length > 0
              ? {
                  onAgentReply: () => {
                    if (historyPending) {
                      try {
                        stmts.clearSessionRunnerHistoryPending.run(sessionId);
                      } catch {}
                    }
                    markHeldDelivered();
                  },
                }
              : {}),
            ...turnApprovalsFor(project as Project),
            sessionMode: normalizeSessionMode(session!.session_mode),
            finalizeAutomation: resolveSessionFinalizeAutomation(session),
            cliSessionId: session!.engine_session_id || null,
            // A new worktree on the machine starts from the PR target, as a
            // Hub worktree does.
            baseBranch: resolveSessionPrBaseBranch(stmts as Stmts, session!),
            // Moved here from the Hub: the first worktree on the machine opens
            // on the branch it fetched, until the machine reports its folder.
            checkoutBranch: desktopRow?.runner_worktree_name
              ? null
              : (desktopRow?.runner_branch ?? null),
            devServer: localDevServerSpecFromConfig((project as Project).prEnv?.devServer),
            // The machine applies the mode's read-only flags and git block;
            // the prompt alone does not enforce them.
            access: desktopTurnAccess({
              session: session!,
              workflowProject: isWorkflowProject(project as Project),
              hasWorktree: true,
              spikeSession: scopingSpikeSession,
            }),
            ...(desktopSource?.actingForUserId
              ? {
                  automation: {
                    source: desktopSource.kind,
                    actingForUserId: desktopSource.actingForUserId,
                    ref: desktopSource.ref ?? null,
                  },
                }
              : {}),
            ...(desktopSentFrom
              ? { sentFrom: { machineId: desktopSentFrom.machineId, sessionName: session!.name } }
              : {}),
            skillRoots: { defaultSkillsDir: DEFAULT_SKILLS_DIR, repoDir: project.cwd || null },
            onMachineBusy: (machineMessage) =>
              requeueForBusyMachine({
                sessionId,
                agentId,
                content,
                attachments,
                userMsgId,
                desktopSource,
                desktopSentFrom,
                turnKind: queuedTurnKindOf(msg),
                machine: machineLabelOf(desktopTarget),
                machineMessage,
              }),
            ...(msg._onDesktopSkip
              ? {
                  onUndelivered: ({ code, reason }) =>
                    msg._onDesktopSkip?.({
                      code,
                      reason,
                      machine: machineLabelOf(desktopTarget),
                    }),
                }
              : {}),
          },
        );
        for (const recorder of machineSpend.values()) recorder.finish();
        noteDesktopWorkerTurn?.(sessionId, desktopOutcome, desktopSource?.kind ?? null);
        // Only a finished turn proves the machine's CLI got the pending context.
        if (desktopOutcome.status === 'completed') undeliveredPendingContext = null;
        // A turn that never ran gives a finished worker's slot back.
        if (desktopTurnNeverRan(desktopOutcome)) slot.restore?.();
        // The Hub's turn end runs auto-commit, which starts Finalize
        // automation; a machine turn has no Hub worktree, so start it here.
        if (desktopOutcome.status === 'completed') {
          void import('./finalize/automation-runner.js')
            .then((m) => m.maybeAutoStartFinalizeForSession(sessionId))
            .catch((err: unknown) => {
              console.warn(
                `[desktop-runner] Finalize automation for ${sessionId}: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
            });
        }
        return;
      }

      const assistantMsgId = uuidv4();
      // Seq is shared by host-emitted progress and later CLI stream events.
      let seq = 0;

      let engineSessionId: string | null = session!.engine_session_id || null;
      const isNewEngineSession = !engineSessionId;
      // The conversation this turn belongs to. Its id writes below apply only
      // while no mode change has happened since; a mode change drops the
      // conversation, and a late write must not bring it back.
      const conversationGeneration = Number(session!.conversation_generation ?? 0);
      const recordConversationId = (id: string): void => {
        stmts.setSessionEngineSessionIdForGeneration.run(id, sessionId, conversationGeneration);
      };
      // Claude names a new conversation after the id it is given. The
      // session's first conversation takes the session id; a later one (a mode
      // or engine change dropped the previous) needs its own, because the old
      // conversation still holds that name on disk.
      const claudeNewConversationId = isNewEngineSession
        ? priorMessages.some((m) => m.role === 'user' || m.role === 'assistant')
          ? uuidv4()
          : sessionId
        : null;

      // Same cwd as the later `spawn` (worktree path when isolation is on) so
      // `cursor-agent create-chat` and `--resume` agree on repo root / `.cursor`.
      let sessionPrBase: string | null = null;
      try {
        const cardForWorktree = (stmts as Stmts).getKanbanCardBySession?.get(sessionId) as
          | KanbanCardRow
          | undefined;
        let epicForBase: KanbanEpicRow | undefined;
        if (cardForWorktree?.epic_id) {
          epicForBase = stmts.getKanbanEpic.get(cardForWorktree.epic_id) as
            | KanbanEpicRow
            | undefined;
        }
        const rawBase = effectiveSessionPrBaseBranch(session, cardForWorktree, epicForBase);
        sessionPrBase =
          typeof rawBase === 'string' && rawBase.trim() !== '' ? rawBase.trim() : null;
      } catch {
        sessionPrBase = null;
      }

      // An unfinished retarget leaves the commits on the old base. Until the
      // agent completes the `--onto` rebase, the drift auto-rebase (a plain
      // rebase onto the target) and the plain-rebase reminder would replay
      // old-base commits, so both switch to the pending path below.
      let pendingRetargetFrom: string | null = null;
      if (session!.pr_base_pending_from && session!.worktree_path) {
        try {
          pendingRetargetFrom = await pendingRetargetBase({
            pendingFrom: session!.pr_base_pending_from,
            pendingToSha: session!.pr_base_pending_to_sha,
            pendingForkSha: session!.pr_base_pending_fork_sha,
            io: await sessionWorktreeIoFor(sessionId, session!.worktree_path),
            clear: () => stmts.clearSessionPendingRetarget.run(sessionId),
          });
        } catch {
          pendingRetargetFrom = session!.pr_base_pending_from;
        }
      }

      // Captured for the reuse-path drift case below — populated by the
      // `onBaseBranchAdvanced` callback when origin/<pr_base_branch> moved
      // since this session forked. We consume it after the worktree settles
      // so we can post a card comment + augment the system prompt in one
      // place, regardless of which engine eventually spawns.
      let baseBranchAdvanced: import('./worktree.js').BaseBranchAdvancedInfo | null = null;

      let effectiveCwd: string = project.cwd;
      let sessionEnv: SessionEnv | null = null;
      const pinnedSpawnCwd =
        typeof msg._spawnCwd === 'string' && msg._spawnCwd.trim() !== ''
          ? msg._spawnCwd.trim()
          : desktopRunnerWorktreeFor(sessionId);
      if (pinnedSpawnCwd) {
        effectiveCwd = pinnedSpawnCwd;
      } else if (isSidebarSession(session)) {
        // SideBar shares the parent's checkout; it never gets a worktree.
        const parentRow = stmts.getSession.get(session!.sidebar_parent_id) as
          | SessionRow
          | undefined;
        effectiveCwd = sidebarSpawnCwd(parentRow, project.cwd);
      } else if (
        sessionUsesWorktree(session!) &&
        getProjectMode(project as Project) !== 'workflow' &&
        (session!.worktree_path || isNewEngineSession)
      ) {
        const priorWorktree = session!.worktree_path;
        const emitWorkspaceProgress = !priorWorktree;
        const workspaceStartedAt = Date.now();
        if (emitWorkspaceProgress) {
          emitSessionWorkspaceProgress({
            stmts,
            broadcast,
            sessionId,
            status: 'started',
            startedAt: workspaceStartedAt,
          });
        }
        try {
          effectiveCwd = await ensureWorktree(
            session!,
            project.cwd,
            agentId,
            (project as ProjectWithCommands).commands?.install || null,
            sessionPrBase,
            (project as Project).repoUrl ?? null,
            project.id,
            pendingRetargetFrom
              ? undefined
              : (info) => {
                  baseBranchAdvanced = info;
                },
            (project as Project).githubRepo ?? null,
            hostedBarePathForProject(project as Project),
          );
          if (emitWorkspaceProgress) {
            emitSessionWorkspaceProgress({
              stmts,
              broadcast,
              sessionId,
              status: 'completed',
              startedAt: workspaceStartedAt,
              finishedAt: Date.now(),
            });
          }
        } catch (err) {
          if (emitWorkspaceProgress) {
            emitSessionWorkspaceProgress({
              stmts,
              broadcast,
              sessionId,
              status: 'failed',
              startedAt: workspaceStartedAt,
              finishedAt: Date.now(),
            });
          }
          throw err;
        }
        session = stmts.getSession.get(sessionId) as SessionRow | undefined;
        if (session) {
          persistLegacyWikiHybridGateIfNeeded(session, sessionId);
        }

        if (!isNewEngineSession && priorWorktree && priorWorktree !== effectiveCwd) {
          console.log(
            `[chat] Cross-worktree resume: session ${sessionId} moved from ${priorWorktree} → ${effectiveCwd}`,
          );
        }
      } else if (!isNewEngineSession && !sessionUsesWorktree(session!) && session!.worktree_path) {
        console.log(
          `[chat] Resuming session ${sessionId} in project cwd (worktree disabled, cross-worktree resume)`,
        );
      }

      // A desktop-run turn sends its Hub's prompt, whose rules are resolved
      // below; resolving the local prompt's would be wasted.
      if (desktopRunnerSystemPromptFor(sessionId) === undefined) {
        await fillSessionRules(effectiveCwd, effectiveCwd !== project.cwd);
      }

      if (
        ensureSessionEnv &&
        resolveSessionStartupCommands(project as ProjectWithCommands).length > 0
      ) {
        // SessionEnvManager.ensure is what starts project startup commands.
        // Without it, the enriched prompt advertises a permanent "pending"
        // setup that never runs.
        try {
          sessionEnv = await ensureSessionEnv(sessionId, {
            waitForStartup: msg._fromAutonomousDispatch === true,
          });
        } catch (err: unknown) {
          console.warn(
            `[chat] session startup ensure failed (${sessionId}): ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }

      // Surface base-branch drift (umbrella moved while this card was
      // iterating). We post a card comment for the human-visible audit
      // trail and append a one-shot suffix to `enrichedPrompt` so the
      // agent's next turn sees the "rebase first" notice. The detection
      // runs once per turn — if the drift persists across turns (dirty /
      // conflict cases), the callback fires again and the notice is
      // re-injected each time, which is the correct behavior.
      // Resuming engines only see the full prompt (and its rebase guidance) on
      // the first turn, so a target picked mid-session must be restated.
      if (sessionUsesWorktree(session!)) {
        enrichedPrompt += sessionTargetNoteFor({
          session: session!,
          effectiveTarget: sessionPrBase ?? resolvedDefaultBranch,
          pendingFrom: pendingRetargetFrom,
        });
      }

      if (baseBranchAdvanced) {
        const drift: import('./worktree.js').BaseBranchAdvancedInfo = baseBranchAdvanced;
        const shortNew = drift.newTipSha.slice(0, 7);
        let promptNote: string;
        let commentBody: string;
        if (drift.rebased) {
          promptNote =
            `\n\n[base-branch advanced] Your worktree's base branch \`${drift.baseBranch}\` ` +
            `advanced by ${drift.commitsAdvanced} commit(s) (now at \`${shortNew}\`) since you ` +
            `forked. The working tree was clean, so Agent Hub auto-rebased you onto the new tip. ` +
            `Continue your work — no action required.`;
          commentBody =
            `Base branch \`${drift.baseBranch}\` advanced by ${drift.commitsAdvanced} ` +
            `commit(s) on origin (now at \`${shortNew}\`). Working tree was clean — ` +
            `auto-rebased onto the new tip.`;
        } else if (drift.conflict) {
          promptNote =
            `\n\n[base-branch advanced — REBASE FIRST] Your worktree's base branch ` +
            `\`${drift.baseBranch}\` advanced by ${drift.commitsAdvanced} commit(s) (now at ` +
            `\`${shortNew}\`) since you forked. Agent Hub attempted an auto-rebase but hit ` +
            `conflicts and aborted, restoring your prior tree. **Rebase manually before ` +
            `continuing or pushing** — \`git fetch origin && git rebase origin/${drift.baseBranch}\` ` +
            `and resolve conflicts. Otherwise your next push will be rejected.`;
          commentBody =
            `Base branch \`${drift.baseBranch}\` advanced by ${drift.commitsAdvanced} ` +
            `commit(s) on origin (now at \`${shortNew}\`). Auto-rebase attempted but hit ` +
            `conflicts; rebase aborted. Agent will be prompted to rebase manually.`;
        } else {
          // Dirty working tree — no rebase attempted.
          promptNote =
            `\n\n[base-branch advanced — REBASE FIRST] Your worktree's base branch ` +
            `\`${drift.baseBranch}\` advanced by ${drift.commitsAdvanced} commit(s) (now at ` +
            `\`${shortNew}\`) since you forked. Your working tree has uncommitted changes, ` +
            `so Agent Hub did not auto-rebase. **Commit or stash your changes, then run ` +
            `\`git fetch origin && git rebase origin/${drift.baseBranch}\` before continuing** — ` +
            `your next push will otherwise be rejected.`;
          commentBody =
            `Base branch \`${drift.baseBranch}\` advanced by ${drift.commitsAdvanced} ` +
            `commit(s) on origin (now at \`${shortNew}\`). Working tree was dirty — ` +
            `auto-rebase skipped. Agent will be prompted to commit/stash and rebase manually.`;
        }
        enrichedPrompt += promptNote;

        // Best-effort card comment + UI broadcast. Failure here must not
        // block the chat turn — the prompt note still gets through.
        try {
          const cardForComment = (stmts as Stmts).getKanbanCardBySession?.get(sessionId) as
            | KanbanCardRow
            | undefined;
          if (cardForComment) {
            const author = drift.rebased ? 'Agent Hub (auto-rebase)' : 'Agent Hub';
            stmts.createKanbanCardComment.run(uuidv4(), cardForComment.id, author, commentBody);
            try {
              broadcast({ type: 'kanban_update', projectId: project.id });
            } catch {
              /* broadcast failures are non-fatal */
            }
          }
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          console.warn(
            `[chat] Failed to post base-branch-advanced comment for session ${sessionId}: ${message}`,
          );
        }
      }

      // Resolve session owner + billing creds owner before any CLI spawn
      // (cursor create-chat and the main agent child must share the same env).
      let ownerId: string | null = null;
      try {
        ownerId = getSessionOwner(sessionId);
      } catch (err) {
        const summary = (err as Error).message
          .replace(/[\r\n|]+/g, ' ')
          .trim()
          .slice(0, 200);
        const meta = JSON.stringify({
          v: 2,
          sev: 'soft',
          resolution: 'recovered',
          session: sessionId,
          tags: ['session-owner', 'spawn'],
        });
        logToolError(
          `TOOL_ERROR | ${new Date().toISOString()} | session-owner | spawn lookup | error | ${summary} | ${meta}`,
          { projectId: project.id, agentId: agent.id, sessionId },
        );
      }
      // No org-owner fallback: the session's own owner is the only identity
      // whose credentials may flow into the spawn.
      const credsOwnerId: string | null = ownerId;
      let sessionCliEnv: NodeJS.ProcessEnv;
      try {
        sessionCliEnv = resolveSessionCliSpawnEnv({
          cfg: config,
          ownerId,
          credsOwnerId,
          sessionId,
          engine,
          // The Server Agent acts as its owner: their role, their projects.
          // A dev server wizard gets a key bound to its session, the only
          // credential setup-apply accepts from an agent. So does an unattended
          // setup, which could name another session otherwise.
          userScopedApiKey:
            isHubModeActive(session!) ||
            Boolean(session!.dev_server_wizard_project_id) ||
            openUnattendedSetup(sessionId, turnHandle) !== null,
        });
      } catch (err) {
        if (err instanceof EngineAuthRequiredError) {
          // Refuse to spawn rather than borrow another identity or run a CLI
          // that would silently 401.
          saveErrorMessage(sessionId, assistantMsgId, engine, model, err.message);
          broadcast({
            type: 'error',
            messageId: assistantMsgId,
            sessionId,
            error: err.message,
          });
          // A failed turn like any other: whoever waits for its end is told.
          try {
            stmts.updateSessionLastTurnError.run(err.message, sessionId);
          } catch {}
          notifyFinalizeSessionSpawnFailed(sessionId);
          // Env-owned turns insert active_tasks before ensure/auth — clear it
          // or the session stays "busy" forever and the queue never drains.
          try {
            stmts.deleteActiveTask.run(sessionId);
          } catch {}
          recomputeSessionState(stmts, sessionId, { agentId, broadcast });
          maybeFinalizeAutoReviewSession(
            { stmts, broadcast },
            { sessionId, agentId, error: err.message },
          );
          archiveEphemeralSession({ stmts, broadcast }, { sessionId, agentId, error: err.message });
          drainQueue(sessionId);
          return;
        }
        throw err;
      }

      // Ask before commands: only Claude can route tool approvals to chat.
      // Refuse other engines instead of running them with full access.
      const askBeforeCommands = sessionAsksBeforeCommands(project as Project, session);
      const askRefusal = !askBeforeCommands
        ? null
        : !engineSupportsAskBeforeCommands(engine)
          ? askBeforeCommandsUnsupportedMessage(engine)
          : await askBeforeCommandsClaudeRefusal(getClaudeBin(), sessionCliEnv);
      if (askRefusal) {
        const errText = askRefusal;
        saveErrorMessage(sessionId, assistantMsgId, engine, model, errText);
        broadcast({ type: 'error', messageId: assistantMsgId, sessionId, error: errText });
        try {
          stmts.deleteActiveTask.run(sessionId);
        } catch {}
        recomputeSessionState(stmts, sessionId, { agentId, broadcast });
        maybeFinalizeAutoReviewSession(
          { stmts, broadcast },
          { sessionId, agentId, error: errText },
        );
        archiveEphemeralSession({ stmts, broadcast }, { sessionId, agentId, error: errText });
        drainQueue(sessionId);
        return;
      }

      if (engine === 'cursor-agent') {
        // Cursor renews its OAuth token only as a side effect of
        // `cursor-agent status` — never on `-p` / `create-chat`. Warm it here
        // so an expired-but-refreshable login self-heals instead of 401ing
        // into an engine failover (or wedging create-chat).
        await warmCursorAuthForSpawn({
          cursorBin: getCursorBin(),
          userId: credsOwnerId,
          dataDir: config.dataDir,
        });
      }

      if (engine === 'cursor-agent' && !engineSessionId) {
        try {
          engineSessionId = await createCursorChat(effectiveCwd, sessionCliEnv);
          recordConversationId(engineSessionId);
        } catch (err: unknown) {
          const errMessage = err instanceof Error ? err.message : String(err);
          console.error(errMessage);
          const errText = `Failed to create cursor chat: ${errMessage}`;
          saveErrorMessage(sessionId, assistantMsgId, engine, model, errText);
          broadcast({
            type: 'error',
            messageId: assistantMsgId,
            sessionId,
            error: errText,
          });
          try {
            stmts.deleteActiveTask.run(sessionId);
          } catch {}
          recomputeSessionState(stmts, sessionId, { agentId, broadcast });
          maybeFinalizeAutoReviewSession(
            { stmts, broadcast },
            { sessionId, agentId, error: errText },
          );
          archiveEphemeralSession({ stmts, broadcast }, { sessionId, agentId, error: errText });
          drainQueue(sessionId);
          return;
        }
      }

      // Crash-loop resume cap supersession. Placed here — at the point a fresh
      // turn is actually committed and about to spawn, PAST validation, the
      // session-busy/duplicate-send enqueue guard, auth, and cursor-chat
      // creation — so a rejected or queued send can never wipe the counter. A
      // fresh, externally-initiated turn (human message, queue drain, cron,
      // autonomous dispatch) clears the session's `resume_attempts` so a
      // human-initiated recovery turn is never blocked by a prior give-up: even
      // if the server restarts before this turn reaches a clean exit, reconcile
      // sees `resume_attempts = 0` and auto-resumes it with a full budget.
      // Automatic resumes (`_autoResume`) and in-turn ReAct continuations
      // (`_autoContinuation`) must skip the reset, or the cap could never
      // accumulate / would reset mid-resume. See reconcileOrphanedTasks +
      // MAX_RESUME_ATTEMPTS in index.ts.
      if (
        shouldResetResumeAttemptsOnTurnStart({
          isAutoResume: msg._autoResume,
          isAutoContinuation,
        })
      ) {
        try {
          stmts.resetSessionResumeAttempts.run(sessionId);
        } catch {}
      }

      try {
        stmts.insertActiveTask.run(
          sessionId,
          assistantMsgId,
          agentId,
          null,
          content,
          engine,
          model,
        );
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.error('Failed to insert active_tasks row:', message);
      }
      if (msg._autoResume) stmts.markRestartResumeStarted?.run(sessionId);
      else if (!isAutoContinuation) stmts.replaceRestartResume?.run(sessionId);
      // Turn-start signal boundary: the session is now `working`. Persist the
      // resolved state to the `sessions.state` cache and push a `session_state`
      // event so every sidebar (web + mobile) flips to the working glyph live.
      recomputeSessionState(stmts, sessionId, { agentId, broadcast });

      broadcast({
        type: 'thinking',
        messageId: assistantMsgId,
        sessionId,
        agentId: agent.id,
        agentName: agent.name,
        agentColor: agent.color ?? null,
        engine,
        model,
      });

      // Background Bash shells the previous CLI process started are unreachable
      // by now. Lead the turn content with that fact so the agent does not spend
      // the turn tailing a log nothing is writing to. Goes in the turn content,
      // not the enriched prompt: the system prompt is only re-sent on a new
      // engine session, and this failure lands mid-session on resume turns.
      //
      // Peek, don't consume: several paths below this can still fail before a
      // CLI exists (bad cwd, engine auth, spawn ENOENT). Clearing here would
      // drop the warning on the floor and the retry that finally works would
      // get no explanation. The records are cleared on the child's `spawn`
      // event instead — see below.
      const ephemeralBashNotice = buildEphemeralBackgroundBashNotice(
        peekEphemeralBackgroundBash(sessionId),
      );
      if (ephemeralBashNotice) {
        cliContent = `${ephemeralBashNotice}\n\n${cliContent}`;
      }
      // Peeked here and cleared on spawn, for the same reason as above.
      const heldShells = readHeldBackgroundShells(sessionId);
      if (heldShells.length > 0) {
        cliContent = `${buildHeldCompletionsNotice(heldShells)}\n\n${cliContent}`;
      }
      const branchNotice = takeBranchFollowNotice(sessionId);
      if (branchNotice) {
        cliContent = `${branchNotice}\n\n${cliContent}`;
      }
      const previewNotice = previewViewingNotice(sessionId);
      if (previewNotice) {
        cliContent = `${previewNotice}\n\n${cliContent}`;
      }
      const verificationNotice = await pendingVerificationNotice(sessionId, verificationDeps());
      if (verificationNotice) {
        cliContent = `${verificationNotice}\n\n${cliContent}`;
      }
      // Proactive messages land in Everything outside any turn; show the hub
      // assistant what it posted since its last turn. Marked seen on spawn.
      const proactiveContext = isHubModeActive(session!)
        ? proactiveContextForTurn(sessionId, getSessionOwner(sessionId) ?? null)
        : { notice: '', messageIds: [] };
      if (proactiveContext.notice) {
        cliContent = `${proactiveContext.notice}\n\n${cliContent}`;
      }
      const messagingPrefsContext = isHubModeActive(session!)
        ? messagingPrefsContextForTurn(sessionId, getSessionOwner(sessionId) ?? null, {
            newEngineSession: isNewEngineSession,
          })
        : { notice: '', digest: null };
      if (messagingPrefsContext.notice) {
        cliContent = `${messagingPrefsContext.notice}\n\n${cliContent}`;
      }

      const historyMessages = historyForBootstrap(priorMessages);
      const needsHistoryBootstrap = isNewEngineSession && historyMessages.length > 0;
      // A forwarded / pre-seeded session stores its context as message rows
      // before any engine session exists, so this is the only chance the CLI
      // gets to see it. Trim to fit rather than dropping the whole history.
      const bootstrap = needsHistoryBootstrap
        ? buildHistoryBootstrapPrompt(historyMessages, cliContent, SAFE_ARG_STRLEN_BYTES)
        : null;
      if (bootstrap?.truncated) {
        logArgvCapTruncation(
          'history-bootstrap',
          sessionId,
          bootstrap.originalBytes,
          SAFE_ARG_STRLEN_BYTES,
        );
      }
      const promptWithHistory: string = bootstrap ? bootstrap.prompt : cliContent;

      let imagePromptSuffix = '';
      if (turnImages.length > 0) {
        try {
          const imgPaths: string[] = [];
          // S3-backed hubs store uploads only in the artifacts bucket, never in
          // the local uploads dir. ensureLocalUpload hydrates the bytes from the
          // store on demand (and throws on a genuine miss / fetch failure) so
          // attachments are no longer silently dropped on remote deployments.
          const uploadStore = createUploadStore(config, uploadsDir);
          const imgCwd = session!.worktree_path || project.cwd;
          const imgDir = path.join(imgCwd, '.agent-hub-images');
          mkdirSync(imgDir, { recursive: true });
          for (const img of turnImages as unknown as ImageRef[]) {
            const srcPath = await ensureLocalUpload(uploadStore, uploadsDir, img.filename);
            const destPath = path.join(imgDir, img.filename);
            copyFileSync(srcPath, destPath);
            imgPaths.push(destPath);
          }
          if (imgPaths.length > 0) {
            const n = imgPaths.length;
            imagePromptSuffix =
              '\n\n[The user has attached ' +
              (n === 1 ? 'a file' : `${n} files`) +
              '. Open ' +
              (n === 1 ? 'it' : 'them') +
              ' with the Read tool at: ' +
              imgPaths.map((p) => `"${p}"`).join(', ') +
              ']';
          }
        } catch (err: unknown) {
          // Staging attachments can fail after the turn is already committed:
          // the active_tasks row is inserted and the session broadcast as
          // working at turn start (see above). A disk-full host, a guest-write
          // error, or an unreadable upload must run the same turn-failure
          // cleanup as any other pre-spawn error — otherwise the session stays
          // stuck "working" and its queue never drains.
          const errMessage = err instanceof Error ? err.message : String(err);
          console.error(`Failed to stage chat attachments: ${errMessage}`);
          const errText = `Failed to stage attachments for this turn: ${errMessage}`;
          saveErrorMessage(sessionId, assistantMsgId, engine, model, errText);
          broadcast({
            type: 'error',
            messageId: assistantMsgId,
            sessionId,
            error: errText,
          });
          try {
            stmts.deleteActiveTask.run(sessionId);
          } catch {}
          recomputeSessionState(stmts, sessionId, { agentId, broadcast });
          maybeFinalizeAutoReviewSession(
            { stmts, broadcast },
            { sessionId, agentId, error: errText },
          );
          archiveEphemeralSession({ stmts, broadcast }, { sessionId, agentId, error: errText });
          drainQueue(sessionId);
          return;
        }
      }

      // A desktop-run turn uses the prompt its cloud Hub built, not a local one.
      const hubSystemPrompt = desktopRunnerSystemPromptFor(sessionId);
      if (hubSystemPrompt !== undefined) {
        enrichedPrompt = hubSystemPrompt;
        // A Hub prompt that predates rule placeholders already carries its
        // rules; otherwise resolve them here, against this machine's checkout.
        sessionRules = null;
        await fillSessionRules(
          effectiveCwd,
          effectiveCwd !== project.cwd,
          desktopRunnerRulesFor(sessionId) ?? { personalRules: [], cardDescription: null },
        );
      }
      // The debug browser is a fact of this machine (an open Code mode
      // window), not of the Hub that built the prompt, so it is added here.
      if (await devtoolsAvailableFor(sessionId)) {
        enrichedPrompt += devtoolsPromptSection(
          isFirstMessage || !engineResumesAcrossTurns(engine),
        );
        enrichedPrompt += EDITOR_PROMPT_SECTION;
      }
      // The owner's Chrome is described only while their extension is connected.
      enrichedPrompt += await chromePromptSectionFor(
        chromeTransportFor({
          sessionId,
          ownerUserId: session!.owner_user_id ?? null,
          sessionName: session!.name ?? null,
          cloudRun: isCloudRunLocalSession(sessionId),
        }),
        sessionId,
        isFirstMessage || !engineResumesAcrossTurns(engine),
      );

      const finalPrompt = promptWithHistory + imagePromptSuffix;

      try {
        recordContextTurn(getDb(), sessionId, {
          engine,
          model: model ?? null,
          systemPrompt: enrichedPrompt,
          userTurn: finalPrompt,
          freshEngineSession: isNewEngineSession && !session!.fork_from_engine_session_id,
          // Assigned inside fillSessionRules, which TS flow analysis cannot see.
          rules: (() => {
            const r = sessionRules as SessionRules | null;
            return r ? rulesUsageFromResolved(r.resolved) : null;
          })(),
          continuation: isAutoContinuation,
        });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn('[chat] Failed to record context usage:', message);
      }

      // Codex and Muse resume with the user message only, so changed rules are
      // re-sent ahead of it (see rulesUpdateForResumedTurn).
      // Read from the prompt actually sent: for a desktop-run turn that is the
      // Hub's prompt (with the owner's rules), not the one built here. Null
      // means the prompt carries no tracked rules, so nothing is re-sent.
      const currentRulesPrompt = () => extractRulesSections(enrichedPrompt);
      // Recorded only when the engine streams its first event (it read the
      // prompt); a launch that fails or is cancelled first records nothing.
      let rulesDeliveryPending: string | null = null;
      const resumedRulesUpdate = () => {
        const rules = currentRulesPrompt();
        const cases = extractAcceptanceCaseSection(enrichedPrompt);
        return (
          (rules === null ? '' : rulesUpdateForResumedTurn(sessionId, rules)) +
          acceptanceCasesUpdateForResumedTurn(sessionId, cases)
        );
      };
      let casesDeliveryPending: string | null = null;

      const CLAUDE_BIN = getClaudeBin();
      const CURSOR_BIN = getCursorBin();
      const GEMINI_BIN = getGeminiBin();
      const CODEX_BIN = getCodexBin();
      const GROK_BIN = getGrokBin();
      const MUSE_BIN = getMuseBin?.() ?? config.museBin;

      const awsSsoEnabledForProject = projectHasAwsSsoProfiles(project);
      let projectAwsFiles: ProjectAwsFiles | undefined;
      if (awsSsoEnabledForProject) {
        try {
          projectAwsFiles = writeProjectAwsFiles(project.id, getProjectAwsSsoProfiles(project));
        } catch {
          /* mergeProjectAwsSpawnEnv logs when applying env */
        }
      }

      let args: string[];
      let bin: string;
      // Prompt content to write to the child's stdin after spawn. Used by the
      // codex-cli branch (the `-` stdin sentinel carries the whole prompt) and
      // the gemini-cli branch (stdin carries the Hub rules, which Gemini
      // prepends to the `-p` user turn). null for every other engine so the
      // spawn site can switch stdio modes without branching the handle logic.
      let stdinPrompt: string | null = null;
      // Temp-file cleanup thunk for the claude-code branch's
      // `--system-prompt-file <path>` payload. null when no temp file
      // was written. Invoked from the `proc.on('close')` handler so we
      // don't leak per-spawn tmp dirs.
      let systemPromptFileCleanup: (() => void) | null = null;
      // Extra env for engines that take Hub rules via a file path. Merged into
      // spawnEnv after it is assembled. (Currently unused — Gemini inlines its
      // Hub rules into `-p` — but kept as the seam for any future file-backed
      // engine env.)
      let extraChildEnv: Record<string, string> | null = null;
      // Codex Ask Mode on a host where Codex's read-only sandbox cannot start:
      // run without it, under the Landlock launcher. Decided per turn.
      let codexAskModeGuarded = false;
      // Set when this turn may not run here: an Ask Mode turn with no way to read files
      // read-only, or the outreach agent on an engine that keeps its tools.
      let askModeUnreadable: string | null = null;
      // A SideBar runs in its parent's checkout but owns none of it: no commit
      // reminder, no hook config written into the parent's tree.
      const sidebarTurn = isSidebarSession(session);
      const cwdIsOwnWorktree = effectiveCwd !== project.cwd && !sidebarTurn;
      // First Claude turn of a SideBar forks the parent's CLI conversation.
      const sidebarForkFrom =
        engine === 'claude-code' && sidebarTurn && isNewEngineSession
          ? session!.fork_from_engine_session_id?.trim() || null
          : null;
      // A desktop-run turn uses the access its Hub derived from the cloud
      // session's mode; the local row does not carry that mode.
      const cliAccess =
        desktopRunnerTurnAccessFor(sessionId) ??
        resolveCliWorkspaceAccess({
          session: session!,
          workflowProject: isWorkflowProject(project as Project),
          hasWorktree: cwdIsOwnWorktree,
          spikeSession: scopingSpikeSession,
        });
      const readOnlyCliSession = cliAccess.readOnly;
      const committable = shouldPinLocalCommitReminder({
        hasWorktree: cwdIsOwnWorktree,
        askMode: readOnlyCliSession,
        blockCodeMutationTools: cliAccess.blockCodeMutationTools,
      });
      // Any other engine would bring tools the Hub cannot take away.
      if (isOutreach && engine !== OUTREACH_ENGINE) askModeUnreadable = OUTREACH_ENGINE_REFUSAL;
      if (engine === 'cursor-agent') {
        // Cursor has no --system-prompt-file, no stdin, and no per-invocation
        // rules flag — rules only load from `.cursor/rules` in cwd. We write the
        // Hub rules to a collision-resistant per-session always-apply file
        // (agent-hub.session-<id>.mdc) so `-p` stays user-only and the *complete*
        // git / close-card / Hub-PR contract lives on disk where the argv cap
        // can never trim it. This happens for EVERY cwd, including shared/real
        // project dirs (a supported shape that still needs the full rules); the
        // file is git-excluded, removed on process close via
        // systemPromptFileCleanup, and — crucially — recorded in a manifest the
        // server sweeps at startup, so a crash can't leave it behind to steer
        // later unrelated Cursor sessions. We (re)write it every turn (--resume
        // included). Only a genuine write hazard (symlink / IO) falls back to
        // inlining into `-p`.
        const ruleWrite = writeCursorHubSessionRule(effectiveCwd, enrichedPrompt, sessionId);
        if (ruleWrite) {
          systemPromptFileCleanup = ruleWrite.cleanup;
        }
        const injectSystemThisTurn = isNewEngineSession || forceSystemPromptThisTurn;
        const userTurnPrompt = injectSystemThisTurn ? finalPrompt : cliContent + imagePromptSuffix;
        // Only a genuine write hazard (symlink attack / IO error) returns null;
        // then the rules must ride `-p` inline or Cursor runs without the Hub
        // contract. This path can still be trimmed by the argv cap, but it is
        // the rare last resort — the on-disk file is the normal channel.
        const rawPrompt = ruleWrite
          ? userTurnPrompt
          : buildInlineHubPrompt({ enrichedPrompt, finalPrompt: userTurnPrompt, committable });
        const capped = applyArgvPromptCap(rawPrompt);
        if (capped.truncated) {
          logArgvCapTruncation(
            'cursor-agent-user',
            sessionId,
            capped.originalBytes,
            Buffer.byteLength(rawPrompt, 'utf8'),
          );
        }
        const prompt = capped.prompt;
        args = [
          '-p',
          prompt,
          '--force',
          // Cursor's bwrap sandbox cannot start in a container without
          // unprivileged user namespaces, and every tool call dies with it.
          ...cursorSandboxArgs(config.cursorSandboxBypass),
          '--model',
          model,
          '--resume',
          engineSessionId!,
          '--output-format',
          'stream-json',
          '--stream-partial-output',
        ];
        bin = CURSOR_BIN;
      } else if (engine === 'gemini-cli') {
        // Gemini CLI flags per https://geminicli.com/docs/cli/cli-reference:
        //   -p / --prompt         prompt text (forces non-interactive mode)
        //   -m / --model          model selector (we pass through the session model)
        //   -o / --output-format  'stream-json' emits JSONL events we parse in
        //                         normalizeGemini (init / message / tool_use /
        //                         tool_result / result).
        //   --yolo                auto-approve tool calls — matches how we run
        //                         Claude Code with --permission-mode bypassPermissions.
        // Gemini does not (yet) expose a --resume flag for stateful sessions, so
        // we always inject the enriched prompt + full history on each turn. The
        // `needsHistoryBootstrap` branch earlier already concatenates prior
        // messages into `finalPrompt` when engineSessionId is null, which is
        // exactly the shape Gemini expects.
        //
        // We deliver the Hub rules on STDIN, not GEMINI_SYSTEM_MD and not the
        // head of `-p`. GEMINI_SYSTEM_MD *fully replaces* Gemini's built-in core
        // system prompt (safety, tool operation, approval, reliability) with no
        // token to restore it, and inlining the rules at the head of `-p` lets
        // the kernel argv cap trim them on an oversized turn. Gemini reads stdin
        // and prepends it to the `-p` argument, so [Hub rules on stdin] +
        // [user turn in -p] preserves the whole core prompt AND cannot truncate
        // the Hub payload (the argv cap applies to argv elements, not stdin).
        stdinPrompt = committable ? withLocalCommitReminder(enrichedPrompt) : enrichedPrompt;
        // Only the user turn (+ history bootstrap) rides `-p`; cap that argv
        // element for its own size — the Hub rules are safe on stdin.
        const capped = applyArgvPromptCap(finalPrompt);
        if (capped.truncated) {
          logArgvCapTruncation(
            'gemini-cli-user',
            sessionId,
            capped.originalBytes,
            Buffer.byteLength(finalPrompt, 'utf8'),
          );
        }
        const prompt = capped.prompt;
        args = ['-p', prompt, '--output-format', 'stream-json'];
        if (model && model !== 'auto') {
          args.push('--model', model);
        }
        const isAskMode = readOnlyCliSession;
        if (!isAskMode) {
          args.push('--yolo');
        }
        bin = GEMINI_BIN;
      } else if (engine === 'grok-cli') {
        // Grok Build CLI headless flags per https://docs.x.ai/build/cli:
        //   -p / --single <PROMPT>   one-shot headless prompt
        //   -m / --model <MODEL>     model selector (we pass the session model)
        //   --output-format streaming-json  ACP JSON-RPC events parsed in
        //                            normalizeGrok (agent_message_chunk / tool_* / result)
        //   --always-approve         auto-approve tool calls (CI/headless) — matches
        //                            Claude's bypassPermissions; omitted in Ask Mode
        //   --no-auto-update         skip background update checks in automation
        //
        // Grok does not expose a resume flag, so the enriched system prompt is
        // re-injected on every turn (see buildGrokHeadlessPrompt / the
        // non-resuming-engine gate at the buildEnrichedPrompt call). The prompt
        // rides in a single `-p` argv element, so the same kernel
        // MAX_ARG_STRLEN cap as cursor/gemini applies.
        const rawPrompt = buildGrokHeadlessPrompt({
          enrichedPrompt,
          finalPrompt,
          committable,
        });
        const capped = applyArgvPromptCap(rawPrompt);
        if (capped.truncated) {
          logArgvCapTruncation('grok-cli', sessionId, capped.originalBytes, rawPrompt.length);
        }
        const prompt = capped.prompt;
        args = ['-p', prompt, '--output-format', 'streaming-json', '--no-auto-update'];
        const grokModel = resolveGrokSpawnModel(model, config);
        if (grokModel) {
          args.push('--model', grokModel);
        }
        const isAskMode = readOnlyCliSession;
        if (!isAskMode) {
          args.push('--always-approve');
        }
        bin = GROK_BIN;
      } else if (engine === 'muse-code') {
        // Muse Code headless contract: see muse-cli.ts. `--session-id` both
        // creates the Muse session and resumes it, so a fresh engine session
        // mints its own UUID (persisted from the parser's `system` event) and
        // later turns reuse the stored id. Muse has no system-prompt flag, so
        // the Hub rules ride the first turn and Muse's session store keeps
        // them, like Codex. The prompt goes through a file, so no argv cap.
        const museSessionId = engineSessionId ?? uuidv4();
        const fullPrompt = isNewEngineSession || forceSystemPromptThisTurn;
        rulesDeliveryPending = currentRulesPrompt();
        casesDeliveryPending = extractAcceptanceCaseSection(enrichedPrompt);
        const prompt = fullPrompt
          ? buildInlineHubPrompt({ enrichedPrompt, finalPrompt, committable })
          : resumedRulesUpdate() + cliContent + imagePromptSuffix;
        const promptFile = writeSystemPromptFile(prompt, sessionId);
        systemPromptFileCleanup = promptFile.cleanup;
        args = buildMuseExecArgs({
          museSessionId,
          promptFile: promptFile.path,
          model: resolveMuseSpawnModel(model, config),
          reasoningPreset: session!.reasoning_effort,
          askMode: readOnlyCliSession,
        });
        bin = MUSE_BIN;
      } else if (engine === 'codex-cli') {
        // Codex CLI flags per https://developers.openai.com/codex/noninteractive:
        //   codex exec --json "<prompt>"                  — new turn
        //   codex exec resume <session-id> --json "..."   — continue a session
        //   codex exec resume --last --json "..."         — continue the newest recorded session
        //   --sandbox read-only|workspace-write|danger-full-access
        //   --full-auto                                   — workspace-write convenience (still prompts for escalations)
        //   --dangerously-bypass-approvals-and-sandbox — full bypass (alias `--yolo`; default on via `codexDangerBypass` / env, opt out with false)
        //   -m / --model                                  — model selector
        //   -C / --cd <dir>                               — working root
        //   --skip-git-repo-check                         — allow non-git cwds (worktrees are fine)
        //   --ephemeral                                   — don't persist session rollout files
        //
        // Codex has its own on-disk session store; we key resumes off the
        // `thread_id` captured from the `thread.started` JSONL event (see
        // `engine_session_id` tracking in stream-parser.ts + chat event hook).
        // On the first turn we pass the enriched system prompt inline (Codex has
        // no `--system-prompt` flag) and rely on `--skip-git-repo-check` so
        // fresh project cwds without a `.git` dir don't fail.
        const isAskMode = readOnlyCliSession;
        const fullPrompt = isNewEngineSession || forceSystemPromptThisTurn;
        rulesDeliveryPending = currentRulesPrompt();
        casesDeliveryPending = extractAcceptanceCaseSection(enrichedPrompt);
        const prompt = fullPrompt
          ? `${enrichedPrompt}\n\n${finalPrompt}`
          : resumedRulesUpdate() + cliContent + imagePromptSuffix;
        args = ['exec'];
        if (!isNewEngineSession && engineSessionId) {
          args.push('resume', engineSessionId);
        }
        args.push('--json', '--skip-git-repo-check');
        if (isAskMode) {
          const access = await resolveCodexAskModeAccess({
            cwd: effectiveCwd,
            setting: coerceAskModeSandboxMode(config.askModeSandboxMode),
            codexBin: CODEX_BIN,
            env: sessionCliEnv,
            log: (m) => console.warn(m),
          });
          if (access.mode === 'unusable') askModeUnreadable = access.message;
          codexAskModeGuarded = access.mode === 'guarded';
        }
        appendCodexExecSandboxFlags(args, {
          askMode: isAskMode,
          askModeGuarded: codexAskModeGuarded,
          dangerBypass: !!config.codexDangerBypass,
          awsSsoEnabled: awsSsoEnabledForProject,
          resume: !isNewEngineSession && !!engineSessionId,
        });
        if (awsSsoEnabledForProject && projectAwsFiles) {
          appendCodexAwsAccessDirs(args, {
            HOME: sessionCliEnv.HOME,
            AWS_CONFIG_FILE: projectAwsFiles.configPath,
          });
        }
        appendCodexShellEnvironmentPolicyArgs(args, sessionCliEnv);
        // Auth-mode-aware --model gating. Under ChatGPT OAuth the Codex backend
        // rejects most explicit `--model` IDs (HTTP 400 "not supported when
        // using Codex with a ChatGPT account"). shouldPassModelFlag() filters
        // the model against the ChatGPT allowlist; unsupported values get
        // dropped so Codex falls back to its built-in ChatGPT default rather
        // than 400ing the turn. API-key / unknown modes keep the prior
        // pass-through behavior.
        // Capability-gated newer models (gpt-6.1-* / gpt-6.2-*) are allowed through only
        // when the installed CLI advertises them in the spawn's codex home —
        // matching what /api/config/models offers as selectable. The helper
        // reads auth.json from that same home as well; using the process-global
        // ~/.codex here let a per-user ChatGPT session be misclassified as
        // unknown and forward a model that the backend rejected with HTTP 400.
        const codexModelSelection = resolveCodexModelSelection(model, sessionCliEnv);
        if (model && codexModelSelection.passModel) {
          args.push('--model', model);
        } else if (model) {
          console.warn(
            `[chat] Dropping --model ${model} for codex-cli session ${sessionId}: ` +
              `auth_mode=${codexModelSelection.authMode} does not accept it. Falling back to codex default.`,
          );
        }
        // Optional named profile from `~/.codex/config.toml` — when
        // operators configure `codexProfile` we forward it as `--profile <name>`
        // so Codex applies the profile's model/provider/sandbox overrides on
        // top of the flags we've already set. `config.ts` normalizes empty /
        // whitespace to null on load; the `?.trim()` guard here is belt-and-
        // braces in case a future `PATCH /api/config` path bypasses it (else
        // codex sees `--profile ""` and errors with a confusing CLI message).
        const codexProfileVal = config.codexProfile?.trim();
        if (codexProfileVal) {
          args.push('--profile', codexProfileVal);
        }
        // Reasoning effort ("thinking" level). Codex has no dedicated flag, so
        // we set it via `-c model_reasoning_effort=<level>`. The session's
        // `reasoning_effort` preset (`high` default, `pro` → xhigh) resolves to
        // the native effort; an unset/legacy column falls back to `high`. This
        // makes the effort explicit on every Codex turn rather than depending
        // on Codex's built-in default. Placed after `--profile` so an operator
        // profile can still override it if they intentionally pin a value.
        args.push(...codexReasoningArgs(session!.reasoning_effort));
        // Pass the prompt via stdin using the documented `-` sentinel.
        // Per `codex exec` docs: "If you omit the prompt argument, Codex
        // reads the prompt from stdin. Use `codex exec -` when you want
        // to force that behavior explicitly." This sidesteps the kernel
        // MAX_ARG_STRLEN cap (128 KiB) — the previous shape of pushing
        // `${enrichedPrompt}\n\n${finalPrompt}` as a single argv element
        // would `spawn E2BIG` once the combined prompt cleared that
        // threshold (which is now routine for reviewer dispatches that
        // load the full `agent-hub` skill + references).
        args.push('-');
        stdinPrompt = prompt;
        bin = CODEX_BIN;
      } else {
        const isAskMode = readOnlyCliSession;
        // Write the enriched system prompt to a temp file and pass it
        // via `--system-prompt-file` instead of `--system-prompt
        // <huge-string>`. The argv-string form trips the Linux kernel's
        // 128 KiB MAX_ARG_STRLEN cap once the enriched prompt
        // (identity + AGENTS.md + SOUL.md + MEMORY.md + skill bodies
        // including their references/*.md + wiki retrieval) gets large,
        // surfacing as `spawn E2BIG`. The file form has no such cap.
        // Cleanup is wired into the `proc.on('close')` handler below.
        const promptFile = writeSystemPromptFile(enrichedPrompt, sessionId);
        systemPromptFileCleanup = promptFile.cleanup;
        // Ask before commands: `default` mode plus a PreToolUse hook that asks
        // in chat. The settings file lives in the Hub data dir, never in the
        // user's folder.
        const askArgs = askBeforeCommandsClaudeArgs(
          askBeforeCommands
            ? writeAskBeforeCommandsSettings(config.dataDir, sessionId).settingsPath
            : null,
          isAskMode ? 'plan' : 'bypassPermissions',
        );
        args = [
          '--print',
          '--permission-mode',
          claudePermissionModeForSpawn(askArgs.permissionMode),
          ...askArgs.extraArgs,
          '--model',
          model,
          '--system-prompt-file',
          promptFile.path,
          '--output-format',
          'stream-json',
          '--include-partial-messages',
          '--verbose',
          // Agent Hub provides skills via the `<agenthub:skill>` block protocol;
          // disable Claude Code's native `Skill` tool so agents don't fall back
          // to it for skills outside the bundled list (see claude-cli-args.ts).
          ...(isOutreach ? outreachClaudeArgs() : []),
          ...disableNativeSkillToolArgs({ codeMutationTools: cliAccess.blockCodeMutationTools }),
        ];
        if (sidebarForkFrom) {
          args.push(
            ...claudeSidebarForkArgs(sidebarForkFrom, claudeNewConversationId ?? sessionId),
          );
        } else if (isNewEngineSession) {
          args.push('--session-id', claudeNewConversationId ?? sessionId);
        } else {
          args.push('--resume', engineSessionId!);
        }
        let userPrompt = finalPrompt;
        const userPromptBytes = Buffer.byteLength(userPrompt, 'utf8');
        if (userPromptBytes > SAFE_ARG_STRLEN_BYTES) {
          const capped = applyArgvPromptCap(userPrompt);
          logArgvCapTruncation(
            'claude-code-user',
            sessionId,
            capped.originalBytes,
            userPromptBytes,
          );
          userPrompt = capped.prompt;
        }
        // `--` terminates option parsing so `--disallowed-tools` (variadic) and
        // trailing flags cannot swallow the positional prompt (Claude CLI 2.x).
        args.push('--', userPrompt);
        bin = CLAUDE_BIN;
      }

      const parser = createStreamParser(engine);
      let finalText = '';
      let partialFallback = '';
      // Set when the agent asked the user for input (ask picker / credential
      // card) and then kept working; the Hub stops the CLI so nothing runs
      // until the user answers. The close handler treats that stop as a clean
      // turn end rather than a cancel.
      let haltedForUserInput = false;
      // The engine reported its final `result`: the turn finished, even if the
      // CLI was signalled afterwards.
      let turnResultSeen = false;
      // The engine opened the conversation (its `init`), so the turn began.
      let turnOpened = false;
      // The parsers lift well-formed ask fences out of the text into
      // `ask_user_question` events, so the saved text alone can't show them.
      const userInputKindsThisTurn = new Set<UserInputKind>();
      const questionsThisTurn: string[] = [];
      // Forward cards posted this turn, by id, and the ones a press would refuse.
      const postedForwards = new Map<string, number>();
      const refusedForwards: Array<{ name: string; reason: string }> = [];
      const priorForwardCorrections = msg._forwardCorrections ?? 0;
      // The check below reads the Hub's agent list as last loaded; have it
      // fresh by the time a reply posts a card.
      if (gatewayLinkFor(project)) {
        void refreshHubAgents({ getProjects }).catch(() => {});
      }
      const forwardRefusalReason = (forward: ExtractedForward): string | null => {
        try {
          // Re-read: the agent may have created its epic earlier in this turn.
          const callingSession = S.getSession.get(sessionId) as SessionRow | undefined;
          if (!callingSession) return null;
          const refusal = postedForwardRefusal(
            {
              stmts: S,
              getProjects,
              ...(isCloudRunLocalSession(sessionId)
                ? {
                    runsForHub: { sessionMode: desktopRunnerSessionModeFor(sessionId) ?? null },
                  }
                : {}),
            },
            { forward, callingSession, chatProject: project },
          );
          return refusal?.error ?? null;
        } catch (err: unknown) {
          // The press still checks; a failed check must not break the reply.
          console.warn(
            `[chat] forward card check failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
          );
          return null;
        }
      };
      /** What this turn asks of the person, counting only cards that can start. */
      const openUserInputKinds = (text: string): Set<UserInputKind> => {
        const kinds = new Set(userInputKindsThisTurn);
        for (const kind of userInputKindsInText(text)) {
          if (
            kind !== 'forward' ||
            extractForwardBlocks(text).forwards.some((f) => !forwardRefusalReason(f))
          ) {
            kinds.add(kind);
          }
        }
        return kinds;
      };
      /**
       * The agent should get another go at a refused card now. Not while a
       * question is open: that waits for the person. An accepted card needs a
       * press, not a reply, so it does not hold the correction up.
       */
      const forwardCorrectionDue = (kinds: ReadonlySet<UserInputKind>): boolean =>
        refusedForwards.length > 0 &&
        priorForwardCorrections < MAX_FORWARD_CORRECTIONS &&
        [...kinds].every((kind) => kind === 'forward');
      let errorOutput = '';
      // Accumulates error payloads that arrive on *stdout* (as JSONL for Codex /
      // Gemini) so the close handler can surface a meaningful message even when
      // stderr is empty or only contains informational noise (see
      // CODEX_STDERR_NOISE below). Examples:
      //   codex → turn.failed.error.message (HTTP 400 model-not-supported)
      //   codex → unknown `codex error: ...`
      let streamErrorMessage = '';

      if (engine === 'claude-code') {
        // Scrub a `.claude/mcp-config.json` written by the removed MCP spawn
        // path before it stops being read. Unconditional because the old
        // writer ran for every claude-code spawn, not just the worktree /
        // agent-hooks cases below.
        removeStaleMcpConfigFile(effectiveCwd);
        const isWorktree = cwdIsOwnWorktree;
        const hasAgentHooks = agent.hooks && Object.keys(agent.hooks).length > 0;
        if (!sidebarTurn && (isWorktree || hasAgentHooks)) {
          try {
            writeHooksConfig(effectiveCwd, sessionId, {
              agentHooks: agent.hooks,
              includeSystemHooks: isWorktree,
            });
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            console.warn(`[chat] Failed to write hooks config: ${message}`);
          }
        }
      }

      const spawnEnv: NodeJS.ProcessEnv = await (async () => {
        // ownerId resolved above. The lookup is reused here for per-user
        // Claude auth (below) and per-user GitHub auth (further down).
        // `credsOwnerId` is exactly `ownerId` — there is no org-owner
        // fallback; per-account engine spawns without an owner already
        // hard-failed above.

        const base = sessionCliEnv;
        // Resolve the session owner's per-user GitHub OAuth/PAT (if any).
        // We always perform the lookup so non-reviewer spawns get the
        // human-identity path; the reviewer policy in
        // `resolveGithubSpawnToken` (github-spawn-token-resolver.ts)
        // deliberately ignores this value to prevent identity leaks.
        // Best-effort: failures are observable via TOOL_ERROR but never
        // block the spawn.
        let userGhToken: string | null = null;
        try {
          if (ownerId) {
            const oauthCreds = resolveOAuthAppCredentials(config);
            userGhToken = await getActiveAccessToken(ownerId, oauthCreds);
          }
        } catch (err) {
          const summary = (err as Error).message
            .replace(/[\r\n|]+/g, ' ')
            .trim()
            .slice(0, 200);
          const meta = JSON.stringify({
            v: 2,
            sev: 'soft',
            resolution: 'recovered',
            session: sessionId,
            tags: ['per-user-github-auth', 'spawn'],
          });
          logToolError(
            `TOOL_ERROR | ${new Date().toISOString()} | per-user-github-auth | spawn lookup | error | ${summary} | ${meta}`,
            { projectId: project.id, agentId: agent.id, sessionId },
          );
        }
        // Pick the credential to inject. The policy lives in
        // `resolveGithubSpawnToken` (org-aware chain) so the reviewer /
        // non-reviewer / autonomous-dispatch behaviour stays testable in
        // isolation and chat.ts can't drift from it:
        //   - **App installation token for the repo's org (preferred)** —
        //     `ghs_…` minted via the GitHub App's private key. Bound to
        //     the org, not a human, so it does not re-introduce the
        //     autonomous-dispatch identity leak. Pre-validated against
        //     the repo with `GET /repos/:owner/:repo` so a stale
        //     installation falls through instead of poisoning the spawn.
        //     Closes the recurring "Write access to repository not
        //     granted" failures where the org owner's per-user OAuth
        //     had lost acme/<repo> access.
        //   - reviewer role → bot installation token only when the App
        //     path didn't produce one. No per-user fallback (which
        //     historically mis-attributed reviews to the org owner's
        //     human GitHub account).
        //   - non-reviewer, interactive → per-user OAuth token so
        //     `gh`/`git push` authenticate as the human at the keyboard
        //     when no App is installed for the repo.
        //   - non-reviewer, autonomous-dispatch origin → no per-user
        //     fallback. Autonomous sessions are system-spawned and
        //     attributed to the org owner; if we injected the owner's
        //     OAuth the agent could call `gh api
        //     repos/.../reviews -X POST` directly and post formal PR
        //     reviews under the human's identity, bypassing the
        //     `gh-pr.sh` wrapper guard (`AGENT_HUB_REVIEWER_LOCK`). The
        //     server-side auto-PR push (`auto-git.ts`) runs
        //     out-of-process so PR creation is unaffected. See card
        //     395e044c-… for the wrapper-bypass rationale.
        // Resolve the repo's `{owner, repo}` from the project's git
        // `origin` remote. When available, this lets the credential
        // resolver below prefer a GitHub-App installation token bound
        // to the repo's org over the session owner's personal OAuth
        // token — which is the structural fix for the recurring
        // "Write access to repository not granted" failures on
        // webhook-triggered clones of org-owned repos. A missing or
        // non-GitHub remote silently falls back to the historical
        // per-user OAuth path.
        let repoOwner: string | null = null;
        let repoName: string | null = null;
        try {
          const owner = await getRepoOwnerForCwd(project.cwd);
          if (owner) {
            repoOwner = owner.owner;
            repoName = owner.repo;
          }
        } catch {
          /* best-effort — resolver falls back to user OAuth */
        }
        const tokenToInject = await resolveGithubSpawnToken({
          role: agent.role,
          config,
          userGhToken,
          repoOwner,
          repoName,
          autonomousOrigin: msg._fromAutonomousDispatch === true,
        });
        // Universal reviewer-spawn isolation (option A in card
        // 1f9c8215-…). `applyReviewerSpawnIsolation` runs on every spawn
        // regardless of role so:
        //   1. AGENT_HUB_REVIEWER_LOCK=1 is set everywhere. The github
        //      skill's `gh-pr.sh review` subcommand is disabled outright:
        //      the reviewer is an in-session advisor that emits its verdict
        //      in session output, so Agent Hub never posts a formal review
        //      to GitHub. Without this isolation, dev/author/lead spawns
        //      were able to post formal PR reviews under the session-owner's
        //      OAuth token, mis-attributing automated reviews to the
        //      human.
        //   2. Inherited GH_TOKEN / GITHUB_TOKEN / GH_ENTERPRISE_TOKEN /
        //      GITHUB_ENTERPRISE_TOKEN vars are scrubbed from the cloned
        //      process.env. `applyGithubSpawnCredentials` below then
        //      re-installs the per-user OAuth/PAT (non-reviewer roles)
        //      or bot installation token (reviewer role) via env vars
        //      plus a process-scoped git credential helper, so
        //      `git push` / `gh pr create` continue to attribute commits
        //      to the human (intentional — only formal PR reviews are
        //      gated).
        //   3. GH_CONFIG_DIR is rerouted to an empty Hub-managed
        //      directory so `gh` cannot fall back to the host operator's
        //      `gh auth login` identity.
        applyReviewerSpawnIsolation(base, config);
        // Reviewer-role-only structural lock. Stacks
        // on top of the universal AGENT_HUB_REVIEWER_LOCK to block a
        // broader write surface (`gh pr create/merge/close/ready` and
        // `gh api` writes outside the formal-review allowlist) when the
        // agent role is `reviewer`. Defense-in-depth: even if a future
        // change accidentally leaks a token into the reviewer spawn env,
        // the credential cannot be used to forge commits or open PRs.
        applyReviewerRoleLock(base, agent.role);
        applyGithubSpawnCredentials(base, tokenToInject);
        // Hub-hosted git remotes (gitHost: 'agenthub'): register a git
        // credential helper for the Hub's own /git/<id>.git origins that
        // derefs AGENT_HUB_API_KEY (injected by buildSpawnEnv). Harmless
        // for GitHub-hosted projects — the helper only matches Hub origins.
        applyAgentHubGitSpawnCredentials(base, config);
        // AGENT_HUB_API_KEY + AGENT_HUB_DATA_DIR are now injected by
        // `buildSpawnEnv` (server/config.ts) so every spawn site —
        // heartbeat, cron, multi-agent, etc. — picks them up
        // uniformly. Only AGENT_HUB_SESSION_ID is per-session and stays
        // here.
        base.AGENT_HUB_SESSION_ID = sessionId;
        // Inject the Hub API base and project ID so spawned CLIs reach `/api`.
        // Defaults to loopback with the bound port (`getActualPort` inside the
        // resolver); deployments with remote tool hosts set AGENT_HUB_AGENT_URL /
        // AGENT_HUB_PUBLIC_URL (config `publicUrl`). See resolveAgentHubApiBaseForSpawn.
        base.AGENT_HUB_URL = resolveAgentHubApiBaseForSpawn(config);
        base.PROJECT_ID = project.id;
        if (effectiveBrowserToolsEnabled(agent as Agent, project as Project)) {
          applyScriptBrowserSpawnEnv(base, { sessionId, apiBase: base.AGENT_HUB_URL });
        }
        applyLinkedBoardSpawnEnv(base, project as Project, base.AGENT_HUB_URL);
        {
          const setup = getSessionStartupStatus(sessionId);
          if (setup && setup.status !== 'skipped') {
            base.AGENT_HUB_SESSION_SETUP_STATUS = setup.status;
            base.AGENT_HUB_SESSION_SETUP_PATH = setup.statusPath;
          }
        }
        // Active-PR awareness for the spawned process — companion to the
        // `## Active Pull Request` system-prompt block (see buildEnrichedPrompt).
        // Scripts and skills that key off env vars (e.g. a future "before you
        // run `gh pr create`" guard) can read these without re-querying the
        // kanban API. We re-look up `linkedCardForPr` here because spawn-env
        // assembly happens in its own closure further down the function and
        // doesn't see the prompt-builder closure's locals.
        try {
          const cardForEnv = (stmts as Stmts).getKanbanCardBySession?.get(sessionId) as
            | KanbanCardRow
            | undefined;
          if (cardForEnv?.pr_url) {
            base.AGENT_HUB_BRANCH_PR_URL = cardForEnv.pr_url;
            if (cardForEnv.pr_base_branch) {
              base.AGENT_HUB_BRANCH_PR_BASE = cardForEnv.pr_base_branch;
            }
          }
        } catch {
          /* non-fatal — env var simply omitted, prompt block already covers the agent */
        }
        mergeSkillCredentialSpawnEnv(base, {
          ownerId,
          agentId: agent.id,
          project,
          extraSkills: serverAgentSkills,
        });
        mergeProjectSecretsSpawnEnv(base, { projectId: project.id, sessionId });
        mergeProjectAwsSpawnEnv(base, project, {
          ...projectAwsFiles,
          ownerUserId: ownerId ?? null,
        });
        // A desktop-run worktree is not a Hub worktree: no branch guard, so the
        // user's agent may create and switch branches like in any checkout.
        const runnerWorktree = desktopRunnerWorktreeFor(sessionId);
        applySessionGitGuards(base, runnerWorktree ? null : session!.worktree_path, {
          // A folder the user opened on their own machine has no Finalize
          // path, so the direct-ship gate would only block the user's own push.
          noGuardrails:
            !!runnerWorktree ||
            sessionRunsWithoutGuardrails(project as Project, session) ||
            sessionWorksInPlace(project as Project, session),
          blockGitWrites: cliAccess.blockGitWrites,
        });
        return base;
      })();

      // Merge allowlisted caller-supplied env vars (e.g. DEV_HUB_API_KEY from
      // autonomous-dispatch for cross-hub cards). See `mergeAllowlistedExtraEnv`.
      mergeAllowlistedExtraEnv(spawnEnv, msg.extraEnv);
      if (extraChildEnv) Object.assign(spawnEnv, extraChildEnv);
      isolateCheckoutHome(spawnEnv, effectiveCwd, sessionId);

      if (process.env.AGENT_HUB_DEBUG_CLAUDE_AUTH === '1' && engine === 'claude-code') {
        console.log('[chat] claude-code spawn auth:', {
          sessionId,
          hasAnthropicApiKey: Boolean(spawnEnv.ANTHROPIC_API_KEY),
          hasClaudeOAuthToken: Boolean(spawnEnv.CLAUDE_CODE_OAUTH_TOKEN),
          cwd: effectiveCwd,
        });
      }

      const chainStartedAtMs = msg._chainStartedAtMs ?? Date.now();

      // Pre-spawn cwd guard.
      const ensureCwd = ensureSpawnCwd(effectiveCwd);
      if (ensureCwd.status === 'auto-created') {
        console.warn(`[chat] auto-created missing cwd for session ${sessionId}: ${effectiveCwd}`);
      } else if (ensureCwd.status === 'failed') {
        const errText =
          `Working directory does not exist and could not be created: ${effectiveCwd}. ` +
          `Update the project's "cwd" in Settings or create the directory. ` +
          `(${ensureCwd.reason})`;
        console.error(`[chat] ${errText}`);
        saveErrorMessage(sessionId, assistantMsgId, engine, model, errText);
        broadcast({
          type: 'error',
          messageId: assistantMsgId,
          sessionId,
          error: errText,
        });
        try {
          stmts.deleteActiveTask.run(sessionId);
        } catch {}
        recomputeSessionState(stmts, sessionId, { agentId, broadcast });
        drainQueue(sessionId);
        return;
      }

      if (askModeUnreadable) {
        console.error(`[chat] session ${sessionId}: ${askModeUnreadable}`);
        saveErrorMessage(sessionId, assistantMsgId, engine, model, askModeUnreadable);
        broadcast({
          type: 'error',
          messageId: assistantMsgId,
          sessionId,
          error: askModeUnreadable,
        });
        try {
          stmts.deleteActiveTask.run(sessionId);
        } catch {}
        recomputeSessionState(stmts, sessionId, { agentId, broadcast });
        drainQueue(sessionId);
        return;
      }

      // The installed CLI is older than this model needs: it would fail every
      // turn with a version error, so say so once and do not spawn.
      const cliVersionRefusal = await checkModelCliSupport({ engine, model, bin });
      if (cliVersionRefusal) {
        console.warn(`[chat] session ${sessionId}: ${cliVersionRefusal.message}`);
        systemPromptFileCleanup?.();
        saveErrorMessage(sessionId, assistantMsgId, engine, model, cliVersionRefusal.message);
        // A failed turn like any other: Finalize automation stays blocked, and
        // a Finalize wait on this session settles now instead of timing out.
        try {
          stmts.updateSessionLastTurnError.run(cliVersionRefusal.message, sessionId);
        } catch {}
        try {
          notifyFinalizeSessionSpawnFailed(sessionId);
        } catch (err) {
          console.warn(
            `[chat] finalize spawn-failed notify (cli version) threw for ${sessionId}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
        broadcast({
          type: 'error',
          messageId: assistantMsgId,
          sessionId,
          error: cliVersionRefusal.message,
        });
        try {
          stmts.deleteActiveTask.run(sessionId);
        } catch {}
        recomputeSessionState(stmts, sessionId, { agentId, broadcast });
        drainQueue(sessionId);
        return;
      }

      // Guarded Ask Mode: the kernel (Landlock) keeps the worktree read-only
      // because Codex's own sandbox is off.
      let childEnv = spawnEnv;
      if (codexAskModeGuarded) {
        // Rollouts come back to the real Codex home so the next turn resumes.
        let launch: Awaited<ReturnType<typeof landlockLaunch>>;
        try {
          launch = await landlockLaunch(bin, args, spawnEnv, {
            cwd: effectiveCwd,
            resumeThreadId: isNewEngineSession ? null : engineSessionId,
            keepRollouts: true,
          });
        } catch (err) {
          const errText = `Could not start the read-only Codex turn: ${err instanceof Error ? err.message : String(err)}`;
          console.error(`[chat] session ${sessionId}: ${errText}`);
          systemPromptFileCleanup?.();
          saveErrorMessage(sessionId, assistantMsgId, engine, model, errText);
          broadcast({ type: 'error', messageId: assistantMsgId, sessionId, error: errText });
          try {
            stmts.deleteActiveTask.run(sessionId);
          } catch {}
          recomputeSessionState(stmts, sessionId, { agentId, broadcast });
          drainQueue(sessionId);
          return;
        }
        bin = launch.bin;
        args = launch.args;
        childEnv = launch.env;
        const prevCleanup = systemPromptFileCleanup;
        systemPromptFileCleanup = () => {
          prevCleanup?.();
          launch.cleanup();
        };
      }

      const cliTurnStartMs = Date.now();

      type CliIo = {
        onSpawned: (cb: () => void) => void;
        onStdout: (cb: (chunk: string) => void) => void;
        onStderr: (cb: (chunk: string) => void) => void;
        onClose: (cb: (code: number | null, signal: NodeJS.Signals | null) => void) => void;
        onError: (cb: (err: Error) => void) => void;
      };

      let cliIo: CliIo;
      let activeHandle: ActiveChatProcess;
      let spawnPid: number | null = null;
      const codexDiffOptions: CodexDiffOptions = {
        worktreeRoot: session!.worktree_path || effectiveCwd,
      };

      // Open stdin as a pipe only when the engine branch staged a
      // `stdinPrompt` (codex-cli's `-` sentinel, or gemini-cli's Hub-rules
      // prefix). Every other engine leaves stdin closed so an over-eager CLI
      // never blocks on a read that will never come.
      const childStdin: 'ignore' | 'pipe' = stdinPrompt !== null ? 'pipe' : 'ignore';
      // Desktop-run turns are snapshotted by the runner host around the whole
      // turn; this covers the session's own local turns. An executor turn in a
      // multi-agent round shares the round's pair instead of taking its own.
      const multiAgentHold = msg._multiAgentTurnSnapshot
        ? await msg._multiAgentTurnSnapshot.hold(effectiveCwd)
        : null;
      const beginningSnapshot =
        msg._multiAgentTurnSnapshot || desktopRunnerSystemPromptFor(sessionId) !== undefined
          ? null
          : (beginLocalTurnSnapshot?.(sessionId, assistantMsgId, effectiveCwd) ?? null);
      const ownSnapshot = beginningSnapshot ? await beginningSnapshot : null;
      const turnSnapshot = multiAgentHold ? { end: () => multiAgentHold.release() } : ownSnapshot;
      if (stoppedBeforeLaunch()) {
        void turnSnapshot?.end();
        systemPromptFileCleanup?.();
        return;
      }
      let proc: ReturnType<typeof spawn>;
      try {
        proc = spawn(bin, args, {
          cwd: effectiveCwd,
          env: childEnv,
          stdio: [childStdin, 'pipe', 'pipe'],
          // Run as its own process-group leader so killProcessGroup(proc) reaches
          // grandchildren (bash → npm → vitest workers) on cancel/shutdown.
          detached: true,
        });
      } catch (err) {
        void turnSnapshot?.end();
        throw err;
      }
      const releaseAgentActivity = agentActivity.begin(sessionId);
      if (stdinPrompt !== null) {
        // EPIPE-safe: the child may die (quota error, cancel, timeout)
        // before draining a multi-hundred-KB prompt. See child-stdin.ts.
        endChildStdin(proc, stdinPrompt, `chat ${engine} session=${sessionId}`);
      }
      spawnPid = proc.pid ?? null;
      activeHandle = wrapHostChildProcess(proc);
      cliIo = {
        onSpawned: (cb) => {
          proc.once('spawn', cb);
        },
        onStdout: (cb) => {
          proc.stdout?.on('data', (chunk: Buffer) => cb(chunk.toString()));
        },
        onStderr: (cb) => {
          proc.stderr?.on('data', (chunk: Buffer) => cb(chunk.toString()));
        },
        onClose: (cb) => {
          // The session stays busy until the exit handler, with the ReAct
          // actions it runs, has finished.
          // The listener returns the handler's promise, as it did before, so a
          // caller holding the listener can await the whole exit handling.
          proc.on('close', (code, signal) =>
            releasingAfter(releaseAgentActivity, async () => {
              await cb(code, signal);
            })(),
          );
        },
        onError: (cb) => {
          proc.on('error', cb);
        },
      };
      trackChild(proc);
      // `spawn()` returning is not delivery: a missing or non-executable
      // binary still returns a child and reports `error` later, after this
      // function's `finally` has run. The child's own events own the
      // undelivered context from here: `spawn` confirms the CLI started with
      // it, an `error` before that puts it back for the next turn.
      const launchPendingContext = undeliveredPendingContext;
      undeliveredPendingContext = null;
      let cliStarted = false;
      cliIo.onSpawned(() => {
        cliStarted = true;
      });
      cliIo.onError(() => {
        if (!cliStarted && launchPendingContext) {
          restoreUndeliveredPendingContext(sessionId, launchPendingContext);
        }
      });

      const S = stmts;

      /** Persist + fan-out host `<agenthub:react>` browser step telemetry like stream-json events. */
      const emitBrowserActivityEvent = (evt: BrowserToolActivityEvent): void => {
        const nextSeq = ++seq;
        try {
          S.addSessionEvent.run(
            'message',
            assistantMsgId,
            nextSeq,
            evt.type,
            clampPayload(JSON.stringify(evt)),
          );
        } catch (err: unknown) {
          console.error(
            `[chat] failed to persist browser_tool_activity (${evt.actionId}):`,
            err instanceof Error ? err.message : err,
          );
        }
        broadcast(
          buildSessionEventBroadcast({
            sessionId,
            messageId: assistantMsgId,
            seq: nextSeq,
            event: evt,
          }),
        );
      };

      // The notice built above is now committed to this turn's prompt, so the
      // records it came from can go. Node emits `spawn` before any stdout data,
      // so this can never race ahead of a shell THIS turn starts. A spawn that
      // fails emits `error` instead and leaves the records for the next attempt.
      cliIo.onSpawned(() => clearEphemeralBackgroundBash(sessionId));
      if (heldShells.length > 0) {
        cliIo.onSpawned(() => {
          try {
            markHeldBackgroundShellsDelivered?.(heldShells.map((shell) => shell.id));
          } catch (err) {
            console.warn(
              `[bg-watch] marking held results delivered failed: ${(err as Error).message}`,
            );
          }
        });
      }
      if (heldQueuedMessages.length > 0) cliIo.onSpawned(markHeldDelivered);
      const prefsDigest = messagingPrefsContext.digest;
      if (prefsDigest) {
        cliIo.onSpawned(() => {
          try {
            markMessagingPrefsSeen(sessionId, prefsDigest);
          } catch (err) {
            console.warn(
              `[proactive] marking messaging prefs seen failed: ${(err as Error).message}`,
            );
          }
        });
      }
      if (proactiveContext.messageIds.length > 0) {
        cliIo.onSpawned(() => {
          try {
            markProactiveMessagesSeen(sessionId, proactiveContext.messageIds);
          } catch (err) {
            console.warn(
              `[proactive] marking prompt context seen failed: ${(err as Error).message}`,
            );
          }
        });
      }

      activeProcesses.set(sessionId, activeHandle);
      if (turnStartLockHeld) {
        releaseSessionWorktreeLock(sessionId, 'turn-start');
        turnStartLockHeld = false;
      }
      // NOTE: `sessions.last_turn_error` is intentionally NOT cleared here.
      // Clearing at spawn would reopen the Finalize automation gate while a
      // recovery turn is still in flight (a parked ready_to_push run could
      // auto-push mid-recovery). The flag clears only in the close handler,
      // after this turn has verifiably ended cleanly. See server/turn-error.ts.
      if (spawnPid) {
        try {
          S.updateActiveTaskPid.run(spawnPid, sessionId);
        } catch {}
      }

      const emitAgentPlans = createAgentPlanEmitter({
        sessionId,
        stmts: S,
        broadcast,
        log: (msg) => console.warn(msg),
      });

      // The agent asked the person for something, then kept calling tools.
      const haltForUserInput = (tool: string): void => {
        haltedForUserInput = true;
        console.info(
          `[chat] session ${sessionId}: agent asked for user input, then called ${tool}; stopping the run until the user answers`,
        );
        try {
          activeHandle.kill('SIGTERM');
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          console.warn(`[chat] awaiting-input stop failed for ${sessionId}: ${message}`);
        }
      };

      // Forward cards waiting for the Hub's answer, posted in order. `nextTool`
      // is the first tool the agent called after the card.
      let heldForwards: Promise<void> = Promise.resolve();
      const uncheckedForwards = new Set<{ nextTool: string | null }>();
      // A tool called past a card the person can press, once that is known.
      let toolPastOpenCard: string | null = null;
      let cliExited = false;
      const spend = createSpendRecorder(turnHandle.db, {
        turnId: assistantMsgId,
        projectId: (project as Project).id,
        sessionId,
        agentId: agent.id,
        engine,
        model: model || null,
      });
      const handleEvent = (incoming: StreamEvent, hubRefusal?: string | null): void => {
        if (incoming.type === 'system') turnOpened = true;
        // A Hub session run on this computer: the Hub starts its cards, so the
        // Hub is asked before one is posted.
        if (
          incoming.type === 'session_forward' &&
          !incoming.parentToolUseId &&
          hubRefusal === undefined &&
          isCloudRunLocalSession(sessionId)
        ) {
          const card = { nextTool: null as string | null };
          uncheckedForwards.add(card);
          heldForwards = heldForwards
            .then(async () => {
              const answer = await askHubForwardRefusal(project, sessionId, incoming);
              const refusal = answer === undefined ? forwardRefusalReason(incoming) : answer;
              handleEvent(incoming, refusal);
              if (!refusal) toolPastOpenCard ??= card.nextTool;
            })
            .catch((err: unknown) => {
              console.error(
                `[chat] posting a forward card failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
              );
            })
            .then(() => {
              uncheckedForwards.delete(card);
              if (uncheckedForwards.size > 0 || !toolPastOpenCard) return;
              if (cliExited || haltedForUserInput) return;
              if (!forwardCorrectionDue(userInputKindsThisTurn)) haltForUserInput(toolPastOpenCard);
            });
          return;
        }
        spend.onEvent(incoming);
        if (rulesDeliveryPending !== null && incoming.type !== 'error') {
          noteRulesDelivered(sessionId, rulesDeliveryPending);
          rulesDeliveryPending = null;
        }
        if (casesDeliveryPending !== null && incoming.type !== 'error') {
          noteAcceptanceCasesDelivered(sessionId, casesDeliveryPending);
          casesDeliveryPending = null;
        }
        if (incoming.type === 'context_usage') {
          // Subagent steps run in their own context window; only the parent's
          // count describes this session.
          if (!incoming.parentToolUseId) {
            try {
              if (incoming.contextTokens != null) {
                recordReportedContext(
                  getDb(),
                  sessionId,
                  incoming.contextTokens,
                  new Date(),
                  incoming.stepId,
                );
              }
              if (incoming.contextWindow != null) {
                recordReportedContextWindow(getDb(), sessionId, incoming.contextWindow);
              }
            } catch {
              /* best-effort bookkeeping */
            }
          }
          return;
        }
        if (!shouldPersistStreamEvent(incoming)) {
          return;
        }
        // Offload any inline base64 images (image file reads) to the uploads
        // store so the persisted + broadcast event stays under the payload cap
        // and the client can render the image from its served URL.
        // A forward card in a hub channel also carries the compact Start action.
        // One a press would refuse carries the reason, so clients disable it.
        let event: StreamEvent = incoming;
        if (incoming.type === 'tool_result' && incoming.images?.length) {
          event = offloadToolResultImages(incoming, uploadsDir);
        } else if (incoming.type === 'session_forward') {
          const refusedReason = incoming.parentToolUseId
            ? null
            : hubRefusal !== undefined
              ? hubRefusal
              : forwardRefusalReason(incoming);
          event = decorateHubForwardEvent(
            sessionId,
            refusedReason ? { ...incoming, refusedReason } : incoming,
          );
        }
        try {
          // Clamp the serialized payload to MAX_PAYLOAD_BYTES so a single
          // huge tool_result / tool_use cannot blow up the table. See
          // session-events-store.ts for the truncation envelope shape.
          S.addSessionEvent.run(
            'message',
            assistantMsgId,
            ++seq,
            event.type,
            clampPayload(JSON.stringify(event)),
          );
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          console.error('Failed to persist session_event:', message);
        }

        // A tagged event came from an inner subagent, not from the agent the
        // user is talking to. It stays in the persisted event log above (the
        // subagent card reads it), but folding it in here would splice the
        // subagent's whole report into the parent's saved reply.
        if (event.type === 'assistant_text' && !event.parentToolUseId) {
          const text =
            typeof event.text === 'string' ? event.text : JSON.stringify(event.text ?? '');
          const { next } = applyAssistantTextChunk(
            { finalText, partialFallback },
            text,
            event.partial,
            event.replacesAssistantBuffer ? { replace: true } : undefined,
          );
          finalText = next.finalText;
          partialFallback = next.partialFallback;
          try {
            S.appendActiveTaskOutput.run(finalText || partialFallback, sessionId);
          } catch {}
          emitAgentPlans(finalText || partialFallback);
        }

        if (event.type === 'system' && event.gitWorktree != null) {
          try {
            S.updateSessionGitWorktreeDetected.run(event.gitWorktree ? 1 : 0, sessionId);
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            console.warn('[chat] Failed to persist git_worktree_detected:', message);
          }
          broadcast({
            type: 'session-worktree-detected',
            sessionId,
            gitWorktree: event.gitWorktree,
          });
        }

        // Codex emits the engine-side session id inside the first `thread.started`
        // event (normalized to a `system` event by normalizeCodex). Persist it on
        // the first appearance so subsequent turns can `codex exec resume <id>`.
        if (
          (engine === 'codex-cli' || engine === 'muse-code') &&
          event.type === 'system' &&
          event.sessionId &&
          !engineSessionId
        ) {
          engineSessionId = event.sessionId;
          try {
            recordConversationId(event.sessionId);
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            console.warn('[chat] Failed to persist codex engine_session_id:', message);
          }
        }

        // Claude Code emits a `system` (subtype=init) event the moment it has
        // booted and created its on-disk JSONL. Persist `engine_session_id`
        // immediately so subsequent turns use `--resume` instead of `--session-id`.
        // Without this, if the spawn dies before any `assistant_text` arrives
        // (cancel, network blip, upstream API error), the JSONL exists on disk
        // but our DB still has `engine_session_id = NULL`. The next turn would
        // re-spawn with `--session-id <same X>` and the CLI would reject it
        // with "Session ID X is already in use." See claude-session-id-conflict.ts.
        if (
          engine === 'claude-code' &&
          event.type === 'system' &&
          event.sessionId &&
          !engineSessionId
        ) {
          engineSessionId = event.sessionId;
          try {
            recordConversationId(event.sessionId);
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            console.warn('[chat] Failed to persist claude engine_session_id:', message);
          }
        }

        if (event.type === 'checkpoint' && event.uuid) {
          S.addCheckpoint.run(sessionId, assistantMsgId, event.uuid, event.turnIndex, null);
          broadcast({
            type: 'checkpoint',
            sessionId,
            uuid: event.uuid,
            turnIndex: event.turnIndex,
            messageId: assistantMsgId,
          });
        }

        // Capture upstream engine errors that arrive on stdout so the close
        // handler can surface them. For Codex the stream-parser turns a
        // `turn.failed` JSONL event into `{type:'result', isError:true, text}`
        // and an `error` event into `{type:'unknown', text:"codex error: ..."}`.
        // Without this, the close handler only sees stderr — which for Codex
        // is usually just the "Reading additional input from stdin..." notice.
        if (isTurnCompletingEvent(event)) turnResultSeen = true;
        if (event.type === 'result' && event.isError && event.text) {
          if (!streamErrorMessage) streamErrorMessage = event.text;
        }
        if (
          event.type === 'unknown' &&
          typeof event.text === 'string' &&
          (event.text.startsWith('codex error:') || event.text.startsWith('codex item error:'))
        ) {
          if (!streamErrorMessage) streamErrorMessage = event.text;
        }

        // Progress-panel persistence: mirror progress_step events into the
        // session_progress table so reopening the session rehydrates the
        // ProgressPanel. Also broadcast a typed `session-progress` WS message
        // so the client can update without having to parse the raw session
        // event stream. Best-effort — failures don't block the chat turn.
        if (event.type === 'progress_step') {
          try {
            if (event.status === 'started') {
              S.addSessionProgress.run(
                sessionId,
                assistantMsgId,
                event.step,
                'started',
                event.startedAt,
                null,
                event.detail ?? null,
              );
            } else {
              // `completed` / `failed` — close the most recent open row for
              // (session_id, step). If no matching row exists (e.g. agent
              // skipped the `started` marker), insert a one-shot row so the
              // panel still shows the outcome.
              const finishedAt = event.finishedAt ?? event.startedAt;
              const info = S.completeSessionProgress.run(
                event.status,
                finishedAt,
                event.detail ?? null,
                sessionId,
                event.step,
              );
              if ((info as { changes?: number }).changes === 0) {
                S.addSessionProgress.run(
                  sessionId,
                  assistantMsgId,
                  event.step,
                  event.status,
                  event.startedAt,
                  finishedAt,
                  event.detail ?? null,
                );
              }
            }
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            console.warn('[chat] Failed to persist session_progress:', message);
          }
          broadcast({
            type: 'session-progress',
            sessionId,
            messageId: assistantMsgId,
            step: event.step,
            status: event.status,
            startedAt: event.startedAt,
            finishedAt: event.finishedAt ?? null,
            detail: event.detail ?? null,
          });
        }

        if (event.type === 'ask_user_question' && !event.parentToolUseId) {
          userInputKindsThisTurn.add('ask');
          questionsThisTurn.push(...event.questions.map((q) => q.question));
        }
        if (event.type === 'session_forward' && !event.parentToolUseId) {
          postedForwards.set(event.forwardId, (postedForwards.get(event.forwardId) ?? 0) + 1);
          if (event.refusedReason) {
            refusedForwards.push({ name: event.name, reason: event.refusedReason });
          } else {
            userInputKindsThisTurn.add('forward');
          }
        }

        if (event.type === 'tool_use' && !event.parentToolUseId && !haltedForUserInput) {
          const openKinds = openUserInputKinds(finalText || partialFallback);
          for (const card of uncheckedForwards) card.nextTool ??= event.tool;
          if (uncheckedForwards.size > 0 && [...openKinds].every((kind) => kind === 'forward')) {
            // Whether to stop depends on the Hub's answers; settled when they are in.
            if (openKinds.size > 0) toolPastOpenCard ??= event.tool;
          } else if (openKinds.size > 0 && !forwardCorrectionDue(openKinds)) {
            haltForUserInput(event.tool);
          }
        }

        if (event.type === 'tool_use' && typeof event.tool === 'string') {
          const toolInput = (event.input as Record<string, unknown>) || {};
          // Native background Bash shells become unreachable when this CLI
          // process exits. Track the outstanding ones so the next turn is told
          // rather than left polling a dead handle, and watch BashOutput /
          // KillShell so a shell the agent already resolved is dropped instead
          // of warned about — see ephemeral-background-bash.ts.
          if (isBackgroundBashToolUse(event.tool, toolInput)) {
            recordEphemeralBackgroundBash(sessionId, event.id, toolInput);
          } else if (event.tool === 'BashOutput') {
            noteBashOutputToolUse(sessionId, event.id, toolInput);
          } else if (event.tool === 'KillShell') {
            noteKillShellToolUse(sessionId, toolInput);
          }
          handleMutatingToolUseForCodeChange(sessionId, event.tool, toolInput, {
            stmts: S,
            broadcast,
            project,
            worktreePath: effectiveCwd,
            getDevServerRuntime,
          });
          noteMutatingToolUse(
            sessionId,
            typeof event.id === 'string' ? event.id : undefined,
            event.tool,
            toolInput,
          );
          notePreviewWatchToolUse(
            sessionId,
            typeof event.id === 'string' ? event.id : undefined,
            event.tool,
            toolInput,
          );
        }

        if (event.type === 'tool_result' && typeof event.toolUseId === 'string') {
          // Rename-style shell writes (sed -i, mv) can slip past the preview
          // dev server's watcher; re-touch what the command changed.
          notePreviewWatchToolResult(sessionId, event.toolUseId, {
            broadcast,
            worktreePath: effectiveCwd,
            getDevServerRuntime,
          });
          refreshPreviewAfterMutatingToolResult(
            sessionId,
            event.toolUseId,
            event.isError === true,
            {
              stmts: S,
              broadcast,
              project,
              worktreePath: effectiveCwd,
              getDevServerRuntime,
            },
          );
          // Resolves a background launch's shell handle, and retires a shell
          // whose BashOutput poll came back with a terminal status.
          noteEphemeralBackgroundBashToolResult(
            sessionId,
            event.toolUseId,
            typeof event.output === 'string' ? event.output : '',
            event.isError === true,
          );
        }

        broadcast(buildSessionEventBroadcast({ sessionId, messageId: assistantMsgId, seq, event }));

        if (event.type === 'assistant_text') {
          const chunkText =
            typeof event.text === 'string' ? event.text : JSON.stringify(event.text ?? '');
          broadcast({
            type: 'stream',
            messageId: assistantMsgId,
            sessionId,
            agentId: agent.id,
            agentName: agent.name,
            agentColor: agent.color ?? null,
            chunk: chunkText,
            content: finalText || partialFallback,
            engine,
            model,
          });
        }
      };

      // Tracks whether proc.on('error') fired before 'close'. When spawn fails
      // (e.g. ENOENT because the configured bin path doesn't exist), Node emits
      // 'error' first with a useful message, then 'close' with code=-2 (-errno
      // for ENOENT). Without this flag the close handler overwrites the useful
      // "Failed to spawn codex: spawn /usr/local/bin/codex ENOENT" error with
      // the cryptic "codex-cli exited with code -2".
      let spawnErrored = false;
      const codexEventHandler =
        engine === 'codex-cli'
          ? createCodexFileChangeEventHandler(effectiveCwd, handleEvent, codexDiffOptions)
          : null;

      /**
       * Post the cards that reached the reply only as text (a run cut off
       * before its final frame), so they are checked like any other.
       */
      function postTextForwards(text: string): void {
        const seen = new Map<string, number>();
        for (const forward of extractForwardBlocks(text).forwards) {
          const occurrence = (seen.get(forward.forwardId) ?? 0) + 1;
          seen.set(forward.forwardId, occurrence);
          if ((postedForwards.get(forward.forwardId) ?? 0) < occurrence) {
            handleEvent(forwardEvent(forward));
          }
        }
      }

      function handleParsedEvents(events: StreamEvent[]): void {
        if (codexEventHandler) codexEventHandler.enqueue(events);
        else for (const event of events) handleEvent(event);
      }

      cliIo.onStdout((chunk: string) => {
        handleParsedEvents(parser.feed(Buffer.from(chunk)));
      });

      cliIo.onStderr((chunk: string) => {
        errorOutput += chunk;
      });

      const closeAdmission = releaseProjectTurn?.retain() ?? null;
      interactionAdmission = closeAdmission;
      const onTurnClose = async (code: number | null, signal: NodeJS.Signals | null) => {
        cliExited = true;
        handleParsedEvents(parser.flush());
        await codexEventHandler?.drain();
        spend.finish();
        await heldForwards;
        postTextForwards(finalText || partialFallback);
        await heldForwards;
        // Every way the CLI stops (done, error, cancel, replaced, failed spawn)
        // closes it, so the end snapshot lands here, before the turn is reported over.
        await turnSnapshot?.end();
        const stillCurrent = activeProcesses.get(sessionId) === activeHandle;
        if (stillCurrent) {
          activeProcesses.delete(sessionId);
        }
        // Best-effort cleanup of the per-spawn system-prompt temp file
        // (claude-code only — see writeSystemPromptFile in
        // spawn-prompt-payload.ts). Failures are swallowed inside
        // cleanup();
        if (systemPromptFileCleanup) {
          systemPromptFileCleanup();
          systemPromptFileCleanup = null;
        }
        if (!stillCurrent) {
          // Another spawn replaced this handle. Do not
          // delete the new turn's active_task, broadcast interrupted, or drain.
          // Termination markers are session-scoped and belong to the current
          // turn, so a stale callback must leave them for that turn's close.
          // This turn's own row still goes: if nothing replaced it, it would
          // otherwise pin the session at `working` and get auto-resumed on
          // the next Hub restart.
          clearOwnActiveTaskAfterDisplacedClose(S, sessionId, assistantMsgId, {
            agentId: agent.id,
            broadcast,
          });
          return;
        }
        settleActiveTaskOnClose(S, sessionId, turnResultSeen);

        // If spawn already failed with ENOENT/EACCES/etc, the 'error' listener
        // has already saved a clearer message. Bail out before we clobber it.
        if (spawnErrored) {
          // A Stop recorded against this turn ends with it; it must not label
          // a later turn's termination.
          consumeSessionTermination(sessionId);
          // A spawn failure is an errored turn: keep the Finalize automation
          // gate closed (fail-closed) until some later turn closes cleanly.
          try {
            S.updateSessionLastTurnError.run(`${engine} failed to spawn`, sessionId);
          } catch {}
          emitReactLoopStep(broadcast, {
            sessionId,
            messageId: assistantMsgId,
            stepId: `${assistantMsgId}:cli`,
            phase: 'cli_turn',
            tool: engine,
            exitCode: -1,
            durationMs: Date.now() - cliTurnStartMs,
            continuationDepth,
            chainElapsedMs: Date.now() - chainStartedAtMs,
            detail: 'spawn_errored',
          });
          try {
            notifyFinalizeSessionSpawnFailed(sessionId);
          } catch (err) {
            console.warn(
              `[chat] finalize spawn-failed notify threw for ${sessionId}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
          drainQueue(sessionId);
          return;
        }

        const cliDurationMs = Date.now() - cliTurnStartMs;
        emitReactLoopStep(broadcast, {
          sessionId,
          messageId: assistantMsgId,
          stepId: `${assistantMsgId}:cli`,
          phase: 'cli_turn',
          tool: engine,
          exitCode: code === null ? -1 : code,
          durationMs: cliDurationMs,
          continuationDepth,
          chainElapsedMs: Date.now() - chainStartedAtMs,
          detail: isAutoContinuation ? 'auto_continuation' : 'user_turn',
        });

        // The CLI's "this model needs a newer CLI" error: replace it with one
        // clear message and take the error branch below, so it is not stored
        // as the turn's reply (the CLI prefixes it with "Prompt is too long").
        // Only the CLI's error channels count: a reply that quotes the error
        // (someone asked what it means) is a successful turn.
        const cliVersionMessage = explainCliVersionError({
          engine,
          model,
          bin,
          errorText: streamErrorMessage || (code !== 0 && code !== null ? errorOutput : ''),
        });
        const assembled = cliVersionMessage ? '' : (finalText || partialFallback).trim();

        let termination = resolveChatTerminationOnClose(sessionId, code, signal, {
          turnCompleted: turnResultSeen,
        });
        // Our own awaiting-input stop is recorded as no reason (`unknown_signal`).
        // A real Stop / interrupt that raced it keeps its recorded reason and
        // still takes the cancel path.
        if (haltedForUserInput && (!termination || termination.reason === 'unknown_signal')) {
          termination = null;
          code = 0;
          signal = null;
          persistCloseCardGateSystemMessage(sessionId, USER_INPUT_HALT_NOTICE, {
            kind: 'awaiting_user_input_halt',
          });
        }
        if (termination) {
          console.info(
            formatChatExitLog({
              engine,
              sessionId,
              code,
              signal,
              reason: termination.reason,
            }),
          );
          appendRunCancelledSystemMessage({ stmts: S, broadcast }, sessionId, termination.reason);
          // This line explains the stop; drop the chain's copy of the reason.
          takeReactChainCancelNotice(sessionId);
        }

        if (termination) {
          finalizeChatRunAfterTermination({
            stmts: S,
            broadcast,
            sessionId,
            assistantMsgId,
            engine,
            model,
            agentId: agent.id,
            agentName: agent.name,
            agentColor: agent.color ?? null,
            assembled,
          });
          // A Finalize fix-dispatch / rebase-conflict wait blocks on a turn-end
          // signal for this session. A terminated turn never reaches the
          // success `notifyFinalizeSessionTurnEnd` below, so without this the
          // wait hangs until the ~60-min active-time budget (no stall watchdog
          // under the automation-driven `agent_block` trigger). Signal
          // spawn-failed so the orchestrator settles the run promptly instead.
          // No-op unless a Finalize wait subscriber is registered for the id.
          //
          // Except on server shutdown: settling here would write the run as a
          // terminal `dispatch_failure` in the last moments of the process, and
          // boot recovery only re-triggers runs still in flight. Leaving the
          // wait open lets the restarted Hub sweep and re-run it.
          try {
            if (!shouldNotifyFinalizeOfTermination(termination.reason)) {
              console.info(
                `[chat] finalize wait for ${sessionId} left open for boot recovery (${termination.reason})`,
              );
            } else {
              notifyFinalizeSessionSpawnFailed(sessionId, {
                terminationReason: termination.reason,
              });
            }
          } catch (err) {
            console.warn(
              `[chat] finalize spawn-failed notify (termination) threw for ${sessionId}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
          // The `active_tasks` row is gone (deleted at the top of this handler),
          // so the session is no longer `working`. Without this the cached
          // `sessions.state` and the sidebar glyph stay stuck until a refetch.
          recomputeSessionState(stmts, sessionId, { agentId, broadcast });
          // Stopped or interrupted: the turn ends here, and so does any trace
          // or coverage run it started.
          void endDevtoolsTurn(sessionId, getDevtoolsContext());
          drainQueue(sessionId);
          return;
        }

        // The CLI can also die with exit code 0, mid-output: without the final
        // `result` every engine sends when it is done. A turn that waits for the
        // person's answer needs none.
        const cutOff =
          code === 0 &&
          !turnResultSeen &&
          !streamErrorMessage &&
          !haltedForUserInput &&
          openUserInputKinds(assembled).size === 0 &&
          (turnOpened || (!assembled && errorOutput.trim() !== ''));

        if ((!assembled && (code !== 0 || cutOff)) || cliVersionMessage) {
          // Node reports `-errno` on the close event when spawn fails without
          // an 'error' listener firing first (rare, but guards against edge
          // cases). -2 = ENOENT, -13 = EACCES. Produce a message that points
          // at the actual bin path + the config key to edit, rather than the
          // cryptic "codex-cli exited with code -2".
          //
          // pickProcessErrorMessage strips known stderr noise (e.g. Codex's
          // "Reading additional input from stdin..." line) and falls back to
          // streamErrorMessage (real upstream errors captured from stdout
          // JSONL) before the generic exit-code message.
          let errorMsg = pickProcessErrorMessage({
            stderr: errorOutput,
            streamErrorMessage,
            engine,
            exitCode: code,
          });
          if (cliVersionMessage) {
            errorMsg = cliVersionMessage;
          } else if (cutOff) {
            errorMsg = describeCutOffTurn(engine, errorOutput);
          } else if (code === -2 || code === -13) {
            const configKey =
              engine === 'cursor-agent'
                ? 'cursorBin'
                : engine === 'gemini-cli'
                  ? 'geminiBin'
                  : engine === 'codex-cli'
                    ? 'codexBin'
                    : engine === 'grok-cli'
                      ? 'grokBin'
                      : engine === 'muse-code'
                        ? 'museBin'
                        : 'claudeBin';
            const reason = code === -2 ? 'not found (ENOENT)' : 'not executable (EACCES)';
            errorMsg =
              `${engine} binary ${reason} at ${bin}. ` +
              `Update ${configKey} in Settings (or ~/.agent-hub/data/config.json) to the correct path.`;
          }

          // Self-heal "Session ID X is already in use" — the session's on-disk
          // JSONL exists but our DB never recorded `engine_session_id` (e.g. the
          // first turn died before any assistant_text). Persist the id so the
          // next retry uses `--resume`, and rewrite the surfaced error to point
          // the user at a retry instead of the cryptic CLI line.
          if (engine === 'claude-code' && isNewEngineSession && !engineSessionId) {
            const conflict =
              detectSessionIdInUseError(errorOutput) ||
              detectSessionIdInUseError(streamErrorMessage) ||
              detectSessionIdInUseError(errorMsg);
            if (conflict) {
              engineSessionId = conflict.sessionId;
              try {
                recordConversationId(conflict.sessionId);
              } catch (err: unknown) {
                const message = err instanceof Error ? err.message : String(err);
                console.warn(
                  '[chat] Failed to persist claude engine_session_id during recovery:',
                  message,
                );
              }
              errorMsg = buildSessionIdInUseRecoveryMessage(conflict.sessionId);
            }
          }

          // SideBar fork could not find the parent's conversation (it ran in a
          // different cwd/HOME, or its JSONL is gone). Drop the fork and retry
          // once with the parent's transcript as a seed instead.
          if (sidebarForkFrom) {
            const missing =
              detectNoConversationFoundError(errorOutput) ||
              detectNoConversationFoundError(streamErrorMessage) ||
              detectNoConversationFoundError(errorMsg);
            if (missing && (msg._noConversationRetry ?? 0) < 1) {
              try {
                S.clearSessionForkSource.run(sessionId);
                const parentId = session!.sidebar_parent_id!;
                S.updateSessionPendingSkillContext.run(
                  buildSidebarSeedContext(S.getMessages.all(parentId) as MessageRow[], {
                    agentName: agent.name,
                  }),
                  sessionId,
                );
              } catch (err: unknown) {
                const message = err instanceof Error ? err.message : String(err);
                console.warn('[chat] SideBar fork fallback failed to seed transcript:', message);
              }
              console.warn(
                `[chat] SideBar fork of ${sidebarForkFrom} not found for session ${sessionId}; retrying with transcript seed`,
              );
              scheduleContinuation(0, (resume) => {
                void resume({
                  ...msg,
                  _noConversationRetry: 1,
                  _spawnCwd: effectiveCwd,
                  // Same question, already stored: do not store or replay it twice.
                  _skipUserMessagePersist: true,
                  ...(redriveUserMsgId ? { _persistedUserMsgId: redriveUserMsgId } : {}),
                } as InternalChatMessage).catch((err: unknown) => {
                  const message = err instanceof Error ? err.message : String(err);
                  console.error('[chat] SideBar fork fallback retry failed:', message);
                  drainQueue(sessionId);
                });
              });
              return;
            }
          }

          // Self-heal "No conversation found with session ID" — usually a cwd
          // mismatch between turns (worktree vs project checkout) or a resume
          // attempt before Claude finished writing the JSONL. Clear the engine
          // link so the next turn uses `--session-id` + transcript bootstrap.
          if (engine === 'claude-code' && !isNewEngineSession && !cliVersionMessage) {
            const missing =
              detectNoConversationFoundError(errorOutput) ||
              detectNoConversationFoundError(streamErrorMessage) ||
              detectNoConversationFoundError(errorMsg);
            if (missing) {
              try {
                S.updateSessionEngineSessionId.run(null, sessionId);
              } catch (err: unknown) {
                const message = err instanceof Error ? err.message : String(err);
                console.warn(
                  '[chat] Failed to clear claude engine_session_id during no-conversation recovery:',
                  message,
                );
              }
              const noConvRetries = msg._noConversationRetry ?? 0;
              if (noConvRetries < 1) {
                console.warn(
                  `[chat] No conversation for resume on session ${sessionId} (${isAutoContinuation ? 'auto-continuation' : 'user turn'}); ` +
                    `retrying once with --session-id (cwd=${effectiveCwd})`,
                );
                scheduleContinuation(0, (resume) => {
                  void resume({
                    ...msg,
                    _noConversationRetry: noConvRetries + 1,
                    _spawnCwd: effectiveCwd,
                    // Same question, already stored: do not store or replay it twice.
                    _skipUserMessagePersist: true,
                    ...(redriveUserMsgId ? { _persistedUserMsgId: redriveUserMsgId } : {}),
                  } as InternalChatMessage).catch((err: unknown) => {
                    const message = err instanceof Error ? err.message : String(err);
                    console.error('[auto-continuation] No-conversation retry failed:', message);
                    drainQueue(sessionId);
                  });
                });
                return;
              }
              errorMsg = buildNoConversationFoundRecoveryMessage(missing.sessionId);
            }
          }

          // Record the errored turn on the session — Finalize automation
          // (auto-start/auto-push) is blocked while this flag is set, so an
          // autonomous session can never ship a half-finished turn. Cleared
          // at the next spawn (including the retry below).
          try {
            S.updateSessionLastTurnError.run(errorMsg, sessionId);
          } catch {}

          // Transient upstream failure (socket drop, 5xx/overloaded, rate
          // limit, timeout): retry the SAME message after a short backoff
          // instead of stranding the session on an error. Claude resumes via
          // `--resume <engine_session_id>` so no context is lost.
          {
            const transientRetries = msg._transientErrorRetry ?? 0;
            // A CLI too old for the model fails the same way on a retry, and
            // another engine would not run this model either. The rewritten
            // message no longer reads as a version error to the classifiers,
            // so decide here rather than from its text.
            const retryPlan = cliVersionMessage
              ? { retry: false, delayMs: 0 }
              : planTransientErrorRetry(transientRetries, errorMsg);
            if (retryPlan.retry) {
              const attempt = transientRetries + 1;
              console.warn(
                `[chat] Transient engine error on session ${sessionId} (attempt ${attempt}); ` +
                  `retrying in ${retryPlan.delayMs}ms: ${errorMsg.slice(0, 200)}`,
              );
              persistCloseCardGateSystemMessage(
                sessionId,
                buildTransientRetryNotice(errorMsg, attempt, retryPlan.delayMs),
                { kind: 'turn_error_retry', attempt, errorText: errorMsg.slice(0, 500) },
              );
              scheduleContinuation(retryPlan.delayMs, (resume) => {
                void resume({
                  ...msg,
                  _transientErrorRetry: attempt,
                  _spawnCwd: effectiveCwd,
                  // Re-driving the ORIGINAL message is right here (this branch
                  // is `!assembled` — the engine produced nothing, so there is
                  // no partial work to resume and the user's request still
                  // needs running). But handleChat persists a user message for
                  // every non-continuation turn, so without this flag the
                  // retry writes the user's text into the transcript a second
                  // time and re-broadcasts it.
                  _skipUserMessagePersist: true,
                  ...(redriveUserMsgId ? { _persistedUserMsgId: redriveUserMsgId } : {}),
                } as InternalChatMessage).catch((err: unknown) => {
                  const message = err instanceof Error ? err.message : String(err);
                  console.error('[turn-error-retry] Retry dispatch failed:', message);
                  notifyFinalizeSessionSpawnFailed(sessionId);
                  drainQueue(sessionId);
                });
              });
              return;
            }

            // Same-engine retry can't help (quota window closed, credentials
            // rejected, or the retry budget is spent). Move the session to the
            // next authenticated engine in its chain and re-drive the turn —
            // no user intervention, with a transcript notice naming the swap.
            const failover = cliVersionMessage
              ? null
              : await attemptSessionEngineFailover({
                  sessionId,
                  agentId: agent?.id ?? null,
                  agentModel: (agent as AgentWithModel | undefined)?.model ?? null,
                  currentEngine: engine,
                  currentModel: model,
                  errorText: errorMsg,
                  projectMode: getProjectMode(project as Project),
                  transientRetries,
                  triedEngines: msg._engineFailoverTried ?? [],
                });
            if (failover?.kind === 'switched') {
              scheduleContinuation(0, (resume) => {
                void resume({
                  ...msg,
                  // The new engine gets its own transient-retry budget.
                  _transientErrorRetry: 0,
                  _engineFailoverTried: failover.tried,
                  _spawnCwd: effectiveCwd,
                  // This branch is `!assembled`: the dead engine produced no
                  // output, so the replacement must run the user's ORIGINAL
                  // request — a "resume your interrupted work" continuation
                  // (what the turnEndError path below sends) would strand the
                  // actual ask, since there is no partial work and the new
                  // engine has no context. Re-sending the same content means
                  // suppressing the duplicate user-message persist/broadcast
                  // that handleChat performs for every non-continuation turn.
                  _skipUserMessagePersist: true,
                  ...(redriveUserMsgId ? { _persistedUserMsgId: redriveUserMsgId } : {}),
                } as InternalChatMessage).catch((err: unknown) => {
                  const message = err instanceof Error ? err.message : String(err);
                  console.error('[engine-failover] Failover dispatch failed:', message);
                  notifyFinalizeSessionSpawnFailed(sessionId);
                  drainQueue(sessionId);
                });
              });
              return;
            }

            if (transientRetries > 0 && !cliVersionMessage && !failover) {
              // Retries exhausted — make the give-up explicit in the
              // transcript (the ⚠️ Error message below carries the error
              // itself; this explains why no further retry happens and that
              // Finalize automation stays paused).
              persistCloseCardGateSystemMessage(
                sessionId,
                buildTurnErrorHaltNotice(errorMsg, transientRetries),
                { kind: 'turn_error_halt', retries: transientRetries },
              );
            }
          }

          if (!termination) {
            console.error(
              formatChatExitLog({
                engine,
                sessionId,
                code,
                signal,
                reason: null,
              }),
            );
          }
          console.error(`  bin: ${bin}`);
          console.error(`  cwd: ${effectiveCwd}`);
          console.error(`  args: ${JSON.stringify(args)}`);
          if (errorOutput.trim()) console.error(`  stderr:\n${errorOutput.trim()}`);
          else console.error('  stderr: <empty>');
          try {
            S.addSessionEvent.run(
              'message',
              assistantMsgId,
              ++seq,
              'error',
              JSON.stringify({ type: 'error', message: errorMsg }),
            );
          } catch {}
          saveErrorMessage(sessionId, assistantMsgId, engine, model, errorMsg);
          broadcast({
            type: 'error',
            messageId: assistantMsgId,
            sessionId,
            error: errorMsg,
          });
          try {
            const bgTask = S.getBackgroundTaskBySession.get(sessionId) as
              | BackgroundTaskRow
              | undefined;
            if (bgTask && bgTask.status === 'running') {
              S.updateBackgroundTaskStatus.run('error', bgTask.id);
              broadcast({
                type: 'task_complete',
                taskId: bgTask.id,
                sessionId,
                agentId,
                status: 'error',
              });
            }
          } catch {}
          try {
            const np = (S as Stmts).getNoteProcessingBySession?.get(sessionId) as
              | NoteProcessingRow
              | undefined;
            if (np && (np.status === 'pending' || np.status === 'running')) {
              S.updateNoteProcessing.run('error', JSON.stringify({ error: errorMsg }), np.id);
            }
          } catch {}
          maybeFinalizeAutoReviewSession(
            { stmts: S, broadcast },
            { sessionId, agentId, error: errorMsg },
          );
          archiveEphemeralSession({ stmts: S, broadcast }, { sessionId, agentId, error: errorMsg });
          // Terminal errored close (non-transient exit, no output, no failover
          // left). A Finalize fix-dispatch / rebase-conflict wait for this
          // session blocks on a turn-end signal and this branch never reaches
          // the success `notifyFinalizeSessionTurnEnd` below. Non-resuming
          // engines (grok-cli, gemini-cli) re-send the full first-message
          // prompt every turn, so an empty errored exit is their common failure
          // mode — and under the automation-driven `agent_block` trigger the
          // stall watchdog is disabled, so the wait would otherwise hang until
          // the ~60-min budget. Signal spawn-failed to settle the run promptly.
          // No-op unless a Finalize wait subscriber is registered for the id.
          try {
            notifyFinalizeSessionSpawnFailed(sessionId, {
              engineError: describeEngineError(errorMsg, engine),
            });
          } catch (err) {
            console.warn(
              `[chat] finalize spawn-failed notify (errored close) threw for ${sessionId}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
          // The turn ended with an error: its trace or coverage run ends too.
          void endDevtoolsTurn(sessionId, getDevtoolsContext());
          drainQueue(sessionId);
          return;
        }

        // Turn ended WITH output but ALSO with an upstream error — e.g. text
        // streamed for a while, then "API Error: The socket connection was
        // closed unexpectedly" arrived as an `isError` result event and the
        // CLI exited non-zero. Historically this fell through to the success
        // path, so autonomous sessions auto-started Finalize on a
        // half-finished worktree. The partial message is still persisted
        // below (it's real context, and the engine session holds it for
        // `--resume`), but the session is flagged: Finalize automation is
        // blocked until a clean turn, and transient errors auto-retry via a
        // continuation at the tail of this handler.
        const turnEndError = resolveTurnEndError({
          exitCode: code,
          signal,
          streamErrorMessage: cutOff ? describeCutOffTurn(engine, errorOutput) : streamErrorMessage,
          engine,
        });
        if (turnEndError) {
          try {
            S.updateSessionLastTurnError.run(turnEndError.errorText, sessionId);
          } catch {}
          console.warn(
            `[chat] Turn for session ${sessionId} ended with output but errored ` +
              `(code=${code}, signal=${signal ?? 'none'}): ${turnEndError.errorText.slice(0, 200)}`,
          );
        } else {
          // Clean close — the ONLY place the turn-error gate reopens. A
          // recovery turn that is merely in flight keeps the flag set (it was
          // written by the errored close that scheduled it), so Finalize
          // automation stays blocked until this verifiably clean exit.
          try {
            S.updateSessionLastTurnError.run(null, sessionId);
          } catch {}

          // A clean turn on this engine proves its quota/credentials recovered,
          // so drop it from the cross-turn failover skip-list. Keeps the map
          // from permanently blacklisting an engine whose window has reset.
          try {
            const row = S.getSession.get(sessionId) as SessionRow | undefined;
            const map = parseExhaustedEngines(row?.failover_exhausted_engines ?? null);
            const cleared = clearExhaustedEngine(map, engine);
            if (cleared !== map) {
              S.updateSessionFailoverExhausted.run(serializeExhaustedEngines(cleared), sessionId);
            }
          } catch {}
        }

        const rawFinalContent = assembled || stripStderrNoise(errorOutput) || EMPTY_REPLY;
        let finalContent = rawFinalContent;
        const closeCardDetection = detectCloseCardBlock(rawFinalContent);
        const closeTask = closeCardDetection.task;
        // `<agenthub:preview>` block — request a per-session worktree
        // preview. Detected here alongside the other action blocks so the
        // post-stream hook below can dispatch boot + screenshot async.
        const previewDetection = detectPreviewBlock(rawFinalContent);
        // The agent handed control to the human. No host-scheduled turn
        // (ReAct hop, error retry, shell recovery) may run before they answer.
        // Every card in the text has been posted by now, checked.
        for (const kind of userInputKindsInText(rawFinalContent)) {
          if (kind !== 'forward') userInputKindsThisTurn.add(kind);
        }
        let awaitingUserInput = haltedForUserInput || userInputKindsThisTurn.size > 0;
        const correctForwards = !haltedForUserInput && forwardCorrectionDue(userInputKindsThisTurn);
        // The events hold every card. Text left in the reply would read as an
        // open card to anything that looks at the message alone.
        if (refusedForwards.length > 0) {
          finalContent = extractForwardBlocks(finalContent).strippedText;
        }
        let shouldAutoContinue = false;
        let budgetResult: { ok: boolean; reasons: string[] } = { ok: false, reasons: [] };
        let continuationContextAdded = false;
        let assistantContextToAppend = '';
        const reactObservations: string[] = [];
        const reactLoopEnabled = (session!.react_loop_enabled ?? 1) !== 0;
        // Nobody answers an unattended setup or the planning of an epic by the Hub, so a turn that
        // asks for a person ends it. Finalize sends its fix turns to the same session, so
        // they count too.
        const unattendedRun = inTurnOrg(() => isUnattendedSession(sessionId));
        const askedOfPerson = unattendedRun
          ? [
              ...questionsThisTurn,
              ...cardsWaitingForPerson(rawFinalContent, userInputKindsThisTurn),
            ]
          : [];

        try {
          const rawSkillImprovementBlock = detectSkillImprovementBlock(rawFinalContent);
          if (rawSkillImprovementBlock) {
            let loadedSkillIds: string[] = [];
            try {
              const skillInvocations = (stmts as Stmts).listSkillInvocationsForSession.all(
                sessionId,
              ) as SkillInvocationRow[];
              loadedSkillIds = skillInvocations
                .filter((row) => row.status === 'loaded')
                .map((row) => row.skill_id);
            } catch (err) {
              console.warn(
                `[skill-improvement] failed to read loaded skill invocations for session ${sessionId}: ${(err as Error).message}`,
              );
            }
            const result = handleSkillImprovement({
              rawBlock: rawSkillImprovementBlock,
              paths: skillPaths,
              allowedSkills: skillAllowlist,
              loadedSkillIds,
              provenance: { sessionId, agentId: agent.id },
            });
            if (result.ok) {
              console.log(`[skill-improvement] ${result.observation}`);
              // Live-update the Skills page pending badge (mirrors kanban_update
              // / wiki_update). `projectId` lets clients scope the refetch.
              broadcast({
                type: 'skill_improvement_update',
                projectId: project.id,
                skillId: result.record?.skillId,
                improvementId: result.record?.id,
                action: 'created',
              });
            } else console.warn(`[skill-improvement] ${result.observation}`);
          }

          const actions: ReActAction[] = [];
          if (!reactLoopEnabled) {
            const rawSkillBlock = detectSkillInvokeBlock(rawFinalContent);
            if (rawSkillBlock) {
              const injection = handleSkillInvoke({
                rawBlock: rawSkillBlock,
                paths: skillPaths,
                sessionId,
                stmts: stmts as Stmts,
                broadcast,
                allowedSkills: skillAllowlist,
              });
              if (injection.trim()) {
                assistantContextToAppend = assistantContextToAppend
                  ? `${assistantContextToAppend}\n\n${injection}`
                  : injection;
                reactObservations.push('- Loaded skill context (legacy skill block).');
              }
            }
            // Standalone <agenthub:wiki> (no <agenthub:react>): must run the same
            // hybrid RAG path as the react-on / no-react-block branch, via `actions`
            // + the shared executor loop below.
            const rawWikiBlockLegacy = detectWikiRequestBlock(rawFinalContent);
            if (rawWikiBlockLegacy) {
              const parsedWiki = parseWikiRequestBlock(rawWikiBlockLegacy);
              if ('error' in parsedWiki) {
                reactObservations.push(`- Legacy wiki block malformed: ${parsedWiki.detail}`);
              } else {
                actions.push({ tool: 'wiki', query: parsedWiki.query });
              }
            }
          } else {
            const rawReactBlock = detectReActBlock(rawFinalContent);
            if (rawReactBlock) {
              const parsedReact = parseReActBlock(rawReactBlock);
              if ('error' in parsedReact) {
                reactObservations.push(
                  `- ReAct block malformed: ${parsedReact.detail}. No action from that block ran — fix the payload and re-emit it before reporting progress.`,
                );
              } else {
                actions.push(...parsedReact.actions);
                // Same assistant message may also include legacy blocks; merge so
                // they are not dropped when a ReAct block is present.
                const legacySkillRaw = detectSkillInvokeBlock(rawFinalContent);
                if (legacySkillRaw) {
                  const pst = parseSkillBlock(legacySkillRaw);
                  if ('error' in pst) {
                    reactObservations.push(`- Legacy <agenthub:skill> malformed: ${pst.detail}`);
                  } else {
                    const dup = actions.some((a) => a.tool === 'skill' && a.name === pst.name);
                    if (dup) {
                      reactObservations.push(
                        `- Legacy <agenthub:skill> skipped (same skill already in the merged action list).`,
                      );
                    } else {
                      actions.push({ tool: 'skill', name: pst.name });
                      reactObservations.push(
                        `- Legacy <agenthub:skill> merged into ReAct queue as skill("${pst.name}").`,
                      );
                    }
                  }
                }
                const legacyWikiRaw = detectWikiRequestBlock(rawFinalContent);
                if (legacyWikiRaw) {
                  const pWiki = parseWikiRequestBlock(legacyWikiRaw);
                  if ('error' in pWiki) {
                    reactObservations.push(`- Legacy <agenthub:wiki> malformed: ${pWiki.detail}`);
                  } else {
                    const dup = actions.some((a) => a.tool === 'wiki' && a.query === pWiki.query);
                    if (dup) {
                      reactObservations.push(
                        `- Legacy <agenthub:wiki> skipped (same query already in the merged action list).`,
                      );
                    } else {
                      actions.push({ tool: 'wiki', query: pWiki.query });
                      reactObservations.push(`- Legacy <agenthub:wiki> merged into ReAct queue.`);
                    }
                  }
                }
              }
            } else {
              const rawSkillBlock = detectSkillInvokeBlock(rawFinalContent);
              if (rawSkillBlock) {
                const injection = handleSkillInvoke({
                  rawBlock: rawSkillBlock,
                  paths: skillPaths,
                  sessionId,
                  stmts: stmts as Stmts,
                  broadcast,
                  allowedSkills: skillAllowlist,
                });
                if (injection.trim()) {
                  assistantContextToAppend = assistantContextToAppend
                    ? `${assistantContextToAppend}\n\n${injection}`
                    : injection;
                  reactObservations.push('- Loaded skill context (legacy skill block).');
                }
              }

              const rawWikiBlock = detectWikiRequestBlock(rawFinalContent);
              if (rawWikiBlock) {
                const parsedWiki = parseWikiRequestBlock(rawWikiBlock);
                if ('error' in parsedWiki) {
                  reactObservations.push(`- Legacy wiki block malformed: ${parsedWiki.detail}`);
                } else {
                  actions.push({ tool: 'wiki', query: parsedWiki.query });
                }
              }
            }
          }

          if (unattendedRun) {
            const requests = hostRequestsToPerson(actions);
            if (requests.length > 0) {
              askedOfPerson.push(...requests);
              actions.length = 0;
              // Like a card in the reply: no retry or recovery turn comes before the end.
              awaitingUserInput = true;
            }
          }

          const maxAct = orchestrationBudgets.maxReactActionsPerTurn;
          if (actions.length > maxAct) {
            reactObservations.push(`- Action list exceeded ${maxAct}; truncated to budget.`);
          }
          let boundedActions = actions.slice(0, maxAct);
          const browserAllowed = effectiveBrowserToolsEnabled(agent, project);
          const browserLaunchOpts = resolveBrowserSessionOptions(agent, project);
          // Asked again for every step: posting a verdict moves a QA run to its next case.
          const stepLaunchOpts = () => ({ ...browserLaunchOpts, screen: qaRunScreen(sessionId) });
          if (!browserAllowed) {
            const removed = boundedActions.filter((a) => a.tool === 'browser').length;
            if (removed > 0) {
              boundedActions = boundedActions.filter((a) => a.tool !== 'browser');
              reactObservations.push(
                `- ${removed} browser action(s) skipped: browser tools are disabled for agent "${agent.id}".`,
              );
              const gateMsg =
                '## Browser tools disabled\n\nHost browser tools are turned off for this agent (`browserToolsEnabled: false`). Remove `tool: browser` entries from your `<agenthub:react>` block, or ask an operator to re-enable them under Settings → Agents.';
              assistantContextToAppend = assistantContextToAppend
                ? `${assistantContextToAppend}\n\n${gateMsg}`
                : gateMsg;
            }
            // Preview screenshot/navigate stay allowed: they are origin-pinned
            // to this session's preview, which every engine must be able to
            // verify. Only the public-web `browser` tool is gated.
          }
          // Set when an action must stop the rest of the batch: an approval
          // that was not granted guards whatever the model queued after it.
          let haltRemainingActions: string | null = null;
          // Set when any browser/preview step fails: the page steps queued
          // after it assumed it worked (a click planned from a read_page that
          // never returned, a save after a select that missed), so they are
          // skipped. Non-page actions (wiki, web, …) still run.
          let pageStepFailed: string | null = null;
          // A QA run bound to a Finalize environment is unattended and drives only that.
          const qaEnvironmentRun = qaRunEnvironmentId(stmts, sessionId) !== null;
          for (let actionIdx = 0; actionIdx < boundedActions.length; actionIdx++) {
            if (haltRemainingActions) {
              const remaining = boundedActions.length - actionIdx;
              reactObservations.push(
                `- ${remaining} remaining host action(s) skipped: ${haltRemainingActions}. Re-emit them only after a fresh approval is granted.`,
              );
              break;
            }
            // A Stop landing mid-chain (the process already deregistered, so
            // SIGTERM was a no-op) must halt the remaining host actions rather
            // than run a slow browser/web queue to completion after the user
            // asked it to stop.
            if (isReactChainCancelRequested(sessionId)) {
              const remaining = boundedActions.length - actionIdx;
              reactObservations.push(
                `- ${remaining} remaining host action(s) skipped: run cancelled by user.`,
              );
              break;
            }
            const action = boundedActions[actionIdx]!;
            // Inspection reads still run: they are how the agent finds out why a step failed.
            if (
              pageStepFailed &&
              (action.tool === 'browser' || action.tool === 'preview') &&
              !action.inspect
            ) {
              const skipped = `- ${action.tool}(${action.op ?? ''}) skipped: ${pageStepFailed} failed earlier in this batch. Fix that step, then re-emit the rest.`;
              reactObservations.push(skipped);
              assistantContextToAppend = assistantContextToAppend
                ? `${assistantContextToAppend}\n\n${skipped.slice(2)}`
                : skipped.slice(2);
              continue;
            }
            const hostStepStart = Date.now();
            let hostExit = 0;
            let hostDetail: string | undefined;
            let hostActionThrew = false;
            let hostActionErr: unknown;
            let actionText = action.text;
            let redactQa = <R>(r: R): R => r;
            let typedLogins: QaTypedLogin[] = [];
            try {
              const envAnswer = qaEnvironmentRun ? qaEnvironmentRunAnswer(action.tool) : null;
              if (envAnswer) {
                assistantContextToAppend = assistantContextToAppend
                  ? `${assistantContextToAppend}\n\n${envAnswer.markdown}`
                  : envAnswer.markdown;
                reactObservations.push(`- ${action.tool}: ${envAnswer.hostDetail}.`);
                hostExit = envAnswer.hostExit;
                hostDetail = envAnswer.hostDetail;
                continue;
              }

              const outreachRefusal = isOutreach ? outreachActionRefusal(action) : null;
              if (outreachRefusal || action.tool === 'outreach') {
                const handedIn = outreachRefusal
                  ? { ok: false, message: outreachRefusal }
                  : isOutreach
                    ? await inTurnOrg(() =>
                        handInOutreach(project, sessionId, action.op ?? '', action.input, {
                          broadcast,
                        }),
                      )
                    : { ok: false, message: 'Only the outreach agent hands in drafts.' };
                const what = `${action.tool}(${action.op ?? ''})`;
                const md = `## ${what}: ${handedIn.ok ? 'done' : 'refused'}\n\n${handedIn.message}`;
                assistantContextToAppend = assistantContextToAppend
                  ? `${assistantContextToAppend}\n\n${md}`
                  : md;
                reactObservations.push(`- ${what} ${handedIn.ok ? 'done' : 'refused'}.`);
                hostExit = handedIn.ok ? 0 : 1;
                hostDetail = handedIn.ok ? action.op : 'refused';
                continue;
              }

              if (action.tool === 'skill') {
                const injection = loadSkillByName({
                  name: action.name!,
                  reason: 'react-loop',
                  paths: skillPaths,
                  sessionId,
                  stmts: stmts as Stmts,
                  broadcast,
                  allowedSkills: skillAllowlist,
                });
                if (injection.trim()) {
                  assistantContextToAppend = assistantContextToAppend
                    ? `${assistantContextToAppend}\n\n${injection}`
                    : injection;
                  reactObservations.push(`- skill("${action.name}") loaded.`);
                }
                if (!injection.trim()) {
                  hostExit = 2;
                  hostDetail = 'empty_injection';
                } else if (injection.includes('## Skill Load Error')) {
                  hostExit = 1;
                  hostDetail = action.name;
                } else {
                  hostDetail = action.name || undefined;
                }
                continue;
              }

              if (action.tool === 'web') {
                const webCap = orchestrationBudgets.maxWebSearchCallsPerSession;
                const webUsed = session!.web_search_calls_used || 0;
                if (webUsed >= webCap) {
                  const err = `## Web Search Error\nSession web search budget exhausted (${webUsed}/${webCap}).`;
                  assistantContextToAppend = assistantContextToAppend
                    ? `${assistantContextToAppend}\n\n${err}`
                    : err;
                  reactObservations.push(
                    `- web("${action.query}") skipped: session web search budget exhausted.`,
                  );
                  hostExit = 2;
                  hostDetail = 'web_budget_exhausted';
                  continue;
                }
                const webRes = await runWebSearchForQuery(action.query!);
                if (webRes.markdown.trim()) {
                  const injection = webRes.markdown.trim();
                  assistantContextToAppend = assistantContextToAppend
                    ? `${assistantContextToAppend}\n\n${injection}`
                    : injection;
                  reactObservations.push(`- web("${action.query}") returned results.`);
                }
                if (webRes.errorMarkdown?.trim()) {
                  const err = webRes.errorMarkdown.trim();
                  assistantContextToAppend = assistantContextToAppend
                    ? `${assistantContextToAppend}\n\n${err}`
                    : err;
                  reactObservations.push(
                    `- web("${action.query}") reported an error or misconfiguration.`,
                  );
                }
                if (webRes.consumedCall) {
                  try {
                    const nextWeb = webUsed + 1;
                    stmts.updateSessionWebSearchCallsUsed.run(nextWeb, sessionId);
                    session!.web_search_calls_used = nextWeb;
                  } catch (err: unknown) {
                    const m = err instanceof Error ? err.message : String(err);
                    console.error(`[web-search] failed to persist web_search_calls_used: ${m}`);
                  }
                }
                if (!webRes.markdown.trim() && webRes.errorMarkdown?.trim()) {
                  hostExit = 1;
                } else if (!webRes.markdown.trim() && !webRes.errorMarkdown?.trim()) {
                  hostExit = 2;
                  hostDetail = 'empty_web_result';
                }
                hostDetail = hostDetail || (action.query ?? '').slice(0, 120) || undefined;
                continue;
              }

              if (action.tool === 'approval') {
                const approvalInput = {
                  op: action.op ?? '',
                  action: action.action,
                  target: action.target,
                  details: action.details,
                  domain: action.domain,
                };
                const approvalStopped = () => isReactChainCancelRequested(sessionId);
                const askHere = () =>
                  runApprovalAction(
                    approvalInput,
                    {
                      sessionId,
                      ownerUserId: session!.owner_user_id ?? null,
                      agentId: agent.id,
                      agentName: agent.name,
                      projectId: project?.id ?? null,
                      sessionName: session!.name ?? null,
                    },
                    { broadcast, isCancelled: approvalStopped, org: turnOrg },
                    project,
                  );
                const ap = isCloudRunLocalSession(sessionId)
                  ? await runDesktopRunApproval(approvalInput, sessionId, {
                      local: askHere,
                      isCancelled: approvalStopped,
                    })
                  : await askHere();
                assistantContextToAppend = assistantContextToAppend
                  ? `${assistantContextToAppend}\n\n${ap.markdown.trim()}`
                  : ap.markdown.trim();
                reactObservations.push(`- approval(${action.action ?? ''}) ${ap.hostDetail}.`);
                if (!approvalGranted(ap)) {
                  haltRemainingActions = `approval for "${action.action ?? ''}" was not granted (${ap.hostDetail})`;
                }
                hostExit = ap.hostExit;
                hostDetail = ap.hostDetail;
                continue;
              }

              if (action.tool === 'devtools' && action.devtools) {
                const devtoolsContext = getDevtoolsContext();
                const d = await runDevtoolsReActStep(sessionId, action.devtools, {
                  context: devtoolsContext,
                  sitePolicy: devtoolsSitePolicyFor({
                    sessionId,
                    cloudRun: isCloudRunLocalSession(sessionId),
                    hub: devtoolsContext?.hubSitePolicy ?? null,
                    isCancelled: () => isReactChainCancelRequested(sessionId),
                    localGate: () =>
                      createBrowserDomainGate(
                        {
                          sessionId,
                          ownerUserId: session!.owner_user_id ?? null,
                          agentId: agent.id,
                          agentName: agent.name,
                          projectId: project?.id ?? null,
                          sessionName: session!.name ?? null,
                        },
                        {
                          broadcast,
                          isCancelled: () => isReactChainCancelRequested(sessionId),
                        },
                      ),
                  }),
                  // A cloud session run here stores its traces and heap snapshots on its Hub.
                  runsForHub: isCloudRunLocalSession(sessionId),
                  agentId: agent.id,
                  worktreeRoot: effectiveCwd,
                  saveScreenshot: (imageBase64, mime) =>
                    screenshotObservationLines(
                      saveBrowserScreenshot({
                        sessionId,
                        dataDir: resolveScreenshotDataDir(),
                        imageBase64,
                        mime,
                        label: 'devtools',
                      }),
                      mime,
                    ),
                  flows: {
                    worktree: effectiveCwd,
                    // A desktop-run session's credential requests and its owner's
                    // skill credentials live on its Hub, which hands them to its machine.
                    credentialValues: (requestId) =>
                      isCloudRunLocalSession(sessionId)
                        ? hubFlowValues(devtoolsContext?.hubFlowSecrets, sessionId, {
                            kind: 'credential-request',
                            credentialRequestId: requestId,
                          })
                        : consumeCredentialRequestForFlow(sessionId, requestId),
                    skillCredentialValues: (refs) =>
                      isCloudRunLocalSession(sessionId)
                        ? hubFlowValues(devtoolsContext?.hubFlowSecrets, sessionId, {
                            kind: 'skill',
                            refs,
                          })
                        : readSkillCredentialsForFlow({
                            ownerId: session!.owner_user_id ?? null,
                            agentId: agent.id,
                            project: project ?? null,
                            extraSkills: serverAgentSkillScopeForSession(
                              session!,
                              session!.owner_user_id ?? null,
                            ),
                            refs,
                          }),
                    isCancelled: () => isReactChainCancelRequested(sessionId),
                  },
                });
                assistantContextToAppend = assistantContextToAppend
                  ? `${assistantContextToAppend}\n\n${d.markdown}`
                  : d.markdown;
                reactObservations.push(
                  `- devtools(${action.op}) host step finished (exit ${d.hostExit}).`,
                );
                if (d.haltRemaining) haltRemainingActions = d.haltRemaining;
                hostExit = d.hostExit;
                hostDetail = d.hostDetail;
                continue;
              }

              if (action.tool === 'editor' && action.editor) {
                const e = await runEditorReActStep(sessionId, action.editor, getDevtoolsContext());
                assistantContextToAppend = assistantContextToAppend
                  ? `${assistantContextToAppend}\n\n${e.markdown}`
                  : e.markdown;
                reactObservations.push(
                  `- editor(${action.op}) host step finished (exit ${e.hostExit}).`,
                );
                hostExit = e.hostExit;
                hostDetail = e.hostDetail;
                continue;
              }

              if (action.tool === 'chrome' && action.chrome) {
                const cloudRun = isCloudRunLocalSession(sessionId);
                const chromeTransport = chromeTransportFor({
                  sessionId,
                  ownerUserId: session!.owner_user_id ?? null,
                  sessionName: session!.name ?? null,
                  cloudRun,
                });
                const c = await runChromeReActStep(sessionId, action.chrome, {
                  transport: chromeTransport,
                  // The Connect your Chrome card waits on the Hub the extension dials.
                  connect: cloudRun
                    ? createRelayedChromeConnect(chromeTransport, {
                        isCancelled: () => isReactChainCancelRequested(sessionId),
                      })
                    : createChromeConnect(
                        {
                          sessionId,
                          ownerUserId: session!.owner_user_id ?? null,
                          agentId: agent.id,
                          agentName: agent.name,
                          projectId: project?.id ?? null,
                          sessionName: session!.name ?? null,
                        },
                        {
                          broadcast,
                          isConnected: () => chromeTransport.connected() === true,
                          isCancelled: () => isReactChainCancelRequested(sessionId),
                        },
                      ),
                  // Only the owner's answer opens their Chrome to this session;
                  // a desktop-run session's Hub raises and holds that answer.
                  sessionGate: cloudRun
                    ? createRelayedChromeSessionGate(chromeTransport, {
                        isCancelled: () => isReactChainCancelRequested(sessionId),
                      })
                    : createChromeSessionGate(
                        {
                          sessionId,
                          ownerUserId: session!.owner_user_id ?? null,
                          agentId: agent.id,
                          agentName: agent.name,
                          projectId: project?.id ?? null,
                          sessionName: session!.name ?? null,
                        },
                        {
                          broadcast,
                          isCancelled: () => isReactChainCancelRequested(sessionId),
                        },
                        {
                          sessionLive: () =>
                            chromeSessionLive(
                              stmts.getSession.get(sessionId) as SessionRow | undefined,
                            ),
                        },
                      ),
                  sitePolicy: devtoolsSitePolicyFor({
                    sessionId,
                    cloudRun,
                    hub: getDevtoolsContext()?.hubSitePolicy ?? null,
                    isCancelled: () => isReactChainCancelRequested(sessionId),
                    localGate: () =>
                      createBrowserDomainGate(
                        {
                          sessionId,
                          ownerUserId: session!.owner_user_id ?? null,
                          agentId: agent.id,
                          agentName: agent.name,
                          projectId: project?.id ?? null,
                          sessionName: session!.name ?? null,
                        },
                        {
                          broadcast,
                          isCancelled: () => isReactChainCancelRequested(sessionId),
                        },
                      ),
                  }),
                  saveScreenshot: (imageBase64, mime) =>
                    screenshotObservationLines(
                      saveBrowserScreenshot({
                        sessionId,
                        dataDir: resolveScreenshotDataDir(),
                        imageBase64,
                        mime,
                        label: 'chrome',
                      }),
                      mime,
                    ),
                });
                assistantContextToAppend = assistantContextToAppend
                  ? `${assistantContextToAppend}\n\n${c.markdown}`
                  : c.markdown;
                reactObservations.push(
                  `- chrome(${action.op}) host step finished (exit ${c.hostExit}).`,
                );
                if (c.haltRemaining) haltRemainingActions = c.haltRemaining;
                hostExit = c.hostExit;
                hostDetail = c.hostDetail;
                continue;
              }

              if (action.tool === 'google') {
                const surface = action.surface || '';
                const googleRes = await runGoogleReadAction(
                  {
                    surface: surface as GoogleReactSurface,
                    from: action.from,
                    to: action.to,
                    q: action.query,
                    max: action.max,
                    threadId: action.threadId,
                    spreadsheetId: action.spreadsheetId,
                    range: action.range,
                    calendarId: action.calendarId,
                    spaceId: action.spaceId,
                    account: action.account,
                  },
                  {
                    ownerUserId: session!.owner_user_id ?? null,
                    oauthConfig: config.googleOAuth ?? null,
                  },
                );
                const hasGoogleMarkdown = !!googleRes.markdown.trim();
                const hasGoogleError = !!googleRes.errorMarkdown?.trim();
                if (hasGoogleMarkdown) {
                  const injection = googleRes.markdown.trim();
                  assistantContextToAppend = assistantContextToAppend
                    ? `${assistantContextToAppend}\n\n${injection}`
                    : injection;
                  reactObservations.push(
                    `- google(${surface}) returned context${googleRes.account ? ` from ${googleRes.account}` : ''}.`,
                  );
                }
                if (hasGoogleError) {
                  const err = googleRes.errorMarkdown!.trim();
                  assistantContextToAppend = assistantContextToAppend
                    ? `${assistantContextToAppend}\n\n${err}`
                    : err;
                  // A genuine tool/host failure (an unexpected googleapis throw) is
                  // marked failed by the helper. Expected, user-recoverable states
                  // (not linked, missing args) are NORMAL observations the assistant
                  // relays — they must NOT mark the host step failed.
                  reactObservations.push(
                    googleRes.failed
                      ? `- google(${surface}) errored${googleRes.account ? ` (account ${googleRes.account})` : ''}.`
                      : `- google(${surface}) reported a recoverable state (e.g. not linked / missing args).`,
                  );
                }
                if (googleRes.failed) {
                  // Only an unexpected error fails the step.
                  hostExit = 1;
                  hostDetail = hostDetail || `google_${surface || 'unknown'}_error`;
                } else if (!hasGoogleMarkdown && !hasGoogleError) {
                  // Nothing came back at all — empty, not an error.
                  hostExit = 2;
                  hostDetail = hostDetail || `google_${surface || 'unknown'}_empty`;
                } else {
                  // Context injected, or an expected recoverable observation injected:
                  // the host step succeeded in producing an observation.
                  hostDetail = hostDetail || `google_${surface || 'unknown'}`;
                }
                continue;
              }

              if (action.tool === 'wiki') {
                if (!projectId) {
                  reactObservations.push('- wiki action skipped: missing project id.');
                  hostExit = 2;
                  hostDetail = 'missing_project_id';
                  continue;
                }
                const rawWikiBlock =
                  action.query && action.query.startsWith('<agenthub:wiki>')
                    ? action.query
                    : `<agenthub:wiki>${JSON.stringify({ query: action.query || '' })}</agenthub:wiki>`;
                const wikiRequest = await runWikiHybridRagForAssistantRequest(
                  projectId,
                  rawWikiBlock,
                  {
                    wikiHybridRagUsedCount: effectiveWikiHybridRagUsedCount(
                      session!.wiki_hybrid_rag_consumed,
                      session!.wiki_hybrid_rag_budget_version,
                      maxWikiSession,
                    ),
                    maxCallsPerSession: maxWikiSession,
                  },
                );
                if (wikiRequest.promptSuffix.trim()) {
                  const injection = wikiRequest.promptSuffix.trim();
                  assistantContextToAppend = assistantContextToAppend
                    ? `${assistantContextToAppend}\n\n${injection}`
                    : injection;
                  reactObservations.push(`- wiki("${action.query || ''}") returned context.`);
                }
                if (wikiRequest.errorSuffix.trim()) {
                  assistantContextToAppend = assistantContextToAppend
                    ? `${assistantContextToAppend}\n\n${wikiRequest.errorSuffix.trim()}`
                    : wikiRequest.errorSuffix.trim();
                  reactObservations.push(`- wiki("${action.query || ''}") returned error.`);
                }
                if (wikiRequest.shouldIncrementWikiHybridRagUsage) {
                  try {
                    const next = nextWikiHybridRagRowAfterIncrement(
                      session!.wiki_hybrid_rag_consumed,
                      session!.wiki_hybrid_rag_budget_version,
                      maxWikiSession,
                    );
                    stmts.updateSessionWikiHybridRagBudget.run(
                      next.consumed,
                      next.budgetVersion,
                      sessionId,
                    );
                    session!.wiki_hybrid_rag_consumed = next.consumed;
                    session!.wiki_hybrid_rag_budget_version = next.budgetVersion;
                  } catch (err: unknown) {
                    const m = err instanceof Error ? err.message : String(err);
                    console.error(`[wiki-rag] failed to persist assistant usage count: ${m}`);
                  }
                }
                if (wikiRequest.logWarning) {
                  console.warn(
                    `[wiki-rag] assistant retrieval failed for session ${sessionId}: ${wikiRequest.logWarning}`,
                  );
                }
                if (!wikiRequest.promptSuffix.trim() && wikiRequest.errorSuffix.trim()) {
                  hostExit = 1;
                } else if (!wikiRequest.promptSuffix.trim() && !wikiRequest.errorSuffix.trim()) {
                  hostExit = 2;
                  hostDetail = 'empty_wiki_result';
                }
                hostDetail = hostDetail || (action.query ?? '').slice(0, 120) || undefined;
                continue;
              }

              if ((action.tool === 'browser' || action.tool === 'preview') && action.inspect) {
                const kind = action.tool;
                // Preview reads are pinned to the configured preview origin, the
                // same one the drive ops use (a QA run reads the target it drives).
                const inspectTarget =
                  kind === 'preview'
                    ? resolveSessionPreviewTarget({
                        stmts,
                        sessionId,
                        runtimes: [getDevServerRuntime?.()],
                      })
                    : null;
                const targetGone =
                  inspectTarget?.kind === 'environment' ? await inspectTarget.goneReason() : null;
                const previewInspectDeps = () => {
                  if (!inspectTarget) return {};
                  const pin = resolvePreviewDriveOrigin(
                    inspectTarget.runtime,
                    inspectTarget.ownerSessionId,
                  );
                  return pin.ok ? { pinnedOrigin: pin.origin } : {};
                };
                const d =
                  kind === 'preview' && isCloudRunLocalSession(sessionId)
                    ? {
                        markdown: `## Preview: ${action.op ?? ''} is not available here\n\nThis session runs on the human's computer, and its preview is their localhost, so the Hub has no preview browser to read. Use the \`devtools\` tool on the Code mode debug browser instead.`,
                        hostExit: 2,
                        hostDetail: 'desktop_preview',
                      }
                    : targetGone
                      ? {
                          markdown: qaEnvironmentGoneMarkdown(targetGone),
                          hostExit: 2,
                          hostDetail: 'environment_gone',
                        }
                      : await runCloudInspectStep(
                          kind,
                          sessionId,
                          kind === 'browser' ? sessionId : previewBrowserSessionId(sessionId),
                          action.inspect,
                          kind === 'browser'
                            ? {
                                gate: createBrowserDomainGate(
                                  {
                                    sessionId,
                                    ownerUserId: session!.owner_user_id ?? null,
                                    agentId: agent.id,
                                    agentName: agent.name,
                                    projectId: project?.id ?? null,
                                    sessionName: session!.name ?? null,
                                  },
                                  {
                                    broadcast,
                                    isCancelled: () => isReactChainCancelRequested(sessionId),
                                  },
                                ),
                              }
                            : previewInspectDeps(),
                        );
                // A QA run's test passwords never reach the transcript, even
                // from a body or storage value that echoes one.
                const inspectGuard = qaStepGuard({
                  sessionMode: session!.session_mode,
                  projectId: project?.id,
                  environmentRun: qaEnvironmentRun,
                  op: action.op,
                  text: undefined,
                });
                const md = inspectGuard.ok ? inspectGuard.redact(d.markdown) : d.markdown;
                assistantContextToAppend = assistantContextToAppend
                  ? `${assistantContextToAppend}\n\n${md}`
                  : md;
                reactObservations.push(
                  `- ${kind}(${action.op}) host step finished (exit ${d.hostExit}).`,
                );
                if ('haltRemaining' in d && d.haltRemaining) haltRemainingActions = d.haltRemaining;
                hostExit = d.hostExit;
                hostDetail = d.hostDetail;
                continue;
              }

              if (action.tool === 'browser' || action.tool === 'preview') {
                // QA test-account passwords arrive as placeholders and are
                // swapped in here; every step's result is scrubbed of the
                // project's test passwords, so plaintext never enters the
                // transcript even if the page echoes one later.
                const qaGuard = qaStepGuard({
                  sessionMode: session!.session_mode,
                  projectId: project?.id,
                  environmentRun: qaEnvironmentRun,
                  op: action.op,
                  text: action.text,
                });
                if (!qaGuard.ok) {
                  const md = `**${action.tool}(type) refused:** ${qaGuard.error}`;
                  assistantContextToAppend = assistantContextToAppend
                    ? `${assistantContextToAppend}\n\n${md}`
                    : md;
                  reactObservations.push(
                    `- ${action.tool}(type) refused: QA password placeholder.`,
                  );
                  hostExit = 1;
                  hostDetail = 'qa_password_placeholder';
                  continue;
                }
                actionText = qaGuard.text;
                redactQa = qaGuard.redact;
                typedLogins = qaGuard.typed;
              }

              if (action.tool === 'browser') {
                const actionId = uuidv4();
                const browserInput = {
                  op: action.op ?? '',
                  url: action.url,
                  target: action.target,
                  button: action.button,
                  dialog: action.dialog,
                  dialogText: action.dialogText,
                  key: action.key,
                  text: action.text,
                  instruction: action.instruction,
                  schema: action.schema,
                  direction: action.direction,
                  condition: action.condition,
                  domain: action.domain,
                  reason: action.reason,
                };
                const startLabel = browserToolStartLabel(browserInput);
                const startedAtMs = Date.now();
                emitBrowserActivityEvent(
                  buildBrowserActivityStartedEvent({
                    actionId,
                    op: browserInput.op || 'unknown',
                    label: startLabel,
                    startedAtMs,
                  }),
                );
                const browserOpStartMs = Date.now();
                let b: Awaited<ReturnType<typeof runBrowserReActStep>>;
                try {
                  b = redactQa(
                    await runBrowserReActStep(
                      sessionId,
                      {
                        op: browserInput.op,
                        url: browserInput.url,
                        target: browserInput.target,
                        button: browserInput.button,
                        dialog: browserInput.dialog,
                        dialogText: browserInput.dialogText,
                        key: browserInput.key,
                        text: actionText,
                        instruction: browserInput.instruction,
                        schema: browserInput.schema,
                        direction: browserInput.direction,
                        condition: browserInput.condition,
                        domain: browserInput.domain,
                        reason: browserInput.reason,
                      },
                      withBrowserProfile(stepLaunchOpts(), {
                        // Without the sign-ins of its owner.
                        ownerUserId: isOutreach ? null : (session!.owner_user_id ?? null),
                        agentId: agent.id,
                        projectId: project?.id ?? null,
                      }),
                      undefined,
                      browserLoginHandoffDeps({
                        broadcast,
                        sessionId,
                        agentId: agent.id,
                        agentName: agent.name,
                        projectId: project?.id ?? null,
                        sessionName: session!.name ?? null,
                        ownerUserId: session!.owner_user_id ?? null,
                      }),
                      isOutreach
                        ? outreachBrowserGate()
                        : createBrowserDomainGate(
                            {
                              sessionId,
                              ownerUserId: session!.owner_user_id ?? null,
                              agentId: agent.id,
                              agentName: agent.name,
                              projectId: project?.id ?? null,
                              sessionName: session!.name ?? null,
                            },
                            {
                              broadcast,
                              isCancelled: () => isReactChainCancelRequested(sessionId),
                            },
                          ),
                    ),
                  );
                } catch (err: unknown) {
                  if (err instanceof Error) err.message = redactQa(err.message);
                  emitBrowserActivityEvent(
                    buildBrowserActivityEndedThrowEvent({
                      actionId,
                      op: browserInput.op || 'unknown',
                      label: startLabel,
                      startedAtMs,
                      durationMs: Date.now() - browserOpStartMs,
                      err,
                    }),
                  );
                  throw err;
                }

                emitBrowserActivityEvent(
                  buildBrowserActivityEndedEvent({
                    actionId,
                    op: browserInput.op || 'unknown',
                    label: startLabel,
                    startedAtMs,
                    durationMs: Date.now() - browserOpStartMs,
                    b,
                  }),
                );
                const shot = buildBrowserActivityScreenshotBroadcast({
                  sessionId,
                  messageId: assistantMsgId,
                  actionId,
                  screenshotWsUrl: b.ui?.screenshotWsUrl,
                });
                if (shot) broadcast(shot);
                if (b.markdown.trim()) {
                  assistantContextToAppend = assistantContextToAppend
                    ? `${assistantContextToAppend}\n\n${b.markdown.trim()}`
                    : b.markdown.trim();
                  reactObservations.push(
                    `- browser(${action.op}) host step finished (exit ${b.hostExit}).`,
                  );
                }
                if (b.haltRemaining) haltRemainingActions = b.haltRemaining;
                else if (b.hostExit !== 0) pageStepFailed = `browser(${action.op})`;
                hostExit = b.hostExit;
                hostDetail = b.hostDetail || action.op;
                continue;
              }

              if (action.tool === 'preview') {
                const actionId = uuidv4();
                const opName = action.op ?? '';
                const startLabel = `Preview: ${opName || 'action'}…`;
                const startedAtMs = Date.now();
                emitBrowserActivityEvent(
                  buildBrowserActivityStartedEvent({
                    actionId,
                    op: `preview:${opName || 'unknown'}`,
                    label: startLabel,
                    startedAtMs,
                  }),
                );
                const previewOpStartMs = Date.now();
                const previewTarget = resolveSessionPreviewTarget({
                  stmts,
                  sessionId,
                  runtimes: [getDevServerRuntime?.()],
                });
                let p: Awaited<ReturnType<typeof runPreviewReActStep>>;
                const previewInput = {
                  op: opName,
                  route: action.route,
                  reason: action.reason,
                  tail: action.tail,
                  target: action.target,
                  button: action.button,
                  dialog: action.dialog,
                  dialogText: action.dialogText,
                  key: action.key,
                  text: actionText,
                  instruction: action.instruction,
                  schema: action.schema,
                  direction: action.direction,
                  condition: action.condition,
                  feature: action.feature,
                  result: action.result,
                  note: action.note,
                };
                // A cloud session running on this desktop app previews the
                // user's own localhost, through Electron, not this host's runtime.
                const desktopPreview = desktopRunPreviewStep(sessionId, previewInput, {
                  isCloudRunSession: isCloudRunLocalSession,
                  context: getLocalPreviewContext(),
                });
                try {
                  p = desktopPreview
                    ? await desktopPreview
                    : redactQa(
                        previewTarget.kind === 'environment'
                          ? await runEnvironmentPreviewStep(
                              sessionId,
                              previewInput,
                              previewTarget,
                              {
                                verification: previewVerificationDeps(sessionId, agent.id),
                                launchOpts: stepLaunchOpts(),
                                typedLogins,
                              },
                            )
                          : await runPreviewReActStep(sessionId, previewInput, {
                              verification: previewVerificationDeps(sessionId, agent.id),
                              runtime: previewTarget.runtime,
                              launchOpts: stepLaunchOpts(),
                              previewOwnerSessionId: previewTarget.ownerSessionId,
                              startPreview: async ({ route, reason }) =>
                                startSessionPreview({
                                  sessionId,
                                  body: { route, reason },
                                  broadcast,
                                  findAgent,
                                  getDevServerRuntime,
                                  getSession: (id) =>
                                    stmts.getSession.get(id) as SessionRow | undefined,
                                  routing: {
                                    publicUrl: config.publicUrl,
                                    subdomainBase: config.previewSubdomainBase,
                                  },
                                }),
                            }),
                      );
                } catch (err: unknown) {
                  if (err instanceof Error) err.message = redactQa(err.message);
                  emitBrowserActivityEvent(
                    buildBrowserActivityEndedThrowEvent({
                      actionId,
                      op: `preview:${opName || 'unknown'}`,
                      label: startLabel,
                      startedAtMs,
                      durationMs: Date.now() - previewOpStartMs,
                      err,
                    }),
                  );
                  throw err;
                }
                emitBrowserActivityEvent(
                  buildBrowserActivityEndedEvent({
                    actionId,
                    op: `preview:${opName || 'unknown'}`,
                    label: startLabel,
                    startedAtMs,
                    durationMs: Date.now() - previewOpStartMs,
                    b: p,
                  }),
                );
                const previewShot = buildBrowserActivityScreenshotBroadcast({
                  sessionId,
                  messageId: assistantMsgId,
                  actionId,
                  screenshotWsUrl: p.ui?.screenshotWsUrl,
                });
                if (previewShot) broadcast(previewShot);
                if (p.markdown.trim()) {
                  assistantContextToAppend = assistantContextToAppend
                    ? `${assistantContextToAppend}\n\n${p.markdown.trim()}`
                    : p.markdown.trim();
                  reactObservations.push(
                    `- preview(${opName}) host step finished (exit ${p.hostExit}).`,
                  );
                }
                if (p.hostExit !== 0) pageStepFailed = `preview(${action.op})`;
                hostExit = p.hostExit;
                hostDetail = p.hostDetail || opName;
                continue;
              }
              if (action.tool === 'design') {
                const actionId = uuidv4();
                const opName = action.op ?? '';
                const startLabel = `Design: ${opName || 'render'}…`;
                const startedAtMs = Date.now();
                const designOpStartMs = Date.now();
                emitBrowserActivityEvent(
                  buildBrowserActivityStartedEvent({
                    actionId,
                    op: `design:${opName || 'render'}`,
                    label: startLabel,
                    startedAtMs,
                  }),
                );
                let d: Awaited<ReturnType<typeof runDesignReActStep>>;
                try {
                  const location = resolveDesignRenderLocation({
                    worktreePath: session!.worktree_path,
                    sessionId,
                    dataDir: config.dataDir,
                  });
                  d = await runDesignReActStep(
                    { op: opName, html: action.html, title: action.title },
                    {
                      location,
                      sessionId,
                      servedPath: `/session-files/${sessionId}/design/${DESIGN_RENDER_FILENAME}`,
                      render: (html) =>
                        (renderDesign ?? renderDesignHtmlScreenshot)(
                          sessionId,
                          html,
                          browserLaunchOpts,
                        ),
                    },
                  );
                } catch (err: unknown) {
                  emitBrowserActivityEvent(
                    buildBrowserActivityEndedThrowEvent({
                      actionId,
                      op: `design:${opName || 'render'}`,
                      label: startLabel,
                      startedAtMs,
                      durationMs: Date.now() - designOpStartMs,
                      err,
                    }),
                  );
                  throw err;
                }
                emitBrowserActivityEvent(
                  buildBrowserActivityEndedEvent({
                    actionId,
                    op: `design:${opName || 'render'}`,
                    label: startLabel,
                    startedAtMs,
                    durationMs: Date.now() - designOpStartMs,
                    b: d,
                  }),
                );
                const designShot = buildBrowserActivityScreenshotBroadcast({
                  sessionId,
                  messageId: assistantMsgId,
                  actionId,
                  screenshotWsUrl: d.ui?.screenshotWsUrl,
                });
                if (designShot) broadcast(designShot);
                if (d.markdown.trim()) {
                  assistantContextToAppend = assistantContextToAppend
                    ? `${assistantContextToAppend}\n\n${d.markdown.trim()}`
                    : d.markdown.trim();
                  reactObservations.push(
                    `- design(${opName}) host step finished (exit ${d.hostExit}).`,
                  );
                }
                hostExit = d.hostExit;
                hostDetail = d.hostDetail || opName;
                continue;
              }
              if (action.tool === 'features') {
                const featuresProject = projectId ? findProject(projectId) : null;
                // The checkout this turn ran in, same as the rule action.
                const featuresRoot = effectiveCwd || featuresProject?.cwd?.trim() || null;
                const f = await runFeaturesReactStep(featuresRoot, {
                  op: action.op ?? 'lookup',
                  query: action.query,
                });
                assistantContextToAppend = assistantContextToAppend
                  ? `${assistantContextToAppend}\n\n${f.markdown.trim()}`
                  : f.markdown.trim();
                reactObservations.push(
                  `- features(${action.op ?? 'lookup'}) host step finished (exit ${f.hostExit}).`,
                );
                hostExit = f.hostExit;
                hostDetail = f.hostDetail;
                continue;
              }
              if (action.tool === 'rule') {
                const ruleProject = projectId ? findProject(projectId) : null;
                // On a desktop runner the owner's personal rules came with the
                // turn from the Hub; the local DB does not have them.
                const turnRules = desktopRunnerRulesFor(sessionId);
                // Rule text joins the context the next turn carries. A resumed
                // turn delivers it on argv (see attachPendingObservationToUserTurn),
                // the tighter of the two caps; whatever does not fit is paged,
                // never cut silently.
                const pendingNowBytes = Buffer.byteLength(
                  (stmts.getSession.get(sessionId) as SessionRow | undefined)
                    ?.pending_skill_context ?? '',
                  'utf8',
                );
                const ruleBudget =
                  Math.min(
                    MAX_PENDING_CONTEXT_BYTES,
                    SAFE_ARG_STRLEN_BYTES - PENDING_OBSERVATION_ARGV_RESERVE_BYTES,
                  ) -
                  pendingNowBytes -
                  Buffer.byteLength(assistantContextToAppend, 'utf8') -
                  // The observation footer and the short continue message.
                  16 * 1024;
                const r = await runRuleReactStep({
                  name: action.name ?? '',
                  projectId: projectId || null,
                  checkoutRoot: effectiveCwd || ruleProject?.cwd?.trim() || null,
                  ownerUserId: session?.owner_user_id ?? null,
                  ...(turnRules ? { personalRules: turnRules.personalRules } : {}),
                  offset: action.ruleOffset ?? 0,
                  maxBytes: ruleBudget,
                });
                assistantContextToAppend = assistantContextToAppend
                  ? `${assistantContextToAppend}\n\n${r.markdown.trim()}`
                  : r.markdown.trim();
                if (r.loaded) {
                  try {
                    recordRuleRequested(getDb(), sessionId, r.loaded);
                  } catch (err: unknown) {
                    console.warn(
                      '[chat] Failed to record requested rule:',
                      err instanceof Error ? err.message : String(err),
                    );
                  }
                }
                reactObservations.push(
                  `- rule(${action.name ?? ''}) host step finished (exit ${r.hostExit}).`,
                );
                hostExit = r.hostExit;
                hostDetail = r.hostDetail;
                continue;
              }
              if (action.tool === 'terminal') {
                const opName = action.op ?? '';
                const host = getPtyHost?.() ?? null;
                const t = await runTerminalReActStep(
                  sessionId,
                  { op: opName, command: action.command },
                  { runtime: host ? createTerminalReactRuntime(host) : null },
                );
                if (t.markdown.trim()) {
                  assistantContextToAppend = assistantContextToAppend
                    ? `${assistantContextToAppend}\n\n${t.markdown.trim()}`
                    : t.markdown.trim();
                  reactObservations.push(
                    `- terminal(${opName}) host step finished (exit ${t.hostExit}).`,
                  );
                }
                hostExit = t.hostExit;
                hostDetail = t.hostDetail || opName;
                continue;
              }
            } catch (err: unknown) {
              hostActionThrew = true;
              hostActionErr = err;
            } finally {
              const merged = mergeHostActionExitForEmit({
                thrown: hostActionThrew,
                err: hostActionErr,
                branchExit: hostExit,
                branchDetail: hostDetail,
              });
              emitReactLoopStep(broadcast, {
                sessionId,
                messageId: assistantMsgId,
                stepId: `${assistantMsgId}:host:${actionIdx}:${action.tool}`,
                phase: 'host_action',
                tool: action.tool,
                exitCode: merged.exitCode,
                durationMs: Date.now() - hostStepStart,
                continuationDepth,
                chainElapsedMs: Date.now() - chainStartedAtMs,
                detail: merged.detail,
              });
            }
            if (hostActionThrew) {
              throw hostActionErr;
            }
          }

          if (refusedForwards.length > 0 && priorForwardCorrections < MAX_FORWARD_CORRECTIONS) {
            const refusal = buildForwardRefusalObservation(refusedForwards);
            assistantContextToAppend = assistantContextToAppend
              ? `${assistantContextToAppend}\n\n${refusal}`
              : refusal;
          }
          if (reactObservations.length > 0) {
            const observationBlock = `## ReAct Observation\n${reactObservations.join('\n')}`;
            assistantContextToAppend = assistantContextToAppend
              ? `${assistantContextToAppend}\n\n${observationBlock}`
              : observationBlock;
          }

          if (assistantContextToAppend.trim()) {
            const latest = stmts.getSession.get(sessionId) as SessionRow | undefined;
            const existing = latest?.pending_skill_context?.trim() || '';
            const merged = mergePendingContextWithCap(existing, assistantContextToAppend);
            stmts.updateSessionPendingSkillContext.run(merged || null, sessionId);
            continuationContextAdded = !!merged;
          }
        } catch (err) {
          console.error('[assistant-context] Unexpected error:', (err as Error).message);
        }

        finalContent = stripAssistantControlBlocks(finalContent) ?? finalContent;
        if (!finalContent.trim()) {
          finalContent = continuationContextAdded
            ? 'Loaded requested context for continuation.'
            : EMPTY_REPLY;
        }

        const controlFlowPresent =
          !!closeTask ||
          !!closeCardDetection.present ||
          askedOfPerson.length > 0 ||
          (unattendedRun && findSetupRecordBlock(rawFinalContent) !== null);
        budgetResult = evaluateReactContinuationBudgets({
          reactLoopEnabled,
          continuationContextAdded,
          controlFlowPresent,
          continuationDepth,
          chainStartedAtMs,
          nowMs: Date.now(),
          budgets: orchestrationBudgets,
        });
        // A Stop that landed after the CLI closed cleanly (SIGTERM found no
        // process to kill) still cancels the chain: never schedule the next
        // turn once cancel is requested, regardless of budget.
        const chainCancelled = isReactChainCancelRequested(sessionId);
        if (chainCancelled) postReactChainCancelNotice(sessionId);
        const mayContinue = !awaitingUserInput || correctForwards;
        shouldAutoContinue = budgetResult.ok && !chainCancelled && mayContinue;
        // A trace or coverage run must not outlive the turn that started it.
        if (!shouldAutoContinue) void endDevtoolsTurn(sessionId, getDevtoolsContext());

        // Epic mode: the turn ends with the epic ready but the agent did not
        // ask to start it. Ask here so the person is never left guessing.
        if (!shouldAutoContinue && !awaitingUserInput && !turnEndError && !unattendedRun) {
          try {
            const picker = startEpicPickerToAppend(S, sessionId, finalContent);
            if (picker) {
              finalContent = `${finalContent.trimEnd()}\n\n${picker}`;
              awaitingUserInput = true;
              userInputKindsThisTurn.add('ask');
            }
          } catch (err) {
            console.warn(
              `[epic-mode] start picker check failed for ${sessionId}: ${(err as Error).message}`,
            );
          }
        }

        if (
          continuationDepth > 0 ||
          isAutoContinuation ||
          continuationContextAdded ||
          reactObservations.length > 0
        ) {
          emitReactLoopStep(broadcast, {
            sessionId,
            messageId: assistantMsgId,
            stepId: `${assistantMsgId}:chain_gate`,
            phase: 'chain_gate',
            tool: 'chain',
            exitCode: shouldAutoContinue ? 0 : 2,
            durationMs: 0,
            continuationDepth,
            chainElapsedMs: Date.now() - chainStartedAtMs,
            detail: chainCancelled
              ? 'continuation_cancelled_by_user'
              : awaitingUserInput && !shouldAutoContinue
                ? 'continuation_paused_for_user_input'
                : budgetResult.ok
                  ? 'continuation_allowed'
                  : budgetResult.reasons.length
                    ? budgetResult.reasons.join('; ')
                    : 'blocked_or_ineligible',
          });
        }

        // Persist the automatic wiki-RAG indicator on the assistant row so the
        // "Consulted wiki" chip survives reload (the live chip rides the `done`
        // broadcast below). Only present when retrieval actually ran this turn.
        const assistantMetadataObj: Record<string, unknown> = shouldAutoContinue
          ? { turnContinues: true }
          : {};
        if (wikiRagIndicator) assistantMetadataObj.wikiRag = wikiRagIndicator;
        // Read by the poller scheduler after the run; the block itself is
        // stripped from the stored reply.
        const pollerBlocked = detectPollerBlocked(rawFinalContent);
        if (pollerBlocked) assistantMetadataObj.pollerBlocked = pollerBlocked;
        if (awaitingUserInput) {
          assistantMetadataObj.awaitingUserInput = true;
          // Lets callers tell a question that needs an answer from a forward
          // card that only needs a press (session pollers keep running).
          if (userInputKindsThisTurn.size > 0) {
            assistantMetadataObj.awaitingUserInputKinds = [...userInputKindsThisTurn].sort();
          }
        }
        const assistantMetadata =
          Object.keys(assistantMetadataObj).length > 0
            ? JSON.stringify(assistantMetadataObj)
            : null;
        try {
          S.addMessage.run(
            assistantMsgId,
            sessionId,
            'assistant',
            finalContent,
            engine,
            model,
            null,
            assistantMetadata,
            null,
            null,
            null,
          );
          S.touchSession.run(sessionId);
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          console.warn(`[stream] Dropping assistant message for ${sessionId}: ${message}`);
          drainQueue(sessionId);
          return;
        }

        // A correction reply may post no card while a valid one from earlier in
        // this turn still waits for its press.
        const waitingOnUser =
          awaitingUserInput ||
          (isAutoContinuation && computeSessionNeedsInput(S, sessionId) === 'question');

        if (engine === 'claude-code' && isNewEngineSession) {
          try {
            recordConversationId(claudeNewConversationId ?? sessionId);
          } catch {}
        }

        // Auto-rename now happens synchronously when the first user message
        // lands (see the early branch after `isFirstMessage` is computed in
        // `handleChat`). Nothing to do here at stream-end.
        const sess = S.getSession.get(sessionId) as SessionRow | undefined;

        // Enrich the broadcast with agent + session names so push-notification
        // consumers (mobile) don't need a second round-trip to look them up.
        // `sess` was just re-read; fall back to the original session row if
        // it disappeared between the addMessage and this getSession.
        const latestSess = sess;
        broadcast({
          type: 'done',
          messageId: assistantMsgId,
          sessionId,
          agentId: agent.id,
          agentName: agent.name,
          sessionName: latestSess?.name,
          // Session owner so clients can scope foreground banners to the
          // account that owns the session (push is filtered server-side in
          // push.ts; this covers the WS → local-notification path).
          ownerUserId: getSessionOwner(sessionId),
          message: {
            id: assistantMsgId,
            session_id: sessionId,
            role: 'assistant',
            content: finalContent,
            engine,
            model,
            metadata: assistantMetadata,
            created_at: new Date().toISOString(),
          },
        });

        // Finalize fix-dispatch + rebase conflict waits resolve on turn-end. A
        // turn that errored is not over yet: a retry or another engine may
        // still do the work, and settling now would start the next Finalize
        // round on the same commit. The error branch below settles instead.
        const erroredTurnPending = !!turnEndError && !awaitingUserInput && !shouldAutoContinue;
        const failWaitsOfThisTurn = holdFinalizeTurnWaits(sessionId);
        try {
          if (!erroredTurnPending) notifyFinalizeSessionTurnEnd(sessionId);
        } catch (err) {
          console.warn(
            `[chat] finalize turn-end notify threw for ${sessionId}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }

        // §13 active-time budget — Finalize Code Changes.
        //
        // If this session has an in-flight `finalize_runs` row, bill the
        // turn's wall-clock duration to that run's
        // `active_seconds_consumed`. Active = "the seconds Agent Hub spent
        // actually processing the run"; the originating session's turn
        // duration counts toward that (the fix-dispatch loop runs through
        // this same session, so a long turn IS active Hub processing).
        //
        // No-op when the session has no active Finalize run; never
        // throws — `billSessionTurnDurationIfTaggedToFinalize` swallows
        // all errors so a stray finalize accounting glitch can never
        // break chat.
        try {
          const turnDurationMs = Date.now() - cliTurnStartMs;
          billSessionTurnDurationIfTaggedToFinalize(
            { stmts: S, broadcast },
            sessionId,
            turnDurationMs,
          );
        } catch (err) {
          console.warn(
            `[chat] finalize active-seconds hook threw for ${sessionId}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }

        // Sidebar "waiting on user input" signal. The assistant just landed
        // its turn; if the final content carries an unanswered `agenthub:ask`
        // picker (and no follow-up turn is queued), broadcast so sidebars can
        // light the green dot. The detector also handles the inverse — if
        // the previous waiting state has been cleared (e.g. a tool-only turn
        // that doesn't repeat the ask), it broadcasts `waiting: false` so
        // clients drop the indicator.
        broadcastAwaitingInputForSession(sessionId, stmts, broadcast);
        // Turn-end signal boundary: the active task is gone, so the resolved
        // state drops back to whatever the live signals say (waiting / merged /
        // settled pushed). Persist + push `session_state` so the icon updates.
        recomputeSessionState(stmts, sessionId, { agentId, broadcast });

        const wouldBaseContinue =
          reactLoopEnabled && continuationContextAdded && !controlFlowPresent;
        if (
          wouldBaseContinue &&
          !awaitingUserInput &&
          !budgetResult.ok &&
          budgetResult.reasons.length > 0
        ) {
          const sysId = uuidv4();
          const body = `**ReAct chain halted**\n\nContext was loaded for a follow-up model turn, but orchestration budgets blocked auto-continuation:\n- ${budgetResult.reasons.join('\n- ')}`;
          try {
            stmts.addMessage.run(
              sysId,
              sessionId,
              'system',
              body,
              null,
              null,
              null,
              null,
              null,
              null,
              null,
            );
            stmts.touchSession.run(sessionId);
            const inserted = stmts.getMessageById.get(sysId) as MessageRow | undefined;
            if (inserted) {
              broadcast({ type: 'message', sessionId, message: inserted });
            }
          } catch (err: unknown) {
            const m = err instanceof Error ? err.message : String(err);
            console.warn(`[react-budget] failed to persist system notice: ${m}`);
          }
        }

        // External-push auto-review sessions are ephemeral, but archival must
        // wait for a TERMINAL turn. While a ReAct continuation is pending
        // (shouldAutoContinue), the reviewer may still be loading wiki/web/skill
        // context before emitting its verdict — soft-deleting the session now
        // would hide it before the follow-up model turn runs, and if that turn
        // later fails the error-path finalize would no-op on the already-deleted
        // session (deleted_at set), suppressing the failure review on the PR.
        // Finalize on the terminal continuation turn instead. It also owns
        // background-task completion (done vs error) for these sessions, so it
        // runs BEFORE the generic completion block below — otherwise that block
        // would claim the task as `done` and the helper could no longer flip it
        // to `error` on a turn that ended with both output and an error.
        if (!shouldAutoContinue) {
          maybeFinalizeAutoReviewSession(
            { stmts: S, broadcast },
            { sessionId, agentId, error: turnEndError?.errorText ?? null },
          );
        }

        try {
          const bgTask = S.getBackgroundTaskBySession.get(sessionId) as
            | BackgroundTaskRow
            | undefined;
          if (bgTask && bgTask.status === 'running') {
            S.updateBackgroundTaskStatus.run('done', bgTask.id);
            broadcast({
              type: 'task_complete',
              taskId: bgTask.id,
              sessionId,
              agentId,
              status: 'done',
              preview: finalContent.substring(0, 200),
            });
          }
        } catch {}

        try {
          const np = (S as Stmts).getNoteProcessingBySession?.get(sessionId) as
            | NoteProcessingRow
            | undefined;
          if (np && (np.status === 'pending' || np.status === 'running')) {
            S.updateNoteProcessing.run('success', finalContent.substring(0, 1000), np.id);
          }
        } catch {}

        // Ephemeral wiki-doc sessions ([Wiki] ...) self-archive on their
        // terminal turn — like the auto-review reviewer sessions — so they drop
        // out of the active-sessions queue instead of lingering "waiting for
        // user input". A ReAct continuation is not terminal yet.
        if (!shouldAutoContinue) {
          archiveEphemeralSession({ stmts: S, broadcast }, { sessionId, agentId });
        }

        if (project.ahw && !isAutoContinuation) {
          const briefEntry = `**Chat** — User: ${content.substring(0, 100)}${content.length > 100 ? '...' : ''}\nAssistant: ${finalContent.substring(0, 200)}${finalContent.length > 200 ? '...' : ''}`;
          appendDailyNote(project.ahw, briefEntry);

          if (finalContent.length > 300) {
            const exchangeTranscript = buildTranscript(
              [
                { role: 'user' as const, content },
                { role: 'assistant' as const, content: finalContent },
              ] as unknown as MessageRow[],
              { agentName: agent.name },
            );
            summarizeTranscript(
              exchangeTranscript,
              {
                engine: engine || 'claude-code',
                model: model,
                cwd: project.cwd,
              },
              config,
              {
                ownerId,
                agentId: agent.id,
                project,
              },
            )
              .then((summary: string) => {
                if (summary && summary.trim()) {
                  appendDailyNote(project.ahw, `**Session Summary** (${agent.name}):\n${summary}`);

                  reconcileMemoryAfterSession(project.ahw, summary, {
                    sessionId,
                    cfg: config,
                    spawnEnv: sessionCliEnv,
                    cwd: project.cwd,
                    spawnOwnerUserId: ownerId,
                    spend: { projectId: project.id, agentId: agent.id },
                  }).catch((err: unknown) => {
                    const message = err instanceof Error ? err.message : String(err);
                    console.error('[Memory Reconciliation] Post-session failed:', message);
                  });
                }
              })
              .catch((err: unknown) => {
                const message = err instanceof Error ? err.message : String(err);
                console.error('[Auto-summarize] Failed:', message);
              });
          }
        }

        // Auto-close the linked kanban card when the agent reports the work
        // is a duplicate or already done via an `<agenthub:close-card>` block.
        // Malformed blocks (missing/invalid fields) are rejected via a system
        // message; the linked card is not moved.
        if (closeCardDetection.present && !closeTask && closeCardDetection.reason) {
          persistCloseCardGateSystemMessage(
            sessionId,
            `**Card close gate rejected:** ${describeCloseCardReason(closeCardDetection.reason)}.\n\nThe linked kanban card was **not** moved to Done.`,
            {
              kind: 'close_card_gate',
              outcome: 'gate_rejected',
              reason: closeCardDetection.reason,
            },
          );
        }

        if (closeTask) {
          try {
            const projectId =
              (project as Project & { id?: string }).id ||
              (enrichedAgent as EnrichedAgent | null | undefined)?.projectId ||
              '';
            handleCardAutoClose(sessionId, closeTask, {
              stmts: stmts as Stmts,
              broadcast,
              projectId,
              author: agent.id,
            });
          } catch (err) {
            console.error('[CardAutoClose] Unexpected error:', (err as Error).message);
          }
        }

        // `<agenthub:preview>` dispatch
        // Malformed blocks: surface a system message so the agent learns
        // why the request was dropped — same shape as the close-card gate.
        const previewSyncDeps = {
          broadcast,
          getDevServerRuntime,
          stmts,
          project,
          worktreePath: effectiveCwd,
        };
        const previewAlreadyRunning = sessionHasActiveUserPreview(sessionId, previewSyncDeps);

        if (
          previewDetection.present &&
          !previewDetection.task &&
          previewDetection.reason &&
          !previewAlreadyRunning
        ) {
          try {
            broadcast({
              type: 'agenthub_preview',
              kind: 'preview_failed',
              sessionId,
              previewId: '',
              error: `**Preview block rejected:** ${describePreviewReason(previewDetection.reason)}.`,
              logTail: [],
            });
          } catch (err) {
            console.error('[Preview] Failed to broadcast malformed-block notice:', err);
          }
        }
        clearMutatingToolUses(sessionId);
        // Reload even when `code_changed_at` was never set. Parallel writes
        // all start before git can see them, so that flag stays null for the
        // whole turn and the iframe would keep the old page.
        if (!flushScheduledPreviewRefresh(sessionId, previewSyncDeps)) {
          void syncPreviewAfterWorktreeTurnIfDirty(sessionId, effectiveCwd, previewSyncDeps);
        }
        // Until the tail below finishes, queue drains from elsewhere (a lock
        // release among them) leave the next turn queued; the tail drains it.
        beginTurnTail(sessionId);
        if (effectiveCwd !== project.cwd) {
          // Takes the session worktree lock synchronously, so the next queued
          // turn and any branch switch wait until HEAD is read and recorded.
          void followCheckedOutBranch(sessionId, {
            stmts,
            broadcast,
            broadcastSession: (row) =>
              broadcast({ type: 'session-updated', session: enrichSessionForClient(row, stmts) }),
          });
          void noteVerificationGateAtTurnEnd(sessionId, {
            ...verificationDeps(),
            addMessage: stmts.addMessage,
            getMessageById: stmts.getMessageById,
          });
        }

        if (previewDetection.task && !previewAlreadyRunning) {
          // Agent `<agenthub:preview>` XML blocks are ignored — use ReAct
          // `{"tool":"preview","op":"start"}` instead. Do not broadcast
          // preview_failed when the user already has a running preview —
          // that would clobber Ready UI.
          try {
            broadcast({
              type: 'agenthub_preview',
              kind: 'preview_failed',
              sessionId,
              previewId: '',
              error:
                '**Preview not started:** do not emit `<agenthub:preview>` — the host ignores that XML. Start the preview with ReAct `{"tool":"preview","op":"start"}`, or ask the human to press **Start preview**.',
              logTail: [],
            });
          } catch (err) {
            console.error('[Preview] Failed to broadcast agent-preview rejection:', err);
          }
        }

        const runWorktreeAutoCommitAndDrainTail = async (
          allowFinalizeAutoStart: boolean,
        ): Promise<void> => {
          const worktreeClaude = engine === 'claude-code' && effectiveCwd !== project.cwd;
          if (worktreeClaude) {
            await new Promise<void>((resolve) => setTimeout(resolve, worktreeSettleMs));
          }
          // The cwd is the parent's worktree; committing from here would ship
          // the parent's work under the SideBar's session.
          if (!sidebarTurn) {
            await autoCommitAndPR(sessionId, agentId, project, agent, effectiveCwd, finalContent, {
              allowFinalizeAutoStart,
            }).catch((err: unknown) => {
              const message = err instanceof Error ? err.message : String(err);
              console.error('[auto-commit] Unexpected error:', message);
            });
          }
          if (autonomousProjects.size > 0) {
            setTimeout(() => tryAutonomousDispatch(), 2000);
          }
          // A sibling card in this epic merged while the turn ran.
          await runPendingEpicSiblingRebase(sessionId);
          endTurnTail(sessionId);
          drainQueue(sessionId);
        };

        if (shouldAutoContinue && !isReactChainCancelRequested(sessionId)) {
          await runWorktreeAutoCommitAndDrainTail(false);
          scheduleContinuation(0, (resume) => {
            resume({
              type: 'chat',
              agentId,
              sessionId,
              content: buildAutoContinuationPrompt(
                effectiveBrowserToolsEnabled(agent, project),
                isDevServerConfigured(project.prEnv?.devServer),
              ),
              _autoContinuation: true,
              _continuationDepth: continuationDepth + 1,
              _chainStartedAtMs: chainStartedAtMs,
              _chainUserContent: chainUserContent,
              _spawnCwd: effectiveCwd,
              // Carry the background-shell recovery count so a ReAct hop
              // cannot launder it and re-arm the recovery continuation.
              _ephemeralBashRecovery: msg._ephemeralBashRecovery,
              _forwardCorrections: priorForwardCorrections + (refusedForwards.length > 0 ? 1 : 0),
            } as InternalChatMessage).catch((err: unknown) => {
              const message = err instanceof Error ? err.message : String(err);
              console.error('[auto-continuation] Failed:', message);
              drainQueue(sessionId);
            });
          });
          return;
        }

        // Errored-but-assembled turn: auto-commit so work-in-progress is
        // preserved on the session branch, but NEVER allow the commit to
        // auto-start Finalize (the `last_turn_error` flag also guards the
        // automation-runner side). Transient errors get a bounded
        // auto-continuation: the engine session resumes with a recovery
        // prompt so the agent verifies and finishes the interrupted work.
        if (turnEndError && awaitingUserInput) {
          // The agent already asked its question; retrying or failing over
          // would run a turn without the answer. Keep the work, wait for input.
          if (unattendedRun) {
            await endUnattendedTurn(
              {
                sessionId,
                text: rawFinalContent,
                asked: askedOfPerson,
                willResume: false,
              },
              turnOrg,
            );
          }
          await runWorktreeAutoCommitAndDrainTail(false);
          return;
        }

        if (turnEndError) {
          const transientRetries = msg._transientErrorRetry ?? 0;
          const retryPlan = planTransientErrorRetry(transientRetries, turnEndError.errorText);
          // Same-engine retry is out (or was never viable): switch engines and
          // continue the interrupted work there. The continuation prompt tells
          // the new engine to verify in-flight work rather than assume it
          // finished — it cannot see the dead engine's internal context. Decided
          // before the tail, which lets the next queued turn start.
          const failover = retryPlan.retry
            ? null
            : await attemptSessionEngineFailover({
                sessionId,
                agentId: agent?.id ?? null,
                agentModel: (agent as AgentWithModel | undefined)?.model ?? null,
                currentEngine: engine,
                currentModel: model,
                errorText: turnEndError.errorText,
                transientRetries,
                triedEngines: msg._engineFailoverTried ?? [],
                projectMode: getProjectMode(project as Project),
              });
          await runWorktreeAutoCommitAndDrainTail(false);
          if (retryPlan.retry) {
            const attempt = transientRetries + 1;
            console.warn(
              `[chat] Scheduling turn-error continuation for session ${sessionId} ` +
                `(attempt ${attempt}) in ${retryPlan.delayMs}ms`,
            );
            persistCloseCardGateSystemMessage(
              sessionId,
              buildTransientRetryNotice(turnEndError.errorText, attempt, retryPlan.delayMs),
              {
                kind: 'turn_error_retry',
                attempt,
                errorText: turnEndError.errorText.slice(0, 500),
              },
            );
            scheduleContinuation(retryPlan.delayMs, (resume) => {
              void resume({
                type: 'chat',
                agentId,
                sessionId,
                content: buildTurnErrorContinuationPrompt(turnEndError.errorText),
                _autoContinuation: true,
                _continuationDepth: continuationDepth + 1,
                _chainStartedAtMs: chainStartedAtMs,
                _chainUserContent: chainUserContent,
                _spawnCwd: effectiveCwd,
                // Finalize holds the worktree through its fix turn; without this the
                // continuation would queue behind the run that waits for it.
                _finalizeInternal: msg._finalizeInternal,
                _desktopTurnSource: msg._desktopTurnSource,
                _transientErrorRetry: attempt,
                // Carry the failover history across same-engine retries so a
                // later switch doesn't revisit an engine already exhausted.
                _engineFailoverTried: msg._engineFailoverTried,
                _ephemeralBashRecovery: msg._ephemeralBashRecovery,
              } as InternalChatMessage).catch((err: unknown) => {
                const message = err instanceof Error ? err.message : String(err);
                console.error('[turn-error-retry] Continuation dispatch failed:', message);
                failWaitsOfThisTurn();
                drainQueue(sessionId);
              });
            });
            return;
          }

          if (failover?.kind === 'switched') {
            scheduleContinuation(0, (resume) => {
              void resume({
                type: 'chat',
                agentId,
                sessionId,
                content: buildTurnErrorContinuationPrompt(turnEndError.errorText),
                _autoContinuation: true,
                _continuationDepth: continuationDepth + 1,
                _chainStartedAtMs: chainStartedAtMs,
                _chainUserContent: chainUserContent,
                _spawnCwd: effectiveCwd,
                // Finalize holds the worktree through its fix turn; without this the
                // continuation would queue behind the run that waits for it.
                _finalizeInternal: msg._finalizeInternal,
                _desktopTurnSource: msg._desktopTurnSource,
                _transientErrorRetry: 0,
                _engineFailoverTried: failover.tried,
                _ephemeralBashRecovery: msg._ephemeralBashRecovery,
              } as InternalChatMessage).catch((err: unknown) => {
                const message = err instanceof Error ? err.message : String(err);
                console.error('[engine-failover] Continuation dispatch failed:', message);
                failWaitsOfThisTurn();
                drainQueue(sessionId);
              });
            });
            return;
          }

          // Without an engine the notice posted above already explains the stop.
          if (!failover) {
            persistCloseCardGateSystemMessage(
              sessionId,
              buildTurnErrorHaltNotice(turnEndError.errorText, transientRetries),
              { kind: 'turn_error_halt', retries: transientRetries },
            );
          }
          failWaitsOfThisTurn({ engineError: describeEngineError(turnEndError.errorText, engine) });
          return;
        }

        // Turn closed cleanly, but with native `run_in_background` Bash shells
        // still outstanding: the agent parked work in a shell that dies with
        // this CLI process and (typically) said it would wait for a completion
        // notification that is never coming. Left alone the session parks on
        // `waiting_for_user_input` and reads, from the outside, as a dead
        // session. Continue it ourselves so the "those shells are gone" notice
        // — prepended to the next turn's content further up — lands now rather
        // than whenever a human next types something.
        const outstandingEphemeralShells = peekEphemeralBackgroundBash(sessionId);
        const priorBashRecoveries = msg._ephemeralBashRecovery ?? 0;
        const bashRecovery = planEphemeralBackgroundBashRecovery({
          outstandingShells: outstandingEphemeralShells.length,
          autoContinuing: false, // the `shouldAutoContinue` branch already returned
          turnErrored: false, // the `turnEndError` branch already returned
          chainCancelled: isReactChainCancelRequested(sessionId),
          awaitingUserInput: waitingOnUser,
          priorRecoveryTurns: priorBashRecoveries,
        });

        if (bashRecovery.notifyHuman) {
          persistCloseCardGateSystemMessage(
            sessionId,
            buildEphemeralBackgroundBashHaltNotice(outstandingEphemeralShells),
            {
              kind: 'ephemeral_background_bash_halt',
              shells: outstandingEphemeralShells.length,
              recoveries: priorBashRecoveries,
            },
          );
        }

        if (bashRecovery.recover) {
          const attempt = priorBashRecoveries + 1;
          console.warn(
            `[chat] session ${sessionId}: turn ended with ${outstandingEphemeralShells.length} ` +
              `outstanding background Bash shell(s); dispatching recovery continuation ${attempt}`,
          );
          await runWorktreeAutoCommitAndDrainTail(false);
          scheduleContinuation(0, (resume) => {
            void resume({
              type: 'chat',
              agentId,
              sessionId,
              content: buildEphemeralBackgroundBashRecoveryPrompt(),
              _autoContinuation: true,
              _continuationDepth: continuationDepth + 1,
              _chainStartedAtMs: chainStartedAtMs,
              _chainUserContent: chainUserContent,
              _spawnCwd: effectiveCwd,
              _ephemeralBashRecovery: attempt,
            } as InternalChatMessage).catch((err: unknown) => {
              const message = err instanceof Error ? err.message : String(err);
              console.error('[ephemeral-bash-recovery] Continuation dispatch failed:', message);
              drainQueue(sessionId);
            });
          });
          return;
        }

        // The turn is genuinely over. If it parked work in Hub-owned background
        // shells, say so in the transcript: the watch loop will wake this
        // session when they finish, and without a line here the silence in
        // between is indistinguishable from the crash this feature exists to
        // fix. Unlike the ephemeral-Bash case above, ending the turn is the
        // correct thing to do — so this informs rather than recovers.
        if (!msg._backgroundShellWake) {
          try {
            const watched = listWatchedBackgroundShells?.(sessionId) ?? [];
            if (watched.length > 0) {
              persistCloseCardGateSystemMessage(sessionId, buildWatchTurnEndNotice(watched), {
                kind: 'background_shell_watch_armed',
                shellIds: watched.map((shell) => shell.id),
              });
            }
          } catch (err: unknown) {
            console.warn(
              '[bg-watch] turn-end notice failed:',
              err instanceof Error ? err.message : String(err),
            );
          }
        }

        const endedDuringTurn = readHeldBackgroundShells(sessionId);
        if (endedDuringTurn.length > 0) {
          try {
            persistCloseCardGateSystemMessage(
              sessionId,
              buildHeldCompletionsTurnEndNotice(endedDuringTurn),
              {
                kind: 'background_shell_finished_in_turn',
                shellIds: endedDuringTurn.map((shell) => shell.id),
              },
            );
          } catch (err: unknown) {
            console.warn(
              '[bg-watch] finished-in-turn notice failed:',
              err instanceof Error ? err.message : String(err),
            );
          }
        }

        if (unattendedRun) {
          // Before the tail below, which starts Finalize at the level this sets.
          await endUnattendedTurn(
            {
              sessionId,
              text: rawFinalContent,
              asked: askedOfPerson,
              willResume:
                (listWatchedBackgroundShells?.(sessionId) ?? []).length > 0 ||
                endedDuringTurn.length > 0,
            },
            turnOrg,
          );
        }

        // Isolated (git worktree) + Claude: give the filesystem a moment to settle
        // after the CLI exits before `git status` / `gh`. The old flow ran auto-commit
        // from the HTTP stop hook immediately; if git still looked clean, the hook
        // path marked the session "handled" and proc skipped — no `changes_ready`
        // / Create PR banner even with Isolated ON.
        // Never auto-start Finalize on a turn that ends with an open question:
        // shipping would answer it on the user's behalf.
        await runWorktreeAutoCommitAndDrainTail(!waitingOnUser);
      };
      cliIo.onClose(releasingAfter(() => closeAdmission?.(), onTurnClose));

      cliIo.onError((err: Error) => {
        spawnErrored = true;
        // A stale error must not alter a newer turn's task or error gate.
        if (activeProcesses.get(sessionId) !== activeHandle) return;
        try {
          S.updateSessionLastTurnError.run(`${engine} failed to spawn`, sessionId);
        } catch {}
        if (activeProcesses.get(sessionId) === activeHandle) {
          activeProcesses.delete(sessionId);
        }
        // Also clean up the per-spawn system-prompt temp file when
        // spawn itself fails (e.g. ENOENT before exec). The close
        // handler will still fire, but it runs after this and we want
        // the rm to happen even if a later handler short-circuits.
        if (systemPromptFileCleanup) {
          systemPromptFileCleanup();
          systemPromptFileCleanup = null;
        }
        try {
          S.deleteActiveTask.run(sessionId);
        } catch {}
        const engineLabel =
          engine === 'cursor-agent'
            ? 'cursor agent'
            : engine === 'gemini-cli'
              ? 'gemini'
              : engine === 'codex-cli'
                ? 'codex'
                : engine === 'grok-cli'
                  ? 'grok'
                  : engine === 'muse-code'
                    ? 'muse'
                    : 'claude';
        // Point the user at the correct config key. ENOENT here almost always
        // means the configured bin path is wrong (wiki: "Spawn PATH Propagation").
        const configKey =
          engine === 'cursor-agent'
            ? 'cursorBin'
            : engine === 'gemini-cli'
              ? 'geminiBin'
              : engine === 'codex-cli'
                ? 'codexBin'
                : engine === 'grok-cli'
                  ? 'grokBin'
                  : engine === 'muse-code'
                    ? 'museBin'
                    : 'claudeBin';
        const errnoCode = (err as NodeJS.ErrnoException).code;
        // Node reports ENOENT against the command when *either* the binary or
        // the cwd is missing. Re-check the cwd here so the user gets an
        // actionable message instead of being misdirected to the bin path.
        const cwdMissing = errnoCode === 'ENOENT' && !existsSync(effectiveCwd);
        const hint = cwdMissing
          ? ` — working directory does not exist: ${effectiveCwd}. Update the project's "cwd" in Settings or create the directory.`
          : errnoCode === 'ENOENT'
            ? ` — binary not found at ${bin}. Update ${configKey} in Settings or ~/.agent-hub/data/config.json.`
            : errnoCode === 'EACCES'
              ? ` — ${bin} is not executable. Update ${configKey} or chmod +x it.`
              : '';
        const errText = `Failed to spawn ${engineLabel}: ${err.message}${hint}`;
        saveErrorMessage(sessionId, assistantMsgId, engine, model, errText);
        broadcast({
          type: 'error',
          messageId: assistantMsgId,
          sessionId,
          error: errText,
        });
        try {
          notifyFinalizeSessionSpawnFailed(sessionId);
        } catch (notifyErr) {
          console.warn(
            `[chat] finalize spawn-failed notify threw for ${sessionId}: ${
              notifyErr instanceof Error ? notifyErr.message : String(notifyErr)
            }`,
          );
        }
        drainQueue(sessionId);
      });
    } finally {
      releaseProjectTurn?.();
      if (undeliveredPendingContext) {
        restoreUndeliveredPendingContext(sessionId, undeliveredPendingContext);
      }
      if (turnStartLockHeld) {
        releaseSessionWorktreeLock(sessionId, 'turn-start');
        turnStartLockHeld = false;
      }
      if (persistHook && !persistReported) {
        persistReported = true;
        persistHook(false);
      }
    }
  }

  return {
    // Admission is private to the continuation closures above.
    handleChat: (ws: WebSocketLike | null, msg: InternalChatMessage) => handleChat(ws, msg),
    saveErrorMessage,
    createCursorChat,
    initMultiAgent: () =>
      initSessionMultiAgent({
        stmts: stmts!,
        broadcast,
        getEnrichedAgent,
        buildEnrichedPrompt: async (agent) => {
          const project = findAgent(agent.id)!.project as ProjectWithCommands;
          return buildEnrichedPrompt(project, agent as AgentWithModel, {
            hasGithubRemote: await projectHasGithubRemote(project),
            useWorktree: false,
            isFirstMessage: false,
            // Advisor reviews/advises; the executor ships. No branch/ship guidance.
            omitDevLifecycle: true,
            _getEnrichedAgent: getEnrichedAgent,
          });
        },
        getClaudeBin,
        getCursorBin,
        getGeminiBin,
        getCodexBin,
        getGrokBin,
        getConfig: () => config,
        getMaxQueueSize: () => MAX_QUEUE_SIZE,
        runExecutorTurn: (ws, internalMsg) => handleChat(ws, internalMsg),
        beginLocalTurnSnapshot: (sessionId, turnId, folder) =>
          desktopRunnerSystemPromptFor(sessionId) === undefined
            ? (beginLocalTurnSnapshot?.(sessionId, turnId, folder) ?? null)
            : null,
      }),
  };
}

import { seedFixtureBrowserDialogs } from './preview-fixture/browser-dialogs.js';
import './second-hub-boot.js';
import { installLogCapture, setLogBroadcast } from './server-log.js';
installLogCapture(); // Must be first — captures all subsequent console output
import { editQueuedMessage, type QueueEditRefusal } from './queue-item-edit.js';
import { initLogShipperFromEnv } from './log-shipper.js';

import express from 'express';
import { startEmbeddingMaintenance } from './wiki-embeddings.js';
import type { Request, Response, NextFunction } from 'express';
import { createServer } from 'http';
import { applyKeepAliveTimeout } from './http-keep-alive.js';
import createWebSocket from './websocket.js';
import cors from 'cors';
import { EXPO_WEB_DEV_PORT, corsOptions, getAllowedOrigins } from './cors-config.js';
import { createJsonCompression } from './http-compression.js';
import { exec } from 'child_process';
import type { ChildProcess } from 'child_process';
import { promisify } from 'util';
import { existsSync, mkdirSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { v4 as uuidv4 } from 'uuid';
import { stmts, initDb, getDb, currentDbHandle } from './db.js';
import { startDbCheckpointScheduler } from './db-checkpoint.js';
import { reconcileOrphanedTasks, scheduleOrphanResumes } from './orphaned-tasks.js';
import type { OrphanResumeDeps } from './orphaned-tasks.js';
import { isBootResumePending } from './boot-resume-pending.js';
import { runsNotHeldByATurn } from './restart-resumes.js';
import { createGitSmartHttpRoutes } from './git-host/smart-http.js';
import createGitHostRoutes from './routes/git-host.js';
import createSecurityAuditRoutes from './routes/security-audit.js';
import createCiRunsRoutes from './routes/ci-runs.js';
import createProjectStatsRoutes from './routes/project-stats.js';
import createProjectSpendRoutes from './routes/project-spend.js';
import createProjectCostsRoutes from './routes/project-costs.js';
import createBillingEventsRoutes from './routes/billing-events.js';
import createProjectRevenueRoutes from './routes/project-revenue.js';
import createProjectAcquisitionRoutes from './routes/project-acquisition.js';
import { VISITOR_SOURCES_CRON, syncSignUpPages } from './project-acquisition.js';
import createOperationsReportsRoutes from './routes/operations-reports.js';
import createEvidenceLogRoutes from './routes/evidence-log.js';
import { BILLING_CHECKS_CRON, createBillingSiteChecks } from './billing/billing-site-watch.js';
import { OUTREACH_CHECKS_CRON, createOutreachSiteChecks } from './outreach-site-watch.js';
import { SECURITY_CHECKS_CRON, createSecurityChecks } from './security-checks.js';
import {
  SECURITY_FIXES_TICK_MS,
  createSecurityFixes,
  initSecurityFixApproval,
  onSecurityFixChange,
} from './security-fixes.js';
import { onSecurityFindings } from './security-findings.js';
import { inOrgFindProject, orgBroadcast } from './org-work.js';
import { sendEmailResult } from './email-sender.js';
import { OPERATIONS_REPORTS_CRON, createOperationsReports } from './operations-report.js';
import { backfillSpendLedger } from './spend-ledger.js';
import { runStoredSecretCleanup } from './stored-secret-cleanup.js';
import createPullsNativeRoutes from './routes/pulls-native.js';
import createSessionHandoffRoutes from './routes/session-handoffs.js';
import createPrEnvironmentShareRoutes from './routes/pr-environment-share.js';
import createPrEnvironmentSettingsRoutes from './routes/pr-environment-settings.js';
import createProjectAutonomyRoutes from './routes/project-autonomy.js';
import './project-autonomy-owner.js';
import './project-spend-limit.js';
import './project-total-spend-limit.js';
import { SPEND_LIMIT_NOTICES_CRON, createSpendLimitNotices } from './spend-limit-notices.js';
import { refreshGitHostNotifyConfigs } from './git-host/lifecycle.js';
import { hostedBarePathForProject } from './git-host/repo-store.js';
import { notifyMirrorPush } from './git-host/mirror.js';
import { startMirrorReconcilePoller } from './git-host/reconcile.js';
import {
  maybeRunPushCi,
  maybeRunPrCi,
  handleHostedRepoPush,
  setChecksPassedHook,
  setPrChecksFailedHook,
  setMergeChecksFailedHook,
  setDefaultBranchBreakageHook,
  runMergeCheck,
} from './git-host/push-ci.js';
import { maybeDispatchDefaultBranchFix } from './finalize/default-branch-autofix.js';
import { startDefaultBranchWatcher } from './git-host/default-branch-watcher.js';
import { runDueScheduledChecks } from './scheduled-checks/scheduler.js';
import { maybeRunPushSecurityScan } from './security-audit/on-push.js';
import { startScheduledSecurityScanner } from './security-audit/scheduled-scan.js';
import type { SecurityAutofixDeps } from './security-audit/autofix.js';
import { createSecurityAuditStore } from './security-audit/findings-store.js';
import { createScanFindingsStore } from './security-audit/scan-findings-store.js';
import { recordRecentPush } from './git-host/recent-pushes.js';
import { createNativePrService } from './native-pr/service.js';
import {
  createOrgScopedPrEnvironmentService,
  createPrEnvironmentService,
  type PrEnvironmentOrgContext,
  type PrEnvironmentDto,
  createPrEnvironmentStore,
  onPrEnvironmentRuntimeRegistered,
} from './preview/pr-environments.js';
import { hasPreviewConfigAtSha, probePreviewConfigAtSha } from './preview/pr-environment-config.js';
import { readNativePrState } from './preview/pr-environment-native.js';
import { registerPrEnvironmentRuntime } from './preview/pr-environment-runtime-setup.js';
import { bareRepoPath, hostedRepoExists, isAgentHubHosted } from './native-pr/host.js';
import { revParse } from './native-pr/git-read.js';
import { tryAutoMergeArmedNativePr } from './native-pr/auto-merge-armed.js';
import { startScheduledAutoMergeTicker } from './native-pr/scheduled-auto-merge.js';
import { maybeRunPrAutoReview } from './native-pr/auto-review.js';
import { prActorLabel } from './native-pr/author-user.js';
import { autoUpdateDriftedPrs } from './native-pr/auto-update.js';
import {
  autoResolveOnBaseMoved,
  autoResolveOnChecksFailed,
  autoResolveOnHeadChanged,
  autoResolveOnMergeChecksFailed,
  maybeAutoResolvePr,
  type AutoResolveDeps,
} from './native-pr/auto-resolve.js';
import {
  initProjects,
  migrateAhwDirectories,
  getProjects,
  setProjects,
  findProject,
  findProjectIn,
  listProjectsIn,
  findAgent,
  allAgents,
  getEnrichedAgent,
  getProjectDataDir,
  resolveProjectSkillsDir,
  saveProjects,
  reloadProjects,
  retireIntakeAgents,
  ensureSkillBuilderAgents,
  ensureQaAgents,
  ensureReviewerAgents,
  ensureContextFiles,
  migrateProjectSkillDirectories,
} from './project-model.js';
import { backfillSkillBuilderAgents } from './migrations/backfill-skill-builder-agents.js';
import { backfillQaAgents } from './migrations/backfill-qa-agents.js';
import { scheduleAll, runClaude } from './heartbeat.js';
import { startSlack } from './slack.js';
import { startStalePrChecker } from './stale-pr-check.js';
import { ensureOperatorBaseBranch } from './autonomous.js';
import {
  startReplayRetentionSweeper,
  RETENTION_SWEEP_INTERVAL_MS,
} from './replays/replay-retention-sweeper.js';
import { startRumSegmentRetentionSweeper } from './replays/rum-segment-retention-sweeper.js';
import { collectRetentionOverrides } from './replays/replay-config.js';
import {
  createRumLifecycleState,
  reconcileRumLifecycle,
} from './replays/rum-lifecycle-reconciler.js';
import config, { defaultModelForEngine, refreshShellPath } from './config.js';
import { seedFixtureAgentWorkspaces } from './preview-fixture/agent-workspaces.js';
import { seedBulkAccounts } from './preview-fixture/bulk/accounts.js';
import { seedFixtureCaseGate } from './preview-fixture/case-gate.js';
import { seedFixtureInfraRules } from './preview-fixture/infra-alerts.js';
import { seedFixtureSignals } from './preview-fixture/signals.js';
import { seedFixtureSignalsOwnerLeft } from './preview-fixture/signals-owner-left.js';
import { seedFixtureEscapedDefects } from './preview-fixture/escaped-defects.js';
import {
  seedFixtureCheckProposals,
  seedFixtureOldChatQuotes,
} from './preview-fixture/check-proposals.js';
import { seedFixtureAcceptanceCases } from './preview-fixture/acceptance-cases.js';
import { seedFixturePipelineMetrics } from './preview-fixture/pipeline-metrics.js';
import { seedFixtureQaEngineFaults } from './preview-fixture/qa-engine-faults.js';
import { seedFixtureQaLogins } from './preview-fixture/qa-logins.js';
import { seedFixtureQaVideos } from './preview-fixture/qa-videos.js';
import { seedFixtureForwardCards } from './preview-fixture/forward-cards.js';
import { seedFixtureDiskAlerts } from './preview-fixture/disk-full.js';
import { seedFixtureEngineLimits } from './preview-fixture/engine-limits.js';
import { seedFixtureGithubAuthor } from './preview-fixture/github-author.js';
import { seedFixtureLandingRuns } from './preview-fixture/landing-runs.js';
import { seedFixtureRestartResumes } from './preview-fixture/restart-resumes.js';
import { seedFixtureRepository } from './preview-fixture/repository.js';
import { previewFixtureRequest, seedPreviewFixture } from './preview-fixture/seed.js';
import { seedSelfRunningProjects } from './preview-fixture/self-running.js';
import {
  createPreviewFixtureReadiness,
  previewBulkEnabled,
  previewFixtureEnabled,
} from './preview-fixture/readiness.js';
import { setDesignFileHeaders, setUploadHeaders } from './active-content-headers.js';
import { resolveUploadsDir } from './uploads-dir.js';
import { migrateLegacyUploads } from './uploads-migration.js';
import { createObjectUploadFallback, createUploadStore } from './upload-store.js';
import { runDockerCommand } from './preview/docker-run.js';
import { createDockerLeftoverSweep } from './preview/docker-leftover-sweep.js';
import { createSessionDockerOwnership } from './preview/session-docker-ownership.js';
import { readDockerDiskUsedPercent } from './preview/unused-volume-reaper.js';
import { SessionEnvManager, type SessionEnvEnsureOpts } from './session-env/session-env-manager.js';
import { allocateEphemeralHostPort } from './session-env/ephemeral-host-port.js';
import { HostWorktreeIo, type SessionWorktreeIo } from './session-env/worktree-io.js';
import { setSessionWorktreeIoResolver } from './session-worktree-io.js';
import {
  enrichSessionForClient as enrichSessionForClientForEpic,
  setSessionProjectResolver,
  setRunnerSessionResolver,
} from './session-checkpoint-rewind.js';
import { resolveSessionStartupCommands } from './session-env/session-startup-hooks.js';
import {
  emitSessionStartupProgress,
  emitSessionWorkspaceProgress,
} from './session-env/session-env-progress.js';
import { SESSION_WORKSPACE_PREP_DETAIL } from '../shared/utils/sessionEnvLaunch.js';
import { ensureReviewerGhConfigDir } from './spawn-github-credentials.js';
import { authMiddleware } from './auth.js';
import { initOrgsDb, orgDataDir, getActiveOrgId, getAllOrgs } from './orgs.js';
import { getUserById, migrateAuthRecordIfNeeded } from './users-store.js';
import { maybeAutoProvisionOwner } from './auth-bootstrap.js';
import { getProjectMode, sessionUsesWorktree } from './project-mode.js';
import { resolveSessionWorktreePath } from './session-env/workflow-session-env.js';
import {
  isSessionWorktreeLocked,
  setSessionWorktreeLockReleasedHook,
} from './session-worktree-lock.js';
import { isTurnTailPending } from './session-turn-tail.js';
import { reserveBranch } from './session-branch-follow.js';
import { prepareLocalSessionWorktree } from './desktop-runner/local-code-mode-folder.js';
import {
  ensureSessionWorkspace,
  provisionCheckoutDependencies,
  switchSessionWorkspaceBranch,
  sessionWorkspaceNeedsProvisionProgress,
  type OnBaseBranchAdvancedFn,
} from './worktree.js';
import { applySessionCommitIdentity } from './commit-identity.js';
import { handleWorktreeFailure } from './worktree-failure.js';
import {
  installShutdownHandlers,
  isServerShuttingDown,
  registerShutdownTask,
} from './process-groups.js';
import { installUnhandledRejectionLogger } from './unhandled-rejection.js';
import { installFetchDispatcher } from './fetch-dispatcher.js';
import { closeAllBrowserSessions } from './browser.js';
import { markServerShutdownTermination } from './process-termination.js';
import { cancelSessionChatRun } from './session-chat-cancel.js';
import { holdQueuedMessagesOnStop } from './held-queued-messages.js';
import { trustProxyValueFromEnv } from './trust-proxy.js';
import { uriDecodeGuard, uriErrorHandler } from './uri-error-handler.js';
import { publicCorsErrorHandler } from './public-cors-error-handler.js';
import { jsonBodyErrorHandler } from './json-body-error-handler.js';
import createNoteRoutes from './routes/notes.js';
import createWikiRoutes from './routes/wiki.js';
import createLogSourceRoutes from './routes/log-sources.js';
import createLogMetricsRoutes from './routes/log-metrics.js';
import createLogSettingsRoutes from './routes/log-settings.js';
import createLogIngestRoutes from './routes/log-ingest.js';
import createLogQueryRoutes from './routes/log-query.js';
import createLogIssueRoutes from './routes/log-issues.js';
import createMemoryRoutes from './routes/memory.js';
import createMemoryProposalRoutes from './routes/memory-proposals.js';
import createToolErrorRoutes from './routes/tool-errors.js';
import createDesignRoutes from './routes/designs.js';
import createSkillRoutes, { DEFAULT_SKILLS_DIR, syncSkillsToClaude } from './routes/skills.js';
import { resolveGlobalSkillsDir } from './global-skills-dir.js';
import createBackgroundAgentRoutes from './routes/background-agents.js';
import createSessionDispatchRoutes, {
  dispatchProjectSession,
  publishForwardStartedElsewhere,
} from './routes/session-dispatch.js';
import createSessionForwardCheckRoutes from './routes/session-forward-check.js';
import createOrchestrateLaunchRoutes from './routes/orchestrate-launch.js';
import { OrchestrateLaunchStore } from './orchestrate-launch-store.js';
import { OrchestrateAutoStarter, setOrchestrateAutoStarter } from './orchestrate-auto-start.js';
import { ownerCanUseProject } from './session-forward-check.js';
import { initBackgroundAgentSessionHook } from './background-agent-session.js';
import { initAgentChannels, observeBroadcastForAgentChannels } from './hub-chat-agent-channels.js';
import { initHubRelay, observeBroadcastForHubRelay } from './hub-relay.js';
import {
  initEpicSiblingRebase,
  observeBroadcastForEpicSiblingRebase,
} from './epic-sibling-rebase.js';
import createCorrectionCheckRoutes from './routes/correction-checks.js';
import createHighlightRoutes from './routes/highlight.js';
import createFindingCheckSuggestionRoutes from './routes/finding-check-suggestions.js';
import { observeBroadcastForCorrectionChecks } from './correction-checks.js';
import createBoardRoutes from './routes/board.js';
import createConfigRoutes from './routes/config.js';
import createSessionRoutes, { summarizeTranscript, buildTranscript } from './routes/sessions.js';
import createProjectRoutes from './routes/projects.js';
import createProjectBrandingRoutes from './routes/project-branding.js';
import {
  createProjectVisibilityGate,
  resolveVisibilityCaller,
} from './project-visibility-middleware.js';
import { filterVisibleProjects } from './project-visibility.js';
import { isInternalSystemProject } from '../shared/utils/hub.js';
import { isAwaitingUserReply } from '../shared/utils/userInputRequest.js';
import {
  cascadeDeleteUserPrivateProjects,
  deleteProjectScopedRows,
} from './project-owner-cascade.js';
import { syncAllHubProjects, type HubProjectSyncDeps } from './hub-project-sync.js';
import { buildLinkedProjectRow } from './linked-project-row.js';
import { localLinkBusySessions } from './remote-project-link.js';
import createPreviewSecretsRoutes from './routes/preview-secrets.js';
import createProjectAwsRoutes from './routes/project-aws.js';
import createInfraRoutes from './routes/infra.js';
import createInfraAlertRoutes from './routes/infra-alerts.js';
import createInfraAlertRoutingRoutes from './routes/infra-alert-routing.js';
import createInfraHealthRoutes from './routes/infra-health.js';
import createInfraHealthIngestRoutes from './routes/infra-health-ingest.js';
import createDevServerWizardRoutes from './routes/dev-server-wizard.js';
import createRumWizardRoutes from './routes/rum-wizard.js';
import createVotingWizardRoutes from './routes/voting-wizard.js';
import createLogsWizardRoutes from './routes/logs-wizard.js';
import createInfraWizardRoutes from './routes/infra-wizard.js';
import createRumClientRoutes from './routes/rum-clients.js';
import createPreviewInstancesRoutes from './routes/preview-instances.js';
import createProvisioningRoutes from './routes/provisioning.js';
import createJobRoutes from './routes/jobs.js';
import createAgentRoutes from './routes/agents.js';
import createOrgRoutes from './routes/orgs.js';
import createDashboardRoutes from './routes/dashboard.js';
import createUploadRoutes from './routes/uploads.js';
import createArtifactRoutes from './routes/artifacts.js';
import createVerificationEvidenceRoutes from './routes/verification-evidence.js';
import createPullIntentRoutes from './routes/pull-intent.js';
import createBackgroundShellRoutes from './routes/background-shells.js';
import createScriptBrowserRoutes from './routes/script-browser.js';
import createSessionPollerRoutes from './routes/session-pollers.js';
import { SessionPollerStore } from './session-pollers/session-poller-store.js';
import {
  isPollerBlockedByUserInput,
  SESSION_POLLER_UPDATED_EVENT,
  SessionPollerScheduler,
  pollerBlockedReasonFromMessages,
  pollerRunReply,
} from './session-pollers/session-poller-scheduler.js';
import { summarizeActivePollers } from '../shared/utils/sessionPoller.js';
import createSessionDiscardRoutes from './routes/session-discard.js';
import createSessionSidebarRoutes from './routes/session-sidebar.js';
import createSessionSpawnedRoutes from './routes/session-spawned.js';
import createSessionContextUsageRoutes from './routes/session-context-usage.js';
import createTranscribeRoutes from './routes/transcribe.js';
import createVoiceNoteSummaryRoutes from './routes/voice-note-summary.js';
import createMiscRoutes, { createHealthRoute } from './routes/misc.js';
import createReleasesRoutes from './routes/releases.js';
import { createApiDocsRoutes } from './routes/api-docs.js';
import createHookRoutes from './routes/hooks.js';
import createToolApprovalRoutes from './routes/tool-approval.js';
import createGeminiAuthRoutes from './routes/gemini-auth.js';
import createPerUserEngineAuthRoutes from './routes/per-user-engine-auth.js';
import createPerUserMuseAuthRoutes from './routes/per-user-muse-auth.js';
import { failStuckFinalizeRunsOnBoot } from './finalize/boot-recovery.js';
import {
  finalizeQaEnvironments,
  initFinalizeQaEnvironments,
  reconcileFinalizeQaEnvironments,
} from './finalize/qa-environment-setup.js';
import { heldFinalizeTurnPhaseDetail } from './finalize/machine-wait.js';
import { rerunInterruptedCiOnBoot } from './git-host/push-ci-boot-rerun.js';
import {
  noteRunNotRestarted,
  retriggerInterruptedFinalizeRunsOnBoot,
  type InterruptedFinalizeRun,
} from './finalize/boot-retrigger.js';
import createSlackRoutes from './routes/slack.js';
import createSupportTicketRoutes from './routes/support-tickets.js';
import createSupportTicketsOverviewRoutes from './routes/support-tickets-overview.js';
import createFinalizeRoutes from './routes/finalize.js';
import createFinalizeParityRoutes from './routes/finalize-parity.js';
import createFinalizeQuarantineRoutes from './routes/finalize-quarantine.js';
import createLocalBranchMergeRoutes from './routes/local-branch-merge.js';
import createDefaultBranchSyncRoutes from './routes/default-branch-sync.js';
import { startDefaultBranchSyncer } from './default-branch-sync.js';
import createFinalizeLandingWaitRoutes from './routes/finalize-landing-waits.js';
import createFinalizeConvergenceChoiceRoutes from './routes/finalize-convergence-choice.js';
import createFinalizeDisputeRulingRoutes from './routes/finalize-dispute-ruling.js';
import createEpicManagerMessageRoutes from './routes/epic-manager-message.js';
import createEpicManagerHoldRoutes from './routes/epic-manager-holds.js';
import { drainedQueueChatMessage, type DrainedQueueRow } from './queued-turn-kind.js';
import createFinalizeFindingReplyRoutes from './routes/finalize-finding-replies.js';
import createOnDemandReviewRoutes from './routes/on-demand-review.js';
import { createOnDemandReviewService } from './on-demand-review/service.js';
import { listReviewBranches } from './on-demand-review/branches.js';
import { collectWorkingTreeReviewDiff } from './on-demand-review/working-tree-diff.js';
import { runReviewerTurn } from './finalize/in-session-reviewer.js';
import { buildInSessionReviewerDeps } from './finalize/orchestrator-deps.js';
import { defaultOriginFor } from './desktop-runner/finalize-handoff.js';
import { resolveFinalizeBaseBranchForCard } from './finalize/resolve-base-branch.js';
import createFinalizeTestInventoryRoutes from './routes/finalize-test-inventory.js';
import createDefaultBranchHealthRoutes from './routes/finalize-default-branch-health.js';
import createProductionEnvironmentRoutes from './routes/production-environment.js';
import createProductionDomainRoutes from './routes/production-domain.js';
import createBillingPlansRoutes from './routes/billing-plans.js';
import createBillingConnectionRoutes from './routes/billing-connection.js';
import createProductionEdgeRoutes from './routes/production-edge.js';
import createProductionMailRelayRoutes from './routes/production-mail-relay.js';
import createMailSinkRoutes from './routes/mail-sink.js';
import createProductionEmailRoutes from './routes/production-email.js';
import createRunningEnvironmentsRoutes from './routes/running-environments.js';
import createFinalizeQaSetupRoutes from './routes/finalize-qa-setup.js';
import createFinalizeWizardRoutes from './routes/finalize-wizard.js';
import createFinalizeCiConfigRoutes from './routes/finalize-ci-config.js';
import createFeatureMapRoutes from './routes/feature-map.js';
import createProjectRulesRoutes from './routes/project-rules.js';
import createDeploymentRoutes from './routes/deployments.js';
import { recoverInFlightDeployments } from './deploy/deploy-orchestrator.js';
import { prepareDeploymentCheckout } from './deploy/deployment-checkout.js';
import {
  buildDeployOrchestratorDeps,
  maybeRunDeployTriggers,
} from './deploy/deploy-trigger-hook.js';
import { initDeployPersonApproval } from './deploy/deploy-person-approval.js';
import { createHubDeployHealthWatch } from './deploy/deploy-health-setup.js';
import { HEALTH_POLL_MS } from './deploy/deploy-health.js';
import { initDeploySchedules } from './deploy/deploy-schedule-ticker.js';
import { initReleaseGates, requestReleaseGateSweep } from './deploy/release-gate-ticker.js';
import { initDailySummarySchedules } from './daily-summary-schedule.js';
import { migrateDailySummarySchedules } from './hub-chat-daily-summary-migration.js';
import { runChannelDigestTick } from './hub-chat-digests.js';
import createReleaseNotificationSettingsRoutes from './routes/release-notification-settings.js';
import createRunnerRoutes from './finalize/runner-routes.js';
import { recordJobResourceSummary } from './finalize/metrics.js';
import { saveEnvironmentBoot } from './finalize/environment-boot-metrics.js';
import { createEnvironmentLayerCacheStore } from './finalize/environment-layer-cache-store.js';
import { reconcileFleetCapacity, startFleetScaler } from './finalize/runner-fleet-scaler.js';
import createInstanceBackupRoutes from './routes/instance-backup.js';
import createPrActionRoutes from './routes/pr-actions.js';
import createPrListRoutes from './routes/pr-list.js';
import createPrResolveRoutes from './routes/pr-resolve.js';
import createPrReviewSessionRoutes from './routes/pr-review-session.js';
import createPrDiscussRoutes from './routes/pr-discuss.js';
import createBugReportRoutes from './routes/bug-reports.js';
import createReplayRoutes from './routes/replays.js';
import createReplaysDashboardRoutes from './routes/replays-dashboard.js';
import createRumSessionsRoutes from './routes/rum-sessions.js';
import createAuthRoutes from './routes/auth.js';
import createMeTodosRoutes from './routes/me-todos.js';
import createOrgTodosRoutes from './routes/org-todos.js';
import createMeRemindersRoutes from './routes/me-reminders.js';
import createNotificationsRoutes from './routes/notifications.js';
import createQaRunRoutes from './routes/qa-runs.js';
import createCardAcceptanceCaseRoutes from './routes/card-acceptance-cases.js';
import createSignalCardRoutes from './routes/signal-cards.js';
import createEscapedDefectRoutes from './routes/escaped-defects.js';
import createCheckProposalRoutes from './routes/check-proposals.js';
import { SIGNAL_SESSIONS_CRON, sweepWaitingSignalSessions } from './signals/signal-sessions.js';
import createQaGoneRoutes from './routes/qa-gone.js';
import createQaHistoryRoutes from './routes/qa-history.js';
import createQaRunVideoRoutes from './routes/qa-run-video.js';
import { installQaRunVideo, startQaRunVideoSweeps } from './qa-run-video.js';
import createQaEnvironmentRoutes from './routes/qa-environments.js';
import { endInterruptedQaReadinessChecks } from './qa-readiness.js';
import {
  reportsEndedReadinessCheck,
  wakeReadinessWaiters,
  type QaReadinessWakeDeps,
} from './qa-readiness-wake.js';
import { initQaTurnOns, observeBroadcastForQaTurnOn, sweepQaTurnOns } from './qa-setup-turn-on.js';
import { observeBroadcastForQaSetupOffer } from './qa-setup-offer.js';
import createQaSetupWizardRoutes from './routes/qa-setup-wizard.js';
import createSetupRecordRoutes from './routes/setup-records.js';
import createProductionDatabaseRoutes from './routes/production-database.js';
import createProjectGoalsRoutes from './routes/project-goals.js';
import createLaunchOptionsRoutes from './routes/launch-options.js';
import createLaunchRunRoutes from './routes/launch-run.js';
import { createLaunchRunner, defaultLaunchParts, LAUNCH_RUN_TICK_MS } from './launch-run.js';
import { onLaunchRunChange } from './launch-run-wake.js';
import createOutreachRoutes from './routes/outreach.js';
import { outreachApiGuard } from './outreach-agent.js';
import { OUTREACH_TICK_MS, createOutreach, outreachEvent } from './outreach.js';
import { initOutreachPlatform } from './outreach-platform.js';
import { initOutreachApproval } from './outreach-send.js';
import { onOutreachChange } from './outreach-wake.js';
import createProductOwnerRoutes from './routes/product-owner.js';
import {
  createProductOwner,
  defaultProductOwnerParts,
  PRODUCT_OWNER_TICK_MS,
} from './product-owner.js';
import { onProductOwnerChange } from './product-owner-wake.js';
import { GOAL_MEASURES_CRON, recordGoalMeasures } from './project-goals.js';
import createProjectSetupStatusRoutes from './routes/project-setup-status.js';
import {
  UNATTENDED_SETUP_SWEEP_CRON,
  initUnattendedSetups,
  sweepUnattendedSetups,
} from './unattended-setup.js';
import createQaReadinessRoutes from './routes/qa-readiness.js';
import { createQaEnvironmentRunRecovery, initQaEnvironmentRuns } from './qa-environment-runs.js';
import { closeInterruptedFinalizeQaDrafts } from './finalize/qa-plan-source.js';
import { closeInterruptedAcceptanceCaseDrafts } from './card-case-drafting.js';
import { setCaseApprovalDefaultLookup } from './case-approval-default.js';
import {
  configureSessionCaseGate,
  dropSessionCaseHold,
  onSessionQueueChanged,
  sessionCaseHoldBlocksQueue,
} from './session-case-approval.js';
import { heldCaseTurnFlags } from './session-case-holds.js';
import createHubChatRoutes from './routes/hub-chat.js';
import createProjectChatTriggerRoutes from './routes/project-chat-triggers.js';
import createMeDashboardRoutes from './routes/me-dashboard.js';
import createMeHubRoutes from './routes/me-hub.js';
import createHubRelayRoutes from './routes/hub-relay.js';
import { releaseArchivedSessionResources } from './session-archive-resources.js';
import createMeServerAgentOfferRoutes from './routes/me-server-agent-offers.js';
import { runProactiveTick, type ProactiveDeps } from './proactive/check.js';
import { noteBroadcastForProactive } from './proactive/events.js';
import createMeNotificationPreferencesRoutes from './routes/me-notification-preferences.js';
import createMeToursRoutes from './routes/me-tours.js';
import createSessionFolderRoutes from './routes/session-folders.js';
import createProjectGroupRoutes from './routes/project-groups.js';
import createMeBrowserProfilesRoutes from './routes/me-browser-profiles.js';
import createUserRulesRoutes from './routes/user-rules.js';
import createApprovalsRoutes from './routes/approvals.js';
import { clearSessionApprovalGrants } from './approval-requests.js';
import { ALWAYS_ASK_SWEEP_MS, initAlwaysAsk, sweepWaitingApprovals } from './always-ask.js';
import { initAlwaysAskAgent, withdrawSessionRequests } from './always-ask-agent.js';
import { postSessionSystemNote } from './finalize/desktop-reviewer.js';
import createLocalRemoteHubsRoutes from './routes/local-remote-hubs.js';
import createDesktopSetupRoutes from './routes/desktop-setup.js';
import { runOneShotPrompt } from './one-shot-spawn.js';
import { tmpdir as osTmpdir } from 'node:os';
import createDesktopRunnersRoutes from './routes/desktop-runners.js';
import createChromeExtensionRoutes from './routes/chrome-extension.js';
import { chromeExtensionRegistry } from './chrome-extension/registry.js';
import {
  installChromeExtensionHub,
  observeBroadcastForChrome,
} from './chrome-extension/hub-wiring.js';
import { setChromeMachineRelay } from './chrome-extension/session-transport.js';
import { chromeSessionLive, requestChromeAccess } from './chrome-extension/chrome-session-grant.js';
import { waitForChromeConnect } from './chrome-extension/chrome-connect-handoff.js';
import createEpicRunTargetRoutes from './routes/epic-run-target.js';
import {
  attachDesktopRunnerWebSocket,
  desktopRunnerKeyOwner,
} from './desktop-runner/hub-websocket.js';
import { desktopRunnerRegistry } from './desktop-runner/registry.js';
import { machinePrivacyMiddleware } from './desktop-runner/machine-privacy.js';
import {
  attachHeldTurnDelivery,
  DesktopHeldTurnStore,
  dropDesktopHeldTurns,
  setDesktopHeldTurnStore,
} from './desktop-runner/held-turns.js';
import { SqliteTurnedOffStore } from './desktop-runner/turned-off-store.js';
import {
  attachDesktopQueueDelivery,
  cancelQueuedMessage,
  desktopQueuedMessageExpiredNote,
  desktopQueuedSessionsForMachine,
  isQueueHeldForBusyMachine,
  releaseBusyMachineHold,
  setDesktopQueuedMessageDropper,
  takeExpiredDesktopQueuedMessages,
} from './desktop-runner/queued-messages.js';
import { desktopTurnSourceLabel } from './desktop-runner/turn-policy.js';
import {
  attachDesktopRunnerStatusBroadcast,
  setDesktopRunnerOwnerLookup,
  desktopAutomationCheck,
  desktopRunnerState,
  desktopRunnerOnline,
  desktopRunnerTarget,
  machineLabel,
} from './desktop-runner/session-runner.js';
import {
  createDesktopRunnerPtyHost,
  mayAttachDesktopTerminal,
  routeDesktopPtyHost,
} from './desktop-runner/terminal-bridge.js';
import {
  addBroadcastTap,
  clearDesktopRunnerSystemPrompt,
  desktopRunnerWorktreeFor,
  emitBroadcastTap,
  setDesktopRunnerSystemPrompt,
  setDesktopRunnerWorktree,
} from './desktop-runner/turn-context.js';
import { createRunnerBaseBranchStore } from './desktop-runner/runner-base-branches.js';
import { attachLocalRunnerHostIpc, type HostProject } from './desktop-runner/local-host.js';
import {
  folderHasActiveWriter,
  folderHasRunningShell,
  sessionWorkFolder,
} from './session-code-files.js';
import { provisionLinkedProjectFolder } from './linked-project-workspace.js';
import {
  collectLocalReviewDiff,
  createLocalReviewTurnRunner,
} from './desktop-runner/local-review-turn.js';
import { runLocalFinalizeGit } from './desktop-runner/local-finalize-git.js';
import { createEnginePreflight } from './desktop-runner/engine-preflight.js';
import {
  createLocalTurnSnapshots,
  type LocalTurnSnapshots,
} from './desktop-runner/turn-snapshot.js';
import { backgroundShellDevServerHost } from './desktop-runner/dev-server-host.js';
import {
  createDesktopPreviewHub,
  localDevServerSpecFromConfig,
  setDesktopPreviewHub,
} from './desktop-runner/hub-preview.js';
import { createDesktopVerifyHub } from './desktop-runner/hub-verify.js';
import { hubDevServerSpecOf } from './desktop-runner/hub-dev-server-spec.js';
import { createDesktopSitePolicyHub } from './desktop-runner/hub-site-policy.js';
import { approvalAnswerTurn, createDesktopApprovalsHub } from './desktop-runner/hub-approvals.js';
import { setHubApprovalClient } from './desktop-runner/desktop-approvals.js';
import { createDesktopFlowSecretsHub } from './desktop-runner/hub-flow-secrets.js';
import { createDesktopWorkspaceHub } from './desktop-runner/hub-workspace.js';
import { createAdoptedBranchStore } from './desktop-runner/adopted-branches.js';
import {
  ensureLocalSessionWorktree,
  localSessionWorktreePath,
  removeLocalSessionFiles,
} from './desktop-runner/local-worktree.js';
import {
  createDesktopWorktreeCleanup,
  setDesktopWorktreeCleanup,
} from './desktop-runner/worktree-cleanup.js';
import {
  createDesktopPreviewScreencast,
  routeDesktopRunBrowserSource,
} from './desktop-runner/hub-screencast.js';
import { listVerificationEvidence, storeVerificationEvidence } from './verification-evidence.js';
import {
  createLocalPreviewManager,
  LOCAL_PREVIEW_SHELL_LABEL,
  nodeLocalPreviewDeps,
  setLocalPreviewContext,
} from './desktop-runner/local-preview.js';
import { setDevtoolsContext } from './devtools/devtools-react.js';
import { SELECTABLE_ENGINES, type SupportedEngine } from './engine-availability.js';
import { isLocalBundledServer } from './local-mode.js';
import { onApiKeysRevoked, verifyApiKey as verifyPersonalApiKey } from './api-keys-store.js';
import createLocalProjectLinkRoutes from './routes/local-project-link.js';
import createHubGatewayRoutes from './routes/hub-gateway.js';
import { startLegacyLinkMigration } from './legacy-link-migration.js';
import {
  createLinkTransferBarrier,
  ensureLinkTransferSchema,
  runnerAdmissionClosed,
  setRunnerBusySessions,
  createRunnerSessionRow,
  isRunnerSessionRow,
  runnerSessionProjectId,
} from './project-link-transfer.js';
import {
  createHubGatewayMiddleware,
  gatewayLinkFor,
  gatewayLinkKey,
  hubGatewayFetch,
  setHubGatewayAgentsListener,
} from './hub-gateway.js';
import {
  agentHasSessionReferences,
  repointLocalSessions,
  syncLinkedRoster,
} from './linked-agent-roster.js';
import { createHubGatewayWs, type RelayDeliveryOptions } from './hub-gateway-ws.js';
import { attachHubGatewayBrowserWs, hubGatewayBrowserWsDeps } from './hub-gateway-browser-ws.js';
import { holdLocalForward } from './local-forward-hold.js';
import { createHubUploadFallback } from './hub-gateway-uploads.js';
import { confirmDevServerCommand, setRemoteHubsChangedNotifier } from './remote-hubs.js';
import { createDevServerCommandApproval } from './desktop-runner/dev-server-approval.js';
import createProjectTransferRoutes from './routes/project-transfer.js';
import createLocalSessionImportRoutes from './routes/local-session-import.js';
import createLocalSessionMoveRoutes from './routes/local-session-move.js';
import createLocalNetworkRoutes from './routes/local-network.js';
import {
  createLocalNetworkGate,
  createSettingsCache,
  installUpgradeGuard,
  localMachineIdentity,
} from './local-network.js';
import {
  devClientOrigins,
  isLoopbackAddress,
  resolveLocalBindHost,
} from '../shared/utils/localNetwork.js';
import createLocalRunningTurnsRoutes from './routes/local-running-turns.js';
import { cancelOrphanedApprovalRequests } from './approvals-store.js';
import createGithubOAuthRoutes from './routes/github-oauth.js';
import createOnePasswordRoutes from './routes/onepassword.js';
import createGoogleOAuthRoutes from './routes/google-oauth.js';
import createGoogleCalendarRoutes from './routes/google-calendar.js';
import createGoogleGmailRoutes from './routes/google-gmail.js';
import createGmailImportanceRoutes from './routes/gmail-importance.js';
import { initGmailImportanceAutoScan } from './gmail-importance.js';
import createGoogleSheetsRoutes from './routes/google-sheets.js';
import createGoogleDriveRoutes from './routes/google-drive.js';
import createGoogleAccountsRoutes from './routes/google-accounts.js';
import createGoogleChatRoutes from './routes/google-chat.js';
import createSlackInboxRoutes from './routes/slack-inbox.js';
import createGoogleChatAccountRoutes from './routes/google-chat-account.js';
import type { AddressInfo } from 'net';
import { getActualPort, setActualPort } from './server-port.js';

import { drainIdleQueuedSessions, isPidAlive, isSessionChatBusy } from './session-chat-busy.js';
import { agentActivity } from './devtools/agent-activity.js';
import { isLocalSessionBusy } from './desktop-runner/local-busy.js';

import { handleMultiAgentCancel } from './session-multi-agent.js';

import { initDesignChat, handleDesignChat, handleDesignCancel } from './design-chat.js';
import { ensureDesignsRoot, getDesign as getDesignStore } from './designs-store.js';
import { sweepOrphanedCursorRuleFiles } from './cursor-rule-registry.js';
import { createSessionDesignFilesHandler } from './session-files-mount.js';
import { createGitHostMediaHandler, validateGitHostMediaToken } from './git-host-media-mount.js';
import { readRepoBlob } from './git-host/repo-read.js';

import {
  initAutoGit,
  autoCommitAndPR,
  resolveSlashSkill,
  setTriggerAutoSessionShip,
  setTriggerUncommittedCommitNudge,
  resolveUserGithubToken,
  resolveOrgOwnerGithubToken,
} from './auto-git.js';
import {
  triggerSessionShip,
  type TriggerSessionShipArgs,
  markSessionFinalizeAutomation,
} from './session-ship.js';
import {
  triggerUncommittedCommitNudge,
  type TriggerUncommittedCommitNudgeArgs,
} from './uncommitted-commit-nudge.js';
import { setReadyToPushAutomationHook } from './finalize/orchestrator.js';
import {
  maybeAutoPushReadyFinalizeRun,
  maybeAutoMergeAfterChecks,
  sweepParkedFinalizeRuns,
  recoverDroppedMergesOnBoot,
  maybeAutoStartFinalizeForSession,
  parkedRunNeedsPerson,
  setFinalizeAutomationRouteDeps,
} from './finalize/automation-runner.js';
import { initWikiDocMergeHook } from './wiki-doc-session.js';

import createChatHandler, { type ChatHandlerDeps, type WebSocketLike } from './chat.js';

import { createPreviewRuntimes } from './preview/preview-runtime-setup.js';
import { buildBackgroundShellEnv } from './background-shells/background-shell-env.js';
import { createBackgroundShellRuntime } from './background-shells/background-shell-runtime-setup.js';
import {
  recomputeSessionState,
  setActivePollerLookup,
  setRunningBackgroundShellLookup,
} from './session-state.js';
import {
  BackgroundShellWatcher,
  WATCH_SWEEP_INTERVAL_MS,
} from './background-shells/background-shell-watcher.js';
import { WAKE_LOG_TAIL_LINES } from './background-shells/background-shell-watch.js';
import type { BackgroundShellRow } from './background-shells/background-shell-runtime.js';
import {
  createPreviewUrlBase,
  resolveDevServerPortClientUrl,
  resolvePreviewHealthHost,
} from './preview/preview-public-url.js';
import { attachDefaultPreviewProxyUpgrade } from './preview/preview-proxy.js';
import { logBrowserCapabilityAtBoot } from './browser-capability.js';
import { PtyHost } from './terminal/pty-host.js';
import { PtySession } from './terminal/pty-session.js';
import { buildTerminalShellEnv } from './terminal/terminal-shell-env.js';
import { sandboxTerminalLaunch } from './terminal/terminal-sandbox.js';
import { attachTerminalWebSocket } from './terminal/terminal-websocket.js';
import { isHostedTerminalEnabled } from './terminal/hosted-terminal.js';
import { attachBrowserScreencastWebSocket } from './browser-screencast-websocket.js';
import { attachQaWatchWebSocket } from './finalize/qa-watch-websocket.js';
import { isFinalizeQaRunSession, watchableQaSession } from './finalize/qa-progress.js';
import { installCloudCapture } from './browser-devtools.js';
import { browserDemoRecorder, demoRecordingFilename } from './browser-demo-recorder.js';
import { saveSessionArtifact } from './artifacts/save-session-artifact.js';
import { defaultAgentPaneBrowserSource } from './agent-pane-screencast.js';
import { startStoredDesktopCleanup } from './desktop/stored-desktop-cleanup.js';
import { resolveDesktopHomeStore } from './desktop/desktop-home-store.js';
import { effectiveBrowserToolsEnabled } from './browser-agent-settings.js';
import { parsePreviewSubdomainHost } from './preview/preview-subdomain-host.js';
import {
  attachPrEnvironmentUpgrade,
  createPrEnvironmentProxyMiddleware,
  presentPrEnvironmentUrl,
  responseHeaderTimeoutFromEnv,
  sendStatusPage,
  type PrEnvironmentProxyDeps,
} from './preview/pr-environment-proxy.js';
import {
  createPrEnvironmentAccessGate,
  prEnvironmentShareStoreFor,
} from './preview/pr-environment-share.js';
import { createPrEnvironmentReadyHandler } from './preview/pr-environment-comment.js';
import { resolvePrEnvironmentNotifyUserIds } from './preview/pr-environment-notify.js';
import { buildPrEnvironmentPublicUrl } from './preview/preview-subdomain-host.js';
import {
  githubRepoOf,
  listOpenGithubPrs,
  prEnvironmentSourceFor,
  readGithubPrState,
} from './preview/pr-environment-github.js';
import { buildNativePrUrl } from './native-pr/url.js';
import { verifyPassword as verifySharePassword } from './password.js';
import { previewSubdomainRewrittenUrl } from './preview/preview-public-url.js';
import { getSessionPreviewPort } from './preview/session-preview-port.js';
import {
  PREVIEW_REAPER_CRON,
  parseNonNegativeIntEnv,
} from './preview/preview-runtime-primitives.js';
import { hubInstanceId } from './hub-instance-id.js';
import { undoWrongCopiedMarks } from './migrations/undo-wrong-copied-mark.js';
import { markLiveOrgDataDirs, openOrgDatabases } from './org-databases.js';
import { DISK_SPACE_CRON, createDiskSpaceAlerts } from './disk-space-alerts.js';
import { measureFolders } from './disk-usage.js';
import { hubFolders } from './hub-folders.js';
import { QA_HEALTH_ALERTS_CRON, createQaHealthAlerts } from './qa-health-alerts.js';
import {
  ENVIRONMENT_CLEANUP_ALERTS_CRON,
  createEnvironmentCleanupAlerts,
} from './preview/environment-cleanup-alerts.js';
import {
  PRODUCTION_POOL_CRON,
  createProductionHostScaler,
} from './preview/production-host-scaler.js';
import { onProductionPoolChange } from './preview/production-host-pool.js';
import {
  listProductionInstances,
  onProductionEnvironmentChange,
} from './preview/production-environment.js';
import { checkDueDomains, initDomainChangeApproval } from './preview/production-domains.js';
import { onStripeNotice } from './billing/stripe-connection-store.js';
import { initPlanCatalog } from './billing/plan-apply.js';
import { BILLING_PLANS_CRON, createPlanReconciler } from './billing/plan-reconcile.js';
import { initPlanChangeApproval } from './billing/price-change.js';
import { initStripeChangeApproval, initStripeConnections } from './billing/stripe-connection.js';
import {
  STRIPE_CONNECTIONS_CRON,
  createStripeConnectionWatch,
} from './billing/stripe-connection-watch.js';
import { createBillingEventsReview } from './billing/billing-events-review.js';
import { REVENUE_SYNC_CRON, createRevenueSync } from './billing/revenue-sync.js';
import { syncAddresses, watchEdge } from './preview/production-edge.js';
import { initAnnouncementApproval } from './preview/production-email.js';
import { mailSetup } from './preview/production-email-settings.js';
import { createProductionEmailWatch, deleteOldMail } from './preview/production-email-watch.js';
import { PRODUCTION_DEPLOY_MS } from './preview/production-deploy.js';
import { createHubProductionDeploys } from './preview/production-deploy-setup.js';
import { onProductionDeployChange } from './preview/production-release.js';
import {
  PRODUCTION_SUPERVISE_MS,
  createProductionSupervisor,
} from './preview/production-environment-supervisor.js';
import { onProductionDatabaseChange } from './preview/production-database.js';
import {
  PRODUCTION_DATABASE_CRON,
  createProductionDatabaseSupervisor,
} from './preview/production-database-supervisor.js';
import { ENVIRONMENT_REAPER_CRON, createEnvironmentReaper } from './preview/environment-reaper.js';
import { createLocalEnvironmentRunner } from './preview/pr-environment-runner.js';
import {
  lookupFinalizeRunState,
  runFinalizeReaper,
  FINALIZE_REAPER_CRON,
} from './finalize/finalize-reaper.js';
import {
  reapFinalizeSourceCheckouts,
  retainedFinalizeSourceIdsOfAllOrgs,
} from './finalize/session-source.js';
import { runStuckRunReaper, STUCK_RUN_REAPER_CRON } from './finalize/stuck-run-reaper.js';
import { runRunnerJobLogReaper, resolveReaperCron } from './finalize/runner-job-log-reaper.js';
import {
  RELEASE_NOTIFICATION_OUTBOX_WORKER_CRON,
  runReleaseNotificationOutboxWorker,
} from './release-notification-worker.js';
import { initLogsDb } from './logs/logs-db.js';
import { startLogWriteQueue, flushLogWriteQueue } from './logs/log-write-queue.js';
import { startLogIssueSignals } from './logs/log-issue-signal.js';
import { ESCAPED_DEFECT_SWEEP_CRON, startEscapedDefectLinks } from './signals/escaped-defects.js';
import { CHAT_RULE_RETENTION_CRON, sweepChatRules } from './chat-rules.js';
import { LEARNING_TRIGGERS_CRON, startLearningTriggers } from './learning-triggers.js';
import { runLogRetentionReaper, LOG_RETENTION_REAPER_CRON } from './logs/log-retention-reaper.js';
import {
  countUnreadNotifications,
  runNotificationsPrune,
  NOTIFICATIONS_PRUNE_CRON,
  insertNotification,
} from './notifications-store.js';
import {
  handleBroadcastForNotifications,
  listProjectViewerUserIds,
} from './notification-fanout.js';
import {
  REMINDERS_TICK_CRON,
  broadcastReminderUpdate,
  runRemindersTick,
} from './reminders-scheduler.js';
import { pruneDismissedReminders } from './reminders-store.js';
import { runReminderCalendarMaintenance } from './reminders-calendar.js';
import { initInfraDb } from './infra/infra-db.js';
import { startInfraWriteQueue, flushInfraWriteQueue } from './infra/infra-write-queue.js';
import { runInfraInventorySync, INFRA_INVENTORY_SYNC_CRON } from './infra/inventory-sync.js';
import { runInfraMetricCollection, INFRA_COLLECT_CRON } from './infra/metric-collector.js';
import { runInfraCostExplorerSync, INFRA_COST_EXPLORER_CRON } from './infra/cost-explorer-sync.js';
import { runInfraAlertEvaluation } from './infra/alert-runner.js';
import { reportInfraAlertChange } from './infra/infra-alert-signal.js';
import {
  runInfraRetentionReaper,
  INFRA_RETENTION_REAPER_CRON,
} from './infra/infra-retention-reaper.js';
import {
  runInfraAlertOutboxWorker,
  INFRA_ALERT_OUTBOX_WORKER_CRON,
} from './infra/alert-outbox-worker.js';
import {
  recoverPendingInfraHealthNotifications,
  INFRA_HEALTH_RECOVERY_CRON,
} from './infra/health-event-recovery.js';
import { wrapCronTick, defaultTickOptions, estimateIntervalSeconds } from './cron-tick.js';
import { resolveDockerAvailability, resolveDockerSweeps } from './docker-availability.js';
import {
  describeHubRole,
  hubJobInterval,
  hubJobMayRun,
  runHubJob,
  scheduleHubJob,
} from './hub-jobs.js';
import { markLiveHubDataDir } from './hub-data-owner.js';
import { secondaryHubReason } from './second-hub.js';
import { enableGitHelper } from './git-exec.js';
import { startMainLoopHealth } from './main-loop-health.js';
import { droppedLiveHubSettings } from './second-hub-boot.js';
import { configureWorkspaceOwnership } from './workspace-ownership.js';

import {
  initAutonomous,
  autonomousCrons,
  autonomousProjects,
  lastDispatchedReviewId,
  runAutonomousLoop,
  tryAutonomousDispatch,
  scheduleAutonomousEpic,
  restoreAutonomousCrons,
  attachEpicManager,
  epicCardReadinessRefusal,
  spawnEpicWorkerForCard,
  noteDesktopWorkerTurnOutcome,
  noteDesktopWorkerTurnStart,
  desktopWorkerTurnRefusal,
  resumeEpicDispatchOnRunnerChanges,
} from './autonomous.js';
import { EpicManager, setEpicManager } from './epic-manager.js';
import { sessionEngineOutForOwner } from './session-engine-out.js';
import { epicWorkerCommitsAhead } from './epic-worker-commits.js';
import { getSessionOwner, setSessionOwner, validClientMachineId } from './session-ownership.js';
import { configureReflector } from './reflector.js';
import { resolveSessionCliSpawnEnv } from './per-user-cli-spawn.js';
import { setEpicCardReadiness, setEpicWorkerStarter } from './epic-worker-dispatch.js';

import type {
  BroadcastFn,
  RouteDeps,
  ChatMessage,
  DesignChatMessage,
  SessionRow,
  ActiveTaskRow,
  MessageRow,
  Project,
  PullRequestRow,
} from './types.js';

const __dirname: string = path.dirname(fileURLToPath(import.meta.url));
const execAsync = promisify(exec);
const PORT: number = config.port;
// Bind address for the HTTP listener. Deployments default to `0.0.0.0` (set
// AGENT_HUB_HOST=127.0.0.1 or `host` in config.json to restrict). The desktop
// app (local mode) binds loopback unless its network access setting is on,
// whatever AGENT_HUB_HOST says, because local mode has no login.
const LOCAL_MODE = isLocalBundledServer();
const localNetworkSettings = createSettingsCache(config.dataDir);
const HOST: string = resolveLocalBindHost({
  localMode: LOCAL_MODE,
  networkAccess: LOCAL_MODE && localNetworkSettings.get().networkAccess,
  configuredHost: config.host,
});
const localNetworkGate = createLocalNetworkGate({
  settings: localNetworkSettings.get,
  identity: localMachineIdentity,
  extraOrigins: () => [
    ...getAllowedOrigins(),
    ...devClientOrigins(process.env.PORT, getActualPort()),
  ],
  serverPort: () => getActualPort(),
  devClientPorts: () => {
    const ports = [3050, EXPO_WEB_DEV_PORT];
    const clientPort = Number(process.env.PORT);
    if (Number.isInteger(clientPort) && clientPort > 0) ports.push(clientPort);
    return ports;
  },
});

let CLAUDE_BIN: string = config.claudeBin;
let CURSOR_BIN: string = config.cursorBin;
let GEMINI_BIN: string = config.geminiBin;
let CODEX_BIN: string = config.codexBin;
let GROK_BIN: string = config.grokBin;
let MUSE_BIN: string = config.museBin;

let handleChat: ((ws: unknown, msg: ChatMessage) => Promise<void>) | undefined;
let prepareAutonomousSessionEnv: (sessionId: string) => Promise<void> = async () => {};

/**
 * Collaborators the unattended security scans (on-push, scheduled) need to
 * dispatch a fix session for projects that opted into `securityAutoPr.enabled`.
 * Built lazily per call: `handleChat` and the db handle are initialised later in
 * module order, long before any scan can fire.
 */
let securityAuditStore: ReturnType<typeof createSecurityAuditStore> | null = null;
const securityAutofixDeps = (): SecurityAutofixDeps => {
  if (!securityAuditStore) securityAuditStore = createSecurityAuditStore(getDb());
  return {
    stmts: stmts!,
    config,
    findAgent: routeDeps.findAgent,
    handleChat: routeDeps.handleChat,
    broadcast,
    store: securityAuditStore,
    scanStore: createScanFindingsStore(getDb()),
  };
};

let saveErrorMessage:
  | ((
      sessionId: string,
      messageId: string,
      engine: string,
      model: string,
      errorText: string,
    ) => string)
  | undefined;
const DEFAULT_MODEL: string =
  config.engineDefaultModels['claude-code'] || config.engineValidModels['claude-code']?.[0] || '';
const ENGINE_VALID_MODELS: Record<string, string[]> = config.engineValidModels;
const ALL_VALID_MODELS: string[] = config.allValidModels;

let ghAuthenticatedUser: string | null = null;
execAsync('gh api user --jq ".login"')
  .then(({ stdout }) => {
    ghAuthenticatedUser = stdout.trim();
    console.log(`[GitHub] Authenticated as: ${ghAuthenticatedUser}`);
  })
  .catch(() => {
    console.warn('[GitHub] Could not detect gh CLI user');
  });

let _activeDataDir: string = config.dataDir;

initOrgsDb();
if (!process.env.AGENT_HUB_TEST_MODE && !secondaryHubReason()) {
  markLiveHubDataDir(config.dataDir);
  markLiveOrgDataDirs();
}
// Every turn parked on an approval died with the previous process; nothing
// can act on those answers any more.
try {
  const orphaned = cancelOrphanedApprovalRequests();
  if (orphaned > 0)
    console.log(`[approval] Cancelled ${orphaned} pending approval(s) left by a restart`);
} catch (err) {
  console.warn(`[approval] Failed to cancel orphaned approvals: ${String(err)}`);
}
// Migrate the pre-Phase-3 single-user auth.json into the new users +
// memberships tables. No-op when users already exist or auth.json is
// missing (fresh install → setup flow seeds the first Owner directly).
try {
  const migrated = migrateAuthRecordIfNeeded();
  if (migrated) {
    console.log(
      `[Auth] Migrated legacy auth.json user into users table (id=${migrated.migratedUserId})`,
    );
  }
} catch (err) {
  console.error('[Auth] Failed to migrate legacy auth.json → users table:', err);
}

// Env-driven auto-provisioning for fresh deploys (Terraform / Docker /
// SSM bootstrap). When AGENT_HUB_DEFAULT_PASSWORD is set and no
// auth.json exists yet, create the Owner account from the env vars.
// No-op on every subsequent boot because auth.json now exists.
// Top-level await is fine here: tsconfig targets ES2022 + nodenext.
try {
  await maybeAutoProvisionOwner();
} catch (err) {
  // Only thrown when AGENT_HUB_DEFAULT_PASSWORD=auto and we couldn't
  // write the credentials file. Re-raising kills boot — the operator
  // would otherwise have no way to retrieve the generated password.
  console.error('[Auth] Auto-provision failed fatally:', err);
  throw err;
}

initProjects(config.dataDir);

// Dedicated customer-application log store (decision LOG-STORE). Anchored at
// the base data dir like orgs.db — a single Hub-wide logs.db, never mixed
// into agent-hub.db / orgs.db so high-volume log writes can't contend with
// operational state. Best-effort: a failure here must not block boot.
try {
  initLogsDb(config.dataDir);
  // Start the bounded batch-writer queue's background flusher once the store is
  // open (decision LOG-STORE). The timer is unref'd, so it never keeps the
  // process alive; ingest routes enqueue into the same singleton.
  startLogWriteQueue();
} catch (err) {
  console.error('[logs] Failed to initialize logs.db:', (err as Error).message);
}

// Dedicated AWS infrastructure-monitoring store (decision INFRA-STORE).
// Anchored at the base data dir like logs.db so collector writes never contend
// with operational state. Best-effort: a failure here must not block boot.
try {
  initInfraDb(config.dataDir);
  // Start the bounded batch-writer queue's background flusher once the store is
  // open. The timer is unref'd, so it never keeps the process alive; collector
  // ticks enqueue into the same singleton.
  startInfraWriteQueue();
} catch (err) {
  console.error('[infra] Failed to initialize infra.db:', (err as Error).message);
}

const _startupOrgId: string = getActiveOrgId();
if (_startupOrgId !== 'default') {
  const _startupDataDir: string = orgDataDir(_startupOrgId);
  mkdirSync(_startupDataDir, { recursive: true });
  initDb(_startupDataDir);
  _activeDataDir = _startupDataDir;
  initProjects(_startupDataDir);
  console.log(`[Org] Restoring last-active org: ${_startupOrgId} → ${_startupDataDir}`);
}

// Before anything asks whose runs and environments the databases list.
runHubJob('wrong-copied-mark-undo', () => {
  try {
    undoWrongCopiedMarks(hubInstanceId());
  } catch (err) {
    console.error('[hub] could not undo a wrong copied mark:', (err as Error).message);
  }
});

// Every DB handle enrolled itself in the checkpoint registry at init
// (registerCheckpointDb), with main-thread autocheckpoint disabled. Start the
// single background sweep now that they're all open: every 30 s it reads each
// WAL's size from the filesystem (no checkpoint) and, only for a WAL past the
// ~8 MB threshold, offloads a TRUNCATE to a worker thread; smaller WALs are
// skipped. So no checkpoint ever folds hundreds of MB back synchronously on the
// main thread (the 147 MB WAL incident). See server/db-checkpoint.ts.
const previewFixtureReadiness = createPreviewFixtureReadiness(previewFixtureEnabled());
previewFixtureReadiness.afterSeed(() => startDbCheckpointScheduler());

// Legacy NULL-owner sessions are intentionally NOT backfilled to any user:
// AI auth and session ownership are strictly per-account, with no org-owner
// fallback. Such rows belong to nobody and are not auto-granted on upgrade.

migrateAhwDirectories();
migrateProjectSkillDirectories();
// Docs are no longer auto-seeded, Intake is retired, and Reviewer creation is
// limited to explicit GitHub/hosting flows. Existing project rosters otherwise
// remain unchanged.
ensureContextFiles();
// Retirement sweep: "Ticket Intake" agents (role: 'intake') are decommissioned
// platform-wide. Unlike the deprecated-but-passive seeders above, this actively
// PURGES any legacy intake agent still persisted in an existing project's
// roster (plus its child DB rows + workspace), so projects created before
// retirement stop exposing and running their old Ticket Intake agent. Runs
// every boot — idempotent and self-healing (a no-op once none remain).
retireIntakeAgents();
// Exception to the no-backfill rule: Agent Hub-HOSTED projects need the
// Reviewer (Finalize review phase + native PR reviews), and hosting can
// be enabled at any time — seed any hosted project that is missing one.
ensureReviewerAgents({ onlyHosted: true });

// One-time (per-org) backfill of the per-project Skill Builder coach into
// projects that predate the feature, so the web Skills page's "Build a skill"
// button appears for them. Marker-guarded — runs once and never resurrects a
// coach a user later deletes. The org-switch path runs the same backfill for
// every other org the first time it becomes active. See
// migrations/backfill-skill-builder-agents.ts.
try {
  backfillSkillBuilderAgents({
    dataDir: _activeDataDir,
    ensureSkillBuilderAgents: () => ensureSkillBuilderAgents(),
  });
} catch (err) {
  // Best-effort migration — never let a seeding/marker hiccup crash boot.
  console.warn(
    '[Skill Builder] startup backfill skipped:',
    err instanceof Error ? err.message : String(err),
  );
}

// One-time (per-org) backfill of the per-project QA agent into projects that
// predate it. Marker-guarded so a QA agent a user deletes stays deleted; the
// org-switch path covers the other orgs. See migrations/backfill-qa-agents.ts.
try {
  backfillQaAgents({ dataDir: _activeDataDir, ensureQaAgents: () => ensureQaAgents() });
} catch (err) {
  console.warn(
    '[QA Agent] startup backfill skipped:',
    err instanceof Error ? err.message : String(err),
  );
}

// Pre-create the empty `GH_CONFIG_DIR` reviewer spawns are routed to.
// `applyReviewerSpawnIsolation` resolves the same path; doing the mkdir
// here keeps the first reviewer spawn from racing the directory and
// makes the isolation directory inspectable on disk for operators.
try {
  ensureReviewerGhConfigDir(config);
} catch (err) {
  console.error(
    `[Reviewer] Failed to provision GH_CONFIG_DIR isolation directory: ${(err as Error).message}`,
  );
}

// Sync default + global + per-project skill dirs to the Claude Code CLI so
// bundled, global (shared), and per-project skills register at startup.
try {
  const projectSkillDirs = getProjects()
    .map((p) => resolveProjectSkillsDir(p))
    .filter((d) => !!d);
  // TODO(skill-gateway): remove after one release once no active sessions rely on the native Skill tool.
  runHubJob('claude-skill-sync', () =>
    syncSkillsToClaude([resolveGlobalSkillsDir(), ...projectSkillDirs]),
  );
} catch (err) {
  console.warn('[skills] Startup sync failed:', (err as Error).message);
}

async function ensureWorktree(
  session: SessionRow,
  projectCwd: string,
  agentId: string,
  installCommand: string | null,
  prBaseBranch?: string | null,
  /** Optional `Project.repoUrl` for self-healing auto-clone when `projectCwd` is missing / non-git. */
  repoUrl?: string | null,
  /** Project id for error attribution; threaded into worktree errors. */
  projectId?: string,
  /**
   * Fired on the reuse path when origin/<prBaseBranch> has advanced past the
   * worktree's merge-base. Plumbed through from chat.ts so it can post a card
   * comment and augment the next-turn system prompt. Never fires for fresh
   * clones or no-drift cases — see `BaseBranchAdvancedInfo`.
   */
  onBaseBranchAdvanced?: OnBaseBranchAdvancedFn,
  /**
   * `Project.githubRepo` (e.g. `Speakman-ai/agent-hub`). Threaded through
   * for system-spawned sessions (reviewer / autonomous probe with
   * `owner_user_id` NULL) so the token resolver in worktree.ts can pick
   * an Owner whose stored OAuth/PAT actually has access to this repo
   * instead of always falling back to `listUsers()[0]`. See
   * `resolveOwnerWithRepoAccess`.
   */
  githubRepo?: string | null,
  /** Hosted bare repo path for `gitHost: 'agenthub'` projects (self-heal source). */
  hostedBarePath?: string | null,
): Promise<string> {
  if (!sessionUsesWorktree(session)) {
    return projectCwd;
  }
  const trimmedPrBase = prBaseBranch?.trim();
  if (trimmedPrBase && projectId) {
    const project = findProject(projectId);
    if (project) {
      await ensureOperatorBaseBranch(project, trimmedPrBase, { config }).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(
          `[Workspace] ensureOperatorBaseBranch threw for project "${project.name}", branch "${trimmedPrBase}": ${msg}`,
        );
      });
    }
  }
  // A branch chosen in the picker before provisioning is claimed here, when
  // the worktree is first put on it: checked against other sessions and
  // reserved in one step, and held until the branch is recorded, as a switch
  // on a provisioned worktree is. Resolve-PR heads are pinned by the PR flow.
  const chosenBranch =
    !session.worktree_path && !session.resolve_pr_head_branch?.trim()
      ? session.worktree_checkout_branch?.trim() || null
      : null;
  let releaseChosenBranch: (() => void) | null = null;
  if (chosenBranch) {
    const reservation = reserveBranch(stmts!, session.id, chosenBranch);
    if (!reservation.ok) {
      handleWorktreeFailure(
        { stmts: stmts!, broadcast },
        session.id,
        `Chosen branch '${chosenBranch}' belongs to another session (${reservation.heldBy.slice(0, 8)}). Choose another branch.`,
      );
      return projectCwd;
    }
    releaseChosenBranch = reservation.release;
  }
  let wsPath: string;
  try {
    wsPath = await ensureSessionWorkspace(
      session,
      projectCwd,
      agentId,
      (wsPath: string, branch: string, sid: string) => {
        stmts!.updateSessionWorktreePath.run(wsPath, branch, sid);
      },
      installCommand,
      // Worktree creation failed — surface it loudly. `handleWorktreeFailure`
      // clears `use_worktree`, posts a `role='system'` message into the session
      // (so the agent's next-turn history + the chat UI both see it), comments
      // on the linked kanban card when one exists, and broadcasts both a
      // `message` and `worktree_failed` event. A session that still has a usable
      // worktree keeps it and gets a softer note. See `server/worktree-failure.ts`
      // for the contract and `worktree-failure.test.ts` for the assertions.
      (sid: string, errorMessage: string, keptWorktree?: string) => {
        handleWorktreeFailure({ stmts: stmts!, broadcast }, sid, errorMessage, keptWorktree);
      },
      prBaseBranch ?? null,
      repoUrl ?? null,
      projectId,
      onBaseBranchAdvanced,
      githubRepo ?? null,
      hostedBarePath ?? null,
    );
  } finally {
    releaseChosenBranch?.();
  }
  // Runs on every ensure (not only at clone time) so flipping the project
  // toggle takes effect on the next turn of an existing session.
  if (wsPath !== projectCwd) {
    await applySessionCommitIdentity({
      cwd: wsPath,
      projectCwd,
      project: projectId ? findProject(projectId) : null,
      ownerUserId: session.owner_user_id ?? null,
    }).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[Workspace] Commit identity update failed for ${session.id}: ${msg}`);
    });
  }
  return wsPath;
}

const app = express();
// TRUST_PROXY: 1 = one load-balancer hop (e.g. AWS ALB). Default loopback only.
app.set('trust proxy', trustProxyValueFromEnv());
// CORS is locked to an explicit allowlist driven by ALLOWED_ORIGINS (see
// ./cors-config.ts). The intentionally-public /api/bug-reports endpoint
// installs its own `Access-Control-Allow-Origin: *` middleware in
// ./routes/bug-reports.ts, which overrides this one for that route.
// Reject malformed percent-encoded URLs (e.g. /%c0 from bot scanners)
// before they reach the router, where Express's `decode_param` would
// throw an unhandled `URIError`. See ./uri-error-handler.ts.
app.use(uriDecodeGuard);
// Desktop app: Host allowlist and loopback-or-paired rule, ahead of every
// route including the git transport and webhook routers below.
if (LOCAL_MODE) app.use(localNetworkGate.middleware(cors(corsOptions)));

// PR environment ingress: `pr-<n>--<project>.<previewSubdomainBase>` is
// reverse-proxied to the environment's upstream. Before CORS and the body
// parsers, so the PR app's own preflights and request bodies pass through
// untouched. Hub members get in with a ticket from the PR page, everyone
// else with a share link; see server/preview/pr-environment-share.ts.
const prEnvironmentProxyDeps: PrEnvironmentProxyDeps = {
  getBase: () => config.previewSubdomainBase,
  responseHeaderTimeoutMs: responseHeaderTimeoutFromEnv(),
  gate: createPrEnvironmentAccessGate({
    // Same org as `lookup` below: the active one.
    store: () => prEnvironmentShareStoreFor(getDb()),
    sendPage: sendStatusPage,
    hubPrUrl: ({ projectId, prNumber }) => {
      const base = config.publicUrl?.trim().replace(/\/+$/, '');
      return base ? `${base}${buildNativePrUrl(projectId, prNumber)}` : null;
    },
    verifyPassword: verifySharePassword,
  }),
  lookup: ({ projectLabel, prNumber }) => {
    // Hostnames are lower-case; project ids may not be.
    const project =
      findProject(projectLabel) ??
      getProjects().find((p) => p.id.toLowerCase() === projectLabel) ??
      null;
    if (!project) return null;
    const source = prEnvironmentSourceFor(project);
    if (!source) return null;
    const env = prEnvironments.get(project.id, { source, prNumber });
    if (!env) return null;
    return {
      projectId: project.id,
      status: env.status,
      upstreamUrl: env.url,
      stopReason: env.stopReason,
    };
  },
  recordHit: ({ projectId, prNumber }) => {
    const project = findProject(projectId);
    const source = project ? prEnvironmentSourceFor(project) : null;
    if (source) prEnvironments.recordHit(projectId, { source, prNumber });
  },
  wake: ({ projectId, prNumber }) => {
    const project = findProject(projectId);
    const source = project ? prEnvironmentSourceFor(project) : null;
    if (!project || !source) return;
    void prEnvironments.wake(project, { source, prNumber }).catch((err: unknown) => {
      console.warn(
        `[pr-env] wake failed for ${projectId}#${prNumber}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    });
  },
};
app.use(createPrEnvironmentProxyMiddleware(prEnvironmentProxyDeps));
app.use(cors(corsOptions));
app.use(createJsonCompression());

let _broadcast: BroadcastFn;
function broadcast(data: Record<string, unknown>): void {
  _broadcast(data);
  // Desktop-run turns relay their session's events to the cloud Hub.
  emitBroadcastTap(data);
  // An archived or deleted session's Allow for this session answers end with it.
  if (data.type === 'session_deleted' && typeof data.sessionId === 'string') {
    clearSessionApprovalGrants(data.sessionId);
    withdrawSessionRequests(data.sessionId);
  }
  // An archived or deleted session's Chrome tab group closes.
  try {
    observeBroadcastForChrome(data, {
      registry: chromeExtensionRegistry,
      ownerOf: getSessionOwner,
    });
  } catch (err) {
    console.error('[chrome-extension] session close relay failed:', (err as Error).message);
  }
  // Agent chat channels post the agent's reply when its turn settles.
  try {
    observeBroadcastForAgentChannels(data);
  } catch (err) {
    console.error('[hub-chat] agent channel relay failed:', (err as Error).message);
  }
  // Relayed project sessions report their turns back to the hub channel.
  try {
    observeBroadcastForHubRelay(data);
  } catch (err) {
    console.error('[hub-relay] relay observer failed:', (err as Error).message);
  }
  // Finalize QA is turned on once the setup someone agreed to has merged.
  try {
    observeBroadcastForQaTurnOn(data);
    if (reportsEndedReadinessCheck(data)) wakeReadinessWaiters(qaReadinessWakeDeps);
  } catch (err) {
    console.error('[qa] setup observer failed:', (err as Error).message);
  }
  // A new app is offered QA setup once its preview first runs.
  try {
    observeBroadcastForQaSetupOffer(data, { broadcast, findAgent, config });
  } catch (err) {
    console.error('[qa] setup offer observer failed:', (err as Error).message);
  }
  // Other live sessions in a merged card's epic rebase onto the new base.
  try {
    observeBroadcastForEpicSiblingRebase(data);
  } catch (err) {
    console.error('[epic-rebase] observer failed:', (err as Error).message);
  }
  // A "Turn into a check" session is shipped once its work merges.
  try {
    if (stmts) {
      observeBroadcastForCorrectionChecks(data, {
        findProject,
        getSession: (id) => stmts!.getSession.get(id) as SessionRow | undefined,
      });
    }
  } catch (err) {
    console.error('[correction-checks] merge observer failed:', (err as Error).message);
  }
  // Server Agent proactive mode: urgent events trigger a single-item check.
  if (process.env.NODE_ENV !== 'test') {
    try {
      noteBroadcastForProactive(data, proactiveDeps());
    } catch (err) {
      console.error('[proactive] event observer failed:', (err as Error).message);
    }
  }
}

function proactiveDeps(): ProactiveDeps {
  return {
    config,
    stmts: stmts!,
    broadcast,
    getProjects,
    projectIdForAgent: (agentId) => findAgent(agentId)?.project?.id ?? null,
  };
}

// Git smart-HTTP transport for Agent Hub-hosted repos (/git/<id>.git).
// MUST stay mounted before `express.json`: clone/push bodies are piped
// verbatim into spawned `git upload-pack` / `git receive-pack` processes
// and a body parser would consume the stream. `/git` is outside `/api`,
// so `authMiddleware` never gates it — the router self-authenticates via
// HTTP Basic + ahub_ API keys (see server/git-host/auth.ts).
app.use(
  createGitSmartHttpRoutes({
    findProject,
    broadcast,
    // Default-branch "CI on push" + PR-level CI for moved branches that
    // back an open native PR (external pushes, "push anyway" bypasses).
    // Fire-and-forget — the push-CI module guards/serializes internally.
    onPush: (project, refs, ctx) => {
      recordRecentPush(project.id, refs); // feeds the "Create pull request" banner
      handleHostedRepoPush(project, refs, { stmts: stmts!, broadcast });
      // Opt-in security re-scan (every enabled category but cloud) when the
      // default branch moved. Fire-and-forget: the module gates on
      // `securityScan.onPush`, serializes per project, and swallows failures
      // so it never breaks the push path.
      void maybeRunPushSecurityScan(project, refs, {
        stmts: stmts!,
        broadcast,
        autofix: securityAutofixDeps(),
      });
      // Operator-configured deploy triggers: a matching branch update enqueues a
      // deployment for the mapped environment. Fire-and-forget — the module gates
      // on a cheap indexed query, honors the per-env concurrency lock, and
      // swallows failures so it never breaks the push path.
      void maybeRunDeployTriggers(project, 'push', refs, {
        broadcast,
        config,
        findProject,
      });
      // Review safety net for external pushes: any moved branch backing
      // an open PR gets the Reviewer agent when the head isn't already
      // Finalize-validated. Merge policy does not suppress review.
      // routeDeps is initialized later in module order but long before
      // the server accepts pushes.
      // `git push -o automerge` (or `-o auto-merge`): arm auto-merge for each
      // pushed branch. An already-open PR is armed (and merged now if green);
      // a branch with no PR yet records a pending intent that the next PR
      // opened for it consumes. Push CI running for the head completes the
      // merge once its checks pass (see maybeAutoMergeAfterChecks).
      const wantsAutoMerge = (ctx?.pushOptions ?? []).some(
        (o) => o === 'automerge' || o === 'auto-merge',
      );
      for (const ref of refs) {
        if (!ref.startsWith('refs/heads/')) continue;
        const branch = ref.slice('refs/heads/'.length);
        const open = stmts!.getOpenPullRequestByHeadBranch.get(project.id, branch) as
          | import('./types.js').PullRequestRow
          | undefined;
        if (wantsAutoMerge && project.gitHost === 'agenthub') {
          if (open) {
            try {
              nativePr.setAutoMerge({ project, number: open.number, enabled: true });
              void tryAutoMergeArmedNativePr(
                { stmts: stmts!, nativePr },
                { project, number: open.number },
              ).catch(() => {});
            } catch (err: unknown) {
              console.warn(
                `[native-pr] push-option auto-merge arm failed for ${project.id}#${open.number}: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
            }
          } else {
            stmts!.upsertPrAutoMergeIntent.run(
              project.id,
              branch,
              ctx?.pushedByUserId ?? null,
              Date.now(),
            );
          }
        }
        if (open && project.gitHost === 'agenthub') {
          // A push to an open PR's head rebuilds its environment at the new
          // sha. The head and open state are read inside the per-PR queue.
          syncNativePrEnvironment(project, open.number);
          void autoResolveOnHeadChanged(project, open, autoResolveDeps());
        }
        // The pushed branch may be the base of open PRs that now conflict,
        // or that it moved onto (auto-update re-runs their checks).
        void autoResolveOnBaseMoved(project, branch, autoResolveDeps());
        void autoUpdateDriftedPrs(project, branch, { stmts: stmts!, nativePr });
        if (open) {
          void maybeRunPrAutoReview(
            project,
            open,
            {
              stmts: stmts!,
              config,
              broadcast,
              handleChat: routeDeps.handleChat,
              cancelReviewSession: handleCancel,
            },
            // Run the review as the user who pushed, so it uses their
            // reviewer engine/model + per-account credentials. If receive-pack
            // attribution is unavailable for a head update, skip instead of
            // falling back to the PR author (the pushed content is controlled
            // by the latest pusher).
            { pushedByUserId: ctx?.pushedByUserId ?? null, trigger: 'head_update' },
          );
        }
      }
    },
  }),
);

// Artifact uploads (POST /api/sessions/:id/artifacts) are raw binary read by
// the route's own `express.raw` — but a body an earlier middleware already
// consumed cannot be re-parsed. The global JSON parser would otherwise eat
// `application/json` (and `*+json`) artifact bodies, turning a valid `.json`
// upload into a parsed object and tripping the route's `Buffer.isBuffer` guard
// (400 "Empty file body"). JSON is an explicitly-supported artifact type, so
// skip the global parser for that one path and let the route handle the raw
// stream. Other content types already bypass `express.json` (it only matches
// JSON) so this guard is scoped tightly to the upload endpoint.
const ARTIFACT_UPLOAD_PATH = /^\/api\/sessions\/[^/]+\/artifacts\/?$/;
// Public session-replay ingest (one-shot `/api/replays` and the chunked
// `/api/replays/:id/events`) reads its own raw body via `express.raw` so a
// large rrweb capture can arrive gzip-compressed. The global JSON parser would
// otherwise consume an `application/json` replay body before the route sees it,
// leaving `express.raw` with an empty stream. Skip it for those POSTs and let
// the route own decoding (gzip-framed, `Content-Encoding: gzip`, or plain JSON).
const REPLAY_INGEST_PATH = /^\/api\/replays(?:\/[A-Za-z0-9._-]+\/events)?\/?$/;
// Customer-log ingest (OTLP/HTTP + the Agent Hub JSON batch) reads its own raw
// body via `express.raw` so it can accept binary protobuf and own gzip
// decompression. The global JSON parser would otherwise consume a JSON ingest
// body before the route sees it, leaving `express.raw` with an empty stream.
// Skip it for those POSTs. Trailing-slash-tolerant to match the route's
// non-strict routing and the public-path check in auth.ts.
const LOG_INGEST_PATH = /^\/api\/(?:otel\/v1\/logs|logs\/ingest)\/?$/;
// Public AWS Health ingest. The route mounts its own `express.json` with a
// 1 MiB cap; letting the 20 MB global parser run first would allow an
// unauthenticated caller to allocate 20 MB before the token is even checked.
const INFRA_HEALTH_INGEST_PATH_RE = /^\/api\/infra\/health\/ingest\/?$/;
// Wiki file uploads read the raw body so a `.json` document is stored as
// bytes, not parsed into an object by the global JSON parser.
const WIKI_FILE_UPLOAD_PATH = /^\/api\/projects\/[^/]+\/wiki-files\/?$/;
// Google Chat attachment uploads read the raw body for the same reason.
const GOOGLE_CHAT_UPLOAD_PATH = /^\/api\/google\/chat\/spaces\/[^/]+\/attachments\/?$/;
// The mail relay and test environments are other machines with tokens of their own.
// Their routes check the token first and then read the body with a smaller limit.
// Matched in any case, as the router does.
const MAIL_MACHINE_PATH = /^\/api\/(?:mail-sink|production-mail)\//i;
const globalJsonParser = express.json({
  limit: '20mb',
  verify: (req: Request, _res, buf: Buffer) => {
    (req as Request & { rawBody?: Buffer }).rawBody = buf;
  },
});
app.use((req: Request, res: Response, next: NextFunction) => {
  if (MAIL_MACHINE_PATH.test(req.path)) return next();
  if (
    req.method === 'POST' &&
    (ARTIFACT_UPLOAD_PATH.test(req.path) ||
      REPLAY_INGEST_PATH.test(req.path) ||
      LOG_INGEST_PATH.test(req.path) ||
      INFRA_HEALTH_INGEST_PATH_RE.test(req.path) ||
      WIKI_FILE_UPLOAD_PATH.test(req.path) ||
      GOOGLE_CHAT_UPLOAD_PATH.test(req.path))
  ) {
    return next();
  }
  return globalJsonParser(req, res, next);
});

app.use(
  createHealthRoute({
    allAgents,
    getProjects,
    config,
    previewFixture: previewFixtureReadiness.state,
  }),
);

// Interactive API docs (Swagger UI) at /api/docs. Mounted before
// authMiddleware so self-hosters and unauthenticated visitors can browse
// the API surface — the spec is the same one published from CI, so there's
// nothing private to gate. No client changes required; this is a server-only
// nice-to-have for local dev and self-hosted instances.
app.use(createApiDocsRoutes());

// Native PR service for Agent Hub-hosted projects. The afterBaseBranchMoved
// hook is the ONLY mirror trigger for merges and reverts — `git update-ref`
// in the bare repo does not fire the post-receive hook (only receive-pack
// does), so those paths push the moved base branch to GitHub themselves.
// Constructed before initAutoGit so the session "Create PR" flow can
// create native PRs too.
// PR environments: lifecycle rows keyed by pull request, in the database of
// the org the operation started in. Build/teardown go to the registered
// runtime (`setPrEnvironmentRuntime`); with none registered rows stay queued.
// Last-seen projects of each org (keyed by its database handle), so an org's
// pending work can still resolve ITS projects after the active org switches.
const prEnvProjectSnapshots = new Map<unknown, Map<string, Project>>();

/** The active org's PR-environment context, captured at call entry. */
function currentPrEnvironmentOrg(): PrEnvironmentOrgContext<NonNullable<typeof stmts>> {
  const db = getDb();
  prEnvProjectSnapshots.set(db, new Map(getProjects().map((p) => [p.id, p])));
  return {
    key: db,
    db,
    stmts: stmts!,
    // Live lookup while this org is active; its own snapshot once another
    // org is. Never the other org's project with the same id.
    findProject: (projectId) =>
      getDb() === db
        ? findProject(projectId)
        : (prEnvProjectSnapshots.get(db)?.get(projectId) ?? null),
  };
}

/**
 * A GitHub-hosted PR's state, read with a project Owner's token that can
 * reach the repo. Throws when it cannot be read; the service then changes
 * nothing.
 */
function readGithubPrStateFor(project: Project, prNumber: number) {
  const repo = githubRepoOf(project);
  if (!repo) return Promise.reject(new Error(`Project ${project.id} has no githubRepo`));
  return readGithubPrState({
    repo,
    prNumber,
    getToken: () => resolveOrgOwnerGithubToken(config, repo),
  });
}

const prEnvironments = createOrgScopedPrEnvironmentService({
  currentOrg: currentPrEnvironmentOrg,
  // One service per org: everything an operation does stays in the org it
  // started in, even if the active org switches while it awaits.
  create: (org) =>
    createPrEnvironmentService({
      store: createPrEnvironmentStore(org.db),
      probePreviewConfig: (project, headSha) => probePreviewConfigAtSha(project, headSha),
      findProject: org.findProject,
      // Only the wildcard ingress sees requests and can wake a sleeping env.
      wakeOnRequest: () => Boolean(config.previewSubdomainBase),
      // The PR row and hosted ref are durable, so every reconcile (live
      // hooks and catch-up after a restart) reads the same truth, in this org.
      readPrState: (project, pr) =>
        pr.source === 'github'
          ? readGithubPrStateFor(project, pr.prNumber)
          : readNativePrState(
              {
                getPr: (projectId, n) =>
                  org.stmts.getPullRequestByNumber.get(projectId, n) as PullRequestRow | undefined,
                revParseHead: async (projectId, branch) =>
                  hostedRepoExists(projectId)
                    ? revParse(bareRepoPath(projectId), `refs/heads/${branch}`)
                    : null,
              },
              project.id,
              pr.prNumber,
            ),
      listOpenPrs: () =>
        (
          org.db
            .prepare("SELECT project_id, number FROM pull_requests WHERE status = 'open'")
            .all() as Array<{ project_id: string; number: number }>
        ).map((r) => ({ projectId: r.project_id, prNumber: r.number })),
      // GitHub sends the Hub no PR events: list each GitHub-hosted project's
      // open PRs instead, so new PRs and pushes get environments.
      listOpenGithubPrs: async () => {
        const projects =
          getDb() === org.db
            ? getProjects()
            : [...(prEnvProjectSnapshots.get(org.db)?.values() ?? [])];
        const out: Array<{ projectId: string; prNumber: number; headSha: string }> = [];
        for (const project of projects) {
          if (prEnvironmentSourceFor(project) !== 'github') continue;
          const repo = githubRepoOf(project)!;
          // No Owner token reaches the repo: nothing to discover, and not
          // worth a warning every five minutes.
          const token = await resolveOrgOwnerGithubToken(config, repo);
          if (!token) continue;
          try {
            const prs = await listOpenGithubPrs({ repo, getToken: async () => token });
            for (const pr of prs) out.push({ projectId: project.id, ...pr });
          } catch (err: unknown) {
            console.warn(
              `[pr-env] listing open PRs of ${repo} failed: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }
        return out;
      },
      // One PR comment with the public URL: posted on first ready, edited on
      // every rebuild (native PR conversation, or a GitHub issue comment).
      onReady: (() => {
        const announce = createPrEnvironmentReadyHandler({
          db: org.db,
          getBase: () => config.previewSubdomainBase,
          getPublicUrl: () => config.publicUrl,
          isHubHosted: (project) => isAgentHubHosted(project as Project),
          broadcast,
          getGithubToken: (repo) => resolveOrgOwnerGithubToken(config, repo),
          buildUrl: buildPrEnvironmentPublicUrl,
        });
        return async (project: Project, env: PrEnvironmentDto) => {
          await announce(project, env);
        };
      })(),
      // Clients get the public `pr-<n>--<project>` URL, not the upstream.
      broadcast: (data) =>
        broadcast(
          data.type === 'pr_environment_update' && data.environment
            ? {
                ...data,
                environment: presentPrEnvironmentUrl(
                  data.environment as PrEnvironmentDto,
                  config.previewSubdomainBase,
                  config.publicUrl,
                ),
                // Addressees for the "preview ready" notification.
                ...(data.status === 'ready'
                  ? {
                      notifyUserIds: resolvePrEnvironmentNotifyUserIds(
                        {
                          db: org.db,
                          isUser: (id) => getUserById(id) != null,
                          agentProjectId: (agentId) => findAgent(agentId)?.project?.id ?? null,
                        },
                        data.environment as PrEnvironmentDto,
                      ),
                    }
                  : {}),
              }
            : data,
        ),
    }),
});
// Catch up on what the active org owes from before a restart (environment
// work, once a runtime exists).
// GitHub-hosted PRs have no webhook into the Hub: on a timer, list each
// project's open PRs (new PRs, pushes, reopens) and re-read every unsettled
// environment's PR (merges, closes).
// Hub-hosted PRs are event-driven; for them this is a cheap safety net.
scheduleHubJob(
  'pr-environment-catch-up',
  '*/5 * * * *',
  () => {
    void prEnvironments.catchUp().catch((err: unknown) => {
      console.warn(
        `[pr-env] periodic catch-up failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  },
  { name: 'pr-environment-catch-up', noOverlap: true },
);
void runHubJob('pr-environment-catch-up', () =>
  prEnvironments.catchUp().catch((err: unknown) => {
    console.warn(
      `[pr-env] startup catch-up failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }),
);
// Work a runtime could not do while absent (queued builds, unconfirmed
// teardowns, a restart mid-teardown) is caught up once one registers.
onPrEnvironmentRuntimeRegistered(() => {
  void prEnvironments.catchUp().catch((err: unknown) => {
    console.warn(
      `[pr-env] catch-up after runtime registration failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  });
});
// Compose stacks on the runner fleet (or DinD on this host). Registering
// triggers the catch-up above, which re-attaches environments from before a
// restart.
runHubJob('pr-environment-runtime', () => registerPrEnvironmentRuntime());

/**
 * Sync a native PR's environment with the PR's current state (open + head
 * sha, or closed/merged). The state is read inside the per-PR queue, so a
 * head lookup racing a close/merge cannot requeue a closed PR.
 */
function syncNativePrEnvironment(project: Project, number: number): void {
  // Pin the org once; the service reads the PR state (`readPrState`) inside
  // its per-PR queue. A sync lost to a restart is redone by catch-up.
  void prEnvironments
    .pin()
    .reconcile(project, { source: 'native', prNumber: number })
    .catch((err: unknown) => {
      console.warn(
        `[pr-env] sync failed for ${project.id}#${number}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    });
}

// Lazy: routeDeps (handleChat) and nativePr are defined after the hooks that use this.
const autoResolveDeps = (): AutoResolveDeps => ({
  stmts: stmts!,
  config,
  broadcast,
  handleChat: routeDeps.handleChat,
  nativePr,
});

const nativePr = createNativePrService({
  stmts: stmts!,
  broadcast,
  hasPreviewEnvironmentConfig: hasPreviewConfigAtSha,
  getPrEnvironment: (project, number) =>
    prEnvironments.pin().get(project.id, { source: 'native', prNumber: number }),
  // The base moved onto this PR's files since its checks ran: run the
  // project's merge-check jobs on the would-be merge commit.
  startMergeCheck: ({ project, row, headSha, baseTip, jobs, idempotencyKeyPrefix }) =>
    runMergeCheck(
      project,
      {
        prNumber: row.number,
        headBranch: row.head_branch,
        headSha,
        baseTip,
        jobs,
        idempotencyKeyPrefix,
      },
      { stmts: stmts!, broadcast },
    ),
  afterBaseBranchMoved: async ({ project, baseBranch }) => {
    // Native merges and reverts move the base branch via `update-ref` — no
    // post-receive hook fires — so EVERY downstream reaction to "default
    // branch moved" hangs off this hook: CI on push, the security re-scan,
    // deploy triggers, and the GitHub mirror push.
    void maybeRunPushCi(project, [`refs/heads/${baseBranch}`], { stmts: stmts!, broadcast });
    void maybeRunPushSecurityScan(project, [`refs/heads/${baseBranch}`], {
      stmts: stmts!,
      broadcast,
      autofix: securityAutofixDeps(),
    });
    // Both a merge and a revert are the `merge` deploy-trigger event: enqueue
    // a deployment for any environment whose merge trigger matches the moved
    // base branch. A revert that isn't deployed hasn't really been undone.
    void maybeRunDeployTriggers(project, 'merge', [`refs/heads/${baseBranch}`], {
      broadcast,
      config,
      findProject,
    });
    // A merge may have completed the last session/epic a release gate is waiting
    // on — nudge an off-cadence sweep so the gate fires promptly (the minute
    // sweep is the backstop).
    requestReleaseGateSweep('base-branch-moved');
    void autoResolveOnBaseMoved(project, baseBranch, autoResolveDeps());
    void autoUpdateDriftedPrs(project, baseBranch, { stmts: stmts!, nativePr });
    await notifyMirrorPush(project, [`refs/heads/${baseBranch}`], { broadcast });
  },
  // "Update branch" merged the base into a PR head via `update-ref`, so no
  // post-receive hook fired. Rerun PR CI, rebuild the PR environment, and
  // mirror the head. No auto-review: the new commit only brings in the base.
  afterHeadBranchMoved: async ({ project, row }) => {
    void maybeRunPrCi(project, row, { stmts: stmts!, broadcast });
    syncNativePrEnvironment(project, row.number);
    void autoResolveOnHeadChanged(project, row, autoResolveDeps());
    await notifyMirrorPush(project, [`refs/heads/${row.head_branch}`], { broadcast });
  },
  // PR head changed (created or reused with a new sha): if Finalize
  // already fully validated this exact sha the PR inherits that result;
  // otherwise run PR-level CI so the PR still shows check status. Covers
  // the create-time race where the push hook fired before the PR row
  // existed.
  onPrHeadChanged: (project, row, meta) => {
    void maybeRunPrCi(project, row, { stmts: stmts!, broadcast });
    syncNativePrEnvironment(project, row.number);
    void maybeRunPrAutoReview(
      project,
      row,
      {
        stmts: stmts!,
        config,
        broadcast,
        handleChat: routeDeps.handleChat,
        cancelReviewSession: handleCancel,
      },
      { trigger: meta.reason === 'created' ? 'pr_create' : 'head_update' },
    );
    void autoResolveOnHeadChanged(project, row, autoResolveDeps());
  },
  // A changes-requested verdict is one of the three auto-resolve signals.
  onPrReviewSubmitted: ({ project, row, state, body, reviewer }) => {
    if (state !== 'changes_requested') return;
    void maybeAutoResolvePr(
      project,
      row.number,
      { kind: 'review', reviewer: prActorLabel(reviewer) ?? reviewer, body },
      autoResolveDeps(),
    );
  },
  // PR environments are torn down on merge/close and re-queued on reopen.
  afterPrMerged: ({ project, row }) => syncNativePrEnvironment(project, row.number),
  afterPrClosed: ({ project, row }) => syncNativePrEnvironment(project, row.number),
  afterPrReopened: ({ project, row }) => syncNativePrEnvironment(project, row.number),
});

initAutoGit({
  stmts: stmts!,
  broadcast,
  getConfig: () => config,
  DEFAULT_SKILLS_DIR,
});

function getDesignsRoot(): string {
  return path.join(_activeDataDir, 'designs');
}
ensureDesignsRoot(getDesignsRoot());

// Crash-safe cleanup: remove any per-session Cursor `.cursor/rules` files a
// previous run left behind (a crash / SIGKILL skips the per-spawn close
// handler). This makes the on-disk Hub rule delivery safe even in shared/real
// project directories, where a lingering always-apply file would otherwise
// steer later unrelated Cursor sessions.
try {
  const sweptCursorRules =
    runHubJob('cursor-rule-sweep', () => sweepOrphanedCursorRuleFiles()) ?? 0;
  if (sweptCursorRules > 0) {
    console.log(`[startup] Swept ${sweptCursorRules} orphaned Cursor session rule file(s).`);
  }
} catch (err: unknown) {
  console.warn(
    '[startup] Cursor rule sweep failed:',
    err instanceof Error ? err.message : String(err),
  );
}

initDesignChat({
  stmts: stmts!,
  broadcast,
  getClaudeBin: () => CLAUDE_BIN,
  getCursorBin: () => CURSOR_BIN,
  getGeminiBin: () => GEMINI_BIN,
  getCodexBin: () => CODEX_BIN,
  getGrokBin: () => GROK_BIN,
  getConfig: () => config,
  getDesign: (id: string) => getDesignStore(id, findProject, getActiveOrgId()),
  getDesignsRoot,
  getDefaultSkillsDir: () => DEFAULT_SKILLS_DIR,
});

initAutonomous({
  stmts: stmts!,
  broadcast,
  findProject: findProject as (id: string) => Project | undefined,
  findAgent,
  handleChat: (ws: unknown, msg: ChatMessage) => handleChat!(ws, msg),
  prepareSessionEnv: (sessionId: string) => prepareAutonomousSessionEnv(sessionId),
  handleCancel,
  getActiveProcesses: () => activeProcesses,
  getProjects,
  getConfig: () => config,
  getGhAuthenticatedUser: () => ghAuthenticatedUser,
  getDb,
  drainIdleSessionQueues: () =>
    drainIdleQueuedSessions({
      stmts: stmts!,
      activeProcesses,
      drainQueue,
    }),
} as Parameters<typeof initAutonomous>[0]);

// (Preview proxy removed — session previews use preview-runtime instead)

// Subdomain preview dispatch — opt-in via AGENT_HUB_PREVIEW_SUBDOMAIN_BASE.
// When a request arrives at `<sessionId>.<base>` (e.g.
// `b371b1ba-….preview.agenthub.dev.example.com`), rewrite the URL to
// the path-prefix mount so the rest of the pipeline (authMiddleware →
// session router → previewProxyHandler) handles it identically — no
// dual code path, no auth-bypass risk.
//
// Mounted BEFORE authMiddleware specifically so the auth ticket/cookie
// machinery in `server/auth.ts` (which keys on the proxy path prefix
// via `matchPreviewProxyPath`) keeps working without changes. Mounted
// AFTER the workflow incoming router because that one handles GitHub
// webhook callbacks whose Host header would never match the subdomain
// pattern, and short-circuiting it would only skip the chance to reject
// non-preview hosts.
app.use((req, _res, next) => {
  const base = config.previewSubdomainBase;
  if (!base) return next();
  const target = parsePreviewSubdomainHost(req.headers.host, base);
  if (!target) return next();
  // Preserve the original suffix (query string included). Express
  // strips the host from req.url already, so it's just `/some/path?q=v`.
  req.url = previewSubdomainRewrittenUrl(target, req.url);
  // Mark so `authMiddleware` can choose the right cookie Path scope
  // (Path=/ on the subdomain origin vs. the proxy mount path on the
  // main Hub origin) and downstream handlers can pick the right CSP
  // / postMessage origin for cross-origin iframe behaviour.
  (req as unknown as { authPreviewArrivedViaSubdomain?: boolean }).authPreviewArrivedViaSubdomain =
    true;
  return next();
});

// For work in the organization an app belongs to, which need not be the active one.
const inProductionOrg: Pick<
  Parameters<typeof createProductionSupervisor>[0],
  'findProject' | 'notify' | 'projectViewers'
> = {
  findProject: (id) => findProjectIn(orgDataDir(getActiveOrgId()), id),
  notify: (event) =>
    handleBroadcastForNotifications(event, {
      broadcast,
      findProjectById: (id) => findProjectIn(orgDataDir(getActiveOrgId()), id),
      insert: (notification) => insertNotification({ ...notification, orgId: getActiveOrgId() }),
    }),
  projectViewers: (id) =>
    listProjectViewerUserIds(id, (p) => findProjectIn(orgDataDir(getActiveOrgId()), p)),
};
const productionApps = createProductionSupervisor(inProductionOrg);

app.use(createProductionEdgeRoutes());
app.use(
  createProductionMailRelayRoutes({
    projectIn: (orgId, id) => findProjectIn(orgDataDir(orgId), id),
  }),
);
app.use(createMailSinkRoutes());

// Remote runner-fleet control plane (pull-based agents). Mounted BEFORE
// authMiddleware: fleet agents have no Hub session — these routes self-auth via
// the fleet token (/register) and HMAC agent tokens (all others). Inert until a
// fleet token is configured (FINALIZE_RUNNER_FLEET_TOKEN); /register 404s otherwise.
app.use(
  createRunnerRoutes({
    production: productionApps,
    onEnvironmentBoot: saveEnvironmentBoot,
    layerCacheSaveUrl: createEnvironmentLayerCacheStore().saveUrl,
    // Persist + surface a runner's per-job resource summary (peak mem / CPU).
    onJobResources: ({ projectId, runId, jobName, matrixKey, summary }) => {
      recordJobResourceSummary(
        { stmts: stmts! },
        { projectId, runId, jobName, matrixKey, summary },
      );
      const gb = (b: number): string => (b / 1024 / 1024 / 1024).toFixed(2);
      console.log(
        `[finalize-job-resources] run=${runId} job=${jobName} matrix=${matrixKey || '(default)'} ` +
          `peak_mem=${gb(summary.peakMemBytes)}GB/${gb(summary.memTotalBytes)}GB ` +
          `peak_cpu=${summary.peakCpuPercent ?? '?'}% avg_cpu=${summary.avgCpuPercent ?? '?'}% ` +
          `samples=${summary.samples} dur=${Math.round(summary.durationMs / 1000)}s`,
      );
      broadcast({
        type: 'finalize_job_resources',
        run_id: runId,
        project_id: projectId,
        job_name: jobName,
        matrix_key: matrixKey,
        summary,
      });
    },
  }),
);
// Queue-depth autoscaler: scales the agent ECS service to run jobs concurrently
// (and back to zero when idle). No-op unless FINALIZE_FLEET_ECS_* are configured.
runHubJob('fleet-scaler', () => startFleetScaler());

app.use(authMiddleware);
// The outreach agent reads pages of strangers, so its sessions may not use the Hub.
app.use(
  outreachApiGuard({
    agentOfSession: (id) => {
      const session = stmts!.getSession.get(id) as SessionRow | undefined;
      return session ? (findAgent(session.agent_id)?.agent ?? null) : null;
    },
  }),
);
// Another person's desktop machine is never named in a response.
app.use(machinePrivacyMiddleware());

// Releases page powers the in-app "What's new" view, only reachable from
// the logged-in sidebar. Mount AFTER authMiddleware so the `?refresh=1`
// bypass cannot be looped by an unauthenticated caller to burn the
// configured GITHUB_TOKEN's rate-limit budget against api.github.com.
app.use(createReleasesRoutes());

const UPLOADS_DIR = resolveUploadsDir(config, __dirname);
migrateLegacyUploads({
  legacyUploadsDir: config.legacyUploadsDir,
  uploadsDir: UPLOADS_DIR,
  markerPath: path.join(config.dataDir, 'migrations', 'legacy-server-uploads-v1'),
});
mkdirSync(UPLOADS_DIR, { recursive: true });
app.use('/uploads', express.static(UPLOADS_DIR, { setHeaders: setUploadHeaders }));
// AWS deployments persist new uploads in the same private S3 bucket used for
// artifacts/replays. Keep local static first so files written before S3 was
// enabled remain readable; missing local files fall through to a signed S3 GET.
app.use('/uploads', createObjectUploadFallback(createUploadStore(config, UPLOADS_DIR)));
// Desktop: a file not held here may belong to a Hub-served session; ask the
// gateway projects' Hubs (no-op outside local mode or without gateway links).
app.use('/uploads', createHubUploadFallback({ getProjects }));

// Design artifact files: `<dataDir>/designs/<designId>/*` → `/design-files/<designId>/*`.
// Each design's directory is its own mount root so path traversal (../..) can't
// escape into a neighbouring design or out of the designs root entirely. We
// resolve the requested path and verify it lives inside the per-design root
// before handing off to express.static. Express already URL-decodes req.path
// so `%2e%2e` and friends arrive normalized.
app.use('/design-files/:designId', (req: Request, res: Response, next) => {
  const designId = req.params.designId as string;
  // Only allow [A-Za-z0-9-] ids so a malicious path segment (e.g. `..`, a
  // trailing slash, a null byte) can't be laundered through the designId
  // param. uuidv4 output is a strict subset of this alphabet.
  if (!/^[A-Za-z0-9-]+$/.test(designId)) {
    return res.status(400).json({ error: 'Invalid design id' });
  }
  // Verify the design belongs to the caller's org before serving files.
  const design = getDesignStore(designId, findProject, getActiveOrgId());
  if (!design) {
    return res.status(404).json({ error: 'Not found' });
  }
  const root = path.resolve(getDesignsRoot(), designId);
  const requested = path.resolve(root, '.' + (req.path || '/'));
  if (requested !== root && !requested.startsWith(root + path.sep)) {
    return res.status(404).json({ error: 'Not found' });
  }
  setDesignFileHeaders(res);
  return express.static(root, { fallthrough: false })(req, res, next);
});

// Session design-mode artifact files → `/session-files/<sessionId>/design/*`.
// Mirrors the `/design-files` mount but sources from the session's own store:
// a dev-project session serves from its *worktree* `design/` dir; a workflow
// (no-code) session serves from the Hub data-dir store
// (`<dataDir>/design-sessions/<sessionId>/`). This is what the in-session
// Design-mode canvas pane renders (see SessionDesignModePane / DesignCanvas on
// the web client). Handler + guards live in session-files-mount.ts so they
// unit-test without booting the server.
app.use(
  '/session-files/:sessionId/design',
  createSessionDesignFilesHandler({
    getSession: (id) => stmts!.getSession.get(id) as SessionRow | undefined,
    dataDir: config.dataDir,
  }),
);

// Hub-hosted repo README images: `![alt](docs/media/x.png)` refs are repo-
// relative and would 404 against the SPA origin, so the README image slots
// render blank. The client rewrites relative image srcs to this mount, which
// streams the raw image blob out of the bare repo. Non-`/api/` path so an
// `<img>` (which can't send the SPA bearer token) still loads it; image-only
// content types keep it from becoming a general repo-file exfil channel.
app.use(
  '/git-host-media/:projectId',
  createGitHostMediaHandler({
    findProject: (id) => findProject(id) ?? null,
    validateToken: (projectId, branch, token) =>
      validateGitHostMediaToken(projectId, branch, token),
    readBlob: (projectId, filePath, branch) => readRepoBlob(projectId, filePath, branch),
  }),
);

const CLIENT_DIST: string =
  process.env.AGENT_HUB_SERVE_CLIENT || path.join(__dirname, '..', 'client', 'dist');
if (existsSync(CLIENT_DIST) && existsSync(path.join(CLIENT_DIST, 'index.html'))) {
  app.use(express.static(CLIENT_DIST));
}

// Exported so server tests can inject a fake entry to exercise the
// "session is still streaming" guard on `POST /api/sessions/:id/create-pr`
// without spinning up a real CLI. Production code should keep using the
// existing call sites (`activeProcesses.set` / `.get` / `.delete`) below.
export const activeProcesses = new Map<
  string,
  import('./active-chat-process.js').ActiveChatProcess
>();

// Preview runtime
//
// The reaper is scheduled below the runtime construction so it picks up
// the same instance the chat handler + session archive hooks use; a
// per-tick orphan check tears down rows whose project has been deleted
// out from under them.
// Docker-aware: `AGENT_HUB_PREVIEW_HEALTH_HOST` (e.g. `host.docker.internal`)
// only reaches a preview port when the Hub actually runs in a container across
// the docker-host boundary. With docker features disabled the preview runs
// co-resident on the host adapter and answers on loopback, so the readiness
// probe (and the proxy, via `resolvePreviewUpstreamHost`) must ignore the
// gateway and fall back to the runtime's `http://127.0.0.1:<port>` default —
// otherwise the probe dials a dead gateway port and the preview hangs
// "starting". See resolvePreviewHealthHost.
const previewHealthHost = resolvePreviewHealthHost() ?? undefined;
const previewUrlBase = createPreviewUrlBase(config.publicUrl);
// Hub-owned compose stack reaping (containers/networks on group stop, volumes
// too on archive/delete) shells out to `docker`. Off on docker-less hosts and
// in tests, where teardown falls back to the project's `stopCommand` alone.
// See server/preview/compose-stack-reaper.ts.
const previewComposeRunDocker =
  process.env.NODE_ENV !== 'test' &&
  !process.env.AGENT_HUB_TEST_MODE &&
  resolveDockerAvailability().enabled
    ? runDockerCommand
    : null;
// Another Hub on this docker host may own a session this database knows (a copy)
// or does not (a fresh one).
const sessionDockerOwnership = createSessionDockerOwnership({
  orgs: openOrgDatabases,
  hubId: hubInstanceId,
});
configureWorkspaceOwnership({
  hubId: hubInstanceId,
  ownsSession: sessionDockerOwnership.owns,
  ownsRun: (runId) => lookupFinalizeRunState(runId, openOrgDatabases()) === 'ended',
});
// Env overrides for the preview reaper's page-cache backstop. Both parse to a
// non-negative integer or undefined (fall back to the runtime defaults: 1800s
// idle TTL, 3 concurrent stacks). AGENT_HUB_PREVIEW_MAX_LIVE_STACKS=0 disables
// the concurrency cap entirely.
const previewIdleTtlSecondsOverride = parseNonNegativeIntEnv(
  process.env.AGENT_HUB_PREVIEW_IDLE_TTL_SECONDS,
);
const previewMaxLiveStacksOverride = parseNonNegativeIntEnv(
  process.env.AGENT_HUB_PREVIEW_MAX_LIVE_STACKS,
);
const { devServerRuntime } = createPreviewRuntimes({
  db: getDb(),
  getProject: (id) => findProject(id) ?? null,
  runDocker: previewComposeRunDocker,
  ownsSession: sessionDockerOwnership.owns,
  onSessionActivity: (sessionId) => {
    sessionEnvManager.get(sessionId)?.touch();
  },
  devServerConfig: {
    urlBase: previewUrlBase,
    // Per-entry proxy URL: primary keeps the root mount, extra ports resolve to
    // their `/p/<internalPort>` sub-mount.
    portClientUrl: ({ sessionId, hostPort, internalPort, primary }) =>
      resolveDevServerPortClientUrl(config.publicUrl, sessionId, hostPort, internalPort, primary),
    ...(previewHealthHost
      ? { healthUrlBase: (port: number) => `http://${previewHealthHost}:${port}` }
      : {}),
    // Ops levers for the preview page-cache backstop (2026-09-04 prod outage):
    // shorten the idle TTL or tighten the concurrent-stack cap live, no deploy.
    ...(previewIdleTtlSecondsOverride !== undefined
      ? { defaultIdleTtlSeconds: previewIdleTtlSecondsOverride }
      : {}),
    ...(previewMaxLiveStacksOverride !== undefined
      ? { maxLiveStacks: previewMaxLiveStacksOverride }
      : {}),
  },
  notifyLog: ({ sessionId, groupId, processName, line, stream }) => {
    try {
      broadcast({
        type: 'agenthub_preview',
        kind: 'preview_log',
        sessionId,
        previewId: groupId,
        processName,
        line,
        stream,
      } as Record<string, unknown>);
    } catch {
      /* best-effort — never let a broadcast failure stall the spawn */
    }
  },
  // Fires when the background health-check flips a compose group to a
  // terminal state. Without this hook the only path that broadcasts
  // `preview` / `preview_failed` is the chat-handler poll loop in
  // `handlePreviewBlock`, which exits as soon as the chat turn ends. A
  // client that reconnected after `handlePreviewBlock` returned (slow
  // boot, WS drop mid-build) would never see the transition. The
  // runtime owns the truth — broadcast it directly from there.
  notifyStatus: ({ sessionId, groupId, status, port, url, logTail, error, ports }) => {
    try {
      if (status === 'ready') {
        broadcast({
          type: 'agenthub_preview',
          kind: 'preview',
          sessionId,
          previewId: groupId,
          // We don't have the original `<agenthub:preview>` target/route
          // here — the chat-handler call site is the only place that
          // knows them. Use the same generic defaults the WS connect
          // snapshot uses; clients render against `route='/'` already.
          target: 'client',
          route: '/',
          agentReason: '',
          previewUrl: url,
          fullUrl: url,
          port,
          // Multi-port dev servers ship their port list so the pane can
          // render a selector; a single-port group omits it (see
          // getClientPorts / previewSnapshotEventFromRow).
          ...(ports && ports.length > 1 ? { ports } : {}),
          screenshotPath: null,
          logTail,
        } as Record<string, unknown>);
      } else {
        broadcast({
          type: 'agenthub_preview',
          kind: 'preview_failed',
          sessionId,
          previewId: groupId,
          target: 'client',
          route: '/',
          agentReason: '',
          error: error ?? 'preview boot failed',
          logTail,
        } as Record<string, unknown>);
      }
    } catch {
      /* best-effort — same rationale as notifyLog */
    }
  },
});

// Reflector: proposes skill lessons after failed sessions (off per project
// by default). Runs from Finalize and QA without blocking either.
configureReflector({
  getDb,
  cfg: config,
  findProject: (projectId) => findProject(projectId) ?? null,
  resolveSession: (sessionId) => {
    const session = stmts!.getSession.get(sessionId) as SessionRow | undefined;
    if (!session || session.deleted_at) return null;
    const found = findAgent(session.agent_id);
    return {
      agentId: session.agent_id,
      agentRole: found?.agent.role ?? null,
      ownerUserId: getSessionOwner(sessionId),
    };
  },
  buildSpawnEnv: (ownerUserId, engine) =>
    resolveSessionCliSpawnEnv({
      cfg: config,
      ownerId: ownerUserId,
      credsOwnerId: ownerUserId,
      sessionId: null,
      engine,
    }),
});

// Hub-owned background shells — long-running commands that survive across
// chat turns (the durable answer to "background Bash can't be monitored
// after the turn ends"). Reaped on session delete/archive via
// `stopBySessionId` in routes/sessions.ts.
const backgroundShellRuntime = createBackgroundShellRuntime({
  buildEnv: ({ sessionId }) => {
    const session = stmts!.getSession.get(sessionId) as SessionRow | undefined;
    if (!session || session.deleted_at) throw new Error('Session not found');
    return buildBackgroundShellEnv(session, findAgent(session.agent_id)?.project ?? null);
  },
  db: getDb(),
  dataDir: _activeDataDir,
  broadcast: (event) => {
    try {
      broadcast(event as unknown as Record<string, unknown>);
    } catch {
      /* best-effort — never let a broadcast failure stall the runtime */
    }
    // A shell starting or finishing moves an idle session in or out of
    // "Waiting on background task".
    if (event.type === 'background_shell_update' && stmts) {
      const sessionId = event.sessionId;
      queueMicrotask(() => {
        const agentId =
          (stmts!.getSession.get(sessionId) as SessionRow | undefined)?.agent_id ?? null;
        recomputeSessionState(stmts!, sessionId, { agentId, broadcast });
      });
    }
  },
});
setRunningBackgroundShellLookup((sessionId) =>
  backgroundShellRuntime.hasRunningForSession(sessionId),
);

/**
 * Write a `role: 'system'` transcript line for the watch loop and push it to
 * connected clients. Function declaration so it is hoisted above the watcher
 * construction below.
 */
function persistWatchSystemMessage(
  sessionId: string,
  content: string,
  meta: Record<string, unknown>,
): void {
  const msgId = uuidv4();
  const metadata = JSON.stringify(meta);
  stmts!.addMessage.run(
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
  stmts!.touchSession.run(sessionId);
  const message = (stmts!.getMessageById.get(msgId) as MessageRow | undefined) ?? {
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
  broadcast({ type: 'message_added', sessionId, message });
}

// The watch loop: when a watched background shell finishes, wake its session
// with the result instead of leaving it idle forever. Dispatches through the
// same `handleChat(null, …)` seam as the queue drain and ReAct continuations.
const backgroundShellWatcher = new BackgroundShellWatcher({
  runtime: backgroundShellRuntime,
  getSession: (sessionId) => stmts!.getSession.get(sessionId) as SessionRow | undefined,
  isSessionBusy: (sessionId) =>
    isSessionChatBusy(
      sessionId,
      activeProcesses,
      stmts!.getActiveTask.get(sessionId) as ActiveTaskRow | undefined,
    ),
  isSessionFinalizing: (sessionId) => Boolean(stmts!.getActiveFinalizeRunForSession.get(sessionId)),
  isSessionAwaitingUserInput: (sessionId) =>
    isAwaitingUserReply(stmts!.getMessages.all(sessionId) as MessageRow[]),
  dispatchChat: (msg) => handleChat!(null, msg as unknown as ChatMessage),
  persistSystemMessage: (sessionId, content, meta) =>
    persistWatchSystemMessage(sessionId, content, meta),
  listUnreportedCompletions: () =>
    getDb()
      .prepare(`SELECT * FROM background_shells WHERE watch = 1 AND status != 'running'`)
      .all() as BackgroundShellRow[],
});

// A session whose agent started a QA readiness check goes on when it ends.
const qaReadinessWakeDeps: QaReadinessWakeDeps = {
  getSession: (sessionId) => stmts!.getSession.get(sessionId) as SessionRow | undefined,
  isSessionBusy: (sessionId) =>
    isSessionChatBusy(
      sessionId,
      activeProcesses,
      stmts!.getActiveTask.get(sessionId) as ActiveTaskRow | undefined,
    ),
  isSessionFinalizing: (sessionId) => Boolean(stmts!.getActiveFinalizeRunForSession.get(sessionId)),
  isAwaitingUser: (sessionId) =>
    isAwaitingUserReply(stmts!.getMessages.all(sessionId) as MessageRow[]),
  dispatchChat: (msg) => handleChat!(null, msg),
};

// Work that waits for a person on a self-running project hears the answer here.
initAlwaysAsk({ broadcast, findProject });
initAlwaysAskAgent({
  ...qaReadinessWakeDeps,
  findProject,
  desktopTurn: (session) =>
    approvalAnswerTurn(session, {
      registry: desktopRunnerRegistry,
      ownerOf: getSessionOwner,
      workerRefusal: desktopWorkerTurnRefusal,
    }),
  postNote: (sessionId, text) =>
    postSessionSystemNote({ stmts: stmts!, broadcast }, sessionId, text),
});
initDomainChangeApproval();
const nameOfProject = ({ orgId, projectId }: { orgId: string; projectId: string }): string =>
  listProjectsIn(orgDataDir(orgId)).find((p) => p.id === projectId)?.name ?? projectId;
initStripeConnections({ projectName: nameOfProject });
initStripeChangeApproval();
initPlanCatalog({ projectName: nameOfProject });
initPlanChangeApproval({ findProject: inOrgFindProject(findProject) });
initSecurityFixApproval();
initAnnouncementApproval();
initOutreachPlatform(config);
initOutreachApproval({
  findProject,
  changed: (projectId) => broadcast(outreachEvent(projectId)),
});
initDeployPersonApproval(
  buildDeployOrchestratorDeps({
    broadcast,
    config,
    findProject,
    prepareCheckout: prepareDeploymentCheckout,
  }),
);

// Session pollers: user-confirmed recurring checks ("every 30 min check dev
// for new tickets until 9am") that wake one session until their window ends.
const sessionPollerStore = new SessionPollerStore(getDb());
sessionPollerStore.setMachineLookup((sessionId) => {
  const target = desktopRunnerTarget(stmts!.getSession.get(sessionId) as SessionRow | undefined);
  if (!target) return null;
  return {
    name: machineLabel(target),
    online: desktopRunnerState(getSessionOwner(sessionId), target).online,
  };
});
setActivePollerLookup((sessionId) =>
  summarizeActivePollers(sessionPollerStore.listActiveForSession(sessionId)),
);
/**
 * Every poller change can flip the session between `polling` and whatever it
 * shows otherwise, so re-resolve and push `session_state` after the update.
 */
function broadcastPollerEvent(event: Record<string, unknown>): void {
  broadcast(event);
  const sessionId = typeof event.sessionId === 'string' ? event.sessionId : null;
  if (event.type !== SESSION_POLLER_UPDATED_EVENT || !sessionId) return;
  const agentId = (stmts!.getSession.get(sessionId) as SessionRow | undefined)?.agent_id ?? null;
  recomputeSessionState(stmts!, sessionId, { agentId, broadcast });
}
const sessionPollerScheduler = new SessionPollerScheduler({
  store: sessionPollerStore,
  getSession: (sessionId) => stmts!.getSession.get(sessionId) as SessionRow | undefined,
  resolveProjectId: (session) => findAgent(session.agent_id)?.project?.id ?? null,
  isSessionBusy: (sessionId) =>
    isSessionChatBusy(
      sessionId,
      activeProcesses,
      stmts!.getActiveTask.get(sessionId) as ActiveTaskRow | undefined,
    ),
  isSessionFinalizing: (sessionId) => Boolean(stmts!.getActiveFinalizeRunForSession.get(sessionId)),
  isSessionAwaitingUserInput: (sessionId) =>
    isPollerBlockedByUserInput(stmts!.getMessages.all(sessionId) as MessageRow[]),
  dispatchChat: (msg) => handleChat!(null, msg as unknown as ChatMessage),
  desktopTurnCheck: (session, source) =>
    desktopAutomationCheck(session as SessionRow, getSessionOwner(session.id), source),
  getLatestAssistantText: (sessionId, afterMessageId) =>
    pollerRunReply(stmts!.getMessages.all(sessionId) as MessageRow[], afterMessageId)?.content ??
    null,
  isTurnChainActive: (sessionId) => agentActivity.isActive(sessionId),
  getRunBlockedReason: (sessionId, afterMessageId) =>
    pollerBlockedReasonFromMessages(
      stmts!.getMessages.all(sessionId) as MessageRow[],
      afterMessageId,
    ),
  getLatestMessageId: (sessionId) => {
    const messages = stmts!.getMessages.all(sessionId) as MessageRow[];
    return messages.length > 0 ? messages[messages.length - 1].id : null;
  },
  broadcast: (event) => broadcastPollerEvent(event),
  persistSystemMessage: (sessionId, content, meta) =>
    persistWatchSystemMessage(sessionId, content, meta),
});

// Orchestrate Auto start: forward cards from turns nobody is watching still
// start, because the server runs the countdown too.
const orchestrateLaunchStore = new OrchestrateLaunchStore(getDb());
const orchestrateAutoStarter = new OrchestrateAutoStarter({
  stmts: stmts!,
  store: orchestrateLaunchStore,
  findProject: (projectId) => findProject(projectId) ?? undefined,
  agentProjectId: (agentId) => findAgent(agentId)?.project?.id ?? null,
  canUseProject: ownerCanUseProject,
  dispatch: (args) =>
    dispatchProjectSession({ stmts: stmts!, broadcast: (e) => broadcast(e) }, args),
  broadcast: (event) => broadcast(event),
});
setOrchestrateAutoStarter(orchestrateAutoStarter);

// Epic manager threads: the Orchestrate session a person linked to an epic
// forwards each ready card to a worker. Readiness stays in the autonomous tick.
const epicReevaluationTimers = new Map<string, NodeJS.Timeout>();
const epicManager = new EpicManager({
  stmts: stmts!,
  db: getDb(),
  findProject,
  setSessionOwner,
  cancelAutoStarts: (sessionId) => {
    const prefix = `session-forward:${sessionId}:`;
    for (const key of orchestrateAutoStarter.pendingKeys()) {
      if (key.startsWith(prefix)) orchestrateAutoStarter.cancel(key);
    }
  },
  dispatchChat: (msg) => handleChat!(null, msg as unknown as ChatMessage),
  isSessionBusy: (sessionId) =>
    isSessionChatBusy(
      sessionId,
      activeProcesses,
      stmts!.getActiveTask.get(sessionId) as ActiveTaskRow | undefined,
    ),
  persistSystemMessage: (sessionId, content, meta) =>
    persistWatchSystemMessage(sessionId, content, meta),
  broadcast: (event) => broadcast(event),
  enrichSession: (row) => enrichSessionForClientForEpic(row, stmts!),
  managerMachineWait: (manager) => {
    const target = desktopRunnerTarget(manager);
    if (!target) return null;
    return desktopRunnerState(getSessionOwner(manager.id), target).online
      ? null
      : machineLabel(target);
  },
  managerEngineOut: (manager) => sessionEngineOutForOwner(config, manager),
  workerCommitsAhead: (worker) => epicWorkerCommitsAhead(stmts!, worker),
  // A board change (often the manager's own override) re-runs readiness for
  // projects with a running epic. Debounced: one change usually broadcasts
  // several kanban updates.
  requestReevaluation: (projectId) => {
    if (!autonomousProjects.has(projectId)) return;
    const prior = epicReevaluationTimers.get(projectId);
    if (prior) clearTimeout(prior);
    const timer = setTimeout(() => {
      epicReevaluationTimers.delete(projectId);
      runAutonomousLoop(projectId).catch((err: unknown) => {
        console.error('[epic-manager] re-evaluation failed:', (err as Error).message);
      });
    }, 2_000);
    timer.unref?.();
    epicReevaluationTimers.set(projectId, timer);
  },
});
setEpicManager(epicManager);
attachEpicManager(epicManager);
desktopRunnerRegistry.on('connect', () => epicManager.machineConnected());
setEpicWorkerStarter(spawnEpicWorkerForCard);
setEpicCardReadiness(epicCardReadinessRefusal);

// The session's environment, owned by the session rather than by whichever
// feature happened to start first. Preview, terminal, and session commands
// all resolve the same env from here, so they share one filesystem, one set
// of backing services, and one network.
const sessionEnvManager = new SessionEnvManager({
  resolveWorktree: (sessionId) => {
    const session = stmts!.getSession.get(sessionId) as SessionRow | undefined;
    if (!session) return null;
    // A desktop-run session's terminal opens in its worktree on this machine.
    const runnerWorktree = session.deleted_at ? null : desktopRunnerWorktreeFor(sessionId);
    if (runnerWorktree) return runnerWorktree;
    const project = findAgent(session.agent_id)?.project;
    return resolveSessionWorktreePath({
      worktreePath: session.worktree_path,
      useWorktree: session.use_worktree,
      deletedAt: session.deleted_at,
      projectCwd: project?.cwd ?? null,
      projectMode: getProjectMode(project),
    });
  },
  resolveStartupCommands: (sessionId) => {
    const session = stmts!.getSession.get(sessionId) as SessionRow | undefined;
    if (!session || session.deleted_at) return [];
    const project = findAgent(session.agent_id)?.project;
    if (!project) return [];
    return resolveSessionStartupCommands(project);
  },
  onStartupProgress: (update) => {
    emitSessionStartupProgress({
      stmts: stmts!,
      broadcast,
      sessionId: update.sessionId,
      status: update.stepStatus,
      startedAt: update.startedAt,
      finishedAt: update.finishedAt,
      detail: update.detail,
    });
  },
  // Sessions need unique host ports; identity mapping (internal===host)
  // collides when two sessions share port 5173.
  allocateHostPort: () => allocateEphemeralHostPort(),
});

/**
 * Read/write access to a session's worktree. Returns null when the session
 * has no worktree at all.
 */
async function resolveSessionWorktreeIo(sessionId: string): Promise<SessionWorktreeIo | null> {
  const session = stmts!.getSession.get(sessionId) as SessionRow | undefined;
  if (!session) return null;
  const project = findAgent(session.agent_id)?.project;
  const worktreePath = resolveSessionWorktreePath({
    worktreePath: session.worktree_path,
    useWorktree: session.use_worktree,
    deletedAt: session.deleted_at,
    projectCwd: project?.cwd ?? null,
    projectMode: getProjectMode(project),
  });
  if (!worktreePath) return null;
  return new HostWorktreeIo(worktreePath);
}

const runnerBaseBranches = createRunnerBaseBranchStore(
  path.join(config.dataDir, 'runner-base-branches.json'),
);

/**
 * Where the Changes pane of a desktop-run session reads on this computer: its
 * runner worktree (known from this run, or found on disk after a restart),
 * against the PR base the Hub last named. Null for any other session.
 */
function resolveDesktopRunnerChanges(
  sessionId: string,
): { io: SessionWorktreeIo | null; baseBranch: string | null } | null {
  if (!isRunnerSessionRow(sessionId)) return null;
  const session = stmts!.getSession.get(sessionId) as SessionRow | undefined;
  const baseBranch = runnerBaseBranches.get(sessionId);
  if (!session || session.deleted_at) return { io: null, baseBranch };
  const projectId = findAgent(session.agent_id)?.project?.id;
  let folder = desktopRunnerWorktreeFor(sessionId);
  if (!folder && projectId) {
    const onDisk = localSessionWorktreePath(
      path.join(config.dataDir, 'runner-worktrees'),
      projectId,
      sessionId,
    );
    if (existsSync(onDisk)) folder = onDisk;
  }
  return { io: folder ? new HostWorktreeIo(folder) : null, baseBranch };
}

// Modules below the route layer (chat-turn hooks, auto-commit) reach the
// worktree through this registry rather than a threaded dependency.
setSessionWorktreeIoResolver(resolveSessionWorktreeIo);

// Enrichment paths that omit `project` (WS broadcasts, most routes) resolve the
// owning project here so client capability flags (can_design_mode) stay authoritative instead of assuming a non-workflow
// project. See enrichSessionForClient.
setSessionProjectResolver((row) => findAgent(row.agent_id)?.project ?? null);
// Runner rows exist only in the desktop app, which links projects to a Hub.
if (LOCAL_MODE) setRunnerSessionResolver((sessionId) => isRunnerSessionRow(sessionId));
// A message queued while the session worktree lock was held starts once it is released.
// Through routeDeps, the one drain entry point the routes use too.
setSessionWorktreeLockReleasedHook((sessionId) => routeDeps.drainSessionQueue?.(sessionId));

// One persistent terminal shell per Agent Hub session, in the session's own
// environment. It does not depend on a dev server having been started.
export const ptyHost = new PtyHost({
  createSession: (sessionId) => {
    const session = stmts!.getSession.get(sessionId) as SessionRow | undefined;
    if (!session || session.deleted_at) throw new Error('Session not found');
    const found = findAgent(session.agent_id);
    if (!found) throw new Error('Session agent not found');

    return new PtySession({
      sessionId,
      // Resolved on first attach: starting a container takes seconds, and
      // the env may already exist because the preview started it.
      env: () => sessionEnvManager.ensure(sessionId),
      // Same project AWS profiles the agent's spawns get, so `aws --profile
      // <name>` in the Terminal tab resolves instead of erroring out.
      shellEnv: (env) =>
        buildTerminalShellEnv(found.project, {
          envKind: env.kind,
          ownerUserId: session.owner_user_id ?? null,
        }),
      // The shell runs as the Hub's OS user; confine it to this session's
      // worktree so it cannot read other sessions' folders or the data dir.
      wrapLaunch: (launch, env) =>
        sandboxTerminalLaunch(launch, {
          sessionId,
          projectId: found.project.id,
          envKind: env.kind,
          resolveWorktreePath: async () => (await env.mountWorktree()).hostPath,
        }),
    });
  },
});

if (process.env.NODE_ENV !== 'test' && !process.env.AGENT_HUB_TEST_MODE) {
  // Scheduled per the reaper's documented contract — every 60 s, scan
  // `worktree_preview_groups` and tear down idle / orphaned rows, so a
  // preview that never received a `touch` (e.g. the WS session dropped)
  // doesn't accumulate.
  //
  // The dev server runs as a managed host process and never touches
  // docker, so this reaper must run on every host including docker-less
  // ones (e.g. a preview of agent-hub itself). The finalize reapers below
  // shell out to `docker` and stay gated on `resolveDockerSweeps()`
  // so a docker-less Hub doesn't throw once a minute forever. See
  // server/docker-availability.ts.
  const dockerSweeps = resolveDockerSweeps();
  if (!dockerSweeps.enabled) {
    console.warn(`[reapers] ${dockerSweeps.reason}; skipping the docker sweeps`);
  }

  scheduleHubJob(
    'preview-reaper',
    PREVIEW_REAPER_CRON,
    () => {
      void devServerRuntime.reap(Date.now()).catch((err: unknown) => {
        console.warn('[dev-server-reaper] tick failed:', (err as Error).message);
      });
      // Session environments outlive their previews, so the dev-server reaper
      // above never releases them. A container holding a database and an
      // image cache is not free; reclaim the ones nobody has touched.
      void sessionEnvManager.reap(Date.now()).catch((err: unknown) => {
        console.warn('[session-env-reaper] tick failed:', (err as Error).message);
      });
    },
    { name: 'preview-reaper' },
  );

  // Finalize DinD runner reaper — sweep orphaned runner containers + graph
  // volumes left behind when a run is hard-killed (OOM / ENOSPC / Hub crash)
  // before its per-job teardown could run. Active runs (ended_at IS NULL) are
  // never touched. Docker-gated: a docker-less Hub never runs Finalize jobs, so
  // there is nothing to reap and the daemon probe would only spam.
  // See server/finalize/finalize-reaper.ts.
  if (dockerSweeps.enabled) {
    scheduleHubJob(
      'finalize-reaper',
      FINALIZE_REAPER_CRON,
      () => {
        void runFinalizeReaper({
          hubId: hubInstanceId,
          runState: (runId) => lookupFinalizeRunState(runId, openOrgDatabases()),
        }).catch((err) => {
          console.warn('[finalize-reaper] tick failed:', (err as Error).message);
        });
      },
      { name: 'finalize-reaper' },
    );

    // Compose stacks, `agent-hub.session=<id>` resources and preview volumes of
    // sessions that ended: containers squatting pool ports, networks, and
    // per-session database volumes that fill the root disk. Per-session
    // teardown handles the live path; this is the backstop for archives that
    // ran while the Hub was down or whose teardown failed. Only sessions this
    // Hub owns are touched. See server/preview/docker-leftover-sweep.ts.
    const sweepDockerLeftovers = createDockerLeftoverSweep({
      run: runDockerCommand,
      ownership: sessionDockerOwnership,
      orgs: openOrgDatabases,
      getStartCount: (composeProject) => devServerRuntime.getPreviewStartCount(composeProject),
      diskUsedPercent: () => readDockerDiskUsedPercent(runDockerCommand),
    });
    void runHubJob('docker-leftover-sweep', () => sweepDockerLeftovers());
    scheduleHubJob(
      'docker-leftover-sweep',
      FINALIZE_REAPER_CRON,
      () => void sweepDockerLeftovers(),
      {
        name: 'compose-stack-reaper',
      },
    );
  }

  // Staging checkouts for sessions whose worktree lives in their own env. Kept
  // separate from the container reaper above because the retention rule is
  // different: a run parked at `ready_to_push` has `ended_at` set but still
  // holds the only copy of the commits it validated, so it must survive until
  // the push lands. Local deploys share the root (keyed by deployment id), so
  // live deployments are retained too. Not docker-gated: staging is plain git.
  scheduleHubJob(
    'finalize-source-reaper',
    FINALIZE_REAPER_CRON,
    () => {
      void reapFinalizeSourceCheckouts({
        retainRunIds: () => retainedFinalizeSourceIdsOfAllOrgs(openOrgDatabases()),
      }).catch((err) => {
        console.warn('[finalize-source] reap tick failed:', (err as Error).message);
      });
    },
    { name: 'finalize-source-reaper' },
  );

  // QA environments nobody is waiting on: run ended, deadline passed, runner
  // lost, or teardown not confirmed yet.
  scheduleHubJob(
    'finalize-qa-environments',
    FINALIZE_REAPER_CRON,
    () => {
      void reconcileFinalizeQaEnvironments().catch((err) => {
        console.warn('[qa-env] reconcile tick failed:', (err as Error).message);
      });
    },
    { name: 'finalize-qa-environments' },
  );

  // Runs parked at ready_to_push under a level that pushes: retry a push a
  // missed event left behind, restart Finalize when the base moved under it,
  // and say why a run is still waiting. See finalize/automation-runner.ts.
  scheduleHubJob(
    'finalize-parked-run-sweep',
    FINALIZE_REAPER_CRON,
    () => {
      void sweepParkedFinalizeRuns().catch((err: unknown) => {
        console.warn('[finalize-automation] parked-run sweep tick failed:', (err as Error).message);
      });
    },
    { name: 'finalize-parked-run-sweep' },
  );

  // Runtime stuck-run reaper — steady-state analog to boot-recovery. boot only
  // fails stuck run ROWS on Hub start; an autonomous (`agent_block`) run whose
  // orchestrator dies/hangs mid-process (e.g. a transient runner-lease-expiry
  // blip, NO restart) otherwise hangs in `status=running` forever — the stall
  // watchdog only arms in live mode and the container reaper never touches the
  // row. This once-a-minute sweep flips such runs to infra_error (+ stranded
  // steps skipped, terminal broadcast) and re-triggers a fresh, non-destructive
  // run via the boot-retrigger path (its crash-loop cap bounds reap→retrigger).
  // SQLite + broadcast, so NOT docker-gated. See stuck-run-reaper.ts.
  scheduleHubJob(
    'finalize-stuck-reaper',
    STUCK_RUN_REAPER_CRON,
    () => {
      void runStuckRunReaper({
        stmts: stmts!,
        broadcast,
        onReaped:
          process.env.NODE_ENV === 'test'
            ? undefined
            : (reaped) =>
                retriggerInterruptedFinalizeRunsOnBoot(routeDeps, reaped).then(() => undefined),
      }).catch((err) => {
        console.warn('[finalize-stuck-reaper] tick failed:', (err as Error).message);
      });
    },
    { name: 'finalize-stuck-reaper' },
  );

  // Runner job-log retention reaper: age TTL + size cap on `runner_job_logs`
  // (orgs.db), batched DELETEs. Pure SQLite, so NOT docker-gated; runs on every
  // Hub. Cadence from FINALIZE_RUNNER_JOB_LOG_REAPER_CRON (default every 5 min).
  // See server/finalize/runner-job-log-reaper.ts.
  scheduleHubJob(
    'runner-job-log-reaper',
    resolveReaperCron(),
    () => {
      try {
        runRunnerJobLogReaper();
      } catch (err) {
        console.warn('[runner-job-log-reaper] tick failed:', (err as Error).message);
      }
    },
    { name: 'runner-job-log-reaper' },
  );

  // Customer-application log retention + quota reaper — bound the dedicated
  // logs.db store by time window and per-project byte quota (decision
  // LOG-STORE). Pure SQLite against logs.db; runs on every Hub.
  scheduleHubJob(
    'log-retention-reaper',
    LOG_RETENTION_REAPER_CRON,
    () => {
      try {
        runLogRetentionReaper();
      } catch (err) {
        console.warn('[log-retention-reaper] tick failed:', (err as Error).message);
      }
    },
    { name: 'log-retention-reaper' },
  );

  // Notification inbox retention: read rows after 30 days, unread after 90
  // (spec STORAGE). Pure SQLite against orgs.db; runs on every Hub.
  scheduleHubJob(
    'notifications-prune',
    NOTIFICATIONS_PRUNE_CRON,
    () => {
      void runNotificationsPrune();
      try {
        // Open Reminders panes drop the pruned rows too.
        for (const pruned of pruneDismissedReminders()) {
          broadcastReminderUpdate(broadcast, 'deleted', pruned);
        }
      } catch (err) {
        console.warn('[reminders] prune failed:', (err as Error).message);
      }
    },
    { name: 'notifications-prune' },
  );

  // Personal reminders: fire due ones into the notification inbox. The claim is
  // an atomic UPDATE, so overlapping ticks or Hubs never notify twice.
  // The same tick retries queued calendar-event deletions and failed event
  // updates whose backoff has elapsed.
  scheduleHubJob(
    'reminders-tick',
    REMINDERS_TICK_CRON,
    () => {
      void runRemindersTick(broadcast);
      runHubJob('reminder-calendar-sync', () => {
        void runReminderCalendarMaintenance(
          { googleOAuth: routeDeps.config.googleOAuth },
          new Date(),
          broadcast,
        );
      });
    },
    { name: 'reminders-tick' },
  );

  // AWS resource inventory sync (decision INFRA-SCOPE) — hourly describe-API
  // sweep that seeds `infra_resources` for every enabled scope row. Deliberately
  // slower than metric collection: inventory changes at the pace of launches and
  // terminations. It issues AWS calls, so it is wrapped rather than run inline,
  // and it is a no-op on a Hub with no scope rows.
  scheduleHubJob(
    'infra-inventory-sync',
    INFRA_INVENTORY_SYNC_CRON,
    wrapCronTick(() => runInfraInventorySync(), 'infra-inventory-sync'),
    defaultTickOptions({
      intervalSeconds: estimateIntervalSeconds(INFRA_INVENTORY_SYNC_CRON),
      name: 'infra-inventory-sync',
    }),
  );

  // AWS metric collection (decision INFRA-COLLECT) — batched GetMetricData
  // against the inventory the sweep above maintains. `noOverlap` comes from
  // defaultTickOptions and is load-bearing here rather than hygienic: a tick
  // that overran into the next one would re-issue the same billed queries
  // against the same window for no new data.
  scheduleHubJob(
    'infra-metric-collector',
    INFRA_COLLECT_CRON,
    // `broadcast` is passed so a cost-ceiling transition raises an in-app notice
    // rather than only a log line (decision INFRA-COST: the collector "never
    // silently keeps spending"). It fires on the transition, not per tick.
    //
    // Alert evaluation is chained to this tick rather than given its own cron,
    // and the flush between them is what makes the chain correct: points reach
    // the store through a batched write queue, so a sweep on an independent
    // schedule would routinely read the window before the tick that filled it.
    wrapCronTick(async () => {
      const collected = await runInfraMetricCollection({ broadcast });
      flushInfraWriteQueue();
      runInfraAlertEvaluation({
        broadcast,
        onAlertChange: (change) => void reportInfraAlertChange(routeDeps, change),
      });
      return collected;
    }, 'infra-metric-collector'),
    defaultTickOptions({
      intervalSeconds: estimateIntervalSeconds(INFRA_COLLECT_CRON),
      name: 'infra-metric-collector',
    }),
  );

  // Cost Explorer spend sync (decision INFRA-COST mechanism 5) — three times a
  // day, and no more. AWS updates billing data at most three times daily, so a
  // tighter cadence buys no fresher numbers and costs $0.01 per paginated
  // request with no free tier. The module enforces the same floor against a
  // persisted timestamp, so editing this cron string cannot buy a fourth charge.
  //
  // Deliberately not chained onto the metric collector's tick the way alert
  // evaluation is: that tick runs every five minutes, and anything sharing it
  // would have to re-derive this cadence from scratch.
  scheduleHubJob(
    'infra-cost-explorer',
    INFRA_COST_EXPLORER_CRON,
    wrapCronTick(() => runInfraCostExplorerSync(), 'infra-cost-explorer'),
    defaultTickOptions({
      intervalSeconds: estimateIntervalSeconds(INFRA_COST_EXPLORER_CRON),
      name: 'infra-cost-explorer',
    }),
  );

  // Infra metric retention + quota reaper (decision INFRA-STORE) — bound
  // infra.db by age window and per-project byte quota. Pure SQLite, no AWS
  // calls, and a no-op on a Hub whose infra.db never opened.
  scheduleHubJob(
    'infra-retention-reaper',
    INFRA_RETENTION_REAPER_CRON,
    () => {
      try {
        runInfraRetentionReaper();
      } catch (err) {
        console.warn('[infra-retention-reaper] tick failed:', (err as Error).message);
      }
    },
    { name: 'infra-retention-reaper' },
  );

  void runHubJob('release-notification-outbox-worker', () =>
    runReleaseNotificationOutboxWorker({ broadcast, cfg: config }),
  );
  scheduleHubJob(
    'release-notification-outbox-worker',
    RELEASE_NOTIFICATION_OUTBOX_WORKER_CRON,
    () => {
      void runReleaseNotificationOutboxWorker({ broadcast, cfg: config });
    },
    { name: 'release-notification-outbox-worker', noOverlap: true },
  );
  void runHubJob('infra-alert-outbox-worker', () => runInfraAlertOutboxWorker());
  scheduleHubJob(
    'infra-alert-outbox-worker',
    INFRA_ALERT_OUTBOX_WORKER_CRON,
    () => {
      void runInfraAlertOutboxWorker();
    },
    { name: 'infra-alert-outbox-worker', noOverlap: true },
  );

  // AWS Health ingest commits the event, answers EventBridge inside its
  // 5-second timeout, and fans out afterwards. This sweep re-runs the fan-out
  // for anything that crashed or failed in that window.
  const sweepInfraHealth = (): void => {
    recoverPendingInfraHealthNotifications({
      projectIds: getProjects().map((project) => project.id),
      broadcast,
    });
  };
  runHubJob('infra-health-notification-recovery', sweepInfraHealth);
  scheduleHubJob(
    'infra-health-notification-recovery',
    INFRA_HEALTH_RECOVERY_CRON,
    sweepInfraHealth,
    {
      name: 'infra-health-notification-recovery',
      noOverlap: true,
    },
  );
}

initFinalizeQaEnvironments({ broadcast });

const environmentReaper = createEnvironmentReaper({
  hubId: hubInstanceId,
  orgs: openOrgDatabases,
  run: resolveDockerAvailability().enabled ? runDockerCommand : null,
  teardown: (ref) => createLocalEnvironmentRunner({ hubId: hubInstanceId }).teardown(ref),
  scale: () => void reconcileFleetCapacity(),
});

const environmentCleanupAlerts = createEnvironmentCleanupAlerts({
  orgs: openOrgDatabases,
  // Not a broadcast: the text is for the addressed admins, not for every client.
  notify: (event) => handleBroadcastForNotifications(event, { broadcast }),
  projectViewers: (id) => listProjectViewerUserIds(id, findProject),
  projectName: (id) => findProject(id)?.name || id,
  countUnread: countUnreadNotifications,
  broadcast,
});

const diskSpaceAlerts = createDiskSpaceAlerts({
  dataDir: config.dataDir,
  largestFolders: (diskPath) => measureFolders(hubFolders(config), diskPath),
  // Not a broadcast: the text is for admins, not for every client.
  notify: (event) => handleBroadcastForNotifications(event, { broadcast }),
  countUnread: countUnreadNotifications,
  broadcast,
});

const qaHealthAlerts = createQaHealthAlerts({
  projects: getProjects,
  notify: (event) => handleBroadcastForNotifications(event, { broadcast }),
  projectViewers: (id) => listProjectViewerUserIds(id, findProject),
  countUnread: countUnreadNotifications,
  broadcast,
});

const productionHosts = createProductionHostScaler({
  notify: (event) => handleBroadcastForNotifications(event, { broadcast }),
});

const productionDatabases = createProductionDatabaseSupervisor({
  ...inProductionOrg,
  runningInstances: (orgId, projectId) =>
    listProductionInstances(projectId, orgId).map((i) => i.id),
});

const productionEmail = createProductionEmailWatch(inProductionOrg);
const stripeConnections = createStripeConnectionWatch(inProductionOrg);
// What a person's own change ran into is told at once, also in a preview.
onStripeNotice((sourceKey) => void stripeConnections.sendNotice(sourceKey));
const billingPlans = createPlanReconciler(inProductionOrg);
const revenueSync = createRevenueSync({
  review: createBillingEventsReview({ ...inProductionOrg, broadcast }),
});

const spendLimitNotices = createSpendLimitNotices({
  projects: getProjects,
  projectViewers: (id) => listProjectViewerUserIds(id, findProject),
  notify: (event) => handleBroadcastForNotifications(event, { broadcast }),
});

const operationsReports = createOperationsReports({
  cfg: config,
  orgs: openOrgDatabases,
  projectsIn: (orgId) => listProjectsIn(orgDataDir(orgId)),
  notify: inProductionOrg.notify,
  projectViewers: inProductionOrg.projectViewers,
  sendEmail: sendEmailResult,
  publicUrl: () => config.publicUrl || null,
});

const securityChecks = createSecurityChecks({
  broadcast: orgBroadcast(broadcast),
  orgs: openOrgDatabases,
  projectsIn: (orgId) => listProjectsIn(orgDataDir(orgId)),
});

const outreachSiteChecks = createOutreachSiteChecks({
  broadcast: orgBroadcast(broadcast),
  orgs: openOrgDatabases,
  projectsIn: (orgId) => listProjectsIn(orgDataDir(orgId)),
});

const billingSiteChecks = createBillingSiteChecks({
  broadcast: orgBroadcast(broadcast),
  orgs: openOrgDatabases,
  projectsIn: (orgId) => listProjectsIn(orgDataDir(orgId)),
});

const deployHealthWatch = createHubDeployHealthWatch({ broadcast, config });
const productionDeploys = createHubProductionDeploys({ broadcast, config });

/** Remove QA and PR environments that have no live owner. */
async function sweepEnvironments(): Promise<void> {
  await environmentReaper.sweep().catch((err: unknown) => {
    console.warn('[env-reaper] sweep failed:', (err as Error).message);
  });
}

/** Not awaited by the archive: a teardown that is not confirmed is retried by the reconcile tick. */
function stopQaEnvironmentsOfSession(sessionId: string): void {
  void finalizeQaEnvironments()
    .stopForSession(sessionId)
    .catch((err: unknown) => {
      console.warn(`[qa-env] stop for session ${sessionId} failed:`, (err as Error).message);
    });
}

/** Full route wiring; exported so integration tests can `vi.spyOn(routeDeps, 'broadcast')`. */
export const routeDeps: RouteDeps = {
  stmts: stmts!,
  broadcast,
  nativePr,
  prEnvironments,
  presentPrEnvironment: (env) =>
    presentPrEnvironmentUrl(env, config.previewSubdomainBase, config.publicUrl),
  readGithubPrState: readGithubPrStateFor,
  findProject,
  findAgent,
  getEnrichedAgent,
  allAgents,
  saveProjects,
  handleChat: (ws: unknown, msg: ChatMessage) => handleChat!(ws, msg),
  handleCancel,
  drainSessionQueue: (sessionId: string) => drainQueue(sessionId),
  lastDispatchedReviewId,
  scheduleAutonomousEpic,
  autonomousCrons,
  runAutonomousLoop,
  config,
  getProjects,
  setProjects,
  serverDir: __dirname,
  buildTranscript,
  summarizeTranscript,
  DEFAULT_MODEL,
  activeProcesses,
  getProjectDataDir,
  retireIntakeAgents,
  ensureSkillBuilderAgents,
  ensureQaAgents,
  ensureReviewerAgents,
  ensureContextFiles,
  getClaudeBin: () => CLAUDE_BIN,
  setClaudeBin: (v: string) => {
    CLAUDE_BIN = v;
  },
  getCursorBin: () => CURSOR_BIN,
  setCursorBin: (v: string) => {
    CURSOR_BIN = v;
  },
  getGeminiBin: () => GEMINI_BIN,
  setGeminiBin: (v: string) => {
    GEMINI_BIN = v;
  },
  getCodexBin: () => CODEX_BIN,
  setCodexBin: (v: string) => {
    CODEX_BIN = v;
  },
  getGrokBin: () => GROK_BIN,
  setGrokBin: (v: string) => {
    GROK_BIN = v;
  },
  getMuseBin: () => MUSE_BIN,
  setMuseBin: (v: string) => {
    MUSE_BIN = v;
  },
  initDb,
  reloadProjects,
  setActiveDataDir: (v: string) => {
    _activeDataDir = v;
  },
  restoreAutonomousCrons,
  scheduleAll,
  getDevServerRuntime: () => devServerRuntime,
  touchSessionEnv: (sessionId) => {
    sessionEnvManager.get(sessionId)?.touch();
  },
  getBackgroundShellRuntime: () => backgroundShellRuntime,
  getBackgroundShellWatcher: () => backgroundShellWatcher,
  disposeSessionEnv: async (sessionId: string) => {
    stopQaEnvironmentsOfSession(sessionId);
    await sessionEnvManager.dispose(sessionId);
  },
  getSessionWorktreeIo: resolveSessionWorktreeIo,
  resolveDesktopRunnerChanges: LOCAL_MODE ? resolveDesktopRunnerChanges : undefined,
  provisionSessionWorkspace: async (sessionId: string) => {
    const session = stmts!.getSession.get(sessionId) as SessionRow | undefined;
    if (!session) {
      throw new Error('Session not found');
    }
    const found = findAgent(session.agent_id);
    if (!found) {
      throw new Error('Agent not found');
    }
    const { project, agent } = found;
    const installCommand =
      (project as { commands?: { install?: string | null } }).commands?.install ?? null;
    const workspaceStartedAt = Date.now();
    // Only surface the "Preparing session workspace" progress step when there is
    // genuine clone work to do. The open-time ensure runs on every session
    // activation and is a fast no-op reuse for an already-cloned worktree;
    // emitting the step unconditionally made browsing the sidebar flash
    // "Preparing session workspace" on every session (the reported bug).
    const emitWorkspaceProgress = sessionWorkspaceNeedsProvisionProgress(session.worktree_path);
    if (emitWorkspaceProgress) {
      emitSessionWorkspaceProgress({
        stmts: stmts!,
        broadcast,
        sessionId,
        status: 'started',
        startedAt: workspaceStartedAt,
        // Only reached when there is real clone work (see
        // `sessionWorkspaceNeedsProvisionProgress`), so the spinner that
        // follows is a first-time clone + install, not a hang. Say so.
        detail: SESSION_WORKSPACE_PREP_DETAIL,
      });
    }
    let worktreePath: string;
    try {
      worktreePath = await ensureWorktree(
        session,
        project.cwd,
        agent.id,
        installCommand,
        null,
        project.repoUrl ?? null,
        project.id,
        undefined,
        project.githubRepo ?? null,
        hostedBarePathForProject(project),
      );
    } catch (err) {
      if (emitWorkspaceProgress) {
        emitSessionWorkspaceProgress({
          stmts: stmts!,
          broadcast,
          sessionId,
          status: 'failed',
          startedAt: workspaceStartedAt,
          finishedAt: Date.now(),
        });
      }
      throw err;
    }
    if (emitWorkspaceProgress) {
      emitSessionWorkspaceProgress({
        stmts: stmts!,
        broadcast,
        sessionId,
        status: 'completed',
        startedAt: workspaceStartedAt,
        finishedAt: Date.now(),
      });
    }
    // Clone-only. This is a SHARED provisioning primitive: Finalize/RUM setup
    // apply and design import also call it just to materialize the worktree
    // while they copy/commit files. Starting the session env here would make
    // those non-interactive flows run project startup hooks, and a failure
    // would turn an already-successful clone into no_worktree. The env is
    // started explicitly by the interactive
    // `POST …/workspace/ensure` route (via ensureSessionEnvironment) and by
    // autonomous dispatch (prepareAutonomousSessionEnv).
    return worktreePath;
  },
  ensureSessionEnvironment: async (sessionId: string) => {
    const session = stmts!.getSession.get(sessionId) as SessionRow | undefined;
    if (!session) throw new Error('Session not found');
    const found = findAgent(session.agent_id);
    if (!found) throw new Error('Agent not found');
    // Spike / no-worktree / workflow sessions have no per-session env to warm.
    if (!sessionUsesWorktree(session) || getProjectMode(found.project) === 'workflow') {
      return;
    }

    await sessionEnvManager.ensure(sessionId);
  },
  switchSessionWorkspaceBranch: async (sessionId: string, branch: string) => {
    const session = stmts!.getSession.get(sessionId) as SessionRow | undefined;
    if (!session) {
      throw new Error('Session not found');
    }
    const found = findAgent(session.agent_id);
    if (!found) {
      throw new Error('Agent not found');
    }
    const result = await switchSessionWorkspaceBranch(
      session,
      branch,
      found.project.githubRepo ?? null,
      hostedBarePathForProject(found.project),
    );
    if (result.kind !== 'switched') {
      throw new Error(result.message);
    }
    return { worktreePath: result.worktreePath, branch: result.branch };
  },
};

// Visibility gate for every project-scoped route. Mounted ahead of all
// project sub-routers so a new `/api/projects/:projectId/<thing>` route
// inherits the check for free. The gate masks unauthorized access as 404
// (not 403) so we don't leak the existence of private projects to
// non-members. DELETE on the project itself is allowed through so the
// route handler can apply its own Owner kill-switch logic.
// Desktop app: a project linked to a Hub with `remoteLink.gateway` is served
// by that Hub. Mounted ahead of every project, session and agent router so
// the client keeps calling the normal paths. Local mode only.
app.use(
  createHubGatewayMiddleware({
    findProject,
    getProjects,
    hasLocalSession: (id) => !!stmts!.getSession.get(id),
    hasLocalMessage: (id) => !!stmts!.getMessageById.get(id),
    sessionProjectId: (id) => {
      // Sessions carry no project column; a runner row records the project
      // it runs for, any other session belongs to its agent's project.
      const runnerProject = LOCAL_MODE ? runnerSessionProjectId(id) : null;
      if (runnerProject) return runnerProject;
      const session = stmts!.getSession.get(id) as { agent_id?: string } | undefined;
      return session?.agent_id ? (findAgent(session.agent_id)?.project.id ?? null) : null;
    },
    isRunnerSession: (id) => LOCAL_MODE && isRunnerSessionRow(id),
    messageSessionId: (id) =>
      (stmts!.getMessageById.get(id) as { session_id?: string | null } | undefined)?.session_id ??
      null,
    holdLocalForward: (chatSessionId, dispatchKey) =>
      holdLocalForward(stmts!, chatSessionId, dispatchKey, (owner, key, started) =>
        publishForwardStartedElsewhere({ stmts: stmts!, broadcast }, key, owner, started),
      ),
  }),
);
if (LOCAL_MODE) {
  // A linked project's agents are its Hub's: mirror them into the local roster
  // so Local sessions and on-demand review use the same agents as the Hub.
  setHubGatewayAgentsListener((target, agents, fetchedAt) => {
    // The live row: an unlink or relink while the list was in flight replaced
    // or cleared its link, and then this snapshot is not applied.
    const project = findProject(target.project.id);
    if (!project) return;
    const key = gatewayLinkKey(target.link);
    syncLinkedRoster(project, key, agents, fetchedAt, {
      takenElsewhere: (agentId, projectId) => {
        const owner = findAgent(agentId)?.project.id;
        return !!owner && owner !== projectId;
      },
      hasSessions: (agentId) => agentHasSessionReferences(getDb(), agentId),
      linkIsCurrent: () => {
        const link = gatewayLinkFor(project);
        return !!link && gatewayLinkKey(link) === key;
      },
      saveProjects,
      repoint: (from, to) => {
        repointLocalSessions(getDb(), from, to);
      },
      log: (message) => console.log(message),
    });
  });
}
if (LOCAL_MODE) {
  // Enumerates archives linked before sessions were archived by id, ahead of any request.
  ensureLinkTransferSchema();
  app.use(createLinkTransferBarrier({ findProject, findAgent }));
}
app.use('/api/projects/:projectId', createProjectVisibilityGate({ findProject }));

app.use(createMemoryRoutes(routeDeps));
app.use(createMemoryProposalRoutes(routeDeps));
app.use(createToolErrorRoutes());
app.use(createNoteRoutes(routeDeps));
app.use(createWikiRoutes(routeDeps));
app.use(createLogSourceRoutes(routeDeps));
app.use(createLogMetricsRoutes(routeDeps));
app.use(createLogSettingsRoutes(routeDeps));
app.use(createLogQueryRoutes(routeDeps));
app.use(createLogIssueRoutes(routeDeps));
// Write-only customer-log ingest (OTLP/HTTP + Agent Hub JSON batch). Public
// (see auth.ts PUBLIC_METHOD_PATTERNS); self-authenticate from an `ahlog_` token.
app.use(createLogIngestRoutes(routeDeps));
// Write-only AWS Health ingest, targeted by an EventBridge rule in the
// operator's own account. Public on the same terms; self-authenticates from an
// `ahhealth_` token.
app.use(createInfraHealthIngestRoutes(routeDeps));
app.use(createDesignRoutes({ ...routeDeps, getDesignsRoot }));
app.use(createSkillRoutes(routeDeps));
app.use(createBackgroundAgentRoutes(routeDeps));
app.use(createSessionDispatchRoutes(routeDeps));
app.use(
  createEpicRunTargetRoutes({ ...routeDeps, onTargetChanged: () => tryAutonomousDispatch() }),
);
app.use(createBoardRoutes(routeDeps));
app.use(createCardAcceptanceCaseRoutes(routeDeps));
app.use(createSignalCardRoutes(routeDeps));
app.use(createEscapedDefectRoutes(routeDeps));
app.use(createCheckProposalRoutes(routeDeps));
app.use(createConfigRoutes(routeDeps));
app.use(createSessionRoutes(routeDeps));
app.use(createSessionDiscardRoutes(routeDeps));
app.use(createSessionSidebarRoutes(routeDeps));
app.use(createSessionSpawnedRoutes(routeDeps));
app.use(createSessionContextUsageRoutes(routeDeps));
app.use(createArtifactRoutes(routeDeps));
app.use(createVerificationEvidenceRoutes(routeDeps));
app.use(createPullIntentRoutes(routeDeps));
app.use(
  createBackgroundShellRoutes({
    ...routeDeps,
    getBackgroundShellRuntime: () => backgroundShellRuntime,
  }),
);
app.use(createScriptBrowserRoutes(routeDeps));
app.use(
  createOrchestrateLaunchRoutes({
    ...routeDeps,
    getOrchestrateLaunchStore: () => orchestrateLaunchStore,
    getOrchestrateAutoStarter: () => orchestrateAutoStarter,
  }),
);
app.use(createSessionForwardCheckRoutes(routeDeps));
app.use(
  createSessionPollerRoutes({
    ...routeDeps,
    broadcast: broadcastPollerEvent,
    getSessionPollerStore: () => sessionPollerStore,
    kickSessionPollers: () => sessionPollerScheduler.tick(),
  }),
);
app.use(createFinalizeRoutes(routeDeps));
app.use(createFinalizeParityRoutes(routeDeps));
app.use(createFinalizeQuarantineRoutes(routeDeps));
app.use(createLocalBranchMergeRoutes(routeDeps));
app.use(createDefaultBranchSyncRoutes(routeDeps));
app.use(createFinalizeDisputeRulingRoutes(routeDeps));
app.use(createFinalizeConvergenceChoiceRoutes(routeDeps));
app.use(createFinalizeLandingWaitRoutes());
app.use(createEpicManagerMessageRoutes(routeDeps));
app.use(createEpicManagerHoldRoutes(routeDeps));
app.use(createFinalizeFindingReplyRoutes());
// Desktop app only: checks that an engine CLI starts before a machine turn,
// review or local on-demand review uses it.
const localEnginePreflight = createEnginePreflight({
  bins: () => ({
    claude: CLAUDE_BIN,
    cursor: CURSOR_BIN,
    gemini: GEMINI_BIN,
    codex: CODEX_BIN,
    grok: GROK_BIN,
  }),
  env: (engine) =>
    resolveSessionCliSpawnEnv({ cfg: config, ownerId: null, credsOwnerId: null, engine }),
});
// First-run setup in the desktop app reads the same check.
app.use(
  createDesktopSetupRoutes({
    preflight: localEnginePreflight,
    testEngine: async (engine) => {
      const out = await runOneShotPrompt(
        {
          engine: engine as SupportedEngine,
          model: '',
          prompt: 'Reply with the word OK and nothing else.',
          cwd: osTmpdir(),
          timeoutMs: 90_000,
          env: resolveSessionCliSpawnEnv({
            cfg: config,
            ownerId: null,
            credsOwnerId: null,
            engine,
          }),
          detailed: true,
        },
        config,
      );
      return out.code === 0 && out.stdout.trim()
        ? { ok: true as const }
        : { ok: false as const, error: out.stderr || out.stdout || `exit ${out.code}` };
    },
  }),
);

app.use(
  createOnDemandReviewRoutes(
    createOnDemandReviewService({
      db: getDb(),
      stmts: routeDeps.stmts,
      broadcast,
      findAgent: routeDeps.findAgent,
      isLocalServer: isLocalBundledServer,
      runReviewer: (args) => runReviewerTurn(buildInSessionReviewerDeps(routeDeps), args),
      desktop: {
        registry: desktopRunnerRegistry,
        defaultBranch: async (project, ownerUserId) =>
          (await defaultOriginFor(project, ownerUserId)).defaultBranch,
      },
      collectLocalDiff: (args) => collectWorkingTreeReviewDiff(args),
      listLocalBranches: (args) => listReviewBranches(args),
      localDefaultBranch: (folder) =>
        resolveFinalizeBaseBranchForCard({ card: null, session: null, worktreePath: folder }),
      sessionBusy: (sessionId) => routeDeps.activeProcesses.has(sessionId),
      // Only the desktop app's local server reviews sessions on this machine.
      ...(isLocalBundledServer() ? { enginePreflight: localEnginePreflight } : {}),
    }),
  ),
);
app.use(createFinalizeTestInventoryRoutes(routeDeps));
app.use(createDefaultBranchHealthRoutes(routeDeps));
app.use(createFinalizeQaSetupRoutes(routeDeps));
app.use(createFinalizeWizardRoutes(routeDeps));
app.use(createFinalizeCiConfigRoutes(routeDeps));
app.use(createFeatureMapRoutes(routeDeps));
app.use(createProjectRulesRoutes(routeDeps));
app.use(createDeploymentRoutes(routeDeps));
app.use(createReleaseNotificationSettingsRoutes(routeDeps));
app.use(createProjectBrandingRoutes(routeDeps));
app.use(createProjectRoutes(routeDeps));
app.use(createGitHostRoutes(routeDeps));
app.use(createSecurityAuditRoutes(routeDeps));
app.use(createCiRunsRoutes(routeDeps));
app.use(createProjectStatsRoutes(routeDeps));
app.use(createProjectSpendRoutes(routeDeps));
app.use(createProjectCostsRoutes(routeDeps));
app.use(createProjectRevenueRoutes(routeDeps));
app.use(createBillingEventsRoutes(routeDeps));
app.use(createProjectAcquisitionRoutes(routeDeps));
app.use(createOperationsReportsRoutes(routeDeps));
app.use(createEvidenceLogRoutes(routeDeps));
app.use(createPullsNativeRoutes(routeDeps));
app.use(createSessionHandoffRoutes(routeDeps));
app.use(createPrEnvironmentShareRoutes(routeDeps));
app.use(createPrEnvironmentSettingsRoutes(routeDeps));
app.use(createProjectAutonomyRoutes(routeDeps));
app.use(createRunningEnvironmentsRoutes(routeDeps));
app.use(createProductionEnvironmentRoutes(routeDeps));
app.use(createProductionDomainRoutes(routeDeps));
app.use(createBillingConnectionRoutes(routeDeps));
app.use(createBillingPlansRoutes(routeDeps));
app.use(createProductionEmailRoutes(routeDeps));
app.use(createPreviewSecretsRoutes(routeDeps));
app.use(createProjectAwsRoutes(routeDeps));
app.use(createInfraRoutes(routeDeps));
app.use(createInfraAlertRoutes(routeDeps));
app.use(createInfraAlertRoutingRoutes(routeDeps));
app.use(createInfraHealthRoutes(routeDeps));
app.use(createDevServerWizardRoutes(routeDeps));
app.use(createRumWizardRoutes(routeDeps));
app.use(createVotingWizardRoutes(routeDeps));
app.use(createLogsWizardRoutes(routeDeps));
app.use(createInfraWizardRoutes(routeDeps));
app.use(createRumClientRoutes(routeDeps));
app.use(
  createPreviewInstancesRoutes({
    ...routeDeps,
    getDevServerRuntime: () => devServerRuntime,
  }),
);
app.use(createProvisioningRoutes(routeDeps));
app.use(createJobRoutes(routeDeps));
app.use(createAgentRoutes(routeDeps));
app.use(createOrgRoutes(routeDeps));
app.use(createDashboardRoutes(routeDeps));
app.use(createUploadRoutes(routeDeps));
app.use(createTranscribeRoutes(routeDeps));
app.use(createVoiceNoteSummaryRoutes(routeDeps));
app.use(createMiscRoutes(routeDeps));
app.use(createSlackRoutes(routeDeps));
app.use(createHookRoutes(routeDeps));
app.use(createToolApprovalRoutes(routeDeps));
app.use(createGeminiAuthRoutes(routeDeps));
app.use(createPerUserEngineAuthRoutes(routeDeps));
app.use(createPerUserMuseAuthRoutes(routeDeps));
app.use(createSupportTicketRoutes(routeDeps));
app.use(createSupportTicketsOverviewRoutes(routeDeps));
app.use(createInstanceBackupRoutes(routeDeps));
app.use(createPrActionRoutes(routeDeps));
app.use(createPrListRoutes(routeDeps));
app.use(createPrResolveRoutes(routeDeps));
app.use(createPrReviewSessionRoutes(routeDeps));
app.use(createPrDiscussRoutes(routeDeps));
app.use(createBugReportRoutes(routeDeps));
app.use(createReplayRoutes(routeDeps));
app.use(createReplaysDashboardRoutes(routeDeps));
app.use(createRumSessionsRoutes(routeDeps));
app.use(
  createAuthRoutes({
    // When a user's last org membership is dropped and the user row is
    // hard-deleted, sweep their private projects. Shared projects are
    // left behind (visibility-permitted to other org members) — only
    // private projects, which would otherwise become unreachable, get
    // removed. See `project-owner-cascade.ts`.
    onUserDeleted: (userId) =>
      cascadeDeleteUserPrivateProjects(
        // `stmts` is initialized by `initDb` long before any HTTP request
        // arrives. Mirrors the non-null assert on `routeDeps.stmts`.
        { stmts: stmts!, getProjects, saveProjects },
        userId,
      ),
    // Resolves the set of projects the caller may pre-assign a new user to
    // (POST /api/auth/users and POST /api/auth/invites): the active org's
    // projects, filtered to the caller's visible set, minus Hub system
    // projects. `findProject`/`getProjects` already scope to the active org
    // (per-org projects.json), and `filterVisibleProjects` narrows to what
    // the caller can actually see — so a caller cannot assign a project
    // outside their org or a private project they can't view.
    resolveAssignableProjectIds: (req) => {
      const caller = resolveVisibilityCaller(req);
      return new Set(
        filterVisibleProjects(getProjects(), caller)
          .filter((p) => !isInternalSystemProject(p))
          .map((p) => p.id),
      );
    },
    // Write-time referential-existence guard (distinct from the authorization
    // gate above). provisionUser re-checks each id inside the account-creation
    // transaction so an ACL row is never written for a project that no longer
    // exists — closing the invite issuance→redemption deletion window.
    projectExists: (projectId) => Boolean(findProject(projectId)),
  }),
);
app.use(createMeTodosRoutes(routeDeps));
app.use(createOrgTodosRoutes(routeDeps));
app.use(createMeRemindersRoutes(routeDeps));
app.use(createNotificationsRoutes(routeDeps));
app.use(createQaRunRoutes(routeDeps));
app.use(createQaGoneRoutes());
app.use(createQaRunVideoRoutes(routeDeps));
app.use(createQaHistoryRoutes(routeDeps));
app.use(createQaEnvironmentRoutes(routeDeps));
app.use(createQaReadinessRoutes(routeDeps));
app.use(createQaSetupWizardRoutes(routeDeps));
app.use(createSetupRecordRoutes(routeDeps));
app.use(createProjectSetupStatusRoutes(routeDeps));
app.use(createProjectGoalsRoutes(routeDeps));
app.use(createLaunchOptionsRoutes());
app.use(createLaunchRunRoutes(routeDeps));
app.use(createProductOwnerRoutes(routeDeps));
app.use(createOutreachRoutes(routeDeps));
app.use(createProductionDatabaseRoutes(routeDeps));
initUnattendedSetups(routeDeps);
app.use(createCorrectionCheckRoutes(routeDeps));
app.use(createHighlightRoutes());
app.use(createFindingCheckSuggestionRoutes(routeDeps));
app.use(createHubChatRoutes(routeDeps));
app.use(createProjectChatTriggerRoutes(routeDeps));
app.use(createMeDashboardRoutes(routeDeps));
app.use(createMeHubRoutes(routeDeps));
app.use(createHubRelayRoutes(routeDeps));
app.use(createMeServerAgentOfferRoutes(routeDeps));
app.use(createMeNotificationPreferencesRoutes(routeDeps));
app.use(createMeToursRoutes(routeDeps));
app.use(createSessionFolderRoutes(routeDeps));
app.use(createProjectGroupRoutes(routeDeps));
app.use(createMeBrowserProfilesRoutes(routeDeps));
app.use(createUserRulesRoutes(routeDeps));
app.use(
  createApprovalsRoutes({
    ...routeDeps,
    sessionInfo: (sessionId) => {
      const row = getDb()
        .prepare('SELECT owner_user_id, name FROM sessions WHERE id = ?')
        .get(sessionId) as { owner_user_id: string | null; name: string | null } | undefined;
      return row ? { ownerUserId: row.owner_user_id, name: row.name } : null;
    },
  }),
);
const hubProjectSync: HubProjectSyncDeps = {
  getProjects,
  saveProjects,
  broadcast,
  idTaken: (id) => !!findProject(id) || !!findAgent(`${id}-dev`) || !!findAgent(id),
  buildProject: buildLinkedProjectRow,
  removeProjectData: (project) => deleteProjectScopedRows(stmts!, project),
  busySessionIds: (project) => localLinkBusySessions(project),
};
app.use(
  createLocalRemoteHubsRoutes({
    broadcast,
    // Read at request time: the gateway is created further down.
    onKeyChanged: () => hubGatewayWs?.sync(),
    hubProjects: hubProjectSync,
  }),
);
if (LOCAL_MODE) {
  // Projects added or removed on a Hub show up without the person asking.
  // The first round waits for Electron main to connect the sign-in bridge.
  const syncHubs = () => void syncAllHubProjects(hubProjectSync);
  runHubJob('hub-project-sync', () => {
    setTimeout(() => {
      if (hubJobMayRun('hub-project-sync')) syncHubs();
    }, 15_000).unref?.();
    hubJobInterval('hub-project-sync', syncHubs, 10 * 60_000).unref?.();
  });
}
app.use(createDesktopRunnersRoutes());
app.use(
  createChromeExtensionRoutes({
    ownerOf: getSessionOwner,
    hubUrl: () => config.publicUrl ?? null,
  }),
);
app.use(createLocalProjectLinkRoutes(routeDeps));
app.use(createHubGatewayRoutes(routeDeps));
setRemoteHubsChangedNotifier(() => broadcast({ type: 'remote_hubs_updated' }));
app.use(createProjectTransferRoutes(routeDeps));
app.use(createLocalSessionImportRoutes(routeDeps));
app.use(
  createLocalSessionMoveRoutes({
    ...routeDeps,
    isRunnerSession: (sessionId) => isRunnerSessionRow(sessionId),
    teardown: async (sessionId) => {
      await backgroundShellRuntime.stopBySessionId(sessionId);
    },
  }),
);
app.use(
  createLocalNetworkRoutes({
    localMode: () => LOCAL_MODE,
    dataDir: config.dataDir,
    settings: localNetworkSettings.get,
    invalidate: localNetworkSettings.invalidate,
    boundHost: () => HOST,
    configuredHost: () => config.host,
    port: () => getActualPort(),
    reachableAddresses: () => {
      const { localAddresses, localHostnames } = localMachineIdentity();
      const port = getActualPort();
      const hosts = [
        ...localAddresses.filter((a) => !isLoopbackAddress(a) && !a.includes(':')),
        ...localHostnames.filter((h) => h.endsWith('.local')),
      ];
      return hosts.map((h) => `http://${h}:${port}`);
    },
    revokePairedConnections: () => {
      const closed = localNetworkGate.revokePairedSockets();
      if (closed > 0) console.log(`[local-network] Closed ${closed} paired connection(s).`);
    },
  }),
);
app.use(
  createLocalRunningTurnsRoutes({
    // Desktop-runner turns count from setup on, and reviews run outside activeProcesses.
    runningSessionIds: () =>
      new Set([...activeProcesses.keys(), ...(localRunnerHost?.busySessionIds() ?? [])]),
    sessionName: (id) => {
      const row = stmts!.getSession.get(id) as SessionRow | undefined;
      return row?.name?.trim() || null;
    },
  }),
);
// PR-env settings/provisioning routes and the `pr_env_config` DB row
// were removed as part of the "Strip PR Environments" epic (88367984).
// Worktree previews (per-session, host-side) are the supported preview
// surface.
app.use(createGithubOAuthRoutes(routeDeps));
app.use(createOnePasswordRoutes());
app.use(createGoogleOAuthRoutes(routeDeps));
app.use(createGoogleCalendarRoutes(routeDeps));
app.use(createGoogleGmailRoutes(routeDeps));
app.use(createGmailImportanceRoutes(routeDeps));
app.use(createGoogleSheetsRoutes(routeDeps));
app.use(createGoogleDriveRoutes(routeDeps));
app.use(createGoogleAccountsRoutes(routeDeps));
app.use(createGoogleChatRoutes(routeDeps));
app.use(createSlackInboxRoutes(routeDeps));
app.use(createGoogleChatAccountRoutes(routeDeps));

const server = createServer(app);
applyKeepAliveTimeout(server, config.albIdleTimeoutSeconds);
// Desktop app: Host, Origin and pairing checks on every WebSocket upgrade,
// before any upgrade listener (chat, terminal, screencast, preview, runner).
if (LOCAL_MODE) {
  installUpgradeGuard(server, localNetworkGate.checkUpgrade, localNetworkGate.trackPairedSocket);
}
const drainingLock = new Set<string>();
const MAX_QUEUE_SIZE = 10;

// Desktop app: live events and session frames of Hub-linked projects go
// through one upstream socket per Hub. Inert without linked projects.
let relayToUi: ((event: Record<string, unknown>, opts?: RelayDeliveryOptions) => void) | null =
  null;
let localUiSockets: (() => boolean) | null = null;
const hubGatewayWs = LOCAL_MODE
  ? createHubGatewayWs({
      findProject,
      getProjects,
      hasLocalSession: (id) => !!stmts!.getSession.get(id),
      hasLocalMessage: (id) => !!stmts!.getMessageById.get(id),
      deliver: (event, opts) => relayToUi?.(event, opts),
      hasLocalClients: () => localUiSockets?.() ?? false,
      isRunnerSession: (id) => isRunnerSessionRow(id),
      machineId: () => validClientMachineId(process.env.AGENT_HUB_DESKTOP_MACHINE_ID),
    })
  : undefined;

const {
  broadcast: _wsBroadcast,
  deliverRelayed,
  wss: chatWss,
} = createWebSocket(server, {
  hubGateway: hubGatewayWs,
  isRunnerSession: LOCAL_MODE ? (id) => isRunnerSessionRow(id) : undefined,
  getProjects,
  handleChat: (ws: unknown, msg: ChatMessage) => handleChat!(ws as WebSocketLike | null, msg),
  handleCancel,
  handleDequeue,
  handleEditQueueItem,
  handleDesignChat: (ws: unknown, msg: DesignChatMessage) =>
    handleDesignChat(ws as WebSocketLike | null, msg),
  handleDesignCancel,
  // Hand the dev-server runtime to the WS connect handler so it can
  // replay active-preview snapshots (state + log tail) to (re)connecting
  // clients. Without this, a client that reconnects after the chat-handler
  // broadcast loop has exited never learns that the preview became ready.
  getPreviewSnapshotRuntime: () => [devServerRuntime],
  // Same rationale as the preview snapshot: a reconnecting client must be able
  // to rebuild the background-shell watch indicator from server state.
  getBackgroundShellSnapshotRuntime: () => backgroundShellRuntime,
});
_broadcast = _wsBroadcast;
relayToUi = deliverRelayed;
localUiSockets = () => chatWss.clients.size > 0;
setLogBroadcast(_wsBroadcast);

// Ship the Hub's own console output to Agent Hub's log-ingest endpoint when an
// AHLOG_TOKEN is configured. No-op otherwise, so dev/test stay offline.
// A second Hub has no log settings to ship with (`second-hub-boot.ts`).
initLogShipperFromEnv();

// Desktop-run sessions open their shell on the owner's machine.
const desktopRunnerPtyHost = createDesktopRunnerPtyHost({
  registry: desktopRunnerRegistry,
  resolve: (sessionId) => {
    const session = stmts!.getSession.get(sessionId) as SessionRow | undefined;
    const target = desktopRunnerTarget(session);
    const owner = target ? getSessionOwner(sessionId) : null;
    const found = session && target ? findAgent(session.agent_id) : null;
    if (!target || !owner || !found) return null;
    return {
      userId: owner,
      machineId: target.machineId,
      machineName: machineLabel(target),
      remoteProjectId: found.project.id,
    };
  },
});
const terminalWebSocket = attachTerminalWebSocket(server, {
  ptyHost: routeDesktopPtyHost(ptyHost, desktopRunnerPtyHost),
  // A desktop-run session's shell is on its machine; only a Hub-hosted shell is gated.
  mayOpenShell: (sessionId) =>
    isHostedTerminalEnabled() ||
    desktopRunnerTarget(stmts!.getSession.get(sessionId) as SessionRow | undefined) !== null,
  mayAttach: (sessionId, caller) => {
    const session = stmts!.getSession.get(sessionId) as SessionRow | undefined;
    const target = desktopRunnerTarget(session);
    if (!target) return true;
    return mayAttachDesktopTerminal(target, getSessionOwner(sessionId), caller);
  },
  sessionExists: (sessionId) => {
    try {
      const session = stmts!.getSession.get(sessionId) as SessionRow | undefined;
      return Boolean(session && !session.deleted_at);
    } catch {
      return false;
    }
  },
});

// Desktop apps that run cloud sessions on the user's machine. Only personal
// keys are accepted; the global key has no user to own the machine, and an
// agent's spawn key is not the user.
const desktopRunnerWebSocket = attachDesktopRunnerWebSocket(server, {
  registry: desktopRunnerRegistry,
  defaultWorkerSessionCap: () => config.desktopWorkerSessionCap,
  verifyKey: (key) =>
    desktopRunnerKeyOwner(verifyPersonalApiKey(key), (id) => Boolean(getUserById(id))),
});

setDesktopRunnerOwnerLookup(getSessionOwner);

// The Agent Hub Chrome extension: agents read tabs of their owner's Chrome.
const chromeExtensionHub = installChromeExtensionHub(server, {
  registry: chromeExtensionRegistry,
  db: () => getDb(),
  verifyKey: (key) => {
    const verified = verifyPersonalApiKey(key);
    if (!verified || !getUserById(verified.userId)) return null;
    return { userId: verified.userId };
  },
  agentOf: (agentId) => {
    const found = findAgent(agentId);
    return found ? { name: found.agent.name ?? null, projectId: found.project?.id ?? null } : null;
  },
  relay: {
    runners: desktopRunnerRegistry,
    getSession: (sessionId) => stmts!.getSession.get(sessionId) as SessionRow | undefined,
    ownerOf: getSessionOwner,
    // A desktop-run session's Chrome approval is raised and held here.
    requestAccess: (userId, sessionId, forOp) => {
      const row = stmts!.getSession.get(sessionId) as SessionRow | undefined;
      const found = row ? findAgent(row.agent_id) : null;
      return requestChromeAccess(
        {
          sessionId,
          ownerUserId: userId,
          agentId: row?.agent_id ?? '',
          agentName: found?.agent.name ?? null,
          projectId: found?.project?.id ?? null,
          sessionName: row?.name ?? null,
        },
        forOp,
        { broadcast },
        {
          sessionLive: () =>
            chromeSessionLive(stmts!.getSession.get(sessionId) as SessionRow | undefined),
        },
      );
    },
    // A desktop-run session's Connect your Chrome card is shown and waited on here.
    requestConnect: (userId, sessionId, reason) => {
      const row = stmts!.getSession.get(sessionId) as SessionRow | undefined;
      const found = row ? findAgent(row.agent_id) : null;
      return waitForChromeConnect(
        {
          sessionId,
          ownerUserId: userId,
          agentId: row?.agent_id ?? '',
          agentName: found?.agent.name ?? null,
          projectId: found?.project?.id ?? null,
          sessionName: row?.name ?? null,
        },
        reason,
        { broadcast, isConnected: () => chromeExtensionRegistry.isConnected(userId) },
      );
    },
  },
});
// A revoked key drops its browser at once rather than at the next periodic check.
onApiKeysRevoked(() => chromeExtensionHub.revalidate());
// "Local sessions turned off" survives a restart, so those machines keep refusing turns.
desktopRunnerRegistry.setTurnedOffStore(new SqliteTurnedOffStore(getDb()));
// Turn frames carry the session's name for the desktop app's automation indicator.
desktopRunnerRegistry.setSessionNameLookup((sessionId) => {
  const row = stmts!.getSession.get(sessionId) as SessionRow | undefined;
  return row?.name ?? null;
});
attachDesktopRunnerStatusBroadcast(desktopRunnerRegistry, broadcast);
// Automated turns for desktop-run sessions whose machine is offline wait in
// SQLite and run when it reconnects (desktop-runner/held-turns.ts).
{
  const heldTurns = new DesktopHeldTurnStore(getDb(), {
    ttlMs: config.desktopHeldTurnTtlMinutes * 60_000,
  });
  setDesktopHeldTurnStore(heldTurns);
  const noteInSession = (sessionId: string, content: string, meta: Record<string, unknown>) => {
    const id = uuidv4();
    const metadata = JSON.stringify(meta);
    stmts!.addMessage.run(
      id,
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
    stmts!.touchSession.run(sessionId);
    broadcast({
      type: 'message',
      message: {
        id,
        session_id: sessionId,
        role: 'system',
        content,
        metadata,
        created_at: new Date().toISOString(),
      },
    });
  };
  // A held Finalize fix turn: the run says it waits for the machine.
  const heldFinalizeDetail = heldFinalizeTurnPhaseDetail({ stmts: stmts!, broadcast });
  // Epics that run workers on a machine pick up again when it reconnects.
  resumeEpicDispatchOnRunnerChanges(desktopRunnerRegistry);
  attachHeldTurnDelivery({
    store: heldTurns,
    registry: desktopRunnerRegistry,
    deliver: async (turn) => {
      const session = stmts!.getSession.get(turn.sessionId) as SessionRow | undefined;
      if (!session || session.deleted_at || !handleChat) return;
      heldFinalizeDetail.delivered(turn.source);
      await handleChat(null, {
        ...(turn.payload as unknown as ChatMessage),
        sessionId: turn.sessionId,
        _desktopTurnSource: turn.source,
      });
    },
    onRefused: (turn) => {
      const session = stmts!.getSession.get(turn.sessionId) as SessionRow | undefined;
      if (!session || session.deleted_at) return;
      const target = desktopRunnerTarget(session);
      const machine = target ? machineLabel(target) : 'the machine';
      heldFinalizeDetail.automationOff(turn.source, target ? machine : 'its machine');
      noteInSession(
        turn.sessionId,
        `${desktopTurnSourceLabel(turn.source.kind)} did not run: automated turns are turned off in the desktop app on ${machine}.`,
        {
          kind: 'desktop_turn_refused',
          code: 'automation_off',
          source: turn.source.kind,
          heldAt: turn.heldAt,
        },
      );
    },
    onExpired: (turn) => {
      const session = stmts!.getSession.get(turn.sessionId) as SessionRow | undefined;
      if (!session || session.deleted_at) return;
      const target = desktopRunnerTarget(session);
      const machine = target ? machineLabel(target) : 'The machine';
      heldFinalizeDetail.expired(turn.source, target ? machine : 'The machine');
      const minutes = Math.round(heldTurns.ttlMs / 60_000);
      noteInSession(
        turn.sessionId,
        `${desktopTurnSourceLabel(turn.source.kind)} did not run: ${machine} stayed offline for ${minutes} minutes.`,
        { kind: 'desktop_turn_expired', source: turn.source.kind, heldAt: turn.heldAt },
      );
    },
  });
}
// Messages the owner sends while the session's machine is offline wait in the
// session's queue and drain when it connects (desktop-runner/queued-messages.ts).
{
  const ttlMs = config.desktopHeldTurnTtlMinutes * 60_000;
  const removeQueued = (sessionId: string, messageId: string) => {
    stmts!.deleteQueuedUserMessage.run(messageId, sessionId);
    broadcast({ type: 'queue_item_cancelled', sessionId, messageId });
  };
  setDesktopQueuedMessageDropper((sessionId) => {
    const queued = stmts!.getQueuedMessages.all(sessionId) as Array<{ id: string }>;
    stmts!.clearSessionQueue.run(sessionId);
    for (const row of queued) removeQueued(sessionId, row.id);
    broadcast({ type: 'queue_updated', sessionId, queue: [] });
  });
  attachDesktopQueueDelivery({
    registry: desktopRunnerRegistry,
    queuedSessions: (ownerUserId, machineId) =>
      desktopQueuedSessionsForMachine(getDb(), ownerUserId, machineId),
    drainQueue,
    sweep: () => {
      const expired = takeExpiredDesktopQueuedMessages(getDb(), {
        ttlMs,
        isOffline: (sessionId) =>
          desktopRunnerOnline(stmts!.getSession.get(sessionId) as SessionRow | undefined) === false,
      });
      const touched = new Set<string>();
      for (const item of expired) {
        touched.add(item.sessionId);
        removeQueued(item.sessionId, item.id);
        const session = stmts!.getSession.get(item.sessionId) as SessionRow | undefined;
        const target = desktopRunnerTarget(session);
        const id = uuidv4();
        const content = desktopQueuedMessageExpiredNote(
          target ? machineLabel(target) : 'The machine',
          Math.round(ttlMs / 60_000),
          item.content,
        );
        const metadata = JSON.stringify({ kind: 'desktop_queued_message_expired' });
        stmts!.addMessage.run(
          id,
          item.sessionId,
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
        broadcast({
          type: 'message',
          message: {
            id,
            session_id: item.sessionId,
            role: 'system',
            content,
            metadata,
            created_at: new Date().toISOString(),
          },
        });
      }
      for (const sessionId of touched) {
        stmts!.touchSession.run(sessionId);
        broadcast({
          type: 'queue_updated',
          sessionId,
          queue: stmts!.getQueuedMessages.all(sessionId),
        });
      }
    },
  });
}
// Desktop-run sessions preview the owner's localhost: the runner reports
// ports and dev-server state, and the session preview routes go through here.
setDesktopPreviewHub(
  createDesktopPreviewHub({
    registry: desktopRunnerRegistry,
    getSession: (sessionId) => stmts!.getSession.get(sessionId) as SessionRow | undefined,
    ownerOf: getSessionOwner,
    broadcast,
    preferredPort: (sessionId) => {
      const session = stmts!.getSession.get(sessionId) as SessionRow | undefined;
      const project = session ? findAgent(session.agent_id)?.project : null;
      return localDevServerSpecFromConfig(project?.prEnv?.devServer)?.port ?? null;
    },
  }),
);

// Desktop-run sessions record preview verify evidence here; the machine
// supplies the code side (touched features, fingerprints).
createDesktopVerifyHub({
  registry: desktopRunnerRegistry,
  getSession: (sessionId) => stmts!.getSession.get(sessionId) as SessionRow | undefined,
  ownerOf: getSessionOwner,
  store: (input) => storeVerificationEvidence(routeDeps, input),
  list: (sessionId) => listVerificationEvidence(stmts!, sessionId),
});

// Devtools ops of desktop-run sessions follow the owner's site policy here,
// and their approvals are raised here, where the person sees them.
createDesktopSitePolicyHub({
  registry: desktopRunnerRegistry,
  getSession: (sessionId) => stmts!.getSession.get(sessionId) as SessionRow | undefined,
  ownerOf: getSessionOwner,
  agentOf: (agentId) => {
    const found = findAgent(agentId);
    return found ? { name: found.agent.name ?? null, projectId: found.project?.id ?? null } : null;
  },
  broadcast,
});

// On a project with a list of actions that always wait for a person, the
// `approval` tool of desktop-run sessions is decided here.
createDesktopApprovalsHub({
  registry: desktopRunnerRegistry,
  getSession: (sessionId) => stmts!.getSession.get(sessionId) as SessionRow | undefined,
  ownerOf: getSessionOwner,
  agentOf: (agentId) => {
    const found = findAgent(agentId);
    return found ? { name: found.agent.name ?? null, projectId: found.project?.id ?? null } : null;
  },
  findProject,
  broadcast,
});

// Flow runs of desktop-run sessions take credential request and skill
// credential values from here; only the owner's machine gets them.
createDesktopFlowSecretsHub({
  registry: desktopRunnerRegistry,
  getSession: (sessionId) => stmts!.getSession.get(sessionId) as SessionRow | undefined,
  ownerOf: getSessionOwner,
  projectOf: (agentId) => findAgent(agentId)?.project ?? null,
});

// Desktop-run sessions report the branch their machine has checked out; the
// header shows it and the Finalize hand-off pushes it.
// Desktop-run sessions that are archived, deleted or handed off: the machine
// removes their worktree, now or when it next connects.
setDesktopWorktreeCleanup(
  createDesktopWorktreeCleanup({
    registry: desktopRunnerRegistry,
    ownerOf: getSessionOwner,
    projectIdOf: (row) => findAgent(row.agent_id)?.project?.id ?? null,
    desktopSessionsOfAgent: (agentId) =>
      (stmts!.getAllSessionsByAgent.all(agentId) as SessionRow[]).filter(
        (s) => s.runner_kind === 'desktop',
      ),
    sessionExists: (sessionId) => !!stmts!.getSession.get(sessionId),
    postNote: (sessionId, note) =>
      persistWatchSystemMessage(sessionId, note, { kind: 'desktop_runner_cleanup' }),
  }),
);
createDesktopWorkspaceHub({
  registry: desktopRunnerRegistry,
  getSession: (sessionId) => stmts!.getSession.get(sessionId) as SessionRow | undefined,
  ownerOf: getSessionOwner,
  setWorkspace: (sessionId, branch, folderName) => {
    stmts!.setSessionRunnerWorkspace.run(branch, folderName, sessionId);
    const updated = stmts!.getSession.get(sessionId) as SessionRow | undefined;
    if (updated) {
      broadcast({
        type: 'session-updated',
        session: enrichSessionForClientForEpic(updated, stmts!),
      });
    }
  },
  postNote: (sessionId, note) =>
    persistWatchSystemMessage(sessionId, note, { kind: 'desktop_runner_workspace' }),
});
const desktopPreviewScreencast = createDesktopPreviewScreencast({
  registry: desktopRunnerRegistry,
  getSession: (sessionId) => stmts!.getSession.get(sessionId) as SessionRow | undefined,
  ownerOf: getSessionOwner,
  projectIdOf: (sessionId) => {
    const session = stmts!.getSession.get(sessionId) as SessionRow | undefined;
    return session ? (findAgent(session.agent_id)?.project?.id ?? null) : null;
  },
});
const agentPaneFeedHost = routeDesktopRunBrowserSource(
  defaultAgentPaneBrowserSource,
  desktopPreviewScreencast,
);
browserDemoRecorder.configure({
  save: async (recording) => {
    const view = await saveSessionArtifact(routeDeps, {
      sessionId: recording.sessionId,
      filename: demoRecordingFilename(recording.startedAt),
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify(recording, null, 2), 'utf8'),
      createdBy: null,
    });
    return { id: view.id, filename: view.filename, url: view.url };
  },
});
// Agent and preview browsers record console, errors and network for the inspection ops.
installCloudCapture();
// QA run browsers are also recorded as video.
installQaRunVideo({ config, broadcast });
// One registry listener per event, fanned out to every pane socket.
const chromeConnectionListeners = new Set<() => void>();
const notifyChromeConnectionListeners = (): void => {
  for (const l of Array.from(chromeConnectionListeners)) l();
};
chromeExtensionRegistry.on('connect', notifyChromeConnectionListeners);
chromeExtensionRegistry.on('disconnect', notifyChromeConnectionListeners);
// Desktop app: the Agent browser pane of a Hub session watches the Hub's
// browser. Registered first so it takes the upgrade before the local listener
// answers 404 for a session it does not have.
const hubGatewayBrowserWs = LOCAL_MODE
  ? attachHubGatewayBrowserWs(
      server,
      hubGatewayBrowserWsDeps({
        findProject,
        getProjects,
        hasLocalSession: (id) => !!stmts!.getSession.get(id),
        hasLocalMessage: (id) => !!stmts!.getMessageById.get(id),
        isRunnerSession: (id) => isRunnerSessionRow(id),
      }),
    )
  : null;
const liveSessionExists = (sessionId: string): boolean => {
  try {
    const session = stmts!.getSession.get(sessionId) as SessionRow | undefined;
    return Boolean(session && !session.deleted_at);
  } catch {
    return false;
  }
};
const qaWatchWebSocket = attachQaWatchWebSocket(server, {
  sessionExists: liveSessionExists,
  qaSessionOf: (sessionId) => watchableQaSession(currentDbHandle(), sessionId),
});
const browserScreencastWebSocket = attachBrowserScreencastWebSocket(server, {
  feedHost: agentPaneFeedHost,
  viewOnly: (sessionId) => isFinalizeQaRunSession(currentDbHandle(), sessionId),
  // The preview window is on the owner's machine: only the owner may watch or drive it.
  mayAttach: (sessionId, caller) => {
    const session = stmts!.getSession.get(sessionId) as SessionRow | undefined;
    if (!desktopRunnerTarget(session)) return true;
    return !caller.viaApiKey && !!caller.userId && caller.userId === getSessionOwner(sessionId);
  },
  sessionExists: liveSessionExists,
  // Use my Chrome instead on the sign-in card follows the session owner's extension.
  chromeConnected: (sessionId) => chromeExtensionRegistry.isConnected(getSessionOwner(sessionId)),
  subscribeChromeConnections: (listener) => {
    chromeConnectionListeners.add(listener);
    return () => {
      chromeConnectionListeners.delete(listener);
    };
  },
  browserToolsEnabled: (sessionId) => {
    try {
      const session = stmts!.getSession.get(sessionId) as SessionRow | undefined;
      const found = session ? findAgent(session.agent_id) : null;
      return found ? effectiveBrowserToolsEnabled(found.agent, found.project) : false;
    } catch {
      return false;
    }
  },
});

runHubJob('deployment-recovery', () =>
  recoverInFlightDeployments({
    broadcast,
    findProject,
    orgId: getActiveOrgId(),
    resolveGithubToken: (userId: string) => resolveUserGithubToken(userId, config),
    resolveProjectGithubRepo: (projectId: string) => findProject(projectId)?.githubRepo ?? null,
    prepareRecoveryCheckout: async ({ projectId, ref }) => {
      const project = findProject(projectId);
      if (!project) throw new Error(`Project not found: ${projectId}`);
      const checkout = await prepareDeploymentCheckout({ project, ref });
      return { worktreePath: checkout.worktreePath, cleanupWorktreeOnTerminal: true };
    },
    releaseDigestConfig: config,
  }),
);

attachDefaultPreviewProxyUpgrade(
  server,
  {
    getSessionPreviewPort: (sessionId, internalPort) =>
      getSessionPreviewPort(
        sessionId,
        {
          getDevServerRuntime: () => devServerRuntime,
        },
        internalPort,
      ),
    getSessionPreviewHost: (sessionId) => devServerRuntime.getSessionUpstreamHost(sessionId),
  },
  { subdomainBase: config.previewSubdomainBase },
);
// Prepended after the session-preview listener so it runs first and claims
// PR environment sockets before any path-routed handler sees them.
attachPrEnvironmentUpgrade(server, prEnvironmentProxyDeps);

let localTurnSnapshots: LocalTurnSnapshots | null = null;
const chatHandler = createChatHandler({
  broadcast,
  findAgent,
  getEnrichedAgent,
  activeProcesses,
  autonomousProjects,
  getClaudeBin: () => CLAUDE_BIN,
  getCursorBin: () => CURSOR_BIN,
  getGeminiBin: () => GEMINI_BIN,
  getCodexBin: () => CODEX_BIN,
  getGrokBin: () => GROK_BIN,
  getMuseBin: () => MUSE_BIN,
  uploadsDir: UPLOADS_DIR,
  resolveSlashSkill,
  createCursorChat: undefined,
  ensureWorktree,
  // Set below once the desktop runner host is attached (desktop app only).
  beginLocalTurnSnapshot: (sessionId: string, turnId: string, folder: string) =>
    localTurnSnapshots ? localTurnSnapshots.begin(sessionId, turnId, folder) : null,
  drainQueue: (sessionId: string) => drainQueue(sessionId),
  ensureSessionEnv: (sessionId: string, opts?: SessionEnvEnsureOpts) =>
    sessionEnvManager.ensure(sessionId, opts),
  getDevServerRuntime: () => devServerRuntime,
  getPtyHost: () => ptyHost,
  listWatchedBackgroundShells: (sessionId: string) =>
    backgroundShellRuntime.listWatched(sessionId).map((shell) => ({
      id: shell.id,
      label: shell.label,
      command: shell.command,
      status: shell.status,
      exit_code: shell.exit_code,
    })),
  listHeldBackgroundShells: (sessionId: string) =>
    backgroundShellRuntime.listHeldForNextTurn(sessionId).map((shell) => ({
      id: shell.id,
      label: shell.label,
      command: shell.command,
      status: shell.status,
      exit_code: shell.exit_code,
      timeout_ms: shell.timeout_ms,
      logTail: backgroundShellRuntime.getLogTail(shell.id, WAKE_LOG_TAIL_LINES),
    })),
  markHeldBackgroundShellsDelivered: (shellIds: string[]) =>
    backgroundShellRuntime.markHeldDelivered(shellIds),
  autoCommitAndPR,
  tryAutonomousDispatch,
  noteDesktopWorkerTurn: noteDesktopWorkerTurnOutcome,
  noteDesktopWorkerTurnStart,
  desktopWorkerTurnRefusal,
} as ChatHandlerDeps);
handleChat = chatHandler.handleChat as (ws: unknown, msg: ChatMessage) => Promise<void>;
saveErrorMessage = chatHandler.saveErrorMessage;
setCaseApprovalDefaultLookup((agentId) => findAgent(agentId)?.project);
configureSessionCaseGate({
  broadcast,
  config,
  findAgent,
  findProject,
  handleChat: (ws, msg) => handleChat!(ws, msg),
  handleCancel,
  drainQueue: (sessionId) => drainQueue(sessionId),
});
chatHandler.initMultiAgent();

// Desktop app only: run turns and terminals for cloud sessions that Electron
// main relays from a cloud Hub (see desktop-runner/local-host.ts).
const localRunnerHost = attachLocalRunnerHostIpc(
  {
    uploadsDir: UPLOADS_DIR,
    getProjects: () => getProjects() as unknown as HostProject[],
    runnerAdmissionClosed,
    getSession: (sessionId) => stmts!.getSession.get(sessionId) as SessionRow | undefined,
    createSession: ({ id, agentId, name, engine, model }) => {
      const insert = () => stmts!.createSession.run(id, agentId, name, engine, model, 0, 0, 1);
      const projectId = findAgent(agentId)?.project.id;
      // Marked as runner execution state, so an uploaded project's archive lets it run.
      if (projectId) createRunnerSessionRow(projectId, id, insert);
      else insert();
    },
    setSessionEngine: (sessionId, engine, model) => {
      stmts!.updateSessionEngine.run(engine, sessionId);
      stmts!.updateSessionModel.run(model, sessionId);
    },
    setEngineSessionId: (sessionId, cliSessionId) => {
      stmts!.updateSessionEngineSessionId.run(cliSessionId, sessionId);
    },
    defaultModel: (engine) => defaultModelForEngine(engine) || 'claude-opus-5-6',
    isKnownEngine: (engine) => (SELECTABLE_ENGINES as readonly string[]).includes(engine),
    handleChat: (msg) => handleChat!(null, msg as unknown as ChatMessage),
    handleCancel,
    isSessionBusy: (sessionId) =>
      isLocalSessionBusy(
        {
          activeProcesses,
          hasQueuedMessage: (id) => Boolean(stmts!.getNextQueuedMessage.get(id)),
          interactionActive: (id) => agentActivity.isActive(id),
          turnTailPending: (id) => isTurnTailPending(id),
          isPidAlive,
        },
        sessionId,
      ),
    sessionBusySince: (sessionId) => agentActivity.activeSince(sessionId),
    isFolderBusy: (folder) =>
      folderHasActiveWriter(
        folder,
        [...activeProcesses.keys()].map((id) => {
          const running = stmts!.getSession.get(id) as SessionRow | undefined;
          return running ? sessionWorkFolder(running, findAgent(running.agent_id)?.project) : null;
        }),
      ),
    hasRunningShellIn: (folder) =>
      folderHasRunningShell(folder, backgroundShellRuntime.listRunningAgentShells()),
    addBroadcastTap,
    setSystemPrompt: setDesktopRunnerSystemPrompt,
    clearSystemPrompt: clearDesktopRunnerSystemPrompt,
    skillPaths: {
      defaultSkillsDir: DEFAULT_SKILLS_DIR,
      cacheRoot: path.join(config.dataDir, 'runner-skill-files'),
    },
    // Electron main snapshots each turn's folder for Code mode's Agent changes view.
    snapshotTurns: true,
    // A project added from a Hub without a folder gets the runner's own checkout.
    provisionFolder: (projectId) => {
      const project = findProject(projectId);
      if (!project) return Promise.reject(new Error(`Unknown project ${projectId}`));
      return provisionLinkedProjectFolder(
        { rootDir: path.join(config.dataDir, 'runner-checkouts'), saveProjects, broadcast },
        project,
      );
    },
    // Each session gets its own worktree of the linked repo, like a Hub session.
    prepareWorktree: (args) =>
      ensureLocalSessionWorktree({
        ...args,
        rootDir: path.join(config.dataDir, 'runner-worktrees'),
        provisionDependencies: (repoDir, worktreeDir) =>
          provisionCheckoutDependencies(repoDir, worktreeDir),
      }),
    adoptedBranches: createAdoptedBranchStore(
      path.join(config.dataDir, 'runner-adopted-branches.json'),
    ),
    sessionWorktreeExists: (projectId, sessionId) =>
      existsSync(
        localSessionWorktreePath(
          path.join(config.dataDir, 'runner-worktrees'),
          projectId,
          sessionId,
        ),
      ),
    removeWorktree: (args) =>
      removeLocalSessionFiles(
        { ...args, rootDir: path.join(config.dataDir, 'runner-worktrees') },
        config.dataDir,
      ),
    setSessionWorktree: setDesktopRunnerWorktree,
    setSessionBaseBranch: (sessionId, baseBranch) => runnerBaseBranches.set(sessionId, baseBranch),
    isRunnerSession: (sessionId) => isRunnerSessionRow(sessionId),
    hubDevServerSpec: (hostProject) => {
      const project = findProject(hostProject.id);
      const link = project?.remoteLink;
      if (!project || !link?.hubUrl) return Promise.resolve(undefined);
      return hubDevServerSpecOf(link.projectId, async (p) => {
        const { res, done } = await hubGatewayFetch({ project, link }, p, {
          headers: { Accept: 'application/json' },
        });
        try {
          return res.ok ? await res.json() : undefined;
        } finally {
          done();
        }
      });
    },
    // Finalize reviews of desktop-run sessions: the diff and the reviewer CLI run here.
    collectReviewDiff: (args) => collectLocalReviewDiff(args),
    // The branches an on-demand review can compare against, read here.
    listReviewBranches: (args) => listReviewBranches(args),
    // Finalize's rebase of a desktop-run session runs here, in its worktree.
    finalizeGit: (args) => runLocalFinalizeGit(args),
    // Engine CLIs are checked to start before a turn or review uses them.
    enginePreflight: localEnginePreflight,
    runReviewTurn: createLocalReviewTurnRunner({
      getConfig: () => config,
      bins: () => ({
        claude: CLAUDE_BIN,
        cursor: CURSOR_BIN,
        gemini: GEMINI_BIN,
        codex: CODEX_BIN,
        grok: GROK_BIN,
      }),
      spawnEnv: (engine, sessionId) => {
        const owner =
          (stmts!.getSession.get(sessionId) as SessionRow | undefined)?.owner_user_id ?? null;
        return resolveSessionCliSpawnEnv({
          cfg: config,
          ownerId: owner,
          credsOwnerId: owner,
          sessionId,
          engine,
        });
      },
    }),
    // Code mode on a new local session: make its worktree now, under the same
    // lock as the workspace ensure route, so a first turn arriving meanwhile
    // waits in the queue and then reuses it.
    prepareLocalSessionWorktree: (sessionId) =>
      prepareLocalSessionWorktree(sessionId, {
        provision: (id) => routeDeps.provisionSessionWorkspace!(id),
        onReady: (id, worktreePath) => {
          const updated = stmts!.getSession.get(id) as SessionRow | undefined;
          if (!updated) return;
          broadcast({
            type: 'session_workspace_ready',
            sessionId: id,
            worktreePath,
            session: enrichSessionForClientForEpic(updated, stmts!),
          });
        },
        drainQueue,
      }),
    ptyHost,
    createPreview: (send) => {
      const nodeDeps = nodeLocalPreviewDeps();
      if (!nodeDeps) return null;
      return createLocalPreviewManager({
        ...nodeDeps,
        send,
        devServers: backgroundShellDevServerHost(backgroundShellRuntime, LOCAL_PREVIEW_SHELL_LABEL),
        // Hub-sent dev server commands run here only after the person allows them.
        commandApproval: createDevServerCommandApproval({
          file: path.join(config.dataDir, 'dev-server-approvals.json'),
          ask: ({ hubUrl, projectId, command, cwd, droppedEnv }) =>
            confirmDevServerCommand({ hubUrl, projectId, command, cwd, droppedEnv }),
        }),
        sessionRootPids: (sessionId) =>
          [
            ptyHost.get(sessionId)?.pid,
            activeProcesses.get(sessionId)?.hostChild?.pid,
            ...backgroundShellRuntime
              .list(sessionId)
              .filter((row) => row.status === 'running')
              .map((row) => row.pid),
          ].filter((pid): pid is number => typeof pid === 'number'),
      });
    },
  },
  { enabled: isLocalBundledServer() && process.env.ELECTRON === '1' },
);
// Local chat turns ask main for the same snapshots desktop-run turns do.
if (localRunnerHost) setRunnerBusySessions(localRunnerHost.busySessionIds);
localTurnSnapshots = localRunnerHost
  ? createLocalTurnSnapshots(localRunnerHost.snapshotTurn)
  : null;
// The devtools tool reads the debug browser of a session's Code mode window.
if (localRunnerHost) {
  setChromeMachineRelay(localRunnerHost.driveChrome);
  setHubApprovalClient(localRunnerHost.approvals);
  setDevtoolsContext({
    drive: localRunnerHost.driveDevtools,
    hubSitePolicy: localRunnerHost.sitePolicy,
    hubFlowSecrets: localRunnerHost.flowSecrets,
    hubUrlOf: localRunnerHost.hubUrlOf,
    saveArtifact: async (sessionId, input) =>
      saveSessionArtifact(routeDeps, {
        sessionId,
        filename: input.filename,
        contentType: input.contentType,
        body: input.body,
        createdBy: input.createdBy,
      }),
    agentIdle: localRunnerHost.agentIdle,
    agentActive: localRunnerHost.agentActive,
  });
}
if (localRunnerHost?.preview) {
  const localPreview = localRunnerHost.preview;
  setLocalPreviewContext({
    manager: localPreview,
    drive: localRunnerHost.drivePreview,
    watchForWindow: localRunnerHost.watchPreviewForWindow,
    verification: localRunnerHost.verification,
  });
  process.once('exit', () => localPreview.stopAll());
}

prepareAutonomousSessionEnv = async (sessionId: string) => {
  const session = stmts!.getSession.get(sessionId) as SessionRow | undefined;
  if (!session) throw new Error('Session not found');
  const found = findAgent(session.agent_id);
  if (!found) throw new Error('Agent not found');
  // Spike / no-worktree / workflow sessions have no per-session env to warm.
  if (!sessionUsesWorktree(session) || getProjectMode(found.project) === 'workflow') {
    return;
  }
  await routeDeps.provisionSessionWorkspace!(sessionId);
  await sessionEnvManager.ensure(sessionId, { waitForStartup: true });
};

setTriggerAutoSessionShip(async ({ sessionId, project, agent, session }) => {
  const result = triggerSessionShip({
    sessionId,
    session,
    project,
    agent,
    stmts: stmts!,
    broadcast,
    activeProcesses,
    handleChat: handleChat as TriggerSessionShipArgs['handleChat'],
    source: 'auto_session_end',
  });
  if (result.ok) return { ok: true as const };
  return { ok: false as const, code: result.code, error: result.error };
});

setTriggerUncommittedCommitNudge(async ({ sessionId, agent, session, branch, porcelain }) => {
  const result = triggerUncommittedCommitNudge({
    sessionId,
    session,
    agent,
    stmts: stmts!,
    broadcast,
    activeProcesses,
    branch,
    porcelain,
    handleChat: handleChat as TriggerUncommittedCommitNudgeArgs['handleChat'],
  });
  if (result.ok) return { ok: true as const };
  return { ok: false as const, code: result.code, error: result.error };
});

setFinalizeAutomationRouteDeps(routeDeps);
initWikiDocMergeHook({
  stmts: stmts!,
  config,
  findProject,
  findAgent,
  handleChat: (ws, msg) => handleChat!(ws, msg),
  broadcast,
});
initBackgroundAgentSessionHook({
  stmts: stmts!,
  config,
  handleChat: (ws, msg) => handleChat!(ws, msg),
  broadcast,
});
initAgentChannels({
  stmts: stmts!,
  broadcast,
  findProject,
  handleChat: (ws, msg) => handleChat!(ws, msg),
  activeProcesses,
});
initHubRelay({
  stmts: stmts!,
  dispatchStmts: stmts!,
  dispatchProject: dispatchProjectSession,
  broadcast,
  releaseSessionResources: (sessionId) =>
    releaseArchivedSessionResources(
      {
        stmts: stmts!,
        activeProcesses,
        backgroundShellRuntime,
        backgroundShellWatcher,
        disposeSessionEnv: (id) => {
          stopQaEnvironmentsOfSession(id);
          return sessionEnvManager.dispose(id);
        },
      },
      sessionId,
    ),
  handleChat: (ws, msg) => handleChat!(ws, msg),
  activeProcesses,
});
setReadyToPushAutomationHook((sessionId, runId) =>
  maybeAutoPushReadyFinalizeRun({ sessionId, runId }),
);
// When a hosted-repo head's checks pass, complete any deferred native
// Auto-Merge that earlier raced an in-flight required check. The work is
// intentionally detached (we don't block CI-run completion on the merge), so
// attach a rejection handler here: push-ci's hook invocation only guards
// SYNCHRONOUS throws, and any async failure before autoMergeFinalizedPr's
// internal catch (e.g. a prepared-statement shape issue) would otherwise
// surface as an unhandled rejection.
setChecksPassedHook(({ project, branch }) => {
  maybeAutoMergeAfterChecks({ project, branch }).catch((err: unknown) => {
    console.warn(
      `[finalize-automation] checks-passed auto-merge hook failed for ${project.id} ${branch}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  });
});

// First failed PR CI job → auto-resolve (when the project opted in). Fires
// mid-run on purpose: the resolve session fixes everything, so waiting for
// the remaining jobs only delays it.
setPrChecksFailedHook(({ project, branch, headSha, reason }) => {
  void autoResolveOnChecksFailed(project, { branch, headSha, reason }, autoResolveDeps());
});

// Default branch went red in full CI: start a fix session on the breakage
// card (when the project opted in).
setDefaultBranchBreakageHook(({ project, branch, headSha, result }) => {
  void maybeDispatchDefaultBranchFix(
    {
      stmts: stmts!,
      config,
      broadcast,
      findAgent: routeDeps.findAgent,
      findProject,
      handleChat: routeDeps.handleChat,
    },
    { project, branch, headSha, result },
  );
});

// Merge checks failed on a PR combined with the current base: the break only
// exists together with newer base commits, so hand it to auto-resolve.
setMergeChecksFailedHook(({ project, prNumber, headSha, reason }) => {
  const row = stmts!.getPullRequestByNumber.get(project.id, prNumber) as
    | { base_branch: string }
    | undefined;
  if (!row) return;
  void autoResolveOnMergeChecksFailed(
    project,
    { prNumber, headSha, baseBranch: row.base_branch, reason },
    autoResolveDeps(),
  );
});

// CI on push for GitHub-hosted projects: poll each origin's default branch
// and run full CI on every new head. Vitest disables push CI, so the watcher
// (which shells out to `git ls-remote`) never starts there.
if (process.env.AGENT_HUB_DISABLE_PUSH_CI !== '1') {
  runHubJob('default-branch-watch', () =>
    startDefaultBranchWatcher({ stmts: stmts!, broadcast, getProjects }),
  );
  // Repos hosted here: checks that are too slow for every run go off on a schedule.
  scheduleHubJob(
    'scheduled-checks',
    '*/10 * * * *',
    () => void runDueScheduledChecks({ broadcast, getProjects }),
    { name: 'scheduled-checks' },
  );
}

// Desktop app: keep project folders' default branches current with their
// remotes for projects that turned it on.
if (LOCAL_MODE && !process.env.VITEST) {
  runHubJob('default-branch-sync', () => startDefaultBranchSyncer({ getProjects, broadcast }));
}

function handleCancel(sessionId: string, reason?: 'user_cancel' | 'mode_change'): void {
  cancelSessionChatRun({ sessionId, activeProcesses, reason });
  dropDesktopHeldTurns(sessionId);
  handleMultiAgentCancel(sessionId, reason === 'mode_change' ? reason : undefined);
  releaseBusyMachineHold(sessionId);
  dropSessionCaseHold(sessionId);
  holdQueuedMessagesOnStop({ stmts: stmts!, broadcast, sessionId });
}

function handleDequeue(sessionId: string, messageId: string): void {
  cancelQueuedMessage({ stmts: stmts!, broadcast }, sessionId, messageId);
  onSessionQueueChanged(sessionId);
}

function handleEditQueueItem(
  sessionId: string,
  messageId: string,
  content: string,
  editedByPerson: boolean,
): QueueEditRefusal | null {
  const refusal = editQueuedMessage(
    { stmts: stmts!, broadcast: broadcast as (msg: Record<string, unknown>) => void },
    sessionId,
    messageId,
    content,
    editedByPerson,
  );
  if (!refusal) onSessionQueueChanged(sessionId);
  return refusal;
}

/** What resuming interrupted turns needs, at boot and for the preview's test data. */
function orphanResumeDeps(): OrphanResumeDeps {
  return {
    stmts: stmts!,
    handleChat: handleChat!,
    broadcast,
    isTurnRunning: (sessionId) =>
      isSessionChatBusy(
        sessionId,
        activeProcesses,
        stmts!.getActiveTask.get(sessionId) as ActiveTaskRow | undefined,
      ),
    drainQueue,
    autoStartFinalize: maybeAutoStartFinalizeForSession,
    restartFinalizeRun: async (run) => {
      await retriggerInterruptedFinalizeRunsOnBoot(routeDeps, [run]);
    },
    noteFinalizeNotRestarted: (run) =>
      noteRunNotRestarted(routeDeps, run, 'the session does not start Finalize by itself'),
  };
}

function drainQueue(sessionId: string): void {
  // A turn started now would die in the drain and replace the interrupted
  // turn's resume row. Queued messages stay in the DB for the next boot.
  if (isServerShuttingDown()) return;
  if (activeProcesses.has(sessionId)) return;
  if (isSessionWorktreeLocked(sessionId)) return;
  // The previous turn's tail still runs; it drains the queue when it finishes.
  if (isTurnTailPending(sessionId)) return;
  if (drainingLock.has(sessionId)) return;
  // A desktop-run session's queue waits for its machine; it drains on connect.
  if (desktopRunnerOnline(stmts!.getSession.get(sessionId) as SessionRow | undefined) === false) {
    return;
  }
  // Its machine refused the last turn as busy; the hold retries the drain.
  if (isQueueHeldForBusyMachine(sessionId)) return;
  // It drains once the acceptance cases are decided.
  if (sessionCaseHoldBlocksQueue(sessionId)) return;
  // The turn a restart interrupted goes first; its resume drains afterwards.
  if (isBootResumePending(sessionId)) return;

  drainingLock.add(sessionId);
  try {
    const next = stmts!.getNextQueuedMessage.get(sessionId) as DrainedQueueRow | undefined;
    if (!next) {
      drainingLock.delete(sessionId);
      return;
    }

    stmts!.dequeueMessage.run(next.id);
    broadcast({
      type: 'queue_updated',
      sessionId,
      queue: stmts!.getQueuedMessages.all(sessionId),
    });

    handleChat!(null, {
      ...heldCaseTurnFlags(sessionId, next.id),
      ...drainedQueueChatMessage(next),
    } as unknown as ChatMessage);
  } finally {
    drainingLock.delete(sessionId);
  }
}

if (CLIENT_DIST && existsSync(CLIENT_DIST)) {
  app.get('*', (_req: Request, res: Response) => {
    res.sendFile(path.join(CLIENT_DIST, 'index.html'));
  });
}

// Final error-handling middleware. Catches URIError raised from inside
// the router's `decode_param` (defense in depth — `uriDecodeGuard`
// above should already have rejected these). Other errors fall through
// to Express's default handler, preserving existing behavior.
app.use(uriErrorHandler);

// Public permissive-CORS ingest endpoints (rrweb replay recorder,
// bug-report widget) advertise `Access-Control-Allow-Origin: *` so they
// can be POSTed from third-party origins. Their per-route applyCors only
// runs once the request reaches the router, so a failure in the GLOBAL
// body parser above (oversized / malformed body) would otherwise answer
// with NO CORS headers and the browser reports a misleading "CORS error"
// instead of the honest 413 / 400. Stamp the headers on those errors.
app.use(publicCorsErrorHandler);

// Global fallback for body-parser failures on every other route: without it, a
// malformed / oversized JSON body (canonically a plain-text body sent with
// `Content-Type: application/json`) falls through to Express's default handler,
// which dumps the full stack to stderr even though the client already gets a
// 400. Answer with a concise JSON error and one warn line instead.
app.use(jsonBodyErrorHandler);

export { app, server };

if (!process.env.AGENT_HUB_TEST_MODE) {
  installFetchDispatcher();
  // Capture the login shell's PATH up-front so the first spawn already sees
  // everything the shell rc files expose (aws, gh, nvm shims, etc.). Running
  // this synchronously at startup trades ~50–200ms of boot time for one fewer
  // surprise when a new CLI is installed before the first agent spawn.
  // refreshShellPath() catches internally and falls back to FALLBACK_DIRS on
  // failure, so this cannot throw in practice.
  const shellPath = refreshShellPath();
  console.log(`[shell-path] Captured spawn PATH from ${shellPath.source}`);

  // SIGTERM/SIGINT → drain spawned CLI children before exit, so pm2 restarts
  // (e.g. max_memory_restart) don't reparent in-flight claudes to init.
  let terminalShutdownStarted = false;
  const markActiveSessionsForShutdown = (signal: string): void => {
    if (!terminalShutdownStarted) {
      terminalShutdownStarted = true;
      terminalWebSocket.close();
      desktopRunnerWebSocket.close();
      browserScreencastWebSocket.close();
      qaWatchWebSocket.close();
      hubGatewayBrowserWs?.close();
      ptyHost.disposeAll();
      void sessionEnvManager.disposeAll().catch((err: unknown) => {
        console.warn(
          `[session-env] shutdown dispose failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    }
    // Best-effort: flush any records still pending in the log write queue so a
    // graceful restart doesn't lose the tail of a burst.
    try {
      const flushed = flushLogWriteQueue();
      if (flushed > 0)
        console.info(`[shutdown] flushed ${flushed} pending log record(s) (${signal})`);
    } catch (err) {
      console.warn('[shutdown] log write queue flush failed:', (err as Error).message);
    }
    // Same for the metric-point queue: a restart mid-tick would otherwise lose
    // the window the collector already paid AWS to fetch.
    try {
      const flushed = flushInfraWriteQueue();
      if (flushed > 0)
        console.info(`[shutdown] flushed ${flushed} pending metric point(s) (${signal})`);
    } catch (err) {
      console.warn('[shutdown] infra write queue flush failed:', (err as Error).message);
    }
    for (const sessionId of activeProcesses.keys()) {
      if (!markServerShutdownTermination(sessionId)) continue;
      console.info(
        `[shutdown] server_shutdown: marked session=${sessionId} before drain (${signal})`,
      );
    }
  };
  process.on('SIGTERM', () => markActiveSessionsForShutdown('SIGTERM'));
  process.on('SIGINT', () => markActiveSessionsForShutdown('SIGINT'));
  process.on('SIGHUP', () => markActiveSessionsForShutdown('SIGHUP'));
  // Closing browser sessions writes their saved profiles back before exit.
  registerShutdownTask(() => closeAllBrowserSessions());
  installShutdownHandlers();
  installUnhandledRejectionLogger();

  enableGitHelper();
  runHubJob('main-loop-health', startMainLoopHealth);
  server.listen(PORT, HOST, () => {
    const actualPort = (server.address() as AddressInfo).port;
    setActualPort(actualPort);
    console.log(`Agent Hub server running on http://localhost:${actualPort} (bind ${HOST})`);
    if (LOCAL_MODE) {
      console.log(
        isLoopbackAddress(HOST)
          ? '[local-network] Network access off: listening on loopback only.'
          : `[local-network] Network access on: listening on ${HOST}; other devices need the pairing token.`,
      );
    }
    console.log(`Loaded ${getProjects().length} projects, ${allAgents().length} agents`);
    console.warn(describeHubRole());
    if (droppedLiveHubSettings.length > 0) {
      console.warn(`[hub] ignoring inherited settings: ${droppedLiveHubSettings.join(', ')}`);
    }

    // Desktop app: links made before linking uploaded data move onto the
    // Hub gateway (retried until the Hub answers and the project is idle).
    if (LOCAL_MODE)
      runHubJob('legacy-link-migration', () =>
        startLegacyLinkMigration({ getProjects, saveProjects, broadcast }),
      );

    if (previewFixtureEnabled()) {
      void previewFixtureReadiness.track(
        previewFixtureRequest({
          baseUrl: `http://127.0.0.1:${actualPort}`,
          apiKey: (config.apiKey as string | null) ?? undefined,
          localMode: LOCAL_MODE,
        }).then(async (request) => {
          const cwd = path.resolve(__dirname, '..');
          const seeded = await seedPreviewFixture({ request, cwd });
          await seedFixtureBrowserDialogs(seeded.projectId);
          await seedFixtureRepository({ request, projectId: seeded.projectId, cwd });
          await seedFixtureLandingRuns({ request, projectId: seeded.projectId, broadcast });
          seedFixtureAgentWorkspaces({ dataDir: config.dataDir, projectId: seeded.projectId });
          seedFixtureForwardCards(seeded.projectId);
          seedFixtureAcceptanceCases(seeded.projectId);
          await seedFixtureCaseGate({ request, cwd });
          seedFixtureInfraRules(seeded.projectId);
          await seedFixtureSignals({ request, cwd, deps: routeDeps });
          await seedFixtureSignalsOwnerLeft({ request, cwd, deps: routeDeps });
          await seedFixtureEscapedDefects({ request, dataDir: config.dataDir, deps: routeDeps });
          await seedFixturePipelineMetrics({ request, dataDir: config.dataDir, deps: routeDeps });
          await seedFixtureCheckProposals({ request, dataDir: config.dataDir, deps: routeDeps });
          await seedFixtureOldChatQuotes({ request, dataDir: config.dataDir, deps: routeDeps });
          await seedFixtureQaLogins({ request, projectId: seeded.projectId, findProject });
          await seedFixtureQaVideos({ projectId: seeded.projectId });
          await seedFixtureQaEngineFaults({
            ...{ request, cwd, findProject },
            projectId: seeded.projectId,
          });
          if (previewBulkEnabled()) {
            await seedBulkAccounts({ ownerRequest: request, firstProjectId: seeded.projectId });
            await seedFixtureGithubAuthor({ request, projectId: seeded.projectId });
            await seedSelfRunningProjects({ request, dataDir: config.dataDir, broadcast });
            await seedFixtureEngineLimits({ request, routeDeps });
          }
          await seedFixtureDiskAlerts();
          await seedFixtureRestartResumes({
            ...{ request, routeDeps, resumeDeps: orphanResumeDeps() },
            saveErrorMessage: saveErrorMessage!,
          });
          return seeded;
        }),
      );
    }
    runHubJob('stored-desktop-cleanup', () =>
      startStoredDesktopCleanup({
        homeStore: () => resolveDesktopHomeStore(process.env, config.dataDir),
        dataDir: config.dataDir,
      }),
    );

    // Wiki pages with no vectors under the active embedding model (first run
    // without a Gemini key, or a provider switch) re-embed in the background.
    runHubJob('embedding-maintenance', () => startEmbeddingMaintenance());

    void runHubJob('spend-ledger-backfill', () =>
      backfillSpendLedger(getDb(), (agentId) => findAgent(agentId)?.project?.id ?? null).catch(
        (err: unknown) => console.error('[spend] recording past spend failed:', err),
      ),
    );

    void runHubJob('stored-secret-cleanup', () => runStoredSecretCleanup(config));

    // Hosted-git notify hooks embed this process's port — refresh on every
    // boot so post-receive notifications reach the current process.
    try {
      runHubJob('git-host-notify-refresh', () => refreshGitHostNotifyConfigs(getProjects()));
    } catch (e) {
      console.error('[git-host] notify refresh on boot failed:', (e as Error).message);
    }

    // Two-way mirror reconcile poller: catches commits that land directly
    // on GitHub (e.g. a release bot's version bump) and pulls them into the
    // Hub, and surfaces a true divergence the outbound mirror can't cross.
    try {
      runHubJob('git-mirror-reconcile', () =>
        startMirrorReconcilePoller({
          getProjects,
          broadcast,
          // A release bump pulled from GitHub is a new default-branch head too.
          onBranchMoved: (project, branch) =>
            void maybeRunPushCi(project, [`refs/heads/${branch}`], { stmts: stmts!, broadcast }),
        }),
      );
    } catch (e) {
      console.error('[git-host] mirror reconcile poller failed to start:', (e as Error).message);
    }

    // Browser capability self-check: launch the bundled Playwright Chromium
    // once and log whether the preview/browser tools can actually screenshot.
    // Fire-and-forget and best-effort — a missing/mislinked Chromium must be
    // loud at boot (operators see it here) instead of surfacing only when an
    // agent first tries to screenshot. See server/Dockerfile PLAYWRIGHT_BROWSERS_PATH.
    void logBrowserCapabilityAtBoot().catch((e) =>
      console.error('[browser] capability check errored:', (e as Error).message),
    );

    try {
      runHubJob('qa-draft-recovery', () => {
        closeInterruptedFinalizeQaDrafts(broadcast);
        closeInterruptedAcceptanceCaseDrafts(broadcast);
      });
    } catch (e) {
      console.error('[qa] closing interrupted QA drafts', (e as Error).message);
    }

    const sessionsToResume =
      runHubJob('orphaned-task-recovery', () =>
        reconcileOrphanedTasks({
          stmts: stmts!,
          saveErrorMessage: saveErrorMessage!,
          listKilledShells: (sessionId) => backgroundShellRuntime.listBootOrphans(sessionId),
        }),
      ) ?? [];

    try {
      const drained =
        runHubJob('queue-drain', () =>
          drainIdleQueuedSessions({
            stmts: stmts!,
            activeProcesses,
            drainQueue,
          }),
        ) ?? 0;
      if (drained > 0) {
        console.log(`[QueueDrain] Boot drained idle queues for ${drained} session(s)`);
      }
    } catch (err) {
      console.error('[QueueDrain] Boot drain failed:', (err as Error).message);
    }

    // Background shells that finished while the Hub was down are still armed;
    // deliver those wakes now, then sweep for ones deferred behind a busy
    // session. Unref'd so the timer never holds the process open.
    try {
      runHubJob('background-shell-watch', () => {
        backgroundShellWatcher.resumePendingOnBoot();
        const sweep = () => {
          try {
            backgroundShellWatcher.tickAll();
          } catch (err) {
            console.error('[bg-watch] sweep failed:', (err as Error).message);
          }
        };
        hubJobInterval('background-shell-watch', sweep, WATCH_SWEEP_INTERVAL_MS).unref?.();
      });
    } catch (err) {
      console.error('[bg-watch] Boot resume failed:', (err as Error).message);
    }

    // Boot tells work about answers given just before the restart.
    runHubJob('always-ask-approvals', () => {
      const sweep = () =>
        void sweepWaitingApprovals().catch((err) =>
          console.error('[always-ask] sweep failed:', (err as Error).message),
        );
      sweep();
      hubJobInterval('always-ask-approvals', sweep, ALWAYS_ASK_SWEEP_MS).unref?.();
    });

    runHubJob('session-pollers', () => sessionPollerScheduler.start());

    try {
      runHubJob('orchestrate-auto-start', () => orchestrateAutoStarter.sweep());
    } catch (err) {
      console.error('[orchestrate-auto-start] boot sweep failed:', (err as Error).message);
    }
    // Epic manager wakes that were queued but not delivered before the restart.
    try {
      runHubJob('epic-manager-resume', () => epicManager.resume());
    } catch (err) {
      console.error('[epic-manager] boot resume failed:', (err as Error).message);
    }

    scheduleAll(allAgents());

    let interruptedFinalizeRuns: InterruptedFinalizeRun[] = [];
    try {
      interruptedFinalizeRuns =
        runHubJob('finalize-run-recovery', () => failStuckFinalizeRunsOnBoot(stmts!)) ?? [];
    } catch (e) {
      console.error('[finalize] failStuckFinalizeRunsOnBoot', (e as Error).message);
    }
    // After the sweep above ended the interrupted runs, so their QA
    // environments are stopped now rather than on the first tick.
    if (process.env.NODE_ENV !== 'test') {
      const reconciled = runHubJob('finalize-qa-environments', () =>
        reconcileFinalizeQaEnvironments().catch((e) =>
          console.error('[qa-env] boot reconcile', (e as Error).message),
        ),
      );
      void Promise.resolve(reconciled).then(() =>
        runHubJob('environment-reaper', () => sweepEnvironments()),
      );
      scheduleHubJob(
        'environment-reaper',
        ENVIRONMENT_REAPER_CRON,
        () => void sweepEnvironments(),
        {
          name: 'environment-reaper',
        },
      );
      scheduleHubJob(
        'environment-cleanup-alerts',
        ENVIRONMENT_CLEANUP_ALERTS_CRON,
        () => void environmentCleanupAlerts.check(),
        {
          name: 'environment-cleanup-alerts',
        },
      );
      scheduleHubJob('disk-space', DISK_SPACE_CRON, () => void diskSpaceAlerts.check(), {
        name: 'disk-space',
      });
      scheduleHubJob('qa-health-alerts', QA_HEALTH_ALERTS_CRON, () => void qaHealthAlerts.check(), {
        name: 'qa-health-alerts',
      });
      scheduleHubJob(
        'production-host-pool',
        PRODUCTION_POOL_CRON,
        () => void productionHosts.sync(),
        { name: 'production-host-pool' },
      );
      runHubJob('production-host-pool', () =>
        onProductionPoolChange(() => void productionHosts.sync()),
      );
      runHubJob('production-environments', () => {
        onProductionEnvironmentChange(() => void productionApps.tick());
        void productionApps.tick();
      });
      hubJobInterval(
        'production-environments',
        () => void productionApps.tick(),
        PRODUCTION_SUPERVISE_MS,
      ).unref?.();
      runHubJob('production-deploys', () => {
        onProductionDeployChange(() => void productionDeploys.tick());
        void productionDeploys.tick();
      });
      hubJobInterval(
        'production-deploys',
        () => void productionDeploys.tick(),
        PRODUCTION_DEPLOY_MS,
      ).unref?.();
      const edgeWatchedSince = Date.now();
      scheduleHubJob(
        'production-edge',
        '* * * * *',
        () => {
          syncAddresses(
            getAllOrgs().map((org) => org.id),
            (orgId) => listProjectsIn(orgDataDir(orgId)),
          );
          watchEdge(edgeWatchedSince);
          void checkDueDomains();
        },
        { name: 'production-edge' },
      );
      scheduleHubJob(
        'visitor-sources',
        VISITOR_SOURCES_CRON,
        () =>
          void syncSignUpPages({
            orgs: openOrgDatabases,
            projectsIn: (orgId) => listProjectsIn(orgDataDir(orgId)),
          }).catch((err: unknown) => console.error('[visitor-sources] failed:', err)),
        { name: 'visitor-sources' },
      );
      scheduleHubJob(
        'production-databases',
        PRODUCTION_DATABASE_CRON,
        () => void productionDatabases.tick(),
        { name: 'production-databases' },
      );
      // Also without the relay: test environments have their mail kept either way.
      runHubJob('mail-retention', () => deleteOldMail());
      scheduleHubJob('mail-retention', '23 * * * *', () => deleteOldMail(), {
        name: 'mail-retention',
      });
      // Set by Terraform before the Hub starts. The relay is not watched without it.
      if (mailSetup().state !== 'off') {
        scheduleHubJob('production-email', '* * * * *', () => void productionEmail.tick(), {
          name: 'production-email',
        });
      }
      scheduleHubJob(
        'stripe-connections',
        STRIPE_CONNECTIONS_CRON,
        () => void stripeConnections.tick(),
        { name: 'stripe-connections' },
      );
      scheduleHubJob('billing-plans', BILLING_PLANS_CRON, () => void billingPlans.tick(), {
        name: 'billing-plans',
      });
      scheduleHubJob('revenue-sync', REVENUE_SYNC_CRON, () => void revenueSync.tick(), {
        name: 'revenue-sync',
      });
      runHubJob('production-databases', () =>
        onProductionDatabaseChange(() => void productionDatabases.tick()),
      );
      scheduleHubJob(
        'spend-limit-notices',
        SPEND_LIMIT_NOTICES_CRON,
        () => void spendLimitNotices.check(),
        { name: 'spend-limit-notices' },
      );
      scheduleHubJob(
        'goal-measures',
        GOAL_MEASURES_CRON,
        () => void recordGoalMeasures(getProjects()),
        { name: 'goal-measures' },
      );
      scheduleHubJob(
        'operations-reports',
        OPERATIONS_REPORTS_CRON,
        () => void operationsReports.tick(),
        { name: 'operations-reports' },
      );
      scheduleHubJob(
        'signal-cards',
        SIGNAL_SESSIONS_CRON,
        () => void sweepWaitingSignalSessions(routeDeps),
        { name: 'signal-cards' },
      );
      runHubJob('signal-cards', () => startLogIssueSignals(routeDeps));
      runHubJob('escaped-defects', () => {
        const links = startEscapedDefectLinks(routeDeps);
        scheduleHubJob('escaped-defects', ESCAPED_DEFECT_SWEEP_CRON, () => void links.sweep(), {
          name: 'escaped-defects',
        });
      });
      runHubJob('chat-rule-retention', () => sweepChatRules());
      scheduleHubJob('chat-rule-retention', CHAT_RULE_RETENTION_CRON, () => sweepChatRules(), {
        name: 'chat-rule-retention',
      });
      runHubJob('learning-triggers', () => {
        const triggers = startLearningTriggers(routeDeps);
        scheduleHubJob('learning-triggers', LEARNING_TRIGGERS_CRON, () => void triggers.sweep(), {
          name: 'learning-triggers',
        });
      });
      scheduleHubJob(
        'unattended-setups',
        UNATTENDED_SETUP_SWEEP_CRON,
        () =>
          void sweepUnattendedSetups({
            isSessionBusy: qaReadinessWakeDeps.isSessionBusy,
            willResume: (id) => backgroundShellRuntime.listWatched(id).length > 0,
            hasUnreadResults: (id) => backgroundShellRuntime.listHeldForNextTurn(id).length > 0,
            startFinalize: maybeAutoStartFinalizeForSession,
            parkedRunNeedsPerson,
          }),
        { name: 'unattended-setups' },
      );
      const launchRuns = createLaunchRunner({
        ...routeDeps,
        ...defaultLaunchParts,
        isSessionBusy: qaReadinessWakeDeps.isSessionBusy,
        willResume: (id) => backgroundShellRuntime.listWatched(id).length > 0,
        notify: (event) => handleBroadcastForNotifications(event, { broadcast }),
        projectViewers: (id) => listProjectViewerUserIds(id, findProject),
      });
      runHubJob('launch-runs', () => onLaunchRunChange(() => void launchRuns.tick()));
      hubJobInterval('launch-runs', () => void launchRuns.tick(), LAUNCH_RUN_TICK_MS).unref?.();
      scheduleHubJob('security-checks', SECURITY_CHECKS_CRON, () => void securityChecks.tick(), {
        name: 'security-checks',
      });
      scheduleHubJob(
        'outreach-site-checks',
        OUTREACH_CHECKS_CRON,
        () => void outreachSiteChecks.tick(),
        { name: 'outreach-site-checks' },
      );
      scheduleHubJob(
        'billing-site-checks',
        BILLING_CHECKS_CRON,
        () => void billingSiteChecks.tick(),
        { name: 'billing-site-checks' },
      );
      const securityFixes = createSecurityFixes({
        ...routeDeps,
        isSessionBusy: qaReadinessWakeDeps.isSessionBusy,
        isSessionFinalizing: qaReadinessWakeDeps.isSessionFinalizing,
        broadcast: orgBroadcast(broadcast),
        orgs: openOrgDatabases,
        projectsIn: (orgId) => listProjectsIn(orgDataDir(orgId)),
        notify: inProductionOrg.notify,
        projectViewers: inProductionOrg.projectViewers,
      });
      runHubJob('security-fixes', () => {
        onSecurityFixChange(() => void securityFixes.tick());
        onSecurityFindings(() => void securityFixes.tick());
      });
      hubJobInterval(
        'security-fixes',
        () => void securityFixes.tick(),
        SECURITY_FIXES_TICK_MS,
      ).unref?.();
      const productOwner = createProductOwner({
        ...routeDeps,
        ...defaultProductOwnerParts,
        isSessionBusy: qaReadinessWakeDeps.isSessionBusy,
        willResume: (id) => backgroundShellRuntime.listWatched(id).length > 0,
        notify: (event) => handleBroadcastForNotifications(event, { broadcast }),
        projectViewers: (id) => listProjectViewerUserIds(id, findProject),
      });
      const outreach = createOutreach({
        ...routeDeps,
        now: () => Date.now(),
        isSessionBusy: qaReadinessWakeDeps.isSessionBusy,
        willResume: (id) => backgroundShellRuntime.listWatched(id).length > 0,
        notify: (event) => handleBroadcastForNotifications(event, { broadcast }),
        projectViewers: (id) => listProjectViewerUserIds(id, findProject),
      });
      runHubJob('outreach', () => onOutreachChange(() => void outreach.tick()));
      hubJobInterval('outreach', () => void outreach.tick(), OUTREACH_TICK_MS).unref?.();
      runHubJob('product-owner', () => onProductOwnerChange(() => void productOwner.tick()));
      hubJobInterval(
        'product-owner',
        () => void productOwner.tick(),
        PRODUCT_OWNER_TICK_MS,
      ).unref?.();
      hubJobInterval(
        'deploy-health-checks',
        () => void deployHealthWatch.tick(),
        HEALTH_POLL_MS,
      ).unref?.();
    }
    // Re-trigger interrupted runs from scratch so a deploy/crash mid-Finalize is
    // non-destructive. Guarded out of tests (kicks off real git + orchestrators)
    // and fire-and-forget so it never blocks boot.
    if (process.env.NODE_ENV !== 'test' && interruptedFinalizeRuns.length > 0) {
      void runHubJob('finalize-retrigger', () =>
        // A run whose turn was interrupted waits for that turn (scheduleOrphanResumes).
        retriggerInterruptedFinalizeRunsOnBoot(
          routeDeps,
          runsNotHeldByATurn(stmts!, interruptedFinalizeRuns),
        ).catch((e) =>
          console.error('[finalize] retriggerInterruptedFinalizeRunsOnBoot', (e as Error).message),
        ),
      );
    }

    // Push/PR CI the sweep just ended never re-runs on its own: start a fresh
    // run for each head it interrupted, so its success fires checks-passed.
    if (process.env.NODE_ENV !== 'test') {
      void runHubJob('push-ci-rerun', () =>
        rerunInterruptedCiOnBoot(getProjects(), { stmts: stmts!, broadcast }).catch((e) =>
          console.error('[push-ci] rerunInterruptedCiOnBoot', (e as Error).message),
        ),
      );
    }

    // A native merge that landed in git right before a restart still needs
    // its PR row and hooks; one that never landed just loses its intent.
    void runHubJob('merge-recovery', () =>
      nativePr
        .reconcileMergeIntents(findProject)
        .then(({ recorded, dropped, kept }) => {
          if (recorded + dropped + kept > 0) {
            console.warn(
              `[native-pr] merge intents on boot: ${recorded} finished, ${dropped} dropped, ${kept} kept`,
            );
          }
        })
        .catch((e) => console.error('[native-pr] reconcileMergeIntents', (e as Error).message))
        // Then finish automated merges the restart dropped: a validated head runs
        // no push CI, so no checks-passed event would retry them. Guarded out of
        // tests like the re-trigger above (it merges in real hosted repos).
        .then(() =>
          process.env.NODE_ENV === 'test' ? undefined : recoverDroppedMergesOnBoot(getProjects()),
        )
        .catch((e) => console.error('[finalize] recoverDroppedMergesOnBoot', (e as Error).message)),
    );

    initEpicSiblingRebase({
      stmts: stmts!,
      activeProcesses,
      broadcast,
      dispatchChat: (msg) => handleChat!(null, msg as unknown as ChatMessage),
      drainQueue,
      desktop: {
        rebase: async (session, baseBranch) => {
          const project = findAgent(session.agent_id)?.project;
          const owner = session.owner_user_id;
          const machineId = session.runner_machine_id;
          if (!project || !owner || !machineId) {
            return { ok: false, code: 'offline', message: 'No machine or owner for the session.' };
          }
          return desktopRunnerRegistry.requestFinalizeGit(owner, machineId, {
            sessionId: session.id,
            remoteProjectId: project.id,
            op: 'rebase',
            baseBranch,
            expectedBranch: session.runner_branch ?? null,
            changedFiles: true,
          });
        },
        defaultBranch: async (session) => {
          const project = findAgent(session.agent_id)?.project;
          const owner = session.owner_user_id;
          if (!project || !owner) return null;
          return (await defaultOriginFor(project, owner)).defaultBranch;
        },
      },
    });
    initQaTurnOns(routeDeps);
    initQaEnvironmentRuns(routeDeps);
    // Catch up on what ended or merged while the server was down.
    if (process.env.NODE_ENV !== 'test') {
      const recoverQaEnvironmentRuns = createQaEnvironmentRunRecovery(routeDeps);
      const recoverTick = () => {
        try {
          recoverQaEnvironmentRuns();
          endInterruptedQaReadinessChecks();
          wakeReadinessWaiters(qaReadinessWakeDeps);
        } catch (e) {
          console.error('[qa] environment run boot reconcile', (e as Error).message);
        }
      };
      runHubJob('qa-environment-run-recovery', recoverTick);
      // After the runs of the previous process were ended.
      runHubJob('qa-video-sweep', () => startQaRunVideoSweeps());
      // Orgs whose database could not be read at boot are tried again.
      scheduleHubJob('qa-environment-run-recovery', FINALIZE_REAPER_CRON, recoverTick, {
        name: 'qa-environment-run-recovery',
      });
      void runHubJob('qa-recovery', () =>
        sweepQaTurnOns(routeDeps).catch((e) =>
          console.error('[qa] turn-on boot sweep', (e as Error).message),
        ),
      );
    }

    runHubJob('autonomous-epics', () => restoreAutonomousCrons());

    // Register node-cron tasks for every enabled operator-configured deploy
    // schedule so cron-driven deployments fire without a restart. Same
    // broadcast/config/findProject wiring the push/merge trigger hook uses.
    try {
      runHubJob('deploy-schedules', () => initDeploySchedules({ broadcast, config, findProject }));
    } catch (e) {
      console.error('[deploy-schedule] init on boot', (e as Error).message);
    }

    // Register the once-a-minute release-gate sweep so one-shot gates fire when
    // their sessions/epics complete. Same broadcast/config/findProject wiring.
    try {
      runHubJob('release-gates', () => initReleaseGates({ broadcast, config, findProject }));
    } catch (e) {
      console.error('[release-gate] init on boot', (e as Error).message);
    }

    // Once-a-minute ticker for scheduled chat work: converts daily summary
    // schedules into my_work digests, then runs due channel digests.
    try {
      runHubJob('chat-digests-and-check-ins', () =>
        initDailySummarySchedules({
          migrateSchedules: () => {
            migrateDailySummarySchedules({ broadcast });
          },
          onTick: async (now) => {
            await runChannelDigestTick(now, {
              config,
              broadcast,
              findProject,
              getProjects,
            });
            // Server Agent proactive check-ins ride the same minute ticker. Not
            // awaited: model calls can outlast a minute and must not hold digests.
            runProactiveTick(now, proactiveDeps()).catch((err: Error) =>
              console.error('[proactive] tick failed:', err.message),
            );
          },
        }),
      );
    } catch (e) {
      console.error('[daily-summary-schedule] init on boot', (e as Error).message);
    }

    // Automated Gmail importance scans on each user's own engine credentials.
    try {
      runHubJob('gmail-importance-auto-scan', () => initGmailImportanceAutoScan(config));
    } catch (e) {
      console.error('[gmail-importance] init on boot', (e as Error).message);
    }

    runHubJob('slack', () =>
      startSlack(allAgents(), stmts!).catch((err: Error) => {
        console.error('Failed to start Slack bots:', err.message);
      }),
    );

    // Periodic reminder for sessions stuck in "changes awaiting PR creation".
    // Guarded under NODE_ENV so tests don't leak intervals or fire pushes.
    if (process.env.NODE_ENV !== 'test') {
      runHubJob('stale-pr-check', () =>
        startStalePrChecker({
          stmts: stmts!,
          broadcast,
          getAgent: (agentId: string) => {
            const found = findAgent(agentId);
            if (!found) return null;
            return { name: found.agent.name, projectId: found.project.id };
          },
        }),
      );

      // Native PRs scheduled to auto-merge at a picked date/time.
      runHubJob('scheduled-auto-merge', () =>
        startScheduledAutoMergeTicker({
          stmts: stmts!,
          nativePr,
          broadcast,
          getProject: (id) => findProject(id) ?? null,
        }),
      );

      // Periodic security re-scan of every enabled category on the project's
      // daily/weekly cadence (Project.securityScan.schedule). Opens kanban
      // cards only when a scan surfaces new/reopened findings.
      runHubJob('scheduled-security-scan', () =>
        startScheduledSecurityScanner({
          stmts: stmts!,
          broadcast,
          getProjects,
          autofix: securityAutofixDeps(),
        }),
      );

      // Session-replay retention GC. No-op unless `replayRetentionDays > 0`;
      // when enabled, periodically deletes expired UNLINKED replay INDEX ROWS so
      // the SQLite index can't grow without bound. On S3 the blob bytes are reaped
      // by the bucket lifecycle rules — but ONLY once provisioning is confirmed
      // (see the holder below); until then, and on local storage, the sweeper
      // still reclaims the blob itself so a provisioning gap can't orphan bytes.
      // Linked (ticket/card) replays are never expired.
      // Shared S3-lifecycle confirmation state the sweepers gate byte delegation
      // on. `provisioned` = the global `rum/` rule is confirmed; `provisionedProjects`
      // = the per-tenant `rum/<project>/` rules confirmed installed. Kept in sync by
      // the reconciler below; the sweepers hold closures over this object.
      const rumLifecycle = createRumLifecycleState();
      // Per-tenant BASE (hot/index) retention overrides, resolved fresh each sweep
      // from the current project config so an operator toggling
      // `project.replay.retentionDays` takes effect without a restart. Only
      // projects whose effective window actually differs from the global default
      // are returned (tighten-only; see collectRetentionOverrides).
      const getRetentionOverrides = () =>
        collectRetentionOverrides(getProjects(), config.replayRetentionDays);
      runHubJob('replay-retention', () =>
        startReplayRetentionSweeper({
          stmts: stmts!,
          config,
          isLifecycleProvisioned: () => rumLifecycle.provisioned,
          isProjectLifecycleProvisioned: (pid) => rumLifecycle.provisionedProjects.has(pid),
          getRetentionOverrides,
        }),
      );

      // Index-only TTL reconciliation for SEGMENTED captures (rum_sessions /
      // rum_segments). Same policy + lifecycle-provisioned gate as the monolithic
      // sweeper above: once S3 lifecycle expires the `rum/` bytes these index rows
      // point at gone objects, so reap them (dropping only the rows on confirmed
      // S3, reclaiming the blob on local / unconfirmed provisioning).
      runHubJob('replay-retention', () =>
        startRumSegmentRetentionSweeper({
          stmts: stmts!,
          config,
          isLifecycleProvisioned: () => rumLifecycle.provisioned,
          isProjectLifecycleProvisioned: (pid) => rumLifecycle.provisionedProjects.has(pid),
          getRetentionOverrides,
        }),
      );

      // Provision the S3-native lifecycle policy for segmented RUM objects: the
      // global `rum/` rule (blob expiry + IA/Glacier tiering owned by S3, not the
      // app) plus one `rum/<project>/` rule per per-tenant override at its tighter
      // window (S3 honors the shortest overlapping expiration). Idempotent + a true
      // no-op on local storage; best-effort on S3 so a missing
      // s3:*LifecycleConfiguration permission logs rather than crashes boot.
      //
      // Run on an interval (not one-shot): the sweepers read the override set fresh
      // each tick, so a runtime `project.replay.retentionDays` edit must also get
      // its per-prefix rule installed and confirmed — otherwise the sweeper would
      // (safely, per its per-project provisioned gate) keep deleting that tenant's
      // bytes itself instead of delegating to lifecycle. Reconciling keeps the S3
      // rules and the confirmation state in step with live project config.
      const reconcileLifecycle = () =>
        reconcileRumLifecycle({ config, getProjects, state: rumLifecycle }).catch((err: Error) =>
          console.error(`[replay-lifecycle] reconcile failed: ${err.message}`),
        );
      runHubJob('replay-bucket-lifecycle', () => {
        void reconcileLifecycle();
        setInterval(reconcileLifecycle, RETENTION_SWEEP_INTERVAL_MS).unref?.();
      });
    }

    runHubJob('orphaned-task-recovery', () =>
      scheduleOrphanResumes(sessionsToResume, orphanResumeDeps()),
    );
  });
}

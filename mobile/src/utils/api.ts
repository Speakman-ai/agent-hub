import type { SetupStatusWire } from '@shared/utils/setupStatus';
import type { GoalsEdit, ProjectGoalsWire } from '@shared/utils/projectGoals';
import type { ProductionDatabaseWire } from '@shared/utils/productionDatabase';
import type { LaunchOptionsWire } from '@shared/utils/launchChoice';
import type { LaunchRunWire } from '@shared/utils/launchRun';
import type { ProductOwnerWire } from '@shared/utils/productOwner';
import type {
  OperationsReportWire,
  OperationsReportsWire,
  ReportSchedule,
} from '@shared/utils/operationsReport';
import type { EvidenceFormat, EvidenceLogWire } from '@shared/utils/securityEvidence';
import type { OutreachCounts, OutreachWire } from '@shared/utils/outreach';
import type { OutreachApi } from '@shared/hooks/useOutreach';
import type { ProjectAcquisitionWire } from '@shared/utils/projectAcquisition';
import type { ProjectCostsWire } from '@shared/utils/projectCosts';
import type { ProjectRevenueWire } from '@shared/utils/projectRevenue';
import type { BillingEventsWire } from '@shared/utils/billingEvents';
import type { RateLevels } from '@shared/hooks/useBillingEvents';
import { checkProposalsPath, type CheckProposal } from '@shared/utils/checkProposals';
import {
  escapedDefectsPath,
  type CardEscapedDefects,
  type EscapedDefectLink,
} from '@shared/utils/escapedDefects';
import {
  acceptanceCasesPath,
  type AcceptanceCaseEdit,
  type AcceptanceCaseSource,
  type ReviewedCaseList,
} from '@shared/utils/acceptanceCaseReview';
import type { InfraCardRulePatch } from '@shared/utils/infraAlerts';
import type { SignalListQuery } from '@shared/hooks/useSignalList';
import type { SignalList, SignalOwnerList } from '@shared/utils/signals';
import type { LandingWaitRuns } from '@shared/utils/finalizeTimeline';
import type { ProductionEnvironmentResponse } from '../../../shared/utils/productionEnvironment';
import type { ProductionHealthWire } from '../../../shared/utils/productionHealth';
import type { ProductionDomainResponse } from '../../../shared/utils/productionDomain';
import type {
  BillingConnectionResponse,
  ConnectStripeInput,
  StripeMode,
} from '../../../shared/utils/billingConnection';
import type { BillingPlansResponse, PlanCommand } from '../../../shared/utils/billingPlans';
import type { ProductionEmailResponse } from '../../../shared/utils/productionEmail';
import type {
  RunningEnvironmentKind,
  RunningEnvironmentsWire,
} from '../../../shared/utils/runningEnvironments';
import type {
  SlackConnectionWire,
  SlackConversationWire,
  SlackDraftWire,
  SlackMessageView,
  SlackMessageWire,
} from '@shared/utils/slackInbox';
import { saveProjectSettings } from '../../../shared/utils/settingsScopes';
import type { GithubDevicePollResponse, GithubDeviceStart } from '@shared/utils/githubDeviceFlow';
import type { ChromeConnectStateWire } from '@shared/utils/chromeConnect';
import type { SectionRunner } from '@shared/utils/sessionRunSections';
import type {
  ForwardCardCancel,
  OrchestrateLaunchSnapshot,
} from '@shared/utils/orchestrateLaunchClient';
import type { OnDemandReviewBranches, OnDemandReviewSummary } from '@shared/utils/onDemandReview';
import type { OutcomeGroupBy, OutcomesResponse } from '@shared/utils/outcomes';
import type {
  PipelineBucket,
  PipelineItems,
  PipelineMetrics,
  PipelineStatsWithMetrics,
} from '@shared/utils/pipelineMetrics';
import {
  pipelineItemsQuery,
  pipelineStatsQuery,
  type PipelineItemsTarget,
} from '@shared/utils/pipelineFigures';
import type { QualityStatsResponse } from '@shared/utils/qualityStats';
import type {
  CreateReminderBody,
  ReminderStatus,
  ReminderWire,
  UpdateReminderBody,
} from '@shared/utils/reminders';
import type { ChatDigestSaveRequest } from '@shared/utils/chatDigest';
import type { QaEnvironmentInput, QaEnvironmentWire } from '@shared/utils/qaEnvironments';
import type { QaHistoryQuery } from '@shared/hooks/useQaHistory';
import type { QaReport } from '@shared/utils/qaReport';
import type { QaRunVideo } from '@shared/utils/qaRunVideo';
import type {
  QaHistoryDetail,
  QaHistoryEntry,
  QaHistoryLink,
  QaHistoryPage,
} from '@shared/utils/qaHistory';
import type { FinalizeQaSetupWire } from '@shared/utils/finalizeQa';
import type { QaReadinessCheck, QaReadinessState } from '@shared/utils/qaReadiness';
import type { QaSetupLink, QaSetupOffer, QaSetupState } from '@shared/utils/qaSetup';
import type { FinalizeQaRoundResponse } from '@shared/utils/finalizeQaProgress';
import type { FeatureEntry, FeatureMapResponse } from '@shared/utils/featureMap';
import type {
  PersonalRule,
  PersonalRuleInput,
  PersonalRulesResponse,
  ProjectRuleResponse,
  ProjectRulesResponse,
  RuleMatchResponse,
} from '@shared/utils/projectRules';
import { getApiBaseUrl, getAuthHeaders } from './config';
import { buildNotesListUrl, buildNoteUrl } from './notesUrl';
import { uploadFile as uploadFileImpl } from './uploadFile';
import { transcribeAudio as transcribeAudioImpl } from './transcribeAudio';
import { getToken as getJwt, clearToken, notifyDeadSession, tokenBelongsTo } from './auth';
import { normalizeSessionMessagesResponse } from '@shared/utils/sessionMessagesResponse';
import { isDeadSessionResponse } from '@shared/utils/authErrorCodes';
import type { SessionContextUsage } from '@shared/utils/contextUsage';
import type { InboxNotification } from '@shared/utils/notificationInbox';
import type { BrowserDomainPolicy, BrowserProfileWire } from '@shared/utils/browserProfiles';
import type {
  ApprovalDecision,
  ApprovalRuleWire,
  ApprovalWire,
  CommandApprovalRuleWire,
} from '@shared/utils/approvals';
/** A machine error code (`no_pushable_commits`) rather than human copy. */
const ERROR_CODE_RE = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;
/**
 * Error text for a failed response, as surfaced in toasts. Mirrors the web
 * client: routes that pair a machine `error` code with a human `message` get
 * the message, since "400: no_pushable_commits" tells an operator nothing.
 */

/** Review with another engine: start Finalize again with this engine for its machine review. */
export interface FinalizeStartBody {
  reviewerEngine?: string;
  rememberReviewerEngine?: boolean;
}

export type NotificationChannelKey = 'in_app' | 'desktop' | 'push';
export interface NotificationPreferencesWire {
  channels: NotificationChannelKey[];
  sections: { id: string; label: string; categories: string[] }[];
  categories: ({ category: string; isDefault: boolean } & Record<
    NotificationChannelKey,
    boolean
  >)[];
}
export type NotificationPreferencesPatch = Record<
  string,
  Partial<Record<NotificationChannelKey, boolean>>
>;
export function errorDetail(body: any, status: number) {
  const code = typeof body?.error === 'string' ? body.error.trim() : '';
  const message = typeof body?.message === 'string' ? body.message.trim() : '';
  const preferred = code && !ERROR_CODE_RE.test(code) ? code : message || code;
  const detail = preferred || (body ? JSON.stringify(body) : '');
  return detail ? `${status}: ${detail}` : `API error: ${status}`;
}
async function fetchJSON(url: any, options: any = {}) {
  const base = getApiBaseUrl();
  if (!base) throw new Error('No server configured');
  const authHeaders = getAuthHeaders();
  const sentToken = getJwt();
  const res = await fetch(`${base}${url}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...authHeaders, ...(options.headers || {}) },
  });
  if (!res.ok) {
    // Parse the error body once (it can only be read a single time) so
    // both the dead-session check and the thrown detail can use it.
    let errBody: any = null;
    try {
      errBody = await res.json();
    } catch {
      /* response wasn't JSON */
    }
    // Only responses the server tagged as a dead session drop the token,
    // so the next bootstrap surfaces the login screen. We don't
    // force-reload here (no `window.location.reload` on RN); the
    // app-level gate re-renders when `needsAuth` flips on the next
    // `getAuthStatus` probe. Untagged 401s (an upstream integration the
    // caller hasn't connected) and ordinary permission 403s are left
    // alone — neither means the cached credentials are bad.
    const deadSession = isDeadSessionResponse(res.status, errBody?.code);
    // A 401 from the server we just left must not wipe the login we just
    // restored for the server we switched to.
    // Only the token this request carried is cleared: a login activated while
    // it was in flight stays signed in and keeps the gate down.
    if (deadSession && sentToken && tokenBelongsTo(base)) {
      const cleared = await clearToken(sentToken).catch(() => false);
      if (cleared) notifyDeadSession();
    }
    // Keep the HTTP status and the server's machine-readable code on the
    // error (web parity) so callers can branch without parsing the message.
    const error = new Error(errorDetail(errBody, res.status)) as Error & {
      status?: number;
      code?: string;
      body?: unknown;
    };
    error.status = res.status;
    error.body = errBody;
    if (typeof errBody?.code === 'string') error.code = errBody.code;
    throw error;
  }
  return res.json();
}
/**
 * Query string for the infra read routes. Mirrors `infraQuery` in
 * client/src/utils/api.ts.
 *
 * Empty and nullish values are dropped rather than sent blank: the server treats
 * `?service=` as a filter for a service literally named the empty string, so a
 * cleared chip would return nothing instead of everything. `0` is kept — it is a
 * meaningful `seenSince` ("everything ever described"), not an absent filter.
 */
export function infraQuery(params: Record<string, any>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    search.set(key, String(value));
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

/** `?account=` suffix for the Google proxies; empty for the default account. */
function googleAccountQuery(account?: string | null): string {
  return account ? `?account=${encodeURIComponent(account)}` : '';
}

export const api = {
  // Agents & Sessions
  getAgents: () => fetchJSON('/agents'),
  getSessions: (agentId: any) => fetchJSON(`/agents/${agentId}/sessions`),
  getSession: (sessionId: any) => fetchJSON(`/sessions/${sessionId}`),
  // Start epic card: planning off and the linked epic starts in this session.
  startSessionEpic: (sessionId: string) =>
    fetchJSON(`/sessions/${sessionId}/start-epic`, { method: 'POST', body: JSON.stringify({}) }),
  getSessionContextUsage: (sessionId: string): Promise<SessionContextUsage> =>
    fetchJSON(`/sessions/${sessionId}/context-usage`),
  // SideBar: one side conversation per session on a hidden Consult-mode fork.
  getSessionSidebar: (sessionId: string): Promise<{ session: any | null; running?: boolean }> =>
    fetchJSON(`/sessions/${sessionId}/sidebar`),
  openSessionSidebar: (
    sessionId: string,
    content?: string,
  ): Promise<{ session: any; forked: boolean; closedSessionIds: string[] }> =>
    fetchJSON(`/sessions/${sessionId}/sidebar`, {
      method: 'POST',
      body: JSON.stringify(content ? { content } : {}),
    }),
  closeSessionSidebar: (sessionId: string) =>
    fetchJSON(`/sessions/${sessionId}/sidebar`, { method: 'DELETE' }),
  listSessionPollers: (sessionId: string) => fetchJSON(`/sessions/${sessionId}/pollers`),
  startSessionPoller: (sessionId: string, body: Record<string, unknown>) =>
    fetchJSON(`/sessions/${sessionId}/pollers`, { method: 'POST', body: JSON.stringify(body) }),
  stopSessionPoller: (sessionId: string, id: string) =>
    fetchJSON(`/sessions/${sessionId}/pollers/${encodeURIComponent(id)}/stop`, { method: 'POST' }),
  resumeSessionPoller: (sessionId: string, id: string) =>
    fetchJSON(`/sessions/${sessionId}/pollers/${encodeURIComponent(id)}/resume`, {
      method: 'POST',
    }),
  getSessionCredentialRequest: (sessionId: any, requestId: any) =>
    fetchJSON(`/sessions/${sessionId}/credential-requests/${encodeURIComponent(requestId)}`),
  submitSessionCredentialRequest: (sessionId: any, requestId: any, body: any) =>
    fetchJSON(`/sessions/${sessionId}/credential-requests/${encodeURIComponent(requestId)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  getSpawnedSessions: (sessionId: string) =>
    fetchJSON(`/sessions/${encodeURIComponent(sessionId)}/spawned`),
  getOrchestrateLaunch: (sessionId: string): Promise<OrchestrateLaunchSnapshot> =>
    fetchJSON(`/sessions/${encodeURIComponent(sessionId)}/orchestrate-launch`),
  putOrchestrateLaunch: (
    sessionId: string,
    patch: { mode?: string; autoStart?: boolean },
  ): Promise<{ settings?: OrchestrateLaunchSnapshot['settings'] }> =>
    fetchJSON(`/sessions/${encodeURIComponent(sessionId)}/orchestrate-launch`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  cancelOrchestrateAutoStart: (sessionId: string, card: ForwardCardCancel) =>
    fetchJSON(`/sessions/${encodeURIComponent(sessionId)}/orchestrate-launch/cancel`, {
      method: 'POST',
      body: JSON.stringify(card),
    }),
  dispatchSession: (
    projectId: string,
    body: {
      prompt: string;
      agentId?: string;
      name?: string;
      mode?: string;
      /** The person picked `mode` on the card (an epic worker otherwise takes the epic's level). */
      modeChosen?: boolean;
      /** One session per key for this user, across tabs and devices. */
      idempotencyKey?: string;
    },
    opts?: { parentSessionId?: string | null },
  ): Promise<{
    sessionId: string;
    agentId: string;
    projectId: string;
    name: string;
    /** The mode the session started with; a repeat reports the first start's. */
    mode?: string;
    skippedSkills: string[];
    ref: string;
  }> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/sessions/dispatch`, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: opts?.parentSessionId
        ? { 'X-Agent-Hub-Session-Id': opts.parentSessionId }
        : undefined,
    }),
  createSession: (agentId: any, name: any, options: any = {}) =>
    fetchJSON(`/agents/${agentId}/sessions`, {
      method: 'POST',
      body: JSON.stringify({
        name,
        ...(options.consultMode
          ? { session_mode: 'consult' }
          : options.buildMode
            ? { session_mode: 'chat' }
            : {}),
        ...(options.seedMessage ? { seedMessage: options.seedMessage } : {}),
        ...(options.seedMessage && options.autoStart ? { autoStart: true } : {}),
        ...(options.simpleChat ? { simpleChat: true } : {}),
        ...(options.runner ? { runner: options.runner } : {}),
      }),
    }),
  // With `limit` or `before` this is the keyset page (newest first, older
  // pages via `before` = oldest loaded id), same as the web client. Without
  // either it is the whole transcript.
  getMessages: async (sessionId: any, opts: { limit?: number; before?: string | number } = {}) => {
    const params = new URLSearchParams();
    if (opts.limit != null) params.set('limit', String(opts.limit));
    // An unknown cursor (deleted since it loaded) is a 404 `cursor_not_found`,
    // not an empty page that would read as the start of history.
    if (opts.before != null) {
      params.set('before', String(opts.before));
      params.set('strictCursor', '1');
    }
    if (opts.limit != null || opts.before != null) params.set('paginated', '1');
    const qs = params.toString();
    const data = await fetchJSON(`/sessions/${sessionId}/messages${qs ? `?${qs}` : ''}`);
    return normalizeSessionMessagesResponse(data).messages;
  },
  // Kick off an AI summary of the session transcript. The server spawns a
  // short-lived CLI invocation so this can take a while — callers should
  // surface a loading state. Returns `{ summary: string }`.
  summarizeSession: (sessionId: any) =>
    fetchJSON(`/sessions/${sessionId}/summarize`, { method: 'POST' }),
  // Skill Builder Phase 4 — spawn the coach to extract a skill from this
  // session's transcript. Returns `{ sessionId, agentId, session }`.
  extractSkillFromSession: (sessionId: any) =>
    fetchJSON(`/sessions/${sessionId}/extract-skill`, { method: 'POST' }),
  deleteSession: (sessionId: any) => fetchJSON(`/sessions/${sessionId}`, { method: 'DELETE' }),
  // The epic this session manages and the workers archiving it would stop.
  getEpicCloseImpact: (sessionId: any) => fetchJSON(`/sessions/${sessionId}/epic-close-impact`),
  getBulkEpicCloseImpact: (agentId: any, scope: 'all' | 'pushed' | 'merged') =>
    fetchJSON(`/agents/${agentId}/sessions/epic-close-impact?scope=${scope}`),
  // Soft-delete recovery — rows within the 7-day window, newest first.
  getArchivedSessions: (agentId: any) => fetchJSON(`/agents/${agentId}/archived-sessions`),
  restoreSession: (sessionId: any) =>
    fetchJSON(`/sessions/${sessionId}/restore`, { method: 'POST' }),
  clearAllSessions: (agentId: any) =>
    fetchJSON(`/agents/${agentId}/sessions`, { method: 'DELETE' }),
  // Bulk-clear companions of the sidebar's "Clear pushed" / trash actions.
  // `clearMergedSessions` archives sessions whose work has merged.
  clearPushedSessions: (agentId: any) =>
    fetchJSON(`/agents/${agentId}/sessions/pushed`, { method: 'DELETE' }),
  clearMergedSessions: (agentId: any) =>
    fetchJSON(`/agents/${agentId}/sessions/merged`, { method: 'DELETE' }),
  renameSession: (sessionId: any, name: any) =>
    fetchJSON(`/sessions/${sessionId}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    }),
  setSessionPinned: (sessionId: string, pinned: boolean) =>
    fetchJSON(`/sessions/${sessionId}`, {
      method: 'PATCH',
      body: JSON.stringify({ pinned }),
    }),
  getSessionDetail: (sessionId: any) => fetchJSON(`/sessions/${sessionId}`),
  getSessionFolders: (agentId: string) =>
    fetchJSON(`/agents/${encodeURIComponent(agentId)}/session-folders`),
  createSessionFolder: (agentId: string, name: string) =>
    fetchJSON(`/agents/${encodeURIComponent(agentId)}/session-folders`, {
      method: 'POST',
      body: JSON.stringify({ name }),
    }),
  renameSessionFolder: (folderId: string, name: string) =>
    fetchJSON(`/session-folders/${encodeURIComponent(folderId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    }),
  deleteSessionFolder: (folderId: string) =>
    fetchJSON(`/session-folders/${encodeURIComponent(folderId)}`, { method: 'DELETE' }),
  setSessionFolder: (sessionId: string, folderId: string | null) =>
    fetchJSON(`/sessions/${sessionId}/folder`, {
      method: 'PUT',
      body: JSON.stringify({ folderId }),
    }),
  updateSession: (sessionId: any, data: any) =>
    fetchJSON(`/sessions/${sessionId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  getAcceptanceCases: (source: AcceptanceCaseSource): Promise<ReviewedCaseList> =>
    fetchJSON(acceptanceCasesPath(source)),
  putAcceptanceCases: (
    source: AcceptanceCaseSource,
    body: { cases: AcceptanceCaseEdit[]; expectedRevision: number },
  ): Promise<ReviewedCaseList> =>
    fetchJSON(acceptanceCasesPath(source), { method: 'PUT', body: JSON.stringify(body) }),
  approveAcceptanceCases: (
    source: AcceptanceCaseSource,
    body: { expectedRevision: number },
  ): Promise<ReviewedCaseList> =>
    fetchJSON(`${acceptanceCasesPath(source)}/approve`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  markAcceptanceCasesNotNeeded: (
    source: AcceptanceCaseSource,
    body: { reason?: string; expectedRevision: number },
  ): Promise<ReviewedCaseList> =>
    fetchJSON(`${acceptanceCasesPath(source)}/not-needed`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  /** 404 on a Hub that cannot draft cases. */
  draftAcceptanceCases: (
    source: AcceptanceCaseSource,
    body: { replaceApproved?: boolean; expectedRevision: number },
  ): Promise<ReviewedCaseList> =>
    fetchJSON(`${acceptanceCasesPath(source)}/draft`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getCardEscapedDefects: (projectId: string, cardId: string): Promise<CardEscapedDefects> =>
    fetchJSON(escapedDefectsPath(projectId, cardId)),
  confirmEscapedDefect: (
    projectId: string,
    cardId: string,
    linkId: string,
  ): Promise<EscapedDefectLink> =>
    fetchJSON(`${escapedDefectsPath(projectId, cardId)}/${linkId}/confirm`, { method: 'POST' }),
  changeEscapedDefectCause: (
    projectId: string,
    cardId: string,
    linkId: string,
    causeCardId: string,
  ): Promise<EscapedDefectLink> =>
    fetchJSON(`${escapedDefectsPath(projectId, cardId)}/${linkId}/cause`, {
      method: 'PUT',
      body: JSON.stringify({ causeCardId }),
    }),
  addProposedDefectCase: (
    projectId: string,
    cardId: string,
    linkId: string,
  ): Promise<CardEscapedDefects> =>
    fetchJSON(`${escapedDefectsPath(projectId, cardId)}/${linkId}/proposed-case`, {
      method: 'POST',
    }),
  dismissProposedDefectCase: (
    projectId: string,
    cardId: string,
    linkId: string,
  ): Promise<CardEscapedDefects> =>
    fetchJSON(`${escapedDefectsPath(projectId, cardId)}/${linkId}/proposed-case`, {
      method: 'DELETE',
    }),
  removeEscapedDefect: (
    projectId: string,
    cardId: string,
    linkId: string,
  ): Promise<EscapedDefectLink> =>
    fetchJSON(`${escapedDefectsPath(projectId, cardId)}/${linkId}`, { method: 'DELETE' }),
  setSessionEngine: (sessionId: any, engine: any) =>
    fetchJSON(`/sessions/${sessionId}/engine`, {
      method: 'PUT',
      body: JSON.stringify({ engine }),
    }),
  setSessionModel: (sessionId: any, model: any) =>
    fetchJSON(`/sessions/${sessionId}/model`, {
      method: 'PUT',
      body: JSON.stringify({ model }),
    }),
  // Session mode picker: 'chat' (normal build) or 'design' (loads the design
  // skill + produces HTML/CSS/JS artifacts in the worktree). The server rejects
  // 'design' for a worktree-less session (400 design_mode_requires_worktree).
  // Returns the updated, enriched session row.
  setSessionMode: (sessionId: any, mode: any) =>
    fetchJSON(`/sessions/${sessionId}/mode`, {
      method: 'PUT',
      body: JSON.stringify({ mode }),
    }),
  // List the design artifacts a design-mode session has produced in its
  // worktree `design/` dir. Returns `{ files: [{ path, size, mtime }] }`.
  // Mobile renders this flat list (no in-app iframe canvas) plus open-in-web.
  getSessionDesignFiles: (sessionId: any) => fetchJSON(`/sessions/${sessionId}/design-files`),
  // Session artifacts — documents the agent generated this session (PDFs,
  // scripts, reports…). Mirrors the web SessionArtifactsPane data flow.
  //   GET    /sessions/:id/artifacts               → { artifacts: [...] }
  //   GET    /sessions/:id/artifacts/:aid/content  → bytes (via artifactContent util)
  //   DELETE /sessions/:id/artifacts/:aid          → remove
  getSessionArtifacts: (sessionId: any) => fetchJSON(`/sessions/${sessionId}/artifacts`),
  deleteSessionArtifact: (sessionId: any, artifactId: any) =>
    fetchJSON(`/sessions/${sessionId}/artifacts/${artifactId}`, { method: 'DELETE' }),
  // `setSessionWorktree` was removed when Agent Hub locked to
  // worktree-only sessions. The legacy `PUT /sessions/:id/worktree`
  // endpoint no longer exists.
  // Toggle Ask Mode (read-only session). Server enforces this by spawning the
  // CLI with `--permission-mode plan` instead of `bypassPermissions`. Returns
  // the updated session row so callers can hydrate `ask_mode` in local state.
  setSessionAskMode: (sessionId: any, enabled: any) =>
    fetchJSON(`/sessions/${sessionId}/ask-mode`, {
      method: 'PUT',
      body: JSON.stringify({ enabled }),
    }),
  setSessionReasoningEffort: (sessionId: any, effort: any) =>
    fetchJSON(`/sessions/${sessionId}/reasoning-effort`, {
      method: 'PUT',
      body: JSON.stringify({ effort }),
    }),
  setSessionOrchestration: (sessionId: any, body: any) =>
    fetchJSON(`/sessions/${sessionId}/orchestration`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  // Forward the entire session transcript to a new session on another agent.
  // Mirrors the web client. Body: { targetAgentId, messageIds?, prompt?, autoStart? }
  // Returns { session, forwardedMessageId }.
  forwardSession: (
    sessionId: any,
    { targetAgentId, messageIds, prompt, autoStart, model, engine, targetUserId }: any = {},
  ) =>
    fetchJSON(`/sessions/${sessionId}/forward`, {
      method: 'POST',
      body: JSON.stringify({
        targetAgentId,
        ...(targetUserId ? { targetUserId } : {}),
        ...(messageIds ? { messageIds } : {}),
        ...(prompt ? { prompt } : {}),
        ...(autoStart != null ? { autoStart: !!autoStart } : {}),
        ...(model ? { model } : {}),
        ...(engine ? { engine } : {}),
      }),
    }),
  // Start a follow-up session from an existing one. Unlike forward, the target
  // agent defaults to the source session's own agent and the seed is the
  // Finalize summary rather than the whole transcript.
  // Body: { targetAgentId?, prompt?, autoStart? }. Returns { session, seededMessageId }.
  startFollowUpSession: (sessionId: any, { targetAgentId, prompt, autoStart }: any = {}) =>
    fetchJSON(`/sessions/${sessionId}/follow-up`, {
      method: 'POST',
      body: JSON.stringify({
        ...(targetAgentId ? { targetAgentId } : {}),
        ...(prompt ? { prompt } : {}),
        ...(autoStart != null ? { autoStart: !!autoStart } : {}),
      }),
    }),
  updateAgent: (agentId: any, data: any) =>
    fetchJSON(`/agents/${agentId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  createAgent: (data: any) =>
    fetchJSON('/agents', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  bulkSetAllAgentsEngine: ({ engine, model }: any) =>
    fetchJSON('/agents/bulk-engine', {
      method: 'POST',
      body: JSON.stringify({ engine, ...(model ? { model } : {}) }),
    }),
  deleteAgent: (agentId: any) => {
    const base = getApiBaseUrl();
    const authHeaders = getAuthHeaders();
    return fetch(`${base}/agents/${agentId}`, {
      method: 'DELETE',
      headers: { ...authHeaders } as Record<string, string>,
    }).then((res: any) => {
      if (!res.ok) throw new Error(`API error: ${res.status}`);
      return null;
    });
  },
  // Projects
  getProjects: () => fetchJSON('/projects'),
  getProject: (projectId: any) => fetchJSON(`/projects/${projectId}/settings`),
  createProject: (data: any) =>
    fetchJSON('/projects', { method: 'POST', body: JSON.stringify(data) }),
  cloneProject: (data: { url: string; targetDir?: string }) =>
    fetchJSON('/projects/clone', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  analyzeProject: (data: { cwd: string; engine?: string; model?: string }) =>
    fetchJSON('/projects/analyze', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  onboardProject: (data: Record<string, unknown>) =>
    fetchJSON('/projects/onboard', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  getGithubCliStatus: () => fetchJSON('/github/status'),
  detectGithubRepo: (cwd: string) =>
    fetchJSON('/github/detect-repo', {
      method: 'POST',
      body: JSON.stringify({ cwd }),
    }),
  testGithubConnection: (owner: string, repo: string) =>
    fetchJSON('/github/test-connection', {
      method: 'POST',
      body: JSON.stringify({ owner, repo }),
    }),
  suggestProjectSetup: (data: any) =>
    fetchJSON('/projects/provision/suggest', { method: 'POST', body: JSON.stringify(data) }),
  provisionProject: (data: any) =>
    fetchJSON('/projects/provision', { method: 'POST', body: JSON.stringify(data) }),
  getProductionDatabase: (projectId: string): Promise<ProductionDatabaseWire> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/production/database`),
  restoreProductionDatabase: (projectId: string, time: string): Promise<ProductionDatabaseWire> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/production/database/restores`, {
      method: 'POST',
      body: JSON.stringify({ time }),
    }),
  switchProductionDatabase: (projectId: string, id: string): Promise<ProductionDatabaseWire> =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/production/database/databases/${encodeURIComponent(id)}/use`,
      { method: 'POST' },
    ),
  deleteProductionDatabase: (projectId: string, id: string): Promise<ProductionDatabaseWire> =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/production/database/databases/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    ),
  changeProductionDatabasePassword: (projectId: string): Promise<ProductionDatabaseWire> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/production/database/password`, {
      method: 'POST',
    }),
  getProjectSetupStatus: (projectId: string): Promise<SetupStatusWire> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/setup-status`),
  // `path` is the `start.path` of a setup status row.
  startProjectSetup: (projectId: string, path: string, unattended: boolean) =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/${path}`, {
      method: 'POST',
      body: JSON.stringify(unattended ? { unattended: true } : {}),
    }),
  getProjectGoals: (projectId: string): Promise<ProjectGoalsWire> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/goals`),
  saveProjectGoals: (projectId: string, edit: GoalsEdit) =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/goals`, {
      method: 'PUT',
      body: JSON.stringify(edit),
    }),
  enterGoalValue: (projectId: string, measureId: string, value: number) =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/goals/measures/${encodeURIComponent(measureId)}/value`,
      { method: 'PUT', body: JSON.stringify({ value }) },
    ),
  getLaunchOptions: (): Promise<LaunchOptionsWire> => fetchJSON('/launch-options'),
  getLaunchRun: (projectId: string): Promise<LaunchRunWire> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/launch-run`),
  retryLaunchRun: (projectId: string): Promise<LaunchRunWire> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/launch-run/retry`, { method: 'POST' }),
  getProductOwner: (projectId: string): Promise<ProductOwnerWire> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/product-owner`),
  getProjectCosts: (projectId: string): Promise<ProjectCostsWire> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/costs`),
  /** The current UTC month, as the costs are. */
  getProjectRevenue: (projectId: string): Promise<ProjectRevenueWire> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/revenue`),
  getBillingEvents: (projectId: string): Promise<BillingEventsWire> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/billing-events`),
  saveBillingLevels: (projectId: string, levels: RateLevels): Promise<BillingEventsWire> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/billing-events/levels`, {
      method: 'PUT',
      body: JSON.stringify(levels),
    }),
  getProjectAcquisition: (
    projectId: string,
    period: { from: string; to: string },
  ): Promise<ProjectAcquisitionWire> =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/acquisition?${new URLSearchParams(period)}`,
    ),
  getOutreach: (projectId: string): Promise<OutreachWire> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/outreach/drafts`),
  getOutreachCounts: (projectId: string): Promise<OutreachCounts> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/outreach/waiting`),
  editOutreachDraft: (
    ...[projectId, draftId, edit]: Parameters<OutreachApi['editOutreachDraft']>
  ): Promise<OutreachWire> =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/outreach/drafts/${encodeURIComponent(draftId)}`,
      { method: 'PUT', body: JSON.stringify(edit) },
    ),
  approveOutreachDraft: (
    ...[projectId, draftId, body]: Parameters<OutreachApi['approveOutreachDraft']>
  ): Promise<OutreachWire> =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/outreach/drafts/${encodeURIComponent(draftId)}/approve`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  declineOutreachDraft: (
    ...[projectId, draftId, body]: Parameters<OutreachApi['declineOutreachDraft']>
  ): Promise<OutreachWire> =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/outreach/drafts/${encodeURIComponent(draftId)}/decline`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  markOutreachDraftSent: (
    ...[projectId, draftId, body]: Parameters<OutreachApi['markOutreachDraftSent']>
  ): Promise<OutreachWire> =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/outreach/drafts/${encodeURIComponent(draftId)}/sent`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  saveOutreachSettings: (
    ...[projectId, patch]: Parameters<OutreachApi['saveOutreachSettings']>
  ): Promise<OutreachWire> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/outreach/settings`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  getEvidenceLog: (
    projectId: string,
    query: { from: string; to: string },
  ): Promise<EvidenceLogWire> =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/evidence-log?${new URLSearchParams(query)}`,
    ),
  saveEvidenceRetention: (projectId: string, retentionDays: number) =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/evidence-log/retention`, {
      method: 'PUT',
      body: JSON.stringify({ retentionDays }),
    }),
  /** Under the API base, for a download. */
  evidenceExportPath: (
    projectId: string,
    query: { from: string; to: string },
    format: EvidenceFormat,
  ): string =>
    `/projects/${encodeURIComponent(projectId)}/evidence-log/export?from=${query.from}&to=${query.to}&format=${format}`,
  getOperationsReports: (projectId: string): Promise<OperationsReportsWire> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/operations-reports`),
  getOperationsReport: (projectId: string, reportId: string): Promise<OperationsReportWire> =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/operations-reports/${encodeURIComponent(reportId)}`,
    ),
  saveOperationsReportSchedule: (
    projectId: string,
    schedule: ReportSchedule,
  ): Promise<OperationsReportsWire> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/operations-reports/schedule`, {
      method: 'PUT',
      body: JSON.stringify(schedule),
    }),
  getProjectAutonomy: (projectId: string) =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/autonomy`),
  getProductionApp: (projectId: string): Promise<ProductionEnvironmentResponse> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/production`),
  getProductionAppLogs: (projectId: string): Promise<{ logs: string | null }> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/production/logs`),
  getProductionHealth: (projectId: string): Promise<ProductionHealthWire> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/production/health`),
  getProductionDomain: (projectId: string): Promise<ProductionDomainResponse> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/production/domain`),
  setProductionDomain: (projectId: string, hostname: string): Promise<ProductionDomainResponse> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/production/domain`, {
      method: 'PUT',
      body: JSON.stringify({ hostname }),
    }),
  removeProductionDomain: (
    projectId: string,
    hostname: string,
  ): Promise<ProductionDomainResponse> =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/production/domain/${encodeURIComponent(hostname)}`,
      { method: 'DELETE' },
    ),
  checkProductionDomain: (projectId: string): Promise<ProductionDomainResponse> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/production/domain/check`, {
      method: 'POST',
    }),
  getBillingConnection: (projectId: string): Promise<BillingConnectionResponse> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/billing/connection`),
  connectStripe: (
    projectId: string,
    mode: StripeMode,
    input: ConnectStripeInput,
  ): Promise<BillingConnectionResponse> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/billing/connection/${mode}`, {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  saveStripeWebhookSecret: (
    projectId: string,
    mode: StripeMode,
    secret: string | null,
  ): Promise<BillingConnectionResponse> =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/billing/connection/${mode}/webhook-secret`,
      { method: 'PUT', body: JSON.stringify({ secret }) },
    ),
  disconnectStripe: (projectId: string, mode: StripeMode): Promise<BillingConnectionResponse> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/billing/connection/${mode}`, {
      method: 'DELETE',
    }),
  checkBillingConnection: (projectId: string): Promise<BillingConnectionResponse> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/billing/connection/check`, {
      method: 'POST',
    }),
  getBillingPlans: (projectId: string): Promise<BillingPlansResponse> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/billing/plans`),
  changeBillingPlans: (projectId: string, command: PlanCommand): Promise<BillingPlansResponse> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/billing/plans`, {
      method: 'PUT',
      body: JSON.stringify(command),
    }),
  getProductionEmail: (projectId: string): Promise<ProductionEmailResponse> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/production/email`),
  answerAnnouncement: (
    projectId: string,
    announcementId: string,
    allow: boolean,
  ): Promise<ProductionEmailResponse> =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/production/email/announcements/${encodeURIComponent(announcementId)}/answer`,
      { method: 'POST', body: JSON.stringify({ allow }) },
    ),
  resumeAnnouncements: (projectId: string): Promise<ProductionEmailResponse> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/production/email/announcements/resume`, {
      method: 'POST',
    }),
  startProductionApp: (
    projectId: string,
    version: 'latest' | 'last',
  ): Promise<ProductionEnvironmentResponse> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/production/start`, {
      method: 'POST',
      body: JSON.stringify({ version }),
    }),
  stopProductionApp: (projectId: string): Promise<ProductionEnvironmentResponse> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/production/stop`, { method: 'POST' }),
  getProjectAlwaysAsk: (projectId: string) =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/autonomy/always-ask`),
  pauseProject: (projectId: string, reason?: string) =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/autonomy/pause`, {
      method: 'POST',
      body: JSON.stringify(reason ? { reason } : {}),
    }),
  resumeProject: (projectId: string) =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/autonomy/resume`, { method: 'POST' }),
  takeOverProject: (projectId: string) =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/autonomy/take-over`, { method: 'POST' }),
  updateProject: (projectId: string, data: Record<string, unknown>) =>
    saveProjectSettings(projectId, data, (path, body) =>
      fetchJSON(path, { method: 'PATCH', body: JSON.stringify(body) }),
    ),
  reorderProjects: (projectIds: string[]) =>
    fetchJSON('/projects/order', {
      method: 'PUT',
      body: JSON.stringify({ projectIds }),
    }),
  runBackgroundAgent: (projectId: string, agentId: string) =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/background-agents/${encodeURIComponent(agentId)}/run`,
      { method: 'POST' },
    ),
  getBackgroundAgentLastRun: (projectId: string, agentId: string) =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/background-agents/${encodeURIComponent(agentId)}/last-run`,
    ),
  // Per-project email/deployment logo override (web parity).
  getProjectEmailLogo: (projectId: string) => fetchJSON(`/projects/${projectId}/email-logo`),
  updateProjectEmailLogo: (projectId: string, dataUrl: string) =>
    fetchJSON(`/projects/${projectId}/email-logo`, {
      method: 'PUT',
      body: JSON.stringify({ dataUrl }),
    }),
  deleteProjectEmailLogo: (projectId: string) =>
    fetchJSON(`/projects/${projectId}/email-logo`, { method: 'DELETE' }),
  getReleaseEmailPreview: (
    projectId: string,
  ): Promise<{ html: string; subject: string; usingProjectLogo: boolean }> =>
    fetchJSON(`/projects/${projectId}/release-email-preview`),
  // Per-user, project-scoped settings (e.g. default Finalize automation level).
  getProjectUserSettings: (projectId: any) => fetchJSON(`/projects/${projectId}/user-settings`),
  updateProjectUserSettings: (projectId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/user-settings`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  getReleaseNotificationSettings: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/release-notification-settings`),
  updateReleaseNotificationSettings: (projectId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/release-notification-settings`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  resetReleaseNotificationSettings: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/release-notification-settings/reset`, {
      method: 'POST',
    }),
  listReleaseDigestRecipients: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/release-notification-settings/recipients`),
  addReleaseDigestRecipient: (projectId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/release-notification-settings/recipients`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateReleaseDigestRecipient: (projectId: any, recipientId: any, data: any) =>
    fetchJSON(
      `/projects/${projectId}/release-notification-settings/recipients/${encodeURIComponent(recipientId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(data),
      },
    ),
  removeReleaseDigestRecipient: (projectId: any, recipientId: any) =>
    fetchJSON(
      `/projects/${projectId}/release-notification-settings/recipients/${encodeURIComponent(recipientId)}`,
      {
        method: 'DELETE',
      },
    ),
  getProjectBranches: (projectId: any) => fetchJSON(`/projects/${projectId}/branches`),
  createProjectBranch: (projectId: any, name: string) =>
    fetchJSON(`/projects/${projectId}/branches`, {
      method: 'POST',
      body: JSON.stringify({ name }),
    }),
  getSessionGitBranch: (sessionId: any) =>
    fetchJSON(`/sessions/${encodeURIComponent(sessionId)}/git-branch`),
  setSessionWorktreeBranch: (sessionId: any, branch: string | null) =>
    fetchJSON(`/sessions/${encodeURIComponent(sessionId)}/worktree-branch`, {
      method: 'PUT',
      body: JSON.stringify({ branch }),
    }),
  deleteProject: (projectId: any) =>
    fetch(`${getApiBaseUrl()}/projects/${projectId}`, {
      method: 'DELETE',
      headers: { ...getAuthHeaders() } as Record<string, string> as Record<string, string>,
    }).then((res: any) => {
      if (!res.ok) throw new Error(`API error: ${res.status}`);
      return null;
    }),
  // Agent Hub-hosted git (gitHost: 'agenthub')
  getGitHostBranches: (projectId: any) => fetchJSON(`/projects/${projectId}/git-host/branches`),
  getGitHostCommits: (projectId: any, { branch, limit = 50 }: any = {}) => {
    const params = new URLSearchParams();
    if (branch) params.set('branch', branch);
    params.set('limit', String(limit));
    return fetchJSON(`/projects/${projectId}/git-host/commits?${params}`);
  },
  getGitHostCommitDetail: (projectId: any, sha: any) =>
    fetchJSON(`/projects/${projectId}/git-host/commits/${encodeURIComponent(sha)}`),
  getGitHostMirror: (projectId: any) => fetchJSON(`/projects/${projectId}/git-host/mirror`),
  getProjectAwsProfiles: (projectId: any) => fetchJSON(`/projects/${projectId}/aws-profiles`),
  getProjectAwsSsoStatus: (projectId: any, profile: any) =>
    fetchJSON(`/projects/${projectId}/aws-sso/status?profile=${encodeURIComponent(profile)}`),
  startProjectAwsSsoLogin: (projectId: any, profile: any) =>
    fetchJSON(`/projects/${projectId}/aws-sso/login`, {
      method: 'POST',
      body: JSON.stringify({ profile }),
    }),
  // AI-assisted Dev Server (prEnv.devServer) setup wizard
  getDevServerSetupDraft: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/dev-server/setup-draft`),
  startDevServerWizard: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/dev-server/setup-wizard`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  completeDevServerWizard: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/dev-server/wizard-complete`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  getRumSetupDraft: (projectId: any) => fetchJSON(`/projects/${projectId}/rum/setup-draft`),
  startRumWizard: (projectId: any, { maskAllText = false }: any = {}) =>
    fetchJSON(`/projects/${projectId}/rum/setup-wizard`, {
      method: 'POST',
      body: JSON.stringify({ maskAllText: !!maskAllText }),
    }),
  getRumClients: (projectId: any) => fetchJSON(`/projects/${projectId}/rum/clients`),
  createRumClient: (projectId: any, name: any) =>
    fetchJSON(`/projects/${projectId}/rum/clients`, {
      method: 'POST',
      body: JSON.stringify({ name }),
    }),
  // AI logs setup wizard
  getLogsSetupDraft: (projectId: any) => fetchJSON(`/projects/${projectId}/logs/setup-draft`),
  startLogsWizard: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/logs/setup-wizard`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  // Infrastructure (AWS monitoring) — mirrors client/src/utils/api.ts
  // Read surface for the Resources, Metrics and Alerts tabs, plus the alert
  // status write. Polled on an interval; there is no metric WebSocket
  // (decision INFRA-UI). All Admin-gated server-side.
  getInfraMetricPacks: (projectId: any) => fetchJSON(`/projects/${projectId}/infra/metric-packs`),
  getInfraScopes: (projectId: any) => fetchJSON(`/projects/${projectId}/infra/scopes`),
  // Cached AWS spend for the Overview tab. This read never calls AWS: the
  // server answers from a table a cron fills at most three times a day,
  // because `GetCostAndUsage` bills $0.01 per paginated request with no free
  // tier and a read-through cache would charge a cent per screen open.
  getInfraSpend: (projectId: any, params: Record<string, any> = {}) =>
    fetchJSON(`/projects/${projectId}/infra/spend${infraQuery(params)}`),
  getInfraQuotas: (projectId: any, params: Record<string, any> = {}) =>
    fetchJSON(`/projects/${projectId}/infra/quotas${infraQuery(params)}`),
  // AWS Health event timeline for the Overview tab. Ingest-only: the Hub never
  // calls AWS on this path, it reads what an operator-owned EventBridge rule
  // pushed at `/api/infra/health/ingest`. `ingestConfigured` is what lets the
  // timeline tell "the rule was never wired up" apart from "genuinely quiet".
  getInfraHealthEvents: (projectId: any, params: Record<string, any> = {}) =>
    fetchJSON(`/projects/${projectId}/infra/health-events${infraQuery(params)}`),
  // Non-secret metadata about the ingest credential, plus the exact ingest
  // path and EventBridge pattern the operator pastes into their own account.
  getInfraHealthIngest: (projectId: any) => fetchJSON(`/projects/${projectId}/infra/health-ingest`),
  // Mints (or rotates) the ingest credential. This is the ONLY response that
  // ever carries the plaintext token — it cannot be read back afterwards, so a
  // caller that drops it has to rotate.
  createInfraHealthIngestToken: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/infra/health-ingest`, { method: 'POST' }),
  revokeInfraHealthIngestToken: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/infra/health-ingest`, { method: 'DELETE' }),
  // Opts the project in or out of the billed Cost Explorer poll. Returns the
  // same spend body, so the screen repaints from the response.
  updateInfraSpendConfig: (projectId: any, data: { enabled: boolean }) =>
    fetchJSON(`/projects/${projectId}/infra/spend/config`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  // Live reachability probe for the designated monitoring profile. Issues one
  // `DescribeAlarms` against AWS, so call it when the view opens — never on a
  // poll timer (the constraint documented on `probeProjectMonitoringAccess`).
  getInfraMonitoringStatus: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/infra/monitoring-status`),
  listInfraResources: (projectId: any, params: Record<string, any> = {}) =>
    fetchJSON(`/projects/${projectId}/infra/resources${infraQuery(params)}`),
  listInfraMetricSeries: (projectId: any, resourceKey: any) =>
    fetchJSON(`/projects/${projectId}/infra/metric-series${infraQuery({ resource: resourceKey })}`),
  getInfraMetricRange: (projectId: any, params: Record<string, any>) =>
    fetchJSON(`/projects/${projectId}/infra/metrics${infraQuery(params)}`),
  listInfraAlertRules: (projectId: any, params: Record<string, any> = {}) =>
    fetchJSON(`/projects/${projectId}/infra/alert-rules${infraQuery(params)}`),
  updateInfraAlertRule: (projectId: string, ruleId: string, patch: InfraCardRulePatch) =>
    fetchJSON(`/projects/${projectId}/infra/alert-rules/${encodeURIComponent(ruleId)}`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  listInfraAlerts: (projectId: any, params: Record<string, any> = {}) =>
    fetchJSON(`/projects/${projectId}/infra/alerts${infraQuery(params)}`),
  getInfraAlert: (projectId: any, alertId: any) =>
    fetchJSON(`/projects/${projectId}/infra/alerts/${encodeURIComponent(alertId)}`),
  // `resolved` closes it out, `ignored` mutes it through recurrence, `open`
  // reopens it. There is no separate reopen verb.
  setInfraAlertStatus: (projectId: any, alertId: any, status: any) =>
    fetchJSON(`/projects/${projectId}/infra/alerts/${encodeURIComponent(alertId)}/status`, {
      method: 'PUT',
      body: JSON.stringify({ status }),
    }),
  // AI infrastructure setup wizard
  // Hub-side readiness only: which profiles exist and their types, whether a
  // monitoring profile is designated, whether scopes exist. Calls AWS zero
  // times (decision INFRA-WIZARD), so it is safe to fetch on screen open even
  // for a project whose only credentials are interactive SSO. `{ projectId, draft }`.
  getInfraSetupDraft: (projectId: any) => fetchJSON(`/projects/${projectId}/infra/setup-draft`),
  // Spawns the worktree-backed `[Infra Setup]` session that probes the account
  // read-only and proposes an allowlist. Returns `{ sessionId, agentId, draft }`.
  startInfraWizard: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/infra/setup-wizard`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  // Application log sources (write-only `ahlog_` ingest creds)
  // Mirrors client/src/utils/api.ts. List/create/rotate/revoke/delete sources;
  // create + rotate return the plaintext `token` exactly once.
  getLogSources: (projectId: any) => fetchJSON(`/projects/${projectId}/log-sources`),
  createLogSource: (projectId: any, body: any) =>
    fetchJSON(`/projects/${projectId}/log-sources`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  rotateLogSource: (projectId: any, sourceId: any) =>
    fetchJSON(`/projects/${projectId}/log-sources/${sourceId}/rotate`, { method: 'POST' }),
  revokeLogSource: (projectId: any, sourceId: any) =>
    fetchJSON(`/projects/${projectId}/log-sources/${sourceId}/revoke`, { method: 'POST' }),
  deleteLogSource: (projectId: any, sourceId: any) =>
    fetchJSON(`/projects/${projectId}/log-sources/${sourceId}`, { method: 'DELETE' }),
  getLogsMetrics: (projectId: any) => fetchJSON(`/projects/${projectId}/logs/metrics`),
  getLogSettings: (projectId: string): Promise<{ spikeThreshold: number }> =>
    fetchJSON(`/projects/${projectId}/logs/settings`),
  updateLogSettings: (projectId: string, settings: { spikeThreshold: number }) =>
    fetchJSON(`/projects/${projectId}/logs/settings`, {
      method: 'PATCH',
      body: JSON.stringify(settings),
    }),
  // Application log reads (LOG-QUERY) — mirrors client/src/utils/api.ts
  // Bounded, newest-first, cursor-paginated historical query. `params` is a
  // plain object of the query filters (severity, source, service, text, …).
  queryLogs: (projectId: any, params: Record<string, any> = {}) => {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value == null || value === '') continue;
      search.set(key, String(value));
    }
    const qs = search.toString();
    return fetchJSON(`/projects/${projectId}/logs${qs ? `?${qs}` : ''}`);
  },
  // Destructive "Clear logs" — purge every ingested record for the project.
  // Admin-gated server-side; resolves to `{ purged: <count> }`.
  clearLogs: (projectId: any) => fetchJSON(`/projects/${projectId}/logs`, { method: 'DELETE' }),
  // Grouped error issues (LOG-GROUP)
  listLogIssues: (projectId: any, params: Record<string, any> = {}) => {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value == null || value === '') continue;
      search.set(key, String(value));
    }
    const qs = search.toString();
    return fetchJSON(`/projects/${projectId}/logs/issues${qs ? `?${qs}` : ''}`);
  },
  getLogIssue: (projectId: any, issueId: any) =>
    fetchJSON(`/projects/${projectId}/logs/issues/${encodeURIComponent(issueId)}`),
  resolveLogIssue: (projectId: any, issueId: any) =>
    fetchJSON(`/projects/${projectId}/logs/issues/${encodeURIComponent(issueId)}/resolve`, {
      method: 'POST',
    }),
  ignoreLogIssue: (projectId: any, issueId: any) =>
    fetchJSON(`/projects/${projectId}/logs/issues/${encodeURIComponent(issueId)}/ignore`, {
      method: 'POST',
    }),
  reopenLogIssue: (projectId: any, issueId: any) =>
    fetchJSON(`/projects/${projectId}/logs/issues/${encodeURIComponent(issueId)}/reopen`, {
      method: 'POST',
    }),
  /** Batch triage — one transaction server-side; stale ids come back in `notFound`. */
  bulkSetLogIssueStatus: (
    projectId: any,
    issueIds: string[],
    status: 'open' | 'resolved' | 'ignored',
  ) =>
    fetchJSON(`/projects/${projectId}/logs/issues/bulk-status`, {
      method: 'POST',
      body: JSON.stringify({ issueIds, status }),
    }),
  analyzeLogIssue: (projectId: any, issueId: any, options: { startAnother?: boolean } = {}) =>
    fetchJSON(`/projects/${projectId}/logs/issues/${encodeURIComponent(issueId)}/analyze`, {
      method: 'POST',
      body: JSON.stringify({ startAnother: options.startAnother === true }),
    }),
  fixLogIssue: (projectId: any, issueId: any, options: { startAnother?: boolean } = {}) =>
    fetchJSON(`/projects/${projectId}/logs/issues/${encodeURIComponent(issueId)}/fix`, {
      method: 'POST',
      body: JSON.stringify({ startAnother: options.startAnother === true }),
    }),
  // Replays / RUM dashboard (mirrors client/src/utils/api.ts)
  // Segmented (continuous) session playback. The manifest lists every segment
  // for a client-minted session in playback order (chronological across views,
  // each view opening with a fresh full snapshot at index_in_view=0); the
  // session-grouped player stitches them into one continuous timeline. Both
  // reads are authenticated + per-session authorized server-side — a leaked /
  // cross-tenant session or segment id collapses to 404. Returns the
  // SessionSegmentManifest ({ sessionId, storageLayout, projectId, segmentCount,
  // durationMs, segments: [{ segmentId, viewId, indexInView, hasFullSnapshot,
  // startTs, endTs, eventCount, byteSize, eventsUrl }] }).
  getSessionSegments: (sessionId: any) =>
    fetchJSON(`/replays/sessions/${encodeURIComponent(sessionId)}/segments`),
  // One segment's decoded rrweb events, the player concatenates client-side.
  // Returns { sessionId, segmentId, viewId, indexInView, hasFullSnapshot,
  // events, eventCount }.
  getSessionSegmentEvents: (sessionId: any, segmentId: any) =>
    fetchJSON(
      `/replays/sessions/${encodeURIComponent(sessionId)}/segments/${encodeURIComponent(segmentId)}/events`,
    ),
  // Keep / un-Keep a segmented session for extended retention. Returns
  // { sessionId, retainedUntil, retentionFlaggedAt }.
  setSessionRetention: (sessionId: any, extend: boolean) =>
    fetchJSON(`/replays/sessions/${encodeURIComponent(sessionId)}/retention`, {
      method: 'POST',
      body: JSON.stringify({ extend }),
    }),
  // Monolithic capture metadata (defaultPageSize, eventCount, retainedUntil, …)
  // — advisory input to the in-app WebView player's progress line.
  getReplay: (replayId: any) => fetchJSON(`/replays/${encodeURIComponent(replayId)}`),
  // Flag / unflag a monolithic capture for extended retention (up to 15 months;
  // the clock starts now). Returns the updated metadata row (incl. retainedUntil).
  setReplayRetention: (replayId: any, extend: boolean) =>
    fetchJSON(`/replays/${encodeURIComponent(replayId)}/retention`, {
      method: 'POST',
      body: JSON.stringify({ extend }),
    }),
  // One page of a monolithic capture's decoded rrweb events; the WebView player
  // walks pages and concatenates them. Returns { events, total, hasMore, ... }.
  getReplayEvents: (replayId: any, offset: any = 0, limit?: any) => {
    const params = new URLSearchParams();
    if (offset) params.set('offset', String(offset));
    if (limit != null) params.set('limit', String(limit));
    const qs = params.toString();
    return fetchJSON(`/replays/${encodeURIComponent(replayId)}/events${qs ? `?${qs}` : ''}`);
  },
  // RUM Session Explorer (session-grain, Datadog-parity). Lists the
  // rum_sessions rollup with indexed facet filters; blank/undefined values are
  // omitted server-side. Returns { sessions, total, limit, offset, hasMore }.
  listRumSessions: (projectId: any, filters: any = {}) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(filters)) {
      if (value == null) continue;
      if (typeof value === 'string' && value.trim() === '') continue;
      params.set(key, String(value));
    }
    const qs = params.toString();
    return fetchJSON(`/projects/${projectId}/rum/sessions${qs ? `?${qs}` : ''}`);
  },
  // Capture-grain replays table (session_replays), each row enriched with its
  // linked support ticket. Returns { replays, total, limit, offset, hasMore,
  // filter, canViewOrphans }.
  listReplays: (projectId: any, { filter, kind, limit, offset }: any = {}) => {
    const params = new URLSearchParams();
    if (filter) params.set('filter', filter);
    if (kind && kind !== 'all') params.set('kind', kind);
    if (limit != null) params.set('limit', String(limit));
    if (offset) params.set('offset', String(offset));
    const qs = params.toString();
    return fetchJSON(`/projects/${projectId}/replays${qs ? `?${qs}` : ''}`);
  },
  // Attach a replay to a project support ticket (inverse of the ticket-first
  // flow). Returns { replay, ticket }. Forward-scaffolding — unused until the
  // mobile ticket picker is ported; the mobile Link action currently defers to
  // the web dashboard (see ReplaysScreen).
  linkReplayToTicket: (projectId: any, replayId: any, supportTicketId: any) =>
    fetchJSON(`/projects/${projectId}/replays/${replayId}/link`, {
      method: 'POST',
      body: JSON.stringify({ supportTicketId }),
    }),
  // Detach a replay from its support ticket (keeps project attribution).
  unlinkReplay: (projectId: any, replayId: any) =>
    fetchJSON(`/projects/${projectId}/replays/${replayId}/link`, { method: 'DELETE' }),
  getCiRuns: (projectId: any, { trigger = 'all', limit = 30 }: any = {}) =>
    fetchJSON(`/projects/${projectId}/ci-runs?trigger=${trigger}&limit=${limit}`),
  getCiRunStats: (projectId: any, { range = 'all' }: any = {}) =>
    fetchJSON(`/projects/${projectId}/ci-runs/stats?range=${encodeURIComponent(range)}`),
  getCiRunDetail: (projectId: any, runId: any) =>
    fetchJSON(`/projects/${projectId}/ci-runs/${runId}`),
  getDefaultBranchHealth: (projectId: any) =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/finalize/default-branch-health`),
  getProjectStats: (projectId: any, { granularity = 'day', buckets }: any = {}) => {
    const qs = new URLSearchParams({ granularity });
    if (buckets != null) qs.set('buckets', String(buckets));
    return fetchJSON(`/projects/${projectId}/stats?${qs.toString()}`);
  },
  getProjectSessionHistory: (projectId: any, { limit }: { limit?: number } = {}) => {
    const qs = limit != null ? `?limit=${encodeURIComponent(String(limit))}` : '';
    return fetchJSON(`/projects/${projectId}/stats/sessions${qs}`);
  },
  getProjectQualityStats: (projectId: string, { months }: { months?: number } = {}) => {
    const qs = months != null ? `?months=${encodeURIComponent(String(months))}` : '';
    return fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/stats/quality${qs}`,
    ) as Promise<QualityStatsResponse>;
  },
  getProjectPipelineStats: (
    projectId: string,
    query: { since: string; bucket: PipelineBucket },
  ): Promise<PipelineStatsWithMetrics> =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/stats/pipeline${pipelineStatsQuery(query)}`,
    ),
  getProjectPipelineItems: (
    projectId: string,
    target: PipelineItemsTarget,
    window: PipelineMetrics['window'],
  ): Promise<PipelineItems> =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/stats/pipeline/items${pipelineItemsQuery(target, window)}`,
    ),
  getProjectOutcomes: (
    projectId: string,
    { groupBy = 'agent', range = '30d' }: { groupBy?: OutcomeGroupBy; range?: string } = {},
  ) => {
    const qs = new URLSearchParams({ group_by: groupBy, range });
    return fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/outcomes?${qs.toString()}`,
    ) as Promise<OutcomesResponse>;
  },
  // Deployment Module — deploy.yaml environments + run actions.
  getDeployConfig: (projectId: any) => fetchJSON(`/projects/${projectId}/deploy/config`),
  // Editable deploy environments (steps, approval, runner, timeout, origin).
  // Once saved they replace deploy.yaml's environments for every deploy path.
  getDeploySettings: (projectId: string) => fetchJSON(`/projects/${projectId}/deploy/settings`),
  saveDeploySettings: (
    projectId: string,
    environments: Record<string, unknown>,
    preview: Record<string, unknown> | null,
  ) =>
    fetchJSON(`/projects/${projectId}/deploy/settings`, {
      method: 'PUT',
      body: JSON.stringify({ environments, preview }),
    }),
  revertDeploySettings: (projectId: string) =>
    fetchJSON(`/projects/${projectId}/deploy/settings`, { method: 'DELETE' }),
  getQaRunVideo: (projectId: string, runId: string): Promise<QaRunVideo> =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/qa/runs/${encodeURIComponent(runId)}/video`,
    ),
  getFinalizeQaSetup: (projectId: string): Promise<FinalizeQaSetupWire> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/finalize/qa-setup`),
  getQaReadiness: (projectId: string): Promise<QaReadinessState> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/qa/readiness`),
  startQaReadiness: (projectId: string): Promise<{ check: QaReadinessCheck; joined: boolean }> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/qa/readiness`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  cancelQaReadiness: (projectId: string): Promise<{ cancelled: boolean }> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/qa/readiness/cancel`, {
      method: 'POST',
    }),
  getQaSetup: (projectId: string): Promise<QaSetupState> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/qa-setup`),
  clearQaSetup: (projectId: string): Promise<QaSetupState> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/qa-setup`, { method: 'DELETE' }),
  getQaSetupOffer: (projectId: string): Promise<{ offer: QaSetupOffer }> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/qa-setup/offer`),
  dismissQaSetupOffer: (projectId: string): Promise<{ offer: QaSetupOffer }> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/qa-setup/offer`, { method: 'DELETE' }),
  startQaSetup: (projectId: string): Promise<{ sessionId: string; agentId: string }> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/qa-setup/wizard`, { method: 'POST' }),
  getQaSetupLink: (projectId: string): Promise<QaSetupLink> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/qa-setup/link`),
  setQaSetupLinkHidden: (projectId: string, hidden: boolean): Promise<QaSetupLink> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/qa-setup/link`, {
      method: 'PUT',
      body: JSON.stringify({ hidden }),
    }),
  addQaAgent: (projectId: string): Promise<{ agentId: string }> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/qa/agent`, { method: 'POST' }),
  listQaEnvironments: (projectId: string): Promise<{ environments: QaEnvironmentWire[] }> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/qa/environments`),
  createQaEnvironment: (
    projectId: string,
    input: QaEnvironmentInput,
  ): Promise<{ environment: QaEnvironmentWire }> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/qa/environments`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updateQaEnvironment: (
    projectId: string,
    environmentId: string,
    input: QaEnvironmentInput,
  ): Promise<{ environment: QaEnvironmentWire }> =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/qa/environments/${encodeURIComponent(environmentId)}`,
      { method: 'PATCH', body: JSON.stringify(input) },
    ),
  deleteQaEnvironment: (projectId: string, environmentId: string): Promise<{ ok: true }> =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/qa/environments/${encodeURIComponent(environmentId)}`,
      { method: 'DELETE' },
    ),
  // What Finalize QA tested (server/routes/qa-history.ts).
  listQaHistory: (
    projectId: string,
    { result, q, cursor, group, days }: QaHistoryQuery,
  ): Promise<QaHistoryPage> => {
    const qs = new URLSearchParams({ result });
    if (q) qs.set('q', q);
    if (cursor) qs.set('cursor', cursor);
    if (group) qs.set('group', group);
    if (days) qs.set('days', String(days));
    return fetchJSON(`/projects/${encodeURIComponent(projectId)}/qa/history?${qs}`);
  },
  getQaHistoryEntry: (projectId: string, entryId: string): Promise<QaHistoryDetail> =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/qa/history/${encodeURIComponent(entryId)}`,
    ),
  getQaReport: (projectId: string, days: number): Promise<QaReport> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/qa/report?days=${days}`),
  markQaMissed: (projectId: string, entryId: string, note: string): Promise<QaHistoryEntry> =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/qa/history/${encodeURIComponent(entryId)}/missed`,
      { method: 'PUT', body: JSON.stringify({ note }) },
    ),
  clearQaMissed: (projectId: string, entryId: string): Promise<QaHistoryEntry> =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/qa/history/${encodeURIComponent(entryId)}/missed`,
      { method: 'DELETE' },
    ),
  resolveQaHistoryLink: (
    projectId: string,
    link: { planId: string; runId: string | null },
  ): Promise<QaHistoryLink> => {
    const qs = new URLSearchParams({ plan: link.planId });
    if (link.runId) qs.set('run', link.runId);
    return fetchJSON(`/projects/${encodeURIComponent(projectId)}/qa/history-link?${qs}`);
  },
  getQaRunEvidence: (projectId: string, runId: string): Promise<FinalizeQaRoundResponse> =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/qa/runs/${encodeURIComponent(runId)}/evidence`,
    ),
  getQaRunEnvironmentLog: (
    projectId: string,
    environmentId: string,
  ): Promise<{ status: string; detail: string | null; lines: string[] }> =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/qa/run-environments/${encodeURIComponent(environmentId)}/log`,
    ),
  /** Committed rules; with `sessionId`, the ones in that session's worktree. */
  getProjectRules: (projectId: string, sessionId?: string | null): Promise<ProjectRulesResponse> =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/rules${
        sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''
      }`,
    ),
  /** The caller's rules for this project plus their all-project rules. */
  listPersonalRules: (projectId: string): Promise<PersonalRulesResponse> =>
    fetchJSON(`/me/rules?projectId=${encodeURIComponent(projectId)}`),
  /** One committed rule with its body; `/` in the name stays a path separator. */
  getProjectRule: (projectId: string, name: string): Promise<ProjectRuleResponse> =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/rules/${name.split('/').map(encodeURIComponent).join('/')}`,
    ),
  /** Rules that attach when `filePath` is in play. */
  matchProjectRules: (projectId: string, filePath: string): Promise<RuleMatchResponse> =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/rule-match?path=${encodeURIComponent(filePath)}`,
    ),
  /*
   * Personal rule writes name the project whose settings they come from, the
   * same `?projectId` the list used, so a linked project's rules are edited
   * on the Hub that holds them.
   */
  createPersonalRule: (contextProjectId: string, input: PersonalRuleInput): Promise<PersonalRule> =>
    fetchJSON(`/me/rules?projectId=${encodeURIComponent(contextProjectId)}`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updatePersonalRule: (
    contextProjectId: string,
    id: string,
    patch: Partial<Omit<PersonalRuleInput, 'projectId'>>,
  ): Promise<PersonalRule> =>
    fetchJSON(
      `/me/rules/${encodeURIComponent(id)}?projectId=${encodeURIComponent(contextProjectId)}`,
      { method: 'PUT', body: JSON.stringify(patch) },
    ),
  deletePersonalRule: (contextProjectId: string, id: string): Promise<void> =>
    fetchJSON(
      `/me/rules/${encodeURIComponent(id)}?projectId=${encodeURIComponent(contextProjectId)}`,
      { method: 'DELETE' },
    ),
  getFeatureMap: (projectId: string): Promise<FeatureMapResponse> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/features`),
  /** Admin only. A 400 `feature_map_invalid` carries `line` / `path` on the thrown error's `body`. */
  saveFeatureMap: (
    projectId: string,
    content: string,
  ): Promise<{ ok: true; project_id: string; features: FeatureEntry[] }> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/features`, {
      method: 'PUT',
      body: JSON.stringify({ content }),
    }),
  getBoardCards: (projectId: string) => fetchJSON(`/projects/${projectId}/board/cards`),
  getDeployEnvironments: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/deploy/environments`),
  setDeployEnvironmentEnabled: (projectId: any, environmentName: any, enabled: boolean) =>
    fetchJSON(`/projects/${projectId}/deploy/environments/${encodeURIComponent(environmentName)}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    }),
  deleteDeployEnvironmentConfig: (projectId: any, environmentName: any) =>
    fetchJSON(`/projects/${projectId}/deploy/environments/${encodeURIComponent(environmentName)}`, {
      method: 'DELETE',
    }),
  // Per-environment deploy triggers (deploy-triggers epic decision).
  listDeployTriggers: (projectId: any, environmentName: any) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(environmentName)}/triggers`,
    ),
  createDeployTrigger: (projectId: any, environmentName: any, body: any) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(environmentName)}/triggers`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
  updateDeployTrigger: (projectId: any, environmentName: any, triggerId: any, body: any) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(environmentName)}/triggers/${triggerId}`,
      {
        method: 'PATCH',
        body: JSON.stringify(body),
      },
    ),
  deleteDeployTrigger: (projectId: any, environmentName: any, triggerId: any) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(environmentName)}/triggers/${triggerId}`,
      {
        method: 'DELETE',
      },
    ),
  listDeploySchedules: (projectId: any, environmentName: any) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(environmentName)}/schedules`,
    ),
  createDeploySchedule: (projectId: any, environmentName: any, body: any) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(environmentName)}/schedules`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
  updateDeploySchedule: (projectId: any, environmentName: any, scheduleId: any, body: any) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(environmentName)}/schedules/${scheduleId}`,
      {
        method: 'PATCH',
        body: JSON.stringify(body),
      },
    ),
  deleteDeploySchedule: (projectId: any, environmentName: any, scheduleId: any) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(environmentName)}/schedules/${scheduleId}`,
      {
        method: 'DELETE',
      },
    ),
  listDeployReleaseGates: (projectId: any, environmentName: any) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(environmentName)}/release-gates`,
    ),
  createDeployReleaseGate: (projectId: any, environmentName: any, body: any) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(environmentName)}/release-gates`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
  updateDeployReleaseGate: (projectId: any, environmentName: any, gateId: any, body: any) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(environmentName)}/release-gates/${gateId}`,
      {
        method: 'PATCH',
        body: JSON.stringify(body),
      },
    ),
  deleteDeployReleaseGate: (projectId: any, environmentName: any, gateId: any) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(environmentName)}/release-gates/${gateId}`,
      {
        method: 'DELETE',
      },
    ),
  getNotificationRouting: (projectId: any, environmentName: any) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(environmentName)}/notification-routing`,
    ),
  updateNotificationRouting: (projectId: any, environmentName: any, body: any) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(environmentName)}/notification-routing`,
      {
        method: 'PUT',
        body: JSON.stringify(body),
      },
    ),
  startDeployWizard: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/deploy/setup-wizard`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  listDeployments: (projectId: any, { environment, limit, offset }: any = {}) => {
    const params = new URLSearchParams();
    if (environment) params.set('environment', environment);
    if (limit != null) params.set('limit', String(limit));
    if (offset) params.set('offset', String(offset));
    const qs = params.toString();
    return fetchJSON(`/projects/${projectId}/deployments${qs ? `?${qs}` : ''}`);
  },
  getDeployment: (projectId: any, deploymentId: any) =>
    fetchJSON(`/projects/${projectId}/deployments/${deploymentId}`),
  // Admin-only: who a deployment's release notifications were (or will be) sent
  // to, including recipient email (PII). Server gates with requireRole('Admin').
  getDeploymentNotificationRecipients: (projectId: any, deploymentId: any) =>
    fetchJSON(`/projects/${projectId}/deployments/${deploymentId}/notification-recipients`),
  // Admin: generate a digest draft for a deployment. Nothing is sent.
  generateReleaseDigest: (
    projectId: string,
    deploymentId: string,
    body: { releaseDigestPrompt?: string } = {},
  ) =>
    fetchJSON(`/projects/${projectId}/deployments/${deploymentId}/release-digest`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  // Admin: queue an edited digest to every enabled recipient as a new send.
  resendReleaseDigest: (
    projectId: string,
    deploymentId: string,
    body: { digestMarkdown: string; subject?: string | null },
  ) =>
    fetchJSON(`/projects/${projectId}/deployments/${deploymentId}/release-digest/resend`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  // Admin: test-generate a digest with a draft prompt against a real deployment.
  testReleaseDigest: (
    projectId: string,
    body: { releaseDigestPrompt?: string; deploymentId?: string } = {},
  ) =>
    fetchJSON(`/projects/${projectId}/release-notification-settings/test-digest`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  retryReleaseNotification: (projectId: any, deploymentId: any, notificationId: any) =>
    fetchJSON(
      `/projects/${projectId}/deployments/${deploymentId}/release-notifications/${encodeURIComponent(notificationId)}/retry`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    ),
  adjustDeploymentReleaseItem: (projectId: any, deploymentId: any, cardId: any, body: any) =>
    fetchJSON(`/projects/${projectId}/deployments/${deploymentId}/release-items/${cardId}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  triggerDeployment: (projectId: any, environment: any, body: any) =>
    fetchJSON(`/projects/${projectId}/deployments`, {
      method: 'POST',
      body: JSON.stringify({ ...body, environment }),
    }),
  rollbackDeployment: (projectId: any, deploymentId: any, body: any = {}) =>
    fetchJSON(`/projects/${projectId}/deployments/${deploymentId}/rollback`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  approveDeployment: (projectId: any, deploymentId: any, body: any = {}) =>
    fetchJSON(`/projects/${projectId}/deployments/${deploymentId}/approve`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  // Designs (Claude Design)
  getDesigns: () => fetchJSON('/designs'),
  getDesign: (id: any) => fetchJSON(`/designs/${id}`),
  createDesign: ({ name, linkedProjectIds = [] }: any = {}) =>
    fetchJSON('/designs', {
      method: 'POST',
      body: JSON.stringify({ name, linkedProjectIds }),
    }),
  updateDesign: (id: any, data: any) =>
    fetchJSON(`/designs/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteDesign: (id: any) => fetchJSON(`/designs/${id}`, { method: 'DELETE' }),
  getDesignMessages: (id: any) => fetchJSON(`/designs/${id}/messages`),
  getDesignStatus: (id: any) => fetchJSON(`/designs/${id}/status`),
  // Release notes
  getReleases: ({ version, refresh }: any = {}) => {
    const params = new URLSearchParams();
    if (version) params.set('version', version);
    if (refresh) params.set('refresh', '1');
    const qs = params.toString();
    return fetchJSON(`/releases${qs ? `?${qs}` : ''}`);
  },
  // Health (server version / git hash for the sidebar footer)
  getHealth: () => fetchJSON('/health'),
  // Usage
  getUsage: () => fetchJSON('/usage'),
  // Config
  getConfig: () => fetchJSON('/config'),
  getModelConfig: () => fetchJSON('/config/models'),
  updateConfig: (data: any) =>
    fetchJSON('/config', { method: 'PATCH', body: JSON.stringify(data) }),
  getSmtpSettings: () => fetchJSON('/config/smtp'),
  updateSmtpSettings: (data: any) =>
    fetchJSON('/config/smtp', { method: 'PATCH', body: JSON.stringify(data) }),
  testSmtpSettings: (data: any = {}) =>
    fetchJSON('/config/smtp/test', { method: 'POST', body: JSON.stringify(data) }),
  getGeminiAuth: () => fetchJSON('/config/gemini-auth'),
  setGeminiApiKey: (apiKey: any) =>
    fetchJSON('/config/gemini-auth/api-key', { method: 'POST', body: JSON.stringify({ apiKey }) }),
  logoutGemini: () => fetchJSON('/config/gemini-auth', { method: 'DELETE' }),
  exportConfig: () => fetchJSON('/config/export'),
  importConfig: (data: any) =>
    fetchJSON('/config/import', { method: 'POST', body: JSON.stringify(data) }),
  createProjectSkill: (projectId: string, body: unknown) =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/skills`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // Skills & Context
  getProjectSkills: (projectId: any) => fetchJSON(`/projects/${projectId}/skills`),
  getProjectSkill: (projectId: any, skillId: any) =>
    fetchJSON(`/projects/${projectId}/skills/${encodeURIComponent(skillId)}`),
  updateProjectSkill: (projectId: any, skillId: any, body: any) =>
    fetchJSON(`/projects/${projectId}/skills/${encodeURIComponent(skillId)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  getSkills: (agentId: any) => fetchJSON(`/agents/${agentId}/skills`),
  getSkill: (agentId: any, skillId: any) => fetchJSON(`/agents/${agentId}/skills/${skillId}`),
  getContext: (agentId: any) => fetchJSON(`/agents/${agentId}/context`),
  saveContext: (agentId: any, filename: any, content: any, expectedPrevious?: any) =>
    fetchJSON(`/agents/${agentId}/context/${filename}`, {
      method: 'PUT',
      // `expectedPrevious` (the content the edit was based on) enables the
      // server's compare-and-swap so a stale/out-of-order save cannot clobber a
      // newer commit on disk. Sent only when the caller supplies it.
      body: JSON.stringify(
        expectedPrevious === undefined ? { content } : { content, expectedPrevious },
      ),
    }),
  uninstallSkill: (projectId: any, skillId: any) =>
    fetchJSON(`/projects/${projectId}/skills/${skillId}`, { method: 'DELETE' }),
  // Skill improvement review — agent-suggested lessons pending human review.
  // Approve promotes into `## Learned Lessons`; reject discards (optional
  // audit reason). Approve/reject require Admin+ (server-enforced).
  getSkillImprovements: (projectId: any, status = 'pending') =>
    fetchJSON(`/projects/${projectId}/skill-improvements?status=${encodeURIComponent(status)}`),
  // `mergeIntoLessonId`: an existing lesson the reviewer chose (from the
  // record's `similarLessons`) to merge this suggestion into.
  approveSkillImprovement: (
    projectId: any,
    skillId: any,
    improvementId: any,
    mergeIntoLessonId?: string,
  ) =>
    fetchJSON(
      `/projects/${projectId}/skills/${encodeURIComponent(skillId)}/improvements/${encodeURIComponent(improvementId)}/approve`,
      {
        method: 'POST',
        body: JSON.stringify(mergeIntoLessonId ? { mergeIntoLessonId } : {}),
      },
    ),
  rejectSkillImprovement: (projectId: any, skillId: any, improvementId: any, reason?: any) =>
    fetchJSON(
      `/projects/${projectId}/skills/${encodeURIComponent(skillId)}/improvements/${encodeURIComponent(improvementId)}/reject`,
      { method: 'POST', body: JSON.stringify(reason ? { reason } : {}) },
    ),
  // MEMORY.md changes proposed by the reflector, held for review (see web api).
  getMemoryProposals: (projectId: string, status = 'pending') =>
    fetchJSON(`/projects/${projectId}/memory-proposals?status=${encodeURIComponent(status)}`),
  approveMemoryProposal: (projectId: string, proposalId: string, confirmedTargetText?: string) =>
    fetchJSON(`/projects/${projectId}/memory-proposals/${encodeURIComponent(proposalId)}/approve`, {
      method: 'POST',
      body: JSON.stringify(confirmedTargetText !== undefined ? { confirmedTargetText } : {}),
    }),
  rejectMemoryProposal: (projectId: string, proposalId: string, reason?: string) =>
    fetchJSON(`/projects/${projectId}/memory-proposals/${encodeURIComponent(proposalId)}/reject`, {
      method: 'POST',
      body: JSON.stringify(reason ? { reason } : {}),
    }),
  // Checks the Hub proposed for mistakes that keep coming back. Only a person may decide.
  getCheckProposals: (projectId: string): Promise<{ proposals: CheckProposal[] }> =>
    fetchJSON(checkProposalsPath(projectId)),
  decideCheckProposal: (
    projectId: string,
    proposalId: string,
    action: 'approve' | 'dismiss',
  ): Promise<CheckProposal> =>
    fetchJSON(checkProposalsPath(projectId, proposalId, action), { method: 'POST' }),
  getSkillLessons: (projectId: any) => fetchJSON(`/projects/${projectId}/skill-lessons`),
  retireSkillLesson: (projectId: any, skillId: any, lessonId: any) =>
    fetchJSON(
      `/projects/${projectId}/skills/${encodeURIComponent(skillId)}/lessons/${encodeURIComponent(lessonId)}/retire`,
      { method: 'POST' },
    ),
  restoreSkillLesson: (projectId: any, skillId: any, lessonId: any) =>
    fetchJSON(
      `/projects/${projectId}/skills/${encodeURIComponent(skillId)}/lessons/${encodeURIComponent(lessonId)}/restore`,
      { method: 'POST' },
    ),
  // Global (shared) skills — visible to every agent in every project.
  getGlobalSkills: () => fetchJSON(`/global-skills`),
  getGlobalSkill: (skillId: any) => fetchJSON(`/global-skills/${encodeURIComponent(skillId)}`),
  deleteGlobalSkill: (skillId: any) =>
    fetchJSON(`/global-skills/${encodeURIComponent(skillId)}`, { method: 'DELETE' }),
  toggleSkill: (agentId: any, skillId: any, enabled: any) =>
    fetchJSON(`/agents/${agentId}/skills/${skillId}/toggle`, {
      method: 'PUT',
      body: JSON.stringify({ enabled }),
    }),
  getSkillOverrides: (agentId: any) => fetchJSON(`/agents/${agentId}/skills/overrides`),
  // Per-user skill credentials — stored per signed-in user and merged into CLI
  // spawns for enabled skills. Mirrors the web SkillsPage credential entry.
  getSkillCredentials: (skillId?: any) =>
    fetchJSON(
      `/auth/me/skill-credentials${skillId ? `?skillId=${encodeURIComponent(skillId)}` : ''}`,
    ),
  putSkillCredential: (body: any) =>
    fetchJSON('/auth/me/skill-credentials', { method: 'PUT', body: JSON.stringify(body) }),
  deleteSkillCredential: (id: any) =>
    fetchJSON(`/auth/me/skill-credentials/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // Per-user skill options — owner-defined enums (e.g. dev/prod) the signed-in
  // user selects; the effective value is merged into CLI spawns for enabled
  // skills. Mirrors the web SkillsPage options block.
  getSkillOptions: (skillId: any, agentId?: any) =>
    fetchJSON(
      `/auth/me/skill-options?skillId=${encodeURIComponent(skillId)}${
        agentId ? `&agentId=${encodeURIComponent(agentId)}` : ''
      }`,
    ),
  putSkillOption: (body: any) =>
    fetchJSON('/auth/me/skill-options', { method: 'PUT', body: JSON.stringify(body) }),
  deleteSkillOption: (skillId: any, optionName: any) =>
    fetchJSON(
      `/auth/me/skill-options/${encodeURIComponent(skillId)}/${encodeURIComponent(optionName)}`,
      { method: 'DELETE' },
    ),
  // Per-project default-on skills — auto-loaded into every session for the
  // project. Admin-only writes (server-enforced). Mirrors the web SkillsPage
  // "on by default" toggle.
  getProjectDefaultSkills: (projectId: any) => fetchJSON(`/projects/${projectId}/default-skills`),
  addProjectDefaultSkill: (projectId: any, skillId: any) =>
    fetchJSON(`/projects/${projectId}/default-skills`, {
      method: 'POST',
      body: JSON.stringify({ skillId }),
    }),
  removeProjectDefaultSkill: (projectId: any, skillId: any) =>
    fetchJSON(`/projects/${projectId}/default-skills/${encodeURIComponent(skillId)}`, {
      method: 'DELETE',
    }),
  // Sidebar/drawer project collapse state — persisted per user so the same
  // account sees the same collapsed projects on web, mobile, and Electron.
  // The PUT merges one project server-side so concurrent surfaces can't
  // clobber each other.
  // Project switcher group labels, the caller's own (per user).
  getMyProjectGroups: () => fetchJSON('/me/project-groups'),
  putMyProjectGroups: (body: { projectId: string; label: string | null } | { labels: string[] }) =>
    fetchJSON('/me/project-groups', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  getMySidebarCollapsedProjects: () => fetchJSON('/auth/me/sidebar-collapsed-projects'),
  putMySidebarCollapsedProject: (projectId: any, collapsed: boolean) =>
    fetchJSON(`/auth/me/sidebar-collapsed-projects/${encodeURIComponent(projectId)}`, {
      method: 'PUT',
      body: JSON.stringify({ collapsed }),
    }),
  // Upload
  uploadImage: (dataUrl: any, filename: any) =>
    fetchJSON('/upload', {
      method: 'POST',
      body: JSON.stringify({ dataUrl, filename }),
    }),
  // Binary upload for videos and arbitrary files (web parity). `fileRef` is
  // `{ uri, name, type }` from expo-image-picker / expo-document-picker.
  uploadFile: (fileRef: any) => uploadFileImpl(fileRef),
  // Summarize a dictated note with the caller's default model (server fails over engines).
  summarizeVoiceTranscript: (
    transcript: string,
  ): Promise<{ summary: string; engine: string; model: string }> =>
    fetchJSON('/transcribe/summary', { method: 'POST', body: JSON.stringify({ transcript }) }),
  // Voice transcription — raw audio bytes to /api/transcribe (web parity).
  transcribeAudio: (uri: any, contentType: any) => transcribeAudioImpl(uri, contentType),
  // Slack
  getSlackStatus: () => fetchJSON('/slack/status'),
  restartSlack: () => fetchJSON('/slack/restart', { method: 'POST' }),
  getSlackMessages: (agentId: any, limit: any = 50) =>
    fetchJSON(`/slack/messages?${agentId ? `agentId=${agentId}&` : ''}limit=${limit}`),
  // Slack bots — full CRUD (web parity). See server/routes/slack.ts.
  getSlackBots: () => fetchJSON('/slack/bots'),
  createSlackBot: (data: any) =>
    fetchJSON('/slack/bots', { method: 'POST', body: JSON.stringify(data) }),
  updateSlackBot: (id: any, data: any) =>
    fetchJSON(`/slack/bots/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteSlackBot: (id: any) => fetchJSON(`/slack/bots/${id}`, { method: 'DELETE' }),
  toggleSlackBot: (id: any) => fetchJSON(`/slack/bots/${id}/toggle`, { method: 'POST' }),
  testSlackBot: (id: any) => fetchJSON(`/slack/bots/${id}/test`, { method: 'POST' }),
  testSlackTokens: (data: any) =>
    fetchJSON('/slack/test-tokens', { method: 'POST', body: JSON.stringify(data) }),
  // Project secrets (Admin to read, Owner to write — server enforces roles).
  getProjectSecrets: (projectId: any) => fetchJSON(`/projects/${projectId}/secrets`),
  putProjectSecrets: (projectId: any, secrets: any) =>
    fetchJSON(`/projects/${projectId}/secrets`, {
      method: 'PUT',
      body: JSON.stringify({ secrets }),
    }),
  deleteProjectSecret: (projectId: any, key: any) =>
    fetchJSON(`/projects/${projectId}/secrets/${encodeURIComponent(key)}`, {
      method: 'DELETE',
    }),
  // Secrets injected only into deployments of one environment (same roles).
  getDeployEnvironmentSecrets: (projectId: string, environmentName: string) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(environmentName)}/secrets`,
    ),
  putDeployEnvironmentSecrets: (projectId: string, environmentName: string, secrets: any) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(environmentName)}/secrets`,
      { method: 'PUT', body: JSON.stringify({ secrets }) },
    ),
  deleteDeployEnvironmentSecret: (projectId: string, environmentName: string, key: string) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(
        environmentName,
      )}/secrets/${encodeURIComponent(key)}`,
      { method: 'DELETE' },
    ),
  importProjectSecrets: (projectId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/secrets/import`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  // Per-user CLI credentials + OAuth connections (web Settings parity).
  getMyAuth: (provider: any) => fetchJSON(`/auth/me/${provider}-auth`),
  putMyAuth: (provider: any, data: any) =>
    fetchJSON(`/auth/me/${provider}-auth`, { method: 'PUT', body: JSON.stringify(data) }),
  getMyOnePassword: () => fetchJSON('/auth/me/onepassword'),
  putMyOnePassword: (token: string) =>
    fetchJSON('/auth/me/onepassword', { method: 'PUT', body: JSON.stringify({ token }) }),
  deleteMyOnePassword: () => fetchJSON('/auth/me/onepassword', { method: 'DELETE' }),
  getMyClaudeAuth: () => fetchJSON('/auth/me/claude-auth'),
  putMyClaudeAuth: (body: any) =>
    fetchJSON('/auth/me/claude-auth', { method: 'PUT', body: JSON.stringify(body) }),
  getMyClaudeBrowserAuth: () => fetchJSON('/auth/me/claude-auth/browser'),
  startMyClaudeBrowserLogin: () =>
    fetchJSON('/auth/me/claude-auth/browser/login', { method: 'POST', body: JSON.stringify({}) }),
  submitMyClaudeBrowserCode: (loginId: string, code: string) =>
    fetchJSON('/auth/me/claude-auth/browser/code', {
      method: 'POST',
      body: JSON.stringify({ loginId, code }),
    }),
  cancelMyClaudeBrowserLogin: () =>
    fetchJSON('/auth/me/claude-auth/browser/cancel-login', { method: 'POST' }),
  logoutMyClaudeBrowser: () => fetchJSON('/auth/me/claude-auth/browser', { method: 'DELETE' }),
  getMyCursorAuth: () => fetchJSON('/auth/me/cursor-auth'),
  putMyCursorAuth: (body: any) =>
    fetchJSON('/auth/me/cursor-auth', { method: 'PUT', body: JSON.stringify(body) }),
  getMyCursorBrowserAuth: () => fetchJSON('/auth/me/cursor-auth/browser'),
  startMyCursorBrowserLogin: () =>
    fetchJSON('/auth/me/cursor-auth/browser/login', { method: 'POST', body: JSON.stringify({}) }),
  cancelMyCursorBrowserLogin: () =>
    fetchJSON('/auth/me/cursor-auth/browser/cancel-login', { method: 'POST' }),
  logoutMyCursorBrowser: () => fetchJSON('/auth/me/cursor-auth/browser', { method: 'DELETE' }),
  getMyCodexAuth: () => fetchJSON('/auth/me/codex-auth'),
  putMyCodexAuth: (body: any) =>
    fetchJSON('/auth/me/codex-auth', { method: 'PUT', body: JSON.stringify(body) }),
  getMyCodexBrowserAuth: () => fetchJSON('/auth/me/codex-auth/browser'),
  startMyCodexBrowserDeviceLogin: () =>
    fetchJSON('/auth/me/codex-auth/browser/device-login', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  cancelMyCodexBrowserDeviceLogin: () =>
    fetchJSON('/auth/me/codex-auth/browser/cancel-login', { method: 'POST' }),
  logoutMyCodexBrowser: () => fetchJSON('/auth/me/codex-auth/browser', { method: 'DELETE' }),
  getMyMuseBrowserAuth: () => fetchJSON('/auth/me/muse-auth/browser'),
  startMyMuseDeviceLogin: () =>
    fetchJSON('/auth/me/muse-auth/browser/device-login', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  cancelMyMuseDeviceLogin: () =>
    fetchJSON('/auth/me/muse-auth/browser/cancel-login', { method: 'POST' }),
  logoutMyMuse: () => fetchJSON('/auth/me/muse-auth/browser', { method: 'DELETE' }),
  getGithubAuthStatus: () => fetchJSON('/auth/github/status'),
  // Mints the GitHub authorize URL for the native OAuth flow. `returnTo`
  // is the app deep-link the callback redirects back to (closes the
  // in-app browser). Auth headers ride on this call, so it must be a
  // JSON fetch — NOT the browser navigating to /start directly.
  getGithubAuthStartUrl: (returnTo: string): Promise<{ authorizeUrl: string }> =>
    fetchJSON(`/auth/github/start?returnTo=${encodeURIComponent(returnTo)}`),
  disconnectGithub: () => fetchJSON('/auth/github', { method: 'DELETE' }),
  startGithubDeviceSignIn: (): Promise<GithubDeviceStart> =>
    fetchJSON('/auth/github/device/start', { method: 'POST' }),
  pollGithubDeviceSignIn: (flowId: string): Promise<GithubDevicePollResponse> =>
    fetchJSON('/auth/github/device/poll', { method: 'POST', body: JSON.stringify({ flowId }) }),
  connectGithubToken: (token: string): Promise<{ ok: true; login: string }> =>
    fetchJSON('/auth/github/connect-token', { method: 'POST', body: JSON.stringify({ token }) }),
  cancelGithubDeviceSignIn: (flowId: string): Promise<{ ok: true }> =>
    fetchJSON('/auth/github/device/cancel', { method: 'POST', body: JSON.stringify({ flowId }) }),
  getGithubCliLogin: (): Promise<{ available: boolean; login: string | null }> =>
    fetchJSON('/auth/github/gh-cli'),
  importGithubCliLogin: (): Promise<{ ok: true; login: string }> =>
    fetchJSON('/auth/github/gh-cli', { method: 'POST' }),
  // Personal reminders. Scoped to the caller; writes broadcast `reminder_update`.
  listReminders: (status?: ReminderStatus[] | 'all') =>
    fetchJSON(
      `/me/reminders${status ? `?status=${status === 'all' ? 'all' : status.join(',')}` : ''}`,
    ) as Promise<{ reminders: ReminderWire[] }>,
  createReminder: (data: CreateReminderBody) =>
    fetchJSON('/me/reminders', { method: 'POST', body: JSON.stringify(data) }) as Promise<{
      reminder: ReminderWire;
    }>,
  updateReminder: (id: string, data: UpdateReminderBody) =>
    fetchJSON(`/me/reminders/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }) as Promise<{ reminder: ReminderWire }>,
  deleteReminder: (id: string) =>
    fetchJSON(`/me/reminders/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // Cross-project personal todos (spec TODO-MODEL). Scoped server-side to the
  // authenticated user; every write broadcasts `user_todo_update` to the owner.
  listTodos: (status?: 'open' | 'done') =>
    fetchJSON(`/me/todos${status ? `?status=${status}` : ''}`),
  createTodo: (data: any) => fetchJSON('/me/todos', { method: 'POST', body: JSON.stringify(data) }),
  updateTodo: (id: any, data: any) =>
    fetchJSON(`/me/todos/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteTodo: (id: any) => fetchJSON(`/me/todos/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // Link a todo to an EXISTING card / epic / session (spec TODO-TO-TICKET);
  // RBAC-gated server-side. Unlink clears it.
  linkTodo: (
    id: any,
    data: { targetType: 'card' | 'epic' | 'session'; targetId: string; projectId?: string },
  ) =>
    fetchJSON(`/me/todos/${encodeURIComponent(id)}/link`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  unlinkTodo: (id: any) =>
    fetchJSON(`/me/todos/${encodeURIComponent(id)}/link`, { method: 'DELETE' }),
  // Promote a todo to a NEW project ticket (spec TODO-TO-TICKET PROMOTE op).
  // Creates a real card on the target board (To Do by default), carries the
  // todo's priority unless overridden, and links the todo to the created card.
  promoteTodo: (
    id: any,
    data: { projectId: string; columnId?: string; epicId?: string; priority?: string },
  ) =>
    fetchJSON(`/me/todos/${encodeURIComponent(id)}/promote`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  getLinkedTodos: (target: {
    targetType: 'card' | 'epic' | 'session';
    targetId: string;
    projectId?: string;
  }) => {
    const params = new URLSearchParams({
      targetType: target.targetType,
      targetId: target.targetId,
    });
    if (target.projectId) params.set('projectId', target.projectId);
    return fetchJSON(`/me/todos/linked?${params}`);
  },
  reorderTodos: (orderedIds: any) =>
    fetchJSON('/me/todos/reorder', { method: 'POST', body: JSON.stringify({ orderedIds }) }),
  // Shared organization todos: one list every member of the org sees and edits
  // (distinct from personal todos, not an aggregation). Every write broadcasts
  // `org_todo_update` to the org's members.
  listOrgTodos: (orgId: any, status?: 'open' | 'done') =>
    fetchJSON(`/orgs/${encodeURIComponent(orgId)}/todos${status ? `?status=${status}` : ''}`),
  createOrgTodo: (orgId: any, data: any) =>
    fetchJSON(`/orgs/${encodeURIComponent(orgId)}/todos`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateOrgTodo: (orgId: any, id: any, data: any) =>
    fetchJSON(`/orgs/${encodeURIComponent(orgId)}/todos/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  deleteOrgTodo: (orgId: any, id: any) =>
    fetchJSON(`/orgs/${encodeURIComponent(orgId)}/todos/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  reorderOrgTodos: (orgId: any, orderedIds: any) =>
    fetchJSON(`/orgs/${encodeURIComponent(orgId)}/todos/reorder`, {
      method: 'POST',
      body: JSON.stringify({ orderedIds }),
    }),
  // Per-user cross-project aggregation for the Dashboard home (spec
  // AGGREGATION). One RBAC-filtered fan-out; cached server-side, `fresh` busts
  // the cache. `date`/`tz` bracket the caller's local day for the calendar pane.
  getMeDashboard: (opts: { fresh?: boolean; date?: string; tz?: string } = {}) => {
    const params = new URLSearchParams();
    if (opts.fresh) params.set('fresh', '1');
    if (opts.date) params.set('date', opts.date);
    if (opts.tz) params.set('tz', opts.tz);
    const qs = params.toString();
    return fetchJSON(`/me/dashboard${qs ? `?${qs}` : ''}`);
  },
  getMyWork: () => fetchJSON('/me/work'),
  getHubSession: () => fetchJSON('/me/hub-session'),
  // The caller's hub channels (Everything first). Each is its own hub session.
  hubChannels: {
    list: () => fetchJSON('/me/channels'),
    create: (body: { name: string; focus?: string | null }) =>
      fetchJSON('/me/channels', { method: 'POST', body: JSON.stringify(body) }),
    update: (id: string, body: { name?: string; focus?: string | null }) =>
      fetchJSON(`/me/channels/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),
    // 204 with no body: the empty-body parse error is the success case.
    archive: (id: string) =>
      fetchJSON(`/me/channels/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(
        (err: unknown) => {
          if (err instanceof SyntaxError) return null;
          throw err;
        },
      ),
    markRead: (id: string) =>
      fetchJSON(`/me/channels/${encodeURIComponent(id)}/read`, { method: 'POST' }),
  },
  // Settings → Browser Profiles: the caller's saved agent sign-ins.
  getMyBrowserProfiles: (): Promise<{ profiles: BrowserProfileWire[] }> =>
    fetchJSON('/me/browser-profiles'),
  clearBrowserProfileDomain: (profileId: string, domain: string): Promise<BrowserProfileWire> =>
    fetchJSON(
      `/me/browser-profiles/${encodeURIComponent(profileId)}/domains/${encodeURIComponent(domain)}`,
      { method: 'DELETE' },
    ),
  deleteBrowserProfile: (profileId: string): Promise<{ ok: true }> =>
    fetchJSON(`/me/browser-profiles/${encodeURIComponent(profileId)}`, { method: 'DELETE' }),
  // The Connect your Chrome card of a session (the agent's chrome connect op).
  getChromeConnect: (sessionId: string): Promise<ChromeConnectStateWire> =>
    fetchJSON(`/sessions/${encodeURIComponent(sessionId)}/chrome-connect`),
  cancelChromeConnect: (sessionId: string, requestId: string): Promise<{ ok: true }> =>
    fetchJSON(`/sessions/${encodeURIComponent(sessionId)}/chrome-connect/cancel`, {
      method: 'POST',
      body: JSON.stringify({ requestId }),
    }),
  // Approvals the signed-in user's agents asked for, and the rules "Always allow" saved.
  listMyApprovals: (
    params: { status?: ApprovalWire['status']; sessionId?: string } = {},
  ): Promise<{ approvals: ApprovalWire[] }> => fetchJSON(`/me/approvals${infraQuery(params)}`),
  getApproval: (approvalId: string): Promise<ApprovalWire> =>
    fetchJSON(`/me/approvals/${encodeURIComponent(approvalId)}`),
  answerApproval: (
    approvalId: string,
    decision: ApprovalDecision,
  ): Promise<{ approval: ApprovalWire; ruleId: string | null }> =>
    fetchJSON(`/me/approvals/${encodeURIComponent(approvalId)}/answer`, {
      method: 'POST',
      body: JSON.stringify({ decision }),
    }),
  listApprovalRules: (): Promise<{
    rules: ApprovalRuleWire[];
    commandRules?: CommandApprovalRuleWire[];
  }> => fetchJSON('/me/approval-rules'),
  deleteApprovalRule: (ruleId: string): Promise<{ ok: true }> =>
    fetchJSON(`/me/approval-rules/${encodeURIComponent(ruleId)}`, { method: 'DELETE' }),
  setBrowserDomainPolicy: (
    profileId: string,
    domain: string,
    policy: BrowserDomainPolicy,
  ): Promise<BrowserProfileWire> =>
    fetchJSON(
      `/me/browser-profiles/${encodeURIComponent(profileId)}/domain-policies/${encodeURIComponent(domain)}`,
      { method: 'PUT', body: JSON.stringify({ policy }) },
    ),
  deleteBrowserDomainPolicy: (profileId: string, domain: string): Promise<BrowserProfileWire> =>
    fetchJSON(
      `/me/browser-profiles/${encodeURIComponent(profileId)}/domain-policies/${encodeURIComponent(domain)}`,
      { method: 'DELETE' },
    ),
  // Agent Hub chat (/api/chat). The server acts as the signed-in user.
  hubChat: {
    members: () => fetchJSON('/chat/members'),
    channels: () => fetchJSON('/chat/channels'),
    browse: () => fetchJSON('/chat/channels/browse'),
    channel: (channelId: string) => fetchJSON(`/chat/channels/${encodeURIComponent(channelId)}`),
    createChannel: (data: {
      kind?: 'channel' | 'group' | 'agent';
      name?: string;
      topic?: string | null;
      isPrivate?: boolean;
      projectId?: string;
      agentId?: string;
      memberUserIds?: string[];
    }) => fetchJSON('/chat/channels', { method: 'POST', body: JSON.stringify(data) }),
    openDm: (userId: string) =>
      fetchJSON('/chat/dms', { method: 'POST', body: JSON.stringify({ userId }) }),
    openSummaryChannel: () => fetchJSON('/chat/summary-channel', { method: 'POST' }),
    updateChannel: (channelId: string, data: { name?: string; topic?: string | null }) =>
      fetchJSON(`/chat/channels/${encodeURIComponent(channelId)}`, {
        method: 'PATCH',
        body: JSON.stringify(data),
      }),
    join: (channelId: string) =>
      fetchJSON(`/chat/channels/${encodeURIComponent(channelId)}/join`, { method: 'POST' }),
    addMembers: (channelId: string, userIds: string[]) =>
      fetchJSON(`/chat/channels/${encodeURIComponent(channelId)}/members`, {
        method: 'POST',
        body: JSON.stringify({ userIds }),
      }),
    removeMember: (channelId: string, userId: string) =>
      fetchJSON(
        `/chat/channels/${encodeURIComponent(channelId)}/members/${encodeURIComponent(userId)}`,
        { method: 'DELETE' },
      ),
    messages: (
      channelId: string,
      opts: { before?: number; after?: number; limit?: number } = {},
    ) => {
      const params = new URLSearchParams();
      if (opts.before !== undefined) params.set('before', String(opts.before));
      if (opts.after !== undefined) params.set('after', String(opts.after));
      if (opts.limit !== undefined) params.set('limit', String(opts.limit));
      const qs = params.toString();
      return fetchJSON(
        `/chat/channels/${encodeURIComponent(channelId)}/messages${qs ? `?${qs}` : ''}`,
      );
    },
    message: (messageId: string) => fetchJSON(`/chat/messages/${encodeURIComponent(messageId)}`),
    search: (q: string, opts: { channelId?: string; limit?: number } = {}) => {
      const params = new URLSearchParams({ q });
      if (opts.channelId) params.set('channelId', opts.channelId);
      if (opts.limit !== undefined) params.set('limit', String(opts.limit));
      return fetchJSON(`/chat/search?${params.toString()}`);
    },
    post: (channelId: string, body: string) =>
      fetchJSON(`/chat/channels/${encodeURIComponent(channelId)}/messages`, {
        method: 'POST',
        body: JSON.stringify({ body }),
      }),
    edit: (messageId: string, body: string) =>
      fetchJSON(`/chat/messages/${encodeURIComponent(messageId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ body }),
      }),
    remove: (messageId: string) =>
      fetchJSON(`/chat/messages/${encodeURIComponent(messageId)}`, { method: 'DELETE' }),
    react: (messageId: string, emoji: string) =>
      fetchJSON(`/chat/messages/${encodeURIComponent(messageId)}/reactions`, {
        method: 'PUT',
        body: JSON.stringify({ emoji }),
      }),
    unreact: (messageId: string, emoji: string) =>
      fetchJSON(
        `/chat/messages/${encodeURIComponent(messageId)}/reactions?emoji=${encodeURIComponent(emoji)}`,
        { method: 'DELETE' },
      ),
    pin: (messageId: string) =>
      fetchJSON(`/chat/messages/${encodeURIComponent(messageId)}/pin`, { method: 'PUT' }),
    unpin: (messageId: string) =>
      fetchJSON(`/chat/messages/${encodeURIComponent(messageId)}/pin`, { method: 'DELETE' }),
    pins: (channelId: string) => fetchJSON(`/chat/channels/${encodeURIComponent(channelId)}/pins`),
    markRead: (channelId: string, seq?: number) =>
      fetchJSON(`/chat/channels/${encodeURIComponent(channelId)}/read`, {
        method: 'POST',
        body: JSON.stringify(seq === undefined ? {} : { seq }),
      }),
    setNotifyLevel: (channelId: string, notifyLevel: 'all' | 'mentions' | 'none') =>
      fetchJSON(`/chat/channels/${encodeURIComponent(channelId)}/notify-level`, {
        method: 'PUT',
        body: JSON.stringify({ notifyLevel }),
      }),
    setMute: (channelId: string, mutedUntil: string | null) =>
      fetchJSON(`/chat/channels/${encodeURIComponent(channelId)}/mute`, {
        method: 'PUT',
        body: JSON.stringify({ mutedUntil }),
      }),
    digests: (channelId: string) =>
      fetchJSON(`/chat/channels/${encodeURIComponent(channelId)}/digests`),
    createDigest: (channelId: string, data: ChatDigestSaveRequest) =>
      fetchJSON(`/chat/channels/${encodeURIComponent(channelId)}/digests`, {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    updateDigest: (channelId: string, digestId: string, data: ChatDigestSaveRequest) =>
      fetchJSON(
        `/chat/channels/${encodeURIComponent(channelId)}/digests/${encodeURIComponent(digestId)}`,
        { method: 'PUT', body: JSON.stringify(data) },
      ),
    removeDigest: (channelId: string, digestId: string) =>
      fetchJSON(
        `/chat/channels/${encodeURIComponent(channelId)}/digests/${encodeURIComponent(digestId)}`,
        { method: 'DELETE' },
      ),
    runDigest: (channelId: string, digestId: string) =>
      fetchJSON(
        `/chat/channels/${encodeURIComponent(channelId)}/digests/${encodeURIComponent(digestId)}/run`,
        { method: 'POST' },
      ),
    searchRefs: (trigger: '@' | '#', q: string) =>
      fetchJSON(`/chat/refs/search?${new URLSearchParams({ trigger, q }).toString()}`),
    resolveRefs: (refs: { kind: string; targetId: string }[]) =>
      fetchJSON('/chat/refs/resolve', { method: 'POST', body: JSON.stringify({ refs }) }),
    backlinks: (kind: string, targetId: string) =>
      fetchJSON(`/chat/backlinks?${new URLSearchParams({ kind, targetId }).toString()}`),
  },
  getServerAgentSettings: () => fetchJSON('/me/server-agent'),
  putServerAgentSettings: (body: {
    name?: string;
    instructions?: string;
    skills?: Array<{ id: string; projectId?: string }>;
  }) => fetchJSON('/me/server-agent', { method: 'PUT', body: JSON.stringify(body) }),
  getServerAgentSkillOptions: () => fetchJSON('/me/server-agent/skill-options'),
  // Server Agent proactive mode. Writes broadcast `server_agent_offer_update`.
  listServerAgentOffers: (status = 'open') =>
    fetchJSON(`/me/server-agent/offers?status=${encodeURIComponent(status)}`),
  actOnServerAgentOffer: (
    id: string,
    action: 'accept' | 'snooze' | 'never' | 'never_kind' | 'open',
  ) =>
    fetchJSON(`/me/server-agent/offers/${encodeURIComponent(id)}/act`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    }),
  listServerAgentSuppressions: () => fetchJSON('/me/server-agent/suppressions'),
  deleteServerAgentSuppression: (id: string) =>
    fetchJSON(`/me/server-agent/suppressions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getServerAgentProactive: () => fetchJSON('/me/server-agent/proactive'),
  putServerAgentProactive: (body: Record<string, unknown>) =>
    fetchJSON('/me/server-agent/proactive', { method: 'PUT', body: JSON.stringify(body) }),
  runServerAgentProactiveCheck: () =>
    fetchJSON('/me/server-agent/proactive/check', { method: 'POST' }),
  getHubModel: () => fetchJSON('/me/hub-model'),
  putHubModel: (body: { engine: string; model: string }) =>
    fetchJSON('/me/hub-model', { method: 'PUT', body: JSON.stringify(body) }),
  // Per-user Google connection (Settings -> Account). Never returns tokens.
  getGoogleStatus: () => fetchJSON('/auth/google/status'),
  // Returns { authorizeUrl }; the caller opens it in the system browser.
  // `scopes` (string or string[]) requests extra per-surface scopes for
  // incremental consent; identity scopes are always added server-side.
  // `intent: 'add'` links another account (forces Google's account chooser);
  // `accountId` re-consents that specific account.
  startGoogleOAuth: ({ returnTo, scopes, intent, accountId }: any = {}) => {
    const params = new URLSearchParams();
    if (returnTo) params.set('returnTo', returnTo);
    if (intent) params.set('intent', intent);
    if (accountId) params.set('accountId', accountId);
    if (scopes) params.set('scopes', Array.isArray(scopes) ? scopes.join(' ') : scopes);
    const qs = params.toString();
    return fetchJSON(`/auth/google/start${qs ? `?${qs}` : ''}`);
  },
  disconnectGoogle: () => fetchJSON('/auth/google/connect', { method: 'DELETE' }),
  // Server-wide Google OAuth app (Admin/Owner only; the server enforces it).
  getGoogleOAuthConfig: () => fetchJSON('/config/google-oauth'),
  putGoogleOAuthConfig: (body: { clientId: string; clientSecret: string }) =>
    fetchJSON('/config/google-oauth', { method: 'PUT', body: JSON.stringify(body) }),
  deleteGoogleOAuthConfig: () => fetchJSON('/config/google-oauth', { method: 'DELETE' }),
  setDefaultGoogleAccount: (accountId: string) =>
    fetchJSON(`/auth/google/accounts/${encodeURIComponent(accountId)}/default`, {
      method: 'POST',
    }),
  disconnectGoogleAccount: (accountId: string) =>
    fetchJSON(`/auth/google/accounts/${encodeURIComponent(accountId)}`, { method: 'DELETE' }),
  listGoogleCalendars: ({ account }: { account?: string } = {}) =>
    fetchJSON(`/google/calendars${googleAccountQuery(account)}`),
  listGoogleCalendarEvents: ({
    calendarId,
    timeMin,
    timeMax,
    timeZone,
    maxResults,
    pageToken,
    q,
    account,
  }: any) => {
    const params = new URLSearchParams();
    if (account) params.set('account', account);
    if (calendarId) params.set('calendarId', calendarId);
    params.set('timeMin', timeMin);
    params.set('timeMax', timeMax);
    if (timeZone) params.set('timeZone', timeZone);
    if (maxResults) params.set('maxResults', String(maxResults));
    if (pageToken) params.set('pageToken', pageToken);
    if (q) params.set('q', q);
    return fetchJSON(`/google/calendar/events?${params.toString()}`);
  },
  createGoogleCalendarEvent: (data: any, { account }: { account?: string } = {}) =>
    fetchJSON(`/google/calendar/events${googleAccountQuery(account)}`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateGoogleCalendarEvent: (eventId: any, data: any, { account }: { account?: string } = {}) =>
    fetchJSON(
      `/google/calendar/events/${encodeURIComponent(eventId)}${googleAccountQuery(account)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(data),
      },
    ),
  // Gmail proxy (user-scoped). Tokens stay server-side; clients never hold them.
  listGoogleGmailThreads: ({
    q,
    labelIds,
    maxResults,
    pageToken,
    includeSpamTrash,
    account,
  }: any = {}) => {
    const params = new URLSearchParams();
    if (account) params.set('account', account);
    if (q) params.set('q', q);
    if (labelIds)
      for (const id of Array.isArray(labelIds) ? labelIds : [labelIds])
        params.append('labelIds', id);
    if (maxResults) params.set('maxResults', String(maxResults));
    if (pageToken) params.set('pageToken', pageToken);
    if (includeSpamTrash !== undefined)
      params.set('includeSpamTrash', includeSpamTrash ? 'true' : 'false');
    const qs = params.toString();
    return fetchJSON(`/google/gmail/threads${qs ? `?${qs}` : ''}`);
  },
  getGoogleGmailThread: (threadId: any, { format, account }: any = {}) => {
    const params = new URLSearchParams();
    if (account) params.set('account', account);
    if (format) params.set('format', format);
    const qs = params.toString();
    return fetchJSON(`/google/gmail/threads/${encodeURIComponent(threadId)}${qs ? `?${qs}` : ''}`);
  },
  sendGoogleGmailMessage: (data: any, { account }: { account?: string } = {}) =>
    fetchJSON(`/google/gmail/messages${googleAccountQuery(account)}`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  // AI importance scan for the Gmail pane (runs on the caller's own engine).
  // Each linked account has its own settings and pins; omit `account` for the default.
  getGmailImportance: ({ account }: { account?: string } = {}) =>
    fetchJSON(`/google/gmail/importance${googleAccountQuery(account)}`),
  updateGmailImportanceSettings: (
    data: {
      enabled?: boolean;
      windowDays?: 1 | 7 | 30;
      autoScan?: 'off' | 'hourly' | 'every6h' | 'daily';
    },
    { account }: { account?: string } = {},
  ) =>
    fetchJSON(`/google/gmail/importance/settings${googleAccountQuery(account)}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  startGmailImportanceScan: (
    data: { windowDays?: 1 | 7 | 30 } = {},
    { account }: { account?: string } = {},
  ) =>
    fetchJSON(`/google/gmail/importance/scan${googleAccountQuery(account)}`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  dismissGmailImportantThread: (threadId: string, { account }: { account?: string } = {}) =>
    fetchJSON(
      `/google/gmail/importance/threads/${encodeURIComponent(threadId)}/dismiss${googleAccountQuery(account)}`,
      { method: 'POST' },
    ),
  // The one linked Workspace account Google Chat runs as.
  getGoogleChatAccount: () => fetchJSON('/google/chat/account'),
  setGoogleChatAccount: (accountId: string) =>
    fetchJSON('/google/chat/account', { method: 'PUT', body: JSON.stringify({ accountId }) }),
  // Agent-written Google Chat replies held for the owner's approval.
  listGoogleChatDrafts: ({ sessionId, spaceId }: { sessionId?: string; spaceId?: string } = {}) => {
    const params = new URLSearchParams();
    if (sessionId) params.set('sessionId', sessionId);
    if (spaceId) params.set('spaceId', spaceId);
    const qs = params.toString();
    return fetchJSON(`/google/chat/drafts${qs ? `?${qs}` : ''}`);
  },
  // Each action names the draft revision the user reviewed; the server refuses
  // it (409 google_chat_draft_changed) if the text changed since.
  editGoogleChatDraft: (draftId: string, revision: number, text: string) =>
    fetchJSON(`/google/chat/drafts/${encodeURIComponent(draftId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ text, revision }),
    }),
  approveGoogleChatDraft: (draftId: string, revision: number, text?: string) =>
    fetchJSON(`/google/chat/drafts/${encodeURIComponent(draftId)}/approve`, {
      method: 'POST',
      body: JSON.stringify(text === undefined ? { revision } : { revision, text }),
    }),
  discardGoogleChatDraft: (draftId: string, revision: number) =>
    fetchJSON(`/google/chat/drafts/${encodeURIComponent(draftId)}/discard`, {
      method: 'POST',
      body: JSON.stringify({ revision }),
    }),
  listGoogleChatSpaces: ({
    pageSize,
    pageToken,
  }: { pageSize?: number; pageToken?: string } = {}) => {
    const params = new URLSearchParams();
    if (pageSize) params.set('pageSize', String(pageSize));
    if (pageToken) params.set('pageToken', pageToken);
    const qs = params.toString();
    return fetchJSON(`/google/chat/spaces${qs ? `?${qs}` : ''}`);
  },
  listGoogleChatMessages: (
    spaceId: string,
    {
      pageSize,
      pageToken,
      order,
    }: { pageSize?: number; pageToken?: string; order?: 'asc' | 'desc' } = {},
  ) => {
    const params = new URLSearchParams();
    if (pageSize) params.set('pageSize', String(pageSize));
    if (pageToken) params.set('pageToken', pageToken);
    if (order) params.set('order', order);
    const qs = params.toString();
    return fetchJSON(
      `/google/chat/spaces/${encodeURIComponent(spaceId)}/messages${qs ? `?${qs}` : ''}`,
    );
  },
  sendGoogleChatMessage: (spaceId: string, data: { text?: string; threadName?: string }) =>
    fetchJSON(`/google/chat/spaces/${encodeURIComponent(spaceId)}/messages`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  // Slack inbox: the user's own Slack accounts, one per workspace.
  listSlackConnections: (): Promise<{ connections: SlackConnectionWire[] }> =>
    fetchJSON('/me/slack/connections'),
  connectSlack: (token: string): Promise<{ connection: SlackConnectionWire }> =>
    fetchJSON('/me/slack/connections', { method: 'POST', body: JSON.stringify({ token }) }),
  disconnectSlack: (connectionId: string) =>
    fetchJSON(`/me/slack/connections/${encodeURIComponent(connectionId)}`, { method: 'DELETE' }),
  listSlackConversations: (
    connectionId: string,
  ): Promise<{ conversations: SlackConversationWire[]; truncated: boolean }> =>
    fetchJSON(`/me/slack/connections/${encodeURIComponent(connectionId)}/conversations`),
  setSlackInboxChannel: (connectionId: string, channelId: string, inInbox: boolean) =>
    fetchJSON(`/me/slack/connections/${encodeURIComponent(connectionId)}/channels/${channelId}`, {
      method: 'PUT',
      body: JSON.stringify({ inInbox }),
    }),
  listSlackMentions: (connectionId: string): Promise<{ messages: SlackMessageWire[] }> =>
    fetchJSON(`/me/slack/connections/${encodeURIComponent(connectionId)}/mentions`),
  listSlackMessages: (
    connectionId: string,
    channelId: string,
    { threadTs, before }: { threadTs?: string | null; before?: string } = {},
  ): Promise<SlackMessageView> => {
    const params = new URLSearchParams();
    if (threadTs) params.set('threadTs', threadTs);
    if (before) params.set('before', before);
    const qs = params.toString();
    return fetchJSON(
      `/me/slack/connections/${encodeURIComponent(connectionId)}/conversations/${channelId}/messages${qs ? `?${qs}` : ''}`,
    );
  },
  sendSlackMessage: (
    connectionId: string,
    channelId: string,
    data: { text: string; threadTs?: string },
  ) =>
    fetchJSON(
      `/me/slack/connections/${encodeURIComponent(connectionId)}/conversations/${channelId}/messages`,
      { method: 'POST', body: JSON.stringify(data) },
    ),
  listSlackDrafts: (sessionId?: string | null): Promise<{ drafts: SlackDraftWire[] }> =>
    fetchJSON(`/me/slack/drafts${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`),
  approveSlackDraft: (draftId: string, revision: number, text?: string) =>
    fetchJSON(`/me/slack/drafts/${encodeURIComponent(draftId)}/approve`, {
      method: 'POST',
      body: JSON.stringify(text === undefined ? { revision } : { revision, text }),
    }),
  discardSlackDraft: (draftId: string, revision: number) =>
    fetchJSON(`/me/slack/drafts/${encodeURIComponent(draftId)}/discard`, {
      method: 'POST',
      body: JSON.stringify({ revision }),
    }),
  getGoogleChatSettings: () => fetchJSON('/google/chat/settings'),
  setGoogleChatSettings: (data: { autoSendAgentReplies: boolean }) =>
    fetchJSON('/google/chat/settings', { method: 'PUT', body: JSON.stringify(data) }),
  // Drive proxy (user-scoped, drive.file only). Lists and creates
  // app-accessible Drive / Docs files. Tokens stay server-side.
  listGoogleDriveFiles: ({ q, pageSize, pageToken, orderBy, driveId }: any = {}) => {
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (pageSize) params.set('pageSize', String(pageSize));
    if (pageToken) params.set('pageToken', pageToken);
    if (orderBy) params.set('orderBy', orderBy);
    if (driveId) params.set('driveId', driveId);
    const qs = params.toString();
    return fetchJSON(`/google/drive/files${qs ? `?${qs}` : ''}`);
  },
  getGoogleDriveFile: (fileId: any) =>
    fetchJSON(`/google/drive/files/${encodeURIComponent(fileId)}`),
  createGoogleDriveFile: (data: any) =>
    fetchJSON('/google/drive/files', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  // Sheets proxy (user-scoped). Tokens stay server-side; clients never hold them.
  getGoogleSpreadsheet: (spreadsheetId: any) =>
    fetchJSON(`/google/sheets/${encodeURIComponent(spreadsheetId)}`),
  readGoogleSheetValues: (
    spreadsheetId: any,
    { range, majorDimension, valueRenderOption, dateTimeRenderOption }: any,
  ) => {
    const params = new URLSearchParams();
    params.set('range', range);
    if (majorDimension) params.set('majorDimension', majorDimension);
    if (valueRenderOption) params.set('valueRenderOption', valueRenderOption);
    if (dateTimeRenderOption) params.set('dateTimeRenderOption', dateTimeRenderOption);
    return fetchJSON(
      `/google/sheets/${encodeURIComponent(spreadsheetId)}/values?${params.toString()}`,
    );
  },
  updateGoogleSheetValues: (spreadsheetId: any, data: any) =>
    fetchJSON(`/google/sheets/${encodeURIComponent(spreadsheetId)}/values`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  appendGoogleSheetValues: (spreadsheetId: any, data: any) =>
    fetchJSON(`/google/sheets/${encodeURIComponent(spreadsheetId)}/values/append`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  // Per-user engine/model overrides per agent.
  getMyAgentEngineOverrides: () => fetchJSON('/auth/me/agent-engine-overrides'),
  putMyAgentEngineOverride: (agentId: any, data: any) =>
    fetchJSON(`/auth/me/agent-engine-overrides/${agentId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  deleteMyAgentEngineOverride: (agentId: any) =>
    fetchJSON(`/auth/me/agent-engine-overrides/${agentId}`, { method: 'DELETE' }),
  getMyAgentModelOverrides: () => fetchJSON('/auth/me/agent-model-overrides'),
  putMyAgentModelOverride: (agentId: any, data: any) =>
    fetchJSON(`/auth/me/agent-model-overrides/${agentId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  deleteMyAgentModelOverride: (agentId: any) =>
    fetchJSON(`/auth/me/agent-model-overrides/${agentId}`, { method: 'DELETE' }),
  getInvites: () => fetchJSON('/auth/invites'),
  createInvite: (data: any) =>
    fetchJSON('/auth/invites', { method: 'POST', body: JSON.stringify(data) }),
  sendInviteEmail: (token: any) =>
    fetchJSON(`/auth/invites/${encodeURIComponent(token)}/email`, { method: 'POST' }),
  revokeInvite: (token: any) =>
    fetchJSON(`/auth/invites/${encodeURIComponent(token)}`, { method: 'DELETE' }),
  previewInvite: (token: any) => fetchJSON(`/auth/invites/${encodeURIComponent(token)}`),
  acceptInvite: (token: any, data: any) =>
    fetchJSON(`/auth/invites/${encodeURIComponent(token)}/accept`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  // Finalize Code Changes — design doc: finalize-code-changes-architecture-v0
  // Returns the most-recent finalize_runs row for a session, or `{ run: null }`
  // when none exists yet. Used by the mobile FinalizeButton for both initial
  // load and (as a polling fallback) live-state tracking — there's no WS
  // bridge for `finalize_run_*` events on mobile yet.
  // `includeStale=0` skips the server's `git rev-parse HEAD` spawn — mobile
  // consumes only `run`/`steps`, not `stale`, and the spawn on this poll's
  // hot path delays queued step rows during a busy run.
  getLatestFinalizeRunForSession: (sessionId: any) =>
    fetchJSON(`/sessions/${sessionId}/finalize-runs/latest?includeStale=0`),
  getSessionWorktreeChanges: (sessionId: any) =>
    fetchJSON(`/sessions/${sessionId}/worktree-changes`),
  // Kick off a finalize run for a card-linked session. Server returns the
  // run id + status (and a `reused` flag when the existing non-terminal row
  // was returned). Throws on 409 in_flight / 400 no_session etc.
  startFinalizeRun: (projectId: any, cardId: any, body: FinalizeStartBody = {}) =>
    fetchJSON(`/projects/${projectId}/cards/${cardId}/finalize`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  /** The session's latest on-demand review (a review outside Finalize). */
  getOnDemandReview: (
    sessionId: string,
  ): Promise<{
    review: OnDemandReviewSummary | null;
    running: boolean;
    baseChoice?: string | null;
  }> => fetchJSON(`/sessions/${encodeURIComponent(sessionId)}/on-demand-review`),
  /**
   * `baseBranch`: a name reviews against it, null against the default and
   * forgets the remembered branch, absent against the remembered one.
   */
  startOnDemandReview: (
    sessionId: string,
    opts: { engine?: string; rememberEngine?: boolean; baseBranch?: string | null } = {},
  ): Promise<{ review: OnDemandReviewSummary; alreadyRunning: boolean }> =>
    fetchJSON(`/sessions/${encodeURIComponent(sessionId)}/on-demand-review`, {
      method: 'POST',
      body: JSON.stringify({
        ...(opts.engine ? { engine: opts.engine, rememberEngine: !!opts.rememberEngine } : {}),
        ...(opts.baseBranch !== undefined ? { baseBranch: opts.baseBranch } : {}),
      }),
    }),
  /** Branches the session's review can compare against, read on the machine with the code. */
  listOnDemandReviewBranches: (sessionId: string, query = ''): Promise<OnDemandReviewBranches> =>
    fetchJSON(
      `/sessions/${encodeURIComponent(sessionId)}/on-demand-review/branches${
        query.trim() ? `?q=${encodeURIComponent(query.trim())}` : ''
      }`,
    ),
  cancelOnDemandReview: (sessionId: string): Promise<{ review: OnDemandReviewSummary }> =>
    fetchJSON(`/sessions/${encodeURIComponent(sessionId)}/on-demand-review/cancel`, {
      method: 'POST',
      body: '{}',
    }),
  /** The runs a passed run waited behind, named where this person may see them. */
  getLandingWaitRuns: (sessionId: string, messageId: string): Promise<LandingWaitRuns> =>
    fetchJSON(
      `/sessions/${encodeURIComponent(sessionId)}/finalize/landing-waits/${encodeURIComponent(messageId)}`,
    ),
  /** Decide a Finalize run that stopped on a disputed finding: `agent` drops it, `reviewer` has it fixed. */
  ruleOnDispute: (sessionId: string, runId: string, ruling: 'agent' | 'reviewer') =>
    fetchJSON(`/sessions/${sessionId}/finalize/dispute-ruling`, {
      method: 'POST',
      body: JSON.stringify({ runId, ruling }),
    }),
  /** Answer a Finalize run that stopped because review kept blocking on the same file. */
  chooseStuckReview: (sessionId: string, runId: string, choice: 'ship' | 'keep_fixing') =>
    fetchJSON(`/sessions/${sessionId}/finalize/convergence-choice`, {
      method: 'POST',
      body: JSON.stringify({ runId, choice }),
    }),
  startFinalizeRunForSession: (projectId: any, sessionId: any, body: FinalizeStartBody = {}) =>
    fetchJSON(`/projects/${projectId}/sessions/${sessionId}/finalize`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  // Cancel an in-flight finalize run. v0 is "UI-only cancel" — the server
  // flips the DB row to `cancelled`; the orchestrator does not currently
  // honor an out-of-process cancel. Returns 200 `{ ok: true, status }`.
  cancelFinalizeRun: (projectId: any, runId: any) =>
    fetchJSON(`/projects/${projectId}/finalize/${runId}/cancel`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  // Push a finalized run's branch and open a PR (Push to Agent Hub / GitHub).
  // `force: true` pushes even when review + checks have not both passed.
  pushSessionToGithub: (projectId: any, sessionId: any, { force = false }: any = {}) =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/push-to-github`,
      { method: 'POST', body: JSON.stringify({ force }) },
    ),
  pushFinalizeRun: (projectId: any, runId: any, { force = false }: any = {}) =>
    fetchJSON(`/projects/${projectId}/finalize/${runId}/push`, {
      method: 'POST',
      body: JSON.stringify({ force }),
    }),
  // Reviewer findings for a finalize run. Returns
  // `{ threads: [...], reviewer_verdict: 'approved'|'changes_requested'|null }`.
  // "Turn into a check": start a correction-to-check session on the project's
  // Dev agent from a user message or a reviewer finding (thread id accepted).
  startCorrectionCheck: (body: { sourceType: 'message' | 'finding'; sourceId: string }) =>
    fetchJSON('/correction-checks', { method: 'POST', body: JSON.stringify(body) }),
  // Check suggestions for repeated reviewer findings (run-scoped list,
  // dismiss / undo, per-project threshold).
  getRunCheckSuggestions: (runId: string) =>
    fetchJSON(`/finalize-runs/${encodeURIComponent(runId)}/check-suggestions`),
  dismissCheckSuggestion: (projectId: string, findingKey: string) =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/finding-check-suggestions/${encodeURIComponent(findingKey)}/dismissal`,
      { method: 'POST' },
    ),
  undoDismissCheckSuggestion: (projectId: string, findingKey: string) =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/finding-check-suggestions/${encodeURIComponent(findingKey)}/dismissal`,
      { method: 'DELETE' },
    ),
  getFindingCheckSettings: (projectId: string) =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/finding-check-suggestions/settings`),
  setFindingCheckThreshold: (projectId: string, threshold: number) =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/finding-check-suggestions/settings`, {
      method: 'PUT',
      body: JSON.stringify({ threshold }),
    }),
  getReviewerThreads: (projectId: any, runId: any) =>
    fetchJSON(`/projects/${projectId}/finalize/${runId}/reviewer-threads`),
  // One CI step's captured log; `formal_trace` is set for a failed
  // formal-verify step (the parsed counterexample).
  getFinalizeStepOutput: (projectId: string, runId: string, stepIndex: number) =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/finalize/${encodeURIComponent(runId)}/steps/${stepIndex}/output`,
    ),
  /** The round one QA run belongs to: every case with its evidence so far. */
  getFinalizeQaRound: (sessionId: string, qaRunId: string): Promise<FinalizeQaRoundResponse> =>
    fetchJSON(
      `/sessions/${encodeURIComponent(sessionId)}/finalize-qa?qaRunId=${encodeURIComponent(qaRunId)}`,
    ),
  getFinalizeQaEnvironmentLog: (
    sessionId: string,
    environmentId: string,
  ): Promise<{ status: string; detail: string | null; lines: string[] }> =>
    fetchJSON(
      `/sessions/${encodeURIComponent(sessionId)}/finalize-qa/environments/${encodeURIComponent(environmentId)}/log`,
    ),
  // Finalize Code Changes — `.agent-hub/ci.yaml` setup wizard. Spawns a
  // guided chat session loaded with the `finalize-setup` skill. Returns
  // `{ sessionId, agentId, draft, session, target }`. Mirrors the web
  // client's `api.startFinalizeWizard`. Settings → Finalize on mobile is
  // the entry point; the wizard itself runs in the existing chat surface.
  startFinalizeWizard: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/finalize/setup-wizard`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  // Message events (for session timeline)
  getMessageEvents: (messageId: any) => fetchJSON(`/messages/${messageId}/events`),
  // Delegations
  getDelegations: (messageId: any) => fetchJSON(`/delegations/${messageId}`),
  getSessionDelegations: (sessionId: any) => fetchJSON(`/sessions/${sessionId}/delegations`),
  // Handoffs — DB rows for <handoff> blocks emitted from this session.
  // Used by HandoffCard to resolve the target session id and render a
  // tappable "Open session" link + status pill (pending / delivered / failed).
  getSessionHandoffs: (sessionId: any) => fetchJSON(`/sessions/${sessionId}/handoffs`),
  // Queue
  getSessionQueue: (sessionId: any) => fetchJSON(`/sessions/${sessionId}/queue`),
  // Kanban Board
  // Pass `{ limit }` to opt into per-column pagination: `cards` is capped to the
  // first `limit` cards per column (keyset-ordered) and the response gains a
  // `cursors` map `{ [columnId]: nextCursor|null }` (plus the always-present
  // `counts` map) for seeding per-column infinite scroll. Omit `limit` for the
  // full board (backward compatible).
  getProjectBoard: (projectId: any, opts: any = {}) => {
    const params = new URLSearchParams();
    if (opts.limit != null) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return fetchJSON(`/projects/${projectId}/board${qs ? `?${qs}` : ''}`);
  },
  // One keyset page of a single column's cards. `cursor` is the opaque token
  // from a prior `nextCursor` (or the board's `cursors` map). Returns
  // `{ cards, nextCursor, total }`.
  getColumnCards: (projectId: any, columnId: any, opts: any = {}) => {
    const params = new URLSearchParams();
    if (opts.cursor) params.set('cursor', opts.cursor);
    if (opts.limit != null) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return fetchJSON(`/projects/${projectId}/board/columns/${columnId}/cards${qs ? `?${qs}` : ''}`);
  },
  createKanbanColumn: (projectId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/board/columns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    }),
  updateKanbanColumn: (projectId: any, columnId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/board/columns/${columnId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    }),
  deleteKanbanColumn: (projectId: any, columnId: any) =>
    fetchJSON(`/projects/${projectId}/board/columns/${columnId}`, {
      method: 'DELETE',
    }),
  createKanbanCard: (projectId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/board/cards`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    }),
  updateKanbanCard: (projectId: any, cardId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/board/cards/${cardId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    }),
  moveKanbanCard: (projectId: any, cardId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/board/cards/${cardId}/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    }),
  deleteKanbanCard: (projectId: any, cardId: any) =>
    fetchJSON(`/projects/${projectId}/board/cards/${cardId}`, { method: 'DELETE' }),
  addCardBlocker: (projectId: any, cardId: any, blockedByCardId: any) =>
    fetchJSON(`/projects/${projectId}/board/cards/${cardId}/blockers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blockedByCardId }),
    }),
  removeCardBlocker: (projectId: any, cardId: any, blockedByCardId: any) =>
    fetchJSON(`/projects/${projectId}/board/cards/${cardId}/blockers/${blockedByCardId}`, {
      method: 'DELETE',
    }),
  // Assign a kanban card to an agent. Server spawns a new session tied to the
  // card, moves the card into "In Progress", and returns `{ sessionId, ... }`.
  // Mirrors the web client's `api.assignCard`.
  assignCard: (projectId: any, cardId: any, agentId: any, opts: any = {}) => {
    const body: Record<string, any> = { agentId };
    if (opts.model != null && String(opts.model).trim()) body.model = String(opts.model).trim();
    if (opts.engine != null && String(opts.engine).trim()) body.engine = String(opts.engine).trim();
    if (typeof opts.autoMerge === 'boolean') body.autoMerge = opts.autoMerge;
    if (opts.comment != null && String(opts.comment).trim())
      body.comment = String(opts.comment).trim();
    // Required by the server to re-assign a card that already shipped (Done
    // column or merged PR). Single-card actions send it; bulk assign does not.
    if (opts.reopen === true) body.reopen = true;
    return fetchJSON(`/projects/${projectId}/board/cards/${cardId}/assign`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },
  /** Start one To Do ticket's session in its epic, whether or not the epic is running. */
  startCardInEpic: (projectId: string, cardId: string) =>
    fetchJSON(`/projects/${projectId}/board/cards/${cardId}/start-in-epic`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  // Clear a card's assignee and detach any linked session. Mirrors the web
  // client's `api.unassignCard`.
  unassignCard: (projectId: any, cardId: any) =>
    fetchJSON(`/projects/${projectId}/board/cards/${cardId}/unassign`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  getCardComments: (projectId: any, cardId: any) =>
    fetchJSON(`/projects/${projectId}/board/cards/${cardId}/comments`),
  addCardComment: (projectId: any, cardId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/board/cards/${cardId}/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    }),
  // Epics
  listSignals: (projectId: string, query: SignalListQuery = {}): Promise<SignalList> => {
    const params = new URLSearchParams(
      Object.entries(query).map(([key, value]) => [key, String(value)]),
    );
    return fetchJSON(`/projects/${encodeURIComponent(projectId)}/signals?${params}`);
  },
  getSignalOwners: (projectId: string): Promise<SignalOwnerList> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/signals/owners`),
  getEpics: (projectId: any) => fetchJSON(`/projects/${projectId}/board/epics`),
  getProjectDesktopRunners: (
    projectId: string,
  ): Promise<{ runners: SectionRunner[]; detachedMachineIds?: string[] }> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/desktop-runners`),
  detachProjectMachine: (
    projectId: string,
    machineId: string,
  ): Promise<{ ok: true; machineId: string }> =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/desktop-runners/${encodeURIComponent(machineId)}/detach`,
      { method: 'POST' },
    ),
  moveSession: (
    sessionId: string,
    body: { to: 'cloud' } | { to: 'machine'; machineId: string },
  ): Promise<{ ok: true; message: string }> =>
    fetchJSON(`/sessions/${encodeURIComponent(sessionId)}/move`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  createEpic: (projectId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/board/epics`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateEpic: (projectId: any, epicId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/board/epics/${epicId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  deleteEpic: (projectId: any, epicId: any) =>
    fetchJSON(`/projects/${projectId}/board/epics/${epicId}`, { method: 'DELETE' }),
  getEpicPulls: (projectId: any, epicId: any) =>
    fetchJSON(`/projects/${projectId}/board/epics/${epicId}/pulls`),
  getEpicRunTarget: (projectId: string, epicId: string) =>
    fetchJSON(`/projects/${projectId}/board/epics/${epicId}/run-target`),
  setEpicRunTarget: (
    projectId: string,
    epicId: string,
    target: { kind: 'cloud' } | { kind: 'desktop'; machineId: string },
  ) =>
    fetchJSON(`/projects/${projectId}/board/epics/${epicId}/run-target`, {
      method: 'PUT',
      body: JSON.stringify(target),
    }),
  scopeEpic: (projectId: any, epicId: any, data: { agentId?: string } = {}) =>
    fetchJSON(`/projects/${projectId}/board/epics/${epicId}/scope`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  scopeFromNotes: (projectId: any, data: { content: string; title?: string; agentId?: string }) =>
    fetchJSON(`/projects/${projectId}/board/scope-from-notes`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  linkCardToEpic: (projectId: any, cardId: any, epicId: any) =>
    fetchJSON(`/projects/${projectId}/board/cards/${cardId}/epic`, {
      method: 'POST',
      body: JSON.stringify({ epicId }),
    }),
  getAutonomousEpic: (projectId: any) => fetchJSON(`/projects/${projectId}/board/autonomous`),
  // Card templates — server-backed reusable defaults for new cards.
  // Contracts in server/routes/board.ts (/board/card-templates).
  getCardTemplates: (projectId: any) => fetchJSON(`/projects/${projectId}/board/card-templates`),
  createCardTemplate: (projectId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/board/card-templates`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateCardTemplate: (projectId: any, templateId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/board/card-templates/${templateId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  deleteCardTemplate: (projectId: any, templateId: any) =>
    fetchJSON(`/projects/${projectId}/board/card-templates/${templateId}`, {
      method: 'DELETE',
    }),
  // Phases — the epic detail (workbench) screen drives autonomous phase runs.
  // Mirrors the web client's phase methods; server contracts in
  // server/routes/board-phases.ts.
  createPhase: (projectId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/board/phases`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updatePhase: (projectId: any, phaseId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/board/phases/${phaseId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  deletePhase: (projectId: any, phaseId: any) =>
    fetchJSON(`/projects/${projectId}/board/phases/${phaseId}`, { method: 'DELETE' }),
  runPhase: (projectId: any, phaseId: any) =>
    fetchJSON(`/projects/${projectId}/board/phases/${phaseId}/run`, { method: 'POST' }),
  stopPhase: (projectId: any, phaseId: any) =>
    fetchJSON(`/projects/${projectId}/board/phases/${phaseId}/stop`, { method: 'POST' }),
  // Planning: dispatch off, manager and running workers kept.
  pauseEpicForPlanning: (projectId: any, epicId: any) =>
    fetchJSON(`/projects/${projectId}/board/epics/${epicId}/planning`, { method: 'POST' }),
  // Reorder an epic's phases. Pass `phaseIds` for an explicit order, or
  // `sortByDependencies: true` to derive the order from the card blocker graph.
  reorderPhases: (
    projectId: any,
    epicId: string,
    opts: { phaseIds?: string[]; sortByDependencies?: boolean },
  ) =>
    fetchJSON(`/projects/${projectId}/board/phases/reorder`, {
      method: 'POST',
      body: JSON.stringify({ epicId, ...opts }),
    }),
  // Epic spec decisions — the spec-first section of the epic detail screen.
  createSpecItem: (projectId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/board/spec-items`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateSpecItem: (projectId: any, specItemId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/board/spec-items/${specItemId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  decideSpecForMe: (projectId: any, specItemId: any, data: { agentId?: string } = {}) =>
    fetchJSON(`/projects/${projectId}/board/spec-items/${specItemId}/decide-for-me`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  // Session insights — summary panel, skill invocations, worktree diffs.
  // `getSessionSummary` powers the session summary sheet (linked PR, agents,
  // skill usage); `getSessionChangesDiff` returns the unified diff for one
  // file in the session worktree (`file` is the repo-relative path from
  // `getSessionWorktreeChanges`).
  getSessionSummary: (sessionId: any) => fetchJSON(`/sessions/${sessionId}/summary`),
  getSessionSkillInvocations: (sessionId: any) =>
    fetchJSON(`/sessions/${sessionId}/skill-invocations`),
  getSessionChanges: (sessionId: any) => fetchJSON(`/sessions/${sessionId}/changes`),
  // Preview verification evidence for a session, or for the session behind a
  // native PR (`{ sessionId, gate }`, nulls when the PR has no session).
  getSessionVerification: (sessionId: string) =>
    fetchJSON(`/sessions/${encodeURIComponent(sessionId)}/verification`),
  getPullVerification: (projectId: string, prNumber: number | string) =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/pulls/${encodeURIComponent(String(prNumber))}/verification`,
    ),
  /** The session behind a native PR and its first prompt (`{ intent }`, null when none). */
  getPullIntent: (projectId: string, prNumber: number | string) =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/pulls/${encodeURIComponent(String(prNumber))}/intent`,
    ),
  /** Reset the session worktree to its base and clear `changes_ready`. */
  discardSessionChanges: (sessionId: any) =>
    fetchJSON(`/sessions/${sessionId}/discard-changes`, { method: 'POST' }),
  /** Syntax-highlight code blocks on the Hub; the app ships no grammars. */
  highlightCode: (language: string, blocks: string[]) =>
    fetchJSON('/highlight', { method: 'POST', body: JSON.stringify({ language, blocks }) }),
  getSessionChangesDiff: (sessionId: any, file: any) =>
    fetchJSON(`/sessions/${sessionId}/changes/diff?file=${encodeURIComponent(file)}`),
  /** Commits on the session branch since its base: `{ commits, truncated }`. */
  getSessionCommits: (sessionId: string) =>
    fetchJSON(`/sessions/${encodeURIComponent(sessionId)}/changes/commits`),
  /** Files one session commit changed: `{ sha, parentSha, files, truncated }`. */
  getSessionCommitFiles: (sessionId: string, sha: string) =>
    fetchJSON(
      `/sessions/${encodeURIComponent(sessionId)}/changes/commits/${encodeURIComponent(sha)}`,
    ),
  getSessionCommitDiff: (sessionId: string, sha: string, file: string) =>
    fetchJSON(
      `/sessions/${encodeURIComponent(sessionId)}/changes/commits/${encodeURIComponent(sha)}/diff?file=${encodeURIComponent(file)}`,
    ),
  /** One folder of the session's files: `{ path, entries, truncated }`. */
  getSessionFolder: (sessionId: string, path = '') =>
    fetchJSON(
      `/sessions/${encodeURIComponent(sessionId)}/files${path ? `?path=${encodeURIComponent(path)}` : ''}`,
    ),
  /** One file of the session: `{ path, size, tooLarge, binary, content? }`. */
  getSessionFile: (sessionId: string, path: string) =>
    fetchJSON(`/sessions/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent(path)}`),
  // Pull Requests (read-only viewer)
  getProjectPulls: (projectId: any, { state = 'open', limit = 30, page = 1 }: any = {}) => {
    const params = new URLSearchParams();
    if (state) params.set('state', state);
    if (limit) params.set('limit', String(limit));
    if (page && page > 1) params.set('page', String(page));
    const qs = params.toString();
    return fetchJSON(`/projects/${projectId}/pulls${qs ? '?' + qs : ''}`);
  },
  getProjectPullDetail: (projectId: any, number: any) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}`),
  // NOTE: `fetchJSON` on mobile doesn't implement a timeout (unlike the web
  // client). The server-side resolve spawn is fast to initiate (it returns
  // once the session is spawned, not once the agent finishes), so the default
  // React Native fetch timeout is adequate.
  requestPrReviewSession: (projectId: string, prNumber: number, agentId: string) =>
    fetchJSON(`/projects/${projectId}/pulls/${prNumber}/review-session`, {
      method: 'POST',
      body: JSON.stringify({ agentId }),
    }),
  discussPR: (projectId: string, prNumber: number, agentId: string) =>
    fetchJSON(`/projects/${projectId}/pulls/${prNumber}/discuss`, {
      method: 'POST',
      body: JSON.stringify({ agentId }),
    }),
  resolvePR: (projectId: any, prNumber: any, { agentId }: any = {}) =>
    fetchJSON(`/projects/${projectId}/pulls/${prNumber}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ agentId }),
    }),
  // Pull Requests — write surface (web parity). Bodies mirror the web
  // client; see server/routes/pulls-native.ts for the contracts.
  createPull: (projectId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/pulls`, { method: 'POST', body: JSON.stringify(data) }),
  updatePull: (projectId: any, number: any, data: any) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  reopenPull: (projectId: any, number: any) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/reopen`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  // Arm/disarm native PR auto-merge. Returns { pr, merged }.
  setPullAutoMerge: (projectId: any, number: any, enabled: boolean) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/auto-merge`, {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    }),
  // Schedule auto-merge for a device-local wall-clock time (`YYYY-MM-DDTHH:mm`)
  // in `timeZone`; the server converts to UTC. `null` clears the schedule.
  schedulePullAutoMerge: (
    projectId: any,
    number: any,
    localDateTime: string | null,
    timeZone?: string,
  ) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/auto-merge/schedule`, {
      method: 'PUT',
      body: JSON.stringify({ localDateTime, timeZone }),
    }),
  // Merge the base branch into the PR head (GitHub's "Update branch").
  updatePullBranch: (projectId: any, number: any) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/update-branch`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  // Undo a merged PR: commits the inverse on the base branch and pushes the
  // moved branch to the GitHub mirror. Adds a commit; no history rewrite.
  revertPull: (projectId: any, number: any) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/revert`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  // PR environments (keyed by the PR; Hub-hosted and GitHub PRs).
  // Start queues a build at the PR head; poll getPullPreviewState for
  // queued → building → ready/failed.
  startPullPreview: (projectId: any, number: any, opts: any = {}) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/preview/start`, {
      method: 'POST',
      body: JSON.stringify(opts),
    }),
  stopPullPreview: (projectId: any, number: any) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/preview/stop`, { method: 'POST' }),
  getPullPreviewState: (projectId: any, number: any) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/preview/state`),
  /** Boot this session's dev preview (the running app, not the agent browser). */
  startSessionPreview: (sessionId: string, body: { route?: string; reason?: string } = {}) =>
    fetchJSON(`/sessions/${sessionId}/preview/start`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getSessionPreviewState: (sessionId: string) => fetchJSON(`/sessions/${sessionId}/preview/state`),
  mintSessionPreviewTicket: (sessionId: string) =>
    fetchJSON(`/sessions/${sessionId}/preview/ticket`, { method: 'POST' }),
  // The page the human is viewing in the preview, so the agent knows "this page".
  reportSessionPreviewViewing: (
    sessionId: string,
    payload: { route: string | null; title?: string; viewerId: string; seq: number },
  ) =>
    fetchJSON(`/sessions/${sessionId}/preview/viewing`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  // PR environments of a project (Settings) and their cost controls.
  getProjectPrEnvironments: (projectId: string) =>
    fetchJSON(`/projects/${projectId}/pr-environments`),
  updateProjectPrEnvironmentLimits: (
    projectId: string,
    limits: Partial<Record<'maxConcurrent' | 'idleTtlMinutes' | 'maxLifetimeDays', number | null>>,
  ) =>
    fetchJSON(`/projects/${projectId}/pr-environments/limits`, {
      method: 'PUT',
      body: JSON.stringify(limits),
    }),
  // PR environment access (web parity): share links for people outside the
  // Hub, and a single-use member ticket URL for opening it yourself.
  listPrEnvironmentShareLinks: (projectId: string, number: number) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/preview/share-links`),
  createPrEnvironmentShareLink: (
    projectId: string,
    number: number,
    body: { expiresInHours?: number; label?: string },
  ) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/preview/share-links`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  revokePrEnvironmentShareLink: (projectId: string, number: number, linkId: string) =>
    fetchJSON(
      `/projects/${projectId}/pulls/${number}/preview/share-links/${encodeURIComponent(linkId)}`,
      { method: 'DELETE' },
    ),
  openPrEnvironmentAccess: (projectId: string, number: number) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/preview/access`, { method: 'POST' }),
  generatePrEnvironmentSharePassword: (projectId: string) =>
    fetchJSON(`/projects/${projectId}/preview-share/password`, {
      method: 'PUT',
      body: JSON.stringify({ generate: true }),
    }),
  setPrEnvironmentSharePassword: (projectId: string, password: string | null) =>
    fetchJSON(`/projects/${projectId}/preview-share/password`, {
      method: 'PUT',
      body: JSON.stringify({ password }),
    }),
  // `data`: { event: 'APPROVE'|'REQUEST_CHANGES'|'COMMENT', body? }
  submitPullReview: (projectId: any, number: any, data: any) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/reviews`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  // Dismiss a submitted verdict review (GitHub "Dismiss review"). One-way; a
  // reason is required. `data`: { reason }.
  dismissPullReview: (projectId: any, number: any, reviewId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/reviews/${reviewId}/dismiss`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  // `data`: { body, path?, line? } — path+line for inline file comments.
  addPullComment: (projectId: any, number: any, data: any) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/comments`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  // `data`: { filePath, line, side, resolved } — collapses/expands an inline
  // comment thread on a native PR.
  setPullCommentThreadResolved: (projectId: any, number: any, data: any) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/comment-threads/resolve`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  // GitHub PR read proxy — same endpoints the web FileDiffView uses.
  getPrDiff: (prUrl: any) => fetchJSON(`/pr/diff?prUrl=${encodeURIComponent(prUrl)}`),
  getPrFiles: (prUrl: any) => fetchJSON(`/pr/files?prUrl=${encodeURIComponent(prUrl)}`),
  getPrData: (prUrl: any) => fetchJSON(`/pr/data?prUrl=${encodeURIComponent(prUrl)}`),
  mergePr: (prUrl: any) =>
    fetchJSON('/pr/merge', { method: 'POST', body: JSON.stringify({ prUrl }) }),
  closePr: (prUrl: any) =>
    fetchJSON('/pr/close', { method: 'POST', body: JSON.stringify({ prUrl }) }),
  // Notes (project-scoped quick-capture)
  getNotes: (projectId: any, query?: any, limit?: any) =>
    fetchJSON(buildNotesListUrl(projectId, query, limit)),
  getNote: (projectId: any, noteId: any) => fetchJSON(buildNoteUrl(projectId, noteId)),
  createNote: (projectId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/notes`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateNote: (projectId: any, noteId: any, data: any) =>
    fetchJSON(buildNoteUrl(projectId, noteId), {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  deleteNote: (projectId: any, noteId: any) =>
    fetchJSON(buildNoteUrl(projectId, noteId), { method: 'DELETE' }),
  processNote: (projectId: any, date: any, data: any) =>
    fetchJSON(`/projects/${projectId}/notes/${date}/process`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  getJobs: ({ status, type, limit, offset }: any = {}) => {
    const params = new URLSearchParams();
    if (status) params.set('status', status);
    if (type) params.set('type', type);
    if (limit) params.set('limit', String(limit));
    if (offset) params.set('offset', String(offset));
    const qs = params.toString();
    return fetchJSON(`/jobs${qs ? `?${qs}` : ''}`);
  },
  retryJob: (id: any) =>
    fetchJSON(`/jobs/${id}/retry`, { method: 'POST', body: JSON.stringify({}) }),
  deleteJob: (id: any) => fetchJSON(`/jobs/${id}`, { method: 'DELETE' }),

  // Running QA and PR environments (Admin)
  getRunningEnvironments: (): Promise<RunningEnvironmentsWire> =>
    fetchJSON('/running-environments'),
  stopRunningEnvironment: (kind: RunningEnvironmentKind, id: string) =>
    fetchJSON(`/running-environments/${kind}/${encodeURIComponent(id)}/stop`, { method: 'POST' }),
  stopAllQaEnvironments: (): Promise<{ stopped: number }> =>
    fetchJSON('/running-environments/stop-all-qa', { method: 'POST' }),
  getServerLogs: () => fetchJSON('/server-logs'),
  getMe: () => fetchJSON('/auth/me'),
  getUsers: () => fetchJSON('/auth/users'),
  startMfaEnrollment: () =>
    fetchJSON('/auth/me/mfa/enrollment/start', { method: 'POST', body: JSON.stringify({}) }),
  confirmMfaEnrollment: (code: any) =>
    fetchJSON('/auth/me/mfa/enrollment/confirm', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),
  regenerateMfaRecoveryCodes: (code: any) =>
    fetchJSON('/auth/me/mfa/recovery-codes/regenerate', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),
  disableMfa: (code: any) =>
    fetchJSON('/auth/me/mfa/disable', { method: 'POST', body: JSON.stringify({ code }) }),
  resetUserMfa: (userId: any) =>
    fetchJSON(`/auth/users/${encodeURIComponent(userId)}/mfa/reset`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  inviteUser: (data: any) =>
    fetchJSON('/auth/invites', { method: 'POST', body: JSON.stringify(data) }),
  // Support tickets — project-scoped queue, ordered by severity (server-side).
  // `status` is a comma-separated list of lifecycle states; omit for the
  // default open view. `type` optionally narrows to one request type.
  // `approval` (approved | pending | denied) selects which approval bucket of
  // feature requests to show; only meaningful when the project's voting/approval
  // system is enabled, and ignored server-side otherwise.
  getSupportTickets: (projectId: any, status: any, type: any, approval?: any) => {
    const params = new URLSearchParams();
    if (status) params.set('status', status);
    if (type) params.set('type', type);
    if (approval) params.set('approval', approval);
    const qs = params.toString() ? `?${params}` : '';
    return fetchJSON(`/projects/${projectId}/support-tickets${qs}`);
  },
  // Cross-project support overview for the org dashboard. Accepts either a
  // bare status string (legacy) or an options object; `unread: true` keeps
  // only tickets a human hasn't viewed yet (read_at IS NULL).
  getAllSupportTickets: (opts?: any) => {
    const { status, unread } =
      typeof opts === 'string' || opts == null ? { status: opts, unread: false } : opts;
    const params = new URLSearchParams();
    if (status) params.set('status', String(status));
    if (unread) params.set('unread', 'true');
    const qs = params.toString();
    return fetchJSON(`/support-tickets${qs ? `?${qs}` : ''}`);
  },
  getSupportTicket: (projectId: any, id: any) =>
    fetchJSON(`/projects/${projectId}/support-tickets/${id}`),
  // Uploads go through utils/supportTicketAttachments (binary file upload).
  deleteSupportTicketAttachment: (projectId: string, id: string, attachmentId: string) =>
    fetchJSON(`/projects/${projectId}/support-tickets/${id}/attachments/${attachmentId}`, {
      method: 'DELETE',
    }),
  runSupportTicketInvestigation: (projectId: any, id: any, selection: any = {}) =>
    fetchJSON(`/projects/${projectId}/support-tickets/${id}/investigate`, {
      method: 'POST',
      body: JSON.stringify(selection),
    }),
  // Change a ticket's lifecycle status. Pass `wontDoReason` (required by the
  // server) when status is 'wont_do'.
  setSupportTicketStatus: (projectId: any, id: any, status: any, wontDoReason: any) =>
    fetchJSON(`/projects/${projectId}/support-tickets/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(wontDoReason === undefined ? { status } : { status, wontDoReason }),
    }),
  setSupportTicketType: (projectId: any, id: any, type: any) =>
    fetchJSON(`/projects/${projectId}/support-tickets/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ type }),
    }),
  // Re-rate a ticket's severity (critical | high | medium | low). Reorders the
  // queue server-side.
  setSupportTicketSeverity: (projectId: any, id: any, severity: any) =>
    fetchJSON(`/projects/${projectId}/support-tickets/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ severity }),
    }),
  // Approve / deny a feature request (Admin only). status is
  // 'approved' | 'denied' | 'pending'. Only approved requests appear in the
  // main support queue when the project's voting system is on.
  setSupportTicketApproval: (projectId: any, id: any, status: any) =>
    fetchJSON(`/projects/${projectId}/support-tickets/${id}/approval`, {
      method: 'POST',
      body: JSON.stringify({ status }),
    }),
  // Pause / resume voting on a feature request (Admin only). A paused item stays
  // on the voting feed but is not votable (the vote endpoint 409s) and carries
  // voting_paused:true.
  setSupportTicketVotingPause: (projectId: any, id: any, paused: boolean) =>
    fetchJSON(`/projects/${projectId}/support-tickets/${id}/voting-pause`, {
      method: 'POST',
      body: JSON.stringify({ paused }),
    }),
  // Promote a support ticket to a To Do kanban card. The source ticket is
  // RETAINED and flagged `converted`; re-converting 409s.
  convertSupportTicketToCard: (projectId: any, id: any, opts: any = {}) => {
    const body: Record<string, any> = {};
    if (typeof opts.autoMerge === 'boolean') body.autoMerge = opts.autoMerge;
    if (opts.comment != null && String(opts.comment).trim())
      body.comment = String(opts.comment).trim();
    return fetchJSON(`/projects/${projectId}/support-tickets/${id}/convert`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },
  // Link a support ticket to an EXISTING kanban card (the sibling of convert).
  // Stamps the ticket back-link + a comment on the target card, then flags the
  // ticket `converted` (retained, not deleted). 404 if the card isn't on the
  // board; 409 if the ticket is already converted or the card is already linked.
  // Pass `sessionId` instead of `cardId` to link through a session: the server
  // uses the session's card, creating one when the session has none.
  linkSupportTicketToCard: (projectId: any, id: any, opts: any = {}) => {
    const sessionId = String(opts.sessionId || '').trim();
    const body: Record<string, any> = sessionId
      ? { sessionId }
      : { cardId: String(opts.cardId || '').trim() };
    if (opts.comment != null && String(opts.comment).trim())
      body.comment = String(opts.comment).trim();
    return fetchJSON(`/projects/${projectId}/support-tickets/${id}/link-card`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },
  // Search cards (claimed ones omitted) and live sessions a ticket can link to.
  searchSupportTicketLinkTargets: (projectId: string, query: string) => {
    const q = query.trim();
    return fetchJSON(
      `/projects/${projectId}/support-tickets/link-targets${q ? `?q=${encodeURIComponent(q)}` : ''}`,
    );
  },
  // Permanently delete a support ticket. The server emits a
  // support_ticket_deleted WebSocket event so open clients drop the row.
  deleteSupportTicket: (projectId: any, id: any) =>
    fetchJSON(`/projects/${projectId}/support-tickets/${id}`, { method: 'DELETE' }),
  // Unread ticket count (read_at NULL) — drives the Support drawer badge.
  getSupportUnreadCount: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/support-tickets/unread-count`),
  // Mark a single ticket read / unread; each emits support_ticket_updated.
  markSupportTicketRead: (projectId: any, id: any) =>
    fetchJSON(`/projects/${projectId}/support-tickets/${id}/read`, { method: 'POST' }),
  markSupportTicketUnread: (projectId: any, id: any) =>
    fetchJSON(`/projects/${projectId}/support-tickets/${id}/unread`, { method: 'POST' }),
  // Mark every unread ticket in the project read; emits support_tickets_read_all.
  markAllSupportTicketsRead: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/support-tickets/read-all`, { method: 'POST' }),

  /**
   * Spawn a `[Voting Setup]` session in the target project's workspace, seeded
   * with the voting integration task pack. `agentId` must belong to that project.
   * Returns `{ sessionId, agentId, session }`.
   */
  startVotingScaffolder: (projectId: any, opts: { agentId: string; pageNameHint?: string }) =>
    fetchJSON(`/projects/${projectId}/voting/setup-wizard`, {
      method: 'POST',
      body: JSON.stringify({
        agentId: opts.agentId,
        ...(opts.pageNameHint ? { pageNameHint: opts.pageNameHint } : {}),
      }),
    }),

  // Score-ranked voting feed — only `type=feature_request` tickets, sorted by
  // score desc, each carrying a `voting` tally { score, upvotes, downvotes,
  // myVote, comment_count }. Pass the per-device `voterKey` so `myVote` reflects
  // this device's current vote; omit it and myVote is null.
  getVotingItems: (projectId: any, voterKey?: any) => {
    const qs = voterKey ? `?voterKey=${encodeURIComponent(String(voterKey))}` : '';
    return fetchJSON(`/projects/${projectId}/support-tickets/voting${qs}`);
  },
  // Cast, change, or retract a vote on a feature-request ticket. `value` is 1
  // (up), -1 (down), or null (retract). Returns the fresh aggregate { score,
  // upvotes, downvotes, myVote } and emits a support_ticket_vote_updated
  // WebSocket event so other clients reconcile without a refetch.
  castVote: (projectId: any, id: any, voterKey: any, value: any) =>
    fetchJSON(`/projects/${projectId}/support-tickets/${id}/vote`, {
      method: 'PUT',
      body: JSON.stringify({ voterKey, value }),
    }),
  // Anonymous comment thread on a feature-request (or any) support ticket. List
  // returns non-hidden comments oldest-first; each carries an optional free-text
  // `display_name` (no user id is stored).
  getSupportTicketComments: (projectId: any, id: any) =>
    fetchJSON(`/projects/${projectId}/support-tickets/${id}/comments`),
  // Append a comment. `body` is required; `displayName` is optional. The server
  // derives `source` from the caller and broadcasts support_ticket_comment_created.
  addSupportTicketComment: (projectId: any, id: any, opts: any = {}) =>
    fetchJSON(`/projects/${projectId}/support-tickets/${id}/comments`, {
      method: 'POST',
      body: JSON.stringify({ body: opts.body, displayName: opts.displayName }),
    }),
  // Operator soft-delete (hide) a comment. Hub-auth only; broadcasts
  // support_ticket_comment_deleted so other clients drop the row.
  hideSupportTicketComment: (projectId: any, id: any, commentId: any) =>
    fetchJSON(`/projects/${projectId}/support-tickets/${id}/comments/${commentId}`, {
      method: 'DELETE',
    }),
  // Security audit — Dependabot-style dependency findings for a Hub-hosted repo.
  // `status` optionally narrows to one lifecycle state (open | fixed |
  // dismissed); omit for all. Returns { findings, openCounts } where openCounts
  // is the per-severity tally of OPEN findings that drives the Security badge.
  // Pinned to category=dependency: this screen renders dependency rows only, and
  // the endpoint also returns secret / code / IaC / cloud scanner findings.
  getSecurityFindings: (projectId: any, status: any) => {
    const params = new URLSearchParams({ category: 'dependency' });
    if (status) params.set('status', status);
    return fetchJSON(`/projects/${projectId}/security-audit/findings?${params.toString()}`);
  },
  // Every category (dependency, secret, code, iac, cloud) in one list, plus
  // `countsByCategory`: open counts by severity per category. The Security
  // screen filters by category client-side.
  listSecurityFindings: (projectId: any, status?: string) => {
    const params = new URLSearchParams();
    if (status) params.set('status', status);
    const qs = params.toString();
    return fetchJSON(`/projects/${projectId}/security-audit/findings${qs ? `?${qs}` : ''}`);
  },
  // Latest run per category and scanner, the in-progress scan (if any), and
  // which scan engines are installed on this Hub.
  getSecurityScanRuns: (projectId: any) => fetchJSON(`/projects/${projectId}/security-audit/runs`),
  // Start a scan of the given categories. Returns 202 at once; progress
  // arrives as security_scan_update WebSocket events and on /runs.
  // `autoPr` also starts a fix session per scanned category once it ends.
  startSecurityScan: (projectId: any, categories: string[], { autoPr }: any = {}) =>
    fetchJSON(`/projects/${projectId}/security-audit/scan`, {
      method: 'POST',
      body: JSON.stringify(autoPr ? { categories, autoPr: true } : { categories }),
    }),
  // Run a dependency security scan now. Admin-only, Hub-hosted projects only.
  // Pass { autoPr: true } (the "Autofix" action) to also dispatch an agent
  // session that resolves the fixable findings, regardless of the project's
  // securityAutoPr.enabled setting. Returns the scan summary (incl. fixSession).
  runSecurityScan: (projectId: any, { autoPr }: any = {}) =>
    fetchJSON(`/projects/${projectId}/security-audit/scan`, {
      method: 'POST',
      body: JSON.stringify(autoPr ? { autoPr: true } : {}),
    }),
  // Dispatch an agent session to resolve the project's open findings (bump +
  // re-resolve lockfile + tests; Finalize opens the PR). Admin-only, Hub-hosted
  // projects only. Returns { sessionId, agentId, findingCount, session }.
  fixSecurityFinding: (projectId: any, id: any) =>
    fetchJSON(`/projects/${projectId}/security-audit/findings/${id}/fix`, {
      method: 'POST',
    }),
  // Dispatch one session per category to resolve ALL its open findings,
  // optionally scoped to a severity threshold. `minSeverity` is a threshold, not
  // an exact match: 'high' covers critical AND high. Admin-only, Hub-hosted
  // projects only. Returns { sessions: [{ category, sessionId, ... }], skipped }.
  fixAllSecurityFindings: (projectId: any, { minSeverity, categories }: any = {}) =>
    fetchJSON(`/projects/${projectId}/security-audit/fix`, {
      method: 'POST',
      body: JSON.stringify({
        ...(minSeverity ? { minSeverity } : {}),
        ...(categories ? { categories } : {}),
      }),
    }),
  // Dismiss (and, unless suppress:false, suppress on future re-scans) a finding.
  // Requires Admin server-side. Returns the updated finding.
  dismissSecurityFinding: (projectId: any, id: any, { reason, suppress }: any = {}) =>
    fetchJSON(`/projects/${projectId}/security-audit/findings/${id}/dismiss`, {
      method: 'POST',
      body: JSON.stringify({
        ...(reason ? { reason } : {}),
        ...(suppress === false ? { suppress: false } : {}),
      }),
    }),
  // Push device registration lives in utils/pushRegistrar.ts (one per saved server).
  // Per-user notification preferences (one matrix for every device).
  getNotificationPreferences: (): Promise<NotificationPreferencesWire> =>
    fetchJSON('/me/notification-preferences'),
  updateNotificationPreferences: (
    categories: NotificationPreferencesPatch,
  ): Promise<NotificationPreferencesWire> =>
    fetchJSON('/me/notification-preferences', {
      method: 'PUT',
      body: JSON.stringify({ categories }),
    }),
  // Notification inbox (the bell)
  notifications: {
    list: (params: { limit?: number; cursor?: string | null } = {}) =>
      fetchJSON(
        `/notifications${infraQuery({ limit: params.limit, cursor: params.cursor ?? undefined })}`,
      ) as Promise<{ items: InboxNotification[]; nextCursor: string | null }>,
    unreadCount: () => fetchJSON('/notifications/unread-count') as Promise<{ count: number }>,
    markRead: (id: string) =>
      fetchJSON(`/notifications/${encodeURIComponent(id)}/read`, {
        method: 'POST',
      }) as Promise<{ notification: InboxNotification; unreadCount: number }>,
    markAllRead: () =>
      fetchJSON('/notifications/read-all', { method: 'POST' }) as Promise<{
        updated: number;
        unreadCount: number;
        readAt: string;
      }>,
  },
  // Wiki
  getWikiPages: (projectId: any) => fetchJSON(`/projects/${projectId}/wiki`),
  getWikiPage: (projectId: any, slug: any) => fetchJSON(`/projects/${projectId}/wiki/${slug}`),
  searchWiki: (projectId: any, query: any) =>
    fetchJSON(`/projects/${projectId}/wiki?q=${encodeURIComponent(query)}`),
  getWikiPagesByCategory: (projectId: any, category: any) =>
    fetchJSON(`/projects/${projectId}/wiki?category=${encodeURIComponent(category)}`),
  createWikiPage: (projectId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/wiki`, { method: 'POST', body: JSON.stringify(data) }),
  updateWikiPage: (projectId: any, slug: any, data: any) =>
    fetchJSON(`/projects/${projectId}/wiki/${slug}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteWikiPage: (projectId: any, slug: any) =>
    fetchJSON(`/projects/${projectId}/wiki/${slug}`, { method: 'DELETE' }),
  scanWiki: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/wiki/scan`, { method: 'POST', body: '{}' }),
  // Wiki files (uploads go through utils/wikiFileTransfer for raw bytes)
  listWikiFiles: (projectId: string) => fetchJSON(`/projects/${projectId}/wiki-files`),
  moveWikiFile: (projectId: string, fileId: string, folder: string) =>
    fetchJSON(`/projects/${projectId}/wiki-files/${fileId}`, {
      method: 'PATCH',
      body: JSON.stringify({ folder }),
    }),
  deleteWikiFile: (projectId: string, fileId: string) =>
    fetchJSON(`/projects/${projectId}/wiki-files/${fileId}`, { method: 'DELETE' }),
};

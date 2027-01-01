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
import type { AlwaysAskKindWire, AutonomyStateWire } from '@shared/utils/projectAutonomySettings';
import type { LandingWaitRuns } from '@shared/utils/finalizeTimeline';
import type { ProductionEnvironmentResponse } from '@shared/utils/productionEnvironment';
import type { ProductionHealthWire } from '@shared/utils/productionHealth';
import type { ProductionDomainResponse } from '@shared/utils/productionDomain';
import type {
  BillingConnectionResponse,
  ConnectStripeInput,
  StripeMode,
} from '@shared/utils/billingConnection';
import type { BillingPlansResponse, PlanCommand } from '@shared/utils/billingPlans';
import type { ProductionEmailResponse } from '@shared/utils/productionEmail';
import type {
  RunningEnvironmentKind,
  RunningEnvironmentsWire,
} from '@shared/utils/runningEnvironments';
import type {
  SlackConnectionWire,
  SlackConversationWire,
  SlackDraftWire,
  SlackMessageView,
  SlackMessageWire,
} from '@shared/utils/slackInbox';
import { saveProjectSettings } from '../../../shared/utils/settingsScopes';
import type { ChromeConnectStateWire } from '@shared/utils/chromeConnect';
import type { SectionRunner } from '@shared/utils/sessionRunSections';
import type {
  ForwardCardCancel,
  OrchestrateLaunchSnapshot,
} from '@shared/utils/orchestrateLaunchClient';
import type { QaHistoryQuery } from '@shared/hooks/useQaHistory';
import type { QaReport } from '@shared/utils/qaReport';
import type { QaRunVideo } from '@shared/utils/qaRunVideo';
import type {
  QaHistoryDetail,
  QaHistoryEntry,
  QaHistoryLink,
  QaHistoryPage,
} from '@shared/utils/qaHistory';
import { gatewayProjectHeaders } from './gatewayProject';
import type { StoredTourState as StoredTourStateWire } from '../tour/types';
import { noteHubAuthFailure } from './hubGatewayStatus';
import type { OnDemandReviewBranches, OnDemandReviewSummary } from '@shared/utils/onDemandReview';
import type { SessionPoller } from '@shared/utils/sessionPoller';
import type { ProjectGroupsWire } from '@shared/utils/projectSwitcher';
import type { OutcomeGroupBy, OutcomesResponse } from '@shared/utils/outcomes';
import type { QualityStatsResponse } from '@shared/utils/qualityStats';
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
import type { FindingCheckSuggestion } from '@shared/utils/correctionCheck';
import type { ServerAgentSkillRef } from '@shared/utils/hub';
import type { HubChannel } from './hubChannels';
import type { ServerAgentSkillOptions } from '@shared/utils/serverAgentSkills';
import type { ProactivePrefsPatch } from '@shared/utils/proactivePrefsQueue';
import type {
  ProactiveOffer,
  ProactiveOfferAction,
  ProactiveMessagingPreference,
  ProactiveOfferStatus,
  ServerAgentProactivePrefs,
} from '@shared/utils/serverAgentProactive';
import type { ChatDigestSaveRequest } from '@shared/utils/chatDigest';
import type { QaEnvironmentInput, QaEnvironmentWire } from '@shared/utils/qaEnvironments';
import type { FinalizeQaSetupWire } from '@shared/utils/finalizeQa';
import type { QaReadinessCheck, QaReadinessState } from '@shared/utils/qaReadiness';
import type { QaSetupLink, QaSetupOffer, QaSetupState } from '@shared/utils/qaSetup';
import type { FinalizeQaRoundResponse } from '@shared/utils/finalizeQaProgress';
import type { SessionFolderListingWire, SessionFolderWire } from '@shared/utils/sessionFolders';
import { getApiBase, getAuthHeaders } from './connection';
import { getToken as getJwt, clearToken, isLocalBundledDeployment } from './auth';
import { normalizeSessionMessagesResponse } from '@shared/utils/sessionMessagesResponse';
import { isDeadSessionResponse } from '@shared/utils/authErrorCodes';
import type { ApiErrorBody, AgentWire, MessageWire, ProjectWire, SessionWire } from '@shared/types';
import type { DeployTriggerEvent } from './deployTriggers';
import type { InfraCardRulePatch, InfraCardRuleWire } from '@shared/utils/infraAlerts';
import type { SignalListQuery } from '@shared/hooks/useSignalList';
import type { SignalList, SignalOwnerList } from '@shared/utils/signals';
import type { InfraServicePackWire } from '@shared/utils/infraPacks';
import type { InfraSpendTrendWire } from '@shared/utils/infraSpend';
import type { BrowserDomainPolicy, BrowserProfileWire } from '@shared/utils/browserProfiles';
import type {
  ApprovalDecision,
  ApprovalRuleWire,
  ApprovalWire,
  CommandApprovalRuleWire,
} from '@shared/utils/approvals';
import type { InfraFleetWire } from '@shared/utils/infraFleet';
import type { InboxNotification } from './notificationTarget';
import type {
  CreateReminderBody,
  ReminderStatus,
  ReminderWire,
  UpdateReminderBody,
} from '@shared/utils/reminders';
import type { QuotaHeadroomResponse } from '@shared/utils/quotaHeadroom';
import type { SessionContextUsage } from '@shared/utils/contextUsage';
import type { FeatureEntry, FeatureMapResponse } from '@shared/utils/featureMap';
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
import type {
  PersonalRule,
  PersonalRulesResponse,
  ProjectRuleResponse,
  ProjectRulesResponse,
  RuleMatchResponse,
  PersonalRuleInput,
} from '@shared/utils/projectRules';

interface CreateDeployTriggerBody {
  event: DeployTriggerEvent;
  branchPattern: string;
  enabled?: boolean;
  meta?: unknown;
}

interface UpdateDeployTriggerBody {
  event?: DeployTriggerEvent;
  branchPattern?: string;
  enabled?: boolean;
  meta?: unknown;
}

interface CreateDeployScheduleBody {
  ref: string;
  cron: string;
  timezone?: string | null;
  enabled?: boolean;
  meta?: unknown;
}

interface UpdateDeployScheduleBody {
  ref?: string;
  cron?: string;
  timezone?: string | null;
  enabled?: boolean;
  meta?: unknown;
}

type NotificationChannelKey = 'in_app' | 'desktop' | 'push';

export interface NotificationCategoryPrefsWire {
  category: string;
  section: string;
  label: string;
  description: string;
  in_app: boolean;
  desktop: boolean;
  push: boolean;
  defaults: Record<NotificationChannelKey, boolean>;
  isDefault: boolean;
}

export interface NotificationPreferencesWire {
  channels: NotificationChannelKey[];
  sections: { id: string; label: string; categories: string[] }[];
  categories: NotificationCategoryPrefsWire[];
}

export type NotificationPreferencesPatch = Record<
  string,
  Partial<Record<NotificationChannelKey, boolean>>
>;

interface UpdateNotificationRoutingBody {
  ticketReleaseEnabled?: boolean;
  releaseDigestEnabled?: boolean;
  meta?: unknown;
}

interface CreateDeployReleaseGateBody {
  ref?: string | null;
  sessionIds?: string[];
  epicIds?: string[];
  enabled?: boolean;
  meta?: unknown;
}

interface UpdateDeployReleaseGateBody {
  ref?: string | null;
  sessionIds?: string[];
  epicIds?: string[];
  enabled?: boolean;
  meta?: unknown;
}

export type {
  QaEnvironmentAccountWire,
  QaEnvironmentInput,
  QaEnvironmentWire,
} from '@shared/utils/qaEnvironments';

export interface QaScreenshotWire {
  id: string;
  filename: string;
  contentType: string;
}

export interface SupportTicketLinkTargetCard {
  id: string;
  short_id: number | null;
  title: string;
  column_name: string;
  session_id: string | null;
  updated_at: string;
}

export interface SupportTicketLinkTargetSession {
  id: string;
  name: string;
  agent_id: string;
  agent_name: string;
  card_id: string | null;
  card_short_id: number | null;
  card_title: string | null;
  updated_at: string;
}

export interface SupportTicketLinkTargets {
  cards: SupportTicketLinkTargetCard[];
  sessions: SupportTicketLinkTargetSession[];
}

/** Todo priority: reuses the kanban-card enum so a promote maps 1:1. */
export type TodoPriority = 'urgent' | 'high' | 'medium' | 'low';
/** Polymorphic link target type (spec TODO-TO-TICKET). */
export type TodoLinkType = 'card' | 'epic' | 'session';

/** Cross-project personal todo (spec TODO-MODEL). Mirrors `UserTodo` server-side. */
export interface UserTodoWire {
  id: string;
  userId: string;
  title: string;
  notes: string;
  status: 'open' | 'done';
  priority: TodoPriority;
  /** Day the user plans to WORK the task (scheduling "do" date, not a deadline). */
  doDate: string | null;
  doStartAt: string | null;
  doEndAt: string | null;
  /** Deprecated: retained for back-compat only; no longer written. Use `doDate`. */
  dueAt: string | null;
  position: number;
  sourceType: 'manual' | 'email' | 'calendar' | 'chat';
  sourceId: string | null;
  sourceMeta: Record<string, unknown> | null;
  /** Polymorphic link (card | epic | session), or null when unlinked. */
  linkedType: TodoLinkType | null;
  linkedId: string | null;
  linkedProjectId: string | null;
  /** Deprecated: superseded by linkedType/linkedId. Kept in sync for a card link. */
  linkedCardId: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Shared organization todo. Mirrors server `OrgTodo`. Unlike `UserTodoWire`
 * there is no per-user ownership — the whole org shares one list. Keyed by
 * `orgId`; `createdByUserId` records who added the row.
 */
export interface OrgTodoWire {
  id: string;
  orgId: string;
  title: string;
  notes: string;
  status: 'open' | 'done';
  priority: TodoPriority;
  /** Day the team plans to WORK the task (scheduling "do" date, not a deadline). */
  doDate: string | null;
  doStartAt: string | null;
  doEndAt: string | null;
  position: number;
  createdByUserId: string | null;
  createdAt: string;
  updatedAt: string;
}

// Personal Dashboard aggregation (GET /api/me/dashboard, /api/me/work). Mirrors
// the server MeDashboardPayload / DashboardWork shapes (server/me-dashboard.ts,
// server/me-dashboard-google.ts) for the User Module home.
export type DashboardCardPriority = 'urgent' | 'high' | 'medium' | 'low';

export interface DashboardWorkCardWire {
  id: string;
  shortId: number | null;
  title: string;
  priority: DashboardCardPriority;
  columnId: string;
  columnName: string;
  isDone: boolean;
  projectId: string;
  projectName: string;
  boardId: string;
  epicId: string | null;
  prUrl: string | null;
  reviewStatus: string | null;
  sessionId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DashboardWorkWire {
  cards: DashboardWorkCardWire[];
  counts: {
    total: number;
    open: number;
    byPriority: Record<DashboardCardPriority, number>;
  };
}

export interface DashboardCalendarEventWire {
  accountId: string;
  accountEmail: string;
  id: string | null;
  summary: string | null;
  location: string | null;
  allDay: boolean;
  start: string | null;
  end: string | null;
  htmlLink: string | null;
  hangoutLink: string | null;
}

export interface DashboardGoogleAccountWire {
  accountId: string;
  email: string;
  isDefault: boolean;
  reconnectRequired: boolean;
  calendarScopeGranted: boolean;
  mailScopeGranted: boolean;
  calendarError: string | null;
  mailError: string | null;
  unread: number | null;
  starred: number | null;
  important: number | null;
}

export interface DashboardGoogleWire {
  configured: boolean;
  connected: boolean;
  email: string | null;
  reconnectRequired: boolean;
  calendar: {
    scopeGranted: boolean;
    date: string | null;
    timeZone: string | null;
    events: DashboardCalendarEventWire[];
    error: string | null;
  };
  mail: {
    scopeGranted: boolean;
    unread: number | null;
    starred: number | null;
    important: number | null;
    messages: DashboardMailMessageWire[];
    error: string | null;
  };
  /** Per-account detail; absent from a server that predates multi-account reads. */
  accounts?: DashboardGoogleAccountWire[];
}

export interface DashboardMailMessageWire {
  accountId: string;
  accountEmail: string;
  id: string | null;
  threadId: string | null;
  from: string | null;
  subject: string | null;
  snippet: string | null;
  date: string | null;
  internalDate: string | null;
  unread: boolean;
}

export interface MeDashboardWire {
  generatedAt: string;
  work: DashboardWorkWire;
  todos: { open: UserTodoWire[]; openCount: number };
  google: DashboardGoogleWire;
}

export interface VoiceTranscriptSummaryWire {
  summary: string;
  engine: string;
  model: string;
}

interface CreateTodoBody {
  title: string;
  notes?: string;
  priority?: TodoPriority;
  doDate?: string | null;
  doStartAt?: string | null;
  doEndAt?: string | null;
  /** Deprecated: retained for back-compat. Prefer `doDate`. */
  dueAt?: string | null;
  // Capture provenance (spec CAPTURE-PROVENANCE) — set when a todo is captured
  // from a Gmail message / Calendar event so it can be traced back to its origin.
  sourceType?: 'manual' | 'email' | 'calendar' | 'chat';
  sourceId?: string | null;
  sourceMeta?: Record<string, unknown> | null;
}

interface UpdateTodoBody {
  title?: string;
  notes?: string;
  status?: 'open' | 'done';
  priority?: TodoPriority;
  doDate?: string | null;
  doStartAt?: string | null;
  doEndAt?: string | null;
  /** Deprecated: retained for back-compat. Prefer `doDate`. */
  dueAt?: string | null;
}

interface CreateOrgTodoBody {
  title: string;
  notes?: string;
  priority?: TodoPriority;
  doDate?: string | null;
  doStartAt?: string | null;
  doEndAt?: string | null;
}

interface UpdateOrgTodoBody {
  title?: string;
  notes?: string;
  status?: 'open' | 'done';
  priority?: TodoPriority;
  doDate?: string | null;
  doStartAt?: string | null;
  doEndAt?: string | null;
}

// Session-scoped flag we set right before a 401-triggered reload so that the
// first request after reload (e.g. the bootstrap `getAuthStatus` probe in
// AuthGate, or the user hitting Login) can't trigger a second reload before
// the UI has a chance to render LoginScreen. Cleared as soon as any request
// succeeds.
const RECENT_401_RELOAD_KEY = 'agent-hub-401-reload';

function recentlyReloadedFor401(): boolean {
  if (typeof sessionStorage === 'undefined') return false;
  try {
    return !!sessionStorage.getItem(RECENT_401_RELOAD_KEY);
  } catch {
    return false;
  }
}

function markReloadedFor401(): void {
  if (typeof sessionStorage === 'undefined') return;
  try {
    sessionStorage.setItem(RECENT_401_RELOAD_KEY, String(Date.now()));
  } catch {
    /* storage full or disabled — proceed without the guard */
  }
}

function clearRecentReloadMarker(): void {
  if (typeof sessionStorage === 'undefined') return;
  try {
    sessionStorage.removeItem(RECENT_401_RELOAD_KEY);
  } catch {
    /* ignore */
  }
}

/** A machine error code (`no_pushable_commits`) rather than human copy. */
const ERROR_CODE_RE = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;

/**
 * Error text for a failed response, as surfaced in toasts.
 *
 * Routes that pair a machine `error` code with a human `message` get the
 * message: "400: no_pushable_commits" tells an operator nothing, while the
 * message it ships with says exactly which state they are in and what to do.
 * Routes whose `error` is already a sentence keep it.
 */
export function errorDetail(body: ApiErrorBody | null, status: number): string {
  const code = typeof body?.error === 'string' ? body.error.trim() : '';
  const message = typeof body?.message === 'string' ? body.message.trim() : '';
  const preferred = code && !ERROR_CODE_RE.test(code) ? code : message || code;
  const detail = preferred || (body ? JSON.stringify(body) : '');
  return detail ? `${status}: ${detail}` : `API error: ${status}`;
}

/** Options passed to fetchJSON — extends RequestInit with a client-side timeout. */
export interface FetchJsonOptions extends Omit<RequestInit, 'signal'> {
  timeout?: number | null;
  signal?: AbortSignal;
}

/** True when `fetch` rejected because AbortSignal.timeout fired. */
export function isFetchTimeoutError(err: unknown): err is Error {
  return err instanceof Error && err.name === 'TimeoutError';
}

/**
 * Human copy for a fetchJSON AbortSignal.timeout. The browser's own
 * message is "The operation was aborted due to timeout" — no method, path,
 * or deadline — which is why these show up as mystery "signal timeout"
 * toasts and console warnings.
 */
export function fetchTimeoutMessage(method: string, url: string, timeoutMs: number): string {
  return `Request timed out after ${timeoutMs}ms: ${method} ${url}`;
}

/**
 * True when a string is a structured `fetchJSON` timeout message minted by
 * `fetchTimeoutMessage` (`Request timed out after <n>ms: <METHOD> <path>`).
 * Used to suppress the raw request-timeout toast globally while leaving
 * domain-specific timeout copy (e.g. "Preview health check timed out") alone.
 */
export function isFetchTimeoutMessage(message: unknown): boolean {
  return typeof message === 'string' && /^Request timed out after \d+ms: \S+ \S/.test(message);
}

export type GoogleChatAttachmentDataRef = {
  attachmentUploadToken: string;
  resourceName?: string;
};
export type GoogleChatUploadedAttachment = {
  attachmentDataRef: GoogleChatAttachmentDataRef;
  contentName: string;
  contentType: string;
  size: number;
};

/** A saved browser profile from `GET /api/me/browser-profiles` (no cookie contents). */

export type { BrowserProfileWire };

export interface BrowserProfileDomainsWire {
  profileId: string;
  domains: Array<{ domain: string; cookieCount: number; hasSiteStorage: boolean }>;
}

/**
 * "Run now" on a channel digest waits for a full LLM generation (5 min cap
 * server-side, possibly retried on a failover engine), so the 15s default
 * cuts it off long before the server is done.
 */
export const DIGEST_RUN_TIMEOUT_MS = 15 * 60_000;

/**
 * `GET /board?limit=all` returns every card on the board, which runs to many
 * megabytes on large projects; 15s is not enough on a slow link.
 */
export const FULL_BOARD_TIMEOUT_MS = 60_000;

/** A remote Hub the local desktop server can call as the user (never carries the key). */
export interface RemoteHubWire {
  id: string;
  url: string;
  label: string;
  keyId: string | null;
  keyPrefix: string;
  mintedByUs: boolean;
  user: { id: string; email: string | null; username: string | null } | null;
  addedAt: string;
  lastVerifiedAt: string | null;
  status: 'ok' | 'signed_out' | 'unreachable';
  statusMessage: string | null;
  /** This machine's desktop runner connection to the Hub (absent outside the desktop app). */
  runner?: {
    allowed: boolean;
    /** Automation started on this Hub may run turns here; absent from older apps (treated as on). */
    automatedTurns?: boolean;
    /** Epic workers this machine runs at once for the Hub; null or absent uses the Hub default. */
    workerSessionCap?: number | null;
    /** The Hub's own default for that cap; null or absent when the Hub has not said. */
    hubWorkerSessionCap?: number | null;
    /** The engine reviews from this Hub run with here; null or absent uses the reviewer agent's. */
    reviewerEngine?: string | null;
    state: 'off' | 'connecting' | 'connected' | 'retrying' | 'stopped';
    message: string | null;
  };
}

export interface RemoteHubReuseCandidateWire {
  url: string;
  kind: 'session' | 'api_key';
}

export interface RemoteHubsListWire {
  available: boolean;
  hubs: RemoteHubWire[];
  reuseCandidates: RemoteHubReuseCandidateWire[];
}

export interface ProjectLinkTransferWire {
  bundleId: string;
  /** `restoring`: unlink replaced local rows and is applying the Hub's copy. */
  phase: 'waiting' | 'uploading' | 'failed' | 'imported' | 'archived' | 'restoring';
  remoteLink: ProjectRemoteLinkWire;
  /** Null while unlinking a project that was added from a Hub. */
  check: ProjectLinkCheckWire | null;
  error: string | null;
}

/** What a Hub project sync changed: local project ids, and Hub ids it could not read. */
export interface HubProjectSyncWire {
  hubId: string;
  added: string[];
  renamed: string[];
  removed: string[];
  skipped: string[];
}

export interface ProjectRemoteLinkWire {
  hubId: string;
  hubUrl: string;
  projectId: string;
  projectName: string;
  gitRemoteName: string;
  /** Absent on older links, which are Hub-hosted. */
  source?: 'hub' | 'github';
  githubRepo?: string;
  linkedAt: string;
  /** The project's data is served by the Hub through the desktop gateway. */
  gateway?: boolean;
  archiveBundleId?: string;
}

export type GitTransportWire = 'https' | 'ssh';

export interface ProjectLinkCheckWire {
  verdict: 'matched' | 'missing' | 'not_git_repo' | 'not_hosted';
  hubId: string;
  hubUrl: string;
  remoteProject: { id: string; name: string };
  source: 'hub' | 'github' | null;
  githubRepo: string | null;
  expectedUrl: string;
  github: { transport: GitTransportWire; urls: Record<GitTransportWire, string> } | null;
  matchedRemote: string | null;
  remotes: { name: string; url: string }[];
  suggestedRemoteName: string;
  message: string;
}

export type RemoteRevokeWire =
  | { status: 'revoked' }
  | { status: 'skipped' }
  | { status: 'failed'; message: string };

async function fetchJSON<T = any>(url: string, options: FetchJsonOptions = {}): Promise<T> {
  const base = getApiBase();
  const authHeaders = getAuthHeaders();
  const { timeout: timeoutOption, ...fetchOpts } = options;
  const timeoutMs =
    timeoutOption === null ? null : !timeoutOption || timeoutOption <= 0 ? 15000 : timeoutOption;
  // Only remap TimeoutError when *we* attached AbortSignal.timeout. A
  // caller-supplied signal (unmount, session switch) must stay an abort.
  const usedOwnTimeout = timeoutMs !== null && !fetchOpts.signal;
  let res: Response;
  try {
    res = await fetch(`${base}${url}`, {
      ...fetchOpts,
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders,
        ...gatewayProjectHeaders(url),
        ...(fetchOpts.headers as Record<string, string> | undefined),
      },
      signal: fetchOpts.signal || (timeoutMs === null ? undefined : AbortSignal.timeout(timeoutMs)),
    });
  } catch (err) {
    if (usedOwnTimeout && isFetchTimeoutError(err)) {
      const timedOut = new Error(fetchTimeoutMessage(fetchOpts.method || 'GET', url, timeoutMs), {
        cause: err,
      });
      // Keep the DOM name so existing `err.name === 'TimeoutError'` checks
      // (and isFetchTimeoutError itself) still match the remapped error.
      timedOut.name = 'TimeoutError';
      throw timedOut;
    }
    throw err;
  }
  if (!res.ok) {
    // The error body can only be read once — parse it up front so both
    // the dead-session check and the thrown detail can use it.
    let errBody: ApiErrorBody | null = null;
    try {
      errBody = (await res.json()) as ApiErrorBody;
    } catch {
      /* response wasn't JSON */
    }
    // Only responses the server explicitly tagged as a dead session clear
    // the token and bounce to LoginScreen. Both statuses are scoped by
    // `code`: an untagged 401 means something other than the caller's own
    // credentials was rejected (an unconnected integration, or a route
    // whose caller has no per-user `users` row — `no_user_identity` from
    // the `/auth/me/*` engine-credential routes, which render an empty
    // state instead), and an untagged 403 is an ordinary permission error.
    // None of those mean the session died, so all surface as errors.
    //
    // Local bundled mode (Electron / `AGENT_HUB_MODE=local`): AuthGate
    // already skips LoginScreen, so a reload cannot recover auth — it
    // only remounts App, re-posts /orgs/:id/switch, and storms the
    // server. Skip the reload; leave the error for the caller.
    //
    // `isLocalBundledDeployment()` is the DEPLOYMENT identity, not an org
    // setting: the server computes the `activeOrgIsLocal` status field as
    // `process.env.AGENT_HUB_MODE === 'local'` and never reads `org.mode`
    // (which is user-editable; see the JSDoc in
    // server/auth.ts). So on a hosted deployment this is false no matter
    // how many orgs are in local mode, and an expired or revoked JWT there
    // still clears the token and bounces to LoginScreen. Pinned by
    // `GET /api/auth/status — activeOrgIsLocal field` in
    // server/routes/auth.test.ts (server half) and the hosted-vs-local
    // pair in utils/api.unauthorized.test.ts (client half).
    const deadSession =
      !isLocalBundledDeployment() && isDeadSessionResponse(res.status, errBody?.code);
    if (deadSession && typeof window !== 'undefined' && !recentlyReloadedFor401()) {
      markReloadedFor401();
      console.warn(
        `[api] dead session on ${fetchOpts.method || 'GET'} ${url} (${res.status}) — clearing token and reloading`,
      );
      if (getJwt()) clearToken();
      window.location.reload();
    }
    // Keep the server's machine-readable code and the HTTP status on the
    // error so callers can branch (e.g. a missing-scope 403) without parsing
    // the message text.
    const error = new Error(errorDetail(errBody, res.status)) as Error & {
      status?: number;
      code?: string;
      helpUrl?: string;
      body?: unknown;
    };
    error.status = res.status;
    error.body = errBody;
    if (typeof errBody?.code === 'string') error.code = errBody.code;
    if (typeof errBody?.helpUrl === 'string') error.helpUrl = errBody.helpUrl;
    // The desktop Hub gateway: the project's Hub needs a sign-in. Listeners
    // raise one prompt per Hub; the caller still gets the error.
    if (res.status === 422 && errBody?.code === 'hub_auth') noteHubAuthFailure(errBody);
    throw error;
  }
  clearRecentReloadMarker();
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

/**
 * AWS Health severity, as classified server-side from the event type category.
 * Mirrors the infra alert severity vocabulary so both surfaces colour alike.
 */
export type InfraHealthSeverity = 'critical' | 'warning' | 'info';

/** AWS Health lifecycle status. Null when AWS omitted it from the payload. */
export type InfraHealthStatusCode = 'open' | 'closed' | 'upcoming' | null;

export interface InfraHealthAffectedEntityWire {
  entityValue: string;
  status?: string | null;
  lastUpdatedMs?: number | null;
}

/** One stored AWS Health event (server `serializeInfraHealthEvent`). */
export interface InfraHealthEventWire {
  id: string;
  projectId: string;
  eventArn: string;
  communicationId: string | null;
  region: string | null;
  deliveryRegion: string | null;
  detailType: string | null;
  service: string | null;
  eventTypeCode: string | null;
  eventTypeCategory: string | null;
  eventScopeCode: string | null;
  statusCode: InfraHealthStatusCode;
  severity: InfraHealthSeverity;
  startTime: number | null;
  endTime: number | null;
  lastUpdated: number | null;
  description: string | null;
  affectedEntities: InfraHealthAffectedEntityWire[];
  affectedEntityCount: number;
  /**
   * True when AWS delivered this copy to the account's *backup* Region rather
   * than the Region the event is about. AWS deliberately fans account-specific
   * events out to a second Region, so a duplicate-looking row is expected.
   */
  backupEvent: boolean;
  page: number | null;
  totalPages: number | null;
  eventTime: number | null;
  receivedAt: number;
}

export interface InfraHealthEventsResponse {
  events: InfraHealthEventWire[];
  total: number;
  /**
   * Whether a live ingest token exists. Distinguishes "the EventBridge rule was
   * never wired up" from "wired up and nothing has happened", which are very
   * different operator next-actions.
   */
  ingestConfigured: boolean;
}

/** Non-secret ingest credential metadata. Never carries the token itself. */
export interface InfraHealthIngestTokenInfoWire {
  projectId: string;
  tokenPrefix: string;
  createdAt: number;
  rotatedAt: number | null;
  revokedAt: number | null;
  lastUsedAt: number | null;
}

export interface InfraHealthIngestResponse {
  token: InfraHealthIngestTokenInfoWire | null;
  ingestPath: string;
  eventPattern: Record<string, readonly string[]>;
}

export interface InfraHealthIngestMintResponse {
  /** Plaintext credential. Returned exactly once and never readable again. */
  token: string;
  info: InfraHealthIngestTokenInfoWire;
  ingestPath: string;
  eventPattern: Record<string, readonly string[]>;
}

export interface InfraHealthIngestRevokeResponse {
  revoked: boolean;
  token: InfraHealthIngestTokenInfoWire | null;
}

/**
 * An unmet precondition between a project and unattended collection, in the
 * order an operator should resolve them. Mirrors `InfraSetupBlocker` in
 * `server/infra-setup-draft.ts`.
 */
export type InfraSetupBlockerWire =
  | 'infra-disabled'
  | 'no-profiles'
  | 'only-sso-profiles'
  | 'no-monitoring-profile'
  | 'storage-unavailable'
  | 'no-scope';

export interface InfraSetupProfileSummaryWire {
  name: string;
  type: 'sso' | 'static' | 'role';
  region?: string | null;
  monitoringCapable: boolean;
}

/**
 * The Hub-side readiness report behind the Infrastructure module's empty state.
 * The endpoint calls AWS zero times (decision INFRA-WIZARD), which is what
 * makes it cheap enough to fetch on every render of the module.
 */
export interface InfraSetupDraftWire {
  projectId: string;
  infraEnabled: boolean;
  profiles: InfraSetupProfileSummaryWire[];
  designatedMonitoringProfile: string | null;
  monitoringProfile: string | null;
  monitoringCapableProfiles: string[];
  storageReady: boolean;
  scopes: Array<Record<string, unknown>>;
  enabledScopeCount: number;
  alertRuleCount: number;
  enabledAlertRuleCount: number;
  blockers: InfraSetupBlockerWire[];
  notes: string[];
}

export interface InfraSetupDraftResponse {
  projectId: string;
  draft: InfraSetupDraftWire;
}

export interface InfraWizardStartResponse {
  sessionId: string;
  agentId: string;
  draft: InfraSetupDraftWire;
  session?: Record<string, unknown>;
}

/**
 * Query string for the infra read routes.
 *
 * Empty and nullish values are dropped rather than sent blank: the server
 * treats `?service=` as a filter for a service literally named the empty
 * string, so a cleared dropdown would return nothing instead of everything.
 */
function infraQuery(params: Record<string, unknown>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    search.set(key, String(value));
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

/** The signed-in user's Server Agent name and instructions. */
export interface ServerAgentSettingsWire {
  name: string;
  instructions: string;
  skills?: ServerAgentSkillRef[];
  builtInSkills?: string[];
  defaultName: string;
  effectiveName: string;
}

/** `?account=` suffix for the Google proxies; empty for the default account. */
function googleAccountQuery(account?: string | null): string {
  return account ? `?account=${encodeURIComponent(account)}` : '';
}

/** GET /api/local-network: the desktop app's network access state. */
export interface LocalNetworkStatusWire {
  networkAccess: boolean;
  boundHost: string;
  port: number;
  restartRequired: boolean;
  pairingTokenSet: boolean;
  pairingTokenCreatedAt: string | null;
  upgradeNoticePending: boolean;
  addresses: string[];
}

export interface DefaultBranchSyncResult {
  status: 'updated' | 'up_to_date' | 'skipped' | 'diverged' | 'dirty' | 'busy' | 'error';
  message: string;
  remote?: string;
  branch?: string;
  checkedAt: string;
}

export interface DefaultBranchSyncState {
  enabled: boolean;
  available: boolean;
  last: DefaultBranchSyncResult | null;
}

/** An upload path naming the session its attachment is for, when known. */
function uploadPath(path: string, sessionId?: string | null): string {
  return sessionId ? `${path}?sessionId=${encodeURIComponent(sessionId)}` : path;
}

async function fetchQaScreenshot(path: string): Promise<Blob> {
  const res = await fetch(`${getApiBase()}${path}`, { headers: getAuthHeaders() });
  if (!res.ok) throw new Error(`Failed to load the screenshot (${res.status})`);
  return res.blob();
}

export const api = {
  // Projects
  getProjects: () => fetchJSON<ProjectWire[]>('/projects'),
  getProject: (projectId: string) => fetchJSON<ProjectWire>(`/projects/${projectId}/settings`),
  createProject: (data: Record<string, unknown>) =>
    fetchJSON<ProjectWire>('/projects', { method: 'POST', body: JSON.stringify(data) }),
  runBackgroundAgent: (projectId: string, agentId: string) =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/background-agents/${encodeURIComponent(agentId)}/run`,
      { method: 'POST', timeout: 120000 },
    ),
  getBackgroundAgentLastRun: (projectId: string, agentId: string) =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/background-agents/${encodeURIComponent(agentId)}/last-run`,
    ),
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
  exportEvidenceLog: async (
    projectId: string,
    query: { from: string; to: string },
    format: EvidenceFormat,
  ): Promise<Blob> => {
    const params = new URLSearchParams({ ...query, format });
    const res = await fetch(
      `${getApiBase()}/projects/${encodeURIComponent(projectId)}/evidence-log/export?${params}`,
      { headers: getAuthHeaders() },
    );
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
    return res.blob();
  },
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
    fetchJSON<AutonomyStateWire>(`/projects/${encodeURIComponent(projectId)}/autonomy`),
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
      timeout: 90_000,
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
      timeout: 90_000,
    }),
  getBillingPlans: (projectId: string): Promise<BillingPlansResponse> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/billing/plans`),
  changeBillingPlans: (projectId: string, command: PlanCommand): Promise<BillingPlansResponse> =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/billing/plans`, {
      method: 'PUT',
      body: JSON.stringify(command),
      timeout: 90_000,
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
    fetchJSON<{ alwaysAsk: AlwaysAskKindWire[] }>(
      `/projects/${encodeURIComponent(projectId)}/autonomy/always-ask`,
    ),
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
      fetchJSON<ProjectWire>(path, { method: 'PATCH', body: JSON.stringify(body) }),
    ),
  listSessionPollers: (sessionId: string) =>
    fetchJSON<{ pollers: SessionPoller[] }>(`/sessions/${sessionId}/pollers`),
  startSessionPoller: (sessionId: string, body: Record<string, unknown>) =>
    fetchJSON<{ poller: SessionPoller; created: boolean }>(`/sessions/${sessionId}/pollers`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  stopSessionPoller: (sessionId: string, id: string) =>
    fetchJSON<{ poller: SessionPoller }>(
      `/sessions/${sessionId}/pollers/${encodeURIComponent(id)}/stop`,
      { method: 'POST' },
    ),
  resumeSessionPoller: (sessionId: string, id: string) =>
    fetchJSON<{ poller: SessionPoller }>(
      `/sessions/${sessionId}/pollers/${encodeURIComponent(id)}/resume`,
      { method: 'POST' },
    ),
  getSessionCredentialRequest: (sessionId: string, requestId: string) =>
    fetchJSON(`/sessions/${sessionId}/credential-requests/${encodeURIComponent(requestId)}`),
  submitSessionCredentialRequest: (
    sessionId: string,
    requestId: string,
    body: Record<string, unknown>,
  ) =>
    fetchJSON(`/sessions/${sessionId}/credential-requests/${encodeURIComponent(requestId)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  // Per-project member assignment (Owner-managed visibility ACL).
  getProjectMembers: (projectId: string) =>
    fetchJSON<{
      projectId: string;
      ownerUserId: string | null;
      visibility: 'shared' | 'private';
      restricted: boolean;
      members: Array<{
        userId: string;
        username: string;
        addedBy: string | null;
        createdAt: string;
      }>;
    }>(`/projects/${projectId}/members`),
  addProjectMember: (projectId: string, userId: string) =>
    fetchJSON<{ projectId: string; userId: string; username: string }>(
      `/projects/${projectId}/members`,
      { method: 'POST', body: JSON.stringify({ userId }) },
    ),
  removeProjectMember: (projectId: string, userId: string) =>
    fetchJSON<{ projectId: string; userId: string; removed: true }>(
      `/projects/${projectId}/members/${encodeURIComponent(userId)}`,
      { method: 'DELETE' },
    ),
  // Org user roster (Admin+). Used to populate the member-assignment picker.
  getOrgUsers: () =>
    fetchJSON<{
      users: Array<{
        id: string | null;
        username?: string;
        email?: string | null;
        role: string;
      }>;
    }>('/auth/users'),
  // Per-user, project-scoped settings (e.g. default Finalize automation level).
  getProjectUserSettings: (projectId: any) => fetchJSON(`/projects/${projectId}/user-settings`),
  updateProjectUserSettings: (projectId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/user-settings`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  getReleaseNotificationSettings: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/release-notification-settings`),
  // Per-project email/deployment logo override.
  getProjectEmailLogo: (projectId: string) => fetchJSON(`/projects/${projectId}/email-logo`),
  updateProjectEmailLogo: (projectId: string, dataUrl: string) =>
    fetchJSON(`/projects/${projectId}/email-logo`, {
      method: 'PUT',
      body: JSON.stringify({ dataUrl }),
    }),
  deleteProjectEmailLogo: (projectId: string) =>
    fetchJSON(`/projects/${projectId}/email-logo`, { method: 'DELETE' }),
  // Rendered branded-email preview (logo + representative digest body).
  getReleaseEmailPreview: (projectId: string) =>
    fetchJSON<{ html: string; subject: string; usingProjectLogo: boolean }>(
      `/projects/${projectId}/release-email-preview`,
    ),
  // Fetch the stored logo bytes (auth-gated route) as an object URL for preview.
  // An <img src> can't attach the auth header, so we fetch + blob it. Returns
  // null when the project has no override. Caller must revoke the URL.
  fetchProjectEmailLogoObjectUrl: async (projectId: string): Promise<string | null> => {
    const res = await fetch(`${getApiBase()}/projects/${projectId}/email-logo/raw`, {
      headers: getAuthHeaders(),
    });
    if (!res.ok) return null;
    const blob = await res.blob();
    return URL.createObjectURL(blob);
  },
  updateReleaseNotificationSettings: (projectId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/release-notification-settings`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  getInfraMetricPacks: (projectId: string) =>
    fetchJSON<{ packs: InfraServicePackWire[] }>(`/projects/${projectId}/infra/metric-packs`),
  // AI infrastructure setup wizard
  // Hub-side readiness only: configured AWS profiles and their types, the
  // monitoring designation, the stored allowlist, and the `blockers[]` still
  // standing between this project and unattended collection. Issues no AWS
  // calls, so the module's empty state can read it freely.
  getInfraSetupDraft: (projectId: string) =>
    fetchJSON<InfraSetupDraftResponse>(`/projects/${projectId}/infra/setup-draft`),
  // Spawn the worktree-backed `[Infra Setup]` session that probes the account
  // read-only and proposes an allowlist. Returns `{ sessionId, agentId, draft }`.
  startInfraWizard: (projectId: string) =>
    fetchJSON<InfraWizardStartResponse>(`/projects/${projectId}/infra/setup-wizard`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  getInfraScopes: (projectId: string) => fetchJSON(`/projects/${projectId}/infra/scopes`),
  updateInfraScopes: (projectId: string, data: Record<string, unknown>) =>
    fetchJSON(`/projects/${projectId}/infra/scopes`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  // Prices a hypothetical allowlist. Persists nothing and issues no AWS calls,
  // so the editor can call it on every edit.
  projectInfraCost: (projectId: string, data: Record<string, unknown>) =>
    fetchJSON(`/projects/${projectId}/infra/cost/projection`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  // Cached AWS spend for the Overview tab. This read never calls AWS: the
  // server answers from a table a cron fills at most three times a day, because
  // `GetCostAndUsage` bills $0.01 per paginated request with no free tier and a
  // read-through cache would charge a cent per page view.
  getInfraSpend: (projectId: string, params: Record<string, unknown> = {}) =>
    fetchJSON<InfraSpendTrendWire>(`/projects/${projectId}/infra/spend${infraQuery(params)}`),
  // Service quota headroom for the Overview tab. Free to call: the server joins
  // limits from the hourly ListServiceQuotas sweep to usage the metric
  // collector already stored, and never touches AWS on this path.
  getInfraQuotas: (projectId: string, params: Record<string, unknown> = {}) =>
    fetchJSON<QuotaHeadroomResponse>(`/projects/${projectId}/infra/quotas${infraQuery(params)}`),
  // AWS Health event timeline for the Overview tab. Ingest-only: the Hub never
  // calls AWS on this path, it reads what an operator-owned EventBridge rule
  // pushed at `/api/infra/health/ingest`. `ingestConfigured` is what lets the
  // timeline tell "the rule was never wired up" apart from "genuinely quiet".
  getInfraHealthEvents: (projectId: string, params: Record<string, unknown> = {}) =>
    fetchJSON<InfraHealthEventsResponse>(
      `/projects/${projectId}/infra/health-events${infraQuery(params)}`,
    ),
  // Non-secret metadata about the ingest credential, plus the exact ingest path
  // and EventBridge pattern the operator has to paste into their own account.
  getInfraHealthIngest: (projectId: string) =>
    fetchJSON<InfraHealthIngestResponse>(`/projects/${projectId}/infra/health-ingest`),
  // Mints (or rotates) the ingest credential. This is the ONLY response that
  // ever carries the plaintext token — it cannot be read back afterwards, so a
  // caller that drops it has to rotate.
  createInfraHealthIngestToken: (projectId: string) =>
    fetchJSON<InfraHealthIngestMintResponse>(`/projects/${projectId}/infra/health-ingest`, {
      method: 'POST',
    }),
  revokeInfraHealthIngestToken: (projectId: string) =>
    fetchJSON<InfraHealthIngestRevokeResponse>(`/projects/${projectId}/infra/health-ingest`, {
      method: 'DELETE',
    }),
  // Opts the project in or out of the billed Cost Explorer poll. Returns the
  // same spend body, so the panel repaints from the response rather than
  // refetching.
  updateInfraSpendConfig: (projectId: string, data: { enabled: boolean }) =>
    fetchJSON<InfraSpendTrendWire>(`/projects/${projectId}/infra/spend/config`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  // Read surface for the Resources and Metrics tabs. Polled on an interval —
  // there is no metric WebSocket (decision INFRA-UI).
  listInfraResources: (projectId: string, params: Record<string, unknown> = {}) =>
    fetchJSON(`/projects/${projectId}/infra/resources${infraQuery(params)}`),
  // The Overview dashboard: every compute resource with its headline series
  // already reduced to a latest value and a sparkline. One request for the
  // whole grid — `getInfraMetricRange` below is one resource and one metric per
  // call, so building this client-side would be resources × metrics requests.
  getInfraFleet: (projectId: string, params: Record<string, unknown> = {}) =>
    fetchJSON<InfraFleetWire>(`/projects/${projectId}/infra/fleet${infraQuery(params)}`),
  listInfraMetricSeries: (projectId: string, resourceKey: string) =>
    fetchJSON(`/projects/${projectId}/infra/metric-series${infraQuery({ resource: resourceKey })}`),
  getInfraMetricRange: (projectId: string, params: Record<string, unknown>) =>
    fetchJSON(`/projects/${projectId}/infra/metrics${infraQuery(params)}`),
  getInfraAlertRouting: (projectId: string) =>
    fetchJSON(`/projects/${projectId}/infra/alert-routing`),
  updateInfraAlertRouting: (projectId: string, data: Record<string, unknown>) =>
    fetchJSON(`/projects/${projectId}/infra/alert-routing`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  listInfraAlertRules: (projectId: string) =>
    fetchJSON<{ rules: InfraCardRuleWire[] }>(`/projects/${projectId}/infra/alert-rules`),
  updateInfraAlertRule: (projectId: string, ruleId: string, patch: InfraCardRulePatch) =>
    fetchJSON<InfraCardRuleWire>(
      `/projects/${projectId}/infra/alert-rules/${encodeURIComponent(ruleId)}`,
      { method: 'PUT', body: JSON.stringify(patch) },
    ),
  resetReleaseNotificationSettings: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/release-notification-settings/reset`, { method: 'POST' }),
  listReleaseDigestRecipients: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/release-notification-settings/recipients`),
  addReleaseDigestRecipient: (projectId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/release-notification-settings/recipients`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateReleaseDigestRecipient: (projectId: any, recipientId: any, data: any) =>
    fetchJSON(
      `/projects/${projectId}/release-notification-settings/recipients/${encodeURIComponent(
        recipientId,
      )}`,
      {
        method: 'PATCH',
        body: JSON.stringify(data),
      },
    ),
  removeReleaseDigestRecipient: (projectId: any, recipientId: any) =>
    fetchJSON(
      `/projects/${projectId}/release-notification-settings/recipients/${encodeURIComponent(
        recipientId,
      )}`,
      { method: 'DELETE' },
    ),
  getProjectBranches: (projectId: any, refresh = false) =>
    fetchJSON(`/projects/${projectId}/branches${refresh ? '?refresh=1' : ''}`),
  createProjectBranch: (projectId: any, name: string) =>
    fetchJSON(`/projects/${projectId}/branches`, {
      method: 'POST',
      body: JSON.stringify({ name }),
    }),
  // Agent Hub-hosted git (gitHost: 'agenthub') — see server/routes/git-host.ts
  getGitHostStatus: (projectId: any) => fetchJSON(`/projects/${projectId}/git-host`),
  enableGitHost: (projectId: any, importFrom?: any) =>
    fetchJSON(`/projects/${projectId}/git-host/enable`, {
      method: 'POST',
      body: JSON.stringify(importFrom ? { importFrom } : {}),
    }),
  disableGitHost: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/git-host/disable`, { method: 'POST' }),
  getGitHostBranches: (projectId: any) => fetchJSON(`/projects/${projectId}/git-host/branches`),
  deleteGitHostBranch: (projectId: any, branch: any) =>
    fetchJSON(`/projects/${projectId}/git-host/branches/${encodeURIComponent(branch)}`, {
      method: 'DELETE',
    }),
  setGitHostDefaultBranch: (projectId: any, branch: any) =>
    fetchJSON(`/projects/${projectId}/git-host/default-branch`, {
      method: 'POST',
      body: JSON.stringify({ branch }),
    }),
  getGitHostCommits: (projectId: any, { branch, limit = 50 }: any = {}) => {
    const params = new URLSearchParams();
    if (branch) params.set('branch', branch);
    params.set('limit', String(limit));
    return fetchJSON(`/projects/${projectId}/git-host/commits?${params}`);
  },
  getGitHostCommitDetail: (projectId: any, sha: any) =>
    fetchJSON(`/projects/${projectId}/git-host/commits/${encodeURIComponent(sha)}`),
  getGitHostReadme: (projectId: any, { branch }: any = {}) => {
    const params = new URLSearchParams();
    if (branch) params.set('branch', branch);
    const qs = params.toString();
    return fetchJSON(`/projects/${projectId}/git-host/readme${qs ? `?${qs}` : ''}`);
  },
  getGitHostTree: (projectId: any, { branch, path = '' }: any = {}) => {
    const params = new URLSearchParams();
    if (branch) params.set('branch', branch);
    if (path) params.set('path', path);
    const qs = params.toString();
    return fetchJSON(`/projects/${projectId}/git-host/tree${qs ? `?${qs}` : ''}`);
  },
  getGitHostFile: (projectId: any, { branch, path }: any) => {
    const params = new URLSearchParams();
    if (branch) params.set('branch', branch);
    params.set('path', path);
    return fetchJSON(`/projects/${projectId}/git-host/file?${params}`);
  },
  getGitHostPaths: (projectId: any, { branch }: any = {}) => {
    const params = new URLSearchParams();
    if (branch) params.set('branch', branch);
    const qs = params.toString();
    return fetchJSON(`/projects/${projectId}/git-host/paths${qs ? `?${qs}` : ''}`);
  },
  // GitHub mirror sync status + on-demand reconcile (two-way sync).
  getGitHostMirror: (projectId: any) => fetchJSON(`/projects/${projectId}/git-host/mirror`),
  reconcileGitHostMirror: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/git-host/mirror/reconcile`, { method: 'POST' }),
  // Mirror target: link an existing GitHub repo, or create one first.
  getGitHostMirrorOwners: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/git-host/mirror/owners`),
  linkGitHostMirror: (projectId: any, body: any) =>
    fetchJSON(`/projects/${projectId}/git-host/mirror/link`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  unlinkGitHostMirror: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/git-host/mirror/link`, { method: 'DELETE' }),
  // Per-user Google connection (Settings -> Account). Never returns tokens.
  getGoogleStatus: () => fetchJSON('/auth/google/status'),
  // Returns { authorizeUrl }; the caller does a full-page redirect to it.
  // `scopes` (string or string[]) requests extra per-surface scopes for
  // incremental consent; identity scopes are always added server-side.
  // `intent: 'add'` links another account (forces Google's account chooser);
  // `accountId` re-consents that specific account.
  startGoogleOAuth: ({
    returnTo,
    scopes,
    intent,
    accountId,
  }: {
    returnTo?: string;
    scopes?: string | string[];
    intent?: 'add' | 'reconnect';
    accountId?: string;
  } = {}) => {
    const params = new URLSearchParams();
    if (returnTo) params.set('returnTo', returnTo);
    if (intent) params.set('intent', intent);
    if (accountId) params.set('accountId', accountId);
    if (scopes) params.set('scopes', Array.isArray(scopes) ? scopes.join(' ') : scopes);
    const qs = params.toString();
    return fetchJSON<{ authorizeUrl: string }>(`/auth/google/start${qs ? `?${qs}` : ''}`);
  },
  disconnectGoogle: () => fetchJSON('/auth/google/connect', { method: 'DELETE' }),
  setDefaultGoogleAccount: (accountId: string) =>
    fetchJSON(`/auth/google/accounts/${encodeURIComponent(accountId)}/default`, {
      method: 'POST',
    }),
  disconnectGoogleAccount: (accountId: string) =>
    fetchJSON(`/auth/google/accounts/${encodeURIComponent(accountId)}`, { method: 'DELETE' }),
  // Personal reminders. Scoped to the caller; writes broadcast `reminder_update`.
  listReminders: (status?: ReminderStatus[] | 'all') => {
    const qs = status ? `?status=${status === 'all' ? 'all' : status.join(',')}` : '';
    return fetchJSON<{ reminders: ReminderWire[] }>(`/me/reminders${qs}`);
  },
  createReminder: (data: CreateReminderBody) =>
    fetchJSON<{ reminder: ReminderWire }>('/me/reminders', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateReminder: (id: string, data: UpdateReminderBody) =>
    fetchJSON<{ reminder: ReminderWire }>(`/me/reminders/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  deleteReminder: (id: string) =>
    fetchJSON<{ ok: true }>(`/me/reminders/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // Cross-project personal todos (spec TODO-MODEL). Scoped server-side to the
  // authenticated user; every write broadcasts `user_todo_update` to the owner.
  listTodos: (status?: 'open' | 'done') => {
    const qs = status ? `?status=${status}` : '';
    return fetchJSON<{ todos: UserTodoWire[] }>(`/me/todos${qs}`);
  },
  createTodo: (data: CreateTodoBody) =>
    fetchJSON<{ todo: UserTodoWire }>('/me/todos', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateTodo: (id: string, data: UpdateTodoBody) =>
    fetchJSON<{ todo: UserTodoWire }>(`/me/todos/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  deleteTodo: (id: string) =>
    fetchJSON<{ ok: true }>(`/me/todos/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // Link a todo to an EXISTING card / epic / session (spec TODO-TO-TICKET LINK
  // op). RBAC-gated server-side (caller must be able to see the target).
  linkTodo: (
    id: string,
    data: { targetType: TodoLinkType; targetId: string; projectId?: string },
  ) =>
    fetchJSON<{ todo: UserTodoWire }>(`/me/todos/${encodeURIComponent(id)}/link`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  unlinkTodo: (id: string) =>
    fetchJSON<{ todo: UserTodoWire }>(`/me/todos/${encodeURIComponent(id)}/link`, {
      method: 'DELETE',
    }),
  // Promote a todo to a NEW project ticket (spec TODO-TO-TICKET PROMOTE op).
  // Creates a real kanban card on the target board (To Do by default), carries
  // over the todo's priority unless overridden, stamps the card's provenance
  // back to the todo, and links the todo to the created card. Returns both.
  promoteTodo: (
    id: string,
    data: { projectId: string; columnId?: string; epicId?: string; priority?: TodoPriority },
  ) =>
    fetchJSON<{ todo: UserTodoWire; card: any }>(`/me/todos/${encodeURIComponent(id)}/promote`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  // Reverse side of the polymorphic link: the caller's own todos that point at
  // a given target (bidirectional display).
  getLinkedTodos: (target: { targetType: TodoLinkType; targetId: string; projectId?: string }) => {
    const params = new URLSearchParams({
      targetType: target.targetType,
      targetId: target.targetId,
    });
    if (target.projectId) params.set('projectId', target.projectId);
    return fetchJSON<{ todos: UserTodoWire[] }>(`/me/todos/linked?${params}`);
  },
  reorderTodos: (orderedIds: string[]) =>
    fetchJSON<{ todos: UserTodoWire[] }>('/me/todos/reorder', {
      method: 'POST',
      body: JSON.stringify({ orderedIds }),
    }),
  // Shared organization todos: one list every member of the org sees and edits
  // (distinct from personal todos, not an aggregation of them). Every write
  // broadcasts `org_todo_update` to the org's members.
  listOrgTodos: (orgId: string, status?: 'open' | 'done') => {
    const qs = status ? `?status=${status}` : '';
    return fetchJSON<{ todos: OrgTodoWire[] }>(`/orgs/${encodeURIComponent(orgId)}/todos${qs}`);
  },
  createOrgTodo: (orgId: string, data: CreateOrgTodoBody) =>
    fetchJSON<{ todo: OrgTodoWire }>(`/orgs/${encodeURIComponent(orgId)}/todos`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateOrgTodo: (orgId: string, id: string, data: UpdateOrgTodoBody) =>
    fetchJSON<{ todo: OrgTodoWire }>(
      `/orgs/${encodeURIComponent(orgId)}/todos/${encodeURIComponent(id)}`,
      { method: 'PUT', body: JSON.stringify(data) },
    ),
  deleteOrgTodo: (orgId: string, id: string) =>
    fetchJSON<{ ok: true }>(`/orgs/${encodeURIComponent(orgId)}/todos/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  reorderOrgTodos: (orgId: string, orderedIds: string[]) =>
    fetchJSON<{ todos: OrgTodoWire[] }>(`/orgs/${encodeURIComponent(orgId)}/todos/reorder`, {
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
    return fetchJSON<MeDashboardWire>(`/me/dashboard${qs ? `?${qs}` : ''}`);
  },
  getMyWork: () => fetchJSON<DashboardWorkWire>('/me/work'),
  getMyTours: () =>
    fetchJSON<{ tours: Array<StoredTourStateWire & { updatedAt: string }> }>('/me/tours'),
  putMyTour: (tourId: string, body: Omit<StoredTourStateWire, 'tourId'>) =>
    fetchJSON<StoredTourStateWire & { updatedAt: string }>(
      `/me/tours/${encodeURIComponent(tourId)}`,
      { method: 'PUT', body: JSON.stringify(body) },
    ),
  getNotificationPreferences: () =>
    fetchJSON<NotificationPreferencesWire>('/me/notification-preferences'),
  updateNotificationPreferences: (categories: NotificationPreferencesPatch) =>
    fetchJSON<NotificationPreferencesWire>('/me/notification-preferences', {
      method: 'PUT',
      body: JSON.stringify({ categories }),
    }),
  getMyBrowserProfiles: () => fetchJSON<{ profiles: BrowserProfileWire[] }>('/me/browser-profiles'),
  getBrowserProfileDomains: (profileId: string) =>
    fetchJSON<BrowserProfileDomainsWire>(
      `/me/browser-profiles/${encodeURIComponent(profileId)}/domains`,
    ),
  clearBrowserProfileDomain: (profileId: string, domain: string) =>
    fetchJSON<BrowserProfileWire>(
      `/me/browser-profiles/${encodeURIComponent(profileId)}/domains/${encodeURIComponent(domain)}`,
      { method: 'DELETE' },
    ),
  deleteBrowserProfile: (profileId: string) =>
    fetchJSON<{ ok: true }>(`/me/browser-profiles/${encodeURIComponent(profileId)}`, {
      method: 'DELETE',
    }),
  // The Connect your Chrome card of a session (the agent's chrome connect op).
  getChromeConnect: (sessionId: string) =>
    fetchJSON<ChromeConnectStateWire>(`/sessions/${encodeURIComponent(sessionId)}/chrome-connect`),
  cancelChromeConnect: (sessionId: string, requestId: string) =>
    fetchJSON<{ ok: true }>(`/sessions/${encodeURIComponent(sessionId)}/chrome-connect/cancel`, {
      method: 'POST',
      body: JSON.stringify({ requestId }),
    }),
  // Approvals the signed-in user's agents asked for, and the rules "Always allow" saved.
  listMyApprovals: (params: { status?: ApprovalWire['status']; sessionId?: string } = {}) =>
    fetchJSON<{ approvals: ApprovalWire[] }>(`/me/approvals${infraQuery(params)}`),
  getApproval: (approvalId: string): Promise<ApprovalWire> =>
    fetchJSON(`/me/approvals/${encodeURIComponent(approvalId)}`),
  answerApproval: (approvalId: string, decision: ApprovalDecision) =>
    fetchJSON<{ approval: ApprovalWire; ruleId: string | null }>(
      `/me/approvals/${encodeURIComponent(approvalId)}/answer`,
      { method: 'POST', body: JSON.stringify({ decision }) },
    ),
  listRemoteHubs: () => fetchJSON<RemoteHubsListWire>('/local/remote-hubs'),
  listHubGatewayProjects: () =>
    fetchJSON<{
      projects: Array<{
        projectId: string;
        hub: string;
        status: string;
        rejectedSignIns?: string[];
      }>;
    }>('/local/hub-gateway/projects'),
  getLocalNetwork: () => fetchJSON<LocalNetworkStatusWire>('/local-network'),
  updateLocalNetwork: (body: { networkAccess?: boolean; dismissUpgradeNotice?: boolean }) =>
    fetchJSON<LocalNetworkStatusWire>('/local-network', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  regeneratePairingToken: () =>
    fetchJSON<LocalNetworkStatusWire & { token: string }>('/local-network/pairing-token', {
      method: 'POST',
    }),
  addRemoteHub: (
    body:
      | { source: 'manual'; url: string; apiKey: string; label?: string }
      | { source: 'reuse'; url: string; label?: string }
      | { source: 'login'; url: string; label?: string },
  ) =>
    fetchJSON<{
      hub: RemoteHubWire;
      replacedKeyRevoke: RemoteRevokeWire;
      /** What the sign-in brought in from the Hub's projects; null when the sync failed. */
      sync?: HubProjectSyncWire | null;
    }>('/local/remote-hubs', {
      method: 'POST',
      body: JSON.stringify(body),
      // A login waits for the person on the Hub's login page (the server
      // gives it 10 minutes).
      timeout: body.source === 'login' ? 11 * 60_000 : 130_000,
    }),
  verifyRemoteHub: (hubId: string) =>
    fetchJSON<{ hub: RemoteHubWire }>(`/local/remote-hubs/${encodeURIComponent(hubId)}/verify`, {
      method: 'POST',
      timeout: 130_000,
    }),
  setRemoteHubRunnerAllowed: (hubId: string, allowed: boolean) =>
    fetchJSON<{ hub: RemoteHubWire }>(`/local/remote-hubs/${encodeURIComponent(hubId)}/runner`, {
      method: 'PUT',
      body: JSON.stringify({ allowed }),
    }),
  setRemoteHubAutomatedTurns: (hubId: string, automatedTurns: boolean) =>
    fetchJSON<{ hub: RemoteHubWire }>(`/local/remote-hubs/${encodeURIComponent(hubId)}/runner`, {
      method: 'PUT',
      body: JSON.stringify({ automatedTurns }),
    }),
  setRemoteHubWorkerSessionCap: (hubId: string, workerSessionCap: number | null) =>
    fetchJSON<{ hub: RemoteHubWire }>(`/local/remote-hubs/${encodeURIComponent(hubId)}/runner`, {
      method: 'PUT',
      body: JSON.stringify({ workerSessionCap }),
    }),
  setRemoteHubReviewerEngine: (hubId: string, reviewerEngine: string | null) =>
    fetchJSON<{ hub: RemoteHubWire }>(`/local/remote-hubs/${encodeURIComponent(hubId)}/runner`, {
      method: 'PUT',
      body: JSON.stringify({ reviewerEngine }),
    }),
  removeRemoteHub: (hubId: string) =>
    fetchJSON<{ ok: true; remoteRevoke: RemoteRevokeWire }>(
      `/local/remote-hubs/${encodeURIComponent(hubId)}`,
      { method: 'DELETE', timeout: 130_000 },
    ),
  listRemoteHubProjects: (hubId: string) =>
    fetchJSON<{ projects: { id: string; name: string }[] }>(
      `/local/remote-hubs/${encodeURIComponent(hubId)}/projects`,
      { timeout: 30_000 },
    ),
  /** Bring every project the person can see on a signed-in Hub into the desktop app. */
  syncRemoteHubProjects: (hubId: string) =>
    fetchJSON<HubProjectSyncWire>(`/local/remote-hubs/${encodeURIComponent(hubId)}/sync`, {
      method: 'POST',
      timeout: 60_000,
    }),
  /** Let go of a Hub project's folder on this computer; the project and its Hub data stay. */
  detachProjectFolder: (projectId: string) =>
    fetchJSON<{ project: { id: string; cwd: string } }>(
      `/local/projects/${encodeURIComponent(projectId)}/folder`,
      { method: 'DELETE' },
    ),
  /**
   * Add a Hub project to the desktop app, or attach a folder to one already
   * in it. Errors carry `code` (`already_added`,
   * `folder_in_use`, `git_remote_missing` with `body.check`, ...).
   */
  createLinkedProject: (body: {
    hubId: string;
    remoteProjectId: string;
    folder?: string | null;
    gitRemote?: { action: 'add' | 'set-url'; name: string };
    engine?: string;
  }) =>
    fetchJSON<{ project: { id: string; name: string }; created: boolean }>(
      '/local/linked-projects',
      { method: 'POST', body: JSON.stringify(body), timeout: 60_000 },
    ),
  checkProjectRemoteLink: (projectId: string, hubId: string, remoteProjectId: string) =>
    fetchJSON<ProjectLinkCheckWire>(
      `/local/projects/${encodeURIComponent(projectId)}/remote-link/check?hubId=${encodeURIComponent(hubId)}&remoteProjectId=${encodeURIComponent(remoteProjectId)}`,
      { timeout: 45_000 },
    ),
  getProjectLinkTransfer: (projectId: string) =>
    fetchJSON<{ transfer: ProjectLinkTransferWire | null }>(
      `/local/projects/${encodeURIComponent(projectId)}/remote-link/status`,
    ),
  linkProjectRemote: (
    projectId: string,
    body: {
      hubId: string;
      remoteProjectId: string;
      transport?: GitTransportWire;
      gitRemote?: { action: 'add' | 'set-url'; name: string };
    },
  ) =>
    fetchJSON<{ remoteLink: ProjectRemoteLinkWire; check: ProjectLinkCheckWire | null }>(
      `/local/projects/${encodeURIComponent(projectId)}/remote-link`,
      { method: 'PUT', body: JSON.stringify(body), timeout: 180_000 },
    ),
  /** Downloads the Hub project into this computer, then unlinks. */
  unlinkProjectRemoteWithDownload: (projectId: string) =>
    fetchJSON<{ ok: true }>(`/local/projects/${encodeURIComponent(projectId)}/remote-link/unlink`, {
      method: 'POST',
      timeout: 600_000,
    }),
  unlinkProjectRemote: (projectId: string) =>
    fetchJSON<{ ok: true }>(`/local/projects/${encodeURIComponent(projectId)}/remote-link`, {
      method: 'DELETE',
    }),
  listApprovalRules: () =>
    fetchJSON<{ rules: ApprovalRuleWire[]; commandRules?: CommandApprovalRuleWire[] }>(
      '/me/approval-rules',
    ),
  deleteApprovalRule: (ruleId: string) =>
    fetchJSON<{ ok: true }>(`/me/approval-rules/${encodeURIComponent(ruleId)}`, {
      method: 'DELETE',
    }),
  setBrowserDomainPolicy: (profileId: string, domain: string, policy: BrowserDomainPolicy) =>
    fetchJSON<BrowserProfileWire>(
      `/me/browser-profiles/${encodeURIComponent(profileId)}/domain-policies/${encodeURIComponent(domain)}`,
      { method: 'PUT', body: JSON.stringify({ policy }) },
    ),
  deleteBrowserDomainPolicy: (profileId: string, domain: string) =>
    fetchJSON<BrowserProfileWire>(
      `/me/browser-profiles/${encodeURIComponent(profileId)}/domain-policies/${encodeURIComponent(domain)}`,
      { method: 'DELETE' },
    ),
  /** Persistent Hub assistant session for the signed-in user (get-or-create). */
  getHubSession: () =>
    fetchJSON<{ session: Record<string, unknown>; agent: Record<string, unknown> }>(
      '/me/hub-session',
    ),
  /** The caller's hub channels: Everything first, then most recent. */
  listHubChannels: () => fetchJSON<{ channels: HubChannel[] }>('/me/channels'),
  createHubChannel: (body: { name: string; focus?: string | null }) =>
    fetchJSON<{ channel: HubChannel }>('/me/channels', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateHubChannel: (id: string, body: { name?: string; focus?: string | null }) =>
    fetchJSON<{ channel: HubChannel }>(`/me/channels/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  archiveHubChannel: (id: string) =>
    fetchJSON<void>(`/me/channels/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  markHubChannelRead: (id: string) =>
    fetchJSON<{ channel: HubChannel }>(`/me/channels/${encodeURIComponent(id)}/read`, {
      method: 'POST',
    }),
  getServerAgentSettings: () => fetchJSON<ServerAgentSettingsWire>('/me/server-agent'),
  getServerAgentSkillOptions: () =>
    fetchJSON<ServerAgentSkillOptions>('/me/server-agent/skill-options'),
  putServerAgentSettings: (body: {
    name?: string;
    instructions?: string;
    skills?: ServerAgentSkillRef[];
  }) =>
    fetchJSON<ServerAgentSettingsWire>('/me/server-agent', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  // Server Agent proactive mode. Writes broadcast `server_agent_offer_update`.
  listServerAgentOffers: (status: ProactiveOfferStatus | 'all' = 'open') =>
    fetchJSON<{ offers: ProactiveOffer[] }>(
      `/me/server-agent/offers?status=${encodeURIComponent(status)}`,
    ),
  actOnServerAgentOffer: (id: string, action: ProactiveOfferAction) =>
    fetchJSON<{
      offer: ProactiveOffer;
      sessionId: string | null;
      suppression: ProactiveMessagingPreference | null;
      retiredOfferIds?: string[];
    }>(`/me/server-agent/offers/${encodeURIComponent(id)}/act`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    }),
  listServerAgentSuppressions: () =>
    fetchJSON<{
      suppressions: ProactiveMessagingPreference[];
    }>('/me/server-agent/suppressions'),
  deleteServerAgentSuppression: (id: string) =>
    fetchJSON<{ ok: true }>(`/me/server-agent/suppressions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  getServerAgentProactive: () =>
    fetchJSON<{
      prefs: ServerAgentProactivePrefs;
      state: {
        lastCheckAt: string | null;
        lastStatus: string | null;
        lastError: string | null;
        lastModelAt: string | null;
      };
    }>('/me/server-agent/proactive'),
  putServerAgentProactive: (body: ProactivePrefsPatch) =>
    fetchJSON<{ prefs: ServerAgentProactivePrefs }>('/me/server-agent/proactive', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  runServerAgentProactiveCheck: () =>
    fetchJSON<{
      status: string;
      ranModel: boolean;
      eligible: number;
      offers: ProactiveOffer[];
      error?: string;
    }>('/me/server-agent/proactive/check', { method: 'POST', timeout: 240_000 }),
  getHubModel: () => fetchJSON<{ engine: string; model: string }>('/me/hub-model'),
  putHubModel: (body: { engine: string; model: string }) =>
    fetchJSON<{ engine: string; model: string }>('/me/hub-model', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  /**
   * Summarize a dictated note with the caller's default model. The server
   * fails over across engines, so allow several one-shot attempts.
   */
  summarizeVoiceTranscript: (transcript: string, opts: { signal?: AbortSignal } = {}) =>
    fetchJSON<VoiceTranscriptSummaryWire>('/transcribe/summary', {
      method: 'POST',
      body: JSON.stringify({ transcript }),
      timeout: 400_000,
      signal: opts.signal,
    }),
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
  }: {
    q?: string;
    labelIds?: string | string[];
    maxResults?: number;
    pageToken?: string;
    includeSpamTrash?: boolean;
    account?: string;
  } = {}) => {
    const params = new URLSearchParams();
    if (account) params.set('account', account);
    if (q) params.set('q', q);
    if (labelIds) {
      for (const id of Array.isArray(labelIds) ? labelIds : [labelIds])
        params.append('labelIds', id);
    }
    if (maxResults) params.set('maxResults', String(maxResults));
    if (pageToken) params.set('pageToken', pageToken);
    if (includeSpamTrash !== undefined)
      params.set('includeSpamTrash', includeSpamTrash ? 'true' : 'false');
    const qs = params.toString();
    return fetchJSON(`/google/gmail/threads${qs ? `?${qs}` : ''}`);
  },
  getGoogleGmailThread: (
    threadId: any,
    { format, account }: { format?: string; account?: string } = {},
  ) => {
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
  // Project chat triggers: route project events into chat channels.
  chatTriggers: {
    list: (projectId: string) =>
      fetchJSON(`/projects/${encodeURIComponent(projectId)}/chat-triggers`),
    create: (projectId: string, data: Record<string, unknown>) =>
      fetchJSON(`/projects/${encodeURIComponent(projectId)}/chat-triggers`, {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (projectId: string, triggerId: string, data: Record<string, unknown>) =>
      fetchJSON(
        `/projects/${encodeURIComponent(projectId)}/chat-triggers/${encodeURIComponent(triggerId)}`,
        { method: 'PATCH', body: JSON.stringify(data) },
      ),
    remove: (projectId: string, triggerId: string) =>
      fetchJSON(
        `/projects/${encodeURIComponent(projectId)}/chat-triggers/${encodeURIComponent(triggerId)}`,
        { method: 'DELETE' },
      ),
  },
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
    message: (messageId: string) => fetchJSON(`/chat/messages/${encodeURIComponent(messageId)}`),
    search: (q: string, opts: { channelId?: string; limit?: number } = {}) => {
      const params = new URLSearchParams({ q });
      if (opts.channelId) params.set('channelId', opts.channelId);
      if (opts.limit !== undefined) params.set('limit', String(opts.limit));
      return fetchJSON(`/chat/search?${params.toString()}`);
    },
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
        { method: 'POST', timeout: DIGEST_RUN_TIMEOUT_MS },
      ),
    searchRefs: (trigger: '@' | '#', q: string) =>
      fetchJSON(`/chat/refs/search?${new URLSearchParams({ trigger, q }).toString()}`),
    resolveRefs: (refs: { kind: string; targetId: string }[]) =>
      fetchJSON('/chat/refs/resolve', { method: 'POST', body: JSON.stringify({ refs }) }),
    backlinks: (kind: string, targetId: string) =>
      fetchJSON(`/chat/backlinks?${new URLSearchParams({ kind, targetId }).toString()}`),
  },
  // Google Chat proxy (user-scoped). Tokens stay server-side.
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
      threadName,
      since,
      until,
    }: {
      pageSize?: number;
      pageToken?: string;
      order?: 'asc' | 'desc';
      threadName?: string;
      since?: string;
      until?: string;
    } = {},
  ) => {
    const params = new URLSearchParams();
    if (pageSize) params.set('pageSize', String(pageSize));
    if (pageToken) params.set('pageToken', pageToken);
    if (order) params.set('order', order);
    if (threadName) params.set('threadName', threadName);
    if (since) params.set('since', since);
    if (until) params.set('until', until);
    const qs = params.toString();
    return fetchJSON(
      `/google/chat/spaces/${encodeURIComponent(spaceId)}/messages${qs ? `?${qs}` : ''}`,
    );
  },
  // Raw body upload; the server forwards it to Chat's media.upload and returns
  // an opaque reference to pass in `attachments` on send.
  uploadGoogleChatAttachment: (spaceId: string, file: File) =>
    fetchJSON<GoogleChatUploadedAttachment>(
      `/google/chat/spaces/${encodeURIComponent(spaceId)}/attachments`,
      {
        method: 'POST',
        body: file,
        headers: {
          'Content-Type': file.type || 'application/octet-stream',
          'X-Filename': encodeURIComponent(file.name || 'attachment'),
        },
        timeout: 180_000,
      },
    ),
  sendGoogleChatMessage: (
    spaceId: string,
    data: {
      text?: string;
      threadName?: string;
      attachments?: GoogleChatAttachmentDataRef[];
    },
  ) =>
    fetchJSON(`/google/chat/spaces/${encodeURIComponent(spaceId)}/messages`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  editGoogleChatMessage: (spaceId: string, messageId: string, text: string) =>
    fetchJSON(
      `/google/chat/spaces/${encodeURIComponent(spaceId)}/messages/${encodeURIComponent(messageId)}`,
      { method: 'PATCH', body: JSON.stringify({ text }) },
    ),
  toggleGoogleChatReaction: (spaceId: string, messageId: string, emoji: string) =>
    fetchJSON(
      `/google/chat/spaces/${encodeURIComponent(spaceId)}/messages/${encodeURIComponent(
        messageId,
      )}/reactions/toggle`,
      { method: 'POST', body: JSON.stringify({ emoji }) },
    ),
  // An <img src> can't carry the auth header, so attachments come back as a Blob.
  fetchGoogleChatAttachment: async (
    spaceId: string,
    messageId: string,
    attachmentId: string,
  ): Promise<Blob> => {
    const res = await fetch(
      `${getApiBase()}/google/chat/spaces/${encodeURIComponent(spaceId)}/messages/${encodeURIComponent(
        messageId,
      )}/attachments/${encodeURIComponent(attachmentId)}/content`,
      { headers: { ...getAuthHeaders(), ...gatewayProjectHeaders('/google/chat') } },
    );
    if (!res.ok) {
      let detail = '';
      try {
        detail = ((await res.json()) as { error?: string }).error ?? '';
      } catch {
        /* not json */
      }
      throw new Error(detail ? `${res.status}: ${detail}` : `Download failed: ${res.status}`);
    }
    return res.blob();
  },
  getGoogleChatReadState: (spaceId: string) =>
    fetchJSON(`/google/chat/spaces/${encodeURIComponent(spaceId)}/read-state`),
  setGoogleChatReadState: (spaceId: string, lastReadTime: string) =>
    fetchJSON(`/google/chat/spaces/${encodeURIComponent(spaceId)}/read-state`, {
      method: 'PUT',
      body: JSON.stringify({ lastReadTime }),
    }),
  listGoogleChatMessageLinks: (spaceId: string) =>
    fetchJSON(`/google/chat/spaces/${encodeURIComponent(spaceId)}/message-links`),
  createGoogleChatMessageLink: (
    spaceId: string,
    data: { messageName: string; threadName?: string | null; sessionId: string },
  ) =>
    fetchJSON(`/google/chat/spaces/${encodeURIComponent(spaceId)}/message-links`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  // Agent-written Chat replies held for the owner's approval.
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
  getGoogleChatMutes: () => fetchJSON('/google/chat/mutes'),
  setGoogleChatSpaceMuted: (spaceId: string, muted: boolean) =>
    fetchJSON(`/google/chat/spaces/${encodeURIComponent(spaceId)}/mute`, {
      method: 'PUT',
      body: JSON.stringify({ muted }),
    }),
  // Drive proxy (user-scoped, drive.file only). Lists and creates
  // app-accessible Drive / Docs files. Tokens stay server-side.
  listGoogleDriveFiles: ({
    q,
    pageSize,
    pageToken,
    orderBy,
    driveId,
  }: {
    q?: string;
    pageSize?: number;
    pageToken?: string;
    orderBy?: string;
    driveId?: string;
  } = {}) => {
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
    fetchJSON('/google/drive/files', { method: 'POST', body: JSON.stringify(data) }),
  // Sheets proxy (user-scoped). Tokens stay server-side; clients never hold them.
  getGoogleSpreadsheet: (spreadsheetId: any) =>
    fetchJSON(`/google/sheets/${encodeURIComponent(spreadsheetId)}`),
  readGoogleSheetValues: (
    spreadsheetId: any,
    {
      range,
      majorDimension,
      valueRenderOption,
      dateTimeRenderOption,
    }: {
      range: string;
      majorDimension?: string;
      valueRenderOption?: string;
      dateTimeRenderOption?: string;
    },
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
  getProjectSecrets: (projectId: any) => fetchJSON(`/projects/${projectId}/secrets`),
  getFeatureMap: (projectId: string) =>
    fetchJSON<FeatureMapResponse>(`/projects/${encodeURIComponent(projectId)}/features`),
  /** On invalid YAML, rejects with status 400 and `body` = `{ error: 'feature_map_invalid', message, line, path }`. */
  putFeatureMap: (projectId: string, content: string) =>
    fetchJSON<{ ok: true; project_id: string; features: FeatureEntry[] }>(
      `/projects/${encodeURIComponent(projectId)}/features`,
      { method: 'PUT', body: JSON.stringify({ content }) },
    ),
  /** With `sessionId`, the rules in that session's worktree. */
  getProjectRules: (projectId: string, sessionId?: string | null) =>
    fetchJSON<ProjectRulesResponse>(
      `/projects/${encodeURIComponent(projectId)}/rules${
        sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''
      }`,
    ),
  getProjectRule: (projectId: string, name: string) =>
    fetchJSON<ProjectRuleResponse>(
      `/projects/${encodeURIComponent(projectId)}/rules/${name.split('/').map(encodeURIComponent).join('/')}`,
    ),
  matchProjectRules: (projectId: string, filePath: string) =>
    fetchJSON<RuleMatchResponse>(
      `/projects/${encodeURIComponent(projectId)}/rule-match?path=${encodeURIComponent(filePath)}`,
    ),
  /** The caller's rules for this project plus their all-project rules. */
  listPersonalRules: (projectId: string) =>
    fetchJSON<PersonalRulesResponse>(`/me/rules?projectId=${encodeURIComponent(projectId)}`),
  /*
   * Personal rule writes name the project whose settings they come from
   * (`contextProjectId`), the same `?projectId` the list used. The desktop app
   * routes a linked project's calls to its Hub by it, so a rule listed there,
   * all-project ones included, is edited where it lives.
   */
  createPersonalRule: (contextProjectId: string, input: PersonalRuleInput) =>
    fetchJSON<PersonalRule>(`/me/rules?projectId=${encodeURIComponent(contextProjectId)}`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updatePersonalRule: (
    contextProjectId: string,
    id: string,
    patch: Partial<Omit<PersonalRuleInput, 'projectId'>>,
  ) =>
    fetchJSON<PersonalRule>(
      `/me/rules/${encodeURIComponent(id)}?projectId=${encodeURIComponent(contextProjectId)}`,
      { method: 'PUT', body: JSON.stringify(patch) },
    ),
  deletePersonalRule: (contextProjectId: string, id: string) =>
    fetchJSON<void>(
      `/me/rules/${encodeURIComponent(id)}?projectId=${encodeURIComponent(contextProjectId)}`,
      { method: 'DELETE' },
    ),
  putProjectSecrets: (projectId: any, secrets: any) =>
    fetchJSON(`/projects/${projectId}/secrets`, {
      method: 'PUT',
      body: JSON.stringify({ secrets }),
    }),
  importProjectSecrets: (projectId: any, env: any, opts: any = {}) =>
    fetchJSON(`/projects/${projectId}/secrets/import`, {
      method: 'POST',
      body: JSON.stringify({
        env,
        mode: opts.mode || 'merge',
        defaultKind: opts.defaultKind,
      }),
    }),
  getProjectAwsProfiles: (projectId: any) => fetchJSON(`/projects/${projectId}/aws-profiles`),
  putProjectAwsProfiles: (
    projectId: any,
    profiles: any,
    defaultProfile: any = null,
    monitoringProfile: any = null,
  ) =>
    fetchJSON(`/projects/${projectId}/aws-profiles`, {
      method: 'PUT',
      body: JSON.stringify({
        profiles,
        defaultProfile: defaultProfile || null,
        monitoringProfile: monitoringProfile || null,
      }),
    }),
  getProjectAwsSsoStatus: (projectId: any, profile: any) =>
    fetchJSON(`/projects/${projectId}/aws-sso/status?profile=${encodeURIComponent(profile)}`),
  startProjectAwsSsoLogin: (projectId: any, profile: any) =>
    fetchJSON(`/projects/${projectId}/aws-sso/login`, {
      method: 'POST',
      body: JSON.stringify({ profile }),
      timeout: 60_000,
    }),
  // Persist the sidebar project order. `projectIds` must be a permutation
  // of the caller-visible project ids (see PUT /api/projects/order). The
  // server broadcasts `projects_updated` so other open clients refresh.
  reorderProjects: (projectIds: any) =>
    fetchJSON('/projects/order', {
      method: 'PUT',
      body: JSON.stringify({ projectIds }),
    }),
  getFinalizeEnvironmentDraft: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/finalize/environment-draft`),
  // AI-assisted Dev Server (prEnv.devServer) setup wizard
  // Read-only repo scan: start-command candidates, package manager,
  // monorepo layout, framework/port guesses, existing config. `{ projectId, draft }`.
  getDevServerSetupDraft: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/dev-server/setup-draft`),
  // Spawn the worktree-backed `[Dev Server Setup]` wizard session loaded with
  // the `dev-server-setup` skill. Returns `{ sessionId, agentId, draft, session }`.
  startDevServerWizard: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/dev-server/setup-wizard`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  // Notify Settings that the Dev Server wizard finished persisting config.
  completeDevServerWizard: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/dev-server/wizard-complete`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  // Finalize Code Changes — `.agent-hub/ci.yaml` setup wizard.
  // Spawns a guided chat session loaded with the `finalize-setup`
  // skill. Returns `{ sessionId, agentId, draft, session }`.
  startFinalizeWizard: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/finalize/setup-wizard`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  // Commit a wizard-generated ci.yaml to the worktree. The optional
  // `sessionId` overrides the "most recent project session with a
  // worktree" heuristic. Returns `{ ok, file, commit_sha, branch,
  // session_id }`.
  applyFinalizeWizardConfig: (projectId: any, { ciYamlContent, sessionId, secrets }: any = {}) =>
    fetchJSON(`/projects/${projectId}/finalize/setup-apply`, {
      method: 'POST',
      body: JSON.stringify({
        ci_yaml_content: ciYamlContent,
        ...(sessionId ? { session_id: sessionId } : {}),
        ...(secrets ? { secrets } : {}),
      }),
    }),
  // Notify Settings that the Finalize wizard finished.
  completeFinalizeWizard: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/finalize/wizard-complete`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  // AI RUM (real user monitoring) setup wizard
  // Read-only repo scan: framework, injection target, CSP hits,
  // already-instrumented status. Returns `{ projectId, draft }`.
  getRumSetupDraft: (projectId: any) => fetchJSON(`/projects/${projectId}/rum/setup-draft`),
  // Spawn the worktree-backed `[RUM Setup]` wizard session loaded with
  // the `rum-setup` skill. `maskAllText` (default false) is the per-target-app
  // masking policy baked into the injected recorder. Returns
  // `{ sessionId, agentId, draft, session }`.
  startRumWizard: (projectId: any, { maskAllText = false }: any = {}) =>
    fetchJSON(`/projects/${projectId}/rum/setup-wizard`, {
      method: 'POST',
      body: JSON.stringify({ maskAllText: !!maskAllText }),
    }),
  // Per-project RUM ingest clients (vendor-site `X-RUM-Token` creds).
  // List active (non-revoked) clients — metadata only, never the token.
  getRumClients: (projectId: any) => fetchJSON(`/projects/${projectId}/rum/clients`),
  // Mint a new ingest token. The plaintext `token` is returned ONCE.
  createRumClient: (projectId: any, name: any) =>
    fetchJSON(`/projects/${projectId}/rum/clients`, {
      method: 'POST',
      body: JSON.stringify({ name }),
    }),
  // Revoke (soft-delete) an ingest client.
  revokeRumClient: (projectId: any, clientId: any) =>
    fetchJSON(`/projects/${projectId}/rum/clients/${clientId}`, { method: 'DELETE' }),
  // AI logs setup wizard
  // Read-only repo scan: stack, logging libs, existing OTel setup, exporter
  // target candidates, recommended approach, existing sources. `{ projectId, draft }`.
  getLogsSetupDraft: (projectId: any) => fetchJSON(`/projects/${projectId}/logs/setup-draft`),
  // Spawn the worktree-backed `[Logs Setup]` wizard session loaded with the
  // `logs-setup` skill. Returns `{ sessionId, agentId, draft, session }`.
  startLogsWizard: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/logs/setup-wizard`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  // Application log sources (write-only `ahlog_` ingest credentials)
  // List a project's log sources — metadata only, never token material.
  getLogSources: (projectId: any) => fetchJSON(`/projects/${projectId}/log-sources`),
  // Create a source + mint its ingest token. Plaintext `token` returned ONCE.
  createLogSource: (projectId: any, body: any) =>
    fetchJSON(`/projects/${projectId}/log-sources`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  // Rotate a source's token — new plaintext `token` returned ONCE.
  rotateLogSource: (projectId: any, sourceId: any) =>
    fetchJSON(`/projects/${projectId}/log-sources/${sourceId}/rotate`, { method: 'POST' }),
  // Revoke a source's token (write-disable; row kept for audit).
  revokeLogSource: (projectId: any, sourceId: any) =>
    fetchJSON(`/projects/${projectId}/log-sources/${sourceId}/revoke`, { method: 'POST' }),
  // Delete a source and its token entirely.
  deleteLogSource: (projectId: any, sourceId: any) =>
    fetchJSON(`/projects/${projectId}/log-sources/${sourceId}`, { method: 'DELETE' }),
  // Per-project log-store health metrics (quota, retention, db bytes, …).
  getLogsMetrics: (projectId: any) => fetchJSON(`/projects/${projectId}/logs/metrics`),
  getLogSettings: (projectId: string): Promise<{ spikeThreshold: number }> =>
    fetchJSON(`/projects/${projectId}/logs/settings`),
  updateLogSettings: (projectId: string, settings: { spikeThreshold: number }) =>
    fetchJSON(`/projects/${projectId}/logs/settings`, {
      method: 'PATCH',
      body: JSON.stringify(settings),
    }),
  // Application log reads (LOG-QUERY)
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
  /** Log tail for one Hub-owned background shell. */
  getBackgroundShellLogs: (sessionId: string, shellId: string, limit = 200) =>
    fetchJSON<{ shell: unknown; logs: string[] }>(
      `/sessions/${sessionId}/background-shells/${shellId}/logs?limit=${limit}`,
    ),
  /** SIGTERM one background shell. Its session is still woken with the result. */
  stopBackgroundShell: (sessionId: string, shellId: string) =>
    fetchJSON(`/sessions/${sessionId}/background-shells/${shellId}/stop`, { method: 'POST' }),
  /** Tear down the whole watch loop: disarm the wakes and kill the processes. */
  cancelBackgroundShellWatch: (sessionId: string) =>
    fetchJSON<{ stopped: number; shells: unknown[] }>(
      `/sessions/${sessionId}/background-shells/watch/cancel`,
      { method: 'POST' },
    ),
  /** Boot worktree preview for a chat session (user toolbar only). */
  startSessionPreview: (sessionId: any, body: any = {}) =>
    fetchJSON(`/sessions/${sessionId}/preview/start`, {
      method: 'POST',
      body: JSON.stringify(body),
      timeout: 200_000,
    }),
  /** Clone or attach the session worktree before the first chat turn. */
  ensureSessionWorkspace: (sessionId: any) =>
    fetchJSON(`/sessions/${sessionId}/workspace/ensure`, {
      method: 'POST',
      body: JSON.stringify({}),
      // Server worst case is 3x60s clone retries + backoff + ~120s env boot,
      // which can exceed 300s legitimately. A 900s budget avoids aborting a
      // clone/boot that is still going to succeed.
      timeout: 900_000,
    }),
  deleteProject: (projectId: any) =>
    fetch(`${getApiBase()}/projects/${projectId}`, {
      method: 'DELETE',
      headers: { ...getAuthHeaders() },
    }).then((res: any) => {
      if (!res.ok) throw new Error(`API error: ${res.status}`);
      return null;
    }),
  // Deployment Module - deploy.yaml environments + run actions.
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
  // Resolved environment view (deploy.yaml declarations + operator runtime config,
  // including orphaned rows) used by the environments management surface.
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
  // Secrets injected only into deployments of one environment.
  getDeployEnvironmentSecrets: (projectId: string, environmentName: string) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(environmentName)}/secrets`,
    ),
  putDeployEnvironmentSecrets: (projectId: string, environmentName: string, secrets: any) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(environmentName)}/secrets`,
      { method: 'PUT', body: JSON.stringify({ secrets }) },
    ),
  // Per-environment deploy triggers (deploy-triggers epic decision): git-event
  // rules that enqueue a deployment when a matching push/merge updates a branch.
  listDeployTriggers: (projectId: string, environmentName: string) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(environmentName)}/triggers`,
    ),
  createDeployTrigger: (
    projectId: string,
    environmentName: string,
    body: CreateDeployTriggerBody,
  ) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(environmentName)}/triggers`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
  updateDeployTrigger: (
    projectId: string,
    environmentName: string,
    triggerId: string,
    body: UpdateDeployTriggerBody,
  ) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(
        environmentName,
      )}/triggers/${triggerId}`,
      {
        method: 'PATCH',
        body: JSON.stringify(body),
      },
    ),
  deleteDeployTrigger: (projectId: string, environmentName: string, triggerId: string) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(
        environmentName,
      )}/triggers/${triggerId}`,
      {
        method: 'DELETE',
      },
    ),
  // Per-environment deploy schedules (deploy-scheduling epic decision): cron rules
  // that enqueue a deployment of a ref under the owner's identity. Editable
  // without touching deploy.yaml; a disabled schedule is a retained pause.
  listDeploySchedules: (projectId: string, environmentName: string) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(environmentName)}/schedules`,
    ),
  createDeploySchedule: (
    projectId: string,
    environmentName: string,
    body: CreateDeployScheduleBody,
  ) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(environmentName)}/schedules`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
  updateDeploySchedule: (
    projectId: string,
    environmentName: string,
    scheduleId: string,
    body: UpdateDeployScheduleBody,
  ) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(
        environmentName,
      )}/schedules/${scheduleId}`,
      {
        method: 'PATCH',
        body: JSON.stringify(body),
      },
    ),
  deleteDeploySchedule: (projectId: string, environmentName: string, scheduleId: string) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(
        environmentName,
      )}/schedules/${scheduleId}`,
      {
        method: 'DELETE',
      },
    ),
  // Per-environment release gates (release-gate epic decision): one-shot gates
  // that fire a single deployment once their selected sessions are all merged
  // AND their selected epics are all done, then are consumed.
  // Candidate sessions the operator may gate a release on: project-wide, and
  // server-validated so only real, in-flight (non-merged) sessions come back —
  // never a purged/corrupt session id dangling on an old board card.
  listReleaseGateSessionCandidates: (projectId: string) =>
    fetchJSON<{ projectId: string; sessions: { id: string; label: string }[] }>(
      `/projects/${projectId}/deploy/release-gate-candidates`,
    ),
  listDeployReleaseGates: (projectId: string, environmentName: string) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(
        environmentName,
      )}/release-gates`,
    ),
  createDeployReleaseGate: (
    projectId: string,
    environmentName: string,
    body: CreateDeployReleaseGateBody,
  ) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(
        environmentName,
      )}/release-gates`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
  updateDeployReleaseGate: (
    projectId: string,
    environmentName: string,
    gateId: string,
    body: UpdateDeployReleaseGateBody,
  ) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(
        environmentName,
      )}/release-gates/${gateId}`,
      {
        method: 'PATCH',
        body: JSON.stringify(body),
      },
    ),
  deleteDeployReleaseGate: (projectId: string, environmentName: string, gateId: string) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(
        environmentName,
      )}/release-gates/${gateId}`,
      {
        method: 'DELETE',
      },
    ),
  // Per-environment notification routing (notification-routing epic decision):
  // which release notification types fire on a successful deployment. Editable
  // without touching deploy.yaml; the resolved read reflects the env-name default.
  getNotificationRouting: (projectId: string, environmentName: string) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(
        environmentName,
      )}/notification-routing`,
    ),
  updateNotificationRouting: (
    projectId: string,
    environmentName: string,
    body: UpdateNotificationRoutingBody,
  ) =>
    fetchJSON(
      `/projects/${projectId}/deploy/environments/${encodeURIComponent(
        environmentName,
      )}/notification-routing`,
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
    fetchJSON<{ digestMarkdown: string; subject: string }>(
      `/projects/${projectId}/deployments/${deploymentId}/release-digest`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  // Admin: queue an edited digest to every enabled recipient as a new send.
  resendReleaseDigest: (
    projectId: string,
    deploymentId: string,
    body: { digestMarkdown: string; subject?: string | null },
  ) =>
    fetchJSON<{ queued: any[]; releaseNotifications: any[] }>(
      `/projects/${projectId}/deployments/${deploymentId}/release-digest/resend`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  // Admin: test-generate a digest with a draft prompt against a real deployment.
  testReleaseDigest: (
    projectId: string,
    body: { releaseDigestPrompt?: string; deploymentId?: string } = {},
  ) =>
    fetchJSON<{
      digestMarkdown: string;
      subject: string;
      deployment: { id: string; environment: string; label: string; status: string };
      releaseItemCount: number;
    }>(`/projects/${projectId}/release-notification-settings/test-digest`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  retryReleaseNotification: (projectId: any, deploymentId: any, notificationId: any) =>
    fetchJSON(
      `/projects/${projectId}/deployments/${deploymentId}/release-notifications/${encodeURIComponent(
        notificationId,
      )}/retry`,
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
      timeout: null,
    }),
  rollbackDeployment: (projectId: any, deploymentId: any, body: any = {}) =>
    fetchJSON(`/projects/${projectId}/deployments/${deploymentId}/rollback`, {
      method: 'POST',
      body: JSON.stringify(body),
      timeout: null,
    }),
  approveDeployment: (projectId: any, deploymentId: any, body: any = {}) =>
    fetchJSON(`/projects/${projectId}/deployments/${deploymentId}/approve`, {
      method: 'POST',
      body: JSON.stringify(body),
      timeout: null,
    }),
  // AI-suggest a project name from a description (wizard idk-fill).
  suggestProjectSetup: (data: any) =>
    fetchJSON('/projects/provision/suggest', {
      method: 'POST',
      body: JSON.stringify(data),
      timeout: 90000,
    }),

  // Agents & Sessions
  getAgents: () => fetchJSON<AgentWire[]>('/agents'),
  getSessions: (agentId: string) => fetchJSON<SessionWire[]>(`/agents/${agentId}/sessions`),
  /**
   * Fetch a single session by id. The server read-gate is permissive (org
   * admins may read non-owned sessions), so this resolves a dashboard
   * deep-link to another user's session that the owner-only list omits.
   */
  getSession: (sessionId: string) => fetchJSON<SessionWire>(`/sessions/${sessionId}`),
  /** Context-window usage for the session's latest turn, split by source. */
  getSessionContextUsage: (sessionId: string) =>
    fetchJSON<SessionContextUsage>(`/sessions/${sessionId}/context-usage`),
  /** The session's live SideBar (hidden Consult-mode fork), or null. */
  getSessionSidebar: (sessionId: string) =>
    fetchJSON<{ session: SessionWire | null; running?: boolean }>(`/sessions/${sessionId}/sidebar`),
  /** Worker sessions started from an Orchestrate parent, newest first. */
  getSpawnedSessions: (sessionId: string) =>
    fetchJSON<{
      parent: {
        id: string;
        name: string;
        agent_id: string;
        up?: { id: string; name: string; agent_id: string } | null;
      };
      sessions: Array<{
        id: string;
        name: string;
        agent_id: string;
        state: string;
        updated_at: string;
        finalize_status: string | null;
        finalize_phase?: string | null;
        needs_input: string | null;
        needs_input_at: number | null;
        last_turn_error: string | null;
      }>;
      archived: Array<{
        id: string;
        name: string;
        agent_id: string;
        deleted_at: string;
      }>;
    }>(`/sessions/${sessionId}/spawned`),
  /**
   * Open a fresh SideBar (archives the previous one). With `content`, the
   * first question starts at once; follow-ups go over the WebSocket.
   */
  openSessionSidebar: (sessionId: string, content?: string) =>
    fetchJSON<{ session: SessionWire; forked: boolean; closedSessionIds: string[] }>(
      `/sessions/${sessionId}/sidebar`,
      { method: 'POST', body: JSON.stringify(content ? { content } : {}) },
    ),
  closeSessionSidebar: (sessionId: string) =>
    fetchJSON<{ ok: true; closedSessionIds: string[] }>(`/sessions/${sessionId}/sidebar`, {
      method: 'DELETE',
    }),
  /**
   * Start a session on a project agent and send its first prompt. Used by the
   * Session forward card; the caller picks the ship level.
   */
  getOrchestrateLaunch: (sessionId: string) =>
    fetchJSON<OrchestrateLaunchSnapshot>(
      `/sessions/${encodeURIComponent(sessionId)}/orchestrate-launch`,
    ),
  putOrchestrateLaunch: (sessionId: string, patch: { mode?: string; autoStart?: boolean }) =>
    fetchJSON<{ settings?: OrchestrateLaunchSnapshot['settings'] }>(
      `/sessions/${encodeURIComponent(sessionId)}/orchestrate-launch`,
      { method: 'PUT', body: JSON.stringify(patch) },
    ),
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
      /** Run the session on this desktop machine instead of the cloud. */
      runner?: { kind: 'desktop'; machineId: string };
    },
    opts?: { parentSessionId?: string | null },
  ) =>
    fetchJSON<{
      sessionId: string;
      agentId: string;
      projectId: string;
      name: string;
      /** The mode the session started with; a repeat reports the first start's. */
      mode?: string;
      skippedSkills: string[];
      ref: string;
    }>(`/projects/${encodeURIComponent(projectId)}/sessions/dispatch`, {
      method: 'POST',
      body: JSON.stringify(body),
      timeout: 60000,
      headers: opts?.parentSessionId
        ? { 'X-Agent-Hub-Session-Id': opts.parentSessionId }
        : undefined,
    }),
  createSession: (
    agentId: string,
    name?: string,
    {
      consultMode,
      seedMessage,
      autoStart,
      autoTitle,
      simpleChat,
      runner,
      buildMode,
    }: {
      /** Ask for a Build (`chat`) session; the server refuses it on workflow projects and QA agents. */
      buildMode?: boolean;
      /** Run on one of the caller's connected desktop machines instead of the Hub. */
      runner?: { kind: 'desktop'; machineId: string };
      consultMode?: boolean;
      /** Opened by the Simple view; kept out of the full Hub sidebar. */
      simpleChat?: boolean;
      seedMessage?: string;
      autoStart?: boolean;
      /** `name` is provisional: the automatic title flow may replace it. */
      autoTitle?: boolean;
    } = {},
  ) =>
    fetchJSON<SessionWire>(`/agents/${agentId}/sessions`, {
      method: 'POST',
      body: JSON.stringify({
        name,
        ...(consultMode ? { session_mode: 'consult' } : buildMode ? { session_mode: 'chat' } : {}),
        ...(seedMessage ? { seedMessage } : {}),
        ...(seedMessage && autoStart ? { autoStart: true } : {}),
        ...(autoTitle ? { autoTitle: true } : {}),
        ...(simpleChat ? { simpleChat: true } : {}),
        ...(runner ? { runner } : {}),
      }),
    }),
  /**
   * Fetch session messages (oldest-first array).
   *
   * - No opts → full transcript (legacy; large sessions may be truncated).
   * - `{ limit }` → newest N via DB-side keyset pagination (reverse infinite
   *   scroll initial page).
   * - `{ limit, before }` → the page of messages immediately older than the
   *   `before` message id (scroll-up older page).
   *
   * Always resolves to a plain array so existing callers stay unchanged; the
   * caller infers "older messages exist" from whether a full page came back.
   */
  getMessages: async (
    sessionId: string,
    opts: { limit?: number; before?: string | number } = {},
  ): Promise<MessageWire[]> => {
    const params = new URLSearchParams();
    if (opts.limit != null) params.set('limit', String(opts.limit));
    if (opts.before != null) params.set('before', String(opts.before));
    if (opts.limit != null || opts.before != null) params.set('paginated', '1');
    const qs = params.toString();
    const data = await fetchJSON(`/sessions/${sessionId}/messages${qs ? `?${qs}` : ''}`);
    return normalizeSessionMessagesResponse<MessageWire>(data).messages;
  },
  getSessionHandoffs: (sessionId: any) => fetchJSON(`/sessions/${sessionId}/handoffs`),
  /**
   * Historical delegations for this session, ordered `started_at DESC`.
   * Hydrates `delegations[sessionId]` on session load so message-anchored
   * `<delegate>` cards in past assistant messages render their real terminal
   * status (done/error/cancelled) instead of the "Queued" placeholder.
   */
  getSessionDelegations: (sessionId: any) => fetchJSON(`/sessions/${sessionId}/delegations`),
  /** Session sidebar: linked kanban card, skills, aggregated run snapshot from message events. */
  getSessionSummary: (sessionId: any) => fetchJSON(`/sessions/${sessionId}/summary`),
  /** Live git status — uncommitted or unpushed work in the session worktree. */
  getSessionWorktreeChanges: (sessionId: any, opts: any = {}) =>
    fetchJSON(`/sessions/${sessionId}/worktree-changes`, { signal: opts.signal }),
  /** Total session delta vs base (file list with +/- counts). */
  // Preview verification evidence for a session, or for the session behind a
  // native PR (`{ sessionId, gate }`, nulls when the PR has no session).
  getSessionVerification: (sessionId: string) =>
    fetchJSON(`/sessions/${encodeURIComponent(sessionId)}/verification`, { timeout: 30000 }),
  getPullVerification: (projectId: string, prNumber: number | string) =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/pulls/${encodeURIComponent(String(prNumber))}/verification`,
      { timeout: 30000 },
    ),
  // The session behind a native PR and its first prompt (`{ intent }`, null when none).
  getPullIntent: (projectId: string, prNumber: number | string) =>
    fetchJSON(
      `/projects/${encodeURIComponent(projectId)}/pulls/${encodeURIComponent(String(prNumber))}/intent`,
    ),
  // Fetch an auth-gated image (e.g. an evidence screenshot's `/api/...` URL) as
  // an object URL, since <img src> can't send the auth header. Caller revokes it.
  fetchApiImageObjectUrl: async (apiPath: string): Promise<string> => {
    const res = await fetch(`${getApiBase()}${apiPath.replace(/^\/api(?=\/)/, '')}`, {
      headers: getAuthHeaders(),
    });
    if (!res.ok) throw new Error(`Failed to load image (${res.status})`);
    return URL.createObjectURL(await res.blob());
  },
  getSessionChanges: (sessionId: any, opts: any = {}) =>
    fetchJSON(`/sessions/${sessionId}/changes`, { signal: opts.signal }),
  /** Reset the session worktree to its base and clear `changes_ready`. */
  discardSessionChanges: (sessionId: any) =>
    fetchJSON(`/sessions/${sessionId}/discard-changes`, { method: 'POST', timeout: 60_000 }),
  /** Documents an agent generated during the session (Artifacts panel). */
  getSessionArtifacts: (sessionId: any, opts: any = {}) =>
    fetchJSON(`/sessions/${sessionId}/artifacts`, { signal: opts.signal }),
  deleteSessionArtifact: (sessionId: any, artifactId: any) =>
    fetchJSON(`/sessions/${sessionId}/artifacts/${artifactId}`, { method: 'DELETE' }),
  /**
   * Most-recent Finalize run for a session. Returns `{ run: null }` when
   * the session has never triggered a Finalize run — used by the read-only
   * reviewer-threads sidecar to discover its current run id.
   *
   * `opts.signal` lets the sidecar cancel an in-flight request when the
   * caller unmounts (or the user switches sessions) so a slow response
   * can't resolve into a stale React state setter after teardown.
   */
  getLatestFinalizeRunForSession: (sessionId: any, opts: any = {}) =>
    // `includeStale=0` skips the server's `git rev-parse HEAD` spawn: the UI
    // only consumes `run`/`steps`/`phases`, and the spawn on this hot-path poll
    // is what delays queued step rows from appearing during a busy run.
    fetchJSON(`/sessions/${sessionId}/finalize-runs/latest?includeStale=0`, {
      signal: opts.signal,
    }),
  /**
   * Start a new Finalize Code Changes run for a card. The server resolves
   * the bound session's worktree + branch + HEAD sha, idempotency-keys the
   * tuple, and either short-circuits (`reused: true`) when a non-terminal
   * row already exists or kicks off a background run. Returns
   * `{ run_id, status, reused }` on success.
   *
   * 4xx error shapes (surfaced via fetchJSON's `Error.message`):
   *   - 400 `no_session` / `no_worktree` / `no_branch` — card is not yet
   *     in a finalizable state.
   *   - 404 — project or card not found / cross-project.
   *   - 409 `in_flight` — a non-terminal run already exists for the
   *     same (project, branch, head_sha, mode).
   *
   * `mode` selects which phases run: `'full'` (default — the one Finalize
   * button: rebase + reviewer + checks). `'checks'` / `'review'` are legacy
   * single-phase modes kept for back-compat; the UI only sends `'full'`.
   */
  startFinalizeRun: (
    projectId: any,
    cardId: any,
    { mode = 'full', machineId, reviewerEngine, rememberReviewerEngine }: any = {},
  ) =>
    fetchJSON(`/projects/${projectId}/cards/${cardId}/finalize`, {
      method: 'POST',
      body: JSON.stringify({
        mode,
        ...(machineId ? { machineId } : {}),
        // Review with another engine, from a Finalize note.
        ...(reviewerEngine
          ? { reviewerEngine, rememberReviewerEngine: !!rememberReviewerEngine }
          : {}),
      }),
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
  /**
   * Kick off Finalize for an ad-hoc session. Creates a kanban card on first
   * use when the session is not already card-linked. See `startFinalizeRun`
   * for the `mode` contract.
   */
  startFinalizeRunForSession: (
    projectId: any,
    sessionId: any,
    { mode = 'full', machineId, reviewerEngine, rememberReviewerEngine }: any = {},
  ) =>
    fetchJSON(`/projects/${projectId}/sessions/${sessionId}/finalize`, {
      method: 'POST',
      // A desktop-run session's Finalize hands it to the Hub, which checks the
      // click came from the machine it runs on.
      body: JSON.stringify({
        mode,
        ...(machineId ? { machineId } : {}),
        ...(reviewerEngine
          ? { reviewerEngine, rememberReviewerEngine: !!rememberReviewerEngine }
          : {}),
      }),
    }),
  /**
   * Finalize on a desktop Local session of a linked project: move it to the
   * Hub, which finalizes it. Waits for the Hub (it pushes and checks out the
   * branch), so no client timeout. A refusal carries `body.error`, e.g.
   * `uncommitted` (with `commitMessage`) or `needs_branch` (with `suggestedBranch`).
   */
  moveSessionToHub: (
    sessionId: string,
    body: {
      machineId: string | null;
      automation?: string;
      commitAll?: boolean;
      commitMessage?: string;
      branchName?: string;
    },
  ) =>
    fetchJSON<{
      ok: true;
      sessionId: string;
      agentId: string | null;
      relinkFailed: Array<{ cardId: string; reason: string }>;
      keptWorktree?: string;
      keptReason?: 'newer_work' | 'remove_failed';
    }>(`/sessions/${encodeURIComponent(sessionId)}/move-to-hub`, {
      method: 'POST',
      body: JSON.stringify(body),
      timeout: null,
    }),
  /** The session's latest on-demand review (a review outside Finalize) and its history. */
  getOnDemandReview: (sessionId: string, opts: { signal?: AbortSignal } = {}) =>
    fetchJSON<{
      review: OnDemandReviewSummary | null;
      history: OnDemandReviewSummary[];
      running: boolean;
      /** The remembered branch to review against; null or absent: the default. */
      baseChoice?: string | null;
    }>(`/sessions/${encodeURIComponent(sessionId)}/on-demand-review`, { signal: opts.signal }),
  /**
   * Review the session's current changes on its machine; returns the running
   * review when one runs. `baseBranch`: a name reviews against that branch,
   * null against the default (forgetting the remembered one), absent against
   * the remembered one, else the default.
   */
  startOnDemandReview: (
    sessionId: string,
    opts: { engine?: string; rememberEngine?: boolean; baseBranch?: string | null } = {},
  ) =>
    fetchJSON<{ review: OnDemandReviewSummary; alreadyRunning: boolean }>(
      `/sessions/${encodeURIComponent(sessionId)}/on-demand-review`,
      {
        method: 'POST',
        body: JSON.stringify({
          ...(opts.engine ? { engine: opts.engine, rememberEngine: !!opts.rememberEngine } : {}),
          ...(opts.baseBranch !== undefined ? { baseBranch: opts.baseBranch } : {}),
        }),
      },
    ),
  /** Branches the session's review can compare against, read on the machine with the code. */
  listOnDemandReviewBranches: (
    sessionId: string,
    opts: { query?: string; signal?: AbortSignal } = {},
  ) =>
    fetchJSON<OnDemandReviewBranches>(
      `/sessions/${encodeURIComponent(sessionId)}/on-demand-review/branches${
        opts.query ? `?q=${encodeURIComponent(opts.query)}` : ''
      }`,
      { signal: opts.signal },
    ),
  cancelOnDemandReview: (sessionId: string) =>
    fetchJSON<{ review: OnDemandReviewSummary }>(
      `/sessions/${encodeURIComponent(sessionId)}/on-demand-review/cancel`,
      { method: 'POST', body: '{}' },
    ),
  pushFinalizeRun: (projectId: any, runId: any, { force = false }: any = {}) =>
    fetchJSON(`/projects/${projectId}/finalize/${runId}/push`, {
      method: 'POST',
      body: JSON.stringify({ force }),
    }),
  getDefaultBranchSync: (projectId: string) =>
    fetchJSON<DefaultBranchSyncState>(
      `/projects/${encodeURIComponent(projectId)}/default-branch-sync`,
    ),
  syncDefaultBranchNow: (projectId: string) =>
    fetchJSON<DefaultBranchSyncResult>(
      `/projects/${encodeURIComponent(projectId)}/default-branch-sync`,
      { method: 'POST' },
    ),
  mergeLocalBranch: (projectId: string, target: { cardId: string } | { runId: string }) =>
    fetchJSON<{
      merged: true;
      baseBranch: string;
      headBranch: string;
      mergedSha: string;
      note: string;
    }>(`/projects/${encodeURIComponent(projectId)}/finalize/local-merge`, {
      method: 'POST',
      body: JSON.stringify(target),
    }),
  pushSessionToGithub: (projectId: any, sessionId: any, { force = false }: any = {}) =>
    fetchJSON(`/projects/${projectId}/sessions/${sessionId}/push-to-github`, {
      method: 'POST',
      body: JSON.stringify({ force }),
    }),
  // Unified diff for a PR (text/plain) — GitHub or Agent Hub-native by URL.
  getPrDiffText: async (prUrl: any) => {
    const res = await fetch(`${getApiBase()}/pr/diff?prUrl=${encodeURIComponent(prUrl)}`, {
      headers: { ...getAuthHeaders() },
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new Error(`Diff fetch failed (${res.status})`);
    return res.text();
  },
  // Edit a native (Agent Hub-hosted) pull request's title/body/baseBranch.
  updateNativePr: (projectId: any, number: any, data: any) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  // Create (or reuse) a native PR for a branch already pushed to the Hub.
  createNativePr: (projectId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/pulls`, { method: 'POST', body: JSON.stringify(data) }),
  getNativePrBranchChanges: (projectId: any, headBranch: any, baseBranch?: any) =>
    fetchJSON(`/projects/${projectId}/pulls/branch-changes`, {
      method: 'POST',
      body: JSON.stringify({
        headBranch,
        ...(baseBranch ? { baseBranch } : {}),
      }),
    }),
  // AI-suggested PR title/body from the branch diff (60-90s model call).
  generatePrDescription: (projectId: any, headBranch: any) =>
    fetchJSON(`/projects/${projectId}/pulls/generate-description`, {
      method: 'POST',
      body: JSON.stringify({ headBranch }),
      timeout: 120000,
    }),
  // Recently pushed branches without an open PR (Compare & PR banner).
  getGitHostRecentPushes: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/git-host/recent-pushes`),
  reopenNativePr: (projectId: any, number: any) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/reopen`, { method: 'POST' }),
  // Arm/disarm auto-merge on a native (Agent Hub-hosted) PR. Returns
  // { pr, merged } — `merged: true` when arming an already-green PR merged it.
  setNativePrAutoMerge: (projectId: any, number: any, enabled: boolean) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/auto-merge`, {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    }),
  // Schedule auto-merge for a device-local wall-clock time (`YYYY-MM-DDTHH:mm`)
  // in `timeZone`; the server converts to UTC. `null` clears the schedule.
  scheduleNativePrAutoMerge: (
    projectId: any,
    number: any,
    localDateTime: string | null,
    timeZone?: string,
  ) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/auto-merge/schedule`, {
      method: 'PUT',
      body: JSON.stringify({ localDateTime, timeZone }),
    }),
  // Undo a merged PR: commits the inverse on the base branch and pushes the
  // moved branch to the GitHub mirror. Adds a commit; never rewrites history.
  revertNativePr: (projectId: any, number: any) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/revert`, { method: 'POST' }),
  // Merge the base branch into the PR head (GitHub's "Update branch").
  updateNativePrBranch: (projectId: any, number: any) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/update-branch`, { method: 'POST' }),
  // kind: 'human' flips the human-review flag only; 'agent' dispatches the
  // project Reviewer agent only; 'both' (default) does both (legacy behavior).
  requestNativePrReview: (projectId: any, number: any, requested: any = true, kind: any = 'both') =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/request-review`, {
      method: 'POST',
      body: JSON.stringify({ requested, kind }),
    }),
  // PR environments (keyed by the PR; Hub-hosted and GitHub PRs).
  // Start queues a build at the PR head and returns { ok, environment };
  // poll getNativePrPreviewState for queued → building → ready/failed.
  startNativePrPreview: (projectId: any, number: any, opts: any = {}) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/preview/start`, {
      method: 'POST',
      body: JSON.stringify(opts),
    }),
  stopNativePrPreview: (projectId: any, number: any) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/preview/stop`, { method: 'POST' }),
  getNativePrPreviewState: (projectId: any, number: any) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/preview/state`),
  // PR environment access: share links for people outside the Hub, and a
  // single-use member ticket URL for opening the environment yourself.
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
    fetchJSON<{ url: string }>(`/projects/${projectId}/pulls/${number}/preview/access`, {
      method: 'POST',
    }),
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
  submitNativePrReview: (projectId: any, number: any, { state, body = '' }: any) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/reviews`, {
      method: 'POST',
      body: JSON.stringify({ state, body }),
    }),
  // Dismiss a submitted verdict review (GitHub "Dismiss review"). One-way; a
  // reason is required. The row stays for history but stops counting toward
  // the review decision and renders collapsed with the note.
  dismissNativePrReview: (projectId: any, number: any, reviewId: any, reason: any) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/reviews/${reviewId}/dismiss`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),
  addNativePrComment: (projectId: any, number: any, { filePath, line, side = 'new', body }: any) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/comments`, {
      method: 'POST',
      body: JSON.stringify({ filePath, line, side, body }),
    }),
  deleteNativePrComment: (projectId: any, number: any, commentId: any) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/comments/${commentId}`, {
      method: 'DELETE',
    }),
  // Resolve/unresolve the inline comment thread anchored at filePath+line+side.
  setNativePrCommentThreadResolved: (
    projectId: any,
    number: any,
    { filePath, line, side = 'new', resolved }: any,
  ) =>
    fetchJSON(`/projects/${projectId}/pulls/${number}/comment-threads/resolve`, {
      method: 'POST',
      body: JSON.stringify({ filePath, line, side, resolved }),
    }),
  // Re-run a finished push/pr-ci run — all jobs, or one job when jobId set.
  rerunCiRun: (projectId: any, runId: any, jobId?: any) =>
    fetchJSON(`/projects/${projectId}/ci-runs/${runId}/rerun`, {
      method: 'POST',
      body: JSON.stringify(jobId ? { jobId } : {}),
    }),
  // Run history (Runners page) — finalize + push-CI runs.
  getCiRuns: (projectId: any, { trigger = 'all', limit = 30 }: any = {}) =>
    fetchJSON(`/projects/${projectId}/ci-runs?trigger=${trigger}&limit=${limit}`),
  getCiRunStats: (projectId: any, { range = 'all' }: any = {}) =>
    fetchJSON(`/projects/${projectId}/ci-runs/stats?range=${encodeURIComponent(range)}`),
  getCiRunnerOptions: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/ci-runs/runner-options`),
  getCiRunDetail: (projectId: any, runId: any) =>
    fetchJSON(`/projects/${projectId}/ci-runs/${runId}`),
  getDefaultBranchHealth: (projectId: any) =>
    fetchJSON(`/projects/${encodeURIComponent(projectId)}/finalize/default-branch-health`),
  getFinalizeQaSetup: (projectId: string) =>
    fetchJSON<FinalizeQaSetupWire>(`/projects/${encodeURIComponent(projectId)}/finalize/qa-setup`),
  getQaReadiness: (projectId: string) =>
    fetchJSON<QaReadinessState>(`/projects/${encodeURIComponent(projectId)}/qa/readiness`),
  startQaReadiness: (projectId: string) =>
    fetchJSON<{ check: QaReadinessCheck; joined: boolean }>(
      `/projects/${encodeURIComponent(projectId)}/qa/readiness`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
  cancelQaReadiness: (projectId: string) =>
    fetchJSON<{ cancelled: boolean }>(
      `/projects/${encodeURIComponent(projectId)}/qa/readiness/cancel`,
      { method: 'POST' },
    ),
  fetchQaReadinessScreenshot: async (
    projectId: string,
    checkId: string,
    artifactId: string,
  ): Promise<Blob> => {
    const res = await fetch(
      `${getApiBase()}/projects/${encodeURIComponent(projectId)}/qa/readiness/${encodeURIComponent(checkId)}/screenshots/${encodeURIComponent(artifactId)}`,
      { headers: getAuthHeaders() },
    );
    if (!res.ok) throw new Error(`Failed to load the screenshot (${res.status})`);
    return res.blob();
  },
  // Guided "Set up QA" session.
  getQaSetup: (projectId: string) =>
    fetchJSON<QaSetupState>(`/projects/${encodeURIComponent(projectId)}/qa-setup`),
  // Undo "QA does not apply", or cancel a turn-on that waits for a merge.
  clearQaSetup: (projectId: string) =>
    fetchJSON<QaSetupState>(`/projects/${encodeURIComponent(projectId)}/qa-setup`, {
      method: 'DELETE',
    }),
  // Whether to offer setup, for a project that was just added.
  getQaSetupOffer: (projectId: string) =>
    fetchJSON<{ offer: QaSetupOffer }>(`/projects/${encodeURIComponent(projectId)}/qa-setup/offer`),
  dismissQaSetupOffer: (projectId: string) =>
    fetchJSON<{ offer: QaSetupOffer }>(
      `/projects/${encodeURIComponent(projectId)}/qa-setup/offer`,
      { method: 'DELETE' },
    ),
  startQaSetup: (projectId: string) =>
    fetchJSON<{ sessionId: string; agentId: string }>(
      `/projects/${encodeURIComponent(projectId)}/qa-setup/wizard`,
      { method: 'POST' },
    ),
  getQaSetupLink: (projectId: string) =>
    fetchJSON<QaSetupLink>(`/projects/${encodeURIComponent(projectId)}/qa-setup/link`),
  setQaSetupLinkHidden: (projectId: string, hidden: boolean) =>
    fetchJSON<QaSetupLink>(`/projects/${encodeURIComponent(projectId)}/qa-setup/link`, {
      method: 'PUT',
      body: JSON.stringify({ hidden }),
    }),
  addQaAgent: (projectId: string) =>
    fetchJSON<{ agentId: string }>(`/projects/${encodeURIComponent(projectId)}/qa/agent`, {
      method: 'POST',
    }),
  listQaEnvironments: (projectId: string) =>
    fetchJSON<{ environments: QaEnvironmentWire[] }>(
      `/projects/${encodeURIComponent(projectId)}/qa/environments`,
    ),
  createQaEnvironment: (projectId: string, input: QaEnvironmentInput) =>
    fetchJSON<{ environment: QaEnvironmentWire }>(
      `/projects/${encodeURIComponent(projectId)}/qa/environments`,
      { method: 'POST', body: JSON.stringify(input) },
    ),
  updateQaEnvironment: (projectId: string, environmentId: string, input: QaEnvironmentInput) =>
    fetchJSON<{ environment: QaEnvironmentWire }>(
      `/projects/${encodeURIComponent(projectId)}/qa/environments/${encodeURIComponent(environmentId)}`,
      { method: 'PATCH', body: JSON.stringify(input) },
    ),
  deleteQaEnvironment: (projectId: string, environmentId: string) =>
    fetchJSON<{ ok: true }>(
      `/projects/${encodeURIComponent(projectId)}/qa/environments/${encodeURIComponent(environmentId)}`,
      { method: 'DELETE' },
    ),
  getQaRunVideo: (projectId: string, runId: string, opts: { signal?: AbortSignal } = {}) =>
    fetchJSON<QaRunVideo>(
      `/projects/${encodeURIComponent(projectId)}/qa/runs/${encodeURIComponent(runId)}/video`,
      { signal: opts.signal },
    ),
  // What Finalize QA tested (server/routes/qa-history.ts).
  listQaHistory: (projectId: string, { result, q, cursor, group, days }: QaHistoryQuery) => {
    const qs = new URLSearchParams({ result });
    if (q) qs.set('q', q);
    if (cursor) qs.set('cursor', cursor);
    if (group) qs.set('group', group);
    if (days) qs.set('days', String(days));
    return fetchJSON<QaHistoryPage>(`/projects/${encodeURIComponent(projectId)}/qa/history?${qs}`);
  },
  getQaHistoryEntry: (projectId: string, entryId: string) =>
    fetchJSON<QaHistoryDetail>(
      `/projects/${encodeURIComponent(projectId)}/qa/history/${encodeURIComponent(entryId)}`,
    ),
  getQaReport: (projectId: string, days: number) =>
    fetchJSON<QaReport>(`/projects/${encodeURIComponent(projectId)}/qa/report?days=${days}`),
  markQaMissed: (projectId: string, entryId: string, note: string) =>
    fetchJSON<QaHistoryEntry>(
      `/projects/${encodeURIComponent(projectId)}/qa/history/${encodeURIComponent(entryId)}/missed`,
      { method: 'PUT', body: JSON.stringify({ note }) },
    ),
  clearQaMissed: (projectId: string, entryId: string) =>
    fetchJSON<QaHistoryEntry>(
      `/projects/${encodeURIComponent(projectId)}/qa/history/${encodeURIComponent(entryId)}/missed`,
      { method: 'DELETE' },
    ),
  resolveQaHistoryLink: (projectId: string, link: { planId: string; runId: string | null }) => {
    const qs = new URLSearchParams({ plan: link.planId });
    if (link.runId) qs.set('run', link.runId);
    return fetchJSON<QaHistoryLink>(
      `/projects/${encodeURIComponent(projectId)}/qa/history-link?${qs}`,
    );
  },
  getQaRunEvidence: (projectId: string, runId: string, opts: { signal?: AbortSignal } = {}) =>
    fetchJSON<FinalizeQaRoundResponse>(
      `/projects/${encodeURIComponent(projectId)}/qa/runs/${encodeURIComponent(runId)}/evidence`,
      { signal: opts.signal },
    ),
  getQaRunEnvironmentLog: (projectId: string, environmentId: string) =>
    fetchJSON<{ status: string; detail: string | null; lines: string[] }>(
      `/projects/${encodeURIComponent(projectId)}/qa/run-environments/${encodeURIComponent(environmentId)}/log`,
    ),
  fetchQaRunScreenshot: (projectId: string, runId: string, artifactId: string): Promise<Blob> =>
    fetchQaScreenshot(
      `/projects/${encodeURIComponent(projectId)}/qa/runs/${encodeURIComponent(runId)}/screenshots/${encodeURIComponent(artifactId)}`,
    ),
  // Per-project Stats page — daily/weekly/monthly product metrics.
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
    return fetchJSON<QualityStatsResponse>(
      `/projects/${encodeURIComponent(projectId)}/stats/quality${qs}`,
    );
  },
  getProjectPipelineStats: (projectId: string, query: { since: string; bucket: PipelineBucket }) =>
    fetchJSON<PipelineStatsWithMetrics>(
      `/projects/${encodeURIComponent(projectId)}/stats/pipeline${pipelineStatsQuery(query)}`,
    ),
  getProjectPipelineItems: (
    projectId: string,
    target: PipelineItemsTarget,
    window: PipelineMetrics['window'],
  ) =>
    fetchJSON<PipelineItems>(
      `/projects/${encodeURIComponent(projectId)}/stats/pipeline/items${pipelineItemsQuery(target, window)}`,
    ),
  getProjectOutcomes: (
    projectId: string,
    { groupBy = 'agent', range = '30d' }: { groupBy?: OutcomeGroupBy; range?: string } = {},
  ) => {
    const qs = new URLSearchParams({ group_by: groupBy, range });
    return fetchJSON<OutcomesResponse>(
      `/projects/${encodeURIComponent(projectId)}/outcomes?${qs.toString()}`,
    );
  },
  getFinalizeStepOutput: (projectId: any, runId: any, stepIndex: any, opts: any = {}) =>
    fetchJSON(`/projects/${projectId}/finalize/${runId}/steps/${stepIndex}/output`, {
      signal: opts.signal,
    }),
  /** The round one QA run belongs to: every case with its evidence so far. */
  getFinalizeQaRound: (sessionId: string, qaRunId: string, opts: { signal?: AbortSignal } = {}) =>
    fetchJSON<FinalizeQaRoundResponse>(
      `/sessions/${encodeURIComponent(sessionId)}/finalize-qa?qaRunId=${encodeURIComponent(qaRunId)}`,
      { signal: opts.signal },
    ),
  getFinalizeQaEnvironmentLog: (sessionId: string, environmentId: string) =>
    fetchJSON<{ status: string; detail: string | null; lines: string[] }>(
      `/sessions/${encodeURIComponent(sessionId)}/finalize-qa/environments/${encodeURIComponent(environmentId)}/log`,
    ),
  fetchFinalizeQaScreenshot: (
    sessionId: string,
    qaRunId: string,
    artifactId: string,
  ): Promise<Blob> =>
    fetchQaScreenshot(
      `/sessions/${encodeURIComponent(sessionId)}/finalize-qa/${encodeURIComponent(qaRunId)}/screenshots/${encodeURIComponent(artifactId)}`,
    ),
  /**
   * Cancel an in-flight Finalize run: flips the row to `cancelled`, trips the
   * orchestrator's CancelSignal (which kills in-flight check steps and tears
   * down their runners), and halts the session's agent turn.
   */
  cancelFinalizeRun: (projectId: any, runId: any) =>
    fetchJSON(`/projects/${projectId}/finalize/${runId}/cancel`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  /**
   * Diff-anchored reviewer threads for a Finalize run. Read-only.
   * Returns `{ run_id, reviewer_verdict, threads }` with threads pre-sorted
   * by `file_path ASC, line_start ASC, created_at ASC` so the sidecar can
   * group by file without re-sorting.
   *
   * Accepts an optional `opts.signal` (`AbortSignal`) so the sidecar can
   * cancel pending requests on unmount / session-switch and avoid the
   * "fetched after teardown" warning in dev tools.
   */
  /**
   * "Turn into a check": start a session on the project's Dev agent with the
   * correction-to-check skill, from a user message or a reviewer finding.
   */
  startCorrectionCheck: (body: { sourceType: 'message' | 'finding'; sourceId: string }) =>
    fetchJSON<{
      check: { id: string; session_id: string; status: string };
      session: { sessionId: string; agentId: string; projectId: string; name: string; ref: string };
    }>('/correction-checks', { method: 'POST', body: JSON.stringify(body), timeout: 30000 }),
  /** Check suggestions for the repeated finding patterns one Finalize run raised. */
  getRunCheckSuggestions: (runId: string, opts: { signal?: AbortSignal } = {}) =>
    fetchJSON<{ projectId: string; threshold: number; suggestions: FindingCheckSuggestion[] }>(
      `/finalize-runs/${encodeURIComponent(runId)}/check-suggestions`,
      { signal: opts.signal },
    ),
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
    fetchJSON<{ threshold: number }>(
      `/projects/${encodeURIComponent(projectId)}/finding-check-suggestions/settings`,
    ),
  setFindingCheckThreshold: (projectId: string, threshold: number) =>
    fetchJSON<{ threshold: number }>(
      `/projects/${encodeURIComponent(projectId)}/finding-check-suggestions/settings`,
      { method: 'PUT', body: JSON.stringify({ threshold }) },
    ),
  getReviewerThreads: (projectId: any, runId: any, opts: any = {}) =>
    fetchJSON(`/projects/${projectId}/finalize/${runId}/reviewer-threads`, {
      signal: opts.signal,
    }),
  /** Per-CI-job resource high-water marks (peak mem / CPU) for a finalize run. */
  getFinalizeRunResources: (projectId: any, runId: any, opts: any = {}) =>
    fetchJSON(`/projects/${projectId}/finalize/${runId}/job-resources`, {
      signal: opts.signal,
    }),
  summarizeSession: (sessionId: any) =>
    fetchJSON(`/sessions/${sessionId}/summarize`, { method: 'POST', timeout: 120000 }),
  // Skill Builder Phase 4 — spawn the coach to extract a skill from this
  // session's transcript. Returns { sessionId, agentId, session }.
  extractSkillFromSession: (sessionId: any) =>
    fetchJSON(`/sessions/${sessionId}/extract-skill`, { method: 'POST', timeout: 30000 }),
  getMessageEvents: (messageId: any) => fetchJSON(`/messages/${messageId}/events`),
  getSessionProgress: (sessionId: any) => fetchJSON(`/sessions/${sessionId}/progress`),
  deleteSession: (sessionId: any) => fetchJSON(`/sessions/${sessionId}`, { method: 'DELETE' }),
  // The epic this session manages and the workers archiving it would stop.
  getEpicCloseImpact: (sessionId: any) => fetchJSON(`/sessions/${sessionId}/epic-close-impact`),
  getBulkEpicCloseImpact: (agentId: any, scope: 'all' | 'pushed' | 'merged') =>
    fetchJSON(`/agents/${agentId}/sessions/epic-close-impact?scope=${scope}`),
  // Soft-delete recovery — rows within the 24-hour window, newest first.
  getArchivedSessions: (agentId: any) => fetchJSON(`/agents/${agentId}/archived-sessions`),
  restoreSession: (sessionId: any) =>
    fetchJSON(`/sessions/${sessionId}/restore`, { method: 'POST' }),
  clearAllSessions: (agentId: any) =>
    fetchJSON(`/agents/${agentId}/sessions`, { method: 'DELETE' }),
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
    fetchJSON<SessionWire & Record<string, unknown>>(`/sessions/${sessionId}`, {
      method: 'PATCH',
      body: JSON.stringify({ pinned }),
    }),
  getSessionFolders: (agentId: string) =>
    fetchJSON<SessionFolderListingWire>(`/agents/${encodeURIComponent(agentId)}/session-folders`),
  createSessionFolder: (agentId: string, name: string) =>
    fetchJSON<{ folder: SessionFolderWire }>(
      `/agents/${encodeURIComponent(agentId)}/session-folders`,
      { method: 'POST', body: JSON.stringify({ name }) },
    ),
  renameSessionFolder: (folderId: string, name: string) =>
    fetchJSON<{ folder: SessionFolderWire }>(`/session-folders/${encodeURIComponent(folderId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    }),
  deleteSessionFolder: (folderId: string) =>
    fetchJSON<{ ok: true }>(`/session-folders/${encodeURIComponent(folderId)}`, {
      method: 'DELETE',
    }),
  setSessionFolder: (sessionId: string, folderId: string | null) =>
    fetchJSON<{ sessionId: string; folderId: string | null }>(`/sessions/${sessionId}/folder`, {
      method: 'PUT',
      body: JSON.stringify({ folderId }),
    }),
  updateSession: (sessionId: any, data: any) =>
    fetchJSON(`/sessions/${sessionId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  getAcceptanceCases: (source: AcceptanceCaseSource) =>
    fetchJSON<ReviewedCaseList>(acceptanceCasesPath(source)),
  putAcceptanceCases: (
    source: AcceptanceCaseSource,
    body: { cases: AcceptanceCaseEdit[]; expectedRevision: number },
  ) =>
    fetchJSON<ReviewedCaseList>(acceptanceCasesPath(source), {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  approveAcceptanceCases: (source: AcceptanceCaseSource, body: { expectedRevision: number }) =>
    fetchJSON<ReviewedCaseList>(`${acceptanceCasesPath(source)}/approve`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  markAcceptanceCasesNotNeeded: (
    source: AcceptanceCaseSource,
    body: { reason?: string; expectedRevision: number },
  ) =>
    fetchJSON<ReviewedCaseList>(`${acceptanceCasesPath(source)}/not-needed`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  /** 404 on a Hub that cannot draft cases. */
  draftAcceptanceCases: (
    source: AcceptanceCaseSource,
    body: { replaceApproved?: boolean; expectedRevision: number },
  ) =>
    fetchJSON<ReviewedCaseList>(`${acceptanceCasesPath(source)}/draft`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getCardEscapedDefects: (projectId: string, cardId: string) =>
    fetchJSON<CardEscapedDefects>(escapedDefectsPath(projectId, cardId)),
  confirmEscapedDefect: (projectId: string, cardId: string, linkId: string) =>
    fetchJSON<EscapedDefectLink>(`${escapedDefectsPath(projectId, cardId)}/${linkId}/confirm`, {
      method: 'POST',
    }),
  changeEscapedDefectCause: (
    projectId: string,
    cardId: string,
    linkId: string,
    causeCardId: string,
  ) =>
    fetchJSON<EscapedDefectLink>(`${escapedDefectsPath(projectId, cardId)}/${linkId}/cause`, {
      method: 'PUT',
      body: JSON.stringify({ causeCardId }),
    }),
  addProposedDefectCase: (projectId: string, cardId: string, linkId: string) =>
    fetchJSON<CardEscapedDefects>(
      `${escapedDefectsPath(projectId, cardId)}/${linkId}/proposed-case`,
      { method: 'POST' },
    ),
  dismissProposedDefectCase: (projectId: string, cardId: string, linkId: string) =>
    fetchJSON<CardEscapedDefects>(
      `${escapedDefectsPath(projectId, cardId)}/${linkId}/proposed-case`,
      { method: 'DELETE' },
    ),
  removeEscapedDefect: (projectId: string, cardId: string, linkId: string) =>
    fetchJSON<EscapedDefectLink>(`${escapedDefectsPath(projectId, cardId)}/${linkId}`, {
      method: 'DELETE',
    }),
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
  /**
   * Link a Design Studio design to a session so its live canvas renders in a
   * preview pane beside the chat. Pass `designId: null` to clear the link.
   */
  setSessionLinkedDesign: (sessionId: any, designId: any) =>
    fetchJSON(`/sessions/${sessionId}/linked-design`, {
      method: 'PUT',
      body: JSON.stringify({ designId: designId ?? null }),
    }),
  setSessionLinkedEpic: (sessionId: any, epicId: any) =>
    fetchJSON(`/sessions/${sessionId}/linked-epic`, {
      method: 'PUT',
      body: JSON.stringify({ epicId: epicId ?? null }),
    }),
  /** Choose an initial branch, or switch a clean provisioned worktree. */
  setSessionTargetBranch: (sessionId: any, branch: string | null) =>
    fetchJSON(`/sessions/${sessionId}/target-branch`, {
      method: 'PUT',
      body: JSON.stringify({ branch: branch ?? null }),
    }),
  getSessionGitBranch: (sessionId: any) => fetchJSON(`/sessions/${sessionId}/git-branch`),
  setSessionWorktreeBranch: (sessionId: any, branch: any) =>
    fetchJSON(`/sessions/${sessionId}/worktree-branch`, {
      method: 'PUT',
      body: JSON.stringify({ branch: branch ?? null }),
    }),
  // `setSessionWorktree` was removed when Agent Hub locked to
  // worktree-only sessions. The legacy `PUT /sessions/:id/worktree`
  // endpoint no longer exists.

  setSessionAskMode: (sessionId: any, enabled: any) =>
    fetchJSON(`/sessions/${sessionId}/ask-mode`, {
      method: 'PUT',
      body: JSON.stringify({ enabled }),
    }),
  /**
   * Session mode picker: 'chat' (normal build) or 'design' (loads the design
   * skill + renders the in-session canvas pane). The server rejects 'design'
   * for a worktree-less session — surface that error to the caller. Returns the
   * enriched session row.
   */
  setSessionMode: (sessionId: any, mode: any) =>
    fetchJSON(`/sessions/${sessionId}/mode`, {
      method: 'PUT',
      body: JSON.stringify({ mode }),
    }),
  /** Codex reasoning ("thinking") level: 'high' (default) or 'pro' (→ xhigh). */
  setSessionReasoningEffort: (sessionId: any, effort: any) =>
    fetchJSON(`/sessions/${sessionId}/reasoning-effort`, {
      method: 'PUT',
      body: JSON.stringify({ effort }),
    }),
  /** Outer PAV — partial updates: pass only keys you want to change; null clears. */
  setSessionOrchestration: (sessionId: any, body: any) =>
    fetchJSON(`/sessions/${sessionId}/orchestration`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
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
      timeout: 30000,
    }),
  /**
   * Start a follow-up session from an existing one. Unlike forward, the target
   * agent defaults to the source session's own agent and the seed is the
   * Finalize summary rather than the whole transcript.
   */
  startFollowUpSession: (sessionId: any, { targetAgentId, prompt, autoStart }: any = {}) =>
    fetchJSON(`/sessions/${sessionId}/follow-up`, {
      method: 'POST',
      body: JSON.stringify({
        ...(targetAgentId ? { targetAgentId } : {}),
        ...(prompt ? { prompt } : {}),
        ...(autoStart != null ? { autoStart: !!autoStart } : {}),
      }),
      timeout: 30000,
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
  deleteAgent: (agentId: any) =>
    fetch(`${getApiBase()}/agents/${agentId}`, {
      method: 'DELETE',
      headers: { ...getAuthHeaders(), ...gatewayProjectHeaders(`/agents/${agentId}`) },
    }).then((res: any) => {
      if (!res.ok) throw new Error(`API error: ${res.status}`);
      return null;
    }),

  // Designs (Claude Design — Phase 1)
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
  forwardDesign: (
    id: any,
    {
      targetAgentId,
      prompt,
      autoStart,
      includeMessages = true,
      includeFiles = true,
      messageCount,
    }: any = {},
  ) =>
    fetchJSON(`/designs/${id}/forward`, {
      method: 'POST',
      body: JSON.stringify({
        targetAgentId,
        ...(prompt ? { prompt } : {}),
        ...(autoStart != null ? { autoStart: !!autoStart } : {}),
        includeMessages: includeMessages !== false,
        includeFiles: includeFiles !== false,
        ...(Number.isFinite(messageCount) ? { messageCount } : {}),
      }),
      timeout: 30000,
    }),

  // Usage
  getUsage: () => fetchJSON('/usage'),

  // Skills & Context
  getSkills: (agentId: any) => fetchJSON(`/agents/${agentId}/skills`),
  getProjectSkills: (projectId: any) => fetchJSON(`/projects/${projectId}/skills`),
  // Project-owned read for the skill editor — works without a reference agent.
  getProjectSkill: (projectId: any, skillId: any) =>
    fetchJSON(`/projects/${projectId}/skills/${encodeURIComponent(skillId)}`),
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
  createProjectSkill: (projectId: any, body: any) =>
    fetchJSON(`/projects/${projectId}/skills`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateProjectSkill: (projectId: any, skillId: any, body: any) =>
    fetchJSON(`/projects/${projectId}/skills/${encodeURIComponent(skillId)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  uninstallSkill: (projectId: any, skillId: any) =>
    fetchJSON(`/projects/${projectId}/skills/${skillId}`, { method: 'DELETE' }),

  // Per-project default-on skills — auto-loaded into every session in the
  // project. Reads are open; writes (POST/DELETE) require Admin+ server-side.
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

  // Skill improvement review — agent-suggested lessons pending human review.
  // Approve promotes into the skill's `## Learned Lessons`; reject discards
  // (with optional audit reason). Approve/reject require Admin+.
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
  // MEMORY.md changes proposed by the reflector, held for review. Approve needs
  // Admin and a signed-in person; `confirmedTargetText` approves against a
  // target entry that changed since the proposal (the server returned 409 stale).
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
  // Stored learned lessons (active + retired) with counters. Retire/restore
  // require Admin+; a retired lesson leaves SKILL.md but stays recoverable.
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

  // Global (shared) skills — written to the data-dir global tier, visible to
  // every agent in every project (precedence: project > global > bundled).
  getGlobalSkills: () => fetchJSON(`/global-skills`),
  getGlobalSkill: (skillId: any) => fetchJSON(`/global-skills/${encodeURIComponent(skillId)}`),
  createGlobalSkill: (body: any) =>
    fetchJSON(`/global-skills`, { method: 'POST', body: JSON.stringify(body) }),
  updateGlobalSkill: (skillId: any, body: any) =>
    fetchJSON(`/global-skills/${encodeURIComponent(skillId)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  deleteGlobalSkill: (skillId: any) =>
    fetchJSON(`/global-skills/${encodeURIComponent(skillId)}`, { method: 'DELETE' }),
  toggleSkill: (agentId: any, skillId: any, enabled: any) =>
    fetchJSON(`/agents/${agentId}/skills/${skillId}/toggle`, {
      method: 'PUT',
      body: JSON.stringify({ enabled }),
    }),
  getSkillOverrides: (agentId: any) => fetchJSON(`/agents/${agentId}/skills/overrides`),

  // Upload
  // `sessionId` names the session the attachment is for: in the desktop app an
  // upload for a Hub's session is stored on that Hub, where its turn reads it.
  uploadImage: (dataUrl: any, filename: any, sessionId?: string | null) =>
    fetchJSON(uploadPath('/upload', sessionId), {
      method: 'POST',
      body: JSON.stringify({ dataUrl, filename }),
    }),

  // Binary file upload (for videos, PDFs, and large files — avoids base64 overhead).
  // Bypasses fetchJSON because the body is a raw Blob, not JSON — so it must
  // attach auth headers itself. Omitting getAuthHeaders() here was the cause of
  // "Attachment upload failed: Authentication required" on JWT-enabled
  // deployments (the request arrived with no credentials → 401).
  uploadFile: async (file: any, sessionId?: string | null) => {
    const url = `${getApiBase()}${uploadPath('/upload/file', sessionId)}`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        ...getAuthHeaders(),
        ...gatewayProjectHeaders(url),
        'Content-Type': file.type || 'application/octet-stream',
        // Percent-encode so Unicode filenames survive the header's Latin-1
        // charset limit; the server decodes it (decodeFilenameHeader).
        'X-Filename': encodeURIComponent(file.name || 'upload'),
      },
      body: file,
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({ error: resp.statusText }));
      throw new Error(err.error || resp.statusText);
    }
    return resp.json();
  },

  // Slack
  getSlackStatus: () => fetchJSON('/slack/status'),
  restartSlack: () => fetchJSON('/slack/restart', { method: 'POST' }),
  getSlackMessages: (agentId: any, limit: any = 50) =>
    fetchJSON(`/slack/messages?${agentId ? `agentId=${agentId}&` : ''}limit=${limit}`),

  // Slack bot management
  listSlackBots: () => fetchJSON('/slack/bots'),
  createSlackBot: (data: any) =>
    fetchJSON('/slack/bots', { method: 'POST', body: JSON.stringify(data) }),
  updateSlackBot: (id: any, data: any) =>
    fetchJSON(`/slack/bots/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteSlackBot: (id: any) => fetchJSON(`/slack/bots/${id}`, { method: 'DELETE' }),
  toggleSlackBot: (id: any) => fetchJSON(`/slack/bots/${id}/toggle`, { method: 'POST' }),
  testSlackBotConnection: (id: any, data?: any) =>
    fetchJSON(`/slack/bots/${id}/test`, { method: 'POST', body: JSON.stringify(data || {}) }),
  testSlackTokens: (data: any) =>
    fetchJSON('/slack/test-tokens', { method: 'POST', body: JSON.stringify(data) }),

  // Setup
  getSetupStatus: () => fetchJSON('/setup/status'),
  configureSetup: (data: any) =>
    fetchJSON('/setup/configure', { method: 'POST', body: JSON.stringify(data) }),
  // Persists `onboardingComplete: true`. Rejects on a non-2xx (403 for a
  // non-Owner caller, 500 if the flag can't be written) so the wizard can
  // stay open and offer a retry instead of closing over a failed write.
  completeSetup: () => fetchJSON('/setup/complete', { method: 'POST' }),

  // Project onboarding
  analyzeProject: (cwd: any, opts: any = {}) =>
    fetchJSON('/projects/analyze', {
      method: 'POST',
      body: JSON.stringify({ cwd, engine: opts.engine, model: opts.model }),
      timeout: 300000,
    }),
  onboardProject: (data: any) =>
    fetchJSON('/projects/onboard', { method: 'POST', body: JSON.stringify(data), timeout: 60000 }),

  // Config settings
  getConfig: () => fetchJSON('/config'),
  updateConfig: (data: any) =>
    fetchJSON('/config', { method: 'PATCH', body: JSON.stringify(data) }),
  getSmtpSettings: () => fetchJSON('/config/smtp'),
  updateSmtpSettings: (data: any) =>
    fetchJSON('/config/smtp', { method: 'PATCH', body: JSON.stringify(data) }),
  testSmtpSettings: (data: any = {}) =>
    fetchJSON('/config/smtp/test', { method: 'POST', body: JSON.stringify(data) }),
  getModelConfig: () => fetchJSON('/config/models'),

  // Per-user Claude credentials (each Hub user can attach their own
  // ANTHROPIC_API_KEY / CLAUDE_CODE_OAUTH_TOKEN). Distinct
  // from the host-wide `/config/claude-auth` surface above.
  //
  // A 401 from these routes is ambiguous, so the server disambiguates it:
  // `code: 'no_user_identity'` means "authenticated, but no per-user row"
  // (legacy apiKey / local-bypass gap) and fetchJSON leaves it to the
  // caller — the panels render an empty state. An untagged 401 is a real
  // dead session and still clears the token + reloads, on writes too.
  getMyClaudeAuth: () => fetchJSON('/auth/me/claude-auth'),
  putMyClaudeAuth: (body: any) =>
    fetchJSON('/auth/me/claude-auth', { method: 'PUT', body: JSON.stringify(body) }),

  // Per-user Cursor / Gemini / Codex API keys. Each engine carries one
  // key (no OAuth/expiry round-trip), so the helpers share a uniform
  // shape: `{ apiKey: string | null }` on the wire, matching the Claude
  // pattern above. See the per-user-cli-auth wiki page for precedence rules.
  getMyCursorAuth: () => fetchJSON('/auth/me/cursor-auth'),
  putMyCursorAuth: (body: any) =>
    fetchJSON('/auth/me/cursor-auth', { method: 'PUT', body: JSON.stringify(body) }),
  getMyGeminiAuth: () => fetchJSON('/auth/me/gemini-auth'),
  putMyGeminiAuth: (body: any) =>
    fetchJSON('/auth/me/gemini-auth', { method: 'PUT', body: JSON.stringify(body) }),
  getMyCodexAuth: () => fetchJSON('/auth/me/codex-auth'),
  putMyCodexAuth: (body: any) =>
    fetchJSON('/auth/me/codex-auth', { method: 'PUT', body: JSON.stringify(body) }),
  getMyOnePassword: () => fetchJSON('/auth/me/onepassword'),
  putMyOnePassword: (token: string) =>
    fetchJSON('/auth/me/onepassword', { method: 'PUT', body: JSON.stringify({ token }) }),
  deleteMyOnePassword: () => fetchJSON('/auth/me/onepassword', { method: 'DELETE' }),
  getMyGrokAuth: () => fetchJSON('/auth/me/grok-auth'),
  putMyGrokAuth: (body: any) =>
    fetchJSON('/auth/me/grok-auth', { method: 'PUT', body: JSON.stringify(body) }),

  getMyAgentEngineOverrides: () => fetchJSON('/auth/me/agent-engine-overrides'),
  putMyAgentEngineOverrides: (body: any) =>
    fetchJSON('/auth/me/agent-engine-overrides', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  // Per-agent merge endpoints — update only one agent's entry server-side, so
  // a save can't clobber other agents' picks or a concurrent edit elsewhere.
  putMyAgentEngineOverride: (agentId: any, body: any) =>
    fetchJSON(`/auth/me/agent-engine-overrides/${encodeURIComponent(agentId)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  deleteMyAgentEngineOverride: (agentId: any) =>
    fetchJSON(`/auth/me/agent-engine-overrides/${encodeURIComponent(agentId)}`, {
      method: 'DELETE',
    }),

  getMyAgentModelOverrides: () => fetchJSON('/auth/me/agent-model-overrides'),
  putMyAgentModelOverrides: (body: any) =>
    fetchJSON('/auth/me/agent-model-overrides', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  putMyAgentModelOverride: (agentId: any, body: any) =>
    fetchJSON(`/auth/me/agent-model-overrides/${encodeURIComponent(agentId)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  deleteMyAgentModelOverride: (agentId: any) =>
    fetchJSON(`/auth/me/agent-model-overrides/${encodeURIComponent(agentId)}`, {
      method: 'DELETE',
    }),

  // Sidebar project collapse state — persisted per user so the sidebar looks
  // the same on web, mobile, and Electron. The PUT merges one project
  // server-side, so toggling in one tab can't clobber another tab's edit.
  // Project switcher group labels, the caller's own (per user).
  getMyProjectGroups: () => fetchJSON<ProjectGroupsWire>('/me/project-groups'),
  putMyProjectGroups: (body: { projectId: string; label: string | null } | { labels: string[] }) =>
    fetchJSON<ProjectGroupsWire>('/me/project-groups', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  getMySidebarCollapsedProjects: () => fetchJSON('/auth/me/sidebar-collapsed-projects'),
  putMySidebarCollapsedProject: (projectId: any, collapsed: boolean) =>
    fetchJSON(`/auth/me/sidebar-collapsed-projects/${encodeURIComponent(projectId)}`, {
      method: 'PUT',
      body: JSON.stringify({ collapsed }),
    }),

  getSkillCredentials: (skillId: any) =>
    fetchJSON(
      `/auth/me/skill-credentials${skillId ? `?skillId=${encodeURIComponent(skillId)}` : ''}`,
    ),
  putSkillCredential: (body: any) =>
    fetchJSON('/auth/me/skill-credentials', { method: 'PUT', body: JSON.stringify(body) }),
  deleteSkillCredential: (id: any) =>
    fetchJSON(`/auth/me/skill-credentials/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // Per-user skill options — owner-declared enums (e.g. dev/prod) the signed-in
  // user selects. `selected` in each returned option is the effective value
  // (stored choice or declared default). DELETE resets a choice to its default.
  getSkillOptions: (skillId: any, agentId: any) =>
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

  // Gemini CLI Authentication
  getGeminiAuth: () => fetchJSON('/config/gemini-auth'),
  setGeminiApiKey: (apiKey: any) =>
    fetchJSON('/config/gemini-auth/api-key', { method: 'POST', body: JSON.stringify({ apiKey }) }),
  validateGeminiApiKey: (apiKey: any) =>
    fetchJSON('/config/gemini-auth/validate-key', {
      method: 'POST',
      body: JSON.stringify({ apiKey }),
      timeout: 35000,
    }),
  logoutGemini: () => fetchJSON('/config/gemini-auth', { method: 'DELETE' }),

  // Per-user "Sign in with browser" — same UX as the host-wide endpoints
  // above but pinned at a per-user HOME so each Hub user can sign in
  // under their own account (`server/routes/per-user-engine-auth.ts`).
  getMyClaudeBrowserAuth: () => fetchJSON('/auth/me/claude-auth/browser'),
  startMyClaudeBrowserLogin: () =>
    fetchJSON('/auth/me/claude-auth/browser/login', {
      method: 'POST',
      body: JSON.stringify({}),
      timeout: 25000,
    }),
  submitMyClaudeBrowserCode: (loginId: string, code: string) =>
    fetchJSON('/auth/me/claude-auth/browser/code', {
      method: 'POST',
      body: JSON.stringify({ loginId, code }),
    }),
  cancelMyClaudeBrowserLogin: () =>
    fetchJSON('/auth/me/claude-auth/browser/cancel-login', { method: 'POST' }),
  logoutMyClaudeBrowser: () => fetchJSON('/auth/me/claude-auth/browser', { method: 'DELETE' }),
  getMyCursorBrowserAuth: () => fetchJSON('/auth/me/cursor-auth/browser'),
  startMyCursorBrowserLogin: () =>
    fetchJSON('/auth/me/cursor-auth/browser/login', {
      method: 'POST',
      body: JSON.stringify({}),
      timeout: 22000,
    }),
  cancelMyCursorBrowserLogin: () =>
    fetchJSON('/auth/me/cursor-auth/browser/cancel-login', { method: 'POST' }),
  logoutMyCursorBrowser: () =>
    fetchJSON('/auth/me/cursor-auth/browser', { method: 'DELETE', timeout: 35000 }),
  getMyCodexBrowserAuth: () => fetchJSON('/auth/me/codex-auth/browser'),
  startMyCodexBrowserDeviceLogin: () =>
    fetchJSON('/auth/me/codex-auth/browser/device-login', {
      method: 'POST',
      body: JSON.stringify({}),
      timeout: 50000,
    }),
  cancelMyCodexBrowserDeviceLogin: () =>
    fetchJSON('/auth/me/codex-auth/browser/cancel-login', { method: 'POST' }),
  logoutMyCodexBrowser: () =>
    fetchJSON('/auth/me/codex-auth/browser', { method: 'DELETE', timeout: 65000 }),

  // Shorter aliases used by the dedicated `MyCursorAuthSection` /
  // `MyCodexAuthSection` components (P5). They forward to the same
  // `/auth/me/<engine>-auth/browser/*` routes as the longer names above;
  // the alias exists so dedicated-component code reads cleanly without
  // every call repeating "Browser" in the method name.
  startMyCursorLogin: () =>
    fetchJSON('/auth/me/cursor-auth/browser/login', {
      method: 'POST',
      body: JSON.stringify({}),
      timeout: 22000,
    }),
  cancelMyCursorLogin: () =>
    fetchJSON('/auth/me/cursor-auth/browser/cancel-login', { method: 'POST' }),
  logoutMyCursor: () =>
    fetchJSON('/auth/me/cursor-auth/browser', { method: 'DELETE', timeout: 35000 }),
  startMyCodexDeviceLogin: () =>
    fetchJSON('/auth/me/codex-auth/browser/device-login', {
      method: 'POST',
      body: JSON.stringify({}),
      timeout: 50000,
    }),
  cancelMyCodexDeviceLogin: () =>
    fetchJSON('/auth/me/codex-auth/browser/cancel-login', { method: 'POST' }),
  logoutMyCodex: () =>
    fetchJSON('/auth/me/codex-auth/browser', { method: 'DELETE', timeout: 65000 }),

  // Grok (xAI Grok Build CLI) device-auth — consumed by `MyGrokAuthSection`.
  // Forwards to the `/auth/me/grok-auth/browser/*` routes in
  // server/routes/per-user-engine-auth.ts.
  getMyGrokBrowserAuth: () => fetchJSON('/auth/me/grok-auth/browser'),
  startMyGrokDeviceLogin: () =>
    fetchJSON('/auth/me/grok-auth/browser/device-login', {
      method: 'POST',
      body: JSON.stringify({}),
      timeout: 50000,
    }),
  cancelMyGrokDeviceLogin: () =>
    fetchJSON('/auth/me/grok-auth/browser/cancel-login', { method: 'POST' }),
  logoutMyGrok: () => fetchJSON('/auth/me/grok-auth/browser', { method: 'DELETE', timeout: 65000 }),

  // Muse Code (Meta) device login: server/routes/per-user-muse-auth.ts.
  getMyMuseBrowserAuth: () => fetchJSON('/auth/me/muse-auth/browser'),
  startMyMuseDeviceLogin: () =>
    fetchJSON('/auth/me/muse-auth/browser/device-login', {
      method: 'POST',
      body: JSON.stringify({}),
      timeout: 50000,
    }),
  cancelMyMuseDeviceLogin: (loginId?: string) =>
    fetchJSON('/auth/me/muse-auth/browser/cancel-login', {
      method: 'POST',
      body: JSON.stringify(loginId ? { loginId } : {}),
    }),
  logoutMyMuse: () => fetchJSON('/auth/me/muse-auth/browser', { method: 'DELETE', timeout: 45000 }),

  // Per-project export/import
  exportProject: (projectId: any) => fetchJSON(`/projects/${projectId}/export`),
  importProject: (projectId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/import`, { method: 'POST', body: JSON.stringify(data) }),
  // Create-from-export: server materializes a brand-new project using the
  // export's project block and runs the same merge logic as importProject.
  importProjectAsNew: (data: any) =>
    fetchJSON('/projects/import', { method: 'POST', body: JSON.stringify(data) }),

  // Legacy full-instance export/import
  exportConfig: () => fetchJSON('/config/export'),
  importConfig: (data: any) =>
    fetchJSON('/config/import', { method: 'POST', body: JSON.stringify(data) }),

  // Instance backup — pick-and-zip migration export.
  getInstanceBackupManifest: () => fetchJSON('/instance-backup/manifest'),
  downloadInstanceBackup: async (items: any) => {
    const base = getApiBase();
    const res = await fetch(`${base}/instance-backup/bundle`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders(),
      },
      body: JSON.stringify({ items }),
    });
    if (!res.ok) {
      let detail = '';
      try {
        const body = await res.json();
        detail = body.error || body.message || JSON.stringify(body);
      } catch {
        /* not json */
      }
      throw new Error(detail ? `${res.status}: ${detail}` : `Backup failed: ${res.status}`);
    }
    const blob = await res.blob();
    const dispo = res.headers.get('content-disposition') || '';
    const m = /filename="([^"]+)"/.exec(dispo);
    const filename = m
      ? m[1]
      : `agent-hub-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.zip`;
    return { blob, filename };
  },

  // Directory browsing (server-side)
  browse: (path: any) => fetchJSON(`/browse?path=${encodeURIComponent(path || '')}`),

  // Clone from GitHub
  cloneRepo: (url: any, targetDir: any) =>
    fetchJSON('/projects/clone', {
      method: 'POST',
      body: JSON.stringify({ url, targetDir }),
      timeout: 300000,
    }),

  // Kanban Board
  // Pass `{ limit }` to opt into per-column pagination: `cards` is capped to the
  // first `limit` cards per column (keyset-ordered) and the response gains a
  // `cursors` map `{ [columnId]: nextCursor|null }` for seeding infinite scroll.
  // Omit `limit` for the full board (backward compatible).
  getBoard: (projectId: any, opts: any = {}) => {
    const params = new URLSearchParams();
    if (opts.limit != null) params.set('limit', String(opts.limit));
    const qs = params.toString();
    const timeout = opts.timeout ?? (opts.limit === 'all' ? FULL_BOARD_TIMEOUT_MS : undefined);
    return fetchJSON(
      `/projects/${projectId}/board${qs ? `?${qs}` : ''}`,
      timeout ? { timeout } : {},
    );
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
  // Every card on the board, unpaged. Used to resolve a card the paged board
  // view hasn't loaded yet (e.g. deep-linking to a card from another surface).
  getBoardCards: (projectId: any) => fetchJSON(`/projects/${projectId}/board/cards`),
  createColumn: (projectId: any, data: { name: string; color?: string | null }) =>
    fetchJSON(`/projects/${projectId}/board/columns`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateColumn: (
    projectId: any,
    columnId: any,
    data: { name?: string; position?: number; color?: string | null },
  ) =>
    fetchJSON(`/projects/${projectId}/board/columns/${columnId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  reorderColumns: (projectId: any, columnIds: string[]) =>
    fetchJSON(`/projects/${projectId}/board/columns/reorder`, {
      method: 'POST',
      body: JSON.stringify({ columnIds }),
    }),
  deleteColumn: (projectId: any, columnId: any) =>
    fetchJSON(`/projects/${projectId}/board/columns/${columnId}`, { method: 'DELETE' }),
  createCard: (projectId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/board/cards`, { method: 'POST', body: JSON.stringify(data) }),
  updateCard: (projectId: any, cardId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/board/cards/${cardId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  moveCard: (projectId: any, cardId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/board/cards/${cardId}/move`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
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
  startCardInEpic: (projectId: string, cardId: string, fromSessionId?: string) =>
    fetchJSON<{ sessionId: string; agentId: string; name: string; mode: string }>(
      `/projects/${projectId}/board/cards/${cardId}/start-in-epic`,
      {
        method: 'POST',
        body: JSON.stringify(fromSessionId ? { fromSessionId } : {}),
      },
    ),
  unassignCard: (projectId: any, cardId: any) =>
    fetchJSON(`/projects/${projectId}/board/cards/${cardId}/unassign`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  deleteCard: (projectId: any, cardId: any) =>
    fetchJSON(`/projects/${projectId}/board/cards/${cardId}`, { method: 'DELETE' }),
  addCardBlocker: (projectId: any, cardId: any, blockedByCardId: any) =>
    fetchJSON(`/projects/${projectId}/board/cards/${cardId}/blockers`, {
      method: 'POST',
      body: JSON.stringify({ blockedByCardId }),
    }),
  removeCardBlocker: (projectId: any, cardId: any, blockedByCardId: any) =>
    fetchJSON(`/projects/${projectId}/board/cards/${cardId}/blockers/${blockedByCardId}`, {
      method: 'DELETE',
    }),
  getCardComments: (projectId: any, cardId: any) =>
    fetchJSON(`/projects/${projectId}/board/cards/${cardId}/comments`),
  addCardComment: (projectId: any, cardId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/board/cards/${cardId}/comments`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  // Epics
  getProjectDesktopRunners: (projectId: string) =>
    fetchJSON<{ runners: SectionRunner[]; detachedMachineIds?: string[] }>(
      `/projects/${encodeURIComponent(projectId)}/desktop-runners`,
    ),
  detachProjectMachine: (projectId: string, machineId: string) =>
    fetchJSON<{ ok: true; machineId: string }>(
      `/projects/${encodeURIComponent(projectId)}/desktop-runners/${encodeURIComponent(machineId)}/detach`,
      { method: 'POST' },
    ),
  moveSession: (sessionId: string, body: { to: 'cloud' } | { to: 'machine'; machineId: string }) =>
    fetchJSON<{ ok: true; message: string }>(`/sessions/${encodeURIComponent(sessionId)}/move`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  listSignals: (projectId: string, query: SignalListQuery = {}) => {
    const params = new URLSearchParams(
      Object.entries(query).map(([key, value]) => [key, String(value)]),
    );
    return fetchJSON<SignalList>(`/projects/${encodeURIComponent(projectId)}/signals?${params}`);
  },
  getSignalOwners: (projectId: string) =>
    fetchJSON<SignalOwnerList>(`/projects/${encodeURIComponent(projectId)}/signals/owners`),
  getEpics: (projectId: any) => fetchJSON(`/projects/${projectId}/board/epics`),
  createEpic: (projectId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/board/epics`, { method: 'POST', body: JSON.stringify(data) }),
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
  assignEpicLeadToCards: (projectId: any, epicId: any) =>
    fetchJSON(`/projects/${projectId}/board/epics/${epicId}/assign-lead-to-cards`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  // Card templates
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

  // Phases
  getPhases: (projectId: any) => fetchJSON(`/projects/${projectId}/board/phases`),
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
  runAutonomous: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/board/autonomous/run`, { method: 'POST' }),
  runPhase: (projectId: any, phaseId: any) =>
    fetchJSON(`/projects/${projectId}/board/phases/${phaseId}/run`, { method: 'POST' }),
  stopPhase: (projectId: any, phaseId: any) =>
    fetchJSON(`/projects/${projectId}/board/phases/${phaseId}/stop`, { method: 'POST' }),
  // Planning: dispatch off, manager and running workers kept.
  pauseEpicForPlanning: (projectId: any, epicId: any) =>
    fetchJSON(`/projects/${projectId}/board/epics/${epicId}/planning`, { method: 'POST' }),
  setEpicSessionPlanning: (
    projectId: string,
    epicId: string,
    data: { sessionId: string; planning: boolean },
  ) =>
    fetchJSON(`/projects/${projectId}/board/epics/${epicId}/session-planning`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  // Start epic card: planning off and the linked epic starts in this session.
  startSessionEpic: (sessionId: string) =>
    fetchJSON<{ session: SessionWire; planning: boolean; phaseId?: string }>(
      `/sessions/${sessionId}/start-epic`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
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

  // Epic spec decisions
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
  createSpecSpike: (projectId: any, specItemId: any) =>
    fetchJSON(`/projects/${projectId}/board/spec-items/${specItemId}/spike`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  decideSpecForMe: (projectId: any, specItemId: any, data: { agentId?: string } = {}) =>
    fetchJSON(`/projects/${projectId}/board/spec-items/${specItemId}/decide-for-me`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  deleteSpecItem: (projectId: any, specItemId: any) =>
    fetchJSON(`/projects/${projectId}/board/spec-items/${specItemId}`, { method: 'DELETE' }),

  // Background tasks
  getTasks: (limit: any = 50) => fetchJSON(`/tasks?limit=${limit}`),
  getTask: (taskId: any) => fetchJSON(`/tasks/${taskId}`),
  createTask: (agentId: any, prompt: any) =>
    fetchJSON('/tasks', { method: 'POST', body: JSON.stringify({ agentId, prompt }) }),
  stopTask: (taskId: any) => fetchJSON(`/tasks/${taskId}/stop`, { method: 'POST' }),

  // Support tickets — project-scoped queue, ordered by severity (server-side).
  // `status` is a comma-separated list of lifecycle states (new | investigating
  // | converted | closed | duplicate | wont_do); omit it to get the default
  // open view. `type` optionally narrows to a single request type (e.g. bug).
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
  getSupportTicket: (projectId: any, id: any) =>
    fetchJSON(`/projects/${projectId}/support-tickets/${id}`),
  // Attach one file (raw bytes). Sent as octet-stream so the server's JSON
  // parser leaves .json files alone; the server decides the type from the bytes.
  // Returns { attachment, ticket }.
  addSupportTicketAttachment: (projectId: string, id: string, file: File) =>
    fetchJSON(`/projects/${projectId}/support-tickets/${id}/attachments`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Filename': encodeURIComponent(file.name || 'file'),
      },
      body: file,
      timeout: 120_000,
    }),
  // Returns { ok, ticket }.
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
  // server) when status is 'wont_do'. Returns the updated ticket and emits a
  // support_ticket_updated WebSocket event.
  setSupportTicketStatus: (projectId: any, id: any, status: any, wontDoReason: any) =>
    fetchJSON(`/projects/${projectId}/support-tickets/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(wontDoReason === undefined ? { status } : { status, wontDoReason }),
    }),
  // Reclassify a ticket's request type. Returns the updated ticket and emits a
  // support_ticket_updated WebSocket event.
  setSupportTicketType: (projectId: any, id: any, type: any) =>
    fetchJSON(`/projects/${projectId}/support-tickets/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ type }),
    }),
  // Re-rate a ticket's severity (critical | high | medium | low). Reorders the
  // queue server-side and emits a support_ticket_updated WebSocket event.
  setSupportTicketSeverity: (projectId: any, id: any, severity: any) =>
    fetchJSON(`/projects/${projectId}/support-tickets/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ severity }),
    }),
  // Approve / deny a feature request (Admin only). status is
  // 'approved' | 'denied' | 'pending'. Only approved requests appear in the
  // main support queue when the project's voting system is on. Returns the
  // updated ticket and emits a support_ticket_updated WebSocket event.
  setSupportTicketApproval: (projectId: any, id: any, status: any) =>
    fetchJSON(`/projects/${projectId}/support-tickets/${id}/approval`, {
      method: 'POST',
      body: JSON.stringify({ status }),
    }),
  // Pause / resume voting on a feature request (Admin only). A paused item stays
  // on the voting feed but is not votable (the vote endpoint 409s) and carries
  // voting_paused:true. Returns the updated ticket and emits support_ticket_updated.
  setSupportTicketVotingPause: (projectId: any, id: any, paused: boolean) =>
    fetchJSON(`/projects/${projectId}/support-tickets/${id}/voting-pause`, {
      method: 'POST',
      body: JSON.stringify({ paused }),
    }),
  // Promote a support ticket to a To Do kanban card. The source ticket is
  // RETAINED and flagged `converted` (it leaves the default open queue but is
  // not deleted). Returns { card, ticket, ticketId, converted: true }.
  // A ticket that already has an open card returns it with `existing: true`.
  // After that card is done or cancelled and the ticket was reopened or closed,
  // a new card is made that names the earlier one.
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
  // Stamps the ticket back-link + a preserving comment on the target card, then
  // flags the ticket `converted` (retained, not deleted) so it leaves the open
  // queue. Returns { card, ticket, ticketId, linked: true }. 404 if the card
  // isn't on the board; 409 if the ticket is already converted or the card is
  // already linked to another ticket.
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
  // Autocomplete source for the Link-to-card control: matching board cards
  // (claimed ones omitted) and live project sessions.
  searchSupportTicketLinkTargets: (
    projectId: string,
    query: string,
    opts: { limit?: number; signal?: AbortSignal } = {},
  ) => {
    const params = new URLSearchParams();
    if (query.trim()) params.set('q', query.trim());
    if (opts.limit) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return fetchJSON<SupportTicketLinkTargets>(
      `/projects/${projectId}/support-tickets/link-targets${qs ? `?${qs}` : ''}`,
      opts.signal ? { signal: opts.signal } : undefined,
    );
  },
  // Permanently delete a support ticket. The server emits a
  // support_ticket_deleted WebSocket event so open clients drop the row.
  deleteSupportTicket: (projectId: any, id: any) =>
    fetchJSON(`/projects/${projectId}/support-tickets/${id}`, { method: 'DELETE' }),
  // Number of unread tickets (read_at NULL) for the project — drives the
  // Support sidebar badge. Returns { count }.
  getSupportUnreadCount: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/support-tickets/unread-count`),
  // Mark a single ticket read / unread. Each emits a support_ticket_updated
  // WebSocket event carrying the refreshed per-project unreadCount.
  markSupportTicketRead: (projectId: any, id: any) =>
    fetchJSON(`/projects/${projectId}/support-tickets/${id}/read`, { method: 'POST' }),
  markSupportTicketUnread: (projectId: any, id: any) =>
    fetchJSON(`/projects/${projectId}/support-tickets/${id}/unread`, { method: 'POST' }),
  // Mark every unread ticket in the project read. Emits a
  // support_tickets_read_all WebSocket event. Returns { marked, unreadCount }.
  markAllSupportTicketsRead: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/support-tickets/read-all`, { method: 'POST' }),

  // Bell inbox: scoped to the signed-in user, newest first, cursor paged.
  listNotifications: (params: { limit?: number; cursor?: string | null } = {}) =>
    fetchJSON<{ items: InboxNotification[]; nextCursor: string | null }>(
      `/notifications${infraQuery({ limit: params.limit, cursor: params.cursor ?? undefined })}`,
    ),
  getNotificationUnreadCount: () => fetchJSON<{ count: number }>('/notifications/unread-count'),
  markNotificationRead: (id: string) =>
    fetchJSON<{ notification: InboxNotification; unreadCount: number }>(
      `/notifications/${encodeURIComponent(id)}/read`,
      { method: 'POST' },
    ),
  markAllNotificationsRead: () =>
    fetchJSON<{ updated: number; unreadCount: number; readAt: string }>('/notifications/read-all', {
      method: 'POST',
    }),

  // Score-ranked voting feed — only `type=feature_request` tickets, sorted by
  // score desc, each carrying a `voting` tally { score, upvotes, downvotes,
  // myVote, comment_count }. Pass the per-browser `voterKey` so `myVote`
  // reflects this device's current vote; omit it and myVote is null.
  /**
   * Spawn a `[Voting Setup]` session in the target project's workspace, seeded
   * with the voting integration task pack. `agentId` must belong to that project.
   * Returns `{ sessionId, agentId, session }`.
   */
  startVotingScaffolder: (projectId: string, opts: { agentId: string; pageNameHint?: string }) =>
    fetchJSON<{ sessionId: string; agentId: string; session?: Record<string, unknown> }>(
      `/projects/${projectId}/voting/setup-wizard`,
      {
        method: 'POST',
        body: JSON.stringify({
          agentId: opts.agentId,
          ...(opts.pageNameHint ? { pageNameHint: opts.pageNameHint } : {}),
        }),
      },
    ),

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

  // Anonymous comment thread on a feature-request (or any) support ticket.
  // List returns non-hidden comments oldest-first; each carries an optional
  // free-text `display_name` (no user id is stored).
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

  // Cross-project support overview — every project's support tickets in one
  // severity-ordered list (critical → low). Returns { tickets, projects } where
  // each ticket carries a `project_name` and `projects` is the full set of
  // projects-with-tickets (for a stable filter, independent of the active
  // filter). Optional `status` filters lifecycle state and `unread` keeps only
  // tickets a human hasn't viewed yet (read_at IS NULL) — both server-side.
  // Accepts either a bare status string (legacy) or an options object.
  getAllSupportTickets: (opts?: any) => {
    const { status, unread } =
      typeof opts === 'string' || opts == null ? { status: opts, unread: false } : opts;
    const params = new URLSearchParams();
    if (status) params.set('status', String(status));
    if (unread) params.set('unread', 'true');
    const qs = params.toString();
    return fetchJSON(`/support-tickets${qs ? `?${qs}` : ''}`);
  },

  // Security audit — Dependabot-style dependency findings for a Hub-hosted repo.
  // `status` optionally narrows to a single lifecycle state (open | fixed |
  // dismissed); omit it for every finding. Returns { findings, openCounts }
  // where openCounts is the per-severity tally of OPEN findings (independent of
  // the status filter) that drives the Security sidebar badge.
  // Pinned to category=dependency: this screen renders dependency rows only, and
  // the endpoint also returns secret / code / IaC / cloud scanner findings.
  getSecurityFindings: (projectId: any, status: any) => {
    const params = new URLSearchParams({ category: 'dependency' });
    if (status) params.set('status', status);
    return fetchJSON(`/projects/${projectId}/security-audit/findings?${params.toString()}`);
  },
  // Every category (dependency, secret, code, iac, cloud) in one list, plus
  // `countsByCategory`: open counts by severity per category. The Security
  // page filters by tab client-side.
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
  // Dismiss (and, unless suppress:false, suppress on future re-scans) a single
  // finding. Requires the Admin role server-side. Returns the updated finding.
  dismissSecurityFinding: (projectId: any, id: any, { reason, suppress }: any = {}) =>
    fetchJSON(`/projects/${projectId}/security-audit/findings/${id}/dismiss`, {
      method: 'POST',
      body: JSON.stringify({
        ...(reason ? { reason } : {}),
        ...(suppress === false ? { suppress: false } : {}),
      }),
    }),

  // Session replays — record-on-error rrweb captures. Metadata + paginated
  // events back the sandboxed rrweb-player playback surface. Reads are
  // authenticated + per-replay authorized server-side.
  // Server-delivered per-project replay policy (continuous-tier sample rate +
  // opt-in flag). Public endpoint — no project resolves to the default policy.
  getReplayConfig: (projectId?: string) =>
    fetchJSON(`/replays/config${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`),
  getReplay: (replayId: any) => fetchJSON(`/replays/${replayId}`),
  // Flag / unflag a capture for extended retention (up to 15 months; the clock
  // starts now). Returns the updated metadata row (incl. retainedUntil).
  setReplayRetention: (replayId: any, extend: boolean) =>
    fetchJSON(`/replays/${replayId}/retention`, {
      method: 'POST',
      body: JSON.stringify({ extend }),
    }),
  getReplayEvents: (replayId: any, offset: any = 0, limit: any) => {
    const params = new URLSearchParams();
    if (offset) params.set('offset', String(offset));
    if (limit != null) params.set('limit', String(limit));
    const qs = params.toString();
    return fetchJSON(`/replays/${replayId}/events${qs ? `?${qs}` : ''}`);
  },
  // Pointer to the replay attributed to a kanban card (e.g. carried over when a
  // bug ticket was converted). Returns { replayId, durationMs, eventCount,
  // createdAt } or throws on 404 when the card has no replay.
  getCardReplay: (projectId: any, cardId: any) =>
    fetchJSON(`/projects/${projectId}/board/cards/${cardId}/replay`),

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
  // Keep / un-Keep a segmented session for extended retention. Returns
  // { sessionId, retainedUntil, retentionFlaggedAt }.
  setSessionRetention: (sessionId: any, extend: boolean) =>
    fetchJSON(`/replays/sessions/${encodeURIComponent(sessionId)}/retention`, {
      method: 'POST',
      body: JSON.stringify({ extend }),
    }),
  // One segment's decoded rrweb events, the player concatenates client-side.
  // Returns { sessionId, segmentId, viewId, indexInView, hasFullSnapshot,
  // events, eventCount }.
  getSessionSegmentEvents: (sessionId: any, segmentId: any) =>
    fetchJSON(
      `/replays/sessions/${encodeURIComponent(sessionId)}/segments/${encodeURIComponent(
        segmentId,
      )}/events`,
    ),

  // Replays Explorer dashboard — paginated, filterable table of a project's
  // session replays, each row enriched with its linked support ticket. `filter`
  // is one of all | linked | unlinked | orphans (orphans = global unattributed
  // captures, privileged-only). Returns { replays, total, limit, offset,
  // hasMore, filter, canViewOrphans }.
  listReplays: (projectId: any, { filter, kind, limit, offset }: any = {}) => {
    const params = new URLSearchParams();
    if (filter) params.set('filter', filter);
    if (kind && kind !== 'all') params.set('kind', kind);
    if (limit != null) params.set('limit', String(limit));
    if (offset) params.set('offset', String(offset));
    const qs = params.toString();
    return fetchJSON(`/projects/${projectId}/replays${qs ? `?${qs}` : ''}`);
  },
  // RUM Session Explorer (session-grain, Datadog-parity). Lists the
  // rum_sessions rollup with indexed facet filters (user/device/browser/os/geo),
  // count/duration range bounds, and an inclusive started-at time window. Every
  // filter is optional; blank/undefined values are omitted so the server treats
  // them as no-ops. Returns { sessions, total, limit, offset, hasMore }.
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
  // Attach a replay to one of the project's support tickets (the inverse of the
  // ticket-first flow). Claims an orphan into the project via the first-write
  // guard. 409s if the replay belongs to another project. Returns
  // { replay, ticket }.
  linkReplayToTicket: (projectId: any, replayId: any, supportTicketId: any) =>
    fetchJSON(`/projects/${projectId}/replays/${replayId}/link`, {
      method: 'POST',
      body: JSON.stringify({ supportTicketId }),
    }),
  // Detach a replay from its support ticket (keeps the project attribution).
  // Returns { replay }.
  unlinkReplay: (projectId: any, replayId: any) =>
    fetchJSON(`/projects/${projectId}/replays/${replayId}/link`, { method: 'DELETE' }),

  // Notes
  getNotes: (projectId: any, query?: any, limit?: any) => {
    const params = new URLSearchParams();
    if (query) params.set('q', query);
    if (limit) params.set('limit', limit);
    const qs = params.toString();
    return fetchJSON(`/projects/${projectId}/notes${qs ? '?' + qs : ''}`);
  },
  getNote: (projectId: any, noteId: any) => fetchJSON(`/projects/${projectId}/notes/${noteId}`),
  createNote: (projectId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/notes`, { method: 'POST', body: JSON.stringify(data) }),
  updateNote: (projectId: any, noteId: any, data: any) =>
    fetchJSON(`/projects/${projectId}/notes/${noteId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  deleteNote: (projectId: any, noteId: any) =>
    fetchJSON(`/projects/${projectId}/notes/${noteId}`, { method: 'DELETE' }),
  processNote: (projectId: any, date: any, data: any) =>
    fetchJSON(`/projects/${projectId}/notes/${date}/process`, {
      method: 'POST',
      body: JSON.stringify(data),
      timeout: 30000,
    }),
  getNoteProcessings: (projectId: any, limit: any) =>
    fetchJSON(`/projects/${projectId}/notes/processings${limit ? '?limit=' + limit : ''}`),
  getNoteProcessingsByDate: (projectId: any, date: any) =>
    fetchJSON(`/projects/${projectId}/notes/${date}/processings`),

  // Background job queue (Admin observability surface)
  getJobs: ({ status, type, limit, offset }: any = {}) => {
    const params = new URLSearchParams();
    if (status) params.set('status', status);
    if (type) params.set('type', type);
    if (limit) params.set('limit', String(limit));
    if (offset) params.set('offset', String(offset));
    const qs = params.toString();
    return fetchJSON(`/jobs${qs ? '?' + qs : ''}`);
  },
  retryJob: (id: any) => fetchJSON(`/jobs/${id}/retry`, { method: 'POST' }),
  deleteJob: (id: any) => fetchJSON(`/jobs/${id}`, { method: 'DELETE' }),

  // Running QA and PR environments (Admin)
  getRunningEnvironments: (): Promise<RunningEnvironmentsWire> =>
    fetchJSON('/running-environments'),
  stopRunningEnvironment: (kind: RunningEnvironmentKind, id: string) =>
    fetchJSON(`/running-environments/${kind}/${encodeURIComponent(id)}/stop`, { method: 'POST' }),
  stopAllQaEnvironments: (): Promise<{ stopped: number }> =>
    fetchJSON('/running-environments/stop-all-qa', { method: 'POST' }),

  // Generic helpers (for endpoints without dedicated methods)
  get: (url: any) => fetchJSON(url),
  post: (url: any, data: any) =>
    fetchJSON(url, { method: 'POST', ...(data && { body: JSON.stringify(data) }) }),
  del: (url: any) =>
    fetch(`${getApiBase()}${url}`, {
      method: 'DELETE',
      headers: { ...getAuthHeaders(), ...gatewayProjectHeaders(String(url)) },
    }).then((res: any) => {
      if (!res.ok) throw new Error(`API error: ${res.status}`);
      return res.json().catch(() => null);
    }),

  // Server Logs
  getServerLogs: () => fetchJSON('/server-logs'),

  // Session previews (project-scoped list + teardown)
  getProjectPreviews: (projectId: any) => fetchJSON(`/projects/${projectId}/previews`),
  // PR environments of a project (Settings) and their cost controls. Stop one
  // with stopNativePrPreview(projectId, prNumber).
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
  purgeAllProjectPreviews: (projectId: any) =>
    fetchJSON(`/projects/${projectId}/previews/purge`, {
      method: 'POST',
      timeout: 120000,
    }),
  stopPreview: (projectId: any, previewId: any) =>
    fetchJSON(`/projects/${projectId}/previews/${previewId}/stop`, {
      method: 'POST',
      timeout: 30000,
    }),

  // Pull Requests (read-only viewer) — project-scoped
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
      timeout: 60000,
    }),
  // PR Actions
  mergePr: (prUrl: any, mergeMethod: any = 'squash') =>
    fetchJSON('/pr/merge', {
      method: 'POST',
      body: JSON.stringify({ prUrl, mergeMethod }),
      timeout: 60000,
    }),
  closePr: (prUrl: any) =>
    fetchJSON('/pr/close', {
      method: 'POST',
      body: JSON.stringify({ prUrl }),
      timeout: 30000,
    }),
  setPrAutoMerge: (prUrl: any, enabled: boolean, mergeMethod: any = 'squash') =>
    fetchJSON('/pr/auto-merge', {
      method: 'POST',
      body: JSON.stringify({ prUrl, enabled, mergeMethod }),
      timeout: 30000,
    }),
  getPrStatus: (prUrl: any) => fetchJSON(`/pr/status?prUrl=${encodeURIComponent(prUrl)}`),

  // Container pool observability (W4)
  getPoolMetrics: (windowHours: any = 24) => fetchJSON(`/pool/metrics?windowHours=${windowHours}`),
  getPoolAlerts: (status: any = 'active') => fetchJSON(`/pool/alerts?status=${status}`),
};

/** Typed REST client for Agent Hub API routes (base path `/api`). */
export type ApiClient = typeof api;

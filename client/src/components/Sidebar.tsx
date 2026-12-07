import FilesTree from './codeview/FilesTree';
import ProjectSessionSections from './ProjectSessionSections';
import type { SessionRunSection } from '@shared/utils/sessionRunSections';
import { useFilesSplit } from './codeview/useFilesSplit';
import ProjectIcon from './ProjectIcon';
import AiSignInHint from './AiSignInHint';
import DesktopUpdateHint from './DesktopUpdateHint';
import { useState, useEffect, useMemo, useRef } from 'react';
import {
  BookOpen,
  Settings,
  LayoutGrid,
  Trash2,
  GitFork,
  Radio,
  ExternalLink,
  ListOrdered,
  Terminal,
  Play,
  Cloud,
  Server,
  Activity,
  ScrollText,
  AlertTriangle,
  BarChart3,
  BellRing,
  CalendarDays,
  ListTodo,
  Mail,
  Plus,
  Archive,
  RotateCcw,
  Loader2,
  Lock,
  GripVertical,
  ScanEye,
  Target,
  ChevronRight,
  ChevronDown,
  Bot,
  GitBranch,
  StickyNote,
  Puzzle,
  LifeBuoy,
  MonitorPlay,
  ShieldAlert,
  PanelLeftClose,
  Sparkles,
  MessagesSquare,
  MessageCircle,
  FolderInput,
  FolderOpen,
  ClipboardCheck,
  Pin,
  PinOff,
  MessageSquarePlus,
  FolderPlus,
  CheckCheck,
  Laptop,
} from 'lucide-react';
import { isSessionPinned, pinnedSessionsFirst } from '@shared/utils/sessionPins';
import {
  groupSessionsByFolder,
  type SessionFolderListingWire,
  type SessionFolderWire,
} from '@shared/utils/sessionFolders';
import { FolderNameInput, MoveToFolderMenu, SessionFolderGroup } from './SessionFolderControls';
import { formatUnreadCount } from '../utils/googleChatPush';
import { getServerBase } from '../utils/connection';
import { useClientBuildVersion } from '../hooks/useClientBuildVersion';
import ProjectSwitcher from './ProjectSwitcher';
import { organizationForProject } from '@shared/utils/projectSwitcher';
import { isElectron } from '../utils/isElectron';
import { isSidebarHiddenAgent } from '@shared/utils/sidebarAgents';
import { inferPrUrlFromSessionTitle, isResolvePrSessionTitle } from '@shared/utils/sessionTitlePr';
import { parseNativePrUrl } from '../utils/prFormatting';
import AgentAvatar from './AgentAvatar';
import { daysUntilPurge } from '../utils/time';
import SessionStateIcon from './SessionStateIcon';
import { deriveSessionState, sessionNeedsInputKind } from '../utils/deriveSessionState';
import { needsInputLabel } from '@shared/utils/sessionState';
import {
  backgroundStateLabel,
  deriveWatchIndicator,
  watchIndicatorTitle,
} from '../utils/backgroundShells';
import { derivePreviewIndicator, previewIndicatorTitle } from '../utils/sessionPreviewState';
import BugReportButton from './BugReportButton';
import Tooltip from './Tooltip';
import NotificationBell from './NotificationBell';
import BrandLogo from './BrandLogo';
import KanbanSidebarEpicsPanel from './KanbanSidebarEpicsPanel';
import { isWorkflowProject } from '../utils/projectMode';
import { readNavGroupCollapsed, writeNavGroupCollapsed } from '../utils/sidebarNavGroupCollapse';
import {
  readCollapsedSessionFolders,
  writeCollapsedSessionFolders,
} from '../utils/sidebarSessionFolderCollapse';
import {
  activeOrganizationSection,
  groupProjectsByOrganization,
  readSelectedOrganization,
  writeSelectedOrganization,
  type SidebarOrgSection,
} from '../utils/sidebarOrgSections';
import {
  currentCollapsedProjectsKey,
  readCollapsedProjects,
  writeCollapsedProjects,
} from '../utils/sidebarProjectCollapse';
import {
  createCollapsedProjectSaver,
  fromCollapsedMap,
  mergeHydratedCollapsedProjects,
  normalizeCollapsedProjects,
  toCollapsedMap,
} from '@shared/utils/sidebarProjectCollapse';
import { api } from '../utils/api';
import { useRequestScope } from '../utils/requestScope';
import { rosterAgents, type OrganizationAgent } from '@shared/utils/organization-agents';
import { hubPaneFromLegacyView, parseHubPane, type HubWorkspacePane } from '@shared/utils/hub';
import type { OrganizationChatTarget } from './OrganizationAgentsPanel';
import { hubSidebarSessions } from '../utils/shellMode';
import { desktopRunOfflineReason, runsOnLabel } from '@shared/utils/desktopRunSession';

/**
 * The one API call the collapsed-project saver makes. Module scope so every
 * per-account saver shares the same function identity — the account binding
 * lives in the saver's lifetime, not in this closure.
 */
const putCollapsedProject = (projectId: string, collapsed: boolean) =>
  api.putMySidebarCollapsedProject(projectId, collapsed);

const FOOTER_LINK_CLASS =
  'w-full text-left px-3 py-2 rounded-lg flex items-center gap-2 text-sm transition-colors text-gray-400 hover:bg-gray-800/50 hover:text-gray-200';

const SESSION_ACTION_BTN =
  'inline-flex w-6 h-6 items-center justify-center rounded text-gray-600 hover:bg-gray-800/60 transition-colors disabled:opacity-40 disabled:cursor-not-allowed';

export default function Sidebar({
  /** When true, shows a loading overlay on the nav body (org switcher stays usable). */
  isLoading = false,
  codeFiles = null,
  projects = [],
  agents: _agents,
  activeAgentId,
  onSelectAgent,
  /** Fetch session lists for sidebar expand without switching the open chat. */
  onExpandAgent,
  sessionsByAgentId = {},
  archivedSessionsByAgentId = {},
  sessions,
  /**
   * The agent ids the live `sessions` / `archivedSessions` arrays were actually
   * FETCHED for. These are NOT always `activeAgentId`: during an agent switch
   * the new agent is active while these arrays still hold the previous agent's
   * rows (its fetch hasn't resolved). The per-agent fallbacks below key on these
   * so the freshly-active agent never renders (or bulk-clears) stale rows.
   */
  loadedSessionsAgentId = null,
  loadedArchivedAgentId = null,
  activeSessionId,
  onSelectSession,
  /** When set (from App), switches to the session's agent then opens chat. */
  onFocusSession,
  onNewSession,
  onDeleteSession,
  onClearAllSessions,
  onClearMergedSessions,
  onRenameSession,
  /** Pin or unpin a session: `(sessionId, pinned) => void`. Hides the pin control when omitted. */
  onTogglePinSession,
  /** The caller's folders per agent. Folder controls are hidden when `onCreateSessionFolder` is omitted. */
  sessionFoldersByAgentId = {},
  /** Fetch an agent's folders; called for each expanded agent, the handler dedupes. */
  onLoadSessionFolders,
  onCreateSessionFolder,
  onRenameSessionFolder,
  onDeleteSessionFolder,
  onMoveSessionToFolder,
  /** Optional extra action rendered in a reserved slot after New session (desktop only). */
  renderLocalSessionAction,
  /** Optional feedback (an inline error) rendered under an agent's session actions row. */
  renderLocalSessionFeedback,
  onNavigate,
  /** Open an organization agent's chat. Organization agents are not project agents. */
  onOpenOrganizationChat,
  currentView,
  /** Active Hub pane, so Server Agent / Chat / Todos can show which one is open. */
  hubPane = null,
  /**
   * App-wide organization selection. When omitted, the sidebar keeps its own
   * stored choice. `independent` is the unlinked project set.
   */
  selectedOrganizationId,
  onSelectOrganization,
  activeTaskSessionIds = {},
  /**
   * Map of sessionId → { askIds, agentId, sessionName } for sessions that
   * have paused on an `agenthub:ask` picker (or otherwise stopped waiting for
   * user input). Drives the green "needs you" dot in the sidebar — distinct
   * from `activeTaskSessionIds` (which is "working", rendered subdued).
   */
  awaitingInputBySession = {},
  onOpenProject,
  onImportProject,
  onOpenFolder,
  /** Opens the Add project dialog from the project switcher. */
  onAddProject,
  /**
   * Persist a new sidebar project order. Called with the full `projects`
   * id list in the desired order (the parent is responsible for the
   * optimistic local-state update + API call). When omitted, drag-and-drop
   * is disabled and project headers render without the grip handle.
   */
  onReorderProjects,
  reviewerProjectId,
  supportProjectId,
  deploymentsProjectId,
  replaysProjectId,
  securityProjectId,
  wikiProjectId,
  pullsProjectId,
  /**
   * Open the in-app PR detail view: `(projectId, prNumber) => void`. Used for
   * Agent Hub-native PR links, which are client routes rather than external
   * pages.
   */
  onOpenPrDetail,
  notesProjectId,
  workflowBadgeByProject = {},
  unreadTicketCounts = {},
  openPullCounts = {},
  /** Per-project open-severity counts: { [projectId]: { critical, high, … } }. */
  securityOpenCounts = {},
  /** Per-project pending learned-lesson counts: { [projectId]: number }. Drives
   * the Skills nav badge so a captured skill-improvement is discoverable. */
  skillImprovementCounts = {},
  activeReviews = {},
  subagentsBySession = {},
  /**
   * Map of sessionId → running Hub-owned background shells. Sessions with a
   * watched shell get a pulsing pill: they are idle on purpose and will resume
   * on their own when the work finishes.
   */
  backgroundShellsBySession = {},
  /**
   * Map of sessionId → latest `agenthub_preview` WS event. Drives the sidebar
   * preview pill: a `building` pulse while the dev server boots, a solid
   * monitor once a preview is attached and serving.
   */
  previewEventBySession = {},
  /** Map of sessionId → optimistic "preview starting" flag (pre-WS seed). */
  previewStartingBySession = {},
  changesReadyBySession = {},
  /**
   * Map of sessionId → latest Finalize Code Changes status string. When a
   * session's status is `ready_to_push` (review + checks passed), the
   * sidebar shows a green check next to the name so the user knows it is
   * ready to push to GitHub.
   */
  finalizeStatusBySession = {},
  /** Live `session_needs_input` kinds; see `sessionNeedsInputKind`. */
  needsInputBySession = {},
  deletingSessionIds = new Set(),
  deletingBulk = null,
  archivedSessions = [],
  onRestoreSession,
  restoringSessionIds = new Set(),
  showToast,
  connected = false,
  reconnecting = false,
  /** Project context for bug reports (optional — falls back to central intake). */
  bugReportProjectId,
  bugReportAgentId,
  /** Electron: parent provides canonical /api/health so footer matches update prompt. */
  electronSuppressHealthFetch = false,
  electronHealthSnapshot = null,
  /**
   * Collapse the sidebar on desktop (md+). When provided, a collapse button
   * renders in the header. Mobile uses the slide-out drawer and never shows it.
   */
  onCollapseSidebar,
  /** Switch from the project tree to the messaging-style agent list. */
  onOpenSimpleView,
  /** Bell inbox: renders in the header only when both handlers are provided. */
  onOpenNotificationTarget,
  onOpenNotificationSettings,
  showAiSignInGuide = false,
  onDismissAiSignInGuide,
  desktopUpdateHintVersion = null,
  onDismissDesktopUpdateHint,
  /** Opens the Hub's Chat pane. The link renders only when provided. */
  onOpenChat,
  chatActive = false,
  /** Agent Hub chat unread (DMs, mentions). */
  chatUnread = 0,
  /** Display name of the user's Server Agent. */
  serverAgentName = 'Server Agent',
  /** Server Agent replies that landed while its page was off screen. */
  serverAgentUnread = 0,
  /** Shows the Google Chat link; true once the user can read Google Chat. */
  googleChatAvailable = false,
  googleChatUnread = 0,
  /** Kanban board: project id when `currentView` is `kanban:<id>`. */
  kanbanProjectId = null,
  kanbanProjectName = null,
  kanbanSearchQuery = '',
  onKanbanSearchChange,
  kanbanSelectedEpicIds = new Set(),
  onKanbanSelectedEpicIdsChange,
  kanbanAvailableLabels = [],
  kanbanSelectedLabels = new Set(),
  onKanbanSelectedLabelsChange,
  kanbanAssignableUsers = [],
  kanbanSelectedUserIds = new Set(),
  onKanbanSelectedUserIdsChange,
  kanbanCollapsedColumnIds = new Set(),
  onKanbanCollapsedColumnIdsChange,
  onOpenKanbanEpics,
  kanbanRefreshKey = 0,
}: any) {
  const filesSplit = useFilesSplit();
  const [hoveredSession, setHoveredSession] = useState<any>(null);
  const [folderMenuSessionId, setFolderMenuSessionId] = useState<string | null>(null);
  const [creatingFolderAgentId, setCreatingFolderAgentId] = useState<string | null>(null);
  const [collapsedFolders, setCollapsedFolders] = useState<Record<string, boolean>>(
    readCollapsedSessionFolders,
  );
  useEffect(() => {
    writeCollapsedSessionFolders(collapsedFolders);
  }, [collapsedFolders]);
  /**
   * Which projects are collapsed in the project list. The authoritative store
   * is per-USER on the server (`/api/auth/me/sidebar-collapsed-projects`), so
   * the same account sees the same collapsed projects on every device and
   * surface. localStorage is seeded synchronously here purely so the first
   * paint after a reload matches what the user last saw rather than flashing
   * every project open while the hydration fetch is in flight — and it is
   * keyed per account, so a second user signing in on this browser never
   * inherits the first user's view (see utils/sidebarProjectCollapse).
   */
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, any>>(() =>
    toCollapsedMap(readCollapsedProjects()),
  );
  /**
   * Toggles made before the hydration fetch resolved. They win over the server
   * list when it lands — otherwise a click a few hundred ms too early would
   * visibly snap back, and the reverted value is what the cache would persist.
   */
  const pendingCollapseEditsRef = useRef<Record<string, boolean>>({});
  const collapseHydratedRef = useRef(false);
  /**
   * Serializes + coalesces the save PUTs per project. Rapid clicks would
   * otherwise race and could leave the account holding the opposite of what
   * the UI shows — a divergence that only surfaces on the next reload.
   *
   * The saver belongs to ONE account: its queue holds values, and the auth
   * token is only read when a value is finally dispatched. The hydration
   * effect below retires it and installs a replacement whenever the account
   * changes, so a toggle queued by the previous user can never be written to
   * the new user's preferences. Seeded eagerly so a click landing between
   * first render and the first effect flush still has somewhere to go.
   */
  /**
   * Which account the current collapse state belongs to. Re-running hydration
   * when this changes covers a sign-out/sign-in that doesn't remount Sidebar.
   */
  const collapseAccountKey = currentCollapsedProjectsKey();
  const collapseSaverRef = useRef(createCollapsedProjectSaver(putCollapsedProject));
  const collapseSaverAccountKeyRef = useRef(collapseAccountKey);
  // The first render needs an eager saver so a click cannot land before the
  // hydration effect. Retire and replace it synchronously on an account
  // change; otherwise a pre-effect queue would be orphaned when the effect
  // installs the account-bound saver.
  if (collapseSaverAccountKeyRef.current !== collapseAccountKey) {
    collapseSaverRef.current.cancel();
    collapseSaverRef.current = createCollapsedProjectSaver(putCollapsedProject);
    collapseSaverAccountKeyRef.current = collapseAccountKey;
  }
  const [collapsedAgents, setCollapsedAgents] = useState<Record<string, any>>({});
  /** Agent rows whose session list is expanded in the sidebar (independent of the open chat). */
  const [expandedAgents, setExpandedAgents] = useState<Record<string, any>>({});
  useEffect(() => {
    if (!onLoadSessionFolders) return;
    for (const [agentId, open] of Object.entries(expandedAgents)) {
      if (open) onLoadSessionFolders(agentId);
    }
  }, [expandedAgents, onLoadSessionFolders]);
  /**
   * Collapse state for the labeled project-nav groups (Git / Planning / Support
   * / AI / Settings). Keyed by `${projectId}:${groupKey}`; default collapsed
   * (`undefined` → collapsed). Seeded from localStorage and persisted on change
   * so the user's expand/collapse choices survive reloads.
   */
  const [collapsedNavGroups, setCollapsedNavGroups] =
    useState<Record<string, boolean>>(readNavGroupCollapsed);
  /**
   * Organization → project grouping. Null until a non-empty organization list
   * loads; the sidebar stays a flat project list in that case.
   */
  const [orgLinks, setOrgLinks] = useState<{
    organizations: { id: string; name: string }[];
    links: Record<string, { id: string }[]>;
  } | null>(null);
  const [orgAgentsById, setOrgAgentsById] = useState<Record<string, OrganizationAgent[]>>({});
  const [storedOrgId, setStoredOrgId] = useState<string | null>(readSelectedOrganization);
  const selectedOrgId = selectedOrganizationId !== undefined ? selectedOrganizationId : storedOrgId;
  const beginRequest = useRequestScope();
  useEffect(() => {
    const load = async () => {
      const ticket = beginRequest('organizations');
      const cancelled = () => !ticket.isCurrent();
      try {
        const result = await api.organizations.list();
        const organizations = Array.isArray(result?.organizations) ? result.organizations : [];
        if (organizations.length === 0) {
          if (!cancelled()) setOrgLinks(null);
          return;
        }
        const links: Record<string, { id: string }[]> = {};
        const agentsById: Record<string, OrganizationAgent[]> = {};
        await Promise.all(
          organizations.map(async (org) => {
            try {
              const linked = await api.organizations.linked(org.id);
              links[org.id] = Array.isArray(linked?.projects) ? linked.projects : [];
            } catch {
              links[org.id] = [];
            }
            try {
              const listed = await api.organizationAgents.list(org.id);
              agentsById[org.id] = rosterAgents(Array.isArray(listed?.agents) ? listed.agents : []);
            } catch {
              agentsById[org.id] = [];
            }
          }),
        );
        if (!cancelled()) {
          setOrgLinks({
            organizations: organizations.map((org) => ({ id: org.id, name: org.name })),
            links,
          });
          setOrgAgentsById(agentsById);
        }
      } catch {
        if (!cancelled()) setOrgLinks(null);
      }
    };
    void load();
    window.addEventListener('organizations_changed', load);
    return () => {
      window.removeEventListener('organizations_changed', load);
    };
  }, [beginRequest]);
  const orgSections = useMemo((): SidebarOrgSection[] | null => {
    if (!orgLinks) return null;
    return groupProjectsByOrganization(
      projects.map((project: { id: string }) => ({ id: project.id })),
      orgLinks.organizations,
      orgLinks.links,
    );
  }, [projects, orgLinks]);
  const activeOrgSection = activeOrganizationSection(orgSections, selectedOrgId);
  // Organizations no longer filter or group the list; the project switcher
  // groups by the person's own labels.
  const sidebarEntries = useMemo(
    (): { project: any; index: number }[] =>
      projects.map((project: any, index: number) => ({
        project,
        index,
      })),
    [projects],
  );
  const selectOrganization = (id: string) => {
    setStoredOrgId(id);
    writeSelectedOrganization(id);
    onSelectOrganization?.(id);
  };
  // A removed organization (archived, or a stale stored id) falls back to the
  // first remaining set so the sidebar and the rest of the app stay aligned.
  useEffect(() => {
    if (!orgSections?.length || !selectedOrgId) return;
    if (orgSections.some((section) => section.id === selectedOrgId)) return;
    selectOrganization(orgSections[0].id);
  }, [orgSections, selectedOrgId]);
  // The organization context follows the project the person is in, so the
  // organization agents and pages scope to that project's organization.
  const activeProjectIdForOrg =
    projects.find((p: any) => p.agents?.some((a: any) => a.id === activeAgentId))?.id ?? null;
  useEffect(() => {
    if (!orgLinks || !activeProjectIdForOrg) return;
    const orgId = organizationForProject(
      activeProjectIdForOrg,
      orgLinks.organizations,
      orgLinks.links,
    );
    if (orgId && orgId !== selectedOrgId) selectOrganization(orgId);
  }, [orgLinks, activeProjectIdForOrg]);
  const activeOrgAgents =
    activeOrgSection && activeOrgSection.id !== 'independent'
      ? orgAgentsById[activeOrgSection.id] || []
      : [];
  const openOrganizationAgent = async (agent: OrganizationAgent) => {
    if (!onOpenOrganizationChat || !activeOrgSection || activeOrgSection.id === 'independent') {
      return;
    }
    const organizationId = activeOrgSection.id;
    const organizationName = activeOrgSection.name;
    // A late response must not open or start a chat after the user left this
    // Sidebar, switched Server or account, or clicked another agent.
    const ticket = beginRequest('open-organization-chat');
    const open = (sessionId: string, session?: OrganizationChatTarget['session']) => {
      if (!ticket.isCurrent()) return;
      onOpenOrganizationChat({
        organizationId,
        organizationName,
        agentId: agent.id,
        sessionId,
        agent,
        ...(session ? { session } : {}),
      });
    };
    try {
      const history = await api.organizationAgents.chats(organizationId);
      if (!ticket.isCurrent()) return;
      const sessions = Array.isArray(history?.sessions) ? history.sessions : [];
      const latest = sessions
        .filter((session) => session?.agentId === agent.id && session.agentAvailable !== false)
        .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0];
      if (latest?.id) {
        open(latest.id);
        return;
      }
    } catch {
      // No history — start a chat below.
    }
    if (!ticket.isCurrent()) return;
    try {
      const started = await api.organizationAgents.startChat(organizationId, agent.id);
      const sessionId = started?.session?.id;
      if (sessionId) open(sessionId, started.session);
    } catch {
      // Leave the sidebar as it is; the organizations page can retry.
    }
  };
  // Project drag-and-drop state. `draggedProjectId` is the row the user
  // is currently dragging; `dragOverProjectId` is whichever other row has
  // a pending drop indicator. Both reset on dragend / drop / cancel.
  const [draggedProjectId, setDraggedProjectId] = useState<any>(null);
  const [dragOverProjectId, setDragOverProjectId] = useState<any>(null);
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  const [editingSessionId, setEditingSessionId] = useState<any>(null);
  const [editingSessionName, setEditingSessionName] = useState('');
  const [confirmAction, setConfirmAction] = useState<any>(null); // 'clear-all' | 'clear-merged' | null
  const [confirmAgentId, setConfirmAgentId] = useState<any>(null);
  const [serverVersion, setServerVersion] = useState<any>(null);
  const [serverGitHash, setServerGitHash] = useState<any>(null);
  const renameSavedRef = useRef(false);
  const kanbanFiltersRef = useRef<HTMLDivElement | null>(null);
  const scrolledKanbanFiltersProjectRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeAgentId) return;
    setExpandedAgents((prev: any) =>
      prev[activeAgentId] ? prev : { ...prev, [activeAgentId]: true },
    );
  }, [activeAgentId]);

  // Persist nav-group collapse choices so they survive reloads.
  useEffect(() => {
    writeNavGroupCollapsed(collapsedNavGroups);
  }, [collapsedNavGroups]);

  // Hydrate the collapsed-project list from the caller's account. A failure
  // (offline, or a caller with no per-user row) leaves the cached view in
  // place rather than expanding everything. Re-runs when the signed-in account
  // changes so the new user never keeps looking at the previous one's state.
  useEffect(() => {
    let cancelled = false;
    const accountSaver = collapseSaverRef.current;
    // Repaint from the incoming account's own cache before its fetch lands —
    // otherwise the previous account's collapsed projects stay on screen for
    // the duration of the request, and indefinitely if it fails.
    collapseHydratedRef.current = false;
    pendingCollapseEditsRef.current = {};
    setCollapsedProjects(toCollapsedMap(readCollapsedProjects()));
    api
      .getMySidebarCollapsedProjects()
      .then((data: any) => {
        if (cancelled) return;
        const merged = mergeHydratedCollapsedProjects(
          normalizeCollapsedProjects(data?.sidebarCollapsedProjects),
          pendingCollapseEditsRef.current,
        );
        collapseHydratedRef.current = true;
        pendingCollapseEditsRef.current = {};
        setCollapsedProjects(toCollapsedMap(merged));
        writeCollapsedProjects(merged);
      })
      .catch(() => {
        if (cancelled) return;
        collapseHydratedRef.current = true;
        pendingCollapseEditsRef.current = {};
      });
    return () => {
      cancelled = true;
      // Runs before the next effect body (account change) and on unmount
      // (sign-out). Either way the queued toggles belong to an account that is
      // no longer the one we'd authenticate as.
      accountSaver.cancel();
    };
  }, [collapseAccountKey]);

  const focusSession = (agentId: any, sessionId: any) => {
    if (onFocusSession) {
      onFocusSession(agentId, sessionId);
    } else {
      onSelectSession(sessionId);
      onNavigate('chat');
    }
  };

  const clientVersion = useClientBuildVersion() || 'unknown';
  const clientGitHash = import.meta.env.VITE_GIT_HASH || '';

  useEffect(() => {
    if (electronSuppressHealthFetch) return;
    const base = getServerBase();
    const ticket = beginRequest('server-health');
    fetch(`${base}/api/health`)
      .then((r: any) => r.json())
      .then((data: any) => {
        if (!ticket.isCurrent()) return;
        setServerVersion(data.version || null);
        setServerGitHash(data.gitHash || null);
      })
      .catch(() => {
        if (!ticket.isCurrent()) return;
        setServerVersion(null);
        setServerGitHash(null);
      });
  }, [electronSuppressHealthFetch, beginRequest]);

  const footerServerVersion = electronSuppressHealthFetch
    ? (electronHealthSnapshot?.version ?? null)
    : serverVersion;
  const footerServerGitHash = electronSuppressHealthFetch
    ? (electronHealthSnapshot?.gitHash ?? null)
    : serverGitHash;

  const toggleProjectCollapse = (projectId: any, e: any) => {
    e.stopPropagation();
    const collapsed = !collapsedProjects[projectId];
    const next = { ...collapsedProjects, [projectId]: collapsed };
    setCollapsedProjects(next);
    if (!collapseHydratedRef.current) pendingCollapseEditsRef.current[projectId] = collapsed;
    writeCollapsedProjects(fromCollapsedMap(next));
    // Serialized + coalesced per project, so double-clicking can't land the
    // PUTs out of order and leave the account inverted relative to the UI.
    // Still fire-and-forget: the optimistic local state is already correct and
    // the saver swallows failures.
    void collapseSaverRef.current.save(projectId, collapsed);
  };

  const toggleAgentCollapse = (agentId: any, e: any) => {
    e.stopPropagation();
    setCollapsedAgents((prev: any) => ({ ...prev, [agentId]: !prev[agentId] }));
  };

  const toggleAgentExpanded = (agentId: any) => {
    setExpandedAgents((prev: any) => {
      const next = !prev[agentId];
      if (next) onExpandAgent?.(agentId);
      return { ...prev, [agentId]: next };
    });
  };

  // Fall back to the live arrays ONLY for the agent they were loaded for, not
  // for whichever agent is merely active right now — otherwise a mid-switch
  // render (new agent active, old `sessions` still in state) would show the old
  // agent's rows and feed them into the per-agent clear controls.
  const sessionsForAgent = (agentId: any) =>
    pinnedSessionsFirst(
      hubSidebarSessions(
        sessionsByAgentId[agentId] ?? (agentId === loadedSessionsAgentId ? sessions : []),
      ),
    );

  const archivedForAgent = (agentId: any) =>
    archivedSessionsByAgentId[agentId] ??
    (agentId === loadedArchivedAgentId ? archivedSessions : []);

  // A project-nav group is collapsed unless the user has explicitly expanded it.
  const isNavGroupCollapsed = (projectId: any, groupKey: string) =>
    collapsedNavGroups[`${projectId}:${groupKey}`] ?? true;

  const toggleNavGroup = (projectId: any, groupKey: string, e: any) => {
    if (e) e.stopPropagation();
    setCollapsedNavGroups((prev) => {
      const k = `${projectId}:${groupKey}`;
      return { ...prev, [k]: !(prev[k] ?? true) };
    });
  };

  const navGroupHeaderClass =
    'w-full text-left px-3 py-1.5 rounded-lg mb-0.5 mt-1 flex items-center gap-2 transition-colors text-[10px] font-semibold uppercase tracking-wide text-gray-500 hover:bg-gray-800/50 hover:text-gray-300';

  const projectMenuLinkClass = (active: any) =>
    `w-full text-left px-3 py-1.5 rounded-lg mb-0.5 flex items-center gap-2 transition-colors text-xs ${
      active ? 'bg-gray-800 text-white' : 'text-gray-500 hover:bg-gray-800/50 hover:text-gray-300'
    }`;

  const activeHubPane: HubWorkspacePane | null =
    currentView === 'hub' ? parseHubPane(hubPane) : hubPaneFromLegacyView(currentView);
  const openHubPane = (pane: HubWorkspacePane) => {
    if (pane === 'chat' && onOpenChat) {
      onOpenChat();
      return;
    }
    onNavigate('hub', pane);
  };
  const homeLinks: Array<{
    pane: HubWorkspacePane;
    label: string;
    icon: typeof Bot;
    testId: string;
  }> = [
    { pane: 'agent', label: serverAgentName, icon: Bot, testId: 'sidebar-home-server-agent' },
    ...(onOpenChat
      ? [{ pane: 'chat' as const, label: 'Chat', icon: MessagesSquare, testId: 'sidebar-chat' }]
      : []),
    ...(googleChatAvailable
      ? [
          {
            pane: 'google-chat' as const,
            label: 'Google Chat',
            icon: MessageCircle,
            testId: 'sidebar-google-chat',
          },
        ]
      : []),
    { pane: 'todos', label: 'Todos', icon: ListTodo, testId: 'sidebar-home-todos' },
    { pane: 'reminders', label: 'Reminders', icon: BellRing, testId: 'sidebar-home-reminders' },
    { pane: 'calendar', label: 'Calendar', icon: CalendarDays, testId: 'sidebar-home-calendar' },
    { pane: 'mail', label: 'Mail', icon: Mail, testId: 'sidebar-home-mail' },
    { pane: 'org', label: 'Server', icon: BarChart3, testId: 'sidebar-home-server' },
  ];

  // Move `sourceId` into the slot currently occupied by `targetId`,
  // preserving the order of every other project. Hands the resulting
  // full id list (every project the sidebar received, not just the
  // rendered subset) back to the parent so the server reorder payload
  // matches the caller-visible set.
  const handleReorderDrop = (sourceId: any, targetId: any) => {
    if (!onReorderProjects) return;
    if (!sourceId || !targetId || sourceId === targetId) return;
    const ids = projects.map((p: any) => p.id);
    const srcIdx = ids.indexOf(sourceId);
    const tgtIdx = ids.indexOf(targetId);
    if (srcIdx === -1 || tgtIdx === -1) return;
    ids.splice(srcIdx, 1);
    const insertIdx = srcIdx < tgtIdx ? tgtIdx - 1 : tgtIdx;
    ids.splice(insertIdx, 0, sourceId);
    onReorderProjects(ids);
  };

  const isRecent = (dateStr: any) => {
    if (!dateStr) return false;
    const d = dateStr.includes('T') ? new Date(dateStr) : new Date(dateStr + 'Z');
    return Date.now() - d.getTime() < 30 * 60 * 1000;
  };

  // Find which project the active agent belongs to
  const activeProject = projects.find((p: any) =>
    p.agents.some((a: any) => a.id === activeAgentId),
  );

  // A session is "actionable" when it must remain visible regardless of collapse state:
  // - it's currently running (tracked via activeTaskSessionIds)
  // - it has a pending PR/changes ready (tracked via changesReadyBySession), including
  //   `[Resolve PR #N]` sessions — so users can reopen them from the collapsed sidebar.
  //   Resolve sessions may still render an external-link affordance (`resolvePrHref`);
  //   PR-ready status itself is represented by the shared session state icon.
  // - it's blocked on an `agenthub:ask` picker awaiting user input
  //   (tracked via awaitingInputBySession). Stays visible behind ▸ so users
  //   never miss a session that needs their reply.
  const isSessionActionable = (session: any) =>
    !!activeTaskSessionIds[session.id] ||
    !!changesReadyBySession[session.id] ||
    !!awaitingInputBySession[session.id] ||
    finalizeStatusBySession[session.id] === 'ready_to_push';

  const isKanbanView = Boolean(kanbanProjectId);
  const kanbanProject = isKanbanView ? projects.find((p: any) => p.id === kanbanProjectId) : null;

  const switcherActiveProjectId: string | null = isKanbanView
    ? kanbanProjectId
    : (activeProject?.id ?? null);
  // Stay on the board when switching from it; otherwise open the project's
  // first agent in chat. Its organization becomes the app's organization.
  const switchToProject = (projectId: string) => {
    const project = projects.find((p: any) => p.id === projectId);
    if (!project) return;
    if (orgLinks) {
      const orgId = organizationForProject(projectId, orgLinks.organizations, orgLinks.links);
      if (orgId && orgId !== selectedOrgId) selectOrganization(orgId);
    }
    if (collapsedProjects[projectId]) toggleProjectCollapse(projectId, { stopPropagation() {} });
    if (isKanbanView) {
      onNavigate(`kanban:${projectId}`);
    } else {
      const agent = (project.agents || []).find((a: any) => a.active !== false);
      if (agent && agent.id !== activeAgentId) onSelectAgent?.(agent.id);
      if (currentView !== 'chat') onNavigate('chat');
    }
    requestAnimationFrame(() => {
      const rowId = `sidebar-project-row-${projectId}`;
      Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="sidebar-project-row-"]'))
        .find((el) => el.dataset.testid === rowId)
        ?.scrollIntoView?.({ block: 'nearest' });
    });
  };

  useEffect(() => {
    if (!isKanbanView || !kanbanProjectId) {
      scrolledKanbanFiltersProjectRef.current = null;
      return;
    }
    if (scrolledKanbanFiltersProjectRef.current === kanbanProjectId) return;
    scrolledKanbanFiltersProjectRef.current = kanbanProjectId;
    kanbanFiltersRef.current?.scrollIntoView?.({ block: 'start', inline: 'nearest' });
  }, [isKanbanView, kanbanProjectId]);

  return (
    <div className="sidebar-container bg-gray-900 border-r border-gray-800 flex flex-col h-full electron-no-drag">
      {/* Project switcher: every project the person added (desktop) or can
          see (web), grouped by their own labels. Choosing one switches in
          place, never reloading the window or changing origin. */}
      <div className="p-3 border-b border-gray-800" data-testid="sidebar-project-switcher">
        <ProjectSwitcher
          projects={projects}
          activeProjectId={switcherActiveProjectId}
          onSelect={switchToProject}
          onAddProject={onAddProject}
          onSignInAgain={() => onNavigate('settings:remote-hubs')}
        />
      </div>

      {/* Personal chrome. */}
      <div className="shrink-0 border-b border-gray-800 px-3 pt-3 pb-2">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => openHubPane('agent')}
            data-testid="sidebar-global-hub"
            aria-label="Hub"
            title={serverAgentName}
            className="shrink-0 rounded-lg p-1 hover:bg-gray-800 transition-colors"
          >
            <BrandLogo size="md" />
          </button>
          <div className="min-w-0 flex-1" />
          {onOpenSimpleView && (
            <button
              type="button"
              onClick={onOpenSimpleView}
              className="shrink-0 rounded-lg px-2 py-1 text-[12px] text-gray-300 hover:bg-gray-800 hover:text-white transition-colors"
              title="Simple chat view"
              aria-label="Simple chat view"
              data-testid="sidebar-open-simple"
            >
              Simple
            </button>
          )}
          {onCollapseSidebar && (
            <button
              type="button"
              onClick={onCollapseSidebar}
              className="hidden md:flex shrink-0 items-center justify-center text-gray-400 hover:text-white p-1.5 rounded-lg hover:bg-gray-800 transition-colors"
              title="Collapse sidebar"
              aria-label="Collapse sidebar"
              data-testid="sidebar-collapse"
            >
              <PanelLeftClose size={16} />
            </button>
          )}
        </div>
        <div className="mt-2 flex items-center gap-1.5">
          <span
            className={`mr-auto inline-flex min-w-0 items-center gap-1.5 truncate text-[11px] ${
              connected ? 'text-emerald-400' : reconnecting ? 'text-yellow-400' : 'text-red-400'
            }`}
            title={connected ? 'Connected' : reconnecting ? 'Reconnecting…' : 'Disconnected'}
            data-testid="sidebar-connection-status"
          >
            <span aria-hidden="true">●</span>
            {connected ? 'Connected' : reconnecting ? 'Reconnecting…' : 'Disconnected'}
          </span>
          {onOpenNotificationTarget && onOpenNotificationSettings && (
            <NotificationBell
              projects={projects}
              onOpenTarget={onOpenNotificationTarget}
              onOpenSettings={onOpenNotificationSettings}
            />
          )}
          <BugReportButton
            projectId={bugReportProjectId}
            agentId={bugReportAgentId}
            onToast={showToast}
          />
        </div>
      </div>

      {/* Work for the selected organization, plus the personal Hub destinations. */}
      <div
        ref={filesSplit.container}
        className="sidebar-scroll flex-1 overflow-y-auto min-h-0 relative overscroll-y-contain"
        style={codeFiles ? { flex: `${filesSplit.split} 1 0` } : undefined}
      >
        {isLoading && (
          <div
            className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 bg-gray-900/85 backdrop-blur-[1px] pointer-events-none"
            data-testid="sidebar-loading"
            aria-busy="true"
            aria-label="Loading sidebar"
          >
            <Loader2 className="animate-spin text-indigo-400" size={22} />
            <span className="text-xs text-gray-500">Loading workspace…</span>
          </div>
        )}
        <div className="p-3">
          <div
            data-testid="sidebar-home-heading"
            className="px-2 pb-1 text-[11px] font-semibold uppercase tracking-wide text-gray-500"
          >
            Home
          </div>
          {homeLinks.map((item) => {
            const Icon = item.icon;
            const active =
              item.pane === 'chat'
                ? chatActive
                : item.pane === 'agent'
                  ? activeHubPane === 'agent' || activeHubPane === 'agent-settings'
                  : activeHubPane === item.pane;
            const unread =
              item.pane === 'chat'
                ? chatUnread
                : item.pane === 'google-chat'
                  ? googleChatUnread
                  : item.pane === 'agent'
                    ? serverAgentUnread
                    : 0;
            return (
              <button
                key={item.pane}
                type="button"
                data-testid={item.testId}
                onClick={() => openHubPane(item.pane)}
                className={projectMenuLinkClass(active)}
              >
                {item.pane === 'agent' ? (
                  <BrandLogo variant="mark" size="xs" alt="" className="shrink-0" />
                ) : (
                  <Icon size={14} className="shrink-0" />
                )}
                <span className="truncate">{item.label}</span>
                {unread > 0 && (
                  <span
                    data-testid={`${item.testId}-badge`}
                    aria-label={`${unread} unread`}
                    className="ml-auto min-w-[1.25rem] rounded-full bg-blue-600 px-1.5 text-center text-[11px] font-semibold leading-5 text-white"
                  >
                    {formatUnreadCount(unread)}
                  </span>
                )}
              </button>
            );
          })}

          {isKanbanView &&
          kanbanProjectId &&
          onKanbanSearchChange &&
          onKanbanSelectedEpicIdsChange ? (
            <div ref={kanbanFiltersRef} data-testid="kanban-sidebar-filters-anchor">
              <KanbanSidebarEpicsPanel
                projectId={kanbanProjectId}
                projectName={kanbanProjectName || kanbanProject?.name}
                searchQuery={kanbanSearchQuery}
                onSearchChange={onKanbanSearchChange}
                selectedEpicIds={kanbanSelectedEpicIds}
                onSelectedEpicIdsChange={onKanbanSelectedEpicIdsChange}
                availableLabels={kanbanAvailableLabels}
                selectedLabels={kanbanSelectedLabels}
                onSelectedLabelsChange={onKanbanSelectedLabelsChange}
                assignableUsers={kanbanAssignableUsers}
                selectedUserIds={kanbanSelectedUserIds}
                onSelectedUserIdsChange={onKanbanSelectedUserIdsChange}
                collapsedColumnIds={kanbanCollapsedColumnIds}
                onCollapsedColumnIdsChange={onKanbanCollapsedColumnIdsChange}
                refreshKey={kanbanRefreshKey}
              />
            </div>
          ) : null}

          {activeOrgSection && activeOrgSection.id !== 'independent' && (
            <div
              data-testid="sidebar-org-agents-heading"
              className="text-[11px] font-semibold uppercase tracking-wide text-gray-500 px-1 pt-1 pb-0.5"
            >
              Agents
            </div>
          )}
          {activeOrgAgents.map((agent) => {
            const enabled = agent.organizationScope?.enabled !== false;
            const agentActive = currentView === 'chat' && activeAgentId === agent.id;
            return (
              <button
                key={agent.id}
                type="button"
                data-testid={`sidebar-org-agent-${agent.id}`}
                disabled={!enabled}
                onClick={() => void openOrganizationAgent(agent)}
                className={projectMenuLinkClass(agentActive)}
              >
                <Bot size={14} className="flex-shrink-0" />
                <span className="truncate">{agent.name}</span>
              </button>
            );
          })}
          <div
            data-testid={activeOrgSection ? 'sidebar-org-projects-heading' : undefined}
            className="px-2 pt-3 pb-1 text-[11px] font-semibold uppercase tracking-wide text-gray-500"
          >
            Projects
          </div>
          {sidebarEntries.map((entry) => {
            const { project, index } = entry;
            const activeAgents = project.agents.filter((a: any) => a.active !== false);
            if (activeAgents.length === 0) return null;

            const isActiveProject = activeProject?.id === project.id;
            const isCollapsed = collapsedProjects[project.id];
            // A project exposes a full-collapse affordance when it has more than
            // one agent OR is a workflow project. Workflow projects are always
            // seeded with a single agent, so without the mode check they'd fall
            // into the single-agent "auto-expand" path and could never be fully
            // collapsed the way multi-agent projects can (matches mobile, which
            // collapses every project regardless of agent count). A regular
            // single-agent project keeps the auto-expand behavior.
            const canCollapse = activeAgents.length > 1 || isWorkflowProject(project);

            const isBeingDragged = draggedProjectId === project.id;
            const isDropTarget =
              dragOverProjectId === project.id &&
              draggedProjectId &&
              draggedProjectId !== project.id;
            const dragEnabled = !!onReorderProjects;

            return (
              <div
                key={project.id}
                className={`mb-1 flex flex-col ${isBeingDragged ? 'opacity-40' : ''} ${
                  isDropTarget ? 'border-t-2 border-emerald-500' : 'border-t-2 border-transparent'
                }`}
                data-testid={`sidebar-project-row-${project.id}`}
                onDragOver={
                  dragEnabled
                    ? (e: any) => {
                        if (!draggedProjectId || draggedProjectId === project.id) return;
                        e.preventDefault();
                        e.dataTransfer.dropEffect = 'move';
                        if (dragOverProjectId !== project.id) setDragOverProjectId(project.id);
                      }
                    : undefined
                }
                onDragLeave={
                  dragEnabled
                    ? (e: any) => {
                        // dragleave fires when the pointer crosses into a
                        // child element too — guard against the indicator
                        // flickering as the cursor moves over agent rows
                        // inside the same project block.
                        if (e.currentTarget.contains(e.relatedTarget)) return;
                        if (dragOverProjectId === project.id) setDragOverProjectId(null);
                      }
                    : undefined
                }
                onDrop={
                  dragEnabled
                    ? (e: any) => {
                        e.preventDefault();
                        const sourceId = e.dataTransfer.getData('text/plain') || draggedProjectId;
                        handleReorderDrop(sourceId, project.id);
                        setDraggedProjectId(null);
                        setDragOverProjectId(null);
                      }
                    : undefined
                }
              >
                {index > 0 && !isDropTarget && (
                  <div className="border-t border-gray-800/50 my-2 mx-2" />
                )}
                {/* Project header */}
                <div className="group flex items-center">
                  {dragEnabled && (
                    // Grip is the only drag source — making the entire row
                    // `draggable` would steal the gesture from agent clicks
                    // and the collapse chevron, which feel like buttons.
                    // The row keeps its drop-target handlers above.
                    <span
                      draggable
                      data-drag-handle
                      data-testid={`sidebar-project-drag-handle-${project.id}`}
                      role="button"
                      tabIndex={-1}
                      aria-label="Drag to reorder project"
                      onDragStart={(e: any) => {
                        e.stopPropagation();
                        e.dataTransfer.effectAllowed = 'move';
                        try {
                          e.dataTransfer.setData('text/plain', project.id);
                        } catch {
                          /* some browsers block setData under certain conditions */
                        }
                        // Use the surrounding row as the drag preview so the
                        // ghost matches what the user is actually moving,
                        // not a 12px icon.
                        const row = e.currentTarget.closest(
                          `[data-testid="sidebar-project-row-${project.id}"]`,
                        );
                        if (row) {
                          try {
                            e.dataTransfer.setDragImage(row, 0, 0);
                          } catch {
                            /* setDragImage can throw in some embedded contexts */
                          }
                        }
                        setDraggedProjectId(project.id);
                      }}
                      onDragEnd={() => {
                        setDraggedProjectId(null);
                        setDragOverProjectId(null);
                      }}
                      className="flex-shrink-0 cursor-grab active:cursor-grabbing px-0.5 py-1 text-gray-700 group-hover:text-gray-500"
                    >
                      <GripVertical size={12} />
                    </span>
                  )}
                  <button
                    onClick={(e: any) => {
                      if (canCollapse) {
                        toggleProjectCollapse(project.id, e);
                      } else {
                        toggleAgentExpanded(activeAgents[0].id);
                      }
                    }}
                    className={`flex-1 text-left px-2 py-2 rounded-lg flex items-center gap-2 transition-colors ${
                      isActiveProject && currentView === 'chat'
                        ? 'text-white'
                        : 'text-gray-400 hover:text-gray-200'
                    }`}
                  >
                    <ProjectIcon
                      project={project}
                      className="w-2.5 h-2.5 rounded-sm block flex-shrink-0"
                    />
                    <span className="flex-1 truncate text-sm font-medium">{project.name}</span>
                    {project.visibility === 'private' && (
                      <Lock
                        size={11}
                        className="text-gray-500 flex-shrink-0"
                        aria-label="Private project"
                        data-testid={`project-private-icon-${project.id}`}
                      />
                    )}
                    {project.mode === 'workflow' && (
                      <span className="text-[10px] font-medium text-violet-400/90 uppercase tracking-wide flex-shrink-0">
                        Wf
                      </span>
                    )}
                    {canCollapse && (
                      <span className="text-gray-500 text-2xl leading-none flex items-center">
                        {isCollapsed ? '▸' : '▾'}
                      </span>
                    )}
                  </button>
                </div>

                {/* Project links (Board, Wiki, Skills, …) */}
                {(!isCollapsed || !canCollapse) && (
                  <div
                    className={`order-2 ${activeAgents.length > 1 ? 'ml-3' : ''}`}
                    data-testid={`sidebar-project-menu-wrap-${project.id}`}
                  >
                    {(() => {
                      const workflowProject = isWorkflowProject(project);
                      // Per-item visibility (mirrors the old inline gates).
                      const showRepo = project.gitHost === 'agenthub';
                      // Pulls only makes sense for a repo-backed or Agent Hub-hosted
                      // project (matches mobile `hasPulls`). A non-workflow project
                      // without a repo would otherwise link to an empty PR surface.
                      const showPulls =
                        (!!project.githubRepo || project.gitHost === 'agenthub') &&
                        project.mode !== 'workflow';
                      const showDeployments = !workflowProject;
                      // Epics are available on every project mode: the epic/phase
                      // REST endpoints are not mode-gated, and workflow projects
                      // use epics to group kanban cards just like dev projects.
                      const showEpics = true;
                      const showStats = !workflowProject;
                      const showSupport = !workflowProject;
                      const showLogs = !workflowProject;
                      const showRum = !workflowProject;
                      const showReplays = !workflowProject;
                      const showSecurity = !workflowProject;
                      const showAws = !!project.awsEnabled;
                      const showInfra = !!project.infraEnabled;
                      const showReviewer = project.agents?.some((a: any) => a.role === 'reviewer');
                      const showRunners = !workflowProject;
                      const showDevserver = !workflowProject;
                      // A group renders only when it has at least one visible item.
                      const hasGit = showRepo || showPulls || showDeployments;
                      const NavGroupHeader = ({ groupKey, label }: any) => (
                        <button
                          type="button"
                          onClick={(e: any) => toggleNavGroup(project.id, groupKey, e)}
                          data-testid={`sidebar-nav-group-${groupKey}-${project.id}`}
                          className={navGroupHeaderClass}
                        >
                          {isNavGroupCollapsed(project.id, groupKey) ? (
                            <ChevronRight size={14} className="flex-shrink-0" />
                          ) : (
                            <ChevronDown size={14} className="flex-shrink-0" />
                          )}
                          <span className="truncate">{label}</span>
                        </button>
                      );
                      return (
                        <div
                          className="mt-1 mb-1"
                          data-testid={`sidebar-project-menu-${project.id}`}
                        >
                          {/* Git */}
                          {hasGit && (
                            <>
                              <NavGroupHeader groupKey="git" label="Git" />
                              {!isNavGroupCollapsed(project.id, 'git') && (
                                <div className="ml-3 pl-2 border-l border-gray-800/60">
                                  {showRepo && (
                                    <button
                                      type="button"
                                      onClick={() => onNavigate(`repo:${project.id}`)}
                                      className={projectMenuLinkClass(
                                        currentView === `repo:${project.id}`,
                                      )}
                                    >
                                      <GitBranch size={14} className="flex-shrink-0" />
                                      <span className="truncate">Repository</span>
                                    </button>
                                  )}
                                  {showPulls && (
                                    <button
                                      type="button"
                                      onClick={() => onNavigate('pulls', project.id)}
                                      className={projectMenuLinkClass(
                                        currentView === 'pulls' && pullsProjectId === project.id,
                                      )}
                                    >
                                      <ListOrdered size={14} className="flex-shrink-0" />
                                      <span className="truncate">Pulls</span>
                                      {openPullCounts[project.id] > 0 && (
                                        <span className="ml-auto flex-shrink-0 min-w-[18px] h-[18px] flex items-center justify-center rounded-full bg-blue-500 text-[10px] font-bold text-white px-1">
                                          {openPullCounts[project.id] > 99
                                            ? '99+'
                                            : openPullCounts[project.id]}
                                        </span>
                                      )}
                                    </button>
                                  )}
                                  {showDeployments && (
                                    <button
                                      type="button"
                                      onClick={() => onNavigate('deployments', project.id)}
                                      className={projectMenuLinkClass(
                                        currentView === 'deployments' &&
                                          deploymentsProjectId === project.id,
                                      )}
                                    >
                                      <Cloud size={14} className="flex-shrink-0" />
                                      <span className="truncate">Deployments</span>
                                    </button>
                                  )}
                                </div>
                              )}
                            </>
                          )}

                          {/* Planning */}
                          <NavGroupHeader groupKey="planning" label="Planning" />
                          {!isNavGroupCollapsed(project.id, 'planning') && (
                            <div className="ml-3 pl-2 border-l border-gray-800/60">
                              <button
                                type="button"
                                onClick={() => onNavigate(`kanban:${project.id}`)}
                                className={projectMenuLinkClass(
                                  currentView === `kanban:${project.id}`,
                                )}
                              >
                                <LayoutGrid size={14} className="flex-shrink-0" />
                                <span className="truncate">Board</span>
                              </button>
                              {showEpics && (
                                <button
                                  type="button"
                                  data-testid={`sidebar-epics-link-${project.id}`}
                                  onClick={() => onNavigate(`epics:${project.id}`)}
                                  className={projectMenuLinkClass(
                                    currentView === `epics:${project.id}` ||
                                      currentView.startsWith(`epic:${project.id}:`),
                                  )}
                                >
                                  <Target size={14} className="flex-shrink-0" />
                                  <span className="truncate">Epics</span>
                                </button>
                              )}
                              <button
                                type="button"
                                data-testid={`sidebar-qa-link-${project.id}`}
                                onClick={() => onNavigate(`qa:${project.id}`)}
                                className={projectMenuLinkClass(currentView === `qa:${project.id}`)}
                              >
                                <ClipboardCheck size={14} className="flex-shrink-0" />
                                <span className="truncate">QA</span>
                              </button>
                              {showStats && (
                                <button
                                  type="button"
                                  onClick={() => onNavigate(`stats:${project.id}`)}
                                  className={projectMenuLinkClass(
                                    currentView === `stats:${project.id}`,
                                  )}
                                >
                                  <BarChart3 size={14} className="flex-shrink-0" />
                                  <span className="truncate">Stats</span>
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => onNavigate('notes', project.id)}
                                className={projectMenuLinkClass(
                                  currentView === 'notes' && notesProjectId === project.id,
                                )}
                              >
                                <StickyNote size={14} className="flex-shrink-0" />
                                <span className="truncate">Notes</span>
                              </button>
                            </div>
                          )}

                          {/* Support */}
                          <NavGroupHeader groupKey="support" label="Support" />
                          {!isNavGroupCollapsed(project.id, 'support') && (
                            <div className="ml-3 pl-2 border-l border-gray-800/60">
                              {showSupport && (
                                <button
                                  type="button"
                                  onClick={() => onNavigate('support', project.id)}
                                  className={projectMenuLinkClass(
                                    currentView === 'support' && supportProjectId === project.id,
                                  )}
                                >
                                  <LifeBuoy size={14} className="flex-shrink-0" />
                                  <span className="truncate">Customer Issues</span>
                                  {unreadTicketCounts[project.id] > 0 && (
                                    <span className="ml-auto flex-shrink-0 min-w-[18px] h-[18px] flex items-center justify-center rounded-full bg-blue-500 text-[10px] font-bold text-white px-1">
                                      {unreadTicketCounts[project.id] > 99
                                        ? '99+'
                                        : unreadTicketCounts[project.id]}
                                    </span>
                                  )}
                                </button>
                              )}
                              {showLogs && (
                                <button
                                  type="button"
                                  onClick={() => onNavigate(`logs:${project.id}`)}
                                  className={projectMenuLinkClass(
                                    currentView === `logs:${project.id}`,
                                  )}
                                >
                                  <ScrollText size={14} className="flex-shrink-0" />
                                  <span className="truncate">Logs</span>
                                </button>
                              )}
                              {showRum && (
                                <button
                                  type="button"
                                  onClick={() => onNavigate(`rum:${project.id}`)}
                                  className={projectMenuLinkClass(
                                    currentView === `rum:${project.id}`,
                                  )}
                                >
                                  <Activity size={14} className="flex-shrink-0" />
                                  <span className="truncate">RUM</span>
                                </button>
                              )}
                              {showReplays && (
                                <button
                                  type="button"
                                  onClick={() => onNavigate('replays', project.id)}
                                  className={projectMenuLinkClass(
                                    currentView === 'replays' && replaysProjectId === project.id,
                                  )}
                                >
                                  <MonitorPlay size={14} className="flex-shrink-0" />
                                  <span className="truncate">Replays</span>
                                </button>
                              )}
                              {showAws && (
                                <button
                                  type="button"
                                  onClick={() => onNavigate(`aws:${project.id}`)}
                                  className={projectMenuLinkClass(
                                    currentView === `aws:${project.id}`,
                                  )}
                                >
                                  <Cloud size={14} className="flex-shrink-0" />
                                  <span className="truncate">AWS</span>
                                </button>
                              )}
                              {showInfra && (
                                <button
                                  type="button"
                                  onClick={() => onNavigate(`infra:${project.id}`)}
                                  className={projectMenuLinkClass(
                                    currentView === `infra:${project.id}`,
                                  )}
                                >
                                  <Server size={14} className="flex-shrink-0" />
                                  <span className="truncate">Infrastructure</span>
                                </button>
                              )}
                              {showSecurity &&
                                (() => {
                                  const counts = securityOpenCounts[project.id];
                                  const criticalHigh = counts
                                    ? (counts.critical || 0) + (counts.high || 0)
                                    : 0;
                                  return (
                                    <button
                                      type="button"
                                      onClick={() => onNavigate('security', project.id)}
                                      className={projectMenuLinkClass(
                                        currentView === 'security' &&
                                          securityProjectId === project.id,
                                      )}
                                    >
                                      <ShieldAlert size={14} className="flex-shrink-0" />
                                      <span className="truncate">Security</span>
                                      {criticalHigh > 0 && (
                                        <span className="ml-auto flex-shrink-0 min-w-[18px] h-[18px] flex items-center justify-center rounded-full bg-red-500 text-[10px] font-bold text-white px-1">
                                          {criticalHigh > 99 ? '99+' : criticalHigh}
                                        </span>
                                      )}
                                    </button>
                                  );
                                })()}
                            </div>
                          )}

                          {/* AI */}
                          <NavGroupHeader groupKey="ai" label="AI" />
                          {!isNavGroupCollapsed(project.id, 'ai') && (
                            <div className="ml-3 pl-2 border-l border-gray-800/60">
                              {showReviewer && (
                                <button
                                  type="button"
                                  onClick={() => onNavigate('reviewer', project.id)}
                                  className={projectMenuLinkClass(
                                    currentView === 'reviewer' && reviewerProjectId === project.id,
                                  )}
                                >
                                  <ScanEye size={14} className="flex-shrink-0" />
                                  <span className="truncate">Reviewer</span>
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => onNavigate(`project-agents:${project.id}`)}
                                className={projectMenuLinkClass(
                                  currentView === `project-agents:${project.id}`,
                                )}
                              >
                                <Bot size={14} className="flex-shrink-0" />
                                <span className="truncate">Agents</span>
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  onNavigate(`project-background-agents:${project.id}`)
                                }
                                className={projectMenuLinkClass(
                                  currentView === `project-background-agents:${project.id}`,
                                )}
                              >
                                <Sparkles size={14} className="flex-shrink-0" />
                                <span className="truncate">Background Agents</span>
                              </button>
                              {(() => {
                                const pendingLessons = skillImprovementCounts[project.id] || 0;
                                return (
                                  <button
                                    type="button"
                                    onClick={() => onNavigate(`skills:${project.id}`)}
                                    className={projectMenuLinkClass(
                                      currentView === `skills:${project.id}`,
                                    )}
                                  >
                                    <Puzzle size={14} className="flex-shrink-0" />
                                    <span className="truncate">Skills</span>
                                    {pendingLessons > 0 && (
                                      <span
                                        title={`${pendingLessons} skill ${
                                          pendingLessons === 1 ? 'lesson' : 'lessons'
                                        } pending review`}
                                        className="ml-auto flex-shrink-0 min-w-[18px] h-[18px] flex items-center justify-center rounded-full bg-amber-500 text-[10px] font-bold text-white px-1"
                                      >
                                        {pendingLessons > 99 ? '99+' : pendingLessons}
                                      </span>
                                    )}
                                  </button>
                                );
                              })()}
                              <button
                                type="button"
                                onClick={() => onNavigate('wiki', project.id)}
                                className={projectMenuLinkClass(
                                  currentView === 'wiki' && wikiProjectId === project.id,
                                )}
                              >
                                <BookOpen size={14} className="flex-shrink-0" />
                                <span className="truncate">Wiki</span>
                              </button>
                            </div>
                          )}

                          {/* Settings */}
                          <NavGroupHeader groupKey="settings" label="Settings" />
                          {!isNavGroupCollapsed(project.id, 'settings') && (
                            <div className="ml-3 pl-2 border-l border-gray-800/60">
                              <button
                                type="button"
                                onClick={() => onNavigate(`project-settings:${project.id}`)}
                                className={projectMenuLinkClass(
                                  currentView === `project-settings:${project.id}`,
                                )}
                              >
                                <Settings size={14} className="flex-shrink-0" />
                                <span className="truncate">Project Configuration</span>
                              </button>
                              {showRunners && (
                                <button
                                  type="button"
                                  onClick={() => onNavigate(`runners:${project.id}`)}
                                  className={projectMenuLinkClass(
                                    currentView === `runners:${project.id}`,
                                  )}
                                >
                                  <Play size={14} className="flex-shrink-0" />
                                  <span className="truncate">Finalize CI</span>
                                </button>
                              )}
                              {showDevserver && (
                                <button
                                  type="button"
                                  onClick={() => onNavigate(`devserver:${project.id}`)}
                                  className={projectMenuLinkClass(
                                    currentView === `devserver:${project.id}`,
                                  )}
                                >
                                  <Terminal size={14} className="flex-shrink-0" />
                                  <span className="truncate">Previews</span>
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                )}

                {/* Agents within project (auto-expand if single agent) */}
                {(!isCollapsed || !canCollapse) && (
                  <div
                    className={`order-1 ${activeAgents.length > 1 ? 'ml-3' : ''}`}
                    data-testid={`sidebar-project-agents-${project.id}`}
                  >
                    {(() => {
                      // Reviewer, Skill Builder, and QA agents live on their own pages.
                      const visibleAgents = activeAgents.filter(
                        (a: any) => !isSidebarHiddenAgent(a),
                      );

                      const renderAgent = (
                        agent: any,
                        section: SessionRunSection,
                        first: boolean,
                        create: (id: string) => void,
                      ) => {
                        const ids = new Set(section.sessions.map((s) => s.id));
                        const agentArchived = archivedForAgent(agent.id).filter((s: any) =>
                          ids.has(s.id),
                        );
                        const isActive = activeAgentId === agent.id;
                        const isExpanded = !!expandedAgents[agent.id];
                        const allAgentSessions = sessionsForAgent(agent.id);
                        const agentSessions = allAgentSessions.filter((s: any) => ids.has(s.id));
                        const isTopLevel = true;
                        const isLead = agent.role === 'lead';

                        return (
                          <div key={agent.id}>
                            <div
                              className={`w-full flex items-center gap-1 rounded-lg mb-0.5 transition-colors ${
                                isActive && currentView === 'chat'
                                  ? 'bg-gray-800 text-white'
                                  : 'text-gray-400 hover:bg-gray-800/50 hover:text-gray-200'
                              }`}
                            >
                              <button
                                type="button"
                                onClick={() => {
                                  // Primary affordance: make this the active chat
                                  // agent and jump to chat. The chevron beside it
                                  // (separate button) expands/collapses the session
                                  // list WITHOUT switching, so a non-active agent's
                                  // sessions can be peeked at too.
                                  onSelectAgent(agent.id);
                                  onNavigate('chat');
                                }}
                                className={`flex-1 min-w-0 text-left px-3 py-2 rounded-lg flex items-center gap-2.5 transition-colors cursor-pointer ${
                                  isActive && currentView === 'chat'
                                    ? 'text-white'
                                    : 'text-gray-400 hover:text-gray-200'
                                }`}
                              >
                                <div className="relative flex-shrink-0">
                                  {agent.avatar ? (
                                    <AgentAvatar
                                      avatar={agent.avatar}
                                      color={agent.color}
                                      size={20}
                                      apiBase={getServerBase()}
                                    />
                                  ) : (
                                    <span
                                      className={`block ${isTopLevel ? 'w-2.5 h-2.5 rounded-sm' : 'w-2.5 h-2.5 rounded-full'}`}
                                      style={{ backgroundColor: agent.color }}
                                    />
                                  )}
                                  {isRecent(agent.lastActivity) && (
                                    <span className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 bg-emerald-500 rounded-full border border-gray-900" />
                                  )}
                                </div>
                                <span className="flex-1 truncate text-sm">
                                  {agent.name}
                                  {isLead && (
                                    <span className="text-xs text-gray-600 ml-1">lead</span>
                                  )}
                                </span>
                              </button>
                              <button
                                type="button"
                                onClick={(e: any) => {
                                  e.stopPropagation();
                                  toggleAgentExpanded(agent.id);
                                }}
                                aria-expanded={isExpanded}
                                aria-label={`${isExpanded ? 'Collapse' : 'Expand'} ${agent.name} sessions`}
                                title={isExpanded ? 'Hide sessions' : 'Show sessions'}
                                className="flex-shrink-0 px-2 py-2 text-gray-500 hover:text-gray-200 transition-colors"
                              >
                                <span className="text-lg leading-none">
                                  {isExpanded ? '▾' : '▸'}
                                </span>
                              </button>
                              {project.mode !== 'workflow' && activeReviews[agent.name] && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    const sid = activeReviews[agent.name]?.sessionId;
                                    if (sid) focusSession(agent.id, sid);
                                  }}
                                  className="flex-shrink-0 inline-flex items-center gap-1 px-1.5 py-1 mr-1 rounded text-[10px] font-medium bg-amber-500/20 text-amber-400 animate-pulse cursor-pointer hover:bg-amber-500/30"
                                  title={`Reviewing: ${activeReviews[agent.name].cardTitle}`}
                                >
                                  reviewing PR
                                </button>
                              )}
                              {isExpanded && (
                                <button
                                  type="button"
                                  onClick={(e: any) => toggleAgentCollapse(agent.id, e)}
                                  className="flex-shrink-0 pr-2 text-gray-500 hover:text-gray-300 text-xs leading-none flex items-center cursor-pointer"
                                  title={
                                    collapsedAgents[agent.id]
                                      ? 'Show all sessions'
                                      : 'Show actionable only'
                                  }
                                >
                                  {collapsedAgents[agent.id] ? '···' : '≡'}
                                </button>
                              )}
                            </div>

                            {/* Sessions for expanded agent. */}
                            {isExpanded &&
                              (() => {
                                const agentCollapsed = !!collapsedAgents[agent.id];
                                const visibleSessions = agentCollapsed
                                  ? agentSessions.filter(isSessionActionable)
                                  : agentSessions;
                                if (agentCollapsed && visibleSessions.length === 0) return null;
                                const folderListing: SessionFolderListingWire | undefined =
                                  onCreateSessionFolder
                                    ? sessionFoldersByAgentId[agent.id]
                                    : undefined;
                                const grouped = groupSessionsByFolder(
                                  visibleSessions as any[],
                                  folderListing,
                                );
                                const folderGroups = agentCollapsed
                                  ? grouped.folders.filter((g) => g.sessions.length > 0)
                                  : grouped.folders;
                                const renderSessionRow = (session: any) => {
                                  const sessionState = deriveSessionState(session, {
                                    activeTaskSessionIds,
                                    finalizeStatusBySession,
                                    needsInputBySession,
                                    backgroundShellsBySession,
                                  });
                                  const isEditing = editingSessionId === session.id;
                                  const prReady = changesReadyBySession[session.id];
                                  const resolvePrHref =
                                    prReady && isResolvePrSessionTitle(session.name)
                                      ? inferPrUrlFromSessionTitle(
                                          session.name,
                                          project.githubRepo,
                                          {
                                            gitHost: project.gitHost,
                                            projectId: project.id,
                                          },
                                        )
                                      : null;
                                  const resolvePrNative = parseNativePrUrl(resolvePrHref);
                                  return (
                                    <div
                                      key={session.id}
                                      onMouseEnter={() => setHoveredSession(session.id)}
                                      onMouseLeave={() => setHoveredSession(null)}
                                      className={`group relative flex items-center rounded-md mb-0.5 transition-colors ${
                                        activeSessionId === session.id
                                          ? 'bg-gray-800 text-white'
                                          : 'text-gray-500 hover:bg-gray-800/50 hover:text-gray-300'
                                      }`}
                                    >
                                      {isEditing ? (
                                        <input
                                          autoFocus
                                          value={editingSessionName}
                                          onChange={(e: any) =>
                                            setEditingSessionName(e.target.value)
                                          }
                                          onKeyDown={(e: any) => {
                                            if (e.key === 'Enter' && editingSessionName.trim()) {
                                              renameSavedRef.current = true;
                                              onRenameSession(
                                                session.id,
                                                editingSessionName.trim(),
                                              );
                                              setEditingSessionId(null);
                                            } else if (e.key === 'Escape') {
                                              renameSavedRef.current = true;
                                              setEditingSessionId(null);
                                            }
                                          }}
                                          onBlur={() => {
                                            if (renameSavedRef.current) {
                                              renameSavedRef.current = false;
                                              return;
                                            }
                                            if (
                                              editingSessionName.trim() &&
                                              editingSessionName.trim() !== session.name
                                            ) {
                                              onRenameSession(
                                                session.id,
                                                editingSessionName.trim(),
                                              );
                                            }
                                            setEditingSessionId(null);
                                          }}
                                          className="flex-1 text-xs bg-gray-700 text-gray-200 px-2 py-1.5 md:py-1 rounded outline-none focus:ring-1 focus:ring-indigo-500 mx-1"
                                        />
                                      ) : (
                                        <>
                                          {resolvePrHref && (
                                            <button
                                              type="button"
                                              data-testid="resolve-pr-external-link"
                                              className="flex-shrink-0 p-1 mr-0.5 rounded text-sky-400 hover:text-sky-300 hover:bg-gray-700/50"
                                              title={`Open existing PR on ${
                                                resolvePrNative ? 'Agent Hub' : 'GitHub'
                                              }`}
                                              onClick={(e: any) => {
                                                e.stopPropagation();
                                                // Native PR URLs are in-app
                                                // routes — window.open would
                                                // miss the hash router.
                                                if (resolvePrNative) {
                                                  onOpenPrDetail?.(
                                                    resolvePrNative.projectId,
                                                    resolvePrNative.number,
                                                  );
                                                  return;
                                                }
                                                window.open(
                                                  resolvePrHref,
                                                  '_blank',
                                                  'noopener,noreferrer',
                                                );
                                              }}
                                            >
                                              <ExternalLink size={11} />
                                            </button>
                                          )}
                                          <button
                                            type="button"
                                            onClick={() => focusSession(agent.id, session.id)}
                                            onDoubleClick={(e: any) => {
                                              e.stopPropagation();
                                              setEditingSessionId(session.id);
                                              setEditingSessionName(session.name);
                                            }}
                                            className="flex-1 min-w-0 text-left px-2 py-2 md:py-1.5 pr-7 truncate text-xs flex items-center gap-1.5 cursor-pointer"
                                          >
                                            <SessionStateIcon
                                              state={sessionState}
                                              size={12}
                                              testId={`session-state-icon-${session.id}`}
                                              pollerNextRunAt={session.poller_next_run_at}
                                              label={
                                                sessionState === 'needs_input'
                                                  ? needsInputLabel(
                                                      sessionNeedsInputKind(session, {
                                                        needsInputBySession,
                                                      }),
                                                    )
                                                  : sessionState === 'waiting_on_background'
                                                    ? backgroundStateLabel(
                                                        backgroundShellsBySession[session.id],
                                                      )
                                                    : undefined
                                              }
                                            />
                                            {subagentsBySession[session.id]?.running > 0 && (
                                              <span
                                                className="flex items-center gap-0.5 text-[9px] text-indigo-400 flex-shrink-0"
                                                title={`${subagentsBySession[session.id].running} subagent${subagentsBySession[session.id].running === 1 ? '' : 's'} running`}
                                              >
                                                <GitFork size={10} />
                                                {subagentsBySession[session.id].running}
                                              </span>
                                            )}
                                            {(() => {
                                              // The state icon already shows it.
                                              if (sessionState === 'waiting_on_background') {
                                                return null;
                                              }
                                              const watch = deriveWatchIndicator(
                                                backgroundShellsBySession[session.id],
                                              );
                                              if (!watch) return null;
                                              return (
                                                <span
                                                  className={`flex items-center gap-0.5 text-[9px] flex-shrink-0 ${
                                                    watch.watching > 0
                                                      ? 'text-amber-400'
                                                      : 'text-gray-500'
                                                  }`}
                                                  title={watchIndicatorTitle(watch)}
                                                  data-testid={`session-watch-pill-${session.id}`}
                                                >
                                                  <Radio
                                                    size={10}
                                                    className={
                                                      watch.watching > 0 ? 'animate-pulse' : ''
                                                    }
                                                  />
                                                  {watch.watching > 0
                                                    ? watch.watching
                                                    : watch.running}
                                                </span>
                                              );
                                            })()}
                                            {(() => {
                                              const preview = derivePreviewIndicator(
                                                previewEventBySession[session.id],
                                                !!previewStartingBySession[session.id],
                                              );
                                              if (!preview) return null;
                                              const building = preview.status === 'building';
                                              return (
                                                <span
                                                  className={`flex items-center flex-shrink-0 ${
                                                    building ? 'text-sky-400' : 'text-emerald-400'
                                                  }`}
                                                  title={previewIndicatorTitle(preview)}
                                                  data-testid={`session-preview-pill-${session.id}`}
                                                >
                                                  <MonitorPlay
                                                    size={10}
                                                    className={building ? 'animate-pulse' : ''}
                                                  />
                                                </span>
                                              );
                                            })()}
                                            {isSessionPinned(session) && (
                                              <Pin
                                                size={10}
                                                className="flex-shrink-0 text-gray-500"
                                                aria-label="Pinned"
                                                data-testid={`session-pinned-icon-${session.id}`}
                                              />
                                            )}
                                            {runsOnLabel(session) && (
                                              <span
                                                className={`flex items-center flex-shrink-0 ${
                                                  session.runner_online === false
                                                    ? 'text-gray-600'
                                                    : 'text-sky-400'
                                                }`}
                                                title={
                                                  desktopRunOfflineReason(session) ??
                                                  runsOnLabel(session) ??
                                                  undefined
                                                }
                                                aria-label={runsOnLabel(session) ?? undefined}
                                                data-testid={`session-runs-on-${session.id}`}
                                              >
                                                <Laptop size={10} />
                                              </span>
                                            )}
                                            <span className="truncate">{session.name}</span>
                                            {session.advisor_count > 0 && (
                                              <span
                                                className="flex-shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-indigo-900/50 text-indigo-300 border border-indigo-800/50"
                                                title={`${session.advisor_count} advisor${session.advisor_count !== 1 ? 's' : ''}`}
                                              >
                                                +{session.advisor_count}
                                              </span>
                                            )}
                                          </button>
                                        </>
                                      )}
                                      {deletingSessionIds.has(session.id) ? (
                                        <span className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-500 text-xs animate-spin pointer-events-none">
                                          ⟳
                                        </span>
                                      ) : hoveredSession === session.id && !isEditing ? (
                                        <div className="absolute right-1 top-1/2 -translate-y-1/2 z-10 flex items-center rounded bg-gray-800">
                                          {onCreateSessionFolder && onMoveSessionToFolder && (
                                            <button
                                              type="button"
                                              onClick={(e: any) => {
                                                e.stopPropagation();
                                                setFolderMenuSessionId((cur) =>
                                                  cur === session.id ? null : session.id,
                                                );
                                              }}
                                              className="p-1.5 text-gray-600 hover:text-gray-200 rounded hover:bg-gray-700/80"
                                              title="Move to folder"
                                              aria-haspopup="menu"
                                              data-testid={`session-folder-move-${session.id}`}
                                            >
                                              <FolderInput size={11} />
                                            </button>
                                          )}
                                          {onTogglePinSession && (
                                            <button
                                              type="button"
                                              onClick={(e: any) => {
                                                e.stopPropagation();
                                                onTogglePinSession(
                                                  session.id,
                                                  !isSessionPinned(session),
                                                );
                                              }}
                                              className="p-1.5 text-gray-600 hover:text-gray-200 rounded hover:bg-gray-700/80"
                                              title={
                                                isSessionPinned(session)
                                                  ? 'Unpin session'
                                                  : 'Pin session to top'
                                              }
                                              data-testid={`session-pin-toggle-${session.id}`}
                                            >
                                              {isSessionPinned(session) ? (
                                                <PinOff size={11} />
                                              ) : (
                                                <Pin size={11} />
                                              )}
                                            </button>
                                          )}
                                          <button
                                            type="button"
                                            onClick={(e: any) => {
                                              e.stopPropagation();
                                              onDeleteSession(session.id);
                                            }}
                                            className="p-1.5 text-gray-600 hover:text-red-400 text-xs rounded hover:bg-gray-700/80"
                                            title="Delete session"
                                          >
                                            ✕
                                          </button>
                                        </div>
                                      ) : null}
                                      {folderMenuSessionId === session.id &&
                                        onMoveSessionToFolder && (
                                          <MoveToFolderMenu
                                            sessionId={session.id}
                                            folders={folderListing?.folders ?? []}
                                            currentFolderId={
                                              folderListing?.assignments[session.id] ?? null
                                            }
                                            onClose={() => setFolderMenuSessionId(null)}
                                            onMove={(folderId) => {
                                              setFolderMenuSessionId(null);
                                              onMoveSessionToFolder(agent.id, session.id, folderId);
                                            }}
                                            onCreateAndMove={async (name) => {
                                              setFolderMenuSessionId(null);
                                              const folder: SessionFolderWire | null =
                                                await onCreateSessionFolder?.(agent.id, name);
                                              if (folder) {
                                                onMoveSessionToFolder(
                                                  agent.id,
                                                  session.id,
                                                  folder.id,
                                                );
                                              }
                                            }}
                                          />
                                        )}
                                    </div>
                                  );
                                };
                                return (
                                  <div className="ml-5 mb-2" data-testid="agent-sessions-list">
                                    {folderGroups.map((group) => (
                                      <SessionFolderGroup
                                        key={group.folder.id}
                                        folder={group.folder}
                                        count={group.sessions.length}
                                        collapsed={!!collapsedFolders[group.folder.id]}
                                        onToggle={() =>
                                          setCollapsedFolders((prev) => ({
                                            ...prev,
                                            [group.folder.id]: !prev[group.folder.id],
                                          }))
                                        }
                                        onRename={(name) =>
                                          onRenameSessionFolder?.(agent.id, group.folder.id, name)
                                        }
                                        onDelete={() =>
                                          onDeleteSessionFolder?.(agent.id, group.folder.id)
                                        }
                                      >
                                        {group.sessions.map(renderSessionRow)}
                                      </SessionFolderGroup>
                                    ))}
                                    {grouped.unfiled.map(renderSessionRow)}
                                    {!agentCollapsed && (
                                      <>
                                        <div
                                          className="flex items-center gap-0.5 mt-1 pl-1"
                                          data-testid={`session-actions-${agent.id}`}
                                        >
                                          <Tooltip label="New session">
                                            <button
                                              type="button"
                                              onClick={() => create(agent.id)}
                                              aria-label="New session"
                                              className={`${SESSION_ACTION_BTN} hover:text-gray-300`}
                                              data-testid={`session-new-${agent.id}`}
                                            >
                                              <MessageSquarePlus size={14} />
                                            </button>
                                          </Tooltip>
                                          {/* Fixed-width slot so an optional
                                              desktop-only action does not shift
                                              the row when it appears. */}
                                          <span
                                            className="inline-flex w-6 h-6 items-center justify-center"
                                            data-testid={`session-action-slot-${agent.id}`}
                                          >
                                            {first && renderLocalSessionAction?.(agent.id, project)}
                                          </span>
                                          {first &&
                                            onCreateSessionFolder &&
                                            (creatingFolderAgentId === agent.id ? (
                                              <FolderNameInput
                                                testId={`session-folder-new-input-${agent.id}`}
                                                onCommit={(name) => {
                                                  setCreatingFolderAgentId(null);
                                                  void onCreateSessionFolder(agent.id, name);
                                                }}
                                                onCancel={() => setCreatingFolderAgentId(null)}
                                              />
                                            ) : (
                                              <Tooltip label="New folder">
                                                <button
                                                  type="button"
                                                  onClick={() => setCreatingFolderAgentId(agent.id)}
                                                  aria-label="New folder"
                                                  className={`${SESSION_ACTION_BTN} hover:text-gray-300`}
                                                  data-testid={`session-folder-new-${agent.id}`}
                                                >
                                                  <FolderPlus size={14} />
                                                </button>
                                              </Tooltip>
                                            ))}
                                          {first && allAgentSessions.length > 0 && (
                                            <div className="ml-auto flex items-center gap-0.5 pr-1">
                                              {/* Clears sessions whose work has
                                                  merged; users call that state
                                                  "pushed". */}
                                              <Tooltip label="Clear pushed sessions">
                                                <button
                                                  type="button"
                                                  onClick={() => {
                                                    setConfirmAgentId(agent.id);
                                                    setConfirmAction('clear-merged');
                                                  }}
                                                  disabled={!!deletingBulk}
                                                  aria-label="Clear pushed sessions"
                                                  className={`${SESSION_ACTION_BTN} hover:text-amber-400`}
                                                  data-testid={`session-clear-pushed-${agent.id}`}
                                                >
                                                  {deletingBulk === 'merged' ? (
                                                    <Loader2 size={14} className="animate-spin" />
                                                  ) : (
                                                    <CheckCheck size={14} />
                                                  )}
                                                </button>
                                              </Tooltip>
                                              <Tooltip label="Clear all sessions">
                                                <button
                                                  type="button"
                                                  onClick={() => {
                                                    setConfirmAgentId(agent.id);
                                                    setConfirmAction('clear-all');
                                                  }}
                                                  disabled={!!deletingBulk}
                                                  aria-label="Clear all sessions"
                                                  className={`${SESSION_ACTION_BTN} hover:text-red-400`}
                                                  data-testid={`session-clear-all-${agent.id}`}
                                                >
                                                  {deletingBulk === 'all' ? (
                                                    <Loader2 size={14} className="animate-spin" />
                                                  ) : (
                                                    <Trash2 size={14} />
                                                  )}
                                                </button>
                                              </Tooltip>
                                            </div>
                                          )}
                                        </div>
                                        {first && renderLocalSessionFeedback?.(agent.id)}
                                        {/* Archived (soft-deleted) sessions —
                                            recovery window is 24 hours, server
                                            enforces the cut-off. Collapsed by
                                            default to keep the sidebar quiet
                                            when nothing is pending recovery. */}
                                        {agentArchived.length > 0 && (
                                          <div
                                            className="mt-2 border-t border-gray-800/50 pt-1"
                                            data-testid="archived-sessions-section"
                                          >
                                            <button
                                              onClick={() => setArchivedExpanded((v: any) => !v)}
                                              className="w-full text-left px-2 py-1 flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-gray-600 hover:text-gray-400 transition-colors"
                                            >
                                              <Archive size={10} />
                                              <span className="flex-1">
                                                Archived ({agentArchived.length})
                                              </span>
                                              <span className="text-gray-600">
                                                {archivedExpanded ? '▾' : '▸'}
                                              </span>
                                            </button>
                                            {archivedExpanded && (
                                              <div data-testid="archived-sessions-list">
                                                {agentArchived.map((a: any) => {
                                                  const purge = daysUntilPurge(a.deleted_at);
                                                  // App.jsx always passes a Set; optional chaining
                                                  // tolerates a stale consumer that forgot the prop.
                                                  const isRestoring = restoringSessionIds.has(a.id);
                                                  const urgent = purge && purge.daysLeft <= 1;
                                                  return (
                                                    <div
                                                      key={a.id}
                                                      className="group flex items-center rounded-md mb-0.5 px-2 py-1 text-xs text-gray-500 hover:bg-gray-800/40"
                                                    >
                                                      <div className="flex-1 min-w-0">
                                                        <div className="truncate">{a.name}</div>
                                                        {purge && (
                                                          <div
                                                            className={`text-[10px] ${
                                                              urgent
                                                                ? 'text-amber-400'
                                                                : 'text-gray-600'
                                                            }`}
                                                          >
                                                            {purge.label}
                                                          </div>
                                                        )}
                                                      </div>
                                                      <button
                                                        onClick={() =>
                                                          onRestoreSession && onRestoreSession(a.id)
                                                        }
                                                        disabled={isRestoring}
                                                        className="ml-2 flex items-center gap-1 text-[10px] text-gray-500 hover:text-emerald-400 px-1.5 py-0.5 rounded transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                                                        title="Restore session"
                                                      >
                                                        {isRestoring ? (
                                                          <span className="animate-spin inline-block">
                                                            ⟳
                                                          </span>
                                                        ) : (
                                                          <RotateCcw size={11} />
                                                        )}
                                                        Restore
                                                      </button>
                                                    </div>
                                                  );
                                                })}
                                              </div>
                                            )}
                                          </div>
                                        )}
                                        {/* Confirmation dialog — scoped to the agent the
                                            action was triggered on. The confirm state is
                                            global, so without the `confirmAgentId === agent.id`
                                            guard the dialog would also render under any OTHER
                                            expanded agent and could clear the wrong agent's
                                            sessions. */}
                                        {first && confirmAction && confirmAgentId === agent.id && (
                                          <div className="mx-1 mt-1 p-2 bg-gray-800 border border-gray-700 rounded-lg">
                                            <p className="text-xs text-gray-300 mb-2">
                                              {confirmAction === 'clear-all'
                                                ? `Delete all ${allAgentSessions.length} session${allAgentSessions.length !== 1 ? 's' : ''}? This applies to this agent across all run locations and cannot be undone.`
                                                : `Delete all sessions with pushed changes? This applies to this agent across all run locations. Sessions in any other state will be kept.`}
                                            </p>
                                            <div className="flex gap-2 justify-end">
                                              <button
                                                onClick={() => setConfirmAction(null)}
                                                className="text-xs px-2 py-1 text-gray-400 hover:text-gray-200 transition-colors"
                                              >
                                                Cancel
                                              </button>
                                              <button
                                                onClick={async () => {
                                                  const targetAgentId = confirmAgentId || agent.id;
                                                  if (confirmAction === 'clear-all') {
                                                    await onClearAllSessions(targetAgentId);
                                                  } else {
                                                    await onClearMergedSessions(targetAgentId);
                                                  }
                                                  setConfirmAction(null);
                                                  setConfirmAgentId(null);
                                                }}
                                                disabled={!!deletingBulk}
                                                className={`text-xs px-2 py-1 rounded transition-colors disabled:opacity-60 disabled:cursor-not-allowed ${
                                                  confirmAction === 'clear-all'
                                                    ? 'bg-red-600 hover:bg-red-500 text-white'
                                                    : 'bg-amber-600 hover:bg-amber-500 text-white'
                                                }`}
                                              >
                                                {deletingBulk
                                                  ? 'Deleting...'
                                                  : confirmAction === 'clear-all'
                                                    ? 'Delete All'
                                                    : 'Delete Pushed'}
                                              </button>
                                            </div>
                                          </div>
                                        )}
                                      </>
                                    )}
                                  </div>
                                );
                              })()}
                          </div>
                        );
                      };

                      return (
                        <ProjectSessionSections
                          key={`${getServerBase()}:${collapseAccountKey}:${project.id}:${project.remoteLink?.hubUrl || ''}:${project.remoteLink?.projectId || ''}`}
                          project={project}
                          scopeKey={`${getServerBase()}:${collapseAccountKey}`}
                          refreshKey={kanbanRefreshKey}
                          sessions={visibleAgents.flatMap((agent: any) => [
                            ...sessionsForAgent(agent.id),
                            ...archivedForAgent(agent.id),
                          ])}
                          agentId={
                            (
                              visibleAgents.find((a: any) => a.id === activeAgentId) ||
                              visibleAgents.find((a: any) => a.role === 'dev') ||
                              visibleAgents[0]
                            )?.id
                          }
                          onNewSession={onNewSession}
                          onNavigate={onNavigate}
                        >
                          {(section, first, create) =>
                            visibleAgents.map((agent: any) =>
                              renderAgent(agent, section, first, create),
                            )
                          }
                        </ProjectSessionSections>
                      );
                    })()}
                  </div>
                )}

                {/* When the project is collapsed we still surface any actionable
                    sessions (running / PR-ready) belonging to the active agent in
                    this project, so users never miss a running task or a PR that's
                    ready for review behind the project chevron. */}
                {isCollapsed &&
                  canCollapse &&
                  isActiveProject &&
                  (() => {
                    const actionableSessions = hubSidebarSessions(sessions || []).filter(
                      isSessionActionable,
                    );
                    if (actionableSessions.length === 0) return null;
                    return (
                      <div
                        className="ml-3 mt-0.5 mb-1 pl-2 border-l border-gray-800/60"
                        data-testid="project-collapsed-actionable"
                      >
                        {actionableSessions.map((session: any) => {
                          const sessionState = deriveSessionState(session, {
                            activeTaskSessionIds,
                            finalizeStatusBySession,
                            needsInputBySession,
                            backgroundShellsBySession,
                          });
                          const prReady = changesReadyBySession[session.id];
                          const resolvePrHref =
                            prReady && isResolvePrSessionTitle(session.name)
                              ? inferPrUrlFromSessionTitle(session.name, project.githubRepo, {
                                  gitHost: project.gitHost,
                                  projectId: project.id,
                                })
                              : null;
                          return (
                            <button
                              type="button"
                              key={session.id}
                              onClick={() =>
                                focusSession(session.agent_id || activeAgentId, session.id)
                              }
                              className={`w-full text-left px-2 py-1 rounded-md mb-0.5 flex items-center gap-1.5 text-xs transition-colors cursor-pointer ${
                                activeSessionId === session.id
                                  ? 'bg-gray-800 text-white'
                                  : 'text-gray-500 hover:bg-gray-800/50 hover:text-gray-300'
                              }`}
                              title={session.name}
                            >
                              <SessionStateIcon
                                state={sessionState}
                                size={12}
                                testId={`session-state-icon-${session.id}`}
                                pollerNextRunAt={session.poller_next_run_at}
                                label={
                                  sessionState === 'needs_input'
                                    ? needsInputLabel(
                                        sessionNeedsInputKind(session, { needsInputBySession }),
                                      )
                                    : undefined
                                }
                              />
                              {resolvePrHref && (
                                <span
                                  className="flex items-center text-sky-400 flex-shrink-0"
                                  title="Existing PR — open session for the PR link"
                                  aria-hidden
                                >
                                  <ExternalLink size={11} />
                                </span>
                              )}
                              <span className="truncate">{session.name}</span>
                            </button>
                          );
                        })}
                      </div>
                    );
                  })()}
              </div>
            );
          })}

          {/* End-of-list drop zone — gives users a target for "move to the
              bottom." Insert-before semantics on the project rows above
              mean dropping on the last row puts the dragged project at
              second-to-last, never last. This sentinel closes that gap.
              Rendered only mid-drag so it doesn't take up sidebar real
              estate the rest of the time. */}
          {onReorderProjects && draggedProjectId && (
            <div
              data-testid="sidebar-project-drop-zone-end"
              className={`h-3 mx-2 mt-1 rounded-sm transition-colors ${
                dragOverProjectId === '__end__'
                  ? 'border-t-2 border-emerald-500 bg-emerald-500/10'
                  : 'border-t-2 border-transparent'
              }`}
              onDragOver={(e: any) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                if (dragOverProjectId !== '__end__') setDragOverProjectId('__end__');
              }}
              onDragLeave={(e: any) => {
                if (e.currentTarget.contains(e.relatedTarget)) return;
                if (dragOverProjectId === '__end__') setDragOverProjectId(null);
              }}
              onDrop={(e: any) => {
                e.preventDefault();
                const sourceId = e.dataTransfer.getData('text/plain') || draggedProjectId;
                if (sourceId) {
                  const ids = projects.map((p: any) => p.id).filter((id: any) => id !== sourceId);
                  ids.push(sourceId);
                  onReorderProjects(ids);
                }
                setDraggedProjectId(null);
                setDragOverProjectId(null);
              }}
            />
          )}
        </div>
      </div>

      {codeFiles && (
        <>
          <div
            {...filesSplit.separator}
            className="h-1 shrink-0 cursor-row-resize touch-none border-t border-gh-borderMuted hover:bg-gh-accent focus-visible:bg-gh-accent"
          />
          <div
            ref={filesSplit.files}
            className="flex min-h-0 flex-col"
            style={{ flex: `${100 - filesSplit.split} 1 0` }}
          >
            <FilesTree api={codeFiles.api} session={codeFiles.session} />
          </div>
        </>
      )}
      {/* Bottom nav */}
      <div data-testid="sidebar-footer" className="border-t border-gray-800 p-3 space-y-1">
        {showAiSignInGuide && <AiSignInHint target="Settings" onDismiss={onDismissAiSignInGuide} />}
        {!showAiSignInGuide && desktopUpdateHintVersion && (
          <DesktopUpdateHint
            target="Settings"
            version={desktopUpdateHintVersion}
            onDismiss={onDismissDesktopUpdateHint}
          />
        )}
        {onOpenFolder && (
          <button
            type="button"
            data-testid="sidebar-open-folder-cta"
            onClick={onOpenFolder}
            className={FOOTER_LINK_CLASS}
          >
            <FolderOpen size={16} className="shrink-0" aria-hidden />
            <span>Add Project</span>
          </button>
        )}
        {onOpenProject && (
          <button
            type="button"
            data-testid="sidebar-new-project-cta"
            onClick={onOpenProject}
            className={FOOTER_LINK_CLASS}
          >
            <Plus size={16} className="shrink-0" aria-hidden />
            <span>New Project</span>
          </button>
        )}
        {onImportProject && (
          <button
            type="button"
            data-testid="sidebar-import-project-cta"
            onClick={onImportProject}
            className={FOOTER_LINK_CLASS}
          >
            <FolderInput size={16} className="shrink-0" aria-hidden />
            <span>Import existing project</span>
          </button>
        )}
        <button
          onClick={() => onNavigate('settings')}
          className={`w-full text-left px-3 py-3 md:py-2 rounded-lg flex items-center gap-2 text-sm transition-colors min-h-[44px] ${
            currentView === 'settings'
              ? 'bg-gray-800 text-white'
              : 'text-gray-400 hover:bg-gray-800/50 hover:text-gray-200'
          }`}
        >
          <span className="flex items-center gap-2">
            <Settings size={16} />
            <span>Settings</span>
          </span>
        </button>
        {/* Version display.
            In a browser, the React bundle is served by the same Hub that
            answers /api/health — client and server versions are always
            identical, so showing both is noise. Render ONLY the server
            version there. In Electron, the desktop binary version can
            drift from the server it's connected to, so we keep the
            client-primary line plus a mismatch warning chip. */}
        {isElectron() ? (
          <div className="px-3 pt-2 text-xs text-gray-500 flex flex-col gap-0.5">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => onNavigate('releases')}
                className="hover:text-gray-300 transition-colors underline-offset-2 hover:underline"
                title="What's new in Agent Hub"
              >
                v{clientVersion}
              </button>
              {footerServerVersion && footerServerVersion !== clientVersion && (
                <span
                  className="inline-flex items-center gap-1 text-amber-400"
                  title={`Client v${clientVersion} · Server v${footerServerVersion}`}
                >
                  <AlertTriangle size={12} />
                  <span>server v{footerServerVersion}</span>
                </span>
              )}
            </div>
            {(clientGitHash || footerServerGitHash) && (
              <div
                className="flex items-center gap-1.5 text-[10px] text-gray-600 font-mono"
                title={
                  footerServerGitHash && clientGitHash && footerServerGitHash !== clientGitHash
                    ? `Client ${clientGitHash} · Server ${footerServerGitHash} (mismatch — rebuild/redeploy)`
                    : `Build ${clientGitHash || footerServerGitHash}`
                }
              >
                <span>{clientGitHash || '—'}</span>
                {footerServerGitHash && clientGitHash && footerServerGitHash !== clientGitHash && (
                  <span className="inline-flex items-center gap-1 text-amber-400">
                    <AlertTriangle size={10} />
                    <span>server {footerServerGitHash}</span>
                  </span>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="px-3 pt-2 text-xs text-gray-500 flex flex-col gap-0.5">
            {footerServerVersion && (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => onNavigate('releases')}
                  className="hover:text-gray-300 transition-colors underline-offset-2 hover:underline"
                  title="What's new in Agent Hub"
                >
                  v{footerServerVersion}
                </button>
              </div>
            )}
            {footerServerGitHash && (
              <div
                className="text-[10px] text-gray-600 font-mono"
                title={`Build ${footerServerGitHash}`}
              >
                {footerServerGitHash}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

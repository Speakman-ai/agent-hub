import ChangesSidebar from './codeview/ChangesTree';
import ProjectSessionSections, { type AgentRunSections } from './ProjectSessionSections';
import {
  pairLinkedAgents,
  sectionRowsFor,
  type SessionRunSection,
} from '@shared/utils/sessionRunSections';
import {
  hubRowForLocalAgent,
  isLinkedDesktopProject,
  pairedLocalAgentId,
} from '../utils/linkedAgents';
import type { SidebarContent } from '../utils/sidebarContent';
import AiSignInHint from './AiSignInHint';
import DesktopUpdateHint from './DesktopUpdateHint';
import { useState, useEffect, useMemo, useRef } from 'react';
import {
  Trash2,
  GitFork,
  Radio,
  ExternalLink,
  AlertTriangle,
  BarChart3,
  BellRing,
  CalendarDays,
  ListTodo,
  Mail,
  Archive,
  RotateCcw,
  Loader2,
  Bot,
  MonitorPlay,
  PanelLeftClose,
  MessagesSquare,
  MessageCircle,
  FolderInput,
  Pin,
  PinOff,
  MessageSquarePlus,
  FolderPlus,
  CheckCheck,
  Laptop,
  Target,
} from 'lucide-react';
import { isSessionPinned, pinnedSessionsFirst } from '@shared/utils/sessionPins';
import { isEpicModeSession } from '@shared/utils/epicPlanning';
import {
  groupSessionsByFolder,
  type SessionFolderListingWire,
  type SessionFolderWire,
} from '@shared/utils/sessionFolders';
import { FolderNameInput, MoveToFolderMenu, SessionFolderGroup } from './SessionFolderControls';
import { formatUnreadCount } from '../utils/googleChatPush';
import { getServerBase } from '../utils/connection';
import { useClientBuildVersion } from '../hooks/useClientBuildVersion';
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
import SidebarProjectPages, { type SidebarProjectPagesModel } from './SidebarProjectPages';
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
import { currentCollapsedProjectsKey } from '../utils/sidebarProjectCollapse';
import { api } from '../utils/api';
import { useRequestScope } from '../utils/requestScope';
import { rosterAgents, type OrganizationAgent } from '@shared/utils/organization-agents';
import { hubPaneFromLegacyView, parseHubPane, type HubWorkspacePane } from '@shared/utils/hub';
import type { OrganizationChatTarget } from './OrganizationAgentsPanel';
import { hubSidebarSessions } from '../utils/shellMode';
import { desktopRunOfflineReason, runsOnLabel } from '@shared/utils/desktopRunSession';
import { isLocalLinkedSession, LOCAL_LINKED_SESSION_TOOLTIP } from '../utils/sessionDerivedState';
import { isDesktopLocalUi } from '../utils/codeMode';

const SESSION_ACTION_BTN =
  'inline-flex w-6 h-6 items-center justify-center rounded text-gray-600 hover:bg-gray-800/60 transition-colors disabled:opacity-40 disabled:cursor-not-allowed';

export default function Sidebar({
  /** When true, shows a loading overlay on the nav body (org switcher stays usable). */
  isLoading = false,
  /** What the body shows; follows the top bar's Chat | Code | Board | Epics switch. */
  content = 'sessions' as SidebarContent,
  /** The top bar project's pages (QA, Notes, Wiki, …), listed in the sessions sidebar. */
  projectPages = null as SidebarProjectPagesModel | null,
  /** Desktop Code view: the editor bridge's Changes, Commits and All files. */
  codeFiles = null,
  /** Web Code view: the diff viewer renders its Changes rail into this element. */
  codeRailRef,
  projects = [],
  agents: _agents,
  activeAgentId,
  selectedProjectId,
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
  /**
   * Open the in-app PR detail view: `(projectId, prNumber) => void`. Used for
   * Agent Hub-native PR links, which are client routes rather than external
   * pages.
   */
  onOpenPrDetail,
  workflowBadgeByProject = {},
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
  /** The app top bar draws the connection status, bell and bug report, so the header row is skipped. */
  statusInTopBar = false,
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
  const [hoveredSession, setHoveredSession] = useState<any>(null);
  const [folderMenuSessionId, setFolderMenuSessionId] = useState<string | null>(null);
  const [creatingFolderAgentId, setCreatingFolderAgentId] = useState<string | null>(null);
  const [collapsedFolders, setCollapsedFolders] = useState<Record<string, boolean>>(
    readCollapsedSessionFolders,
  );
  useEffect(() => {
    writeCollapsedSessionFolders(collapsedFolders);
  }, [collapsedFolders]);
  /** Which account the sidebar's per-project data belongs to. */
  const collapseAccountKey = currentCollapsedProjectsKey();
  const [collapsedAgents, setCollapsedAgents] = useState<Record<string, any>>({});
  /** Agent rows whose session list is expanded in the sidebar (independent of the open chat). */
  const [expandedAgents, setExpandedAgents] = useState<Record<string, any>>({});
  // Every expanded row loads what it shows: its folders, and in a linked
  // desktop project the sessions of both agents it holds and the local
  // agent's folders. Both
  // loaders skip what they already have, so this runs on any expansion
  // (chevron or automatic) and when the project's agents arrive.
  useEffect(() => {
    for (const [agentId, open] of Object.entries(expandedAgents)) {
      if (!open) continue;
      onLoadSessionFolders?.(agentId);
      const local = pairedLocalAgentId(projects, agentId);
      if (!local) continue;
      // A merged row can open because its local agent became active, so load
      // both of its agents here rather than relying on the chevron.
      onExpandAgent?.(agentId);
      onExpandAgent?.(local);
      onLoadSessionFolders?.(local);
    }
  }, [expandedAgents, onLoadSessionFolders, onExpandAgent, projects]);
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
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  const [editingSessionId, setEditingSessionId] = useState<any>(null);
  const [editingSessionName, setEditingSessionName] = useState('');
  const [confirmAction, setConfirmAction] = useState<any>(null); // 'clear-all' | 'clear-merged' | null
  const [confirmAgentId, setConfirmAgentId] = useState<any>(null);
  const [serverVersion, setServerVersion] = useState<any>(null);
  const [serverGitHash, setServerGitHash] = useState<any>(null);
  const renameSavedRef = useRef(false);
  // The row the active agent shows in: a linked project's local agent sits in
  // its Hub agent's row. Keyed on the resolved row, so the row opens once when
  // the agent changes or when projects arrive and pair it, and a row the
  // person collapsed stays collapsed otherwise.
  const activeRowId = activeAgentId
    ? (hubRowForLocalAgent(projects, activeAgentId) ?? activeAgentId)
    : null;
  useEffect(() => {
    if (!activeRowId) return;
    setExpandedAgents((prev: any) => (prev[activeRowId] ? prev : { ...prev, [activeRowId]: true }));
  }, [activeRowId]);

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

  const isRecent = (dateStr: any) => {
    if (!dateStr) return false;
    const d = dateStr.includes('T') ? new Date(dateStr) : new Date(dateStr + 'Z');
    return Date.now() - d.getTime() < 30 * 60 * 1000;
  };

  // Find which project the active agent belongs to
  const activeProject = projects.find((p: any) =>
    p.agents.some((a: any) => a.id === activeAgentId),
  );
  // The project picked in the top bar's switcher; the sidebar shows only it.
  const sidebarProject =
    projects.find((p: any) => p.id === selectedProjectId) ??
    activeProject ??
    projects.find((p: any) => p.agents?.some((a: any) => a.active !== false)) ??
    null;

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

  const isKanbanView = content === 'board' && Boolean(kanbanProjectId);
  const kanbanProject = isKanbanView ? projects.find((p: any) => p.id === kanbanProjectId) : null;

  return (
    <div className="sidebar-container bg-gray-900 border-r border-gray-800 flex flex-col h-full electron-no-drag">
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
        {!statusInTopBar && (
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
        )}
      </div>

      {content === 'board' && (
        <div
          className="sidebar-scroll flex-1 overflow-y-auto min-h-0 relative overscroll-y-contain p-3"
          data-testid="sidebar-board-panel"
        >
          {isKanbanView &&
          kanbanProjectId &&
          onKanbanSearchChange &&
          onKanbanSelectedEpicIdsChange ? (
            <div data-testid="kanban-sidebar-filters-anchor">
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
        </div>
      )}
      {content === 'code-changes' &&
        (codeFiles ? (
          <div className="flex min-h-0 flex-1 flex-col" data-testid="sidebar-code-changes">
            <ChangesSidebar
              api={codeFiles.api}
              session={codeFiles.session}
              reloadToken={codeFiles.reloadToken}
              baseHint={codeFiles.baseHint}
            />
          </div>
        ) : codeRailRef ? (
          <div
            ref={codeRailRef}
            className="flex min-h-0 flex-1 flex-col bg-gh-subtle text-gh-fg"
            data-testid="sidebar-code-rail"
          />
        ) : (
          <p className="flex-1 px-4 py-3 text-xs text-gray-500" data-testid="sidebar-code-changes">
            This session&apos;s changes are not available here.
          </p>
        ))}
      {content === 'empty' && <div className="flex-1" data-testid="sidebar-empty" />}
      {content === 'code-pick' && (
        <p className="flex-1 px-4 py-3 text-xs text-gray-500" data-testid="sidebar-code-pick">
          Pick a session from the top bar to see its changes.
        </p>
      )}
      {content === 'hub' && (
        <div
          className="sidebar-scroll flex-1 overflow-y-auto min-h-0 relative overscroll-y-contain"
          data-testid="sidebar-hub-panel"
        >
          <div className="p-3">
            <div
              data-testid="sidebar-home-heading"
              className="px-2 pb-1 text-[11px] font-semibold uppercase tracking-wide text-gray-500"
            >
              Hub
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
          </div>
        </div>
      )}
      {/* Work for the selected organization and project. */}
      {content === 'sessions' && (
        <div className="sidebar-scroll flex-1 overflow-y-auto min-h-0 relative overscroll-y-contain">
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
              Agents
            </div>
            {(() => {
              // The top bar's project switcher picks the project; the sidebar
              // lists that project's agents only.
              const project = sidebarProject;
              if (!project) return null;
              const activeAgents = project.agents.filter((a: any) => a.active !== false);
              if (activeAgents.length === 0) return null;
              return (
                <div
                  key={project.id}
                  className="mb-1 flex flex-col"
                  data-testid={`sidebar-project-row-${project.id}`}
                >
                  <div data-testid={`sidebar-project-agents-${project.id}`}>
                    {(() => {
                      // Reviewer, Skill Builder, and QA agents live on their own pages.
                      const visibleAgents = activeAgents.filter(
                        (a: any) => !isSidebarHiddenAgent(a),
                      );
                      const renderAgent = (agent: any, run: AgentRunSections) => {
                        const isExpanded = !!expandedAgents[agent.id];
                        const allAgentSessions = sessionsForAgent(agent.id);
                        // The Local section of a linked project's Hub agent lists the
                        // matching local agent's sessions.
                        const localSectionAgentId = run.sections.find((s) => s.key === 'local')
                          ?.createOptions.agentId;
                        const localSectionSessions = localSectionAgentId
                          ? sessionsForAgent(localSectionAgentId)
                          : [];
                        // The row stands for both agents: highlight, counts and bulk
                        // clears cover the local agent's sessions too.
                        const isActive =
                          activeAgentId === agent.id ||
                          (!!localSectionAgentId && activeAgentId === localSectionAgentId);
                        // A runner copy shares its Hub session's id; count each session once.
                        const rowSessions = [
                          ...allAgentSessions,
                          ...localSectionSessions.filter(
                            (s: any) => !allAgentSessions.some((h: any) => h.id === s.id),
                          ),
                        ];
                        const agentArchived = [
                          ...archivedForAgent(agent.id),
                          ...(localSectionAgentId ? archivedForAgent(localSectionAgentId) : []),
                        ];
                        // Who owns a section's sessions: the local agent for Local.
                        const sectionOwner = (section: SessionRunSection) =>
                          section.key === 'local' && localSectionAgentId
                            ? localSectionAgentId
                            : agent.id;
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
                                const sectionSessions = (section: SessionRunSection) =>
                                  sectionRowsFor<any>({
                                    section,
                                    hubRows: allAgentSessions,
                                    // A Local section with no paired local agent holds
                                    // this agent's own sessions.
                                    localRows: localSectionAgentId
                                      ? localSectionSessions
                                      : allAgentSessions,
                                  }).filter((s: any) => !agentCollapsed || isSessionActionable(s));
                                const sectionHasContent = (section: SessionRunSection) =>
                                  sectionSessions(section).length > 0;
                                if (agentCollapsed && !run.sections.some(sectionHasContent)) {
                                  return null;
                                }
                                const foldersOf = (
                                  owner: string,
                                ): SessionFolderListingWire | undefined =>
                                  onCreateSessionFolder
                                    ? sessionFoldersByAgentId[owner]
                                    : undefined;
                                const sessionRowRenderer = (
                                  owner: string,
                                  folderListing: SessionFolderListingWire | undefined,
                                ) =>
                                  function renderSessionRow(session: any) {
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
                                              onClick={() => focusSession(owner, session.id)}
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
                                              {isLocalLinkedSession(
                                                { agent_id: owner, ...session },
                                                project,
                                                isDesktopLocalUi(),
                                              ) && (
                                                <span
                                                  className="flex-shrink-0 rounded bg-emerald-900/60 px-1 text-[9px] font-medium uppercase tracking-wide text-emerald-300"
                                                  title={LOCAL_LINKED_SESSION_TOOLTIP}
                                                  aria-label="Local session"
                                                  data-testid={`session-local-badge-${session.id}`}
                                                >
                                                  Local
                                                </span>
                                              )}
                                              {isEpicModeSession(session) && (
                                                <span
                                                  className="flex items-center flex-shrink-0 text-violet-400"
                                                  title="Epic mode"
                                                  aria-label="Epic mode"
                                                  data-testid={`session-epic-icon-${session.id}`}
                                                >
                                                  <Target size={10} />
                                                </span>
                                              )}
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
                                                onMoveSessionToFolder(owner, session.id, folderId);
                                              }}
                                              onCreateAndMove={async (name) => {
                                                setFolderMenuSessionId(null);
                                                const folder: SessionFolderWire | null =
                                                  await onCreateSessionFolder?.(owner, name);
                                                if (folder) {
                                                  onMoveSessionToFolder(
                                                    owner,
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
                                    {run.render(
                                      (section) => {
                                        const owner = sectionOwner(section);
                                        const folderListing = foldersOf(owner);
                                        const renderSessionRow = sessionRowRenderer(
                                          owner,
                                          folderListing,
                                        );
                                        const grouped = groupSessionsByFolder(
                                          sectionSessions(section) as any[],
                                          folderListing,
                                        );
                                        // A folder shows where its sessions run; an
                                        // empty one only under its owner's first place.
                                        const firstOfOwner =
                                          section ===
                                          run.sections.find((s) => sectionOwner(s) === owner);
                                        const folderGroups = grouped.folders.filter(
                                          (g) =>
                                            g.sessions.length > 0 ||
                                            (!agentCollapsed && firstOfOwner),
                                        );
                                        return (
                                          <>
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
                                                  onRenameSessionFolder?.(
                                                    owner,
                                                    group.folder.id,
                                                    name,
                                                  )
                                                }
                                                onDelete={() =>
                                                  onDeleteSessionFolder?.(owner, group.folder.id)
                                                }
                                              >
                                                {group.sessions.map(renderSessionRow)}
                                              </SessionFolderGroup>
                                            ))}
                                            {grouped.unfiled.map(renderSessionRow)}
                                          </>
                                        );
                                      },
                                      agentCollapsed ? sectionHasContent : undefined,
                                    )}
                                    {!agentCollapsed && (
                                      <>
                                        <div
                                          className="flex items-center gap-0.5 mt-1 pl-1"
                                          data-testid={`session-actions-${agent.id}`}
                                        >
                                          <Tooltip label="New session">
                                            <button
                                              type="button"
                                              onClick={run.createDefault}
                                              aria-label="New session"
                                              className={`${SESSION_ACTION_BTN} hover:text-gray-300`}
                                              data-testid={`session-new-${agent.id}`}
                                            >
                                              <MessageSquarePlus size={14} />
                                            </button>
                                          </Tooltip>
                                          {onCreateSessionFolder &&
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
                                          {rowSessions.length > 0 && (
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
                                        {confirmAction && confirmAgentId === agent.id && (
                                          <div className="mx-1 mt-1 p-2 bg-gray-800 border border-gray-700 rounded-lg">
                                            <p className="text-xs text-gray-300 mb-2">
                                              {confirmAction === 'clear-all'
                                                ? `Delete all ${rowSessions.length} session${rowSessions.length !== 1 ? 's' : ''}? This applies to this agent across all run locations and cannot be undone.`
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
                                                  // Each owner is cleared on its own, the local one
                                                  // first: a Hub that is offline must not keep this
                                                  // computer's sessions from being cleared.
                                                  const targets = [
                                                    ...(localSectionAgentId
                                                      ? [
                                                          {
                                                            id: localSectionAgentId,
                                                            label: 'Local',
                                                          },
                                                        ]
                                                      : []),
                                                    {
                                                      id: confirmAgentId || agent.id,
                                                      label: 'Hub',
                                                    },
                                                  ];
                                                  const failed: string[] = [];
                                                  for (const target of targets) {
                                                    try {
                                                      if (confirmAction === 'clear-all') {
                                                        await onClearAllSessions(target.id);
                                                      } else {
                                                        await onClearMergedSessions(target.id);
                                                      }
                                                    } catch (err) {
                                                      if (targets.length === 1) throw err;
                                                      failed.push(
                                                        `${target.label}: ${err instanceof Error ? err.message : 'failed'}`,
                                                      );
                                                    }
                                                  }
                                                  if (failed.length) {
                                                    showToast?.(
                                                      `Some sessions were not deleted. ${failed.join('; ')}`,
                                                      'error',
                                                      6000,
                                                    );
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
                          onNewSession={onNewSession}
                        >
                          {(forAgent) => {
                            const agentSessions = (id: string) => [
                              ...sessionsForAgent(id),
                              ...archivedForAgent(id),
                            ];
                            // A linked project lists its own agents after the Hub's;
                            // each sits in its Hub agent's Local section, so no agent
                            // shows twice.
                            if (!isLinkedDesktopProject(project)) {
                              return visibleAgents.map((agent: any) =>
                                renderAgent(agent, forAgent(agent.id, agentSessions(agent.id))),
                              );
                            }
                            return pairLinkedAgents(visibleAgents).map(({ agent, localAgent }) =>
                              renderAgent(
                                agent,
                                forAgent(agent.id, agentSessions(agent.id), {
                                  localOnly: !!agent.local,
                                  localAgent: localAgent
                                    ? {
                                        agentId: localAgent.id,
                                        sessions: agentSessions(localAgent.id),
                                      }
                                    : null,
                                }),
                              ),
                            );
                          }}
                        </ProjectSessionSections>
                      );
                    })()}
                  </div>
                </div>
              );
            })()}
            {projectPages && projectPages.groups.length > 0 && (
              <div className="mt-2 border-t border-gray-800 pt-1">
                <SidebarProjectPages pages={projectPages} />
              </div>
            )}
          </div>
        </div>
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

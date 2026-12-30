import type { ReactNode } from 'react';
import { Menu, Settings } from 'lucide-react';
import { layout } from '@shared/designTokens';
import { TOP_BAR_ACTIONS_SHOWN } from '../utils/topBarActions';
import BrandLogo from './BrandLogo';
import ProjectSwitcher, { type SwitcherProjectRow } from './ProjectSwitcher';
import SessionPicker, { type PickerSession } from './SessionPicker';
import SessionViewSwitch from './codeview/SessionViewSwitch';
import { desktopTitleBarInsets } from './codeview/DesktopSessionTitleBar';
import type { ProjectView } from './codeview/sessionViews';
import {
  AutonomyPauseButton,
  AutonomyStatusStrip,
  useAutonomyStatus,
} from './ProjectAutonomyStatus';

const CENTERED = 'grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]';
const CENTERED_SM = 'sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]';

/**
 * The one bar on web and desktop: project switcher, session picker, the
 * Hub | Chat | Code | Board | Repository switch and settings.
 * Every other project page is in the sidebar.
 * In the desktop app it is the window's title bar: the bar drags the window
 * and every control opts out.
 */
export default function AppTopBar({
  desktop = false,
  projects,
  activeProjectId,
  onSelectProject,
  onAddProject,
  onAddFromHub,
  onReorderProjects,
  sessions,
  activeSessionId,
  onSelectSession,
  onNewSession,
  onLoadSessions,
  view,
  onViewChange,
  codeOffered = true,
  codeDisabledReason = null,
  viewBadges,
  onOpenSettings,
  settingsActive = false,
  actions,
  onToggleSidebar,
  onOpenHub,
  hubActive = false,
  onOpenAutonomySettings,
  onProjectsChange,
}: {
  desktop?: boolean;
  projects: SwitcherProjectRow[];
  activeProjectId: string | null;
  onSelectProject: (projectId: string, opts?: { afterSignIn?: boolean }) => void;
  onAddProject?: () => void;
  /** Desktop: Add project on the Add a Hub step for this Hub URL. */
  onAddFromHub?: (hubUrl: string) => void;
  onReorderProjects?: (projectIds: string[]) => void;
  sessions: PickerSession[];
  activeSessionId: string | null;
  onSelectSession: (session: PickerSession) => void;
  onNewSession?: () => void;
  onLoadSessions?: () => void;
  view: ProjectView | null;
  onViewChange: (view: ProjectView) => void;
  codeOffered?: boolean;
  codeDisabledReason?: string | null;
  /** Counts on the view switch, e.g. open pull requests on Repository. */
  viewBadges?: Partial<Record<ProjectView, number>>;
  onOpenSettings: () => void;
  settingsActive?: boolean;
  /** Controls drawn left of the Settings gear (connection status, inbox, bug report). */
  actions?: ReactNode;
  onToggleSidebar?: () => void;
  /** Opens the Server Agent; the sidebar then lists the Hub destinations. */
  onOpenHub?: () => void;
  /** A Hub pane is on screen. */
  hubActive?: boolean;
  /** Opens the active project's Autonomy settings; used only when it is self-running. */
  onOpenAutonomySettings?: () => void;
  /** Reads the project list again after a pause or resume here. */
  onProjectsChange?: () => void;
}) {
  const insets = desktop ? desktopTitleBarInsets() : null;
  const hasProject = !!activeProjectId;
  const autonomy = useAutonomyStatus(
    projects.find((p) => p.id === activeProjectId) ?? null,
    projects,
    onProjectsChange,
  );
  return (
    <>
      <header
        data-testid="app-topbar"
        className={`relative z-40 shrink-0 items-center gap-2 border-b border-gh-borderMuted bg-gh-subtle text-[13px] text-gh-fg ${
          // Phones: a row where the project switcher gives way. Wider: equal side
          // columns so the switch is centered in the window.
          desktop
            ? `${CENTERED} electron-drag px-3`
            : `flex sm:grid ${CENTERED_SM} h-11 px-2 md:px-3`
        }`}
        style={insets ? { height: layout.titleBar } : undefined}
      >
        {/* Window insets sit inside the side columns so the switch stays window-centered. */}
        <div
          className="flex min-w-0 flex-1 items-center gap-1.5"
          style={insets ? { paddingLeft: insets.paddingLeft - 12 } : undefined}
        >
          {onToggleSidebar && (
            <button
              type="button"
              onClick={onToggleSidebar}
              aria-label="Open sidebar"
              className="electron-no-drag flex shrink-0 items-center justify-center rounded p-1 text-gh-muted hover:text-gh-fg md:hidden"
              data-testid="topbar-open-sidebar"
            >
              <Menu size={18} />
            </button>
          )}
          <BrandLogo variant="mark" size="xs" className="hidden shrink-0 sm:block" />
          <div
            className="electron-no-drag min-w-0 flex-[1_1_8rem] sm:max-w-48"
            data-testid="topbar-project-switcher"
            data-tour="project-switcher"
          >
            <ProjectSwitcher
              projects={projects}
              activeProjectId={activeProjectId}
              onSelect={onSelectProject}
              onAddProject={onAddProject}
              onAddFromHub={onAddFromHub}
              onReorder={onReorderProjects}
            />
          </div>
          {hasProject && (
            <>
              <span className="hidden text-gh-muted sm:inline">/</span>
              <div
                className="hidden min-w-0 flex-[0_1_auto] sm:block"
                data-testid="topbar-session-slot"
                data-tour="new-session"
              >
                <SessionPicker
                  sessions={sessions}
                  activeSessionId={activeSessionId}
                  onSelect={onSelectSession}
                  onNewSession={onNewSession}
                  onOpen={onLoadSessions}
                />
              </div>
            </>
          )}
        </div>
        <div className="electron-no-drag shrink-0" data-tour="board-nav">
          {(hasProject || onOpenHub) && (
            <SessionViewSwitch
              view={view}
              onChange={onViewChange}
              codeOffered={codeOffered}
              codeDisabledReason={codeDisabledReason}
              hasProject={hasProject}
              hubActive={hubActive}
              onOpenHub={onOpenHub}
              badges={viewBadges}
            />
          )}
        </div>
        <div
          className="flex shrink-0 items-center justify-end gap-1 sm:min-w-0"
          style={insets ? { paddingRight: insets.paddingRight - 12 } : undefined}
        >
          <AutonomyPauseButton {...autonomy} />
          {actions && (
            <div
              className={`electron-no-drag hidden shrink-0 items-center gap-0.5 ${
                desktop ? TOP_BAR_ACTIONS_SHOWN.desktop : TOP_BAR_ACTIONS_SHOWN.web
              }`}
              data-testid="topbar-actions"
            >
              {actions}
            </div>
          )}
          <button
            type="button"
            onClick={onOpenSettings}
            aria-label="Settings"
            title="Settings"
            aria-current={settingsActive ? 'page' : undefined}
            data-testid="topbar-settings"
            data-tour="settings"
            className={`electron-no-drag shrink-0 rounded p-1 hover:bg-gh-overlay hover:text-gh-fg ${
              settingsActive ? 'text-gh-fg' : 'text-gh-muted'
            }`}
          >
            <Settings size={17} />
          </button>
        </div>
      </header>
      <AutonomyStatusStrip {...autonomy} onOpenSettings={onOpenAutonomySettings} />
    </>
  );
}

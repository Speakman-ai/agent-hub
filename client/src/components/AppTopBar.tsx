import { Menu, MoreHorizontal, Settings } from 'lucide-react';
import { layout } from '@shared/designTokens';
import type {
  ProjectDestination,
  ProjectDestinationGroup,
} from '@shared/utils/projectDestinations';
import BrandLogo from './BrandLogo';
import ProjectSwitcher, { type SwitcherProjectRow } from './ProjectSwitcher';
import SessionPicker, { type PickerSession } from './SessionPicker';
import TopBarMenu from './TopBarMenu';
import SessionViewSwitch from './codeview/SessionViewSwitch';
import { desktopTitleBarInsets } from './codeview/DesktopSessionTitleBar';
import type { ProjectView } from './codeview/sessionViews';

/** Count badge for a More entry (open pulls, unread issues, pending lessons). */
export type DestinationBadge = { count: number; tone: 'blue' | 'red' | 'amber'; title?: string };

const CENTERED = 'grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]';
const CENTERED_SM = 'sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]';

const BADGE_TONE = { blue: 'bg-blue-500', red: 'bg-red-500', amber: 'bg-amber-500' } as const;

/**
 * The one bar on web and desktop: project switcher, session picker, the
 * Chat | Code | Board | Epics switch, More (every other project page) and settings.
 * In the desktop app it is the window's title bar: the bar drags the window
 * and every control opts out.
 */
export default function AppTopBar({
  desktop = false,
  projects,
  activeProjectId,
  onSelectProject,
  onAddProject,
  onSignInAgain,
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
  moreGroups,
  isDestinationActive,
  destinationBadge,
  onOpenDestination,
  onOpenSettings,
  settingsActive = false,
  onToggleSidebar,
}: {
  desktop?: boolean;
  projects: SwitcherProjectRow[];
  activeProjectId: string | null;
  onSelectProject: (projectId: string) => void;
  onAddProject?: () => void;
  onSignInAgain?: (project: SwitcherProjectRow) => void;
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
  moreGroups: ProjectDestinationGroup[];
  isDestinationActive: (entry: ProjectDestination) => boolean;
  destinationBadge?: (entry: ProjectDestination) => DestinationBadge | null;
  onOpenDestination: (entry: ProjectDestination) => void;
  onOpenSettings: () => void;
  settingsActive?: boolean;
  onToggleSidebar?: () => void;
}) {
  const insets = desktop ? desktopTitleBarInsets() : null;
  const hasProject = !!activeProjectId;
  return (
    <header
      data-testid="app-topbar"
      className={`relative z-40 shrink-0 items-center gap-2 border-b border-gh-borderMuted bg-gh-subtle text-[13px] text-gh-fg ${
        // Phones: a row where the project switcher gives way. Wider: equal side
        // columns so the switch is centered in the window.
        desktop ? `${CENTERED} electron-drag px-3` : `flex sm:grid ${CENTERED_SM} h-11 px-2 md:px-3`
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
        >
          <ProjectSwitcher
            projects={projects}
            activeProjectId={activeProjectId}
            onSelect={onSelectProject}
            onAddProject={onAddProject}
            onSignInAgain={onSignInAgain}
            onReorder={onReorderProjects}
          />
        </div>
        {hasProject && (
          <>
            <span className="hidden text-gh-muted sm:inline">/</span>
            <div
              className="hidden min-w-0 flex-[0_1_auto] sm:block"
              data-testid="topbar-session-slot"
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
      <div className="electron-no-drag shrink-0">
        {hasProject && (
          <SessionViewSwitch
            view={view}
            onChange={onViewChange}
            codeOffered={codeOffered}
            codeDisabledReason={codeDisabledReason}
          />
        )}
      </div>
      <div
        className="flex shrink-0 items-center justify-end gap-1 sm:min-w-0"
        style={insets ? { paddingRight: insets.paddingRight - 12 } : undefined}
      >
        {hasProject && (
          <TopBarMenu
            label="More"
            testId="topbar-more"
            panelClassName="w-64"
            trigger={<MoreHorizontal size={18} />}
          >
            {(close) =>
              moreGroups.map((group) => (
                <div key={group.key} role="group" aria-label={group.label}>
                  <div className="px-3 pb-0.5 pt-2 text-[10px] font-semibold uppercase tracking-wide text-gh-muted">
                    {group.label}
                  </div>
                  {group.entries.map((entry) => {
                    const badge = destinationBadge?.(entry) ?? null;
                    const active = isDestinationActive(entry);
                    return (
                      <button
                        key={entry.key}
                        type="button"
                        role="menuitem"
                        aria-current={active ? 'page' : undefined}
                        data-testid={`topbar-more-${entry.key}`}
                        onClick={() => {
                          close();
                          onOpenDestination(entry);
                        }}
                        className={`flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-gh-overlay ${
                          active ? 'bg-gh-overlay text-gh-fg' : 'text-gh-fg'
                        }`}
                      >
                        <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                        {badge && badge.count > 0 && (
                          <span
                            title={badge.title}
                            className={`ml-auto flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full px-1 text-[10px] font-bold text-white ${BADGE_TONE[badge.tone]}`}
                          >
                            {badge.count > 99 ? '99+' : badge.count}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              ))
            }
          </TopBarMenu>
        )}
        <button
          type="button"
          onClick={onOpenSettings}
          aria-label="Settings"
          title="Settings"
          aria-current={settingsActive ? 'page' : undefined}
          data-testid="topbar-settings"
          className={`electron-no-drag shrink-0 rounded p-1 hover:bg-gh-overlay hover:text-gh-fg ${
            settingsActive ? 'text-gh-fg' : 'text-gh-muted'
          }`}
        >
          <Settings size={17} />
        </button>
      </div>
    </header>
  );
}

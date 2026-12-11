import { useState, useSyncExternalStore, type ReactNode } from 'react';
import { GitBranch, MoreHorizontal } from 'lucide-react';
import { layout } from '@shared/designTokens';
import { runnerBranchLabel, runnerBranchTitle } from '@shared/utils/desktopRunWorkspace';
import BrandLogo from '../BrandLogo';
import TitleBarMenu from './TitleBarMenu';

function subscribeWidth(onChange: () => void) {
  window.addEventListener('resize', onChange);
  return () => window.removeEventListener('resize', onChange);
}

/** The preload capability is absent on older Windows builds with a native frame. */
export function desktopTitleBarInsets(api = window.electronAPI) {
  return {
    paddingLeft: api?.platform === 'darwin' ? 80 : 12,
    paddingRight: api?.platform === 'win32' && api.titleBarOverlay ? 150 : 12,
  };
}

export default function DesktopSessionTitleBar({
  session,
  projectId,
  projectName,
  onRename,
  viewToggle,
  finalizeAction,
  finalizeStatus,
  reviewAction,
  browserAction,
  showToast,
  embedded = false,
  children,
}: {
  session: any;
  projectId?: string;
  projectName?: string;
  onRename: (name: string) => Promise<void>;
  viewToggle: ReactNode;
  finalizeAction?: ReactNode;
  finalizeStatus?: string | null;
  reviewAction?: ReactNode;
  /** Opens the Code view's Browser tab; shown beside Review, in the menu at narrow widths. */
  browserAction?: ReactNode;
  showToast?: (text: string, kind: string) => void;
  /**
   * A session row under the app top bar instead of the window's title bar:
   * no window drag, no traffic-light insets, and the project is left to the
   * top bar's switcher.
   */
  embedded?: boolean;
  children: ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);
  const narrow = useSyncExternalStore(
    subscribeWidth,
    () => window.innerWidth < 1280,
    () => false,
  );
  const reviewInMenu = !!finalizeStatus || narrow;
  const insets = embedded ? { paddingLeft: 12, paddingRight: 12 } : desktopTitleBarInsets();
  const branch = runnerBranchLabel(session) || session?.worktree_branch;
  return (
    <header
      data-testid="desktop-session-titlebar"
      className={`desktop-session-titlebar ${embedded ? 'electron-no-drag' : 'electron-drag'} relative z-30 grid shrink-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3 px-3 border-b border-gh-borderMuted bg-gh-subtle text-[13px] text-gh-fg`}
      style={{ height: layout.titleBar }}
    >
      <div
        data-testid="desktop-titlebar-identity"
        className="flex min-w-0 items-center gap-2"
        style={{ paddingLeft: insets.paddingLeft - 12 }}
      >
        {!embedded && (
          <>
            <BrandLogo variant="mark" size="xs" className="shrink-0" />
            <span className="hidden shrink-0 2xl:inline">Agent Hub</span>
            <span className="max-w-[25%] truncate text-gh-muted" title={projectName || projectId}>
              {projectName || projectId}
            </span>
            <span className="text-gh-muted">/</span>
          </>
        )}
        {editing ? (
          <form
            className="electron-no-drag min-w-0 flex-1"
            onSubmit={async (event) => {
              event.preventDefault();
              if (!name.trim() || saving) return;
              setSaving(true);
              try {
                await onRename(name.trim());
                setEditing(false);
              } catch (error) {
                showToast?.(error instanceof Error ? error.message : 'Rename failed', 'error');
              } finally {
                setSaving(false);
              }
            }}
          >
            <input
              autoFocus
              aria-label="Session name"
              className="w-full rounded border border-gh-border bg-gh-canvas px-1 text-gh-fg"
              value={name}
              disabled={saving}
              onChange={(event) => setName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') setEditing(false);
              }}
              onBlur={() => {
                if (!saving) setEditing(false);
              }}
            />
          </form>
        ) : (
          <button
            type="button"
            aria-label="Rename session"
            title={session?.name || 'Rename session'}
            className="electron-no-drag min-w-0 truncate hover:text-gh-accent"
            onClick={() => {
              setName(session?.name || '');
              setEditing(true);
            }}
          >
            {session?.name || 'Untitled session'}
          </button>
        )}
        {branch && (
          <span
            data-testid="desktop-session-branch"
            title={runnerBranchTitle(session) || branch}
            className="flex min-w-0 max-w-[35%] items-center gap-1 text-[11px] text-gh-muted"
          >
            <GitBranch size={12} className="shrink-0" />
            <span className="truncate">{branch}</span>
          </span>
        )}
      </div>
      <div className="electron-no-drag">{viewToggle}</div>
      <div
        className="electron-no-drag flex min-w-0 items-center justify-end gap-1 xl:gap-2"
        style={{ paddingRight: insets.paddingRight - 12 }}
      >
        {!narrow ? browserAction : null}
        {finalizeStatus ? (
          <span
            data-testid="desktop-finalize-status"
            title={`Finalize: ${finalizeStatus.replaceAll('_', ' ')}`}
            className="min-w-0 truncate rounded border border-gh-border px-1.5 py-0.5 text-[11px] text-gh-muted"
          >
            {finalizeStatus.replaceAll('_', ' ')}
          </span>
        ) : !reviewInMenu ? (
          reviewAction
        ) : null}
        {finalizeAction}
        <TitleBarMenu
          label="Session menu"
          panelLabel="Session actions"
          icon={<MoreHorizontal size={18} />}
        >
          {children}
          {(narrow && browserAction) || (reviewInMenu && reviewAction) ? (
            <div className="flex flex-col items-stretch gap-2 border-t border-gh-borderMuted p-3">
              {narrow ? browserAction : null}
              {reviewInMenu ? reviewAction : null}
            </div>
          ) : null}
        </TitleBarMenu>
      </div>
    </header>
  );
}

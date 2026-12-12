import BugReportButton from './BugReportButton';
import NotificationBell from './NotificationBell';
import type { NotificationTarget } from '../utils/notificationTarget';

/** Connection status, notification inbox and bug report, shown left of Settings in the app top bar. */
export default function TopBarStatusActions({
  connected,
  reconnecting,
  projects,
  onOpenNotificationTarget,
  onOpenNotificationSettings,
  bugReportProjectId,
  bugReportAgentId,
  onToast,
}: {
  connected: boolean;
  reconnecting: boolean;
  projects: any[];
  onOpenNotificationTarget: (target: NotificationTarget) => void;
  onOpenNotificationSettings: () => void;
  bugReportProjectId?: string | null;
  bugReportAgentId?: string | null;
  onToast?: (message: string, type?: string, duration?: number) => void;
}) {
  const label = connected ? 'Connected' : reconnecting ? 'Reconnecting…' : 'Disconnected';
  return (
    <>
      <span
        className={`mr-1 inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[11px] ${
          connected ? 'text-emerald-400' : reconnecting ? 'text-yellow-400' : 'text-red-400'
        }`}
        title={label}
        aria-label={label}
        data-testid="topbar-connection-status"
      >
        <span aria-hidden="true">●</span>
        <span className="hidden lg:inline">{label}</span>
      </span>
      <NotificationBell
        testIdPrefix="topbar-notification-bell"
        projects={projects}
        onOpenTarget={onOpenNotificationTarget}
        onOpenSettings={onOpenNotificationSettings}
      />
      <BugReportButton
        projectId={bugReportProjectId}
        agentId={bugReportAgentId}
        onToast={onToast}
      />
    </>
  );
}

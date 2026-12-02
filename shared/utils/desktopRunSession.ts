/**
 * Desktop-run sessions on web, mobile and Electron: cloud sessions whose
 * turns run in the owner's desktop app. The session row says which machine
 * (`runner_machine_id`) and whether it is connected (`runner_online`); the
 * Hub pushes `desktop_runner_status` when a machine comes or goes.
 */

export interface DesktopRunSessionFields {
  runner_kind?: string | null;
  runner_machine_id?: string | null;
  runner_machine_name?: string | null;
  runner_online?: boolean | null;
}

export const DESKTOP_RUNNER_STATUS_EVENT = 'desktop_runner_status';

export interface DesktopRunnerStatusEvent {
  type: typeof DESKTOP_RUNNER_STATUS_EVENT;
  machineId: string;
  machineName?: string;
  online: boolean;
}

export function isDesktopRunSession(s: DesktopRunSessionFields | null | undefined): boolean {
  return !!s && s.runner_kind === 'desktop' && !!s.runner_machine_id;
}

function machineName(s: DesktopRunSessionFields): string {
  return s.runner_machine_name?.trim() || s.runner_machine_id || 'this machine';
}

/** Sidebar and header label, or null for sessions the Hub runs. */
export function runsOnLabel(s: DesktopRunSessionFields | null | undefined): string | null {
  return s && isDesktopRunSession(s) ? `Runs on ${machineName(s)}` : null;
}

/**
 * Why the composer is disabled, or null when messages can be sent. The
 * transcript stays readable either way.
 */
export function desktopRunComposerBlock(
  s: DesktopRunSessionFields | null | undefined,
): string | null {
  if (!s || !isDesktopRunSession(s) || s.runner_online !== false) return null;
  return `Offline: ${machineName(s)} is not connected`;
}

export function isDesktopRunnerStatusEvent(data: unknown): data is DesktopRunnerStatusEvent {
  if (!data || typeof data !== 'object') return false;
  const d = data as Record<string, unknown>;
  return (
    d.type === DESKTOP_RUNNER_STATUS_EVENT &&
    typeof d.machineId === 'string' &&
    typeof d.online === 'boolean'
  );
}

/** Sessions with `runner_online` updated for the event's machine; the same array when nothing changed. */
export function applyDesktopRunnerStatus<T extends DesktopRunSessionFields>(
  sessions: T[],
  event: DesktopRunnerStatusEvent,
): T[] {
  let changed = false;
  const next = sessions.map((s) => {
    if (!isDesktopRunSession(s) || s.runner_machine_id !== event.machineId) return s;
    if (s.runner_online === event.online) return s;
    changed = true;
    return { ...s, runner_online: event.online };
  });
  return changed ? next : sessions;
}

/**
 * Desktop-run sessions on web, mobile and Electron: cloud sessions whose
 * turns run in the owner's desktop app. The session row says which machine
 * (`runner_machine_id`) and whether it is connected (`runner_online`); the
 * Hub pushes `desktop_runner_status` when a machine comes or goes.
 */

export interface DesktopRunSessionFields {
  agent_id?: string | null;
  owner_user_id?: string | null;
  runner_kind?: string | null;
  runner_machine_id?: string | null;
  runner_machine_name?: string | null;
  /**
   * The machine is another person's: the Hub withholds its id and the name
   * reads "another person's computer".
   */
  runner_machine_other_person?: boolean | null;
  runner_online?: boolean | null;
  /** Offline because its owner turned "Allow local sessions" off for this Hub. */
  runner_local_sessions_off?: boolean | null;
  /**
   * Desktop app only: the row of a Hub session this computer runs. Its
   * worktree, terminal and preview are on this machine.
   */
  hub_runner_session?: boolean | null;
}

export const OTHER_PERSONS_COMPUTER = "another person's computer";

export const DESKTOP_RUNNER_STATUS_EVENT = 'desktop_runner_status';

export interface DesktopRunnerStatusEvent {
  type: typeof DESKTOP_RUNNER_STATUS_EVENT;
  /** Present when the desktop gateway relays a status from one saved Hub. */
  gatewayHub?: string;
  machineId: string;
  machineName?: string;
  online: boolean;
  /** The machine left because its user turned local sessions off for this Hub. */
  localSessionsOff?: boolean;
}

export function isDesktopRunSession(s: DesktopRunSessionFields | null | undefined): boolean {
  return (
    !!s && s.runner_kind === 'desktop' && (!!s.runner_machine_id || !!s.runner_machine_other_person)
  );
}

/**
 * Whether the session has a terminal at all. A desktop-run session's shell is
 * on its machine; any other session's shell is on the Hub, which may have
 * terminals turned off (`hostedTerminal` from `/api/auth/status`).
 */
export function sessionTerminalAvailable(
  s: DesktopRunSessionFields | null | undefined,
  hostedTerminal: boolean,
): boolean {
  return hostedTerminal || isDesktopRunSession(s);
}

/** A desktop-run session on another person's machine (the Hub withholds which one). */
export function isOtherPersonsMachine(s: DesktopRunSessionFields | null | undefined): boolean {
  return (
    !!s && s.runner_kind === 'desktop' && (!!s.runner_machine_other_person || !s.runner_machine_id)
  );
}

function machineName(s: DesktopRunSessionFields): string {
  if (s.runner_machine_other_person) return OTHER_PERSONS_COMPUTER;
  return s.runner_machine_name?.trim() || s.runner_machine_id || 'this machine';
}

/** Sidebar and header label, or null for sessions the Hub runs. */
export function runsOnLabel(s: DesktopRunSessionFields | null | undefined): string | null {
  return s && isDesktopRunSession(s) ? `Runs on ${machineName(s)}` : null;
}

/** Status text when the session's machine is known to be offline, else null. */
export function desktopRunOfflineReason(
  s: DesktopRunSessionFields | null | undefined,
): string | null {
  if (!s || !isDesktopRunSession(s) || s.runner_online !== false) return null;
  if (s.runner_local_sessions_off) return `Local sessions are turned off on ${machineName(s)}`;
  return `Offline: ${machineName(s)} is not connected`;
}

/** Who is looking at the session: this client's machine (null on web and mobile) and user. */
export interface DesktopRunViewer {
  clientMachineId: string | null;
  /** The signed-in user; null when the client does not know (no-auth installs). */
  viewerUserId: string | null;
}

export interface DesktopRunComposerState {
  /** Why the composer is read-only, or null when this viewer can send. */
  block: string | null;
  /** One line under the composer: the machine that runs the turn, or that it is offline. */
  note: string | null;
}

/**
 * The composer for a desktop-run session. Its owner can send from any device
 * (the desktop app on that machine or another, web, mobile); the turn runs on
 * the session's machine, and while that machine is offline the message waits
 * in the queue. Everyone else reads the transcript only. Sessions with no
 * runner target, including ones handed off to the Hub, are never affected.
 */
export function desktopRunComposerState(
  s: DesktopRunSessionFields | null | undefined,
  viewer: DesktopRunViewer,
): DesktopRunComposerState {
  if (!s || !isDesktopRunSession(s)) return { block: null, note: null };
  const machine = machineName(s);
  if (viewer.viewerUserId && s.owner_user_id && viewer.viewerUserId !== s.owner_user_id) {
    return { block: `Runs on ${machine}. Only its owner can send it messages.`, note: null };
  }
  if (s.runner_online === false && s.runner_local_sessions_off) {
    return {
      block: `Local sessions are turned off for this Hub on ${machine}. Turn them on in the desktop app there to send messages.`,
      note: null,
    };
  }
  if (s.runner_online === false) {
    return {
      block: null,
      note: `${machine} is offline. Your message will be sent when it reconnects.`,
    };
  }
  return { block: null, note: `Runs on ${machine}` };
}

/**
 * Why a surface that lives on the session's machine (its terminal, Code mode,
 * its local preview) cannot open on this device, or null when it can or the
 * session is not desktop-run. Only the desktop app on that machine opens them.
 */
export function desktopRunMachineBoundReason(
  s: DesktopRunSessionFields | null | undefined,
  clientMachineId: string | null,
): string | null {
  if (!s || !isDesktopRunSession(s) || s.hub_runner_session === true) return null;
  if (clientMachineId && s.runner_machine_id && clientMachineId === s.runner_machine_id)
    return null;
  return `Opens on ${machineName(s)}`;
}

/**
 * Why Finalize cannot start on a desktop-run session, or null when it can.
 * Finalize moves the session to the Hub, and only the owning machine can push
 * its branch, so it starts only from the desktop app there while connected
 * Null for sessions the Hub runs.
 */
export function desktopRunFinalizeBlock(
  s: DesktopRunSessionFields | null | undefined,
  clientMachineId: string | null,
): string | null {
  if (!s || !isDesktopRunSession(s)) return null;
  if (!s.runner_machine_id || clientMachineId !== s.runner_machine_id) {
    return `Runs on ${machineName(s)}. Start Finalize from the desktop app there.`;
  }
  return desktopRunOfflineReason(s);
}

/**
 * Whether to offer "Open in Code mode": only in the desktop app, for a
 * desktop-run session that runs on this machine. `clientMachineId` is null on
 * web, on mobile and on pages the desktop app does not trust, which hides it
 * there.
 */
export function canOpenCodeMode(
  s: DesktopRunSessionFields | null | undefined,
  clientMachineId: string | null,
): boolean {
  return (
    !!s && isDesktopRunSession(s) && !!clientMachineId && s.runner_machine_id === clientMachineId
  );
}

export interface CodeModeSessionFields extends DesktopRunSessionFields {
  worktree_path?: string | null;
  /** 0 for a session that works in place (no worktree, edits the project folder). */
  use_worktree?: number | null;
  sidebar_parent_id?: string | null;
}

/**
 * Whether to offer "Open in Code mode" in this window. Two cases, both only
 * in the desktop app: a desktop-run session on this machine (on a remote Hub
 * page it trusts), or, on the app's own local UI (`localUi`), a session of the
 * bundled local server: one with a worktree, one that works in place in its
 * project folder (an Open Folder project), or one whose worktree the local
 * server makes when Code mode opens. Sidebars ride their parent's checkout and
 * are not offered. The local server still checks the folder.
 * A browser, mobile, or a page the app does not trust passes a null machine id
 * and `localUi: false`.
 */
export function canOpenCodeModeHere(
  s: CodeModeSessionFields | null | undefined,
  here: { clientMachineId: string | null; localUi: boolean },
): boolean {
  if (!s) return false;
  // The desktop app's own row of a Hub session it runs: the worktree is here.
  if (s.hub_runner_session === true)
    return here.localUi || canOpenCodeMode(s, here.clientMachineId);
  if (isDesktopRunSession(s)) return canOpenCodeMode(s, here.clientMachineId);
  if (!here.localUi || s.runner_kind) return false;
  if (s.worktree_path) return true;
  return !s.sidebar_parent_id;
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

/**
 * Sessions with `runner_online` and `runner_local_sessions_off` updated for
 * the event's machine; the same array when nothing changed.
 */
export function applyDesktopRunnerStatus<T extends DesktopRunSessionFields>(
  sessions: T[],
  event: DesktopRunnerStatusEvent,
): T[] {
  let changed = false;
  const next = sessions.map((s) => {
    // The same Mac can be online on one Hub and offline on another. Gateway
    // agent ids include their Hub key, including sessions loaded through REST.
    if (event.gatewayHub && !s.agent_id?.startsWith(`hub~${event.gatewayHub}~`)) return s;
    if (!isDesktopRunSession(s) || s.runner_machine_id !== event.machineId) return s;
    const off = !event.online && event.localSessionsOff === true;
    if (s.runner_online === event.online && !!s.runner_local_sessions_off === off) return s;
    changed = true;
    return { ...s, runner_online: event.online, runner_local_sessions_off: off };
  });
  return changed ? next : sessions;
}

/**
 * Line for the epic page when the epic's manager runs on a machine that is
 * offline (`manager_waiting_for_machine` on the board's epic list), else null.
 */
export function epicManagerWaitLabel(
  epic: { manager_waiting_for_machine?: string | null } | null | undefined,
): string | null {
  const machine = epic?.manager_waiting_for_machine?.trim();
  return machine ? `Manager waiting for ${machine}. Updates go out when it reconnects.` : null;
}

type DesktopRunnerStatusListener = (event: DesktopRunnerStatusEvent) => void;
const runnerStatusListeners = new Set<DesktopRunnerStatusListener>();

/**
 * Listen for a machine of the signed-in person coming or going. The web and
 * mobile socket handlers call `publishDesktopRunnerStatus`; views that list
 * machines (the epic run-target picker) reload on it. Returns the unsubscribe.
 */
export function subscribeDesktopRunnerStatus(listener: DesktopRunnerStatusListener): () => void {
  runnerStatusListeners.add(listener);
  return () => {
    runnerStatusListeners.delete(listener);
  };
}

export function publishDesktopRunnerStatus(event: DesktopRunnerStatusEvent): void {
  for (const listener of [...runnerStatusListeners]) {
    try {
      listener(event);
    } catch {
      /* one bad listener must not stop the others */
    }
  }
}

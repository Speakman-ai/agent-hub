/**
 * Where a session can be moved from the session header: a desktop-run
 * session to the Hub (Cloud), a Hub session to one of the viewer's connected
 * machines with a folder linked to the project. Only the owner moves a
 * session; the Hub enforces the rest (`POST /api/sessions/:id/move`).
 */
import { desktopRunModeRefusal } from './desktopRunModes.js';
import { isDesktopRunSession, type DesktopRunSessionFields } from './desktopRunSession.js';
import type { SectionRunner } from './sessionRunSections.js';

export type SessionMoveTarget =
  | { kind: 'cloud'; label: string }
  | { kind: 'machine'; machineId: string; label: string; here: boolean };

export interface SessionMoveSession extends DesktopRunSessionFields {
  session_mode?: string | null;
  deleted_at?: string | null;
  use_worktree?: number | null;
  worktree_path?: string | null;
  sidebar_parent_id?: string | null;
}

/** Whether the viewer may move this session at all; null when they may. */
export function sessionMoveBlock(
  session: SessionMoveSession | null | undefined,
  viewerUserId: string | null,
): string | null {
  if (!session || session.deleted_at) return 'No session.';
  // A client that does not know its user (the desktop app's local window)
  // leaves the owner check to the Hub.
  if (!session.owner_user_id || (viewerUserId && session.owner_user_id !== viewerUserId)) {
    return 'Only the session owner can move it.';
  }
  if (session.runner_kind === 'desktop' && !isDesktopRunSession(session)) {
    return "This session runs on another person's computer.";
  }
  // Same rule as the Hub: a session writing in a folder other sessions share
  // cannot carry its work on its own.
  if (!isDesktopRunSession(session)) {
    if (session.sidebar_parent_id) return "This session works in its parent session's checkout.";
    if (session.use_worktree === 0 && !session.worktree_path) {
      return 'This session works directly in the shared project folder.';
    }
  }
  return null;
}

/**
 * The places the session can go. A desktop-run session goes to Cloud; a Hub
 * session goes to a connected machine with this project linked, this
 * computer first. Empty when the viewer cannot move it.
 */
export function sessionMoveTargets(
  session: SessionMoveSession | null | undefined,
  opts: {
    viewerUserId: string | null;
    runners: readonly SectionRunner[];
    clientMachineId?: string | null;
  },
): SessionMoveTarget[] {
  if (sessionMoveBlock(session, opts.viewerUserId)) return [];
  if (isDesktopRunSession(session)) return [{ kind: 'cloud', label: 'Move to Cloud' }];
  if (desktopRunModeRefusal(session?.session_mode)) return [];
  return opts.runners
    .filter((r) => r.linked)
    .map((r) => {
      const here = !!opts.clientMachineId && r.machineId === opts.clientMachineId;
      return {
        kind: 'machine' as const,
        machineId: r.machineId,
        here,
        label: here ? 'Move to this computer' : `Move to ${r.machineName || r.machineId}`,
      };
    })
    .sort((a, b) => Number(b.here) - Number(a.here));
}

/** The request body for a target. */
export function sessionMoveBody(
  target: SessionMoveTarget,
): { to: 'cloud' } | { to: 'machine'; machineId: string } {
  return target.kind === 'cloud' ? { to: 'cloud' } : { to: 'machine', machineId: target.machineId };
}

/** Shown when a Hub session has nowhere to go. */
export const NO_MOVE_MACHINE_HINT =
  'No computer of yours is connected with this project linked. Open the Agent Hub desktop app, allow local sessions for this Hub, and link a folder.';

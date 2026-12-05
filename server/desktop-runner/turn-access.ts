/**
 * Session modes on desktop-run sessions: which mode changes the Hub accepts,
 * and the workspace access each turn carries to the machine.
 *
 * The Hub builds a desktop-run turn's prompt but the CLI runs on the owner's
 * machine, so the prompt alone does not enforce a read-only mode. The Hub
 * derives the same access it would use for its own spawn and sends it in the
 * turn frame; the machine's chat path applies it in place of the local row's
 * (see `desktopRunnerTurnAccessFor`). Desktop apps that predate the field
 * would drop it, so a restricted turn or mode change needs the runner's
 * `turn-access` capability.
 */
import {
  DESKTOP_RUN_UPDATE_APP_MODE_SWITCH_REFUSAL,
  DESKTOP_RUN_UPDATE_APP_REFUSAL,
  desktopRunModeRefusal,
} from '../../shared/utils/desktopRunModes.js';
import type { DesktopTurnAccess } from '../../shared/utils/desktopRunnerProtocol.js';
import { normalizeSessionMode, resolveCliWorkspaceAccess } from '../session-mode.js';

/**
 * The turn's access, or null when it is unrestricted. Every mode that keeps
 * the agent from editing code (ask mode, Consult, planning) also blocks git
 * writes: the read-only flags differ per engine, and on the owner's machine
 * the git shim is the one check every engine shares.
 */
export function desktopTurnAccess(
  args: Parameters<typeof resolveCliWorkspaceAccess>[0],
): DesktopTurnAccess | null {
  const a = resolveCliWorkspaceAccess(args);
  const access: DesktopTurnAccess = {
    readOnly: a.readOnly,
    blockCodeMutationTools: a.blockCodeMutationTools,
    blockGitWrites: a.blockGitWrites || a.readOnly || a.blockCodeMutationTools,
  };
  return isRestrictedTurnAccess(access) ? access : null;
}

export function isRestrictedTurnAccess(a: DesktopTurnAccess | null | undefined): boolean {
  return !!a && (a.readOnly || a.blockCodeMutationTools || a.blockGitWrites);
}

export interface DesktopRunModeChange {
  existing: {
    session_mode?: string | null;
    ask_mode?: number | null;
    epic_planning?: number | null;
  };
  /** The requested `session_mode`, when the patch sets one. */
  nextMode?: string;
  /** The requested `ask_mode`, when the patch sets one. */
  askMode?: boolean;
  workflowProject: boolean;
  /**
   * Whether the session's machine can apply a restricted turn: true or false
   * while it is connected, null while it is offline (the turn checks again).
   */
  runnerSupportsTurnAccess: boolean | null;
  /**
   * Whether the session's machine takes a mode switch (`turn-mode`): it
   * re-sends the new mode's prompt to a resumed conversation and names a mode
   * change when it stops a turn. Null while offline; undefined is treated as
   * able.
   */
  runnerSupportsTurnMode?: boolean | null;
}

/** Why a desktop-run session may not take this mode change, or null when it may. */
export function desktopRunModeChangeRefusal(change: DesktopRunModeChange): string | null {
  const { existing, nextMode, askMode } = change;
  if (nextMode === undefined && askMode === undefined) return null;
  const mode = normalizeSessionMode(nextMode ?? existing.session_mode);
  const closed = desktopRunModeRefusal(mode);
  if (nextMode !== undefined && closed) return closed;
  const switches =
    mode !== normalizeSessionMode(existing.session_mode) ||
    (askMode !== undefined && (askMode ? 1 : 0) !== Number(existing.ask_mode ?? 0));
  if (switches && change.runnerSupportsTurnMode === false) {
    return DESKTOP_RUN_UPDATE_APP_MODE_SWITCH_REFUSAL;
  }
  const access = desktopTurnAccess({
    session: {
      session_mode: mode,
      ask_mode: askMode === undefined ? existing.ask_mode : askMode ? 1 : 0,
    },
    workflowProject: change.workflowProject,
    hasWorktree: true,
  });
  if (isRestrictedTurnAccess(access) && change.runnerSupportsTurnAccess === false) {
    return DESKTOP_RUN_UPDATE_APP_REFUSAL;
  }
  return null;
}

/**
 * Why the session's machine cannot run the epic's manager, or null. The
 * manager's turns are planning turns (no edits, no git writes), so an app
 * without `turn-access` would run them unrestricted. Null while offline:
 * each turn checks again when it is sent.
 */
export function desktopRunManagerRefusal(runnerSupportsTurnAccess: boolean | null): string | null {
  return runnerSupportsTurnAccess === false ? DESKTOP_RUN_UPDATE_APP_REFUSAL : null;
}

/**
 * Which session modes a desktop-run session (a cloud session whose turns run
 * in the owner's desktop app) may switch to. The server's mode guard and the
 * web and mobile pickers all read this, so a mode the picker offers is one the
 * server accepts.
 *
 * Open: chat and its ship levels, Epic mode (planning, and running the epic
 * as its manager), Skill Builder, Consult (what ask mode turns into) and
 * Orchestrate. Turns the Hub starts for a manager run on the machine as
 * automation acting for the owner (see the server's turn policy). Closed:
 * modes the machine cannot run yet.
 */
import { isDesktopRunSession, type DesktopRunSessionFields } from './desktopRunSession.js';

export const DESKTOP_RUN_OPEN_MODES = [
  'chat',
  'scoping',
  'skill-builder',
  'consult',
  'orchestrate',
] as const;

const MODE_LABELS: Record<string, string> = {
  design: 'Design',
  scoping: 'Epic mode',
  'skill-builder': 'Skill Builder',
  consult: 'Consult',
  orchestrate: 'Orchestrate',
  hub: 'Hub',
  qa: 'QA',
  'no-guardrails': 'No Guardrails',
};

/** Picker values that set the Finalize level, not the session mode. */
const SHIP_LEVELS = new Set(['manual', 'review', 'push', 'merge']);

function notYet(what: string): string {
  return `${what} is not available yet on sessions that run on a machine.`;
}

/**
 * Shown when someone other than the owner starts the epic from a session that
 * runs on a machine: the manager's wake-ups would act for them, and the
 * machine only takes automation its owner set up.
 */
export const DESKTOP_RUN_EPIC_START_OWNER_REFUSAL =
  "Only this session's owner can start the epic here: the session runs on their machine.";

/** Shown when the desktop app connected for the session is too old to run a read-only turn. */
export const DESKTOP_RUN_UPDATE_APP_REFUSAL =
  'Update the Agent Hub desktop app on this machine to use this mode: the installed version cannot run read-only turns.';

/**
 * Shown when the desktop app connected for the session is too old to take a
 * mode switch: it would keep the previous mode's instructions in a resumed
 * conversation and could not say why a running turn stopped.
 */
export const DESKTOP_RUN_UPDATE_APP_MODE_SWITCH_REFUSAL =
  'Update the Agent Hub desktop app on this machine to switch modes: the installed version keeps the previous mode in a running conversation.';

/**
 * Shown when the desktop app connected for the session is too old to send
 * approval requests to the Hub, on a project that always asks a person before
 * some actions: its own saved rules could answer for them.
 */
export const DESKTOP_RUN_UPDATE_APP_APPROVALS_REFUSAL =
  'Update the Agent Hub desktop app on this machine to run this session: this project always asks a person before some actions, and the installed version cannot send those requests to the Hub.';

/**
 * Why `mode` (a `session_mode` value) is closed for a desktop-run session, or
 * null when it is open. Unknown values are treated as chat.
 */
export function desktopRunModeRefusal(mode: string | null | undefined): string | null {
  const m = mode ?? 'chat';
  if ((DESKTOP_RUN_OPEN_MODES as readonly string[]).includes(m)) return null;
  const label = MODE_LABELS[m];
  return label ? notYet(label) : null;
}

/**
 * Why a picker option is disabled for this session, or null when it may be
 * picked. Only desktop-run sessions are restricted; ship levels stay open.
 */
export function desktopRunControlBlock(
  session: DesktopRunSessionFields | null | undefined,
  optionValue: string,
): string | null {
  // A runner row may still carry the local copy's fields, without `runner_kind`.
  const onMachine = isDesktopRunSession(session) || session?.hub_runner_session === true;
  if (!onMachine || SHIP_LEVELS.has(optionValue)) return null;
  return desktopRunModeRefusal(optionValue);
}
